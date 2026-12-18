use super::{error, valid};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, VecDeque},
    io::{BufRead, BufReader, Read, Write},
    os::windows::process::CommandExt,
    process::{Child, ChildStdin, Command, ExitStatus, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Arc, Mutex, OnceLock,
    },
    thread,
    time::{Duration, Instant},
};

pub fn aliases() -> Value {
    let mut names = Vec::new();
    if let Some(home) = std::env::var_os("USERPROFILE") {
        let path = std::path::PathBuf::from(home).join(".ssh/config");
        if let Ok(data) = std::fs::read_to_string(path) {
            for line in data.trim_start_matches('\u{feff}').lines() {
                let mut parts = line
                    .split('#')
                    .next()
                    .unwrap_or("")
                    .split(|c: char| c.is_whitespace() || c == '=')
                    .filter(|s| !s.is_empty());
                if parts.next().is_some_and(|s| s.eq_ignore_ascii_case("host")) {
                    for name in parts {
                        let name = name.trim_matches('"');
                        if !name.is_empty() && valid(name).is_ok() {
                            names.push(name.to_string())
                        }
                    }
                }
            }
        }
    }
    names.sort();
    names.dedup();
    json!(names)
}

// Keep a handle to the exact child, including while a read is blocked.
// No PID-based termination, and detached build runners are never registered.
static CLOSING: AtomicBool = AtomicBool::new(false);
static CHILDREN: OnceLock<Mutex<HashMap<u32, Child>>> = OnceLock::new();
struct Tracked(u32);
fn children() -> &'static Mutex<HashMap<u32, Child>> {
    CHILDREN.get_or_init(Default::default)
}
impl Tracked {
    fn add(child: Child) -> Result<Self, String> {
        let mut map = children().lock().unwrap();
        if CLOSING.load(Ordering::Acquire) {
            drop(map);
            terminate(child);
            return Err("工作台正在退出".into());
        }
        let id = child.id();
        map.insert(id, child);
        Ok(Self(id))
    }
    fn check(&self) -> Result<Option<ExitStatus>, String> {
        children()
            .lock()
            .unwrap()
            .get_mut(&self.0)
            .ok_or("请求已关闭")?
            .try_wait()
            .map_err(error)
    }
}
fn terminate(mut child: Child) {
    let _ = child.kill();
    let _ = child.wait();
}
impl Drop for Tracked {
    fn drop(&mut self) {
        let child = children().lock().unwrap().remove(&self.0);
        if let Some(c) = child {
            terminate(c)
        }
    }
}
pub fn closing() -> bool {
    CLOSING.load(Ordering::Acquire)
}
pub fn shutdown() {
    CLOSING.store(true, Ordering::Release);
    if let Some(pool) = SEARCH_POOL.get() {
        pool.lock().unwrap().take();
    }
    let open = std::mem::take(&mut *children().lock().unwrap());
    for child in open.into_values() {
        terminate(child)
    }
}

// Drain stderr continuously but keep the latest diagnostic bounded.
fn diagnostics(mut input: impl Read + Send + 'static) -> Arc<Mutex<Vec<u8>>> {
    let tail = Arc::new(Mutex::new(Vec::new()));
    let output = tail.clone();
    thread::spawn(move || {
        let mut block = [0; 4096];
        while let Ok(n) = input.read(&mut block) {
            if n == 0 {
                break;
            }
            let mut bytes = output.lock().unwrap();
            bytes.extend_from_slice(&block[..n]);
            let remove = bytes.len().saturating_sub(8192);
            bytes.drain(..remove);
        }
    });
    tail
}
// A cancel IPC can overtake its search, or arrive just after the response.
// Keep only a short bounded history. Live entries always have a guard.
#[derive(Default)]
struct Searches {
    live: HashMap<String, Arc<AtomicBool>>,
    recent: VecDeque<(String, Instant, bool)>, // true for early cancellation
}
impl Searches {
    fn expire(&mut self) {
        while self
            .recent
            .front()
            .is_some_and(|(_, at, _)| at.elapsed() >= Duration::from_secs(90))
        {
            self.recent.pop_front();
        }
    }
    fn remember(&mut self, id: &str, early: bool) {
        if self.recent.len() >= 128 {
            self.recent.pop_front();
        }
        self.recent
            .push_back((id.to_owned(), Instant::now(), early));
    }
    fn cancel(&mut self, id: &str) {
        self.expire();
        if let Some(flag) = self.live.get(id) {
            flag.store(true, Ordering::Release);
        } else if !self.recent.iter().any(|(k, _, _)| k == id) {
            self.remember(id, true);
        }
    }
    fn begin(&mut self, id: &str) -> Result<Arc<AtomicBool>, String> {
        self.expire();
        if self.live.contains_key(id) {
            return Err("重复的搜索编号".into());
        }
        if self.live.len() >= 16 {
            return Err("搜索请求过多，请稍后重试".into());
        }
        let early = self
            .recent
            .iter()
            .position(|(k, _, _)| k == id)
            .and_then(|i| self.recent.remove(i))
            .is_some_and(|(_, _, early)| early);
        let flag = Arc::new(AtomicBool::new(early));
        self.live.insert(id.to_owned(), flag.clone());
        Ok(flag)
    }
}
fn searches() -> &'static Mutex<Searches> {
    static SEARCHES: OnceLock<Mutex<Searches>> = OnceLock::new();
    SEARCHES.get_or_init(Default::default)
}
fn search_id(q: &Value) -> Option<&str> {
    q["searchId"]
        .as_str()
        .filter(|s| !s.is_empty() && s.len() <= 64)
}
pub fn cancel_search(q: &Value) {
    if let Some(id) = search_id(q) {
        searches().lock().unwrap().cancel(id);
    }
}
pub struct Search {
    id: String,
    flag: Arc<AtomicBool>,
}
impl Drop for Search {
    fn drop(&mut self) {
        let mut registry = searches().lock().unwrap();
        registry.live.remove(&self.id);
        registry.remember(&self.id, false);
    }
}
impl Search {
    pub fn register(q: &Value) -> Result<Self, String> {
        let id = search_id(q).ok_or("搜索编号无效")?;
        let flag = searches().lock().unwrap().begin(id)?;
        Ok(Self {
            id: id.to_owned(),
            flag,
        })
    }
    fn cancelled(&self) -> bool {
        self.flag.load(Ordering::Acquire)
    }
    pub fn execute(self, q: &Value) -> Result<Value, String> {
        let result = self.run(q);
        // Linearize completion and late cancellation under the same lock.
        let flag = self.flag.clone();
        drop(self);
        if flag.load(Ordering::Acquire) {
            return Ok(json!({"items":[],"partial":true,"reason":"cancelled","skipped":0}));
        }
        result
    }
    fn run(&self, q: &Value) -> Result<Value, String> {
        if self.cancelled() {
            return Ok(Value::Null);
        }
        let host = q["host"].as_str().unwrap_or("");
        valid(host)?;
        if q["op"] != "search" || search_id(q) != Some(&self.id) {
            return Err("搜索参数无效".into());
        }
        if !host.is_empty() {
            return self.remote(
                q,
                SEARCH_POOL.get_or_init(Default::default),
                Duration::from_secs(60),
                Duration::from_secs(75),
                command_for,
            );
        }
        let mut data = HELPER.to_vec();
        serde_json::to_writer(&mut data, q).map_err(error)?;
        data.push(b'\n');
        let cmd = command_for(host, HELPER.len(), "search");
        super::unpack(run_inner(cmd, data, Duration::from_secs(75), Some(self))?)
    }
}

// Searches have their own single worker. A slow scan cannot delay ls/read.
// The budget includes queueing, helper startup and one stale-pipe recovery.
type SearchPool = Arc<Mutex<Option<SearchQueue>>>;
const SEARCH_QUEUE_LIMIT: usize = 16;
static SEARCH_POOL: OnceLock<SearchPool> = OnceLock::new();
type SearchCommand = fn(&str, usize, &str) -> Command;
struct SearchQueue {
    wake: mpsc::SyncSender<()>,
    jobs: VecDeque<SearchJob>,
}
impl SearchQueue {
    fn push(&mut self, job: SearchJob) -> Result<(), String> {
        // One wake token per job. Replace a cancelled or expired job under
        // the same lock as dequeue, even if the worker already took its token.
        if self.jobs.len() >= SEARCH_QUEUE_LIMIT {
            let now = Instant::now();
            let index = self
                .jobs
                .iter()
                .position(|j| j.flag.load(Ordering::Acquire) || j.deadline <= now)
                .ok_or("搜索请求过多，请稍后重试")?;
            self.jobs.remove(index);
        } else {
            self.wake.try_send(()).map_err(|_| "搜索请求已关闭")?;
        }
        self.jobs.push_back(job);
        Ok(())
    }
}
struct SearchJob {
    q: Value,
    flag: Arc<AtomicBool>,
    deadline: Instant,
    reply: mpsc::Sender<Result<Value, String>>,
}
const SEARCH_TIMEOUT: &str = "搜索请求超时，请检查连接";
const SEARCH_POLL: Duration = Duration::from_millis(25);
impl Search {
    fn remote(
        &self,
        q: &Value,
        pool: &SearchPool,
        idle: Duration,
        budget: Duration,
        command: SearchCommand,
    ) -> Result<Value, String> {
        if q["op"] != "search" || search_id(q) != Some(&self.id) {
            return Err("搜索参数无效".into());
        }
        let host = q["host"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or("缺少 SSH 主机")?;
        valid(host)?;
        let deadline = Instant::now() + budget;
        let (reply, result) = mpsc::channel();
        let job = SearchJob {
            q: q.clone(),
            flag: self.flag.clone(),
            deadline,
            reply,
        };
        let mut slot = pool.lock().unwrap();
        if closing() {
            return Err("工作台正在退出".into());
        }
        let queue = slot.get_or_insert_with(|| {
            let (tx, rx) = mpsc::sync_channel(SEARCH_QUEUE_LIMIT);
            let pool = pool.clone();
            thread::spawn(move || search_worker(pool, rx, idle, command));
            SearchQueue {
                wake: tx,
                jobs: VecDeque::new(),
            }
        });
        queue.push(job)?;
        drop(slot);
        loop {
            let left = deadline
                .checked_duration_since(Instant::now())
                .ok_or(SEARCH_TIMEOUT)?;
            match result.recv_timeout(left.min(SEARCH_POLL)) {
                Ok(value) => return value,
                // Reclaiming a cancelled slot may disconnect the reply first.
                Err(_) if self.cancelled() => return Ok(Value::Null),
                Err(mpsc::RecvTimeoutError::Timeout) if !closing() => continue,
                Err(_) if Instant::now() >= deadline => return Err(SEARCH_TIMEOUT.into()),
                Err(_) => return Err("搜索请求已关闭".into()),
            }
        }
    }
}
fn search_worker(pool: SearchPool, rx: mpsc::Receiver<()>, idle: Duration, command: SearchCommand) {
    let mut pipe = None;
    let mut host = String::new();
    let mut expiry = Instant::now();
    loop {
        let ready = rx
            .recv_timeout(expiry.saturating_duration_since(Instant::now()))
            .is_ok();
        if !ready {
            // A request during teardown is still accepted by this queue.
            pipe = None;
        }
        let job = {
            let mut slot = pool.lock().unwrap();
            if !ready && rx.try_recv().is_err() {
                slot.take();
                return;
            }
            let Some(job) = slot.as_mut().and_then(|queue| queue.jobs.pop_front()) else {
                return;
            };
            job
        };
        if closing() {
            return;
        }
        if job.flag.load(Ordering::Acquire) || Instant::now() >= job.deadline {
            continue;
        }
        let requested = job.q["host"].as_str().unwrap();
        if requested != host || Instant::now() >= expiry {
            pipe = None;
            host = requested.to_owned();
        }
        let result = job.send(&mut pipe, requested, command);
        expiry = if pipe.is_some() {
            Instant::now() + idle
        } else {
            Instant::now()
        };
        let _ = job.reply.send(result);
    }
}
impl SearchJob {
    fn send(
        &self,
        cached: &mut Option<Pipe>,
        host: &str,
        command: SearchCommand,
    ) -> Result<Value, String> {
        loop {
            if closing() {
                return Err("工作台正在退出".into());
            }
            if self.flag.load(Ordering::Acquire) {
                return Ok(Value::Null);
            }
            if Instant::now() >= self.deadline {
                return Err(SEARCH_TIMEOUT.into());
            }
            let reused = cached.is_some();
            let mut pipe = match cached.take() {
                Some(p) => p,
                None => {
                    let p = Pipe::spawn(command(host, HELPER.len(), "search-stream"))?;
                    p.requests.send(HELPER.to_vec()).map_err(error)?;
                    p
                }
            };
            if closing() {
                return Err("工作台正在退出".into());
            }
            if self.flag.load(Ordering::Acquire) {
                return Ok(Value::Null);
            }
            let left = self
                .deadline
                .checked_duration_since(Instant::now())
                .ok_or(SEARCH_TIMEOUT)?;
            let response = pipe.call_inner(&self.q, left, Some(&self.flag));
            if self.flag.load(Ordering::Acquire) {
                // Close stdin so Python can detect EOF. The writer may itself
                // be blocked in SSH, so always reap the tracked child promptly.
                drop(pipe.requests);
                if response.is_err() {
                    let left = self.deadline.saturating_duration_since(Instant::now());
                    let _ = pipe
                        .lines
                        .recv_timeout(left.min(Duration::from_millis(450)));
                }
                return Ok(Value::Null);
            }
            match response {
                Ok(v) => {
                    *cached = Some(pipe);
                    return match v["error"].as_str() {
                        Some(e) => Err(e.into()),
                        None => Ok(v["data"].clone()),
                    };
                }
                Err(_) if reused => continue,
                Err(e) => return Err(e),
            }
        }
    }
}

pub fn run(cmd: Command, data: Vec<u8>, timeout: Duration) -> Result<Vec<u8>, String> {
    run_inner(cmd, data, timeout, None)
}
fn run_inner(
    mut cmd: Command,
    data: Vec<u8>,
    timeout: Duration,
    search: Option<&Search>,
) -> Result<Vec<u8>, String> {
    if search.is_some_and(Search::cancelled) {
        return Ok(Vec::new());
    }
    let mut c = cmd
        .creation_flags(0x08000000)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(error)?;
    let mut input = c.stdin.take().unwrap();
    let mut out = c.stdout.take().unwrap();
    let err = c.stderr.take().unwrap();
    let child = Tracked::add(c)?;
    let errors = diagnostics(err);
    let (tx, rx) = mpsc::channel();
    // Move the writer to a mailbox after the request line is complete. Dropping
    // the receiver sends EOF even when cancellation raced the handoff.
    let (keep, mut held) = if search.is_some() {
        let (send, recv) = mpsc::channel::<ChildStdin>();
        (Some(send), Some(recv))
    } else {
        (None, None)
    };
    thread::spawn(move || {
        if input.write_all(&data).is_ok() {
            if let Some(keep) = keep {
                let _ = keep.send(input);
            }
        }
    });
    thread::spawn(move || {
        let mut buf = Vec::new();
        let result = out.read_to_end(&mut buf).map(|_| buf).map_err(error);
        let _ = tx.send(result);
    });
    let mut deadline = Instant::now() + timeout;
    let msg = "请求超时，请检查连接。若有写入或编译，请先核实状态再操作。";
    let mut remaining = || {
        if held.is_some() && search.is_some_and(Search::cancelled) {
            drop(held.take());
            // A stalled SSH handshake can also block the writer itself. Give
            // Python a chance to see EOF, then reap only this tracked helper.
            deadline = deadline.min(Instant::now() + Duration::from_millis(450));
        }
        deadline.checked_duration_since(Instant::now()).ok_or(msg)
    };
    let bytes = loop {
        let wait = remaining()?;
        let poll = if search.is_some() {
            wait.min(Duration::from_millis(25))
        } else {
            wait
        };
        match rx.recv_timeout(poll) {
            Ok(result) => break result?,
            Err(mpsc::RecvTimeoutError::Timeout) if search.is_some() => continue,
            Err(_) => return Err(msg.into()),
        }
    };
    loop {
        if let Some(status) = child.check()? {
            if status.success() {
                return Ok(bytes);
            }
            let detail = String::from_utf8_lossy(&errors.lock().unwrap())
                .trim()
                .to_owned();
            return Err(if detail.is_empty() {
                format!("主机进程退出：{status}")
            } else {
                detail
            });
        }
        remaining()?;
        thread::sleep(Duration::from_millis(5));
    }
}

const HELPER: &[u8] = include_bytes!("host.py");

// Keep helper size out of Windows' command line limit. The exact byte count
// leaves the next JSON request untouched in the same buffered input stream.
fn helper_command(host: &str, len: usize, stream: bool) -> Command {
    command_for(host, len, if stream { "stream" } else { "" })
}
fn command_for(host: &str, len: usize, mode: &str) -> Command {
    let bootstrap = format!(
        "import sys;src=sys.stdin.buffer.read({len});exec(src) if len(src)=={len} else sys.exit('incomplete helper')"
    );
    if host.is_empty() {
        let mut cmd = Command::new("python.exe");
        // The local stream uses only the standard library. Skip site hooks
        // that can print to stdout or alter the long-lived interpreter.
        if mode == "stream" {
            cmd.arg("-S");
        }
        cmd.args(["-I", "-u", "-c", &bootstrap]);
        if !mode.is_empty() {
            cmd.arg(mode);
        }
        return cmd;
    }
    let mut script = format!("python3 -I -u -c \"{bootstrap}\"");
    if !mode.is_empty() {
        script.push(' ');
        script.push_str(mode);
    }
    let mut cmd = Command::new("ssh.exe");
    cmd.args([
        "-T",
        "-o",
        "BatchMode=yes",
        "-o",
        "ConnectTimeout=10",
        "-o",
        "ServerAliveInterval=10",
        "-o",
        "ServerAliveCountMax=2",
        host,
        &script,
    ]);
    cmd
}

pub fn run_helper(host: &str, q: &Value) -> Result<Vec<u8>, String> {
    let mut data = HELPER.to_vec();
    serde_json::to_writer(&mut data, q).map_err(error)?;
    run(
        helper_command(host, HELPER.len(), false),
        data,
        Duration::from_secs(75),
    )
}

struct Pipe {
    _child: Tracked,
    requests: mpsc::Sender<Vec<u8>>,
    lines: mpsc::Receiver<String>,
    errors: Arc<Mutex<Vec<u8>>>,
}
impl Pipe {
    fn start(host: &str) -> Result<Self, String> {
        let pipe = Self::spawn(helper_command(host, HELPER.len(), true))?;
        pipe.requests.send(HELPER.to_vec()).map_err(error)?;
        Ok(pipe)
    }
    fn spawn(mut cmd: Command) -> Result<Self, String> {
        let mut proc = cmd
            .creation_flags(0x08000000)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(error)?;
        let mut input = proc.stdin.take().unwrap();
        let reader = BufReader::new(proc.stdout.take().unwrap());
        let errors = diagnostics(proc.stderr.take().unwrap());
        let child = Tracked::add(proc)?;
        // Also bound the write when a remote helper stops consuming input.
        let (requests, rx) = mpsc::channel::<Vec<u8>>();
        thread::spawn(move || {
            for bytes in rx {
                if input.write_all(&bytes).is_err() {
                    break;
                }
            }
        });
        let (tx, lines) = mpsc::sync_channel(2);
        thread::spawn(move || {
            for line in reader.lines().map_while(Result::ok) {
                if line.starts_with("WB:") && tx.send(line).is_err() {
                    break;
                }
            }
        });
        Ok(Self {
            _child: child,
            requests,
            lines,
            errors,
        })
    }
    fn call(&mut self, q: &Value, timeout: Duration) -> Result<Value, String> {
        self.call_inner(q, timeout, None)
    }
    fn call_inner(
        &mut self,
        q: &Value,
        timeout: Duration,
        cancel: Option<&AtomicBool>,
    ) -> Result<Value, String> {
        let deadline = Instant::now() + timeout;
        let mut data = serde_json::to_vec(q).map_err(error)?;
        data.push(b'\n');
        if let Some(flag) = cancel {
            if flag.load(Ordering::Acquire) {
                return Err("搜索已取消".into());
            }
            if Instant::now() >= deadline {
                return Err(SEARCH_TIMEOUT.into());
            }
        }
        self.requests.send(data).map_err(error)?;
        let result = loop {
            let wait = if let Some(flag) = cancel {
                if flag.load(Ordering::Acquire) {
                    return Err("搜索已取消".into());
                }
                deadline
                    .checked_duration_since(Instant::now())
                    .ok_or(SEARCH_TIMEOUT)?
                    .min(SEARCH_POLL)
            } else {
                timeout
            };
            match self.lines.recv_timeout(wait) {
                Err(mpsc::RecvTimeoutError::Timeout) if cancel.is_some() => continue,
                other => break other,
            }
        };
        match result {
            Ok(line) => {
                let reply: Value = serde_json::from_str(&line[3..]).map_err(error)?;
                match (reply.get("data"), reply.get("error")) {
                    (Some(data), None) if !data.is_null() => Ok(reply),
                    (None, Some(Value::String(_))) => Ok(reply),
                    _ => Err("只读请求响应格式不正确，请重试".into()),
                }
            }
            Err(_) => {
                let msg = String::from_utf8_lossy(&self.errors.lock().unwrap())
                    .trim()
                    .to_owned();
                Err(if msg.is_empty() {
                    "只读请求中断或超时，请重试".into()
                } else {
                    msg
                })
            }
        }
    }
}
const QUEUE_LIMIT: usize = 32;
// Neither internal queue label can be an SSH hostname. They must never be
// passed to Pipe::start: both workers run the same isolated local command.
const LOCAL_KEYS: [&str; 2] = ["", "\0"];

// A scheduling hint only. Never resolve paths or query a possibly slow drive.
fn volume(q: &Value) -> String {
    use std::path::{Component, Path, Prefix};
    let root = Path::new(q["root"].as_str().unwrap_or_default());
    if let Some(Component::Prefix(p)) = root.components().next() {
        match p.kind() {
            Prefix::Disk(d) | Prefix::VerbatimDisk(d) if root.is_absolute() => {
                return char::from(d.to_ascii_uppercase()).to_string();
            }
            Prefix::UNC(server, share) | Prefix::VerbatimUNC(server, share) => {
                return format!("{}/{}", server.to_string_lossy(), share.to_string_lossy())
                    .to_lowercase();
            }
            _ => {}
        }
    }
    String::new()
}

fn local_slot(map: &HashMap<String, Queue>, root: &str) -> (&'static str, bool) {
    // Active requests for one volume stay together. Otherwise prefer a
    // shorter queue, then an already-running worker over a cold start.
    let mut best = (usize::MAX, true, 0);
    let mut same = None;
    let mut queued = 0;
    let now = Instant::now();
    for (i, key) in LOCAL_KEYS.iter().enumerate() {
        let Some(q) = map.get(*key) else {
            best = best.min((0, true, i));
            continue;
        };
        let count = q.files.len() + q.dirs.len();
        queued += count;
        if q.running.as_deref() == Some(root)
            || q.files
                .iter()
                .chain(&q.dirs)
                .any(|job| job.2 > now && volume(&job.0) == root)
        {
            same = Some(i);
        }
        best = best.min((count + usize::from(q.running.is_some()), false, i));
    }
    (LOCAL_KEYS[same.unwrap_or(best.2)], queued >= QUEUE_LIMIT)
}

type Job = (Value, mpsc::Sender<Result<Value, String>>, Instant);
// One wake token per queued job. Always enqueue/dequeue under the pool lock,
// never hold the lock while waiting on a token or doing IO. Keep one worker
// per SSH host or local slot and alternate classes under contention, FIFO within each class.
struct Queue {
    wake: mpsc::SyncSender<()>,
    files: VecDeque<Job>,
    dirs: VecDeque<Job>,
    prefer_dir: bool,
    running: Option<String>,
}
impl Queue {
    fn new() -> (Self, mpsc::Receiver<()>) {
        let (wake, rx) = mpsc::sync_channel(QUEUE_LIMIT);
        (
            Self {
                wake,
                files: VecDeque::new(),
                dirs: VecDeque::new(),
                prefer_dir: false,
                running: None,
            },
            rx,
        )
    }
    fn push(&mut self, job: Job) -> Result<(), mpsc::TrySendError<Job>> {
        self.enqueue(job, false)
    }
    fn enqueue(&mut self, job: Job, local_full: bool) -> Result<(), mpsc::TrySendError<Job>> {
        let wake = if local_full {
            Err(mpsc::TrySendError::Full(()))
        } else {
            self.wake.try_send(())
        };
        match wake {
            Ok(()) => {}
            Err(mpsc::TrySendError::Disconnected(())) => {
                return Err(mpsc::TrySendError::Disconnected(job))
            }
            Err(mpsc::TrySendError::Full(())) => {
                // Reuse the expired job's wake token. Never drop a live read.
                let now = Instant::now();
                let reclaimed = [&mut self.dirs, &mut self.files].iter_mut().any(|jobs| {
                    if let Some(i) = jobs.iter().position(|queued| queued.2 <= now) {
                        jobs.remove(i);
                        return true;
                    }
                    false
                });
                if !reclaimed {
                    return Err(mpsc::TrySendError::Full(job));
                }
            }
        }
        if job.0["op"] == "read" {
            self.files.push_back(job);
        } else {
            self.dirs.push_back(job);
        }
        Ok(())
    }
    fn begin(&mut self, local: bool) -> Job {
        let job = self.next();
        if local {
            self.running = Some(volume(&job.0));
        }
        job
    }
    fn next(&mut self) -> Job {
        let dir = !self.dirs.is_empty() && (self.prefer_dir || self.files.is_empty());
        let job = if dir {
            self.dirs.pop_front().unwrap()
        } else {
            self.files.pop_front().unwrap()
        };
        // Dropping an expired request must not spend this class's turn.
        if Instant::now() < job.2 {
            self.prefer_dir = !dir;
        }
        job
    }
}
type Pool = Arc<Mutex<HashMap<String, Queue>>>;
static POOL: OnceLock<Pool> = OnceLock::new();
pub fn fetch(host: &str, q: &Value) -> Result<Value, String> {
    // A second local worker starts only on contention across volumes.
    let idle = Duration::from_secs(if host.is_empty() { 60 } else { 300 });
    dispatch(
        POOL.get_or_init(Default::default),
        host,
        q,
        idle,
        Pipe::start,
    )
}
fn dispatch(
    pool: &Pool,
    host: &str,
    q: &Value,
    idle: Duration,
    start: fn(&str) -> Result<Pipe, String>,
) -> Result<Value, String> {
    // The worker may replay once after a stale transport. No mutation ever
    // belongs on this queue, even if a future caller skips the outer check.
    if !matches!(q["op"].as_str(), Some("ls" | "read" | "terminalDir")) {
        return Err("此通道仅支持只读操作".into());
    }
    // Tree expansions and previews can already have waited in the UI queue.
    let timeout = |q: &Value| {
        if q["op"] == "read" {
            "文件读取超时，请重试"
        } else {
            "目录查询超时，请重试"
        }
    };
    let message = timeout(q);
    let waited = if matches!(q["op"].as_str(), Some("ls" | "read")) {
        q["queueWaitMs"].as_u64().unwrap_or(0)
    } else {
        0
    };
    let remaining = Duration::from_secs(25).saturating_sub(Duration::from_millis(waited));
    if remaining.is_zero() {
        return Err(message.into());
    }
    let deadline = Instant::now() + remaining;
    let (tx, rx) = mpsc::channel();
    let transport = host.to_owned();
    let root = host.is_empty().then(|| volume(q));
    let mut job = (q.clone(), tx, deadline);
    let mut map = pool.lock().unwrap();
    let (key, local_full) = match root {
        Some(root) => local_slot(&map, &root),
        None => (host, false),
    };
    if let Some(queue) = map.get_mut(key) {
        match queue.enqueue(job, local_full) {
            Ok(()) => {
                drop(map);
                return rx
                    .recv_timeout(deadline.saturating_duration_since(Instant::now()))
                    .map_err(|_| message)?;
            }
            Err(mpsc::TrySendError::Full(_)) => return Err("目录请求过多，请稍后重试".into()),
            Err(mpsc::TrySendError::Disconnected(j)) => job = j,
        }
    }
    if local_full {
        return Err("目录请求过多，请稍后重试".into());
    }
    let key = key.to_owned();
    let (mut queue, receive) = Queue::new();
    queue.push(job).map_err(error)?;
    map.insert(key.clone(), queue);
    drop(map);
    let pool = pool.clone();
    thread::spawn(move || {
        let mut pipe: Option<Pipe> = None;
        loop {
            // Keep the worker warm only when there is a connection to reuse.
            // A failed handshake should not reserve a thread for five minutes.
            let wait = if pipe.is_some() { idle } else { Duration::ZERO };
            let (q, reply, deadline) = match receive.recv_timeout(wait) {
                Ok(()) => pool
                    .lock()
                    .unwrap()
                    .get_mut(&key)
                    .unwrap()
                    .begin(transport.is_empty()),
                Err(_) => {
                    // Recheck under the dispatch lock before unregistering this worker.
                    let mut map = pool.lock().unwrap();
                    match receive.try_recv() {
                        Ok(()) => map.get_mut(&key).unwrap().begin(transport.is_empty()),
                        Err(_) => {
                            map.remove(&key);
                            break;
                        }
                    }
                }
            };
            let mut result = Err(timeout(&q).into());
            let tries = if pipe.is_some() { 2 } else { 1 };
            for _ in 0..tries {
                if Instant::now() >= deadline || CLOSING.load(Ordering::Acquire) {
                    break;
                }
                if pipe.is_none() {
                    match start(&transport) {
                        Ok(p) => pipe = Some(p),
                        Err(e) => {
                            result = Err(e);
                            break;
                        }
                    }
                }
                match pipe.as_mut().unwrap().call(
                    &q,
                    deadline
                        .saturating_duration_since(Instant::now())
                        .min(Duration::from_secs(20)),
                ) {
                    Ok(v) => {
                        result = match v["error"].as_str() {
                            Some(e) => Err(e.into()),
                            None => Ok(v["data"].clone()),
                        };
                        break;
                    }
                    Err(e) => {
                        pipe = None;
                        result = Err(e)
                    }
                }
            }
            if transport.is_empty() {
                pool.lock().unwrap().get_mut(&key).unwrap().running = None;
            }
            let _ = reply.send(result);
        }
    });
    rx.recv_timeout(deadline.saturating_duration_since(Instant::now()))
        .map_err(|_| message)?
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn search_registry_bounds_and_expires_entries_without_evicting_live_requests() {
        let mut registry = Searches::default();
        for i in 0..16 {
            registry.begin(&i.to_string()).unwrap();
        }
        assert!(registry.begin("overflow").is_err());
        for i in 0..512 {
            registry.cancel(&format!("cancel-{i}"));
        }
        assert_eq!(registry.recent.len(), 128);
        registry.cancel("0");
        assert!(registry.live["0"].load(Ordering::Acquire));
        assert!(!registry.live["1"].load(Ordering::Acquire));
        registry.live.remove("0");
        for (_, at, _) in &mut registry.recent {
            *at -= Duration::from_secs(91);
        }
        assert!(!registry
            .begin("cancel-511")
            .unwrap()
            .load(Ordering::Acquire));
        assert!(registry.recent.is_empty());
    }

    #[test]
    fn search_queued_and_late_cancel_do_not_touch_other_ids() {
        let a = json!({"op":"search", "searchId":"queued"});
        let b = json!({"op":"search", "searchId":"another"});
        let first = Search::register(&a).unwrap();
        assert!(Search::register(&a).is_err());
        let second = Search::register(&b).unwrap();
        cancel_search(&a);
        cancel_search(&a);
        assert_eq!(first.execute(&a).unwrap()["reason"], "cancelled");
        cancel_search(&a);
        assert!(!Search::register(&a).unwrap().cancelled());
        assert!(!second.cancelled());
        assert!(Search::register(&json!({"searchId":"a".repeat(65)})).is_err());
        assert!(Search::register(&json!({"searchId":""})).is_err());
    }

    #[test]
    fn search_cancel_closes_stdin_and_bounds_stalled_writes() {
        for blocked in [false, true] {
            let q = json!({"op":"search", "searchId":format!("writer-{blocked}")});
            let guard = Search::register(&q).unwrap();
            let mark =
                std::env::temp_dir().join(format!("wb-ready-{}-{blocked}", std::process::id()));
            let mut cmd = local(if blocked {
                "import sys,time; open(sys.argv[1],'x').close(); time.sleep(30)"
            } else {
                "import sys; assert sys.stdin.buffer.readline()==b'query\\n'; open(sys.argv[1],'x').close(); assert sys.stdin.buffer.read()==b''; print('eof')"
            });
            cmd.arg(&mark);
            let data = if blocked {
                vec![0; 1024 * 1024]
            } else {
                b"query\n".to_vec()
            };
            let worker =
                thread::spawn(move || run_inner(cmd, data, Duration::from_secs(8), Some(&guard)));
            let limit = Instant::now() + Duration::from_secs(5);
            while !mark.exists() && Instant::now() < limit {
                thread::sleep(Duration::from_millis(10));
            }
            let started = Instant::now();
            cancel_search(&q);
            let result = worker.join().unwrap();
            std::fs::remove_file(&mark).unwrap();
            assert!(started.elapsed() < Duration::from_secs(3));
            if blocked {
                assert!(result.unwrap_err().contains("超时"));
            } else {
                assert_eq!(String::from_utf8(result.unwrap()).unwrap().trim(), "eof");
            }
        }
    }

    fn local(code: &str) -> Command {
        let mut command = Command::new("python.exe");
        command.args(["-I", "-u", "-c", code]);
        command
    }
    fn fake_search(host: &str, len: usize, mode: &str) -> Command {
        let mut cmd = local(
            r#"import sys,os,json,time
host,size,mode=sys.argv[1:]
assert mode=='search-stream'
print('example SSH welcome banner')
if host=='blocked':
    open(os.environ['WB_READY'],'x').close()
    time.sleep(30)
assert len(sys.stdin.buffer.read(int(size)))==int(size)
for raw in sys.stdin.buffer:
    q=json.loads(raw)
    assert q['host']==host and q['op']=='search'
    if q['term']=='wait':
        open(q['mark'],'x').close()
        assert sys.stdin.buffer.read()==b''
        open(q['mark']+'.eof','x').close()
    if q['term']=='hang': time.sleep(30)
    if q['term']=='error':
        print('WB:'+json.dumps({'error':'bad scope'}))
        continue
    print('WB:'+json.dumps({'data':[os.getpid(),host,q['term']]}))
    if q['term']=='exit': break
"#,
        );
        cmd.args([host, &len.to_string(), mode]);
        if host == "blocked" {
            cmd.env("WB_READY", search_mark(host));
        }
        cmd
    }
    fn search_mark(host: &str) -> std::path::PathBuf {
        std::env::temp_dir().join(format!("wb-search-{}-{host}", std::process::id()))
    }
    fn wait_for_search(check: impl Fn() -> bool) {
        for _ in 0..250 {
            if check() {
                return;
            }
            thread::sleep(Duration::from_millis(10));
        }
        panic!("search helper did not reach expected state");
    }

    fn mock_search(
        pool: &SearchPool,
        host: &str,
        term: &str,
        budget: Duration,
    ) -> Result<Value, String> {
        let mut q = json!({"op":"search","host":host,"searchId":format!("ssh-{host}-{term}"),"term":term,"mark":search_mark(host)});
        if host == "blocked" {
            q["body"] = json!("x".repeat(1024 * 1024));
        }
        Search::register(&q)
            .unwrap()
            .remote(&q, pool, Duration::from_secs(1), budget, fake_search)
    }

    #[test]
    fn ssh_search_stream_matches_host_and_honors_eof() {
        let mut p = Pipe::spawn(command_for("", HELPER.len(), "search-stream")).unwrap();
        p.requests.send(HELPER.to_vec()).unwrap();
        let q =
            json!({"op":"search","root":env!("CARGO_MANIFEST_DIR"),"scope":"src","term":"host.py"});
        let budget = Duration::from_secs(5);
        for term in ["host.py", "remote.rs"] {
            let mut q = q.clone();
            q["term"] = json!(term);
            let reply = p.call(&q, budget).unwrap();
            assert_eq!(reply["data"]["items"][0][0], format!("src/{term}"));
        }
        let p = Pipe::spawn(command_for("", HELPER.len(), "search-stream")).unwrap();
        let mut bytes = HELPER.to_vec();
        serde_json::to_writer(&mut bytes, &q).unwrap();
        bytes.push(b'\n');
        p.requests.send(bytes).unwrap();
        drop(p.requests);
        let reply = p.lines.recv_timeout(budget).unwrap();
        let value: Value = serde_json::from_str(&reply[3..]).unwrap();
        assert_eq!(value["data"]["reason"], "cancelled");
        assert!(matches!(
            p.lines.recv_timeout(budget),
            Err(mpsc::RecvTimeoutError::Disconnected)
        ));
    }

    #[test]
    fn ssh_search_reuses_one_host() {
        let pool = SearchPool::default();
        for op in ["save", "ls", "start", "read", "poll"] {
            let q = json!({"op":op,"host":"mock-a","searchId":"denied"});
            let denied = Search::register(&q).unwrap().remote(
                &q,
                &pool,
                Duration::from_secs(1),
                Duration::from_secs(2),
                fake_search,
            );
            assert!(denied.unwrap_err().contains("搜索参数"));
            assert!(pool.lock().unwrap().is_none());
        }
        let call = |host: &str, term: &str| {
            mock_search(&pool, host, term, Duration::from_secs(6)).unwrap()
        };
        let first = call("mock-a", "camera");
        assert_eq!(
            mock_search(&pool, "mock-a", "error", Duration::from_secs(5)).unwrap_err(),
            "bad scope"
        );
        let second = call("mock-a", "驱动");
        assert_eq!(second, json!([first[0], "mock-a", "驱动"]));
        let other = call("mock-b", "exit");
        assert_eq!(other[1], "mock-b");
        assert!(!children()
            .lock()
            .unwrap()
            .contains_key(&(first[0].as_u64().unwrap() as u32)));
        let next = call("mock-b", "recover");
        assert_ne!(other[0], next[0]);
        assert_eq!(next[2], "recover");
        let id = next[0].as_u64().unwrap() as u32;
        wait_for_search(|| {
            pool.lock().unwrap().is_none() && !children().lock().unwrap().contains_key(&id)
        });
    }

    #[test]
    fn ssh_search_cancels_active_and_queued_requests() {
        for host in ["reading", "blocked"] {
            let pool = SearchPool::default();
            let active = pool.clone();
            let mark = search_mark(host);
            let worker =
                thread::spawn(move || mock_search(&active, host, "wait", Duration::from_secs(8)));
            wait_for_search(|| mark.exists());
            let queued = pool.clone();
            let waiting = thread::spawn(move || {
                mock_search(&queued, "other", "queued", Duration::from_secs(8))
            });
            wait_for_search(|| {
                searches()
                    .lock()
                    .unwrap()
                    .live
                    .contains_key("ssh-other-queued")
            });
            cancel_search(&json!({"searchId":"ssh-other-queued"}));
            assert!(waiting.join().unwrap().unwrap().is_null());
            let started = Instant::now();
            cancel_search(&json!({"searchId":format!("ssh-{host}-wait")}));
            assert!(worker.join().unwrap().unwrap().is_null());
            if host == "reading" {
                wait_for_search(|| mark.with_extension("eof").exists());
                std::fs::remove_file(mark.with_extension("eof")).unwrap();
            }
            let next = mock_search(&pool, "other", "next", Duration::from_secs(5)).unwrap();
            assert_eq!(next[2], "next");
            eprintln!("{host} cancel and restart: {:?}", started.elapsed());
            assert!(started.elapsed() < Duration::from_secs(3));
            std::fs::remove_file(mark).unwrap();
        }
    }

    #[test]
    fn cancelled_search_still_returns_null_when_its_slot_is_reclaimed() {
        let (wake, _rx) = mpsc::sync_channel(SEARCH_QUEUE_LIMIT);
        let pool = Arc::new(Mutex::new(Some(SearchQueue {
            wake,
            jobs: VecDeque::new(),
        })));
        let queued = pool.clone();
        let waiting = thread::spawn(move || {
            mock_search(&queued, "reclaimed", "slot", Duration::from_secs(5))
        });
        wait_for_search(|| !pool.lock().unwrap().as_ref().unwrap().jobs.is_empty());
        {
            let mut slot = pool.lock().unwrap();
            let queue = slot.as_mut().unwrap();
            let job = || SearchJob {
                q: Value::Null,
                flag: Default::default(),
                deadline: Instant::now() + Duration::from_secs(5),
                reply: mpsc::channel().0,
            };
            for _ in 1..SEARCH_QUEUE_LIMIT {
                queue.push(job()).unwrap();
            }
            cancel_search(&json!({"searchId":"ssh-reclaimed-slot"}));
            queue.push(job()).unwrap();
        }
        assert_eq!(waiting.join().unwrap(), Ok(Value::Null));
    }

    #[test]
    fn search_queue_reclaims_stale_jobs_in_order_without_losing_wakes() {
        let (wake, rx) = mpsc::sync_channel(SEARCH_QUEUE_LIMIT);
        let mut queue = SearchQueue {
            wake,
            jobs: VecDeque::new(),
        };
        let job = |i: usize| SearchJob {
            q: json!(i),
            flag: Default::default(),
            deadline: Instant::now() + Duration::from_secs(10),
            reply: mpsc::channel().0,
        };
        for i in 0..SEARCH_QUEUE_LIMIT {
            queue.push(job(i)).unwrap();
        }
        // A worker has woken but still needs the lock to dequeue its job.
        rx.try_recv().unwrap();
        assert!(queue.push(job(99)).unwrap_err().contains("过多"));
        queue.jobs[1].flag.store(true, Ordering::Release);
        queue.jobs[3].deadline = Instant::now();
        queue.push(job(SEARCH_QUEUE_LIMIT)).unwrap();
        queue.push(job(SEARCH_QUEUE_LIMIT + 1)).unwrap();
        assert_eq!(queue.jobs.pop_front().unwrap().q, 0);
        for i in (1..SEARCH_QUEUE_LIMIT + 2).filter(|&i| i != 1 && i != 3) {
            rx.try_recv().unwrap();
            assert_eq!(queue.jobs.pop_front().unwrap().q, i);
        }
        assert!(queue.jobs.is_empty() && rx.try_recv().is_err());
    }

    #[test]
    fn ssh_search_stalled_warm_pipe_uses_one_budget() {
        let pool = SearchPool::default();
        let first = mock_search(&pool, "budget", "first", Duration::from_secs(5)).unwrap();
        let id = first[0].as_u64().unwrap() as u32;
        let now = Instant::now();
        assert!(
            mock_search(&pool, "budget", "hang", Duration::from_millis(200))
                .unwrap_err()
                .contains("超时")
        );
        assert!(now.elapsed() < Duration::from_secs(2));
        wait_for_search(|| !children().lock().unwrap().contains_key(&id));
    }
    fn echo(_: &str) -> Result<Pipe, String> {
        Pipe::spawn(local(
            r#"import sys, json, os
for line in sys.stdin:
    print("WB:"+json.dumps({"data":[os.getpid(),json.loads(line)["n"]]}))
"#,
        ))
    }
    #[test]
    fn local_read_requests_use_the_queue_without_routing_search_or_writes() {
        let root = env!("CARGO_MANIFEST_DIR");
        for (op, path) in [("ls", "src"), ("read", "src/host.py")] {
            let expired = json!({"op":op,"root":root,"path":path,"queueWaitMs":25000});
            assert!(matches!(crate::request(expired), Err(e) if e.contains("超时")));
        }
        let query = json!({"op":"search","root":root,"scope":"src","term":"host.py"});
        assert_eq!(crate::request(query).unwrap()["items"][0][0], "src/host.py");
        for op in ["search", "save", "start", "poll"] {
            assert!(fetch("", &json!({"op":op})).unwrap_err().contains("只读"));
        }
    }

    #[test]
    fn volume_hint_is_lexical_and_keeps_windows_aliases_together() {
        let hint = |root: &str| volume(&json!({"root":root}));
        for path in [r"Q:\", "q:/x", r"\\?\Q:\board"] {
            assert_eq!(hint(path), "Q");
        }
        for path in [
            r"\\LAB\板卡 A\drivers",
            "//lab/板卡 A/out",
            r"\\?\UNC\lab\板卡 a\src",
        ] {
            assert_eq!(hint(path), "lab/板卡 a");
        }
        assert_ne!(hint(r"\\lab\share"), hint(r"\\lab\other"));
        for path in ["", r"Q:relative", r"\relative", r"\\.\COM1", "~"] {
            assert_eq!(hint(path), "");
        }
    }

    #[test]
    fn local_slots_share_capacity_and_reuse_idle_workers() {
        let mut map = HashMap::new();
        let (mut a, _hold_a) = Queue::new();
        let (mut b, _hold_b) = Queue::new();
        let [first, second] = LOCAL_KEYS;
        map.insert(second.to_owned(), b);
        assert_eq!(local_slot(&map, "W"), (second, false));
        b = map.remove(second).unwrap();
        a.running = Some("Q".into());
        b.running = Some("W".into());
        let deadline = Instant::now() + Duration::from_secs(25);
        for n in 0..QUEUE_LIMIT {
            let q = if n < 24 { &mut a } else { &mut b };
            q.push((json!({"op":"ls","n":n}), mpsc::channel().0, deadline))
                .unwrap();
        }
        map.insert(first.to_owned(), a);
        map.insert(second.to_owned(), b);
        assert_eq!(local_slot(&map, "Q"), (first, true));
        assert_eq!(local_slot(&map, "W"), (second, true));
        assert_eq!(local_slot(&map, "Z"), (second, true));
        let pool = Arc::new(Mutex::new(map));
        let err = dispatch(
            &pool,
            "",
            &json!({"op":"ls","root":"Z:/dir"}),
            Duration::from_secs(1),
            |_| panic!("must not spawn a third worker"),
        );
        assert!(err.unwrap_err().contains("过多"));
        let mut map = pool.lock().unwrap();
        let q = map.get_mut(second).unwrap();
        q.dirs[0].2 = Instant::now();
        q.enqueue(
            (
                json!({"op":"read","root":"Z:/dir"}),
                mpsc::channel().0,
                deadline,
            ),
            true,
        )
        .unwrap();
        assert_eq!(q.dirs.len() + q.files.len(), 8);
        assert_eq!(local_slot(&map, "Z"), (second, true));
    }

    #[test]
    fn unrelated_local_volume_bypasses_busy_worker() {
        let pool = Pool::default();
        // Simulate a worker with an outstanding request. Its wake token is
        // deliberately not consumed, so no real volume or network is touched.
        let (mut blocked, _held) = Queue::new();
        let pending = json!({"op":"ls","root":r"W:\board"});
        blocked
            .push((
                pending,
                mpsc::channel().0,
                Instant::now() + Duration::from_secs(5),
            ))
            .unwrap();
        pool.lock().unwrap().insert("".into(), blocked);
        let call = |root: &str, op: &str| {
            dispatch(
                &pool,
                "",
                &json!({"op":op,"root":root,"n":root,"queueWaitMs":23000}),
                Duration::from_secs(5),
                |host| {
                    assert!(host.is_empty());
                    echo(host)
                },
            )
        };
        let first = call(r"Q:\other", "ls").unwrap();
        for root in [r"\\demo\share\dir", "E:/project", r"\\?\V:\drivers"] {
            let reply = call(root, "read").unwrap();
            assert_eq!(reply[0], first[0]);
            assert_eq!(reply[1], root);
        }
        assert_eq!(pool.lock().unwrap().len(), 2);
    }

    #[test]
    fn local_and_named_workers_do_not_share_a_pipe() {
        let pool = Pool::default();
        let call = |host: &str, n: i32| {
            dispatch(
                &pool,
                host,
                &json!({"op":"ls","n":n}),
                Duration::from_secs(5),
                echo,
            )
            .unwrap()
        };
        let local = call("", 0);
        let named = call("local", 1);
        assert_ne!(local[0], named[0]);
        assert_eq!(call("", 2), json!([local[0], 2]));
        assert_eq!(call("local", 3), json!([named[0], 3]));
    }

    #[test]
    fn local_stream_ignores_python_startup_customizations() {
        let cmd = helper_command("", HELPER.len(), true);
        let args: Vec<_> = cmd.get_args().collect();
        assert!(args.iter().any(|s| *s == "-I"));
        assert!(args.iter().any(|s| *s == "-S"));
    }

    #[test]
    fn helper_accepts_large_source_and_multiple_requests() {
        let mut source = HELPER.to_vec();
        source.resize(source.len() + 65536, b' ');
        for host in ["", "example"] {
            let cmd = helper_command(host, source.len(), true);
            assert!(cmd.get_args().map(|s| s.len()).sum::<usize>() < 512);
        }
        let mut pipe = Pipe::spawn(helper_command("", source.len(), true)).unwrap();
        pipe.requests.send(source).unwrap();
        let timeout = Duration::from_secs(5);
        let q = json!({"op":"ls", "root":env!("CARGO_MANIFEST_DIR"), "path":"src", "extra":"目录"});
        let once: Value = serde_json::from_slice(&run_helper("", &q).unwrap()).unwrap();
        assert!(once["data"]["items"]
            .as_array()
            .unwrap()
            .iter()
            .any(|v| v[0] == "host.py"));
        assert_eq!(pipe.call(&q, timeout).unwrap(), once);
        let here = json!({"op":"terminalDir", "root":env!("CARGO_MANIFEST_DIR"), "path":"src"});
        let dir = pipe.call(&here, timeout).unwrap();
        assert_eq!(
            std::path::Path::new(dir["data"].as_str().unwrap()),
            std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src")
        );
        assert!(pipe.call(&json!({"op":"save"}), timeout).unwrap()["error"].is_string());
        assert_eq!(pipe.call(&q, timeout).unwrap(), once);
    }

    #[test]
    fn truncated_source_is_not_executed() {
        let data = b"print('ok')".to_vec();
        let cmd = helper_command("", data.len() + 1, false);
        assert!(run(cmd, data, Duration::from_secs(5)).is_err());
    }
    #[test]
    fn read_queue_reconnects_mid_page_without_losing_revision() {
        use std::sync::atomic::AtomicU32;
        static ID: AtomicU32 = AtomicU32::new(0);
        static STARTS: AtomicU32 = AtomicU32::new(0);
        fn record(_: &str) -> Result<Pipe, String> {
            let p = Pipe::start("")?;
            STARTS.fetch_add(1, Ordering::Relaxed);
            ID.store(p._child.0, Ordering::Release);
            Ok(p)
        }
        let pool = Pool::default();
        let call = |q: &Value| dispatch(&pool, "paged", q, Duration::from_secs(5), record);
        let mut q = json!({"op":"ls","root":env!("CARGO_MANIFEST_DIR"),"path":"src","limit":1});
        let first = call(&q).unwrap();
        assert!(first["total"].as_u64().unwrap() >= 2);
        let id = ID.load(Ordering::Acquire);
        {
            let mut children = children().lock().unwrap();
            let child = children.get_mut(&id).unwrap();
            child.kill().unwrap();
            child.wait().unwrap();
        }
        q["revision"] = first["revision"].clone();
        q["offset"] = json!(1);
        let second = call(&q).unwrap();
        assert_eq!(STARTS.load(Ordering::Relaxed), 2);
        assert_eq!(second["offset"], 1);
        assert_ne!(first["items"], second["items"]);
        assert_eq!(first["revision"], second["revision"]);
        q["revision"] = json!("invalid");
        assert!(call(&q).unwrap_err().contains("变化"));
        q["revision"] = first["revision"].clone();
        assert_eq!(second, call(&q).unwrap());
        assert_eq!(STARTS.load(Ordering::Relaxed), 2);
    }

    #[test]
    fn one_session_per_host_and_idle_reaper() {
        let pool = Pool::default();
        let workers: Vec<_> = (0..8)
            .map(|n| {
                let pool = pool.clone();
                thread::spawn(move || {
                    let response = dispatch(
                        &pool,
                        "local",
                        &json!({"op":"read","n":n}),
                        Duration::from_millis(300),
                        echo,
                    )
                    .unwrap();
                    assert_eq!(response[1], n);
                    response[0].as_u64().unwrap() as u32
                })
            })
            .collect();
        let ids: Vec<_> = workers.into_iter().map(|t| t.join().unwrap()).collect();
        assert!(ids.iter().all(|x| x == &ids[0]));
        for _ in 0..100 {
            if pool.lock().unwrap().is_empty() && !children().lock().unwrap().contains_key(&ids[0])
            {
                return;
            }
            thread::sleep(Duration::from_millis(20));
        }
        panic!("idle worker was not removed")
    }
    #[test]
    fn timeout_covers_blocked_stdin_and_stdout() {
        let start = Instant::now();
        let result = run(
            local("import time; time.sleep(30)"),
            vec![42; 1024 * 1024],
            Duration::from_millis(300),
        );
        assert!(result.unwrap_err().contains("超时"));
        assert!(start.elapsed() < Duration::from_secs(5));
    }
    #[test]
    fn stream_timeout_includes_write_and_releases_process() {
        let mut pipe = Pipe::spawn(local("import time; time.sleep(30)")).unwrap();
        let id = pipe._child.0;
        let result = pipe.call(&json!({"n":"x".repeat(262144)}), Duration::from_millis(200));
        assert!(result.unwrap_err().contains("超时"));
        drop(pipe);
        assert!(!children().lock().unwrap().contains_key(&id));
    }
    #[test]
    fn joins_large_pipes_without_deadlock() {
        let data = vec![1; 1024 * 1024];
        let out=run(local("import sys; sys.stderr.write('x'*1000000);sys.stdout.buffer.write(sys.stdin.buffer.read())"),data.clone(),Duration::from_secs(5)).unwrap();
        assert_eq!(out.len(), data.len());
        assert_eq!(out, data);
    }

    #[test]
    fn shutdown_stops_all_helpers() {
        // Use our own test executable so the global shutdown state cannot race
        // with the other tests in the suite.
        if std::env::var_os("WORKBENCH_SHUTDOWN_TEST").is_none() {
            let status = Command::new(std::env::current_exe().unwrap())
                .args(["--exact", "remote::tests::shutdown_stops_all_helpers"])
                .env("WORKBENCH_SHUTDOWN_TEST", "1")
                .creation_flags(0x08000000)
                .status()
                .unwrap();
            assert!(status.success());
            return;
        }
        let root = env!("CARGO_MANIFEST_DIR");
        let mut local_id = None;
        for (op, path) in [
            ("ls", "src"),
            ("read", "src/host.py"),
            ("terminalDir", "src"),
        ] {
            let q = json!({"op":op,"root":root,"path":path});
            let reply = crate::request(q.clone()).unwrap();
            let expected = crate::unpack(run_helper("", &q).unwrap()).unwrap();
            assert_eq!(reply, expected);
            let map = children().lock().unwrap();
            assert_eq!(map.len(), 1);
            let id = *map.keys().next().unwrap();
            assert_eq!(*local_id.get_or_insert(id), id);
        }
        let first = echo("a").unwrap();
        let other = echo("b").unwrap();
        assert_eq!(children().lock().unwrap().len(), 3);
        let pool = SEARCH_POOL.get_or_init(Default::default);
        mock_search(pool, "shutdown", "ready", Duration::from_secs(5)).unwrap();
        assert_eq!(children().lock().unwrap().len(), 4);
        let mark = search_mark("shutdown");
        let active =
            thread::spawn(move || mock_search(pool, "shutdown", "wait", Duration::from_secs(5)));
        wait_for_search(|| mark.exists());
        shutdown();
        assert!(active.join().unwrap().is_err());
        assert!(pool.lock().unwrap().is_none());
        std::fs::remove_file(mark).unwrap();
        assert!(mock_search(pool, "shutdown", "new", Duration::from_secs(5)).is_err());
        assert!(children().lock().unwrap().is_empty());
        for pipe in [first, other] {
            assert!(matches!(
                pipe.lines.recv_timeout(Duration::from_secs(2)),
                Err(mpsc::RecvTimeoutError::Disconnected)
            ));
        }
        assert!(echo("c").is_err());
    }

    fn mock_stream(_: &str) -> Result<Pipe, String> {
        Pipe::spawn(local(
            r#"import sys, json, os
for line in sys.stdin:
    q=json.loads(line)
    n=q["n"]
    if n=="delayed":
        import time
        time.sleep(1)
    if n=="garbled": print("WB:invalid")
    elif n=="missing": print("WB:{}")
    elif n=="null": print('WB:{"data":null}')
    elif n=="baderror": print('WB:{"error":42}')
    elif n=="both": print('WB:{"error":"confused","data":123}')
    elif n=="file": print('WB:{"error":"No such file"}')
    else:
        print("WB:"+json.dumps({"data":[os.getpid(),n]}))
        if n=="disconnect": break
"#,
        ))
    }
    fn mock_call(pool: &Pool, n: &str) -> Result<Value, String> {
        dispatch(
            pool,
            "mock",
            &json!({"op":"ls","n":n}),
            Duration::from_millis(500),
            mock_stream,
        )
    }
    #[test]
    fn expired_preview_does_not_open_a_connection() {
        let pool = Pool::default();
        let expired = dispatch(
            &pool,
            "mock",
            &json!({"op":"read", "n":"expired", "queueWaitMs":25000}),
            Duration::from_millis(500),
            mock_stream,
        );
        assert_eq!(expired.unwrap_err(), "文件读取超时，请重试");
        assert!(pool.lock().unwrap().is_empty());
    }
    #[test]
    fn queued_directory_cannot_reset_its_deadline() {
        let pool = Pool::default();
        let expired = dispatch(
            &pool,
            "mock",
            &json!({"op":"ls", "n":"expired", "queueWaitMs":25000}),
            Duration::from_millis(500),
            mock_stream,
        );
        assert_eq!(expired.unwrap_err(), "目录查询超时，请重试");
        assert!(pool.lock().unwrap().is_empty());
        // A one-second reply cannot fit in the remaining 200 ms.
        let delayed = dispatch(
            &pool,
            "mock",
            &json!({"op":"ls", "n":"delayed", "queueWaitMs":24800}),
            Duration::from_millis(500),
            mock_stream,
        );
        assert!(delayed.is_err());
        assert_eq!(mock_call(&pool, "next").unwrap()[1], "next");
    }
    #[test]
    fn read_connection_recovers_without_replaying_application_failures() {
        let pool = Pool::default();
        let first = mock_call(&pool, "disconnect").unwrap();
        let recovered = mock_call(&pool, "recovered").unwrap();
        assert_eq!(recovered[1], "recovered");
        assert_ne!(first[0], recovered[0]);
        assert_eq!(mock_call(&pool, "file").unwrap_err(), "No such file");
        assert_eq!(mock_call(&pool, "next").unwrap()[0], recovered[0]);
    }
    #[test]
    fn invalid_responses_do_not_pollute_subsequent_requests() {
        let pool = Pool::default();
        for entry in ["garbled", "missing", "both", "null", "baderror"] {
            assert!(mock_call(&pool, entry).is_err(), "accepted {entry}");
            assert_eq!(mock_call(&pool, "ok").unwrap()[1], "ok")
        }
    }
    #[test]
    fn read_only_pool_rejects_all_other_operations() {
        let pool = Pool::default();
        for op in ["start", "save", "poll", "", "show"] {
            let result = dispatch(
                &pool,
                "mock",
                &json!({"op":op,"n":1}),
                Duration::from_secs(1),
                mock_stream,
            );
            assert!(result.is_err(), "operation {op} forwarded");
        }
        assert!(pool.lock().unwrap().is_empty());
    }
    #[test]
    fn failed_connection_releases_its_worker_without_the_idle_delay() {
        let pool = Pool::default();
        let err = dispatch(
            &pool,
            "offline",
            &json!({"op":"ls"}),
            Duration::from_secs(300),
            |_| Err("unavailable".into()),
        )
        .unwrap_err();
        assert_eq!(err, "unavailable");
        for _ in 0..100 {
            if pool.lock().unwrap().is_empty() {
                return;
            }
            thread::sleep(Duration::from_millis(5));
        }
        panic!("empty worker still registered for an offline host");
    }

    #[test]
    fn files_and_directories_alternate_without_changing_order_within_class() {
        let (mut queue, rx) = Queue::new();
        let take = |queue: &mut Queue| {
            rx.try_recv().unwrap();
            queue.next().0["n"].as_u64().unwrap()
        };
        let deadline = Instant::now() + Duration::from_secs(25);
        for n in 0..10 {
            let op = if n < 6 { "ls" } else { "read" };
            queue
                .push((json!({"op":op,"n":n}), mpsc::channel().0, deadline))
                .unwrap();
        }
        for expected in [6, 0, 7, 1, 8, 2, 9, 3, 4, 5] {
            assert_eq!(take(&mut queue), expected);
        }
        assert!(rx.try_recv().is_err());
    }

    #[test]
    fn expired_requests_do_not_delay_the_next_live_request_of_the_same_class() {
        let (mut queue, rx) = Queue::new();
        let expired = Instant::now();
        let live = expired + Duration::from_secs(25);
        for (op, n, deadline) in [
            ("ls", 0, expired),
            ("read", 1, expired),
            ("ls", 2, live),
            ("read", 3, live),
            ("terminalDir", 4, live),
            ("read", 5, live),
        ] {
            queue
                .push((json!({"op":op,"n":n}), mpsc::channel().0, deadline))
                .unwrap();
        }
        for expected in [1, 3, 0, 2, 5, 4] {
            rx.try_recv().unwrap();
            assert_eq!(queue.next().0["n"], expected);
        }
        assert!(rx.try_recv().is_err());
    }

    #[test]
    fn full_queue_reuses_expired_slots_without_dropping_live_reads() {
        let (mut queue, rx) = Queue::new();
        let live = Instant::now() + Duration::from_secs(25);
        for n in 0..32 {
            let deadline = if n == 5 { Instant::now() } else { live };
            queue
                .push((json!({"op":"ls","n":n}), mpsc::channel().0, deadline))
                .unwrap();
        }
        queue
            .push((json!({"op":"read","n":32}), mpsc::channel().0, live))
            .unwrap();
        for expected in std::iter::once(32).chain((0..32).filter(|n| *n != 5)) {
            rx.try_recv().unwrap();
            assert_eq!(queue.next().0["n"], expected);
        }
        assert!(rx.try_recv().is_err());
    }

    #[test]
    fn full_queue_fails_fast_and_replacement_worker_recovers() {
        let pool = Pool::default();
        let (mut queue, rx) = Queue::new();
        for n in 0..32 {
            queue
                .push((
                    json!({"op":if n%2==0 {"ls"} else {"read"}}),
                    mpsc::channel().0,
                    Instant::now() + Duration::from_secs(25),
                ))
                .unwrap();
        }
        pool.lock().unwrap().insert("mock".into(), queue);
        let now = Instant::now();
        assert!(mock_call(&pool, "waiting").unwrap_err().contains("过多"));
        assert!(now.elapsed() < Duration::from_secs(1));
        drop(rx);
        assert_eq!(mock_call(&pool, "next").unwrap()[1], "next");
    }
}
