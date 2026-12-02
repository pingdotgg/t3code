//! Command handlers. Each one reads what it needs, appends its events, and returns the side
//! effects to run after the commit. To support a new command, add one function to its family's
//! module and one line in [`handler`].

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::shell::{ACTIVE_RUN_STATUSES, LIVE_RUN_STATUSES};
use crate::store::{Draft, StoreResult, Tx};

mod message;
mod organize;
mod preparation;
mod pull_requests;
mod queue;
mod request;
mod run;
mod settings;
mod stop;
mod thread;

pub(crate) use message::admit_launch;
pub(crate) use organize::is_delegated_completion;
pub(crate) use pull_requests::{pull_request_watch_checks_reopen, pull_request_watch_sync};
pub(crate) use queue::{
    Held, cancel_buffered_notifications, hold_queue, hold_queued, referenced_attachment_ids,
    release_unattended_holds,
};
pub(crate) use request::can_steer_delegated_wake;
pub(crate) use run::{
    IdleWrite, RunEnd, failure, finish_run, finish_run_as, latest_executed_run,
    next_runs_on_failed_provider, settle_provider_thread, start_next_queued,
};
pub(crate) use stop::{
    FORCE_STOP_REASON, interrupt_request, mark_stop_unresponsive, stop_thread_work,
    write_interrupt_result, write_provider_stop_reason,
};
pub use stop::{completed_without_result, provider_stop_reason_id};

use message::message_dispatch;
use organize::{
    thread_active_reorder, thread_auto_settle_set, thread_mark_unread, thread_pin,
    thread_pin_reorder, thread_settle, thread_snooze, thread_tag_set, thread_unpin,
    thread_unsettle, thread_unsnooze,
};
use preparation::{prepared_run_fail, prepared_run_release};
use pull_requests::{
    thread_issue_link, thread_pull_request_link, thread_pull_request_link_sync,
    thread_pull_request_sync, thread_pull_request_unlink, thread_pull_request_watch,
};
use queue::{
    queue_resume, queued_message_promote_to_steer, queued_run_cancel, queued_run_edit,
    queued_run_reorder, queued_run_start,
};
use request::{runtime_request_respond, thread_user_input_dismiss};
use settings::{
    provider_session_detach, provider_switch, thread_interaction_mode_set,
    thread_model_selection_set, thread_runtime_mode_set,
};
use stop::{run_interrupt, stop_subagent, thread_stop};
use thread::{
    thread_archive, thread_create, thread_created_record, thread_delete, thread_metadata_update,
    thread_title_regeneration_complete, thread_unarchive, thread_visit,
};

/// Work that touches a provider. Runs after the command's events are committed. Stored as an
/// outbox row (`outbox.rs`); the tag is the row's `effect_type`.
#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "type", rename_all_fields = "camelCase")]
pub(crate) enum Effect {
    /// Rolls a thread back to a checkpoint (`provider-thread.rollback`).
    #[serde(rename = "provider-thread.rollback")]
    Rollback(crate::rollback::RollbackRequest),
    /// Captures a run's checkpoint and finishes it (`checkpoint.capture`).
    #[serde(rename = "checkpoint.capture")]
    CaptureCheckpoint { thread_id: String, run_id: String },
    #[serde(rename = "provider-turn.start")]
    StartTurn { thread_id: String, run_id: String },
    /// Adds a message to a running turn. Falls back to the queue when the provider declines.
    #[serde(rename = "provider-turn.steer")]
    Steer {
        thread_id: String,
        run_id: String,
        message_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        command_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        model_selection: Option<Value>,
    },
    #[serde(rename = "provider-thread.rename")]
    RenameThread { thread_id: String, title: String },
    #[serde(rename = "provider-subagent.stop")]
    StopSubagent {
        thread_id: String,
        provider_session_id: String,
        provider_thread: Value,
        task_id: String,
    },
    #[serde(rename = "provider-turn.interrupt")]
    Interrupt { thread_id: String, run_id: String },
    /// Stop ended the run before the provider accepted its turn: the start still in flight is
    /// abandoned (T3 cancels `provider-turn.start`). Runs at once, outside the lane.
    #[serde(rename = "provider-turn.abandon-start")]
    AbandonStart { thread_id: String, run_id: String },
    /// Stop on a thread whose latest run settled while its background work still runs: the
    /// provider gets `interruptTurn` with `requestRuntimeRestart` for that settled turn.
    #[serde(rename = "provider-turn.stop-background-work")]
    StopBackgroundWork { thread_id: String, run_id: String },
    #[serde(rename = "runtime-request.respond")]
    Respond { thread_id: String, request: Value },
    /// Ends the provider session; a workspace move does this too. Its MCP credential is
    /// revoked when the process ends, and kept for the thread's next session while a shared
    /// process (Codex's `app-server`) still runs, as T3 does.
    #[serde(rename = "provider-session.detach")]
    CloseSession { thread_id: String },
    /// Ends every provider session of a deleted thread, the ones a fresh run moved aside too.
    #[serde(rename = "provider-session.detach-thread")]
    CloseThreadSessions { thread_id: String },
    /// Sends a model selection to the thread's running provider turn
    /// (`provider-session.apply-model-selection`). The provider applies what it can live; the
    /// rest waits for the next turn.
    #[serde(rename = "provider-session.apply-model-selection")]
    ApplyModelSelection { thread_id: String, selection: Value },
    /// Its outbox row outlives a server update, so each field a later build adds takes
    /// `#[serde(default)]`: a row stored before the field existed still decodes.
    /// `ids`: HTML renders as (owner thread, id). `attachment_ids`: files a queued edit
    /// dropped, removed unless the thread still names them (T3's `skipReferenced`).
    #[serde(rename = "attachment.cleanup")]
    CleanupAttachments {
        thread_id: String,
        #[serde(default)]
        ids: Vec<(String, String)>,
        #[serde(default)]
        attachment_ids: Vec<String>,
    },
    /// Tells the host a remote task of `thread_id` now owes its thread there a stop, so its
    /// follower runs again (T3's `RemoteDelegation.start` stream of `subagent.updated`).
    #[serde(rename = "delegated-task.remote-changed")]
    RemoteTaskChanged { thread_id: String, task_id: String },
    /// Tells the host a thread was archived, deleted or settled (its terminals close).
    #[serde(rename = "thread.closed")]
    ThreadClosed {
        thread_id: String,
        #[serde(deserialize_with = "close_reason")]
        reason: crate::ThreadClose,
    },
    /// Asks the title generator; answers with `thread.title.regeneration.complete`.
    #[serde(rename = "thread-title.generate")]
    GenerateTitle {
        thread_id: String,
        request_id: String,
        regenerate: bool,
    },
}

/// A close's reason as an outbox row stores it. A row from before closes named their
/// settlement holds the bare `"settled"`.
fn close_reason<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<crate::ThreadClose, D::Error> {
    let reason = Value::deserialize(deserializer)?;
    if reason == "settled" {
        return Ok(crate::ThreadClose::SettledUnnamed);
    }
    serde_json::from_value(reason).map_err(serde::de::Error::custom)
}

pub(crate) enum CommandError {
    /// The client asked for something this state does not allow. A typed `Fail`.
    Rejected(String),
    /// A send to an archived thread: T3 `ThreadManagementThreadArchivedError`, with its message.
    ThreadArchived(String),
    /// The store failed. A defect.
    Store(String),
}

impl From<String> for CommandError {
    fn from(message: String) -> Self {
        Self::Store(message)
    }
}

pub(crate) fn reject<T>(message: impl Into<String>) -> Result<T, CommandError> {
    Err(CommandError::Rejected(message.into()))
}

pub(crate) type Outcome = Result<Vec<Effect>, CommandError>;
pub(crate) type Handler = fn(&mut Tx<'_>, Value) -> Outcome;

pub(crate) fn handler(command_type: &str) -> Option<Handler> {
    Some(match command_type {
        "subagent.stop" => stop_subagent,
        "thread.create" => thread_create,
        "thread.created.record" => thread_created_record,
        "message.dispatch" => message_dispatch,
        "run.interrupt" => run_interrupt,
        "thread.stop" => thread_stop,
        "runtime-request.respond" => runtime_request_respond,
        "thread.archive" => thread_archive,
        "thread.unarchive" => thread_unarchive,
        "thread.delete" => thread_delete,
        "thread.visit" => thread_visit,
        "thread.metadata.update" => thread_metadata_update,
        "thread.runtime-mode.set" => thread_runtime_mode_set,
        "thread.interaction-mode.set" => thread_interaction_mode_set,
        "thread.model-selection.set" => thread_model_selection_set,
        "queued-run.start" => queued_run_start,
        "queued-run.cancel" => queued_run_cancel,
        "queued-run.reorder" => queued_run_reorder,
        "queued-run.edit" => queued_run_edit,
        "queue.resume" => queue_resume,
        "queued-message.promote-to-steer" => queued_message_promote_to_steer,
        "thread.settle" | "thread.auto-settle" => thread_settle,
        "thread.unsettle" => thread_unsettle,
        "thread.snooze" => thread_snooze,
        "thread.unsnooze" => thread_unsnooze,
        "thread.auto-settle.set" => thread_auto_settle_set,
        "thread.pin" => thread_pin,
        "thread.unpin" => thread_unpin,
        "thread.pin.reorder" => thread_pin_reorder,
        "thread.active.reorder" => thread_active_reorder,
        "thread.tag.set" => thread_tag_set,
        "thread.mark-unread" => thread_mark_unread,
        "thread.pull-request.link" => thread_pull_request_link,
        "thread.issue.link" | "thread.issue.unlink" => thread_issue_link,
        "thread.pull-request.unlink" => thread_pull_request_unlink,
        "thread.pull-request.watch" => thread_pull_request_watch,
        "thread.pull-request-link.sync" => thread_pull_request_link_sync,
        "thread.pull-request.sync" => thread_pull_request_sync,
        "thread.user-input.dismiss" => thread_user_input_dismiss,
        "provider-session.detach" => provider_session_detach,
        "provider.switch" => provider_switch,
        "thread.title.regeneration.complete" => thread_title_regeneration_complete,
        "delegated_task.request" => crate::families::delegated_task_request,
        "prepared-run.release" => prepared_run_release,
        "prepared-run.fail" => prepared_run_fail,
        "checkpoint.rollback" => crate::rollback::checkpoint_rollback,
        "thread.fork" => crate::fork::thread_fork,
        "thread.merge_back" => crate::merge_back::thread_merge_back,
        "delegated_task.wake-policy" => crate::families::wake_policy,
        "delegated_task.completion-delivery.acknowledge"
        | "delegated_task.completion-delivery.dispose" => crate::families::completion_delivery,
        _ => return None,
    })
}

/// Why a contract command this engine does not handle is refused. The client shows the text.
pub(crate) fn refusal(command_type: &str) -> &'static str {
    match command_type {
        "prepared-run.progress" | "prepared-run.retry" => {
            "Conn Server does not report or retry workspace preparation yet."
        }
        "thread.guest-share.close" | "thread.guest-message.dismiss" => {
            "Conn Server does not share threads with guests."
        }
        "notification.delivery.accept" => {
            "Conn Server does not deliver background notifications yet."
        }

        _ => "Conn Server does not support this command.",
    }
}

pub(super) fn decode<T: for<'de> Deserialize<'de>>(command: Value) -> Result<T, CommandError> {
    serde_json::from_value(command).or_else(|e| reject(format!("invalid command: {e}")))
}

/// `ModelSelection` decodes the legacy `{provider, model}` form to `{instanceId, model}`.
pub(crate) fn normalize_model_selection(selection: &Value) -> Value {
    let mut out = selection.clone();
    if out["instanceId"].is_null() && out["provider"].is_string() {
        out["instanceId"] = out["provider"].clone();
    }
    if let Some(map) = out.as_object_mut() {
        map.remove("provider");
    }
    out
}

pub(crate) fn live_thread(tx: &Tx<'_>, thread_id: &str) -> Result<Value, CommandError> {
    match tx.thread(thread_id)? {
        Some(thread) => Ok(thread),
        None => reject(format!("Thread {thread_id} does not exist.")),
    }
}

/// Live: active or queued. Only live runs can still end.
pub(crate) fn is_live(run: &Value) -> bool {
    LIVE_RUN_STATUSES.contains(&run["status"].as_str().unwrap_or(""))
}

/// Active: the run that owns the provider now (`isActiveRun` in `CommandPolicy.ts`).
pub(crate) fn is_active(run: &Value) -> bool {
    ACTIVE_RUN_STATUSES.contains(&run["status"].as_str().unwrap_or(""))
}

pub(crate) fn active_run(tx: &Tx<'_>, thread_id: &str) -> StoreResult<Option<Value>> {
    tx.active_run(thread_id)
}

/// A thread Stop or settlement can outlive the native run and its interrupt request.
/// Its committed receipt still holds a late steer or quota continuation for that attempt.
pub(super) fn thread_stopped_after_run_start(
    tx: &Tx<'_>,
    thread: &str,
    run: &str,
) -> StoreResult<bool> {
    tx.sql().query_row(
        "SELECT EXISTS(SELECT 1 FROM receipts WHERE owner_kind='thread' AND owner_id=?1 AND error IS NULL
           AND command_type IN ('thread.stop', 'thread.settle', 'thread.auto-settle')
           AND sequence >= (SELECT COALESCE(a.first_seq,r.first_seq) FROM entities r LEFT JOIN entities a
              ON a.thread_id=r.thread_id AND a.kind='attempts' AND a.id=json_extract(r.body,'$.activeAttemptId')
              WHERE r.thread_id=?1 AND r.kind='runs' AND r.id=?2))",
        rusqlite::params![thread,run], |row|row.get(0)).map_err(|e|e.to_string())
}

/// Queued runs in queue order: `queuePosition`, then ordinal. Position bookkeeping uses it.
pub(crate) fn queued_runs(tx: &Tx<'_>, thread_id: &str) -> StoreResult<Vec<Value>> {
    let mut runs: Vec<Value> = tx
        .entities_where(thread_id, "runs", "status", "queued")?
        .into_iter()
        .collect();
    runs.sort_by_key(|run| {
        let ordinal = run["ordinal"].as_u64().unwrap_or(0);
        (run["queuePosition"].as_u64().unwrap_or(ordinal), ordinal)
    });
    Ok(runs)
}

/// Queued runs in the order they start (`crate::queued_in_delivery_order`), as `conn_queue`
/// lists them.
pub(crate) fn queued_runs_in_delivery_order(
    tx: &Tx<'_>,
    thread_id: &str,
) -> StoreResult<Vec<Value>> {
    let runs = queued_runs(tx, thread_id)?;
    let mut completions = std::collections::HashSet::new();
    for run in &runs {
        if let Some(id) = run["userMessageId"].as_str()
            && tx
                .entity(thread_id, "messages", id)?
                .is_some_and(|m| !is_null(&m, "delegatedCompletion"))
        {
            completions.insert(id.to_owned());
        }
    }
    let ordered = crate::queued_in_delivery_order(runs.iter().collect(), |run| {
        run["userMessageId"]
            .as_str()
            .is_some_and(|id| completions.contains(id))
    });
    Ok(ordered.into_iter().cloned().collect())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ThreadOnly {
    thread_id: String,
}

/// Replaces fields of the thread record and records it as `event_type`.
pub(super) fn patch_thread(
    tx: &mut Tx<'_>,
    thread_id: &str,
    event_type: &'static str,
    bump_updated_at: bool,
    patch: impl FnOnce(&mut Value, &str),
) -> Result<(), CommandError> {
    patch_thread_for(tx, thread_id, event_type, bump_updated_at, None, patch)
}

/// [`patch_thread`] with the event filed under the command that wrote it.
pub(super) fn patch_thread_for(
    tx: &mut Tx<'_>,
    thread_id: &str,
    event_type: &'static str,
    bump_updated_at: bool,
    command_id: Option<&str>,
    patch: impl FnOnce(&mut Value, &str),
) -> Result<(), CommandError> {
    let mut thread = live_thread(tx, thread_id)?;
    let now = tx.now().to_owned();
    patch(&mut thread, &now);
    if bump_updated_at {
        thread["updatedAt"] = json!(now);
    }
    tx.append(
        Draft::new(thread_id, event_type, thread)
            .payload_instance()
            .command(command_id),
    )?;
    Ok(())
}

/// The thread record and the time of this write, for the field setters below.
pub(super) fn thread_patch(
    tx: &mut Tx<'_>,
    command: &Value,
    event_type: &'static str,
    patch: impl FnOnce(&mut Value, &str) -> Result<(), CommandError>,
) -> Outcome {
    let thread_id = command["threadId"].as_str().unwrap_or_default().to_owned();
    let mut thread = live_thread(tx, &thread_id)?;
    let now = tx.now().to_owned();
    patch(&mut thread, &now)?;
    // T3's `dispatchThreadMutation` records the event even when nothing changed (a re-pin keeps
    // `updatedAt`); a retry of the same command id is answered by its receipt instead.
    let cid = command["commandId"].as_str().map(str::to_owned);
    tx.append(
        Draft::new(&thread_id, event_type, thread)
            .command(cid.as_deref())
            .payload_instance(),
    )?;
    Ok(vec![])
}

/// T3's `dispatchThreadMutation` refuses settle, unsettle, snooze, unsnooze, auto-settle,
/// pin, unpin and both reorders on an archived thread before any other check of its own.
pub(super) fn refuse_archived(tx: &Tx<'_>, command: &Value) -> Result<(), CommandError> {
    let thread_id = command["threadId"].as_str().unwrap_or_default();
    if is_null(&live_thread(tx, thread_id)?, "archivedAt") {
        Ok(())
    } else {
        reject(format!("Thread {thread_id} is archived."))
    }
}

pub(super) fn is_null(thread: &Value, field: &str) -> bool {
    thread.get(field).is_none_or(Value::is_null)
}
