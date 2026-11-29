//! Run lifecycle: which queued run starts next, and how a run ends.

use serde_json::{Value, json};

use crate::store::{Draft, StoreResult, Tx};

use super::message::{as_notice, queued_provider_thread};
use super::organize::is_delegated_completion;
use super::queue::{hold_queue, is_buffered_provider_notification, message_turn_item};
use super::stop::write_interrupt_result;
use super::{Effect, active_run, is_live, is_null, queued_runs_in_delivery_order};

/// Starts the next queued run when nothing is active (`startNextQueuedRun`). `only` picks one
/// queued run, as `queued-run.start` does. Returns the effect that starts it.
/// Whether the next queued run the queue would start runs on the failed run's provider.
/// Stale pull request wakes at the head of the queue are dropped first, as T3's
/// `startNextQueuedRun` drops them before it compares providers.
pub(crate) fn next_runs_on_failed_provider(
    tx: &mut Tx<'_>,
    thread_id: &str,
    failed_run_id: &str,
) -> StoreResult<bool> {
    let (Some(thread), Some(failed)) = (
        tx.thread(thread_id)?,
        tx.entity(thread_id, "runs", failed_run_id)?,
    ) else {
        return Ok(false);
    };
    let next = loop {
        let Some(next) = queued_runs_in_delivery_order(tx, thread_id)?
            .into_iter()
            .find(|run| run["queueHeld"] != true)
        else {
            return Ok(false);
        };
        let message = match next["userMessageId"].as_str() {
            Some(id) => tx.entity(thread_id, "messages", id)?,
            None => None,
        };
        // Only a pull request wake needs the thread's history.
        let stale = match message.filter(crate::pull_requests::is_watch_wake) {
            Some(message) => crate::pull_requests::stale_wake(
                &thread,
                &tx.entities(thread_id, "messages")?,
                &message,
            ),
            None => false,
        };
        if !stale {
            break next;
        }
        let id = next["id"].as_str().unwrap_or_default().to_owned();
        finish_run(tx, thread_id, &id, "cancelled", None)?;
    };
    Ok(
        effective_selection(tx, thread_id, &thread, &next)?["instanceId"]
            == failed["providerInstanceId"],
    )
}

/// `latestExecutedRun`: the run that ran last. Unfinished runs count as latest, then by end
/// time, then by ordinal; queued runs and runs cancelled before they started do not count.
pub(crate) fn latest_executed_run(tx: &Tx<'_>, thread_id: &str) -> StoreResult<Option<Value>> {
    let key = |run: &Value| {
        (
            run["completedAt"]
                .as_str()
                .map_or("\u{10FFFF}".to_owned(), str::to_owned),
            run["ordinal"].as_u64().unwrap_or(0),
        )
    };
    Ok(tx
        .entities(thread_id, "runs")?
        .into_iter()
        .filter(|run| {
            run["status"] != "queued"
                && !(run["status"] == "cancelled" && is_null(run, "startedAt"))
        })
        .max_by_key(key))
}

/// A run whose worktree setup failed or was stopped, on a thread with no checkout of its own:
/// work started now would run in the project checkout (`worktreeSetupPending`). Runs imported
/// from T3 carry `workspacePreparation`.
pub(super) fn failed_worktree_setup(run: &Value) -> bool {
    matches!(run["status"].as_str(), Some("failed" | "interrupted"))
        && run["workspacePreparation"]["type"] == "worktree"
}

/// `worktreeSetupPending`.
pub(crate) fn worktree_setup_pending(tx: &Tx<'_>, thread_id: &str) -> StoreResult<bool> {
    let Some(thread) = tx.thread(thread_id)? else {
        return Ok(false);
    };
    Ok(is_null(&thread, "worktreePath")
        && tx
            .entities(thread_id, "runs")?
            .iter()
            .any(failed_worktree_setup))
}

/// `usageLimitHoldsQueue`: the provider instance's last run failed on its usage limit, and
/// that is still the thread's last run, or (with `now`) its reset is still ahead.
pub(crate) fn usage_limit_holds(
    tx: &Tx<'_>,
    thread_id: &str,
    instance: &str,
    now: Option<&str>,
) -> StoreResult<bool> {
    let runs = tx.entities(thread_id, "runs")?;
    let key = |run: &&Value| {
        (
            run["completedAt"]
                .as_str()
                .map_or("\u{10FFFF}".to_owned(), str::to_owned),
            run["ordinal"].as_u64().unwrap_or(0),
        )
    };
    let Some(limited) = runs
        .iter()
        .filter(|run| {
            run["providerInstanceId"] == instance
                && run["status"] != "queued"
                && !(run["status"] == "cancelled" && is_null(run, "startedAt"))
        })
        .max_by_key(key)
        .filter(|run| run["status"] == "failed")
    else {
        return Ok(false);
    };
    let run_id = limited["id"].as_str().unwrap_or_default();
    let failure = tx
        .entities_where(thread_id, "turnItems", "runId", run_id)?
        .into_iter()
        .filter(|item| {
            item["type"] == "error"
                && item["status"] == "failed"
                && item["nodeId"] == limited["rootNodeId"]
        })
        .max_by(|a, b| {
            let at = |i: &Value| i["updatedAt"].as_str().unwrap_or_default().to_owned();
            at(a).cmp(&at(b))
        })
        .map(|item| item["failure"].clone());
    let Some(failure) = failure.filter(|f| f["class"] == "usage_limit") else {
        return Ok(false);
    };
    // A newer session error replaces the limit (`threadErrorSummary`).
    let session_error = tx
        .entities_where(
            thread_id,
            "providerSessions",
            "providerInstanceId",
            instance,
        )?
        .into_iter()
        .max_by_key(|s| s["updatedAt"].as_str().unwrap_or_default().to_owned())
        .map(|s| s["lastError"].clone())
        .filter(|e| !e.is_null());
    if session_error.is_some_and(|e| e != failure["message"]) {
        return Ok(false);
    }
    if latest_executed_run(tx, thread_id)?.is_some_and(|latest| latest["id"] == run_id) {
        return Ok(true);
    }
    Ok(match (now, failure["resetAt"].as_str()) {
        (Some(now), Some(reset)) => {
            match (
                crate::time::millis_from_iso(reset),
                crate::time::millis_from_iso(now),
            ) {
                (Some(reset), Some(now)) => reset > now,
                _ => false,
            }
        }
        _ => false,
    })
}

/// `queuedRunModelSelection`: a queued run whose message follows the thread's conversation
/// (a delegated result, a message that follows the selection, a monitor wake that is not
/// buffered provider output) runs on the thread's current selection; others on their own.
pub(crate) fn effective_selection(
    tx: &Tx<'_>,
    thread_id: &str,
    thread: &Value,
    run: &Value,
) -> StoreResult<Value> {
    let message = match run["userMessageId"].as_str() {
        Some(id) => tx.entity(thread_id, "messages", id)?,
        None => None,
    };
    let follows = message.is_some_and(|m| {
        is_delegated_completion(&m)
            || m["followsThreadSelection"] == true
            || (m["notification"]["source"]["kind"] == "monitor"
                && !is_buffered_provider_notification(&m))
    });
    Ok(if follows && thread["modelSelection"].is_object() {
        thread["modelSelection"].clone()
    } else {
        run["modelSelection"].clone()
    })
}

/// Starts the next queued run on its own, as after a run ends.
pub(crate) fn start_next_queued(
    tx: &mut Tx<'_>,
    thread_id: &str,
    only: Option<&str>,
) -> StoreResult<Option<Effect>> {
    start_next_queued_as(tx, thread_id, only, false)
}

/// `user_started`: the user asked for it (Send now, resume), so a usage limit's reset time
/// does not hold it, only a limit that is still the thread's last run.
pub(super) fn start_next_queued_as(
    tx: &mut Tx<'_>,
    thread_id: &str,
    only: Option<&str>,
    user_started: bool,
) -> StoreResult<Option<Effect>> {
    if active_run(tx, thread_id)?.is_some() {
        return Ok(None);
    }
    let Some(thread) = tx.thread(thread_id)? else {
        return Ok(None);
    };
    if !thread["archivedAt"].is_null() {
        return Ok(None);
    }
    let mut only = only;
    let mut run = loop {
        let next = queued_runs_in_delivery_order(tx, thread_id)?
            .into_iter()
            .find(|run| match only {
                Some(id) => run["id"] == id,
                None => run["queueHeld"] != true,
            });
        let Some(run) = next else {
            return Ok(None);
        };
        // A queued pull request wake whose watches all moved on is dropped, and one that
        // outlived some of them tells only the current ones (`startNextQueuedRun`).
        let message_id = run["userMessageId"].as_str().unwrap_or_default();
        let message = tx.entity(thread_id, "messages", message_id)?;
        let run_id = run["id"].as_str().unwrap_or_default().to_owned();
        // So is a question wake whose question or task moved on (`cancelStaleQuestionWakes`).
        if let Some(message) = &message
            && crate::families::stale_question_wake(tx, thread_id, message)?
        {
            finish_run(tx, thread_id, &run_id, "cancelled", None)?;
            if only.is_some() {
                return Ok(None);
            }
            continue;
        }
        let Some(message) = message.filter(|m| m["notification"]["source"]["kind"] == "monitor")
        else {
            break run;
        };
        let messages = tx.entities(thread_id, "messages")?;
        if crate::pull_requests::stale_wake(&thread, &messages, &message) {
            finish_run(tx, thread_id, &run_id, "cancelled", None)?;
            only = None;
            continue;
        }
        if let Some(mut current) = crate::pull_requests::current_wake(&thread, &messages, &message)
        {
            current["updatedAt"] = json!(tx.now());
            let mut write = Draft::new(thread_id, "message.updated", current).run(Some(&run_id));
            if let Some(root) = run["rootNodeId"].as_str() {
                write = write.node(Some(root));
            }
            tx.append(write)?;
        }
        break run;
    };
    // A limited provider would fail and use up every waiting message; the queue keeps its
    // order and waits (`usageLimitHoldsQueue`).
    let now = (!user_started).then(|| tx.now().to_owned());
    let selection = effective_selection(tx, thread_id, &thread, &run)?;
    let instance = selection["instanceId"]
        .as_str()
        .unwrap_or_default()
        .to_owned();
    if usage_limit_holds(tx, thread_id, &instance, now.as_deref())? {
        return Ok(None);
    }
    run["modelSelection"] = selection;
    run["providerInstanceId"] = json!(instance);
    // A provider turned off for the project holds the queue for the user instead of starting
    // it (`startNextQueuedRun`).
    if !tx.queue_enabled(thread["projectId"].as_str(), &instance) {
        hold_queue(tx, thread_id)?;
        return Ok(None);
    }
    // The thread moves to the run's selection as it starts, so a run queued behind it that
    // follows the thread takes the same one (`startNextQueuedRun`).
    if run["modelSelection"] != thread["modelSelection"] {
        let event = if run["providerInstanceId"] == thread["providerInstanceId"] {
            "thread.model-selection-updated"
        } else {
            "thread.provider-switched"
        };
        let mut moved = thread.clone();
        moved["providerInstanceId"] = run["providerInstanceId"].clone();
        moved["modelSelection"] = run["modelSelection"].clone();
        moved["updatedAt"] = json!(tx.now());
        tx.append(Draft::new(thread_id, event, moved).payload_instance())?;
    }
    let run_id = run["id"].as_str().unwrap_or_default().to_owned();
    let root = run["rootNodeId"].as_str().unwrap_or_default().to_owned();
    let now = tx.now().to_owned();
    let message_id = run["userMessageId"].as_str().unwrap_or_default().to_owned();
    let draft = |event_type, payload| {
        Draft::new(thread_id, event_type, payload)
            .run(Some(&run_id))
            .node(Some(&root))
    };
    let message = tx.entity(thread_id, "messages", &message_id)?;
    // A run queued for another instance than the last run carries the history there.
    let switch = if run["freshContext"] == true {
        None
    } else {
        crate::provider_handoff::prepare(
            tx,
            &thread,
            &crate::provider_handoff::Place {
                thread_id,
                run_id: &run_id,
                root_node_id: &root,
                ordinal: run["ordinal"].as_u64().unwrap_or(0),
                model_selection: &run["modelSelection"],
                created_by: message.as_ref().map_or(&Value::Null, |m| &m["createdBy"]),
                requires_full: false,
                queued: true,
                now: &now,
            },
        )?
    };
    let provider_thread_id = match &switch {
        Some(switch) => switch.provider_thread_id.clone(),
        None => queued_provider_thread(&run, &thread),
    };
    if let Some(switch) = &switch {
        switch.append_records(tx, thread_id, &run_id, None)?;
        tx.append(draft("turn-item.updated", switch.turn_item.clone()))?;
        run["contextHandoffId"] = switch.handoff["id"].clone();
    }
    if let Some(message) = message {
        let item_id = format!("turn-item:{message_id}");
        let mut item =
            message_turn_item(tx, thread_id, &message_id, &run_id)?.unwrap_or_else(|| {
                json!({
                    "id": item_id,
                    "threadId": thread_id,
                    "providerTurnId": null,
                    "nativeItemRef": null,
                    "parentItemId": null,
                    "ordinal": 0,
                    "title": null,
                    "startedAt": now,
                    "createdBy": message["createdBy"],
                    "creationSource": message["creationSource"],
                    "type": "user_message",
                    "messageId": message_id,
                    "text": message["text"],
                    "attachments": message["attachments"],
                })
            });
        if message["context"].is_object() {
            item["context"] = message["context"].clone();
        }
        if let Some(task) = message["scheduledTaskId"].as_str() {
            item["scheduledTaskId"] = json!(task);
        }
        // Clients name the sender from the turn item (`session-logic.ts`).
        if let Some(sender) = message["senderThreadId"].as_str() {
            item["senderThreadId"] = json!(sender);
        }
        if message["linkedSender"].is_object() {
            item["linkedSender"] = message["linkedSender"].clone();
        }
        if run["freshContext"] == true {
            item["freshContext"] = json!(true);
        }
        item["runId"] = json!(run_id);
        item["nodeId"] = json!(root);
        item["providerThreadId"] = provider_thread_id.clone();
        item["inputIntent"] = json!("queued_turn");
        item["status"] = json!("completed");
        item["completedAt"] = json!(now);
        item["updatedAt"] = json!(now);
        if message["notification"].is_object() && item["type"] == "user_message" {
            item = as_notice(item, &message["notification"]);
        }
        tx.append(draft("turn-item.updated", item))?;
    }
    run["status"] = json!("starting");
    run["queuePosition"] = Value::Null;
    run["queueHeld"] = json!(false);
    run["providerThreadId"] = provider_thread_id;
    tx.append(draft("run.updated", run))?;
    Ok(Some(Effect::StartTurn {
        thread_id: thread_id.to_owned(),
        run_id,
    }))
}

/// Ends a live run: final versions of its streaming rows, its open requests, attempt, run and
/// root node, plus an `error` item when it failed. Used for provider terminals, interrupts
/// without a provider, deletes, and restart recovery.
pub(crate) fn finish_run(
    tx: &mut Tx<'_>,
    thread_id: &str,
    run_id: &str,
    status: &str,
    failure: Option<Value>,
) -> StoreResult<()> {
    finish_run_as(
        tx,
        thread_id,
        run_id,
        status,
        status,
        failure,
        None,
        IdleWrite::WhileActive,
        RunEnd::Settled,
    )
    .map(drop)
}

/// Why a run ends, which decides what happens to its live provider-native subagents.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum RunEnd {
    /// The provider or the engine ended the run (a confirmed Stop, a failure, a cancel): an
    /// interrupted, failed or cancelled run takes its open native subagents with it, as T3's
    /// `cascadeTerminalizeRunOwnedSubagents`.
    Settled,
    /// The run's session went away (released, or its events ended). A native subagent still
    /// running keeps its item open: it ends with its own row, from the provider (Codex's
    /// shared `app-server` outlives the session) or from the orphan cleanup.
    Detached,
}

/// When a run's end writes its provider thread `idle`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum IdleWrite {
    /// A provider terminal or a failed start: always, as T3's `writeFinalRunEvents` writes
    /// the run's provider thread at every turn end.
    TurnEnd,
    /// A cancel, Force stop, delete or restart recovery: only while the row still says
    /// `active`.
    WhileActive,
}

/// Ends a run's items with `status`, and the run and its root node with `persisted`: a
/// completed provider turn whose checkpoint is still to be taken persists `waiting`, with no
/// `completedAt` (`RunExecutionService.ts`). An interrupted run's Stop result falls back to the
/// provider's `stop_reason`. Returns whether it ended the run: `false` when the run is gone or
/// already ended.
#[expect(
    clippy::too_many_arguments,
    reason = "T3's turn terminal (status, failure, reason) plus how the run persists"
)]
pub(crate) fn finish_run_as(
    tx: &mut Tx<'_>,
    thread_id: &str,
    run_id: &str,
    status: &str,
    persisted: &str,
    failure: Option<Value>,
    stop_reason: Option<&str>,
    idle: IdleWrite,
    end: RunEnd,
) -> StoreResult<bool> {
    let Some(mut run) = tx.entity(thread_id, "runs", run_id)? else {
        return Ok(false);
    };
    if !is_live(&run) {
        return Ok(false);
    }
    // A queued run never started, so the thread's pending requests belong to the active run.
    let queued = run["status"] == "queued";
    crate::secret_requests::cancel_pending(tx, thread_id, run_id)?;
    if status == "interrupted" {
        write_interrupt_result(tx, thread_id, &run, None, stop_reason)?;
    }
    let now = tx.now().to_owned();
    let root = run["rootNodeId"].as_str().map(str::to_owned);
    let draft = |event_type, payload| {
        Draft::new(thread_id, event_type, payload)
            .run(Some(run_id))
            .node(root.as_deref())
    };
    let item_status = match status {
        "completed" => "completed",
        "failed" => "failed",
        "cancelled" => "cancelled",
        _ => "interrupted",
    };
    if end == RunEnd::Settled && matches!(item_status, "interrupted" | "failed" | "cancelled") {
        crate::families::end_run_native_subagents(tx, thread_id, run_id, item_status)?;
    }

    for mut message in tx.entities_where(thread_id, "messages", "runId", run_id)? {
        if message["streaming"] == true {
            message["streaming"] = json!(false);
            message["updatedAt"] = json!(now);
            tx.append(draft("message.updated", message))?;
        }
    }
    for mut item in tx.entities_where(thread_id, "turnItems", "runId", run_id)? {
        // A completed run leaves its background work running (a command, tool or subagent
        // the provider did not end): T3 settles only the rows its provider closes, and the
        // shell lists the rest as pending background work.
        let background = status == "completed"
            && crate::background::BACKGROUND_ITEM_TYPES
                .contains(&item["type"].as_str().unwrap_or_default());
        let mut open = !background
            && matches!(
                item["status"].as_str(),
                Some("idle" | "pending" | "running" | "waiting")
            );
        if open
            && end == RunEnd::Detached
            && item["type"] == "subagent"
            && let Some(id) = item["subagentId"].as_str()
            && tx.entity(thread_id, "subagents", id)?.is_some_and(|row| {
                row["origin"] == "provider_native"
                    && matches!(
                        row["status"].as_str(),
                        Some("pending" | "running" | "waiting")
                    )
            })
        {
            open = false;
        }
        if item["streaming"] == true || open {
            if item.get("streaming").is_some() {
                item["streaming"] = json!(false);
            }
            if open {
                item["status"] = json!(item_status);
                item["completedAt"] = json!(now);
            }
            item["updatedAt"] = json!(now);
            tx.append(draft("turn-item.updated", item))?;
        }
    }
    // Only this run's requests end with it: a queued run removed while another run waits on
    // an approval must leave that approval answerable. A request names its node; the node
    // names its run.
    let pending = if queued {
        vec![]
    } else {
        tx.entities_where(thread_id, "runtimeRequests", "status", "pending")?
    };
    for mut request in pending {
        let owner = match request["nodeId"].as_str() {
            Some(node) => tx.entity(thread_id, "nodes", node)?,
            None => None,
        };
        if owner.is_none_or(|node| node["runId"] != run_id) {
            continue;
        }
        request["status"] = json!("cancelled");
        request["resolvedAt"] = json!(now);
        let id = request["id"].as_str().unwrap_or_default().to_owned();
        tx.append(draft("runtime-request.updated", request))?;
        // Here, not at the run's end: a delete never reaches it, and a capture delays it.
        let effects = crate::families::on_child_request(tx, thread_id, &id)?;
        tx.enqueue(None, &effects)?;
    }
    if let Some(failure) = failure {
        tx.append(draft(
            "turn-item.updated",
            json!({
                "id": format!("turn-item:{run_id}:error"),
                "threadId": thread_id,
                "runId": run_id,
                "nodeId": root,
                "providerThreadId": run["providerThreadId"],
                "providerTurnId": null,
                "nativeItemRef": null,
                "parentItemId": null,
                "ordinal": 0,
                "status": "failed",
                "title": null,
                "startedAt": now,
                "completedAt": now,
                "updatedAt": now,
                "type": "error",
                "failure": failure,
            }),
        ))?;
    }
    if let Some(attempt_id) = run["activeAttemptId"].as_str()
        && let Some(mut attempt) = tx.entity(thread_id, "attempts", attempt_id)?
    {
        attempt["status"] = json!(item_status);
        attempt["completedAt"] = json!(now);
        tx.append(draft("run-attempt.updated", attempt))?;
    }
    let completed_at = if persisted == "waiting" {
        Value::Null
    } else {
        json!(now)
    };
    run["status"] = json!(persisted);
    run["completedAt"] = completed_at.clone();
    tx.append(draft("run.updated", run.clone()))?;
    if let Some(root) = &root
        && let Some(mut node) = tx.entity(thread_id, "nodes", root)?
    {
        node["status"] = json!(if persisted == "waiting" {
            "waiting"
        } else {
            item_status
        });
        node["completedAt"] = completed_at;
        tx.append(draft("node.updated", node))?;
    }
    settle_provider_thread(tx, thread_id, &run, "idle", idle)?;
    tx.forget_start(run_id);
    // Positions held text took and never used.
    tx.release_turn_item_positions(thread_id)?;
    Ok(true)
}

/// The run's provider thread when the run ends: `idle`, or `error` when the provider says the
/// native thread cannot take another turn (`finalProviderThreadStatus` in T3's
/// `RunExecutionService`). Only while this run is the thread's last (`lastRunOrdinal`), so a
/// later run's row is never overwritten; with [`IdleWrite::WhileActive`] only from `active`.
pub(crate) fn settle_provider_thread(
    tx: &mut Tx<'_>,
    thread_id: &str,
    run: &Value,
    status: &str,
    idle: IdleWrite,
) -> StoreResult<()> {
    let Some(id) = run["providerThreadId"].as_str() else {
        return Ok(());
    };
    let Some(mut thread) = tx.entity(thread_id, "providerThreads", id)? else {
        return Ok(());
    };
    let current = thread["status"].as_str().unwrap_or_default();
    let from_ok = match idle {
        IdleWrite::TurnEnd => true,
        IdleWrite::WhileActive => current == "active" || (status == "error" && current == "idle"),
    };
    if !from_ok || thread["lastRunOrdinal"] != run["ordinal"] {
        return Ok(());
    }
    thread["status"] = json!(status);
    thread["updatedAt"] = json!(tx.now());
    tx.append(Draft::new(thread_id, "provider-thread.updated", thread).instance_of(run))?;
    Ok(())
}

/// A provider failure in the contract's shape (`OrchestrationV2ProviderFailure`).
pub(crate) fn failure(class: &str, message: &str, code: Option<&str>) -> Value {
    let message: String = message.trim().chars().take(4096).collect();
    json!({
        "class": class,
        "message": if message.is_empty() { "The turn failed.".to_owned() } else { message },
        "code": code,
        "retryable": null,
    })
}
