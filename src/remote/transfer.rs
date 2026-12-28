use super::{
    command_for,
    process::{diagnostics, Tracked},
    run, HELPER,
};
use crate::{error, valid};
use serde_json::Value;
use std::{
    collections::HashMap,
    io::{BufRead, BufReader, Read, Write},
    os::windows::process::CommandExt,
    process::{ChildStdin, Command, Stdio},
    sync::{mpsc, Mutex, OnceLock},
    thread,
    time::{Duration, Instant},
};

const TRANSFER: &[u8] = include_bytes!("../transfer.py");
// A reserved ID is visible before the controller starts, but controls must
// not be written until its initial JSON request has been sent completely.
type Control = mpsc::SyncSender<u8>;
type TransferMap = Mutex<HashMap<String, Option<Control>>>;
static TRANSFERS: OnceLock<TransferMap> = OnceLock::new();

struct TransferSlot<'a> {
    jobs: &'a TransferMap,
    id: &'a str,
}

impl Drop for TransferSlot<'_> {
    fn drop(&mut self) {
        self.jobs.lock().unwrap().remove(self.id);
    }
}

// A full or stalled controller pipe must never block the IPC thread or the
// transfer registry. Each writer lives only as long as its controller.
fn control_writer(mut input: ChildStdin) -> Result<Control, String> {
    let (send, recv) = mpsc::sync_channel(32);
    thread::Builder::new()
        .spawn(move || {
            for byte in recv {
                if input.write_all(&[byte]).is_err() || byte == b'c' {
                    break;
                }
            }
        })
        .map_err(error)?;
    Ok(send)
}

fn send_control(slot: &mut Option<Control>, byte: u8) -> Result<(), String> {
    let closed = "传输尚未启动或已经结束";
    let sent = slot.as_ref().ok_or(closed)?.try_send(byte);
    if byte == b'c' {
        // The controller treats EOF as cancel. Dropping the only sender
        // guarantees EOF even when the bounded queue cannot fit another byte.
        slot.take();
    }
    match sent {
        Ok(()) => Ok(()),
        Err(mpsc::TrySendError::Full(b'c')) => Ok(()),
        Err(mpsc::TrySendError::Full(_)) => Err("传输控制繁忙，请稍后重试".into()),
        Err(mpsc::TrySendError::Disconnected(_)) => Err(closed.into()),
    }
}

pub(super) fn cancel_all_transfers() {
    // Give receivers a chance to remove the in-flight temporary file on exit.
    if let Some(jobs) = TRANSFERS.get() {
        for slot in jobs.lock().unwrap().values_mut() {
            let _ = send_control(slot, b'c');
        }
        let deadline = Instant::now() + Duration::from_millis(600);
        while !jobs.lock().unwrap().is_empty() && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(10));
        }
    }
}

fn transfer_request(q: &Value) -> Result<Vec<u8>, String> {
    // transfer.py reads at most 128 KiB per line, including the delimiter.
    let mut bytes = serde_json::to_vec(q).map_err(error)?;
    bytes.push(b'\n');
    if bytes.len() > 128 * 1024 {
        return Err("传输请求过大，请缩短路径后重试".into());
    }
    Ok(bytes)
}

pub fn transfer_list(host: &str, q: &Value) -> Result<Vec<u8>, String> {
    let mut data = TRANSFER.to_vec();
    data.extend(transfer_request(q)?);
    run(
        command_for(host, TRANSFER.len(), "list"),
        data,
        Duration::from_secs(45),
    )
}

pub fn transfer_control(q: &Value) -> Result<Value, String> {
    let byte = match q["control"].as_str() {
        Some("pause") => b'p',
        Some("resume") => b'r',
        Some("cancel") => b'c',
        _ => return Err("无效的传输操作".into()),
    };
    let mut jobs = TRANSFERS.get_or_init(Default::default).lock().unwrap();
    let slot = jobs
        .get_mut(q["id"].as_str().unwrap_or(""))
        .ok_or("传输尚未启动或已经结束")?;
    send_control(slot, byte)?;
    Ok(Value::Null)
}

pub fn transfer(q: &Value, progress: impl Fn(Value)) -> Result<Value, String> {
    let host = q["host"].as_str().ok_or("缺少主机")?;
    valid(host)?;
    let id = q["id"].as_str().ok_or("缺少传输编号")?;
    if id.is_empty()
        || host.is_empty()
        || !q["upload"].is_boolean()
        || !matches!(q["policy"].as_str(), Some("skip" | "overwrite" | "rename"))
    {
        return Err("无效的传输参数".into());
    }
    run_controller(command_for("", TRANSFER.len(), "controller"), id, q, progress)
}

fn controller_event(output: &mut impl BufRead) -> Result<Value, String> {
    // Only metadata crosses the controller channel. Allow for JSON escaping
    // of a 128 KiB request, but never accumulate an unlimited event.
    const EVENT_LIMIT: u64 = 1024 * 1024;
    let mut line = Vec::new();
    output
        .take(EVENT_LIMIT + 1)
        .read_until(b'\n', &mut line)
        .map_err(error)?;
    if line.len() as u64 > EVENT_LIMIT {
        return Err("传输控制响应过大".into());
    }
    if !line.ends_with(b"\n") {
        return Err("传输连接已断开".into());
    }
    serde_json::from_slice(&line).map_err(error)
}

fn run_controller(
    cmd: Command,
    id: &str,
    q: &Value,
    progress: impl Fn(Value),
) -> Result<Value, String> {
    run_controller_with_timeout(cmd, Duration::from_secs(45), id, q, progress)
}

fn run_controller_with_timeout(
    mut cmd: Command,
    startup: Duration,
    id: &str,
    q: &Value,
    progress: impl Fn(Value),
) -> Result<Value, String> {
    let jobs = TRANSFERS.get_or_init(Default::default);
    {
        let mut map = jobs.lock().unwrap();
        if map.contains_key(id) {
            return Err("重复的传输编号".into());
        }
        map.insert(id.into(), None);
    }
    let _slot = TransferSlot { jobs, id };
    let request = transfer_request(q)?;
    let mut proc = cmd
        .creation_flags(0x08000000)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(error)?;
    let mut input = proc.stdin.take().unwrap();
    let mut output = BufReader::new(proc.stdout.take().unwrap());
    let (errors, stderr_done) = diagnostics(proc.stderr.take().unwrap());
    let _child = Tracked::add(proc)?;
    // Bound the initial writes and first reply together. Tracked owns the
    // process until the end of this call, including when startup times out.
    let (tx, rx) = mpsc::channel();
    thread::Builder::new()
        .spawn(move || {
            let ready = (|| -> Result<_, String> {
                input.write_all(TRANSFER).map_err(error)?;
                input.write_all(&request).map_err(error)?;
                let first = controller_event(&mut output)?;
                Ok((input, output, first))
            })();
            let _ = tx.send(ready);
        })
        .map_err(error)?;
    let result = (|| {
        let (input, mut output, mut event) = rx.recv_timeout(startup).map_err(|e| match e {
            mpsc::RecvTimeoutError::Timeout => "传输控制器启动超时",
            mpsc::RecvTimeoutError::Disconnected => "传输连接已断开",
        })??;
        let mut pending = Some(input);
        loop {
            if let Some(message) = event["error"].as_str() {
                return Err(message.to_owned());
            }
            if event["result"].is_object() {
                return Ok(event["result"].clone());
            }
            // A terminal reply needs no control channel. Only an explicit
            // ready frame may switch from timed startup to streaming events.
            if let Some(input) = pending.take() {
                if event["ready"] != true {
                    return Err("传输控制器未确认就绪".into());
                }
                let controls = control_writer(input)?;
                jobs.lock().unwrap().insert(id.into(), Some(controls));
            }
            progress(event);
            event = controller_event(&mut output)?;
        }
    })();
    result.map_err(|message| {
        let _ = stderr_done.recv_timeout(Duration::from_millis(80));
        let bytes = errors.lock().unwrap();
        let details = String::from_utf8_lossy(&bytes);
        if details.is_empty() {
            message
        } else {
            format!("{message} · {}", details.trim())
        }
    })
}

#[cfg(test)]
#[test]
fn controller_startup_budget_covers_both_blocked_write_and_missing_ready() {
    let id = "startup-timeout";
    for consume in [false, true] {
        let mut cmd = Command::new("python.exe");
        let read = if consume {
            format!("sys.stdin.buffer.read({});sys.stdin.buffer.readline();", TRANSFER.len())
        } else {
            String::new()
        };
        cmd.args(["-I", "-u", "-c", &format!("import time,sys;{read}time.sleep(2)")]);
        let q = serde_json::json!({"padding":"x".repeat(100000)});
        let start = Instant::now();
        let err = run_controller_with_timeout(cmd, Duration::from_millis(250), id, &q, |_| {})
            .unwrap_err();
        assert!(err.contains("启动超时"), "{err}");
        assert!(start.elapsed() < Duration::from_millis(1500));
        assert!(!TRANSFERS.get().unwrap().lock().unwrap().contains_key(id));
    }
}

#[cfg(test)]
#[test]
fn malformed_controller_handshake_cannot_disable_the_startup_deadline() {
    let id = "invalid-handshake";
    for frame in [r#"{}"#, r#"{"ready":false}"#, r#"{"done":0,"total":10}"#] {
        let mut cmd = Command::new("python.exe");
        cmd.args(["-I", "-u", "-c", &format!(
            r#"import sys,time
sys.stdin.buffer.read({})
sys.stdin.buffer.readline()
print('{frame}')
time.sleep(2)
print('{{"result":{{}}}}')"#, TRANSFER.len()
        )]);
        let start = Instant::now();
        let forwarded = Mutex::new(Vec::new());
        let result = run_controller_with_timeout(
            cmd, Duration::from_millis(500), id, &serde_json::json!({}),
            |event| forwarded.lock().unwrap().push(event),
        );
        assert!(result.is_err(), "accepted {frame} after {:?}", start.elapsed());
        assert!(start.elapsed() < Duration::from_millis(1500));
        assert!(forwarded.into_inner().unwrap().is_empty());
        assert!(!TRANSFERS.get().unwrap().lock().unwrap().contains_key(id));
    }
}

#[cfg(test)]
#[test]
fn oversized_control_event_is_rejected_before_it_is_forwarded() {
    let mut cmd = Command::new("python.exe");
    cmd.args(["-I", "-u", "-c", &format!(
        r#"import sys
sys.stdin.buffer.read({})
sys.stdin.buffer.readline()
print('{{"progress":"' + 'x' * 1048576 + '"}}')
print('{{"result":{{}}}}')"#, TRANSFER.len()
    )]);
    let result = run_controller(cmd, "huge-event", &serde_json::json!({}), |_| {
        panic!("oversized event reached the UI")
    });
    assert!(result.unwrap_err().contains("过大"));
}

#[cfg(test)]
#[test]
fn controller_requires_a_terminated_result_and_releases_its_slot() {
    let id = "interrupted-result";
    for (suffix, complete) in [(r"", false), (r"\r\n", true), (r"\n", true)] {
        let mut cmd = Command::new("python.exe");
        cmd.args(["-I", "-u", "-c", &format!(
            r#"import sys
sys.stdin.buffer.read({})
sys.stdin.buffer.readline()
sys.stdout.buffer.write(b'{{"result":{{"verified":1}}}}{suffix}')"#, TRANSFER.len()
        )]);
        let result = run_controller(cmd, id, &serde_json::json!({}), |_| {});
        assert!(!TRANSFERS.get().unwrap().lock().unwrap().contains_key(id));
        if complete {
            assert_eq!(result.unwrap()["verified"], 1);
        } else {
            assert!(result.is_err(), "{result:?}");
        }
    }
}

#[cfg(test)]
#[test]
fn transfer_list_rejects_oversized_local_request_before_dispatch() {
    let q = serde_json::json!({"path":"a".repeat(128 * 1024)});
    assert!(matches!(transfer_list("", &q), Err(e) if e.contains("传输请求过大")));
}

#[cfg(test)]
#[test]
fn transfer_request_accounts_for_the_newline_and_utf8_bytes() {
    use serde_json::json;
    let limit = 128 * 1024;
    let id = "transfer-request-size";
    let mut q = json!({"source":"板"});
    let padding = limit - 1 - serde_json::to_vec(&q).unwrap().len();
    q["source"] = json!(format!("板{}", "a".repeat(padding)));
    let missing = || Command::new(std::env::temp_dir().join("missing-transfer-controller.exe"));
    let exact = transfer_request(&q).unwrap();
    assert_eq!(exact.len(), limit);
    assert!(exact.ends_with(b"\n"));
    q["source"] = json!(format!("板{}", "a".repeat(padding + 1)));
    let too_big = run_controller(missing(), id, &q, |_| {}).unwrap_err();
    assert!(too_big.contains("传输请求过大"), "{too_big}");
    assert!(!TRANSFERS.get().unwrap().lock().unwrap().contains_key(id));
}

#[cfg(test)]
#[test]
fn cancellation_closes_a_full_control_queue_and_preserves_order() {
    for capacity in [2, 3] {
        let (send, recv) = mpsc::sync_channel(capacity);
        let mut slot = Some(send);
        send_control(&mut slot, b'p').unwrap();
        send_control(&mut slot, b'r').unwrap();
        send_control(&mut slot, b'c').unwrap();
        assert!(slot.is_none());
        assert!(send_control(&mut slot, b'r').is_err());
        assert_eq!(recv.recv().unwrap(), b'p');
        assert_eq!(recv.recv().unwrap(), b'r');
        if capacity == 3 {
            assert_eq!(recv.recv().unwrap(), b'c');
        }
        assert!(matches!(recv.try_recv(), Err(mpsc::TryRecvError::Disconnected)));
    }
}

#[cfg(test)]
#[test]
fn blocked_transfer_control_cannot_stall_the_registry() {
    use serde_json::json;

    let id = "stalled-control";
    let mut cmd = Command::new("python.exe");
    cmd.args(["-I", "-u", "-c", &format!(
        r#"import sys,time
sys.stdin.buffer.read({})
sys.stdin.buffer.readline()
print('{{"ready":true}}')
time.sleep(2)
print('{{"result":{{}}}}')"#, TRANSFER.len()
    )]);
    let pause = json!({"id":id, "control":"pause"});
    let outcome = Mutex::new(None);
    run_controller(cmd, id, &json!({}), |_| {
        let started = Instant::now();
        for _ in 0..131072 {
            if transfer_control(&pause).is_err() {
                let cancelled = transfer_control(&json!({"id":id, "control":"cancel"}));
                *outcome.lock().unwrap() = Some((started.elapsed(), cancelled));
                break;
            }
        }
    }).unwrap();
    let (elapsed, cancelled) = outcome.into_inner().unwrap().expect("no backpressure");
    assert!(elapsed < Duration::from_secs(1), "{elapsed:?}");
    assert_eq!(cancelled.unwrap(), Value::Null);
}

#[cfg(test)]
#[test]
fn duplicate_transfer_is_rejected_before_sending_any_request() {
    use serde_json::json;
    use std::os::windows::io::OwnedHandle;

    let id = "occupied-transfer";
    let jobs = TRANSFERS.get_or_init(Default::default);
    let (_reader, writer) = std::io::pipe().unwrap();
    let input = ChildStdin::from(OwnedHandle::from(writer));
    let controls = control_writer(input).unwrap();
    jobs.lock().unwrap().insert(id.into(), Some(controls));
    let missing = || Command::new(std::env::temp_dir().join("missing-transfer-controller.exe"));
    let result = run_controller(missing(), id, &json!({}), |_| {});
    assert!(jobs.lock().unwrap().remove(id).flatten().is_some());
    assert_eq!(result.unwrap_err(), "重复的传输编号");
    // A failed launch cannot occupy the slot forever.
    let launch = run_controller(missing(), id, &json!({}), |_| {});
    assert_ne!(launch.unwrap_err(), "重复的传输编号");
    assert!(!jobs.lock().unwrap().contains_key(id));
}

pub(super) fn is_windows_reserved_name(name: &str) -> bool {
    let stem = name.split('.').next().unwrap_or("").trim_end_matches(' ');
    let upper = stem.to_ascii_uppercase();
    if matches!(
        upper.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) {
        return true;
    }
    if let Some(rest) = upper.strip_prefix("COM").or_else(|| upper.strip_prefix("LPT")) {
        let mut chars = rest.chars();
        if let (Some(c), None) = (chars.next(), chars.next()) {
            return matches!(c, '0'..='9' | '¹' | '²' | '³');
        }
    }
    false
}

// Firmware can be several GiB. Keep it on the SSH pipe, out of JSON and WebView memory.
pub fn download_build(
    q: &Value,
    folder: &std::path::Path,
    progress: impl Fn(u64),
) -> Result<String, String> {
    let host = q["host"].as_str().ok_or("缺少主机")?;
    valid(host)?;
    let name = q["path"].as_str().unwrap_or("").rsplit('/').next().unwrap();
    let size = q["size"].as_u64().ok_or("无效的文件大小")?;
    if host.is_empty()
        || name.is_empty()
        || name == "."
        || name == ".."
        || name.ends_with(['.', ' '])
        || name.contains(['\\', ':', '*', '?', '"', '<', '>', '|'])
        || name.chars().any(char::is_control)
        || is_windows_reserved_name(name)
        || !folder.is_absolute()
        || !folder.is_dir()
    {
        return Err("请选择有效的远程文件和本地目录".into());
    }
    let dest = folder.join(name);
    let cmd = command_for(host, HELPER.len(), "build-download");
    receive_build_file(cmd, q, &dest, size, progress)
}

// Keep the deadline on the consumer. On timeout dropping Tracked terminates
// SSH and releases a blocked pipe reader, including before the first header.
struct DownloadReader {
    blocks: mpsc::Receiver<std::io::Result<Vec<u8>>>,
    current: std::io::Cursor<Vec<u8>>,
    eof: bool,
    idle: Duration,
}

impl DownloadReader {
    fn start(mut output: impl Read + Send + 'static, idle: Duration) -> Result<Self, String> {
        let (tx, blocks) = mpsc::sync_channel(1);
        thread::Builder::new()
            .spawn(move || {
                let mut buf = vec![0; 256 * 1024];
                loop {
                    match output.read(&mut buf) {
                        Ok(n) => {
                            if tx.send(Ok(buf[..n].to_vec())).is_err() || n == 0 {
                                break;
                            }
                        }
                        Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                        Err(e) => {
                            let _ = tx.send(Err(e));
                            break;
                        }
                    }
                }
            })
            .map_err(error)?;
        Ok(Self {
            blocks,
            current: std::io::Cursor::default(),
            eof: false,
            idle,
        })
    }
}

#[cfg(test)]
#[test]
fn download_reader_preserves_chunk_boundaries_and_repeat_eof() {
    let data: Vec<u8> = (0u8..=255).cycle().take(1024 * 1024 + 71).collect();
    let mut reader = DownloadReader::start(
        std::io::Cursor::new(data.clone()), Duration::from_secs(2),
    ).unwrap();
    let mut output = Vec::new();
    let mut buf = [0; 7919];
    loop {
        let n = reader.read(&mut buf).unwrap();
        if n == 0 {
            break;
        }
        output.extend_from_slice(&buf[..n]);
    }
    assert_eq!(output, data);
    assert_eq!(reader.read(&mut buf).unwrap(), 0);
}

impl Read for DownloadReader {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        use std::io::{Error, ErrorKind};
        if self.eof || buf.is_empty() {
            return Ok(0);
        }
        if self.current.position() == self.current.get_ref().len() as u64 {
            let block = self.blocks.recv_timeout(self.idle).map_err(|e| match e {
                mpsc::RecvTimeoutError::Timeout => Error::new(ErrorKind::TimedOut, "固件下载超时"),
                mpsc::RecvTimeoutError::Disconnected => Error::new(ErrorKind::BrokenPipe, "固件下载中断"),
            })??;
            self.eof = block.is_empty();
            self.current = std::io::Cursor::new(block);
        }
        self.current.read(buf)
    }
}

pub(super) fn receive_build_file(
    cmd: Command,
    q: &Value,
    dest: &std::path::Path,
    size: u64,
    progress: impl Fn(u64),
) -> Result<String, String> {
    receive_build_file_with_timeout(cmd, Duration::from_secs(75), q, dest, size, progress)
}

pub(super) fn receive_build_file_with_timeout(
    mut cmd: Command,
    idle: Duration,
    q: &Value,
    dest: &std::path::Path,
    size: u64,
    progress: impl Fn(u64),
) -> Result<String, String> {
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::{DELETE, FILE_GENERIC_WRITE};
    match dest.symlink_metadata() {
        Ok(_) => return Err("本地已存在同名文件，请另选目录".into()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(error(e)),
    }
    let mut proc = cmd
        .creation_flags(0x08000000)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(error)?;
    let mut input = proc.stdin.take().unwrap();
    let output = proc.stdout.take().unwrap();
    let (errors, stderr_done) = diagnostics(proc.stderr.take().unwrap());
    let child = Tracked::add(proc)?;
    let mut reader = BufReader::new(DownloadReader::start(output, idle)?);
    let mut payload = HELPER.to_vec();
    serde_json::to_writer(&mut payload, q).map_err(error)?;
    let (sent, written) = mpsc::channel();
    thread::spawn(move || {
        let _ = sent.send(input.write_all(&payload));
    });
    let expected = format!("WB:{size}\n");
    let mut matched = false;
    let mut banner_bytes = 0usize;
    let mut line = Vec::new();
    while banner_bytes < 64 * 1024 {
        line.clear();
        let n = reader
            .by_ref()
            // A buffer boundary is not a new line. Bound the entire preamble.
            .take((64 * 1024 - banner_bytes) as u64)
            .read_until(b'\n', &mut line)
            .map_err(error)?;
        if n == 0 {
            break;
        }
        banner_bytes += n;
        if line.starts_with(b"WB:") {
            // The first frame starts the binary payload. Never scan its bytes
            // for another header if the advertised size has changed.
            if line != expected.as_bytes() {
                return Err("远程文件大小已变化或响应无效，请刷新目录".into());
            }
            matched = true;
            break;
        }
    }
    if !matched {
        let _ = stderr_done.recv_timeout(Duration::from_millis(80));
        let detail = String::from_utf8_lossy(&errors.lock().unwrap())
            .trim()
            .to_owned();
        return Err(if detail.is_empty() {
            "无法读取远程文件，请刷新目录并检查连接".into()
        } else {
            format!("无法读取远程文件 · {detail}")
        });
    }
    let partial = dest.with_file_name(format!(
        ".workbench-{}-{}.part",
        std::process::id(),
        child.0
    ));
    // Keep the temporary file exclusive through publication. DELETE grants
    // this handle permission to rename or discard the file without reopening.
    let mut file = std::fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .access_mode(FILE_GENERIC_WRITE | DELETE)
        .share_mode(0)
        .open(&partial)
        .map_err(error)?;
    let result = (|| -> Result<(), String> {
        let mut buf = vec![0u8; 256 * 1024];
        let mut count = 0;
        let mut last = Instant::now();
        loop {
            let n = reader.read(&mut buf).map_err(error)?;
            if n == 0 {
                break;
            }
            count += n as u64;
            if count > size {
                return Err("下载期间文件已变化".into());
            }
            file.write_all(&buf[..n]).map_err(error)?;
            if last.elapsed() >= Duration::from_millis(250) {
                progress(count);
                last = Instant::now();
            }
        }
        progress(count);
        let end = Instant::now() + Duration::from_secs(10);
        while Instant::now() < end {
            if let Some(status) = child.check()? {
                if status.success() && count == size {
                    written
                        .recv_timeout(end.saturating_duration_since(Instant::now()))
                        .map_err(|_| "无法确认下载请求已发送")?
                        .map_err(|e| format!("下载请求未完整发送：{e}"))?;
                    file.sync_all().map_err(error)?;
                    return publish_build_file(&file, dest).map_err(error);
                }
                break;
            }
            thread::sleep(Duration::from_millis(25));
        }
        let _ = stderr_done.recv_timeout(Duration::from_millis(80));
        let detail = String::from_utf8_lossy(&errors.lock().unwrap())
            .trim()
            .to_owned();
        Err(if detail.is_empty() {
            "传输中断或远程文件已变化，请刷新后重试".into()
        } else {
            format!("传输中断 · {detail}")
        })
    })();
    if let Err(message) = result {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Storage::FileSystem::{
            FileDispositionInfo, SetFileInformationByHandle, FILE_DISPOSITION_INFO,
        };
        let info = FILE_DISPOSITION_INFO { DeleteFile: true };
        // Mark only the file we created for deletion when this handle closes.
        let removed = unsafe {
            SetFileInformationByHandle(
                file.as_raw_handle(),
                FileDispositionInfo,
                (&info as *const FILE_DISPOSITION_INFO).cast(),
                std::mem::size_of_val(&info) as u32,
            )
        };
        if removed == 0 {
            return Err(format!("{message} · 无法清理临时文件：{}", partial.display()));
        }
        return Err(message);
    }
    Ok(dest.display().to_string())
}

fn publish_build_file(file: &std::fs::File, dest: &std::path::Path) -> std::io::Result<()> {
    use std::mem::size_of;
    use std::os::windows::{ffi::OsStrExt, io::AsRawHandle};
    use windows_sys::Win32::Storage::FileSystem::{
        FileRenameInfo, SetFileInformationByHandle, FILE_RENAME_INFO,
    };

    let name: Vec<u16> = dest.as_os_str().encode_wide().collect();
    if name.contains(&0) || name.len() > 32767 {
        return Err(std::io::ErrorKind::InvalidInput.into());
    }
    let name_bytes = name.len() * size_of::<u16>();
    let size = size_of::<FILE_RENAME_INFO>() + name_bytes;
    // FILE_RENAME_INFO ends in a variable-length UTF-16 array. The buffer is
    // pointer-aligned, and zeroes leave ReplaceIfExists false and RootDirectory null.
    let mut storage = vec![0usize; size.div_ceil(size_of::<usize>())];
    let info = storage.as_mut_ptr().cast::<FILE_RENAME_INFO>();
    let renamed = unsafe {
        (*info).FileNameLength = name_bytes as u32;
        std::ptr::addr_of_mut!((*info).FileName)
            .cast::<u16>()
            .copy_from_nonoverlapping(name.as_ptr(), name.len());
        SetFileInformationByHandle(file.as_raw_handle(), FileRenameInfo, info.cast(), size as u32)
    };
    if renamed == 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(())
}
