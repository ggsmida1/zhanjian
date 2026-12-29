//! Read-only, exit-time probe of controls on our tools' HWNDs. A running
//! process (or even a connected device) is not evidence of a firmware write.
use super::native::belongs;
use std::time::{Duration, Instant};
use windows_sys::Win32::{Foundation::HWND, UI::WindowsAndMessaging::*};

#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) enum Activity {
    Idle,
    Busy,
    Unknown,
}

// QFIL can hand off a transfer while its main form still shows the previous
// status. Match only workers belonging to this instance, never by name alone.
pub(super) fn qfil_worker(pid: u32) -> Option<bool> {
    use windows_sys::Win32::{
        Foundation::{CloseHandle, GetLastError, ERROR_NO_MORE_FILES, INVALID_HANDLE_VALUE},
        System::Diagnostics::ToolHelp::*,
    };
    unsafe {
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snapshot == INVALID_HANDLE_VALUE {
            return None;
        }
        let mut entry = PROCESSENTRY32W::default();
        entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
        let mut ok = Process32FirstW(snapshot, &mut entry);
        let result = loop {
            if ok == 0 {
                break (GetLastError() == ERROR_NO_MORE_FILES).then_some(false);
            }
            if entry.th32ParentProcessID == pid {
                let name = String::from_utf16_lossy(
                    entry
                        .szExeFile
                        .split(|&ch| ch == 0)
                        .next()
                        .unwrap_or_default(),
                );
                if name.eq_ignore_ascii_case("fh_loader.exe")
                    || name.eq_ignore_ascii_case("QSaharaServer.exe")
                {
                    break Some(true);
                }
            }
            ok = Process32NextW(snapshot, &mut entry);
        };
        CloseHandle(snapshot);
        result
    }
}

#[derive(Default)]
struct Controls {
    busy: bool,
    disconnected: bool,
    port: Option<bool>,
    exit: Option<bool>,
    action: Option<bool>,
    setup: bool,
}

impl Controls {
    fn observe(&mut self, button: bool, text: &str, enabled: bool) {
        let label = text
            .trim()
            .trim_end_matches(['.', ' ', '…'])
            .replace('&', "")
            .to_lowercase();
        if !button {
            self.disconnected |= matches!(
                label.as_str(),
                "no port available"
                    | "没有发现设备"
                    | "未发现设备"
                    | "no devices found"
                    | "no device found"
            );
            self.busy |= [
                "正在烧录",
                "正在下载",
                "正在写入",
                "正在升级",
                "downloading",
                "flashing",
                "writing flash",
            ]
            .iter()
            .any(|prefix| label.starts_with(prefix));
            return;
        }
        match label.as_str() {
            "stop" | "stop download" | "abort" | "cancel download" | "停止" | "停止下载"
            | "取消下载" | "中止"
                if enabled =>
            {
                self.busy = true
            }
            "select port" => self.port = Some(enabled),
            "exit" => self.exit = Some(enabled),
            "download" | "download content" | "run" | "upgrade" | "执行" | "升级" | "下载" => {
                self.action = Some(enabled)
            }
            "load content" | "browse" | "switch" | "切换" | "固件" | "firmware" if enabled => {
                self.setup = true
            }
            _ => {}
        }
    }

    fn classify(&self, exe: &str) -> Activity {
        if self.busy {
            return Activity::Busy;
        }
        if exe.eq_ignore_ascii_case("QFIL.exe") {
            if self.port == Some(true)
                && self.exit == Some(true)
                && (self.disconnected || (self.setup && self.action == Some(true)))
            {
                return Activity::Idle;
            }
        } else if exe.eq_ignore_ascii_case("RKDevTool.exe")
            && (self.disconnected || (self.action == Some(true) && self.setup))
        {
            return Activity::Idle;
        }
        Activity::Unknown
    }
}

struct Scan {
    root: HWND,
    controls: Controls,
    deadline: Instant,
    failed: bool,
}

unsafe extern "system" fn visit(hwnd: HWND, param: isize) -> i32 {
    // EnumChildWindows is synchronous. Ignore the root's own WS_VISIBLE:
    // switching scenes and showing a dialog both hide the hosted window.
    let s = &mut *(param as *mut Scan);
    if Instant::now() >= s.deadline {
        s.failed = true;
        return 0;
    }
    let mut class = [0; 96];
    let n = GetClassNameW(hwnd, class.as_mut_ptr(), class.len() as i32);
    let class = String::from_utf16_lossy(&class[..n as usize]).to_ascii_lowercase();
    let button = class == "button" || class.starts_with("windowsforms10.button.");
    if !button && class != "static" && !class.starts_with("windowsforms10.static.") {
        return 1;
    }
    let mut h = hwnd;
    let mut enabled = true;
    while h != s.root {
        if h.is_null() {
            return 1;
        }
        let style = GetWindowLongPtrW(h, GWL_STYLE) as u32;
        if style & WS_VISIBLE == 0 {
            return 1;
        }
        enabled &= style & WS_DISABLED == 0;
        h = GetParent(h);
    }
    // Skip input fields and log views. Bound each cross-process
    // message as well as the scan; a timeout is not an idle indication.
    let mut text = [0u16; 80];
    let mut n = 0;
    if SendMessageTimeoutW(
        hwnd,
        WM_GETTEXT,
        text.len(),
        text.as_mut_ptr() as isize,
        SMTO_ABORTIFHUNG | SMTO_ERRORONEXIT,
        60,
        &mut n,
    ) == 0
    {
        s.failed = true;
        return 0;
    }
    if n > 0 && n < text.len() {
        s.controls
            .observe(button, &String::from_utf16_lossy(&text[..n]), enabled);
    }
    1
}

pub(super) fn inspect(handle: isize, pid: u32, exe: &str) -> Activity {
    let root = handle as HWND;
    if !belongs(root, pid)
        || unsafe {
            IsHungAppWindow(root) != 0
                || GetWindowLongPtrW(root, GWL_STYLE) as u32 & WS_DISABLED != 0
        }
    {
        return Activity::Unknown;
    }
    let mut scan = Scan {
        root,
        controls: Controls::default(),
        deadline: Instant::now() + Duration::from_millis(250),
        failed: false,
    };
    unsafe {
        EnumChildWindows(root, Some(visit), std::ptr::addr_of_mut!(scan) as isize);
    }
    if scan.failed
        || !belongs(root, pid)
        || unsafe { GetWindowLongPtrW(root, GWL_STYLE) as u32 & WS_DISABLED != 0 }
    {
        Activity::Unknown
    } else {
        scan.controls.classify(exe)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn qfil_idle_without_port_and_busy_override() {
        let mut c = Controls::default();
        c.observe(true, "Select Port ...", true);
        c.observe(true, "Exit", true);
        c.observe(true, "Download Content", false);
        assert_eq!(c.classify("QFIL.exe"), Activity::Unknown);
        c.observe(false, "No Port Available", true);
        assert_eq!(c.classify("QFIL.exe"), Activity::Idle);
        assert_eq!(c.classify("Other.exe"), Activity::Unknown);
        c.observe(true, "Stop", true);
        assert_eq!(c.classify("QFIL.exe"), Activity::Busy);
    }

    #[test]
    fn rk_idle_and_writing() {
        let mut c = Controls::default();
        c.observe(false, "没有发现设备", true);
        assert_eq!(c.classify("RKDevTool.exe"), Activity::Idle);
        c.observe(false, "正在写入 45%", true);
        assert_eq!(c.classify("RKDevTool.exe"), Activity::Busy);
    }
}
