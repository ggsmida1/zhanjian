use super::{
    pipe::{read_reply, Job, Pipe, StartPipe},
    process::closing,
};
use crate::{error, valid};
use serde_json::Value;
use std::{
    collections::{HashMap, VecDeque},
    sync::{mpsc, Arc, Mutex, OnceLock},
    thread,
    time::{Duration, Instant},
};

pub(super) const QUEUE_LIMIT: usize = 32;
// Neither internal queue label can be an SSH hostname. They must never be
// passed to Pipe::start: both workers run the same isolated local command.
pub(super) const LOCAL_KEYS: [&str; 2] = ["", "\0"];

// A scheduling hint only. Never resolve paths or query a possibly slow drive.
pub(super) fn volume(q: &Value) -> String {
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

pub(super) fn local_slot(map: &HashMap<String, Queue>, root: &str) -> (&'static str, bool) {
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

// One wake token per queued job. Always enqueue/dequeue under the pool lock,
// never hold the lock while waiting on a token or doing IO. Keep one worker
// per SSH host or local slot and alternate classes under contention, FIFO within each class.
pub(super) struct Queue {
    wake: mpsc::SyncSender<()>,
    pub(super) files: VecDeque<Job>,
    pub(super) dirs: VecDeque<Job>,
    prefer_dir: bool,
    pub(super) running: Option<String>,
}

impl Queue {
    pub(super) fn new() -> (Self, mpsc::Receiver<()>) {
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

    pub(super) fn push(&mut self, job: Job) -> Result<(), mpsc::TrySendError<Job>> {
        self.enqueue(job, false)
    }

    pub(super) fn enqueue(&mut self, job: Job, local_full: bool) -> Result<(), mpsc::TrySendError<Job>> {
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

    pub(super) fn next(&mut self) -> Job {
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

pub(super) type Pool = Arc<Mutex<HashMap<String, Queue>>>;
static POOL: OnceLock<Pool> = OnceLock::new();

#[cfg(not(test))]
fn prewarm_host_path() -> Option<std::path::PathBuf> {
    std::env::var_os("LOCALAPPDATA")
        .map(|base| std::path::PathBuf::from(base).join("local.bsp.workbench").join("prewarm_host"))
}

#[cfg(not(test))]
fn remember_root_host(host: &str) {
    let Some(path) = prewarm_host_path() else {
        return;
    };
    if host.is_empty() {
        let _ = std::fs::remove_file(path);
        return;
    }
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let _ = std::fs::write(path, host.as_bytes());
}

#[cfg(test)]
fn remember_root_host(_host: &str) {}

pub fn prewarm_last_host() {
    #[cfg(not(test))]
    {
        let Some(path) = prewarm_host_path() else {
            return;
        };
        let Ok(raw) = std::fs::read_to_string(path) else {
            return;
        };
        let host = raw.trim();
        if !host.is_empty() && valid(host).is_ok() {
            prewarm_pool(
                POOL.get_or_init(Default::default),
                host,
                Duration::from_secs(300),
                Pipe::start,
            );
        }
    }
}

pub(super) fn prewarm_pool(pool: &Pool, host: &str, idle: Duration, start: StartPipe) {
    if host.is_empty() || closing() || valid(host).is_err() {
        return;
    }
    let mut map = pool.lock().unwrap();
    if closing() || map.contains_key(host) {
        return;
    }
    let key = host.to_owned();
    let (queue, receive) = Queue::new();
    map.insert(key.clone(), queue);
    drop(map);
    spawn_read_worker(pool.clone(), key.clone(), key, receive, idle, start, true);
}

pub fn fetch(host: &str, q: &Value) -> Result<Value, String> {
    // A second local worker starts only on contention across volumes.
    let idle = Duration::from_secs(if host.is_empty() { 60 } else { 300 });
    let result = dispatch(
        POOL.get_or_init(Default::default),
        host,
        q,
        idle,
        Pipe::start,
    );
    if result.is_ok()
        && q["op"] == "ls"
        && q["path"].as_str().unwrap_or("").is_empty()
        && q["dirsOnly"].as_bool() != Some(true)
    {
        remember_root_host(host);
    }
    result
}

fn read_timeout(q: &Value) -> &'static str {
    if q["op"] == "read" {
        "文件读取超时，请重试"
    } else {
        "目录查询超时，请重试"
    }
}

pub(super) fn dispatch(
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
    let message = read_timeout(q);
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
    if closing() {
        return Err("工作台正在退出".into());
    }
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
    spawn_read_worker(pool.clone(), key, transport, receive, idle, start, false);
    rx.recv_timeout(deadline.saturating_duration_since(Instant::now()))
        .map_err(|_| message)?
}

fn spawn_read_worker(
    pool: Pool,
    key: String,
    transport: String,
    receive: mpsc::Receiver<()>,
    idle: Duration,
    start: StartPipe,
    warm_up: bool,
) {
    thread::spawn(move || {
        let mut pipe: Option<Pipe> = if warm_up && !closing() {
            start(&transport).ok()
        } else {
            None
        };
        let mut served = false;
        loop {
            // Keep the worker warm only when there is a connection to reuse.
            // A failed handshake should not reserve a thread for five minutes.
            let wait = if pipe.is_some() {
                if warm_up && !served {
                    idle.min(Duration::from_secs(60))
                } else {
                    idle
                }
            } else {
                Duration::ZERO
            };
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
            served = true;
            let result = read_reply(
                &mut pipe,
                &transport,
                &q,
                deadline,
                Duration::from_secs(20),
                read_timeout(&q),
                start,
            );
            if transport.is_empty() {
                pool.lock().unwrap().get_mut(&key).unwrap().running = None;
            }
            let _ = reply.send(result);
        }
    });
}
