#![windows_subsystem = "windows"]

mod dialogs;
mod flash;
mod protocol;
mod remote;
mod session;
mod window;

use protocol::{ApiAction, AsyncApiAction};
use serde_json::{json, Value};
use session::Store;
use tauri::{ipc::Channel, Manager};

pub(crate) fn valid(host: &str) -> Result<(), String> {
    if host.starts_with('-')
        || !host
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"_.-@".contains(&c))
    {
        return Err("请使用 SSH 配置中的主机别名或 user@host".into());
    }
    Ok(())
}

pub(crate) fn error(e: impl ToString) -> String {
    e.to_string()
}

pub(crate) fn quote(s: &str) -> String {
    format!("'{}'", s.replace(char::from(39), "'\"'\"'"))
}

pub(crate) fn unpack(out: Vec<u8>) -> Result<Value, String> {
    const INVALID: &str = "主机没有返回有效结果，请检查 Python 3 和 SSH 配置";
    // Both one-shot helpers finish a reply with LF. A closed transport can
    // otherwise look like a successful write even when the frame was cut off.
    if !out.ends_with(b"\n") {
        return Err(INVALID.into());
    }
    let mut reply: Value = serde_json::from_slice(&out).map_err(|_| INVALID.to_owned())?;
    match reply.get("error") {
        Some(Value::String(message)) => Err(message.clone()),
        Some(_) => Err(INVALID.into()),
        None => reply
            .get_mut("data")
            .filter(|data| !data.is_null())
            .map(Value::take)
            .ok_or_else(|| INVALID.to_owned()),
    }
}

pub(crate) fn request(q: Value) -> Result<Value, String> {
    match ApiAction::parse(&q)? {
        ApiAction::Aliases => Ok(remote::aliases()),
        ApiAction::ReadPool { host } => remote::fetch(host, &q),
        ApiAction::RemoteGit => remote::fetch_git(&q),
        ApiAction::TransferDrop => dialogs::transfer_drop_folder(),
        ApiAction::TransferList { host } => unpack(remote::transfer_list(host, &q)?),
        ApiAction::PickUploads => dialogs::pick_uploads(),
        ApiAction::PickSaveLog { suggested_name } => dialogs::pick_save_log(suggested_name),
        ApiAction::BrowseFolder => dialogs::browse_folder(),
        ApiAction::Helper { host } => unpack(remote::run_helper(host, &q)?),
    }
}

#[tauri::command]
async fn api(q: Value) -> Result<Value, String> {
    match AsyncApiAction::classify(&q) {
        AsyncApiAction::TransferControl => remote::transfer_control(&q),
        // Do not queue cancellation behind the work it needs to stop.
        AsyncApiAction::CancelSearch => {
            remote::cancel_search(&q);
            Ok(Value::Null)
        }
        AsyncApiAction::TrackedSearch => {
            let search = remote::Search::register(&q)?;
            tauri::async_runtime::spawn_blocking(move || search.execute(&q))
                .await
                .map_err(error)?
        }
        AsyncApiAction::BlockingRequest => tauri::async_runtime::spawn_blocking(move || request(q))
            .await
            .map_err(error)?,
    }
}

#[tauri::command]
async fn transfer(q: Value, progress: Channel<Value>) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        remote::transfer(&q, |data| {
            let _ = progress.send(data);
        })
    })
    .await
    .map_err(error)?
}

#[tauri::command]
async fn build_download(q: Value, progress: Channel<u64>) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let dest = dialogs::browse_folder()?;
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

#[tauri::command]
async fn connect(
    q: Value,
    ch: Channel<String>,
    state: tauri::State<'_, Store>,
) -> Result<(), String> {
    let store = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || session::open(q, ch, store))
        .await
        .map_err(error)?
}

#[tauri::command]
async fn io(q: Value, state: tauri::State<'_, Store>) -> Result<Value, String> {
    let store = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || session::handle_io(q, store))
        .await
        .map_err(error)?
}

#[tauri::command]
async fn quit(
    app: tauri::AppHandle,
    state: tauri::State<'_, Store>,
    tools: tauri::State<'_, flash::FlashStore>,
) -> Result<(), String> {
    let tools = tools.inner().clone();
    tauri::async_runtime::spawn_blocking(move || tools.lock().map_err(error)?.shutdown())
        .await
        .map_err(error)??;
    remote::shutdown();
    let sessions = std::mem::take(&mut *state.lock().unwrap());
    drop(sessions);
    app.exit(0);
    Ok(())
}

#[tauri::command]
fn connected(state: tauri::State<'_, Store>) -> usize {
    state.lock().unwrap().len()
}

#[tauri::command]
fn focus_main(app: tauri::AppHandle) -> Result<(), String> {
    window::focus_main_window(&app)
}

#[tauri::command]
fn set_window_theme(app: tauri::AppHandle, dark: bool, ocean: bool) -> Result<(), String> {
    window::set_all_window_themes(&app, dark, ocean)
}

fn main() {
    remote::prewarm_last_host();
    const EXIT_SCRIPT: &str =
        "window.requestExit ? window.requestExit() : window.__TAURI__.core.invoke('quit')";
    tauri::Builder::default()
        .manage(Store::default())
        .manage(flash::FlashStore::default())
        .setup(|app| {
            if let Some(main) = app.get_webview_window("main") {
                let hwnd = main.hwnd()?.0;
                app.state::<flash::FlashStore>().lock().unwrap().init(hwnd);
            }
            Ok(())
        })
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
        .invoke_handler(tauri::generate_handler![
            api,
            flash::flash,
            transfer,
            build_download,
            connect,
            io,
            quit,
            connected,
            focus_main,
            set_window_theme
        ])
        .run(tauri::generate_context!())
        .expect("Workbench");
}

#[cfg(test)]
mod tests;
