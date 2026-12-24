#![windows_subsystem = "windows"]
mod remote;
use base64::{engine::general_purpose::STANDARD, Engine};
use portable_pty::{native_pty_system, CommandBuilder, MasterPty, PtySize};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    io::{Read, Write},
    os::windows::process::CommandExt,
    process::Command,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    thread,
    time::Duration,
};
use tauri::{ipc::Channel, Manager};

fn valid(host: &str) -> Result<(), String> {
    if host.starts_with('-')
        || !host
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"_.-@".contains(&c))
    {
        return Err("请使用 SSH 配置中的主机别名或 user@host".into());
    }
    Ok(())
}
fn error(e: impl ToString) -> String {
    e.to_string()
}
fn quote(s: &str) -> String {
    format!("'{}'", s.replace(char::from(39), "'\"'\"'"))
}

// A captured WebView pointer can be released outside the window. Resolve the
// open directory without staging a potentially multi-GiB file for an OLE drag.
fn transfer_drop_folder() -> Result<Value, String> {
    use windows_sys::Win32::{
        Foundation::POINT,
        UI::WindowsAndMessaging::{GetAncestor, GetClassNameW, GetCursorPos, WindowFromPoint, GA_ROOT},
    };
    let mut point = POINT { x: 0, y: 0 };
    let mut class = [0u16; 128];
    // SAFETY: buffers are live and sized for these calls. The window handle
    // is borrowed from the OS and only compared with Explorer's HWNDs.
    let (window, len) = unsafe {
        if GetCursorPos(&mut point) == 0 {
            return Err("未能定位鼠标位置".into());
        }
        let root = GetAncestor(WindowFromPoint(point), GA_ROOT);
        (root, GetClassNameW(root, class.as_mut_ptr(), class.len() as i32))
    };
    let target = match String::from_utf16_lossy(&class[..len as usize]).as_str() {
        "Progman" | "WorkerW" => "desktop".to_owned(),
        "CabinetWClass" | "ExploreWClass" => (window as usize).to_string(),
        _ => return Err("请将文件拖到桌面或资源管理器的文件夹窗口".into()),
    };
    let output = Command::new("powershell.exe")
        .creation_flags(0x08000000)
        .env("WB_DROP_TARGET", target)
        .args(["-NoLogo", "-NoProfile", "-Sta", "-Command", r#"
            [Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
            if ($env:WB_DROP_TARGET -eq 'desktop') {
                [Console]::Write([Environment]::GetFolderPath('DesktopDirectory'))
            } else {
                $shell = New-Object -ComObject Shell.Application
                $matches = @($shell.Windows() | Where-Object { $_.HWND -eq [long]$env:WB_DROP_TARGET })
                if ($matches.Count -eq 1) { [Console]::Write($matches[0].Document.Folder.Self.Path) }
            }
        "#])
        .output().map_err(error)?;
    let path = String::from_utf8(output.stdout).map_err(error)?;
    let folder = std::path::Path::new(&path);
    if folder.is_absolute() && folder.is_dir() {
        Ok(json!(path))
    } else {
        // Multiple Explorer tabs can share a HWND. Never guess which one.
        request(json!({"op":"browse"}))
    }
}

fn request(q: Value) -> Result<Value, String> {
    let host = q["host"].as_str().unwrap_or("");
    valid(host)?;
    if q["op"] == "aliases" {
        return Ok(remote::aliases());
    }
    if matches!(q["op"].as_str(), Some("ls" | "read" | "terminalDir")) {
        return remote::fetch(host, &q);
    }
    if !host.is_empty() && remote::git_operation(&q) {
        return remote::fetch_git(&q);
    }

    if q["op"] == "transferDrop" {
        return transfer_drop_folder();
    }
    if q["op"] == "transferList" {
        return unpack(remote::transfer_list(host, &q)?);
    }
    if q["op"] == "pickUploads" {
        let result = Command::new("powershell.exe").creation_flags(0x08000000)
            .args(["-NoLogo", "-NoProfile", "-Sta", "-Command", r#"
                [Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
                Add-Type -AssemblyName System.Windows.Forms
                $f=New-Object System.Windows.Forms.OpenFileDialog
                $f.Multiselect=$true
                if ($f.ShowDialog() -eq 'OK') {
                    [Console]::Write((ConvertTo-Json -Compress -InputObject @($f.FileNames)))
                } else { [Console]::Write('[]') }
            "#]).output().map_err(error)?;
        return serde_json::from_slice(&result.stdout).map_err(error);
    }
    if q["op"] == "pickSaveLog" {
        let suggested = q["name"].as_str().unwrap_or("serial.log");
        let safe: String = suggested
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
            .collect();
        let trimmed = safe.trim_start_matches('.');
        let file_name = if trimmed.is_empty() { "serial.log" } else { trimmed };
        let script = "[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); \
             Add-Type -AssemblyName System.Windows.Forms; \
             $f=New-Object System.Windows.Forms.SaveFileDialog; \
             $f.Filter='Log files (*.log)|*.log|Text files (*.txt)|*.txt|All files (*.*)|*.*'; \
             $f.DefaultExt='log'; \
             $f.FileName=$env:WB_LOG_NAME; \
             if ($f.ShowDialog() -eq 'OK') { [Console]::Write($f.FileName) }";
        let result = Command::new("powershell.exe")
            .creation_flags(0x08000000)
            .env("WB_LOG_NAME", file_name)
            .args(["-NoLogo", "-NoProfile", "-Sta", "-Command", script])
            .output()
            .map_err(error)?;
        if !result.status.success() {
            return Err("无法打开保存文件对话框".into());
        }
        return Ok(json!(String::from_utf8_lossy(&result.stdout)
            .trim_start_matches('\u{feff}')
            .trim()));
    }
    if q["op"] == "browse" {
        let result=Command::new("powershell.exe").creation_flags(0x08000000).args(["-NoLogo","-NoProfile","-Sta","-Command",r#"[Console]::OutputEncoding=[Text.Encoding]::UTF8; $f=(New-Object -ComObject Shell.Application).BrowseForFolder(0,'Select project directory',0x51,0); if($f){[Console]::Write($f.Self.Path)}"#]).output().map_err(error)?;
        return Ok(json!(String::from_utf8_lossy(&result.stdout)
            .trim_start_matches('\u{feff}')
            .trim()));
    }
    unpack(remote::run_helper(host, &q)?)
}
fn unpack(out: Vec<u8>) -> Result<Value, String> {
    let data: Value = serde_json::from_slice(&out)
        .map_err(|_| "主机没有返回有效结果，请检查 Python 3 和 SSH 配置".to_string())?;
    if let Some(e) = data["error"].as_str() {
        return Err(e.to_owned());
    }
    Ok(data["data"].clone())
}
#[tauri::command]
async fn api(q: Value) -> Result<Value, String> {
    if q["op"] == "transferControl" {
        return remote::transfer_control(&q);
    }
    // Do not queue cancellation behind the work it needs to stop.
    if q["op"] == "cancelSearch" {
        remote::cancel_search(&q);
        return Ok(Value::Null);
    }
    if q["op"] == "search" && !q["searchId"].is_null() {
        let search = remote::Search::register(&q)?;
        return tauri::async_runtime::spawn_blocking(move || search.execute(&q))
            .await
            .map_err(error)?;
    }
    tauri::async_runtime::spawn_blocking(move || request(q))
        .await
        .map_err(error)?
}
#[tauri::command]
async fn transfer(q: Value, progress: Channel<Value>) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        remote::transfer(&q, |data| { let _ = progress.send(data); })
    }).await.map_err(error)?
}
#[tauri::command]
async fn build_download(q: Value, progress: Channel<u64>) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let dest = request(json!({"op":"browse"}))?;
        let folder = dest.as_str().unwrap_or_default();
        if folder.is_empty() {
            return Ok(String::new());
        }
        remote::download_build(&q, std::path::Path::new(folder), |n| {
            let _ = progress.send(n);
        })
    })
    .await
    .map_err(error)?
}
type Recorder = Arc<Mutex<Option<std::fs::File>>>;
struct Session {
    write: Arc<Mutex<Box<dyn Write + Send>>>,
    master: Option<Box<dyn MasterPty + Send>>,
    child: Option<Box<dyn portable_pty::ChildKiller + Send + Sync>>,
    stop: Arc<AtomicBool>,
    serial_released: Option<std::sync::mpsc::Receiver<()>>,
    recorder: Recorder,
    // Let the writer and master close first, then wake a still-blocked reader.
    reader: ReaderGuard,
}
struct TerminalReader {
    thread: thread::JoinHandle<()>,
    reading: Arc<Mutex<bool>>,
}
impl TerminalReader {
    fn retry_cancel(&self) -> bool {
        use std::os::windows::io::{AsRawHandle, RawHandle};
        #[link(name = "kernel32")]
        unsafe extern "system" {
            fn CancelSynchronousIo(thread: RawHandle) -> i32;
        }
        let reading = self.reading.lock().unwrap();
        if !*reading || self.thread.is_finished() {
            return false;
        }
        // SAFETY: the JoinHandle owns this exact thread's handle. While the
        // flag is locked, it cannot advance from ReadFile to a channel send.
        let ok = unsafe { CancelSynchronousIo(self.thread.as_raw_handle()) };
        // ERROR_NOT_FOUND if the thread has announced the read but not issued it.
        ok == 0 && std::io::Error::last_os_error().raw_os_error() == Some(1168)
    }
}
struct ReaderGuard(Option<TerminalReader>);
impl Drop for ReaderGuard {
    fn drop(&mut self) {
        if let Some(reader) = self.0.take().filter(TerminalReader::retry_cancel) {
            let _ = thread::Builder::new().spawn(move || {
                for _ in 0..64 {
                    thread::sleep(Duration::from_millis(1));
                    if !reader.retry_cancel() {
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
type Store = Arc<Mutex<HashMap<String, Session>>>;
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
fn serial_session(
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
fn close_session(store: &Store, id: &str, timeout: Duration) -> Result<(), String> {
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

fn size(q: &Value) -> PtySize {
    PtySize {
        rows: q["rows"].as_u64().unwrap_or(30).clamp(2, 500) as u16,
        cols: q["cols"].as_u64().unwrap_or(100).clamp(5, 600) as u16,
        pixel_width: 0,
        pixel_height: 0,
    }
}
fn terminal_dir(host: &str, q: &Value) -> Result<String, String> {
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
fn ssh_shell(dir: &str) -> String {
    format!("cd -- {} && exec bash -i", quote(dir))
}
fn write_all_serial(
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
        match out.write(&data[written..]) {
            Ok(0) => {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::WriteZero,
                    "串口写入中断",
                ))
            }
            Ok(n) => written += n,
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

fn open(q: Value, ch: Channel<String>, store: Store) -> Result<(), String> {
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
        let pair = native_pty_system().openpty(size(&q)).map_err(error)?;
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
    if let Some(mut process) = process {
        let (store, id, stop) = (store.clone(), id.clone(), stop.clone());
        thread::spawn(move || {
            // ConPTY can keep its output pipe open after the shell exits.
            // Close the console off the registry lock while the reader still
            // drains the final output. The reader owns deregistration and EOF.
            let _ = process.wait();
            let master = store
                .lock()
                .unwrap()
                .get_mut(&id)
                .filter(|session| Arc::ptr_eq(&session.stop, &stop))
                .and_then(|session| session.master.take());
            drop(master);
        });
    }
    start_reader(read, stop, ch, id, store, q["port"].is_string(), recorder);
    Ok(())
}
fn start_reader(
    mut read: Box<dyn Read + Send>,
    stop: Arc<AtomicBool>,
    ch: Channel<String>,
    id: String,
    store: Store,
    serial: bool,
    recorder: Recorder,
) {
    let reading = Arc::new(Mutex::new(false));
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
                *reading = true;
            }
            let result = read.read(&mut buf);
            *active.lock().unwrap() = false;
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
            if map
                .get(&id)
                .is_some_and(|session| Arc::ptr_eq(&session.stop, &stop))
            {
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
#[tauri::command]
async fn connect(
    q: Value,
    ch: Channel<String>,
    state: tauri::State<'_, Store>,
) -> Result<(), String> {
    let store = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || open(q, ch, store))
        .await
        .map_err(error)?
}
#[tauri::command]
async fn io(q: Value, state: tauri::State<'_, Store>) -> Result<Value, String> {
    let store = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        if q["op"] == "ports" {
            return serialport::available_ports()
                .map(|v| json!(v.into_iter().map(|p| p.port_name).collect::<Vec<_>>()))
                .map_err(error);
        }
        if q["op"] == "portLabels" {
            return serialport::available_ports()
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
                .map_err(error);
        }
        let id = q["id"].as_str().ok_or("缺少会话")?;
        if q["op"] == "close" {
            close_session(&store, id, Duration::from_millis(500))?;
            return Ok(Value::Null);
        }
        let mut map = store.lock().unwrap();
        let s = map.get_mut(id).ok_or("连接已断开")?;
        if q["op"] == "recordStart" {
            let path = q["path"]
                .as_str()
                .map(str::trim)
                .filter(|p| !p.is_empty())
                .ok_or("缺少录制文件路径")?
                .to_owned();
            let append = q["append"].as_bool().unwrap_or(false);
            let recorder = s.recorder.clone();
            let stop = s.stop.clone();
            drop(map);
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
            return Ok(json!(true));
        }
        if q["op"] == "recordStop" {
            let recorder = s.recorder.clone();
            drop(map);
            let mut guard = recorder.lock().unwrap();
            if let Some(mut file) = guard.take() {
                file.flush().map_err(error)?;
            }
            return Ok(json!(true));
        }
        if let Some(t) = q["text"].as_str() {
            // An SSH peer can stop reading indefinitely. Never hold the session
            // registry while waiting for that peer or for another writer.
            let writer = s.write.clone();
            let stop = s.stop.clone();
            let is_serial = s.serial_released.is_some();
            drop(map);
            let mut out = writer.lock().unwrap();
            if stop.load(Ordering::Acquire) {
                return Err("连接已关闭".into());
            }
            if is_serial {
                write_all_serial(
                    &mut *out,
                    t.as_bytes(),
                    &stop,
                    std::time::Instant::now() + Duration::from_secs(10),
                )
                .map_err(error)?;
            } else {
                out.write_all(t.as_bytes()).map_err(error)?;
            }
        } else if let Some(m) = &s.master {
            m.resize(size(&q)).map_err(error)?;
        }
        Ok(Value::Null)
    })
    .await
    .map_err(error)?
}
#[tauri::command]
fn quit(app: tauri::AppHandle, state: tauri::State<'_, Store>) {
    remote::shutdown();
    let sessions = std::mem::take(&mut *state.lock().unwrap());
    drop(sessions);
    app.exit(0)
}
#[tauri::command]
fn connected(state: tauri::State<'_, Store>) -> usize {
    state.lock().unwrap().len()
}
#[tauri::command]
fn focus_main(app: tauri::AppHandle) -> Result<(), String> {
    let main = app
        .get_webview_window("main")
        .ok_or_else(|| "主窗口不可用".to_string())?;
    if main.is_minimized().map_err(error)? {
        main.unminimize().map_err(error)?;
    }
    main.set_focus().map_err(error)
}
#[tauri::command]
fn set_window_theme(app: tauri::AppHandle, dark: bool, ocean: bool) -> Result<(), String> {
    for window in app.webview_windows().values() {
        apply_window_theme(window, dark, ocean)?;
    }
    Ok(())
}
fn apply_window_theme(window: &tauri::WebviewWindow, dark: bool, ocean: bool) -> Result<(), String> {
    use windows_sys::Win32::Graphics::Dwm::{
        DwmSetWindowAttribute, DWMWA_BORDER_COLOR, DWMWA_CAPTION_COLOR, DWMWA_TEXT_COLOR,
    };
    window
        .set_theme(Some(if dark { tauri::Theme::Dark } else { tauri::Theme::Light }))
        .map_err(error)?;
    // Windows 11 can tint native captions with the user's accent even in
    // dark mode. Older systems ignore these overrides and use set_theme.
    let hwnd = window.hwnd().map_err(error)?.0;
    // COLORREF uses 0x00BBGGRR. Match --frame and --ink in web/ui.css.
    let (frame, text): (u32, u32) = if ocean {
        (0x160f09, 0xf4e7da)
    } else if dark {
        (0, 0xffffff)
    } else {
        (0xf3ede8, 0x483528)
    };
    for (attribute, color) in [
        (DWMWA_CAPTION_COLOR, frame),
        (DWMWA_TEXT_COLOR, text),
        (DWMWA_BORDER_COLOR, frame),
    ] {
        // SAFETY: the window owns hwnd and DWM copies one COLORREF synchronously.
        unsafe {
            DwmSetWindowAttribute(
                hwnd,
                attribute as u32,
                std::ptr::from_ref(&color).cast(),
                std::mem::size_of_val(&color) as u32,
            );
        }
    }
    Ok(())
}
fn main() {
    remote::prewarm_last_host();
    const EXIT_SCRIPT: &str =
        "window.requestExit ? window.requestExit() : window.__TAURI__.core.invoke('quit')";
    tauri::Builder::default()
        .manage(Store::default())
        .on_window_event(|window, event| {
            if window.label() != "main" {
                return;
            }
            if let tauri::WindowEvent::DragDrop(drag) = event {
                use tauri::DragDropEvent::*;
                let data = match drag {
                    Enter { position, .. } | Over { position } => json!([position.x, position.y]),
                    Drop { paths, position } => {
                        let safe: Vec<String> = paths
                            .iter()
                            .map(|p| p.to_string_lossy().into_owned())
                            .collect();
                        json!([position.x, position.y, safe])
                    }
                    _ => json!([]),
                };
                if let Some(web) = window.get_webview_window("main") {
                    let _ = web.eval(&format!("window.workbenchDrop?.(...{data})"));
                }
            }
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if let Some(web) = window.get_webview_window("main") {
                    if web.eval(EXIT_SCRIPT).is_ok() {
                        api.prevent_close();
                    }
                }
            }
        })
        .invoke_handler(tauri::generate_handler![api, transfer, build_download, connect, io, quit, connected, focus_main, set_window_theme])
        .run(tauri::generate_context!())
        .expect("Workbench");
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{sync::mpsc, time::Instant};

    #[test]
    fn search_ipc_handles_early_cancel_and_legacy_calls() {
        tauri::async_runtime::block_on(async {
            let q = json!({"op":"search","root":env!("CARGO_MANIFEST_DIR"),"scope":"src","term":"host.py"});
            let legacy = api(q.clone()).await.unwrap();
            assert_eq!(legacy["items"][0][0], "src/host.py");
            let mut q = q;
            q["searchId"] = json!("early-ipc");
            let cancel = json!({"op":"cancelSearch","searchId":"early-ipc"});
            assert!(api(cancel.clone()).await.unwrap().is_null());
            assert!(api(cancel.clone()).await.unwrap().is_null());
            let stopped = api(q.clone()).await.unwrap();
            assert_eq!(
                stopped,
                json!({"items":[],"partial":true,"reason":"cancelled","skipped":0})
            );
            assert!(api(cancel).await.unwrap().is_null());
            q["searchId"] = json!("new-ipc");
            assert_eq!(api(q.clone()).await.unwrap(), legacy);
            q["op"] = json!("ls");
            assert!(api(q).await.unwrap()["items"].is_array());
        });
    }

    #[test]
    fn serial_close_releases_both_exclusive_handles_before_reopen() {
        use std::{fs::OpenOptions, os::windows::fs::OpenOptionsExt};
        let path = std::env::temp_dir().join(format!("wb-exclusive-{}", std::process::id()));
        let mut file = OpenOptions::new();
        file.read(true).write(true).share_mode(0);
        for hold_reader in [true, false] {
            let writer = file.create_new(true).open(&path).unwrap();
            file.create_new(false);
            let stop = Arc::new(AtomicBool::new(false));
            let (session, reader) =
                serial_session(writer.try_clone().unwrap(), writer, stop.clone());
            let in_flight = session.write.clone();
            let store = Store::default();
            store.lock().unwrap().insert("s".into(), session);
            let (tx, rx) = std::sync::mpsc::channel();
            let other = store.clone();
            let close = thread::spawn(move || {
                tx.send(close_session(&other, "s", Duration::from_secs(2)))
                    .unwrap();
            });
            let start = Instant::now();
            while !stop.load(Ordering::Acquire) {
                assert!(start.elapsed() < Duration::from_secs(2));
                thread::yield_now();
            }
            assert!(store.try_lock().unwrap().is_empty());
            let held: Box<dyn Send> = if hold_reader {
                drop(in_flight);
                Box::new(reader)
            } else {
                drop(reader);
                Box::new(in_flight)
            };
            let early = rx.recv_timeout(Duration::from_millis(25));
            let busy = file.open(&path).unwrap_err().raw_os_error();
            drop(held);
            close.join().unwrap();
            drop(file.open(&path).unwrap());
            std::fs::remove_file(&path).unwrap();
            assert_eq!(busy, Some(32));
            assert_eq!(
                early,
                Err(std::sync::mpsc::RecvTimeoutError::Timeout),
                "reader={hold_reader} busy={busy:?}"
            );
            rx.recv().unwrap().unwrap();
        }
    }

    #[test]
    fn serial_close_reports_a_stalled_handle_without_holding_the_registry() {
        let store = Store::default();
        let stop = Arc::new(AtomicBool::new(false));
        let (session, reader) = serial_session(std::io::empty(), std::io::sink(), stop.clone());
        store.lock().unwrap().insert("s".into(), session);
        assert!(close_session(&store, "s", Duration::ZERO).is_err());
        assert!(stop.load(Ordering::Acquire));
        assert!(store.try_lock().unwrap().contains_key("s"));
        assert!(close_session(&store, "s", Duration::ZERO).is_err());
        drop(reader);
        close_session(&store, "s", Duration::ZERO).unwrap();
        assert!(store.try_lock().unwrap().is_empty());
    }

    #[test]
    fn serial_recorder_streams_bytes_and_closes_cleanly() {
        let path = std::env::temp_dir().join(format!(
            "workbench-serial-rec-{}-{}.log",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let (pipe_r, mut pipe_w) = std::io::pipe().unwrap();
        let store = Store::default();
        let stop = Arc::new(AtomicBool::new(false));
        let (session, reader) = serial_session(pipe_r, std::io::sink(), stop.clone());
        let recorder = session.recorder.clone();
        store.lock().unwrap().insert("rec".into(), session);
        let (eof_tx, eof_rx) = mpsc::channel();
        let ch = Channel::new(move |body| {
            if let tauri::ipc::InvokeResponseBody::Json(s) = body {
                if s.trim_matches('"').is_empty() {
                    let _ = eof_tx.send(());
                }
            }
            Ok(())
        });
        {
            let file = std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(&path)
                .unwrap();
            *recorder.lock().unwrap() = Some(file);
        }
        start_reader(reader, stop, ch, "rec".into(), store.clone(), true, recorder.clone());
        pipe_w.write_all(b"boot ok\nline 2\n").unwrap();
        drop(pipe_w);
        eof_rx.recv_timeout(Duration::from_secs(2)).unwrap();
        assert!(recorder.lock().unwrap().is_none());
        let content = std::fs::read_to_string(&path).unwrap();
        let _ = std::fs::remove_file(&path);
        assert_eq!(content, "boot ok\nline 2\n");
    }

    fn fake_terminal(read: impl Read + Send + 'static, ch: Channel<String>) -> Store {
        let store = Store::default();
        let stop = Arc::new(AtomicBool::new(false));
        let recorder = Arc::new(Mutex::new(None));
        let session = Session {
            write: Arc::new(Mutex::new(Box::new(std::io::sink()))),
            master: None,
            child: None,
            serial_released: None,
            recorder: recorder.clone(),
            reader: ReaderGuard(None),
            stop: stop.clone(),
        };
        store.lock().unwrap().insert("pty".into(), session);
        start_reader(Box::new(read), stop, ch, "pty".into(), store.clone(), false, recorder);
        store
    }

    #[test]
    fn terminal_close_does_not_cancel_an_ipc_send() {
        let (ipc, mut release) = std::io::pipe().unwrap();
        let ipc = Mutex::new(ipc);
        let (enter, ready) = mpsc::channel();
        let (tx, rx) = mpsc::channel();
        let ch = Channel::new(move |body| {
            if let tauri::ipc::InvokeResponseBody::Json(s) = body {
                if !s.trim_matches('"').is_empty() {
                    enter.send(()).unwrap();
                    let _ = tx.send(ipc.lock().unwrap().read_exact(&mut [0]).is_ok());
                }
            }
            Ok(())
        });
        let store = fake_terminal(&b"output"[..], ch);
        let timeout = Duration::from_secs(2);
        ready.recv_timeout(timeout).unwrap();
        let (done, closed) = mpsc::channel();
        thread::spawn(move || {
            done.send(close_session(&store, "pty", Duration::ZERO))
                .unwrap()
        });
        closed.recv_timeout(timeout).unwrap().unwrap();
        release.write_all(b"x").unwrap();
        assert_eq!(rx.recv_timeout(timeout), Ok(true));
        assert_eq!(
            rx.recv_timeout(timeout),
            Err(mpsc::RecvTimeoutError::Disconnected)
        );
    }

    #[test]
    fn terminal_close_releases_reader_even_when_writer_stays_open() {
        struct DelayedRead(std::io::PipeReader, mpsc::Sender<()>, mpsc::Receiver<()>);
        impl Read for DelayedRead {
            fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
                self.1.send(()).unwrap();
                self.2.recv().unwrap();
                self.0.read(buf)
            }
        }
        for close_before_read in [false, true] {
            let (reader, mut writer) = std::io::pipe().unwrap();
            let (enter, ready) = mpsc::channel();
            let (resume, wait) = mpsc::channel();
            let read = DelayedRead(reader, enter, wait);
            let (tx, rx) = mpsc::channel();
            let ch = Channel::new(move |body| {
                if let tauri::ipc::InvokeResponseBody::Json(s) = body {
                    let _ = tx.send(s.trim_matches('"').is_empty());
                }
                Ok(())
            });
            let store = fake_terminal(read, ch);
            let timeout = Duration::from_secs(2);
            ready.recv_timeout(timeout).unwrap();
            if !close_before_read {
                resume.send(()).unwrap();
                thread::sleep(Duration::from_millis(20));
            }
            close_session(&store, "pty", Duration::ZERO).unwrap();
            if close_before_read {
                resume.send(()).unwrap();
            }
            assert_eq!(
                rx.recv_timeout(timeout),
                Ok(true),
                "before={close_before_read}"
            );
            assert!(writer.write_all(b"x").is_err());
            assert_eq!(
                rx.recv_timeout(timeout),
                Err(mpsc::RecvTimeoutError::Disconnected)
            );
        }
    }

    // A headless test has no xterm.js to answer ConPTY's startup probes.
    // Keep partial escape sequences across IPC chunks, per terminal.
    #[derive(Default)]
    struct Screen {
        output: Vec<u8>,
        cursor: bool,
        attributes: bool,
        prompt: bool,
    }
    impl Screen {
        fn feed(&mut self, chunk: &[u8]) -> Vec<u8> {
            let mut reply = Vec::new();
            for &byte in chunk {
                self.output.push(byte);
                if self.prompt {
                    continue;
                }
                if self.output.ends_with(b"\x1b[6n") {
                    self.cursor = true;
                    reply.extend_from_slice(b"\x1b[1;1R");
                } else if self.output.ends_with(b"\x1b[c") || self.output.ends_with(b"\x1b[0c") {
                    self.attributes = true;
                    reply.extend_from_slice(b"\x1b[?1;2c");
                } else if self.output.ends_with(b"PS ") {
                    self.prompt = true;
                }
            }
            reply
        }
    }

    #[test]
    fn conpty_startup_queries_survive_chunk_boundaries() {
        let stream = b"\x1b[1t\x1b[6n\x1b[c\x1b[?1004hPS C:\\> ";
        for split in 0..=stream.len() {
            let mut screen = Screen::default();
            let mut reply = screen.feed(&stream[..split]);
            reply.extend(screen.feed(&stream[split..]));
            assert_eq!(reply, b"\x1b[1;1R\x1b[?1;2c");
            assert!(screen.prompt && screen.cursor && screen.attributes);
            assert_eq!(screen.output, stream);
        }
    }

    type Event = (&'static str, Vec<u8>);
    fn open_shell(q: Value, id: &'static str, store: &Store, tx: mpsc::Sender<Event>) {
        let channel = Channel::new(move |body| {
            if let tauri::ipc::InvokeResponseBody::Json(s) = body {
                let _ = tx.send((id, STANDARD.decode(s.trim_matches('"')).unwrap()));
            }
            Ok(())
        });
        open(q, channel, store.clone()).unwrap();
    }

    // Keep writes off the reader thread and release the registry lock first.
    fn shell_event(
        store: &Store,
        rx: &mpsc::Receiver<Event>,
        screens: &mut HashMap<&'static str, Screen>,
        deadline: Instant,
        phase: &str,
    ) -> (&'static str, bool) {
        let (id, chunk) = deadline
            .checked_duration_since(Instant::now())
            .ok_or(mpsc::RecvTimeoutError::Timeout)
            .and_then(|remaining| rx.recv_timeout(remaining))
            .unwrap_or_else(|error| {
                let sessions = std::mem::take(&mut *store.lock().unwrap());
                for (id, screen) in screens.iter() {
                    let tail = &screen.output[screen.output.len().saturating_sub(160)..];
                    eprintln!(
                        "{id} master={:?} cursor={} attributes={} prompt={} bytes={} tail={:?}",
                        sessions.get(*id).map(|s| s.master.is_some()),
                        screen.cursor,
                        screen.attributes,
                        screen.prompt,
                        screen.output.len(),
                        String::from_utf8_lossy(tail)
                    );
                }
                panic!("{phase} {error:?}, registered {}", sessions.len());
            });
        let reply = screens.get_mut(id).unwrap().feed(&chunk);
        if !reply.is_empty() {
            let writer = store.lock().unwrap().get(id).map(|s| s.write.clone());
            if let Some(writer) = writer {
                writer.lock().unwrap().write_all(&reply).unwrap();
            }
        }
        (id, chunk.is_empty())
    }

    #[test]
    fn closing_one_shell_preserves_others_and_stops_readers() {
        let store = Store::default();
        let (tx, rx) = mpsc::channel();
        let root = std::env::temp_dir();
        let mut screens = HashMap::new();
        for id in ["one", "two"] {
            screens.insert(id, Screen::default());
            open_shell(json!({"id":id, "root":root}), id, &store, tx.clone());
        }
        drop(tx);
        let timeout = Duration::from_secs(5);
        let deadline = Instant::now() + Duration::from_secs(12);
        // Closing while the host is still initializing measures its startup wait.
        // Require both shells to be interactive before timing reader shutdown.
        while screens.values().any(|s| !s.prompt) {
            let (id, eof) = shell_event(&store, &rx, &mut screens, deadline, "startup");
            assert!(!eof, "{id} exited during startup");
        }
        for id in ["two", "one"] {
            let session = store.lock().unwrap().remove(id).unwrap();
            drop(session);
            let deadline = Instant::now() + timeout;
            loop {
                let (ended, eof) = shell_event(&store, &rx, &mut screens, deadline, id);
                if eof {
                    assert_eq!(ended, id);
                    break;
                }
            }
        }
        assert!(store.lock().unwrap().is_empty());
        assert!(matches!(
            rx.recv_timeout(timeout),
            Err(mpsc::RecvTimeoutError::Disconnected)
        ));
    }

    #[test]
    fn terminal_cwd_empty_keeps_project_root_and_checks_local_directory() {
        let root = env!("CARGO_MANIFEST_DIR");
        assert_eq!(
            terminal_dir("", &json!({"root":root, "cwd":""})).unwrap(),
            root
        );
        let file = std::path::Path::new(root).join("src/main.rs");
        assert!(terminal_dir("", &json!({"root":file, "cwd":""})).is_err());
    }

    #[test]
    fn terminal_cwd_ssh_uses_one_literal_argument() {
        assert_eq!(
            ssh_shell("/home/驱动 目录/board's $(demo); &"),
            r#"cd -- '/home/驱动 目录/board'"'"'s $(demo); &' && exec bash -i"#
        );
    }

    #[test]
    fn terminal_cwd_rejects_invalid_request_without_registering() {
        let store = Store::default();
        for cwd in [json!("src/.."), json!("src/main.rs"), json!(false)] {
            let channel = Channel::new(|_| Ok(()));
            let q = json!({"id":"here", "root":env!("CARGO_MANIFEST_DIR"), "cwd":cwd});
            assert!(open(q, channel, store.clone()).is_err(), "{cwd:?}");
            assert!(store.lock().unwrap().is_empty());
        }
    }

    #[test]
    fn terminal_cwd_shell_starts_in_selected_folder() {
        let root = std::env::temp_dir().join(format!("wb-cwd-{}", std::process::id()));
        let path = "驱动 目录/board's $(demo); &";
        let dir = root.join(path);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("probe.txt"), b"WB_CWD_OK").unwrap();
        let output = shell_output(
            json!({"id":"test", "root":root, "cwd":path}),
            b"Get-Content -LiteralPath .\\probe.txt; exit\r",
        );
        std::fs::remove_file(dir.join("probe.txt")).unwrap();
        std::fs::remove_dir(&dir).unwrap();
        std::fs::remove_dir(dir.parent().unwrap()).unwrap();
        std::fs::remove_dir(root).unwrap();
        assert!(output.contains("WB_CWD_OK"), "{output}");
    }

    #[test]
    fn serial_write_retries_across_timeouts() {
        struct SlowUart {
            out: Vec<u8>,
            calls: usize,
        }
        impl Write for SlowUart {
            fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
                self.calls += 1;
                if self.calls % 2 == 1 {
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::TimedOut,
                        "simulated 60ms UART timeout",
                    ));
                }
                let take = buf.len().min(4);
                self.out.extend_from_slice(&buf[..take]);
                Ok(take)
            }
            fn flush(&mut self) -> std::io::Result<()> {
                Ok(())
            }
        }
        let mut uart = SlowUart {
            out: Vec::new(),
            calls: 0,
        };
        let stop = AtomicBool::new(false);
        let payload = b"dmesg | grep -i camera\r\n";
        write_all_serial(&mut uart, payload, &stop, Instant::now() + Duration::from_secs(2))
            .unwrap();
        assert_eq!(uart.out, payload);
        assert!(uart.calls >= 6);
    }

    #[test]
    fn valid_host_rejects_flags_and_whitespace_and_open_rejects_duplicate_id() {
        assert!(valid("").is_ok());
        assert!(valid("dev@lab-01.local").is_ok());
        for bad in ["-oProxyCommand=calc", "host name", "a;b", "a/b"] {
            assert!(valid(bad).is_err(), "{bad}");
        }
        let store = Store::default();
        let stop = Arc::new(AtomicBool::new(false));
        let (session, _reader) = serial_session(std::io::empty(), std::io::sink(), stop);
        store.lock().unwrap().insert("dup".into(), session);
        let ch = Channel::new(|_| Ok(()));
        let err = open(
            json!({"id":"dup", "port":"COM99", "baud":115200}),
            ch,
            store.clone(),
        )
        .unwrap_err();
        assert!(err.contains("重复"), "{err}");
    }

    #[test]
    fn shell_exit_unregisters_session_and_signals_eof() {
        let output = shell_output(
            json!({"id":"test", "root":std::env::temp_dir()}),
            b"Write-Output ('WB_FINAL_' + (111 * 3)); exit\r",
        );
        assert!(output.contains("WB_FINAL_333"));
    }

    fn shell_output(q: Value, command: &[u8]) -> String {
        let store = Store::default();
        let (tx, rx) = mpsc::channel();
        open_shell(q, "test", &store, tx);
        let mut screens = HashMap::from([("test", Screen::default())]);
        let deadline = Instant::now() + Duration::from_secs(12);
        let mut sent = false;
        loop {
            let phase = if sent {
                "after command"
            } else {
                "waiting for prompt"
            };
            let (_, eof) = shell_event(&store, &rx, &mut screens, deadline, phase);
            let screen = &screens["test"];
            if eof {
                assert!(sent, "shell exited before prompt");
                assert!(store.lock().unwrap().is_empty());
                return String::from_utf8_lossy(&screen.output).into_owned();
            }
            if !sent && screen.prompt {
                let writer = store.lock().unwrap()["test"].write.clone();
                writer.lock().unwrap().write_all(command).unwrap();
                sent = true;
            }
        }
    }
}
