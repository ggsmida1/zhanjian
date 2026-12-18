use super::{error, valid};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    io::{BufRead, BufReader, Read, Write},
    os::windows::process::CommandExt,
    process::{Child, Command, Stdio},
    sync::{mpsc, Mutex, OnceLock},
    thread,
    time::Duration,
};

pub fn aliases() -> Value {
    let mut names = Vec::new();
    if let Some(home) = std::env::var_os("USERPROFILE") {
        let path = std::path::PathBuf::from(home).join(".ssh/config");
        if let Ok(data) = std::fs::read_to_string(path) {
            for line in data.trim_start_matches('\u{feff}').lines() {
                let mut parts = line
                    .split('#')
                    .next()
                    .unwrap_or("")
                    .split(|c: char| c.is_whitespace() || c == '=')
                    .filter(|s| !s.is_empty());
                if parts.next().is_some_and(|s| s.eq_ignore_ascii_case("host")) {
                    for name in parts {
                        let name = name.trim_matches('"');
                        if !name.is_empty() && valid(name).is_ok() {
                            names.push(name.to_string())
                        }
                    }
                }
            }
        }
    }
    names.sort();
    names.dedup();
    json!(names)
}

struct Pipe {
    proc: Child,
    lines: mpsc::Receiver<String>,
    errors: Option<thread::JoinHandle<String>>,
}
impl Drop for Pipe {
    fn drop(&mut self) {
        let _ = self.proc.kill();
        let _ = self.proc.wait();
    }
}
impl Pipe {
    fn start(host: &str) -> Result<Self, String> {
        let source = STANDARD.encode(include_bytes!("host.py"));
        let cmd = format!(
            "python3 -I -u -c \"import base64;exec(base64.b64decode('{}'))\" stream",
            source
        );
        let mut proc = Command::new("ssh.exe")
            .args([
                "-T",
                "-o",
                "BatchMode=yes",
                "-o",
                "ConnectTimeout=10",
                "-o",
                "ServerAliveInterval=10",
                "-o",
                "ServerAliveCountMax=2",
                host,
                &cmd,
            ])
            .creation_flags(0x08000000)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(error)?;
        let reader = BufReader::new(proc.stdout.take().unwrap());
        let mut err = proc.stderr.take().unwrap();
        let errors = thread::spawn(move || {
            let mut s = String::new();
            let _ = err.read_to_string(&mut s);
            s
        });
        let (tx, lines) = mpsc::sync_channel(2);
        thread::spawn(move || {
            for line in reader.lines().map_while(Result::ok) {
                if line.starts_with("WB:") && tx.send(line).is_err() {
                    break;
                }
            }
        });
        Ok(Self {
            proc,
            lines,
            errors: Some(errors),
        })
    }
    fn call(&mut self, q: &Value) -> Result<Value, String> {
        writeln!(self.proc.stdin.as_mut().unwrap(), "{}", q).map_err(error)?;
        match self.lines.recv_timeout(Duration::from_secs(20)) {
            Ok(line) => serde_json::from_str(&line[3..]).map_err(error),
            Err(_) => {
                let _ = self.proc.kill();
                let msg = self.errors.take().unwrap().join().unwrap_or_default();
                Err(if msg.trim().is_empty() {
                    "SSH 目录连接中断或超时，请重试".into()
                } else {
                    msg
                })
            }
        }
    }
}
type Job = (Value, mpsc::Sender<Result<Value, String>>);
static POOL: OnceLock<Mutex<HashMap<String, mpsc::Sender<Job>>>> = OnceLock::new();
pub fn fetch(host: &str, q: &Value) -> Result<Value, String> {
    let (tx, rx) = mpsc::channel();
    let mut map = POOL.get_or_init(Default::default).lock().unwrap();
    let job = (q.clone(), tx);
    let key = host.to_owned();
    if let Some(sender) = map.get(&key) {
        if sender.send(job.clone()).is_ok() {
            drop(map);
            return rx.recv().map_err(error)?;
        }
    }
    let (send, receive) = mpsc::channel::<Job>();
    send.send(job).map_err(error)?;
    map.insert(key.clone(), send);
    drop(map);
    thread::spawn(move || {
        let mut pipe: Option<Pipe> = None;
        while let Ok((q, reply)) = receive.recv_timeout(Duration::from_secs(300)) {
            let retry = pipe.is_some();
            let mut result = Err(String::new());
            for _ in 0..if retry { 2 } else { 1 } {
                if pipe.is_none() {
                    match Pipe::start(&key) {
                        Ok(p) => pipe = Some(p),
                        Err(e) => {
                            result = Err(e);
                            break;
                        }
                    }
                }
                match pipe.as_mut().unwrap().call(&q) {
                    Ok(v) => {
                        result = match v["error"].as_str() {
                            Some(e) => Err(e.into()),
                            None => Ok(v["data"].clone()),
                        };
                        break;
                    }
                    Err(e) => {
                        pipe = None;
                        result = Err(e)
                    }
                }
            }
            let _ = reply.send(result);
        }
    });
    rx.recv().map_err(error)?
}
