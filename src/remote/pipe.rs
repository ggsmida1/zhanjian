use super::{
    command_for, git_pool::git_write, helper_command, process::{closing, diagnostics, Tracked},
    search::{SEARCH_POLL, SEARCH_TIMEOUT}, HELPER,
};
use crate::error;
use serde_json::Value;
use std::{
    io::{BufRead, BufReader, Read, Write},
    os::windows::process::CommandExt,
    process::{Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Arc, Mutex,
    },
    thread,
    time::{Duration, Instant},
};

pub(super) type Job = (Value, mpsc::Sender<Result<Value, String>>, Instant);
pub(super) type StartPipe = fn(&str) -> Result<Pipe, String>;

// Both queues can reclaim a pending job without sending a fresh wake.
// Track receiver lifetime independently of try_send and queue capacity.
pub(super) struct WakeSender {
    tx: mpsc::SyncSender<()>,
    worker: std::sync::Weak<()>,
}

impl WakeSender {
    pub(super) fn disconnected(&self) -> bool {
        self.worker.strong_count() == 0
    }

    pub(super) fn notify(&self) -> Result<(), mpsc::TrySendError<()>> {
        self.tx.try_send(())
    }
}

pub(super) struct WakeReceiver {
    rx: mpsc::Receiver<()>,
    _alive: Arc<()>,
}

impl std::ops::Deref for WakeReceiver {
    type Target = mpsc::Receiver<()>;

    fn deref(&self) -> &Self::Target {
        &self.rx
    }
}

pub(super) fn wake_channel(limit: usize) -> (WakeSender, WakeReceiver) {
    let (tx, rx) = mpsc::sync_channel(limit);
    let alive = Arc::new(());
    let worker = Arc::downgrade(&alive);
    (WakeSender { tx, worker }, WakeReceiver { rx, _alive: alive })
}

type WriteRequest = (Vec<u8>, Option<mpsc::Sender<()>>);

pub(super) struct Pipe {
    pub(super) _child: Tracked,
    pub(super) requests: mpsc::Sender<WriteRequest>,
    pub(super) lines: mpsc::Receiver<Vec<u8>>,
    errors: Arc<Mutex<Vec<u8>>>,
    stderr_done: mpsc::Receiver<()>,
}

impl Pipe {
    pub(super) fn start(host: &str) -> Result<Self, String> {
        Self::with_helper(helper_command(host, HELPER.len(), true))
    }

    pub(super) fn start_git(host: &str) -> Result<Self, String> {
        Self::with_helper(command_for(host, HELPER.len(), "git-stream"))
    }

    pub(super) fn with_helper(command: Command) -> Result<Self, String> {
        let pipe = Self::spawn(command)?;
        pipe.requests
            .send((HELPER.to_vec(), None))
            .map_err(|_| pipe.failure_message(Instant::now()))?;
        Ok(pipe)
    }

    pub(super) fn spawn(mut cmd: Command) -> Result<Self, String> {
        let mut proc = cmd
            .creation_flags(0x08000000)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(error)?;
        let mut input = proc.stdin.take().unwrap();
        let mut reader = BufReader::new(proc.stdout.take().unwrap());
        let (errors, stderr_done) = diagnostics(proc.stderr.take().unwrap());
        let child = Tracked::add(proc)?;
        // Also bound the write when a remote helper stops consuming input.
        let (requests, rx) = mpsc::channel::<WriteRequest>();
        thread::spawn(move || {
            for (bytes, written) in rx {
                if input.write_all(&bytes).is_err() {
                    break;
                }
                if let Some(ack) = written {
                    let _ = ack.send(());
                }
            }
        });
        let (tx, lines) = mpsc::sync_channel(2);
        thread::spawn(move || {
            // Read raw bytes so non-UTF-8 SSH login banners or MOTDs before
            // "WB:" never terminate the stdout reader early.
            let mut buf = Vec::new();
            loop {
                buf.clear();
                // Drain non-protocol lines without buffering an entire SSH banner.
                let prefix = reader.by_ref().take(3).read_until(b'\n', &mut buf);
                if matches!(prefix, Ok(0) | Err(_)) {
                    break;
                }
                if buf != b"WB:" {
                    if !buf.ends_with(b"\n") && reader.skip_until(b'\n').is_err() {
                        break;
                    }
                    continue;
                }
                // EOF can return valid JSON without the frame terminator.
                // Do not acknowledge a write on that interrupted transport.
                if reader.read_until(b'\n', &mut buf).is_err() || !buf.ends_with(b"\n") {
                    break;
                }
                if tx.send(std::mem::take(&mut buf)).is_err() {
                    break;
                }
            }
        });
        Ok(Self {
            _child: child,
            requests,
            lines,
            errors,
            stderr_done,
        })
    }

    fn failure_message(&self, deadline: Instant) -> String {
        // A closing helper may flush stderr just after stdout. A stalled one
        // must not extend the request's budget while we wait for diagnostics.
        let left = deadline.saturating_duration_since(Instant::now());
        let _ = self
            .stderr_done
            .recv_timeout(left.min(Duration::from_millis(80)));
        let msg = String::from_utf8_lossy(&self.errors.lock().unwrap())
            .trim()
            .to_owned();
        if msg.is_empty() {
            "只读请求中断或超时，请重试".into()
        } else {
            msg
        }
    }

    pub(super) fn call(&mut self, q: &Value, timeout: Duration) -> Result<Value, String> {
        self.call_inner(q, timeout, None)
    }

    pub(super) fn call_inner(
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
        let (ack, written) = mpsc::channel();
        if Instant::now() >= deadline || self.requests.send((data, Some(ack))).is_err() {
            return Err(self.failure_message(deadline));
        }
        // The helper and request share one ordered writer. A reply is only
        // usable once the entire request reached stdin, within the same budget.
        self.receive(&written, deadline, cancel)?;
        let line = self.receive(&self.lines, deadline, cancel)?;
        let reply: Value = serde_json::from_slice(&line[3..]).map_err(error)?;
        match (reply.get("data"), reply.get("error")) {
            (Some(data), None) if !data.is_null() => Ok(reply),
            (None, Some(Value::String(_))) => Ok(reply),
            _ => Err("只读请求响应格式不正确，请重试".into()),
        }
    }

    fn receive<T>(
        &self,
        receiver: &mpsc::Receiver<T>,
        deadline: Instant,
        cancel: Option<&AtomicBool>,
    ) -> Result<T, String> {
        loop {
            let wait = if let Some(flag) = cancel {
                if flag.load(Ordering::Acquire) {
                    return Err("搜索已取消".into());
                }
                deadline
                    .checked_duration_since(Instant::now())
                    .ok_or(SEARCH_TIMEOUT)?
                    .min(SEARCH_POLL)
            } else {
                deadline.saturating_duration_since(Instant::now())
            };
            match receiver.recv_timeout(wait) {
                Err(mpsc::RecvTimeoutError::Timeout) if cancel.is_some() => continue,
                Ok(value) => return Ok(value),
                Err(_) => return Err(self.failure_message(deadline)),
            }
        }
    }
}

// Only a read failing on a previously used pipe permits one retry.
// A valid WB error is the final answer, even if the pipe was reused.
pub(super) fn read_reply(
    cached: &mut Option<Pipe>,
    host: &str,
    q: &Value,
    deadline: Instant,
    per_call: Duration,
    timeout: &str,
    start: StartPipe,
) -> Result<Value, String> {
    loop {
        if closing() || Instant::now() >= deadline {
            return Err(timeout.into());
        }
        let reused = cached.is_some();
        if !reused {
            *cached = Some(start(host)?);
        }
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() || closing() {
            // A slow launch can exhaust the budget before the first request.
            // Never park that unconfirmed process in the idle pool.
            if !reused {
                *cached = None;
            }
            return Err(timeout.into());
        }
        match cached.as_mut().unwrap().call(q, left.min(per_call)) {
            Ok(mut v) => {
                return match v["error"].as_str() {
                    Some(e) => Err(e.into()),
                    None => Ok(v["data"].take()),
                };
            }
            Err(e) => {
                *cached = None;
                if git_write(q) {
                    return Err(format!("连接中断，Git 写入结果未确认，请先核对仓库状态。{e}"));
                }
                if !reused {
                    return Err(e);
                }
            }
        }
    }
}
