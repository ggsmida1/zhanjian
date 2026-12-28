use super::{
    command_for,
    pipe::{wake_channel, Pipe, WakeReceiver, WakeSender},
    process::closing,
    run_inner, HELPER,
};
use crate::{error, unpack, valid};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, VecDeque},
    process::Command,
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Arc, Mutex, OnceLock,
    },
    thread,
    time::{Duration, Instant},
};

// A cancel IPC can overtake its search, or arrive just after the response.
// Keep only a short bounded history. Live entries always have a guard.
#[derive(Default)]
pub(super) struct Searches {
    pub(super) live: HashMap<String, Arc<AtomicBool>>,
    pub(super) recent: VecDeque<(String, Instant, bool)>, // true for early cancellation
}

impl Searches {
    pub(super) fn expire(&mut self) {
        while self
            .recent
            .front()
            .is_some_and(|(_, at, _)| at.elapsed() >= Duration::from_secs(90))
        {
            self.recent.pop_front();
        }
    }

    pub(super) fn remember(&mut self, id: &str, early: bool) {
        if self.recent.len() >= 128 {
            self.recent.pop_front();
        }
        self.recent
            .push_back((id.to_owned(), Instant::now(), early));
    }

    pub(super) fn cancel(&mut self, id: &str) {
        self.expire();
        if let Some(flag) = self.live.get(id) {
            flag.store(true, Ordering::Release);
        } else if !self.recent.iter().any(|(k, _, _)| k == id) {
            self.remember(id, true);
        }
    }

    pub(super) fn begin(&mut self, id: &str) -> Result<Arc<AtomicBool>, String> {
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

pub(super) fn searches() -> &'static Mutex<Searches> {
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

    pub(super) fn cancelled(&self) -> bool {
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
        unpack(run_inner(cmd, data, Duration::from_secs(75), Some(self))?)
    }

    pub(super) fn remote(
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
        if slot.as_ref().is_some_and(|queue| queue.wake.disconnected()) {
            slot.take();
        }
        let queue = slot.get_or_insert_with(|| {
            let (tx, rx) = wake_channel(SEARCH_QUEUE_LIMIT);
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

// Searches have their own single worker. A slow scan cannot delay ls/read.
// The budget includes queueing, helper startup and one stale-pipe recovery.
pub(super) type SearchPool = Arc<Mutex<Option<SearchQueue>>>;
pub(super) const SEARCH_QUEUE_LIMIT: usize = 16;
pub(super) static SEARCH_POOL: OnceLock<SearchPool> = OnceLock::new();
pub(super) type SearchCommand = fn(&str, usize, &str) -> Command;
pub(super) const SEARCH_TIMEOUT: &str = "搜索请求超时，请检查连接";
pub(super) const SEARCH_POLL: Duration = Duration::from_millis(25);

pub(super) fn clear_pool() {
    if let Some(pool) = SEARCH_POOL.get() {
        pool.lock().unwrap().take();
    }
}

pub(super) struct SearchQueue {
    pub(super) wake: WakeSender,
    pub(super) jobs: VecDeque<SearchJob>,
}

impl SearchQueue {
    pub(super) fn push(&mut self, job: SearchJob) -> Result<(), String> {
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
            self.wake.notify().map_err(|_| "搜索请求已关闭")?;
        }
        self.jobs.push_back(job);
        Ok(())
    }
}

pub(super) struct SearchJob {
    pub(super) q: Value,
    pub(super) flag: Arc<AtomicBool>,
    pub(super) deadline: Instant,
    pub(super) reply: mpsc::Sender<Result<Value, String>>,
}

pub(super) fn search_worker(
    pool: SearchPool,
    rx: WakeReceiver,
    idle: Duration,
    command: SearchCommand,
) {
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
                None => Pipe::with_helper(command(host, HELPER.len(), "search-stream"))?,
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
