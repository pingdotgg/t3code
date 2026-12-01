//! Pull request and issue links and watches on a thread.

use serde_json::{Value, json};

use crate::store::{Draft, Tx};

use super::message::message_dispatch;
use super::stop::interrupt_request;
use super::{Outcome, is_null, live_thread, reject};

/// `thread.pull-request.link` and `unlink`: T3's decider (`pull_requests.rs`). T3 emits
/// `thread.pull-request-synced` with the thread also when nothing changed.
pub(super) fn thread_pull_request_link(tx: &mut Tx<'_>, command: Value) -> Outcome {
    let thread_id = command["threadId"].as_str().unwrap_or_default().to_owned();
    let thread = live_thread(tx, &thread_id)?;
    let now = tx.now().to_owned();
    let updated = crate::pull_requests::decide(&thread, &command, &now).unwrap_or(thread);
    let cid = command["commandId"].as_str().map(str::to_owned);
    tx.append(
        Draft::new(&thread_id, "thread.pull-request-synced", updated)
            .command(cid.as_deref())
            .payload_instance(),
    )?;
    Ok(vec![])
}

/// `threadIssueKeyOf`: tracker, host and scope compared trimmed and in lower case, key trimmed.
fn issue_key(link: &Value) -> (String, String, String, String) {
    let text = |key: &str| link[key].as_str().unwrap_or_default().trim().to_owned();
    (
        link["tracker"].as_str().unwrap_or_default().to_owned(),
        text("host").to_lowercase(),
        text("scope").to_lowercase(),
        text("key"),
    )
}

/// `thread.issue.link` and `thread.issue.unlink`: T3's decider over the thread's `issues`;
/// `thread.issue-synced` with the thread either way, as T3 emits it.
pub(super) fn thread_issue_link(tx: &mut Tx<'_>, command: Value) -> Outcome {
    let thread_id = command["threadId"].as_str().unwrap_or_default().to_owned();
    let mut thread = live_thread(tx, &thread_id)?;
    let now = tx.now().to_owned();
    let mut links = thread["issues"].as_array().cloned().unwrap_or_default();
    let key = issue_key(&command);
    let existing = links.iter().position(|link| issue_key(link) == key);
    let changed = match (command["type"].as_str(), existing) {
        (Some("thread.issue.unlink"), Some(index)) => {
            links.remove(index);
            true
        }
        (Some("thread.issue.link"), None) => {
            let link = json!({
                "tracker": command["tracker"],
                "host": key.1,
                "scope": command["scope"].as_str().unwrap_or_default().trim(),
                "key": key.3,
                "projectId": command["projectId"],
                "url": command["url"],
                "displayKey": command["displayKey"],
                "title": command["title"],
                "source": command["source"],
                "linkedAt": now,
            });
            links.push(link);
            true
        }
        _ => false,
    };
    if changed && let Some(map) = thread.as_object_mut() {
        map.insert("issues".into(), json!(links));
        map.insert("updatedAt".into(), json!(now));
    }
    let cid = command["commandId"].as_str().map(str::to_owned);
    tx.append(
        Draft::new(&thread_id, "thread.issue-synced", thread)
            .command(cid.as_deref())
            .payload_instance(),
    )?;
    Ok(vec![])
}

pub(super) fn thread_pull_request_unlink(tx: &mut Tx<'_>, command: Value) -> Outcome {
    thread_pull_request_link(tx, command)
}

/// `thread.pull-request-link.sync`, from the server's link sweep: the snapshot and stack a host
/// read gave. T3 emits `thread.pull-request-link-updated` (one link); this store keeps whole
/// threads, so it emits `thread.pull-request-synced`. Nothing when no link has the key.
pub(super) fn thread_pull_request_link_sync(tx: &mut Tx<'_>, command: Value) -> Outcome {
    let thread_id = command["threadId"].as_str().unwrap_or_default().to_owned();
    let thread = live_thread(tx, &thread_id)?;
    if let Some(updated) = crate::pull_requests::decide_link_sync(&thread, &command) {
        let cid = command["commandId"].as_str().map(str::to_owned);
        tx.append(
            Draft::new(&thread_id, "thread.pull-request-synced", updated)
                .command(cid.as_deref())
                .payload_instance(),
        )?;
    }
    Ok(vec![])
}

/// `thread.pull-request.sync`, from the server's branch lookup: the branch's pull request. The
/// guards are T3's: the thread must still have the branch, worktree, project and pull requests
/// the lookup saw, and a replacement of the older single link must see no newer event.
pub(super) fn thread_pull_request_sync(tx: &mut Tx<'_>, command: Value) -> Outcome {
    let thread_id = command["threadId"].as_str().unwrap_or_default().to_owned();
    let thread = live_thread(tx, &thread_id)?;
    if !is_null(&thread, "archivedAt") {
        return reject(format!("Thread {thread_id} is archived."));
    }
    let expected = &command["expected"];
    let project_id = command["projectId"].as_str().unwrap_or_default();
    let project = tx.project(project_id)?;
    let replaces = command
        .get("linkedPullRequest")
        .is_some_and(Value::is_object);
    let newer = replaces
        && tx.thread_latest_sequence(&thread_id)?
            > command["snapshotSequence"].as_u64().unwrap_or(0);
    let same = |field: &str| thread.get(field).unwrap_or(&Value::Null) == &expected[field];
    let changed = project.is_none_or(|p| p["workspaceRoot"] != expected["workspaceRoot"])
        || newer
        || thread["projectId"] != command["projectId"]
        || !same("branch")
        || !same("worktreePath")
        || !crate::pull_requests::linked_equal(
            thread.get("linkedPullRequest"),
            expected.get("linkedPullRequest"),
        )
        || !crate::pull_requests::linked_equal(
            thread.get("branchPullRequest"),
            expected.get("branchPullRequest"),
        );
    if changed {
        return reject(format!(
            "Thread {thread_id} changed before pull request discovery."
        ));
    }
    let now = tx.now().to_owned();
    let updated = crate::pull_requests::decide_branch_sync(&thread, &command, &now);
    let cid = command["commandId"].as_str().map(str::to_owned);
    tx.append(
        Draft::new(&thread_id, "thread.pull-request-synced", updated)
            .command(cid.as_deref())
            .payload_instance(),
    )?;
    Ok(vec![])
}

fn is_settled_or_archived(thread: &Value) -> bool {
    thread["settledOverride"] == "settled"
        || !is_null(thread, "settledAt")
        || !is_null(thread, "archivedAt")
}

/// `thread.pull-request.watch`: starts or stops a watch (`PullRequestWatchService`, the client).
/// The checks are T3's `dispatchThreadMutation` guards; the change is T3's decider.
pub(super) fn thread_pull_request_watch(tx: &mut Tx<'_>, command: Value) -> Outcome {
    let thread_id = command["threadId"].as_str().unwrap_or_default().to_owned();
    let thread = live_thread(tx, &thread_id)?;
    if command["watching"] == true {
        if is_settled_or_archived(&thread) {
            return reject(format!(
                "Thread {thread_id} is settled or archived and cannot watch pull requests."
            ));
        }
        if thread["lineage"]["relationshipToParent"] == "subagent" {
            return reject(format!(
                "Thread {thread_id} is a subagent; its parent thread watches pull requests."
            ));
        }
        // Agent watches use the latest executed run to catch calls racing Stop.
        if command["link"]["source"] == "agent" {
            let latest = tx
                .entities(&thread_id, "runs")?
                .into_iter()
                .filter(|r| {
                    r["status"] != "queued"
                        && !(r["status"] == "cancelled" && r["startedAt"].is_null())
                })
                .max_by(|a, b| {
                    let end = |r: &Value| {
                        r["completedAt"]
                            .as_str()
                            .and_then(conn_support::time::millis_from_iso)
                            .unwrap_or(i64::MAX)
                    };
                    end(a).cmp(&end(b)).then_with(|| {
                        a["ordinal"]
                            .as_u64()
                            .unwrap_or(0)
                            .cmp(&b["ordinal"].as_u64().unwrap_or(0))
                    })
                });
            if let Some(latest) = latest
                && interrupt_request(tx, &thread_id, latest["id"].as_str().unwrap_or_default())?
                    .is_some()
            {
                return reject(format!("Thread {thread_id} was stopped."));
            }
        }
    }
    let now = tx.now().to_owned();
    let updated = crate::pull_requests::decide_watch(&thread, &command, &now).unwrap_or(thread);
    let cid = command["commandId"].as_str().map(str::to_owned);
    tx.append(
        Draft::new(&thread_id, "thread.pull-request-synced", updated)
            .command(cid.as_deref())
            .payload_instance(),
    )?;
    Ok(vec![])
}

/// `thread.pull-request-watch.checks-reopen`, sent when an agent's push command ends
/// (`PullRequestSyncReactor.reopenWatchedChecks`).
pub(crate) fn pull_request_watch_checks_reopen(tx: &mut Tx<'_>, command: Value) -> Outcome {
    let thread_id = command["threadId"].as_str().unwrap_or_default().to_owned();
    let thread = live_thread(tx, &thread_id)?;
    if let Some(updated) = crate::pull_requests::reopen_checks(&thread) {
        let cid = command["commandId"].as_str().map(str::to_owned);
        tx.append(
            Draft::new(&thread_id, "thread.pull-request-synced", updated)
                .command(cid.as_deref())
                .payload_instance(),
        )?;
    }
    Ok(vec![])
}

/// `thread.pull-request-watch.sync`, which only the server's watch loop sends: the watch's new
/// state for one or more pull requests of a thread, and at most one wake for them all
/// (`dispatchPullRequestWatchSync`). A watch that ended or moved during the host read, or a
/// wake for a thread that settled, refuses the whole command.
pub(crate) fn pull_request_watch_sync(tx: &mut Tx<'_>, command: Value) -> Outcome {
    const MOVED: &str = "The pull request watch ended or its thread settled while it was read.";
    let thread_id = command["threadId"].as_str().unwrap_or_default().to_owned();
    let mut thread = live_thread(tx, &thread_id)?;
    let wake = command.get("wake").filter(|w| w.is_object());
    let mut primary = command.clone();
    if let Some(map) = primary.as_object_mut() {
        map.remove("others");
        map.remove("wake");
        if wake.is_some_and(|w| w["includesRemarks"] == true) {
            map.insert("includesRemarks".into(), json!(true));
        }
    }
    let mut entries = vec![primary];
    for other in command["others"].as_array().into_iter().flatten() {
        let mut entry = other.clone();
        if let Some(map) = entry.as_object_mut() {
            map.insert("type".into(), command["type"].clone());
            map.insert("commandId".into(), command["commandId"].clone());
            map.insert("threadId".into(), json!(thread_id));
        }
        entries.push(entry);
    }
    let inactive = is_settled_or_archived(&thread)
        || (thread["lineage"]["relationshipToParent"] == "subagent"
            && thread["creationSource"] == "provider");
    let monitor = wake.is_some_and(|w| w["notification"]["source"]["kind"] == "monitor");
    let links: Vec<Option<Value>> = entries
        .iter()
        .map(|entry| crate::pull_requests::sync_link(&thread, entry))
        .collect();
    let outdated: Vec<bool> = entries
        .iter()
        .zip(&links)
        .map(|(entry, link)| {
            monitor
                && entry["watch"].is_object()
                && crate::pull_requests::snapshot_ends_watch(
                    link.as_ref().map_or(&Value::Null, |l| &l["snapshot"]),
                    entry["startedAt"].as_str().unwrap_or_default(),
                )
        })
        .collect();
    let moved = entries.iter().zip(&links).any(|(entry, link)| {
        link.as_ref()
            .and_then(|l| l.get("watch"))
            .and_then(|w| w.get("startedAt"))
            != entry.get("startedAt")
    });
    if moved || (wake.is_some() && inactive) || (entries.len() > 1 && outdated.contains(&true)) {
        return reject(MOVED);
    }
    let now = tx.now().to_owned();
    let mut changed = false;
    for entry in &entries {
        if let Some(updated) = crate::pull_requests::decide_watch(&thread, entry, &now) {
            thread = updated;
            changed = true;
        }
    }
    let cid = command["commandId"].as_str().map(str::to_owned);
    if changed {
        // T3 sends `thread.pull-request-link-updated` per link; this store keeps whole threads.
        tx.append(
            Draft::new(&thread_id, "thread.pull-request-synced", thread)
                .command(cid.as_deref())
                .payload_instance(),
        )?;
    }
    let Some(wake) = wake else {
        return Ok(vec![]);
    };
    if outdated.first() == Some(&true) {
        return Ok(vec![]);
    }
    let sections = wake["sections"].as_array();
    let stamps: Vec<Value> = entries
        .iter()
        .enumerate()
        .map(|(index, entry)| {
            let mut stamp = crate::pull_requests::entry_key(entry);
            if let Some(map) = stamp.as_object_mut() {
                map.insert("watchStartedAt".into(), entry["startedAt"].clone());
                let head = if entry["includesRemarks"] == true {
                    Value::Null
                } else {
                    entry["watch"]["headSha"].clone()
                };
                map.insert("headSha".into(), head);
                if entry["watch"].is_null() {
                    map.insert("watchEnded".into(), json!(true));
                }
                if entries.len() > 1
                    && let Some(section) = sections.and_then(|s| s.get(index))
                {
                    map.insert("section".into(), section.clone());
                }
            }
            stamp
        })
        .collect();
    let mut notification = wake["notification"].clone();
    if monitor {
        let mut source = json!({"kind": "monitor"});
        if let Some(map) = source.as_object_mut() {
            map.insert(
                "pullRequest".into(),
                stamps.first().cloned().unwrap_or(Value::Null),
            );
            if stamps.len() > 1 {
                map.insert(
                    "otherPullRequests".into(),
                    json!(stamps.get(1..).unwrap_or_default()),
                );
            }
        }
        notification["source"] = source;
    }
    message_dispatch(
        tx,
        json!({
            "type": "message.dispatch",
            "commandId": command["commandId"],
            "threadId": thread_id,
            "messageId": wake["messageId"],
            "text": wake["text"],
            "notification": notification,
            "attachments": [],
            "dispatchMode": {"type": "queue_after_active"},
            "createdBy": "agent",
            "creationSource": "server",
        }),
    )
}
