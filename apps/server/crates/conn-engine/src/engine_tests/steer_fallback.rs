use super::*;

use crate::commands::Effect;
use crate::engine::EffectSettlement;

async fn wait_for_requeued_run<T: serde::Serialize, E: serde::Serialize>(
    thread: &mut Subscription<T, E>,
    message_id: &str,
    previous_run_ids: &[&str],
) -> String {
    loop {
        let item = next(thread).await;
        let payload = &item["event"]["payload"];
        if item["event"]["type"] == "run.created"
            && payload["userMessageId"] == message_id
            && let Some(id) = payload["id"].as_str()
            && !previous_run_ids.contains(&id)
        {
            return id.to_owned();
        }
    }
}

fn outbox_rows(db: &TempDb, effect_type: &str) -> Vec<(i64, String, Option<String>, String)> {
    let conn = rusqlite::Connection::open(db.path()).unwrap();
    let mut stmt = conn
        .prepare(
            "SELECT id, status, last_error, payload FROM effect_outbox
             WHERE effect_type = ?1 ORDER BY id",
        )
        .unwrap();
    stmt.query_map([effect_type], |row| {
        Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
    })
    .unwrap()
    .map(Result::unwrap)
    .collect()
}

/// Direct steer declined -> re-queued -> promoted via Send now -> declined again -> still
/// re-queued (never silently dropped by receipt deduplication) -> queue drain delivers once.
#[tokio::test(flavor = "current_thread")]
async fn direct_steer_declined_then_promoted_and_declined_again_delivers_once() {
    let db = TempDb::new("steer-direct-then-promote-declined");
    let (engine, _) = open_with(&db, FakeProvider::new("claudeAgent").without_steering());
    dispatch(&engine, create("t1", "c1")).await;
    let mut thread = engine
        .subscribe_thread(from_json(json!({"threadId": "t1"})).unwrap())
        .await
        .unwrap();
    next(&mut thread).await;
    dispatch(&engine, message("t1", "c2", "hang")).await;
    until_provider_turn(&mut thread).await;

    dispatch(
        &engine,
        message_with(
            "t1",
            "c3",
            "steer twice",
            json!({"type": "steer_active", "targetRunId": "run:t1:1"}),
            None,
        ),
    )
    .await;
    let requeued_1 = wait_for_requeued_run(&mut thread, "message:c3", &[]).await;
    assert_eq!(requeued_1, "run:t1:2");

    let p = projection(&engine, "t1").await;
    let run_1 = run_for(&p, "message:c3");
    assert_eq!(run_1["id"], requeued_1);
    assert_eq!(run_1["status"], "queued");
    assert_eq!(run_1["steerFollowUpOfRunId"], "run:t1:1");
    assert_eq!(
        local_item_texts(&p),
        ["turn_start hang", "queued_turn steer twice"]
    );

    // Send now on the replacement queued run: provider declines again, so a fresh fallback
    // commandId must re-queue it rather than hitting the first decline's receipt.
    dispatch(
        &engine,
        json!({
            "type": "queued-message.promote-to-steer",
            "commandId": "promote-1",
            "threadId": "t1",
            "queuedRunId": requeued_1,
            "targetRunId": "run:t1:1",
        }),
    )
    .await;
    let requeued_2 = wait_for_requeued_run(&mut thread, "message:c3", &[&requeued_1]).await;
    assert_eq!(requeued_2, "run:t1:3");

    let p = projection(&engine, "t1").await;
    let runs: Vec<_> = p["runs"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| {
            (
                r["id"].clone(),
                r["status"].clone(),
                r["steerFollowUpOfRunId"].clone(),
            )
        })
        .collect();
    assert_eq!(
        runs,
        [
            (json!("run:t1:1"), json!("running"), Value::Null),
            (json!("run:t1:2"), json!("cancelled"), json!("run:t1:1")),
            (json!("run:t1:3"), json!("queued"), json!("run:t1:1")),
        ]
    );
    let item = p["turnItems"]
        .as_array()
        .unwrap()
        .iter()
        .find(|i| i["id"] == "turn-item:message:c3")
        .unwrap();
    assert_eq!(item["runId"], requeued_2);
    assert_eq!(item["inputIntent"], "queued_turn");

    // End the active run and verify the queued follow-up drains and delivers exactly once.
    dispatch(
        &engine,
        json!({"type": "run.interrupt", "commandId": "stop", "threadId": "t1", "runId": "run:t1:1"}),
    )
    .await;
    for _ in 0..2 {
        until_run_ends(&mut thread).await;
    }
    let p = projection(&engine, "t1").await;
    let echoes: Vec<_> = item_texts(&p)
        .into_iter()
        .filter(|t| t == "assistant_message echo: steer twice")
        .collect();
    assert_eq!(echoes, ["assistant_message echo: steer twice"]);
    assert_eq!(
        p["runs"]
            .as_array()
            .unwrap()
            .iter()
            .find(|r| r["id"] == requeued_2)
            .unwrap()["status"],
        "completed"
    );
}

/// Two consecutive Send-now promotions of a queued message both declined -> still re-queued ->
/// queue drain delivers exactly once.
#[tokio::test(flavor = "current_thread")]
async fn two_consecutive_declined_send_now_promotions_requeue_and_deliver_once() {
    let db = TempDb::new("steer-promote-twice-declined");
    let (engine, _) = open_with(&db, FakeProvider::new("claudeAgent").without_steering());
    dispatch(&engine, create("t1", "c1")).await;
    let mut thread = engine
        .subscribe_thread(from_json(json!({"threadId": "t1"})).unwrap())
        .await
        .unwrap();
    next(&mut thread).await;
    dispatch(&engine, message("t1", "c2", "hang")).await;
    until_provider_turn(&mut thread).await;

    dispatch(
        &engine,
        message_with(
            "t1",
            "c3",
            "promote twice",
            json!({"type": "queue_after_active"}),
            None,
        ),
    )
    .await;
    let original_queued = wait_for_requeued_run(&mut thread, "message:c3", &[]).await;
    assert_eq!(original_queued, "run:t1:2");

    // First Send-now promotion declines and re-queues as run:t1:3.
    dispatch(
        &engine,
        json!({
            "type": "queued-message.promote-to-steer",
            "commandId": "promote-1",
            "threadId": "t1",
            "queuedRunId": original_queued,
            "targetRunId": "run:t1:1",
        }),
    )
    .await;
    let requeued_1 = wait_for_requeued_run(&mut thread, "message:c3", &[&original_queued]).await;
    assert_eq!(requeued_1, "run:t1:3");

    // Second Send-now promotion declines and must re-queue as run:t1:4.
    dispatch(
        &engine,
        json!({
            "type": "queued-message.promote-to-steer",
            "commandId": "promote-2",
            "threadId": "t1",
            "queuedRunId": requeued_1,
            "targetRunId": "run:t1:1",
        }),
    )
    .await;
    let requeued_2 =
        wait_for_requeued_run(&mut thread, "message:c3", &[&original_queued, &requeued_1]).await;
    assert_eq!(requeued_2, "run:t1:4");

    let p = projection(&engine, "t1").await;
    let statuses: Vec<_> = p["runs"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| (r["id"].clone(), r["status"].clone()))
        .collect();
    assert_eq!(
        statuses,
        [
            (json!("run:t1:1"), json!("running")),
            (json!("run:t1:2"), json!("cancelled")),
            (json!("run:t1:3"), json!("cancelled")),
            (json!("run:t1:4"), json!("queued")),
        ]
    );
    let item = p["turnItems"]
        .as_array()
        .unwrap()
        .iter()
        .find(|i| i["id"] == "turn-item:message:c3")
        .unwrap();
    assert_eq!(item["runId"], requeued_2);
    assert_eq!(item["inputIntent"], "queued_turn");

    // Both promotions recorded their own commandId on the turn-item / effect rows.
    let steer_rows = outbox_rows(&db, "provider-turn.steer");
    assert_eq!(steer_rows.len(), 2);
    let effect_commands: Vec<Value> = steer_rows
        .iter()
        .map(|(_, _, _, payload)| {
            serde_json::from_str::<Value>(payload).unwrap()["commandId"].clone()
        })
        .collect();
    assert_eq!(effect_commands, [json!("promote-1"), json!("promote-2")]);

    dispatch(
        &engine,
        json!({"type": "run.interrupt", "commandId": "stop", "threadId": "t1", "runId": "run:t1:1"}),
    )
    .await;
    for _ in 0..2 {
        until_run_ends(&mut thread).await;
    }
    let p = projection(&engine, "t1").await;
    let echoes: Vec<_> = item_texts(&p)
        .into_iter()
        .filter(|t| t == "assistant_message echo: promote twice")
        .collect();
    assert_eq!(echoes, ["assistant_message echo: promote twice"]);
}

/// Consecutive declined steers stay in FIFO send order ahead of ordinary queued messages,
/// preserving compatibility with both persisted `steerFollowUpOfRunId` provenance and legacy
/// `command:steer-follow-up:{message}` receipts.
#[tokio::test(flavor = "current_thread")]
async fn declined_steers_keep_fifo_order_with_legacy_receipt_and_persisted_provenance() {
    let db = TempDb::new("steer-fifo-legacy-and-persisted");
    let (engine, _) = open_with(&db, FakeProvider::new("claudeAgent").without_steering());
    dispatch(&engine, create("t1", "c1")).await;
    let mut thread = engine
        .subscribe_thread(from_json(json!({"threadId": "t1"})).unwrap())
        .await
        .unwrap();
    next(&mut thread).await;
    dispatch(&engine, message("t1", "c2", "hang")).await;
    until_provider_turn(&mut thread).await;

    // Ordinary queued message lands first, before any declined steer.
    dispatch(
        &engine,
        message_with(
            "t1",
            "c3",
            "ordinary",
            json!({"type": "queue_after_active"}),
            None,
        ),
    )
    .await;

    // Seed a pre-existing declined steer as an older server build would have stored it:
    // committed under the legacy `command:steer-follow-up:{message}` receipt and WITHOUT
    // `steerFollowUpOfRunId` on the queued run JSON.
    let mut legacy = message_with(
        "t1",
        "legacy",
        "legacy steer",
        json!({"type": "queue_after_active"}),
        None,
    );
    legacy["commandId"] = json!("command:steer-follow-up:message:legacy");
    legacy["messageId"] = json!("message:legacy");
    legacy["steerFollowUpOfRunId"] = json!("run:t1:1");
    dispatch(&engine, legacy).await;
    engine
        .inner()
        .db(|store| {
            let mut tx = store.tx()?;
            let mut run = tx
                .entity("t1", "runs", "run:t1:3")?
                .expect("legacy declined steer run");
            run.as_object_mut().unwrap().remove("steerFollowUpOfRunId");
            tx.append(crate::store::Draft::new("t1", "run.updated", run).run(Some("run:t1:3")))?;
            tx.commit(None)
        })
        .await
        .unwrap();

    // Two new declined steers arrive using the new per-attempt fallback commandId and
    // persisted `steerFollowUpOfRunId`.
    for (id, text) in [("c4", "second steer"), ("c5", "third steer")] {
        dispatch(
            &engine,
            message_with(
                "t1",
                id,
                text,
                json!({"type": "steer_active", "targetRunId": "run:t1:1"}),
                None,
            ),
        )
        .await;
    }
    wait_for_requeued_run(&mut thread, "message:c5", &[]).await;

    let p = projection(&engine, "t1").await;
    let mut queued: Vec<_> = p["runs"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|r| r["status"] == "queued")
        .map(|r| {
            (
                r["queuePosition"].as_u64().unwrap(),
                r["userMessageId"].as_str().unwrap().to_owned(),
                r["steerFollowUpOfRunId"].clone(),
            )
        })
        .collect();
    queued.sort_by_key(|(pos, _, _)| *pos);
    assert_eq!(
        queued,
        [
            (1, "message:legacy".into(), Value::Null),
            (2, "message:c4".into(), json!("run:t1:1")),
            (3, "message:c5".into(), json!("run:t1:1")),
            (4, "message:c3".into(), Value::Null),
        ]
    );

    dispatch(
        &engine,
        json!({"type": "run.interrupt", "commandId": "stop", "threadId": "t1", "runId": "run:t1:1"}),
    )
    .await;
    for _ in 0..5 {
        until_run_ends(&mut thread).await;
    }
    let p = projection(&engine, "t1").await;
    let echoes: Vec<_> = item_texts(&p)
        .into_iter()
        .filter(|t| t.starts_with("assistant_message echo:"))
        .collect();
    assert_eq!(
        echoes,
        [
            "assistant_message echo: legacy steer",
            "assistant_message echo: second steer",
            "assistant_message echo: third steer",
            "assistant_message echo: ordinary",
        ]
    );
}

/// Replaying the exact same steer-fallback attempt remains idempotent (no duplicate queued runs),
/// both for a command-scoped attempt and for a legacy effect-id-scoped attempt.
#[tokio::test(flavor = "current_thread")]
async fn replaying_same_steer_fallback_attempt_is_idempotent() {
    let db = TempDb::new("steer-fallback-idempotent");
    let (engine, _) = open_with(&db, FakeProvider::new("claudeAgent").without_steering());
    let settled = crate::lock(&engine.inner().worker_hooks).settled.clone();
    dispatch(&engine, create("t1", "c1")).await;
    let mut thread = engine
        .subscribe_thread(from_json(json!({"threadId": "t1"})).unwrap())
        .await
        .unwrap();
    next(&mut thread).await;
    dispatch(&engine, message("t1", "c2", "hang")).await;
    until_provider_turn(&mut thread).await;

    dispatch(
        &engine,
        message_with(
            "t1",
            "c3",
            "once only",
            json!({"type": "steer_active", "targetRunId": "run:t1:1"}),
            None,
        ),
    )
    .await;
    wait_for_requeued_run(&mut thread, "message:c3", &[]).await;
    timeout(Duration::from_secs(5), async {
        loop {
            let notified = settled.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if outbox_statuses(&db, "provider-turn.steer") == ["succeeded"] {
                break;
            }
            notified.await;
        }
    })
    .await
    .expect("steer outbox row settled");

    let rows = outbox_rows(&db, "provider-turn.steer");
    assert_eq!(rows.len(), 1);
    let (effect_id, status, last_error, payload) = &rows[0];
    assert_eq!(status, "succeeded");
    assert!(last_error.is_none());
    let effect: Effect = serde_json::from_str(payload).unwrap();
    assert!(matches!(
        &effect,
        Effect::Steer {
            command_id: Some(cid),
            ..
        } if cid == "c3"
    ));

    // Replaying the exact same outbox effect row must be idempotent and add no duplicate run.
    let replay = engine.inner().clone().run_effect(*effect_id, effect).await;
    assert!(matches!(replay, EffectSettlement::Settle(Ok(()))));
    let p = projection(&engine, "t1").await;
    assert_eq!(
        run_statuses(&p),
        [
            ("run:t1:1".into(), "running".into()),
            ("run:t1:2".into(), "queued".into()),
        ]
    );

    // Legacy outbox rows without `commandId` key on `effect_id`: distinct effect_id creates
    // one run, and replaying that exact `effect_id` creates no duplicate.
    let legacy_effect = || Effect::Steer {
        thread_id: "t1".into(),
        run_id: "run:t1:1".into(),
        message_id: "message:c3".into(),
        command_id: None,
        model_selection: None,
    };
    let first = engine
        .inner()
        .clone()
        .run_effect(999, legacy_effect())
        .await;
    assert!(matches!(first, EffectSettlement::Settle(Ok(()))));
    let second = engine
        .inner()
        .clone()
        .run_effect(999, legacy_effect())
        .await;
    assert!(matches!(second, EffectSettlement::Settle(Ok(()))));
    let p = projection(&engine, "t1").await;
    assert_eq!(p["runs"].as_array().unwrap().len(), 3);
}

/// Store-read errors, missing steer messages, and fallback-dispatch failures propagate to
/// `EffectSettlement::Settle(Err(..))` and settle the outbox row as `failed` instead of silently
/// succeeding with neither delivery nor a queued run.
#[tokio::test(flavor = "current_thread")]
async fn steer_store_read_and_fallback_dispatch_failures_do_not_silently_succeed() {
    // 1. Store-read error propagates through the effect worker to a failed outbox row.
    let db = TempDb::new("steer-read-failure");
    let (engine, _) = open_with(&db, FakeProvider::new("claudeAgent").without_steering());
    let settled = crate::lock(&engine.inner().worker_hooks).settled.clone();
    dispatch(&engine, create("t1", "c1")).await;
    let mut thread = engine
        .subscribe_thread(from_json(json!({"threadId": "t1"})).unwrap())
        .await
        .unwrap();
    next(&mut thread).await;
    dispatch(&engine, message("t1", "c2", "hang")).await;
    until_provider_turn(&mut thread).await;

    crate::lock(&engine.inner().worker_hooks).steer_read_fault = true;
    dispatch(
        &engine,
        message_with(
            "t1",
            "c3",
            "read fault",
            json!({"type": "steer_active", "targetRunId": "run:t1:1"}),
            None,
        ),
    )
    .await;
    timeout(Duration::from_secs(5), async {
        loop {
            let notified = settled.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if outbox_statuses(&db, "provider-turn.steer") == ["failed"] {
                break;
            }
            notified.await;
        }
    })
    .await
    .expect("steer outbox row settled as failed after store read fault");

    let rows = outbox_rows(&db, "provider-turn.steer");
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].1, "failed");
    assert!(
        rows[0]
            .2
            .as_deref()
            .is_some_and(|e| e.contains("injected steer message read fault")),
        "expected read-fault error detail, got: {:?}",
        rows[0].2
    );

    // 2. Missing steer message settles as an error rather than succeeding silently.
    let missing = engine
        .inner()
        .clone()
        .run_effect(
            777,
            Effect::Steer {
                thread_id: "t1".into(),
                run_id: "run:t1:1".into(),
                message_id: "message:does-not-exist".into(),
                command_id: Some("missing-cmd".into()),
                model_selection: None,
            },
        )
        .await;
    assert!(
        matches!(&missing, EffectSettlement::Settle(Err(err)) if err.contains("does not exist")),
        "expected missing-message settlement error"
    );

    // 3. Fallback dispatch failure (e.g. thread deleted before fallback runs) settles the outbox
    // row as `failed` with the rejection reason.
    dispatch(
        &engine,
        json!({"type": "thread.delete", "commandId": "del-t1", "threadId": "t1"}),
    )
    .await;
    engine
        .inner()
        .db(|store| {
            let mut tx = store.tx()?;
            tx.enqueue(
                Some("steer-after-delete"),
                &[Effect::Steer {
                    thread_id: "t1".into(),
                    run_id: "run:t1:1".into(),
                    message_id: "message:c3".into(),
                    command_id: Some("steer-after-delete".into()),
                    model_selection: None,
                }],
            )?;
            tx.commit(None)
        })
        .await
        .unwrap();
    engine.inner().effects_wake.notify_one();

    timeout(Duration::from_secs(5), async {
        loop {
            let notified = settled.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if outbox_statuses(&db, "provider-turn.steer") == ["failed", "failed"] {
                break;
            }
            notified.await;
        }
    })
    .await
    .expect("fallback dispatch failure settled as failed");

    let rows = outbox_rows(&db, "provider-turn.steer");
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[1].1, "failed");
    assert!(
        rows[1]
            .2
            .as_deref()
            .is_some_and(|e| e.contains("could not queue a declined steer")),
        "expected fallback-dispatch error detail, got: {:?}",
        rows[1].2
    );
}
