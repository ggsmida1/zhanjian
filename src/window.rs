use crate::error;
use tauri::Manager;

pub(crate) fn focus_main_window(app: &tauri::AppHandle) -> Result<(), String> {
    let main = app
        .get_webview_window("main")
        .ok_or_else(|| "主窗口不可用".to_string())?;
    if main.is_minimized().map_err(error)? {
        main.unminimize().map_err(error)?;
    }
    main.set_focus().map_err(error)
}

pub(crate) fn set_all_window_themes(
    app: &tauri::AppHandle,
    dark: bool,
    ocean: bool,
) -> Result<(), String> {
    for window in app.webview_windows().values() {
        apply_window_theme(window, dark, ocean)?;
    }
    Ok(())
}

fn apply_window_theme(
    window: &tauri::WebviewWindow,
    dark: bool,
    ocean: bool,
) -> Result<(), String> {
    use windows_sys::Win32::Graphics::Dwm::{
        DwmSetWindowAttribute, DWMWA_BORDER_COLOR, DWMWA_CAPTION_COLOR, DWMWA_TEXT_COLOR,
    };
    window
        .set_theme(Some(if dark {
            tauri::Theme::Dark
        } else {
            tauri::Theme::Light
        }))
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
