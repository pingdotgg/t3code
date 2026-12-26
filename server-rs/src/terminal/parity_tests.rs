//! Terminal RPC cases derived from T3 Code (MIT), packages/contracts/src/terminal.test.ts,
//! apps/server/src/terminal/Manager.test.ts and Manager.clear.test.ts.
use super::*;
use std::io::Write;
use tokio::sync::mpsc;

type Stream = mpsc::Receiver<Result<Vec<Value>, Value>>;
fn request() -> Value {
    json!({"threadId":"thread", "terminalId":"term-1"})
}
fn target() -> Key {
    key(&request()).unwrap()
}
fn with(extra: Value) -> Value {
    let mut p = request();
    p.as_object_mut()
        .unwrap()
        .extend(extra.as_object().unwrap().clone());
    p
}

// Exact output boundaries, no dependency on a login shell's prompt/echo.
fn fake() -> Arc<TerminalManager> {
    let manager = Arc::new(TerminalManager::default());
    let s = Session {
        cwd: "/tmp".to_owned(),
        worktree: Value::Null,
        status: "running".into(),
        pid: None,
        history: History::default(),
        pending_control: Pending::default(),
        replay: Replay::new(1, false),
        sequence: 1,
        cols: 80,
        rows: 24,
        updated: now(),
        master: None,
        exit_code: None,
        exit_signal: None,
        has_running_subprocess: false,
        child_command: None,
        input_count: 0,
        input: None,
    };
    manager.sessions.lock().unwrap().insert(target(), s);
    manager
}
fn emit(manager: &TerminalManager, data: &str) {
    assert!(manager.publish_output(&target(), None, data.to_owned()));
}
async fn receive(rx: &mut Stream) -> Vec<Value> {
    tokio::time::timeout(Duration::from_secs(5), rx.recv())
        .await
        .unwrap()
        .unwrap()
        .unwrap()
}
async fn snap(manager: &Arc<TerminalManager>, tag: &str, extra: Value) -> Value {
    let first = receive(&mut manager.stream(tag, &with(extra))).await;
    assert_eq!(first[0]["type"], "snapshot");
    first[0]["snapshot"].clone()
}

#[tokio::test]
async fn attach_and_observe_use_sanitized_deltas_or_a_bounded_full_reset() {
    let manager = fake();
    emit(&manager, "before");
    let full = snap(&manager, "terminal.observe", json!({})).await;
    assert_eq!(full["history"], "before");
    assert!(full.get("incremental").is_none());
    let generation = &full["sessionGeneration"];
    assert!(generation.as_str().is_some_and(|s| !s.is_empty()));
    let cursor = |n| json!({"afterSequence":n,"sessionGeneration":generation});
    emit(&manager, "\x1b[3");
    let pending = snap(&manager, "terminal.attach", cursor(2)).await;
    assert_eq!(pending["history"], "before\x1b[3");
    assert!(pending.get("incremental").is_none());
    emit(&manager, "1mred\x1b[6n");
    emit(&manager, "😀!");
    // A non-output sequence is not a hole in the output ring.
    manager
        .sessions
        .lock()
        .unwrap()
        .get_mut(&target())
        .unwrap()
        .sequence += 1;
    for tag in ["terminal.attach", "terminal.observe"] {
        let delta = snap(&manager, tag, cursor(2)).await;
        assert_eq!(delta["history"], "\x1b[31mred😀!");
        assert_eq!(delta["incremental"], true);
        assert_eq!(delta["sequence"], 6);
        for n in [5, 6] {
            let caught = snap(&manager, tag, cursor(n)).await;
            assert_eq!(caught["incremental"], true);
            assert_eq!(caught["history"], "");
        }
        for opts in [
            cursor(0),
            cursor(3),
            cursor(7),
            json!({"afterSequence":2}),
            json!({"sessionGeneration":"old","afterSequence":2}),
        ] {
            let fallback = snap(&manager, tag, opts).await;
            assert_eq!(fallback["history"], "before\x1b[31mred😀!");
            assert!(fallback.get("incremental").is_none());
        }
        let mut bounded = cursor(2);
        bounded["maxHistoryBytes"] = json!(4);
        let fallback = snap(&manager, tag, bounded).await;
        assert_eq!(fallback["history"], "!");
        assert!(fallback.get("incremental").is_none());
    }
    let metadata = receive(&mut manager.stream("subscribeTerminalMetadata", &json!({}))).await;
    let summary = &metadata[0]["terminals"][0];
    for field in ["sequence", "sessionGeneration", "history", "incremental"] {
        assert!(summary.get(field).is_none());
    }
    manager.dispatch("terminal.clear", &request()).unwrap();
    emit(&manager, "new");
    let reset = snap(&manager, "terminal.observe", cursor(6)).await;
    assert_ne!(reset["sessionGeneration"], *generation);
    assert_eq!(reset["history"], "new");
    assert!(reset.get("incremental").is_none());
}

#[tokio::test]
async fn byte_and_count_eviction_remember_the_last_unsafe_boundary() {
    let manager = fake();
    let first = snap(&manager, "terminal.observe", json!({})).await;
    let cursor = |n| json!({"afterSequence":n,"sessionGeneration":first["sessionGeneration"]});
    emit(&manager, &"x".repeat(BUFFER_BYTES));
    emit(&manager, "y\x1b[");
    emit(&manager, "m");
    let evicted = snap(&manager, "terminal.observe", cursor(1)).await;
    assert!(evicted.get("incremental").is_none());
    assert_eq!(evicted["history"].as_str().unwrap().len(), BUFFER_BYTES + 4);
    assert_eq!(
        snap(&manager, "terminal.observe", cursor(2)).await["history"],
        "y\x1b[m"
    );
    for _ in 0..4095 {
        emit(&manager, "\x1b[6n");
    }
    assert!(snap(&manager, "terminal.observe", cursor(3))
        .await
        .get("incremental")
        .is_none());
    assert_eq!(
        snap(&manager, "terminal.observe", cursor(4)).await["incremental"],
        true
    );
    emit(&manager, "z");
    assert!(snap(&manager, "terminal.observe", cursor(3))
        .await
        .get("incremental")
        .is_none());
    assert_eq!(
        snap(&manager, "terminal.observe", cursor(4)).await["history"],
        "z"
    );
}

#[test]
fn clipping_keeps_unicode_controls_new_escapes_and_state_only_when_negotiated() {
    for (data, max, want) in [
        ("aaaa\nx名😀yz\n", 9, "😀yz\n"),
        ("hello\u{feff}end", 6, "\u{feff}end"),
        ("\x1b[3\r\n1mREADY", 9, "\r\nREADY"),
        ("\x1b]0;title\x1b[?2004hREADY", 15, "\x1b[?2004hREADY"),
        ("\x1b]0;title\x1b\\READY", 10, "READY"),
        ("\x1bPpayload\x07more\x1b\\end", 10, "end"),
        ("\x1b[3\r\n1\x1b", 4, "\r\n\x1b"),
        ("\x1b[31mred", 6, "red"),
        ("\x1b[31mred", 0, ""),
    ] {
        assert_eq!(history::trim_history(data, max), want, "{data:?}");
    }
    for (prefix, state) in [
        ("\x1b", 1),
        ("\x1b(", 2),
        ("\x1b[3", 3),
        ("\x1bPx", 4),
        ("\x1b_z", 5),
        ("\x1b]title", 6),
    ] {
        let mut pending = Pending::default();
        pending.sanitize(prefix);
        assert_eq!(pending.snapshot("a", 0, true), (String::new(), Some(state)));
        assert_eq!(pending.snapshot("a", 0, false), (String::new(), None));
        assert_eq!(
            pending.snapshot("a", prefix.len(), true),
            (prefix.to_string(), None)
        );
    }
    let mut pending = Pending::default();
    pending.sanitize("\x1b[3\r\n1234567");
    assert_eq!(pending.snapshot("", 9, true), ("\r\n".into(), Some(3)));
    let mut history = History::default();
    history.append("\x1b]0;long title", 4);
    history.append("xx\x07OK", 4);
    assert_eq!(history.as_str(), "OK");
}

#[test]
fn pending_control_is_bounded_and_queries_keep_only_executed_controls() {
    let mut p = Pending::default();
    let out = p.sanitize("a\x1b[6\nnb\x1b]4;2;?\x07\x1b]11;rgb:44/55/66\x07");
    assert_eq!(out.visible, "a\nb\x1b\\\x1b]11;rgb:44/55/66\x07");
    assert_eq!(out.omitted, "\x1b[6n\x1b]4;2;?\x07");
    p.sanitize(&format!("\x1b]0;{}", "a".repeat(5000)));
    assert_eq!(p.snapshot("old", 32, true), ("old".into(), Some(6)));
    assert_eq!(p.snapshot("old", 32, false), ("old\x1b]".into(), None));
    let oversized = p.sanitize(&"0".repeat(BUFFER_BYTES));
    assert_eq!(oversized.visible, "\x1b\\");
    assert_eq!(p.replay(), "\x1b]");
    p.sanitize("more\x1b");
    assert_eq!(p.sanitize("\\done").visible, "done");
    assert!(p.is_empty());
    assert_eq!(p.sanitize("\x1b界x").visible, "\x1b界x");
    p.sanitize("\x1b\u{a0}");
    assert_eq!(p.sanitize("[31mOK").visible, "\x1b[31mOK");
}

#[tokio::test]
async fn clear_preserves_pending_but_invalidates_both_sides_of_the_cut() {
    let manager = fake();
    emit(&manager, "old\x1b[3\n");
    let mut rx = manager.stream("terminal.observe", &request());
    let generation = receive(&mut rx).await[0]["snapshot"]["sessionGeneration"].clone();
    manager.dispatch("terminal.clear", &request()).unwrap();
    let event = receive(&mut rx).await;
    assert_eq!(event[0]["pendingControlSequence"], "\x1b[3");
    let current = snap(
        &manager,
        "terminal.attach",
        json!({"maxHistoryBytes":1,"supportsSnapshotSequenceState":true}),
    )
    .await;
    assert_eq!(current["historySequenceState"], 3);
    assert_ne!(current["sessionGeneration"], generation);
    emit(&manager, "1mNEW");
    let reset = snap(
        &manager,
        "terminal.attach",
        json!({"afterSequence":3,"sessionGeneration":current["sessionGeneration"]}),
    )
    .await;
    assert_eq!(reset["history"], "\x1b[31mNEW");
    assert!(reset.get("incremental").is_none());
}

#[tokio::test]
async fn stalled_attach_resets_once_then_delivers_only_new_live_output() {
    let manager = fake();
    let first = snap(&manager, "terminal.observe", json!({})).await;
    let mut stream = manager.stream_for_viewer("terminal.attach",&with(json!({"sessionGeneration":first["sessionGeneration"],"afterSequence":1,"maxHistoryBytes":3})),Some("slow"));
    assert_eq!(
        receive(&mut stream).await[0]["snapshot"]["incremental"],
        true
    );
    emit(&manager, "start");
    tokio::task::yield_now().await;
    // No yield in the burst: force the broadcast receiver past its window.
    for _ in 0..600 {
        emit(&manager, "a");
    }
    emit(&manager, "\x1b[6nEND");
    tokio::task::yield_now().await;
    let mut batch = receive(&mut stream).await;
    if batch[0]["type"] == "output" {
        batch = receive(&mut stream).await;
    }
    assert_eq!(batch[0]["snapshot"]["history"], "END");
    assert!(batch[0]["snapshot"].get("incremental").is_none());
    assert_eq!(batch[1]["data"], "\x1b[6n");
    emit(&manager, "next");
    assert_eq!(receive(&mut stream).await[0]["data"], "next");
}

#[derive(Clone)]
struct Sink(Arc<Mutex<Vec<u8>>>);
impl Write for Sink {
    fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(data);
        Ok(data.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

#[tokio::test]
async fn binary_uses_utf16_low_bytes_and_replies_have_one_live_owner() {
    let manager = fake();
    let sink = Sink(Arc::default());
    manager
        .sessions
        .lock()
        .unwrap()
        .get_mut(&target())
        .unwrap()
        .input = Some(Input::new(
        sink.clone(),
        Arc::downgrade(&manager),
        target(),
        None,
    ));
    let attach = |id| manager.stream_for_viewer("terminal.attach", &request(), Some(id));
    let (mut a, mut b) = (attach("a"), attach("b"));
    receive(&mut a).await;
    receive(&mut b).await;
    let write = |id, extra| manager.dispatch_for_viewer("terminal.write", &with(extra), id);
    let reply = |id, c| write(id, json!({"data":c,"reply":true})).unwrap();
    reply(Some("detached"), "x");
    reply(None, "0");
    reply(Some("a"), "1");
    reply(Some("b"), "x");
    reply(None, "x");
    write(Some("b"), json!({"binary":true,"data":"\u{80}ÿ😀"})).unwrap();
    write(Some("b"), json!({"data":"é"})).unwrap();
    assert!(write(Some("b"), json!({"data":"😀".repeat(32769)})).is_err());
    assert!(write(
        Some("b"),
        json!({"binary":true,"plainWrite":"start","data":"x"})
    )
    .is_err());
    drop(a);
    tokio::time::timeout(Duration::from_secs(2), async {
        while manager.viewers.lock().unwrap()[&target()].contains_key("a") {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    reply(Some("a"), "x");
    reply(Some("b"), "2");
    let want = b"01\x80\xff\x3d\x00\xc3\xa92";
    tokio::time::timeout(Duration::from_secs(2), async {
        while sink.0.lock().unwrap().len() < want.len() {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    assert_eq!(&*sink.0.lock().unwrap(), want);
}

#[cfg(unix)]
#[tokio::test]
async fn resume_does_not_restart_stopped_sessions_and_live_observers_follow_a_new_generation() {
    let manager = fake();
    manager
        .sessions
        .lock()
        .unwrap()
        .get_mut(&target())
        .unwrap()
        .status = "exited".into();
    let mut observer = manager.stream("terminal.observe", &with(json!({"maxHistoryBytes":0})));
    let old = receive(&mut observer).await[0]["snapshot"].clone();
    let mut extra = json!({"cwd":"/tmp","env":{"T3CODE_TERMINAL_SHELL":"/bin/sh"},"resume":true,"restartIfNotRunning":true,"afterSequence":1,"sessionGeneration":old["sessionGeneration"]});
    assert_eq!(
        snap(&manager, "terminal.attach", extra.clone()).await["status"],
        "exited"
    );
    extra["resume"] = json!(false);
    let restarted = snap(&manager, "terminal.attach", extra.clone()).await;
    assert_eq!(restarted["status"], "running");
    assert_ne!(restarted["sessionGeneration"], old["sessionGeneration"]);
    assert!(restarted.get("incremental").is_none());
    assert_eq!(
        receive(&mut observer).await[0]["snapshot"]["sessionGeneration"],
        restarted["sessionGeneration"]
    );
    manager.dispatch("terminal.close", &request()).unwrap();
    extra["resume"] = json!(true);
    let mut resumed = manager.stream("terminal.attach", &with(extra));
    assert_eq!(receive(&mut resumed).await[0]["type"], "closed");
    assert!(manager.sessions.lock().unwrap().is_empty());
}
