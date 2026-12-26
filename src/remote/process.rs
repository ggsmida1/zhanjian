use crate::error;
use std::{
    collections::HashMap,
    io::Read,
    process::{Child, ExitStatus},
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Arc, Mutex, OnceLock,
    },
    thread,
};

// Keep a handle to the exact child, including while a read is blocked.
// No PID-based termination, and detached build runners are never registered.
pub(super) static CLOSING: AtomicBool = AtomicBool::new(false);
static CHILDREN: OnceLock<Mutex<HashMap<u32, Child>>> = OnceLock::new();

pub(super) struct Tracked(pub(super) u32);

pub(super) fn children() -> &'static Mutex<HashMap<u32, Child>> {
    CHILDREN.get_or_init(Default::default)
}

impl Tracked {
    pub(super) fn add(child: Child) -> Result<Self, String> {
        let mut map = children().lock().unwrap();
        if CLOSING.load(Ordering::Acquire) {
            drop(map);
            terminate(child);
            return Err("工作台正在退出".into());
        }
        let id = child.id();
        map.insert(id, child);
        Ok(Self(id))
    }

    pub(super) fn check(&self) -> Result<Option<ExitStatus>, String> {
        children()
            .lock()
            .unwrap()
            .get_mut(&self.0)
            .ok_or("请求已关闭")?
            .try_wait()
            .map_err(error)
    }
}

pub(super) fn terminate(mut child: Child) {
    let _ = child.kill();
    let _ = child.wait();
}

impl Drop for Tracked {
    fn drop(&mut self) {
        let child = children().lock().unwrap().remove(&self.0);
        if let Some(c) = child {
            terminate(c)
        }
    }
}

pub fn closing() -> bool {
    CLOSING.load(Ordering::Acquire)
}

pub(super) fn mark_closing() {
    CLOSING.store(true, Ordering::Release);
}

pub(super) fn terminate_all_children() {
    let open = std::mem::take(&mut *children().lock().unwrap());
    for child in open.into_values() {
        terminate(child)
    }
}

// Drain stderr continuously but keep the latest diagnostic bounded.
pub(super) fn diagnostics(
    mut input: impl Read + Send + 'static,
) -> (Arc<Mutex<Vec<u8>>>, mpsc::Receiver<()>) {
    let tail = Arc::new(Mutex::new(Vec::new()));
    let output = tail.clone();
    let (tx, done) = mpsc::sync_channel(1);
    thread::spawn(move || {
        let mut block = [0; 4096];
        while let Ok(n) = input.read(&mut block) {
            if n == 0 {
                break;
            }
            let mut bytes = output.lock().unwrap();
            bytes.extend_from_slice(&block[..n]);
            let remove = bytes.len().saturating_sub(8192);
            bytes.drain(..remove);
        }
        let _ = tx.send(());
    });
    (tail, done)
}
