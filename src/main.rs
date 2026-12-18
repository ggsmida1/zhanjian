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
fn request(q: Value) -> Result<Value, String> {
    let host = q["host"].as_str().unwrap_or("");
    valid(host)?;
    if q["op"] == "aliases" {
        return Ok(remote::aliases());
    }
    if !host.is_empty() && matches!(q["op"].as_str(), Some("ls" | "read" | "terminalDir")) {
        return remote::fetch(host, &q);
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
struct Session {
    write: Arc<Mutex<Box<dyn Write + Send>>>,
    master: Option<Box<dyn MasterPty + Send>>,
    child: Option<Box<dyn portable_pty::ChildKiller + Send + Sync>>,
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
fn open(q: Value, ch: Channel<String>, store: Store) -> Result<(), String> {
    let id = q["id"].as_str().ok_or("缺少会话")?.to_string();
    let stop = Arc::new(AtomicBool::new(false));
    let mut read: Box<dyn Read + Send>;
    let mut process = None;
    let session = if let Some(port) = q["port"].as_str() {
        let baud = q["baud"].as_u64().ok_or("速率无效")? as u32;
        let port = serialport::new(port, baud)
            .timeout(Duration::from_millis(60))
            .open()
            .map_err(error)?;
        read = Box::new(port.try_clone().map_err(error)?);
        Session {
            write: Arc::new(Mutex::new(Box::new(port))),
            master: None,
            child: None,
            stop: stop.clone(),
        }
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
            stop: stop.clone(),
        }
    };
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
            let session = map.remove(id);
            drop(map);
            drop(session);
            return Ok(Value::Null);
        }
        let s = map.get_mut(id).ok_or("连接已断开")?;
        if let Some(t) = q["text"].as_str() {
            // An SSH peer can stop reading indefinitely. Never hold the session
            // registry while waiting for that peer or for another writer.
            let writer = s.write.clone();
            let stop = s.stop.clone();
            drop(map);
            let mut out = writer.lock().unwrap();
            if stop.load(Ordering::Acquire) {
                return Err("连接已关闭".into());
            }
            out.write_all(t.as_bytes()).map_err(error)?;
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
fn main() {
    const EXIT_SCRIPT: &str =
        "window.requestExit ? window.requestExit() : window.__TAURI__.core.invoke('quit')";
    tauri::Builder::default()
        .manage(Store::default())
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if let Some(web) = window.get_webview_window("main") {
                    if web.eval(EXIT_SCRIPT).is_ok() {
                        api.prevent_close();
                    }
                }
            }
        })
        .invoke_handler(tauri::generate_handler![api, connect, io, quit, connected])
        .run(tauri::generate_context!())
        .expect("Workbench");
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;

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
    fn closing_one_shell_preserves_others_and_stops_readers() {
        let store = Store::default();
        let (tx, rx) = mpsc::channel();
        let root = std::env::temp_dir();
        for id in ["one", "two"] {
            let tx = tx.clone();
            let channel = Channel::new(move |body| {
                if matches!(body, tauri::ipc::InvokeResponseBody::Json(s) if s == "\"\"") {
                    let _ = tx.send(id);
                }
                Ok(())
            });
            open(json!({"id":id, "root":root}), channel, store.clone()).unwrap();
        }
        drop(tx);
        for id in ["two", "one"] {
            let session = store.lock().unwrap().remove(id).unwrap();
            drop(session);
            assert_eq!(rx.recv_timeout(Duration::from_secs(5)).unwrap(), id);
        }
        assert!(store.lock().unwrap().is_empty());
        assert!(matches!(
            rx.recv_timeout(Duration::from_secs(5)),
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
        let channel = Channel::new(move |body| {
            if let tauri::ipc::InvokeResponseBody::Json(s) = body {
                let _ = tx.send(STANDARD.decode(s.trim_matches('"')).unwrap());
            }
            Ok(())
        });
        open(q, channel, store.clone()).unwrap();
        let writer = store.lock().unwrap()["test"].write.clone();
        writer.lock().unwrap().write_all(command).unwrap();
        drop(writer);
        let mut output = Vec::new();
        while let Ok(chunk) = rx.recv_timeout(Duration::from_secs(12)) {
            if chunk.is_empty() {
                assert!(store.lock().unwrap().is_empty());
                return String::from_utf8_lossy(&output).into_owned();
            }
            output.extend(chunk);
        }
        let sessions = std::mem::take(&mut *store.lock().unwrap());
        panic!("no EOF after shell exit, registered {}", sessions.len());
    }
}
