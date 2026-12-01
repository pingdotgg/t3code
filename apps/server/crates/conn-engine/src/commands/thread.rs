//! Thread records: create, archive, delete, visit, metadata and title updates.

use conn_contract::OrchestrationV2LinkedSender;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::store::{Draft, StoreResult, Tx};

use super::message::{is_used, message_dispatch};
use super::preparation::end_preparation_item;
use super::run::{finish_run, start_next_queued};
use super::stop::interrupt_request;
use super::{
    Effect, Outcome, ThreadOnly, active_run, decode, is_live, live_thread,
    normalize_model_selection, patch_thread, patch_thread_for, reject, thread_patch,
    thread_stopped_after_run_start,
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ThreadCreate {
    command_id: String,
    thread_id: String,
    project_id: String,
    title: String,
    model_selection: Value,
    runtime_mode: Value,
    interaction_mode: Value,
    branch: Option<String>,
    worktree_path: Option<String>,
    created_by: String,
    creation_source: String,
}

pub(super) fn thread_create(tx: &mut Tx<'_>, command: Value) -> Outcome {
    let initial_message = command.get("initialMessage").cloned();
    let link_origin = command.get("linkOrigin").cloned();
    // Malformed metadata must never enter the event log: both streams decode this shape.
    let delegated_from = command
        .get("delegatedFrom")
        .filter(|from| from.is_object())
        .and_then(|from| OrchestrationV2LinkedSender::deserialize(from).ok());
    let c: ThreadCreate = decode(command)?;
    if tx.thread(&c.thread_id)?.is_some() {
        return reject(format!("Thread {} already exists.", c.thread_id));
    }
    // T3's `dispatchThreadCreate` does not look the project up: a thread may name a project
    // this server does not know (its replay fixtures do). `launchThread` checks it.
    let model = normalize_model_selection(&c.model_selection);
    let now = tx.now().to_owned();
    let mut thread = json!({
        "createdBy": c.created_by,
        "creationSource": c.creation_source,
        "id": c.thread_id,
        "projectId": c.project_id,
        "title": c.title,
        "providerInstanceId": model["instanceId"],
        "modelSelection": model,
        "runtimeMode": c.runtime_mode,
        "interactionMode": c.interaction_mode,
        "branch": c.branch,
        "worktreePath": c.worktree_path,
        "pullRequests": [],
        "activeProviderThreadId": null,
        "lineage": {"parentThreadId": null, "relationshipToParent": null, "rootThreadId": c.thread_id},
        "forkedFrom": null,
        "createdAt": now,
        "updatedAt": now,
        "archivedAt": null,
        "settledOverride": null,
        "settledAt": null,
        "snoozedUntil": null,
        "snoozedAt": null,
        "lastVisitedAt": null,
        "deletedAt": null,
    });
    if let Some(origin) = link_origin {
        thread["linkOrigin"] = origin;
    }
    // Only the server names a parent: a client's create loses it (`withCreationProvenance`).
    if let Some(from) = delegated_from {
        thread["delegatedFrom"] = json!(from);
    }
    tx.append(
        Draft::new(&c.thread_id, "thread.created", thread)
            .command(Some(&c.command_id))
            .payload_instance(),
    )?;
    if let Some(mut message) = initial_message {
        message["type"] = json!("message.dispatch");
        message["threadId"] = json!(c.thread_id);
        message["commandId"] = json!(c.command_id);
        message["createdBy"] = json!(c.created_by);
        message["creationSource"] = json!(c.creation_source);
        message["dispatchMode"] = json!({"type":"start_immediately"});
        return message_dispatch(tx, message);
    }
    Ok(vec![])
}

/// T3's `liveSideChatIds`: side chats live inside their parent, so deleting or archiving the
/// parent takes them too. Found by lineage, not by fork run: a side chat opened during the
/// parent's first turn has none. The command's one transaction stands in for T3's locks.
fn live_side_chats(tx: &Tx<'_>, parent_id: &str) -> StoreResult<Vec<Value>> {
    Ok(tx
        .threads_where("lineage.parentThreadId", parent_id)?
        .into_iter()
        .filter(|t| t["lineage"]["sideChat"] == true)
        .collect())
}

/// T3's `hasRunningDelegatedTasks`: an app-owned task with a child thread still at work.
fn has_running_delegated_tasks(tx: &Tx<'_>, thread_id: &str) -> StoreResult<bool> {
    Ok(tx.entities(thread_id, "subagents")?.iter().any(|task| {
        task["origin"] == "app_owned"
            && !task["childThreadId"].is_null()
            && matches!(
                task["status"].as_str(),
                Some("pending" | "running" | "waiting")
            )
    }))
}

/// T3's archive of one thread (`Orchestrator.ts` `thread.archive`): queued and preparing runs
/// are cancelled (a delegated child's task finalizes), live provider sessions detach, pending link requests close, and the thread's
/// terminals and devices go (`ThreadClosed`).
fn archive_one(tx: &mut Tx<'_>, thread_id: &str) -> Outcome {
    let mut ended = None;
    for run in tx.entities(thread_id, "runs")? {
        if matches!(run["status"].as_str(), Some("queued" | "preparing")) {
            let run_id = run["id"].as_str().unwrap_or_default();
            end_preparation_item(
                tx,
                thread_id,
                &run,
                "cancelled",
                "Workspace preparation cancelled",
                None,
            )?;
            finish_run(tx, thread_id, run_id, "cancelled", None)?;
            ended = Some(run_id.to_owned());
        }
    }
    // T3's run end: a delegated child's task finalizes with its cancelled run.
    let mut effects = match &ended {
        Some(run_id) => crate::families::on_run_end(tx, thread_id, run_id)?,
        None => vec![],
    };
    let now = tx.now().to_owned();
    for session in tx.entities(thread_id, "providerSessions")? {
        if matches!(session["status"].as_str(), Some("stopped" | "error")) {
            continue;
        }
        tx.append(Draft::new(
            thread_id,
            "provider-session.detached",
            json!({"providerSessionId": session["id"], "detachedAt": now,
                "reason": "Thread archived."}),
        ))?;
        if !effects
            .iter()
            .any(|effect| matches!(effect, Effect::CloseSession { .. }))
        {
            effects.push(Effect::CloseSession {
                thread_id: thread_id.to_owned(),
            });
        }
    }
    crate::link_requests::close_pending(tx, thread_id)?;
    patch_thread(tx, thread_id, "thread.archived", true, |t, now| {
        t["archivedAt"] = json!(now);
        crate::pull_requests::end_watches(t);
    })?;
    effects.push(Effect::ThreadClosed {
        thread_id: thread_id.to_owned(),
        reason: crate::ThreadClose::Archived,
    });
    Ok(effects)
}

pub(super) fn thread_archive(tx: &mut Tx<'_>, command: Value) -> Outcome {
    let c: ThreadOnly = decode(command)?;
    // T3's guards, decided before either thread changes.
    if !live_thread(tx, &c.thread_id)?["archivedAt"].is_null() {
        return reject(format!("Thread {} is already archived.", c.thread_id));
    }
    if has_running_delegated_tasks(tx, &c.thread_id)? {
        return reject(format!(
            "Thread {} has running delegated tasks. Wait for them or cancel them before archiving.",
            c.thread_id
        ));
    }
    let side_chats = live_side_chats(tx, &c.thread_id)?;
    let mut effects = archive_one(tx, &c.thread_id)?;
    // Orchestrator.ts `thread.archive`: an active side chat follows its parent, unless it
    // still waits on delegated tasks.
    for side_chat in side_chats {
        let id = side_chat["id"].as_str().unwrap_or_default();
        if side_chat["archivedAt"].is_null() && !has_running_delegated_tasks(tx, id)? {
            effects.extend(archive_one(tx, id)?);
        }
    }
    Ok(effects)
}

pub(super) fn thread_unarchive(tx: &mut Tx<'_>, command: Value) -> Outcome {
    let c: ThreadOnly = decode(command)?;
    let parent_archived_at = live_thread(tx, &c.thread_id)?["archivedAt"].clone();
    if parent_archived_at.is_null() {
        return reject(format!("Thread {} is not archived.", c.thread_id));
    }
    let side_chats = live_side_chats(tx, &c.thread_id)?;
    patch_thread(tx, &c.thread_id, "thread.unarchived", true, |t, _| {
        t["archivedAt"] = Value::Null;
    })?;
    // Unarchive restores the side chats this parent's archive took, not ones archived before it.
    for side_chat in side_chats {
        let at = |v: &Value| v.as_str().and_then(conn_support::time::millis_from_iso);
        let follows = matches!(
            (at(&side_chat["archivedAt"]), at(&parent_archived_at)),
            (Some(child), Some(parent)) if child >= parent
        );
        if follows {
            let id = side_chat["id"].as_str().unwrap_or_default();
            patch_thread(tx, id, "thread.unarchived", true, |t, _| {
                t["archivedAt"] = Value::Null;
            })?;
        }
    }
    Ok(vec![])
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ThreadDelete {
    thread_id: String,
    only_if_unused: Option<bool>,
}

pub(super) fn thread_delete(tx: &mut Tx<'_>, command: Value) -> Outcome {
    let c: ThreadDelete = decode(command)?;
    live_thread(tx, &c.thread_id)?;
    // Checked under the thread lock (T3's `onlyIfUnused`): a message sent since the client
    // looked keeps the thread, and the delete is accepted with no change.
    if c.only_if_unused == Some(true) && is_used(tx, &c.thread_id)? {
        return Ok(vec![]);
    }
    let side_chats = live_side_chats(tx, &c.thread_id)?;
    let mut effects = delete_one(tx, &c.thread_id)?;
    for side_chat in side_chats {
        effects.extend(delete_one(
            tx,
            side_chat["id"].as_str().unwrap_or_default(),
        )?);
    }
    Ok(effects)
}

fn delete_one(tx: &mut Tx<'_>, thread_id: &str) -> Outcome {
    for run in tx.entities(thread_id, "runs")?.into_iter().filter(is_live) {
        let run_id = run["id"].as_str().unwrap_or_default();
        finish_run(tx, thread_id, run_id, "cancelled", None)?;
    }
    patch_thread(tx, thread_id, "thread.deleted", true, |t, now| {
        t["deletedAt"] = json!(now);
    })?;
    Ok(vec![
        Effect::CloseThreadSessions {
            thread_id: thread_id.to_owned(),
        },
        Effect::CleanupAttachments {
            thread_id: thread_id.to_owned(),
            ids: crate::html_cleanup::plan(tx, thread_id)?,
            attachment_ids: vec![],
        },
        Effect::ThreadClosed {
            thread_id: thread_id.to_owned(),
            reason: crate::ThreadClose::Deleted,
        },
    ])
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ThreadVisit {
    command_id: String,
    thread_id: String,
    visited_at: Value,
}

/// `thread.visit`: the time parses as T3's `DateTime.make` reads it, or the command is refused.
pub(super) fn thread_visit(tx: &mut Tx<'_>, command: Value) -> Outcome {
    let c: ThreadVisit = decode(command)?;
    live_thread(tx, &c.thread_id)?;
    let text = c.visited_at.as_str().unwrap_or_default();
    let Some(visited) = tx.date_input_millis(text) else {
        return reject(format!(
            "Thread {} visit time {text} is not a valid timestamp.",
            c.thread_id
        ));
    };
    // T3's `dispatchThreadVisit`: only a later visit moves the read mark, compared as times,
    // and the event carries the visit, not the thread.
    let thread = live_thread(tx, &c.thread_id)?;
    // The stored mark may be in any form main stored; read it as the command time is read.
    let moves_forward = thread["lastVisitedAt"]
        .as_str()
        .and_then(|last| tx.date_input_millis(last))
        .is_none_or(|last| visited > last);
    if !moves_forward {
        return Ok(vec![]);
    }
    tx.append(
        Draft::new(
            &c.thread_id,
            "thread.visit-recorded",
            json!({"lastVisitedAt": crate::time::iso_from_millis(visited)}),
        )
        .command(Some(&c.command_id))
        .instance_of(&thread),
    )?;
    Ok(vec![])
}

pub(super) fn thread_created_record(tx: &mut Tx<'_>, command: Value) -> Outcome {
    let c: conn_contract::OrchestrationV2CommandThreadCreatedRecord = decode(command)?;
    let parent = live_thread(tx, &c.parent_thread_id)?;
    let target = live_thread(tx, &c.target_thread_id)?;
    let run = tx.entity(&c.parent_thread_id, "runs", &c.parent_run_id)?;
    let node = tx.entity(&c.parent_thread_id, "nodes", &c.parent_node_id)?;
    let Some(run) = run.filter(|r| {
        r["rootNodeId"] == c.parent_node_id
            && node.as_ref().is_some_and(|n| n["runId"] == c.parent_run_id)
    }) else {
        return reject(format!(
            "Parent node {} is not the root of run {}.",
            c.parent_node_id, c.parent_run_id
        ));
    };
    if parent["projectId"] != target["projectId"] {
        return reject(format!(
            "Target thread {} belongs to another project.",
            c.target_thread_id
        ));
    }
    if let Some(id) = &c.target_run_id
        && tx.entity(&c.target_thread_id, "runs", id)?.is_none()
    {
        return reject(format!(
            "Target run {id} does not belong to thread {}.",
            c.target_thread_id
        ));
    }
    let provider_turn = tx
        .entities(&c.parent_thread_id, "providerTurns")?
        .into_iter()
        .rfind(|t| t["attemptId"] == run["activeAttemptId"] && !run["activeAttemptId"].is_null());
    let now = tx.now().to_owned();
    tx.append(Draft::new(&c.parent_thread_id,"turn-item.updated",json!({
        "id":format!("turn-item:created-thread:{}",c.command_id),"threadId":c.parent_thread_id,
        "runId":c.parent_run_id,"nodeId":c.parent_node_id,"providerThreadId":run["providerThreadId"],
        "providerTurnId":provider_turn.map(|p|p["id"].clone()),"nativeItemRef":null,"parentItemId":null,
        "ordinal":0,"status":"completed","title":target["title"],"startedAt":now,"completedAt":now,"updatedAt":now,
        "type":"thread_created","targetThreadId":c.target_thread_id,"targetRunId":c.target_run_id,
        "targetProviderInstanceId":target["modelSelection"]["instanceId"],"targetModel":target["modelSelection"]["model"],
    })).run(Some(&c.parent_run_id)).node(Some(&c.parent_node_id)).command(Some(&c.command_id)))?;
    Ok(vec![])
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ThreadMetadataUpdate {
    command_id: String,
    thread_id: String,
    title: Option<String>,
    regenerate_title: Option<bool>,
    continuation: Option<MetadataContinuation>,
}

/// A message queued in the same commit as the update (`metadataUpdateContinuation`).
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MetadataContinuation {
    message_id: String,
    text: String,
}

pub(super) fn thread_metadata_update(tx: &mut Tx<'_>, mut command: Value) -> Outcome {
    let c: ThreadMetadataUpdate = decode(command.clone())?;
    if let Some(value) = command.get_mut("orbitProject").filter(|v| !v.is_null()) {
        let mut project: conn_contract::OrbitProjectRef = decode(value.clone())?;
        project.slug = project.slug.trim().to_owned();
        if !(1..=9_007_199_254_740_991).contains(&project.id)
            || project.slug.is_empty()
            || project.slug.encode_utf16().count() > 255
        {
            return reject("Invalid Orbit project id or slug.");
        }
        *value = json!(project);
    }
    let old = live_thread(tx, &c.thread_id)?;
    let recovery = match command.get("limitRecovery") {
        None => None,
        Some(Value::Null) => Some(Value::Null),
        Some(update) => {
            let shell = crate::shell::thread_shell(tx, &c.thread_id)?;
            if shell["latestRunId"] != update["runId"]
                || shell["usageLimitResetAt"] != update["resetAt"]
                || shell["lastErrorClass"] != "usage_limit"
            {
                return reject("The usage limit changed before recovery could be set.");
            }
            let previous = &old["limitRecovery"];
            let same =
                previous["runId"] == update["runId"] && previous["resetAt"] == update["resetAt"];
            let auto_arm = command["connAutomaticLimitArm"] == true;
            if auto_arm
                && (same || old["settledOverride"] == "settled" || !old["archivedAt"].is_null())
            {
                return Ok(vec![]);
            }
            let run_id = update["runId"].as_str().unwrap_or_default();
            let stopped = auto_arm
                && (interrupt_request(tx, &c.thread_id, run_id)?.is_some()
                    || thread_stopped_after_run_start(tx, &c.thread_id, run_id)?);
            let setting = |key: &str| {
                update[key]
                    .as_bool()
                    .or_else(|| same.then(|| previous[key].as_bool()).flatten())
                    .unwrap_or(false)
            };
            Some(
                json!({"requestId":c.command_id,"runId":update["runId"],"resetAt":update["resetAt"],"autoResume":!stopped && setting("autoResume"),"snooze":!stopped && setting("snooze")}),
            )
        }
    };
    for (expected, actual, label) in [
        ("expectedWorktreePath", "worktreePath", "worktree"),
        ("expectedBranch", "branch", "branch"),
    ] {
        if let Some(expected) = command.get(expected)
            && *expected != old[actual]
        {
            return reject(format!(
                "Thread {} {label} changed before the metadata update could be applied.",
                c.thread_id
            ));
        }
    }
    // A launch's claim on an existing thread (`expectedEmpty` in T3's `Orchestrator`).
    let expects_empty = command["expectedEmpty"] == true;
    if expects_empty && is_used(tx, &c.thread_id)? {
        return reject(format!("Thread {} is no longer empty.", c.thread_id));
    }
    let workspace_changed = command
        .get("worktreePath")
        .is_some_and(|p| *p != old["worktreePath"]);
    if workspace_changed
        && tx
            .entities(&c.thread_id, "providerThreads")?
            .iter()
            .any(|p| {
                p["pendingBackgroundTasks"]
                    .as_array()
                    .is_some_and(|tasks| !tasks.is_empty())
            })
    {
        return reject(
            "The current session is still running background agents or commands, and detaching it would end them. Wait for them to finish, or press Stop, then retry.",
        );
    }
    let regenerate = c.regenerate_title == Some(true);
    if regenerate && !tx.generates_titles {
        return reject("Conn Server has no title generator configured.");
    }
    let command_id = c.command_id.clone();
    let titled = c.title.is_some();
    let native_title = c
        .title
        .as_deref()
        .map(str::trim)
        .filter(|title| !title.is_empty() && old["title"] != *title)
        .map(str::to_owned);
    let thread_id = c.thread_id.clone();
    patch_thread_for(
        tx,
        &c.thread_id,
        "thread.metadata-updated",
        true,
        // The claim's event names its command, so a replay can find the thread it claimed.
        expects_empty.then_some(command_id.as_str()),
        |t, now| {
            if let Some(recovery) = recovery {
                if recovery["snooze"] == true
                    && recovery["resetAt"]
                        .as_str()
                        .and_then(crate::time::millis_from_iso)
                        > crate::time::millis_from_iso(now)
                {
                    t["snoozedUntil"] = recovery["resetAt"].clone();
                    t["snoozedAt"] = json!(now);
                } else if t["limitRecovery"]["snooze"] == true
                    && t["snoozedUntil"] == t["limitRecovery"]["resetAt"]
                {
                    t["snoozedUntil"] = Value::Null;
                    t["snoozedAt"] = Value::Null;
                }
                t["limitRecovery"] = recovery;
            }
            for field in ["branch", "worktreePath", "orbitProject"] {
                if let Some(value) = command.get(field) {
                    t[field] = value.clone();
                }
            }
            if let Some(title) = c.title.filter(|title| !title.trim().is_empty()) {
                t["title"] = json!(title.trim());
                t["titleRenamed"] = json!(true);
            }
            if regenerate {
                t["titleRegeneration"] = json!({"requestId": command_id, "startedAt": now});
            } else if titled || c.regenerate_title == Some(false) {
                t["titleRegeneration"] = Value::Null;
            }
        },
    )?;
    let mut effects = if regenerate {
        vec![Effect::GenerateTitle {
            thread_id: thread_id.clone(),
            request_id: command_id.clone(),
            regenerate: true,
        }]
    } else {
        vec![]
    };
    if let Some(title) = native_title {
        effects.push(Effect::RenameThread {
            thread_id: thread_id.clone(),
            title,
        });
    }
    let previous_run = if workspace_changed {
        active_run(tx, &thread_id)?
    } else {
        None
    };
    // T3 queues the follow-up in the same commit, as the agent through /mcp, so a workspace
    // change cannot settle the thread before it exists. A refused message refuses the update.
    if let Some(continuation) = c.continuation {
        effects.extend(message_dispatch(
            tx,
            json!({
                "type": "message.dispatch", "commandId": command_id, "threadId": thread_id,
                "messageId": continuation.message_id, "text": continuation.text,
                "attachments": [], "dispatchMode": {"type": "queue_after_active"},
                "createdBy": "agent", "creationSource": "mcp",
            }),
        )?);
    }
    if workspace_changed {
        if let Some(run) = previous_run {
            let run_id = run["id"].as_str().unwrap_or_default();
            finish_run(tx, &thread_id, run_id, "completed", None)?;
            effects.extend(crate::families::on_run_end(tx, &thread_id, run_id)?);
        }
        effects.insert(
            0,
            Effect::CloseSession {
                thread_id: thread_id.clone(),
            },
        );
        effects.extend(start_next_queued(tx, &thread_id, None)?);
    }

    Ok(effects)
}

/// Applies a generated title when it answers the thread's current request.
pub(super) fn thread_title_regeneration_complete(tx: &mut Tx<'_>, command: Value) -> Outcome {
    let request_id = command["requestId"].clone();
    let title = command["title"].clone();
    let outcome = command["outcome"].clone();
    thread_patch(tx, &command, "thread.metadata-updated", |t, now| {
        if t["titleRegeneration"]["requestId"] != request_id {
            return Ok(());
        }
        if let Some(title) = title.as_str().map(str::trim).filter(|s| !s.is_empty()) {
            t["title"] = json!(title);
            t["titleRenamed"] = json!(false);
        }
        if outcome.is_object() {
            let mut last = outcome;
            last["requestId"] = request_id;
            last["completedAt"] = json!(now);
            t["lastTitleRegeneration"] = last;
        }
        t["titleRegeneration"] = Value::Null;
        t["updatedAt"] = json!(now);
        Ok(())
    })
}

#[cfg(test)]
mod html_deletion_tests {
    use super::*;
    use crate::store::Store;

    #[test]
    fn deleting_a_thread_plans_html_cleanup_after_commit() {
        let dir =
            std::env::temp_dir().join(format!("conn-html-cleanup-{}", conn_support::uuid_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let mut store = Store::open(&dir.join("engine.sqlite")).unwrap();
        let mut tx = store.tx().unwrap();
        tx.append(Draft::new("owner", "thread.created", json!({"id":"owner", "projectId":"p", "createdAt":"2026-01-01T00:00:00.000Z", "updatedAt":"2026-01-01T00:00:00.000Z"}))).unwrap();
        tx.append(Draft::new("owner", "turn-item.updated", json!({"id":"html", "type":"dynamic_tool", "toolName":"html_render", "output":{"htmlRender":{"attachmentId":"owner-00000000-0000-4000-8000-000000000001-html", "title":"Page", "height":100}}}))).unwrap();
        let effects = thread_delete(&mut tx, json!({"threadId":"owner"}))
            .ok()
            .unwrap();
        let ids: Vec<_> = effects
            .into_iter()
            .filter_map(|effect| match effect {
                Effect::CleanupAttachments { ids, .. } => Some(ids),
                _ => None,
            })
            .flatten()
            .collect();
        assert_eq!(
            ids,
            [(
                "owner".into(),
                "owner-00000000-0000-4000-8000-000000000001-html".into()
            )]
        );
        drop(tx);
        drop(store);
        std::fs::remove_dir_all(dir).unwrap();
    }
}
