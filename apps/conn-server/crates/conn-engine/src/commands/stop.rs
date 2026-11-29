//! Stopping work: `run.interrupt`, `thread.stop`, `subagent.stop`, and the run ends they write.

use conn_support::ids::join_id;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::store::{Draft, StoreResult, Tx};

use super::preparation::end_preparation_item;
use super::queue::hold_queue;
use super::run::{finish_run, start_next_queued};
use super::{Effect, Outcome, active_run, decode, is_active, live_thread, reject};

pub(super) fn stop_subagent(tx: &mut Tx<'_>, command: Value) -> Outcome {
    let input: conn_contract::OrchestrationV2CommandSubagentStop = decode(command)?;
    let tid = input.thread_id.as_str();
    let rid = input.run_id.as_str();
    let id = input.subagent_id.as_str();
    let task = tx.entity(tid, "subagents", id)?.unwrap_or_default();
    let native = task["nativeTaskRef"]["nativeId"].as_str();
    if task["origin"] != "provider_native"
        || task["driver"] != "claudeAgent"
        || task["runId"] != rid
        || task["nativeTaskRef"]["strength"] != "strong"
        || native.is_none()
    {
        return reject("The requested native subagent cannot be stopped on this run.");
    }
    if !matches!(
        task["status"].as_str(),
        Some("running" | "waiting" | "pending")
    ) {
        return Ok(vec![]);
    }
    let run = tx.entity(tid, "runs", rid)?.unwrap_or_default();
    let pt = tx
        .entity(
            tid,
            "providerThreads",
            run["providerThreadId"].as_str().unwrap_or_default(),
        )?
        .unwrap_or_default();
    let Some(session_id) = pt["providerSessionId"].as_str().filter(|_| {
        pt["driver"] == task["driver"] && pt["providerInstanceId"] == task["providerInstanceId"]
    }) else {
        return reject("The requested native subagent has no owning provider session.");
    };
    if !tx
        .entities(tid, "providerTurns")?
        .iter()
        .any(|turn| turn["providerThreadId"] == pt["id"])
    {
        return reject("The requested native subagent has no owning provider session.");
    }
    let mut updated = task.clone();
    updated["updatedAt"] = tx.now().into();
    tx.append(
        Draft::new(tid, "subagent.updated", updated)
            .run(Some(rid))
            .node(Some(id))
            .payload_instance(),
    )?;
    Ok(vec![Effect::StopSubagent {
        thread_id: tid.into(),
        task_id: native.unwrap_or_default().into(),
        provider_session_id: session_id.into(),
        provider_thread: pt,
    }])
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RunInterrupt {
    thread_id: String,
    run_id: String,
    hold_queue: Option<bool>,
    reason: Option<String>,
}

pub(super) fn run_interrupt(tx: &mut Tx<'_>, command: Value) -> Outcome {
    let c: RunInterrupt = decode(command)?;
    live_thread(tx, &c.thread_id)?;
    let run = tx.entity(&c.thread_id, "runs", &c.run_id)?;
    if run.as_ref().is_some_and(|run| run["status"] == "queued") {
        finish_run(tx, &c.thread_id, &c.run_id, "cancelled", None)?;
        return Ok(vec![]);
    }
    if c.hold_queue == Some(true) {
        hold_queue(tx, &c.thread_id)?;
    }
    // Stopping a run that already ended changes nothing, so a retry succeeds.
    match run.filter(is_active) {
        Some(run) => Ok(stop_run(tx, &c.thread_id, &run, c.reason.as_deref(), true)?),
        None => Ok(vec![]),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ThreadStop {
    thread_id: String,
    reason: Option<String>,
}

pub(super) fn thread_stop(tx: &mut Tx<'_>, command: Value) -> Outcome {
    let command_id = command["commandId"].as_str().map(str::to_owned);
    let c: ThreadStop = decode(command)?;
    let mut thread = live_thread(tx, &c.thread_id)?;
    if let Some(recovery) = crate::limit_recovery::disarmed(tx, &thread, &json!(command_id), false)?
    {
        thread["limitRecovery"] = recovery;
        thread["updatedAt"] = tx.now().into();
        tx.append(
            Draft::new(&c.thread_id, "thread.metadata-updated", thread.clone())
                .command(command_id.as_deref())
                .payload_instance(),
        )?;
    }
    crate::link_requests::close_pending(tx, &c.thread_id)?;
    // Stop means stop: queued messages wait until the user sends again or resumes the queue.
    hold_queue(tx, &c.thread_id)?;
    // Stop also ends the thread's pull request watches.
    if crate::pull_requests::has_watch(&thread) {
        crate::pull_requests::end_watches(&mut thread);
        tx.append(
            Draft::new(&c.thread_id, "thread.pull-request-synced", thread)
                .command(command_id.as_deref())
                .payload_instance(),
        )?;
    }
    Ok(stop_thread_work(
        tx,
        &c.thread_id,
        c.reason.as_deref(),
        true,
    )?)
}

/// What Stop ends in a thread: its delegates first, then its active run or, with none, the
/// background work that outlives its latest run (`dispatchThreadStop`). `mark` records the
/// Stop on the run, as a Stop the user asked for does.
pub(crate) fn stop_thread_work(
    tx: &mut Tx<'_>,
    thread_id: &str,
    reason: Option<&str>,
    mark: bool,
) -> StoreResult<Vec<Effect>> {
    let children = crate::families::stop_children(tx, thread_id)?;
    let active = active_run(tx, thread_id)?;
    // Only the provider knows whether background work remains, so it is asked to stop it.
    let settled = match &active {
        Some(_) => None,
        None => crate::shell::settled_background_target(tx, thread_id)?
            .and_then(|(run, _)| run["id"].as_str().map(str::to_owned)),
    };
    let own = match &active {
        Some(run) => stop_run(tx, thread_id, run, reason, mark)?,
        None => vec![],
    };
    let background = settled.map(|run_id| Effect::StopBackgroundWork {
        thread_id: thread_id.to_owned(),
        run_id,
    });
    Ok(children.into_iter().chain(own).chain(background).collect())
}

/// Stop for one active run (`dispatchRunInterrupt`). Before the provider accepted the run's
/// turn, the run ends in this commit and its start is abandoned, as T3's "before provider
/// start" branch does; what follows a run's end (a parent's wake, the next queued run) is
/// planned here too. Otherwise the Stop is recorded (with `mark`) and the provider gets
/// `Interrupt`, which waits in the thread's lane.
pub(crate) fn stop_run(
    tx: &mut Tx<'_>,
    thread_id: &str,
    run: &Value,
    reason: Option<&str>,
    mark: bool,
) -> StoreResult<Vec<Effect>> {
    let run_id = run["id"].as_str().unwrap_or_default().to_owned();
    let unaccepted = matches!(
        run["status"].as_str(),
        Some("preparing" | "starting" | "running")
    ) && !tx.start_accepted(&run_id);
    if !unaccepted {
        if mark {
            mark_stopped_run(tx, thread_id, run, reason)?;
        }
        return Ok(vec![Effect::Interrupt {
            thread_id: thread_id.to_owned(),
            run_id,
        }]);
    }
    interrupt_before_start(tx, thread_id, run, reason)?;
    let mut effects = vec![Effect::AbandonStart {
        thread_id: thread_id.to_owned(),
        run_id: run_id.clone(),
    }];
    effects.extend(crate::families::on_run_end(tx, thread_id, &run_id)?);
    effects.extend(start_next_queued(tx, thread_id, None)?);
    Ok(effects)
}

/// T3's "before provider start" branch of `dispatchRunInterrupt`: the Stop request and its
/// result ("Run interrupted before provider start"), then the attempt, the root node and the
/// run end `interrupted`, in that order. Nothing else is settled: no checkpoint is captured
/// and the provider thread keeps its status, as in T3. Items need the run's provider thread
/// and root node, as T3's do.
fn interrupt_before_start(
    tx: &mut Tx<'_>,
    thread_id: &str,
    run: &Value,
    reason: Option<&str>,
) -> StoreResult<()> {
    let run_id = run["id"].as_str().unwrap_or_default().to_owned();
    let root = run["rootNodeId"].as_str().map(str::to_owned);
    let now = tx.now().to_owned();
    let draft = |event_type, payload| {
        Draft::new(thread_id, event_type, payload)
            .run(Some(&run_id))
            .node(root.as_deref())
    };
    mark_stopped_run(tx, thread_id, run, reason)?;
    if let Some(request) = interrupt_request(tx, thread_id, &run_id)? {
        let result = json!({
            "id": interrupt_item_id(&run_id, "interrupt-result"),
            "threadId": thread_id,
            "runId": run_id,
            "nodeId": request["nodeId"],
            "providerThreadId": request["providerThreadId"],
            "providerTurnId": null,
            "nativeItemRef": null,
            "parentItemId": request["id"],
            "ordinal": request["ordinal"].as_u64().map_or(0, |o| o + 1),
            "status": "interrupted",
            "title": "Interrupted",
            "startedAt": now,
            "completedAt": now,
            "updatedAt": now,
            "type": "run_interrupt_result",
            "message": "Run interrupted before provider start",
        });
        tx.append(draft("turn-item.updated", result))?;
    }
    end_preparation_item(
        tx,
        thread_id,
        run,
        "interrupted",
        "Workspace preparation interrupted",
        Some(reason.unwrap_or("Interrupted before provider start")),
    )?;
    if let Some(attempt_id) = run["activeAttemptId"].as_str()
        && let Some(mut attempt) = tx.entity(thread_id, "attempts", attempt_id)?
    {
        attempt["status"] = json!("interrupted");
        attempt["completedAt"] = json!(now);
        tx.append(draft("run-attempt.updated", attempt))?;
    }
    if let Some(root) = &root
        && let Some(mut node) = tx.entity(thread_id, "nodes", root)?
    {
        node["status"] = json!("interrupted");
        node["completedAt"] = json!(now);
        tx.append(draft("node.updated", node))?;
    }
    let mut ended = run.clone();
    ended["status"] = json!("interrupted");
    ended["completedAt"] = json!(now);
    tx.append(draft("run.updated", ended))?;
    tx.release_turn_item_positions(thread_id)?;
    tx.abandon_start(&run_id);
    Ok(())
}

/// `RunExecutionService.USER_STOP_REASON`: a Stop without a reason came from a person.
const USER_STOP_REASON: &str = "Stopped by user";
/// `ThreadManagementService.FORCE_STOP_REASON`.
pub(crate) const FORCE_STOP_REASON: &str = "Force stopped by user";

/// `runSignalTurnItem` for a run: its Stop request and its Stop result.
fn interrupt_item_id(run_id: &str, signal: &str) -> String {
    format!("turn-item:{run_id}:{signal}")
}

/// The `run_interrupt_request` item of a run, when Stop asked for it.
pub(crate) fn interrupt_request(
    tx: &Tx<'_>,
    thread_id: &str,
    run_id: &str,
) -> StoreResult<Option<Value>> {
    tx.entity(
        thread_id,
        "turnItems",
        &interrupt_item_id(run_id, "interrupt-request"),
    )
}

/// `Orchestrator.markStoppedRun`: records the Stop on the run as a `run_interrupt_request`
/// item, once per run. Clients show "Stopping" from it, and "Force stop" once it is marked
/// unresponsive. A run with no root node or provider thread yet gets none, as in T3.
fn mark_stopped_run(
    tx: &mut Tx<'_>,
    thread_id: &str,
    run: &Value,
    reason: Option<&str>,
) -> StoreResult<()> {
    let (Some(run_id), Some(root)) = (run["id"].as_str(), run["rootNodeId"].as_str()) else {
        return Ok(());
    };
    if run["providerThreadId"].is_null() || interrupt_request(tx, thread_id, run_id)?.is_some() {
        return Ok(());
    }
    let ordinal = tx
        .entities_where(thread_id, "turnItems", "runId", run_id)?
        .iter()
        .filter_map(|item| item["ordinal"].as_u64())
        .max()
        .map_or(0, |max| max + 1);
    let now = tx.now().to_owned();
    let item = json!({
        "id": interrupt_item_id(run_id, "interrupt-request"),
        "threadId": thread_id,
        "runId": run_id,
        "nodeId": root,
        "providerThreadId": run["providerThreadId"],
        "providerTurnId": null,
        "nativeItemRef": null,
        "parentItemId": null,
        "ordinal": ordinal,
        "status": "completed",
        "title": "Interrupt requested",
        "startedAt": now,
        "completedAt": now,
        "updatedAt": now,
        "type": "run_interrupt_request",
        "message": reason.unwrap_or(USER_STOP_REASON),
    });
    tx.append(
        Draft::new(thread_id, "turn-item.updated", item)
            .run(Some(run_id))
            .node(Some(root)),
    )?;
    Ok(())
}

/// `thread.interrupt.unresponsive`: the provider did not confirm the Stop in time, so the
/// run's Stop request gets `unresponsiveAt` and clients offer Force stop. Nothing changes once
/// the run has its Stop result, or when it was marked already.
pub(crate) fn mark_stop_unresponsive(
    tx: &mut Tx<'_>,
    thread_id: &str,
    run_id: &str,
) -> StoreResult<()> {
    if tx
        .entity(
            thread_id,
            "turnItems",
            &interrupt_item_id(run_id, "interrupt-result"),
        )?
        .is_some()
    {
        return Ok(());
    }
    let Some(mut request) = interrupt_request(tx, thread_id, run_id)? else {
        return Ok(());
    };
    if request.get("unresponsiveAt").is_some_and(|v| !v.is_null()) {
        return Ok(());
    }
    let now = tx.now().to_owned();
    request["unresponsiveAt"] = json!(now);
    request["updatedAt"] = json!(now);
    let node = request["nodeId"].as_str().map(str::to_owned);
    tx.append(
        Draft::new(thread_id, "turn-item.updated", request)
            .run(Some(run_id))
            .node(node.as_deref()),
    )?;
    Ok(())
}

/// The id of a run's provider stop reason notice (T3's `runSignalTurnItem`).
pub fn provider_stop_reason_id(run_id: &str) -> String {
    join_id(
        "turn-item",
        &["run", run_id, "signal", "provider-stop-reason"],
    )
}

/// `subagentResultForRun`'s result for a completed child with no answer, with the hook's
/// reason when a hook stopped it.
pub fn completed_without_result(stop_reason: Option<&str>) -> String {
    let text = "Child task completed without an assistant result.";
    stop_reason.map_or_else(|| text.to_owned(), |reason| format!("{text}\n\n{reason}"))
}

/// `PROVIDER_STOP_REASON_SIGNAL`: Codex reports a turn a hook stopped as completed; the run
/// keeps the hook's reason as a warning (`RunExecutionService`). Its id is T3's
/// `runSignalTurnItem`, which `subagentProjection.ts` looks up.
pub(crate) fn write_provider_stop_reason(
    tx: &mut Tx<'_>,
    thread_id: &str,
    run_id: &str,
    reason: &str,
) -> StoreResult<()> {
    let Some(run) = tx.entity(thread_id, "runs", run_id)? else {
        return Ok(());
    };
    let Some(root) = run["rootNodeId"].as_str() else {
        return Ok(());
    };
    let provider_turn = tx
        .entity(thread_id, "nodes", root)?
        .map(|node| node["providerTurnId"].clone())
        .unwrap_or(Value::Null);
    let now = tx.now().to_owned();
    let item = json!({
        "id": provider_stop_reason_id(run_id),
        "threadId": thread_id,
        "runId": run_id,
        "nodeId": root,
        "providerThreadId": run["providerThreadId"],
        "providerTurnId": provider_turn,
        "nativeItemRef": null,
        "parentItemId": null,
        "ordinal": run["ordinal"].as_u64().unwrap_or(0) * 100 + 98,
        "status": "completed",
        "title": "Stopped by the provider",
        "startedAt": now,
        "completedAt": now,
        "updatedAt": now,
        "type": "system_notice",
        "level": "warning",
        "message": reason,
    });
    tx.append(
        Draft::new(thread_id, "turn-item.updated", item)
            .run(Some(run_id))
            .node(Some(root)),
    )?;
    Ok(())
}

/// `makeInterruptResultTurnItem`: the Stop result of a run that ended interrupted. Its message
/// is `reason` (Force stop), else the Stop request's, else the provider's `fallback`, else
/// "Stopped by the provider" (`RunExecutionService`). Written once.
pub(crate) fn write_interrupt_result(
    tx: &mut Tx<'_>,
    thread_id: &str,
    run: &Value,
    reason: Option<&str>,
    fallback: Option<&str>,
) -> StoreResult<()> {
    let (Some(run_id), Some(root)) = (run["id"].as_str(), run["rootNodeId"].as_str()) else {
        return Ok(());
    };
    let id = interrupt_item_id(run_id, "interrupt-result");
    if run["providerThreadId"].is_null() || tx.entity(thread_id, "turnItems", &id)?.is_some() {
        return Ok(());
    }
    let request = interrupt_request(tx, thread_id, run_id)?;
    let message = reason
        .map(str::to_owned)
        .or_else(|| {
            request
                .as_ref()
                .and_then(|r| r["message"].as_str().map(str::to_owned))
        })
        .or_else(|| fallback.map(str::to_owned))
        .unwrap_or_else(|| "Stopped by the provider".to_owned());
    let provider_turn = tx
        .entity(thread_id, "nodes", root)?
        .map(|node| node["providerTurnId"].clone())
        .unwrap_or(Value::Null);
    let now = tx.now().to_owned();
    let item = json!({
        "id": id,
        "threadId": thread_id,
        "runId": run_id,
        "nodeId": root,
        "providerThreadId": run["providerThreadId"],
        "providerTurnId": provider_turn,
        "nativeItemRef": null,
        "parentItemId": interrupt_item_id(run_id, "interrupt-request"),
        "ordinal": run["ordinal"].as_u64().unwrap_or(0) * 100 + 98,
        "status": "interrupted",
        "title": "Interrupted",
        "startedAt": now,
        "completedAt": now,
        "updatedAt": now,
        "type": "run_interrupt_result",
        "message": message,
    });
    tx.append(
        Draft::new(thread_id, "turn-item.updated", item)
            .run(Some(run_id))
            .node(Some(root)),
    )?;
    Ok(())
}
