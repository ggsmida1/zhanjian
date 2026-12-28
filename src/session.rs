use crate::{
    error,
    protocol::{parse_pty_size, IoAction},
    quote, remote, request, valid,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use portable_pty::{native_pty_system, CommandBuilder, MasterPty};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    io::{Read, Write},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    thread,
    time::{Duration, Instant},
};
use tauri::ipc::Channel;

pub(crate) type Recorder = Arc<Mutex<Option<std::fs::File>>>;
pub(crate) type Store = Arc<Mutex<HashMap<String, Session>>>;

pub(crate) struct Session {
    pub(crate) write: Arc<Mutex<Box<dyn Write + Send>>>,
    pub(crate) master: Option<Box<dyn MasterPty + Send>>,
    pub(crate) child: Option<Box<dyn portable_pty::ChildKiller + Send + Sync>>,
    pub(crate) stop: Arc<AtomicBool>,
    pub(crate) serial_released: Option<std::sync::mpsc::Receiver<()>>,
    pub(crate) recorder: Recorder,
    // Let the writer and master close first, then wake a still-blocked reader.
    pub(crate) reader: ReaderGuard,
}

pub(crate) struct TerminalReader {
    thread: thread::JoinHandle<()>,
    reading: Arc<Mutex<Option<Instant>>>,
}

impl TerminalReader {
    fn retry_cancel(&self, grace: Duration) -> bool {
        use std::os::windows::io::{AsRawHandle, RawHandle};
        #[link(name = "kernel32")]
        unsafe extern "system" {
            fn CancelSynchronousIo(thread: RawHandle) -> i32;
        }
        let reading = self.reading.lock().unwrap();
        if self.thread.is_finished() {
            return false;
        }
        let Some(start) = *reading else {
            // Explicit close sets stop before reaching here. Natural exit
            // still needs the reader to return from IPC and drain the pipe.
            return !grace.is_zero();
        };
        if start.elapsed() < grace {
            return true;
        }
        // SAFETY: the JoinHandle owns this exact thread's handle. While the
        // flag is locked, it cannot advance from ReadFile to a channel send.
        let ok = unsafe { CancelSynchronousIo(self.thread.as_raw_handle()) };
        // ERROR_NOT_FOUND if the thread has announced the read but not issued it.
        ok == 0 && std::io::Error::last_os_error().raw_os_error() == Some(1168)
    }
}

pub(crate) struct ReaderGuard(pub(crate) Option<TerminalReader>);

impl Drop for ReaderGuard {
    fn drop(&mut self) {
        if let Some(reader) = self.0.take().filter(|r| r.retry_cancel(Duration::ZERO)) {
            let _ = thread::Builder::new().spawn(move || {
                for _ in 0..64 {
                    thread::sleep(Duration::from_millis(1));
                    if !reader.retry_cancel(Duration::ZERO) {
                        break;
                    }
                }
            });
        }
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
        if let Ok(mut guard) = self.recorder.lock() {
            if let Some(mut file) = guard.take() {
                let _ = file.flush();
            }
        }
        if let Some(c) = &mut self.child {
            let _ = c.kill();
        }
    }
}

// A COM port is exclusive. Each handle keeps the channel alive until after
// its destructor runs, including a writer still borrowed by another IPC call.
struct SerialHandle<T> {
    inner: T,
    _lease: std::sync::mpsc::Sender<()>,
}

impl<T: Read> Read for SerialHandle<T> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        self.inner.read(buf)
    }
}

impl<T: Write> Write for SerialHandle<T> {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.inner.write(buf)
    }

    fn flush(&mut self) -> std::io::Result<()> {
        self.inner.flush()
    }
}

pub(crate) fn serial_session(
    reader: impl Read + Send + 'static,
    writer: impl Write + Send + 'static,
    stop: Arc<AtomicBool>,
) -> (Session, Box<dyn Read + Send>) {
    let (tx, rx) = std::sync::mpsc::channel();
    let reader = SerialHandle {
        inner: reader,
        _lease: tx.clone(),
    };
    let writer = SerialHandle {
        inner: writer,
        _lease: tx,
    };
    let session = Session {
        write: Arc::new(Mutex::new(Box::new(writer))),
        master: None,
        child: None,
        stop,
        serial_released: Some(rx),
        recorder: Arc::new(Mutex::new(None)),
        reader: ReaderGuard(None),
    };
    (session, Box::new(reader))
}

pub(crate) fn close_session(store: &Store, id: &str, timeout: Duration) -> Result<(), String> {
    // Only explicit close waits, on the blocking pool and outside the registry.
    let session = store.lock().unwrap().remove(id);
    let Some(mut s) = session else { return Ok(()) };
    if let Some(rx) = &s.serial_released {
        s.stop.store(true, Ordering::Release);
        s.write = Arc::new(Mutex::new(Box::new(std::io::sink())));
        if rx.recv_timeout(timeout) == Err(std::sync::mpsc::RecvTimeoutError::Timeout) {
            // Preserve only the stopped session and its receiver for a retry.
            store.lock().unwrap().entry(id.to_owned()).or_insert(s);
            return Err("串口仍在释放，请稍后重试".into());
        }
    }
    Ok(())
}

pub(crate) fn terminal_dir(host: &str, q: &Value) -> Result<String, String> {
    let root = q["root"].as_str().ok_or("缺少路径")?;
    let cwd = match q.get("cwd") {
        None => "",
        Some(path) => path.as_str().ok_or("终端目录必须是工程相对路径")?,
    };
    if cwd.is_empty() {
        // ConPTY can silently fall back to the home folder when cwd disappears.
        if host.is_empty() && !std::path::Path::new(root).is_dir() {
            return Err("工程目录不存在或不可访问".into());
        }
        return Ok(root.to_owned());
    }
    let dir = request(json!({"op":"terminalDir","host":host,"root":root,"path":cwd}))?;
    dir.as_str()
        .map(str::to_owned)
        .ok_or_else(|| "终端目录无效".into())
}

pub(crate) fn ssh_shell(dir: &str) -> String {
    format!("cd -- {} && exec bash -i", quote(dir))
}

pub(crate) fn write_all_serial(
    out: &mut dyn Write,
    data: &[u8],
    stop: &AtomicBool,
    deadline: std::time::Instant,
) -> std::io::Result<()> {
    let mut written = 0;
    while written < data.len() {
        if stop.load(Ordering::Acquire) {
            return Err(std::io::Error::new(
                std::io::ErrorKind::BrokenPipe,
                "连接已关闭",
            ));
        }
        // Successful short writes also consume the overall UART budget.
        if std::time::Instant::now() >= deadline {
            return Err(std::io::Error::new(
                std::io::ErrorKind::TimedOut,
                "串口写入超时",
            ));
        }
        match out.write(&data[written..]) {
            Ok(0) => {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::WriteZero,
                    "串口写入中断",
                ))
            }
            Ok(n) => written += n,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(e) if e.kind() == std::io::ErrorKind::TimedOut => {
                if std::time::Instant::now() >= deadline {
                    return Err(e);
                }
            }
            Err(e) => return Err(e),
        }
    }
    Ok(())
}

pub(crate) fn open(q: Value, ch: Channel<String>, store: Store) -> Result<(), String> {
    let id = q["id"].as_str().ok_or("缺少会话")?.to_string();
    {
        let map = store.lock().unwrap();
        if remote::closing() {
            return Err("工作台正在退出".into());
        }
        if map.contains_key(&id) {
            return Err("重复的会话编号".into());
        }
    }
    let stop = Arc::new(AtomicBool::new(false));
    let read: Box<dyn Read + Send>;
    let mut process = None;
    let session = if let Some(port) = q["port"].as_str() {
        let baud = q["baud"]
            .as_u64()
            .and_then(|v| u32::try_from(v).ok())
            .filter(|&b| b > 0)
            .ok_or("速率无效")?;
        let port = serialport::new(port, baud)
            .timeout(Duration::from_millis(60))
            .open()
            .map_err(error)?;
        let (session, reader) =
            serial_session(port.try_clone().map_err(error)?, port, stop.clone());
        read = reader;
        session
    } else {
        let host = q["host"].as_str().unwrap_or("");
        valid(host)?;
        let dir = terminal_dir(host, &q)?;
        let pair = native_pty_system().openpty(parse_pty_size(&q)).map_err(error)?;
        let mut cmd = if host.is_empty() {
            let mut c = CommandBuilder::new("powershell.exe");
            c.args(["-NoLogo", "-NoProfile"]);
            c.cwd(dir);
            c
        } else {
            let mut c = CommandBuilder::new("ssh.exe");
            c.env("WB_SSH", "1");
            c.args(["-tt", host, &ssh_shell(&dir)]);
            c
        };
        cmd.env("TERM", "xterm-256color");
        read = pair.master.try_clone_reader().map_err(error)?;
        let write = pair.master.take_writer().map_err(error)?;
        let child = pair.slave.spawn_command(cmd).map_err(error)?;
        let killer = child.clone_killer();
        process = Some(child);
        Session {
            write: Arc::new(Mutex::new(write)),
            master: Some(pair.master),
            child: Some(killer),
            serial_released: None,
            recorder: Arc::new(Mutex::new(None)),
            reader: ReaderGuard(None),
            stop: stop.clone(),
        }
    };
    let recorder = session.recorder.clone();
    {
        let mut map = store.lock().unwrap();
        if remote::closing() {
            return Err("工作台正在退出".into());
        }
        if map.contains_key(&id) {
            return Err("重复的会话编号".into());
        }
        map.insert(id.clone(), session);
    }
    start_reader(read, stop.clone(), ch, id.clone(), store.clone(), q["port"].is_string(), recorder);
    if let Some(mut process) = process {
        thread::spawn(move || {
            // ConPTY can keep its output pipe open after the shell exits.
            // Close the console off the registry lock while the reader still
            // drains the final output. The reader owns deregistration and EOF.
            let _ = process.wait();
            finish_terminal(&store, &id, &stop);
        });
    }
    Ok(())
}

pub(crate) fn finish_terminal(store: &Store, id: &str, stop: &Arc<AtomicBool>) {
    let master = store
        .lock()
        .unwrap()
        .get_mut(id)
        .filter(|session| Arc::ptr_eq(&session.stop, stop))
        .and_then(|session| session.master.take());
    drop(master);
    // Closing the console does not always produce EOF. Cancel only a read
    // that stayed blocked for a whole drain interval after console close.
    // Each new read gets a fresh interval, even after a slow channel send.
    let grace = Duration::from_millis(500);
    loop {
        thread::sleep(grace);
        let map = store.lock().unwrap();
        let reader = map.get(id)
            .filter(|s| Arc::ptr_eq(&s.stop, stop))
            .and_then(|s| s.reader.0.as_ref());
        if !reader.is_some_and(|r| r.retry_cancel(grace)) {
            break;
        }
    }
}

pub(crate) fn start_reader(
    mut read: Box<dyn Read + Send>,
    stop: Arc<AtomicBool>,
    ch: Channel<String>,
    id: String,
    store: Store,
    serial: bool,
    recorder: Recorder,
) {
    let reading = Arc::new(Mutex::new(None));
    let active = reading.clone();
    let (registry, key, token) = (store.clone(), id.clone(), stop.clone());
    let reader = thread::spawn(move || {
        let mut buf = [0; 16384];
        let mut dirty = false;
        loop {
            {
                let mut reading = active.lock().unwrap();
                if stop.load(Ordering::Acquire) {
                    break;
                }
                *reading = Some(Instant::now());
            }
            let result = read.read(&mut buf);
            *active.lock().unwrap() = None;
            match result {
                Ok(0) => break,
                Ok(n) => {
                    if let Ok(mut guard) = recorder.lock() {
                        if let Some(file) = guard.as_mut() {
                            if file.write_all(&buf[..n]).is_ok() {
                                dirty = true;
                            } else {
                                *guard = None;
                                dirty = false;
                            }
                        }
                    }
                    if ch.send(STANDARD.encode(&buf[..n])).is_err() {
                        break;
                    }
                }
                // CancelSynchronousIo returns ERROR_OPERATION_ABORTED, which
                // Rust can classify as TimedOut. Retrying would block again.
                Err(e) if !serial && e.raw_os_error() == Some(995) => break,
                // A transient interrupt is not EOF. The loop checks stop
                // before retrying, including a ConPTY close racing the read.
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(e) if e.kind() == std::io::ErrorKind::TimedOut => {
                    if dirty {
                        if let Ok(mut guard) = recorder.lock() {
                            if let Some(file) = guard.as_mut() {
                                let _ = file.flush();
                            }
                        }
                        dirty = false;
                    }
                    continue;
                }
                Err(_) => break,
            }
        }
        if let Ok(mut guard) = recorder.lock() {
            if let Some(mut file) = guard.take() {
                let _ = file.flush();
            }
        }
        drop(read);
        let ended = {
            let mut map = store.lock().unwrap();
            let remove = map.get(&id).is_some_and(|session| {
                if !Arc::ptr_eq(&session.stop, &stop) {
                    return false;
                }
                // Explicit close may already have timed out and restored the
                // session for retry. EOF releases only the reader's lease.
                let writer_busy = stop.load(Ordering::Acquire)
                    && session.serial_released.as_ref().is_some_and(|rx| {
                        matches!(rx.try_recv(), Err(std::sync::mpsc::TryRecvError::Empty))
                    });
                !writer_busy
            });
            if remove {
                map.remove(&id)
            } else {
                None
            }
        };
        drop(ended);
        let _ = ch.send(String::new());
    });
    if serial {
        return;
    }
    // Close may race registration. Drop the unclaimed guard outside the map.
    let mut guard = ReaderGuard(Some(TerminalReader {
        thread: reader,
        reading,
    }));
    let mut map = registry.lock().unwrap();
    if let Some(session) = map.get_mut(&key).filter(|s| Arc::ptr_eq(&token, &s.stop)) {
        session.reader.0 = guard.0.take();
    }
}

pub(crate) fn handle_io(q: Value, store: Store) -> Result<Value, String> {
    match IoAction::parse(&q)? {
        IoAction::ListPorts => serialport::available_ports()
            .map(|v| json!(v.into_iter().map(|p| p.port_name).collect::<Vec<_>>()))
            .map_err(error),
        IoAction::PortLabels => serialport::available_ports()
            .map(|v| {
                let mut labels = serde_json::Map::new();
                for p in v {
                    if let serialport::SerialPortType::UsbPort(usb) = p.port_type {
                        let label = usb
                            .product
                            .as_deref()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .or_else(|| {
                                usb.manufacturer
                                    .as_deref()
                                    .map(str::trim)
                                    .filter(|s| !s.is_empty())
                            });
                        if let Some(text) = label {
                            labels.insert(p.port_name, json!(text));
                        }
                    }
                }
                Value::Object(labels)
            })
            .map_err(error),
        IoAction::Close { id } => {
            close_session(&store, id, Duration::from_millis(500))?;
            Ok(Value::Null)
        }
        IoAction::RecordStart { id, path, append } => {
            let (recorder, stop) = {
                let map = store.lock().unwrap();
                let s = map.get(id).ok_or("连接已断开")?;
                (s.recorder.clone(), s.stop.clone())
            };
            if stop.load(Ordering::Acquire) {
                return Err("连接已关闭".into());
            }
            let mut opts = std::fs::OpenOptions::new();
            opts.create(true).write(true);
            if append {
                opts.append(true);
            } else {
                opts.truncate(true);
            }
            let file = opts.open(&path).map_err(error)?;
            let mut guard = recorder.lock().unwrap();
            if stop.load(Ordering::Acquire) {
                return Err("连接已关闭".into());
            }
            if let Some(mut prev) = guard.take() {
                let _ = prev.flush();
            }
            *guard = Some(file);
            Ok(json!(true))
        }
        IoAction::RecordStop { id } => {
            let recorder = {
                let map = store.lock().unwrap();
                let s = map.get(id).ok_or("连接已断开")?;
                s.recorder.clone()
            };
            let mut guard = recorder.lock().unwrap();
            if let Some(mut file) = guard.take() {
                file.flush().map_err(error)?;
            }
            Ok(json!(true))
        }
        IoAction::Write { id, text } => {
            // An SSH peer can stop reading indefinitely. Never hold the session
            // registry while waiting for that peer or for another writer.
            let (writer, stop, is_serial) = {
                let map = store.lock().unwrap();
                let s = map.get(id).ok_or("连接已断开")?;
                (s.write.clone(), s.stop.clone(), s.serial_released.is_some())
            };
            let mut out = writer.lock().unwrap();
            if stop.load(Ordering::Acquire) {
                return Err("连接已关闭".into());
            }
            if is_serial {
                write_all_serial(
                    &mut *out,
                    text.as_bytes(),
                    &stop,
                    std::time::Instant::now() + Duration::from_secs(10),
                )
                .map_err(error)?;
            } else {
                out.write_all(text.as_bytes()).map_err(error)?;
            }
            Ok(Value::Null)
        }
        IoAction::Resize { id, size } => {
            let map = store.lock().unwrap();
            let s = map.get(id).ok_or("连接已断开")?;
            if let Some(m) = &s.master {
                m.resize(size).map_err(error)?;
            }
            Ok(Value::Null)
        }
    }
}
