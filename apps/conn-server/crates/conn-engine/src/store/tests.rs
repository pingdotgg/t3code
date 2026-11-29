use serde_json::json;

use super::changes::{
    CHANGED_SEQS_SQL, NEED_RESET_SQL, PRUNE_EVERY, PRUNE_STREAMING_EVENTS_SQL, ReplayStats,
    STREAMING_EVENTS_KEEP, STREAMING_PRUNE_BATCH,
};
use super::read_thread::sort_messages_by_turn_items;
use super::schema::{ROW_EVENT_TYPES, collection_of};
use super::search::{
    REFOLD_BATCH_BYTES, REFOLD_ROWS_SQL, Refold, refold_message_search, refold_message_search_once,
};
use super::*;

/// T3's `sortMessagesByTurnItemOrder`: item ordinal first, so a queued message stamped
/// before the first answer still follows it; no item sorts last; then time, then id.
#[test]
fn messages_follow_their_turn_items() {
    let message = |id: &str, at: &str| json!({"id": id, "createdAt": at});
    let item = |kind: &str, message: &str, ordinal: i64| json!({"type": kind, "messageId": message, "ordinal": ordinal});
    let mut messages = vec![
        message("u1", "1970-01-01T00:00:00.001Z"),
        message("u2", "1970-01-01T00:00:00.002Z"),
        message("wake", "1970-01-01T00:00:00.000Z"),
        message("a1", "2026-09-25T00:18:14.383Z"),
        message("a2", "2026-09-25T00:18:16.292Z"),
    ];
    let items = [
        item("user_message", "u1", 100),
        item("assistant_message", "a1", 101),
        item("user_message", "u2", 200),
        item("assistant_message", "a2", 201),
        item("notification", "wake", 0),
    ];
    sort_messages_by_turn_items(&mut messages, &items);
    let order: Vec<&str> = messages.iter().filter_map(|m| m["id"].as_str()).collect();
    assert_eq!(order, ["u1", "a1", "u2", "a2", "wake"]);
}

/// T3's `getAgentReplayStats`: the first 129 events after the cursor, in sequence order,
/// and their payload JSON bytes; later events are never read.
/// The rowless-event list names exactly the event types that write a row.
#[test]
fn row_event_types_match_collection_of() {
    let listed: Vec<&str> = ROW_EVENT_TYPES
        .split(',')
        .map(|t| t.trim().trim_matches('\''))
        .collect();
    for event_type in &listed {
        assert!(
            collection_of(event_type).is_some(),
            "{event_type} writes a row"
        );
    }
    let all = include_str!("schema.rs");
    let arms = all
        .split("fn collection_of")
        .nth(1)
        .and_then(|rest| rest.split("_ => return None").next())
        .unwrap_or_default();
    let mapped = arms.matches("\" =>").count() + arms.matches("\" |").count();
    assert_eq!(listed.len(), mapped, "every mapped type is listed");
}

/// The changes read stays on indexes: changed rows by thread and sequence, rowless events
/// through their partial index.
#[test]
fn the_changes_read_uses_its_indexes() {
    let dir = std::env::temp_dir().join(format!("conn-engine-{}-changes-plan", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let store = Store::open(&dir.join("engine.sqlite")).unwrap();
    let plan = store
        .query_plan(CHANGED_SEQS_SQL, rusqlite::params!["t", 0, 10])
        .join("\n");
    assert!(plan.contains("rowless_events_by_thread"), "{plan}");
    assert!(plan.contains("entities_by_seq"), "{plan}");
    let plan = store
        .query_plan(NEED_RESET_SQL, rusqlite::params!["t", 0])
        .join("\n");
    assert!(
        plan.contains("COVERING INDEX entities_by_seq"),
        "runs picked without reading bodies: {plan}"
    );
    assert!(plan.contains("rowless_events_by_thread"), "{plan}");
}

#[test]
fn replay_stats_read_at_most_129_events() {
    let dir = std::env::temp_dir().join(format!("conn-engine-{}-replay-stats", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let store = Store::open(&dir.join("engine.sqlite")).unwrap();
    let payload = json!({"n": "x".repeat(10)}).to_string();
    for seq in 1..=300_i64 {
        // Events past the bound are larger, so reading them would change the sum.
        let payload = if seq > 129 {
            json!({"n": "y".repeat(1000)}).to_string()
        } else {
            payload.clone()
        };
        store
                .conn
                .execute(
                    "INSERT INTO events (seq, thread_id, type, event) VALUES (?1, 't1', 'thread.visited', ?2)",
                    params![seq, format!(r#"{{"type":"thread.visited","payload":{payload}}}"#)],
                )
                .unwrap();
    }
    let stats = store.thread_replay_stats("t1", 0, 129).unwrap();
    assert_eq!(
        stats,
        ReplayStats {
            events: 129,
            payload_bytes: 129 * payload.len() as u64,
            has_create: false,
        }
    );
    let _ = std::fs::remove_dir_all(&dir);
}

/// Shell streams wake only for commits that write a shell change; every commit still
/// publishes its sequence.
#[test]
fn only_a_shell_change_wakes_shell_streams() {
    let dir = std::env::temp_dir().join(format!("conn-engine-{}-shell-wake", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let mut store = Store::open(&dir.join("engine.sqlite")).unwrap();
    let mut shell = store.shell_published.subscribe();
    let mut any = store.published.subscribe();
    // An event of a thread with no row changes no shell row.
    let mut tx = store.tx().unwrap();
    tx.append(Draft::new(
        "ghost",
        "message.updated",
        json!({"id": "m1", "role": "assistant", "text": "x", "streaming": true}),
    ))
    .unwrap();
    tx.commit(None).unwrap();
    assert!(any.has_changed().unwrap());
    assert!(!shell.has_changed().unwrap(), "no shell change, no wake");
    any.mark_unchanged();
    let mut tx = store.tx().unwrap();
    let created = tx
        .append(Draft::new(
            "t1",
            "thread.created",
            json!({"id": "t1", "projectId": "p", "title": "T"}),
        ))
        .unwrap();
    tx.commit(None).unwrap();
    assert!(any.has_changed().unwrap());
    assert!(
        shell.has_changed().unwrap(),
        "a new thread row wakes shells"
    );
    assert_eq!(*shell.borrow_and_update(), created);
    let _ = std::fs::remove_dir_all(&dir);
}

/// A changes resume resets for a run rolled back after its cursor, or a thread created
/// again after it; not for older ones, other runs, or another thread's.
#[test]
fn a_changes_resume_resets_only_for_later_rollbacks_and_creates() {
    let dir =
        std::env::temp_dir().join(format!("conn-engine-{}-changes-reset", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let store = Store::open(&dir.join("engine.sqlite")).unwrap();
    store
        .conn
        .execute_batch(
            r#"INSERT INTO entities (thread_id, kind, id, first_seq, seq, body) VALUES
                     ('t1', 'runs', 'r1', 1, 10, '{"status":"rolled_back"}'),
                     ('t1', 'runs', 'r2', 2, 20, '{"status":"completed"}'),
                     ('t1', 'turnItems', 'i1', 3, 30, '{"status":"rolled_back"}'),
                     ('t2', 'runs', 'r3', 4, 40, '{"status":"rolled_back"}');
                   INSERT INTO events (seq, thread_id, type, event) VALUES
                     (1, 't1', 'thread.created', '{}'),
                     (50, 't3', 'thread.created', '{}'),
                     (60, 't3', 'thread.created', '{}');"#,
        )
        .unwrap();
    let reset = |thread: &str, after| store.thread_changes_need_reset(thread, after).unwrap();
    assert!(reset("t1", 9), "r1 rolled back after the cursor");
    assert!(!reset("t1", 10), "r1 rolled back at the cursor");
    assert!(
        !reset("t1", 20),
        "a completed run and a non-run row do not reset"
    );
    assert!(reset("t2", 39));
    assert!(!reset("t2", 40));
    assert!(reset("t3", 50), "created again after the cursor");
    assert!(!reset("t3", 60));
    let _ = std::fs::remove_dir_all(&dir);
}

/// Changes that fit come back as the changes page reads them; one row or byte past either
/// budget gives none.
#[test]
fn changes_that_fit_are_the_changes_page() {
    let dir = std::env::temp_dir().join(format!("conn-engine-{}-changes-fit", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let store = Store::open(&dir.join("engine.sqlite")).unwrap();
    let event = |seq: i64, kind: &str| {
        let text = format!(r#"{{"type":"{kind}","n":{seq}}}"#);
        store
            .conn
            .execute(
                "INSERT INTO events (seq, thread_id, type, event) VALUES (?1, 't1', ?2, ?3)",
                params![seq, kind, text],
            )
            .unwrap();
        text.len() as u64
    };
    // A row written twice is one change, at its last write; the rest are rowless.
    event(1, "turn-item.updated");
    let mut bytes = event(2, "turn-item.updated");
    store
        .conn
        .execute(
            "INSERT INTO entities (thread_id, kind, id, first_seq, seq, body)
                 VALUES ('t1', 'turnItems', 'i1', 1, 2, '{}')",
            [],
        )
        .unwrap();
    for seq in 3..=256 {
        bytes += event(seq, "thread.visited");
    }
    let page = store.thread_changes_after("t1", 0, 256).unwrap();
    assert_eq!(page.len(), 255);
    let fit = |max_items, max_bytes| {
        store
            .thread_changes_if_fit("t1", 0, max_items, max_bytes)
            .unwrap()
    };
    assert_eq!(fit(256, bytes), Some(page.clone()));
    assert_eq!(fit(255, bytes), Some(page));
    assert_eq!(fit(254, bytes), None, "one row past the budget");
    assert_eq!(fit(256, bytes - 1), None, "one byte past the budget");
    let _ = std::fs::remove_dir_all(&dir);
}

/// A row the engine cannot read fails the read; it never turns into `null` or vanishes.
#[test]
fn a_broken_stored_row_is_an_error() {
    let dir = std::env::temp_dir().join(format!("conn-engine-{}-broken-row", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let mut store = Store::open(&dir.join("engine.sqlite")).unwrap();
    store
        .conn
        .execute_batch(
            "INSERT INTO threads (id, project_id, activity_at, thread, shell)
                 VALUES ('t1', 'p', '', '{not json', '{\"id\":\"t1\"}');
                 INSERT INTO entities (thread_id, kind, id, first_seq, seq, body)
                 VALUES ('t1', 'runs', 'r1', 1, 1, '{\"id\":\"r1\"}'),
                        ('t1', 'runs', 'r2', 2, 2, 'broken');",
        )
        .unwrap();
    let tx = store.tx().unwrap();
    assert!(tx.thread("t1").is_err());
    assert!(
        tx.entities("t1", "runs").is_err(),
        "one bad row fails the list"
    );
    assert!(tx.entity("t1", "runs", "r2").is_err());
    assert_eq!(tx.entity("t1", "runs", "r1").unwrap().unwrap()["id"], "r1");
    tx.rollback();
    assert!(store.query_json("SELECT body FROM entities", []).is_err());
    let _ = std::fs::remove_dir_all(&dir);
}

/// A receipt is reserved, never replaced: a commit whose id another command already holds
/// fails and leaves that receipt as it was (T3's `insertIfAbsent`).
#[test]
fn a_receipt_is_never_replaced() {
    let dir = std::env::temp_dir().join(format!("conn-engine-{}-receipt-kept", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let mut store = Store::open(&dir.join("engine.sqlite")).unwrap();
    let thread = ReceiptKey {
        command_id: "x",
        command_type: "thread.archive",
        owner: ReceiptOwner::Thread("t1"),
    };
    store
        .record_refusal(&thread, "Thread t1 does not exist.")
        .unwrap();
    let project = ReceiptKey {
        command_id: "x",
        command_type: "project.create",
        owner: ReceiptOwner::Project("project:p1"),
    };
    let tx = store.tx().unwrap();
    assert!(tx.commit(Some(&project)).is_err(), "the id is taken");
    let kept = store.outcome("x").unwrap().unwrap();
    assert_eq!(kept.owner, Some(StoredOwner::Thread("t1".into())));
    assert_eq!(kept.refusal.as_deref(), Some("Thread t1 does not exist."));
    let _ = std::fs::remove_dir_all(&dir);
}

/// Opening reads the receipts' high-water mark through an index, not a scan.
#[test]
fn the_receipt_high_water_reads_an_index() {
    let dir =
        std::env::temp_dir().join(format!("conn-engine-{}-receipt-index", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let store = Store::open(&dir.join("engine.sqlite")).unwrap();
    let plan = store.query_plan("SELECT MAX(sequence) FROM receipts", []);
    assert!(
        plan.iter()
            .any(|step| step.contains("USING COVERING INDEX")),
        "{plan:?}"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

/// T3's `ProjectionStore.ts`: a thread event's payload sets the thread's `updatedAt`; every
/// other event sets it to the event's `occurredAt`, in the row and in the stored thread.
#[test]
fn each_event_type_sets_the_thread_updated_at_as_t3() {
    let dir = std::env::temp_dir().join(format!("conn-engine-{}-updated-at", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let mut store = Store::open(&dir.join("engine.sqlite")).unwrap();
    let (old, decided) = ("2000-01-01T00:00:00.000Z", "2001-02-03T04:05:06.007Z");
    let thread = |id: &str, updated_at: &str| json!({"id": id, "projectId": "p", "title": "T", "updatedAt": updated_at});
    for (n, event_type) in conn_contract::DOMAIN_EVENT_TYPES.into_iter().enumerate() {
        let id = format!("t{n}");
        let mut tx = store.tx().unwrap();
        tx.append(Draft::new(&id, "thread.created", thread(&id, old)))
            .unwrap();
        tx.commit(None).unwrap();
        let mut tx = store.tx().unwrap();
        let now = tx.now().to_owned();
        let from_payload = conn_contract::PAYLOAD_UPDATED_AT_EVENTS.contains(&event_type);
        // A visit carries only the read mark; applied, the thread keeps its `updatedAt`.
        let visit = event_type == "thread.visit-recorded";
        let payload = if visit {
            json!({"lastVisitedAt": decided})
        } else if event_type.starts_with("thread.") {
            thread(&id, decided)
        } else {
            json!({"id": format!("e{n}"), "threadId": id, "text": "", "status": "done"})
        };
        tx.append(Draft::new(&id, event_type, payload)).unwrap();
        tx.commit(None).unwrap();
        let (activity_at, stored): (String, String) = store
            .conn
            .query_row(
                "SELECT activity_at, thread FROM threads WHERE id = ?1",
                [&id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        let expected = match (visit, from_payload) {
            (true, _) => old,
            (false, true) => decided,
            (false, false) => now.as_str(),
        };
        assert_eq!(activity_at, expected, "{event_type}: the row");
        assert_eq!(
            parse(stored).unwrap()["updatedAt"],
            expected,
            "{event_type}: the stored thread"
        );
    }
    let _ = std::fs::remove_dir_all(&dir);
}

/// A commit that fails gives back the sequences its write took, as a rollback does, so the
/// next write does not leave a gap.
#[test]
fn a_failed_commit_gives_its_sequences_back() {
    let dir =
        std::env::temp_dir().join(format!("conn-engine-{}-failed-commit", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let mut store = Store::open(&dir.join("engine.sqlite")).unwrap();
    let before = store.high_water();
    store
        .conn
        .execute_batch(
            "CREATE TRIGGER fail_receipts BEFORE INSERT ON receipts
                 BEGIN SELECT RAISE(ABORT, 'test: no receipts'); END;",
        )
        .unwrap();
    let mut tx = store.tx().unwrap();
    tx.append(Draft::new("t1", "thread.activity-updated", json!({})))
        .unwrap();
    tx.append(Draft::new("t1", "thread.activity-updated", json!({})))
        .unwrap();
    assert!(
        tx.commit(Some(&ReceiptKey {
            command_id: "c1",
            command_type: "test",
            owner: ReceiptOwner::Thread("t1"),
        }))
        .is_err(),
        "the trigger fails it"
    );
    assert_eq!(
        store.high_water(),
        before,
        "the failed write took no sequence"
    );

    store
        .conn
        .execute_batch("DROP TRIGGER fail_receipts")
        .unwrap();
    let mut tx = store.tx().unwrap();
    let seq = tx
        .append(Draft::new("t1", "thread.activity-updated", json!({})))
        .unwrap();
    assert_eq!(seq, before + 1, "the next write continues without a gap");
    let key = ReceiptKey {
        command_id: "c2",
        command_type: "test",
        owner: ReceiptOwner::Thread("t1"),
    };
    assert_eq!(tx.commit(Some(&key)).unwrap(), before + 1);
    assert_eq!(store.high_water(), before + 1);
    let _ = std::fs::remove_dir_all(&dir);
}

/// In-thread find takes the client's `offset` from the current match. Any `i64` lands on a
/// match: it never overflows (a panic in debug builds, a wrong index in release).
#[test]
fn an_extreme_find_offset_still_lands_on_a_match() {
    let dir = std::env::temp_dir().join(format!("conn-engine-{}-find-offset", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let store = Store::open(&dir.join("engine.sqlite")).unwrap();
    store
            .conn
            .execute_batch(
                r#"INSERT INTO threads (id, project_id, activity_at, thread) VALUES
                 ('t1', 'p1', '2026-01-01T00:00:00.000Z', '{"id":"t1","title":"Fox"}');
                 INSERT INTO entities (thread_id, kind, id, first_seq, seq, ordinal, body) VALUES
                 ('t1', 'turnItems', 'i1', 1, 1, 1,
                  '{"type":"user_message","status":"completed","text":"one fox, two fox","messageId":"m1","runId":"r1"}'),
                 ('t1', 'turnItems', 'i2', 2, 2, 2,
                  '{"type":"assistant_message","status":"completed","text":"three fox","messageId":"m2","runId":"r1"}');"#,
            )
            .unwrap();
    let find = |start: &str, offset: i64| {
        let found = store
            .search_thread(&json!({
                "threadId": "t1",
                "query": "fox",
                "start": {"entryId": start, "occurrence": 0},
                "offset": offset,
            }))
            .unwrap();
        assert_eq!(found["totalMatches"], 3, "{found}");
        found["activeIndex"].as_u64().unwrap()
    };
    assert_eq!(find("m1", 1), 1);
    assert_eq!(
        find("m1", -1),
        2,
        "back from the first match wraps to the last"
    );
    // From match 2 (the start of m2): i64::MAX is 1 more than a multiple of 3.
    assert_eq!(find("m2", 1), 0);
    assert_eq!(find("m2", i64::MAX), 0);
    // i64::MIN is 1 more than a multiple of 3 as well.
    assert_eq!(find("m1", i64::MIN), 1);
    assert_eq!(find("m2", i64::MIN), 0);
    let _ = std::fs::remove_dir_all(&dir);
}

/// A store written by the engine before buffered delivery (version 2: streaming rows
/// deleted at the turn end, so its log has gaps, and no position table) opens, loses the
/// deletion index, and goes on writing.
#[test]
fn a_store_from_before_buffered_delivery_opens_and_goes_on() {
    let dir = std::env::temp_dir().join(format!(
        "conn-engine-{}-buffered-delivery-migration",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("engine.sqlite");
    {
        let mut store = Store::open(&path).unwrap();
        let mut tx = store.tx().unwrap();
        for n in 0..3 {
            let streaming = n == 1;
            tx.append(Draft::new(
                "t1",
                "message.updated",
                json!({"id": "m1", "role": "assistant", "text": "x", "streaming": streaming}),
            ))
            .unwrap();
        }
        tx.commit(None).unwrap();
        store
                .conn
                .execute_batch(
                    "DELETE FROM events WHERE thread_id = 't1' AND streaming = 1;
                     DROP TABLE turn_item_positions;
                     CREATE INDEX IF NOT EXISTS events_streaming ON events(thread_id) WHERE streaming = 1;
                     ALTER TABLE receipts DROP COLUMN owner_kind;
                     ALTER TABLE receipts DROP COLUMN owner_id;
                     ALTER TABLE receipts DROP COLUMN error;
                     PRAGMA user_version = 2;",
                )
                .unwrap();
    }
    let mut store = Store::open(&path).unwrap();
    let version: i64 = store
        .conn
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .unwrap();
    assert_eq!(version, 5);
    let index: i64 = store
        .conn
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE name = 'events_streaming'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(index, 0);
    let seqs: Vec<i64> = store
        .conn
        .prepare("SELECT seq FROM events ORDER BY seq")
        .unwrap()
        .query_map([], |row| row.get(0))
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap();
    assert_eq!(seqs.len(), 2, "the old gap stays: {seqs:?}");
    let mut tx = store.tx().unwrap();
    tx.reserve_turn_item_position("t1", "held").unwrap();
    let seq = tx
        .append(Draft::new("t1", "thread.activity-updated", json!({})))
        .unwrap();
    tx.commit(None).unwrap();
    assert!(seq as i64 > *seqs.last().unwrap());
    let _ = std::fs::remove_dir_all(&dir);
}

/// A held item keeps the place it took when its text was first held: an item that began
/// after it, and was written first, still comes after it (T3's `TurnItemPositionStore`).
#[test]
fn a_held_turn_item_keeps_its_reserved_position() {
    let dir = std::env::temp_dir().join(format!(
        "conn-engine-{}-turn-item-positions",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let mut store = Store::open(&dir.join("engine.sqlite")).unwrap();
    let mut tx = store.tx().unwrap();
    let item = |id: &str| {
        Draft::new(
            "t1",
            "turn-item.updated",
            json!({"id": id, "type": "assistant_message", "text": "", "ordinal": 0}),
        )
    };
    tx.append(item("first")).unwrap();
    tx.reserve_turn_item_position("t1", "held").unwrap();
    tx.reserve_turn_item_position("t1", "held").unwrap();
    tx.append(item("tool")).unwrap();
    tx.append(item("held")).unwrap();
    tx.reserve_turn_item_position("t1", "first").unwrap();
    let ordinal = |tx: &Tx<'_>, id: &str| {
        tx.entity("t1", "turnItems", id).unwrap().unwrap()["ordinal"]
            .as_i64()
            .unwrap()
    };
    assert_eq!(ordinal(&tx, "first"), 1);
    assert_eq!(ordinal(&tx, "held"), 2);
    assert_eq!(ordinal(&tx, "tool"), 3);
    tx.reserve_turn_item_position("t1", "never-written")
        .unwrap();
    tx.release_turn_item_positions("t1").unwrap();
    tx.append(item("next")).unwrap();
    assert_eq!(ordinal(&tx, "next"), 4);
    tx.commit(None).unwrap();
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn a_released_session_cannot_replace_the_current_conversation_on_the_same_instance() {
    let mut store = Store::open(Path::new(":memory:")).unwrap();
    let mut tx = store.tx().unwrap();
    tx.append(Draft::new("t", "thread.created", json!({
            "id":"t", "projectId":"p", "providerInstanceId":"claude", "activeProviderThreadId":"current"
        }))).unwrap();
    tx.append(Draft::new(
        "t",
        "provider-session.updated",
        json!({
            "id":"closed-session", "providerInstanceId":"claude", "status":"stopped"
        }),
    ))
    .unwrap();
    tx.append(Draft::new(
        "t",
        "provider-thread.updated",
        json!({
            "id":"retired", "appThreadId":"t", "providerInstanceId":"claude",
            "providerSessionId":"closed-session", "status":"idle", "pendingBackgroundTasks":[]
        }),
    ))
    .unwrap();
    assert_eq!(
        tx.thread("t").unwrap().unwrap()["activeProviderThreadId"],
        "current"
    );
    assert_eq!(
        tx.entity("t", "providerThreads", "retired")
            .unwrap()
            .unwrap()["pendingBackgroundTasks"],
        json!([])
    );
    tx.commit(None).unwrap();
    assert_eq!(
        store.stored_shell("t").unwrap().unwrap()["activeProviderThreadId"],
        "current"
    );
}

#[test]
fn native_child_provider_activation_survives_queueing_and_repairs_legacy_projections() {
    let mut store = Store::open(Path::new(":memory:")).unwrap();
    {
        let mut tx = store.tx().unwrap();
        tx.append(Draft::new(
            "parent",
            "thread.created",
            json!({"id":"parent","projectId":"p"}),
        ))
        .unwrap();
        for child in ["child", "switched", "ambiguous"] {
            let thread = json!({"id":child,"projectId":"p","lineage":{"parentThreadId":"parent","relationshipToParent":"subagent"}});
            tx.append(Draft::new(child, "thread.created", thread.clone()))
                .unwrap();
            tx.append(Draft::new("parent","subagent.updated",json!({"id":child,"childThreadId":child,"providerThreadId":"native","origin":"provider_native"}))).unwrap();
            tx.append(Draft::new(child,"provider-thread.updated",json!({"id":"native","appThreadId":child,"status":"idle","nativeThreadRef":{"nativeId":"session"}}))).unwrap();
            tx.append(Draft::new(child,"provider-thread.updated",json!({"id":"queued","appThreadId":child,"status":"not_loaded","firstRunOrdinal":null,"providerSessionId":null,"nativeThreadRef":null}))).unwrap();
            tx.append(Draft::new(
                child,
                "provider-thread.updated",
                json!({"id":"unowned","appThreadId":null,"status":"idle"}),
            ))
            .unwrap();
            assert_eq!(
                tx.thread(child).unwrap().unwrap()["activeProviderThreadId"],
                "native"
            );
            if child == "ambiguous" {
                tx.append(Draft::new(child, "provider-thread.updated", json!({"id":"other","appThreadId":child,"status":"idle","nativeThreadRef":{"nativeId":"other-session"}}))).unwrap();
            }
            if child == "switched" {
                tx.append(Draft::new(child, "thread.provider-switched", thread))
                    .unwrap();
            }
        }
        tx.commit(None).unwrap();
    }
    store
        .conn
        .execute_batch(
            "DELETE FROM meta WHERE key='native_child_active_provider_v1';
             UPDATE threads SET thread=json_set(thread,'$.activeProviderThreadId',NULL),
                 shell=json_set(shell,'$.activeProviderThreadId',NULL);",
        )
        .unwrap();
    let before = store.high_water();
    let _lease = store.take_ownership(None).unwrap();
    let updates = store.stored_events_after(before, 5).unwrap();
    assert_eq!(updates.len(), 1);
    assert_eq!(updates[0]["event"]["type"], "thread.metadata-updated");
    assert_eq!(
        updates[0]["event"]["payload"]["activeProviderThreadId"],
        "native"
    );
    for (child, expected) in [
        ("child", json!("native")),
        ("switched", Value::Null),
        ("ambiguous", Value::Null),
    ] {
        assert_eq!(
            store.thread_projection(child).unwrap().unwrap()["thread"]["activeProviderThreadId"],
            expected
        );
        assert_eq!(
            store.stored_shell(child).unwrap().unwrap()["activeProviderThreadId"],
            expected
        );
    }
    let boundary = store.high_water();
    store.restore_native_child_threads().unwrap();
    assert_eq!(store.high_water(), boundary);
}

#[test]
fn migration_backfills_subagent_count_on_stored_shells() {
    let dir = std::env::temp_dir().join(format!(
        "conn-engine-{}-migrate-subagent-count",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("engine.sqlite");
    {
        let mut store = Store::open(&path).unwrap();
        let mut tx = store.tx().unwrap();
        tx.append(Draft::new(
            "parent",
            "thread.created",
            json!({"projectId": "p1", "title": "Parent"}),
        ))
        .unwrap();
        tx.append(Draft::new(
            "solo",
            "thread.created",
            json!({"projectId": "p1", "title": "Solo"}),
        ))
        .unwrap();
        for id in ["sa-1", "sa-2"] {
            tx.append(Draft::new(
                "parent",
                "subagent.updated",
                json!({"id": id, "status": "completed"}),
            ))
            .unwrap();
        }
        tx.commit(None).unwrap();
        // Simulate a v3 database written before `subagentCount` existed on stored shells.
        store
                .conn
                .execute_batch(
                    "UPDATE threads SET shell = json_remove(shell, '$.subagentCount') WHERE id = 'parent';
                     ALTER TABLE receipts DROP COLUMN owner_kind;
                     ALTER TABLE receipts DROP COLUMN owner_id;
                     ALTER TABLE receipts DROP COLUMN error;
                     PRAGMA user_version = 3;",
                )
                .unwrap();
    }
    let store = Store::open(&path).unwrap();
    let version: i64 = store
        .conn
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .unwrap();
    assert_eq!(version, 5);
    let shell = store.shell_snapshot().unwrap();
    let threads = shell["threads"].as_array().unwrap();
    let parent = threads.iter().find(|t| t["id"] == "parent").unwrap();
    let solo = threads.iter().find(|t| t["id"] == "solo").unwrap();
    assert_eq!(parent["subagentCount"], json!(2));
    assert!(solo.get("subagentCount").is_none());
    let _ = std::fs::remove_dir_all(&dir);
}

/// A refold of a large index runs inside the engine's open, before the server listens, so
/// it tells the desktop with T3's migration lines (`databaseMigrationLog.ts`): started, a
/// progress line every 10,000 messages, finished. It folds from the message text and runs
/// once.
#[test]
fn a_refold_reports_its_start_progress_and_end_once() {
    let dir = std::env::temp_dir().join(format!(
        "conn-engine-{}-refold-progress",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let store = Store::open(&dir.join("engine.sqlite")).unwrap();
    store
        .conn
        .execute_batch(
            "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 10001)
                 INSERT INTO entities (thread_id, kind, id, first_seq, seq, ordinal, body)
                   SELECT 't1', 'messages', 'm' || i, i, i, NULL,
                          json_object('id', 'm' || i, 'text', 'École ' || i) FROM n;
                 INSERT INTO message_keys (thread_id, message_id)
                   SELECT thread_id, id FROM entities WHERE kind = 'messages';
                 INSERT INTO message_search (rowid, text) SELECT id, 'ecole' FROM message_keys;
                 UPDATE meta SET value = 2 WHERE key = 'message_search_folded';",
        )
        .unwrap();
    let mut events = vec![];
    refold_message_search_once(&store.conn, &mut |event| events.push(event)).unwrap();
    assert_eq!(
        events,
        [
            Refold::Started { messages: 10_001 },
            Refold::Progress {
                done: 10_000,
                messages: 10_001
            },
            Refold::Finished,
        ]
    );
    let text: String = store
        .conn
        .query_row(
            "SELECT text FROM message_search
                 WHERE rowid = (SELECT id FROM message_keys WHERE message_id = 'm10001')",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(text, "ecole 10001", "folded again from the message");
    let lines: Vec<String> = events.iter().map(|event| event.line()).collect();
    assert!(
        lines[0].starts_with("Running database migrations"),
        "{lines:?}"
    );
    assert!(lines[1].starts_with("Upgrading database"), "{lines:?}");
    assert!(
        lines[2].starts_with("Migrations ran successfully"),
        "{lines:?}"
    );

    events.clear();
    refold_message_search_once(&store.conn, &mut |event| events.push(event)).unwrap();
    assert_eq!(events, [], "the mark holds");
    drop(store);
    let _ = std::fs::remove_dir_all(&dir);
}

/// A refold reads its rows a byte budget at a time, so a store of large messages never
/// holds more than the budget: a row that would pass it starts the next batch, and a row
/// larger than the budget is folded alone.
#[test]
fn a_refold_batch_stays_within_its_byte_budget() {
    const MIB: usize = 1 << 20;
    // Message text in MiB per row; each index row adds its one-byte stale fold.
    const SIZES: [usize; 8] = [3, 2, 5, 1, 1, 1, 1, 1];
    let dir =
        std::env::temp_dir().join(format!("conn-engine-{}-refold-budget", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let store = Store::open(&dir.join("engine.sqlite")).unwrap();
    for (i, mib) in SIZES.iter().enumerate() {
        store
            .conn
            .execute(
                "INSERT INTO entities (thread_id, kind, id, first_seq, seq, ordinal, body)
                     VALUES ('t1', 'messages', ?1, ?2, ?2, NULL, json_object('id', ?1,
                       'text', replace(printf('%.*c', ?3, 'x'), 'x', 'É')))",
                params![format!("m{i}"), i as i64 + 1, (mib * MIB / 2) as i64],
            )
            .unwrap();
    }
    store
        .conn
        .execute_batch(
            "INSERT INTO message_keys (thread_id, message_id)
                   SELECT thread_id, id FROM entities WHERE kind = 'messages' ORDER BY seq;
                 INSERT INTO message_search (rowid, text) SELECT id, 'x' FROM message_keys;",
        )
        .unwrap();
    let mut batches: Vec<usize> = vec![];
    let mut read = 0;
    refold_message_search(&store.conn, &mut |done| {
        let rows = SIZES.get(read as usize..done as usize).unwrap_or_default();
        batches.push(rows.iter().map(|mib| mib * MIB + 1).sum());
        read = done;
    })
    .unwrap();
    assert_eq!(read, SIZES.len() as u64);
    assert_eq!(
        batches,
        [
            3 * MIB + 1,
            2 * MIB + 1,
            5 * MIB + 1,
            3 * MIB + 3,
            2 * MIB + 2
        ],
        "bytes per batch, budget {REFOLD_BATCH_BYTES}"
    );
    let plan = store.query_plan(REFOLD_ROWS_SQL, [0]);
    assert!(
        !plan.iter().any(|step| step.contains("TEMP B-TREE")),
        "{plan:?}"
    );
    let folded: String = store
        .conn
        .query_row(
            "SELECT text FROM message_search ORDER BY rowid LIMIT 1",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(folded, "e".repeat(SIZES[0] * MIB / 2));
    drop(store);
    let _ = std::fs::remove_dir_all(&dir);
}

/// Periodic maintenance prunes superseded `streaming = 1` events older than the replay
/// window (`STREAMING_EVENTS_KEEP`), while preserving:
/// - live `streaming = 1` events still referenced by `entities.seq`,
/// - recent `streaming = 1` events within the replay window, and
/// - all non-streaming (`streaming = 0`) events.
#[test]
fn prune_removes_superseded_old_streaming_events_and_keeps_live_and_recent_rows() {
    let dir = std::env::temp_dir().join(format!(
        "conn-engine-{}-prune-streaming",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let mut store = Store::open(&dir.join("engine.sqlite")).unwrap();

    // Check query plan uses the partial streaming index and entities_by_seq.
    let plan = store
        .query_plan(
            PRUNE_STREAMING_EVENTS_SQL,
            params![100_i64, STREAMING_PRUNE_BATCH],
        )
        .join("\n");
    assert!(plan.contains("events_streaming_by_seq"), "{plan}");
    assert!(plan.contains("entities_by_seq"), "{plan}");

    // Write a finalized message (2 superseded streaming rows + 1 final row) and a still-live
    // streaming message whose seq remains referenced by `entities.seq`.
    let (superseded_1, superseded_2, final_m1, live_m2) = {
        let mut tx = store.tx().unwrap();
        tx.append(Draft::new(
            "t1",
            "thread.created",
            json!({"id": "t1", "projectId": "p1", "title": "T"}),
        ))
        .unwrap();
        let s1 = tx
            .append(Draft::new(
                "t1",
                "message.updated",
                json!({"id": "m1", "role": "assistant", "text": "a", "streaming": true}),
            ))
            .unwrap();
        let s2 = tx
            .append(Draft::new(
                "t1",
                "message.updated",
                json!({"id": "m1", "role": "assistant", "text": "ab", "streaming": true}),
            ))
            .unwrap();
        let f1 = tx
            .append(Draft::new(
                "t1",
                "message.updated",
                json!({"id": "m1", "role": "assistant", "text": "abc", "streaming": false}),
            ))
            .unwrap();
        let l2 = tx
            .append(Draft::new(
                "t1",
                "message.updated",
                json!({"id": "m2", "role": "assistant", "text": "still", "streaming": true}),
            ))
            .unwrap();
        tx.commit(None).unwrap();
        (s1, s2, f1, l2)
    };

    // Advance sequence past STREAMING_EVENTS_KEEP and write a recent superseded streaming row
    // inside the replay window, crossing a PRUNE_EVERY boundary to trigger maintenance.
    let target_high = STREAMING_EVENTS_KEEP + PRUNE_EVERY;
    let mut recent_superseded = 0;
    let mut recent_final = 0;
    while store.high_water() < target_high {
        let at_recent = store.high_water() == target_high - 3;
        let mut tx = store.tx().unwrap();
        if at_recent {
            recent_superseded = tx
                .append(Draft::new(
                    "t1",
                    "message.updated",
                    json!({"id": "m3", "role": "assistant", "text": "r", "streaming": true}),
                ))
                .unwrap();
            recent_final = tx
                .append(Draft::new(
                    "t1",
                    "message.updated",
                    json!({"id": "m3", "role": "assistant", "text": "rf", "streaming": false}),
                ))
                .unwrap();
        } else {
            tx.append(Draft::new("t1", "thread.activity-updated", json!({})))
                .unwrap();
        }
        tx.commit(None).unwrap();
    }

    let has_seq = |seq: u64| -> bool {
        store
            .conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM events WHERE seq = ?1)",
                [seq as i64],
                |row| row.get(0),
            )
            .unwrap()
    };
    assert!(
        !has_seq(superseded_1),
        "old superseded streaming row pruned"
    );
    assert!(
        !has_seq(superseded_2),
        "old superseded streaming row pruned"
    );
    assert!(has_seq(final_m1), "old non-streaming final row preserved");
    assert!(
        has_seq(live_m2),
        "old streaming row still referenced by entities.seq preserved"
    );
    assert!(
        has_seq(recent_superseded),
        "recent superseded streaming row inside replay window preserved"
    );
    assert!(has_seq(recent_final), "recent final row preserved");

    drop(store);
    let _ = std::fs::remove_dir_all(&dir);
}

/// Writer uses 4 MiB cache_size (`-4096`), WAL reader pool connections use 2 MiB (`-2048`)
/// with `query_only = 1`, and readers can read concurrently while the writer holds an active
/// uncommitted transaction.
#[tokio::test(flavor = "current_thread")]
async fn wal_reader_pool_settings_and_concurrent_reads_during_write_tx() {
    let dir = std::env::temp_dir().join(format!(
        "conn-engine-{}-wal-reader-pool",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("engine.sqlite");
    let mut store = Store::open(&path).unwrap();
    let writer_cache: i64 = store
        .conn
        .query_row("PRAGMA cache_size", [], |row| row.get(0))
        .unwrap();
    assert_eq!(writer_cache, -4096, "writer cache_size is 4 MiB");

    let mut tx = store.tx().unwrap();
    tx.append(Draft::new(
        "t1",
        "thread.created",
        json!({"id": "t1", "projectId": "p1", "title": "Hello"}),
    ))
    .unwrap();
    tx.commit(None).unwrap();

    let pool = ReadPool::open(&path, store.imported_through(), store.clock.clone()).unwrap();
    let permit = pool.acquire_permit().await;
    let (reader_cache, query_only) = pool
        .run_with_permit(permit, |reader| {
            let cache: i64 = reader
                .raw()
                .query_row("PRAGMA cache_size", [], |row| row.get(0))
                .map_err(err)?;
            let qo: i64 = reader
                .raw()
                .query_row("PRAGMA query_only", [], |row| row.get(0))
                .map_err(err)?;
            Ok((cache, qo))
        })
        .unwrap();
    assert_eq!(reader_cache, -2048, "reader cache_size is 2 MiB");
    assert_eq!(query_only, 1, "reader is query_only");

    // Hold an open write transaction on the writer connection while reading from the pool.
    let mut write_tx = store.tx().unwrap();
    write_tx
        .append(Draft::new(
            "t2",
            "thread.created",
            json!({"id": "t2", "projectId": "p1", "title": "Uncommitted"}),
        ))
        .unwrap();
    let permit = pool.acquire_permit().await;
    let seen = pool
        .run_with_permit(permit, |reader| {
            Ok((reader.thread_exists("t1")?, reader.thread_exists("t2")?))
        })
        .unwrap();
    assert_eq!(
        seen,
        (true, false),
        "WAL reader reads committed snapshot without blocking on open writer tx"
    );
    write_tx.commit(None).unwrap();

    let permit = pool.acquire_permit().await;
    let seen_after = pool
        .run_with_permit(permit, |reader| reader.thread_exists("t2"))
        .unwrap();
    assert!(seen_after, "WAL reader sees committed write immediately");

    drop(pool);
    drop(store);
    let _ = std::fs::remove_dir_all(&dir);
}
