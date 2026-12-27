use super::*;
use crate::session::{
    close_session, open, serial_session, ssh_shell, start_reader, terminal_dir, write_all_serial,
    ReaderGuard, Session, Store,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use std::{
    collections::HashMap,
    io::{Read, Write},
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Arc, Mutex,
    },
    thread,
    time::{Duration, Instant},
};

    #[test]
    fn one_shot_helper_needs_a_complete_success_or_error_reply() {
        for invalid in [
            "{}\n", "true\n", "[]\n", r#"{"data":true}"#, "{\"data\":null}\n",
            "{\"error\":false}\n", "{\"data\":true,\"error\":false}\n",
            "{\"data\":true}\n{\"data\":false}\n",
        ] {
            assert!(unpack(invalid.as_bytes().to_vec()).is_err(), "{invalid:?}");
        }
        for data in [json!(false), json!(0), json!(""), json!([]), json!({"code":null})] {
            for end in ["\n", "\r\n"] {
                let raw = format!("{}{end}", json!({"data":data}));
                assert_eq!(unpack(raw.into_bytes()).unwrap(), data);
            }
        }
        let error = "{\"error\":\"文件已被外部修改\"}\n";
        assert_eq!(unpack(error.as_bytes().to_vec()).unwrap_err(), "文件已被外部修改");
    }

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
    fn serial_close_releases_both_exclusive_handles_before_reopen() {
        use std::{fs::OpenOptions, os::windows::fs::OpenOptionsExt};
        let path = std::env::temp_dir().join(format!("wb-exclusive-{}", std::process::id()));
        let mut file = OpenOptions::new();
        file.read(true).write(true).share_mode(0);
        for hold_reader in [true, false] {
            let writer = file.create_new(true).open(&path).unwrap();
            file.create_new(false);
            let stop = Arc::new(AtomicBool::new(false));
            let (session, reader) =
                serial_session(writer.try_clone().unwrap(), writer, stop.clone());
            let in_flight = session.write.clone();
            let store = Store::default();
            store.lock().unwrap().insert("s".into(), session);
            let (tx, rx) = std::sync::mpsc::channel();
            let other = store.clone();
            let close = thread::spawn(move || {
                tx.send(close_session(&other, "s", Duration::from_secs(2)))
                    .unwrap();
            });
            let start = Instant::now();
            while !stop.load(Ordering::Acquire) {
                assert!(start.elapsed() < Duration::from_secs(2));
                thread::yield_now();
            }
            assert!(store.try_lock().unwrap().is_empty());
            let held: Box<dyn Send> = if hold_reader {
                drop(in_flight);
                Box::new(reader)
            } else {
                drop(reader);
                Box::new(in_flight)
            };
            let early = rx.recv_timeout(Duration::from_millis(25));
            let busy = file.open(&path).unwrap_err().raw_os_error();
            drop(held);
            close.join().unwrap();
            drop(file.open(&path).unwrap());
            std::fs::remove_file(&path).unwrap();
            assert_eq!(busy, Some(32));
            assert_eq!(
                early,
                Err(std::sync::mpsc::RecvTimeoutError::Timeout),
                "reader={hold_reader} busy={busy:?}"
            );
            rx.recv().unwrap().unwrap();
        }
    }

    #[test]
    fn serial_close_reports_a_stalled_handle_without_holding_the_registry() {
        let store = Store::default();
        let stop = Arc::new(AtomicBool::new(false));
        let (session, reader) = serial_session(std::io::empty(), std::io::sink(), stop.clone());
        store.lock().unwrap().insert("s".into(), session);
        assert!(close_session(&store, "s", Duration::ZERO).is_err());
        assert!(stop.load(Ordering::Acquire));
        assert!(store.try_lock().unwrap().contains_key("s"));
        assert!(close_session(&store, "s", Duration::ZERO).is_err());
        drop(reader);
        close_session(&store, "s", Duration::ZERO).unwrap();
        assert!(store.try_lock().unwrap().is_empty());
    }

    #[test]
    fn serial_reader_eof_cannot_hide_a_writer_after_close_timeout() {
        let store = Store::default();
        let stop = Arc::new(AtomicBool::new(false));
        let (session, reader) = serial_session(std::io::empty(), std::io::sink(), stop.clone());
        let writer = session.write.clone();
        let recorder = session.recorder.clone();
        store.lock().unwrap().insert("busy".into(), session);
        assert!(close_session(&store, "busy", Duration::ZERO).is_err());
        let (tx, rx) = mpsc::channel();
        let ch = Channel::new(move |_| {
            let _ = tx.send(());
            Ok(())
        });
        start_reader(reader, stop, ch, "busy".into(), store.clone(), true, recorder);
        rx.recv_timeout(Duration::from_secs(2)).unwrap();
        assert!(close_session(&store, "busy", Duration::ZERO).is_err());
        drop(writer);
        close_session(&store, "busy", Duration::ZERO).unwrap();
        assert!(store.lock().unwrap().is_empty());
    }

    #[test]
    fn serial_recorder_streams_bytes_and_closes_cleanly() {
        let path = std::env::temp_dir().join(format!(
            "workbench-serial-rec-{}-{}.log",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let (pipe_r, mut pipe_w) = std::io::pipe().unwrap();
        let store = Store::default();
        let stop = Arc::new(AtomicBool::new(false));
        let (session, reader) = serial_session(pipe_r, std::io::sink(), stop.clone());
        let recorder = session.recorder.clone();
        store.lock().unwrap().insert("rec".into(), session);
        let (eof_tx, eof_rx) = mpsc::channel();
        let ch = Channel::new(move |body| {
            if let tauri::ipc::InvokeResponseBody::Json(s) = body {
                if s.trim_matches('"').is_empty() {
                    let _ = eof_tx.send(());
                }
            }
            Ok(())
        });
        {
            let file = std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(&path)
                .unwrap();
            *recorder.lock().unwrap() = Some(file);
        }
        start_reader(reader, stop, ch, "rec".into(), store.clone(), true, recorder.clone());
        pipe_w.write_all(b"boot ok\nline 2\n").unwrap();
        drop(pipe_w);
        eof_rx.recv_timeout(Duration::from_secs(2)).unwrap();
        assert!(recorder.lock().unwrap().is_none());
        let content = std::fs::read_to_string(&path).unwrap();
        let _ = std::fs::remove_file(&path);
        assert_eq!(content, "boot ok\nline 2\n");
    }

    fn fake_terminal(read: impl Read + Send + 'static, ch: Channel<String>) -> Store {
        let store = Store::default();
        let stop = Arc::new(AtomicBool::new(false));
        let recorder = Arc::new(Mutex::new(None));
        let session = Session {
            write: Arc::new(Mutex::new(Box::new(std::io::sink()))),
            master: None,
            child: None,
            serial_released: None,
            recorder: recorder.clone(),
            reader: ReaderGuard(None),
            stop: stop.clone(),
        };
        store.lock().unwrap().insert("pty".into(), session);
        start_reader(Box::new(read), stop, ch, "pty".into(), store.clone(), false, recorder);
        store
    }

    #[test]
    fn shell_exit_drains_slow_ipc_even_if_the_output_pipe_stays_open() {
        let (reader, mut writer) = std::io::pipe().unwrap();
        let (tx, rx) = mpsc::channel();
        let (release, wait) = mpsc::channel();
        let wait = Mutex::new(wait);
        let ch = Channel::new(move |body| {
            if let tauri::ipc::InvokeResponseBody::Json(s) = body {
                let bytes = STANDARD.decode(s.trim_matches('"')).unwrap();
                let first = bytes == b"first";
                let _ = tx.send(bytes);
                if first {
                    let _ = wait.lock().unwrap().recv();
                }
            }
            Ok(())
        });
        let store = fake_terminal(reader, ch);
        let stop = store.lock().unwrap()["pty"].stop.clone();
        let timeout = Duration::from_secs(2);
        writer.write_all(b"first").unwrap();
        assert_eq!(rx.recv_timeout(timeout).unwrap(), b"first");
        writer.write_all(b"last").unwrap();
        let registry = store.clone();
        let waiter = thread::spawn(move || crate::session::finish_terminal(&registry, "pty", &stop));
        thread::sleep(Duration::from_millis(650));
        release.send(()).unwrap();
        assert_eq!(rx.recv_timeout(timeout).unwrap(), b"last");
        assert!(rx.recv_timeout(timeout).expect("missing EOF after process exit").is_empty());
        waiter.join().unwrap();
        assert!(store.lock().unwrap().is_empty());
        assert!(writer.write_all(b"x").is_err());
    }

    #[test]
    fn terminal_close_does_not_cancel_an_ipc_send() {
        let (ipc, mut release) = std::io::pipe().unwrap();
        let ipc = Mutex::new(ipc);
        let (enter, ready) = mpsc::channel();
        let (tx, rx) = mpsc::channel();
        let ch = Channel::new(move |body| {
            if let tauri::ipc::InvokeResponseBody::Json(s) = body {
                if !s.trim_matches('"').is_empty() {
                    enter.send(()).unwrap();
                    let _ = tx.send(ipc.lock().unwrap().read_exact(&mut [0]).is_ok());
                }
            }
            Ok(())
        });
        let store = fake_terminal(&b"output"[..], ch);
        let timeout = Duration::from_secs(2);
        ready.recv_timeout(timeout).unwrap();
        let (done, closed) = mpsc::channel();
        thread::spawn(move || {
            done.send(close_session(&store, "pty", Duration::ZERO))
                .unwrap()
        });
        closed.recv_timeout(timeout).unwrap().unwrap();
        release.write_all(b"x").unwrap();
        assert_eq!(rx.recv_timeout(timeout), Ok(true));
        assert_eq!(
            rx.recv_timeout(timeout),
            Err(mpsc::RecvTimeoutError::Disconnected)
        );
    }

    #[test]
    fn terminal_close_releases_reader_even_when_writer_stays_open() {
        struct DelayedRead(std::io::PipeReader, mpsc::Sender<()>, mpsc::Receiver<()>);
        impl Read for DelayedRead {
            fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
                self.1.send(()).unwrap();
                self.2.recv().unwrap();
                self.0.read(buf)
            }
        }
        for close_before_read in [false, true] {
            let (reader, mut writer) = std::io::pipe().unwrap();
            let (enter, ready) = mpsc::channel();
            let (resume, wait) = mpsc::channel();
            let read = DelayedRead(reader, enter, wait);
            let (tx, rx) = mpsc::channel();
            let ch = Channel::new(move |body| {
                if let tauri::ipc::InvokeResponseBody::Json(s) = body {
                    let _ = tx.send(s.trim_matches('"').is_empty());
                }
                Ok(())
            });
            let store = fake_terminal(read, ch);
            let timeout = Duration::from_secs(2);
            ready.recv_timeout(timeout).unwrap();
            if !close_before_read {
                resume.send(()).unwrap();
                thread::sleep(Duration::from_millis(20));
            }
            close_session(&store, "pty", Duration::ZERO).unwrap();
            if close_before_read {
                resume.send(()).unwrap();
            }
            assert_eq!(
                rx.recv_timeout(timeout),
                Ok(true),
                "before={close_before_read}"
            );
            assert!(writer.write_all(b"x").is_err());
            assert_eq!(
                rx.recv_timeout(timeout),
                Err(mpsc::RecvTimeoutError::Disconnected)
            );
        }
    }

    // A headless test has no xterm.js to answer ConPTY's startup probes.
    // Keep partial escape sequences across IPC chunks, per terminal.
    #[derive(Default)]
    struct Screen {
        output: Vec<u8>,
        cursor: bool,
        attributes: bool,
        prompt: bool,
    }
    impl Screen {
        fn feed(&mut self, chunk: &[u8]) -> Vec<u8> {
            let mut reply = Vec::new();
            for &byte in chunk {
                self.output.push(byte);
                if self.prompt {
                    continue;
                }
                if self.output.ends_with(b"\x1b[6n") {
                    self.cursor = true;
                    reply.extend_from_slice(b"\x1b[1;1R");
                } else if self.output.ends_with(b"\x1b[c") || self.output.ends_with(b"\x1b[0c") {
                    self.attributes = true;
                    reply.extend_from_slice(b"\x1b[?1;2c");
                } else if self.output.ends_with(b"PS ") {
                    self.prompt = true;
                }
            }
            reply
        }
    }

    #[test]
    fn conpty_startup_queries_survive_chunk_boundaries() {
        let stream = b"\x1b[1t\x1b[6n\x1b[c\x1b[?1004hPS C:\\> ";
        for split in 0..=stream.len() {
            let mut screen = Screen::default();
            let mut reply = screen.feed(&stream[..split]);
            reply.extend(screen.feed(&stream[split..]));
            assert_eq!(reply, b"\x1b[1;1R\x1b[?1;2c");
            assert!(screen.prompt && screen.cursor && screen.attributes);
            assert_eq!(screen.output, stream);
        }
    }

    type Event = (&'static str, Vec<u8>);
    fn open_shell(q: Value, id: &'static str, store: &Store, tx: mpsc::Sender<Event>) {
        let channel = Channel::new(move |body| {
            if let tauri::ipc::InvokeResponseBody::Json(s) = body {
                let _ = tx.send((id, STANDARD.decode(s.trim_matches('"')).unwrap()));
            }
            Ok(())
        });
        open(q, channel, store.clone()).unwrap();
    }

    // Keep writes off the reader thread and release the registry lock first.
    fn shell_event(
        store: &Store,
        rx: &mpsc::Receiver<Event>,
        screens: &mut HashMap<&'static str, Screen>,
        deadline: Instant,
        phase: &str,
    ) -> (&'static str, bool) {
        let (id, chunk) = deadline
            .checked_duration_since(Instant::now())
            .ok_or(mpsc::RecvTimeoutError::Timeout)
            .and_then(|remaining| rx.recv_timeout(remaining))
            .unwrap_or_else(|error| {
                let sessions = std::mem::take(&mut *store.lock().unwrap());
                for (id, screen) in screens.iter() {
                    let tail = &screen.output[screen.output.len().saturating_sub(160)..];
                    eprintln!(
                        "{id} master={:?} cursor={} attributes={} prompt={} bytes={} tail={:?}",
                        sessions.get(*id).map(|s| s.master.is_some()),
                        screen.cursor,
                        screen.attributes,
                        screen.prompt,
                        screen.output.len(),
                        String::from_utf8_lossy(tail)
                    );
                }
                panic!("{phase} {error:?}, registered {}", sessions.len());
            });
        let reply = screens.get_mut(id).unwrap().feed(&chunk);
        if !reply.is_empty() {
            let writer = store.lock().unwrap().get(id).map(|s| s.write.clone());
            if let Some(writer) = writer {
                writer.lock().unwrap().write_all(&reply).unwrap();
            }
        }
        (id, chunk.is_empty())
    }

    #[test]
    fn parallel_shells_report_independent_exit_and_final_output() {
        let store = Store::default();
        let (tx, rx) = mpsc::channel();
        let mut screens = HashMap::new();
        let start = std::sync::Barrier::new(2);
        thread::scope(|scope| {
            for id in ["first", "second"] {
                screens.insert(id, Screen::default());
                let (tx, store, start) = (tx.clone(), store.clone(), &start);
                scope.spawn(move || {
                    start.wait();
                    open_shell(json!({"id":id, "root":std::env::temp_dir()}), id, &store, tx);
                });
            }
        });
        drop(tx);
        let deadline = Instant::now() + Duration::from_secs(12);
        while screens.values().any(|s| !s.prompt) {
            let (id, eof) = shell_event(&store, &rx, &mut screens, deadline, "startup");
            assert!(!eof, "{id} exited during startup");
        }
        for id in ["first", "second"] {
            let writer = store.lock().unwrap()[id].write.clone();
            writer.lock().unwrap().write_all(b"Write-Output ('DONE_' + (2+3)); exit\r").unwrap();
            drop(writer);
            let deadline = Instant::now() + Duration::from_secs(5);
            loop {
                let (ended, eof) = shell_event(&store, &rx, &mut screens, deadline, id);
                if eof {
                    assert_eq!(ended, id);
                    assert!(!store.lock().unwrap().contains_key(id));
                    assert!(String::from_utf8_lossy(&screens[id].output).contains("DONE_5"));
                    break;
                }
            }
        }
    }

    #[test]
    fn closing_one_shell_preserves_others_and_stops_readers() {
        let store = Store::default();
        let (tx, rx) = mpsc::channel();
        let root = std::env::temp_dir();
        let mut screens = HashMap::new();
        for id in ["one", "two"] {
            screens.insert(id, Screen::default());
            open_shell(json!({"id":id, "root":root}), id, &store, tx.clone());
        }
        drop(tx);
        let timeout = Duration::from_secs(5);
        let deadline = Instant::now() + Duration::from_secs(12);
        // Closing while the host is still initializing measures its startup wait.
        // Require both shells to be interactive before timing reader shutdown.
        while screens.values().any(|s| !s.prompt) {
            let (id, eof) = shell_event(&store, &rx, &mut screens, deadline, "startup");
            assert!(!eof, "{id} exited during startup");
        }
        for id in ["two", "one"] {
            let session = store.lock().unwrap().remove(id).unwrap();
            drop(session);
            let deadline = Instant::now() + timeout;
            loop {
                let (ended, eof) = shell_event(&store, &rx, &mut screens, deadline, id);
                if eof {
                    assert_eq!(ended, id);
                    break;
                }
            }
        }
        assert!(store.lock().unwrap().is_empty());
        assert!(matches!(
            rx.recv_timeout(timeout),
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
    fn serial_interrupted_write_resumes_at_the_unwritten_suffix() {
        struct Uart(Vec<u8>, bool);
        impl Write for Uart {
            fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
                if !self.0.is_empty() && !self.1 {
                    self.1 = true;
                    return Err(std::io::ErrorKind::Interrupted.into());
                }
                self.0.push(bytes[0]);
                Ok(1)
            }
            fn flush(&mut self) -> std::io::Result<()> {
                Ok(())
            }
        }
        let mut uart = Uart(Vec::new(), false);
        let stop = AtomicBool::new(false);
        let deadline = Instant::now() + Duration::from_secs(2);
        write_all_serial(&mut uart, b"uart", &stop, deadline).unwrap();
        assert_eq!(uart.0, b"uart");
    }

    #[test]
    fn serial_interrupted_read_is_not_an_eof() {
        struct Reader(u8);
        impl Read for Reader {
            fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
                self.0 += 1;
                match self.0 {
                    1 => Err(std::io::ErrorKind::Interrupted.into()),
                    2 => {
                        buf[0] = b'x';
                        Ok(1)
                    }
                    _ => Ok(0),
                }
            }
        }
        let (tx, rx) = mpsc::channel();
        let ch = Channel::new(move |body| {
            if let tauri::ipc::InvokeResponseBody::Json(s) = body {
                let _ = tx.send(s.trim_matches('"').to_owned());
            }
            Ok(())
        });
        let store = Store::default();
        let stop = Arc::new(AtomicBool::new(false));
        let (session, reader) = serial_session(Reader(0), std::io::sink(), stop.clone());
        let recorder = session.recorder.clone();
        store.lock().unwrap().insert("uart".into(), session);
        start_reader(reader, stop, ch, "uart".into(), store.clone(), true, recorder);
        let timeout = Duration::from_secs(2);
        assert_eq!(rx.recv_timeout(timeout).unwrap(), STANDARD.encode(b"x"));
        assert_eq!(rx.recv_timeout(timeout).unwrap(), "");
        assert!(store.lock().unwrap().is_empty());
    }

    #[test]
    fn serial_short_writes_cannot_extend_the_deadline() {
        struct SlowWriter(usize);
        impl Write for SlowWriter {
            fn write(&mut self, _: &[u8]) -> std::io::Result<usize> {
                self.0 += 1;
                thread::sleep(Duration::from_millis(100));
                Ok(1)
            }
            fn flush(&mut self) -> std::io::Result<()> {
                Ok(())
            }
        }
        let mut uart = SlowWriter(0);
        let stop = AtomicBool::new(false);
        let deadline = Instant::now() + Duration::from_millis(50);
        let err = write_all_serial(&mut uart, b"ab", &stop, deadline).unwrap_err();
        assert_eq!(err.kind(), std::io::ErrorKind::TimedOut);
        assert_eq!(uart.0, 1);
        let expired = write_all_serial(&mut uart, b"c", &stop, deadline).unwrap_err();
        assert_eq!(expired.kind(), std::io::ErrorKind::TimedOut);
        assert_eq!(uart.0, 1);
    }

    #[test]
    fn serial_write_retries_across_timeouts() {
        struct SlowUart {
            out: Vec<u8>,
            calls: usize,
        }
        impl Write for SlowUart {
            fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
                self.calls += 1;
                if self.calls % 2 == 1 {
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::TimedOut,
                        "simulated 60ms UART timeout",
                    ));
                }
                let take = buf.len().min(4);
                self.out.extend_from_slice(&buf[..take]);
                Ok(take)
            }
            fn flush(&mut self) -> std::io::Result<()> {
                Ok(())
            }
        }
        let mut uart = SlowUart {
            out: Vec::new(),
            calls: 0,
        };
        let stop = AtomicBool::new(false);
        let payload = b"dmesg | grep -i camera\r\n";
        write_all_serial(&mut uart, payload, &stop, Instant::now() + Duration::from_secs(2))
            .unwrap();
        assert_eq!(uart.out, payload);
        assert!(uart.calls >= 6);
    }

    #[test]
    fn valid_host_rejects_flags_and_whitespace_and_open_rejects_duplicate_id() {
        assert!(valid("").is_ok());
        assert!(valid("dev@lab-01.local").is_ok());
        for bad in ["-oProxyCommand=calc", "host name", "a;b", "a/b"] {
            assert!(valid(bad).is_err(), "{bad}");
        }
        let store = Store::default();
        let stop = Arc::new(AtomicBool::new(false));
        let (session, _reader) = serial_session(std::io::empty(), std::io::sink(), stop);
        store.lock().unwrap().insert("dup".into(), session);
        let ch = Channel::new(|_| Ok(()));
        let err = open(
            json!({"id":"dup", "port":"COM99", "baud":115200}),
            ch,
            store.clone(),
        )
        .unwrap_err();
        assert!(err.contains("重复"), "{err}");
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
        open_shell(q, "test", &store, tx);
        let mut screens = HashMap::from([("test", Screen::default())]);
        let deadline = Instant::now() + Duration::from_secs(12);
        let mut sent = false;
        loop {
            let phase = if sent {
                "after command"
            } else {
                "waiting for prompt"
            };
            let (_, eof) = shell_event(&store, &rx, &mut screens, deadline, phase);
            let screen = &screens["test"];
            if eof {
                assert!(sent, "shell exited before prompt");
                assert!(store.lock().unwrap().is_empty());
                return String::from_utf8_lossy(&screen.output).into_owned();
            }
            if !sent && screen.prompt {
                let writer = store.lock().unwrap()["test"].write.clone();
                writer.lock().unwrap().write_all(command).unwrap();
                sent = true;
            }
        }
    }
