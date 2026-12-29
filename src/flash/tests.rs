use super::*;
#[test]
fn only_user_picked_local_exes_can_be_registered() {
    let mut state = Registry::default();
    let exe = std::env::current_exe().unwrap().display().to_string();
    let dir = std::env::temp_dir().join(format!("workbench-flash-test-{}", std::process::id()));
    let file = dir.join("tools.json");
    let tool = Tool {
        id: "a".into(),
        name: "工具".into(),
        path: exe.clone(),
        args: String::new(),
        external: false,
    };
    assert!(state.save(&file, vec![tool.clone()]).is_err());
    assert!(executable(r"\\example\share\tool.exe").is_err());
    assert!(executable("file.exe").is_err());
    assert!(state
        .handle(&file, json!({"op":"start","id":"unknown"}))
        .is_err());
    state.picked = Some(exe);
    state.save(&file, vec![tool.clone()]).unwrap();
    assert!(state
        .handle(&file, json!({"op":"activate","id":"a"}))
        .is_err());
    assert!(state.running.is_empty());
    assert!(state.save(&file, vec![tool.clone(), tool.clone()]).is_err());
    assert_eq!(list(&file).unwrap()[0]["name"], tool.name);
    fs::remove_file(file).unwrap();
    fs::remove_dir(dir).unwrap();
}

#[test]
fn menu_only_excludes_the_overlap_and_restores_the_native_viewport() {
    use std::ptr::null_mut;
    use windows_sys::Win32::{Graphics::Gdi::*, UI::WindowsAndMessaging::*};
    // An invisible parent keeps this test independent of third-party tools and the desktop.
    unsafe {
        let view = CreateWindowExW(
            0,
            windows_sys::w!("STATIC"),
            null_mut(),
            WS_CHILD,
            0,
            0,
            400,
            300,
            HWND_MESSAGE,
            null_mut(),
            null_mut(),
            null_mut(),
        ) as isize;
        assert_ne!(view, 0);
        let plain = Bounds {
            x: 60,
            y: 40,
            width: 400,
            height: 300,
            left: 0,
            top: 0,
            menu: None,
        };
        let masked = Bounds {
            menu: Some([0, 0, 180, 100]),
            ..plain
        };
        native::position(view, None, Some(masked));
        let region = CreateRectRgn(0, 0, 0, 0);
        assert_ne!(GetWindowRgn(view as _, region), 0);
        assert_eq!(PtInRegion(region, 60, 50), 0);
        assert_ne!(PtInRegion(region, 181, 50), 0);
        assert_ne!(PtInRegion(region, 60, 101), 0);
        native::position(view, Some(masked), Some(plain));
        assert_eq!(GetWindowRgn(view as _, region), 0);
        DeleteObject(region);
        DestroyWindow(view as _);
    }
}

// Explicit opt-in only. No arguments, downloads, UI clicks or device operations.
// Run only with an idle GUI tool, no hardware attached, and no existing instance.
#[test]
#[ignore]
fn native_window_smoke() {
    use std::ptr::null_mut;
    use windows_sys::Win32::UI::WindowsAndMessaging::*;
    let path = std::env::var("WORKBENCH_TEST_GUI").unwrap();
    let t = Tool {
        id: "smoke".into(),
        name: "test".into(),
        path,
        args: String::new(),
        external: false,
    };
    println!("icon={}", native::icon(&t.path).is_some());
    let mut run = Running::start(&t).unwrap();
    let pid = run.child.id();
    println!("child pid={pid}");
    let host = unsafe {
        CreateWindowExW(
            0,
            windows_sys::w!("STATIC"),
            null_mut(),
            WS_POPUP,
            0,
            0,
            1200,
            800,
            null_mut(),
            null_mut(),
            null_mut(),
            null_mut(),
        )
    };
    assert!(!host.is_null());
    let pump = |milliseconds| {
        let start = Instant::now();
        while start.elapsed() < Duration::from_millis(milliseconds) {
            unsafe {
                let mut msg = MSG::default();
                while PeekMessageW(&mut msg, null_mut(), 0, 0, PM_REMOVE) != 0 {
                    TranslateMessage(&msg);
                    DispatchMessageW(&msg);
                }
            }
            std::thread::sleep(Duration::from_millis(10));
        }
    };
    pump(3000);
    let rect = Some(Bounds {
        x: 10,
        y: 40,
        width: 1100,
        height: 720,
        left: 0,
        top: 0,
        menu: None,
    });
    run.update(host as isize, rect).unwrap();
    pump(600);
    let h = run.hosted.as_ref().expect("未找到独立主窗口").handle;
    assert!(run.hosted.as_ref().unwrap().valid());
    let visible = || unsafe { GetWindowLongPtrW(h as _, GWL_STYLE) as u32 & WS_VISIBLE != 0 };
    let appeared = visible();
    run.update(host as isize, None).unwrap();
    pump(250);
    let hidden = !visible();
    run.update(host as isize, rect).unwrap();
    pump(250);
    let shown = visible();
    run.detach().unwrap();
    pump(250);
    assert_eq!(native::find(pid), Some(h));
    println!("attached={appeared}, hidden={hidden}, restored={shown}, detached=true");
    unsafe {
        DestroyWindow(host);
    }
    native::request_close(h, pid).unwrap();
    pump(700);
    println!("closed={}", run.child.try_wait().unwrap().is_some());
    assert!(appeared && hidden && shown);
}
