//! Attach/observe cursors and snapshots. Derived from T3 Code (MIT),
//! packages/contracts/src/terminal.ts and apps/server/src/terminal/Manager.ts.
use super::{
    history::{Output, Pending, BUFFER_BYTES},
    wire_label, Key, Session,
};
use serde_json::{json, Value};
use std::collections::VecDeque;

const MAX_ENTRIES: usize = 4096;
const MAX_QUERY_UNITS: usize = 4096;

#[derive(Default)]
pub(super) struct SnapshotOptions {
    max: Option<usize>,
    supports_state: bool,
    cursor: Option<(u64, String)>,
}
impl SnapshotOptions {
    pub(super) fn parse(p: &Value) -> Result<Self, Value> {
        let invalid =
            || json!({"_tag":"TerminalError","message":"Invalid terminal snapshot options"});
        let number = |key| {
            p.get(key)
                .map(|n| {
                    n.as_u64()
                        .filter(|v| *v <= (1 << 53) - 1)
                        .ok_or_else(invalid)
                })
                .transpose()
        };
        let max = number("maxHistoryBytes")?.map(|n| usize::try_from(n).unwrap_or(usize::MAX));
        let supports_state = p
            .get("supportsSnapshotSequenceState")
            .map(|v| v.as_bool().ok_or_else(invalid))
            .transpose()?
            .unwrap_or(false);
        let generation = p
            .get("sessionGeneration")
            .map(|v| {
                v.as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty() && s.encode_utf16().count() <= 128)
                    .map(str::to_owned)
                    .ok_or_else(invalid)
            })
            .transpose()?;
        Ok(Self {
            max,
            supports_state,
            cursor: number("afterSequence")?.zip(generation),
        })
    }

    /// A cursor belongs only to the first snapshot. Lag recovery always resets.
    pub(super) fn reset_cursor(&mut self) {
        self.cursor = None;
    }

    pub(super) fn bound_started(&self, snapshot: &mut Value) {
        if let (Some(max), Some(text)) = (self.max, snapshot["history"].as_str()) {
            if text.len() > max {
                let (history, state) = Pending::default().snapshot(text, max, self.supports_state);
                snapshot["history"] = Value::String(history);
                if let Some(state) = state {
                    snapshot["historySequenceState"] = json!(state);
                }
            }
        }
    }
}

struct Delta {
    sequence: u64,
    data: Box<str>,
    pending: bool,
}

#[derive(Clone)]
pub(super) struct Delivered {
    pub sequence: u64,
    // A clear advances the sequence but does not announce the new generation.
    pub generation: Option<String>,
}

pub(super) struct Replay {
    generation: String,
    // Last evicted sequence, or the start of this generation. Keep its parser
    // boundary even when its data has been evicted and the next event is activity.
    base: u64,
    base_pending: bool,
    deltas: VecDeque<Delta>,
    bytes: usize,
    queries: VecDeque<(u64, String)>,
    query_units: usize,
}
impl Replay {
    pub(super) fn new(sequence: u64, pending: bool) -> Self {
        Self {
            generation: uuid::Uuid::new_v4().to_string(),
            base: sequence,
            base_pending: pending,
            deltas: VecDeque::new(),
            bytes: 0,
            queries: VecDeque::new(),
            query_units: 0,
        }
    }

    pub(super) fn record(&mut self, sequence: u64, output: Output, pending: bool) {
        if !output.omitted.is_empty() {
            self.query_units += output.omitted.encode_utf16().count();
            self.queries.push_back((sequence, output.omitted));
            while self.query_units > MAX_QUERY_UNITS {
                self.pop_query();
            }
        }
        self.bytes += output.visible.len();
        self.deltas.push_back(Delta {
            sequence,
            data: output.visible.into_boxed_str(),
            pending,
        });
        while self.bytes > BUFFER_BYTES || self.deltas.len() > MAX_ENTRIES {
            let evicted = self.deltas.pop_front().unwrap();
            self.base = evicted.sequence;
            self.base_pending = evicted.pending;
            self.bytes -= evicted.data.len();
        }
    }

    fn pop_query(&mut self) {
        let (_, data) = self.queries.pop_front().unwrap();
        self.query_units -= data.encode_utf16().count();
    }
    fn matches(&self, delivered: &Delivered) -> bool {
        delivered
            .generation
            .as_ref()
            .is_none_or(|g| g == &self.generation)
    }
    pub(super) fn retire_queries(&mut self, delivered: &Delivered) {
        if self.matches(delivered) {
            while self
                .queries
                .front()
                .is_some_and(|q| q.0 <= delivered.sequence)
            {
                self.pop_query();
            }
        }
    }
    pub(super) fn forget_queries(&mut self) {
        self.queries.clear();
        self.query_units = 0;
    }
    // Only recover queries lost by a live, overflowing attach. Never type old
    // answers into a shell on a fresh subscription or cursor-based reattach.
    pub(super) fn missed_queries(&self, delivered: &Delivered) -> String {
        if !self.matches(delivered) {
            return String::new();
        }
        self.queries
            .iter()
            .filter(|q| q.0 > delivered.sequence)
            .map(|q| q.1.as_str())
            .collect()
    }

    fn incremental(&self, current: u64, opts: &SnapshotOptions) -> Option<String> {
        let (after, generation) = opts.cursor.as_ref()?;
        if generation != &self.generation || !(self.base..=current).contains(after) {
            return None;
        }
        if *after == current {
            return Some(String::new());
        }
        let start = self.deltas.partition_point(|d| d.sequence <= *after);
        let unsafe_start = if start == 0 {
            self.base_pending
        } else {
            self.deltas[start - 1].pending
        };
        if unsafe_start || self.deltas.back().is_some_and(|d| d.pending) {
            return None;
        }
        let len: usize = self.deltas.range(start..).map(|d| d.data.len()).sum();
        if opts.max.is_some_and(|max| len > max) {
            return None;
        }
        let mut text = String::with_capacity(len);
        for d in self.deltas.range(start..) {
            text.push_str(&d.data);
        }
        Some(text)
    }
}

fn fields(k: &Key, s: &Session) -> Value {
    json!({"threadId":k.0,"terminalId":k.1,"cwd":s.cwd,"worktreePath":s.worktree,
        "status":s.status,"pid":s.pid,"exitCode":s.exit_code,"exitSignal":s.exit_signal,
        "label":wire_label(k,s),"updatedAt":s.updated})
}

pub(super) fn summary(k: &Key, s: &Session) -> Value {
    let mut value = fields(k, s);
    value["hasRunningSubprocess"] = json!(s.has_running_subprocess);
    value
}

pub(super) fn snapshot(k: &Key, s: &Session, opts: &SnapshotOptions) -> Value {
    let mut value = fields(k, s);
    value["supportsConditionalWrites"] = json!(true);
    value["sequence"] = json!(s.sequence);
    value["sessionGeneration"] = json!(s.replay.generation);
    value["cols"] = json!(s.cols);
    value["rows"] = json!(s.rows);
    if s.pending_control.is_empty() {
        if let Some(delta) = s.replay.incremental(s.sequence, opts) {
            value["history"] = Value::String(delta);
            value["incremental"] = json!(true);
            return value;
        }
    }
    let (history, state) = s.pending_control.snapshot(
        s.history.as_str(),
        opts.max.unwrap_or(usize::MAX),
        opts.supports_state,
    );
    value["history"] = Value::String(history);
    if let Some(state) = state {
        value["historySequenceState"] = json!(state);
    }
    value
}
