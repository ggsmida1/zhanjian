use super::{
    command_for,
    process::{diagnostics, Tracked},
    run, HELPER,
};
use crate::{error, valid};
use serde_json::Value;
use std::{
    collections::HashMap,
    io::{BufRead, BufReader, Read, Write},
    os::windows::process::CommandExt,
    process::{ChildStdin, Command, Stdio},
    sync::{Mutex, OnceLock},
    thread,
    time::{Duration, Instant},
};

const TRANSFER: &[u8] = include_bytes!("../transfer.py");
static TRANSFERS: OnceLock<Mutex<HashMap<String, ChildStdin>>> = OnceLock::new();

pub(super) fn cancel_all_transfers() {
    // Give receivers a chance to remove the in-flight temporary file on exit.
    if let Some(jobs) = TRANSFERS.get() {
        for input in jobs.lock().unwrap().values_mut() {
            let _ = input.write_all(b"c");
        }
        let deadline = Instant::now() + Duration::from_millis(600);
        while !jobs.lock().unwrap().is_empty() && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(10));
        }
    }
}

pub fn transfer_list(host: &str, q: &Value) -> Result<Vec<u8>, String> {
    let mut data = TRANSFER.to_vec();
    serde_json::to_writer(&mut data, q).map_err(error)?;
    data.push(b'\n');
    run(
        command_for(host, TRANSFER.len(), "list"),
        data,
        Duration::from_secs(45),
    )
}

pub fn transfer_control(q: &Value) -> Result<Value, String> {
    let byte = match q["control"].as_str() {
        Some("pause") => b'p',
        Some("resume") => b'r',
        Some("cancel") => b'c',
        _ => return Err("无效的传输操作".into()),
    };
    let mut jobs = TRANSFERS.get_or_init(Default::default).lock().unwrap();
    let input = jobs
        .get_mut(q["id"].as_str().unwrap_or(""))
        .ok_or("传输尚未启动或已经结束")?;
    input.write_all(&[byte]).map_err(error)?;
    Ok(Value::Null)
}

pub fn transfer(q: &Value, progress: impl Fn(Value)) -> Result<Value, String> {
    let host = q["host"].as_str().ok_or("缺少主机")?;
    valid(host)?;
    let id = q["id"].as_str().ok_or("缺少传输编号")?;
    if id.is_empty()
        || host.is_empty()
        || !q["upload"].is_boolean()
        || !matches!(q["policy"].as_str(), Some("skip" | "overwrite" | "rename"))
    {
        return Err("无效的传输参数".into());
    }
    let mut proc = command_for("", TRANSFER.len(), "controller")
        .creation_flags(0x08000000)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(error)?;
    let mut input = proc.stdin.take().unwrap();
    let output = BufReader::new(proc.stdout.take().unwrap());
    let (errors, stderr_done) = diagnostics(proc.stderr.take().unwrap());
    let _child = Tracked::add(proc)?;
    input.write_all(TRANSFER).map_err(error)?;
    serde_json::to_writer(&mut input, q).map_err(error)?;
    input.write_all(b"\n").map_err(error)?;
    let jobs = TRANSFERS.get_or_init(Default::default);
    {
        let mut map = jobs.lock().unwrap();
        if map.contains_key(id) {
            return Err("重复的传输编号".into());
        }
        map.insert(id.into(), input);
    }
    let result = (|| {
        for line in output.lines() {
            let event: Value = serde_json::from_str(&line.map_err(error)?).map_err(error)?;
            if let Some(message) = event["error"].as_str() {
                return Err(message.to_owned());
            }
            if event["result"].is_object() {
                return Ok(event["result"].clone());
            }
            progress(event);
        }
        Err("传输连接已断开".to_string())
    })();
    jobs.lock().unwrap().remove(id);
    result.map_err(|message| {
        let _ = stderr_done.recv_timeout(Duration::from_millis(80));
        let bytes = errors.lock().unwrap();
        let details = String::from_utf8_lossy(&bytes);
        if details.is_empty() {
            message
        } else {
            format!("{message} · {}", details.trim())
        }
    })
}

pub(super) fn is_windows_reserved_name(name: &str) -> bool {
    let stem = name.split('.').next().unwrap_or("").trim_end_matches(' ');
    let upper = stem.to_ascii_uppercase();
    if matches!(
        upper.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) {
        return true;
    }
    if let Some(rest) = upper.strip_prefix("COM").or_else(|| upper.strip_prefix("LPT")) {
        let mut chars = rest.chars();
        if let (Some(c), None) = (chars.next(), chars.next()) {
            return matches!(c, '0'..='9' | '¹' | '²' | '³');
        }
    }
    false
}

// Firmware can be several GiB. Keep it on the SSH pipe, out of JSON and WebView memory.
pub fn download_build(
    q: &Value,
    folder: &std::path::Path,
    progress: impl Fn(u64),
) -> Result<String, String> {
    let host = q["host"].as_str().ok_or("缺少主机")?;
    valid(host)?;
    let name = q["path"].as_str().unwrap_or("").rsplit('/').next().unwrap();
    let size = q["size"].as_u64().ok_or("无效的文件大小")?;
    if host.is_empty()
        || name.is_empty()
        || name == "."
        || name == ".."
        || name.ends_with(['.', ' '])
        || name.contains(['\\', ':', '*', '?', '"', '<', '>', '|'])
        || name.chars().any(char::is_control)
        || is_windows_reserved_name(name)
        || !folder.is_absolute()
        || !folder.is_dir()
    {
        return Err("请选择有效的远程文件和本地目录".into());
    }
    let dest = folder.join(name);
    let cmd = command_for(host, HELPER.len(), "build-download");
    receive_build_file(cmd, q, &dest, size, progress)
}

pub(super) fn receive_build_file(
    mut cmd: Command,
    q: &Value,
    dest: &std::path::Path,
    size: u64,
    progress: impl Fn(u64),
) -> Result<String, String> {
    use std::os::windows::ffi::OsStrExt;
    match dest.symlink_metadata() {
        Ok(_) => return Err("本地已存在同名文件，请另选目录".into()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(error(e)),
    }
    let mut proc = cmd
        .creation_flags(0x08000000)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(error)?;
    let mut input = proc.stdin.take().unwrap();
    let mut reader = BufReader::new(proc.stdout.take().unwrap());
    let (errors, stderr_done) = diagnostics(proc.stderr.take().unwrap());
    let child = Tracked::add(proc)?;
    let mut payload = HELPER.to_vec();
    serde_json::to_writer(&mut payload, q).map_err(error)?;
    thread::spawn(move || {
        let _ = input.write_all(&payload);
    });
    let expected = format!("WB:{size}\n");
    let mut matched = false;
    let mut banner_bytes = 0usize;
    let mut line = Vec::new();
    while banner_bytes < 64 * 1024 {
        line.clear();
        let n = reader
            .by_ref()
            .take(4096)
            .read_until(b'\n', &mut line)
            .map_err(error)?;
        if n == 0 {
            break;
        }
        banner_bytes += n;
        if line == expected.as_bytes() {
            matched = true;
            break;
        }
    }
    if !matched {
        let _ = stderr_done.recv_timeout(Duration::from_millis(80));
        let detail = String::from_utf8_lossy(&errors.lock().unwrap())
            .trim()
            .to_owned();
        return Err(if detail.is_empty() {
            "无法读取远程文件，请刷新目录并检查连接".into()
        } else {
            format!("无法读取远程文件 · {detail}")
        });
    }
    let partial = dest.with_file_name(format!(
        ".workbench-{}-{}.part",
        std::process::id(),
        child.0
    ));
    let mut file = std::fs::File::create_new(&partial).map_err(error)?;
    let result = (|| -> Result<(), String> {
        let mut buf = vec![0u8; 256 * 1024];
        let mut count = 0;
        let mut last = Instant::now();
        loop {
            let n = reader.read(&mut buf).map_err(error)?;
            if n == 0 {
                break;
            }
            count += n as u64;
            if count > size {
                return Err("下载期间文件已变化".into());
            }
            file.write_all(&buf[..n]).map_err(error)?;
            if last.elapsed() >= Duration::from_millis(250) {
                progress(count);
                last = Instant::now();
            }
        }
        progress(count);
        let end = Instant::now() + Duration::from_secs(10);
        while Instant::now() < end {
            if let Some(status) = child.check()? {
                if status.success() && count == size {
                    return file.sync_all().map_err(error);
                }
                break;
            }
            thread::sleep(Duration::from_millis(25));
        }
        let _ = stderr_done.recv_timeout(Duration::from_millis(80));
        let detail = String::from_utf8_lossy(&errors.lock().unwrap())
            .trim()
            .to_owned();
        Err(if detail.is_empty() {
            "传输中断或远程文件已变化，请刷新后重试".into()
        } else {
            format!("传输中断 · {detail}")
        })
    })();
    drop(file);
    if let Err(message) = result.and_then(|_| {
        let wide = |p: &std::path::Path| p.as_os_str().encode_wide().chain([0]).collect::<Vec<_>>();
        let (from, to) = (wide(&partial), wide(dest));
        // Both paths are live NUL-terminated strings. MoveFileW never replaces
        // an existing file, including one created while this transfer ran.
        if unsafe { windows_sys::Win32::Storage::FileSystem::MoveFileW(from.as_ptr(), to.as_ptr()) }
            == 0
        {
            return Err(error(std::io::Error::last_os_error()));
        }
        Ok(())
    }) {
        let _ = std::fs::remove_file(&partial);
        return Err(message);
    }
    Ok(dest.display().to_string())
}
