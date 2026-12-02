//! The run queue: holds, and the queued-run and queued-message commands.

use serde::Deserialize;
use serde_json::{Value, json};

use crate::store::{Draft, StoreResult, Tx};

use super::message::{
    DispatchMode, MessageDispatch, goal_stops_run, message_dispatch, native_goal, steer_into,
};
use super::run::{
    effective_selection, finish_run, latest_executed_run, start_next_queued_as, usage_limit_holds,
    worktree_setup_pending,
};
use super::stop::{interrupt_request, stop_run};
use super::{
    CommandError, Effect, Outcome, ThreadOnly, active_run, decode, is_active, is_null, live_thread,
    normalize_model_selection, queued_runs, queued_runs_in_delivery_order, reject,
};

/// `releaseUnattendedHolds`: a hold waits for a person to review what they queued. Nobody
/// reviews what agents, the server or scheduled tasks queued, so the thread's newest run
/// completing without a Stop releases those, before the next run is picked.
pub(crate) fn release_unattended_holds(
    tx: &mut Tx<'_>,
    thread_id: &str,
    completed_run_id: &str,
) -> StoreResult<()> {
    let held: Vec<Value> = queued_runs(tx, thread_id)?
        .into_iter()
        .filter(|run| run["queueHeld"] == true)
        .collect();
    if held.is_empty()
        || latest_executed_run(tx, thread_id)?.is_none_or(|run| run["id"] != completed_run_id)
        || interrupt_request(tx, thread_id, completed_run_id)?.is_some()
        || worktree_setup_pending(tx, thread_id)?
    {
        return Ok(());
    }
    for mut run in held {
        let message = match run["userMessageId"].as_str() {
            Some(id) => tx.entity(thread_id, "messages", id)?,
            None => None,
        };
        let unattended =
            message.is_some_and(|m| m["createdBy"] != "user" || !is_null(&m, "scheduledTaskId"));
        if unattended {
            run["queueHeld"] = json!(false);
            let id = run["id"].as_str().unwrap_or_default().to_owned();
            tx.append(Draft::new(thread_id, "run.updated", run).run(Some(&id)))?;
        }
    }
    Ok(())
}

/// Clears `queueHeld` on every queued run.
pub(super) fn release_held(tx: &mut Tx<'_>, thread_id: &str) -> StoreResult<bool> {
    let mut released = false;
    for mut run in queued_runs(tx, thread_id)? {
        if run["queueHeld"] == true {
            run["queueHeld"] = json!(false);
            let id = run["id"].as_str().unwrap_or_default().to_owned();
            tx.append(Draft::new(thread_id, "run.updated", run).run(Some(&id)))?;
            released = true;
        }
    }
    Ok(released)
}

/// Cancels the queued runs of buffered provider notifications: their output lived in the
/// provider process that is gone (T3's `isBufferedProviderNotification` at recovery).
pub(crate) fn cancel_buffered_notifications(tx: &mut Tx<'_>, thread_id: &str) -> StoreResult<()> {
    for run in queued_runs(tx, thread_id)? {
        let message_id = run["userMessageId"].as_str().unwrap_or_default();
        let buffered = tx
            .entity(thread_id, "messages", message_id)?
            .is_some_and(|m| {
                m["createdBy"] == "agent"
                    && m["creationSource"] == "provider"
                    && !is_null(&m, "notification")
                    && is_null(&m, "delegatedCompletion")
            });
        if buffered {
            let run_id = run["id"].as_str().unwrap_or_default();
            finish_run(tx, thread_id, run_id, "cancelled", None)?;
        }
    }
    Ok(())
}

/// Sets `queueHeld` on every queued run, so they wait for the user.
pub(crate) fn hold_queue(tx: &mut Tx<'_>, thread_id: &str) -> StoreResult<()> {
    hold_queued(tx, thread_id, Held::All)
}

/// Which queued runs a hold leaves free.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Held {
    All,
    /// A provider failure leaves buffered provider notifications free: they replay output the
    /// CLI already produced and prompt nothing (T3's `startNextQueuedRun`).
    ExceptBufferedWakes,
}

/// T3's `isBufferedProviderNotification`: a wake the provider buffered, not a delegated result.
pub(super) fn is_buffered_provider_notification(message: &Value) -> bool {
    message["createdBy"] == "agent"
        && message["creationSource"] == "provider"
        && message["notification"].is_object()
        && is_null(message, "delegatedCompletion")
}

pub(crate) fn hold_queued(tx: &mut Tx<'_>, thread_id: &str, held: Held) -> StoreResult<()> {
    for mut run in queued_runs(tx, thread_id)? {
        if held == Held::ExceptBufferedWakes && run["queueHeld"] != true {
            let message = match run["userMessageId"].as_str() {
                Some(id) => tx.entity(thread_id, "messages", id)?,
                None => None,
            };
            if message.is_some_and(|m| is_buffered_provider_notification(&m)) {
                continue;
            }
        }
        if run["queueHeld"] != true {
            run["queueHeld"] = json!(true);
            let id = run["id"].as_str().unwrap_or_default().to_owned();
            tx.append(Draft::new(thread_id, "run.updated", run).run(Some(&id)))?;
        }
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct QueuedRun {
    thread_id: String,
    run_id: String,
}

fn queued_run(tx: &Tx<'_>, c: &QueuedRun) -> Result<Value, CommandError> {
    live_thread(tx, &c.thread_id)?;
    match tx.entity(&c.thread_id, "runs", &c.run_id)? {
        Some(run) if run["status"] == "queued" => Ok(run),
        Some(_) => reject(format!("Run {} is no longer queued.", c.run_id)),
        None => reject(format!("Run {} does not exist.", c.run_id)),
    }
}

pub(super) fn queued_run_start(tx: &mut Tx<'_>, command: Value) -> Outcome {
    let c: QueuedRun = decode(command)?;
    queued_run(tx, &c)?;
    if active_run(tx, &c.thread_id)?.is_some() {
        return reject("A queued user message can only be sent now while the thread is stopped.");
    }
    resumable(tx, &c.thread_id, Some(&c.run_id))?;
    release_held(tx, &c.thread_id)?;
    Ok(
        start_next_queued_as(tx, &c.thread_id, Some(&c.run_id), true)?
            .into_iter()
            .collect(),
    )
}

/// `queue.resume`'s checks on the run it would start (the selected one, else the next): its
/// effective provider must not be limited, and no worktree setup may be pending. A refusal
/// leaves every hold as it was.
fn resumable(tx: &Tx<'_>, thread_id: &str, selected: Option<&str>) -> Result<(), CommandError> {
    let thread = live_thread(tx, thread_id)?;
    let next = queued_runs_in_delivery_order(tx, thread_id)?
        .into_iter()
        .find(|run| selected.is_none_or(|id| run["id"] == id));
    let instance = match &next {
        Some(run) => effective_selection(tx, thread_id, &thread, run)?["instanceId"].clone(),
        None => thread["modelSelection"]["instanceId"].clone(),
    };
    if usage_limit_holds(tx, thread_id, instance.as_str().unwrap_or_default(), None)? {
        return reject("Continue the limited thread before resuming its queue.");
    }
    if worktree_setup_pending(tx, thread_id)? {
        return reject("Retry worktree setup or choose a workspace before resuming the queue.");
    }
    Ok(())
}

pub(super) fn queue_resume(tx: &mut Tx<'_>, command: Value) -> Outcome {
    let c: ThreadOnly = decode(command)?;
    live_thread(tx, &c.thread_id)?;
    resumable(tx, &c.thread_id, None)?;
    release_held(tx, &c.thread_id)?;
    Ok(start_next_queued_as(tx, &c.thread_id, None, true)?
        .into_iter()
        .collect())
}

pub(super) fn queued_run_cancel(tx: &mut Tx<'_>, command: Value) -> Outcome {
    let c: QueuedRun = decode(command)?;
    queued_run(tx, &c)?;
    finish_run(tx, &c.thread_id, &c.run_id, "cancelled", None)?;
    // A follow-up whose queued run is cancelled before it starts ends cancelled.
    Ok(crate::families::finalize_tasks(tx, &c.thread_id)?)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct QueuedRunReorder {
    thread_id: String,
    run_id: String,
    before_run_id: Option<String>,
}

pub(super) fn queued_run_reorder(tx: &mut Tx<'_>, command: Value) -> Outcome {
    let c: QueuedRunReorder = decode(command)?;
    queued_run(
        tx,
        &QueuedRun {
            thread_id: c.thread_id.clone(),
            run_id: c.run_id.clone(),
        },
    )?;
    let mut runs = queued_runs(tx, &c.thread_id)?;
    let Some(from) = runs.iter().position(|r| r["id"] == c.run_id.as_str()) else {
        return Ok(vec![]);
    };
    let moved = runs.remove(from);
    let to = match &c.before_run_id {
        Some(before) => runs
            .iter()
            .position(|r| r["id"] == before.as_str())
            .ok_or_else(|| CommandError::Rejected(format!("Run {before} is not queued.")))?,
        None => runs.len(),
    };
    runs.insert(to, moved);
    for (index, mut run) in runs.into_iter().enumerate() {
        let position = index as u64 + 1;
        if run["queuePosition"].as_u64() != Some(position) {
            run["queuePosition"] = json!(position);
            let id = run["id"].as_str().unwrap_or_default().to_owned();
            tx.append(Draft::new(&c.thread_id, "run.updated", run).run(Some(&id)))?;
        }
    }
    Ok(vec![])
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct QueuedRunEdit {
    thread_id: String,
    run_id: String,
    text: String,
    attachments: Option<Vec<Value>>,
    context: Option<Value>,
}

pub(super) fn queued_run_edit(tx: &mut Tx<'_>, command: Value) -> Outcome {
    let c: QueuedRunEdit = decode(command)?;
    if c.text.trim().is_empty() {
        return reject("A queued message needs text.");
    }
    let run = queued_run(
        tx,
        &QueuedRun {
            thread_id: c.thread_id.clone(),
            run_id: c.run_id.clone(),
        },
    )?;
    let message_id = run["userMessageId"].as_str().unwrap_or_default();
    let Some(mut message) = tx.entity(&c.thread_id, "messages", message_id)? else {
        return reject(format!("Message {message_id} does not exist."));
    };
    let ids = |list: &Value| -> Vec<String> {
        list.as_array()
            .into_iter()
            .flatten()
            .filter_map(|a| a["id"].as_str().map(str::to_owned))
            .collect()
    };
    let before = ids(&message["attachments"]);
    message["text"] = json!(c.text);
    if let Some(attachments) = c.attachments {
        message["attachments"] = json!(attachments);
    }
    if let Some(context) = c.context {
        message["context"] = context;
    }
    message["updatedAt"] = json!(tx.now());
    let kept = ids(&message["attachments"]);
    // A declined steer already has its timeline item; the run reuses it when it starts.
    if let Some(mut item) = message_turn_item(tx, &c.thread_id, message_id, &c.run_id)? {
        item["text"] = message["text"].clone();
        item["attachments"] = message["attachments"].clone();
        if message["context"].is_object() {
            item["context"] = message["context"].clone();
        }
        item["updatedAt"] = message["updatedAt"].clone();
        tx.append(Draft::new(&c.thread_id, "turn-item.updated", item).run(Some(&c.run_id)))?;
    }
    tx.append(Draft::new(&c.thread_id, "message.updated", message).run(Some(&c.run_id)))?;
    let dropped: Vec<String> = before.into_iter().filter(|id| !kept.contains(id)).collect();
    if dropped.is_empty() {
        return Ok(vec![]);
    }
    Ok(vec![Effect::CleanupAttachments {
        thread_id: c.thread_id,
        ids: vec![],
        attachment_ids: dropped,
    }])
}

/// A queued run's `user_message` timeline item, found by its `messageId` and `runId` as T3
/// finds it: a thread imported from the TypeScript server keeps that server's item ids, and a
/// promoted message keeps its cancelled run's item beside the steer's.
pub(super) fn message_turn_item(
    tx: &Tx<'_>,
    thread_id: &str,
    message_id: &str,
    run_id: &str,
) -> StoreResult<Option<Value>> {
    Ok(tx
        .entities_where(thread_id, "turnItems", "messageId", message_id)?
        .into_iter()
        .find(|item| item["type"] == "user_message" && item["runId"] == run_id))
}

/// `getThreadAttachmentIds` with `includeShownByLiveFork`: every file a message, a question's
/// answer, a tool result (an `html_render` page, an MCP App snapshot, a preview recording) or a
/// waiting guest
/// message of the thread names.
pub(crate) fn referenced_attachment_ids(
    tx: &Tx<'_>,
    thread_id: &str,
) -> StoreResult<std::collections::HashSet<String>> {
    let mut referenced = std::collections::HashSet::new();
    for item in tx.entities_where(thread_id, "turnItems", "type", "dynamic_tool")? {
        let shown = crate::tool_output::html_render_from_tool_item(&item)
            .or_else(|| crate::tool_output::mcp_app_from_tool_item(&item));
        if let Some(id) = shown.as_ref().and_then(|r| r["attachmentId"].as_str()) {
            referenced.insert(id.to_owned());
        }
        if let Some(id) = crate::tool_output::preview_recording_id_from_tool_item(&item) {
            referenced.insert(id);
        }
    }
    let mut add = |list: &Value| {
        for attachment in list.as_array().into_iter().flatten() {
            if let Some(id) = attachment["id"].as_str() {
                referenced.insert(id.to_owned());
            }
        }
    };
    for message in tx.entities(thread_id, "messages")? {
        add(&message["attachments"]);
    }
    for item in tx.entities_where(thread_id, "turnItems", "type", "user_input_request")? {
        for list in item["questionAnswer"]["attachmentsByQuestionId"]
            .as_object()
            .into_iter()
            .flat_map(|by_question| by_question.values())
        {
            add(list);
        }
    }
    if let Some(thread) = tx.thread(thread_id)? {
        for message in thread["guestShare"]["messages"]
            .as_array()
            .into_iter()
            .flatten()
        {
            if message["status"] == "pending" {
                add(&message["attachments"]);
            }
        }
    }
    Ok(referenced)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PromoteToSteer {
    command_id: String,
    thread_id: String,
    queued_run_id: String,
    target_run_id: String,
}

pub(super) fn queued_message_promote_to_steer(tx: &mut Tx<'_>, command: Value) -> Outcome {
    let c: PromoteToSteer = decode(command)?;
    let queued = queued_run(
        tx,
        &QueuedRun {
            thread_id: c.thread_id.clone(),
            run_id: c.queued_run_id.clone(),
        },
    )?;
    let Some(target) = tx
        .entity(&c.thread_id, "runs", &c.target_run_id)?
        .filter(is_active)
    else {
        return reject(format!("Target run {} is not running.", c.target_run_id));
    };
    let message_id = queued["userMessageId"]
        .as_str()
        .unwrap_or_default()
        .to_owned();
    let Some(message) = tx.entity(&c.thread_id, "messages", &message_id)? else {
        return reject(format!("Message {message_id} does not exist."));
    };
    let has_attachments = message["attachments"]
        .as_array()
        .is_some_and(|a| !a.is_empty());
    // A queued message goes to the provider its run selected (`queuedRunModelSelection`).
    let instance = normalize_model_selection(&queued["modelSelection"])["instanceId"]
        .as_str()
        .or_else(|| queued["providerInstanceId"].as_str())
        .unwrap_or_default()
        .to_owned();
    if let Some(goal) = native_goal(
        tx,
        message["text"].as_str().unwrap_or_default(),
        has_attachments,
        &instance,
    )? {
        // A goal keeps its own run, first in the queue, and stops the turn it ends or replaces.
        queue_first(tx, &c.thread_id, &queued)?;
        return Ok(if goal_stops_run(tx, &c.thread_id, &goal, &target)? {
            stop_run(tx, &c.thread_id, &target, None, false)?
        } else {
            vec![]
        });
    }
    finish_run(tx, &c.thread_id, &c.queued_run_id, "cancelled", None)?;
    // Queued on another instance: the message restarts there, as a direct steer does.
    let selection = &queued["modelSelection"];
    if selection["instanceId"].is_string()
        && selection["instanceId"] != target["providerInstanceId"]
    {
        let mut command = json!({
            "type": "message.dispatch", "commandId": c.command_id, "threadId": c.thread_id,
            "messageId": message_id, "text": message["text"], "attachments": message["attachments"],
            "modelSelection": selection, "createdBy": message["createdBy"],
            "creationSource": message["creationSource"],
            "dispatchMode": {"type": "steer_active", "targetRunId": c.target_run_id},
        });
        for field in [
            "context",
            "notification",
            "scheduledTaskId",
            "senderThreadId",
            "linkedSender",
            "delegatedCompletion",
        ] {
            if message[field].is_object() || message[field].is_string() {
                command[field] = message[field].clone();
            }
        }
        return message_dispatch(tx, command);
    }
    let dispatch = MessageDispatch {
        command_id: c.command_id.clone(),
        thread_id: c.thread_id.clone(),
        message_id,
        text: message["text"].as_str().unwrap_or_default().to_owned(),
        attachments: message["attachments"]
            .as_array()
            .cloned()
            .unwrap_or_default(),
        context: message.get("context").filter(|v| v.is_object()).cloned(),
        model_selection: selection.is_object().then(|| selection.clone()),
        created_by: message["createdBy"].as_str().unwrap_or("user").to_owned(),
        creation_source: message["creationSource"]
            .as_str()
            .unwrap_or("web")
            .to_owned(),
        dispatch_mode: DispatchMode {
            kind: "steer_active".into(),
            target_run_id: Some(c.target_run_id.clone()),
            workspace_strategy: None,
        },
        delivery_intent: None,
        steer_follow_up_of_run_id: None,
        restart_continuation_of_run_id: None,
        usage_limit_continuation_of_run_id: None,
        sender_thread_id: message["senderThreadId"].as_str().map(str::to_owned),
        linked_sender: message
            .get("linkedSender")
            .filter(|v| v.is_object())
            .cloned(),
        delegated_completion: message
            .get("delegatedCompletion")
            .filter(|v| v.is_object())
            .cloned(),
        title_seed: None,
        target_capabilities: None,
        notification: message
            .get("notification")
            .filter(|v| v.is_object())
            .cloned(),
        scheduled_task_id: message["scheduledTaskId"].as_str().map(str::to_owned),
        fresh_context: None,
        idle_compaction: None,
    };
    let mut effects = steer_into(tx, &dispatch, &target)?;
    // The item records that it came from the queue.
    let item_id = format!("turn-item:{}", dispatch.message_id);
    if let Some(mut item) = tx.entity(&c.thread_id, "turnItems", &item_id)? {
        item["inputIntent"] = json!("promoted_queued_to_steer");
        tx.append(
            Draft::new(&c.thread_id, "turn-item.updated", item)
                .run(Some(&c.target_run_id))
                .command(Some(&c.command_id)),
        )?;
    }
    effects.truncate(1);
    Ok(effects)
}

/// Moves a queued run to the front; the others follow in their order (`stopRunForQueuedCommand`).
fn queue_first(tx: &mut Tx<'_>, thread_id: &str, run: &Value) -> StoreResult<()> {
    let others = queued_runs(tx, thread_id)?
        .into_iter()
        .filter(|r| r["id"] != run["id"]);
    let positions = std::iter::once(run.clone()).chain(others).zip(1_u64..);
    for (mut run, position) in positions {
        if run["queuePosition"] == position {
            continue;
        }
        run["queuePosition"] = json!(position);
        let id = run["id"].as_str().unwrap_or_default().to_owned();
        tx.append(Draft::new(thread_id, "run.updated", run).run(Some(&id)))?;
    }
    Ok(())
}
