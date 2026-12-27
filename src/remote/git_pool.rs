use super::{
    pipe::{read_reply, Job, Pipe, StartPipe},
    process::closing,
    read_pool::QUEUE_LIMIT,
};
use crate::valid;
use serde_json::Value;
use std::{
    collections::VecDeque,
    sync::{mpsc, Arc, Mutex, OnceLock},
    thread,
    time::{Duration, Instant},
};

// Independent of both the directory workers and the cancellable search.
// All hosts share three Git workers and one bounded queue. Prefer interactive
// work and warm hosts, but let the oldest job through after three bypasses.
pub(super) const GIT_BUDGET: Duration = Duration::from_secs(75);
pub(super) const GIT_TIMEOUT: &str = "Git 查询超时，请检查连接";
const GIT_EXTRA_INTERACTIVE: usize = 8;
const GIT_MAX_BYPASSES: usize = 3;

pub(super) type GitPool = Arc<Mutex<GitQueue>>;
pub(super) static GIT_POOL: OnceLock<GitPool> = OnceLock::new();

pub(super) fn clear_pool() {
    if let Some(pool) = GIT_POOL.get() {
        *pool.lock().unwrap() = GitQueue::default();
    }
}

#[derive(Default)]
pub(super) struct GitQueue {
    pub(super) workers: [GitWorker; 3],
    pub(super) pending: VecDeque<Job>,
    bypasses: usize,
}

#[derive(Default)]
pub(super) enum GitWorker {
    #[default]
    Free,
    Busy,
    Idle(String, mpsc::Sender<Job>),
}

fn interactive_git(q: &Value) -> bool {
    match q["op"].as_str() {
        Some("status") => q["interactive"].as_bool() == Some(true),
        Some("history" | "repos" | "show" | "diff" | "blame") => {
            q["prefetch"].as_bool() != Some(true)
        }
        _ => true,
    }
}

impl GitQueue {
    fn prune_expired(&mut self, now: Instant) {
        if self.pending.front().is_some_and(|j| j.2 <= now) {
            self.bypasses = 0;
        }
        self.pending.retain(|job| job.2 > now);
    }

    pub(super) fn enqueue(&mut self, host: &str, job: Job) -> Result<Option<(usize, Job)>, String> {
        let now = Instant::now();
        if job.2 <= now {
            return Err(GIT_TIMEOUT.into());
        }
        // Reuse the same host first, then fill a vacancy, then evict an
        // idle connection to a different host. Never share a pipe across hosts.
        let slot = self
            .workers
            .iter()
            .position(|w| matches!(w, GitWorker::Idle(h, _) if h == host))
            .or_else(|| {
                self.workers
                    .iter()
                    .position(|w| matches!(w, GitWorker::Free))
            })
            .or_else(|| {
                self.workers
                    .iter()
                    .position(|w| matches!(w, GitWorker::Idle(..)))
            });
        if let Some(i) = slot {
            if let GitWorker::Idle(_, wake) =
                std::mem::replace(&mut self.workers[i], GitWorker::Busy)
            {
                return Ok(wake.send(job).err().map(|e| (i, e.0)));
            }
            return Ok(Some((i, job)));
        }
        self.prune_expired(now);
        // Leave room for clicks when background scans fill the normal queue.
        let limit = if interactive_git(&job.0) {
            QUEUE_LIMIT + GIT_EXTRA_INTERACTIVE
        } else {
            QUEUE_LIMIT
        };
        if self.pending.len() >= limit {
            return Err("Git 查询过多，请稍后重试".into());
        }
        self.pending.push_back(job);
        Ok(None)
    }

    pub(super) fn pop_next(&mut self, current_host: &str) -> Option<Job> {
        self.prune_expired(Instant::now());
        if self.pending.len() <= 1 || self.bypasses >= GIT_MAX_BYPASSES {
            self.bypasses = 0;
            return self.pending.pop_front();
        }
        let pick = self
            .pending
            .iter()
            .position(|j| interactive_git(&j.0) && j.0["host"].as_str() == Some(current_host))
            .or_else(|| self.pending.iter().position(|j| interactive_git(&j.0)))
            .or_else(|| {
                self.pending
                    .iter()
                    .position(|j| j.0["host"].as_str() == Some(current_host))
            })
            .unwrap_or(0);
        self.bypasses = if pick == 0 { 0 } else { self.bypasses + 1 };
        self.pending.remove(pick)
    }
}

pub(super) fn git_write(q: &Value) -> bool {
    matches!(
        q["op"].as_str(),
        Some("switch" | "stageFiles" | "unstageFiles" | "commitStaged")
    )
}

pub fn git_operation(q: &Value) -> bool {
    git_write(q)
        || matches!(
            q["op"].as_str(),
            Some("repos" | "status" | "history" | "diff" | "show" | "branches" | "blame")
        )
}

pub fn fetch_git(q: &Value) -> Result<Value, String> {
    let result = dispatch_git(
        GIT_POOL.get_or_init(Default::default),
        q,
        Duration::from_secs(300),
        GIT_BUDGET,
        Pipe::start_git,
    );
    match result {
        Err(e) if git_write(q) && e == GIT_TIMEOUT => {
            Err("Git 写入超时，结果未确认，请先核对当前仓库".into())
        }
        other => other,
    }
}

pub(super) fn dispatch_git(
    pool: &GitPool,
    q: &Value,
    idle: Duration,
    budget: Duration,
    start: StartPipe,
) -> Result<Value, String> {
    let host = q["host"].as_str().unwrap_or("");
    if host.is_empty() || !git_operation(q) {
        return Err("此通道仅支持远程 Git 操作".into());
    }
    valid(host)?;
    let deadline = Instant::now() + budget;
    let (tx, rx) = mpsc::channel();
    let mut queue = pool.lock().unwrap();
    if closing() {
        return Err("工作台正在退出".into());
    }
    let spawn = queue.enqueue(host, (q.clone(), tx, deadline))?;
    if let Some((i, job)) = spawn {
        let pool = pool.clone();
        // Roll back the reservation before another caller can queue behind
        // a worker that never started.
        if let Err(e) = thread::Builder::new().spawn(move || git_worker(pool, i, job, idle, start)) {
            queue.workers[i] = GitWorker::Free;
            return Err(format!("无法启动 Git 工作线程：{e}"));
        }
    }
    drop(queue);
    rx.recv_timeout(deadline.saturating_duration_since(Instant::now()))
        .map_err(|_| GIT_TIMEOUT)?
}

pub(super) fn git_worker(pool: GitPool, i: usize, mut job: Job, idle: Duration, start: StartPipe) {
    let mut pipe = None;
    let mut host = String::new();
    loop {
        let (q, reply, deadline) = job;
        let result = if Instant::now() >= deadline {
            // The job may expire between dequeue and wakeup. Keep the old host.
            Err(GIT_TIMEOUT.into())
        } else {
            let requested = q["host"].as_str().unwrap();
            if host != requested {
                pipe = None;
                host = requested.to_owned();
            }
            // A helper panic must discard its pipe without stranding this
            // worker's Busy slot or replaying a possibly completed write.
            let mut current = pipe.take();
            let request = &q;
            let name = host.as_str();
            let result = match std::panic::catch_unwind(move || {
                let result = read_reply(
                    &mut current, name, request, deadline, GIT_BUDGET, GIT_TIMEOUT, start,
                );
                (current, result)
            }) {
                Ok((cached, result)) => {
                    pipe = cached;
                    result
                }
                Err(_) if git_write(&q) => Err("Git 写入结果未确认，请先核对当前仓库".into()),
                Err(_) => Err("Git 查询中断，请重试".into()),
            };
            // Startup can consume the last of a queued job's budget before
            // its first write. Never offer that unconfirmed pipe for reuse.
            if Instant::now() >= deadline {
                pipe = None;
                Err(GIT_TIMEOUT.into())
            } else {
                result
            }
        };
        let mut queue = pool.lock().unwrap();
        if closing() {
            return;
        }
        if let Some(next) = queue.pop_next(&host) {
            drop(queue);
            job = next;
            let _ = reply.send(result);
            continue;
        }
        if pipe.is_none() {
            queue.workers[i] = GitWorker::Free;
            let _ = reply.send(result);
            return;
        }
        // Publish availability before replying so a sequential caller reuses us.
        let (wake, rx) = mpsc::channel();
        queue.workers[i] = GitWorker::Idle(host.clone(), wake);
        drop(queue);
        let _ = reply.send(result);
        job = match rx.recv_timeout(idle) {
            Ok(next) => next,
            Err(_) => {
                pipe = None;
                // Enqueue may have claimed this worker while the pipe was closing.
                let mut queue = pool.lock().unwrap();
                match rx.try_recv() {
                    Ok(next) => next,
                    Err(_) => {
                        queue.workers[i] = GitWorker::Free;
                        return;
                    }
                }
            }
        };
    }
}
