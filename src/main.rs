#![windows_subsystem = "windows"]
mod remote;
use base64::{engine::general_purpose::STANDARD, Engine};
use portable_pty::{native_pty_system, CommandBuilder, MasterPty, PtySize};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    io::{Read, Write},
    os::windows::process::CommandExt,
    process::{Command, Stdio},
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
fn request(q: Value) -> Result<Value, String> {
    let host = q["host"].as_str().unwrap_or("");
    valid(host)?;
    if q["op"] == "aliases" {
        return Ok(remote::aliases());
    }
    if !host.is_empty() && matches!(q["op"].as_str(), Some("ls" | "read")) {
        return remote::fetch(host, &q);
    }

    if q["op"] == "browse" {
        let result=Command::new("powershell.exe").creation_flags(0x08000000).args(["-NoLogo","-NoProfile","-Sta","-Command",r#"[Console]::OutputEncoding=[Text.Encoding]::UTF8; $f=(New-Object -ComObject Shell.Application).BrowseForFolder(0,'Select project directory',0x51,0); if($f){[Console]::Write($f.Self.Path)}"#]).output().map_err(error)?;
        return Ok(json!(String::from_utf8_lossy(&result.stdout)
            .trim_start_matches('\u{feff}')
            .trim()));
    }
    let script = include_str!("host.py");
    let mut cmd = if host.is_empty() {
        let mut c = Command::new("python.exe");
        c.args(["-I", "-c", script]);
        c
    } else {
        let mut c = Command::new("ssh.exe");
        let script = format!(
            "python3 -I -c \"import base64;exec(base64.b64decode('{}'))\"",
            STANDARD.encode(script)
        );
        c.args([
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
        c
    };
    let mut child = cmd
        .creation_flags(0x08000000)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(error)?;
    let mut stdin = child.stdin.take().unwrap();
    thread::spawn(move || {
        let _ = stdin.write_all(q.to_string().as_bytes());
    });
    let out = child.wait_with_output().map_err(error)?;
    if !out.status.success() {
        return Err(String::from_utf8_lossy(&out.stderr).into_owned());
    }
    let data: Value = serde_json::from_slice(&out.stdout)
        .map_err(|_| "主机没有返回有效结果，请检查 Python 3 和 SSH 配置".to_string())?;
    if let Some(e) = data["error"].as_str() {
        return Err(e.to_owned());
    }
    Ok(data["data"].clone())
}
#[tauri::command]
async fn api(q: Value) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || request(q))
        .await
        .map_err(error)?
}
struct Session {
    write: Box<dyn Write + Send>,
    master: Option<Box<dyn MasterPty + Send>>,
    child: Option<Box<dyn portable_pty::Child + Send + Sync>>,
    stop: Arc<AtomicBool>,
}
impl Drop for Session {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
        if let Some(c) = &mut self.child {
            let _ = c.kill();
        }
    }
}
type Store = Arc<Mutex<HashMap<String, Session>>>;
fn size(q: &Value) -> PtySize {
    PtySize {
        rows: q["rows"].as_u64().unwrap_or(30).clamp(2, 500) as u16,
        cols: q["cols"].as_u64().unwrap_or(100).clamp(5, 600) as u16,
        pixel_width: 0,
        pixel_height: 0,
    }
}
fn open(q: Value, ch: Channel<String>, store: Store) -> Result<(), String> {
    let id = q["id"].as_str().ok_or("缺少会话")?.to_string();
    let stop = Arc::new(AtomicBool::new(false));
    let mut read: Box<dyn Read + Send>;
    let session = if let Some(port) = q["port"].as_str() {
        let baud = q["baud"].as_u64().ok_or("速率无效")? as u32;
        let port = serialport::new(port, baud)
            .timeout(Duration::from_millis(60))
            .open()
            .map_err(error)?;
        read = Box::new(port.try_clone().map_err(error)?);
        Session {
            write: Box::new(port),
            master: None,
            child: None,
            stop: stop.clone(),
        }
    } else {
        let host = q["host"].as_str().unwrap_or("");
        valid(host)?;
        let root = q["root"].as_str().ok_or("缺少路径")?;
        let pair = native_pty_system().openpty(size(&q)).map_err(error)?;
        let mut cmd = if host.is_empty() {
            let mut c = CommandBuilder::new("powershell.exe");
            c.args(["-NoLogo", "-NoProfile"]);
            c.cwd(root);
            c
        } else {
            let mut c = CommandBuilder::new("ssh.exe");
            c.args([
                "-tt",
                host,
                &format!("cd -- {} && exec bash -i", quote(root)),
            ]);
            c
        };
        cmd.env("TERM", "xterm-256color");
        let child = pair.slave.spawn_command(cmd).map_err(error)?;
        read = pair.master.try_clone_reader().map_err(error)?;
        Session {
            write: pair.master.take_writer().map_err(error)?,
            master: Some(pair.master),
            child: Some(child),
            stop: stop.clone(),
        }
    };
    store.lock().unwrap().insert(id.clone(), session);
    thread::spawn(move || {
        let mut buf = [0; 16384];
        while !stop.load(Ordering::Acquire) {
            match read.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    if ch.send(STANDARD.encode(&buf[..n])).is_err() {
                        break;
                    }
                }
                Err(e) if e.kind() == std::io::ErrorKind::TimedOut => continue,
                Err(_) => break,
            }
        }
        if !stop.load(Ordering::Acquire) {
            store.lock().unwrap().remove(&id);
        }
        let _ = ch.send(String::new());
    });
    Ok(())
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
        let id = q["id"].as_str().ok_or("缺少会话")?;
        let mut map = store.lock().unwrap();
        if q["op"] == "close" {
            map.remove(id);
            return Ok(Value::Null);
        }
        let s = map.get_mut(id).ok_or("连接已断开")?;
        if let Some(t) = q["text"].as_str() {
            s.write.write_all(t.as_bytes()).map_err(error)?;
        } else if let Some(m) = &s.master {
            m.resize(size(&q)).map_err(error)?;
        }
        Ok(Value::Null)
    })
    .await
    .map_err(error)?
}
#[tauri::command]
fn quit(app: tauri::AppHandle) {
    app.exit(0)
}
#[tauri::command]
fn connected(state: tauri::State<'_, Store>) -> usize {
    state.lock().unwrap().len()
}
fn main() {
    tauri::Builder::default().manage(Store::default()).on_window_event(|window,event|{
 if let tauri::WindowEvent::CloseRequested{api,..}=event{
    if let Some(web)=window.get_webview_window("main"){ if web.eval("window.requestExit ? window.requestExit() : window.__TAURI__.core.invoke('quit')").is_ok(){api.prevent_close();}}
 }
}).invoke_handler(tauri::generate_handler![api,connect,io,quit,connected]).run(tauri::generate_context!()).expect("Workbench");
}
