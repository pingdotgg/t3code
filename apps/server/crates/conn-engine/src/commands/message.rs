//! `message.dispatch`: a new message starts, queues or steers a run.

use conn_provider::goal::GoalCommand;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::store::{Draft, StoreResult, Tx};

use super::preparation::{WORKSPACE_PREPARATION_INPUT, preparation_item_id};
use super::queue::release_held;
use super::run::{failed_worktree_setup, latest_executed_run, worktree_setup_pending};
use super::stop::{interrupt_request, stop_run};
use super::{
    CommandError, Effect, Outcome, active_run, decode, is_active, is_null, live_thread,
    normalize_model_selection, queued_runs, reject, thread_stopped_after_run_start,
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct DispatchMode {
    #[serde(rename = "type")]
    pub(super) kind: String,
    pub(super) target_run_id: Option<String>,
    /// `defer_start` with a workspace: the run waits in `preparing` until
    /// `prepared-run.release` (T3's `workspacePreparation`).
    pub(super) workspace_strategy: Option<Value>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct MessageDispatch {
    pub(super) command_id: String,
    pub(super) thread_id: String,
    pub(super) message_id: String,
    pub(super) text: String,
    pub(super) attachments: Vec<Value>,
    pub(super) sender_thread_id: Option<String>,
    /// A linked environment's thread that sent this (`T3-Sender-Thread`).
    pub(super) linked_sender: Option<Value>,
    /// The delegated tasks whose results this wake carries.
    pub(super) delegated_completion: Option<Value>,
    pub(super) context: Option<Value>,
    pub(super) model_selection: Option<Value>,
    pub(super) created_by: String,
    pub(super) creation_source: String,
    pub(super) dispatch_mode: DispatchMode,
    pub(super) delivery_intent: Option<String>,
    pub(super) steer_follow_up_of_run_id: Option<String>,
    pub(super) restart_continuation_of_run_id: Option<String>,
    pub(super) usage_limit_continuation_of_run_id: Option<String>,
    pub(super) title_seed: Option<String>,
    /// A wake the server queued (`{ source, outcome, summary }`): shown as a notice.
    pub(super) notification: Option<Value>,
    /// The scheduled task whose run sent this message.
    pub(super) scheduled_task_id: Option<String>,
    /// Start a new provider conversation without the thread's earlier context. Never steers.
    pub(super) fresh_context: Option<bool>,
    /// The server's own `/compact` before a prompt cache expires (`IdleCompactionService`).
    pub(super) idle_compaction: Option<String>,
    /// The run's provider instance's capabilities, which the engine adds before the command
    /// reaches its handler (`ensureContextHandoff` for a provider switch).
    pub(super) target_capabilities: Option<Value>,
}

/// How a message reaches the thread, after the busy-thread rules.
enum Delivery {
    Start,
    Queue { first: bool },
    Steer(Value),
}

/// `resolveDeliveryIntent` in `CommandPolicy.ts`, for one provider that may or may not steer:
/// we steer into a running provider turn and let the provider decline (then it queues).
fn delivery(
    tx: &Tx<'_>,
    c: &mut MessageDispatch,
    goal: Option<&GoalCommand>,
) -> Result<(Delivery, Option<Value>), CommandError> {
    let active = active_run(tx, &c.thread_id)?;
    let Some(active) = active else {
        return Ok((Delivery::Start, None));
    };
    // A steer the provider declined waits first in line: it was meant for this turn.
    if c.steer_follow_up_of_run_id.is_some() {
        return Ok((Delivery::Queue { first: true }, None));
    }
    let turn_running = |run: &Value| -> StoreResult<bool> {
        Ok(run["status"] == "running"
            && tx
                .entities_where(&c.thread_id, "providerTurns", "status", "running")?
                .iter()
                .any(|turn| turn["nodeId"] == run["rootNodeId"]))
    };
    let steer_target = match c.dispatch_mode.kind.as_str() {
        "steer_active" | "restart_active" => {
            let target_id = c.dispatch_mode.target_run_id.clone().unwrap_or_default();
            match tx.entity(&c.thread_id, "runs", &target_id)? {
                Some(target) if is_active(&target) => Some(target),
                // The target ended: the message starts a turn, or queues behind the new one.
                Some(target) if target["status"] == "completed" => None,
                Some(target) => {
                    return reject(format!(
                        "Target run {target_id} is {} and cannot be steered.",
                        target["status"].as_str().unwrap_or("unknown")
                    ));
                }
                None => return reject(format!("Run {target_id} does not exist.")),
            }
        }
        "start_immediately" => match c.delivery_intent.as_deref() {
            Some("steer" | "restart" | "auto") => Some(active.clone()),
            _ => None,
        },
        _ => None,
    };
    if let Some(goal) = goal {
        let target = match c.dispatch_mode.kind.as_str() {
            "queue_after_active" if c.delivery_intent.is_some() => Some(active),
            _ => steer_target.clone(),
        };
        if let Some(target) = target {
            let stops = goal_stops_run(tx, &c.thread_id, goal, &target)?;
            // A goal stays its own run: never a steer, now or once the turn runs.
            c.dispatch_mode = DispatchMode {
                kind: "queue_after_active".into(),
                target_run_id: None,
                workspace_strategy: None,
            };
            return Ok(if stops {
                (Delivery::Queue { first: true }, Some(target))
            } else {
                (Delivery::Queue { first: false }, None)
            });
        }
    }
    // A steer on another instance cannot join the running turn: it restarts there, with the
    // conversation (`selectionMustApplyNow` in `dispatchMessage`).
    let requested = match &c.model_selection {
        Some(selection) => selection["instanceId"].clone(),
        None => tx
            .thread(&c.thread_id)?
            .map_or(Value::Null, |t| t["modelSelection"]["instanceId"].clone()),
    };
    let switches = steer_target
        .as_ref()
        .is_some_and(|t| requested.is_string() && t["providerInstanceId"] != requested);
    let restart = switches
        || c.dispatch_mode.kind == "restart_active"
        || c.delivery_intent.as_deref() == Some("restart");
    Ok(match steer_target {
        // Interrupt-and-restart: the message goes first in the queue and the turn stops.
        Some(target) if restart => (Delivery::Queue { first: true }, Some(target)),
        Some(target) if turn_running(&target)? => (Delivery::Steer(target), None),
        _ => (Delivery::Queue { first: false }, None),
    })
}

/// `validateReusableThread` in T3's `ThreadLaunchService`: a launch may reuse only an empty,
/// active thread of its own project.
fn check_reusable(tx: &Tx<'_>, thread_id: &str, project_id: &str) -> Result<(), CommandError> {
    let thread = live_thread(tx, thread_id)?;
    if thread["projectId"] != project_id
        || !thread["archivedAt"].is_null()
        || !thread["deletedAt"].is_null()
        || is_used(tx, thread_id)?
    {
        return reject(
            "Only an empty active thread in the target project can change workspace during launch.",
        );
    }
    Ok(())
}

/// A thread with a message or a run: what `expectedEmpty` and `onlyIfUnused` read.
pub(super) fn is_used(tx: &Tx<'_>, thread_id: &str) -> Result<bool, CommandError> {
    Ok(tx.has(thread_id, "messages")? || tx.has(thread_id, "runs")?)
}

/// `exceededDispatchModeLimit` and `OrchestratorThreadAboveModeLimitError`.
fn refuse_above_mode_limit(
    thread_id: &str,
    thread: &Value,
    limit: &Value,
) -> Result<(), CommandError> {
    use conn_support::modes::{interaction_rank, runtime_rank};
    let mode = |v: &Value, key: &str| v[key].as_str().unwrap_or_default().to_owned();
    let (runtime, interaction) = (mode(thread, "runtimeMode"), mode(thread, "interactionMode"));
    let code = if runtime_rank(&runtime) > runtime_rank(&mode(limit, "runtimeMode")) {
        "runtime_mode_escalation_denied"
    } else if interaction_rank(&interaction) > interaction_rank(&mode(limit, "interactionMode")) {
        "interaction_mode_escalation_denied"
    } else {
        return Ok(());
    };
    // Starts with its code, as `families::MODE_REFUSALS` reads it.
    reject(format!(
        "{code}: Thread {thread_id} now runs in {runtime}/{interaction} mode, above what this caller may change."
    ))
}

/// A launch's own checks, run in its command's write before the decision. T3 runs them in
/// `ThreadLaunchService` (`validateReusableThread`, the project check, `DispatchModeLimit`),
/// outside the orchestrator: a refusal here is no outcome of the command, so it records no
/// receipt and the launch id stays usable.
pub(crate) fn admit_launch(tx: &Tx<'_>, command: &Value) -> Result<(), CommandError> {
    let Some(thread_id) = command["threadId"].as_str() else {
        return Ok(());
    };
    if let Some(project) = command["launchProjectId"].as_str()
        && live_thread(tx, thread_id)?["projectId"] != project
    {
        return reject("Project identity changed.");
    }
    if let Some(project) = command["reuseProjectId"].as_str() {
        check_reusable(tx, thread_id, project)?;
    }
    // The checkout the launch's claim recorded: T3 carries the workspace with the accepted
    // message, so a reuse that rebound the thread meanwhile does not move this one.
    if let Some(checkout) = command.get("launchCheckout").filter(|c| c.is_object())
        && live_thread(tx, thread_id)?["worktreePath"] != checkout["worktreePath"]
    {
        return reject("The thread's checkout changed during the launch.");
    }
    if let Some(limit) = command.get("modeLimit").filter(|l| l.is_object()) {
        refuse_above_mode_limit(thread_id, &live_thread(tx, thread_id)?, limit)?;
    }
    Ok(())
}

/// `isNativeMaintenanceCommand`: compaction and sign-out, which take no steering input.
pub(super) fn is_native_maintenance(message: &Value) -> bool {
    let text =
        conn_support::text::js_trim(message["text"].as_str().unwrap_or_default()).to_lowercase();
    message["attachments"].as_array().is_none_or(Vec::is_empty)
        && matches!(text.as_str(), "/compact" | "/logout")
}

/// `goalDriverFor` and `ensureGoalCommandSupported`: the `/goal` in a message sent to
/// `instance`, when that provider runs native goals. A control it cannot run is refused.
pub(super) fn native_goal(
    tx: &Tx<'_>,
    text: &str,
    has_attachments: bool,
    instance: &str,
) -> Result<Option<GoalCommand>, CommandError> {
    let Some(goal) = conn_provider::goal::parse_command(text, has_attachments) else {
        return Ok(None);
    };
    match tx.driver(instance).as_deref() {
        Some("claudeAgent") if matches!(goal, GoalCommand::Pause | GoalCommand::Resume) => {
            reject("Claude goals cannot be paused or resumed. Send /goal clear to remove the goal.")
        }
        Some("codex" | "claudeAgent") => Ok(Some(goal)),
        _ => Ok(None),
    }
}

/// The goal rule of `dispatchMessage` and `promoteQueuedMessageToSteer` for a native `/goal`
/// aimed at `target`: whether it stops the run (`goalCommandStopsActiveRun`), from the goal on
/// the run's provider thread. A run that is only finishing is never stopped, nor a compaction
/// or sign-out.
pub(super) fn goal_stops_run(
    tx: &Tx<'_>,
    thread_id: &str,
    goal: &GoalCommand,
    target: &Value,
) -> Result<bool, CommandError> {
    let provider_thread = match target["providerThreadId"].as_str() {
        Some(id) => tx.entity(thread_id, "providerThreads", id)?,
        None => None,
    };
    let live = matches!(
        target["status"].as_str(),
        Some("preparing" | "starting" | "running")
    );
    let goal_status = provider_thread
        .as_ref()
        .and_then(|pt| pt["goal"]["status"].as_str());
    let maintenance = match target["userMessageId"].as_str() {
        Some(id) => tx
            .entity(thread_id, "messages", id)?
            .is_some_and(|m| is_native_maintenance(&m)),
        None => false,
    };
    Ok(live && goal.stops_active_run(goal_status) && !maintenance)
}

pub(crate) fn message_dispatch(tx: &mut Tx<'_>, command: Value) -> Outcome {
    if let Some(limited) = command["usageLimitContinuationOfRunId"].as_str() {
        let tid = command["threadId"].as_str().unwrap_or_default();
        let row = crate::shell::thread_shell(tx, tid)?;
        let now = crate::time::millis_from_iso(tx.now()).unwrap_or_default();
        let eligible = crate::limit_recovery::command(&row, now, false, false);
        if row["latestRunId"] != limited
            || !eligible.as_ref().is_some_and(|c| {
                c["type"] == "message.dispatch"
                    && c["usageLimitRecoveryRequestId"] == command["usageLimitRecoveryRequestId"]
            })
            || !tx
                .entity(tid, "runs", limited)?
                .is_some_and(|r| r["providerInstanceId"] == row["providerInstanceId"])
        {
            // A snooze can land between the deadline and delivery. Give its next wake a
            // fresh identity, otherwise this command receipt would suppress it permanently.
            if row["limitRecovery"]["autoResume"] == true
                && row["limitRecovery"]["runId"] == limited
                && row["limitRecovery"]["requestId"] == command["usageLimitRecoveryRequestId"]
                && row["snoozedUntil"]
                    .as_str()
                    .and_then(crate::time::millis_from_iso)
                    .is_some_and(|until| until > now)
                && let Some(mut thread) = tx.thread(tid)?
            {
                thread["limitRecovery"]["requestId"] = command["commandId"].clone();
                tx.append(
                    Draft::new(tid, "thread.metadata-updated", thread)
                        .command(command["commandId"].as_str()),
                )?;
            }
            return Ok(vec![]);
        }
    }
    let mut c: MessageDispatch = decode(command)?;
    // `Orchestrator.ts:7283` and `:7300`: only the server queues a notice or a delegated result.
    let agent = c.created_by == "agent";
    if c.notification.is_some()
        && !(agent && matches!(c.creation_source.as_str(), "server" | "provider"))
    {
        return reject("Notifications must be server- or provider-created queued messages.");
    }
    if c.delegated_completion.is_some() && !(agent && c.creation_source == "server") {
        return reject("Delegated completion delivery must be a server-created queued message.");
    }
    let thread = live_thread(tx, &c.thread_id)?;
    // `sendToThread`'s archive guard for a schedule's or an agent's send, checked again in the
    // write that admits the message: an archive that landed after the caller read the thread
    // still keeps it out. T3 checks only before dispatch; this closes that window.
    if (c.scheduled_task_id.is_some() || (c.created_by == "agent" && c.creation_source == "mcp"))
        && let Some(refusal) = crate::send_refusal(&thread)
    {
        return Err(CommandError::ThreadArchived(refusal));
    }
    let fresh = c.fresh_context == Some(true);
    if fresh {
        fresh_context_allowed(tx, &c, &thread)?;
        // A fresh start never joins a running turn (`dispatchMessage`).
        if matches!(
            c.dispatch_mode.kind.as_str(),
            "steer_active" | "restart_active"
        ) {
            c.dispatch_mode = DispatchMode {
                kind: "queue_after_active".into(),
                target_run_id: None,
                workspace_strategy: None,
            };
        }
    }
    // A user's fresh send supersedes a pending fork, or the next send would bring the
    // parent's context back; a schedule's is a side conversation and was refused above.
    if fresh && let Some(mut transfer) = crate::fork::pending_fork(tx, &c.thread_id)? {
        transfer["status"] = json!("superseded");
        transfer["error"] = json!("Superseded by a fresh session.");
        transfer["updatedAt"] = json!(tx.now());
        tx.append(
            Draft::new(&c.thread_id, "context-transfer.updated", transfer)
                .command(Some(&c.command_id)),
        )?;
    }
    let fork = crate::fork::decide_fork_execution(
        tx,
        &thread,
        c.model_selection
            .as_ref()
            .unwrap_or(&thread["modelSelection"])["instanceId"]
            .as_str()
            .unwrap_or_default(),
        c.target_capabilities.as_ref(),
        &c.command_id,
    )?;
    if !matches!(
        c.dispatch_mode.kind.as_str(),
        "start_immediately"
            | "queue_after_active"
            | "defer_start"
            | "steer_active"
            | "restart_active"
    ) {
        return reject(format!(
            "Conn Server does not support dispatch mode `{}` yet.",
            c.dispatch_mode.kind
        ));
    }
    // The service checked idleness before this command; a run or a delegated result that
    // landed since makes the thread busy, and that turn refreshes the cache anyway
    // (`Orchestrator.ts:7027`). A result is undelivered while its wake message is pending.
    if c.idle_compaction.as_deref() == Some("beforeCacheExpires")
        && (tx
            .entities(&c.thread_id, "runs")?
            .iter()
            .any(|run| run["status"] == "queued" || is_active(run))
            || tx
                .entities(&c.thread_id, "subagents")?
                .iter()
                .any(crate::families::completion_undelivered))
    {
        return Ok(vec![]);
    }
    // After a failed or stopped worktree setup, work waits for a worktree rather than start
    // in the project checkout (`worktreeMissingRun`).
    let worktree_missing = matches!(
        c.dispatch_mode.kind.as_str(),
        "queue_after_active" | "start_immediately"
    ) && active_run(tx, &c.thread_id)?.is_none()
        && is_null(&thread, "worktreePath")
        && latest_executed_run(tx, &c.thread_id)?.is_some_and(|run| failed_worktree_setup(&run));
    let instance = normalize_model_selection(
        c.model_selection
            .as_ref()
            .unwrap_or(&thread["modelSelection"]),
    )["instanceId"]
        .as_str()
        .unwrap_or_default()
        .to_owned();
    let goal = native_goal(tx, &c.text, !c.attachments.is_empty(), &instance)?;
    // A native steer can resolve after Stop has finished its source run and held the queue.
    let hold_follow_up = match c.steer_follow_up_of_run_id.as_deref() {
        Some(source) => thread_stopped_after_run_start(tx, &c.thread_id, source)?,
        None => false,
    };
    let (delivery, interrupt) = if hold_follow_up {
        (Delivery::Queue { first: true }, None)
    } else {
        delivery(tx, &mut c, goal.as_ref())?
    };
    if let Delivery::Steer(target) = delivery {
        return steer_into(tx, &c, &target);
    }
    let delivery = match delivery {
        Delivery::Start if worktree_missing => Delivery::Queue { first: false },
        other => other,
    };
    let setup_pending = worktree_setup_pending(tx, &c.thread_id)?;
    // A client send releases a queue that Stop or a failure held; server messages, such as
    // an async answer, scheduled tasks and steer follow-ups do not (`sentByUserFromClient`).
    if c.created_by == "user"
        && matches!(c.creation_source.as_str(), "web" | "mobile")
        && c.steer_follow_up_of_run_id.is_none()
        && c.scheduled_task_id.is_none()
        && !setup_pending
    {
        release_held(tx, &c.thread_id)?;
    }
    let queued = matches!(delivery, Delivery::Queue { .. });
    let preparation = (c.dispatch_mode.kind == "defer_start" && !queued && interrupt.is_none())
        .then(|| c.dispatch_mode.workspace_strategy.clone())
        .flatten();
    let ordinal = tx.next_run_ordinal(&c.thread_id)?;
    let run_id = format!("run:{}:{ordinal}", c.thread_id);
    let root = format!("node:{run_id}:root");
    let model = normalize_model_selection(
        c.model_selection
            .as_ref()
            .unwrap_or(&thread["modelSelection"]),
    );
    // A fresh run starts a new provider thread when it runs.
    let mut provider_thread_id = if fresh {
        Value::Null
    } else {
        thread["activeProviderThreadId"].clone()
    };
    let now = tx.now().to_owned();
    let cid = Some(c.command_id.as_str());
    // A run on another instance than the conversation's carries its history there. A queued
    // run decides when it starts (`start_next_queued`).
    let from = if fresh || queued {
        None
    } else {
        crate::provider_handoff::conversation_instance(tx, &thread, c.notification.is_some())?
    };
    let created_by = json!(c.created_by);
    let place = crate::provider_handoff::Place {
        thread_id: &c.thread_id,
        run_id: &run_id,
        root_node_id: &root,
        ordinal,
        model_selection: &model,
        created_by: &created_by,
        requires_full: !crate::merge_back::pending(tx, &c.thread_id)?.is_empty(),
        queued: false,
        now: &now,
    };
    if thread["lineage"]["sideChat"] == true
        && !fresh
        && let Some(transfer) = crate::fork::pending_fork(tx, &c.thread_id)?
        && transfer["sourcePoint"]["runId"].is_string()
        && !tx
            .entities(&c.thread_id, "contextHandoffs")?
            .iter()
            .any(|h| h["strategy"] == "manual_context" && h["transferId"] == transfer["id"])
    {
        let note = crate::provider_handoff::side_chat_note(tx, &place, &transfer)?;
        tx.append(
            Draft::new(&c.thread_id, "context-handoff.updated", note)
                .run(Some(&run_id))
                .command(cid),
        )?;
    }
    let switch = match (&fork, from) {
        (crate::fork::ForkExecution::Portable(pending), _) => Some(
            crate::provider_handoff::prepare_fork(tx, &thread, &place, pending)?,
        ),
        (_, Some(from)) if from != model["instanceId"] => {
            crate::provider_handoff::prepare(tx, &thread, &place)?
        }
        _ => None,
    };
    if let Some(switch) = &switch {
        if let Some(capabilities) = &c.target_capabilities {
            switch.ensure_supported(
                capabilities,
                model["instanceId"].as_str().unwrap_or_default(),
                &c.command_id,
            )?;
        }
        provider_thread_id = switch.provider_thread_id.clone();
    }
    let draft = |event_type, payload| {
        Draft::new(&c.thread_id, event_type, payload)
            .run(Some(&run_id))
            .node(Some(&root))
            .command(cid)
    };
    let merge_back = crate::merge_back::consume(
        tx,
        &crate::merge_back::RunPlace {
            thread_id: &c.thread_id,
            run_id: &run_id,
            root_node_id: &root,
            ordinal,
            provider_thread_id: &provider_thread_id,
            model_selection: &model,
            queued,
            fresh,
            now: &now,
        },
    )?;

    let queue_position = match delivery {
        Delivery::Queue { first: true } => {
            // Earlier declined steers stay together in send order, ahead of ordinary messages.
            // New declined steers persist `steerFollowUpOfRunId` on the run; the legacy dispatch
            // receipt lookup covers pre-existing queued runs.
            let mut insert_at = 1;
            let mut leading_steers = c.steer_follow_up_of_run_id.is_some();
            for mut run in queued_runs(tx, &c.thread_id)? {
                let position = run["queuePosition"].as_u64().unwrap_or(1);
                if leading_steers && is_declined_steer_run(tx, &run)? {
                    insert_at = position + 1;
                    continue;
                }
                leading_steers = false;
                run["queuePosition"] = json!(position + 1);
                let id = run["id"].as_str().unwrap_or_default().to_owned();
                tx.append(
                    Draft::new(&c.thread_id, "run.updated", run)
                        .run(Some(&id))
                        .command(cid),
                )?;
            }
            json!(insert_at)
        }
        Delivery::Queue { first: false } => {
            let last = queued_runs(tx, &c.thread_id)?
                .last()
                .and_then(|run| run["queuePosition"].as_u64().or(run["ordinal"].as_u64()))
                .unwrap_or(0);
            json!(last + 1)
        }
        _ => Value::Null,
    };
    // A provider result arriving while a held queue waits still drains, unless Stop reached
    // the active run (`wakeSkipsHold`): it replays output the CLI already produced.
    let wake_skips_hold = c.created_by == "agent"
        && c.creation_source == "provider"
        && !setup_pending
        && match active_run(tx, &c.thread_id)? {
            Some(active) => {
                interrupt_request(tx, &c.thread_id, active["id"].as_str().unwrap_or_default())?
                    .is_none()
            }
            None => false,
        };
    let held = worktree_missing
        || hold_follow_up
        || (queued
            && !wake_skips_hold
            && queued_runs(tx, &c.thread_id)?
                .iter()
                .any(|r| r["queueHeld"] == true));
    let mut run = json!({
        "id": run_id,
        "threadId": c.thread_id,
        "ordinal": ordinal,
        "providerInstanceId": model["instanceId"],
        "modelSelection": model,
        "providerThreadId": provider_thread_id,
        "userMessageId": c.message_id,
        "rootNodeId": root,
        "activeAttemptId": null,
        "status": if queued {
            "queued"
        } else if preparation.is_some() {
            "preparing"
        } else {
            "starting"
        },
        "queuePosition": queue_position,
        "requestedAt": now,
        "startedAt": null,
        "completedAt": null,
        "checkpointId": null,
        "contextHandoffId": switch
            .as_ref()
            .map(|s| &s.handoff)
            .or(merge_back.as_ref().map(|m| &m.handoff))
            .map(|h| h["id"].clone()),
    });
    if held {
        run["queueHeld"] = json!(true);
    }
    if let Some(strategy) = &preparation {
        run["workspacePreparation"] = strategy.clone();
    }
    if fresh {
        run["freshContext"] = json!(true);
    }
    // An explicit steer into a turn whose provider turn is not running yet waits as a queued
    // run and becomes a steer once it runs (`deliverDeferredSteers`).
    let explicit_steer = c.dispatch_mode.kind == "steer_active"
        || (c.dispatch_mode.kind == "start_immediately"
            && c.delivery_intent.as_deref() == Some("steer"));
    if matches!(delivery, Delivery::Queue { first: false })
        && explicit_steer
        && c.steer_follow_up_of_run_id.is_none()
        && let Some(target) = active_run(tx, &c.thread_id)?
    {
        run["steerWhenReadyRunId"] = target["id"].clone();
    }
    if let Some(source) = &c.steer_follow_up_of_run_id {
        run["steerFollowUpOfRunId"] = json!(source);
    }
    if let Some(source) = &c.restart_continuation_of_run_id {
        run["restartContinuationOfRunId"] = json!(source);
    }
    if let Some(source) = &c.usage_limit_continuation_of_run_id {
        run["usageLimitContinuationOfRunId"] = json!(source);
    }
    // A recovery continues the delegated task of the original run.
    let continued = match c
        .restart_continuation_of_run_id
        .as_ref()
        .or(c.usage_limit_continuation_of_run_id.as_ref())
    {
        Some(source) => tx.entity(&c.thread_id, "runs", source)?,
        None if c.sender_thread_id.as_deref() == Some(c.thread_id.as_str()) => {
            active_run(tx, &c.thread_id)?
        }
        None => None,
    };
    if let Some(task) = continued.as_ref().map(|r| &r["delegatedTaskId"])
        && task.is_string()
    {
        run["delegatedTaskId"] = task.clone();
    }
    if let Some(switch) = &switch {
        switch.append_records(tx, &c.thread_id, &run_id, cid)?;
    }
    if let Some(merge_back) = &merge_back {
        crate::merge_back::append_records(
            tx,
            merge_back,
            &run_id,
            cid,
            &c.thread_id,
            model["instanceId"].as_str(),
        )?;
    }
    tx.append(draft("run.created", run))?;
    tx.append(draft(
        "node.updated",
        json!({
            "id": root,
            "threadId": c.thread_id,
            "runId": run_id,
            "parentNodeId": null,
            "rootNodeId": root,
            "kind": "root_turn",
            "status": "pending",
            "countsForRun": true,
            "providerThreadId": provider_thread_id,
            "providerTurnId": null,
            "nativeItemRef": null,
            "runtimeRequestId": null,
            "checkpointScopeId": null,
            "startedAt": null,
            "completedAt": null,
        }),
    ))?;
    let mut message = json!({
        "createdBy": c.created_by,
        "creationSource": c.creation_source,
        "id": c.message_id,
        "threadId": c.thread_id,
        "runId": run_id,
        "nodeId": root,
        "role": "user",
        "text": c.text,
        "attachments": c.attachments,
        "streaming": false,
        "createdAt": now,
        "updatedAt": now,
    });
    if let Some(context) = &c.context {
        message["context"] = context.clone();
    }
    if let Some(notification) = &c.notification {
        message["notification"] = notification.clone();
    }
    // A scheduled run's message names its task; the client's timeline marks it.
    if let Some(task) = &c.scheduled_task_id {
        message["scheduledTaskId"] = json!(task);
        // An unpinned scheduled run follows the thread's selection (`Orchestrator.ts`).
        if c.model_selection.is_none() {
            message["followsThreadSelection"] = json!(true);
        }
    }
    sender_fields(&mut message, &c);
    if let Some(mode) = &c.idle_compaction {
        message["idleCompaction"] = json!(mode);
    }
    // One handoff item per run: the merge-back's, with the switch's sources when both.
    let handoff_item = match (&merge_back, &switch) {
        (Some(merge_back), Some(switch)) => {
            let mut item = merge_back.turn_item.clone();
            let (instances, selections) = switch.sources();
            item["fromProviderInstanceIds"] = instances;
            item["fromModelSelections"] = selections;
            Some(item)
        }
        (Some(merge_back), None) => Some(merge_back.turn_item.clone()),
        (None, Some(switch)) => Some(switch.turn_item.clone()),
        (None, None) => None,
    };
    if let Some(item) = handoff_item {
        tx.append(draft("turn-item.updated", item))?;
    }
    tx.append(draft("message.updated", message))?;
    crate::families::record_follow_up(
        tx,
        &crate::families::FollowUpSource {
            command_id: &c.command_id,
            thread_id: &c.thread_id,
            run_id: &run_id,
            text: &c.text,
            created_by: &c.created_by,
            creation_source: &c.creation_source,
            sender_thread_id: c.sender_thread_id.as_deref(),
            notification: c.notification.as_ref(),
            excluded: c.scheduled_task_id.is_some() || c.restart_continuation_of_run_id.is_some(),
        },
    )?;
    let item_id = format!("turn-item:{}", c.message_id);
    let existing_item = tx.entity(&c.thread_id, "turnItems", &item_id)?;
    if queued {
        // A queued message has no turn item until its run starts (`Orchestrator.ts`), except a
        // declined steer, whose item already shows and now waits in the queue.
        if let Some(mut item) = existing_item {
            item["runId"] = json!(run_id);
            item["nodeId"] = json!(root);
            item["inputIntent"] = json!("queued_turn");
            item["status"] = json!("pending");
            item["completedAt"] = Value::Null;
            item["updatedAt"] = json!(now);
            tx.append(draft("turn-item.updated", item))?;
        }
    } else {
        let item = user_message_item(
            &c,
            &run_id,
            &root,
            &provider_thread_id,
            ordinal,
            "turn_start",
            &now,
        );
        let item_ordinal = item["ordinal"].as_u64().unwrap_or(0);
        tx.append(draft("turn-item.updated", item))?;
        if preparation.is_some() {
            tx.append(draft(
                "turn-item.updated",
                json!({
                    "id": preparation_item_id(&run_id), "threadId": c.thread_id, "runId": run_id,
                    "nodeId": root, "providerThreadId": provider_thread_id, "providerTurnId": null,
                    "nativeItemRef": null, "parentItemId": null, "ordinal": item_ordinal + 1,
                    "status": "running", "title": WORKSPACE_PREPARATION_INPUT, "startedAt": now,
                    "completedAt": null, "updatedAt": now, "type": "command_execution",
                    "input": WORKSPACE_PREPARATION_INPUT,
                }),
            ))?;
        }
    }
    let seed = match c.title_seed.as_deref().map(str::trim) {
        // A rename before the first message keeps that name (#38683).
        Some(seed)
            if !seed.is_empty()
                && thread["titleRenamed"] != json!(true)
                && tx.count(&c.thread_id, "messages")? == 1 =>
        {
            Some(seed)
        }
        _ => None,
    };
    let mut effects = vec![];
    if let Some(seed) = seed {
        let mut thread = thread;
        thread["title"] = json!(seed);
        if tx.generates_titles {
            thread["titleRegeneration"] = json!({"requestId": c.command_id, "startedAt": now});
            effects.push(Effect::GenerateTitle {
                thread_id: c.thread_id.clone(),
                request_id: c.command_id.clone(),
                regenerate: false,
            });
        }
        tx.append(
            Draft::new(&c.thread_id, "thread.metadata-updated", thread)
                .command(cid)
                .payload_instance(),
        )?;
    }
    if let Some(target) = interrupt {
        // A run stopped before its provider started also abandons that start, and the
        // restart's message starts at once (T3's queued command path).
        effects.extend(stop_run(tx, &c.thread_id, &target, None, false)?);
    } else if !queued && preparation.is_none() {
        effects.push(Effect::StartTurn {
            thread_id: c.thread_id.clone(),
            run_id,
        });
    }
    Ok(effects)
}

/// Who sent a message: a thread here, a linked environment's thread, a delegated result.
fn sender_fields(message: &mut Value, c: &MessageDispatch) {
    if let Some(sender) = &c.sender_thread_id {
        message["senderThreadId"] = json!(sender);
    }
    if let Some(sender) = &c.linked_sender {
        message["linkedSender"] = sender.clone();
    }
    if let Some(completion) = &c.delegated_completion {
        message["delegatedCompletion"] = completion.clone();
    }
}

fn user_message_item(
    c: &MessageDispatch,
    run_id: &str,
    root: &str,
    provider_thread_id: &Value,
    ordinal: u64,
    intent: &str,
    now: &str,
) -> Value {
    let mut item = json!({
        "id": format!("turn-item:{}", c.message_id),
        "threadId": c.thread_id,
        "runId": run_id,
        "nodeId": root,
        "providerThreadId": provider_thread_id,
        "providerTurnId": null,
        "nativeItemRef": null,
        "parentItemId": null,
        "ordinal": ordinal * 1_000_000 + 1,
        "status": "completed",
        "title": null,
        "startedAt": now,
        "completedAt": now,
        "updatedAt": now,
        "createdBy": c.created_by,
        "creationSource": c.creation_source,
        "type": "user_message",
        "messageId": c.message_id,
        "inputIntent": intent,
        "text": c.text,
        "attachments": c.attachments,
    });
    if let Some(context) = &c.context {
        item["context"] = context.clone();
    }
    if let Some(task) = &c.scheduled_task_id {
        item["scheduledTaskId"] = json!(task);
    }
    if let Some(sender) = &c.sender_thread_id {
        item["senderThreadId"] = json!(sender);
    }
    if let Some(sender) = &c.linked_sender {
        item["linkedSender"] = sender.clone();
    }
    if c.fresh_context == Some(true) {
        item["freshContext"] = json!(true);
    }
    match &c.notification {
        Some(notification) => as_notice(item, notification),
        None => item,
    }
}

/// The turn item of a message that carries a `notification`: the client shows a notice with
/// its source, outcome and summary instead of a user message (`notificationTurnItem`).
pub(super) fn as_notice(mut item: Value, notification: &Value) -> Value {
    if let Value::Object(fields) = &mut item {
        for key in [
            "createdBy",
            "creationSource",
            "messageId",
            "inputIntent",
            "text",
            "attachments",
            "context",
        ] {
            fields.remove(key);
        }
        fields.insert("type".into(), json!("notification"));
        for key in ["source", "outcome", "summary"] {
            fields.insert(key.into(), notification[key].clone());
        }
    }
    item
}

/// The provider thread a queued run starts on: none for a fresh run (it makes a new one).
pub(super) fn queued_provider_thread(run: &Value, thread: &Value) -> Value {
    if run["freshContext"] == true {
        Value::Null
    } else {
        thread["activeProviderThreadId"].clone()
    }
}

/// T3's refusals of a fresh start (`dispatchMessage`): not a schedule's while a fork is still
/// being applied (a user's supersedes the fork), and not while the current session runs background work that a new session would
/// end, unless a schedule sent it (nobody is there to wait or press Stop).
fn fresh_context_allowed(
    tx: &Tx<'_>,
    c: &MessageDispatch,
    thread: &Value,
) -> Result<(), CommandError> {
    if !crate::merge_back::pending(tx, &c.thread_id)?.is_empty() {
        return reject("Send a message without /clear to apply the merged context first.");
    }
    if c.scheduled_task_id.is_some() && crate::fork::pending_fork(tx, &c.thread_id)?.is_some() {
        return reject("A fresh session can't start while a fork or merge is still being applied.");
    }
    if c.scheduled_task_id.is_some() {
        return Ok(());
    }
    let Some(active) = thread["activeProviderThreadId"].as_str() else {
        return Ok(());
    };
    let Some(active) = tx.entity(&c.thread_id, "providerThreads", active)? else {
        return Ok(());
    };
    let session = &active["providerSessionId"];
    let busy = tx
        .entities(&c.thread_id, "providerThreads")?
        .iter()
        .filter(|pt| !session.is_null() && pt["providerSessionId"] == *session)
        .any(|pt| {
            pt["pendingBackgroundTasks"]
                .as_array()
                .is_some_and(|tasks| !tasks.is_empty())
        });
    if busy {
        return reject(
            "The current session is still running background agents or commands, and a fresh session would end them. Wait for them to finish, or press Stop, then send the message again.",
        );
    }
    Ok(())
}

/// Writes the message into the running turn (`dispatchSteerIntoRun`): no new run.
pub(super) fn steer_into(tx: &mut Tx<'_>, c: &MessageDispatch, target: &Value) -> Outcome {
    let run_id = target["id"].as_str().unwrap_or_default().to_owned();
    let root = target["rootNodeId"].as_str().unwrap_or_default().to_owned();
    let now = tx.now().to_owned();
    let cid = Some(c.command_id.as_str());
    let draft = |event_type, payload| {
        Draft::new(&c.thread_id, event_type, payload)
            .run(Some(&run_id))
            .node(Some(&root))
            .command(cid)
    };
    let mut message = json!({
        "createdBy": c.created_by,
        "creationSource": c.creation_source,
        "id": c.message_id,
        "threadId": c.thread_id,
        "runId": run_id,
        "nodeId": root,
        "role": "user",
        "text": c.text,
        "attachments": c.attachments,
        "streaming": false,
        "createdAt": now,
        "updatedAt": now,
    });
    if let Some(context) = &c.context {
        message["context"] = context.clone();
    }
    sender_fields(&mut message, c);
    tx.append(draft("message.updated", message))?;
    let ordinal = target["ordinal"].as_u64().unwrap_or(1);
    tx.append(draft(
        "turn-item.updated",
        user_message_item(
            c,
            &run_id,
            &root,
            &target["providerThreadId"],
            ordinal,
            "steer",
            &now,
        ),
    ))?;
    Ok(vec![Effect::Steer {
        thread_id: c.thread_id.clone(),
        run_id,
        message_id: c.message_id.clone(),
        command_id: (!c.command_id.is_empty()).then(|| c.command_id.clone()),
        model_selection: c.model_selection.clone(),
    }])
}

/// Whether a queued run originated from a declined steer: either recorded directly on the run
/// (`steerFollowUpOfRunId`) or via the legacy `command:steer-follow-up:{message}` receipt.
fn is_declined_steer_run(tx: &Tx<'_>, run: &Value) -> StoreResult<bool> {
    if run["steerFollowUpOfRunId"].is_string() {
        return Ok(true);
    }
    let Some(message) = run["userMessageId"].as_str() else {
        return Ok(false);
    };
    Ok(tx
        .outcome(&format!("command:steer-follow-up:{message}"))?
        .is_some_and(|receipt| receipt.refusal.is_none()))
}
