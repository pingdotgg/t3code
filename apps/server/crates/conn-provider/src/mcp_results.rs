//! Conn MCP tool results kept for providers that drop them (T3 `McpProviderSessions` tool
//! results). An ACP agent may omit or summarize a completed MCP call's result although `/mcp`
//! ran the tool; `/mcp` records each thread call's compact result here, and the provider
//! takes it back when the agent's report lacks it.
//!
//! Bounded: at most [`MAX_KEPT_PER_THREAD`] results per thread and [`MAX_THREADS`] threads.
//! A thread's results go when its turn ends, its provider session changes or ends.

use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex, MutexGuard};

use serde_json::{Map, Value};

use crate::tool_output::resolve_t3_mcp_tool_id;

/// `MAX_KEPT_TOOL_RESULTS`.
pub const MAX_KEPT_PER_THREAD: usize = 64;
/// Threads with kept results; past this the one cleared longest ago goes.
pub const MAX_THREADS: usize = 1_024;

/// The input's identity: SHA-256 of its sorted-key JSON (`hashToolInput`). A value that is no
/// object counts as `{}`.
pub fn hash_tool_input(input: &Value) -> [u8; 32] {
    match input {
        Value::Object(map) => hash_tool_arguments(map),
        _ => conn_support::hmac::sha256(b"{}"),
    }
}

/// [`hash_tool_input`] of an argument map, without building a `Value`.
pub fn hash_tool_arguments(arguments: &Map<String, Value>) -> [u8; 32] {
    let mut text = String::new();
    write_canonical_map(arguments, &mut text);
    conn_support::hmac::sha256(text.as_bytes())
}

fn write_canonical_value(value: &Value, out: &mut String) {
    match value {
        Value::Object(map) => write_canonical_map(map, out),
        Value::Array(items) => {
            out.push('[');
            for (index, item) in items.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                write_canonical_value(item, out);
            }
            out.push(']');
        }
        other => {
            if let Ok(encoded) = serde_json::to_string(other) {
                out.push_str(&encoded);
            }
        }
    }
}

fn write_canonical_map(map: &Map<String, Value>, out: &mut String) {
    let mut entries: Vec<(&str, &Value)> = map.iter().map(|(k, v)| (k.as_str(), v)).collect();
    entries.sort_unstable_by_key(|(k, _)| *k);
    out.push('{');
    for (index, (key, value)) in entries.into_iter().enumerate() {
        if index > 0 {
            out.push(',');
        }
        if let Ok(encoded_key) = serde_json::to_string(key) {
            out.push_str(&encoded_key);
        }
        out.push(':');
        write_canonical_value(value, out);
    }
    out.push('}');
}

#[derive(Debug)]
struct Kept {
    tool: String,
    input: [u8; 32],
    output: Map<String, Value>,
}

#[derive(Debug)]
struct ThreadResults {
    /// The provider session whose `/mcp` credential this thread holds now.
    session: Option<String>,
    epoch: u64,
    kept: VecDeque<Kept>,
}

#[derive(Debug, Default)]
struct State {
    next_epoch: u64,
    threads: HashMap<String, ThreadResults>,
}

impl State {
    fn fresh_epoch(&mut self) -> u64 {
        self.next_epoch += 1;
        self.next_epoch
    }

    fn thread(&mut self, thread_id: &str) -> &mut ThreadResults {
        let epoch = if self.threads.contains_key(thread_id) {
            0
        } else {
            if self.threads.len() >= MAX_THREADS
                && let Some(oldest) = self
                    .threads
                    .iter()
                    .min_by_key(|(_, t)| t.epoch)
                    .map(|(id, _)| id.clone())
            {
                self.threads.remove(&oldest);
            }
            self.fresh_epoch()
        };
        self.threads
            .entry(thread_id.to_owned())
            .or_insert_with(|| ThreadResults {
                session: None,
                epoch,
                kept: VecDeque::new(),
            })
    }
}

/// The shared store. Cheap to clone; every clone is the same store.
#[derive(Clone, Debug, Default)]
pub struct McpToolResults(Arc<Mutex<State>>);

fn canonical(tool_name: &str) -> &str {
    resolve_t3_mcp_tool_id(tool_name).unwrap_or(tool_name)
}

impl McpToolResults {
    fn lock(&self) -> MutexGuard<'_, State> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// The thread's provider session holds a new `/mcp` credential. Results recorded for
    /// another session go.
    pub fn bind_session(&self, thread_id: &str, provider_session_id: &str) {
        let mut state = self.lock();
        let epoch = state.fresh_epoch();
        let thread = state.thread(thread_id);
        if thread.session.as_deref() != Some(provider_session_id) {
            if thread.session.is_some() {
                thread.kept.clear();
                thread.epoch = epoch;
            }
            thread.session = Some(provider_session_id.to_owned());
        }
    }

    /// The provider session ended: its thread's results go.
    pub fn release_session(&self, provider_session_id: &str) {
        self.lock()
            .threads
            .retain(|_, thread| thread.session.as_deref() != Some(provider_session_id));
    }

    /// The thread ended: its results go.
    pub fn release_thread(&self, thread_id: &str) {
        self.lock().threads.remove(thread_id);
    }

    /// `toolResultEpoch`: a call records under the epoch it started in.
    pub fn epoch(&self, thread_id: &str) -> u64 {
        self.lock().thread(thread_id).epoch
    }

    /// `recordToolResult`. Dropped when `provider_session_id` is no longer the thread's
    /// session, or `epoch` passed (the call's turn ended while it ran).
    pub fn record(
        &self,
        thread_id: &str,
        provider_session_id: Option<&str>,
        epoch: Option<u64>,
        tool_name: &str,
        input: [u8; 32],
        output: Map<String, Value>,
    ) {
        let mut state = self.lock();
        let thread = state.thread(thread_id);
        if let (Some(session), Some(active)) = (provider_session_id, thread.session.as_deref())
            && session != active
        {
            return;
        }
        if epoch.is_some_and(|epoch| epoch != thread.epoch) {
            return;
        }
        if thread.kept.len() >= MAX_KEPT_PER_THREAD {
            thread.kept.pop_front();
        }
        thread.kept.push_back(Kept {
            tool: canonical(tool_name).to_owned(),
            input,
            output,
        });
    }

    /// `takeToolResult`. A reported output takes only the exact (tool, input, output) match.
    /// Without one, a match by tool and input is taken only when every such match has the same
    /// output: repeated identical `send_to_user` calls are interchangeable, while parallel
    /// identical `delegate_task` calls with different task ids stay unclaimed.
    pub fn take(
        &self,
        thread_id: &str,
        tool_name: &str,
        input: &Value,
        reported: Option<&Map<String, Value>>,
    ) -> Option<Map<String, Value>> {
        let tool = canonical(tool_name);
        let input = hash_tool_input(input);
        let mut state = self.lock();
        let thread = state.threads.get_mut(thread_id)?;
        let mut matches = thread
            .kept
            .iter()
            .enumerate()
            .filter(|(_, kept)| kept.tool == tool && kept.input == input);
        let index = match reported {
            Some(reported) => matches.find(|(_, kept)| &kept.output == reported)?.0,
            None => {
                let (first, kept) = matches.next()?;
                if matches.any(|(_, other)| other.output != kept.output) {
                    return None;
                }
                first
            }
        };
        thread.kept.remove(index).map(|kept| kept.output)
    }

    /// `clearToolResults`: the thread's turn ended. Its results go, and calls still running
    /// record under an epoch that passed.
    pub fn clear(&self, thread_id: &str) {
        let mut state = self.lock();
        let epoch = state.fresh_epoch();
        if let Some(thread) = state.threads.get_mut(thread_id) {
            thread.kept.clear();
            thread.epoch = epoch;
        }
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn out(value: Value) -> Map<String, Value> {
        value.as_object().cloned().unwrap()
    }

    fn record(store: &McpToolResults, tool: &str, input: Value, output: Value) {
        store.record("t", None, None, tool, hash_tool_input(&input), out(output));
    }

    #[test]
    fn a_reported_output_takes_its_exact_match_and_differing_outputs_stay_unclaimed() {
        let store = McpToolResults::default();
        record(
            &store,
            "send_to_user",
            json!({"message": "A"}),
            json!({"isError": true}),
        );
        record(
            &store,
            "send_to_user",
            json!({"message": "B"}),
            json!({"sentMessage": "B"}),
        );
        let error = out(json!({"isError": true}));
        assert_eq!(
            store.take("t", "send_to_user", &json!({"message": "B"}), Some(&error)),
            None
        );
        assert_eq!(
            store.take("t", "send_to_user", &json!({"message": "A"}), Some(&error)),
            Some(error)
        );
        assert_eq!(
            store.take("t", "send_to_user", &json!({"message": "B"}), None),
            Some(out(json!({"sentMessage": "B"})))
        );

        for _ in 0..2 {
            record(
                &store,
                "send_to_user",
                json!({"message": "Same"}),
                json!({"sentMessage": "Same"}),
            );
        }
        for _ in 0..2 {
            assert_eq!(
                store.take("t", "send_to_user", &json!({"message": "Same"}), None),
                Some(out(json!({"sentMessage": "Same"})))
            );
        }

        record(
            &store,
            "delegate_task",
            json!({"task": "Audit"}),
            json!({"taskId": "task-1"}),
        );
        record(
            &store,
            "delegate_task",
            json!({"task": "Audit"}),
            json!({"taskId": "task-2"}),
        );
        assert_eq!(
            store.take("t", "delegate_task", &json!({"task": "Audit"}), None),
            None
        );
        let second = out(json!({"taskId": "task-2"}));
        assert_eq!(
            store.take(
                "t",
                "delegate_task",
                &json!({"task": "Audit"}),
                Some(&second)
            ),
            Some(second)
        );
        assert_eq!(
            store.take("t", "delegate_task", &json!({"task": "Audit"}), None),
            Some(out(json!({"taskId": "task-1"})))
        );
    }

    #[test]
    fn tool_names_and_key_order_do_not_split_a_match() {
        let store = McpToolResults::default();
        record(
            &store,
            "conn.send_to_user",
            json!({"b": 1, "a": 2}),
            json!({"sentMessage": "x"}),
        );
        assert_eq!(
            store.take("t", "mcp_conn_send_to_user", &json!({"a": 2, "b": 1}), None),
            Some(out(json!({"sentMessage": "x"})))
        );
    }

    #[test]
    fn stale_sessions_and_turns_record_nothing() {
        let store = McpToolResults::default();
        store.bind_session("t", "session-1");
        store.bind_session("t", "session-2");
        let input = json!({"message": "Old"});
        store.record(
            "t",
            Some("session-1"),
            None,
            "send_to_user",
            hash_tool_input(&input),
            out(json!({"sentMessage": "Old"})),
        );
        assert_eq!(store.take("t", "send_to_user", &input, None), None);

        let input = json!({"message": "Current"});
        store.record(
            "t",
            Some("session-2"),
            None,
            "send_to_user",
            hash_tool_input(&input),
            out(json!({"sentMessage": "Current"})),
        );
        let turn_1 = store.epoch("t");
        store.clear("t");
        assert_eq!(store.take("t", "send_to_user", &input, None), None);

        // A call that started in turn 1 and ends after it must not reach turn 2.
        let input = json!({"message": "Late"});
        store.record(
            "t",
            Some("session-2"),
            Some(turn_1),
            "send_to_user",
            hash_tool_input(&input),
            out(json!({"sentMessage": "Late"})),
        );
        assert_eq!(store.take("t", "send_to_user", &input, None), None);
        let turn_2 = store.epoch("t");
        store.record(
            "t",
            Some("session-2"),
            Some(turn_2),
            "send_to_user",
            hash_tool_input(&input),
            out(json!({"sentMessage": "Late"})),
        );
        assert!(store.take("t", "send_to_user", &input, None).is_some());

        // The session's end drops the thread.
        store.record(
            "t",
            None,
            None,
            "send_to_user",
            hash_tool_input(&input),
            out(json!({"sentMessage": "Late"})),
        );
        store.release_session("session-2");
        assert_eq!(store.take("t", "send_to_user", &input, None), None);
    }

    #[test]
    fn a_thread_keeps_at_most_64_results_and_the_store_a_bounded_number_of_threads() {
        let store = McpToolResults::default();
        for n in 0..=MAX_KEPT_PER_THREAD {
            record(
                &store,
                "send_to_user",
                json!({"n": n}),
                json!({"sentMessage": "x"}),
            );
        }
        assert_eq!(
            store.take("t", "send_to_user", &json!({"n": 0}), None),
            None
        );
        assert!(
            store
                .take("t", "send_to_user", &json!({"n": 1}), None)
                .is_some()
        );
        for n in 0..=MAX_THREADS {
            store.epoch(&format!("thread-{n}"));
        }
        assert!(store.lock().threads.len() <= MAX_THREADS);
    }
}
