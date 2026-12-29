use crate::error;
use serde_json::{json, Value};
use std::{
    ffi::{c_void, OsString},
    os::windows::{ffi::OsStringExt, process::CommandExt},
    process::Command,
    ptr,
};

#[repr(C)]
#[derive(Clone, Copy)]
struct Guid {
    data1: u32,
    data2: u16,
    data3: u16,
    data4: [u8; 8],
}

#[repr(C)]
struct ComDlgFilterSpec {
    psz_name: *const u16,
    psz_spec: *const u16,
}

const COINIT_APARTMENTTHREADED: u32 = 0x2;
const COINIT_DISABLE_OLE1DDE: u32 = 0x4;
const CLSCTX_INPROC_SERVER: u32 = 0x1;
const S_OK: i32 = 0;
const S_FALSE: i32 = 1;
const RPC_E_CHANGED_MODE: i32 = -2147417850; // 0x80010106
const HRESULT_ERROR_CANCELLED: i32 = -2147023673; // 0x800704C7

const FOS_OVERWRITEPROMPT: u32 = 0x0000_0002;
const FOS_NOCHANGEDIR: u32 = 0x0000_0008;
const FOS_PICKFOLDERS: u32 = 0x0000_0020;
const FOS_FORCEFILESYSTEM: u32 = 0x0000_0040;
const FOS_ALLOWMULTISELECT: u32 = 0x0000_0200;
const FOS_PATHMUSTEXIST: u32 = 0x0000_0800;
const FOS_FILEMUSTEXIST: u32 = 0x0000_1000;
const SIGDN_FILESYSPATH: u32 = 0x8005_8000;

// CLSID_FileOpenDialog = {DC1C5A9C-E88A-4DDE-A5A1-60F82A20AEF7}
const CLSID_FILE_OPEN_DIALOG: Guid = Guid {
    data1: 0xDC1C_5A9C,
    data2: 0xE88A,
    data3: 0x4DDE,
    data4: [0xA5, 0xA1, 0x60, 0xF8, 0x2A, 0x20, 0xAE, 0xF7],
};
// IID_IFileOpenDialog = {D57C7288-D4AD-4768-BE02-9D969532D960}
const IID_IFILE_OPEN_DIALOG: Guid = Guid {
    data1: 0xD57C_7288,
    data2: 0xD4AD,
    data3: 0x4768,
    data4: [0xBE, 0x02, 0x9D, 0x96, 0x95, 0x32, 0xD9, 0x60],
};
// CLSID_FileSaveDialog = {C0B4E2F3-BA21-4773-8DBA-335EC946EB8B}
const CLSID_FILE_SAVE_DIALOG: Guid = Guid {
    data1: 0xC0B4_E2F3,
    data2: 0xBA21,
    data3: 0x4773,
    data4: [0x8D, 0xBA, 0x33, 0x5E, 0xC9, 0x46, 0xEB, 0x8B],
};
// IID_IFileSaveDialog = {84BCCD23-5FDE-4CDB-AEA4-AF64B83D78AB}
const IID_IFILE_SAVE_DIALOG: Guid = Guid {
    data1: 0x84BC_CD23,
    data2: 0x5FDE,
    data3: 0x4CDB,
    data4: [0xAE, 0xA4, 0xAF, 0x64, 0xB8, 0x3D, 0x78, 0xAB],
};
// FOLDERID_Desktop = {B4BFCC3A-DB2C-424C-B029-7FE99A87C641}
const FOLDERID_DESKTOP: Guid = Guid {
    data1: 0xB4BF_CC3A,
    data2: 0xDB2C,
    data3: 0x424C,
    data4: [0xB0, 0x29, 0x7F, 0xE9, 0x9A, 0x87, 0xC6, 0x41],
};

#[link(name = "ole32")]
unsafe extern "system" {
    fn CoInitializeEx(pv_reserved: *mut c_void, dw_co_init: u32) -> i32;
    fn CoUninitialize();
    fn CoCreateInstance(
        rclsid: *const Guid,
        p_unk_outer: *mut c_void,
        dw_cls_context: u32,
        riid: *const Guid,
        ppv: *mut *mut c_void,
    ) -> i32;
    fn CoTaskMemFree(pv: *mut c_void);
}

#[link(name = "shell32")]
unsafe extern "system" {
    fn SHGetKnownFolderPath(
        rfid: *const Guid,
        dw_flags: u32,
        h_token: *mut c_void,
        ppsz_path: *mut *mut u16,
    ) -> i32;
}

struct ComGuard(bool);
impl ComGuard {
    fn init_sta() -> Result<Self, String> {
        let hr = unsafe { CoInitializeEx(ptr::null_mut(), COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE) };
        if hr == S_OK || hr == S_FALSE {
            Ok(Self(true))
        } else if hr == RPC_E_CHANGED_MODE {
            Ok(Self(false))
        } else {
            Err(format!("COM 初始化失败 (0x{:08X})", hr as u32))
        }
    }
}
impl Drop for ComGuard {
    fn drop(&mut self) {
        if self.0 {
            unsafe { CoUninitialize() };
        }
    }
}

struct ComPtr(*mut c_void);
impl ComPtr {
    unsafe fn vtable(&self) -> *const *const c_void {
        *(self.0 as *const *const *const c_void)
    }
}
impl Drop for ComPtr {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                let release: unsafe extern "system" fn(*mut c_void) -> u32 =
                    std::mem::transmute(*self.vtable().add(2));
                release(self.0);
            }
        }
    }
}

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

unsafe fn co_task_string(ptr_w: *mut u16) -> String {
    if ptr_w.is_null() {
        return String::new();
    }
    let mut len = 0usize;
    while *ptr_w.add(len) != 0 {
        len += 1;
    }
    let slice = std::slice::from_raw_parts(ptr_w, len);
    let out = OsString::from_wide(slice).to_string_lossy().into_owned();
    CoTaskMemFree(ptr_w.cast());
    out
}

fn check_hr(hr: i32, context: &str) -> Result<(), String> {
    if hr >= 0 {
        Ok(())
    } else {
        Err(format!("{context} (0x{:08X})", hr as u32))
    }
}

unsafe fn create_com_object(clsid: &Guid, iid: &Guid, context: &str) -> Result<ComPtr, String> {
    let mut raw: *mut c_void = ptr::null_mut();
    let hr = CoCreateInstance(clsid, ptr::null_mut(), CLSCTX_INPROC_SERVER, iid, &mut raw);
    check_hr(hr, context)?;
    if raw.is_null() {
        return Err(format!("{context}: 空指针"));
    }
    Ok(ComPtr(raw))
}

unsafe fn dialog_add_options(dlg: &ComPtr, flags: u32) -> Result<(), String> {
    let get_options: unsafe extern "system" fn(*mut c_void, *mut u32) -> i32 =
        std::mem::transmute(*dlg.vtable().add(10));
    let set_options: unsafe extern "system" fn(*mut c_void, u32) -> i32 =
        std::mem::transmute(*dlg.vtable().add(9));
    let mut current = 0u32;
    check_hr(get_options(dlg.0, &mut current), "读取对话框选项失败")?;
    check_hr(set_options(dlg.0, current | flags), "设置对话框选项失败")
}

unsafe fn dialog_set_title(dlg: &ComPtr, title: &str) -> Result<(), String> {
    let set_title: unsafe extern "system" fn(*mut c_void, *const u16) -> i32 =
        std::mem::transmute(*dlg.vtable().add(17));
    let w = wide(title);
    check_hr(set_title(dlg.0, w.as_ptr()), "设置对话框标题失败")
}

unsafe fn dialog_set_file_name(dlg: &ComPtr, name: &str) -> Result<(), String> {
    let set_name: unsafe extern "system" fn(*mut c_void, *const u16) -> i32 =
        std::mem::transmute(*dlg.vtable().add(15));
    let w = wide(name);
    check_hr(set_name(dlg.0, w.as_ptr()), "设置默认文件名失败")
}

unsafe fn dialog_set_default_ext(dlg: &ComPtr, ext: &str) -> Result<(), String> {
    let set_ext: unsafe extern "system" fn(*mut c_void, *const u16) -> i32 =
        std::mem::transmute(*dlg.vtable().add(22));
    let w = wide(ext);
    check_hr(set_ext(dlg.0, w.as_ptr()), "设置默认扩展名失败")
}

unsafe fn dialog_set_file_types(dlg: &ComPtr, specs: &[(&str, &str)]) -> Result<(), String> {
    let set_types: unsafe extern "system" fn(*mut c_void, u32, *const ComDlgFilterSpec) -> i32 =
        std::mem::transmute(*dlg.vtable().add(4));
    let set_index: unsafe extern "system" fn(*mut c_void, u32) -> i32 =
        std::mem::transmute(*dlg.vtable().add(5));
    let backing: Vec<(Vec<u16>, Vec<u16>)> = specs
        .iter()
        .map(|(n, s)| (wide(n), wide(s)))
        .collect();
    let raw_specs: Vec<ComDlgFilterSpec> = backing
        .iter()
        .map(|(n, s)| ComDlgFilterSpec {
            psz_name: n.as_ptr(),
            psz_spec: s.as_ptr(),
        })
        .collect();
    check_hr(
        set_types(dlg.0, raw_specs.len() as u32, raw_specs.as_ptr()),
        "设置文件过滤器失败",
    )?;
    check_hr(set_index(dlg.0, 1), "设置默认过滤器失败")
}

unsafe fn dialog_show(dlg: &ComPtr) -> Result<bool, String> {
    let show: unsafe extern "system" fn(*mut c_void, *mut c_void) -> i32 =
        std::mem::transmute(*dlg.vtable().add(3));
    let hr = show(dlg.0, ptr::null_mut());
    if hr == HRESULT_ERROR_CANCELLED {
        return Ok(false);
    }
    check_hr(hr, "无法打开文件对话框")?;
    Ok(true)
}

unsafe fn shell_item_path(item: &ComPtr) -> Result<String, String> {
    let get_name: unsafe extern "system" fn(*mut c_void, u32, *mut *mut u16) -> i32 =
        std::mem::transmute(*item.vtable().add(5));
    let mut raw: *mut u16 = ptr::null_mut();
    check_hr(get_name(item.0, SIGDN_FILESYSPATH, &mut raw), "读取选中路径失败")?;
    Ok(co_task_string(raw))
}

unsafe fn dialog_get_result_path(dlg: &ComPtr) -> Result<String, String> {
    let get_result: unsafe extern "system" fn(*mut c_void, *mut *mut c_void) -> i32 =
        std::mem::transmute(*dlg.vtable().add(20));
    let mut item_raw: *mut c_void = ptr::null_mut();
    check_hr(get_result(dlg.0, &mut item_raw), "读取对话框结果失败")?;
    let item = ComPtr(item_raw);
    shell_item_path(&item)
}

unsafe fn open_dialog_get_results(dlg: &ComPtr) -> Result<Vec<String>, String> {
    let get_results: unsafe extern "system" fn(*mut c_void, *mut *mut c_void) -> i32 =
        std::mem::transmute(*dlg.vtable().add(27));
    let mut array_raw: *mut c_void = ptr::null_mut();
    check_hr(get_results(dlg.0, &mut array_raw), "读取多选文件失败")?;
    let array = ComPtr(array_raw);
    let get_count: unsafe extern "system" fn(*mut c_void, *mut u32) -> i32 =
        std::mem::transmute(*array.vtable().add(7));
    let get_item_at: unsafe extern "system" fn(*mut c_void, u32, *mut *mut c_void) -> i32 =
        std::mem::transmute(*array.vtable().add(8));
    let mut count = 0u32;
    check_hr(get_count(array.0, &mut count), "读取文件数量失败")?;
    let mut paths = Vec::with_capacity(count as usize);
    for i in 0..count {
        let mut item_raw: *mut c_void = ptr::null_mut();
        check_hr(get_item_at(array.0, i, &mut item_raw), "读取文件项失败")?;
        let item = ComPtr(item_raw);
        paths.push(shell_item_path(&item)?);
    }
    Ok(paths)
}

pub(crate) fn sanitize_log_filename(suggested: &str) -> String {
    let safe: String = suggested
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
        .collect();
    let trimmed = safe.trim_start_matches('.');
    if trimmed.is_empty() {
        "serial.log".to_owned()
    } else {
        trimmed.to_owned()
    }
}

pub(crate) fn desktop_folder() -> Result<String, String> {
    let mut raw: *mut u16 = ptr::null_mut();
    let hr = unsafe { SHGetKnownFolderPath(&FOLDERID_DESKTOP, 0, ptr::null_mut(), &mut raw) };
    check_hr(hr, "无法获取桌面路径")?;
    Ok(unsafe { co_task_string(raw) })
}

/// Native Win32 folder picker (`IFileOpenDialog` + `FOS_PICKFOLDERS`).
pub(crate) fn browse_folder() -> Result<Value, String> {
    let _com = ComGuard::init_sta()?;
    unsafe {
        let dlg = create_com_object(
            &CLSID_FILE_OPEN_DIALOG,
            &IID_IFILE_OPEN_DIALOG,
            "无法创建目录选择对话框",
        )?;
        dialog_add_options(
            &dlg,
            FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM | FOS_PATHMUSTEXIST | FOS_NOCHANGEDIR,
        )?;
        dialog_set_title(&dlg, "选择工程目录")?;
        if !dialog_show(&dlg)? {
            return Ok(json!(""));
        }
        Ok(json!(dialog_get_result_path(&dlg)?))
    }
}

pub(crate) fn pick_tool() -> Result<String, String> {
    let _com = ComGuard::init_sta()?;
    unsafe {
        let dlg = create_com_object(
            &CLSID_FILE_OPEN_DIALOG,
            &IID_IFILE_OPEN_DIALOG,
            "无法打开工具选择器",
        )?;
        dialog_add_options(
            &dlg,
            FOS_FORCEFILESYSTEM | FOS_FILEMUSTEXIST | FOS_NOCHANGEDIR,
        )?;
        dialog_set_file_types(&dlg, &[("Windows 应用程序 (*.exe)", "*.exe")])?;
        dialog_set_title(&dlg, "选择本机烧录工具")?;
        if !dialog_show(&dlg)? {
            return Ok(String::new());
        }
        dialog_get_result_path(&dlg)
    }
}

/// Native Win32 multi-file open dialog (`IFileOpenDialog` + `FOS_ALLOWMULTISELECT`).
pub(crate) fn pick_uploads() -> Result<Value, String> {
    let _com = ComGuard::init_sta()?;
    unsafe {
        let dlg = create_com_object(
            &CLSID_FILE_OPEN_DIALOG,
            &IID_IFILE_OPEN_DIALOG,
            "无法创建上传文件对话框",
        )?;
        dialog_add_options(
            &dlg,
            FOS_ALLOWMULTISELECT | FOS_FORCEFILESYSTEM | FOS_FILEMUSTEXIST | FOS_NOCHANGEDIR,
        )?;
        dialog_set_title(&dlg, "选择要上传的文件")?;
        if !dialog_show(&dlg)? {
            return Ok(json!([]));
        }
        Ok(json!(open_dialog_get_results(&dlg)?))
    }
}

/// Native Win32 save dialog (`IFileSaveDialog`) for serial recording logs.
pub(crate) fn pick_save_log(suggested: &str) -> Result<Value, String> {
    let file_name = sanitize_log_filename(suggested);
    let _com = ComGuard::init_sta()?;
    unsafe {
        let dlg = create_com_object(
            &CLSID_FILE_SAVE_DIALOG,
            &IID_IFILE_SAVE_DIALOG,
            "无法打开保存文件对话框",
        )?;
        dialog_add_options(&dlg, FOS_OVERWRITEPROMPT | FOS_FORCEFILESYSTEM | FOS_NOCHANGEDIR)?;
        dialog_set_file_types(
            &dlg,
            &[
                ("Log files (*.log)", "*.log"),
                ("Text files (*.txt)", "*.txt"),
                ("All files (*.*)", "*.*"),
            ],
        )?;
        dialog_set_default_ext(&dlg, "log")?;
        dialog_set_file_name(&dlg, &file_name)?;
        if !dialog_show(&dlg)? {
            return Ok(json!(""));
        }
        Ok(json!(dialog_get_result_path(&dlg)?))
    }
}

// A captured WebView pointer can be released outside the window. Resolve the
// open directory without staging a potentially multi-GiB file for an OLE drag.
pub(crate) fn transfer_drop_folder() -> Result<Value, String> {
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
        "Progman" | "WorkerW" => return Ok(json!(desktop_folder()?)),
        "CabinetWClass" | "ExploreWClass" => (window as usize).to_string(),
        _ => return Err("请将文件拖到桌面或资源管理器的文件夹窗口".into()),
    };
    let output = Command::new("powershell.exe")
        .creation_flags(0x08000000)
        .env("WB_DROP_TARGET", target)
        .args([
            "-NoLogo",
            "-NoProfile",
            "-Sta",
            "-Command",
            r#"
            [Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
            $shell = New-Object -ComObject Shell.Application
            $matches = @($shell.Windows() | Where-Object { $_.HWND -eq [long]$env:WB_DROP_TARGET })
            if ($matches.Count -eq 1) { [Console]::Write($matches[0].Document.Folder.Self.Path) }
        "#,
        ])
        .output()
        .map_err(error)?;
    let path = String::from_utf8(output.stdout).map_err(error)?;
    let folder = std::path::Path::new(&path);
    if folder.is_absolute() && folder.is_dir() {
        Ok(json!(path))
    } else {
        // Multiple Explorer tabs can share a HWND. Never guess which one.
        browse_folder()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_log_filename_strips_unsafe_characters_and_leading_dots() {
        assert_eq!(sanitize_log_filename("...bad/name?.log"), "badname.log");
        assert_eq!(sanitize_log_filename("   "), "serial.log");
        assert_eq!(sanitize_log_filename("board_01-uart.log"), "board_01-uart.log");
    }

    #[test]
    fn native_com_dialogs_and_desktop_folder_initialize_cleanly() {
        let desktop = desktop_folder().unwrap();
        assert!(std::path::Path::new(&desktop).is_dir(), "{desktop}");

        let _com = ComGuard::init_sta().unwrap();
        unsafe {
            let open_dlg = create_com_object(
                &CLSID_FILE_OPEN_DIALOG,
                &IID_IFILE_OPEN_DIALOG,
                "open dialog",
            )
            .unwrap();
            dialog_add_options(
                &open_dlg,
                FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM | FOS_PATHMUSTEXIST | FOS_NOCHANGEDIR,
            )
            .unwrap();
            dialog_set_title(&open_dlg, "选择工程目录").unwrap();

            let save_dlg = create_com_object(
                &CLSID_FILE_SAVE_DIALOG,
                &IID_IFILE_SAVE_DIALOG,
                "save dialog",
            )
            .unwrap();
            dialog_add_options(&save_dlg, FOS_OVERWRITEPROMPT | FOS_FORCEFILESYSTEM).unwrap();
            dialog_set_file_types(&save_dlg, &[("Log files (*.log)", "*.log")]).unwrap();
            dialog_set_default_ext(&save_dlg, "log").unwrap();
            dialog_set_file_name(&save_dlg, "serial.log").unwrap();
        }
    }
}
