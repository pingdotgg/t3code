//! Timeline tests: agent cards, changed files, the kitchen-sink render, artifacts and galleries.

use std::time::Duration;

use conn_client::{Credential, ServerConfig};
use conn_state::{ItemStatus, ThreadState, TimelineEntry};
use gpui_kit::test::{TestEventExt as _, TestQueryExt as _, TestWindowExt as _};
use gpui_kit::{AnyWindowHandle, AppContext as _, MouseButton, TestAppContext};
use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
use tokio::net::TcpListener;

use crate::live::RT;

use super::{
    center_by_label, click_row, kitchen_sink_shell, kitchen_sink_thread, labelled,
    linked_mini_shell, mount_app, mount_app_with_server, press,
};

#[gpui_kit::test]
fn agent_cards_use_local_and_linked_sender_titles(cx: &mut TestAppContext) {
    let (window, app) = mount_app(cx);
    for (sender, expected) in [
        (
            Some(conn_state::AgentMessageSender::LocalThread(
                "thread-working-bg".into(),
            )),
            "Unselected background working thread",
        ),
        (
            Some(conn_state::AgentMessageSender::LinkedTitle(
                " Linked sender ".into(),
            )),
            "Linked sender",
        ),
        (
            Some(conn_state::AgentMessageSender::LinkedTitle("Agent".into())),
            "Message",
        ),
        (
            Some(conn_state::AgentMessageSender::Linked {
                environment_id: "env-linked".into(),
                thread_id: "thread-linked".into(),
                title: "Linked thread".into(),
            }),
            "Linked thread",
        ),
        (None, "Message"),
    ] {
        let mut thread = kitchen_sink_thread();
        thread.entries.truncate(1);
        let TimelineEntry::User {
            created_by_agent,
            sender: source,
            ..
        } = &mut thread.entries[0]
        else {
            panic!("user fixture")
        };
        *created_by_agent = true;
        *source = sender;
        cx.update(|cx| {
            app.update(cx, |app, cx| {
                app.set_shell(kitchen_sink_shell(), cx);
                app.set_thread_for_test("thread-selected".into(), thread, cx);
            })
        });
        cx.update_window(window, |_, window, cx| {
            window.render_frame(cx);
            assert_eq!(
                window.find_by_label("Expand agent message").description(),
                Some(expected)
            );
        })
        .expect("agent message card");
    }
}

/// A loopback HTTP server that answers a thread outline for each of `live` and `404` for every
/// other thread. It refuses the WebSocket, so the connection never replaces the test's shell.
fn outline_server(live: &'static [&'static str]) -> url::Url {
    let addr = RT.block_on(async {
        let listener = match TcpListener::bind("127.0.0.1:0").await {
            Ok(listener) => listener,
            Err(err) => panic!("failed to bind loopback listener: {err}"),
        };
        let addr = match listener.local_addr() {
            Ok(addr) => addr,
            Err(err) => panic!("failed to read listener addr: {err}"),
        };
        tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                let mut buf = vec![0u8; 4096];
                let n = stream.read(&mut buf).await.unwrap_or(0);
                let request = String::from_utf8_lossy(&buf[..n]).into_owned();
                let outline_of = request
                    .strip_prefix("GET /api/orchestration/threads/")
                    .and_then(|rest| rest.split_once("/outline "))
                    .map(|(thread, _)| thread.to_owned());
                let response = match outline_of {
                    Some(thread) if live.contains(&thread.as_str()) => {
                        let body = r#"{"snapshotSequence":1,"markers":[]}"#;
                        format!(
                            "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                            body.len()
                        )
                    }
                    Some(_) => "HTTP/1.1 404 Not Found\r\ncontent-length: 0\r\nconnection: close\r\n\r\n"
                        .to_owned(),
                    None => "HTTP/1.1 503 Service Unavailable\r\ncontent-length: 0\r\nconnection: close\r\n\r\n"
                        .to_owned(),
                };
                let _ = stream.write_all(response.as_bytes()).await;
            }
        });
        addr
    });
    match url::Url::parse(&format!("http://{addr}")) {
        Ok(url) => url,
        Err(err) => panic!("invalid loopback URL: {err}"),
    }
}

/// Runs the app until `done` holds or five seconds pass, for answers from a loopback server.
fn wait_until(
    cx: &mut TestAppContext,
    window: AnyWindowHandle,
    done: impl Fn(&mut TestAppContext) -> bool,
) -> bool {
    for _ in 0..500 {
        cx.run_until_parked();
        let _ = cx.update_window(window, |_, window, cx| window.render_frame(cx));
        if done(cx) {
            return true;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    false
}

/// `Open thread` on an agent card opens the sender by its environment and thread: a linked
/// sender on that environment under its current title, and a local sender the shell leaves out
/// once its server confirms it. An unreachable environment keeps the title and has no action; a
/// deleted thread says so, keeps the open thread and leaves the card closed, by pointer and by
/// Enter.
#[gpui_kit::test]
fn agent_card_opens_the_sender_thread(cx: &mut TestAppContext) {
    let url = outline_server(&["thread-idle"]);
    let config = || ServerConfig {
        http_base_url: url.clone(),
        credential: Credential::Bearer("test-token".to_owned()),
    };
    let (window, app) = mount_app_with_server(
        cx,
        Some(crate::live::StartupServer {
            config: config(),
            label: None,
            orbit_server_id: None,
        }),
    );
    cx.executor().allow_parking();
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.set_shell(kitchen_sink_shell(), cx);
            app.connect_linked_for_test("mini", config(), cx);
            app.add_linked_shell_for_test(
                "mini",
                "mini",
                linked_mini_shell("/work/mini", "Mini diagnostics"),
                cx,
            );
        })
    });
    let mount = |cx: &mut TestAppContext, sender: conn_state::AgentMessageSender| {
        let mut thread = kitchen_sink_thread();
        thread.entries.truncate(1);
        let TimelineEntry::User {
            created_by_agent,
            sender: source,
            ..
        } = &mut thread.entries[0]
        else {
            panic!("user fixture")
        };
        *created_by_agent = true;
        *source = Some(sender);
        cx.update(|cx| {
            app.update(cx, |app, cx| {
                app.set_thread_for_test("thread-selected".into(), thread, cx);
                app.chat_for_test()
                    .update(cx, |chat, cx| chat.set_error(None, cx));
            })
        });
        let _ = cx.update_window(window, |_, window, cx| window.render_frame(cx));
    };
    let selected = |cx: &mut TestAppContext| {
        cx.read(|cx| app.read(cx).selected_thread_for_test().map(str::to_owned))
    };
    let error = |cx: &mut TestAppContext| {
        cx.read(|cx| app.read(cx).chat_for_test().read(cx).error_for_test())
    };
    let title = |cx: &mut TestAppContext| {
        cx.update_window(window, |_, window, _| {
            window
                .find_by_label("Expand agent message")
                .description()
                .map(str::to_owned)
        })
        .ok()
        .flatten()
    };
    let linked = |environment: &str, title: &str| conn_state::AgentMessageSender::Linked {
        environment_id: environment.into(),
        thread_id: "thread-mini".into(),
        title: title.into(),
    };

    // An environment this app cannot reach: the delivered title, and no action.
    mount(cx, linked("env-gone", "Delivered title"));
    assert_eq!(title(cx).as_deref(), Some("Delivered title"));
    assert!(!labelled(cx, window, "Open thread"));

    // A linked sender shows its current title and opens on its own environment.
    mount(cx, linked("mini", "Delivered title"));
    assert_eq!(title(cx).as_deref(), Some("Mini diagnostics"));
    click_row(cx, window, "Open thread", MouseButton::Left);
    assert_eq!(selected(cx).as_deref(), Some("thread-mini"));

    // A local sender the shell leaves out opens once its server has it.
    mount(
        cx,
        conn_state::AgentMessageSender::LocalThread("thread-idle".into()),
    );
    click_row(cx, window, "Open thread", MouseButton::Left);
    assert!(wait_until(cx, window, |cx| selected(cx).as_deref()
        == Some("thread-idle")));

    // A deleted sender says so, keeps the open thread, and leaves the card closed.
    mount(
        cx,
        conn_state::AgentMessageSender::LocalThread("thread-gone".into()),
    );
    click_row(cx, window, "Open thread", MouseButton::Left);
    assert!(wait_until(cx, window, |cx| error(cx).is_some()));
    assert_eq!(
        error(cx).as_deref(),
        Some("This thread is no longer available.")
    );
    assert_eq!(selected(cx).as_deref(), Some("thread-selected"));
    assert!(labelled(cx, window, "Expand agent message"));

    // Keyboard: Tab from the card reaches its own `Open thread` stop, and Enter there opens the
    // sender without toggling the card (a click on the card opened it).
    cx.update(|cx| {
        app.read(cx)
            .chat_for_test()
            .update(cx, |chat, cx| chat.set_error(None, cx));
    });
    click_row(cx, window, "Expand agent message", MouseButton::Left);
    assert!(labelled(cx, window, "Collapse agent message"));
    press(cx, window, "tab");
    press(cx, window, "enter");
    let _ = cx.update_window(window, |_, window, cx| {
        window.key_up("enter", cx);
        window.render_frame(cx);
    });
    assert!(wait_until(cx, window, |cx| error(cx).is_some()));
    assert!(labelled(cx, window, "Collapse agent message"));
    assert_eq!(selected(cx).as_deref(), Some("thread-selected"));
}

#[gpui_kit::test]
fn changed_files_bulk_action_tracks_individual_folders(cx: &mut TestAppContext) {
    let (window, app) = mount_app(cx);
    let mut thread = kitchen_sink_thread();
    thread
        .entries
        .retain(|entry| matches!(entry, TimelineEntry::Assistant { .. }));
    thread.entry_timings.insert(
        "dup-id".to_owned(),
        conn_state::EntryTiming {
            run_id: Some("run-1".to_owned()),
            ..Default::default()
        },
    );
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.set_shell(kitchen_sink_shell(), cx);
            app.set_thread_for_test("thread-selected".to_owned(), thread, cx);
        });
    });
    let click = |cx: &mut TestAppContext, name| click_row(cx, window, name, MouseButton::Left);
    let file = "crates/conn-app/src/chat/mod.rs";
    click(cx, "Expand all folders");
    assert!(labelled(cx, window, file));
    click(cx, "chat");
    assert!(!labelled(cx, window, file));
    click(cx, "Expand all folders");
    assert!(labelled(cx, window, file));
    click(cx, "Collapse all folders");
    assert!(!labelled(cx, window, file));

    click(cx, "crates/conn-app/src");
    click(cx, "chat");
    click(cx, "sidebar");
    click(cx, "Collapse all folders");
    assert!(!labelled(cx, window, file));
}

#[gpui_kit::test]
fn kitchen_sink_shell_renders_all_sidebar_and_timeline_states_without_panic(
    cx: &mut TestAppContext,
) {
    let (window, app) = mount_app(cx);
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.set_shell(kitchen_sink_shell(), cx);
            app.set_thread_for_test("thread-selected".to_owned(), kitchen_sink_thread(), cx);
        });
    });

    // Render in Dark Ocean and verify observed elements across sidebar, header, and composer.
    let dark_ok = match cx.update_window(window, |_, window, cx| {
        window.render_frame(cx);
        let labels: Vec<String> = window
            .elements()
            .into_iter()
            .filter_map(|e| e.label().map(str::to_owned))
            .collect();
        assert!(
            labels.iter().any(|l| l == "Selected kitchen-sink thread"),
            "expected selected thread card in observed elements; got {labels:?}"
        );
        assert!(
            labels
                .iter()
                .any(|l| l == "Unselected background working thread"),
            "expected unselected background working thread card in observed elements"
        );
        assert!(
            labels.iter().any(|l| l == "Toggle thread details panel"),
            "expected header thread details toggle in observed elements"
        );
        labels.len()
    }) {
        Ok(count) => count,
        Err(err) => panic!("failed to render dark-ocean frame: {err}"),
    };
    assert!(dark_ok > 0, "expected observed elements in dark-ocean");

    // Switch to T3 Code Light and re-render the full kitchen-sink shell.
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            let ok = app.set_theme("t3-code-light", cx);
            assert!(ok, "t3-code-light must be a built-in theme");
        });
    });
    let light_count = match cx.update_window(window, |_, window, cx| {
        window.render_frame(cx);
        window.elements().len()
    }) {
        Ok(count) => count,
        Err(err) => panic!("failed to render t3-code-light frame: {err}"),
    };
    assert!(
        light_count > 0,
        "expected observed elements after light theme switch"
    );
}

#[gpui_kit::test]
fn artifact_template_message_copy_writes_the_rendered_label(cx: &mut TestAppContext) {
    let (window, app) = mount_app(cx);
    let mut thread = ThreadState::new("thread-selected".to_owned());
    thread.entries.push(TimelineEntry::Assistant {
        id: "template-message".to_owned(),
        markdown: r#"Before

::artifact-template{artifact_kind="document" display_name="Q&amp;A notes" skill_directory="/skills/artifact-template-report" skill_name="artifact-template-report"}

After"#.to_owned(),
        streaming: false,
        created_at: None,
        run_id: None,
        status: ItemStatus::Completed,
    });
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.set_shell(kitchen_sink_shell(), cx);
            app.set_thread_for_test("thread-selected".to_owned(), thread, cx);
        });
    });
    cx.update_window(window, |_, window, cx| {
        let button = center_by_label(window, cx, "Copy message");
        window.pointer_move(button, None, cx);
        window.render_frame(cx);
        window.pointer_down(button, MouseButton::Left, cx);
        window.pointer_up(button, MouseButton::Left, cx);
    })
    .unwrap();
    let copied = cx.read(|cx| cx.read_from_clipboard().and_then(|item| item.text()));
    assert_eq!(
        copied.as_deref(),
        Some("Before\n\nQ&A notes (Document template)\n\nAfter")
    );
}

#[gpui_kit::test]
fn a_virtualized_sent_gallery_ends_three_pixels_above_the_bubble_edge(cx: &mut TestAppContext) {
    let (window, app) = mount_app(cx);
    let mut thread = kitchen_sink_thread();
    thread.entries.truncate(1);
    let TimelineEntry::User { attachments, .. } = &mut thread.entries[0] else {
        panic!("expected the first user message");
    };
    for index in 0..5 {
        attachments.push(conn_contract::ChatAttachment::Image(
            conn_contract::ChatImageAttachment {
                r#type: conn_contract::lit::Image,
                id: format!("image-{index}"),
                name: format!("image-{index}.png"),
                mime_type: "image/png".into(),
                size_bytes: 100,
                source: None,
            },
        ));
    }
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.set_shell(kitchen_sink_shell(), cx);
            app.set_thread_for_test("thread-selected".to_owned(), thread, cx);
        })
    });
    // First layout measures the lane. The next lays out the tiles using that width.
    cx.update_window(window, |_, window, cx| {
        window.render_frame(cx);
        window.render_frame(cx);
        let bubble = window.find_by_label("User message").bounds();
        let first = window.find_by_label("Attachment image-0.png").bounds();
        let last = window.find_by_label("Attachment image-4.png").bounds();
        assert!((f32::from(bubble.bottom() - last.bottom()) - 3.0).abs() <= 0.6);
        assert!((f32::from(last.top() - first.bottom()) - 3.0).abs() <= 0.6);
        assert_eq!(first.left(), last.left());
    })
    .expect("mounted gallery window");
}
