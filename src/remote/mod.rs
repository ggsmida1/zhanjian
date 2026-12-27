mod git_pool;
mod pipe;
mod process;
mod read_pool;
mod search;
mod ssh_config;
mod transfer;

use crate::error;
use process::{diagnostics, mark_closing, terminate_all_children, Tracked};
use serde_json::Value;
use std::{
    io::{Read, Write},
    os::windows::process::CommandExt,
    process::{ChildStdin, Command, Stdio},
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};

pub use git_pool::{fetch_git, git_operation};
pub use process::closing;
pub use read_pool::{fetch, prewarm_last_host};
pub use search::{cancel_search, Search};
pub use ssh_config::aliases;
pub use transfer::{download_build, transfer, transfer_control, transfer_list};

pub(super) const HELPER: &[u8] = include_bytes!("../host.py");

pub fn shutdown() {
    mark_closing();
    transfer::cancel_all_transfers();
    search::clear_pool();
    git_pool::clear_pool();
    terminate_all_children();
}

pub fn run(cmd: Command, data: Vec<u8>, timeout: Duration) -> Result<Vec<u8>, String> {
    run_inner(cmd, data, timeout, None)
}

pub(super) fn run_inner(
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
    let (errors, stderr_done) = diagnostics(err);
    let (tx, rx) = mpsc::channel();
    // Move the writer to a mailbox after the request line is complete. Dropping
    // the receiver sends EOF even when cancellation raced the handoff.
    let (keep, mut held) = if search.is_some() {
        let (send, recv) = mpsc::channel::<ChildStdin>();
        (Some(send), Some(recv))
    } else {
        (None, None)
    };
    let (sent, written) = mpsc::channel();
    thread::spawn(move || {
        let result = input.write_all(&data);
        if result.is_ok() {
            if let Some(keep) = keep {
                let _ = keep.send(input);
            }
        }
        let _ = sent.send(result);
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
                // A helper may exit zero without draining stdin. Do not acknowledge
                // a truncated request even if its response looks valid.
                written
                    .recv_timeout(remaining()?)
                    .map_err(|_| msg)?
                    .map_err(|e| format!("请求未完整发送，请先核实执行状态：{e}"))?;
                return Ok(bytes);
            }
            let _ = stderr_done.recv_timeout(Duration::from_millis(80));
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

// Keep helper size out of Windows' command line limit. The exact byte count
// leaves the next JSON request untouched in the same buffered input stream.
pub(super) fn helper_command(host: &str, len: usize, stream: bool) -> Command {
    command_for(host, len, if stream { "stream" } else { "" })
}

pub(super) fn command_for(host: &str, len: usize, mode: &str) -> Command {
    let bootstrap = format!(
        "import sys;src=sys.stdin.buffer.read({len});exec(src) if len(src)=={len} else sys.exit('incomplete helper')"
    );
    if host.is_empty() {
        let mut cmd = Command::new("python.exe");
        // The helper uses only the standard library. Skip site hooks and
        // bytecode writes that slow startup or print to stdout.
        cmd.args(["-S", "-I", "-B", "-u", "-c", &bootstrap]);
        if !mode.is_empty() {
            cmd.arg(mode);
        }
        return cmd;
    }
    let mut script = format!("python3 -S -I -B -u -c \"{bootstrap}\"");
    if !mode.is_empty() {
        script.push(' ');
        script.push_str(mode);
    }
    let mut cmd = Command::new("ssh.exe");
    cmd.env("WB_SSH", "1");
    cmd.args([
        "-T",
        "-o",
        "BatchMode=yes",
        "-o",
        "ClearAllForwardings=yes",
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

#[cfg(test)]
mod tests;
