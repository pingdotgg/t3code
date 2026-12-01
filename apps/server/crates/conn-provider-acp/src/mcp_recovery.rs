//! Dropped Conn MCP tool results (T3 #41552, the ACP adapter's part). Antigravity 1.5.x may
//! complete a Conn MCP call with no output, or replace the output with a summary, although
//! `/mcp` ran the tool: `send_to_user` then tells the model the text was shown while clients
//! render nothing. `/mcp` keeps each call's compact result ([`McpToolResults`]); this takes it
//! back for the turn item.
//!
//! Per call, keyed by (call id, tool, input hash), so replaced arguments match again:
//! - a reported output is kept as the call's claim and drains its record once;
//! - an omitted or summarized output reuses the claim, else recovers by input once;
//! - an error keeps its diagnostic envelope and never recovers by input;
//! - a call that ends with the turn (projected) recovers nothing.

use std::collections::{HashMap, HashSet};

use conn_provider::McpToolResults;
use conn_provider::mcp_results::hash_tool_input;
use conn_provider::tool_output::{compact_dynamic_tool_output, compact_t3_mcp_tool_output};
use serde_json::{Map, Value, json};

use crate::tools::{self, ToolState};

/// One turn's claims (`claimedToolResults`, `drainedToolResultKeys`,
/// `blockedInputRecoveryKeys`, `attemptedInputRecoveryKeys`).
#[derive(Debug, Default)]
pub(crate) struct TurnRecovery {
    claimed: HashMap<String, Value>,
    drained: HashSet<String>,
    blocked: HashSet<String>,
    attempted: HashSet<String>,
}

fn failed(value: &Value) -> bool {
    compact_dynamic_tool_output(value).is_some_and(|c| c.get("isError") == Some(&json!(true)))
}

/// `acpMcpToolCallOutput`: the MCP result inside an agent's `{ result }` report.
fn unwrap_result(output: Value) -> Value {
    match output {
        Value::Object(mut map)
            if map.get("result").is_some_and(Value::is_object) && !map.contains_key("error") =>
        {
            map.remove("result").unwrap_or(Value::Null)
        }
        other => other,
    }
}

/// An error output with its flag: unwrapping `{ result: { isError, content } }` may drop it.
fn error_envelope(output: Option<Value>, raw_result: Option<&Value>) -> Value {
    if let Some(output) = output.as_ref().filter(|o| failed(o)) {
        return output.clone();
    }
    if let Some(result) = raw_result.filter(|r| r.is_object() && failed(r)) {
        return result.clone();
    }
    match output {
        None => json!({"isError": true}),
        Some(Value::Array(content)) => json!({"isError": true, "content": content}),
        Some(Value::Object(mut map)) => {
            map.insert("isError".into(), json!(true));
            Value::Object(map)
        }
        Some(Value::String(text)) => {
            json!({"isError": true, "content": [{"type": "text", "text": text}]})
        }
        Some(other) => {
            json!({"isError": true, "content": [{"type": "text", "text": other.to_string()}]})
        }
    }
}

impl TurnRecovery {
    /// Fills `item["output"]` for a Conn MCP call from what `/mcp` kept, when the agent's
    /// report lacks it. `status` is the item's; `projected` marks an item the turn's end made.
    pub(crate) fn recover(
        &mut self,
        results: &McpToolResults,
        thread_id: &str,
        tool: &ToolState,
        status: &str,
        projected: bool,
        item: &mut Value,
    ) {
        if item["type"] != "dynamic_tool" {
            return;
        }
        let Some((resolved, input)) = tools::conn_mcp_call(tool) else {
            return;
        };
        if resolved == "html_render" {
            return;
        }
        let raw_result = tool.data.get("rawOutput").map(|raw| &raw["result"]);
        let mut output = item.get("output").cloned().map(unwrap_result);
        let is_error = output.as_ref().is_some_and(failed) || raw_result.is_some_and(failed);
        let key = format!(
            "{}\0{resolved}\0{}",
            tool.tool_call_id,
            conn_support::hex::hex(&hash_tool_input(&input))
        );
        let reported = |output: &Option<Value>| -> Option<Map<String, Value>> {
            output
                .as_ref()
                .and_then(|o| compact_t3_mcp_tool_output(&resolved, o))
        };
        if status == "completed" && is_error {
            let envelope = error_envelope(output.take(), raw_result);
            self.blocked.insert(key.clone());
            self.claimed.insert(key.clone(), envelope.clone());
            output = Some(envelope);
        }
        if status == "failed" || (status == "completed" && is_error) {
            self.blocked.insert(key.clone());
            // A bare failure must not take a sibling call's result.
            if !self.drained.contains(&key)
                && let Some(reported) = reported(&output)
                && results
                    .take(thread_id, &resolved, &input, Some(&reported))
                    .is_some()
            {
                self.drained.insert(key.clone());
            }
        }
        if status == "completed" && !is_error {
            if let Some(reported) = reported(&output) {
                if !self.drained.contains(&key)
                    && results
                        .take(thread_id, &resolved, &input, Some(&reported))
                        .is_some()
                {
                    self.drained.insert(key.clone());
                }
                self.claimed.insert(key, Value::Object(reported));
            } else {
                let mut recovered = self.claimed.get(&key).cloned();
                if recovered.is_none()
                    && !projected
                    && !self.blocked.contains(&key)
                    && self.attempted.insert(key.clone())
                {
                    recovered = results
                        .take(thread_id, &resolved, &input, None)
                        .map(Value::Object);
                    if recovered.is_some() {
                        self.drained.insert(key.clone());
                    }
                }
                if let Some(recovered) = recovered {
                    self.claimed.insert(key, recovered.clone());
                    output = Some(recovered);
                }
            }
        }
        if let (Some(output), Some(map)) = (output, item.as_object_mut()) {
            map.insert("output".into(), output);
        }
    }
}
