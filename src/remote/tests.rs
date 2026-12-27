use super::{
    git_pool::{
        dispatch_git, git_worker, GitPool, GitQueue, GitWorker, GIT_BUDGET, GIT_POOL, GIT_TIMEOUT,
    },
    pipe::{wake_channel, Pipe},
    process::children,
    read_pool::{
        dispatch, local_slot, prewarm_pool, volume, Pool, Queue, LOCAL_KEYS, QUEUE_LIMIT,
    },
    search::{
        searches, SearchJob, SearchPool, SearchQueue, Searches, SEARCH_POOL, SEARCH_QUEUE_LIMIT,
    },
    ssh_config::parse_ssh_config,
    transfer::{is_windows_reserved_name, receive_build_file},
    *,
};
use serde_json::json;
use std::{
    collections::{HashMap, VecDeque},
    sync::{atomic::Ordering, mpsc, Arc, Mutex},
    thread,
    time::{Duration, Instant},
};

    #[test]
    fn download_build_rejects_windows_reserved_names() {
        let dir = std::env::temp_dir();
        for bad in ["CON", "NUL.img", "COM1", "LPT9.bin", "PRN .txt", "..", "."] {
            let q = json!({"host": "lab-a", "path": format!("out/{bad}"), "size": 10});
            assert!(download_build(&q, &dir, |_| {}).is_err(), "{bad}");
        }
        assert!(is_windows_reserved_name("con.txt"));
        assert!(!is_windows_reserved_name("config.txt"));
    }

    #[test]
    fn parse_ssh_config_handles_bom_comments_equals_quotes_wildcards_and_dedup() {
        let cfg = "\u{feff}# top comment\nHost lab-b \"lab-a\" * *.internal -bad\n  User dev\nhost = lab-a lab-c # inline\nHostName 10.0.0.1\n";
        assert_eq!(parse_ssh_config(cfg), vec!["lab-a", "lab-b", "lab-c"]);
    }

    #[test]
    fn receive_build_file_skips_banner_rejects_oversize_and_reports_stderr() {
        let dir = std::env::temp_dir().join(format!("wb-banner-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir(&dir).unwrap();
        let dest = dir.join("boot.img");

        // Banner before WB:<size> succeeds and reports final progress
        let mut cmd = Command::new("python.exe");
        cmd.args([
            "-I",
            "-c",
            "import sys;sys.stdin.buffer.read();sys.stdout.buffer.write(b'MOTD welcome\\nWB:8\\n12345678')",
        ]);
        let ticks = Mutex::new(Vec::new());
        receive_build_file(cmd, &json!({}), &dest, 8, |n| ticks.lock().unwrap().push(n)).unwrap();
        assert_eq!(std::fs::read(&dest).unwrap(), b"12345678");
        assert_eq!(ticks.lock().unwrap().last(), Some(&8));
        std::fs::remove_file(&dest).unwrap();

        // Oversize stream fails cleanly without leaving .part files
        let mut over = Command::new("python.exe");
        over.args([
            "-I",
            "-c",
            "import sys;sys.stdin.buffer.read();sys.stdout.buffer.write(b'WB:4\\n123456')",
        ]);
        assert!(receive_build_file(over, &json!({}), &dest, 4, |_| {}).is_err());
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 0);

        // Failed remote process surfaces stderr details
        let mut fail = Command::new("python.exe");
        fail.args([
            "-I",
            "-c",
            "import sys;sys.stderr.write('ssh auth denied\\n');sys.exit(1)",
        ]);
        let err = receive_build_file(fail, &json!({}), &dest, 4, |_| {}).unwrap_err();
        assert!(err.contains("ssh auth denied"), "{err}");

        std::fs::remove_dir(dir).unwrap();
    }

    #[test]
    fn build_download_does_not_resynchronize_inside_a_payload_or_banner() {
        let dir = std::env::temp_dir().join(format!("wb-frame-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        for (file, payload) in [
            ("changed.img", r"b'WB:7\nWB:2\nok'"),
            ("banner.img", r"b'x'*4096 + b'WB:2\nok'"),
        ] {
            let dest = dir.join(file);
            let cmd = local(&format!(
                "import sys;sys.stdin.buffer.read();sys.stdout.buffer.write({payload})"
            ));
            let result = receive_build_file(cmd, &json!({}), &dest, 2, |_| {});
            assert!(result.is_err(), "{file} was published");
            assert!(!dest.exists());
        }
        let cmd = local(
            r"import sys;sys.stdin.buffer.read();sys.stdout.buffer.write(b'x'*8192+b'\nWB:2\nok')",
        );
        let dest = dir.join("valid.img");
        receive_build_file(cmd, &json!({}), &dest, 2, |_| {}).unwrap();
        assert_eq!(std::fs::read(&dest).unwrap(), b"ok");
        std::fs::remove_file(dest).unwrap();
        std::fs::remove_dir(dir).unwrap();
    }

    #[test]
    fn stalled_build_download_times_out_before_header_or_during_payload() {
        let dir = std::env::temp_dir().join(format!("wb-stalled-{}", std::process::id()));
        std::fs::create_dir(&dir).unwrap();
        let dest = dir.join("stalled.img");
        for prefix in [r"banner\n", r"WB:4\nab"] {
            let cmd = local(&format!(
                r"import sys,time;sys.stdin.buffer.read();sys.stdout.buffer.write(b'{prefix}');time.sleep(2)"
            ));
            let start = Instant::now();
            let result = transfer::receive_build_file_with_timeout(
                cmd, Duration::from_millis(350), &json!({}), &dest, 4, |_| {},
            );
            assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 0);
            assert!(result.unwrap_err().contains("超时"));
            assert!(start.elapsed() < Duration::from_millis(1500));
        }
        std::fs::remove_dir(dir).unwrap();
    }

    #[test]
    fn build_download_rejects_a_reply_before_the_request_is_sent() {
        let dir = std::env::temp_dir().join(format!("wb-unread-{}", std::process::id()));
        std::fs::create_dir(&dir).unwrap();
        let dest = dir.join("boot.img");
        let cmd = local(r"import sys;sys.stdout.buffer.write(b'WB:2\nok')");
        let result = receive_build_file(cmd, &json!({}), &dest, 2, |_| {});
        let published = dest.exists();
        if published {
            std::fs::remove_file(dest).unwrap();
        }
        std::fs::remove_dir(dir).unwrap();
        assert!(result.is_err() && !published, "{result:?}");
    }

    #[test]
    fn build_download_protects_the_in_progress_file() {
        let dir = std::env::temp_dir().join(format!("wb-private-{}", std::process::id()));
        std::fs::create_dir(&dir).unwrap();
        let dest = dir.join("固件.img");
        let cmd = local(r"import sys;sys.stdin.buffer.read();sys.stdout.buffer.write(b'WB:2\nok')");
        receive_build_file(cmd, &json!({}), &dest, 2, |_| {
            let part = std::fs::read_dir(&dir).unwrap().next().unwrap().unwrap().path();
            let _ = std::fs::write(&part, b"xx");
            let _ = std::fs::remove_file(&part);
            if !part.exists() {
                std::fs::write(&part, b"yy").unwrap();
            }
        }).unwrap();
        let bytes = std::fs::read(&dest).unwrap();
        std::fs::remove_file(dest).unwrap();
        std::fs::remove_dir(dir).unwrap();
        assert_eq!(bytes, b"ok");
    }

    #[test]
    fn build_download_keeps_a_destination_created_during_transfer() {
        let dir = std::env::temp_dir().join(format!("wb-collision-{}", std::process::id()));
        std::fs::create_dir(&dir).unwrap();
        let dest = dir.join("boot.img");
        let cmd = local(r"import sys;sys.stdin.buffer.read();sys.stdout.buffer.write(b'WB:2\nok')");
        let result = receive_build_file(cmd, &json!({}), &dest, 2, |_| {
            std::fs::write(&dest, b"other firmware").unwrap();
        });
        assert!(result.is_err());
        assert_eq!(std::fs::read(&dest).unwrap(), b"other firmware");
        std::fs::remove_file(dest).unwrap();
        std::fs::remove_dir(dir).unwrap();
    }

    #[test]
    fn build_download_publishes_only_complete_files_without_overwriting() {
        let dir = std::env::temp_dir().join(format!("wb-transfer-{}", std::process::id()));
        std::fs::create_dir(&dir).unwrap();
        let dest = dir.join("test.img");
        let receive = |bytes| {
            let mut cmd = Command::new("python.exe");
            cmd.args(["-I", "-c", &format!(
                "import sys;sys.stdin.buffer.read();sys.stdout.buffer.write(b'WB:4096\\n'+b'x'*{bytes})"
            )]);
            receive_build_file(cmd, &json!({}), &dest, 4096, |_| {})
        };
        assert!(receive(100).is_err());
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 0);
        receive(4096).unwrap();
        assert!(receive(4096).is_err());
        assert_eq!(std::fs::read(&dest).unwrap(), vec![b'x';4096]);
        std::fs::remove_file(dest).unwrap();
        std::fs::remove_dir(dir).unwrap();
    }

    #[test]
    fn search_registry_bounds_and_expires_entries_without_evicting_live_requests() {
        let mut registry = Searches::default();
        for i in 0..16 {
            registry.begin(&i.to_string()).unwrap();
        }
        assert!(registry.begin("overflow").is_err());
        for i in 0..512 {
            registry.cancel(&format!("cancel-{i}"));
        }
        assert_eq!(registry.recent.len(), 128);
        registry.cancel("0");
        assert!(registry.live["0"].load(Ordering::Acquire));
        assert!(!registry.live["1"].load(Ordering::Acquire));
        registry.live.remove("0");
        for (_, at, _) in &mut registry.recent {
            *at -= Duration::from_secs(91);
        }
        assert!(!registry
            .begin("cancel-511")
            .unwrap()
            .load(Ordering::Acquire));
        assert!(registry.recent.is_empty());
    }

    #[test]
    fn search_queued_and_late_cancel_do_not_touch_other_ids() {
        let a = json!({"op":"search", "searchId":"queued"});
        let b = json!({"op":"search", "searchId":"another"});
        let first = Search::register(&a).unwrap();
        assert!(Search::register(&a).is_err());
        let second = Search::register(&b).unwrap();
        cancel_search(&a);
        cancel_search(&a);
        assert_eq!(first.execute(&a).unwrap()["reason"], "cancelled");
        cancel_search(&a);
        assert!(!Search::register(&a).unwrap().cancelled());
        assert!(!second.cancelled());
        assert!(Search::register(&json!({"searchId":"a".repeat(65)})).is_err());
        assert!(Search::register(&json!({"searchId":""})).is_err());
    }

    #[test]
    fn search_cancel_closes_stdin_and_bounds_stalled_writes() {
        for blocked in [false, true] {
            let q = json!({"op":"search", "searchId":format!("writer-{blocked}")});
            let guard = Search::register(&q).unwrap();
            let mark =
                std::env::temp_dir().join(format!("wb-ready-{}-{blocked}", std::process::id()));
            let mut cmd = local(if blocked {
                "import sys,time; open(sys.argv[1],'x').close(); time.sleep(30)"
            } else {
                "import sys; assert sys.stdin.buffer.readline()==b'query\\n'; open(sys.argv[1],'x').close(); assert sys.stdin.buffer.read()==b''; print('eof')"
            });
            cmd.arg(&mark);
            let data = if blocked {
                vec![0; 1024 * 1024]
            } else {
                b"query\n".to_vec()
            };
            let worker =
                thread::spawn(move || run_inner(cmd, data, Duration::from_secs(8), Some(&guard)));
            let limit = Instant::now() + Duration::from_secs(5);
            while !mark.exists() && Instant::now() < limit {
                thread::sleep(Duration::from_millis(10));
            }
            let started = Instant::now();
            cancel_search(&q);
            let result = worker.join().unwrap();
            std::fs::remove_file(&mark).unwrap();
            assert!(started.elapsed() < Duration::from_secs(3));
            if blocked {
                assert!(result.unwrap_err().contains("超时"));
            } else {
                assert_eq!(String::from_utf8(result.unwrap()).unwrap().trim(), "eof");
            }
        }
    }

    fn local(code: &str) -> Command {
        let mut command = Command::new("python.exe");
        command.args(["-I", "-u", "-c", code]);
        command
    }
    fn fake_search(host: &str, len: usize, mode: &str) -> Command {
        let mut cmd = local(
            r#"import sys,os,json,time
host,size,mode=sys.argv[1:]
assert mode=='search-stream'
print('example SSH welcome banner')
if host=='blocked':
    open(os.environ['WB_READY'],'x').close()
    time.sleep(30)
assert len(sys.stdin.buffer.read(int(size)))==int(size)
for raw in sys.stdin.buffer:
    q=json.loads(raw)
    assert q['host']==host and q['op']=='search'
    if q['term']=='wait':
        open(q['mark'],'x').close()
        assert sys.stdin.buffer.read()==b''
        open(q['mark']+'.eof','x').close()
    if q['term']=='hang': time.sleep(30)
    if q['term']=='error':
        print('WB:'+json.dumps({'error':'bad scope'}))
        continue
    print('WB:'+json.dumps({'data':[os.getpid(),host,q['term']]}))
    if q['term']=='exit': break
"#,
        );
        cmd.args([host, &len.to_string(), mode]);
        if host == "blocked" {
            cmd.env("WB_READY", search_mark(host));
        }
        cmd
    }
    fn search_mark(host: &str) -> std::path::PathBuf {
        std::env::temp_dir().join(format!("wb-search-{}-{host}", std::process::id()))
    }
    fn wait_for_search(check: impl Fn() -> bool) {
        for _ in 0..250 {
            if check() {
                return;
            }
            thread::sleep(Duration::from_millis(10));
        }
        panic!("search helper did not reach expected state");
    }

    fn mock_search(
        pool: &SearchPool,
        host: &str,
        term: &str,
        budget: Duration,
    ) -> Result<Value, String> {
        let mut q = json!({"op":"search","host":host,"searchId":format!("ssh-{host}-{term}"),"term":term,"mark":search_mark(host)});
        if host == "blocked" {
            q["body"] = json!("x".repeat(1024 * 1024));
        }
        Search::register(&q)
            .unwrap()
            .remote(&q, pool, Duration::from_secs(1), budget, fake_search)
    }

    #[test]
    fn ssh_search_stream_matches_host_and_honors_eof() {
        let mut p = Pipe::spawn(command_for("", HELPER.len(), "search-stream")).unwrap();
        p.requests.send((HELPER.to_vec(), None)).unwrap();
        let q =
            json!({"op":"search","root":env!("CARGO_MANIFEST_DIR"),"scope":"src","term":"host.py"});
        let budget = Duration::from_secs(5);
        for term in ["host.py", "main.rs"] {
            let mut q = q.clone();
            q["term"] = json!(term);
            let reply = p.call(&q, budget).unwrap();
            assert_eq!(reply["data"]["items"][0][0], format!("src/{term}"));
        }
        let p = Pipe::spawn(command_for("", HELPER.len(), "search-stream")).unwrap();
        let mut bytes = HELPER.to_vec();
        serde_json::to_writer(&mut bytes, &q).unwrap();
        bytes.push(b'\n');
        p.requests.send((bytes, None)).unwrap();
        drop(p.requests);
        let reply = p.lines.recv_timeout(budget).unwrap();
        let value: Value = serde_json::from_slice(&reply[3..]).unwrap();
        assert_eq!(value["data"]["reason"], "cancelled");
        assert!(matches!(
            p.lines.recv_timeout(budget),
            Err(mpsc::RecvTimeoutError::Disconnected)
        ));
    }

    #[test]
    fn ssh_search_replaces_a_disconnected_worker_even_when_its_queue_is_full() {
        for count in [0, SEARCH_QUEUE_LIMIT] {
            let (wake, rx) = wake_channel(SEARCH_QUEUE_LIMIT);
            let mut queue = SearchQueue {
                wake,
                jobs: VecDeque::new(),
            };
            for _ in 0..count {
                queue.push(SearchJob {
                    q: Value::Null,
                    flag: Default::default(),
                    deadline: Instant::now() + Duration::from_secs(5),
                    reply: mpsc::channel().0,
                }).unwrap();
            }
            let pool = Arc::new(Mutex::new(Some(queue)));
            drop(rx);
            let result = mock_search(&pool, "reconnect", "live", Duration::from_secs(4));
            assert_eq!(result.unwrap()[2], "live");
        }
    }

    #[test]
    fn ssh_search_reuses_one_host() {
        let pool = SearchPool::default();
        for op in ["save", "ls", "start", "stop", "cleanBuild", "read", "poll"] {
            let q = json!({"op":op,"host":"mock-a","searchId":"denied"});
            let denied = Search::register(&q).unwrap().remote(
                &q,
                &pool,
                Duration::from_secs(1),
                Duration::from_secs(2),
                fake_search,
            );
            assert!(denied.unwrap_err().contains("搜索参数"));
            assert!(pool.lock().unwrap().is_none());
        }
        let call = |host: &str, term: &str| {
            mock_search(&pool, host, term, Duration::from_secs(6)).unwrap()
        };
        let first = call("mock-a", "camera");
        assert_eq!(
            mock_search(&pool, "mock-a", "error", Duration::from_secs(5)).unwrap_err(),
            "bad scope"
        );
        let second = call("mock-a", "驱动");
        assert_eq!(second, json!([first[0], "mock-a", "驱动"]));
        let other = call("mock-b", "exit");
        assert_eq!(other[1], "mock-b");
        assert!(!children()
            .lock()
            .unwrap()
            .contains_key(&(first[0].as_u64().unwrap() as u32)));
        let next = call("mock-b", "recover");
        assert_ne!(other[0], next[0]);
        assert_eq!(next[2], "recover");
        let id = next[0].as_u64().unwrap() as u32;
        wait_for_search(|| {
            pool.lock().unwrap().is_none() && !children().lock().unwrap().contains_key(&id)
        });
    }

    #[test]
    fn ssh_search_cancels_active_and_queued_requests() {
        for host in ["reading", "blocked"] {
            let pool = SearchPool::default();
            let active = pool.clone();
            let mark = search_mark(host);
            let worker =
                thread::spawn(move || mock_search(&active, host, "wait", Duration::from_secs(8)));
            wait_for_search(|| mark.exists());
            let queued = pool.clone();
            let waiting = thread::spawn(move || {
                mock_search(&queued, "other", "queued", Duration::from_secs(8))
            });
            wait_for_search(|| {
                searches()
                    .lock()
                    .unwrap()
                    .live
                    .contains_key("ssh-other-queued")
            });
            cancel_search(&json!({"searchId":"ssh-other-queued"}));
            assert!(waiting.join().unwrap().unwrap().is_null());
            let started = Instant::now();
            cancel_search(&json!({"searchId":format!("ssh-{host}-wait")}));
            assert!(worker.join().unwrap().unwrap().is_null());
            if host == "reading" {
                wait_for_search(|| mark.with_extension("eof").exists());
                std::fs::remove_file(mark.with_extension("eof")).unwrap();
            }
            let next = mock_search(&pool, "other", "next", Duration::from_secs(5)).unwrap();
            assert_eq!(next[2], "next");
            eprintln!("{host} cancel and restart: {:?}", started.elapsed());
            assert!(started.elapsed() < Duration::from_secs(3));
            std::fs::remove_file(mark).unwrap();
        }
    }

    #[test]
    fn cancelled_search_still_returns_null_when_its_slot_is_reclaimed() {
        let (wake, _rx) = wake_channel(SEARCH_QUEUE_LIMIT);
        let pool = Arc::new(Mutex::new(Some(SearchQueue {
            wake,
            jobs: VecDeque::new(),
        })));
        let queued = pool.clone();
        let waiting = thread::spawn(move || {
            mock_search(&queued, "reclaimed", "slot", Duration::from_secs(5))
        });
        wait_for_search(|| !pool.lock().unwrap().as_ref().unwrap().jobs.is_empty());
        {
            let mut slot = pool.lock().unwrap();
            let queue = slot.as_mut().unwrap();
            let job = || SearchJob {
                q: Value::Null,
                flag: Default::default(),
                deadline: Instant::now() + Duration::from_secs(5),
                reply: mpsc::channel().0,
            };
            for _ in 1..SEARCH_QUEUE_LIMIT {
                queue.push(job()).unwrap();
            }
            cancel_search(&json!({"searchId":"ssh-reclaimed-slot"}));
            queue.push(job()).unwrap();
        }
        assert_eq!(waiting.join().unwrap(), Ok(Value::Null));
    }

    #[test]
    fn search_queue_reclaims_stale_jobs_in_order_without_losing_wakes() {
        let (wake, rx) = wake_channel(SEARCH_QUEUE_LIMIT);
        let mut queue = SearchQueue {
            wake,
            jobs: VecDeque::new(),
        };
        let job = |i: usize| SearchJob {
            q: json!(i),
            flag: Default::default(),
            deadline: Instant::now() + Duration::from_secs(10),
            reply: mpsc::channel().0,
        };
        for i in 0..SEARCH_QUEUE_LIMIT {
            queue.push(job(i)).unwrap();
        }
        // A worker has woken but still needs the lock to dequeue its job.
        rx.try_recv().unwrap();
        assert!(queue.push(job(99)).unwrap_err().contains("过多"));
        queue.jobs[1].flag.store(true, Ordering::Release);
        queue.jobs[3].deadline = Instant::now();
        queue.push(job(SEARCH_QUEUE_LIMIT)).unwrap();
        queue.push(job(SEARCH_QUEUE_LIMIT + 1)).unwrap();
        assert_eq!(queue.jobs.pop_front().unwrap().q, 0);
        for i in (1..SEARCH_QUEUE_LIMIT + 2).filter(|&i| i != 1 && i != 3) {
            rx.try_recv().unwrap();
            assert_eq!(queue.jobs.pop_front().unwrap().q, i);
        }
        assert!(queue.jobs.is_empty() && rx.try_recv().is_err());
    }

    #[test]
    fn ssh_search_stalled_warm_pipe_uses_one_budget() {
        let pool = SearchPool::default();
        let first = mock_search(&pool, "budget", "first", Duration::from_secs(5)).unwrap();
        let id = first[0].as_u64().unwrap() as u32;
        let now = Instant::now();
        assert!(
            mock_search(&pool, "budget", "hang", Duration::from_millis(200))
                .unwrap_err()
                .contains("超时")
        );
        assert!(now.elapsed() < Duration::from_secs(2));
        wait_for_search(|| !children().lock().unwrap().contains_key(&id));
    }
    fn echo(_: &str) -> Result<Pipe, String> {
        Pipe::spawn(local(
            r#"import sys, json, os
for line in sys.stdin:
    print("WB:"+json.dumps({"data":[os.getpid(),json.loads(line)["n"]]}))
"#,
        ))
    }
    #[test]
    fn local_read_requests_use_the_queue_without_routing_search_or_writes() {
        let root = env!("CARGO_MANIFEST_DIR");
        for (op, path) in [("ls", "src"), ("read", "src/host.py")] {
            let expired = json!({"op":op,"root":root,"path":path,"queueWaitMs":25000});
            assert!(matches!(crate::request(expired), Err(e) if e.contains("超时")));
        }
        let query = json!({"op":"search","root":root,"scope":"src","term":"host.py"});
        assert_eq!(crate::request(query).unwrap()["items"][0][0], "src/host.py");
        for op in ["search", "save", "start", "stop", "cleanBuild", "poll"] {
            assert!(fetch("", &json!({"op":op})).unwrap_err().contains("只读"));
        }
    }

    #[test]
    fn volume_hint_is_lexical_and_keeps_windows_aliases_together() {
        let hint = |root: &str| volume(&json!({"root":root}));
        for path in [r"Q:\", "q:/x", r"\\?\Q:\board"] {
            assert_eq!(hint(path), "Q");
        }
        for path in [
            r"\\LAB\板卡 A\drivers",
            "//lab/板卡 A/out",
            r"\\?\UNC\lab\板卡 a\src",
        ] {
            assert_eq!(hint(path), "lab/板卡 a");
        }
        assert_ne!(hint(r"\\lab\share"), hint(r"\\lab\other"));
        for path in ["", r"Q:relative", r"\relative", r"\\.\COM1", "~"] {
            assert_eq!(hint(path), "");
        }
    }

    #[test]
    fn local_slots_share_capacity_and_reuse_idle_workers() {
        let mut map = HashMap::new();
        let (mut a, _hold_a) = Queue::new();
        let (mut b, _hold_b) = Queue::new();
        let [first, second] = LOCAL_KEYS;
        map.insert(second.to_owned(), b);
        assert_eq!(local_slot(&map, "W"), (second, false));
        b = map.remove(second).unwrap();
        a.running = Some("Q".into());
        b.running = Some("W".into());
        let deadline = Instant::now() + Duration::from_secs(25);
        for n in 0..QUEUE_LIMIT {
            let q = if n < 24 { &mut a } else { &mut b };
            q.push((json!({"op":"ls","n":n}), mpsc::channel().0, deadline))
                .unwrap();
        }
        map.insert(first.to_owned(), a);
        map.insert(second.to_owned(), b);
        assert_eq!(local_slot(&map, "Q"), (first, true));
        assert_eq!(local_slot(&map, "W"), (second, true));
        assert_eq!(local_slot(&map, "Z"), (second, true));
        let pool = Arc::new(Mutex::new(map));
        let err = dispatch(
            &pool,
            "",
            &json!({"op":"ls","root":"Z:/dir"}),
            Duration::from_secs(1),
            |_| panic!("must not spawn a third worker"),
        );
        assert!(err.unwrap_err().contains("过多"));
        let mut map = pool.lock().unwrap();
        let q = map.get_mut(second).unwrap();
        q.dirs[0].2 = Instant::now();
        q.enqueue(
            (
                json!({"op":"read","root":"Z:/dir"}),
                mpsc::channel().0,
                deadline,
            ),
            true,
        )
        .unwrap();
        assert_eq!(q.dirs.len() + q.files.len(), 8);
        assert_eq!(local_slot(&map, "Z"), (second, true));
    }

    #[test]
    fn disconnected_local_worker_cannot_keep_expired_or_live_slots() {
        for expired in [true, false] {
            let pool = Pool::default();
            let (mut queue, rx) = Queue::new();
            queue.running = Some("Q".into());
            let deadline = if expired {
                Instant::now()
            } else {
                Instant::now() + Duration::from_secs(25)
            };
            for _ in 0..QUEUE_LIMIT {
                let read = json!({"op":"read","root":"Q:/board"});
                queue.push((read, mpsc::channel().0, deadline)).unwrap();
            }
            pool.lock().unwrap().insert(LOCAL_KEYS[0].into(), queue);
            drop(rx);
            let q = json!({"op":"ls","root":"Q:/board","n":"next","queueWaitMs":23000});
            let result = dispatch(&pool, "", &q, Duration::ZERO, echo);
            assert_eq!(result.unwrap()[1], "next", "expired={expired}");
        }
    }

    #[test]
    fn expired_local_reads_cannot_block_an_idle_slot_on_another_volume() {
        let pool = Pool::default();
        let (mut stuck, _held) = Queue::new();
        stuck.running = Some("Q".into());
        for _ in 0..QUEUE_LIMIT {
            let q = json!({"op":"read","root":"Q:/board"});
            stuck.push((q, mpsc::channel().0, Instant::now())).unwrap();
        }
        pool.lock().unwrap().insert(LOCAL_KEYS[0].into(), stuck);
        let q = json!({"op":"ls","root":"W:/other","n":"live","queueWaitMs":22000});
        let result = dispatch(&pool, "", &q, Duration::from_secs(1), echo).unwrap();
        assert_eq!(result[1], "live");
        let map = pool.lock().unwrap();
        assert_eq!(map[LOCAL_KEYS[0]].files.len(), QUEUE_LIMIT);
    }

    #[test]
    fn unrelated_local_volume_bypasses_busy_worker() {
        let pool = Pool::default();
        // Simulate a worker with an outstanding request. Its wake token is
        // deliberately not consumed, so no real volume or network is touched.
        let (mut blocked, _held) = Queue::new();
        let pending = json!({"op":"ls","root":r"W:\board"});
        blocked
            .push((
                pending,
                mpsc::channel().0,
                Instant::now() + Duration::from_secs(5),
            ))
            .unwrap();
        pool.lock().unwrap().insert("".into(), blocked);
        let call = |root: &str, op: &str| {
            dispatch(
                &pool,
                "",
                &json!({"op":op,"root":root,"n":root,"queueWaitMs":23000}),
                Duration::from_secs(5),
                |host| {
                    assert!(host.is_empty());
                    echo(host)
                },
            )
        };
        let first = call(r"Q:\other", "ls").unwrap();
        for root in [r"\\demo\share\dir", "E:/project", r"\\?\V:\drivers"] {
            let reply = call(root, "read").unwrap();
            assert_eq!(reply[0], first[0]);
            assert_eq!(reply[1], root);
        }
        assert_eq!(pool.lock().unwrap().len(), 2);
    }

    #[test]
    fn local_and_named_workers_do_not_share_a_pipe() {
        let pool = Pool::default();
        let call = |host: &str, n: i32| {
            dispatch(
                &pool,
                host,
                &json!({"op":"ls","n":n}),
                Duration::from_secs(5),
                echo,
            )
            .unwrap()
        };
        let local = call("", 0);
        let named = call("local", 1);
        assert_ne!(local[0], named[0]);
        assert_eq!(call("", 2), json!([local[0], 2]));
        assert_eq!(call("local", 3), json!([named[0], 3]));
    }

    #[test]
    fn local_stream_ignores_python_startup_customizations() {
        let cmd = helper_command("", HELPER.len(), true);
        let args: Vec<_> = cmd.get_args().collect();
        assert!(args.iter().any(|s| *s == "-I"));
        assert!(args.iter().any(|s| *s == "-S"));
    }

    #[test]
    fn helper_accepts_large_source_and_multiple_requests() {
        let mut source = HELPER.to_vec();
        source.resize(source.len() + 65536, b' ');
        for host in ["", "example"] {
            let cmd = helper_command(host, source.len(), true);
            assert!(cmd.get_args().map(|s| s.len()).sum::<usize>() < 512);
        }
        let mut pipe = Pipe::spawn(helper_command("", source.len(), true)).unwrap();
        pipe.requests.send((source, None)).unwrap();
        let timeout = Duration::from_secs(5);
        let q = json!({"op":"ls", "root":env!("CARGO_MANIFEST_DIR"), "path":"src", "extra":"目录"});
        let once: Value = serde_json::from_slice(&run_helper("", &q).unwrap()).unwrap();
        assert!(once["data"]["items"]
            .as_array()
            .unwrap()
            .iter()
            .any(|v| v[0] == "host.py"));
        assert_eq!(pipe.call(&q, timeout).unwrap(), once);
        let here = json!({"op":"terminalDir", "root":env!("CARGO_MANIFEST_DIR"), "path":"src"});
        let dir = pipe.call(&here, timeout).unwrap();
        assert_eq!(
            std::path::Path::new(dir["data"].as_str().unwrap()),
            std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src")
        );
        assert!(pipe.call(&json!({"op":"save"}), timeout).unwrap()["error"].is_string());
        assert_eq!(pipe.call(&q, timeout).unwrap(), once);
    }

    #[test]
    fn truncated_source_is_not_executed() {
        let data = b"print('ok')".to_vec();
        let cmd = helper_command("", data.len() + 1, false);
        assert!(run(cmd, data, Duration::from_secs(5)).is_err());
    }
    #[test]
    fn read_queue_reconnects_mid_page_without_losing_revision() {
        use std::sync::atomic::AtomicU32;
        static ID: AtomicU32 = AtomicU32::new(0);
        static STARTS: AtomicU32 = AtomicU32::new(0);
        fn record(_: &str) -> Result<Pipe, String> {
            let p = Pipe::start("")?;
            STARTS.fetch_add(1, Ordering::Relaxed);
            ID.store(p._child.0, Ordering::Release);
            Ok(p)
        }
        let pool = Pool::default();
        let call = |q: &Value| dispatch(&pool, "paged", q, Duration::from_secs(5), record);
        let mut q = json!({"op":"ls","root":env!("CARGO_MANIFEST_DIR"),"path":"src","limit":1});
        let first = call(&q).unwrap();
        assert!(first["total"].as_u64().unwrap() >= 2);
        let id = ID.load(Ordering::Acquire);
        {
            let mut children = children().lock().unwrap();
            let child = children.get_mut(&id).unwrap();
            child.kill().unwrap();
            child.wait().unwrap();
        }
        q["revision"] = first["revision"].clone();
        q["offset"] = json!(1);
        let second = call(&q).unwrap();
        assert_eq!(STARTS.load(Ordering::Relaxed), 2);
        assert_eq!(second["offset"], 1);
        assert_ne!(first["items"], second["items"]);
        assert_eq!(first["revision"], second["revision"]);
        q["revision"] = json!("invalid");
        assert!(call(&q).unwrap_err().contains("变化"));
        q["revision"] = first["revision"].clone();
        assert_eq!(second, call(&q).unwrap());
        assert_eq!(STARTS.load(Ordering::Relaxed), 2);
    }

    #[test]
    fn one_session_per_host_and_idle_reaper() {
        let pool = Pool::default();
        let workers: Vec<_> = (0..8)
            .map(|n| {
                let pool = pool.clone();
                thread::spawn(move || {
                    let response = dispatch(
                        &pool,
                        "local",
                        &json!({"op":"read","n":n}),
                        Duration::from_millis(300),
                        echo,
                    )
                    .unwrap();
                    assert_eq!(response[1], n);
                    response[0].as_u64().unwrap() as u32
                })
            })
            .collect();
        let ids: Vec<_> = workers.into_iter().map(|t| t.join().unwrap()).collect();
        assert!(ids.iter().all(|x| x == &ids[0]));
        for _ in 0..100 {
            if pool.lock().unwrap().is_empty() && !children().lock().unwrap().contains_key(&ids[0])
            {
                return;
            }
            thread::sleep(Duration::from_millis(20));
        }
        panic!("idle worker was not removed")
    }
    #[test]
    fn incomplete_request_cannot_be_acknowledged_by_early_exit() {
        let send = |code| run(local(code), vec![42; 1024 * 1024], Duration::from_secs(5));
        let result = send(r#"print('WB:{"data":true}')"#);
        assert!(matches!(result, Err(ref e) if e.contains("请求未完整发送")), "{result:?}");
        // A failed SSH launch should still surface its own diagnostics.
        let failure = send("import sys; sys.exit('handshake failed')").unwrap_err();
        assert_eq!(failure, "handshake failed");
    }

    #[test]
    fn timeout_covers_blocked_stdin_and_stdout() {
        let start = Instant::now();
        let result = run(
            local("import time; time.sleep(30)"),
            vec![42; 1024 * 1024],
            Duration::from_millis(300),
        );
        assert!(result.unwrap_err().contains("超时"));
        assert!(start.elapsed() < Duration::from_secs(5));
    }
    #[test]
    fn stream_ignores_non_utf8_banners_but_rejects_damaged_data() {
        let mut pipe = Pipe::spawn(local(
            r#"import sys
sys.stdout.buffer.write(b'\xff welcome\n')
for result in (b'valid', b'damaged\xff'):
    sys.stdin.buffer.readline()
    sys.stdout.buffer.write(b'WB:{"data":"' + result + b'"}\r\n')
"#,
        ))
        .unwrap();
        let timeout = Duration::from_secs(5);
        let q = json!({"op": "status"});
        assert_eq!(pipe.call(&q, timeout).unwrap()["data"], "valid");
        assert!(pipe.call(&q, timeout).is_err());
    }
    #[test]
    fn stream_requires_a_complete_request_before_confirming_a_git_write() {
        fn early_reply(_host: &str) -> Result<Pipe, String> {
            Pipe::spawn(local(r#"print('WB:{"data":true}')"#))
        }
        let result = dispatch_git(
            &GitPool::default(),
            &json!({"op":"commitStaged","host":"mock","message":"x".repeat(1024 * 1024)}),
            Duration::ZERO,
            Duration::from_secs(5),
            early_reply,
        );
        assert!(matches!(result, Err(ref e) if e.contains("结果未确认")), "{result:?}");
    }
    #[test]
    fn stream_requires_a_complete_frame_before_confirming_a_git_write() {
        fn incomplete(_host: &str) -> Result<Pipe, String> {
            Pipe::spawn(local(
                r#"import sys
sys.stdin.buffer.readline()
sys.stdout.buffer.write(b'\nW\nWB\n' + b'x'*1048576 + b'\nWB:{"data":true}')"#,
            ))
        }
        let result = dispatch_git(
            &GitPool::default(),
            &json!({"op":"commitStaged","host":"mock"}),
            Duration::ZERO,
            Duration::from_secs(5),
            incomplete,
        );
        assert!(result.unwrap_err().contains("结果未确认"));
    }
    #[test]
    fn stream_discards_long_and_short_banner_lines_before_a_reply() {
        let mut pipe = Pipe::spawn(local(
            r#"import sys
sys.stdin.buffer.readline()
sys.stdout.buffer.write(b'\nW\nWB\nABC\n\xff' + b'x'*1048576 + b'WB:{"data":false}\nWB:{"data":true}\r\n')"#,
        ))
        .unwrap();
        let reply = pipe.call(&json!({"op":"ls"}), Duration::from_secs(5)).unwrap();
        assert_eq!(reply["data"], true);
    }
    #[test]
    fn stream_returns_stderr_when_the_helper_exits_early() {
        let mut pipe = Pipe::spawn(local(
            "import sys; sys.stdin.buffer.readline(); sys.stderr.write('helper unavailable')",
        ))
        .unwrap();
        let q = json!({"op": "history"});
        let error = pipe.call(&q, Duration::from_secs(5)).unwrap_err();
        assert_eq!(error, "helper unavailable");
    }
    #[test]
    fn stream_expired_call_never_writes_a_request() {
        let mut pipe = echo("").unwrap();
        assert!(pipe.call(&json!({"n":"expired"}), Duration::ZERO).is_err());
        let reply = pipe
            .call(&json!({"n":"next"}), Duration::from_secs(5))
            .unwrap();
        assert_eq!(reply["data"][1], "next");
    }
    #[test]
    fn stream_timeout_includes_write_and_releases_process() {
        let mut pipe = Pipe::spawn(local("import time; time.sleep(30)")).unwrap();
        let id = pipe._child.0;
        let result = pipe.call(&json!({"n":"x".repeat(262144)}), Duration::from_millis(200));
        assert!(result.unwrap_err().contains("超时"));
        drop(pipe);
        assert!(!children().lock().unwrap().contains_key(&id));
    }
    #[test]
    fn joins_large_pipes_without_deadlock() {
        let data = vec![1; 1024 * 1024];
        let out=run(local("import sys; sys.stderr.write('x'*1000000);sys.stdout.buffer.write(sys.stdin.buffer.read())"),data.clone(),Duration::from_secs(5)).unwrap();
        assert_eq!(out.len(), data.len());
        assert_eq!(out, data);
    }

    #[test]
    fn shutdown_stops_all_helpers() {
        // Use our own test executable so the global shutdown state cannot race
        // with the other tests in the suite.
        if std::env::var_os("WORKBENCH_SHUTDOWN_TEST").is_none() {
            let status = Command::new(std::env::current_exe().unwrap())
                .args(["--exact", "remote::tests::shutdown_stops_all_helpers"])
                .env("WORKBENCH_SHUTDOWN_TEST", "1")
                .creation_flags(0x08000000)
                .status()
                .unwrap();
            assert!(status.success());
            return;
        }
        let root = env!("CARGO_MANIFEST_DIR");
        let mut local_id = None;
        for (op, path) in [
            ("ls", "src"),
            ("read", "src/host.py"),
            ("terminalDir", "src"),
        ] {
            let q = json!({"op":op,"root":root,"path":path});
            let reply = crate::request(q.clone()).unwrap();
            let expected = crate::unpack(run_helper("", &q).unwrap()).unwrap();
            assert_eq!(reply, expected);
            let map = children().lock().unwrap();
            assert_eq!(map.len(), 1);
            let id = *map.keys().next().unwrap();
            assert_eq!(*local_id.get_or_insert(id), id);
        }
        let first = echo("a").unwrap();
        let other = echo("b").unwrap();
        assert_eq!(children().lock().unwrap().len(), 3);
        let pool = SEARCH_POOL.get_or_init(Default::default);
        mock_search(pool, "shutdown", "ready", Duration::from_secs(5)).unwrap();
        assert_eq!(children().lock().unwrap().len(), 4);
        let git = GIT_POOL.get_or_init(Default::default);
        mock_git(git, "shutdown", "ready").unwrap();
        assert_eq!(children().lock().unwrap().len(), 5);
        let mark = search_mark("shutdown");
        let active =
            thread::spawn(move || mock_search(pool, "shutdown", "wait", Duration::from_secs(5)));
        wait_for_search(|| mark.exists());
        shutdown();
        assert!(active.join().unwrap().is_err());
        assert!(pool.lock().unwrap().is_none());
        std::fs::remove_file(mark).unwrap();
        assert!(mock_search(pool, "shutdown", "new", Duration::from_secs(5)).is_err());
        assert!(mock_git(git, "shutdown", "new").is_err());
        assert!(children().lock().unwrap().is_empty());
        for pipe in [first, other] {
            assert!(matches!(
                pipe.lines.recv_timeout(Duration::from_secs(2)),
                Err(mpsc::RecvTimeoutError::Disconnected)
            ));
        }
        assert!(echo("c").is_err());
    }

    fn mock_stream(_: &str) -> Result<Pipe, String> {
        Pipe::spawn(local(
            r#"import sys, json, os
for line in sys.stdin:
    q=json.loads(line)
    n=q["n"]
    if n=="delayed":
        import time
        time.sleep(1)
    if n=="garbled": print("WB:invalid")
    elif n=="missing": print("WB:{}")
    elif n=="null": print('WB:{"data":null}')
    elif n=="baderror": print('WB:{"error":42}')
    elif n=="both": print('WB:{"error":"confused","data":123}')
    elif n=="file": print('WB:{"error":"No such file"}')
    else:
        print("WB:"+json.dumps({"data":[os.getpid(),n]}))
        if n=="disconnect": break
"#,
        ))
    }
    fn mock_call(pool: &Pool, n: &str) -> Result<Value, String> {
        dispatch(
            pool,
            "mock",
            &json!({"op":"ls","n":n}),
            Duration::from_millis(500),
            mock_stream,
        )
    }
    fn mock_git(pool: &GitPool, host: &str, n: &str) -> Result<Value, String> {
        dispatch_git(
            pool,
            &json!({"host":host, "op":"status", "n":n}),
            Duration::from_secs(5),
            Duration::from_secs(5),
            mock_stream,
        )
    }
    #[test]
    fn git_stream_accepts_only_remote_git_operations() {
        let pool = GitPool::default();
        for op in [
            "ls",
            "read",
            "terminalDir",
            "search",
            "start",
            "stop",
            "save",
            "poll",
            "commit",
            "",
        ] {
            let q = json!({"op":op,"host":"mock"});
            assert!(dispatch_git(&pool, &q, Duration::ZERO, GIT_BUDGET, |_| panic!()).is_err());
        }
        assert!(mock_git(&pool, "", "status").is_err());
        assert!(mock_git(&pool, "-invalid", "status").is_err());
        for op in [
            "repos", "status", "history", "diff", "show", "branches", "blame", "switch",
            "stageFiles", "unstageFiles", "commitStaged",
        ] {
            assert!(git_operation(&json!({"op":op})));
        }
        // Run the actual embedded Python protocol locally with no SSH or Git repo.
        let mut p = Pipe::start_git("").unwrap();
        for op in ["repos", "ls", "repos"] {
            let q = json!({"op":op,"root":concat!(env!("CARGO_MANIFEST_DIR"), "/src")});
            let reply = p.call(&q, Duration::from_secs(5)).unwrap();
            if op == "repos" {
                assert!(reply["data"]["dirs"].is_array());
            } else {
                assert!(reply["error"].is_string());
            }
        }
    }
    #[test]
    fn git_writes_never_replay_after_transport_loss() {
        for op in ["switch", "stageFiles", "unstageFiles", "commitStaged"] {
            let pool = GitPool::default();
            // An automatic replay on a new pipe would return success.
            mock_git(&pool, "a", "disconnect").unwrap();
            let result = dispatch_git(
                &pool,
                &json!({"host":"a","op":op,"n":"write"}),
                Duration::from_secs(5),
                Duration::from_secs(5),
                mock_stream,
            );
            assert!(result.unwrap_err().contains("结果未确认"));
            assert_eq!(mock_git(&pool, "a", "next").unwrap()[1], "next");
        }
    }
    #[test]
    fn git_pool_recovers_after_repeated_worker_launch_panics() {
        use std::sync::atomic::AtomicUsize;
        static ATTEMPTS: AtomicUsize = AtomicUsize::new(0);
        fn launch(host: &str) -> Result<Pipe, String> {
            if host == "failed" {
                ATTEMPTS.fetch_add(1, Ordering::Relaxed);
                panic!("simulated helper thread creation failure");
            }
            echo(host)
        }
        let pool = GitPool::default();
        let call = |host, op| dispatch_git(
            &pool, &json!({"host":host, "op":op, "n":"next"}),
            Duration::ZERO, Duration::from_secs(2), launch,
        );
        let mut errors = Vec::new();
        for _ in 0..3 {
            errors.push(call("failed", "commitStaged").unwrap_err());
        }
        assert_eq!(call("healthy", "status").unwrap()[1], "next");
        assert_eq!(ATTEMPTS.load(Ordering::Relaxed), 3);
        assert!(errors.iter().all(|e| e.contains("结果未确认")));
    }

    #[test]
    fn git_pool_reuses_only_matching_hosts_and_recovers_stale_transport() {
        let pool = GitPool::default();
        let first = mock_git(&pool, "a", "start").unwrap();
        let other = mock_git(&pool, "b", "start").unwrap();
        assert_ne!(first[0], other[0]);
        assert_eq!(mock_git(&pool, "a", "file").unwrap_err(), "No such file");
        assert_eq!(mock_git(&pool, "a", "disconnect").unwrap()[0], first[0]);
        assert_ne!(mock_git(&pool, "a", "again").unwrap()[0], first[0]);
        assert_eq!(mock_git(&pool, "b", "again").unwrap()[0], other[0]);
        assert!(mock_git(&pool, "a", "garbled").is_err());
        assert_eq!(mock_git(&pool, "a", "ok").unwrap()[1], "ok");
    }
    #[test]
    fn git_pool_bounds_waiters_and_reuses_expired_slots_in_order() {
        let mut q = GitQueue::default();
        let job = |n| {
            (
                json!({"op":"status","host":"a","n":n}),
                mpsc::channel().0,
                Instant::now() + GIT_BUDGET,
            )
        };
        for i in 0..3 {
            assert_eq!(q.enqueue("a", job(i)).unwrap().unwrap().0, i);
        }
        for n in 0..QUEUE_LIMIT {
            assert!(q.enqueue("a", job(n)).unwrap().is_none());
        }
        assert!(q.enqueue("a", job(99)).is_err());
        q.pending[0].2 = Instant::now();
        assert!(q.enqueue("a", job(99)).unwrap().is_none());
        assert_eq!(q.pending.len(), QUEUE_LIMIT);
        assert_eq!(q.pending.front().unwrap().0["n"], 1);
        assert_eq!(q.pending.back().unwrap().0["n"], 99);
        for n in 0..8 {
            let mut click = job(n);
            click.0["interactive"] = json!(true);
            assert!(q.enqueue("a", click).unwrap().is_none());
        }
        let mut diff = job(100);
        diff.0["op"] = json!("diff");
        assert!(q.enqueue("a", diff).is_err());
        assert_eq!(q.pending.len(), QUEUE_LIMIT + 8);
    }
    #[test]
    fn git_clicks_precede_speculative_reads_on_a_warm_host() {
        let mut q = GitQueue::default();
        for (op, interactive) in [("repos", false), ("history", false), ("diff", true), ("history", true)] {
            q.pending.push_back((
                json!({"op":op, "host":"lab", "prefetch":!interactive}),
                mpsc::channel().0,
                Instant::now() + GIT_BUDGET,
            ));
        }
        assert_eq!(q.pop_next("lab").unwrap().0["op"], "diff");
        assert_eq!(q.pop_next("lab").unwrap().0["prefetch"], false);
        assert_eq!(q.pop_next("lab").unwrap().0["op"], "repos");
        assert_eq!(q.pop_next("lab").unwrap().0["op"], "history");
    }
    #[test]
    fn git_priority_reuses_hosts_without_starving_older_requests() {
        let mut q = GitQueue::default();
        for (host, op, manual) in [
            ("b", "status", false),
            ("b", "history", false),
            ("a", "status", false),
            ("a", "status", true),
            ("a", "diff", false),
            ("a", "show", false),
            ("a", "history", false),
        ] {
            q.pending.push_back((
                json!({"op":op, "host":host, "interactive":manual}),
                mpsc::channel().0,
                Instant::now() + GIT_BUDGET,
            ));
        }
        let first = q.pop_next("a").unwrap().0;
        assert_eq!(first["interactive"], true);
        assert_eq!(q.pop_next("a").unwrap().0["op"], "diff");
        assert_eq!(q.pop_next("a").unwrap().0["op"], "show");
        let oldest = q.pop_next("a").unwrap().0;
        assert_eq!(oldest["host"], "b");
        assert_eq!(oldest["op"], "status");
        assert_eq!(q.pop_next("a").unwrap().0["host"], "a");
        assert_eq!(q.pop_next("a").unwrap().0["op"], "history");
        assert_eq!(q.pop_next("a").unwrap().0["op"], "status");
    }
    #[test]
    fn git_queued_deadlines_are_checked_before_prioritizing_the_next_request() {
        let mut q = GitQueue::default();
        q.pending.push_back((
            json!({"op":"diff","host":"a"}),
            mpsc::channel().0,
            Instant::now(),
        ));
        q.pending.push_back((
            json!({"op":"status","host":"b"}),
            mpsc::channel().0,
            Instant::now() + GIT_BUDGET,
        ));
        assert_eq!(q.pop_next("a").unwrap().0["host"], "b");
        assert!(q.pop_next("a").is_none());
    }
    #[test]
    fn git_expired_job_cannot_evict_an_idle_connection() {
        let mut queue = GitQueue::default();
        let mut receivers = Vec::new();
        for worker in &mut queue.workers {
            let (tx, rx) = mpsc::channel();
            *worker = GitWorker::Idle("a".into(), tx);
            receivers.push(rx);
        }
        let expired = (
            json!({"op":"status","host":"b"}),
            mpsc::channel().0,
            Instant::now(),
        );
        assert_eq!(queue.enqueue("b", expired).unwrap_err(), GIT_TIMEOUT);
        for rx in receivers {
            assert!(matches!(rx.try_recv(), Err(mpsc::TryRecvError::Empty)));
        }
    }
    #[test]
    fn read_timeout_during_launch_reaps_the_unconfirmed_child() {
        use std::sync::atomic::AtomicU32;
        static PID: AtomicU32 = AtomicU32::new(0);
        fn slow_start(host: &str) -> Result<Pipe, String> {
            let pipe = echo(host)?;
            PID.store(pipe._child.0, Ordering::Release);
            thread::sleep(Duration::from_millis(100));
            Ok(pipe)
        }
        let mut cached = None;
        let q = json!({"op":"read","n":"launch"});
        let result = pipe::read_reply(
            &mut cached,
            "a",
            &q,
            Instant::now() + Duration::from_millis(50),
            Duration::from_secs(5),
            "expired",
            slow_start,
        );
        assert_eq!(result.unwrap_err(), "expired");
        let pid = PID.load(Ordering::Acquire);
        assert_ne!(pid, 0);
        assert!(cached.is_none());
        assert!(!children().lock().unwrap().contains_key(&pid));
    }
    #[test]
    fn git_timeout_during_launch_reaps_the_unconfirmed_child() {
        use std::sync::atomic::AtomicU32;
        static PID: AtomicU32 = AtomicU32::new(0);
        fn slow_start(host: &str) -> Result<Pipe, String> {
            let pipe = echo(host)?;
            PID.store(pipe._child.0, Ordering::Release);
            thread::sleep(Duration::from_millis(100));
            Ok(pipe)
        }
        let pool = GitPool::default();
        pool.lock().unwrap().workers[0] = GitWorker::Busy;
        let (tx, rx) = mpsc::channel();
        let worker_pool = pool.clone();
        let worker = thread::spawn(move || {
            let q = json!({"op":"status","host":"a","n":"launch"});
            let job = (q, tx, Instant::now() + Duration::from_millis(50));
            git_worker(worker_pool, 0, job, Duration::from_secs(5), slow_start);
        });
        let result = rx.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(result.unwrap_err(), GIT_TIMEOUT);
        let pid = PID.load(Ordering::Acquire);
        assert_ne!(pid, 0);
        let reaped = !children().lock().unwrap().contains_key(&pid);
        let slot = std::mem::take(&mut pool.lock().unwrap().workers[0]);
        let free = matches!(slot, GitWorker::Free);
        drop(slot);
        worker.join().unwrap();
        assert!(reaped && free);
    }
    #[test]
    fn git_worker_drains_pending_jobs_then_reaps_the_idle_child() {
        let pool = GitPool::default();
        let mut replies = Vec::new();
        for n in ["first", "second", "third"] {
            let (tx, rx) = mpsc::channel();
            replies.push(rx);
            pool.lock().unwrap().pending.push_back((
                json!({"op":"status","host":"a","n":n}),
                tx,
                Instant::now() + GIT_BUDGET,
            ));
        }
        let first = dispatch_git(
            &pool,
            &json!({"host":"a","op":"repos","n":"start"}),
            Duration::from_millis(120),
            GIT_BUDGET,
            mock_stream,
        )
        .unwrap();
        for (rx, n) in replies.into_iter().zip(["first", "second", "third"]) {
            let result = rx.recv_timeout(Duration::from_secs(3)).unwrap().unwrap();
            assert_eq!(result[0], first[0]);
            assert_eq!(result[1], n);
        }
        let id = first[0].as_u64().unwrap() as u32;
        wait_for_search(|| !children().lock().unwrap().contains_key(&id));
    }
    #[test]
    fn git_budget_includes_waiting_and_never_resets_on_retry() {
        let pool = GitPool::default();
        mock_git(&pool, "a", "warm").unwrap();
        let q = json!({"host":"a","op":"diff","n":"delayed"});
        let result = dispatch_git(
            &pool,
            &q,
            Duration::from_secs(1),
            Duration::from_millis(150),
            mock_stream,
        );
        assert!(result.unwrap_err().contains("超时"));
        assert_eq!(mock_git(&pool, "a", "next").unwrap()[1], "next");
    }
    #[test]
    fn expired_preview_does_not_open_a_connection() {
        let pool = Pool::default();
        let expired = dispatch(
            &pool,
            "mock",
            &json!({"op":"read", "n":"expired", "queueWaitMs":25000}),
            Duration::from_millis(500),
            mock_stream,
        );
        assert_eq!(expired.unwrap_err(), "文件读取超时，请重试");
        assert!(pool.lock().unwrap().is_empty());
    }
    #[test]
    fn queued_directory_cannot_reset_its_deadline() {
        let pool = Pool::default();
        let expired = dispatch(
            &pool,
            "mock",
            &json!({"op":"ls", "n":"expired", "queueWaitMs":25000}),
            Duration::from_millis(500),
            mock_stream,
        );
        assert_eq!(expired.unwrap_err(), "目录查询超时，请重试");
        assert!(pool.lock().unwrap().is_empty());
        // A one-second reply cannot fit in the remaining 200 ms.
        let delayed = dispatch(
            &pool,
            "mock",
            &json!({"op":"ls", "n":"delayed", "queueWaitMs":24800}),
            Duration::from_millis(500),
            mock_stream,
        );
        assert!(delayed.is_err());
        assert_eq!(mock_call(&pool, "next").unwrap()[1], "next");
    }
    #[test]
    fn read_connection_recovers_without_replaying_application_failures() {
        let pool = Pool::default();
        let first = mock_call(&pool, "disconnect").unwrap();
        let recovered = mock_call(&pool, "recovered").unwrap();
        assert_eq!(recovered[1], "recovered");
        assert_ne!(first[0], recovered[0]);
        assert_eq!(mock_call(&pool, "file").unwrap_err(), "No such file");
        assert_eq!(mock_call(&pool, "next").unwrap()[0], recovered[0]);
    }
    #[test]
    fn invalid_responses_do_not_pollute_subsequent_requests() {
        let pool = Pool::default();
        for entry in ["garbled", "missing", "both", "null", "baderror"] {
            assert!(mock_call(&pool, entry).is_err(), "accepted {entry}");
            assert_eq!(mock_call(&pool, "ok").unwrap()[1], "ok")
        }
    }
    #[test]
    fn read_only_pool_rejects_all_other_operations() {
        let pool = Pool::default();
        for op in ["start", "stop", "save", "poll", "", "show"] {
            let result = dispatch(
                &pool,
                "mock",
                &json!({"op":op,"n":1}),
                Duration::from_secs(1),
                mock_stream,
            );
            assert!(result.is_err(), "operation {op} forwarded");
        }
        assert!(pool.lock().unwrap().is_empty());
    }
    #[test]
    fn failed_connection_releases_its_worker_without_the_idle_delay() {
        let pool = Pool::default();
        let err = dispatch(
            &pool,
            "offline",
            &json!({"op":"ls"}),
            Duration::from_secs(300),
            |_| Err("unavailable".into()),
        )
        .unwrap_err();
        assert_eq!(err, "unavailable");
        for _ in 0..100 {
            if pool.lock().unwrap().is_empty() {
                return;
            }
            thread::sleep(Duration::from_millis(5));
        }
        panic!("empty worker still registered for an offline host");
    }

    #[test]
    fn files_and_directories_alternate_without_changing_order_within_class() {
        let (mut queue, rx) = Queue::new();
        let take = |queue: &mut Queue| {
            rx.try_recv().unwrap();
            queue.next().0["n"].as_u64().unwrap()
        };
        let deadline = Instant::now() + Duration::from_secs(25);
        for n in 0..10 {
            let op = if n < 6 { "ls" } else { "read" };
            queue
                .push((json!({"op":op,"n":n}), mpsc::channel().0, deadline))
                .unwrap();
        }
        for expected in [6, 0, 7, 1, 8, 2, 9, 3, 4, 5] {
            assert_eq!(take(&mut queue), expected);
        }
        assert!(rx.try_recv().is_err());
    }

    #[test]
    fn expired_requests_do_not_delay_the_next_live_request_of_the_same_class() {
        let (mut queue, rx) = Queue::new();
        let expired = Instant::now();
        let live = expired + Duration::from_secs(25);
        for (op, n, deadline) in [
            ("ls", 0, expired),
            ("read", 1, expired),
            ("ls", 2, live),
            ("read", 3, live),
            ("terminalDir", 4, live),
            ("read", 5, live),
        ] {
            queue
                .push((json!({"op":op,"n":n}), mpsc::channel().0, deadline))
                .unwrap();
        }
        for expected in [1, 3, 0, 2, 5, 4] {
            rx.try_recv().unwrap();
            assert_eq!(queue.next().0["n"], expected);
        }
        assert!(rx.try_recv().is_err());
    }

    #[test]
    fn full_queue_reuses_expired_slots_without_dropping_live_reads() {
        let (mut queue, rx) = Queue::new();
        let live = Instant::now() + Duration::from_secs(25);
        for n in 0..32 {
            let deadline = if n == 5 { Instant::now() } else { live };
            queue
                .push((json!({"op":"ls","n":n}), mpsc::channel().0, deadline))
                .unwrap();
        }
        queue
            .push((json!({"op":"read","n":32}), mpsc::channel().0, live))
            .unwrap();
        for expected in std::iter::once(32).chain((0..32).filter(|n| *n != 5)) {
            rx.try_recv().unwrap();
            assert_eq!(queue.next().0["n"], expected);
        }
        assert!(rx.try_recv().is_err());
    }

    #[test]
    fn full_queue_fails_fast_and_replacement_worker_recovers() {
        let pool = Pool::default();
        let (mut queue, rx) = Queue::new();
        for n in 0..32 {
            queue
                .push((
                    json!({"op":if n%2==0 {"ls"} else {"read"}}),
                    mpsc::channel().0,
                    Instant::now() + Duration::from_secs(25),
                ))
                .unwrap();
        }
        pool.lock().unwrap().insert("mock".into(), queue);
        let now = Instant::now();
        assert!(mock_call(&pool, "waiting").unwrap_err().contains("过多"));
        assert!(now.elapsed() < Duration::from_secs(1));
        drop(rx);
        assert_eq!(mock_call(&pool, "next").unwrap()[1], "next");
    }

    #[test]
    fn prewarm_reuses_warm_pipe_and_recovers_after_failed_warmup() {
        use std::sync::atomic::AtomicUsize;
        static STARTS: AtomicUsize = AtomicUsize::new(0);
        fn count_start(_host: &str) -> Result<Pipe, String> {
            let n = STARTS.fetch_add(1, Ordering::SeqCst);
            let script = format!(
                "import json,sys\nfor l in sys.stdin:\n q=json.loads(l)\n print('WB:'+json.dumps({{'data':[{n},q['path']]}}),flush=True)\n"
            );
            Pipe::spawn(local(&script))
        }
        let pool = Pool::default();
        prewarm_pool(&pool, "warm-host", Duration::from_secs(5), count_start);
        let first = dispatch(
            &pool,
            "warm-host",
            &json!({"op":"ls","path":"a"}),
            Duration::from_secs(5),
            count_start,
        )
        .unwrap();
        let second = dispatch(
            &pool,
            "warm-host",
            &json!({"op":"read","path":"b"}),
            Duration::from_secs(5),
            count_start,
        )
        .unwrap();
        assert_eq!(first, json!([0, "a"]));
        assert_eq!(second, json!([0, "b"]));
        assert_eq!(STARTS.load(Ordering::SeqCst), 1);

        static FAIL_ONCE: AtomicUsize = AtomicUsize::new(0);
        fn fail_then_ok(_host: &str) -> Result<Pipe, String> {
            if FAIL_ONCE.fetch_add(1, Ordering::SeqCst) == 0 {
                return Err("offline".into());
            }
            let script =
                "import json,sys\nfor l in sys.stdin:\n q=json.loads(l)\n print('WB:'+json.dumps({'data':q['path']}),flush=True)\n";
            Pipe::spawn(local(script))
        }
        prewarm_pool(&pool, "flaky-host", Duration::from_secs(5), fail_then_ok);
        thread::sleep(Duration::from_millis(40));
        let ok = dispatch(
            &pool,
            "flaky-host",
            &json!({"op":"ls","path":"recovered"}),
            Duration::from_secs(5),
            fail_then_ok,
        )
        .unwrap();
        assert_eq!(ok, json!("recovered"));
    }
