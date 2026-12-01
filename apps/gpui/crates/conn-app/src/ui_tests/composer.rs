//! Composer tests: popups, new threads, attachments, the context strip, pending questions and secrets.

use std::time::Duration;

use conn_client::{ClientEvent, Connection, ConnectionStatus, Credential, ServerConfig};
use conn_state::TimelineEntry;
use futures::{SinkExt as _, StreamExt as _};
use gpui_kit::test::{TestEventExt as _, TestQueryExt as _, TestWindowExt as _};
use gpui_kit::{AppContext as _, MouseButton, TestAppContext, Window};
use serde_json::json;
use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
use tokio::net::TcpListener;
use tokio_tungstenite::tungstenite::Message;

use crate::live::RT;

use super::{
    TEST_WINDOW_HEIGHT, center_by_label_contains, click_row, has_label, kitchen_sink_shell,
    kitchen_sink_thread, mount_app, mount_app_with_server, mount_with_agent_node,
    mount_with_right_panel, render_twice, spawn_scratch_server, two_project_shell, wait_for_tag,
};

#[gpui_kit::test]
fn composer_popups_model_picker_and_plan_mode_render_cleanly(cx: &mut TestAppContext) {
    let (window, app) = mount_app(cx);
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.set_shell(kitchen_sink_shell(), cx);
            app.set_thread_for_test("thread-selected".to_owned(), kitchen_sink_thread(), cx);
        });
    });

    let _ = cx.update_window(window, |_, window, cx| {
        let picker_pt = center_by_label_contains(window, cx, "claude-sonnet-4-6");
        window.pointer_move(picker_pt, None, cx);
        window.pointer_down(picker_pt, MouseButton::Left, cx);
        window.pointer_up(picker_pt, MouseButton::Left, cx);
        window.render_frame(cx);
    });
    cx.run_until_parked();
    let _ = cx.update_window(window, |_, window, cx| {
        window.press("escape", cx);
        window.render_frame(cx);
    });
    cx.run_until_parked();
    let _ = cx.update_window(window, |_, window, cx| {
        // Default mode hides the Build/Plan chip in the footer (Conn `ComposerControlsBar`);
        // entering Plan mode surfaces the active Plan badge, and clicking it exits back to default.
        let chat = app.read(cx).chat_for_test();
        let composer = chat.read(cx).composer_for_test();
        composer.update(cx, |c, cx| c.toggle_interaction_mode(cx));
        window.render_frame(cx);
        let plan_pt = center_by_label_contains(window, cx, "plan mode");
        window.pointer_move(plan_pt, None, cx);
        window.pointer_down(plan_pt, MouseButton::Left, cx);
        window.pointer_up(plan_pt, MouseButton::Left, cx);
        window.render_frame(cx);
        assert!(
            !has_label(
                window,
                cx,
                "Plan mode. Click to return to normal build mode"
            ),
            "clicking active Plan badge must return to default mode and hide the chip"
        );
    });
}

/// The launch connection asks for the provider catalog, or the composer's picker stays empty
/// until the user switches servers. With no primary agent Node in the fleet (or Orbit off),
/// General opens on the primary connection.
#[gpui_kit::test]
async fn new_thread_uses_the_primary_scratch_project_and_launches_the_first_message(
    cx: &mut TestAppContext,
) {
    cx.executor().allow_parking();
    let (http_base_url, tags_rx, mut launch_rx) = spawn_scratch_server("primary-scratch");
    let (window, app) = mount_app_with_server(
        cx,
        Some(crate::live::StartupServer {
            config: ServerConfig {
                http_base_url,
                credential: Credential::Bearer("test-token".to_owned()),
            },
            label: None,
            orbit_server_id: None,
        }),
    );

    wait_for_tag(&tags_rx, "subscribeServerConfig");

    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.set_shell(two_project_shell(), cx);
            app.set_thread_for_test("thread-selected".to_owned(), kitchen_sink_thread(), cx);
        });
    });
    cx.update_window(window, |_, window, cx| {
        window.render_frame(cx);
        let filter = window.find_by_label("Filter by project").bounds();
        let new_thread = window.find_by_label("New thread").bounds();
        // One rounded group, 2px apart (`thread_list.rs`, the browser toolbar's gap).
        assert_eq!(filter.right() + gpui_kit::px(2.0), new_thread.left());
    })
    .expect("sidebar actions");
    click_row(cx, window, "New thread", MouseButton::Left);
    cx.condition(&app, |app, _| app.open_draft_for_test().is_some())
        .await;
    assert_eq!(
        cx.read(|cx| app.read(cx).open_draft_for_test().expect("General draft").1),
        "primary-scratch"
    );
    cx.update_window(window, |_, window, cx| {
        window.render_frame(cx);
        assert!(
            window
                .try_find_by_label("What should we work on?")
                .is_some()
        );
        assert!(window.try_find_by_label("Thread context").is_none());
        app.update(cx, |app, cx| {
            app.select_model("codex", "test-model", None, cx);
            app.send_prompt("Help with Mini".into(), cx);
        });
    })
    .expect("send in draft");
    let launch = launch_rx.recv().await.expect("launch request");
    assert_eq!(launch["projectId"], "primary-scratch");
    assert_eq!(launch["workspaceStrategy"], json!({"type":"root"}));
    assert_eq!(launch["modelSelection"]["model"], "test-model");
    assert_eq!(launch["initialMessage"]["text"], "Help with Mini");
}

/// The fleet's primary agent Node is connected as a linked environment: New thread opens
/// General there and the first message launches on its connection, while the primary connection
/// (another Node) stays the app's own.
#[gpui_kit::test]
async fn new_thread_starts_general_on_the_primary_agent_node(cx: &mut TestAppContext) {
    cx.executor().allow_parking();
    let (primary_url, primary_tags, mut primary_launch) = spawn_scratch_server("nick-scratch");
    let (agent_url, agent_tags, mut agent_launch) = spawn_scratch_server("agent-scratch");
    let (window, app) = mount_with_agent_node(cx, primary_url, &primary_tags, agent_url);
    wait_for_tag(&agent_tags, "subscribeServerConfig");
    for _ in 0..200 {
        cx.run_until_parked();
        if cx.read(|cx| app.read(cx).linked_connected_for_test("agent")) {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(10));
    }

    let start = cx
        .update_window(window, |_, window, cx| {
            app.update(cx, |app, cx| app.start_general_draft(Some(window), cx))
        })
        .expect("test window");
    let draft_id = start.await.expect("opened General draft");
    assert_eq!(
        cx.read(|cx| app.read(cx).open_draft_for_test()),
        Some((draft_id, "agent-scratch".to_owned()))
    );
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.select_model("codex", "test-model", None, cx);
            app.send_prompt("Help with Mini".into(), cx);
        })
    });
    let launch = agent_launch.recv().await.expect("launch on the agent Node");
    assert_eq!(launch["projectId"], "agent-scratch");
    assert_eq!(launch["initialMessage"]["text"], "Help with Mini");
    assert!(primary_launch.try_recv().is_err());
    assert!(
        primary_tags
            .try_iter()
            .all(|tag| tag != "projects.ensureScratch"),
        "the primary connection makes no General project"
    );
    // Before the agent's shell lists the new thread, follow-ups still go to the agent Node.
    let mut owner = None;
    for _ in 0..200 {
        cx.run_until_parked();
        owner = cx.read(|cx| {
            app.read(cx)
                .linked_environment_of_thread("agent-scratch-thread")
                .map(str::to_owned)
        });
        if owner.is_some() {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
    assert_eq!(owner.as_deref(), Some("agent"));
}

/// An agent Node that is not connected (here, nothing listens on its port) never takes General:
/// New thread opens it on the primary connection, as it did before agent Nodes.
#[gpui_kit::test]
async fn new_thread_falls_back_to_the_primary_while_the_agent_node_is_unreachable(
    cx: &mut TestAppContext,
) {
    cx.executor().allow_parking();
    let (primary_url, primary_tags, mut primary_launch) = spawn_scratch_server("nick-scratch");
    let closed_port = std::net::TcpListener::bind("127.0.0.1:0")
        .and_then(|listener| listener.local_addr())
        .map(|addr| addr.port())
        .expect("free loopback port");
    let agent_url = url::Url::parse(&format!("http://127.0.0.1:{closed_port}")).expect("agent URL");
    let (window, app) = mount_with_agent_node(cx, primary_url, &primary_tags, agent_url);
    cx.run_until_parked();
    assert!(!cx.read(|cx| app.read(cx).linked_connected_for_test("agent")));

    let start = cx
        .update_window(window, |_, window, cx| {
            app.update(cx, |app, cx| app.start_general_draft(Some(window), cx))
        })
        .expect("test window");
    let draft_id = start.await.expect("opened General draft");
    assert_eq!(
        cx.read(|cx| app.read(cx).open_draft_for_test()),
        Some((draft_id, "nick-scratch".to_owned()))
    );
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.select_model("codex", "test-model", None, cx);
            app.send_prompt("Help with Mini".into(), cx);
        })
    });
    let launch = primary_launch.recv().await.expect("launch on the primary");
    assert_eq!(launch["projectId"], "nick-scratch");
}

#[gpui_kit::test]
fn composer_attach_file_uploads_via_background_tokio_runtime(cx: &mut TestAppContext) {
    cx.executor().allow_parking();
    let (window, app) = mount_app(cx);

    // Start a loopback mock WS + HTTP attachment server on `live::RT`.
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
            while let Ok((mut tcp, _)) = listener.accept().await {
                let mut peek = [0u8; 4096];
                let Ok(n) = tcp.peek(&mut peek).await else {
                    continue;
                };
                let head = String::from_utf8_lossy(&peek[..n]);
                if head.starts_with("POST /api/attachments/upload/") {
                    tokio::spawn(async move {
                        let mut raw = Vec::new();
                        let mut buf = [0u8; 4096];
                        let header_end = loop {
                            let Ok(read) = tcp.read(&mut buf).await else {
                                return;
                            };
                            if read == 0 {
                                return;
                            }
                            raw.extend_from_slice(&buf[..read]);
                            if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                                break pos + 4;
                            }
                        };
                        let headers = String::from_utf8_lossy(&raw[..header_end]).into_owned();
                        let content_len = headers
                            .lines()
                            .find_map(|line| {
                                let (k, v) = line.split_once(':')?;
                                k.eq_ignore_ascii_case("content-length")
                                    .then(|| v.trim().parse::<usize>().ok())
                                    .flatten()
                            })
                            .unwrap_or(0);
                        while raw.len() < header_end + content_len {
                            let Ok(read) = tcp.read(&mut buf).await else {
                                break;
                            };
                            if read == 0 {
                                break;
                            }
                            raw.extend_from_slice(&buf[..read]);
                        }
                        let _ = tcp
                            .write_all(
                                b"HTTP/1.1 200 OK\r\ncontent-length: 2\r\nconnection: close\r\n\r\n{}",
                            )
                            .await;
                    });
                    continue;
                }
                tokio::spawn(async move {
                    let Ok(mut ws) = tokio_tungstenite::accept_async(tcp).await else {
                        return;
                    };
                    while let Some(Ok(Message::Text(text))) = ws.next().await {
                        let Ok(frames) = conn_wire::decode_client_message(&text) else {
                            continue;
                        };
                        for frame in frames {
                            if let conn_wire::FromClient::Request(req) = frame
                                && req.tag == "attachments.createUploadUrl"
                            {
                                let reply = conn_wire::FromServer::Exit {
                                    request_id: req.id,
                                    exit: conn_wire::Exit::success(json!({
                                        "attachmentId": "att-gpui-test-1",
                                        "relativeUrl": "/api/attachments/upload/tok-gpui",
                                        "expiresAt": 1_900_000_000_000_i64
                                    })),
                                };
                                let _ = ws
                                    .send(Message::Text(
                                        conn_wire::encode_server_frame(&reply).into(),
                                    ))
                                    .await;
                            }
                        }
                    }
                });
            }
        });
        addr
    });

    let base_url = match url::Url::parse(&format!("http://{addr}")) {
        Ok(url) => url,
        Err(err) => panic!("invalid loopback URL: {err}"),
    };
    let (conn, mut events) = Connection::start(
        ServerConfig {
            http_base_url: base_url,
            credential: Credential::Bearer("test-token".to_owned()),
        },
        RT.handle(),
    );

    // Wait for the WebSocket client to reach Connected status.
    RT.block_on(async {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        while tokio::time::Instant::now() < deadline {
            if let Ok(Some(ClientEvent::Status(ConnectionStatus::Connected))) =
                tokio::time::timeout(Duration::from_secs(1), events.recv()).await
            {
                return;
            }
        }
        panic!("mock connection did not reach Connected status");
    });

    let chat = cx.read(|cx| app.read(cx).chat_for_test());
    let composer = cx.read(|cx| chat.read(cx).composer_for_test());
    cx.update(|cx| {
        chat.update(cx, |chat, cx| chat.set_connection(Some(conn), cx));
    });

    // Write a tiny PNG temp file and attach it from GPUI's main executor (no Tokio runtime entered).
    assert!(
        tokio::runtime::Handle::try_current().is_err(),
        "GPUI test thread must not have an entered Tokio runtime"
    );
    let tmp_png =
        std::env::temp_dir().join(format!("conn-gpui-test-attach-{}.png", std::process::id()));
    let png_bytes = [0x89_u8, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
    if let Err(err) = std::fs::write(&tmp_png, png_bytes) {
        panic!("failed to write temp PNG: {err}");
    }

    let _ = cx.update_window(window, |_, window, cx| {
        app.update(cx, |app, cx| {
            app.attach_paths_to_composer(vec![tmp_png.clone()], window, cx);
        });
        window.render_frame(cx);
    });

    // Pump GPUI's async task queue until the background Tokio HTTP upload resolves back to Ready.
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    let mut ready = false;
    while std::time::Instant::now() < deadline {
        cx.run_until_parked();
        let states = cx.read(|cx| composer.read(cx).attachment_states_for_test());
        if states.iter().any(|(_, st)| st == "ready:att-gpui-test-1") {
            ready = true;
            break;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    let _ = std::fs::remove_file(&tmp_png);

    let final_states = cx.read(|cx| composer.read(cx).attachment_states_for_test());
    assert!(
        ready,
        "expected attached PNG to reach ready:att-gpui-test-1 on GPUI executor, got {final_states:?}"
    );
}

/// A loopback Conn server that hands out `attachment_id` and answers its first `fail_first`
/// uploads with a 500. Returns its address and how many uploads reached it.
fn upload_mock_server(
    attachment_id: &'static str,
    fail_first: usize,
) -> (
    std::net::SocketAddr,
    std::sync::Arc<std::sync::atomic::AtomicUsize>,
) {
    use std::sync::atomic::{AtomicUsize, Ordering};
    let uploads = std::sync::Arc::new(AtomicUsize::new(0));
    let counter = std::sync::Arc::clone(&uploads);
    let addr = RT.block_on(async move {
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind loopback listener");
        let addr = listener.local_addr().expect("listener addr");
        tokio::spawn(async move {
            while let Ok((mut tcp, _)) = listener.accept().await {
                let mut peek = [0u8; 4096];
                let Ok(n) = tcp.peek(&mut peek).await else {
                    continue;
                };
                let head = String::from_utf8_lossy(&peek[..n]);
                if head.starts_with("POST /api/attachments/upload/") {
                    let seen = counter.fetch_add(1, Ordering::SeqCst);
                    tokio::spawn(async move {
                        let mut raw = Vec::new();
                        let mut buf = [0u8; 4096];
                        let header_end = loop {
                            let Ok(read) = tcp.read(&mut buf).await else {
                                return;
                            };
                            if read == 0 {
                                return;
                            }
                            raw.extend_from_slice(&buf[..read]);
                            if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                                break pos + 4;
                            }
                        };
                        let headers = String::from_utf8_lossy(&raw[..header_end]).into_owned();
                        let content_len = headers
                            .lines()
                            .find_map(|line| {
                                let (k, v) = line.split_once(':')?;
                                k.eq_ignore_ascii_case("content-length")
                                    .then(|| v.trim().parse::<usize>().ok())
                                    .flatten()
                            })
                            .unwrap_or(0);
                        while raw.len() < header_end + content_len {
                            let Ok(read) = tcp.read(&mut buf).await else {
                                break;
                            };
                            if read == 0 {
                                break;
                            }
                            raw.extend_from_slice(&buf[..read]);
                        }
                        let reply: &[u8] = if seen < fail_first {
                            b"HTTP/1.1 500 Internal Server Error\r\ncontent-length: 2\r\nconnection: close\r\n\r\n{}"
                        } else {
                            b"HTTP/1.1 200 OK\r\ncontent-length: 2\r\nconnection: close\r\n\r\n{}"
                        };
                        let _ = tcp.write_all(reply).await;
                    });
                    continue;
                }
                tokio::spawn(async move {
                    let Ok(mut ws) = tokio_tungstenite::accept_async(tcp).await else {
                        return;
                    };
                    while let Some(Ok(Message::Text(text))) = ws.next().await {
                        let Ok(frames) = conn_wire::decode_client_message(&text) else {
                            continue;
                        };
                        for frame in frames {
                            if let conn_wire::FromClient::Request(req) = frame
                                && req.tag == "attachments.createUploadUrl"
                            {
                                let reply = conn_wire::FromServer::Exit {
                                    request_id: req.id,
                                    exit: conn_wire::Exit::success(json!({
                                        "attachmentId": attachment_id,
                                        "relativeUrl": format!("/api/attachments/upload/tok-{attachment_id}"),
                                        "expiresAt": 1_900_000_000_000_i64
                                    })),
                                };
                                let _ = ws
                                    .send(Message::Text(
                                        conn_wire::encode_server_frame(&reply).into(),
                                    ))
                                    .await;
                            }
                        }
                    }
                });
            }
        });
        addr
    });
    (addr, uploads)
}

/// A connected client for a [`upload_mock_server`].
fn connect_mock(addr: std::net::SocketAddr) -> Connection {
    let base_url = url::Url::parse(&format!("http://{addr}")).expect("loopback URL");
    let (conn, mut events) = Connection::start(
        ServerConfig {
            http_base_url: base_url,
            credential: Credential::Bearer("test-token".to_owned()),
        },
        RT.handle(),
    );
    RT.block_on(async {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        while tokio::time::Instant::now() < deadline {
            if let Ok(Some(ClientEvent::Status(ConnectionStatus::Connected))) =
                tokio::time::timeout(Duration::from_secs(1), events.recv()).await
            {
                return;
            }
        }
        panic!("mock connection did not reach Connected status");
    });
    conn
}

/// Pumps GPUI until `done` holds, or five seconds pass.
fn pump_until(cx: &mut TestAppContext, mut done: impl FnMut(&mut TestAppContext) -> bool) -> bool {
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    while std::time::Instant::now() < deadline {
        cx.run_until_parked();
        if done(cx) {
            return true;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    false
}

/// A draft's files upload only to its own thread's server. Moving the chat to a thread on
/// another linked environment must not re-upload a parked draft's failed file there: that id
/// is unknown to the draft's own server, which then refuses the send.
#[gpui_kit::test]
fn a_parked_draft_never_uploads_to_another_server(cx: &mut TestAppContext) {
    cx.executor().allow_parking();
    let (window, app) = mount_app(cx);
    let (addr_a, uploads_a) = upload_mock_server("att-on-a", 1);
    let (addr_b, uploads_b) = upload_mock_server("att-on-b", 0);
    let conn_a = connect_mock(addr_a);
    let conn_b = connect_mock(addr_b);
    let server_a = format!("http://{addr_a}/");
    let server_b = format!("http://{addr_b}/");

    let chat = cx.read(|cx| app.read(cx).chat_for_test());
    let composer = cx.read(|cx| chat.read(cx).composer_for_test());
    let show = |cx: &mut TestAppContext, server: &str, conn: &Connection, key: &str| {
        let _ = cx.update_window(window, |_, window, cx| {
            chat.update(cx, |chat, cx| {
                chat.set_environment_key(Some(server.to_owned()));
                chat.set_connection(Some(conn.clone()), cx);
            });
            composer.update(cx, |c, cx| c.sync_draft_key(Some(key), window, cx));
        });
    };

    // A thread on A: the file's first upload fails there.
    show(cx, &server_a, &conn_a, "thread:on-a");
    let tmp = std::env::temp_dir().join(format!("conn-gpui-parked-{}.txt", std::process::id()));
    std::fs::write(&tmp, b"hello").expect("write temp file");
    let _ = cx.update_window(window, |_, window, cx| {
        composer.update(cx, |c, cx| c.attach_paths(vec![tmp.clone()], window, cx));
    });
    let failed = pump_until(cx, |cx| {
        cx.read(|cx| composer.read(cx).attachment_states_for_test())
            .iter()
            .any(|(_, st)| st.starts_with("error:"))
    });
    let _ = std::fs::remove_file(&tmp);
    assert!(failed, "the first upload to A fails");

    // Open a thread on B: A's parked draft keeps its failed file and B gets nothing.
    show(cx, &server_b, &conn_b, "thread:on-b");
    pump_until(cx, |_| false);
    assert_eq!(
        uploads_b.load(std::sync::atomic::Ordering::SeqCst),
        0,
        "a draft of A must never upload to B"
    );
    let parked = cx.read(|cx| {
        composer
            .read(cx)
            .parked_attachment_states_for_test("thread:on-a")
    });
    assert!(
        parked.iter().all(|(_, st)| !st.starts_with("ready:")),
        "A's parked file holds no upload id from B: {parked:?}"
    );

    // Back on A, the file uploads again to A and gets A's id.
    show(cx, &server_a, &conn_a, "thread:on-a");
    let ready = pump_until(cx, |cx| {
        cx.read(|cx| composer.read(cx).attachment_states_for_test())
            .iter()
            .any(|(_, st)| st == "ready:att-on-a")
    });
    let states = cx.read(|cx| composer.read(cx).attachment_states_for_test());
    assert!(
        ready,
        "A's file uploads to A when its thread opens again: {states:?}"
    );
    assert_eq!(uploads_a.load(std::sync::atomic::Ordering::SeqCst), 2);
    assert_eq!(uploads_b.load(std::sync::atomic::Ordering::SeqCst), 0);
}

#[gpui_kit::test]
fn composer_keeps_bottom_breathing_room_and_context_strip_layout(cx: &mut TestAppContext) {
    let (window, app) = mount_app(cx);
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.set_shell(kitchen_sink_shell(), cx);
            app.set_thread_for_test("thread-selected".to_owned(), kitchen_sink_thread(), cx);
        });
    });

    // 1. Active thread with default `persistComposerContextStrip = false`: the composer card must
    // sit above the 16px bottom spacer (the sidebar's last line bottom) + ~4.5px shell
    // inset/border (never slammed flush against the bottom of the window).
    const SHELL_BOTTOM_CHROME_PX: f32 = 4.5;
    let _ = cx.update_window(window, |_, window, cx| {
        window.render_frame(cx);
        let card = window.find_by_label("Message input card");
        let bottom_gap = TEST_WINDOW_HEIGHT - f32::from(card.bounds().bottom());
        assert!(
            (19.5..=22.0).contains(&bottom_gap),
            "composer card must keep 16px bottom breathing room + ~4.5px shell inset (got {bottom_gap:.1}px)"
        );
        assert!(
            window.try_find_by_label("Thread context").is_none(),
            "context strip stays hidden on active threads while persist_composer_context_strip is false"
        );
    });

    // 2. Enabling `persist_composer_context_strip` renders the branch/worktree row below the
    // composer card with symmetric 9px margins above and below (not stacked on top of the 20px
    // no-strip spacer).
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.set_persist_composer_context_strip(true, cx);
        });
    });
    let _ = cx.update_window(window, |_, window, cx| {
        window.render_frame(cx);
        let card = window.find_by_label("Message input card");
        let strip = window.find_by_label("Thread context");
        let top_gap = f32::from(strip.bounds().top()) - f32::from(card.bounds().bottom());
        let bottom_gap =
            (TEST_WINDOW_HEIGHT - SHELL_BOTTOM_CHROME_PX) - f32::from(strip.bounds().bottom());
        assert!(
            (8.0..=10.5).contains(&top_gap),
            "context strip top margin should be ~9px (got {top_gap:.1}px)"
        );
        assert!(
            (8.0..=10.5).contains(&bottom_gap),
            "context strip bottom margin should be ~9px without excessive padding (got {bottom_gap:.1}px)"
        );
        assert!(
            (top_gap - bottom_gap).abs() <= 1.5,
            "context strip vertical margins must be symmetric (top {top_gap:.1}px vs bottom {bottom_gap:.1}px)"
        );
    });

    // The same setting applies only after the thread has started.
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.open_project_draft("proj-parity".to_owned(), None, cx);
        });
    });
    let _ = cx.update_window(window, |_, window, cx| {
        window.render_frame(cx);
        let hero = window.find("chat-draft-hero");
        let card = window.find_by_label("Message input card");
        assert!(window.try_find_by_label("Thread context").is_none());
        assert!(
            window
                .try_find_by_label("What should we work on?")
                .is_some()
        );
        assert!(window.try_find_by_label("Attach files").is_some());
        assert!(window.try_find_by_label("Project: conn-gpui").is_none());
        let above = f32::from(card.bounds().top()) - f32::from(hero.bounds().top());
        let below = f32::from(hero.bounds().bottom()) - f32::from(card.bounds().bottom());
        assert!(
            (above - below).abs() <= 2.0,
            "draft composer must be vertically centered (above {above:.1}px vs below {below:.1}px)"
        );
    });
}

#[gpui_kit::test]
fn pending_question_card_sits_above_the_composer_and_digits_pick_its_options(
    cx: &mut TestAppContext,
) {
    let (window, app) = mount_app(cx);
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.set_shell(kitchen_sink_shell(), cx);
            app.set_thread_for_test("thread-selected".to_owned(), kitchen_sink_thread(), cx);
        });
    });
    let chat = cx.read(|cx| app.read(cx).chat_for_test());
    let selected = |window: &mut Window, cx: &mut gpui_kit::App, label: &str| {
        window.render_frame(cx);
        window.find_by_label(label).selected()
    };
    let _ = cx.update_window(window, |_, window, cx| {
        window.render_frame(cx);
        // The question is the front card of the request stack, with the pending secret request
        // waiting behind it: two requests, one card showing behind the front one.
        assert_eq!(chat.read(cx).request_stack_for_test(), (2, 1));
        // Its options sit clear of the composer card.
        let card = window.find_by_label("Message input card").bounds();
        let headless = window.find_by_label("Headless").bounds();
        assert!(
            headless.bottom() <= card.top(),
            "the question's options {headless:?} must sit above the composer card {card:?}"
        );
        assert_eq!(selected(window, cx, "VMPal"), Some(false));
        assert_eq!(selected(window, cx, "Headless"), Some(false));

        // With the keyboard in the composer's editor, digits are text, not shortcuts.
        chat.update(cx, |chat, cx| chat.focus_composer(window, cx));
        window.render_frame(cx);
        window.press("2", cx);
        assert_eq!(
            selected(window, cx, "Headless"),
            Some(false),
            "a digit typed in the editor must not pick an option"
        );
        // The typed digit is the answer now, so no option shows as picked until it is removed.
        window.press("backspace", cx);

        // With it on the panel, they pick: the number is the option, and a modified digit,
        // a number past the last option and a shifted digit do nothing.
        let vmpal = window.find_by_label("VMPal").bounds().center();
        window.pointer_move(vmpal, None, cx);
        window.pointer_down(vmpal, MouseButton::Left, cx);
        window.pointer_up(vmpal, MouseButton::Left, cx);
        assert_eq!(selected(window, cx, "VMPal"), Some(true));
        // `⌘3` is the open thread's own jump (the third row), so it opens nothing else.
        window.press("cmd-3", cx);
        window.press("3", cx);
        window.press("shift-2", cx);
        assert_eq!(selected(window, cx, "VMPal"), Some(true));
        assert_eq!(selected(window, cx, "Headless"), Some(false));
        window.press("2", cx);
        assert_eq!(selected(window, cx, "Headless"), Some(true));
        assert_eq!(selected(window, cx, "VMPal"), Some(false));
        window.press("1", cx);
        assert_eq!(selected(window, cx, "VMPal"), Some(true));
        assert_eq!(selected(window, cx, "Headless"), Some(false));
    });
}

#[gpui_kit::test]
fn pending_secret_request_is_answered_in_the_stack_with_decline_and_save_below_the_field(
    cx: &mut TestAppContext,
) {
    let (window, app) = mount_app(cx);
    let chat = cx.read(|cx| app.read(cx).chat_for_test());
    let mut thread = kitchen_sink_thread();
    thread
        .entries
        .retain(|entry| !matches!(entry, TimelineEntry::UserInputRequest { .. }));
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.set_shell(kitchen_sink_shell(), cx);
            app.set_thread_for_test("thread-selected".to_owned(), thread, cx);
        });
    });
    let _ = cx.update_window(window, |_, window, cx| {
        window.render_frame(cx);
        // The secret request is the stack's only card.
        assert_eq!(chat.read(cx).request_stack_for_test(), (1, 0));
        let card = window.find_by_label("Message input card").bounds();
        let decline = window.find_by_label("Decline").bounds();
        let save = window.find_by_label("Save").bounds();
        assert!(
            decline.bottom() <= card.top() && save.bottom() <= card.top(),
            "Decline {decline:?} and Save {save:?} must sit above the composer card {card:?}"
        );
        assert!(
            decline.right() <= save.left(),
            "Decline {decline:?} comes before Save {save:?}"
        );
        assert!(
            (f32::from(decline.center().y) - f32::from(save.center().y)).abs() < 1.0,
            "Decline {decline:?} and Save {save:?} share one row"
        );
    });
}

/// Every right-panel surface exposes its controls to Nick's annotator through the AX tree: each
/// interactive element has a label, and no two elements share one path (a duplicate id).
#[gpui_kit::test]
fn every_right_panel_surface_has_labelled_unique_ax_controls(cx: &mut TestAppContext) {
    use conn_state::RightPanelTab;
    let (window, app) = mount_with_right_panel(cx);
    let interactive = |role: &str| {
        [
            "Button",
            "Tab",
            "MenuItem",
            "Switch",
            "CheckBox",
            "RadioButton",
            "Link",
            "ComboBox",
        ]
        .contains(&role)
    };
    let mut problems: Vec<String> = Vec::new();
    for tab in RightPanelTab::MENU_ORDER {
        cx.update(|cx| app.update(cx, |app, cx| app.select_right_panel_tab(tab.clone(), cx)));
        render_twice(cx, window);
        let elements = cx
            .update_window(window, |_, window, _| window.elements())
            .unwrap_or_default();
        let mut seen = std::collections::HashSet::new();
        for element in &elements {
            let path = format!("{:?}", element.path());
            if !seen.insert(path.clone()) {
                problems.push(format!("{tab:?}: duplicate AX path {path}"));
            }
            let role = element.role().map(|r| format!("{r:?}")).unwrap_or_default();
            let unlabelled = element.label().is_none_or(|l| l.trim().is_empty());
            if interactive(&role) && unlabelled && element.visible() {
                problems.push(format!("{tab:?}: {role} without a label at {path}"));
            }
        }
        eprintln!("AX audit {tab:?}: {} elements", elements.len());
    }
    assert!(problems.is_empty(), "AX problems:\n{}", problems.join("\n"));
}

/// Mounts the app on a thread without pending requests, with the composer focused. A macro, as
/// the composer's type is private to `chat`.
macro_rules! mount_with_focused_composer {
    ($cx:expr) => {{
        let cx: &mut TestAppContext = $cx;
        let (window, app) = mount_app(cx);
        cx.update(|cx| {
            app.update(cx, |app, cx| {
                let mut thread = conn_state::ThreadState::new("thread-selected");
                thread.synchronized = true;
                app.set_shell(kitchen_sink_shell(), cx);
                app.set_thread_for_test("thread-selected".to_owned(), thread, cx);
            });
        });
        let chat = cx.read(|cx| app.read(cx).chat_for_test());
        let composer = cx.read(|cx| chat.read(cx).composer_for_test());
        let _ = cx.update_window(window, |_, window, cx| {
            window.render_frame(cx);
            chat.update(cx, |chat, cx| chat.focus_composer(window, cx));
            window.render_frame(cx);
        });
        (window, composer)
    }};
}

const PASTED_THREAD_LINK: &str = "conn://thread/env-1/thr-1";

/// Runs one step in its own window update, so the textarea's events are handled before the next.
fn step(
    cx: &mut TestAppContext,
    window: gpui_kit::AnyWindowHandle,
    f: impl FnOnce(&mut Window, &mut gpui_kit::App),
) {
    cx.update_window(window, |_, window, cx| f(window, cx))
        .expect("mounted window");
}

/// Undo steps through a link that became a chip as it did before chips: the first Undo takes the
/// chip off, the next one takes the paste back, and Redo still has both steps.
#[gpui_kit::test]
fn undo_steps_through_a_pasted_link_chip_without_re_chipping(cx: &mut TestAppContext) {
    let (window, composer) = mount_with_focused_composer!(cx);
    let pasted = format!("see {PASTED_THREAD_LINK}");
    let state = |cx: &mut TestAppContext| {
        composer.read_with(cx, |composer, cx| {
            (
                composer.draft_text_for_test(cx),
                composer.inline_token_count_for_test(cx),
            )
        })
    };

    step(cx, window, |window, cx| window.input("see ", cx));
    step(cx, window, |window, cx| {
        cx.write_to_clipboard(gpui_kit::ClipboardItem::new_string(
            PASTED_THREAD_LINK.to_owned(),
        ));
        window.press("cmd-v", cx);
    });
    step(cx, window, |window, cx| window.render_frame(cx));
    assert_eq!(state(cx), (pasted.clone(), 1), "the pasted link is a chip");

    step(cx, window, |window, cx| window.press("cmd-z", cx));
    for _ in 0..2 {
        step(cx, window, |window, cx| window.render_frame(cx));
    }
    assert_eq!(
        state(cx),
        (pasted.clone(), 0),
        "Undo takes the chip off and the link stays plain"
    );

    step(cx, window, |window, cx| window.press("cmd-z", cx));
    assert_eq!(
        state(cx),
        ("see ".to_owned(), 0),
        "the next Undo takes the paste back"
    );

    // Redo replays both steps, so Undo pushed no new step that cleared them.
    step(cx, window, |window, cx| window.press("cmd-shift-z", cx));
    assert_eq!(state(cx), (pasted.clone(), 0), "Redo puts the paste back");
    step(cx, window, |window, cx| window.press("cmd-shift-z", cx));
    assert_eq!(state(cx), (pasted, 1), "Redo puts the chip back");
}

/// A link left plain does not keep scheduling a conversion: a context change after the user
/// edited is taken once and leaves the link (and its undo history) alone.
#[gpui_kit::test]
fn a_plain_link_does_not_reschedule_chip_conversion_on_every_render(cx: &mut TestAppContext) {
    let (window, composer) = mount_with_focused_composer!(cx);
    step(cx, window, |window, cx| {
        cx.write_to_clipboard(gpui_kit::ClipboardItem::new_string(
            PASTED_THREAD_LINK.to_owned(),
        ));
        window.press("cmd-v", cx);
    });
    step(cx, window, |window, cx| window.press("cmd-z", cx));
    assert_eq!(
        composer.read_with(cx, |composer, cx| composer.inline_token_count_for_test(cx)),
        0
    );

    composer.update(cx, |composer, cx| {
        composer.set_thread_directory(
            Some(std::rc::Rc::new(
                crate::chat::thread_links::ThreadDirectory::new(
                    vec!["env-1".to_owned()],
                    [("thr-1", None, "Check for Stalled Orbit Tasks")],
                ),
            )),
            cx,
        );
        // Read it before the update ends: in tests gpui draws dirty windows when effects flush,
        // so the render takes the change as soon as this update returns.
        assert!(
            composer.token_context_dirty_for_test(),
            "a thread-list change marks the token context dirty"
        );
    });
    for _ in 0..3 {
        step(cx, window, |window, cx| window.render_frame(cx));
    }
    composer.read_with(cx, |composer, cx| {
        assert!(
            !composer.token_context_dirty_for_test(),
            "the render took the context change once and nothing marked it again"
        );
        assert_eq!(
            composer.inline_token_count_for_test(cx),
            0,
            "an edited draft keeps its plain link and its undo history"
        );
    });
    step(cx, window, |window, cx| window.press("cmd-z", cx));
    assert_eq!(
        composer.read_with(cx, |composer, cx| composer.draft_text_for_test(cx)),
        ""
    );
}
