//! PTY input. Wire and viewer semantics derived from T3 Code (MIT),
//! packages/contracts/src/terminal.ts, packages/shared/src/PtyAdapter.ts and
//! apps/server/src/terminal/Manager.ts.
use super::{now, Key, Session, TerminalManager};
use serde_json::{json, Value};
use std::{
    io::Write,
    sync::{Arc, Condvar, Mutex, Weak},
    time::{Duration, Instant},
};

const WRITE_UNITS: usize = 65_536;
const PASTE_START: &str = "\x1b[200~";
const PASTE_END: &str = "\x1b[201~";
const PASTE_IDLE: Duration = Duration::from_secs(15);
const QUEUE_BYTES: usize = 512 * 1024;

struct Paste {
    owner: String,
    bracketed: bool,
    last_write: Instant,
    trailing: Vec<u8>,
    waiting: Vec<u8>,
}

#[derive(Default)]
struct Queue {
    ready: Vec<u8>,
    paste: Option<Paste>,
    stopped: bool,
}

impl Queue {
    fn release(&mut self, abort: bool) {
        if let Some(paste) = self.paste.take() {
            if abort && paste.bracketed {
                self.ready.extend_from_slice(PASTE_END.as_bytes());
            }
            self.ready.extend(paste.waiting);
        }
    }

    fn expire(&mut self) {
        if self
            .paste
            .as_ref()
            .is_some_and(|p| p.last_write.elapsed() >= PASTE_IDLE)
        {
            self.release(true);
        }
    }

    fn enqueue(
        &mut self,
        data: &[u8],
        viewer: Option<&str>,
        bracketed: bool,
        phase: Option<&str>,
    ) -> Result<(), &'static str> {
        if self.stopped {
            return Err("Failed to write to terminal");
        }
        self.expire();
        let full = "Terminal input queue is full";
        let overlap = PASTE_END.len() - 1;
        match phase {
            Some(phase @ ("continue" | "end" | "abort")) => {
                let active = self
                    .paste
                    .as_mut()
                    .filter(|p| Some(p.owner.as_str()) == viewer && p.bracketed == bracketed);
                let Some(paste) = active else {
                    return if phase == "abort" {
                        Ok(())
                    } else {
                        Err("Split terminal write is no longer active")
                    };
                };
                if phase == "abort" {
                    self.release(true);
                    return Ok(());
                }
                if self.ready.len() + data.len() > QUEUE_BYTES {
                    return Err(full);
                }
                let mut tail = paste.trailing.clone();
                tail.extend_from_slice(&data[data.len().saturating_sub(PASTE_END.len())..]);
                if bracketed && phase == "end" && !tail.ends_with(PASTE_END.as_bytes()) {
                    return Err("Missing end of bracketed paste");
                }
                self.ready.extend_from_slice(data);
                if phase == "end" {
                    self.release(false);
                } else {
                    paste.last_write = Instant::now();
                    paste.trailing = tail[tail.len().saturating_sub(overlap)..].to_vec();
                }
            }
            Some("start") => {
                if self.paste.is_some() {
                    return Err("Split terminal write already active");
                }
                if bracketed && !data.starts_with(PASTE_START.as_bytes()) {
                    return Err("Missing start of bracketed paste");
                }
                if self.ready.len() + data.len() > QUEUE_BYTES {
                    return Err(full);
                }
                self.paste = Some(Paste {
                    owner: viewer.unwrap().to_owned(),
                    bracketed,
                    last_write: Instant::now(),
                    trailing: data[data.len().saturating_sub(overlap)..].to_vec(),
                    waiting: Vec::new(),
                });
                self.ready.extend_from_slice(data);
            }
            _ => {
                // Keep replies and other input out of a paste. Reserve room for
                // its continuation even if the deferred input fills its budget.
                let dst = self
                    .paste
                    .as_mut()
                    .map_or(&mut self.ready, |p| &mut p.waiting);
                if dst.len() + data.len() > QUEUE_BYTES {
                    return Err(full);
                }
                dst.extend_from_slice(data);
            }
        }
        Ok(())
    }
}

// A child can stop reading while its output is also blocked. Never write to the
// OS under the sessions lock or on a Tokio worker. The bounded queue belongs to
// this PTY only; closing/restarting it discards any outstanding input.
#[derive(Default)]
pub(super) struct Input(Arc<(Mutex<Queue>, Condvar)>);
impl Input {
    pub(super) fn new(
        mut writer: impl Write + Send + 'static,
        manager: Weak<TerminalManager>,
        key: Key,
        pid: Option<u32>,
    ) -> Self {
        let input = Self::default();
        let queue = input.0.clone();
        std::thread::spawn(move || {
            let (lock, wake) = &*queue;
            loop {
                let mut q = lock.lock().unwrap();
                while q.ready.is_empty() && !q.stopped {
                    if let Some(paste) = &q.paste {
                        let remaining = PASTE_IDLE.saturating_sub(paste.last_write.elapsed());
                        q = wake.wait_timeout(q, remaining).unwrap().0;
                        q.expire();
                    } else {
                        q = wake.wait(q).unwrap();
                    }
                }
                if q.stopped {
                    return;
                }
                let data = std::mem::take(&mut q.ready);
                drop(q);
                if let Err(error) = writer.write_all(&data) {
                    lock.lock().unwrap().stopped = true;
                    if let Some(manager) = manager.upgrade() {
                        let mut sessions = manager.sessions.lock().unwrap();
                        if let Some(s) = sessions
                            .get_mut(&key)
                            .filter(|s| s.status == "running" && s.pid == pid)
                        {
                            s.sequence += 1;
                            s.updated = now();
                            manager.emit(json!({"type":"error","threadId":key.0,"terminalId":key.1,"sequence":s.sequence,"message":error.to_string()}));
                        }
                    }
                    return;
                }
            }
        });
        input
    }
}
impl Drop for Input {
    fn drop(&mut self) {
        self.0 .0.lock().unwrap().stopped = true;
        self.0 .1.notify_one();
    }
}

impl TerminalManager {
    pub(super) fn write_input(
        &self,
        k: &Key,
        s: &mut Session,
        p: &Value,
        viewer: Option<&str>,
    ) -> Result<(), Value> {
        let invalid = || json!({"_tag":"TerminalError","message":"Invalid terminal input"});
        let phase = |field: &str| {
            p.get(field)
                .map(|v| {
                    v.as_str()
                        .filter(|v| matches!(*v, "start" | "continue" | "end" | "abort"))
                        .ok_or_else(invalid)
                })
                .transpose()
        };
        let bracketed = phase("bracketedPaste")?;
        let plain = phase("plainWrite")?;
        let phase = bracketed.or(plain);
        let data = p
            .get("data")
            .and_then(Value::as_str)
            .filter(|v| {
                (plain == Some("abort")) == v.is_empty()
                    && v.encode_utf16().take(WRITE_UNITS + 1).count() <= WRITE_UNITS
            })
            .ok_or_else(invalid)?;
        let flag = |field: &str| {
            p.get(field)
                .map(|v| v.as_bool().ok_or_else(invalid))
                .unwrap_or(Ok(false))
        };
        let binary = flag("binary")?;
        let reply = flag("reply")?;
        if let Some(v) = p.get("expectedPid").filter(|v| !v.is_null()) {
            let pid = v
                .as_u64()
                .filter(|n| *n > 0 && *n <= u64::from(u32::MAX))
                .ok_or_else(invalid)?;
            if s.pid != Some(pid as u32) || s.status != "running" {
                return Err(json!({"_tag":"TerminalProcessChangedError"}));
            }
        }
        let Some(input) = s.input.as_ref().filter(|_| s.status == "running") else {
            if s.status == "exited" {
                return Ok(());
            }
            return Err(
                json!({"_tag":"TerminalNotRunningError","threadId":k.0,"terminalId":k.1,"message":"Terminal is not running"}),
            );
        };
        let werr = |m: &str| json!({"_tag":"TerminalWriteError","threadId":k.0,"terminalId":k.1,"terminalPid":s.pid,"message":m,"cause":m});
        if phase.is_some()
            && (viewer.is_none() || binary || reply || (bracketed.is_some() && plain.is_some()))
        {
            return Err(werr("Invalid split terminal write"));
        }
        let mut viewers = self.viewers.lock().unwrap();
        let mut group = viewers.get_mut(k);
        if reply {
            let viewer_state = viewer.and_then(|id| group.as_ref()?.get(id));
            if viewer.is_some() && viewer_state.is_none_or(|v| v.behind > 0) {
                return Ok(());
            }
            if !viewer_state.is_some_and(|v| v.answers_queries) {
                if let Some(group) = group.as_deref_mut() {
                    if group.values().any(|v| v.answers_queries && v.behind == 0) {
                        return Ok(());
                    }
                    for (id, v) in group {
                        v.answers_queries = Some(id.as_str()) == viewer;
                    }
                }
            }
        }
        // Equivalent to Buffer.from(data, "latin1"): the low byte of each
        // UTF-16 code unit, not UTF-8, base64 or one byte per Unicode scalar.
        let bytes;
        let data = if binary {
            bytes = data.encode_utf16().map(|u| u as u8).collect::<Vec<_>>();
            &bytes[..]
        } else {
            data.as_bytes()
        };
        input
            .0
             .0
            .lock()
            .unwrap()
            .enqueue(data, viewer, bracketed.is_some(), phase)
            .map_err(werr)?;
        input.0 .1.notify_one();
        s.input_count = s.input_count.saturating_add(1);
        // Some renderers don't mark replies, so any accepted input from this
        // connection retires the queries already delivered to it.
        if let Some(delivered) = viewer.and_then(|id| group?.get(id)?.delivered.as_ref()) {
            s.replay.retire_queries(delivered);
        }
        Ok(())
    }
}
