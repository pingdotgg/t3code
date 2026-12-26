//! Terminal subscriptions. Derived from T3 Code (MIT), apps/server/src/terminal/
//! Manager.ts and OutputProtocol.ts and packages/contracts/src/terminal.ts.
use super::{
    grid, key, lookup, snapshot, summary, Delivered, Key, Session, SnapshotOptions, TerminalManager,
};
use serde_json::{json, Value};
use std::{collections::VecDeque, sync::Arc};
use tokio::sync::{broadcast, mpsc};

type Chunk = Result<Vec<Value>, Value>;
type Events = broadcast::Receiver<Value>;
const MAX_QUEUED: usize = 8 * 1024 * 1024;

fn closed(k: &Key) -> Value {
    json!({"type":"closed","threadId":k.0,"terminalId":k.1})
}
fn snapshot_event(mut value: Value) -> Value {
    if value["type"] == "closed" {
        return value;
    }
    let mut event = json!({"type":"snapshot"});
    event["snapshot"] = value.take();
    event
}
fn metadata(sessions: &std::collections::HashMap<Key, Session>) -> Value {
    let mut terminals: Vec<_> = sessions.iter().map(|(k, s)| summary(k, s)).collect();
    terminals.sort_by(|a, b| b["updatedAt"].as_str().cmp(&a["updatedAt"].as_str()));
    json!({"type":"snapshot","terminals":terminals})
}

impl TerminalManager {
    pub(super) fn existing_attachment(
        &self,
        k: &Key,
        p: &Value,
        session: Option<&Session>,
        opts: &SnapshotOptions,
    ) -> Option<Value> {
        let resume = p["resume"] == true;
        match session {
            Some(s)
                if !resume
                    && p["restartIfNotRunning"] == true
                    && p.get("cwd").is_some()
                    && s.status != "running" =>
            {
                None
            }
            Some(s) => Some(snapshot(k, s, opts)),
            None if resume && self.closed.lock().unwrap().contains(k) => Some(closed(k)),
            None => None,
        }
    }
    pub fn stream(self: &Arc<Self>, tag: &str, p: &Value) -> mpsc::Receiver<Chunk> {
        self.stream_for_viewer(tag, p, None)
    }
    pub fn stream_for_viewer(
        self: &Arc<Self>,
        tag: &str,
        p: &Value,
        viewer: Option<&str>,
    ) -> mpsc::Receiver<Chunk> {
        // Keep only one outgoing chunk ahead of the socket's ACK window. Extra
        // buffered events stay here, where overflow can discard them atomically.
        let (tx, rx) = mpsc::channel(1);
        let manager = self.clone();
        let p = p.clone();
        let attach = tag == "terminal.attach";
        let metadata = tag == "subscribeTerminalMetadata";
        let viewer = attach.then(|| {
            viewer
                .map(str::to_owned)
                .unwrap_or_else(|| uuid::Uuid::new_v4().to_string())
        });
        tokio::spawn(async move {
            // Workspace reservation, disk history and PTY startup may block.
            let initial = tokio::task::spawn_blocking(move || {
                Subscription::start(manager, &p, viewer, metadata)
            })
            .await;
            match initial {
                Ok(Ok((mut stream, first, events))) => {
                    stream.track(&first);
                    if tx.send(Ok(vec![first])).await.is_ok() {
                        stream.run(tx, events).await;
                    }
                }
                Ok(Err(error)) => {
                    let _ = tx.send(Err(error)).await;
                }
                Err(_) => {
                    let _ = tx
                        .send(Err(
                            json!({"_tag":"TerminalError","message":"Terminal worker failed"}),
                        ))
                        .await;
                }
            }
        });
        rx
    }
}

// Viewer ownership outlives recovery subscriptions, and is released even if
// the stream is cancelled during initialization or under backpressure.
struct Subscription {
    manager: Arc<TerminalManager>,
    key: Option<Key>,
    viewer: Option<String>,
    options: SnapshotOptions,
    delivered: Option<Delivered>,
    behind: bool,
}
impl Drop for Subscription {
    fn drop(&mut self) {
        if let (Some(k), Some(id)) = (&self.key, &self.viewer) {
            self.manager.release_viewer(k, id, self.behind);
        }
    }
}
impl Subscription {
    fn start(
        manager: Arc<TerminalManager>,
        p: &Value,
        viewer: Option<String>,
        is_metadata: bool,
    ) -> Result<(Self, Value, Events), Value> {
        let key = if is_metadata { None } else { Some(key(p)?) };
        let options = if is_metadata {
            SnapshotOptions::default()
        } else {
            SnapshotOptions::parse(p)?
        };
        if let (Some(k), Some(id)) = (&key, &viewer) {
            let cols = grid(p, "cols", 0, 1000)?;
            let rows = grid(p, "rows", 0, 500)?;
            manager.retain_viewer(k, id, (cols != 0 && rows != 0).then_some((cols, rows)));
        }
        let mut sub = Self {
            manager,
            key,
            viewer,
            options,
            delivered: None,
            behind: false,
        };
        let (first, events) = sub.initial(p)?;
        sub.options.reset_cursor();
        Ok((sub, first, events))
    }
    fn initial(&self, p: &Value) -> Result<(Value, Events), Value> {
        let manager = &self.manager;
        let sessions = manager.sessions.lock().unwrap();
        let Some(k) = &self.key else {
            return Ok((metadata(&sessions), manager.subscribe_events()));
        };
        let value = if self.viewer.is_some() {
            manager.existing_attachment(k, p, sessions.get(k), &self.options)
        } else {
            // Observe never launches, resizes, or becomes a reply owner.
            Some(snapshot(
                k,
                sessions.get(k).ok_or_else(|| lookup(k))?,
                &self.options,
            ))
        };
        if let Some(value) = value {
            return Ok((snapshot_event(value), manager.subscribe_events()));
        }
        drop(sessions);
        let (value, events) = manager.open_session(p, Some(&self.options))?;
        Ok((snapshot_event(value), events))
    }
    fn recover(&self) -> (Vec<Value>, Events) {
        let sessions = self.manager.sessions.lock().unwrap();
        let events = self.manager.subscribe_events();
        let Some(k) = &self.key else {
            return (vec![metadata(&sessions)], events);
        };
        let Some(s) = sessions.get(k) else {
            return (vec![closed(k)], events);
        };
        let mut batch = vec![snapshot_event(snapshot(k, s, &self.options))];
        if let Some(delivered) = &self.delivered {
            let missed = s.replay.missed_queries(delivered);
            if !missed.is_empty() {
                // Deliver in the same chunk so a second overflow can't lose
                // them between the snapshot and its unsequenced output.
                batch.push(json!({"type":"output","threadId":k.0,"terminalId":k.1,"data":missed}));
            }
        }
        (batch, events)
    }
    fn event(&self, mut event: Value) -> Option<Value> {
        let kind = event["type"].as_str()?;
        if let Some(k) = &self.key {
            if event["threadId"] != k.0 || event["terminalId"] != k.1 {
                return None;
            }
            if matches!(kind, "started" | "restarted") {
                let started = kind == "started";
                self.options.bound_started(&mut event["snapshot"]);
                if started {
                    return Some(snapshot_event(event["snapshot"].take()));
                }
            }
            return Some(event);
        }
        if matches!(kind, "output" | "cleared") {
            return None;
        }
        let k = key(&event).ok()?;
        if kind == "closed" {
            return Some(json!({"type":"remove","threadId":k.0,"terminalId":k.1}));
        }
        let sessions = self.manager.sessions.lock().unwrap();
        Some(json!({"type":"upsert","terminal":summary(&k,sessions.get(&k)?)}))
    }
    fn set_behind(&mut self, behind: bool) {
        let (Some(k), Some(id)) = (&self.key, &self.viewer) else {
            return;
        };
        let mut viewers = self.manager.viewers.lock().unwrap();
        if let Some(v) = viewers.get_mut(k).and_then(|g| g.get_mut(id)) {
            if behind {
                v.behind += 1;
            } else {
                v.behind -= 1;
            }
            self.behind = behind;
        }
    }
    fn track(&mut self, event: &Value) {
        let (Some(k), Some(id)) = (&self.key, &self.viewer) else {
            return;
        };
        match event["type"].as_str() {
            Some("snapshot" | "restarted") => {
                let s = &event["snapshot"];
                self.delivered = s["sequence"].as_u64().map(|sequence| Delivered {
                    sequence,
                    generation: s["sessionGeneration"].as_str().map(str::to_owned),
                });
            }
            Some("closed") => self.delivered = None,
            Some("cleared") => {
                self.delivered = event["sequence"].as_u64().map(|sequence| Delivered {
                    sequence,
                    generation: None,
                })
            }
            _ => {
                if let (Some(delivered), Some(sequence)) =
                    (&mut self.delivered, event["sequence"].as_u64())
                {
                    delivered.sequence = sequence;
                }
            }
        }
        let mut viewers = self.manager.viewers.lock().unwrap();
        if let Some(v) = viewers.get_mut(k).and_then(|g| g.get_mut(id)) {
            v.delivered.clone_from(&self.delivered);
        }
    }
    async fn run(&mut self, tx: mpsc::Sender<Chunk>, mut events: Events) {
        let mut pending: VecDeque<(Value, usize)> = VecDeque::new();
        let mut bytes = 0;
        loop {
            tokio::select! {
                biased;
                _ = tx.closed() => break,
                permit = tx.reserve(), if !pending.is_empty() => {
                    let Ok(permit) = permit else { break };
                    let (event,size) = pending.pop_front().unwrap();
                    bytes -= size;
                    self.track(&event);
                    permit.send(Ok(vec![event]));
                }
                event = events.recv() => {
                    match event {
                        Ok(event) => {
                            let Some(event) = self.event(event) else { continue };
                            let size = crate::output_window::queued_size(&event);
                            bytes += size;
                            pending.push_back((event,size));
                            // Allow a single full snapshot even at the history cap.
                            if bytes - pending[0].1 <= MAX_QUEUED && pending.len() <= 4096 { continue; }
                        }
                        Err(broadcast::error::RecvError::Lagged(_)) => (),
                        Err(broadcast::error::RecvError::Closed) => break,
                    }
                    pending.clear();
                    bytes = 0;
                    self.set_behind(true);
                    let Ok(permit) = tx.reserve().await else { break };
                    let (batch, next) = self.recover();
                    events = next;
                    self.track(&batch[0]);
                    self.set_behind(false);
                    permit.send(Ok(batch));
                }
            }
        }
    }
}
