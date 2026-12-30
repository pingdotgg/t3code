//! The request loop: one JSON request per stdin line, one reply per stdout line, in order.

use crate::{capture, hooks, input, state};
use serde_json::{json, Map, Value};
use std::io::BufRead;
use windows_sys::Win32::UI::HiDpi::{
    SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
};

const PILL_ONLY: &str = "The Tandem pill works only on a Mac for now";
const ELEMENTS_ONLY: &str =
    "Reading and using window elements works only on a Mac for now; use desktop_observe and desktop_act";

pub fn run() {
    // Before any window, monitor or cursor call: every coordinate is then a physical pixel.
    unsafe { SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) };
    hooks::install();
    state::spawn_watchdog();
    let (requests, lines) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut read = 0;
        for line in std::io::stdin().lock().lines() {
            let Ok(line) = line else { break };
            if line.trim().is_empty() {
                continue;
            }
            // The one line taken while a batch runs. It covers the requests read before it.
            if is_cancel(&line) {
                state::cancel(read);
                continue;
            }
            read += 1;
            if requests.send((read, line)).is_err() {
                break;
            }
        }
    });
    for (number, line) in lines {
        state::write_line(&handle(&line, number));
    }
    // The server is gone: let go of anything held and give the person their cursor back.
    input::release_held();
    state::release_pointer();
    std::process::exit(0);
}

fn is_cancel(line: &str) -> bool {
    line.len() < 200
        && line.contains("cancel-act")
        && serde_json::from_str::<Value>(line)
            .is_ok_and(|request| request.get("op").and_then(Value::as_str) == Some("cancel-act"))
}

fn handle(line: &str, number: u64) -> Value {
    let Ok(request) = serde_json::from_str::<Value>(line) else {
        return json!({ "id": Value::Null, "ok": false, "error": "bad-request" });
    };
    let id = request.get("id").cloned().unwrap_or(Value::Null);
    let op = request.get("op").and_then(Value::as_str).unwrap_or("");
    match dispatch(op, &request, number) {
        Ok(mut body) => {
            body.insert("id".into(), id);
            body.insert("ok".into(), Value::Bool(true));
            Value::Object(body)
        }
        Err(error) => json!({ "id": id, "ok": false, "error": error }),
    }
}

fn dispatch(op: &str, request: &Value, number: u64) -> Result<Map<String, Value>, String> {
    match op {
        "info" => Ok(capture::info()),
        "capture" => {
            let quiet = request.get("quiet").and_then(Value::as_bool) == Some(true);
            if !quiet {
                state::session_begin();
            }
            let result = capture::capture(request);
            if !quiet {
                state::session_end();
            }
            result
        }
        "act" => {
            let steps = request
                .get("steps")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            state::session_begin();
            state::begin_batch(number);
            let result = input::act(&steps);
            state::session_end();
            Ok(result)
        }
        "pointer-home" => {
            state::release_pointer();
            Ok(Map::new())
        }
        "status" => {
            state::track(request.get("working").and_then(Value::as_bool) == Some(true));
            Ok(Map::new())
        }
        // The pill and its voice are the desktop app's here. Only the Control key is this helper's.
        "voice" => {
            hooks::watch_control(request.get("session").and_then(Value::as_bool) == Some(true));
            Ok(Map::new())
        }
        // Windows draws no cursor for the agent yet.
        "cursor" => Ok(Map::new()),
        "stream" => match request.get("fps").and_then(Value::as_i64) {
            Some(0) | None => Ok(Map::new()),
            _ => Err("Streaming the screen works only on a Mac for now".into()),
        },
        "launcher" | "notice" | "reply" | "answer" | "speak" | "reader" | "listening" | "ack"
        | "live-session" | "live-unavailable" | "live-result" => Err(PILL_ONLY.into()),
        "read_screen" | "act_element" | "list_windows" | "manage_window" | "list_tabs"
        | "manage_tab" => Err(ELEMENTS_ONLY.into()),
        _ => Err("unknown-op".into()),
    }
}
