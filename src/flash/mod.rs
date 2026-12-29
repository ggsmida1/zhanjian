//! Local GUI tool catalog. No firmware commands and no program paths from project files.
mod activity;
mod native;
use crate::{dialogs, error};
use activity::Activity;
use native::{Bounds, Hosted};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    fs,
    os::windows::process::CommandExt,
    path::{Path, PathBuf},
    process::{Child, Command},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tauri::Manager;

#[derive(Serialize, Deserialize, Clone, PartialEq)]
struct Tool {
    id: String,
    name: String,
    path: String,
    #[serde(default)]
    args: String,
    #[serde(default)]
    external: bool,
}

fn executable(path: &str) -> Result<&Path, String> {
    let p = Path::new(path);
    if !matches!(p.components().next(),Some(std::path::Component::Prefix(prefix)) if matches!(prefix.kind(),std::path::Prefix::Disk(_)))
        || !p.is_absolute()
        || !p.extension().is_some_and(|x| x.eq_ignore_ascii_case("exe"))
        || !p.is_file()
    {
        return Err("请选择本机磁盘中存在的 .exe 程序".into());
    }
    Ok(p)
}

struct Running {
    child: Child,
    exe: String,
    external: bool,
    hosted: Option<Hosted>,
    since: Instant,
    warning: String,
}
impl Running {
    fn start(t: &Tool) -> Result<Self, String> {
        let exe = executable(&t.path)?;
        let mut cmd = Command::new(exe);
        cmd.current_dir(exe.parent().ok_or("工具路径无效")?);
        if !t.args.is_empty() {
            cmd.raw_arg(&t.args);
        }
        let child = cmd
            .spawn()
            .map_err(|e| format!("启动 {} 失败：{e}", t.name))?;
        Ok(Self {
            child,
            exe: exe
                .file_name()
                .unwrap_or_default()
                .to_string_lossy()
                .into_owned(),
            external: t.external,
            hosted: None,
            since: Instant::now(),
            warning: String::new(),
        })
    }
    fn window(&self) -> Option<isize> {
        if self.external {
            native::find(self.child.id())
        } else {
            self.hosted.as_ref().filter(|h| h.valid()).map(|h| h.handle)
        }
    }
    fn activity(&self) -> Activity {
        let Some(handle) = self.window() else {
            return Activity::Unknown;
        };
        self.window_activity(handle)
    }
    fn window_activity(&self, handle: isize) -> Activity {
        if self.exe.eq_ignore_ascii_case("QFIL.exe") {
            match activity::qfil_worker(self.child.id()) {
                Some(true) => return Activity::Busy,
                None => return Activity::Unknown,
                Some(false) => {}
            }
        }
        activity::inspect(handle, self.child.id(), &self.exe)
    }
    // Probe the specific instance at click time. Keep the window hosted if
    // the request is refused or the tool needs to display its own prompt.
    fn request_close(&self, expected_pid: Option<u64>) -> Result<(), String> {
        let pid = self.child.id();
        if Some(u64::from(pid)) != expected_pid {
            return Err("工具已切换，请重新操作".into());
        }
        let handle = self.window().ok_or("工具窗口尚未就绪，请稍后重试")?;
        match self.window_activity(handle) {
            Activity::Idle => native::request_close(handle, pid),
            Activity::Busy => Err("检测到烧录活动，请等待完成后再操作".into()),
            Activity::Unknown => Err("未能识别烧录状态，请在工具内退出".into()),
        }
    }
    fn detach(&mut self) -> Result<(), String> {
        if let Some(h) = &self.hosted {
            h.detach()?;
        }
        self.hosted = None;
        self.external = true;
        Ok(())
    }
    fn update(&mut self, parent: isize, rect: Option<Bounds>) -> Result<(), String> {
        if self.external {
            return Ok(());
        }
        if parent == 0 {
            return Err("工作台未能创建可见的工具显示区".into());
        }
        if self.hosted.as_ref().is_some_and(|h| !h.valid()) {
            self.hosted = None;
            self.since = Instant::now();
        }
        if self.hosted.is_none() && self.since.elapsed() >= Duration::from_millis(850) {
            if let Some(hwnd) = native::find(self.child.id()) {
                self.hosted = Some(Hosted::attach(hwnd, self.child.id(), parent)?);
            } else if self.since.elapsed() > Duration::from_secs(12) {
                return Err("未识别到主窗口".into());
            }
        }
        if let Some(h) = &mut self.hosted {
            h.layout(rect)?;
        }
        Ok(())
    }
}

#[derive(Default)]
pub(crate) struct Registry {
    viewport: isize,
    frame: Option<Bounds>,
    picked: Option<String>,
    running: HashMap<String, Running>,
    exiting: bool,
}
pub(crate) type FlashStore = Arc<Mutex<Registry>>;

fn catalog(file: &Path) -> Result<Vec<Tool>, String> {
    match fs::read(file) {
        Ok(b) => serde_json::from_slice(&b).map_err(|e| format!("工具列表损坏：{e}")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(vec![]),
        Err(e) => Err(error(e)),
    }
}
fn list(file: &Path) -> Result<Value, String> {
    let mut entries = vec![];
    for tool in catalog(file)? {
        let mut item = json!(tool);
        if executable(&tool.path).is_ok() {
            item["icon"] = json!(native::icon(&tool.path));
        }
        entries.push(item);
    }
    Ok(json!(entries))
}

impl Registry {
    pub(crate) fn init(&mut self, main: windows_sys::Win32::Foundation::HWND) {
        self.viewport = native::viewport(main);
    }
    fn save(&mut self, file: &Path, next: Vec<Tool>) -> Result<(), String> {
        let old = catalog(file)?;
        let mut ids = HashSet::new();
        for t in &next {
            if t.id.is_empty()
                || t.id.len() > 100
                || !ids.insert(&t.id)
                || t.name.trim().is_empty()
                || t.name.len() > 180
                || t.args.len() > 4096
                || t.args.contains(['\r', '\n', '\0'])
            {
                return Err("请检查工具名称和启动参数".into());
            }
            if !old.iter().any(|o| o.id == t.id && o.path == t.path) {
                if self.picked.as_ref() != Some(&t.path) {
                    return Err("请用浏览按钮选择本机程序".into());
                }
                executable(&t.path)?;
            }
        }
        for id in self.running.keys() {
            if old.iter().find(|t| &t.id == id) != next.iter().find(|t| &t.id == id) {
                return Err("工具正在运行，请先在工具内正常退出".into());
            }
        }
        fs::create_dir_all(file.parent().ok_or("配置目录无效")?).map_err(error)?;
        let tmp = file.with_extension("tmp");
        fs::write(&tmp, serde_json::to_vec_pretty(&next).map_err(error)?).map_err(error)?;
        fs::rename(tmp, file).map_err(error)?;
        self.picked = None;
        Ok(())
    }

    fn reap(&mut self) {
        self.running
            .retain(|_, r| !matches!(r.child.try_wait(), Ok(Some(_))));
    }
    fn detach_embedded(&mut self) -> Result<(), String> {
        for r in self.running.values_mut().filter(|r| !r.external) {
            r.detach()?;
        }
        Ok(())
    }
    fn exit_plan(&self) -> Value {
        let mut confirmed = json!({});
        let mut busy = 0;
        for (id, r) in self.running.iter().filter(|(_, r)| !r.external) {
            match r.activity() {
                Activity::Unknown => continue,
                Activity::Busy => busy += 1,
                Activity::Idle => {}
            }
            confirmed[id] = json!(r.child.id());
        }
        json!({ "confirmed": confirmed, "busy": busy })
    }
    // Recheck immediately before WM_CLOSE. Unrecognized or changed instances
    // stay alive and are detached by shutdown, even on a silent exit.
    fn close_embedded(&mut self, confirmed: &Value) -> Result<(), String> {
        let mut closing = HashSet::new();
        for (id, r) in self.running.iter().filter(|(_, r)| !r.external) {
            let pid = r.child.id();
            if confirmed.get(id).and_then(Value::as_u64) != Some(u64::from(pid)) {
                continue;
            }
            match r.activity() {
                Activity::Unknown => continue,
                Activity::Busy => return Err("检测到烧录活动，请保留工具运行或稍后再退出".into()),
                Activity::Idle => {}
            }
            if let Some(h) = &r.hosted {
                native::request_close(h.handle, pid)
                    .map_err(|_| "烧录工具暂时无法关闭，请先在工具内处理或将其转为独立窗口")?;
                closing.insert(pid);
            }
        }
        let deadline = Instant::now() + Duration::from_secs(4);
        loop {
            self.reap();
            if self
                .running
                .values()
                .all(|r| !closing.contains(&r.child.id()))
            {
                return Ok(());
            }
            if Instant::now() >= deadline {
                return Err("烧录工具尚未退出，请先在工具内处理或将其转为独立窗口。".into());
            }
            std::thread::sleep(Duration::from_millis(80));
        }
    }
    pub(crate) fn shutdown(&mut self) -> Result<(), String> {
        self.reap();
        // A fallback quit without a confirmed prompt must never close a tool.
        self.detach_embedded()?;
        self.exiting = true;
        Ok(())
    }

    fn handle(&mut self, file: &Path, q: Value) -> Result<Value, String> {
        if self.exiting {
            return Err("工作台正在退出".into());
        }
        self.reap();
        let id = q["id"].as_str().unwrap_or_default();
        match q["op"].as_str().unwrap_or_default() {
            "exitPlan" => return Ok(self.exit_plan()),
            "prepareExit" => {
                if q["keep"] == true {
                    self.detach_embedded()?;
                } else {
                    self.close_embedded(&q["confirmed"])?;
                }
            }
            "list" => return list(file),
            "save" => {
                self.save(
                    file,
                    serde_json::from_value(q["tools"].clone()).map_err(error)?,
                )?;
                return list(file);
            }
            // A stale "show window" click must not relaunch an exited tool.
            "activate" => {
                let r = self
                    .running
                    .get(id)
                    .filter(|r| r.external)
                    .ok_or("工具已退出或已收回")?;
                let h = r.window().ok_or("未找到工具窗口，请检查系统任务栏")?;
                native::activate(h, r.child.id());
            }
            "start" => {
                if !self.running.contains_key(id) {
                    let tool = catalog(file)?
                        .into_iter()
                        .find(|t| t.id == id)
                        .ok_or("工具未登记")?;
                    self.running.insert(id.into(), Running::start(&tool)?);
                }
            }
            "mode" => {
                let r = self.running.get_mut(id).ok_or("工具已退出")?;
                if q["external"] == true {
                    r.detach()?;
                } else {
                    r.external = false;
                    r.since = Instant::now();
                }
                r.warning.clear();
            }
            "close" => {
                let r = self.running.get(id).ok_or("工具已退出")?;
                r.request_close(q["pid"].as_u64())?;
            }
            "sync" => {
                let rect: Option<Bounds> =
                    serde_json::from_value(q["rect"].clone()).map_err(error)?;
                if rect.is_some_and(|r| {
                    [r.x, r.y, r.width, r.height]
                        .iter()
                        .any(|n| !(0..=65535).contains(n))
                        || r.menu.is_some_and(|[x, y, right, bottom]| {
                            x < 0
                                || y < 0
                                || x >= right
                                || y >= bottom
                                || right > r.width
                                || bottom > r.height
                        })
                }) {
                    return Err("工具窗口尺寸无效".into());
                }
                for (key, r) in &mut self.running {
                    if let Err(e) = r.update(self.viewport, if key == id { rect } else { None }) {
                        r.detach()?;
                        r.warning = format!("无法内嵌，已保留独立窗口：{e}");
                    }
                }
                let frame = self
                    .running
                    .get(id)
                    .and_then(|r| r.hosted.as_ref())
                    .and(rect);
                if self.frame != frame {
                    native::position(self.viewport, self.frame, frame);
                    self.frame = frame;
                }
            }
            _ => return Err("未知工具操作".into()),
        }
        let mut result = json!({});
        for (key, r) in &self.running {
            result[key] = json!({
                "pid": r.child.id(),
                "mode": if r.external {"external"} else if r.hosted.is_some() {"embedded"} else {"starting"},
                "fixed": r.hosted.as_ref().and_then(Hosted::fixed),
                "warning": r.warning
            });
        }
        Ok(result)
    }
}

#[tauri::command]
pub(crate) async fn flash(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, FlashStore>,
    q: Value,
) -> Result<Value, String> {
    if window.label() != "main" {
        return Err("只能在主窗口管理工具".into());
    }
    let file: PathBuf = window
        .path()
        .app_config_dir()
        .map_err(error)?
        .join("flash-tools.json");
    let store = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        if q["op"] == "pick" {
            let path = dialogs::pick_tool()?;
            if path.is_empty() {
                return Ok(Value::Null);
            }
            executable(&path)?;
            store.lock().map_err(error)?.picked = Some(path.clone());
            return Ok(json!(path));
        }
        store.lock().map_err(error)?.handle(&file, q)
    })
    .await
    .map_err(error)?
}

#[cfg(test)]
mod tests;
