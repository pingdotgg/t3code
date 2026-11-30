//! Headless GPUI render and pointer/keyboard interaction tests (`#[gpui_kit::test]`).
//!
//! Runs inside `scripts/check.sh` (`cargo test --workspace`) with debug assertions on and zero
//! window-focus stealing, catching duplicate `.hover()` styles, duplicate AccessKit node IDs,
//! broken submenu hover paths, overlay/focus regressions, and GPUI-executor Tokio panics before
//! anything reaches live testing.

use std::time::Duration;

use conn_client::{ClientEvent, Credential, ServerConfig};
use conn_contract::from_json;
use conn_state::{
    ItemStatus, ProjectShell, SecretRequestStatus, ShellState, ThreadShell, ThreadState,
    TimelineEntry, TurnCheckpointFile, TurnCheckpointSummary, TurnItemStatus, UserInputOption,
    UserInputQuestion,
};
use conn_theme::Tokens;
use futures::{SinkExt as _, StreamExt as _};
use gpui_kit::test::{TestEventExt as _, TestQueryExt as _, TestWindowExt as _};
use gpui_kit::{
    AnyWindowHandle, AppContext as _, Bounds, Entity, MouseButton, Pixels, Point, TestAppContext,
    Window, WindowBounds, WindowOptions, px, size,
};
use serde_json::json;
use tokio::io::AsyncWriteExt as _;
use tokio::net::TcpListener;
use tokio_tungstenite::tungstenite::Message;

use crate::app::{ConnApp, register_keybindings};
use crate::live::RT;
use crate::theme::apply_kit_theme;

mod annotations_popover;
#[cfg(feature = "automation")]
mod browser_commands;
mod browser_history;
mod browser_inline_logins;
mod browser_passkeys;
mod browser_tabs;
mod composer;
mod details_agents;
mod details_schedules;
pub(crate) mod details_tasks;
mod details_wakeups;
mod drafts;
mod floating_surfaces;
mod header;
mod hover_card;
mod hover_prefetch;
mod image_cache;
mod image_memory;
mod image_viewer;
mod linked_environments;
#[cfg(feature = "memory-bench")]
mod memory_bench;
mod panel_state;
mod panels;
mod preview_host;
mod queue_tray;
#[cfg(target_os = "macos")]
mod render_redraws;
mod seams;
#[cfg(target_os = "macos")]
mod selection_perf;
mod sidebar;
mod sidebar_keys;
mod terminal_environment;
mod theme_boot;
mod timeline;
mod workspace_rail;

const TEST_WINDOW_WIDTH: f32 = 1440.0;
const TEST_WINDOW_HEIGHT: f32 = 900.0;

/// Mounts a full `ConnApp` window in `TestAppContext` (`1440×900`, Dark Ocean) with keybindings,
/// theme tokens, and assets initialized.
pub(crate) fn mount_app(cx: &mut TestAppContext) -> (AnyWindowHandle, Entity<ConnApp>) {
    mount_app_with_server(cx, None)
}

/// [`mount_app`] that connects at launch to `server`, as the live app does to a saved server.
pub(crate) fn mount_app_with_server(
    cx: &mut TestAppContext,
    server: Option<crate::live::StartupServer>,
) -> (AnyWindowHandle, Entity<ConnApp>) {
    cx.update(|cx| {
        gpui_kit::init(cx);
        let Some(theme) = conn_theme::theme_by_id("dark-ocean") else {
            panic!("dark-ocean must be a built-in theme");
        };
        let tokens = Tokens::derive(&theme);
        apply_kit_theme(&tokens, cx);
        register_keybindings(cx);

        let bounds = Bounds::new(
            Point::default(),
            size(px(TEST_WINDOW_WIDTH), px(TEST_WINDOW_HEIGHT)),
        );
        let options = WindowOptions {
            window_bounds: Some(WindowBounds::Windowed(bounds)),
            ..Default::default()
        };
        let Ok(opened) = gpui_kit::open_window(options, cx, move |window, cx| {
            window.activate_window();
            cx.new(|cx| ConnApp::new(theme.id, tokens, server, window, cx))
        }) else {
            panic!("failed to open headless test window");
        };
        opened
    })
}

fn center_by_label(window: &mut Window, cx: &mut gpui_kit::App, label: &str) -> Point<Pixels> {
    window.render_frame(cx);
    let snap = window.find_by_label(label);
    snap.bounds().center()
}

fn center_by_label_contains(
    window: &mut Window,
    cx: &mut gpui_kit::App,
    needle: &str,
) -> Point<Pixels> {
    window.render_frame(cx);
    let elements = window.elements();
    let lower = needle.to_ascii_lowercase();
    if let Some(el) = elements.iter().find(|e| {
        e.label()
            .is_some_and(|l| l.to_ascii_lowercase().contains(&lower))
    }) {
        return el.bounds().center();
    }
    let labels: Vec<&str> = elements.iter().filter_map(|e| e.label()).collect();
    panic!("no observed element containing `{needle}` (observed labels: {labels:?})");
}

fn has_label(window: &mut Window, cx: &mut gpui_kit::App, label: &str) -> bool {
    window.render_frame(cx);
    window.try_find_by_label(label).is_some()
}

struct ThreadSeedSpec<'a> {
    id: &'a str,
    project_id: &'a str,
    title: &'a str,
    status: &'a str,
    activity_run_status: Option<&'a str>,
    pinned_at: Option<&'a str>,
    settled_at: Option<&'a str>,
    pending_kind: Option<&'a str>,
}

fn make_thread_shell(spec: ThreadSeedSpec<'_>) -> ThreadShell {
    let pending = spec.pending_kind.map(|kind| {
        json!({
            "id": format!("req-{}", spec.id),
            "kind": kind,
            "createdAt": "2026-11-22T15:00:00.000Z",
            "blocking": true,
        })
    });
    let val = json!({
        "createdBy": "user",
        "creationSource": "web",
        "id": spec.id,
        "projectId": spec.project_id,
        "title": spec.title,
        "providerInstanceId": "claude-default",
        "modelSelection": {
            "provider": "claude",
            "model": "claude-sonnet-4-6"
        },
        "runtimeMode": "auto-accept-edits",
        "interactionMode": "default",
        "branch": "feat/parity-check",
        "worktreePath": null,
        "lineage": {
            "parentThreadId": null,
            "relationshipToParent": null,
            "rootThreadId": spec.id
        },
        "forkedFrom": null,
        "activeProviderThreadId": null,
        "latestRunId": "run-1",
        "activeRunId": spec.activity_run_status.map(|_| "run-1"),
        "activityRunStatus": spec.activity_run_status,
        "status": spec.status,
        "pendingRuntimeRequest": pending,
        "latestVisibleMessage": null,
        "latestUserMessageAt": "2026-11-22T15:00:00.000Z",
        "hasActionableProposedPlan": false,
        "itemCount": 6,
        "visibleItemCount": 4,
        "pinnedAt": spec.pinned_at,
        "pinOrderKey": spec.pinned_at.map(|_| "a0"),
        "settledOverride": null,
        "settledAt": spec.settled_at,
        "archivedAt": null,
        "lastVisitedAt": "2026-11-22T14:00:00.000Z",
        "createdAt": "2026-11-22T12:00:00.000Z",
        "updatedAt": "2026-11-22T15:10:00.000Z",
        "latestRun": {
            "id": "run-1",
            "status": spec.status,
            "startedAt": "2026-11-22T15:00:00.000Z",
            "completedAt": if spec.activity_run_status.is_none() { Some("2026-11-22T15:05:00.000Z") } else { None },
            "error": if spec.status == "failed" { Some("Simulated failure") } else { None },
            "mode": "default"
        }
    });
    match from_json::<ThreadShell>(val) {
        Ok(thread) => thread,
        Err(err) => panic!("kitchen-sink ThreadShell JSON failed to decode: {err}"),
    }
}

pub(crate) fn kitchen_sink_shell() -> ShellState {
    let project_val = json!({
        "id": "proj-parity",
        "title": "conn-gpui",
        "workspaceRoot": "/tmp/conn-gpui-parity",
        "defaultModelSelection": null,
        "scripts": [],
        "createdAt": "2026-11-20T09:00:00.000Z",
        "updatedAt": "2026-11-22T15:00:00.000Z",
    });
    let project: ProjectShell = match from_json(project_val) {
        Ok(project) => project,
        Err(err) => panic!("kitchen-sink ProjectShell failed: {err}"),
    };

    let threads = vec![
        make_thread_shell(ThreadSeedSpec {
            id: "thread-pinned",
            project_id: "proj-parity",
            title: "Pinned active thread",
            status: "completed",
            activity_run_status: None,
            pinned_at: Some("2026-11-22T12:00:00.000Z"),
            settled_at: None,
            pending_kind: None,
        }),
        make_thread_shell(ThreadSeedSpec {
            id: "thread-selected",
            project_id: "proj-parity",
            title: "Selected kitchen-sink thread",
            status: "completed",
            activity_run_status: None,
            pinned_at: None,
            settled_at: None,
            pending_kind: None,
        }),
        // Unselected Working thread — previously panicked with debug_assert!("hover style already set")!
        make_thread_shell(ThreadSeedSpec {
            id: "thread-working-bg",
            project_id: "proj-parity",
            title: "Unselected background working thread",
            status: "running",
            activity_run_status: Some("running"),
            pinned_at: None,
            settled_at: None,
            pending_kind: None,
        }),
        make_thread_shell(ThreadSeedSpec {
            id: "thread-waiting",
            project_id: "proj-parity",
            title: "Thread awaiting approval",
            status: "waiting",
            activity_run_status: Some("waiting"),
            pinned_at: None,
            settled_at: None,
            pending_kind: Some("permission"),
        }),
        make_thread_shell(ThreadSeedSpec {
            id: "thread-failed",
            project_id: "proj-parity",
            title: "Failed thread card",
            status: "failed",
            activity_run_status: None,
            pinned_at: None,
            settled_at: None,
            pending_kind: None,
        }),
        make_thread_shell(ThreadSeedSpec {
            id: "thread-settled-1",
            project_id: "proj-parity",
            title: "Settled thread row",
            status: "completed",
            activity_run_status: None,
            pinned_at: None,
            settled_at: Some("2026-11-22T11:00:00.000Z"),
            pending_kind: None,
        }),
    ];

    ShellState::from_parts(vec![project], threads, Vec::new(), Some(100))
}

fn kitchen_sink_thread() -> ThreadState {
    let mut thread = ThreadState::new("thread-selected");
    thread.synchronized = true;
    thread.entries = vec![
        TimelineEntry::User {
            id: "u-1".to_owned(),
            text: "Build a kitchen-sink parity view.".to_owned(),
            created_by_agent: false,
            sender: None,
            created_at: Some("2026-11-22T15:00:00.000Z".to_owned()),
            attachments: Vec::new(),
            is_steer: false,
            review_comments: Vec::new(),
            run_id: Some("run-1".to_owned()),
        },
        TimelineEntry::User {
            id: "u-2".to_owned(),
            text: "Also verify consecutive user bubble grouping and steer markers.".to_owned(),
            created_by_agent: false,
            sender: None,
            created_at: Some("2026-11-22T15:00:10.000Z".to_owned()),
            attachments: Vec::new(),
            is_steer: true,
            review_comments: Vec::new(),
            run_id: Some("run-1".to_owned()),
        },
        TimelineEntry::Thinking {
            id: "think-1".to_owned(),
            text: "Inspecting the sidebar and timeline layout before editing.".to_owned(),
            streaming: false,
        },
        TimelineEntry::Tool {
            id: "tool-1".to_owned(),
            kind: "command".to_owned(),
            title: "cargo test --workspace".to_owned(),
            detail: Some("test result: ok. 42 passed".to_owned()),
            status: ItemStatus::Completed,
            output_omitted: false,
        },
        // Intentional duplicate underlying entry ID to verify virtual row ID scoping never
        // collides in AccessKit's `A11yNodeBuilder::push`.
        TimelineEntry::Assistant {
            id: "dup-id".to_owned(),
            markdown: "## Summary\n\nHere is `inline code`, **bold**, and a code block:\n\n```rust\nfn main() { println!(\"ok\"); }\n```\n\n| Col A | Col B |\n| --- | --- |\n| 1 | 2 |\n".to_owned(),
            streaming: false,
            created_at: Some("2026-11-22T15:01:00.000Z".to_owned()),
            run_id: Some("run-1".to_owned()),
            status: ItemStatus::Completed,
        },
        TimelineEntry::Notice {
            id: "dup-id".to_owned(),
            text: "Secondary notice reusing an ID".to_owned(),
            level: conn_state::NoticeLevel::Info,
        },
        TimelineEntry::ProposedPlan {
            id: "plan-1".to_owned(),
            run_id: Some("run-1".to_owned()),
            title: "Parity verification plan".to_owned(),
            markdown: "# Parity verification plan\n\n- Layer 1 headless GPUI tests\n- Layer 2 E2E\n- Layer 3 VMPal side-by-side\n".to_owned(),
            streaming: false,
            status: ItemStatus::Completed,
            created_at: Some("2026-11-22T15:02:00.000Z".to_owned()),
        },
        TimelineEntry::UserInputRequest {
            id: "input-1".to_owned(),
            request_id: "req-input-1".to_owned(),
            title: Some("Choose verification mode".to_owned()),
            questions: vec![UserInputQuestion {
                id: "q1".to_owned(),
                header: "Mode".to_owned(),
                question: "Which verification target?".to_owned(),
                options: vec![
                    UserInputOption {
                        value: Some("vmpal".to_owned()),
                        label: "VMPal".to_owned(),
                        description: "Run inside nick-vm".to_owned(),
                        preview: Some("Slow, but the pixels are real.".to_owned()),
                    },
                    UserInputOption {
                        value: Some("headless".to_owned()),
                        label: "Headless".to_owned(),
                        description: "Fast local GPUI test".to_owned(),
                        preview: None,
                    },
                ],
                multi_select: false,
                allow_custom_answer: true,
                initial_answer: None,
            }],
            status: TurnItemStatus::Pending,
            pending: true,
            answers: Vec::new(),
            dismissible: true,
            created_at: Some("2026-11-22T15:03:00.000Z".to_owned()),
        },
        TimelineEntry::SecretRequest {
            id: "secret-1".to_owned(),
            label: "API Token".to_owned(),
            reason: "Needed for staging verification".to_owned(),
            url: None,
            placeholder: Some("sk-...".to_owned()),
            file_delivery: false,
            status: SecretRequestStatus::Pending,
            pending: true,
            created_at: Some("2026-11-22T15:03:30.000Z".to_owned()),
        },
        TimelineEntry::Subagent {
            id: "sub-1".to_owned(),
            child_thread_id: Some("thread-working-bg".to_owned()),
            title: "Inspect sidebar card hover styles".to_owned(),
            role: "claudeAgent".to_owned(),
            status: TurnItemStatus::Completed,
            summary: Some("Verified receded card hover branch".to_owned()),
            remote_child: None,
            created_at: Some("2026-11-22T15:04:00.000Z".to_owned()),
            started_at: Some("2026-11-22T15:04:00.000Z".to_owned()),
            completed_at: Some("2026-11-22T15:04:20.000Z".to_owned()),
        },
        TimelineEntry::QueuedUser {
            id: "q-1".to_owned(),
            run_id: "run-q-1".to_owned(),
            message_id: "msg-q-1".to_owned(),
            text: "Queued follow-up message".to_owned(),
            attachments: Vec::new(),
            created_at: "2026-11-22T15:05:00.000Z".to_owned(),
            created_by_agent: false,
        },
    ];
    thread.turn_checkpoints.insert(
        "run-1".to_owned(),
        TurnCheckpointSummary {
            run_id: "run-1".to_owned(),
            app_run_ordinal: Some(1),
            file_count: 2,
            additions: 14,
            deletions: 3,
            files: vec![
                TurnCheckpointFile {
                    path: "crates/conn-app/src/sidebar/thread_list.rs".to_owned(),
                    kind: "modified".to_owned(),
                    additions: 10,
                    deletions: 2,
                },
                TurnCheckpointFile {
                    path: "crates/conn-app/src/chat/mod.rs".to_owned(),
                    kind: "modified".to_owned(),
                    additions: 4,
                    deletions: 1,
                },
            ],
        },
    );
    thread
}

/// A loopback `conn-server` that answers `projects.ensureScratch` with `scratch_id`, reports
/// every request tag, and hands over each `orchestration.launchThread` payload.
fn spawn_scratch_server(
    scratch_id: &'static str,
) -> (
    url::Url,
    std::sync::mpsc::Receiver<String>,
    tokio::sync::mpsc::UnboundedReceiver<serde_json::Value>,
) {
    let (tags_tx, tags_rx) = std::sync::mpsc::channel::<String>();
    let (launch_tx, launch_rx) = tokio::sync::mpsc::unbounded_channel();
    let addr = RT.block_on(async {
        let listener = match TcpListener::bind("127.0.0.1:0").await {
            Ok(l) => l,
            Err(err) => panic!("failed to bind loopback listener: {err}"),
        };
        let addr = match listener.local_addr() {
            Ok(a) => a,
            Err(err) => panic!("failed to read listener addr: {err}"),
        };
        tokio::spawn(async move {
            while let Ok((tcp, _)) = listener.accept().await {
                let tags_tx = tags_tx.clone();
                let launch_tx = launch_tx.clone();
                tokio::spawn(async move {
                    let Ok(mut ws) = tokio_tungstenite::accept_async(tcp).await else {
                        return;
                    };
                    while let Some(Ok(Message::Text(text))) = ws.next().await {
                        for frame in conn_wire::decode_client_message(&text).unwrap_or_default() {
                            if let conn_wire::FromClient::Request(req) = frame {
                                if req.tag == "projects.ensureScratch" {
                                    let reply = conn_wire::FromServer::Exit {
                                        request_id: req.id,
                                        exit: conn_wire::Exit::success(
                                            json!({"projectId": scratch_id}),
                                        ),
                                    };
                                    ws.send(Message::Text(
                                        conn_wire::encode_server_frame(&reply).into(),
                                    ))
                                    .await
                                    .expect("send scratch project");
                                } else if req.tag == "projects.readFile" {
                                    // Every file is missing here, as a link to a deleted file.
                                    let path = req.payload["relativePath"].clone();
                                    let reply = conn_wire::FromServer::Exit {
                                        request_id: req.id,
                                        exit: conn_wire::Exit::success(json!({
                                            "relativePath": path,
                                            "contents": "",
                                            "byteLength": 0,
                                            "truncated": false,
                                            "exists": false,
                                        })),
                                    };
                                    ws.send(Message::Text(
                                        conn_wire::encode_server_frame(&reply).into(),
                                    ))
                                    .await
                                    .expect("send missing file");
                                } else if req.tag == "filesystem.getMetadata"
                                    || req.tag == "projects.searchEntries"
                                {
                                    // Only `present.md` is at a path the link names; a search
                                    // finds `routing.md` deeper in the folder.
                                    let result = if req.tag == "filesystem.getMetadata" {
                                        let entries: Vec<serde_json::Value> = req.payload["paths"]
                                            .as_array()
                                            .into_iter()
                                            .flatten()
                                            .map(|path| {
                                                let found = path
                                                    .as_str()
                                                    .is_some_and(|p| p.ends_with("/present.md"));
                                                if found {
                                                    json!({"kind": "file"})
                                                } else {
                                                    json!(null)
                                                }
                                            })
                                            .collect();
                                        json!({"entries": entries})
                                    } else {
                                        json!({"entries": [
                                            {"path": "vendor/docs/routing.md", "kind": "file"},
                                            {"path": "docs/routing.md", "kind": "file"},
                                        ], "truncated": false})
                                    };
                                    let reply = conn_wire::FromServer::Exit {
                                        request_id: req.id,
                                        exit: conn_wire::Exit::success(result),
                                    };
                                    ws.send(Message::Text(
                                        conn_wire::encode_server_frame(&reply).into(),
                                    ))
                                    .await
                                    .expect("send file lookup");
                                } else if req.tag == "orchestration.launchThread" {
                                    let _ = launch_tx.send(req.payload);
                                    let reply = conn_wire::FromServer::Exit {
                                        request_id: req.id,
                                        exit: conn_wire::Exit::success(
                                            json!({"threadId": format!("{scratch_id}-thread")}),
                                        ),
                                    };
                                    ws.send(Message::Text(
                                        conn_wire::encode_server_frame(&reply).into(),
                                    ))
                                    .await
                                    .expect("send launched thread");
                                }
                                let _ = tags_tx.send(req.tag);
                            }
                        }
                    }
                });
            }
        });
        addr
    });
    match url::Url::parse(&format!("http://{addr}")) {
        Ok(url) => (url, tags_rx, launch_rx),
        Err(err) => panic!("invalid loopback URL: {err}"),
    }
}

fn wait_for_tag(tags: &std::sync::mpsc::Receiver<String>, tag: &str) {
    while tags
        .recv_timeout(Duration::from_secs(5))
        .expect("request from the app")
        != tag
    {}
}

/// Mounts the app on `nick` as its primary connection, with an Orbit fleet whose primary agent
/// Node `agent` is linked at `agent_url`.
fn mount_with_agent_node(
    cx: &mut TestAppContext,
    primary_url: url::Url,
    primary_tags: &std::sync::mpsc::Receiver<String>,
    agent_url: url::Url,
) -> (AnyWindowHandle, Entity<ConnApp>) {
    use conn_desktop::orbit::{OrbitFleet, OrbitServerTarget, OrbitTargetKind, OrbitTargetStatus};

    let node = |id: &str, url: &url::Url, is_primary_agent: bool| OrbitServerTarget {
        server_id: id.to_owned(),
        label: id.to_owned(),
        url: url.to_string(),
        server_version: None,
        registered_by: None,
        status: OrbitTargetStatus::Registered,
        cleanup_pending: false,
        kind: OrbitTargetKind::Node {
            node_name: id.to_owned(),
            roles: if is_primary_agent {
                vec!["agent".to_owned()]
            } else {
                Vec::new()
            },
            is_primary_agent,
        },
    };
    let fleet = OrbitFleet::from_targets(
        vec![
            node("nick", &primary_url, false),
            node("agent", &agent_url, true),
        ],
        None,
    );
    let (window, app) = mount_app_with_server(
        cx,
        Some(crate::live::StartupServer {
            config: ServerConfig {
                http_base_url: primary_url,
                credential: Credential::Bearer("test-token".to_owned()),
            },
            label: Some("nick".to_owned()),
            orbit_server_id: Some("nick".to_owned()),
        }),
    );
    wait_for_tag(primary_tags, "subscribeServerConfig");
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.set_shell(two_project_shell(), cx);
            app.set_fleet_for_test(fleet);
            app.connect_linked_for_test(
                "agent",
                ServerConfig {
                    http_base_url: agent_url,
                    credential: Credential::Bearer("agent-token".to_owned()),
                },
                cx,
            );
        })
    });
    (window, app)
}

/// The server config of a machine with Claude and Codex: `claude-opus-5-5` is `Opus 5.5`.
fn fixture_server_config() -> std::sync::Arc<conn_state::providers::ServerConfigState> {
    let snapshot: serde_json::Value = serde_json::from_str(include_str!(
        "../../../../../crates/conn-state/tests/fixtures/server-config-snapshot.json"
    ))
    .expect("fixture is JSON");
    let mut state = conn_state::providers::ServerConfigState::new();
    state.apply(serde_json::from_value(snapshot).expect("snapshot event"));
    std::sync::Arc::new(state)
}

/// A thread filed in Orbit only (`orbitProject` metadata): it has no Conn project.
fn orbit_filed_thread() -> ThreadShell {
    let mut thread = make_thread_shell(ThreadSeedSpec {
        id: "thread-orbit-filed",
        project_id: "proj-gone",
        title: "Orbit Actions Migration Status",
        status: "completed",
        activity_run_status: None,
        pinned_at: None,
        settled_at: None,
        pending_kind: None,
    });
    thread.orbit_project = Some(Some(conn_contract::OrbitProjectRef {
        id: 12,
        slug: "orbit".to_owned(),
    }));
    thread.provider_instance_id = "claudeAgent".to_owned();
    thread.model_selection.model = serde_json::Value::String("claude-opus-5-5".to_owned());
    thread
}

fn two_project_shell() -> ShellState {
    let mut shell = kitchen_sink_shell();
    let other: ProjectShell = match from_json(json!({
        "id": "proj-other",
        "title": "orbit",
        "workspaceRoot": "/tmp/orbit-parity",
        "defaultModelSelection": null,
        "scripts": [],
        "createdAt": "2026-11-20T09:00:00.000Z",
        "updatedAt": "2026-11-22T15:00:00.000Z",
    })) {
        Ok(project) => project,
        Err(err) => panic!("second ProjectShell failed: {err}"),
    };
    shell.projects.push(other);
    shell
}

/// Types `text` into the composer and renders, so the draft shows and parks like a user's.
fn type_into_composer(
    cx: &mut TestAppContext,
    window: AnyWindowHandle,
    app: &Entity<ConnApp>,
    text: &str,
) {
    let chat = cx.read(|cx| app.read(cx).chat_for_test());
    let _ = cx.update_window(window, |_, window, cx| {
        window.render_frame(cx);
        chat.update(cx, |chat, cx| {
            chat.set_draft_text(text.to_owned(), window, cx)
        });
        window.render_frame(cx);
    });
}

/// Presses `keys` (`"down"`, `"shift-f10"`) on the window and renders.
fn press(cx: &mut TestAppContext, window: AnyWindowHandle, keys: &str) {
    let _ = cx.update_window(window, |_, window, cx| {
        window.key_down(keys, false, cx);
        window.render_frame(cx);
        window.render_frame(cx);
    });
}

fn sidebar_rows(cx: &mut TestAppContext, app: &Entity<ConnApp>) -> Vec<String> {
    cx.read(|cx| app.read(cx).sidebar_row_keys_for_test())
}

fn focus_sidebar_row(
    cx: &mut TestAppContext,
    window: AnyWindowHandle,
    app: &Entity<ConnApp>,
    key: &str,
) {
    let _ = cx.update_window(window, |_, window, cx| {
        app.update(cx, |app, cx| {
            app.focus_sidebar_row_for_test(key, window, cx)
        });
        window.render_frame(cx);
        window.render_frame(cx);
    });
}

fn mount_kitchen_sink(cx: &mut TestAppContext) -> (AnyWindowHandle, Entity<ConnApp>) {
    let (window, app) = mount_app(cx);
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.set_shell(kitchen_sink_shell(), cx);
            app.set_thread_for_test("thread-selected".to_owned(), kitchen_sink_thread(), cx);
        });
    });
    let _ = cx.update_window(window, |_, window, cx| {
        window.render_frame(cx);
        window.render_frame(cx);
    });
    (window, app)
}

fn render_twice(cx: &mut TestAppContext, window: AnyWindowHandle) {
    let _ = cx.update_window(window, |_, window, cx| {
        window.render_frame(cx);
        window.render_frame(cx);
    });
}

fn search_for(
    cx: &mut TestAppContext,
    window: AnyWindowHandle,
    app: &Entity<ConnApp>,
    query: &str,
) {
    let _ = cx.update_window(window, |_, window, cx| {
        app.update(cx, |app, cx| app.search_for_test(query, window, cx));
    });
    render_twice(cx, window);
}

fn open_thread(cx: &mut TestAppContext, app: &Entity<ConnApp>) -> Option<String> {
    cx.read(|cx| app.read(cx).selected_thread_for_test().map(str::to_owned))
}

fn labelled(cx: &mut TestAppContext, window: AnyWindowHandle, label: &str) -> bool {
    cx.update_window(window, |_, window, cx| has_label(window, cx, label))
        .unwrap_or(false)
}

pub(crate) fn click_row(
    cx: &mut TestAppContext,
    window: AnyWindowHandle,
    title: &str,
    button: MouseButton,
) {
    let at = match cx.update_window(window, |_, window, cx| center_by_label(window, cx, title)) {
        Ok(at) => at,
        Err(err) => panic!("failed to locate the row `{title}`: {err}"),
    };
    let _ = cx.update_window(window, |_, window, cx| {
        window.pointer_move(at, None, cx);
        window.pointer_down(at, button, cx);
        window.pointer_up(at, button, cx);
        window.render_frame(cx);
        window.render_frame(cx);
    });
}

fn hold(cx: &mut TestAppContext, window: AnyWindowHandle, modifiers: gpui_kit::Modifiers) {
    let _ = cx.update_window(window, |_, window, cx| {
        window.change_modifiers(modifiers, cx);
    });
}

fn command() -> gpui_kit::Modifiers {
    gpui_kit::Modifiers {
        platform: true,
        ..gpui_kit::Modifiers::default()
    }
}

fn drag_row(
    cx: &mut TestAppContext,
    window: AnyWindowHandle,
    from: Point<Pixels>,
    to: Point<Pixels>,
) {
    let held = Some(MouseButton::Left);
    let _ = cx.update_window(window, |_, window, cx| {
        window.pointer_move(from, None, cx);
        window.pointer_down(from, MouseButton::Left, cx);
        // Less than the drag distance is still a press.
        window.pointer_move(
            Point {
                x: from.x,
                y: from.y + px(3.0),
            },
            held,
            cx,
        );
        window.pointer_move(
            Point {
                x: from.x,
                y: from.y + px(12.0),
            },
            held,
            cx,
        );
        window.pointer_move(to, held, cx);
        window.render_frame(cx);
    });
}

fn release(cx: &mut TestAppContext, window: AnyWindowHandle, at: Point<Pixels>) {
    let _ = cx.update_window(window, |_, window, cx| {
        window.pointer_up(at, MouseButton::Left, cx);
        window.render_frame(cx);
        window.render_frame(cx);
    });
}

fn row_center(cx: &mut TestAppContext, window: AnyWindowHandle, label: &str) -> Point<Pixels> {
    match cx.update_window(window, |_, window, cx| center_by_label(window, cx, label)) {
        Ok(at) => at,
        Err(err) => panic!("failed to locate `{label}`: {err}"),
    }
}

/// Two projects, one thread each that the panel tests switch between.
fn mount_two_thread_app(cx: &mut TestAppContext) -> (AnyWindowHandle, Entity<ConnApp>) {
    let (window, app) = mount_app(cx);
    let mut shell = two_project_shell();
    shell.threads.push(make_thread_shell(ThreadSeedSpec {
        id: "thread-other",
        project_id: "proj-other",
        title: "Other project thread",
        status: "completed",
        activity_run_status: None,
        pinned_at: None,
        settled_at: None,
        pending_kind: None,
    }));
    shell.synchronized = true;
    cx.update(|cx| app.update(cx, |app, cx| app.set_shell(shell, cx)));
    (window, app)
}

fn render_frames(cx: &mut TestAppContext, window: AnyWindowHandle) {
    for _ in 0..3 {
        let _ = cx.update_window(window, |_, w, cx| w.render_frame(cx));
        cx.run_until_parked();
    }
}

/// Opens a browser tab on `thread` and returns its browser once it rendered.
fn open_thread_browser(
    cx: &mut TestAppContext,
    window: AnyWindowHandle,
    app: &Entity<ConnApp>,
    thread: &str,
) -> (
    conn_state::BrowserTabId,
    gpui_kit::WeakEntity<crate::panels::BrowserPanelHandle>,
) {
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.select_thread(thread, cx);
            app.add_right_panel_tab(conn_state::RightPanelTab::Browser, cx);
        })
    });
    render_frames(cx, window);
    let id = cx.update(|cx| {
        app.read(cx)
            .right_panel_tabs()
            .browser_ids()
            .last()
            .expect("a browser tab is open")
    });
    let page = cx
        .update(|cx| app.read(cx).browser_weak_for_test(id, cx))
        .expect("the shown tab has a browser");
    (id, page)
}

fn panel_request(value: serde_json::Value) -> conn_contract::AgentPanelRequest {
    match from_json(value) {
        Ok(request) => request,
        Err(err) => panic!("AgentPanelRequest failed: {err}"),
    }
}

/// A text system and renderer for the `#[ignore]`d screenshot tests. They build their own:
/// libtest runs a test off the main thread, and `current_platform(true)` needs the main thread.
#[cfg(target_os = "macos")]
pub(crate) fn headless_shot_context() -> gpui_kit::HeadlessAppContext {
    gpui_kit::HeadlessAppContext::with_platform(
        std::sync::Arc::new(gpui_apple::AppleTextSystem::new()),
        std::sync::Arc::new(crate::superhero::AppAssets),
        gpui_kit::platform::current_headless_renderer,
    )
}

fn mount_with_right_panel(cx: &mut TestAppContext) -> (AnyWindowHandle, Entity<ConnApp>) {
    let (window, app) = mount_app(cx);
    if !cx.read(|cx| app.read(cx).layout().right_panel_open) {
        cx.update(|cx| app.update(cx, |app, cx| app.toggle_right_panel(cx)));
    }
    render_twice(cx, window);
    (window, app)
}

pub(crate) fn linked_mini_shell(project_root: &str, thread_title: &str) -> ShellState {
    let project: ProjectShell = match from_json(json!({
        "id": "proj-mini",
        "title": "No project",
        "workspaceRoot": project_root,
        "defaultModelSelection": null,
        "scripts": [],
        "createdAt": "2026-11-20T09:00:00.000Z",
        "updatedAt": "2026-11-22T15:00:00.000Z",
    })) {
        Ok(project) => project,
        Err(err) => panic!("linked ProjectShell failed: {err}"),
    };
    let mut thread = make_thread_shell(ThreadSeedSpec {
        id: "thread-mini",
        project_id: "proj-mini",
        title: thread_title,
        status: "completed",
        activity_run_status: None,
        pinned_at: None,
        settled_at: None,
        pending_kind: None,
    });
    // A scratch thread has no branch.
    thread.branch = None;
    ShellState::from_parts(vec![project], vec![thread], Vec::new(), Some(1))
}

/// The config a server that calls itself `environment_id` reports (a recorded `snapshot`).
pub(crate) fn server_config_of(
    environment_id: &str,
) -> std::sync::Arc<conn_state::providers::ServerConfigState> {
    let mut snapshot: serde_json::Value = serde_json::from_str(include_str!(
        "../../../../../crates/conn-state/tests/fixtures/server-config-snapshot.json"
    ))
    .expect("the server config fixture is JSON");
    snapshot["config"]["environment"]["environmentId"] = serde_json::json!(environment_id);
    let event: conn_contract::ServerConfigStreamEvent =
        conn_contract::from_json(snapshot).expect("the server config fixture decodes");
    let mut state = conn_state::providers::ServerConfigState::new();
    state.apply(event);
    std::sync::Arc::new(state)
}

/// Lays out the virtualized timeline until the rows below the first are measured and painted.
fn settle_timeline(cx: &mut TestAppContext, window: AnyWindowHandle) {
    for _ in 0..6 {
        cx.update_window(window, |_, window, cx| window.render_frame(cx))
            .expect("mounted window");
        cx.run_until_parked();
    }
}
