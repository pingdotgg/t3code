//! Sidebar state: settle, snooze, pin, reorder, tag and mark unread.

use serde_json::{Value, json};

use crate::store::{Draft, Tx};

use super::run::finish_run;
use super::{
    Effect, Outcome, active_run, is_null, live_thread, queued_runs, refuse_archived, reject,
    thread_patch,
};

pub(super) fn thread_settle(tx: &mut Tx<'_>, command: Value) -> Outcome {
    let thread_id = command["threadId"].as_str().unwrap_or_default().to_owned();
    // T3's `thread.auto-settle` rechecks the live thread against the sweep's snapshot: a user's
    // own choice or any change since wins. Then it is a settle.
    if command["type"] == "thread.auto-settle" {
        let thread = live_thread(tx, &thread_id)?;
        let changed_at = thread["updatedAt"]
            .as_str()
            .and_then(crate::time::millis_from_iso);
        let snapshot = command["snapshotAt"]
            .as_str()
            .and_then(|at| tx.date_input_millis(at));
        let unchanged = matches!((changed_at, snapshot), (Some(at), Some(seen)) if at <= seen);
        if !is_null(&thread, "settledOverride") || !unchanged {
            return reject(format!(
                "Thread {thread_id} changed before automatic settlement."
            ));
        }
    }
    refuse_archived(tx, &command)?;
    // T3 compares every run, queued ones too, and refuses when the latest is another.
    if let Some(expected) = command["expectedLatestRunId"].as_str() {
        let latest = tx
            .entities(&thread_id, "runs")?
            .into_iter()
            .max_by_key(|r| r["ordinal"].as_u64().unwrap_or(0));
        if latest.is_none_or(|r| r["id"] != expected) {
            return reject("The thread received another run before settlement.");
        }
    }
    if active_run(tx, &thread_id)?.is_some() {
        return reject(format!(
            "Thread {thread_id} is still running and cannot be settled."
        ));
    }
    // T3 settles past a queued message the server or a schedule sent, never a user's own, and
    // cancels those automatic runs so a later resume never starts them.
    let mut automatic_runs = vec![];
    for run in queued_runs(tx, &thread_id)? {
        let message_id = run["userMessageId"].as_str().unwrap_or_default();
        let message = tx.entity(&thread_id, "messages", message_id)?;
        let automatic = message.as_ref().is_some_and(|m| {
            m["createdBy"] != "user" || !is_null(m, "scheduledTaskId") || is_automatic(m)
        });
        if !automatic {
            return reject(format!(
                "Thread {thread_id} has a queued message. Send it or remove it from the queue before settling."
            ));
        }
        automatic_runs.push(run["id"].as_str().unwrap_or_default().to_owned());
    }
    for run_id in automatic_runs {
        finish_run(tx, &thread_id, &run_id, "cancelled", None)?;
    }
    let settled_at = command["settledAt"].clone();
    let current = live_thread(tx, &thread_id)?;
    let disabled = crate::limit_recovery::disarmed(tx, &current, &command["commandId"], true)?;
    let again = current["settledOverride"] == "settled"
        && !is_null(&current, "settledAt")
        && is_null(&current, "pinnedAt");
    thread_patch(tx, &command, "thread.settled", |t, now| {
        let already =
            t["settledOverride"] == "settled" && !is_null(t, "settledAt") && is_null(t, "pinnedAt");
        let snoozed = !is_null(t, "snoozedUntil") || !is_null(t, "snoozedAt");
        t["settledOverride"] = json!("settled");
        if let Some(recovery) = disabled {
            t["limitRecovery"] = recovery;
        }
        crate::pull_requests::end_watches(t);
        if !already {
            t["settledAt"] = if settled_at.is_string() {
                settled_at
            } else {
                json!(now)
            };
        }
        for field in [
            "unsettledAt",
            "pinnedAt",
            "pinOrderKey",
            "activeOrderKey",
            "snoozedUntil",
            "snoozedAt",
        ] {
            t[field] = Value::Null;
        }
        // T3 moves a settled thread that was still snoozed.
        if !already || snoozed {
            t["updatedAt"] = json!(now);
        }
        Ok(())
    })?;
    let settled_at = live_thread(tx, &thread_id)?["settledAt"]
        .as_str()
        .unwrap_or_default()
        .to_owned();
    Ok(vec![Effect::ThreadClosed {
        thread_id,
        reason: if again {
            crate::ThreadClose::SettledAgain { settled_at }
        } else {
            crate::ThreadClose::Settled { settled_at }
        },
    }])
}

/// `thread.unsettle` as `Orchestrator.ts`. An undo of a settle sends `restoreUnsettledAt`, the
/// Active anchor the settle cleared, so the thread goes back to its place, not to the top. An
/// archived thread refuses it before the anchor is read. A thread already active keeps its
/// anchor and `updatedAt`, but a fresh command still records `thread.unsettled`, as T3 does.
pub(super) fn thread_unsettle(tx: &mut Tx<'_>, command: Value) -> Outcome {
    let thread_id = command["threadId"].as_str().unwrap_or_default().to_owned();
    refuse_archived(tx, &command)?;
    let mut thread = live_thread(tx, &thread_id)?;
    let now = tx.now().to_owned();
    let anchor = match command.get("restoreUnsettledAt") {
        None => json!(now),
        Some(Value::Null) => Value::Null,
        Some(at) => {
            let text = at.as_str().unwrap_or_default();
            let Some(millis) = tx.date_input_millis(text) else {
                return reject(format!(
                    "Thread {thread_id} unsettle anchor {text} is not a valid time."
                ));
            };
            json!(crate::time::iso_from_millis(millis))
        }
    };
    if thread["settledOverride"] != "active" {
        thread["settledOverride"] = json!("active");
        thread["settledAt"] = Value::Null;
        thread["unsettledAt"] = anchor;
        thread["updatedAt"] = json!(now);
    } else if thread.get("unsettledAt").is_none() {
        thread["unsettledAt"] = Value::Null;
    }
    let cid = command["commandId"].as_str().map(str::to_owned);
    let instance = thread["providerInstanceId"].as_str().map(str::to_owned);
    tx.append(
        Draft::new(&thread_id, "thread.unsettled", thread)
            .command(cid.as_deref())
            .provider_instance(instance.as_deref()),
    )?;
    Ok(vec![])
}

/// `thread.snooze` as `Orchestrator.ts`: the wake time must parse and be in the future, a
/// pending approval refuses it, and only queued runs a person asked for block it. The wake time
/// is stored as UTC in the wire form.
pub(super) fn thread_snooze(tx: &mut Tx<'_>, command: Value) -> Outcome {
    refuse_archived(tx, &command)?;
    let thread_id = command["threadId"].as_str().unwrap_or_default().to_owned();
    let requested = command["snoozedUntil"].as_str().unwrap_or_default();
    let now = crate::time::millis_from_iso(tx.now()).unwrap_or(0);
    let Some(until) = tx.date_input_millis(requested).filter(|at| *at > now) else {
        return reject(format!(
            "Thread {thread_id} snooze wake time {requested} is not in the future."
        ));
    };
    let pending_approval = tx
        .entities_where(&thread_id, "runtimeRequests", "status", "pending")?
        .iter()
        .any(|request| request["kind"] != "user_input");
    if pending_approval {
        return reject(format!(
            "Thread {thread_id} has a pending approval and cannot be snoozed."
        ));
    }
    for run in queued_runs(tx, &thread_id)? {
        let message_id = run["userMessageId"].as_str().unwrap_or_default();
        let message = tx.entity(&thread_id, "messages", message_id)?;
        if !message.as_ref().is_some_and(is_automatic) {
            return reject(format!(
                "Thread {thread_id} has a queued run and cannot be snoozed."
            ));
        }
    }
    let until = crate::time::iso_from_millis(until);
    thread_patch(tx, &command, "thread.snoozed", |t, now| {
        t["snoozedUntil"] = json!(until);
        t["snoozedAt"] = json!(now);
        t["updatedAt"] = json!(now);
        Ok(())
    })
}

/// A delegated-task completion. This engine marks its completion wakes by their id
/// (`families::deliver`).
pub(crate) fn is_delegated_completion(message: &Value) -> bool {
    !is_null(message, "delegatedCompletion")
        || message["id"]
            .as_str()
            .is_some_and(|id| id.starts_with("message:delegated-completion:"))
}

/// A message the server queued by itself: a notification or a delegated-task completion.
fn is_automatic(message: &Value) -> bool {
    !is_null(message, "notification") || is_delegated_completion(message)
}

pub(super) fn thread_unsnooze(tx: &mut Tx<'_>, command: Value) -> Outcome {
    refuse_archived(tx, &command)?;
    thread_patch(tx, &command, "thread.unsnoozed", |t, now| {
        if !is_null(t, "snoozedUntil") {
            t["snoozedUntil"] = Value::Null;
            t["snoozedAt"] = Value::Null;
            t["lastSnoozeWakeAt"] = json!(now);
            t["updatedAt"] = json!(now);
        }
        Ok(())
    })
}

pub(super) fn thread_auto_settle_set(tx: &mut Tx<'_>, command: Value) -> Outcome {
    refuse_archived(tx, &command)?;
    let enabled = command["enabled"] == true;
    thread_patch(tx, &command, "thread.auto-settle-set", |t, now| {
        if enabled != is_null(t, "autoSettleDisabledAt") {
            t["autoSettleDisabledAt"] = if enabled { Value::Null } else { json!(now) };
            t["updatedAt"] = json!(now);
        }
        Ok(())
    })
}

pub(super) fn thread_pin(tx: &mut Tx<'_>, command: Value) -> Outcome {
    refuse_archived(tx, &command)?;
    let order_key = command["orderKey"].clone();
    thread_patch(tx, &command, "thread.pinned", |t, now| {
        let was_pinned = !is_null(t, "pinnedAt");
        let promotes = t["settledOverride"] == "settled" || !is_null(t, "snoozedUntil");
        if !was_pinned {
            t["pinnedAt"] = json!(now);
            if order_key.is_string() {
                t["pinOrderKey"] = order_key;
            }
        }
        if t["settledOverride"] == "settled" {
            t["settledOverride"] = json!("active");
            t["settledAt"] = Value::Null;
            t["unsettledAt"] = json!(now);
        }
        if !is_null(t, "snoozedUntil") {
            t["lastSnoozeWakeAt"] = json!(now);
        }
        t["snoozedUntil"] = Value::Null;
        t["snoozedAt"] = Value::Null;
        if !was_pinned || promotes {
            t["updatedAt"] = json!(now);
        }
        Ok(())
    })
}

pub(super) fn thread_unpin(tx: &mut Tx<'_>, command: Value) -> Outcome {
    refuse_archived(tx, &command)?;
    thread_patch(tx, &command, "thread.unpinned", |t, now| {
        if !is_null(t, "pinnedAt") {
            t["pinnedAt"] = Value::Null;
            t["pinOrderKey"] = Value::Null;
            t["updatedAt"] = json!(now);
        }
        Ok(())
    })
}

pub(super) fn thread_pin_reorder(tx: &mut Tx<'_>, command: Value) -> Outcome {
    refuse_archived(tx, &command)?;
    let key = command["orderKey"].clone();
    thread_patch(tx, &command, "thread.pin-reordered", |t, now| {
        if t["pinOrderKey"] != key {
            t["pinOrderKey"] = key;
            t["updatedAt"] = json!(now);
        }
        Ok(())
    })
}

pub(super) fn thread_active_reorder(tx: &mut Tx<'_>, command: Value) -> Outcome {
    refuse_archived(tx, &command)?;
    let key = command["orderKey"].clone();
    thread_patch(tx, &command, "thread.active-reordered", |t, _| {
        t["activeOrderKey"] = key;
        Ok(())
    })
}

pub(super) fn thread_tag_set(tx: &mut Tx<'_>, command: Value) -> Outcome {
    let tag = command["tag"].clone();
    let tagged = command["tagged"] == true;
    thread_patch(tx, &command, "thread.tags-updated", |t, _| {
        let mut tags: Vec<Value> = t["tags"].as_array().cloned().unwrap_or_default();
        tags.retain(|existing| *existing != tag);
        if tagged {
            tags.push(tag);
        }
        t["tags"] = json!(tags);
        Ok(())
    })
}

pub(super) fn thread_mark_unread(tx: &mut Tx<'_>, command: Value) -> Outcome {
    let thread_id = command["threadId"].as_str().unwrap_or_default().to_owned();
    let completed = tx
        .entities(&thread_id, "runs")?
        .into_iter()
        .filter_map(|r| {
            r["completedAt"]
                .as_str()
                .and_then(crate::time::millis_from_iso)
        })
        .max();
    let Some(completed) = completed else {
        return reject(format!(
            "Thread {thread_id} has no completed run to mark unread."
        ));
    };
    thread_patch(tx, &command, "thread.marked-unread", |t, _| {
        t["lastVisitedAt"] = json!(crate::time::iso_from_millis(completed - 1));
        Ok(())
    })
}
