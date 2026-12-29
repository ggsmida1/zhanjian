//! Only windows of processes that this Workbench instance launched are eligible.
use serde::Deserialize;
use std::ptr::null_mut;
use windows_sys::Win32::{
    Foundation::{GetLastError, SetLastError, HWND, RECT},
    UI::WindowsAndMessaging::*,
};

#[derive(Deserialize, Clone, Copy, PartialEq, Debug)]
pub(super) struct Bounds {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
    #[serde(default)]
    pub left: i32,
    #[serde(default)]
    pub top: i32,
    // Context menu intersection in viewport-local physical pixels.
    #[serde(default)]
    pub menu: Option<[i32; 4]>,
}

// The UI thread owns this clip window. The OS destroys it with the main window.
// The viewport clips legacy fixed-pixel dialogs without altering their window regions.
pub(super) fn viewport(parent: HWND) -> isize {
    unsafe {
        // Wry's full-client child normally paints across its siblings. Clipping
        // only the tool viewport leaves the tool clickable behind a black page.
        // Set the flag on Wry itself before the first tool is shown. If Wry
        // changes its host class, fall back to independent windows instead.
        let web = FindWindowExW(
            parent,
            null_mut(),
            windows_sys::w!("WRY_WEBVIEW"),
            null_mut(),
        );
        if web.is_null() {
            return 0;
        }
        let flags = GetWindowLongPtrW(web, GWL_STYLE);
        if style(web, flags | WS_CLIPSIBLINGS as isize).is_err()
            || GetWindowLongPtrW(web, GWL_STYLE) as u32 & WS_CLIPSIBLINGS == 0
        {
            return 0;
        }
        CreateWindowExW(
            0,
            windows_sys::w!("STATIC"),
            null_mut(),
            WS_CHILD | WS_CLIPCHILDREN | WS_CLIPSIBLINGS,
            0,
            0,
            0,
            0,
            parent,
            null_mut(),
            null_mut(),
            null_mut(),
        ) as isize
    }
}

// A WebView menu cannot paint above a native child. Cut out only the overlapping
// area on our own viewport, never the third-party tool. Windows owns a region
// after SetWindowRgn succeeds; the temporary subtraction region stays ours.
unsafe fn menu_region(view: HWND, rect: Option<Bounds>) -> bool {
    use windows_sys::Win32::Graphics::Gdi::*;
    let Some((r, [x, y, right, bottom])) = rect.and_then(|r| r.menu.map(|m| (r, m))) else {
        return SetWindowRgn(view, null_mut(), 1) != 0;
    };
    let region = CreateRectRgn(0, 0, r.width, r.height);
    let cut = CreateRectRgn(x, y, right, bottom);
    let ok = !region.is_null()
        && !cut.is_null()
        && CombineRgn(region, region, cut, RGN_DIFF) != 0
        && SetWindowRgn(view, region, 1) != 0;
    if !cut.is_null() {
        DeleteObject(cut);
    }
    if !ok && !region.is_null() {
        DeleteObject(region);
    }
    ok
}

pub(super) fn position(view: isize, previous: Option<Bounds>, rect: Option<Bounds>) {
    if view == 0 {
        return;
    }
    unsafe {
        if (previous.is_some_and(|r| r.menu.is_some()) || rect.is_some_and(|r| r.menu.is_some()))
            && !menu_region(view as HWND, rect)
        {
            ShowWindowAsync(view as HWND, SW_HIDE);
            return;
        }
        if let Some(r) = rect {
            SetWindowPos(
                view as HWND,
                HWND_TOP,
                r.x,
                r.y,
                r.width,
                r.height,
                SWP_SHOWWINDOW | SWP_NOACTIVATE | SWP_ASYNCWINDOWPOS,
            );
        } else {
            ShowWindowAsync(view as HWND, SW_HIDE);
        }
    }
}

pub(super) fn belongs(hwnd: HWND, pid: u32) -> bool {
    let mut owner = 0;
    unsafe { GetWindowThreadProcessId(hwnd, &mut owner) != 0 && owner == pid }
}

pub(super) fn find(pid: u32) -> Option<isize> {
    struct Search {
        pid: u32,
        best: isize,
        area: i64,
    }
    unsafe extern "system" fn visit(hwnd: HWND, param: isize) -> i32 {
        // EnumWindows invokes this synchronously while search is alive.
        let s = &mut *(param as *mut Search);
        if !belongs(hwnd, s.pid)
            || IsWindowVisible(hwnd) == 0
            || !GetWindow(hwnd, GW_OWNER).is_null()
            || (GetWindowLongPtrW(hwnd, GWL_EXSTYLE) as u32 & WS_EX_TOOLWINDOW) != 0
        {
            return 1;
        }
        let mut r = RECT::default();
        if GetWindowRect(hwnd, &mut r) != 0 {
            let area = i64::from(r.right - r.left) * i64::from(r.bottom - r.top);
            if area > s.area {
                s.area = area;
                s.best = hwnd as isize;
            }
        }
        1
    }
    let mut search = Search {
        pid,
        best: 0,
        area: 0,
    };
    unsafe {
        EnumWindows(Some(visit), std::ptr::addr_of_mut!(search) as isize);
    }
    (search.best != 0).then_some(search.best)
}

pub(super) struct Hosted {
    pub handle: isize,
    pid: u32,
    style: isize,
    layer: Option<(u32, u8, u32)>,
    saved: RECT,
    parent: isize,
    last: Option<Bounds>,
}

fn last_error() -> String {
    std::io::Error::last_os_error().to_string()
}

unsafe fn reparent(h: HWND, parent: HWND) -> Result<(), String> {
    SetLastError(0);
    if SetParent(h, parent).is_null() && GetLastError() != 0 {
        return Err(last_error());
    }
    // While WS_CHILD is still set, a detached child reports the desktop, not NULL.
    let expected = if parent.is_null() {
        GetDesktopWindow()
    } else {
        parent
    };
    if GetAncestor(h, GA_PARENT) != expected {
        return Err("程序拒绝切换窗口模式".into());
    }
    Ok(())
}

unsafe fn style(h: HWND, value: isize) -> Result<(), String> {
    SetLastError(0);
    if SetWindowLongPtrW(h, GWL_STYLE, value) == 0 && GetLastError() != 0 {
        return Err(last_error());
    }
    Ok(())
}

impl Hosted {
    pub fn attach(handle: isize, pid: u32, parent: isize) -> Result<Self, String> {
        let h = handle as HWND;
        let mut saved = RECT::default();
        unsafe {
            if !belongs(h, pid)
                || parent == 0
                || IsHungAppWindow(h) != 0
                || GetWindowRect(h, &mut saved) == 0
                || !GetWindow(h, GW_OWNER).is_null()
            {
                return Err("窗口不可用或未响应".into());
            }
            let old = GetWindowLongPtrW(h, GWL_STYLE);
            let (mut key, mut alpha, mut flags) = (0, 0, 0);
            let layer = (GetWindowLongPtrW(h, GWL_EXSTYLE) as u32 & WS_EX_LAYERED != 0
                && GetLayeredWindowAttributes(h, &mut key, &mut alpha, &mut flags) != 0)
                .then_some((key, alpha, flags));
            let child = (old as u32
                & !(WS_CAPTION
                    | WS_THICKFRAME
                    | WS_POPUP
                    | WS_SYSMENU
                    | WS_MINIMIZEBOX
                    | WS_MAXIMIZEBOX
                    | WS_MAXIMIZE
                    | WS_MINIMIZE
                    | WS_VISIBLE))
                | WS_CHILD;
            style(h, child as isize)?;
            if let Err(e) = reparent(h, parent as HWND) {
                let _ = style(h, old);
                ShowWindowAsync(h, SW_SHOWNOACTIVATE);
                return Err(e);
            }
            ShowWindowAsync(h, SW_HIDE);
            Ok(Self {
                handle,
                pid,
                style: old,
                layer,
                saved,
                parent,
                last: None,
            })
        }
    }

    pub fn valid(&self) -> bool {
        let h = self.handle as HWND;
        belongs(h, self.pid) && unsafe { GetParent(h) as isize == self.parent }
    }

    pub fn fixed(&self) -> Option<[i32; 2]> {
        (self.style as u32 & WS_THICKFRAME == 0).then_some([
            self.saved.right - self.saved.left,
            self.saved.bottom - self.saved.top,
        ])
    }

    pub fn layout(&mut self, target: Option<Bounds>) -> Result<(), String> {
        // Moving the frame or opening a menu only affects the viewport.
        let target = target.map(|mut r| {
            r.x = 0;
            r.y = 0;
            r.menu = None;
            if let Some([width, height]) = self.fixed() {
                r.x = -r.left.clamp(0, (width - r.width).max(0));
                r.y = -r.top.clamp(0, (height - r.height).max(0));
                r.width = width.max(r.width);
                r.height = height.max(r.height);
            }
            r
        });
        if self.last == target {
            return Ok(());
        }
        let h = self.handle as HWND;
        if !self.valid() {
            return Err("原窗口已关闭".into());
        }
        unsafe {
            if let Some(r) = target {
                if SetWindowPos(
                    h,
                    HWND_TOP,
                    r.x,
                    r.y,
                    r.width,
                    r.height,
                    SWP_SHOWWINDOW | SWP_NOACTIVATE | SWP_FRAMECHANGED | SWP_ASYNCWINDOWPOS,
                ) == 0
                {
                    return Err(last_error());
                }
            } else {
                ShowWindowAsync(h, SW_HIDE);
            }
        }
        self.last = target;
        Ok(())
    }

    pub fn detach(&self) -> Result<(), String> {
        use windows_sys::Win32::Graphics::Gdi::{
            RedrawWindow, RDW_ALLCHILDREN, RDW_ERASE, RDW_FRAME, RDW_INVALIDATE,
        };
        if !self.valid() {
            return Ok(());
        }
        let h = self.handle as HWND;
        let r = self.saved;
        unsafe {
            if IsHungAppWindow(h) != 0 {
                return Err("工具暂未响应，请稍后再试".into());
            }
            // Do not expose a half-restored top-level window or reuse pixels
            // from the clipped child surface. Restore before the host exits.
            if SetWindowPos(
                h,
                null_mut(),
                0,
                0,
                0,
                0,
                SWP_HIDEWINDOW | SWP_NOACTIVATE | SWP_NOSIZE | SWP_NOMOVE | SWP_NOZORDER,
            ) == 0
            {
                return Err(last_error());
            }
            if let Err(e) = reparent(h, null_mut()) {
                if self.last.is_some() {
                    ShowWindowAsync(h, SW_SHOWNOACTIVATE);
                }
                return Err(e);
            }
            let restored = style(h, self.style & !(WS_VISIBLE as isize));
            // Recreate layered backing for color-keyed WinForms windows. Leave
            // per-pixel UpdateLayeredWindow surfaces under the tool's control.
            if let Some((key, alpha, flags)) = self.layer {
                let ex = GetWindowLongPtrW(h, GWL_EXSTYLE);
                let layered = WS_EX_LAYERED as isize;
                SetWindowLongPtrW(h, GWL_EXSTYLE, ex & !layered);
                SetWindowLongPtrW(h, GWL_EXSTYLE, ex | layered);
                SetLayeredWindowAttributes(h, key, alpha, flags);
            }
            let placed = SetWindowPos(
                h,
                HWND_TOP,
                r.left,
                r.top,
                r.right - r.left,
                r.bottom - r.top,
                SWP_SHOWWINDOW | SWP_FRAMECHANGED | SWP_NOACTIVATE | SWP_NOCOPYBITS,
            );
            if placed == 0 {
                let e = last_error();
                ShowWindowAsync(h, SW_SHOWNOACTIVATE);
                return Err(e);
            }
            RedrawWindow(
                h,
                null_mut(),
                null_mut(),
                RDW_INVALIDATE | RDW_ERASE | RDW_FRAME | RDW_ALLCHILDREN,
            );
            restored?;
        }
        Ok(())
    }
}

pub(super) fn activate(handle: isize, pid: u32) {
    let h = handle as HWND;
    if belongs(h, pid) {
        unsafe {
            if IsIconic(h) != 0 {
                ShowWindowAsync(h, SW_RESTORE);
            }
            SetForegroundWindow(h);
        }
    }
}

pub(super) fn request_close(handle: isize, pid: u32) -> Result<(), String> {
    let h = handle as HWND;
    if !belongs(h, pid)
        || unsafe {
            GetWindowLongPtrW(h, GWL_STYLE) as u32 & WS_DISABLED != 0
                || PostMessageW(h, WM_CLOSE, 0, 0) == 0
        }
    {
        return Err("请在工具内正常退出后再启动".into());
    }
    Ok(())
}

pub(super) fn icon(path: &str) -> Option<String> {
    use base64::{engine::general_purpose::STANDARD, Engine};
    use windows_sys::Win32::{Graphics::Gdi::*, UI::Shell::ExtractIconExW};
    let wide: Vec<u16> = path.encode_utf16().chain([0]).collect();
    let mut icon = null_mut();
    let mut pixels = vec![0u8; 32 * 32 * 4];
    unsafe {
        if ExtractIconExW(wide.as_ptr(), 0, &mut icon, null_mut(), 1) != 1 || icon.is_null() {
            return None;
        }
        let dc = CreateCompatibleDC(null_mut());
        let mut info = BITMAPINFO::default();
        info.bmiHeader.biSize = std::mem::size_of::<BITMAPINFOHEADER>() as u32;
        info.bmiHeader.biPlanes = 1;
        info.bmiHeader.biWidth = 32;
        info.bmiHeader.biHeight = -32;
        info.bmiHeader.biBitCount = 32;
        let mut bits = null_mut();
        let bmp = CreateDIBSection(dc, &info, DIB_RGB_COLORS, &mut bits, null_mut(), 0);
        if !dc.is_null() && !bmp.is_null() && !bits.is_null() {
            let prev = SelectObject(dc, bmp);
            if DrawIconEx(dc, 0, 0, icon, 32, 32, 0, null_mut(), DI_NORMAL) != 0 {
                GdiFlush();
                std::ptr::copy_nonoverlapping(bits.cast::<u8>(), pixels.as_mut_ptr(), pixels.len());
                // Legacy icons (including RKDevTool) store transparency in an AND mask.
                if pixels.chunks_exact(4).all(|p| p[3] == 0)
                    && DrawIconEx(dc, 0, 0, icon, 32, 32, 0, null_mut(), DI_MASK) != 0
                {
                    GdiFlush();
                    let mask = std::slice::from_raw_parts(bits.cast::<u8>(), pixels.len());
                    for (p, m) in pixels.chunks_exact_mut(4).zip(mask.chunks_exact(4)) {
                        p[3] = !m[0];
                    }
                }
            }
            SelectObject(dc, prev);
        }
        DeleteObject(bmp);
        DeleteDC(dc);
        DestroyIcon(icon);
    }
    if pixels.chunks_exact(4).all(|p| p[3] == 0) {
        return None;
    }
    for p in pixels.chunks_exact_mut(4) {
        p.swap(0, 2);
    }
    let mut bytes = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut bytes, 32, 32);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        encoder
            .write_header()
            .ok()?
            .write_image_data(&pixels)
            .ok()?;
    }
    Some(format!("data:image/png;base64,{}", STANDARD.encode(bytes)))
}
