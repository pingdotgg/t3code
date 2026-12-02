#![recursion_limit = "256"]

use conn_contract::from_json;
use std::collections::HashMap;

use conn_state::{
    AgentMessageSender, ItemStatus, LayoutState, LocalDateTime, RIGHT_PANEL_DEFAULT_WIDTH,
    RIGHT_PANEL_MAX_WIDTH, RIGHT_PANEL_MIN_WIDTH, RightPanelTab, RunStatus, SIDEBAR_DEFAULT_WIDTH,
    SIDEBAR_MAX_WIDTH, SIDEBAR_MIN_WIDTH, SecretRequestStatus, ShellChange, ShellState,
    ShellStreamItem, SubagentTone, ThreadActivity, ThreadState, ThreadStreamItem, TimelineEntry,
    TurnCheckpointFile, TurnItemStatus, UserInputAnswerValue, UserInputDraft, build_turn_diff_tree,
    build_user_input_answers, collapsed_plan_preview, flatten_turn_diff_tree,
    format_chat_timestamp_tooltip, format_day_aware_timestamp, format_duration,
    format_subagent_display_title, plan_can_collapse, request_kind_label,
    strip_displayed_plan_markdown, subagent_status_visual, text_without_review_comments,
};
use serde_json::{Value, json};

fn project_json(id: &str, title: &str, updated_at: &str) -> Value {
    json!({
        "id": id,
        "title": title,
        "workspaceRoot": format!("/tmp/{id}"),
        "defaultModelSelection": null,
        "scripts": [],
        "createdAt": "2026-11-13T09:00:00.000Z",
        "updatedAt": updated_at
    })
}

fn thread_json(
    id: &str,
    project_id: &str,
    title: &str,
    status: &str,
    updated_at: &str,
    pending_request_kind: Option<&str>,
) -> Value {
    let pending = pending_request_kind.map(|kind| {
        json!({
            "id": format!("req:{id}"),
            "kind": kind,
            "createdAt": updated_at
        })
    });
    json!({
        "createdBy": "user",
        "creationSource": "web",
        "id": id,
        "projectId": project_id,
        "title": title,
        "providerInstanceId": "claudeAgent",
        "modelSelection": {
            "instanceId": "claudeAgent",
            "model": "claude-haiku-5-5"
        },
        "runtimeMode": "full-access",
        "interactionMode": "default",
        "branch": null,
        "worktreePath": null,
        "lineage": {
            "rootThreadId": id,
            "parentThreadId": null,
            "relationshipToParent": null
        },
        "forkedFrom": null,
        "activeProviderThreadId": null,
        "latestRunId": null,
        "activeRunId": null,
        "status": status,
        "pendingRuntimeRequest": pending,
        "latestVisibleMessage": null,
        "latestUserMessageAt": null,
        "hasActionableProposedPlan": false,
        "itemCount": 0,
        "visibleItemCount": 0,
        "createdAt": "2026-11-13T09:00:00.000Z",
        "updatedAt": updated_at,
        "archivedAt": null,
        "settledOverride": null,
        "settledAt": null,
        "deletedAt": null
    })
}

fn decode_shell(value: Value) -> ShellStreamItem {
    match from_json(value) {
        Ok(item) => item,
        Err(err) => panic!("failed to decode ShellStreamItem: {err}"),
    }
}

fn decode_thread(value: Value) -> ThreadStreamItem {
    match from_json(value) {
        Ok(item) => item,
        Err(err) => panic!("failed to decode ThreadStreamItem: {err}"),
    }
}

fn parse_json_array(raw: &str) -> Vec<Value> {
    match serde_json::from_str(raw) {
        Ok(frames) => frames,
        Err(err) => panic!("failed to parse fixture JSON array: {err}"),
    }
}

#[test]
fn shell_snapshot_updates_removals_and_snapshot_required() {
    let mut state = ShellState::default();

    // 1. Initial snapshot replaces state, sets sequence, and sorts threads newest-first.
    let snap = decode_shell(json!({
        "kind": "snapshot",
        "snapshot": {
            "schemaVersion": 1,
            "snapshotSequence": 10,
            "projects": [
                project_json("proj-1", "Conn", "2026-11-13T09:00:00.000Z")
            ],
            "threads": [
                thread_json("t-old", "proj-1", "Older", "idle", "2026-11-13T09:01:00.000Z", None),
                thread_json("t-new", "proj-1", "Newer", "running", "2026-11-13T09:05:00.000Z", None)
            ],
            "archivedThreads": [
                thread_json("t-arch", "proj-1", "Archived", "completed", "2026-11-13T08:00:00.000Z", None)
            ]
        }
    }));

    let change = state.apply(snap);
    assert!(
        change.projects_changed,
        "snapshot should mark projects_changed"
    );
    assert!(
        !change.snapshot_required,
        "snapshot should not set snapshot_required"
    );
    assert_eq!(
        state.sequence,
        Some(10),
        "snapshot should set sequence to snapshotSequence"
    );
    assert_eq!(state.projects.len(), 1, "snapshot should populate projects");
    let ordered_ids: Vec<&str> = state
        .threads_for_project("proj-1")
        .map(|t| t.id.as_str())
        .collect();
    assert_eq!(
        ordered_ids,
        vec!["t-new", "t-old"],
        "active threads should be sorted by most-recent activity descending"
    );
    assert_eq!(
        state.archived_threads.len(),
        1,
        "snapshot should populate archived_threads"
    );

    // 2. Synchronized marks shell synchronized.
    let sync_change = state.apply(decode_shell(json!({ "kind": "synchronized" })));
    assert_eq!(
        sync_change,
        ShellChange::default(),
        "synchronized should return empty change"
    );
    assert!(state.synchronized, "synchronized should set flag");

    // 3. Project upsert and add.
    let proj_update = state.apply(decode_shell(json!({
        "kind": "project.updated",
        "sequence": 11,
        "project": project_json("proj-2", "Server", "2026-11-13T09:06:00.000Z")
    })));
    assert!(
        proj_update.projects_changed,
        "project.updated should mark projects_changed"
    );
    assert_eq!(state.sequence, Some(11), "sequence should advance to 11");
    assert_eq!(
        state.project("proj-2").map(|p| p.title.as_str()),
        Some("Server"),
        "project.updated should insert new project"
    );

    // 4. Thread update bumps t-old above t-new.
    let t_update = state.apply(decode_shell(json!({
        "kind": "thread.updated",
        "sequence": 12,
        "location": "active",
        "thread": thread_json("t-old", "proj-1", "Older bumped", "idle", "2026-11-13T09:10:00.000Z", None)
    })));
    assert_eq!(
        t_update.threads_changed,
        vec!["t-old".to_owned()],
        "thread.updated should report changed thread id"
    );
    let ordered_after: Vec<&str> = state
        .threads_for_project("proj-1")
        .map(|t| t.id.as_str())
        .collect();
    assert_eq!(
        ordered_after,
        vec!["t-old", "t-new"],
        "bumping updatedAt should reorder t-old before t-new"
    );

    // 5. Moving thread to archive removes it from active list.
    state.apply(decode_shell(json!({
        "kind": "thread.updated",
        "sequence": 13,
        "location": "archive",
        "thread": thread_json("t-old", "proj-1", "Older archived", "completed", "2026-11-13T09:11:00.000Z", None)
    })));
    assert!(
        state.thread("t-old").is_none(),
        "archiving a thread should remove it from active threads"
    );
    assert_eq!(
        state.archived_threads.len(),
        2,
        "archiving a thread should add it to archived_threads"
    );

    // 6. Removing active thread and project.
    let rm_thread = state.apply(decode_shell(json!({
        "kind": "thread.removed",
        "sequence": 14,
        "location": "active",
        "threadId": "t-new"
    })));
    assert_eq!(
        rm_thread.threads_changed,
        vec!["t-new".to_owned()],
        "thread.removed should report removed thread id"
    );
    assert!(
        state.threads.is_empty(),
        "removing last active thread should leave threads empty"
    );

    let rm_proj = state.apply(decode_shell(json!({
        "kind": "project.removed",
        "sequence": 15,
        "projectId": "proj-2"
    })));
    assert!(
        rm_proj.projects_changed,
        "project.removed should mark projects_changed"
    );
    assert!(
        state.project("proj-2").is_none(),
        "project.removed should remove project"
    );
    assert_eq!(state.sequence, Some(15), "sequence should track max seen");

    // 7. Snapshot-required clears synchronized and signals resubscribe.
    let req_change = state.apply(decode_shell(json!({ "kind": "snapshot-required" })));
    assert!(
        req_change.snapshot_required,
        "snapshot-required should set change.snapshot_required"
    );
    assert!(
        !state.synchronized,
        "snapshot-required should clear synchronized"
    );
}

#[test]
fn shell_activity_derivation_and_fixture_replay() {
    let mut state = ShellState::default();

    let snap = decode_shell(json!({
        "kind": "snapshot",
        "snapshot": {
            "schemaVersion": 1,
            "snapshotSequence": 1,
            "projects": [],
            "threads": [
                thread_json("t-idle", "p", "Idle", "completed", "2026-11-13T09:00:00.000Z", None),
                thread_json("t-work", "p", "Work", "running", "2026-11-13T09:01:00.000Z", None),
                thread_json("t-attn-cmd", "p", "Approval", "waiting", "2026-11-13T09:02:00.000Z", Some("command")),
                thread_json("t-attn-input", "p", "Question", "waiting", "2026-11-13T09:03:00.000Z", Some("user_input")),
                thread_json("t-auth", "p", "Auth", "running", "2026-11-13T09:04:00.000Z", Some("auth_refresh")),
                thread_json("t-fail", "p", "Failed", "failed", "2026-11-13T09:05:00.000Z", None)
            ],
            "archivedThreads": []
        }
    }));
    state.apply(snap);

    assert_eq!(
        state.activity("t-idle"),
        ThreadActivity::Idle,
        "completed thread should be Idle"
    );
    assert_eq!(
        state.activity("t-work"),
        ThreadActivity::Working,
        "running thread should be Working"
    );
    assert_eq!(
        state.activity("t-attn-cmd"),
        ThreadActivity::NeedsAttention,
        "pending command approval should be NeedsAttention"
    );
    assert_eq!(
        state.activity("t-attn-input"),
        ThreadActivity::NeedsAttention,
        "pending user_input should be NeedsAttention"
    );
    assert_eq!(
        state.activity("t-auth"),
        ThreadActivity::Working,
        "auth_refresh does not trigger NeedsAttention"
    );
    assert_eq!(
        state.activity("t-fail"),
        ThreadActivity::Failed,
        "failed thread should be Failed"
    );
    assert_eq!(
        state.activity("t-missing"),
        ThreadActivity::Idle,
        "unknown thread should default to Idle"
    );

    // Replay real recorded shell thread.updated frames from conn-server.
    let frames = parse_json_array(include_str!("fixtures/shell_thread_updates.json"));
    let mut live_shell = ShellState::default();
    for frame in frames {
        let item = decode_shell(frame);
        live_shell.apply(item);
    }
    assert_eq!(
        live_shell.threads.len(),
        1,
        "fixture updates should upsert a single thread"
    );
    assert_eq!(
        live_shell.activity("a82e6d43-12a1-43aa-af0b-906df435b953"),
        ThreadActivity::Working,
        "recorded running thread fixture should report Working"
    );
}

#[test]
fn thread_snapshot_and_streaming_deltas_flip_working() {
    let mut state = ThreadState::new("thread-1");

    // 1. Snapshot with user message, assistant reply, and completed command tool item.
    let snap = decode_thread(json!({
        "kind": "snapshot",
        "snapshotSequence": 5,
        "projection": {
            "thread": {
                "createdBy": "user",
                "creationSource": "web",
                "id": "thread-1",
                "projectId": "proj-1",
                "title": "Test thread",
                "providerInstanceId": "claudeAgent",
                "modelSelection": { "instanceId": "claudeAgent", "model": "claude-haiku-5-5" },
                "runtimeMode": "full-access",
                "interactionMode": "default",
                "branch": null,
                "worktreePath": null,
                "lineage": { "rootThreadId": "thread-1", "parentThreadId": null, "relationshipToParent": null },
                "forkedFrom": null,
                "activeProviderThreadId": null,
                "createdAt": "2026-11-13T09:00:00.000Z",
                "updatedAt": "2026-11-13T09:00:10.000Z",
                "archivedAt": null,
                "settledOverride": null,
                "settledAt": null,
                "deletedAt": null
            },
            "runs": [
                {
                    "id": "run-1",
                    "threadId": "thread-1",
                    "ordinal": 1,
                    "providerInstanceId": "claudeAgent",
                    "modelSelection": { "instanceId": "claudeAgent", "model": "claude-haiku-5-5" },
                    "providerThreadId": null,
                    "userMessageId": "msg-u1",
                    "rootNodeId": null,
                    "activeAttemptId": null,
                    "status": "completed",
                    "requestedAt": "2026-11-13T09:00:00.000Z",
                    "startedAt": "2026-11-13T09:00:01.000Z",
                    "completedAt": "2026-11-13T09:00:10.000Z",
                    "checkpointId": null,
                    "contextHandoffId": null
                }
            ],
            "attempts": [],
            "nodes": [],
            "subagents": [],
            "providerSessions": [],
            "providerThreads": [],
            "providerTurns": [],
            "runtimeRequests": [],
            "messages": [],
            "plans": [],
            "turnItems": [],
            "checkpointScopes": [],
            "checkpoints": [],
            "contextHandoffs": [],
            "contextTransfers": [],
            "visibleTurnItems": [
                {
                    "position": 0,
                    "visibility": "local",
                    "sourceThreadId": "thread-1",
                    "sourceItemId": "item-u1",
                    "item": {
                        "id": "item-u1",
                        "threadId": "thread-1",
                        "runId": "run-1",
                        "nodeId": null,
                        "providerThreadId": null,
                        "providerTurnId": null,
                        "nativeItemRef": null,
                        "parentItemId": null,
                        "ordinal": 1,
                        "status": "completed",
                        "title": null,
                        "startedAt": "2026-11-13T09:00:00.000Z",
                        "completedAt": "2026-11-13T09:00:00.000Z",
                        "updatedAt": "2026-11-13T09:00:00.000Z",
                        "createdBy": "user",
                        "creationSource": "web",
                        "type": "user_message",
                        "messageId": "msg-u1",
                        "inputIntent": "turn_start",
                        "text": "Run tests",
                        "attachments": []
                    }
                },
                {
                    "position": 1,
                    "visibility": "local",
                    "sourceThreadId": "thread-1",
                    "sourceItemId": "item-cmd1",
                    "item": {
                        "id": "item-cmd1",
                        "threadId": "thread-1",
                        "runId": "run-1",
                        "nodeId": null,
                        "providerThreadId": null,
                        "providerTurnId": null,
                        "nativeItemRef": null,
                        "parentItemId": null,
                        "ordinal": 2,
                        "status": "completed",
                        "title": "cargo test",
                        "startedAt": "2026-11-13T09:00:02.000Z",
                        "completedAt": "2026-11-13T09:00:05.000Z",
                        "updatedAt": "2026-11-13T09:00:05.000Z",
                        "type": "command_execution",
                        "input": "cargo test -p conn-state",
                        "output": "ok",
                        "exitCode": 0
                    }
                },
                {
                    "position": 2,
                    "visibility": "local",
                    "sourceThreadId": "thread-1",
                    "sourceItemId": "item-a1",
                    "item": {
                        "id": "item-a1",
                        "threadId": "thread-1",
                        "runId": "run-1",
                        "nodeId": null,
                        "providerThreadId": null,
                        "providerTurnId": null,
                        "nativeItemRef": null,
                        "parentItemId": null,
                        "ordinal": 3,
                        "status": "completed",
                        "title": null,
                        "startedAt": "2026-11-13T09:00:06.000Z",
                        "completedAt": "2026-11-13T09:00:10.000Z",
                        "updatedAt": "2026-11-13T09:00:10.000Z",
                        "type": "assistant_message",
                        "messageId": "msg-a1",
                        "text": "All tests passed.",
                        "streaming": false
                    }
                }
            ],
            "updatedAt": "2026-11-13T09:00:10.000Z"
        }
    }));

    assert!(state.apply(snap), "snapshot should report changed");
    assert!(
        !state.working,
        "completed run in snapshot should leave working=false"
    );
    assert_eq!(state.entries.len(), 3, "snapshot should produce 3 entries");
    assert_eq!(
        state.entries[0],
        TimelineEntry::User {
            id: "item-u1".to_owned(),
            text: "Run tests".to_owned(),
            created_by_agent: false,
            sender: None,
            created_at: Some("2026-11-13T09:00:00.000Z".to_owned()),
            attachments: Vec::new(),
            is_steer: false,
            review_comments: Vec::new(),
            run_id: Some("run-1".to_owned()),
        },
        "first entry should be user message"
    );
    assert_eq!(
        state.entries[1],
        TimelineEntry::Tool {
            id: "item-cmd1".to_owned(),
            kind: "command".to_owned(),
            title: "cargo test".to_owned(),
            detail: Some("ok".to_owned()),
            status: ItemStatus::Completed,
            output_omitted: false,
        },
        "second entry should be completed command tool"
    );
    assert_eq!(
        state.entries[2],
        TimelineEntry::Assistant {
            id: "item-a1".to_owned(),
            markdown: "All tests passed.".to_owned(),
            streaming: false,
            created_at: Some("2026-11-13T09:00:10.000Z".to_owned()),
            run_id: Some("run-1".to_owned()),
            status: ItemStatus::Completed,
        },
        "third entry should be assistant reply"
    );

    // 2. New run starts -> working flips on.
    let run_created = decode_thread(json!({
        "kind": "event",
        "sequence": 6,
        "event": {
            "id": "ev-run-2-start",
            "threadId": "thread-1",
            "occurredAt": "2026-11-13T09:01:00.000Z",
            "type": "run.created",
            "payload": {
                "id": "run-2",
                "threadId": "thread-1",
                "ordinal": 2,
                "providerInstanceId": "claudeAgent",
                "modelSelection": { "instanceId": "claudeAgent", "model": "claude-haiku-5-5" },
                "providerThreadId": null,
                "userMessageId": "msg-u2",
                "rootNodeId": null,
                "activeAttemptId": null,
                "status": "running",
                "requestedAt": "2026-11-13T09:01:00.000Z",
                "startedAt": "2026-11-13T09:01:00.000Z",
                "completedAt": null,
                "checkpointId": null,
                "contextHandoffId": null
            }
        }
    }));
    assert!(
        state.apply(run_created),
        "run.created with running status should report change"
    );
    assert!(state.working, "working should flip to true on active run");

    // 3. Stream assistant reply delta by delta (via turn-item.updated, plus Event2 .delta).
    let stream_1 = decode_thread(json!({
        "kind": "event",
        "sequence": 7,
        "event": {
            "id": "ev-a2-1",
            "threadId": "thread-1",
            "occurredAt": "2026-11-13T09:01:01.000Z",
            "type": "turn-item.updated",
            "payload": {
                "id": "item-a2",
                "threadId": "thread-1",
                "runId": "run-2",
                "nodeId": null,
                "providerThreadId": null,
                "providerTurnId": null,
                "nativeItemRef": null,
                "parentItemId": null,
                "ordinal": 4,
                "status": "running",
                "title": null,
                "startedAt": "2026-11-13T09:01:01.000Z",
                "completedAt": null,
                "updatedAt": "2026-11-13T09:01:01.000Z",
                "type": "assistant_message",
                "messageId": "msg-a2",
                "text": "Hello",
                "streaming": true
            }
        }
    }));
    assert!(state.apply(stream_1), "first streaming chunk should update");
    assert_eq!(
        state.entries.last(),
        Some(&TimelineEntry::Assistant {
            id: "item-a2".to_owned(),
            markdown: "Hello".to_owned(),
            streaming: true,
            created_at: Some("2026-11-13T09:01:01.000Z".to_owned()),
            run_id: Some("run-2".to_owned()),
            status: ItemStatus::Running,
        }),
        "streaming entry should start with 'Hello'"
    );

    // Event2 incremental delta appends to the same entry.
    let delta_2 = decode_thread(json!({
        "kind": "event",
        "sequence": 8,
        "event": {
            "type": "assistant_message.delta",
            "payload": { "id": "item-a2", "delta": ", world" }
        }
    }));
    assert!(state.apply(delta_2), "Event2 delta should append text");
    assert_eq!(
        state.entries.last(),
        Some(&TimelineEntry::Assistant {
            id: "item-a2".to_owned(),
            markdown: "Hello, world".to_owned(),
            streaming: true,
            created_at: Some("2026-11-13T09:01:01.000Z".to_owned()),
            run_id: Some("run-2".to_owned()),
            status: ItemStatus::Running,
        }),
        "delta should append onto existing assistant entry"
    );

    // Final turn-item.updated completes the assistant reply.
    let stream_done = decode_thread(json!({
        "kind": "event",
        "sequence": 9,
        "event": {
            "id": "ev-a2-done",
            "threadId": "thread-1",
            "occurredAt": "2026-11-13T09:01:02.000Z",
            "type": "turn-item.updated",
            "payload": {
                "id": "item-a2",
                "threadId": "thread-1",
                "runId": "run-2",
                "nodeId": null,
                "providerThreadId": null,
                "providerTurnId": null,
                "nativeItemRef": null,
                "parentItemId": null,
                "ordinal": 4,
                "status": "completed",
                "title": null,
                "startedAt": "2026-11-13T09:01:01.000Z",
                "completedAt": "2026-11-13T09:01:02.000Z",
                "updatedAt": "2026-11-13T09:01:02.000Z",
                "type": "assistant_message",
                "messageId": "msg-a2",
                "text": "Hello, world!",
                "streaming": false
            }
        }
    }));
    assert!(state.apply(stream_done), "completion event should update");
    assert_eq!(
        state.entries.len(),
        4,
        "upserts by id should not duplicate streaming entries"
    );
    assert_eq!(
        state.entries[3],
        TimelineEntry::Assistant {
            id: "item-a2".to_owned(),
            markdown: "Hello, world!".to_owned(),
            streaming: false,
            created_at: Some("2026-11-13T09:01:02.000Z".to_owned()),
            run_id: Some("run-2".to_owned()),
            status: ItemStatus::Completed,
        },
        "completed assistant entry should have streaming=false"
    );

    // 4. Run finishes -> working flips off.
    let run_done = decode_thread(json!({
        "kind": "event",
        "sequence": 10,
        "event": {
            "id": "ev-run-2-done",
            "threadId": "thread-1",
            "occurredAt": "2026-11-13T09:01:03.000Z",
            "type": "run.updated",
            "payload": {
                "id": "run-2",
                "threadId": "thread-1",
                "ordinal": 2,
                "providerInstanceId": "claudeAgent",
                "modelSelection": { "instanceId": "claudeAgent", "model": "claude-haiku-5-5" },
                "providerThreadId": null,
                "userMessageId": "msg-u2",
                "rootNodeId": null,
                "activeAttemptId": null,
                "status": "completed",
                "requestedAt": "2026-11-13T09:01:00.000Z",
                "startedAt": "2026-11-13T09:01:00.000Z",
                "completedAt": "2026-11-13T09:01:03.000Z",
                "checkpointId": null,
                "contextHandoffId": null
            }
        }
    }));
    assert!(
        state.apply(run_done),
        "run.updated to completed should report change"
    );
    assert!(
        !state.working,
        "working should flip back to false when run completes"
    );
}

#[test]
fn thread_replays_real_conn_server_turn_and_permission_fixtures() {
    // 1. Real turn fixture: snapshot (working=true) -> streaming assistant -> completed -> run completed.
    let turn_frames = parse_json_array(include_str!("fixtures/thread_turn_stream.json"));
    let mut turn_state = ThreadState::default();
    let mut saw_working = false;
    let mut saw_streaming = false;

    for frame in turn_frames {
        let item = decode_thread(frame);
        turn_state.apply(item);
        if turn_state.working {
            saw_working = true;
        }
        if turn_state.entries.iter().any(|e| {
            matches!(
                e,
                TimelineEntry::Assistant {
                    streaming: true,
                    ..
                }
            )
        }) {
            saw_streaming = true;
        }
    }

    assert!(saw_working, "recorded turn should enter working=true");
    assert!(
        saw_streaming,
        "recorded turn should observe streaming assistant text"
    );
    assert!(
        !turn_state.working,
        "recorded turn should end with working=false"
    );
    assert_eq!(
        turn_state.entries.len(),
        2,
        "recorded turn should have user message + final assistant reply"
    );
    assert!(
        matches!(
            &turn_state.entries[1],
            TimelineEntry::Assistant { markdown, streaming: false, .. } if markdown == "hello from haiku"
        ),
        "final assistant message should match recorded reply, got {:?}",
        turn_state.entries[1]
    );

    // 2. Real permission fixture: command running -> approval waiting -> resolved -> assistant reply.
    let perm_frames = parse_json_array(include_str!("fixtures/thread_permission_stream.json"));
    let mut perm_state = ThreadState::default();
    let mut saw_pending_approval = false;

    for frame in perm_frames {
        let item = decode_thread(frame);
        perm_state.apply(item);
        if perm_state
            .entries
            .iter()
            .any(|e| matches!(e, TimelineEntry::Approval { .. }))
        {
            saw_pending_approval = true;
        }
    }

    assert!(
        saw_pending_approval,
        "permission fixture should surface pending TimelineEntry::Approval"
    );
    assert!(
        !perm_state.working,
        "permission fixture should finish with working=false"
    );
    assert!(
        !perm_state
            .entries
            .iter()
            .any(|e| matches!(e, TimelineEntry::Approval { .. })),
        "resolved approval should no longer remain pending Approval"
    );
    assert!(
        perm_state.entries.iter().any(|e| matches!(
            e,
            TimelineEntry::Tool {
                kind,
                status: ItemStatus::Completed,
                ..
            } if kind == "command"
        )),
        "command execution should finish Completed"
    );
}

#[test]
fn a_childs_pending_approval_reaches_its_parent_with_the_childs_own_details() {
    let frames = parse_json_array(include_str!("fixtures/thread_permission_stream.json"));
    let card_index = frames
        .iter()
        .position(|f| f["event"]["payload"]["type"] == "approval_request")
        .expect("fixture has an approval card");
    let mut child = ThreadState::default();
    for frame in &frames[..=card_index] {
        child.apply(decode_thread(frame.clone()));
    }
    let threads = std::collections::HashMap::from([("child".to_owned(), child)]);
    let listed = |id: &str| conn_state::ChildApprovalThread {
        id: id.to_owned(),
        request_id: threads["child"].pending_approvals()[0].request_id.clone(),
        title: "Review #278".to_owned(),
    };

    let approvals = conn_state::child_approvals(&[listed("child"), listed("unsynced")], &threads);
    assert_eq!(approvals.len(), 1, "an unsynchronized child adds nothing");
    let approval = &approvals[0];
    assert_eq!(approval.thread_id, "child");
    assert_eq!(approval.title, "Review #278");
    assert!(approval.answerable);
    assert_eq!(
        Some(&approval.request_id),
        threads["child"]
            .pending_approvals()
            .first()
            .map(|a| &a.request_id)
    );
    // The card shows the prompt, else the request kind.
    let kind = conn_state::request_kind_label(approval.details.request_kind);
    assert_eq!(
        approval.detail,
        approval.details.prompt.as_deref().unwrap_or(kind)
    );
    assert!(!approval.detail.is_empty());
}

#[test]
fn pending_approvals_follow_their_runtime_request() {
    let frames = parse_json_array(include_str!("fixtures/thread_permission_stream.json"));
    let is_runtime_request = |frame: &Value| frame["event"]["type"] == "runtime-request.updated";
    let replay = |frames: &[Value]| {
        let mut state = ThreadState::default();
        for frame in frames {
            let changed = state.apply(decode_thread(frame.clone()));
            if is_runtime_request(frame) {
                assert!(changed, "a runtime request change re-syncs views");
            }
        }
        state
    };
    let shows_approval_card = |state: &ThreadState| {
        state
            .entries
            .iter()
            .any(|e| matches!(e, TimelineEntry::Approval { .. }))
    };
    let request_index = frames
        .iter()
        .position(is_runtime_request)
        .expect("fixture has a pending runtime request");
    let card_index = frames
        .iter()
        .position(|f| f["event"]["payload"]["type"] == "approval_request")
        .expect("fixture has an approval card");
    let resolved_index = frames
        .iter()
        .rposition(is_runtime_request)
        .expect("fixture resolves the request");

    // Claude's live request takes decline feedback.
    let waiting = replay(&frames[..=card_index]);
    let approvals = waiting.pending_approvals();
    assert_eq!(approvals.len(), 1);
    assert!(approvals[0].answerable && approvals[0].supports_feedback);
    assert_eq!(
        Some(&approvals[0].request_id),
        waiting.approval_requests.get(&approvals[0].entry_id)
    );

    // Once the request resolves, its card is no longer a pending approval, even before the
    // card's own turn item catches up.
    let resolved = replay(&frames[..=resolved_index]);
    assert!(shows_approval_card(&resolved));
    assert!(resolved.pending_approvals().is_empty());

    // A request the provider can no longer answer stays pending but is not answerable.
    let mut stale = frames[..=card_index].to_vec();
    stale[request_index]["event"]["payload"]["responseCapability"] =
        json!({ "type": "not_resumable", "reason": "provider session ended" });
    let approvals = replay(&stale).pending_approvals();
    assert_eq!(approvals.len(), 1);
    assert!(!approvals[0].answerable && !approvals[0].supports_feedback);

    // A snapshot carries the same state through `runtimeRequests`.
    let mut snapshot = frames[0].clone();
    snapshot["projection"]["runtimeRequests"] =
        json!([frames[request_index]["event"]["payload"].clone()]);
    snapshot["projection"]["visibleTurnItems"]
        .as_array_mut()
        .expect("snapshot visible turn items")
        .push(json!({
            "position": 1,
            "sourceItemId": frames[card_index]["event"]["payload"]["id"].clone(),
            "sourceThreadId": frames[card_index]["event"]["payload"]["threadId"].clone(),
            "visibility": "local",
            "item": frames[card_index]["event"]["payload"].clone(),
        }));
    let approvals = replay(&[snapshot]).pending_approvals();
    assert_eq!(approvals.len(), 1);
    assert!(approvals[0].answerable && approvals[0].supports_feedback);
}

#[test]
fn approval_details_keep_what_the_approval_item_asks() {
    let frames = parse_json_array(include_str!("fixtures/thread_permission_stream.json"));
    let card_index = frames
        .iter()
        .position(|f| f["event"]["payload"]["type"] == "approval_request")
        .expect("fixture has an approval card");
    let mut frames = frames[..=card_index].to_vec();
    let card = &mut frames[card_index]["event"]["payload"];
    card["appName"] = json!("GitHub");
    card["reason"] = json!("  ");
    card["fullAccessOverride"] = json!("ask_rule");
    card["options"] = json!([
        { "decision": "accept", "label": "Run it" },
        { "decision": "decline", "label": "Skip", "warning": "The run stops here." }
    ]);
    let entry_id = card["id"].as_str().expect("card id").to_owned();

    let mut state = ThreadState::default();
    for frame in &frames {
        state.apply(decode_thread(frame.clone()));
    }
    let details = state
        .approval_details(&entry_id)
        .expect("the approval item's details are kept");
    assert_eq!(
        request_kind_label(details.request_kind),
        "command",
        "request kind"
    );
    assert_eq!(
        details.prompt.as_deref(),
        Some("echo conn-recording"),
        "prompt"
    );
    assert_eq!(details.reason, None, "a blank reason is dropped");
    assert_eq!(details.app_name.as_deref(), Some("GitHub"), "app name");
    assert_eq!(
        details.full_access_override,
        Some(conn_contract::OrchestrationV2TurnItemApprovalRequestFullAccessOverride::AskRule),
        "full-access override"
    );
    let options = details.options.as_ref().expect("provider options");
    assert_eq!(options.len(), 2, "both options");
    assert_eq!(
        options[1].warning.as_deref(),
        Some("The run stops here."),
        "option warning"
    );

    // A snapshot keeps the same details through its visible turn items.
    let mut snapshot = frames[0].clone();
    snapshot["projection"]["visibleTurnItems"]
        .as_array_mut()
        .expect("snapshot visible turn items")
        .push(json!({
            "position": 1,
            "sourceItemId": frames[card_index]["event"]["payload"]["id"].clone(),
            "sourceThreadId": frames[card_index]["event"]["payload"]["threadId"].clone(),
            "visibility": "local",
            "item": frames[card_index]["event"]["payload"].clone(),
        }));
    let mut from_snapshot = ThreadState::default();
    from_snapshot.apply(decode_thread(snapshot));
    assert_eq!(
        from_snapshot.approval_details(&entry_id),
        Some(details),
        "snapshot details match the streamed ones"
    );
}

#[test]
fn layout_toggles_selection_and_width_clamping() {
    let mut layout = LayoutState::default();
    assert!(layout.sidebar_open, "sidebar starts open");
    assert!(!layout.right_panel_open, "right panel starts closed");

    layout.toggle_sidebar();
    assert!(!layout.sidebar_open, "toggle_sidebar closes sidebar");
    layout.toggle_sidebar();
    assert!(layout.sidebar_open, "toggle_sidebar reopens sidebar");

    layout.toggle_right_panel();
    assert!(
        layout.right_panel_open,
        "toggle_right_panel opens right panel"
    );
    layout.toggle_right_panel();
    assert!(
        !layout.right_panel_open,
        "toggle_right_panel closes right panel"
    );

    // open_panel opens and selects; clicking the already-open tab toggles closed.
    layout.open_panel(RightPanelTab::Diff);
    assert!(layout.right_panel_open, "open_panel should open panel");
    assert_eq!(
        layout.right_panel_tab,
        RightPanelTab::Diff,
        "open_panel should select Diff tab"
    );

    layout.open_panel(RightPanelTab::Terminal);
    assert!(
        layout.right_panel_open,
        "open_panel with different tab should keep panel open"
    );
    assert_eq!(
        layout.right_panel_tab,
        RightPanelTab::Terminal,
        "open_panel should switch to Terminal tab"
    );

    layout.open_panel(RightPanelTab::Terminal);
    assert!(
        !layout.right_panel_open,
        "open_panel on already-open tab should toggle closed"
    );

    // Selection.
    layout.select_thread("proj-1", "thread-42");
    assert_eq!(
        layout.selected_project_id.as_deref(),
        Some("proj-1"),
        "select_thread sets selected_project_id"
    );
    assert_eq!(
        layout.selected_thread_id.as_deref(),
        Some("thread-42"),
        "select_thread sets selected_thread_id"
    );

    // Clamping.
    layout.set_sidebar_width(50.0);
    assert_eq!(
        layout.sidebar_width, SIDEBAR_MIN_WIDTH,
        "sidebar_width should clamp to min 200"
    );
    layout.set_sidebar_width(999.0);
    assert_eq!(
        layout.sidebar_width, SIDEBAR_MAX_WIDTH,
        "sidebar_width should clamp to max 480"
    );
    layout.set_sidebar_width(f32::NAN);
    assert_eq!(
        layout.sidebar_width, SIDEBAR_MAX_WIDTH,
        "NaN sidebar_width should be ignored"
    );

    layout.set_right_panel_width(100.0);
    assert_eq!(
        layout.right_panel_width, RIGHT_PANEL_MIN_WIDTH,
        "right_panel_width should clamp to min 320"
    );
    layout.set_right_panel_width(5000.0);
    assert_eq!(
        layout.right_panel_width, 5000.0,
        "a wide display's width is kept; the window clamps what is drawn"
    );
    layout.set_right_panel_width(100_000.0);
    assert_eq!(
        layout.right_panel_width, RIGHT_PANEL_MAX_WIDTH,
        "an absurd stored width is bounded"
    );

    layout.sidebar_width = f32::INFINITY;
    layout.right_panel_width = f32::NAN;
    layout.clamp_widths();
    assert_eq!(
        layout.sidebar_width, SIDEBAR_DEFAULT_WIDTH,
        "clamp_widths should reset non-finite sidebar_width to default"
    );
    assert_eq!(
        layout.right_panel_width, RIGHT_PANEL_DEFAULT_WIDTH,
        "clamp_widths should reset non-finite right_panel_width to default"
    );
}

#[test]
fn shell_partitions_settled_and_subagent_threads_and_finds_archived() {
    let mut state = ShellState::default();

    let mut settled = thread_json(
        "t-settled",
        "proj-1",
        "Settled in active list",
        "completed",
        "2026-11-13T09:04:00.000Z",
        None,
    );
    settled["settledAt"] = json!("2026-11-13T09:05:00.000Z");

    let mut subagent = thread_json(
        "t-sub",
        "proj-1",
        "Delegated subagent",
        "running",
        "2026-11-13T09:06:00.000Z",
        None,
    );
    subagent["lineage"] = json!({
        "rootThreadId": "t-active",
        "parentThreadId": "t-active",
        "relationshipToParent": "subagent"
    });

    let snap = decode_shell(json!({
        "kind": "snapshot",
        "snapshot": {
            "schemaVersion": 1,
            "snapshotSequence": 20,
            "projects": [
                project_json("proj-1", "Conn", "2026-11-13T09:00:00.000Z")
            ],
            "threads": [
                thread_json("t-active", "proj-1", "Active", "idle", "2026-11-13T09:03:00.000Z", None),
                settled,
                subagent
            ],
            "archivedThreads": [
                thread_json("t-archived", "proj-1", "Archived", "completed", "2026-11-13T09:02:00.000Z", None)
            ]
        }
    }));
    state.apply(snap);

    let active_ids: Vec<&str> = state
        .top_level_active_threads()
        .map(|t| t.id.as_str())
        .collect();
    assert_eq!(
        active_ids,
        vec!["t-active"],
        "settled and subagent threads must be excluded from top_level_active_threads"
    );

    assert_eq!(
        state.listed_ancestor("t-sub"),
        Some("t-active"),
        "an open subagent keeps its parent's row current"
    );
    assert_eq!(state.listed_ancestor("t-active"), Some("t-active"));
    assert_eq!(state.listed_ancestor("t-settled"), Some("t-settled"));
    assert_eq!(state.listed_ancestor("gone"), None);

    let settled_ids: Vec<&str> = state
        .top_level_settled_threads()
        .into_iter()
        .map(|t| t.id.as_str())
        .collect();
    assert_eq!(
        settled_ids,
        vec!["t-settled", "t-archived"],
        "top_level_settled_threads must combine settled active rows and archived rows newest-first"
    );

    assert!(
        state.find_thread("t-archived").is_some(),
        "find_thread must resolve archived threads"
    );
    assert!(
        state.find_thread("t-settled").is_some(),
        "find_thread must resolve settled threads"
    );
}

#[test]
fn thread_hydrates_deduped_message_bodies() {
    let mut state = ThreadState::new("thread-dedupe");
    let snap = decode_thread(json!({
        "kind": "snapshot",
        "snapshotSequence": 5,
        "turnItemsOmitLocalVisible": true,
        "projection": {
            "thread": thread_json("thread-dedupe", "proj-1", "Deduped", "completed", "2026-11-13T09:05:00.000Z", None),
            "runs": [],
            "attempts": [],
            "nodes": [],
            "subagents": [],
            "providerSessions": [],
            "providerThreads": [],
            "providerTurns": [],
            "runtimeRequests": [],
            "messages": [
                {
                    "id": "msg-u1",
                    "threadId": "thread-dedupe",
                    "runId": null,
                    "nodeId": null,
                    "role": "user",
                    "text": "Hydrated user prompt",
                    "attachments": [],
                    "streaming": false,
                    "createdBy": "user",
                    "creationSource": "web",
                    "createdAt": "2026-11-13T09:04:00.000Z",
                    "updatedAt": "2026-11-13T09:04:00.000Z"
                },
                {
                    "id": "msg-a1",
                    "threadId": "thread-dedupe",
                    "runId": null,
                    "nodeId": null,
                    "role": "assistant",
                    "text": "Hydrated assistant reply",
                    "attachments": [],
                    "streaming": false,
                    "createdBy": "agent",
                    "creationSource": "provider",
                    "createdAt": "2026-11-13T09:04:01.000Z",
                    "updatedAt": "2026-11-13T09:04:01.000Z"
                }
            ],
            "plans": [],
            "turnItems": [],
            "checkpointScopes": [],
            "checkpoints": [],
            "contextHandoffs": [],
            "contextTransfers": [],
            "visibleTurnItems": [
                {
                    "position": 0,
                    "visibility": "local",
                    "sourceThreadId": "thread-dedupe",
                    "sourceItemId": "item-u1",
                    "item": {
                        "type": "user_message",
                        "id": "item-u1",
                        "threadId": "thread-dedupe",
                        "runId": null,
                        "nodeId": "node-1",
                        "parentItemId": null,
                        "providerThreadId": null,
                        "providerTurnId": null,
                        "nativeItemRef": null,
                        "ordinal": 1,
                        "status": "completed",
                        "title": null,
                        "startedAt": "2026-11-13T09:04:00.000Z",
                        "completedAt": "2026-11-13T09:04:00.000Z",
                        "updatedAt": "2026-11-13T09:04:00.000Z",
                        "messageId": "msg-u1",
                        "text": "",
                        "textOmitted": true,
                        "attachments": [],
                        "createdBy": "user",
                        "creationSource": "web",
                        "inputIntent": "turn_start"
                    }
                },
                {
                    "position": 1,
                    "visibility": "local",
                    "sourceThreadId": "thread-dedupe",
                    "sourceItemId": "item-a1",
                    "item": {
                        "type": "assistant_message",
                        "id": "item-a1",
                        "threadId": "thread-dedupe",
                        "runId": null,
                        "nodeId": "node-1",
                        "parentItemId": null,
                        "providerThreadId": null,
                        "providerTurnId": null,
                        "nativeItemRef": null,
                        "ordinal": 2,
                        "status": "completed",
                        "title": null,
                        "startedAt": "2026-11-13T09:04:01.000Z",
                        "completedAt": "2026-11-13T09:04:01.000Z",
                        "updatedAt": "2026-11-13T09:04:01.000Z",
                        "messageId": "msg-a1",
                        "text": "",
                        "textOmitted": true,
                        "streaming": false
                    }
                }
            ],
            "updatedAt": "2026-11-13T09:05:00.000Z"
        }
    }));

    assert!(state.apply(snap), "compact deduped snapshot should apply");
    assert_eq!(
        state.entries.len(),
        2,
        "expected user and assistant entries"
    );
    assert!(
        matches!(&state.entries[0], TimelineEntry::User { text, .. } if text == "Hydrated user prompt"),
        "expected hydrated user prompt, got {:?}",
        state.entries[0]
    );
    assert!(
        matches!(&state.entries[1], TimelineEntry::Assistant { markdown, .. } if markdown == "Hydrated assistant reply"),
        "expected hydrated assistant reply, got {:?}",
        state.entries[1]
    );
}

#[test]
fn thread_bounded_snapshot_multi_page_prepend_and_deduplication() {
    fn projected_user(position: i64, id: &str, text: &str, ts: &str) -> Value {
        json!({
            "position": position,
            "visibility": "local",
            "sourceThreadId": "thread-bounded",
            "sourceItemId": id,
            "item": {
                "type": "user_message",
                "id": id,
                "threadId": "thread-bounded",
                "runId": format!("run-{id}"),
                "nodeId": null,
                "parentItemId": null,
                "providerThreadId": null,
                "providerTurnId": null,
                "nativeItemRef": null,
                "ordinal": position + 1,
                "status": "completed",
                "title": null,
                "startedAt": ts,
                "completedAt": ts,
                "updatedAt": ts,
                "messageId": format!("msg-{id}"),
                "text": text,
                "attachments": [],
                "createdBy": "user",
                "creationSource": "web",
                "inputIntent": "turn_start"
            }
        })
    }

    fn projected_assistant(position: i64, id: &str, text: &str, ts: &str) -> Value {
        json!({
            "position": position,
            "visibility": "local",
            "sourceThreadId": "thread-bounded",
            "sourceItemId": id,
            "item": {
                "type": "assistant_message",
                "id": id,
                "threadId": "thread-bounded",
                "runId": format!("run-{id}"),
                "nodeId": null,
                "parentItemId": null,
                "providerThreadId": null,
                "providerTurnId": null,
                "nativeItemRef": null,
                "ordinal": position + 1,
                "status": "completed",
                "title": null,
                "startedAt": ts,
                "completedAt": ts,
                "updatedAt": ts,
                "messageId": format!("msg-{id}"),
                "text": text,
                "streaming": false
            }
        })
    }

    let make_snapshot = |history_cursor: Option<&str>, has_more: Option<bool>| {
        let mut obj = json!({
            "kind": "snapshot",
            "snapshotSequence": 50,
            "projection": {
                "thread": {
                    "createdBy": "user",
                    "creationSource": "web",
                    "id": "thread-bounded",
                    "projectId": "proj-1",
                    "title": "Long thread",
                    "providerInstanceId": "claudeAgent",
                    "modelSelection": { "instanceId": "claudeAgent", "model": "claude-haiku-5-5" },
                    "runtimeMode": "full-access",
                    "interactionMode": "default",
                    "branch": null,
                    "worktreePath": null,
                    "lineage": { "rootThreadId": "thread-bounded", "parentThreadId": null, "relationshipToParent": null },
                    "forkedFrom": null,
                    "activeProviderThreadId": null,
                    "createdAt": "2026-11-13T09:00:00.000Z",
                    "updatedAt": "2026-11-13T09:10:00.000Z",
                    "archivedAt": null,
                    "settledOverride": null,
                    "settledAt": null,
                    "deletedAt": null
                },
                "runs": [],
                "attempts": [],
                "nodes": [],
                "subagents": [],
                "providerSessions": [],
                "providerThreads": [],
                "providerTurns": [],
                "runtimeRequests": [],
                "messages": [],
                "plans": [],
                "turnItems": [],
                "checkpointScopes": [],
                "checkpoints": [],
                "contextHandoffs": [],
                "contextTransfers": [],
                "visibleTurnItems": [
                    projected_user(10, "u3", "Latest prompt", "2026-11-13T09:09:00.000Z"),
                    projected_assistant(11, "a3", "Latest reply (live)", "2026-11-13T09:09:10.000Z")
                ],
                "updatedAt": "2026-11-13T09:10:00.000Z"
            }
        });
        if let Some(map) = obj.as_object_mut() {
            if let Some(cursor) = history_cursor {
                map.insert("historyCursor".to_owned(), json!(cursor));
            }
            if let Some(more) = has_more {
                map.insert("hasMoreHistory".to_owned(), json!(more));
            }
        }
        decode_thread(obj)
    };

    // 1. Backwards-compatibility: snapshot omitting bounded fields defaults has_more_history=false.
    let mut legacy = ThreadState::new("thread-bounded");
    legacy.apply(make_snapshot(None, None));
    assert!(!legacy.has_more_history);
    assert_eq!(legacy.history_cursor, None);
    assert!(!legacy.loading_earlier);

    // 2. Bounded snapshot populates history_cursor and has_more_history.
    let mut state = ThreadState::new("thread-bounded");
    state.apply(make_snapshot(Some("cursor-page-2"), Some(true)));
    assert!(state.has_more_history);
    assert_eq!(state.history_cursor.as_deref(), Some("cursor-page-2"));
    assert!(!state.loading_earlier);
    assert_eq!(state.sequence, Some(50));

    // 3. First history page: out-of-order positions + overlapping existing ID ("u3") + duplicate ID in page.
    state.loading_earlier = true;
    let page_2: conn_contract::OrchestrationV2ThreadHistoryPage = match from_json(json!({
        "snapshotSequence": 60,
        "items": [
            projected_assistant(5, "a2", "Middle reply", "2026-11-13T09:05:10.000Z"),
            projected_user(4, "u2", "Middle prompt", "2026-11-13T09:05:00.000Z"),
            projected_user(10, "u3", "Stale overlapping prompt", "2026-11-13T09:09:00.000Z")
        ],
        "nextCursor": "cursor-page-1",
        "hasMoreHistory": true
    })) {
        Ok(p) => p,
        Err(err) => panic!("failed to decode page_2: {err}"),
    };
    let added_2 = state.prepend_history_page(page_2);
    assert_eq!(added_2, 2, "overlapping existing u3 must be deduplicated");
    assert!(!state.loading_earlier, "prepend must clear loading_earlier");
    assert!(state.has_more_history);
    assert_eq!(state.history_cursor.as_deref(), Some("cursor-page-1"));
    assert_eq!(
        state.sequence,
        Some(50),
        "history page must not advance WS resume sequence"
    );
    let ids_after_p2: Vec<&str> = state.entries.iter().map(TimelineEntry::id).collect();
    assert_eq!(
        ids_after_p2,
        vec!["u2", "a2", "u3", "a3"],
        "prepended page must be sorted by position and placed ahead of existing entries"
    );
    assert!(
        matches!(&state.entries[2], TimelineEntry::User { text, .. } if text == "Latest prompt"),
        "existing live entry u3 must not be overwritten by older page"
    );
    assert_eq!(
        state.entry_run_id("a2"),
        Some("run-a2"),
        "timings must be recorded for prepended entries"
    );

    // 4. Second (final) history page clears has_more_history and history_cursor.
    state.loading_earlier = true;
    let page_1: conn_contract::OrchestrationV2ThreadHistoryPage = match from_json(json!({
        "snapshotSequence": 61,
        "items": [
            projected_user(0, "u1", "First prompt", "2026-11-13T09:00:00.000Z"),
            projected_assistant(1, "a1", "First reply", "2026-11-13T09:00:10.000Z"),
            projected_user(4, "u2", "Duplicate from page 2", "2026-11-13T09:05:00.000Z")
        ],
        "nextCursor": null,
        "hasMoreHistory": false
    })) {
        Ok(p) => p,
        Err(err) => panic!("failed to decode page_1: {err}"),
    };
    let added_1 = state.prepend_history_page(page_1);
    assert_eq!(added_1, 2);
    assert!(!state.has_more_history);
    assert_eq!(state.history_cursor, None);
    assert!(!state.loading_earlier);
    let ids_after_p1: Vec<&str> = state.entries.iter().map(TimelineEntry::id).collect();
    assert_eq!(
        ids_after_p1,
        vec!["u1", "a1", "u2", "a2", "u3", "a3"],
        "multi-page prepend must assemble complete chronological timeline"
    );
}

#[test]
fn thread_queued_messages_appear_edit_cancel_and_transition_to_user() {
    let mut state = ThreadState::new("thread-q");

    // 1. Snapshot with an active running turn and one queued run + message (with image attachment).
    let snap = decode_thread(json!({
        "kind": "snapshot",
        "snapshotSequence": 10,
        "projection": {
            "thread": thread_json("thread-q", "proj-1", "Queued test", "running", "2026-11-22T12:00:00.000Z", None),
            "runs": [
                {
                    "id": "run-active",
                    "threadId": "thread-q",
                    "ordinal": 1,
                    "providerInstanceId": "claudeAgent",
                    "modelSelection": { "instanceId": "claudeAgent", "model": "claude-haiku-5-5" },
                    "providerThreadId": null,
                    "userMessageId": "msg-1",
                    "rootNodeId": null,
                    "activeAttemptId": null,
                    "status": "running",
                    "requestedAt": "2026-11-22T12:00:00.000Z",
                    "startedAt": "2026-11-22T12:00:00.000Z",
                    "completedAt": null,
                    "checkpointId": null,
                    "contextHandoffId": null
                },
                {
                    "id": "run-q1",
                    "threadId": "thread-q",
                    "ordinal": 2,
                    "providerInstanceId": "claudeAgent",
                    "modelSelection": { "instanceId": "claudeAgent", "model": "claude-haiku-5-5" },
                    "providerThreadId": null,
                    "userMessageId": "msg-q1",
                    "rootNodeId": null,
                    "activeAttemptId": null,
                    "status": "queued",
                    "queuePosition": 1,
                    "requestedAt": "2026-11-22T12:00:05.000Z",
                    "startedAt": null,
                    "completedAt": null,
                    "checkpointId": null,
                    "contextHandoffId": null
                }
            ],
            "attempts": [],
            "nodes": [],
            "subagents": [],
            "providerSessions": [],
            "providerThreads": [],
            "providerTurns": [],
            "runtimeRequests": [],
            "messages": [
                {
                    "id": "msg-q1",
                    "threadId": "thread-q",
                    "runId": "run-q1",
                    "nodeId": null,
                    "role": "user",
                    "text": "First queued prompt",
                    "attachments": [
                        {
                            "type": "image",
                            "id": "att-img-1",
                            "name": "screenshot.png",
                            "mimeType": "image/png",
                            "sizeBytes": 4096
                        }
                    ],
                    "streaming": false,
                    "createdBy": "user",
                    "creationSource": "web",
                    "createdAt": "2026-11-22T12:00:05.000Z",
                    "updatedAt": "2026-11-22T12:00:05.000Z"
                }
            ],
            "plans": [],
            "turnItems": [],
            "checkpointScopes": [],
            "checkpoints": [],
            "contextHandoffs": [],
            "contextTransfers": [],
            "visibleTurnItems": [
                {
                    "position": 0,
                    "visibility": "local",
                    "sourceThreadId": "thread-q",
                    "sourceItemId": "item-1",
                    "item": {
                        "id": "item-1",
                        "threadId": "thread-q",
                        "runId": "run-active",
                        "nodeId": null,
                        "providerThreadId": null,
                        "providerTurnId": null,
                        "nativeItemRef": null,
                        "parentItemId": null,
                        "ordinal": 1,
                        "status": "completed",
                        "title": null,
                        "startedAt": "2026-11-22T12:00:00.000Z",
                        "completedAt": "2026-11-22T12:00:00.000Z",
                        "updatedAt": "2026-11-22T12:00:00.000Z",
                        "createdBy": "user",
                        "creationSource": "web",
                        "type": "user_message",
                        "messageId": "msg-1",
                        "inputIntent": "turn_start",
                        "text": "Active prompt",
                        "attachments": []
                    }
                }
            ],
            "updatedAt": "2026-11-22T12:00:05.000Z"
        }
    }));

    assert!(state.apply(snap), "snapshot with queued run should apply");
    assert!(state.working, "active run should mark working=true");
    assert_eq!(
        state.active_run_id(),
        Some("run-active"),
        "active_run_id should return the running run"
    );
    assert_eq!(
        state.entries.len(),
        2,
        "snapshot should contain active user message and trailing queued message"
    );
    assert!(
        matches!(
            &state.entries[1],
            TimelineEntry::QueuedUser {
                run_id,
                message_id,
                text,
                attachments,
                created_at,
                created_by_agent: false,
                ..
            } if run_id == "run-q1"
                && message_id == "msg-q1"
                && text == "First queued prompt"
                && attachments.len() == 1
                && created_at == "2026-11-22T12:00:05.000Z"
        ),
        "queued run should surface as TimelineEntry::QueuedUser with attachment preserved, got {:?}",
        state.entries[1]
    );

    // 2. Live edit (`queued-run.edit` emits `message.updated`).
    let edit_event = decode_thread(json!({
        "kind": "event",
        "sequence": 11,
        "event": {
            "id": "ev-edit-q1",
            "threadId": "thread-q",
            "occurredAt": "2026-11-22T12:00:10.000Z",
            "type": "message.updated",
            "payload": {
                "id": "msg-q1",
                "threadId": "thread-q",
                "runId": "run-q1",
                "nodeId": null,
                "role": "user",
                "text": "Edited queued prompt",
                "attachments": [
                    {
                        "type": "image",
                        "id": "att-img-1",
                        "name": "screenshot.png",
                        "mimeType": "image/png",
                        "sizeBytes": 4096
                    }
                ],
                "streaming": false,
                "createdBy": "user",
                "creationSource": "web",
                "createdAt": "2026-11-22T12:00:05.000Z",
                "updatedAt": "2026-11-22T12:00:10.000Z"
            }
        }
    }));
    assert!(
        state.apply(edit_event),
        "editing a queued message via message.updated should report change"
    );
    assert!(
        matches!(
            &state.entries[1],
            TimelineEntry::QueuedUser { text, attachments, .. }
                if text == "Edited queued prompt" && attachments.len() == 1
        ),
        "queued entry text should update in place, got {:?}",
        state.entries[1]
    );

    // 3. Second queued run arrives via live run.created + message.updated, and a live tool streams
    //    ahead of both queued messages.
    let q2_run = decode_thread(json!({
        "kind": "event",
        "sequence": 12,
        "event": {
            "id": "ev-q2-run",
            "threadId": "thread-q",
            "occurredAt": "2026-11-22T12:00:12.000Z",
            "type": "run.created",
            "payload": {
                "id": "run-q2",
                "threadId": "thread-q",
                "ordinal": 3,
                "providerInstanceId": "claudeAgent",
                "modelSelection": { "instanceId": "claudeAgent", "model": "claude-haiku-5-5" },
                "providerThreadId": null,
                "userMessageId": "msg-q2",
                "rootNodeId": null,
                "activeAttemptId": null,
                "status": "queued",
                "queuePosition": 2,
                "requestedAt": "2026-11-22T12:00:12.000Z",
                "startedAt": null,
                "completedAt": null,
                "checkpointId": null,
                "contextHandoffId": null
            }
        }
    }));
    state.apply(q2_run);
    let q2_msg = decode_thread(json!({
        "kind": "event",
        "sequence": 13,
        "event": {
            "id": "ev-q2-msg",
            "threadId": "thread-q",
            "occurredAt": "2026-11-22T12:00:12.000Z",
            "type": "message.updated",
            "payload": {
                "id": "msg-q2",
                "threadId": "thread-q",
                "runId": "run-q2",
                "nodeId": null,
                "role": "user",
                "text": "Second queued prompt",
                "attachments": [],
                "streaming": false,
                "createdBy": "user",
                "creationSource": "web",
                "createdAt": "2026-11-22T12:00:12.000Z",
                "updatedAt": "2026-11-22T12:00:12.000Z"
            }
        }
    }));
    assert!(
        state.apply(q2_msg),
        "message.updated for new queued run should append QueuedUser"
    );
    assert_eq!(state.entries.len(), 3, "should have 1 sent + 2 queued");

    let live_reply = decode_thread(json!({
        "kind": "event",
        "sequence": 14,
        "event": {
            "id": "ev-a1",
            "threadId": "thread-q",
            "occurredAt": "2026-11-22T12:00:13.000Z",
            "type": "turn-item.updated",
            "payload": {
                "id": "item-a1",
                "threadId": "thread-q",
                "runId": "run-active",
                "nodeId": null,
                "providerThreadId": null,
                "providerTurnId": null,
                "nativeItemRef": null,
                "parentItemId": null,
                "ordinal": 2,
                "status": "running",
                "title": null,
                "startedAt": "2026-11-22T12:00:13.000Z",
                "completedAt": null,
                "updatedAt": "2026-11-22T12:00:13.000Z",
                "type": "assistant_message",
                "messageId": "msg-a1",
                "text": "Working on it",
                "streaming": true
            }
        }
    }));
    assert!(state.apply(live_reply), "streaming reply should insert");
    assert!(
        matches!(&state.entries[1], TimelineEntry::Assistant { id, .. } if id == "item-a1"),
        "active turn item must insert ahead of trailing queued entries, got {:?}",
        state.entries
    );

    // 4. Cancel second queued message (`queued-run.cancel` -> `run.updated` status=cancelled).
    let cancel_q2 = decode_thread(json!({
        "kind": "event",
        "sequence": 15,
        "event": {
            "id": "ev-q2-cancel",
            "threadId": "thread-q",
            "occurredAt": "2026-11-22T12:00:14.000Z",
            "type": "run.updated",
            "payload": {
                "id": "run-q2",
                "threadId": "thread-q",
                "ordinal": 3,
                "providerInstanceId": "claudeAgent",
                "modelSelection": { "instanceId": "claudeAgent", "model": "claude-haiku-5-5" },
                "providerThreadId": null,
                "userMessageId": "msg-q2",
                "rootNodeId": null,
                "activeAttemptId": null,
                "status": "cancelled",
                "requestedAt": "2026-11-22T12:00:12.000Z",
                "startedAt": null,
                "completedAt": "2026-11-22T12:00:14.000Z",
                "checkpointId": null,
                "contextHandoffId": null
            }
        }
    }));
    assert!(state.apply(cancel_q2), "cancelling q2 should update state");
    assert!(
        state.working,
        "cancelling a queued run must NOT clear working while run-active is still running"
    );
    assert_eq!(
        state.entries.len(),
        3,
        "cancelled queued message should disappear"
    );

    // 5. Promote first queued message to steer (`run.updated` cancelled + `turn-item.updated`
    //    with `promoted_queued_to_steer` / `completed`).
    let promote_cancel = decode_thread(json!({
        "kind": "event",
        "sequence": 16,
        "event": {
            "id": "ev-q1-promote-run",
            "threadId": "thread-q",
            "occurredAt": "2026-11-22T12:00:15.000Z",
            "type": "run.updated",
            "payload": {
                "id": "run-q1",
                "threadId": "thread-q",
                "ordinal": 2,
                "providerInstanceId": "claudeAgent",
                "modelSelection": { "instanceId": "claudeAgent", "model": "claude-haiku-5-5" },
                "providerThreadId": null,
                "userMessageId": "msg-q1",
                "rootNodeId": null,
                "activeAttemptId": null,
                "status": "cancelled",
                "requestedAt": "2026-11-22T12:00:05.000Z",
                "startedAt": null,
                "completedAt": "2026-11-22T12:00:15.000Z",
                "checkpointId": null,
                "contextHandoffId": null
            }
        }
    }));
    assert!(
        state.apply(promote_cancel),
        "promote run cancel should apply"
    );
    let promote_item = decode_thread(json!({
        "kind": "event",
        "sequence": 17,
        "event": {
            "id": "ev-q1-promote-item",
            "threadId": "thread-q",
            "occurredAt": "2026-11-22T12:00:15.000Z",
            "type": "turn-item.updated",
            "payload": {
                "id": "turn-item:msg-q1",
                "threadId": "thread-q",
                "runId": "run-active",
                "nodeId": null,
                "providerThreadId": null,
                "providerTurnId": null,
                "nativeItemRef": null,
                "parentItemId": null,
                "ordinal": 3,
                "status": "completed",
                "title": null,
                "startedAt": "2026-11-22T12:00:15.000Z",
                "completedAt": "2026-11-22T12:00:15.000Z",
                "updatedAt": "2026-11-22T12:00:15.000Z",
                "createdBy": "user",
                "creationSource": "web",
                "type": "user_message",
                "messageId": "msg-q1",
                "inputIntent": "promoted_queued_to_steer",
                "text": "Edited queued prompt",
                "attachments": []
            }
        }
    }));
    assert!(state.apply(promote_item), "promoted turn item should apply");
    assert!(
        !state
            .entries
            .iter()
            .any(|e| matches!(e, TimelineEntry::QueuedUser { .. })),
        "promoted message should no longer be QueuedUser"
    );
    assert!(
        matches!(
            state.entries.last(),
            Some(TimelineEntry::User { id, text, created_by_agent: false, .. })
                if id == "turn-item:msg-q1" && text == "Edited queued prompt"
        ),
        "promoted queued message should transition to normal TimelineEntry::User, got {:?}",
        state.entries.last()
    );
}

#[test]
fn thread_pending_queued_turn_item_transitions_to_user_and_cancel() {
    let mut state = ThreadState::new("thread-pending-ti");

    // 1. Standalone pending QueuedTurn user_message turn item appears as QueuedUser.
    let pending = decode_thread(json!({
        "kind": "event",
        "sequence": 1,
        "event": {
            "id": "ev-ti-q1",
            "threadId": "thread-pending-ti",
            "occurredAt": "2026-11-22T12:10:00.000Z",
            "type": "turn-item.updated",
            "payload": {
                "id": "item-q1",
                "threadId": "thread-pending-ti",
                "runId": "run-q1",
                "nodeId": null,
                "providerThreadId": null,
                "providerTurnId": null,
                "nativeItemRef": null,
                "parentItemId": null,
                "ordinal": 1,
                "status": "pending",
                "title": null,
                "startedAt": "2026-11-22T12:10:00.000Z",
                "completedAt": null,
                "updatedAt": "2026-11-22T12:10:00.000Z",
                "createdBy": "user",
                "creationSource": "web",
                "type": "user_message",
                "messageId": "msg-q1",
                "inputIntent": "queued_turn",
                "text": "Wait my turn",
                "attachments": []
            }
        }
    }));
    assert!(
        state.apply(pending),
        "pending queued turn item should apply"
    );
    assert!(
        matches!(
            state.entries.as_slice(),
            [TimelineEntry::QueuedUser { id, run_id, text, .. }]
                if id == "item-q1" && run_id == "run-q1" && text == "Wait my turn"
        ),
        "pending QueuedTurn must map to QueuedUser, got {:?}",
        state.entries
    );

    // 2. Transitions from pending -> completed (started): becomes normal User entry.
    let started = decode_thread(json!({
        "kind": "event",
        "sequence": 2,
        "event": {
            "id": "ev-ti-q1-started",
            "threadId": "thread-pending-ti",
            "occurredAt": "2026-11-22T12:10:05.000Z",
            "type": "turn-item.updated",
            "payload": {
                "id": "item-q1",
                "threadId": "thread-pending-ti",
                "runId": "run-q1",
                "nodeId": null,
                "providerThreadId": null,
                "providerTurnId": null,
                "nativeItemRef": null,
                "parentItemId": null,
                "ordinal": 1,
                "status": "completed",
                "title": null,
                "startedAt": "2026-11-22T12:10:00.000Z",
                "completedAt": "2026-11-22T12:10:05.000Z",
                "updatedAt": "2026-11-22T12:10:05.000Z",
                "createdBy": "user",
                "creationSource": "web",
                "type": "user_message",
                "messageId": "msg-q1",
                "inputIntent": "queued_turn",
                "text": "Wait my turn",
                "attachments": []
            }
        }
    }));
    assert!(
        state.apply(started),
        "started queued turn item should apply"
    );
    assert!(
        matches!(
            state.entries.as_slice(),
            [TimelineEntry::User { id, text, created_by_agent: false, .. }]
                if id == "item-q1" && text == "Wait my turn"
        ),
        "started queued turn item must transition cleanly into TimelineEntry::User, got {:?}",
        state.entries
    );

    // 3. Another pending queued item cancelled via turn-item.updated disappears.
    let pending2 = decode_thread(json!({
        "kind": "event",
        "sequence": 3,
        "event": {
            "id": "ev-ti-q2",
            "threadId": "thread-pending-ti",
            "occurredAt": "2026-11-22T12:10:10.000Z",
            "type": "turn-item.updated",
            "payload": {
                "id": "item-q2",
                "threadId": "thread-pending-ti",
                "runId": "run-q2",
                "nodeId": null,
                "providerThreadId": null,
                "providerTurnId": null,
                "nativeItemRef": null,
                "parentItemId": null,
                "ordinal": 2,
                "status": "pending",
                "title": null,
                "startedAt": "2026-11-22T12:10:10.000Z",
                "completedAt": null,
                "updatedAt": "2026-11-22T12:10:10.000Z",
                "createdBy": "user",
                "creationSource": "web",
                "type": "user_message",
                "messageId": "msg-q2",
                "inputIntent": "queued_turn",
                "text": "Cancel me",
                "attachments": []
            }
        }
    }));
    assert!(
        state.apply(pending2),
        "second pending queued item should apply"
    );
    assert_eq!(state.entries.len(), 2, "second queued item should appear");

    let cancelled2 = decode_thread(json!({
        "kind": "event",
        "sequence": 4,
        "event": {
            "id": "ev-ti-q2-cancel",
            "threadId": "thread-pending-ti",
            "occurredAt": "2026-11-22T12:10:12.000Z",
            "type": "turn-item.updated",
            "payload": {
                "id": "item-q2",
                "threadId": "thread-pending-ti",
                "runId": "run-q2",
                "nodeId": null,
                "providerThreadId": null,
                "providerTurnId": null,
                "nativeItemRef": null,
                "parentItemId": null,
                "ordinal": 2,
                "status": "cancelled",
                "title": null,
                "startedAt": "2026-11-22T12:10:10.000Z",
                "completedAt": "2026-11-22T12:10:12.000Z",
                "updatedAt": "2026-11-22T12:10:12.000Z",
                "createdBy": "user",
                "creationSource": "web",
                "type": "user_message",
                "messageId": "msg-q2",
                "inputIntent": "queued_turn",
                "text": "Cancel me",
                "attachments": []
            }
        }
    }));
    assert!(
        state.apply(cancelled2),
        "cancelling pending queued item should report change"
    );
    assert_eq!(
        state.entries.len(),
        1,
        "cancelled pending queued item should be removed"
    );
}

/// Builds a `turn-item.updated` event with the common turn-item base fields merged into
/// `fields`.
fn turn_item_event(sequence: i64, fields: Value) -> ThreadStreamItem {
    let mut payload = json!({
        "threadId": "thread-cards",
        "runId": "run-1",
        "nodeId": null,
        "providerThreadId": null,
        "providerTurnId": null,
        "nativeItemRef": null,
        "parentItemId": null,
        "ordinal": sequence,
        "title": null,
        "startedAt": "2026-11-22T10:00:00.000Z",
        "completedAt": null,
        "updatedAt": "2026-11-22T10:00:05.000Z"
    });
    if let (Some(base), Value::Object(extra)) = (payload.as_object_mut(), fields) {
        base.extend(extra);
    }
    decode_thread(json!({
        "kind": "event",
        "sequence": sequence,
        "event": {
            "id": format!("ev-{sequence}"),
            "threadId": "thread-cards",
            "occurredAt": "2026-11-22T10:00:05.000Z",
            "type": "turn-item.updated",
            "payload": payload
        }
    }))
}

fn run_event(
    sequence: i64,
    kind: &str,
    run_id: &str,
    ordinal: i64,
    status: &str,
) -> ThreadStreamItem {
    decode_thread(json!({
        "kind": "event",
        "sequence": sequence,
        "event": {
            "id": format!("ev-run-{sequence}"),
            "threadId": "thread-cards",
            "occurredAt": "2026-11-22T10:00:00.000Z",
            "type": kind,
            "payload": {
                "id": run_id,
                "threadId": "thread-cards",
                "ordinal": ordinal,
                "providerInstanceId": "codex",
                "modelSelection": { "instanceId": "codex", "model": "gpt-5" },
                "providerThreadId": null,
                "userMessageId": format!("msg-{run_id}"),
                "rootNodeId": null,
                "activeAttemptId": null,
                "status": status,
                "requestedAt": "2026-11-22T10:00:00.000Z",
                "startedAt": "2026-11-22T10:00:00.000Z",
                "completedAt": null,
                "checkpointId": null,
                "contextHandoffId": null
            }
        }
    }))
}

fn pending_queued_event(sequence: i64, run_id: &str, message_id: &str) -> ThreadStreamItem {
    turn_item_event(
        sequence,
        json!({
            "id": format!("queued-{sequence}"), "type": "user_message", "status": "pending",
            "runId": run_id, "messageId": message_id, "inputIntent": "queued_turn",
            "text": "Queued prompt", "attachments": [], "createdBy": "user", "creationSource": "web"
        }),
    )
}

#[test]
fn dismiss_queued_run_advances_revision_only_when_state_changes() {
    for (tracked, has_row) in [(true, false), (false, true), (true, true)] {
        let mut state = ThreadState::new("thread-cards");
        if tracked {
            state.apply(run_event(1, "run.created", "r1", 1, "queued"));
        }
        if has_row {
            state.apply(pending_queued_event(2, "r1", "msg-r1"));
        }
        let revision = state.revision;
        assert!(
            !state.dismiss_queued_run("missing"),
            "unknown run is a no-op"
        );
        assert_eq!(state.revision, revision, "no-op preserves the chat cache");
        assert!(state.dismiss_queued_run("r1"), "queued state is dismissed");
        assert!(state.entries.is_empty(), "dismissal removes the queued row");
        assert!(
            state.revision > revision,
            "dismissal invalidates the chat cache"
        );
        let revision = state.revision;
        assert!(
            !state.dismiss_queued_run("r1"),
            "repeat dismissal is a no-op"
        );
        assert_eq!(
            state.revision, revision,
            "repeat dismissal preserves the cache"
        );
    }
}

#[test]
fn dismiss_queued_run_recomputes_working_from_remaining_runs() {
    for another_active in [false, true] {
        let mut state = ThreadState::new("thread-cards");
        state.apply(run_event(1, "run.created", "r1", 1, "queued"));
        if another_active {
            state.apply(run_event(2, "run.created", "r2", 2, "running"));
        }
        assert!(state.working, "an unheld queued run counts as working");
        assert!(state.dismiss_queued_run("r1"), "queued run is dismissed");
        assert_eq!(
            state.working, another_active,
            "only a remaining active run keeps the thread working"
        );
    }
}

#[test]
fn cancelling_a_run_preserves_a_distinct_untracked_queue_row_with_the_same_message() {
    let mut state = ThreadState::new("thread-cards");
    state.apply(run_event(1, "run.created", "r1", 1, "queued"));
    state.apply(pending_queued_event(2, "r1", "msg-r1"));
    state.apply(pending_queued_event(3, "r2", "msg-r1"));
    assert_eq!(state.entries.len(), 2, "both distinct runs are queued");

    assert!(state.apply(run_event(4, "run.updated", "r1", 1, "cancelled")));
    assert!(
        matches!(state.entries.as_slice(), [TimelineEntry::QueuedUser { run_id, message_id, .. }]
            if run_id == "r2" && message_id == "msg-r1"),
        "cancellation removes r1 but preserves r2: {:?}",
        state.entries
    );
}

#[test]
fn system_notice_level_comes_from_the_contract_not_the_text() {
    use conn_state::NoticeLevel;
    // Web marks every system notice that is not explicitly `info` as a runtime warning, so the
    // Codex "MCP server … failed to start" notice, which carries no level, is a warning too.
    let cases = [
        (None, NoticeLevel::Warning),
        (Some("info"), NoticeLevel::Info),
        (Some("warning"), NoticeLevel::Warning),
        (Some("error"), NoticeLevel::Warning),
    ];
    for (index, (level, expected)) in cases.into_iter().enumerate() {
        let mut item = json!({
            "id": format!("notice-{index}"), "type": "system_notice", "status": "completed",
            "message": "MCP client for `solo` failed to start: handshake failed",
        });
        if let Some(level) = level {
            item["level"] = json!(level);
        }
        let mut state = ThreadState::new("thread-cards");
        assert!(state.apply(turn_item_event(1, item)), "notice added");
        assert!(
            matches!(&state.entries[..], [TimelineEntry::Notice { level, .. }] if *level == expected),
            "level {level:?} maps to {expected:?}, got {:?}",
            state.entries
        );
    }
}

#[test]
fn an_mcp_sign_in_notice_becomes_a_sign_in_entry() {
    let mut state = ThreadState::new("thread-cards");
    assert!(state.apply(turn_item_event(
        1,
        json!({
            "id": "notice-auth", "type": "system_notice", "status": "completed",
            "level": "warning", "providerThreadId": "codex-thread-1",
            "message": "MCP server `linear` needs sign-in. Run `codex mcp login linear`.",
            "mcpSignIn": { "server": "linear" },
        }),
    )));
    assert_eq!(
        state.entries,
        vec![TimelineEntry::McpSignIn {
            id: "notice-auth".to_owned(),
            server: "linear".to_owned(),
            message: "MCP server `linear` needs sign-in. Run `codex mcp login linear`.".to_owned(),
            provider_thread_id: Some("codex-thread-1".to_owned()),
            notice_at_ms: conn_state::parse_iso8601_epoch_ms("2026-11-22T10:00:05.000Z"),
        }]
    );
}

fn notification_entry(
    source: Value,
    outcome: &str,
    summary: &str,
    detail: Option<&str>,
) -> TimelineEntry {
    let mut item = json!({
        "id": "wake-1", "type": "notification", "status": "completed",
        "source": source, "outcome": outcome, "summary": summary,
    });
    if let Some(detail) = detail {
        item["detail"] = json!(detail);
    }
    let mut state = ThreadState::new("thread-cards");
    assert!(state.apply(turn_item_event(1, item)), "notification added");
    assert_eq!(state.entries.len(), 1, "{:?}", state.entries);
    state.entries.remove(0)
}

fn background_command(
    entry: &TimelineEntry,
) -> (
    Option<&str>,
    conn_state::BackgroundCommandOutcome,
    Option<i64>,
    Option<&str>,
) {
    match entry {
        TimelineEntry::BackgroundCommand {
            label,
            outcome,
            exit_code,
            detail,
            ..
        } => (label.as_deref(), *outcome, *exit_code, detail.as_deref()),
        other => panic!("expected a background command card, got {other:?}"),
    }
}

fn card_summary(entry: &TimelineEntry) -> &str {
    match entry {
        TimelineEntry::BackgroundCommand { summary, .. } => summary,
        other => panic!("expected a background command card, got {other:?}"),
    }
}

#[test]
fn a_finished_background_command_becomes_a_command_card() {
    use conn_state::BackgroundCommandOutcome::Finished;
    let entry = notification_entry(
        json!({"kind": "command"}),
        "completed",
        "Command \"Wait for dev app rebuild\" finished",
        None,
    );
    assert_eq!(
        background_command(&entry),
        (Some("Wait for dev app rebuild"), Finished, None, None)
    );
}

#[test]
fn a_command_that_exited_non_zero_is_a_failed_card_with_its_code() {
    use conn_state::BackgroundCommandOutcome::Failed;
    let entry = notification_entry(
        json!({"kind": "command"}),
        "failed",
        "Command \"npm test\" failed (exit 2)",
        Some("Tests failed:\n  1) adds numbers"),
    );
    assert_eq!(
        background_command(&entry),
        (
            Some("npm test"),
            Failed,
            Some(2),
            Some("Tests failed:\n  1) adds numbers")
        )
    );
}

#[test]
fn the_server_summary_is_kept_whole_on_the_card() {
    for summary in [
        "Command \"Wait for dev app rebuild\" finished",
        "Command \"npm test\" failed (exit 2)",
        "Command \"sleep 600\" was stopped",
        "Command finished",
    ] {
        let outcome = if summary.contains("failed") {
            "failed"
        } else if summary.contains("stopped") {
            "cancelled"
        } else {
            "completed"
        };
        let entry = notification_entry(json!({"kind": "command"}), outcome, summary, None);
        assert_eq!(card_summary(&entry), summary);
    }
}

#[test]
fn free_text_in_the_detail_never_changes_the_status() {
    use conn_state::BackgroundCommandOutcome::Finished;
    // The command finished. Its output talks about exit codes and failures.
    for detail in [
        "previous exit code 1 ignored",
        "Background command \"make\" completed (exit code 3)",
        "exit 1",
        "retry failed twice, then it worked; exit code 255 from the helper",
        "FAILED: 0 tests, exit code -1",
    ] {
        let entry = notification_entry(
            json!({"kind": "command"}),
            "completed",
            "Command \"make\" finished",
            Some(detail),
        );
        assert_eq!(
            background_command(&entry),
            (Some("make"), Finished, None, Some(detail)),
            "detail {detail:?} must not make the command Failed"
        );
    }
}

#[test]
fn only_a_strict_trailing_exit_suffix_counts() {
    use conn_state::BackgroundCommandOutcome::{Failed, Finished};
    // An exit suffix inside the label is part of the label.
    let entry = notification_entry(
        json!({"kind": "command"}),
        "completed",
        "Command \"echo (exit 5)\" finished",
        None,
    );
    assert_eq!(
        background_command(&entry),
        (Some("echo (exit 5)"), Finished, None, None)
    );
    // A malformed suffix is not a code: the summary is not one the server writes, so it stays a
    // plain notice rather than guessing.
    for summary in [
        "Command \"make\" finished (exit 5",
        "Command \"make\" finished (exit +5)",
        "Command \"make\" finished (exit five)",
        "Command \"make\" finished (exit )",
    ] {
        let entry = notification_entry(json!({"kind": "command"}), "completed", summary, None);
        assert!(
            matches!(&entry, TimelineEntry::Notice { text, .. } if text == summary),
            "{summary:?} stays a plain notice, got {entry:?}"
        );
    }
    // The server's own suffix is trusted.
    let entry = notification_entry(
        json!({"kind": "command"}),
        "completed",
        "Command \"make\" finished (exit 3)",
        None,
    );
    assert_eq!(
        background_command(&entry),
        (Some("make"), Failed, Some(3), None)
    );
}

#[test]
fn a_zero_exit_stays_finished_and_a_stopped_command_says_so() {
    use conn_state::BackgroundCommandOutcome::{Finished, Stopped};
    let entry = notification_entry(
        json!({"kind": "command"}),
        "completed",
        "Command \"make\" finished (exit 0)",
        None,
    );
    assert_eq!(
        background_command(&entry),
        (Some("make"), Finished, Some(0), None)
    );
    let entry = notification_entry(
        json!({"kind": "command"}),
        "cancelled",
        "Command \"sleep 600\" was stopped",
        None,
    );
    assert_eq!(
        background_command(&entry),
        (Some("sleep 600"), Stopped, None, None)
    );
}

#[test]
fn a_command_without_a_label_and_a_legacy_source_still_make_a_card() {
    use conn_state::BackgroundCommandOutcome::Finished;
    let entry = notification_entry(
        json!({"kind": "background_command"}),
        "completed",
        "Command finished",
        None,
    );
    assert_eq!(background_command(&entry), (None, Finished, None, None));
}

#[test]
fn the_providers_summary_is_the_expandable_detail_unless_it_repeats_the_summary() {
    let entry = notification_entry(
        json!({"kind": "command"}),
        "completed",
        "Command \"make\" finished",
        Some("Command \"make\" finished"),
    );
    assert_eq!(
        background_command(&entry).3,
        None,
        "a detail that only repeats the summary is not worth expanding"
    );
    let entry = notification_entry(
        json!({"kind": "command"}),
        "completed",
        "Command \"make\" finished",
        Some("   "),
    );
    assert_eq!(background_command(&entry).3, None, "blank detail");
}

#[test]
fn other_notifications_stay_plain_notices() {
    let plain = |entry: TimelineEntry, text: &str| {
        assert!(
            matches!(&entry, TimelineEntry::Notice { text: t, .. } if t == text),
            "expected the plain notice {text:?}, got {entry:?}"
        );
    };
    // Other kinds of background work keep the pill.
    for (source, summary) in [
        (
            json!({"kind": "subagent"}),
            "Subagent \"Find the bug\" finished",
        ),
        (json!({"kind": "monitor"}), "Monitor reported new output"),
        (
            json!({"kind": "background_task"}),
            "Background task \"Backup\" finished",
        ),
    ] {
        plain(
            notification_entry(source, "completed", summary, None),
            summary,
        );
    }
    // A command notice that is not a finish.
    plain(
        notification_entry(
            json!({"kind": "command"}),
            "updated",
            "Command \"tail -f\" updated",
            None,
        ),
        "Command \"tail -f\" updated",
    );
}

fn background_work(
    entry: &TimelineEntry,
) -> (
    conn_state::BackgroundCommandOutcome,
    usize,
    Option<conn_state::BackgroundWorkKind>,
    Vec<(conn_state::BackgroundWorkKind, Option<&str>, Option<i64>)>,
) {
    match entry {
        TimelineEntry::BackgroundWork {
            outcome,
            count,
            kind,
            items,
            ..
        } => (
            *outcome,
            *count,
            *kind,
            items
                .iter()
                .map(|i| (i.kind, i.label.as_deref(), i.exit_code))
                .collect(),
        ),
        other => panic!("expected a background work card, got {other:?}"),
    }
}

#[test]
fn several_commands_become_one_card_with_a_row_each() {
    use conn_state::BackgroundCommandOutcome::{Failed, Finished, Stopped};
    use conn_state::BackgroundWorkKind::Command;
    // Two, with the server's own exit suffixes; the shared verb is `failed` because one failed.
    let entry = notification_entry(
        json!({"kind": "command"}),
        "failed",
        "Command \"make\" (exit 0) and command \"npm test\" (exit 2) failed",
        None,
    );
    assert_eq!(
        background_work(&entry),
        (
            Failed,
            2,
            Some(Command),
            vec![
                (Command, Some("make"), Some(0)),
                (Command, Some("npm test"), Some(2))
            ]
        )
    );
    // Three, as in Nick's thread: the duplicate stays two rows.
    let summary = "Command \"Build baseline server with fake provider\", command \"Build baseline server with fake provider\" and command \"Run server tools/check.sh\" failed";
    let entry = notification_entry(json!({"kind": "command"}), "failed", summary, None);
    assert_eq!(
        background_work(&entry),
        (
            Failed,
            3,
            Some(Command),
            vec![
                (
                    Command,
                    Some("Build baseline server with fake provider"),
                    None
                ),
                (
                    Command,
                    Some("Build baseline server with fake provider"),
                    None
                ),
                (Command, Some("Run server tools/check.sh"), None),
            ]
        )
    );
    assert!(
        matches!(&entry, TimelineEntry::BackgroundWork { summary: s, .. } if s == summary),
        "the summary is kept whole"
    );
    // All finished, all stopped, and one with no label.
    let entry = notification_entry(
        json!({"kind": "command"}),
        "completed",
        "Command \"a\" and command \"b\" finished",
        None,
    );
    assert_eq!(background_work(&entry).0, Finished);
    let entry = notification_entry(
        json!({"kind": "command"}),
        "cancelled",
        "Command \"sleep 1\" and command were stopped",
        None,
    );
    assert_eq!(
        background_work(&entry),
        (
            Stopped,
            2,
            Some(Command),
            vec![(Command, Some("sleep 1"), None), (Command, None, None)]
        )
    );
}

#[test]
fn a_completed_group_with_a_non_zero_exit_is_failed() {
    use conn_state::BackgroundCommandOutcome::Failed;
    let entry = notification_entry(
        json!({"kind": "command"}),
        "completed",
        "Command \"make\" (exit 0) and command \"lint\" (exit 1) finished",
        None,
    );
    assert_eq!(background_work(&entry).0, Failed);
}

#[test]
fn counted_and_mixed_work_make_a_card_too() {
    use conn_state::BackgroundCommandOutcome::{Failed, Finished};
    use conn_state::BackgroundWorkKind::{Command, Monitor};
    let entry = notification_entry(
        json!({"kind": "command"}),
        "failed",
        "4 commands failed",
        Some("one log line"),
    );
    assert_eq!(background_work(&entry), (Failed, 4, Some(Command), vec![]));
    let entry = notification_entry(
        json!({"kind": "background_task"}),
        "failed",
        "Command \"a\" and monitor \"b\" failed",
        None,
    );
    assert_eq!(
        background_work(&entry),
        (
            Failed,
            2,
            None,
            vec![(Command, Some("a"), None), (Monitor, Some("b"), None)]
        )
    );
    let entry = notification_entry(
        json!({"kind": "monitor"}),
        "completed",
        "Monitor \"CI\" and monitor \"deploy\" finished",
        None,
    );
    assert_eq!(background_work(&entry).2, Some(Monitor));
    let entry = notification_entry(
        json!({"kind": "background_task"}),
        "completed",
        "5 background tasks finished",
        None,
    );
    assert_eq!(background_work(&entry), (Finished, 5, None, vec![]));
}

#[test]
fn a_label_with_quotes_parses_only_when_one_reading_fits() {
    use conn_state::BackgroundWorkKind::Command;
    // Quotes inside a label that cannot be a join.
    let entry = notification_entry(
        json!({"kind": "command"}),
        "failed",
        "Command \"echo \"hi\"\" and command \"make\" failed",
        None,
    );
    assert_eq!(
        background_work(&entry).3,
        vec![
            (Command, Some("echo \"hi\""), None),
            (Command, Some("make"), None)
        ]
    );
    // A label that itself reads as a join: two readings, so it stays a plain notice.
    let summary = "Command \"a\" and command \"b\", command \"c\" and command \"d\" failed";
    let entry = notification_entry(json!({"kind": "command"}), "failed", summary, None);
    assert!(
        matches!(&entry, TimelineEntry::Notice { text, .. } if text == summary),
        "ambiguous: {entry:?}"
    );
}

#[test]
fn several_work_notices_the_server_does_not_write_stay_plain() {
    for (source, outcome, summary) in [
        // The source and the names disagree.
        (
            json!({"kind": "command"}),
            "failed",
            "Command \"a\" and monitor \"b\" failed",
        ),
        (
            json!({"kind": "monitor"}),
            "failed",
            "Command \"a\" and command \"b\" failed",
        ),
        // The outcome and the verb disagree.
        (
            json!({"kind": "command"}),
            "completed",
            "Command \"a\" and command \"b\" failed",
        ),
        // Subagents keep their pill.
        (
            json!({"kind": "subagent"}),
            "completed",
            "Subagent \"a\" and subagent \"b\" finished",
        ),
        (
            json!({"kind": "subagent"}),
            "completed",
            "2 subagents finished",
        ),
        // Not joined the server's way.
        (
            json!({"kind": "command"}),
            "failed",
            "Command \"a\", command \"b\" failed",
        ),
        (
            json!({"kind": "command"}),
            "failed",
            "Command \"a\" and command \"b\" and command \"c\" failed",
        ),
        (
            json!({"kind": "command"}),
            "failed",
            "command \"a\" and command \"b\" failed",
        ),
        (json!({"kind": "command"}), "failed", "1 commands failed"),
        (json!({"kind": "command"}), "failed", "02 commands failed"),
        (
            json!({"kind": "command"}),
            "failed",
            "Command and command failed",
        ),
        (
            json!({"kind": "command"}),
            "updated",
            "Command \"a\" and command \"b\" updated",
        ),
    ] {
        let entry = notification_entry(source, outcome, summary, None);
        assert!(
            matches!(&entry, TimelineEntry::Notice { text, .. } if text == summary),
            "{summary:?} stays a plain notice, got {entry:?}"
        );
    }
}

#[test]
fn handoff_notice_shows_endpoints_without_the_provider_transcript() {
    let mut item = json!({
        "id": "handoff-row", "type": "handoff", "status": "completed",
        "contextHandoffId": "handoff-1", "strategy": "full_thread_summary",
        "fromProviderThreadIds": ["source"], "toProviderThreadId": "target",
        "fromProviderInstanceIds": ["claude"], "toProviderInstanceId": "codex",
        "fromModelSelections": [{"instanceId": "claude", "model": "sonnet"}],
        "toModel": "gpt-5", "summary": "Provider context handoff.\n[Historical user]".repeat(100)
    });
    let mut state = ThreadState::new("thread-cards");
    assert!(
        state.apply(turn_item_event(1, item.clone())),
        "handoff added"
    );
    assert!(
        matches!(&state.entries[..], [TimelineEntry::Notice { text, level: conn_state::NoticeLevel::Info, .. }]
        if text == "Context handoff · sonnet → gpt-5"),
        "handoff shows model endpoints"
    );

    item["fromModelSelections"] = Value::Null;
    item["toModel"] = Value::Null;
    item["status"] = json!("failed");
    assert!(
        state.apply(turn_item_event(2, item)),
        "failed handoff updated"
    );
    assert!(
        matches!(&state.entries[..], [TimelineEntry::Notice { text, level: conn_state::NoticeLevel::Error, .. }]
        if text == "Context handoff · claude → codex"),
        "older handoffs fall back to provider endpoints"
    );
}

#[test]
fn user_input_request_maps_to_interactive_card_and_answer_history() {
    let mut state = ThreadState::new("thread-cards");
    let pending = turn_item_event(
        1,
        json!({
            "id": "item-q",
            "status": "waiting",
            "type": "user_input_request",
            "requestId": "req-q",
            "responseMode": "message",
            "questions": [
                {
                    "id": "q-lang",
                    "header": "Language",
                    "question": "Which **language**?",
                    "options": [
                        { "label": "Rust", "description": "Fast" },
                        { "label": "Go", "description": "Simple", "value": "golang" }
                    ]
                },
                {
                    "id": "q-tools",
                    "header": "Tools",
                    "question": "Pick tools",
                    "multiSelect": true,
                    "allowCustomAnswer": false,
                    "options": [
                        { "label": "fmt", "description": "" },
                        { "label": "clippy", "description": "" }
                    ]
                }
            ]
        }),
    );
    assert!(state.apply(pending), "pending question should apply");
    let Some(TimelineEntry::UserInputRequest {
        request_id,
        questions,
        pending,
        dismissible,
        answers,
        created_at,
        ..
    }) = state.entries.first()
    else {
        panic!("expected UserInputRequest, got {:?}", state.entries);
    };
    assert_eq!(
        request_id, "req-q",
        "request id is preserved for runtime-request.respond"
    );
    assert!(*pending, "waiting question without answer is pending");
    assert!(*dismissible, "message-mode questions are dismissible");
    assert!(answers.is_empty(), "pending question has no answers");
    assert_eq!(created_at.as_deref(), Some("2026-11-22T10:00:00.000Z"));
    assert_eq!(questions.len(), 2, "both questions map");
    assert!(questions[1].multi_select && !questions[1].allow_custom_answer);
    assert_eq!(
        questions[0].options[1].answer_value(),
        "golang",
        "value beats label"
    );
    assert!(
        !state
            .entries
            .iter()
            .any(|e| matches!(e, TimelineEntry::Approval { .. })),
        "questions must never render as Approve/Decline rows"
    );

    // Draft answers: single select replaces, multi select toggles, custom text wins.
    let lang = &questions[0];
    let tools = &questions[1];
    let mut drafts: HashMap<String, UserInputDraft> = HashMap::new();
    assert_eq!(
        build_user_input_answers(questions, &drafts),
        None,
        "unanswered"
    );
    let d = lang.toggle_option(None, "Rust");
    let d = lang.toggle_option(Some(&d), "golang");
    assert_eq!(
        d.selected,
        vec!["golang".to_owned()],
        "single select keeps one value"
    );
    assert!(lang.is_option_selected(Some(&d), "golang"));
    drafts.insert("q-lang".to_owned(), d);
    let t = tools.toggle_option(None, "fmt");
    let t = tools.toggle_option(Some(&t), "clippy");
    let t = tools.toggle_option(Some(&t), "fmt");
    assert_eq!(
        t.selected,
        vec!["clippy".to_owned()],
        "multi select toggles off"
    );
    assert_eq!(
        tools.toggle_option(Some(&t), "unknown"),
        t,
        "unknown option leaves the draft unchanged"
    );
    drafts.insert("q-tools".to_owned(), t);
    assert_eq!(
        build_user_input_answers(questions, &drafts),
        Some(vec![
            (
                "q-lang".to_owned(),
                UserInputAnswerValue::Single("golang".to_owned())
            ),
            (
                "q-tools".to_owned(),
                UserInputAnswerValue::Multi(vec!["clippy".to_owned()])
            ),
        ]),
        "all questions answered"
    );
    let custom = lang.set_custom_answer(drafts.get("q-lang"), "  Zig  ");
    assert!(custom.selected.is_empty(), "typing clears selections");
    assert!(!lang.is_option_selected(Some(&custom), "golang"));
    assert_eq!(
        lang.resolve_answer(Some(&custom)),
        Some(UserInputAnswerValue::Single("Zig".to_owned())),
        "custom answer is trimmed and wins"
    );
    assert_eq!(
        tools.set_custom_answer(drafts.get("q-tools"), "nope"),
        drafts["q-tools"],
        "custom answers are ignored when the provider disallows them"
    );

    // Answered: the same item now carries `questionAnswer` and renders as history.
    let answered = turn_item_event(
        2,
        json!({
            "id": "item-q",
            "status": "completed",
            "type": "user_input_request",
            "requestId": "req-q",
            "questions": [
                { "id": "q-lang", "header": "Language", "question": "Which language?", "options": [] },
                { "id": "q-tools", "header": "Tools", "question": "Pick tools", "options": [] }
            ],
            "questionAnswer": {
                "requestId": "req-q",
                "questionTextById": { "q-lang": "Which language do you want?" },
                "answers": { "q-lang": "golang", "q-tools": ["fmt", "clippy"] },
                "attachmentsByQuestionId": {}
            }
        }),
    );
    assert!(state.apply(answered), "answer should apply");
    let Some(TimelineEntry::UserInputRequest {
        pending,
        answers,
        dismissible,
        ..
    }) = state.entries.first()
    else {
        panic!("expected answered UserInputRequest");
    };
    assert!(!*pending, "answered question is no longer pending");
    assert!(!*dismissible, "non-message requests are not dismissible");
    assert_eq!(answers.len(), 2, "both answers recorded");
    assert_eq!(
        answers[0].question, "Which language do you want?",
        "questionTextById wins"
    );
    assert_eq!(answers[0].answer, "golang");
    assert_eq!(answers[1].answer, "fmt, clippy", "multi answers join");
}

#[test]
fn secret_request_maps_to_secret_card_with_status() {
    let mut state = ThreadState::new("thread-cards");
    let pending = turn_item_event(
        1,
        json!({
            "id": "item-secret",
            "status": "waiting",
            "type": "secret_request",
            "label": "GITHUB_TOKEN",
            "reason": "Needed to open the PR",
            "url": "https://github.com/settings/tokens",
            "placeholder": "ghp_...",
            "delivery": "file",
            "secretStatus": "pending"
        }),
    );
    assert!(state.apply(pending), "pending secret should apply");
    assert_eq!(
        state.entries,
        vec![TimelineEntry::SecretRequest {
            id: "item-secret".to_owned(),
            label: "GITHUB_TOKEN".to_owned(),
            reason: "Needed to open the PR".to_owned(),
            url: Some("https://github.com/settings/tokens".to_owned()),
            placeholder: Some("ghp_...".to_owned()),
            file_delivery: true,
            status: SecretRequestStatus::Pending,
            pending: true,
            created_at: Some("2026-11-22T10:00:00.000Z".to_owned()),
        }],
        "pending secret maps to a SecretRequest card, never an approval"
    );

    let saved = turn_item_event(
        2,
        json!({
            "id": "item-secret",
            "status": "completed",
            "type": "secret_request",
            "label": "GITHUB_TOKEN",
            "reason": "Needed to open the PR",
            "secretStatus": "saved"
        }),
    );
    assert!(state.apply(saved), "saved secret should apply");
    assert!(
        matches!(
            state.entries.first(),
            Some(TimelineEntry::SecretRequest {
                pending: false,
                status: SecretRequestStatus::Saved,
                url: None,
                file_delivery: false,
                ..
            })
        ),
        "saved secret is settled, got {:?}",
        state.entries
    );
}

#[test]
fn proposed_plan_maps_to_plan_card_with_title_and_preview() {
    let mut state = ThreadState::new("thread-cards");
    let body: String = (1..=25).map(|i| format!("- Step {i}\n")).collect();
    let markdown = format!("# Ship the timeline cards\n\n## Summary\n\nPort the cards.\n\n{body}");
    let plan = turn_item_event(
        1,
        json!({
            "id": "item-plan",
            "status": "completed",
            "type": "proposed_plan",
            "planId": "plan-1",
            "markdown": markdown,
            "streaming": false
        }),
    );
    assert!(state.apply(plan), "plan should apply");
    let Some(TimelineEntry::ProposedPlan {
        title,
        run_id,
        markdown: plan_md,
        status,
        ..
    }) = state.entries.first()
    else {
        panic!("expected ProposedPlan, got {:?}", state.entries);
    };
    assert_eq!(
        title, "Ship the timeline cards",
        "title comes from the first heading"
    );
    assert_eq!(run_id.as_deref(), Some("run-1"));
    assert_eq!(*status, ItemStatus::Completed);
    assert!(plan_can_collapse(plan_md), "25+ lines collapse");
    let display = strip_displayed_plan_markdown(plan_md);
    assert!(
        display.starts_with("Port the cards."),
        "title and Summary headings are stripped, got {display:?}"
    );
    let preview = collapsed_plan_preview(plan_md, 10);
    assert_eq!(
        preview.lines().filter(|l| !l.trim().is_empty()).count(),
        11,
        "10 lines + ..."
    );
    assert!(preview.ends_with("\n\n..."), "preview marks hidden content");
    assert!(
        !plan_can_collapse("# Short\n\nOne step."),
        "short plans stay open"
    );
}

#[test]
fn subagent_maps_to_clickable_link_with_status_and_detail() {
    let mut state = ThreadState::new("thread-cards");
    let running = turn_item_event(
        1,
        json!({
            "id": "item-sub",
            "status": "running",
            "title": "Subagent: /root/work/code_reviewer",
            "type": "subagent",
            "subagentId": "sub-1",
            "origin": "app_owned",
            "driver": "codex",
            "providerInstanceId": "codex",
            "childThreadId": "thread-child",
            "prompt": "Review the diff",
            "progress": "Reading [main.rs](src/main.rs)\n- `cargo test`",
            "result": null
        }),
    );
    assert!(state.apply(running), "subagent should apply");
    assert_eq!(
        state.entries,
        vec![TimelineEntry::Subagent {
            id: "item-sub".to_owned(),
            child_thread_id: Some("thread-child".to_owned()),
            title: "Code Reviewer".to_owned(),
            role: "codex".to_owned(),
            status: TurnItemStatus::Running,
            // The card renders the Markdown; `plain_subagent_detail` gives web's one plain line.
            summary: Some("Reading [main.rs](src/main.rs)\n- `cargo test`".to_owned()),
            remote_child: None,
            created_at: Some("2026-11-22T10:00:05.000Z".to_owned()),
            started_at: Some("2026-11-22T10:00:00.000Z".to_owned()),
            completed_at: None,
        }],
        "subagent is a first-class link row, not a folded tool"
    );

    let done = turn_item_event(
        2,
        json!({
            "id": "item-sub",
            "status": "completed",
            "title": "Reviewer",
            "type": "subagent",
            "subagentId": "sub-1",
            "origin": "app_owned",
            "driver": "codex",
            "providerInstanceId": "codex",
            "childThreadId": null,
            "remoteChild": {"threadId":"child-mini","environmentId":"env-mini","label":"mini"},
            "prompt": "Review the diff",
            "progress": "Still reading",
            "result": "Child task ended with status completed"
        }),
    );
    assert!(state.apply(done), "settled subagent should apply");
    assert!(
        matches!(
            state.entries.first(),
            Some(TimelineEntry::Subagent {
                child_thread_id: None,
                remote_child: Some(remote),
                summary: None,
                status: TurnItemStatus::Completed,
                ..
            }) if remote.thread_id == "child-mini" && remote.environment_id == "env-mini"
        ),
        "generic child-end result hides the detail, got {:?}",
        state.entries
    );
    assert_eq!(
        subagent_status_visual(TurnItemStatus::Completed),
        (SubagentTone::Success, "Completed")
    );
    assert_eq!(
        subagent_status_visual(TurnItemStatus::Interrupted),
        (SubagentTone::Stopped, "Stopped")
    );
    assert_eq!(format_subagent_display_title("Plain title"), "Plain title");
    assert_eq!(
        conn_state::plain_subagent_detail("Reading [main.rs](src/main.rs)\n- `cargo test`"),
        "Reading main.rs cargo test"
    );
}

#[test]
fn user_message_keeps_review_comments_from_context_records() {
    let mut state = ThreadState::new("thread-review");
    let message = turn_item_event(
        1,
        json!({
            "id": "item-review",
            "status": "completed",
            "createdBy": "user",
            "creationSource": "web",
            "type": "user_message",
            "messageId": "msg-review",
            "inputIntent": "turn_start",
            "text": "[app.rs L12](t3-context://v1/review-comment/review_1)",
            "attachments": [],
            "context": { "version": 1, "records": [
                { "version": 1, "contextId": "review_1", "kind": "review-comment",
                  "label": "app.rs L12", "sectionId": "file:src/app.rs",
                  "sectionTitle": "File comment", "filePath": "src/app.rs",
                  "startIndex": 11, "endIndex": 11, "rangeLabel": "L12",
                  "text": " Keep this check here. ", "diff": "- a\n+ b\n",
                  "fenceLanguage": "diff" },
                { "version": 1, "contextId": "mention_1", "kind": "mention",
                  "label": "x", "path": "x" },
                { "version": 1, "contextId": "review_bad", "kind": "review-comment",
                  "rangeLabel": "L1" }
            ] }
        }),
    );
    assert!(state.apply(message));
    let Some(TimelineEntry::User {
        review_comments,
        text,
        ..
    }) = state.entries.first()
    else {
        panic!("expected user entry, got {:?}", state.entries);
    };
    assert_eq!(review_comments.len(), 1, "only the complete review record");
    assert_eq!(review_comments[0].label(), "app.rs · #12");
    assert_eq!(review_comments[0].text, "Keep this check here.");
    assert_eq!(review_comments[0].diff, "- a\n+ b");
    assert_eq!(review_comments[0].fence_language.as_deref(), Some("diff"));
    assert_eq!(text_without_review_comments(text), "");
}

/// An agent's message keeps who sent it: a thread on this environment by id, or a thread on a
/// linked environment by environment, id and title. The linked sender wins when both arrive.
#[test]
fn agent_message_keeps_its_sender() {
    let mut state = ThreadState::new("thread-inbox");
    let agent_message = |seq: i64, id: &str, sender: Value| {
        let mut item = json!({
            "id": id,
            "status": "completed",
            "createdBy": "agent",
            "creationSource": "mcp",
            "type": "user_message",
            "messageId": format!("msg-{id}"),
            "inputIntent": "turn_start",
            "text": "Report",
            "attachments": []
        });
        if let (Some(item), Some(sender)) = (item.as_object_mut(), sender.as_object()) {
            item.extend(sender.clone());
        }
        turn_item_event(seq, item)
    };
    assert!(state.apply(agent_message(
        1,
        "item-local",
        json!({ "senderThreadId": "thread-sender" })
    )));
    assert!(state.apply(agent_message(
        2,
        "item-linked",
        json!({
            "senderThreadId": "thread-sender",
            "linkedSender": {
                "environmentId": "env-b",
                "threadId": "thread-remote",
                "title": "Release reviews"
            }
        })
    )));
    let senders: Vec<_> = state
        .entries
        .iter()
        .filter_map(|entry| match entry {
            TimelineEntry::User {
                created_by_agent: true,
                sender,
                ..
            } => Some(sender.clone()),
            _ => None,
        })
        .collect();
    assert_eq!(
        senders,
        [
            Some(AgentMessageSender::LocalThread("thread-sender".into())),
            Some(AgentMessageSender::Linked {
                environment_id: "env-b".into(),
                thread_id: "thread-remote".into(),
                title: "Release reviews".into(),
            }),
        ]
    );
}

#[test]
fn user_message_preserves_attachments_steer_and_timestamps() {
    let mut state = ThreadState::new("thread-cards");
    assert!(state.apply(run_event(1, "run.created", "run-1", 1, "running")));
    let steer = turn_item_event(
        2,
        json!({
            "id": "item-steer",
            "status": "completed",
            "createdBy": "user",
            "creationSource": "web",
            "type": "user_message",
            "messageId": "msg-steer",
            "inputIntent": "promoted_queued_to_steer",
            "text": "Also update docs",
            "attachments": [
                { "type": "image", "id": "att-1", "name": "shot.png", "mimeType": "image/png", "sizeBytes": 42 }
            ]
        }),
    );
    assert!(state.apply(steer), "steer message should apply");
    let Some(TimelineEntry::User {
        is_steer,
        attachments,
        created_at,
        run_id,
        created_by_agent,
        ..
    }) = state.entries.first()
    else {
        panic!("expected user entry, got {:?}", state.entries);
    };
    assert!(
        *is_steer,
        "promoted-to-steer messages carry the Steer marker"
    );
    assert!(!*created_by_agent);
    assert_eq!(attachments.len(), 1, "attachments are preserved");
    assert_eq!(created_at.as_deref(), Some("2026-11-22T10:00:00.000Z"));
    assert_eq!(run_id.as_deref(), Some("run-1"));

    // Run status accessors drive `You stopped after ...` fold labels.
    assert_eq!(state.latest_run_id(), Some("run-1"));
    assert_eq!(state.run_status("run-1"), Some(RunStatus::Running));
    assert!(state.apply(run_event(3, "run.updated", "run-1", 1, "interrupted")));
    assert_eq!(state.run_status("run-1"), Some(RunStatus::Interrupted));

    // Day-aware timestamps and the ordinal tooltip.
    let now = LocalDateTime {
        year: 2026,
        month: 11,
        day: 22,
        hour: 15,
        minute: 0,
    };
    let at = |year, month, day| LocalDateTime {
        year,
        month,
        day,
        hour: 14,
        minute: 2,
    };
    assert_eq!(format_day_aware_timestamp(at(2026, 11, 22), now), "14:02");
    assert_eq!(
        format_day_aware_timestamp(at(2026, 11, 21), now),
        "yesterday at 14:02"
    );
    assert_eq!(
        format_day_aware_timestamp(at(2026, 11, 20), now),
        "11/20 14:02"
    );
    assert_eq!(
        format_day_aware_timestamp(at(2025, 12, 31), now),
        "12/31/2025 14:02"
    );
    assert_eq!(
        format_chat_timestamp_tooltip(at(2026, 11, 22)),
        "14:02, 22nd November 2026"
    );
    assert_eq!(
        format_chat_timestamp_tooltip(at(2026, 11, 11)),
        "14:02, 11th November 2026"
    );
    let utc = LocalDateTime::from_epoch_ms(
        conn_state::parse_iso8601_epoch_ms("2026-11-22T23:30:00Z").unwrap_or_default(),
        3_600,
    );
    assert_eq!(
        utc,
        LocalDateTime {
            year: 2026,
            month: 11,
            day: 23,
            hour: 0,
            minute: 30
        }
    );

    // Conn's `formatDuration`.
    assert_eq!(format_duration(0), "1s", "never below one second");
    assert_eq!(format_duration(450), "1s");
    assert_eq!(format_duration(2_000), "2s");
    assert_eq!(format_duration(7_400), "7s", "whole seconds under a minute");
    assert_eq!(format_duration(7_500), "8s");
    assert_eq!(format_duration(59_600), "1m", "unit chosen after rounding");
    assert_eq!(format_duration(134_000), "2m 14s");
    assert_eq!(format_duration(3_725_000), "1h 2m 5s");
    assert_eq!(format_duration(3_600_000), "1h");
}

#[test]
fn checkpoint_keeps_changed_files_and_builds_tree() {
    let mut state = ThreadState::new("thread-cards");
    let captured = decode_thread(json!({
        "kind": "event",
        "sequence": 1,
        "event": {
            "id": "ev-cp",
            "threadId": "thread-cards",
            "occurredAt": "2026-11-22T10:01:00.000Z",
            "type": "checkpoint.captured",
            "payload": {
                "id": "cp-1",
                "threadId": "thread-cards",
                "scopeId": "scope-1",
                "runId": "run-1",
                "nodeId": "node-1",
                "parentCheckpointId": null,
                "ordinalWithinScope": 1,
                "appRunOrdinal": 3,
                "ref": "refs/conn/cp-1",
                "status": "ready",
                "files": [
                    { "path": "crates/app/src/chat/mod.rs", "kind": "modified", "additions": 10, "deletions": 2 },
                    { "path": "crates/app/src/chat/cache.rs", "kind": "modified", "additions": 3, "deletions": 1 },
                    { "path": "docs/status.md", "kind": "modified", "additions": 4, "deletions": 0 },
                    { "path": "README.md", "kind": "added", "additions": 1, "deletions": 0 }
                ],
                "filesTotal": { "count": 6, "additions": 30, "deletions": 5 },
                "capturedAt": "2026-11-22T10:01:00.000Z"
            }
        }
    }));
    assert!(state.apply(captured), "ready checkpoint should apply");
    let Some(cp) = state.checkpoint_for_run("run-1") else {
        panic!("checkpoint should be recorded for run-1");
    };
    assert_eq!(
        (cp.file_count, cp.additions, cp.deletions),
        (6, 30, 5),
        "totals win"
    );
    assert_eq!(cp.app_run_ordinal, Some(3));
    assert_eq!(
        cp.files.len(),
        4,
        "individual files are kept (server prefix)"
    );
    assert_eq!(
        cp.files[0],
        TurnCheckpointFile {
            path: "crates/app/src/chat/mod.rs".to_owned(),
            kind: "modified".to_owned(),
            additions: 10,
            deletions: 2,
        }
    );

    let tree = build_turn_diff_tree(&cp.files);
    let names: Vec<&str> = tree.iter().map(|n| n.name.as_str()).collect();
    assert_eq!(
        names,
        vec!["crates/app/src/chat", "docs", "README.md"],
        "single-child folders compact; folders sort before files"
    );
    assert_eq!(
        (tree[0].additions, tree[0].deletions),
        (13, 3),
        "folder stats sum"
    );
    let collapsed = flatten_turn_diff_tree(&tree, &HashMap::new(), false);
    assert_eq!(collapsed.len(), 3, "collapsed folders hide children");
    let expanded = flatten_turn_diff_tree(&tree, &HashMap::new(), true);
    let rows: Vec<(usize, &str)> = expanded
        .iter()
        .map(|r| (r.depth, r.name.as_str()))
        .collect();
    assert_eq!(
        rows,
        vec![
            (0, "crates/app/src/chat"),
            (1, "cache.rs"),
            (1, "mod.rs"),
            (0, "docs"),
            (1, "status.md"),
            (0, "README.md"),
        ],
        "expanded tree lists files under folders in name order"
    );
    assert_eq!(
        expanded[1].path, "crates/app/src/chat/cache.rs",
        "file rows keep full paths"
    );
    let mut overrides = HashMap::new();
    overrides.insert("docs".to_owned(), false);
    assert_eq!(
        flatten_turn_diff_tree(&tree, &overrides, true).len(),
        5,
        "per-folder override collapses one folder"
    );
}

#[test]
fn shell_enrichment_snapshot_preserves_threads_and_sequence() {
    let mut shell = ShellState::default();
    let initial = decode_shell(json!({
        "kind": "snapshot",
        "snapshot": {
            "schemaVersion": 1,
            "snapshotSequence": 14,
            "projects": [project_json("proj-1", "conn-demo", "2026-11-22T10:00:00.000Z")],
            "threads": [thread_json(
                "thread-1",
                "proj-1",
                "Demo thread",
                "completed",
                "2026-11-22T10:00:00.000Z",
                None,
            )],
            "archivedThreads": []
        }
    }));
    shell.apply(initial);
    assert_eq!(shell.threads.len(), 1);
    assert_eq!(shell.sequence, Some(14));

    // Enrichment-only snapshot carries `resolvedRepositoryIdentityRoots` with empty threads and
    // an older/different sequence; matching Conn's `mergeShellSnapshotProjects`, threads and
    // sequence must stay intact while repositoryIdentity updates.
    let mut enriched_project = project_json("proj-1", "conn-demo", "2026-11-22T10:00:00.000Z");
    enriched_project["repositoryIdentity"] = json!({
        "canonicalKey": "github.com/nckrtl/conn-demo",
        "locator": {
            "source": "git-remote",
            "remoteName": "origin",
            "remoteUrl": "https://github.com/nckrtl/conn-demo.git"
        }
    });
    let enrichment = decode_shell(json!({
        "kind": "snapshot",
        "resolvedRepositoryIdentityRoots": ["/tmp/proj-1"],
        "snapshot": {
            "schemaVersion": 1,
            "snapshotSequence": 4,
            "projects": [enriched_project],
            "threads": [],
            "archivedThreads": []
        }
    }));
    let change = shell.apply(enrichment);
    assert!(change.projects_changed, "repository identity updated");
    assert!(change.threads_changed.is_empty(), "threads untouched");
    assert_eq!(
        shell.threads.len(),
        1,
        "enrichment snapshot must not wipe threads"
    );
    assert_eq!(
        shell.sequence,
        Some(14),
        "enrichment snapshot must not rewind sequence"
    );
    assert_eq!(
        shell.projects[0]
            .repository_identity
            .as_ref()
            .and_then(Option::as_ref)
            .map(|r| r.canonical_key.as_str()),
        Some("github.com/nckrtl/conn-demo")
    );
}

/// The item a resumed stream replays after a deletion (recorded from conn-engine) goes
/// through the reducer: the cached timeline is gone and the thread reads as deleted, as T3's
/// detail cache does (`threads.ts`).
#[test]
fn a_replayed_deletion_evicts_the_cached_thread() {
    let mut state = ThreadState::new("t1");
    let snapshot = json!({
        "kind": "snapshot",
        "snapshotSequence": 5,
        "projection": {
            "thread": {
                "createdBy": "user",
                "creationSource": "web",
                "id": "t1",
                "projectId": "proj-1",
                "title": "Test thread",
                "providerInstanceId": "claudeAgent",
                "modelSelection": { "instanceId": "claudeAgent", "model": "claude-haiku-5-5" },
                "runtimeMode": "full-access",
                "interactionMode": "default",
                "branch": null,
                "worktreePath": null,
                "lineage": { "rootThreadId": "t1", "parentThreadId": null, "relationshipToParent": null },
                "forkedFrom": null,
                "activeProviderThreadId": null,
                "createdAt": "2026-11-13T09:00:00.000Z",
                "updatedAt": "2026-11-13T09:00:10.000Z",
                "archivedAt": null,
                "settledOverride": null,
                "settledAt": null,
                "deletedAt": null
            },
            "runs": [
                {
                    "id": "run-1",
                    "threadId": "t1",
                    "ordinal": 1,
                    "providerInstanceId": "claudeAgent",
                    "modelSelection": { "instanceId": "claudeAgent", "model": "claude-haiku-5-5" },
                    "providerThreadId": null,
                    "userMessageId": "msg-u1",
                    "rootNodeId": null,
                    "activeAttemptId": null,
                    "status": "completed",
                    "requestedAt": "2026-11-13T09:00:00.000Z",
                    "startedAt": "2026-11-13T09:00:01.000Z",
                    "completedAt": "2026-11-13T09:00:10.000Z",
                    "checkpointId": null,
                    "contextHandoffId": null
                }
            ],
            "attempts": [],
            "nodes": [],
            "subagents": [],
            "providerSessions": [],
            "providerThreads": [],
            "providerTurns": [],
            "runtimeRequests": [],
            "messages": [],
            "plans": [],
            "turnItems": [],
            "checkpointScopes": [],
            "checkpoints": [{
                "id": "cp-1",
                "threadId": "t1",
                "scopeId": "scope-1",
                "runId": "run-1",
                "nodeId": "node-1",
                "parentCheckpointId": null,
                "ordinalWithinScope": 1,
                "appRunOrdinal": 1,
                "ref": "refs/conn/cp-1",
                "status": "ready",
                "files": [{ "path": "README.md", "kind": "modified", "additions": 1, "deletions": 0 }],
                "capturedAt": "2026-11-13T09:00:10.000Z"
            }],
            "contextHandoffs": [],
            "contextTransfers": [],
            "visibleTurnItems": [
                {
                    "position": 0,
                    "visibility": "local",
                    "sourceThreadId": "t1",
                    "sourceItemId": "item-u1",
                    "item": {
                        "id": "item-u1",
                        "threadId": "t1",
                        "runId": "run-1",
                        "nodeId": null,
                        "providerThreadId": null,
                        "providerTurnId": null,
                        "nativeItemRef": null,
                        "parentItemId": null,
                        "ordinal": 1,
                        "status": "completed",
                        "title": null,
                        "startedAt": "2026-11-13T09:00:00.000Z",
                        "completedAt": "2026-11-13T09:00:00.000Z",
                        "updatedAt": "2026-11-13T09:00:00.000Z",
                        "createdBy": "user",
                        "creationSource": "web",
                        "type": "user_message",
                        "messageId": "msg-u1",
                        "inputIntent": "turn_start",
                        "text": "Run tests",
                        "attachments": []
                    }
                },
                {
                    "position": 1,
                    "visibility": "local",
                    "sourceThreadId": "t1",
                    "sourceItemId": "item-cmd1",
                    "item": {
                        "id": "item-cmd1",
                        "threadId": "t1",
                        "runId": "run-1",
                        "nodeId": null,
                        "providerThreadId": null,
                        "providerTurnId": null,
                        "nativeItemRef": null,
                        "parentItemId": null,
                        "ordinal": 2,
                        "status": "completed",
                        "title": "cargo test",
                        "startedAt": "2026-11-13T09:00:02.000Z",
                        "completedAt": "2026-11-13T09:00:05.000Z",
                        "updatedAt": "2026-11-13T09:00:05.000Z",
                        "type": "command_execution",
                        "input": "cargo test -p conn-state",
                        "output": "ok",
                        "exitCode": 0
                    }
                },
                {
                    "position": 2,
                    "visibility": "local",
                    "sourceThreadId": "t1",
                    "sourceItemId": "item-a1",
                    "item": {
                        "id": "item-a1",
                        "threadId": "t1",
                        "runId": "run-1",
                        "nodeId": null,
                        "providerThreadId": null,
                        "providerTurnId": null,
                        "nativeItemRef": null,
                        "parentItemId": null,
                        "ordinal": 3,
                        "status": "completed",
                        "title": null,
                        "startedAt": "2026-11-13T09:00:06.000Z",
                        "completedAt": "2026-11-13T09:00:10.000Z",
                        "updatedAt": "2026-11-13T09:00:10.000Z",
                        "type": "assistant_message",
                        "messageId": "msg-a1",
                        "text": "All tests passed.",
                        "streaming": false
                    }
                }
            ],
            "updatedAt": "2026-11-13T09:00:10.000Z"
        }
    });
    state.apply(decode_thread(snapshot.clone()));
    assert!(!state.entries.is_empty());
    assert_eq!(state.latest_run_id(), Some("run-1"));
    assert!(state.checkpoint_for_run("run-1").is_some());
    assert!(!state.deleted);
    let fixture: Value = serde_json::from_str(include_str!("fixtures/thread_deleted_replay.json"))
        .expect("fixture is JSON");
    assert!(state.apply(decode_thread(fixture["item"].clone())));
    assert!(state.deleted);
    assert!(state.entries.is_empty());
    assert!(!state.working);
    assert!(state.pending_requests.is_empty());
    assert_eq!(state.latest_run_id(), None, "no cached run is left");
    assert!(
        state.checkpoint_for_run("run-1").is_none(),
        "nor its checkpoint"
    );
    assert_eq!(state.active_run_id(), None);

    // The thread created again under its ID: the stream's snapshot is authoritative.
    state.apply(decode_thread(snapshot));
    assert!(!state.deleted);
    assert!(!state.entries.is_empty());
    assert_eq!(state.latest_run_id(), Some("run-1"));

    // Thread-level events carry the whole thread record; the state keeps the latest one.
    let mut switched = fixture["item"].clone();
    switched["sequence"] = json!(6);
    switched["event"]["id"] = json!("event:6");
    switched["event"]["type"] = json!("thread.model-selection-updated");
    switched["event"]["payload"]["deletedAt"] = Value::Null;
    switched["event"]["payload"]["modelSelection"] =
        json!({ "instanceId": "codex", "model": "model-b" });
    assert!(
        !state.apply(decode_thread(switched)),
        "the timeline does not change"
    );
    assert!(!state.deleted, "a model switch is not a delete");
    assert_eq!(
        state
            .thread()
            .and_then(|thread| thread.model_selection.model.as_str()),
        Some("model-b"),
        "the thread record follows thread.model-selection-updated"
    );
}

#[test]
fn document_tools_keep_their_attachment_and_source_identity() {
    let html = json!({"attachmentId":"signed-html", "title":"Preview", "height":160});
    let app = json!({"attachmentId":"signed-app","resourceUri":"ui://preview/card","server":"sample","tool":"preview"});
    for (name, output, status, expected) in [
        (
            "mcp__conn__html_render",
            json!({"structuredContent":{"htmlRender":html}}),
            "completed",
            Some(false),
        ),
        (
            "sample.preview",
            json!({"content":[{"text":json!({"t3McpApp":app}).to_string()}]}),
            "completed",
            Some(true),
        ),
        (
            "sample.preview",
            json!({"t3McpApp":app}),
            "failed",
            Some(true),
        ),
        ("other.preview", json!({"t3McpApp":app}), "completed", None),
        ("html_render", json!({"htmlRender":html}), "running", None),
        (
            "html_preview",
            json!({"htmlRender":html}),
            "completed",
            None,
        ),
        (
            "html_render",
            json!({"isError":true,"structuredContent":{"htmlRender":html}}),
            "completed",
            None,
        ),
    ] {
        let mut state = ThreadState::default();
        state.apply(turn_item_event(1,json!({"id":"tool-1","type":"dynamic_tool","toolName":name,"status":status,"input":{"key":1},"output":output})));
        match (&state.entries[..], expected) {
            (
                [
                    TimelineEntry::EmbeddedDocument {
                        is_mcp,
                        document,
                        input,
                        source_thread_id,
                        source_item_id,
                        ..
                    },
                ],
                Some(kind),
            ) => {
                assert_eq!(source_thread_id, "thread-cards");
                assert_eq!(source_item_id, "tool-1");
                assert_eq!(*is_mcp, kind);
                assert_eq!(document, if kind { &app } else { &html });
                assert_eq!(input, &json!({"key":1}));
            }
            ([TimelineEntry::Tool { .. }], None) => {}
            _ => panic!(
                "unexpected document mapping for {name}: {:?}",
                state.entries
            ),
        }
    }
}

#[test]
fn inherited_document_uses_the_source_item_for_app_requests_after_reopening_and_paging() {
    let event = turn_item_event(
        1,
        json!({
            "type":"dynamic_tool", "id":"visible-id", "toolName":"qa.preview", "status":"completed",
            "input":{}, "output":{"t3McpApp":{"attachmentId":"document","resourceUri":"ui://qa/card","server":"qa","tool":"preview"}}
        }),
    );
    let item = serde_json::to_value(event).expect("turn item event")["event"]["payload"].clone();
    let row = json!({"position":1, "visibility":"inherited", "sourceThreadId":"child",
                    "sourceItemId":"child-item", "item":item});
    let mut snapshot =
        parse_json_array(include_str!("fixtures/thread_permission_stream.json"))[0].clone();
    snapshot["projection"]["visibleTurnItems"] = json!([row]);
    let mut reopened = ThreadState::default();
    reopened.apply(decode_thread(snapshot));
    let mut paged = ThreadState::default();
    assert_eq!(
        paged.prepend_history_page(
            from_json(json!({
                "snapshotSequence":1, "items":[row], "hasMoreHistory":false, "nextCursor":null
            }))
            .expect("history page")
        ),
        1
    );
    for state in [reopened, paged] {
        assert!(matches!(state.entries.as_slice(),
            [TimelineEntry::EmbeddedDocument { id, source_thread_id, source_item_id, .. }]
                if id == "visible-id" && source_thread_id == "child" && source_item_id == "child-item"));
    }
}

#[test]
fn merged_desktop_sidebar_orders_the_iphone_fixture() {
    let fixture: Value =
        serde_json::from_str(include_str!("fixtures/sidebar_inventory.json")).unwrap();
    let events: Vec<Value> =
        serde_json::from_str(include_str!("fixtures/shell_thread_updates.json")).unwrap();
    let machine = |name: &str| {
        let threads: Vec<_> = fixture[name]
            .as_array()
            .unwrap()
            .iter()
            .map(|fields| {
                let mut thread = events[0]["thread"].clone();
                thread["lineage"] = json!({"rootThreadId": fields["id"]});
                thread
                    .as_object_mut()
                    .unwrap()
                    .extend(fields.as_object().unwrap().clone());
                thread
            })
            .collect();
        from_json(
            json!({"kind":"snapshot","snapshot":{"schemaVersion":1, "snapshotSequence":1,
            "projects":[], "threads":threads, "archivedThreads":[]}}),
        )
        .unwrap()
    };
    let mut primary = ShellState::default();
    primary.apply(machine("primary"));
    let mut linked = conn_state::environments::LinkedShells::default();
    linked.ensure("linked", "Linked");
    linked.apply("linked", machine("linked"));
    let shell = linked.merged("primary", "Primary", &primary).shell;
    let (mut pinned, mut active): (Vec<_>, Vec<_>) = shell
        .top_level_active_threads()
        .filter(|t| t.archived_at.as_deref().is_none_or(str::is_empty))
        .partition(|t| t.pinned_at.as_ref().is_some_and(Option::is_some));
    conn_state::sort_pinned(&mut pinned);
    conn_state::sort_active(&mut active);
    let settled = shell
        .top_level_settled_threads()
        .into_iter()
        .filter(|t| t.archived_at.as_deref().is_none_or(str::is_empty));
    let ids: Vec<_> = pinned
        .into_iter()
        .chain(active)
        .chain(settled)
        .map(|t| t.id.as_str())
        .collect();
    assert_eq!(ids, ["p", "q", "a", "b", "c", "d", "s", "t"]);
    assert_eq!(shell.find_thread("b").unwrap().title, "Primary b");
}

/// An older page carries the records of its subagent cards: a card far up the thread keeps
/// its model and status.
#[test]
fn an_older_page_brings_its_subagent_records() {
    let sub = json!({"id":"sub-1", "threadId":"t", "runId":"r", "parentNodeId":"node-1",
        "origin":"provider_native", "createdBy":"agent", "driver":"claudeAgent",
        "providerInstanceId":"claudeAgent", "providerThreadId":null, "childThreadId":"child",
        "nativeTaskRef":null, "prompt":"p", "title":"Review", "model":"claude-opus-5-5",
        "status":"completed", "result":"done", "startedAt":null, "completedAt":null,
        "updatedAt":"2026-11-27T00:00:00.000Z"});
    let mut state = ThreadState::default();
    state.prepend_history_page(
        from_json(
            json!({"snapshotSequence":1, "items":[], "hasMoreHistory":false,
            "nextCursor":null, "subagents":[sub]}),
        )
        .expect("history page"),
    );
    assert_eq!(
        state
            .subagent_models
            .get("sub-1")
            .and_then(|m| m.model.as_deref()),
        Some("claude-opus-5-5")
    );
    assert!(state.subagents.contains_key("sub-1"));
}

/// A catch-up sends rows by when they last changed, not by place: an approval answered after
/// the reply that followed it arrives last, and still lands between the command and the reply.
#[test]
fn rows_arriving_out_of_place_land_by_their_server_ordinal() {
    let tool = |id: &str| {
        json!({"type": "dynamic_tool", "id": id, "toolName": "qa.probe", "status": "completed",
            "input": {}, "output": {}})
    };
    let mut state = ThreadState::new("thread-cards");
    for (sequence, id, ordinal) in [(26, "command", 2), (30, "reply", 4), (35, "approval", 3)] {
        let mut fields = tool(id);
        fields["ordinal"] = json!(ordinal);
        state.apply(turn_item_event(sequence, fields));
    }
    let ids: Vec<&str> = state.entries.iter().map(|e| e.id()).collect();
    assert_eq!(ids, ["command", "approval", "reply"]);
}
