//! Agent panel tests: database queries, project-less threads, screenshots, AX labels, file links and lazy panels.

use std::time::Duration;

use conn_state::{ShellState, TimelineEntry};
use gpui_kit::test::{TestQueryExt as _, TestWindowExt as _};
use gpui_kit::{AppContext as _, TestAppContext};
use serde_json::json;

use crate::app::ConnApp;

use super::{
    ThreadSeedSpec, fixture_server_config, headless_shot_context, kitchen_sink_shell,
    kitchen_sink_thread, linked_mini_shell, make_thread_shell, mount_two_thread_app,
    mount_with_agent_node, orbit_filed_thread, panel_request, render_frames, spawn_scratch_server,
    two_project_shell, wait_for_tag,
};

/// A database the test never reaches: a SQLite file that does not exist.
#[cfg(feature = "panel-database")]
fn unreachable_database() -> conn_database::api::PanelConnection {
    let mut connection = conn_database::api::new_connection(None);
    connection.name = "test".to_owned();
    connection.connection.driver = conn_database::DatabaseDriver::Sqlite;
    connection.connection.database = "/nonexistent/conn-thread-panel-test.sqlite".to_owned();
    connection
}

/// An agent's query for a thread the user is not looking at waits in that thread's Database
/// editor (`openDatabaseQuery`). It lands only once that thread shows, its project's
/// connections have loaded and one is chosen; an older Vault load answering late does not
/// count. Running it needs the panel on screen, so the agent hears where the query is.
#[cfg(feature = "panel-database")]
#[gpui_kit::test]
fn a_background_database_query_waits_for_its_thread_and_connections(cx: &mut TestAppContext) {
    let (window, app) = mount_two_thread_app(cx);
    cx.update(|cx| app.update(cx, |app, cx| app.select_thread("thread-selected", cx)));
    render_frames(cx, window);
    let ask = |run: bool| {
        panel_request(json!({
            "requestId": "req-sql",
            "threadId": "thread-other",
            "panel": "database",
            "sql": "select 2",
            "run": run,
            "focusWindow": true,
        }))
    };
    let shown = cx
        .update_window(window, |_, window, cx| {
            app.update(cx, |app, cx| {
                app.prepare_background_panel_for_test(&ask(false), window, cx)
            })
        })
        .expect("window");
    assert_eq!(shown, None);
    let ran = cx
        .update_window(window, |_, window, cx| {
            app.update(cx, |app, cx| {
                app.prepare_background_panel_for_test(&ask(true), window, cx)
            })
        })
        .expect("window");
    assert_eq!(
        ran.as_deref(),
        Some("not on thread The query is in its Database panel.")
    );
    let database = cx.update(|cx| {
        app.read(cx)
            .right_panel_for_test()
            .read(cx)
            .database_for_test()
            .expect("database panel mounted by background sql")
    });
    let other = cx.update(|cx| app.read(cx).panel_owner_for_test("thread-other"));
    cx.update(|cx| {
        let app = app.read(cx);
        assert_eq!(
            app.layout().selected_thread_id.as_deref(),
            Some("thread-selected"),
            "an agent never switches threads"
        );
        assert!(app.right_panel_tabs().tabs().is_empty());
        assert_eq!(
            database.read(cx).pending_sql_for_test(&other).as_deref(),
            Some("select 2")
        );
    });

    // Two Vault loads overlap, as a Refresh while the first still runs.
    let (first, second) = cx.update(|cx| {
        database.update(cx, |db, _| {
            (
                db.begin_vault_load_for_test(),
                db.begin_vault_load_for_test(),
            )
        })
    });
    cx.update(|cx| app.update(cx, |app, cx| app.select_thread("thread-other", cx)));
    render_frames(cx, window);
    cx.update(|cx| {
        let app = app.read(cx);
        assert!(app.layout().right_panel_open);
        assert_eq!(
            app.right_panel_tabs().active(),
            Some(&conn_state::PanelSurface::Kind(
                conn_state::RightPanelTab::Database
            ))
        );
    });
    let waiting =
        |cx: &mut TestAppContext| cx.update(|cx| database.read(cx).pending_sql_for_test(&other));
    assert!(waiting(cx).is_some(), "the connections are still loading");
    cx.update(|cx| {
        database.update(cx, |db, cx| {
            db.finish_vault_load_for_test(first, vec![unreachable_database()], cx)
        })
    });
    assert!(
        waiting(cx).is_some(),
        "the older load's answer does not count"
    );
    cx.update(|cx| {
        database.update(cx, |db, cx| {
            db.finish_vault_load_for_test(second, vec![unreachable_database()], cx)
        })
    });
    assert!(
        waiting(cx).is_some(),
        "the panel never opens a database nobody chose, so the query keeps waiting"
    );
    cx.update(|cx| database.update(cx, |db, cx| db.choose_first_connection_for_test(cx)));
    assert_eq!(waiting(cx), None);
    assert_eq!(
        cx.update(|cx| database.read(cx).sql_for_test()).as_deref(),
        Some("select 2"),
        "the query is in the chosen connection's editor"
    );
}

/// A thread without a project (General) has no Files: the `+` menu and the tab strip leave it
/// out and a request to open it opens Tasks instead. MCP, API and Database work in every thread
/// (Nick, 2026-11-30). A single file (a chat link) still opens, as in Conn's web app.
#[gpui_kit::test]
fn a_thread_without_a_project_offers_no_files_and_opens_tasks_instead(cx: &mut TestAppContext) {
    use conn_state::{PanelSurface, RightPanelTab};
    let tasks = PanelSurface::Kind(RightPanelTab::Tasks);
    let (window, app) = mount_two_thread_app(cx);
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.set_scratch_project_for_test(Some("proj-other"));
            app.learn_primary_environment_for_test("env-a", cx);
            app.select_thread("thread-selected", cx);
        })
    });
    render_frames(cx, window);
    let project_gated = [RightPanelTab::Files];
    let everywhere = [
        #[cfg(feature = "panel-mcp")]
        RightPanelTab::Mcp,
        #[cfg(feature = "panel-api")]
        RightPanelTab::Api,
    ];
    cx.update(|cx| {
        let (offered, _) = app.read(cx).offered_and_visible_tabs_for_test();
        for tab in &project_gated {
            assert!(offered.contains(tab), "a project thread offers {tab:?}");
        }
    });

    cx.update(|cx| app.update(cx, |app, cx| app.select_thread("thread-other", cx)));
    render_frames(cx, window);
    cx.update(|cx| {
        let (offered, _) = app.read(cx).offered_and_visible_tabs_for_test();
        for tab in &project_gated {
            assert!(!offered.contains(tab), "General does not offer {tab:?}");
        }
        for tab in &everywhere {
            assert!(offered.contains(tab), "General offers {tab:?}");
        }
        #[cfg(feature = "panel-database")]
        assert!(offered.contains(&RightPanelTab::Database));
        assert!(offered.contains(&RightPanelTab::Tasks));
    });
    // Every way in to Files: the menu and its keys, and the palette and agent requests (select).
    for open in 0..2 {
        cx.update(|cx| {
            app.update(cx, |app, cx| match open {
                0 => app.add_right_panel_tab(RightPanelTab::Files, cx),
                _ => app.select_right_panel_tab(RightPanelTab::Files, cx),
            })
        });
        render_frames(cx, window);
        cx.update(|cx| {
            let app = app.read(cx);
            assert_eq!(app.right_panel_tabs().active(), Some(&tasks), "way {open}");
            assert_eq!(app.layout().right_panel_tab, RightPanelTab::Tasks);
            assert!(app.layout().right_panel_open);
            let (_, visible) = app.offered_and_visible_tabs_for_test();
            assert_eq!(visible, std::slice::from_ref(&tasks));
        });
    }
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.add_right_panel_tab(RightPanelTab::Database, cx)
        })
    });
    cx.update(|cx| {
        let app = app.read(cx);
        assert_eq!(
            app.right_panel_tabs().active(),
            Some(&PanelSurface::Kind(RightPanelTab::Database))
        );
    });
    let file = PanelSurface::File("a.rs".into());
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.select_right_panel_surface(file.clone(), cx)
        })
    });
    render_frames(cx, window);
    cx.update(|cx| assert_eq!(app.read(cx).right_panel_tabs().active(), Some(&file)));
}

/// An agent's `files_reveal` and `files_selection` on a thread without a project get an error at
/// once. Files is swapped for Tasks there, so no Files view would ever answer, and the agent
/// would wait out the server's 15 s. A thread with a project is answered as before.
#[gpui_kit::test]
fn files_tools_on_a_thread_without_a_project_fail_at_once(cx: &mut TestAppContext) {
    use conn_contract::source::{FilesAction, SourceLines};
    let (window, app) = mount_two_thread_app(cx);
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.set_scratch_project_for_test(Some("proj-other"));
            app.learn_primary_environment_for_test("env-a", cx);
        })
    });
    let reveal = || FilesAction::Reveal {
        path: "src/lib.rs".to_owned(),
        lines: SourceLines {
            start_line: 1,
            end_line: 2,
        },
        excerpt: "fn main() {}".to_owned(),
    };
    let ask = |cx: &mut TestAppContext, thread: &str, action: FilesAction| {
        let request = panel_request(json!({
            "requestId": "req-files",
            "threadId": thread,
            "panel": "files",
            "focusWindow": false,
        }));
        cx.update(|cx| {
            app.update(cx, |app, cx| {
                app.dispatch_files_action_for_test(request, Some(action), None, cx)
            })
        })
    };
    // The no-project thread is on screen: the case that used to hang.
    cx.update(|cx| app.update(cx, |app, cx| app.select_thread("thread-other", cx)));
    render_frames(cx, window);
    for action in [reveal(), FilesAction::Selection] {
        let mut answer = ask(cx, "thread-other", action);
        render_frames(cx, window);
        cx.run_until_parked();
        let response = answer
            .try_recv()
            .expect("answered without waiting on a Files view");
        assert!(!response.panel.ok);
        assert_eq!(
            response.panel.error.as_deref(),
            Some("Files isn't available on threads without a project.")
        );
        assert!(response.selection.is_none());
    }
    // Not on screen: the same error, not "the active thread changed".
    cx.update(|cx| app.update(cx, |app, cx| app.select_thread("thread-selected", cx)));
    render_frames(cx, window);
    let mut answer = ask(cx, "thread-other", reveal());
    cx.run_until_parked();
    let response = answer.try_recv().expect("answered at once");
    assert_eq!(
        response.panel.error.as_deref(),
        Some("Files isn't available on threads without a project.")
    );
    // A thread with a project still reads its selection.
    let mut answer = ask(cx, "thread-selected", FilesAction::Selection);
    render_frames(cx, window);
    cx.run_until_parked();
    let response = answer.try_recv().expect("answered");
    assert!(response.panel.ok, "{:?}", response.panel.error);
    assert!(response.selection.is_none());
}

/// Tabs a thread's project made available stay open when the thread has none, hidden, and the
/// panel shows Tasks, so they are back if the thread gets a project again.
#[gpui_kit::test]
fn project_tabs_hide_without_a_project_and_come_back_with_one(cx: &mut TestAppContext) {
    use conn_state::{PanelSurface, RightPanelTab};
    let files = PanelSurface::Kind(RightPanelTab::Files);
    let (window, app) = mount_two_thread_app(cx);
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.learn_primary_environment_for_test("env-a", cx);
            app.select_thread("thread-selected", cx);
            app.add_right_panel_tab(RightPanelTab::Files, cx);
            app.add_right_panel_tab(RightPanelTab::Database, cx);
            app.select_right_panel_tab(RightPanelTab::Files, cx);
        })
    });
    render_frames(cx, window);
    cx.update(|cx| {
        app.update(cx, |app, _| {
            app.set_scratch_project_for_test(Some("proj-parity"))
        })
    });
    cx.update(|cx| app.update(cx, |app, cx| app.select_thread("thread-selected", cx)));
    render_frames(cx, window);
    cx.update(|cx| {
        let app = app.read(cx);
        let (_, visible) = app.offered_and_visible_tabs_for_test();
        assert!(!visible.contains(&files));
        assert!(app.right_panel_tabs().tabs().contains(&files));
        assert_eq!(
            app.right_panel_tabs().active(),
            Some(&PanelSurface::Kind(RightPanelTab::Tasks))
        );
    });
    cx.update(|cx| app.update(cx, |app, _| app.set_scratch_project_for_test(None)));
    cx.update(|cx| app.update(cx, |app, cx| app.select_thread("thread-selected", cx)));
    cx.update(|cx| {
        let (_, visible) = app.read(cx).offered_and_visible_tabs_for_test();
        assert!(visible.contains(&files));
    });
}

/// Renders the right panel's header and `+` menu offscreen for a thread with a project and one
/// without, in Dark Ocean and Light. It opens no window on screen and takes no focus.
///
/// `CONN_FILES_SHOTS_DIR=<dir> cargo test -p conn-app render_no_project_panel_screenshots -- --ignored`
#[cfg(target_os = "macos")]
#[test]
#[ignore = "writes PNGs; set CONN_FILES_SHOTS_DIR"]
fn render_no_project_panel_screenshots() {
    use conn_state::RightPanelTab;
    use gpui_kit::test::TestWindowExt as _;
    use gpui_kit::{AppContext as _, Bounds, Point, WindowBounds, WindowOptions, px, size};
    let Some(dir) = std::env::var_os("CONN_FILES_SHOTS_DIR") else {
        return;
    };
    let dir = std::path::Path::new(&dir);
    std::fs::create_dir_all(dir).expect("an output folder");
    let mut ctx = headless_shot_context();
    for (theme_id, theme_label) in [("dark-ocean", "dark"), ("t3-code-light", "light")] {
        for (thread, scratch, label) in [
            ("thread-selected", None, "project"),
            ("thread-other", Some("proj-other"), "no-project"),
        ] {
            let theme = conn_theme::theme_by_id(theme_id).expect("a built-in theme");
            let tokens = conn_theme::Tokens::derive(&theme);
            let (window, app) = ctx.update(|cx| {
                gpui_kit::init(cx);
                crate::fonts::register(cx);
                crate::theme::apply_kit_theme(&tokens, cx);
                crate::app::register_keybindings(cx);
                gpui_kit::open_window(
                    WindowOptions {
                        window_bounds: Some(WindowBounds::Windowed(Bounds::new(
                            Point::default(),
                            size(px(1100.0), px(420.0)),
                        ))),
                        focus: false,
                        show: false,
                        ..Default::default()
                    },
                    cx,
                    |window, cx| {
                        let tokens = tokens.clone();
                        cx.new(|cx| ConnApp::new(theme.id, tokens, None, window, cx))
                    },
                )
                .expect("a window")
            });
            ctx.update(|cx| {
                app.update(cx, |app, cx| {
                    let mut shell = two_project_shell();
                    shell.threads.push(make_thread_shell(ThreadSeedSpec {
                        id: "thread-other",
                        project_id: "proj-other",
                        title: "General question",
                        status: "completed",
                        activity_run_status: None,
                        pinned_at: None,
                        settled_at: None,
                        pending_kind: None,
                    }));
                    shell.synchronized = true;
                    app.set_shell(shell, cx);
                    app.set_scratch_project_for_test(scratch);
                    app.learn_primary_environment_for_test("env-a", cx);
                    app.select_thread(thread, cx);
                    // A project thread has Files open next to Database and Tasks.
                    for tab in [
                        RightPanelTab::Files,
                        RightPanelTab::Database,
                        RightPanelTab::Tasks,
                    ] {
                        app.add_right_panel_tab(tab, cx);
                    }
                    app.open_right_panel_add_menu_for_test(cx);
                });
            });
            for _ in 0..4 {
                ctx.update_window(window, |_, w, c| w.render_frame(c))
                    .expect("a frame");
                ctx.run_until_parked();
            }
            let image = ctx.capture_screenshot(window).expect("a screenshot");
            image
                .save(dir.join(format!("menu-{label}-{theme_label}.png")))
                .expect("a saved PNG");
        }
    }
}

/// Renders the hover card of an Orbit-filed thread offscreen, in Dark Ocean and Light. It opens
/// no window on screen and takes no focus.
///
/// `CONN_HOVERCARD_SHOTS_DIR=<dir> cargo test -p conn-app render_hover_card_orbit_project_screenshots -- --ignored`
#[cfg(target_os = "macos")]
#[test]
#[ignore = "writes PNGs; set CONN_HOVERCARD_SHOTS_DIR"]
fn render_hover_card_orbit_project_screenshots() {
    use gpui_kit::test::TestWindowExt as _;
    use gpui_kit::{AppContext as _, Bounds, Point, WindowBounds, WindowOptions, px, size};
    let Some(dir) = std::env::var_os("CONN_HOVERCARD_SHOTS_DIR") else {
        return;
    };
    let dir = std::path::Path::new(&dir);
    std::fs::create_dir_all(dir).expect("an output folder");
    let mut ctx = headless_shot_context();
    for (theme_id, theme_label) in [("dark-ocean", "dark"), ("t3-code-light", "light")] {
        let theme = conn_theme::theme_by_id(theme_id).expect("a built-in theme");
        let tokens = conn_theme::Tokens::derive(&theme);
        let (window, app) = ctx.update(|cx| {
            gpui_kit::init(cx);
            crate::fonts::register(cx);
            crate::theme::apply_kit_theme(&tokens, cx);
            crate::app::register_keybindings(cx);
            gpui_kit::open_window(
                WindowOptions {
                    window_bounds: Some(WindowBounds::Windowed(Bounds::new(
                        Point::default(),
                        size(px(900.0), px(380.0)),
                    ))),
                    focus: false,
                    show: false,
                    ..Default::default()
                },
                cx,
                |window, cx| {
                    let tokens = tokens.clone();
                    cx.new(|cx| ConnApp::new(theme.id, tokens, None, window, cx))
                },
            )
            .expect("a window")
        });
        ctx.update(|cx| {
            app.update(cx, |app, cx| {
                let parity = two_project_shell();
                let mut shell = ShellState::from_parts(
                    parity.projects,
                    vec![orbit_filed_thread()],
                    Vec::new(),
                    Some(1),
                );
                shell.synchronized = true;
                app.set_shell(shell, cx);
                app.set_server_config_for_test(fixture_server_config(), cx);
                app.learn_primary_environment_for_test("env-a", cx);
                app.open_thread_hover_for_test("thread-orbit-filed", cx);
            });
        });
        for _ in 0..5 {
            ctx.update_window(window, |_, w, c| w.render_frame(c))
                .expect("a frame");
            ctx.run_until_parked();
        }
        let image = ctx.capture_screenshot(window).expect("a screenshot");
        image
            .save(dir.join(format!("hover-card-orbit-{theme_label}.png")))
            .expect("a saved PNG");
    }
}

/// Renders the pending secret request card offscreen with Save disabled (empty field) and enabled
/// (a value typed), in Dark Ocean and Light. In each shot the disabled Save keeps a visible,
/// non-transparent primary-tinted fill that differs from both the card and the enabled fill. It
/// opens no window on screen and takes no focus.
///
/// `CONN_DISABLED_PRIMARY_SHOTS_DIR=<dir> cargo test -p conn-app render_disabled_primary_secret_card_screenshots -- --ignored`
#[cfg(target_os = "macos")]
#[test]
#[ignore = "writes PNGs; set CONN_DISABLED_PRIMARY_SHOTS_DIR"]
fn render_disabled_primary_secret_card_screenshots() {
    use gpui_kit::test::TestWindowExt as _;
    use gpui_kit::{AppContext as _, Bounds, Point, WindowBounds, WindowOptions, px, size};
    let Some(dir) = std::env::var_os("CONN_DISABLED_PRIMARY_SHOTS_DIR") else {
        return;
    };
    let dir = std::path::Path::new(&dir);
    std::fs::create_dir_all(dir).expect("an output folder");
    let mut ctx = headless_shot_context();
    for (theme_id, theme_label) in [("dark-ocean", "dark"), ("t3-code-light", "light")] {
        let mut save_pixels = Vec::new();
        for (typed, state_label) in [("", "disabled"), ("sk-live-1234", "enabled")] {
            let theme = conn_theme::theme_by_id(theme_id).expect("a built-in theme");
            let tokens = conn_theme::Tokens::derive(&theme);
            let (window, app) = ctx.update(|cx| {
                gpui_kit::init(cx);
                crate::fonts::register(cx);
                crate::theme::apply_kit_theme(&tokens, cx);
                crate::app::register_keybindings(cx);
                gpui_kit::open_window(
                    WindowOptions {
                        window_bounds: Some(WindowBounds::Windowed(Bounds::new(
                            Point::default(),
                            size(px(900.0), px(640.0)),
                        ))),
                        focus: false,
                        show: false,
                        ..Default::default()
                    },
                    cx,
                    |window, cx| {
                        let tokens = tokens.clone();
                        cx.new(|cx| ConnApp::new(theme.id, tokens, None, window, cx))
                    },
                )
                .expect("a window")
            });
            let chat = ctx.update(|cx| app.read(cx).chat_for_test());
            let mut thread = kitchen_sink_thread();
            thread
                .entries
                .retain(|entry| !matches!(entry, TimelineEntry::UserInputRequest { .. }));
            for entry in &mut thread.entries {
                if let TimelineEntry::SecretRequest { url, .. } = entry {
                    *url = Some("https://example.com/sign-in".to_owned());
                }
            }
            ctx.update(|cx| {
                app.update(cx, |app, cx| {
                    app.set_shell(kitchen_sink_shell(), cx);
                    app.set_thread_for_test("thread-selected".to_owned(), thread, cx);
                });
            });
            for _ in 0..3 {
                ctx.update_window(window, |_, w, c| w.render_frame(c))
                    .expect("a frame");
                ctx.run_until_parked();
            }
            if !typed.is_empty() {
                ctx.update_window(window, |_, w, c| {
                    chat.update(c, |chat, cx| {
                        chat.set_secret_input_for_test("secret-1", typed, w, cx);
                    });
                })
                .expect("typed");
                for _ in 0..3 {
                    ctx.update_window(window, |_, w, c| w.render_frame(c))
                        .expect("a frame");
                    ctx.run_until_parked();
                }
            }
            let (save, gap, scale) = ctx
                .update_window(window, |_, w, _| {
                    let save = w.find_by_label("Save").bounds();
                    let decline = w.find_by_label("Decline").bounds();
                    (save, decline.right(), w.scale_factor())
                })
                .expect("bounds");
            let image = ctx.capture_screenshot(window).expect("a screenshot");
            let at = |x: f32, y: f32| *image.get_pixel((x * scale) as u32, (y * scale) as u32);
            let y = f32::from(save.center().y);
            // Inside the pill's left end, and in the card between Decline and Save.
            let in_save = at(f32::from(save.left()) + 8.0, y);
            let between = at((f32::from(gap) + f32::from(save.left())) / 2.0, y);
            assert_ne!(
                in_save, between,
                "{theme_label} {state_label}: Save has a fill of its own"
            );
            save_pixels.push(in_save);
            image
                .save(dir.join(format!("secret-card-{state_label}-{theme_label}.png")))
                .expect("a saved PNG");
        }
        assert_ne!(
            save_pixels[0], save_pixels[1],
            "{theme_label}: disabled Save is muted against the enabled one"
        );
    }
}

/// Each thread keeps its own right panel: tabs, open state, maximize, terminal drawer and
/// width. They survive switching threads, and a restart through the saved file.
#[gpui_kit::test]
fn each_thread_keeps_its_whole_right_panel_across_switches_and_restarts(cx: &mut TestAppContext) {
    let dir = std::env::temp_dir().join(format!(
        "conn-thread-panels-{}",
        crate::commands::new_thread_id()
    ));
    let path = dir.join("thread-panels.json");
    let (window, app) = mount_two_thread_app(cx);
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.set_thread_panels_path_for_test(path.clone(), cx);
            app.learn_primary_environment_for_test("env-a", cx);
            app.select_thread("thread-selected", cx);
            app.add_right_panel_tab(conn_state::RightPanelTab::Diff, cx);
            app.toggle_right_panel_maximized(cx);
            app.set_drawer_and_width_for_test(true, 820.0);
        })
    });
    render_frames(cx, window);
    cx.update(|cx| app.update(cx, |app, cx| app.select_thread("thread-other", cx)));
    render_frames(cx, window);
    cx.update(|cx| {
        let app = app.read(cx);
        assert!(!app.layout().right_panel_open && app.right_panel_tabs().tabs().is_empty());
        assert_eq!(
            app.right_panel_state_for_test(),
            (false, false, 820.0),
            "a thread never shown takes the width it finds"
        );
    });
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.add_right_panel_tab(conn_state::RightPanelTab::Files, cx);
            app.set_drawer_and_width_for_test(false, 640.0);
            app.select_thread("thread-selected", cx);
        })
    });
    let diff = conn_state::PanelSurface::Kind(conn_state::RightPanelTab::Diff);
    cx.update(|cx| {
        let app = app.read(cx);
        assert!(app.layout().right_panel_open);
        assert_eq!(app.right_panel_tabs().active(), Some(&diff));
        assert_eq!(app.right_panel_state_for_test(), (true, true, 820.0));
    });
    cx.update(|cx| app.update(cx, |app, cx| app.save_thread_panels_for_test(cx)));
    cx.run_until_parked();
    assert!(path.exists());

    // A restart: a new window reads the file.
    let (_, restarted) = mount_two_thread_app(cx);
    cx.update(|cx| {
        restarted.update(cx, |app, cx| {
            app.set_thread_panels_path_for_test(path.clone(), cx);
            app.learn_primary_environment_for_test("env-a", cx);
            app.select_thread("thread-other", cx);
        })
    });
    cx.update(|cx| {
        let app = restarted.read(cx);
        assert!(app.layout().right_panel_open);
        assert_eq!(
            app.right_panel_tabs().tabs(),
            [conn_state::PanelSurface::Kind(
                conn_state::RightPanelTab::Files
            )]
        );
        assert_eq!(app.right_panel_state_for_test(), (false, false, 640.0));
    });
    cx.update(|cx| restarted.update(cx, |app, cx| app.select_thread("thread-selected", cx)));
    cx.update(|cx| {
        let app = restarted.read(cx);
        assert_eq!(app.right_panel_tabs().active(), Some(&diff));
        assert_eq!(app.right_panel_state_for_test(), (true, true, 820.0));
    });
    let _ = std::fs::remove_dir_all(dir);
}

/// A Markdown link to a file opens it in the right panel on any thread, as in Conn's web app.
/// A General thread (no project of its own) shows the file too, not Tasks, and a link to a
/// workspace folder opens the Files tree.
#[gpui_kit::test]
fn a_file_link_opens_the_file_on_a_thread_without_a_project(cx: &mut TestAppContext) {
    use conn_contract::source::{SourceLines, SourceLocation};
    let (window, app) = mount_two_thread_app(cx);
    let file = "/Users/me/scratch/review-astra.md";
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.set_scratch_project_for_test(Some("proj-other"));
            app.select_thread("thread-other", cx);
            app.show_source_location(
                &SourceLocation {
                    path: file.to_owned(),
                    lines: Some(SourceLines {
                        start_line: 42,
                        end_line: 42,
                    }),
                },
                cx,
            );
        })
    });
    render_frames(cx, window);
    cx.update(|cx| {
        assert_eq!(
            app.read(cx).right_panel_tabs().active(),
            Some(&conn_state::PanelSurface::File(file.to_owned()))
        );
    });

    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.select_thread("thread-selected", cx);
            app.show_source_location(
                &SourceLocation {
                    path: "src/".to_owned(),
                    lines: None,
                },
                cx,
            );
        })
    });
    render_frames(cx, window);
    cx.update(|cx| {
        assert_eq!(
            app.read(cx).right_panel_tabs().active(),
            Some(&conn_state::PanelSurface::Kind(
                conn_state::RightPanelTab::Files
            ))
        );
    });
}

/// A file link in a linked thread opens on that thread's own machine: the Files panel reads it
/// over the linked connection, never over this Mac's server. The file is missing there, so the
/// preview says so in place of any system dialog.
#[gpui_kit::test]
async fn a_file_link_in_a_linked_thread_reads_on_its_own_environment(cx: &mut TestAppContext) {
    use conn_contract::source::SourceLocation;
    cx.executor().allow_parking();
    let (primary_url, primary_tags, _primary_launch) = spawn_scratch_server("nick-scratch");
    let (agent_url, agent_tags, _agent_launch) = spawn_scratch_server("agent-scratch");
    let (window, app) = mount_with_agent_node(cx, primary_url, &primary_tags, agent_url);
    wait_for_tag(&agent_tags, "subscribeServerConfig");
    for _ in 0..200 {
        cx.run_until_parked();
        if cx.read(|cx| app.read(cx).linked_connected_for_test("agent")) {
            break;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.add_linked_shell_for_test(
                "agent",
                "agent",
                linked_mini_shell("/work/mini", "Mini diagnostics"),
                cx,
            );
        })
    });
    render_frames(cx, window);
    let linked_thread = cx.update(|cx| {
        app.read(cx)
            .shell()
            .threads
            .iter()
            .find(|t| t.title == "Mini diagnostics")
            .map(|t| t.id.clone())
            .expect("the linked thread is listed")
    });
    cx.update(|cx| app.update(cx, |app, cx| app.select_thread(&linked_thread, cx)));
    render_frames(cx, window);
    while primary_tags.try_recv().is_ok() {}

    let file = "/work/notes/plan.md";
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.show_source_location(
                &SourceLocation {
                    path: file.to_owned(),
                    lines: None,
                },
                cx,
            );
        })
    });
    let mut read_on_agent = false;
    let mut error = None;
    for _ in 0..300 {
        cx.run_until_parked();
        let _ = cx.update_window(window, |_, w, cx| w.render_frame(cx));
        read_on_agent |= agent_tags.try_iter().any(|tag| tag == "projects.readFile");
        error = cx.read(|cx| {
            app.read(cx)
                .right_panel_for_test()
                .read(cx)
                .files_for_test()
                .read(cx)
                .preview_error_for_test()
        });
        if read_on_agent && error.is_some() {
            break;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    assert!(read_on_agent, "the linked machine reads the file");
    assert!(
        primary_tags
            .try_iter()
            .all(|tag| tag != "projects.readFile"),
        "this Mac's server never reads it"
    );
    assert_eq!(
        error,
        Some((file.to_owned(), "This file does not exist.".to_owned()))
    );
}

/// A chat file link opens where its thread's own server finds the file: at the path as written,
/// else by a search of the thread's folder for its file name. A name found nowhere leaves the
/// Files panel as it was and says so in the composer's banner.
#[gpui_kit::test]
async fn a_chat_file_link_opens_where_its_server_finds_the_file(cx: &mut TestAppContext) {
    use conn_contract::source::{SourceLines, SourceLocation};
    use conn_state::PanelSurface;
    cx.executor().allow_parking();
    let (primary_url, primary_tags, _primary_launch) = spawn_scratch_server("nick-scratch");
    let (agent_url, agent_tags, _agent_launch) = spawn_scratch_server("agent-scratch");
    let (window, app) = mount_with_agent_node(cx, primary_url, &primary_tags, agent_url);
    wait_for_tag(&agent_tags, "subscribeServerConfig");
    for _ in 0..200 {
        cx.run_until_parked();
        if cx.read(|cx| app.read(cx).linked_connected_for_test("agent")) {
            break;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.add_linked_shell_for_test(
                "agent",
                "agent",
                linked_mini_shell("/work/mini", "Mini diagnostics"),
                cx,
            );
        })
    });
    render_frames(cx, window);
    let linked_thread = cx.update(|cx| {
        app.read(cx)
            .shell()
            .threads
            .iter()
            .find(|t| t.title == "Mini diagnostics")
            .map(|t| t.id.clone())
            .expect("the linked thread is listed")
    });
    cx.update(|cx| app.update(cx, |app, cx| app.select_thread(&linked_thread, cx)));
    render_frames(cx, window);
    while primary_tags.try_recv().is_ok() {}

    let chat = cx.read(|cx| app.read(cx).chat_for_test());
    let line = Some(SourceLines {
        start_line: 7,
        end_line: 7,
    });
    let mut click = |path: &str, relative: bool, until: &dyn Fn(&mut TestAppContext) -> bool| {
        cx.update(|cx| {
            app.update(cx, |app, cx| {
                app.open_chat_file(
                    crate::chat::markdown::FileLink {
                        location: SourceLocation {
                            path: path.to_owned(),
                            lines: line,
                        },
                        relative,
                    },
                    cx,
                );
            })
        });
        for _ in 0..300 {
            cx.run_until_parked();
            let _ = cx.update_window(window, |_, w, cx| w.render_frame(cx));
            if until(cx) {
                return true;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        false
    };
    let shows = |path: &'static str| {
        let app = app.clone();
        move |cx: &mut TestAppContext| {
            cx.read(|cx| {
                app.read(cx).right_panel_tabs().active()
                    == Some(&PanelSurface::File(path.to_owned()))
            })
        }
    };
    assert!(
        click("present.md", true, &shows("present.md")),
        "a file at the written path opens as written"
    );
    assert!(
        click("routing.md", true, &shows("docs/routing.md")),
        "a name found only by a search opens the shortest match"
    );
    let noted = |name: &'static str| {
        let chat = chat.clone();
        move |cx: &mut TestAppContext| {
            cx.read(|cx| chat.read(cx).error_for_test()) == Some(format!("File not found: {name}"))
        }
    };
    assert!(
        click("missing.md", true, &noted("missing.md")),
        "a missing name gets a note"
    );
    // An absolute link names one file: the search would find `docs/routing.md`, but the link
    // `/work/mini/routing.md` is shown as `routing.md` and is only checked.
    while agent_tags.try_recv().is_ok() {}
    assert!(
        click("routing.md", false, &noted("routing.md")),
        "a missing absolute link gets a note"
    );
    assert!(
        agent_tags
            .try_iter()
            .all(|tag| tag != "projects.searchEntries"),
        "an absolute link is never searched for"
    );
    assert!(
        shows("docs/routing.md")(cx),
        "the Files panel stays on the last file"
    );
    assert!(
        primary_tags
            .try_iter()
            .all(|tag| tag != "filesystem.getMetadata" && tag != "projects.searchEntries"),
        "this Mac's server is never asked"
    );
}

#[gpui_kit::test]
fn lazy_right_panels_start_unmounted_and_mount_individually_on_tab_open(cx: &mut TestAppContext) {
    use conn_state::RightPanelTab;

    let (window, app) = mount_two_thread_app(cx);
    render_frames(cx, window);

    // Optional and inbox panels start unmounted.
    cx.read(|cx| {
        let panel = app.read(cx).right_panel_for_test().read(cx);
        #[cfg(feature = "panel-api")]
        assert!(panel.api_for_test().is_none(), "api starts unmounted");
        #[cfg(feature = "panel-database")]
        assert!(
            panel.database_for_test().is_none(),
            "database starts unmounted"
        );
        #[cfg(feature = "panel-mcp")]
        assert!(panel.mcp_for_test().is_none(), "mcp starts unmounted");
        assert!(
            !panel.pull_requests_mounted_for_test(),
            "pull requests inbox starts unmounted"
        );
        assert!(!panel.diff_mounted_for_test(), "diff starts unmounted");
        assert!(!panel.device_mounted_for_test(), "device starts unmounted");
    });

    // Opening the Diff tab mounts only Diff.
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.select_right_panel_tab(RightPanelTab::Diff, cx);
        })
    });
    render_frames(cx, window);
    cx.read(|cx| {
        let panel = app.read(cx).right_panel_for_test().read(cx);
        assert!(panel.diff_mounted_for_test(), "diff mounted on tab open");
        assert!(!panel.device_mounted_for_test(), "device stays unmounted");
        assert!(
            !panel.pull_requests_mounted_for_test(),
            "pull requests inbox stays unmounted"
        );
    });

    // Opening the Device tab mounts Device.
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.select_right_panel_tab(RightPanelTab::Device, cx);
        })
    });
    render_frames(cx, window);
    cx.read(|cx| {
        let panel = app.read(cx).right_panel_for_test().read(cx);
        assert!(
            panel.device_mounted_for_test(),
            "device mounted on tab open"
        );
        assert!(
            !panel.pull_requests_mounted_for_test(),
            "pull requests inbox stays unmounted"
        );
    });

    // Opening the API tab mounts only API.
    #[cfg(feature = "panel-api")]
    {
        cx.update(|cx| {
            app.update(cx, |app, cx| {
                app.select_right_panel_tab(RightPanelTab::Api, cx);
            })
        });
        render_frames(cx, window);
        cx.read(|cx| {
            let panel = app.read(cx).right_panel_for_test().read(cx);
            assert!(panel.api_for_test().is_some(), "api mounted on tab open");
            #[cfg(feature = "panel-database")]
            assert!(
                panel.database_for_test().is_none(),
                "database stays unmounted"
            );
            #[cfg(feature = "panel-mcp")]
            assert!(panel.mcp_for_test().is_none(), "mcp stays unmounted");
            assert!(
                !panel.pull_requests_mounted_for_test(),
                "pull requests inbox stays unmounted"
            );
        });
    }

    // Opening PullRequests mounts only PullRequests.
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.select_right_panel_tab(RightPanelTab::PullRequests, cx);
        })
    });
    render_frames(cx, window);
    cx.read(|cx| {
        let panel = app.read(cx).right_panel_for_test().read(cx);
        assert!(
            panel.pull_requests_mounted_for_test(),
            "pull requests inbox mounted on tab open"
        );
        #[cfg(feature = "panel-database")]
        assert!(
            panel.database_for_test().is_none(),
            "database stays unmounted"
        );
        #[cfg(feature = "panel-mcp")]
        assert!(panel.mcp_for_test().is_none(), "mcp stays unmounted");
    });

    // Opening MCP mounts only MCP.
    #[cfg(feature = "panel-mcp")]
    {
        cx.update(|cx| {
            app.update(cx, |app, cx| {
                app.select_right_panel_tab(RightPanelTab::Mcp, cx);
            })
        });
        render_frames(cx, window);
        cx.read(|cx| {
            let panel = app.read(cx).right_panel_for_test().read(cx);
            assert!(panel.mcp_for_test().is_some(), "mcp mounted on tab open");
            #[cfg(feature = "panel-database")]
            assert!(
                panel.database_for_test().is_none(),
                "database stays unmounted"
            );
        });
    }

    // Discovered add-on panels stay unmounted until their tab is opened.
    let addon_dir = tempfile::TempDir::new().expect("tempdir for addon");
    std::fs::create_dir_all(addon_dir.path().join("dist")).expect("dist dir");
    std::fs::write(addon_dir.path().join("dist/index.html"), "<!doctype html>").expect("entry");
    let addon = crate::panels::addons::PanelAddon {
        manifest: crate::panels::addons::PanelAddonManifest {
            id: "demo-addon".to_owned(),
            name: "Demo Addon".to_owned(),
            icon: Some("plug".to_owned()),
            needs_project: false,
            entry: Some("dist/index.html".to_owned()),
            url: None,
            preview_url: None,
            orbit_project: None,
            dev_url: None,
            capabilities: vec!["api.send".to_owned()],
            tools: Vec::new(),
        },
        root_dir: Some(std::fs::canonicalize(addon_dir.path()).expect("canonical addon root")),
        entry_rel_path: Some("dist/index.html".to_owned()),
        synced: false,
        bundled: false,
    };
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.set_panel_addons_for_test(vec![addon], cx);
        });
    });
    render_frames(cx, window);
    cx.read(|cx| {
        let panel = app.read(cx).right_panel_for_test().read(cx);
        assert!(
            !panel.addon_mounted_for_test("demo-addon"),
            "addon starts unmounted before tab open"
        );
    });
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.select_right_panel_tab(RightPanelTab::Addon("demo-addon".to_owned()), cx);
        });
    });
    render_frames(cx, window);
    cx.read(|cx| {
        let panel = app.read(cx).right_panel_for_test().read(cx);
        assert!(
            panel.addon_mounted_for_test("demo-addon"),
            "addon mounts lazily on tab open"
        );
    });
}

#[gpui_kit::test]
fn turn_diff_request_mounts_diff_with_thread_context(cx: &mut TestAppContext) {
    let (window, app) = mount_two_thread_app(cx);
    cx.update(|cx| {
        app.update(cx, |app, cx| app.select_thread("thread-selected", cx));
    });
    render_frames(cx, window);
    let panel = cx.read(|cx| app.read(cx).right_panel_for_test().clone());
    assert!(cx.read(|cx| !panel.read(cx).diff_mounted_for_test()));

    // A turn-diff click mounts Diff without a window, bound to the shown thread, so the
    // requested file waits to be revealed instead of being dropped.
    cx.update(|cx| {
        panel.update(cx, |panel, cx| {
            panel.open_turn_diff(None, Some("src/lib.rs".to_owned()), cx);
        });
    });
    let focus = cx.read(|cx| panel.read(cx).diff_focus_state(cx));
    let (_, reveal) = focus.expect("diff mounted by the turn-diff request");
    assert_eq!(reveal.as_deref(), Some("src/lib.rs"));
}

#[cfg(feature = "panel-database")]
#[gpui_kit::test]
fn agent_panel_dispatch_mounts_only_target_lazy_panel_with_context(cx: &mut TestAppContext) {
    let (window, app) = mount_two_thread_app(cx);
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.learn_primary_environment_for_test("nick", cx);
            app.select_thread("thread-selected", cx);
        })
    });
    render_frames(cx, window);

    // All lazy panels start unmounted.
    cx.read(|cx| {
        let panel = app.read(cx).right_panel_for_test().read(cx);
        #[cfg(feature = "panel-api")]
        assert!(panel.api_for_test().is_none());
        assert!(panel.database_for_test().is_none());
        #[cfg(feature = "panel-mcp")]
        assert!(panel.mcp_for_test().is_none());
        assert!(!panel.pull_requests_mounted_for_test());
        assert!(!panel.diff_mounted_for_test());
        assert!(!panel.device_mounted_for_test());
    });

    // Dispatch an agent database request for a background thread: mounts only Database with
    // the queued SQL, leaving other lazy panels unmounted.
    let mut answer = cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.dispatch_agent_panel_request_for_test(
                panel_request(json!({
                    "requestId": "lazy-db-req",
                    "threadId": "thread-other",
                    "panel": "database",
                    "sql": "select 42",
                    "focusWindow": false,
                })),
                None,
                cx,
            )
        })
    });
    render_frames(cx, window);
    let response = answer.try_recv().expect("dispatch answered").panel;
    assert!(response.ok, "{:?}", response.error);

    let other_owner = cx.read(|cx| app.read(cx).panel_owner_for_test("thread-other"));
    cx.read(|cx| {
        let panel = app.read(cx).right_panel_for_test().read(cx);
        #[cfg(feature = "panel-api")]
        assert!(panel.api_for_test().is_none(), "api stays unmounted");
        #[cfg(feature = "panel-mcp")]
        assert!(panel.mcp_for_test().is_none(), "mcp stays unmounted");
        assert!(
            !panel.pull_requests_mounted_for_test(),
            "pull requests stays unmounted"
        );
        let db = panel
            .database_for_test()
            .expect("database mounted by agent dispatch");
        assert_eq!(
            db.read(cx).pending_sql_for_test(&other_owner).as_deref(),
            Some("select 42")
        );
    });
}

#[gpui_kit::test]
fn agent_panels_list_tools_rescans_addons_live_and_includes_web_api(cx: &mut TestAppContext) {
    let temp = tempfile::TempDir::new().expect("tempdir for panels");
    let _panels_guard = crate::panels::addons::set_test_panels_dir(temp.path().to_path_buf());
    #[cfg(feature = "panel-api")]
    let _api_guard =
        crate::panels::web_panel::set_test_api_panel_url(Some("http://127.0.0.1:5181".to_owned()));

    let (window, app) = mount_two_thread_app(cx);
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.learn_primary_environment_for_test("nick", cx);
            app.select_thread("thread-selected", cx);
        });
    });
    render_frames(cx, window);

    // 1. Before any disk add-on exists, list_tools succeeds without opening the right panel and
    //    reports the built-in "api" panel when CONN_WEB_PANEL_API_URL is set.
    let mut answer = cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.dispatch_agent_panel_request_for_test(
                panel_request(json!({
                    "requestId": "addon-list-1",
                    "threadId": "thread-other",
                    "panel": "addon",
                    "addonAction": "list_tools",
                    "focusWindow": false,
                })),
                None,
                cx,
            )
        })
    });
    render_frames(cx, window);
    let response = answer.try_recv().expect("list_tools answered").panel;
    assert!(
        response.ok,
        "list_tools should succeed: {:?}",
        response.error
    );
    assert!(
        cx.read(|cx| !app.read(cx).layout().right_panel_open),
        "list_tools must not open the right panel"
    );
    let panels = response
        .addon_result
        .as_ref()
        .and_then(|v| v.get("panels"))
        .and_then(serde_json::Value::as_array)
        .expect("addonResult.panels array");
    #[cfg(feature = "panel-api")]
    {
        assert_eq!(panels.len(), 1, "only built-in api panel listed initially");
        assert_eq!(panels[0]["id"], "api", "built-in api panel uses id api");
        assert!(
            panels[0]["tools"]
                .as_array()
                .is_some_and(|tools| tools.iter().any(|t| t["name"] == "api_request")),
            "built-in api panel includes api_request schema"
        );
    }
    #[cfg(not(feature = "panel-api"))]
    assert!(panels.is_empty(), "no add-ons installed initially");

    // 2. Write a brand-new add-on manifest onto disk AFTER startup: list_tools re-scans live
    //    with zero restart and updates RightPanel's discovered add-ons!
    let custom_dir = temp.path().join("custom-tool");
    std::fs::create_dir_all(custom_dir.join("dist")).expect("create dist dir");
    std::fs::write(custom_dir.join("dist/index.html"), "<!doctype html>").expect("write entry");
    std::fs::write(
        custom_dir.join("conn-panel.json"),
        r#"{
            "id": "custom-tool",
            "name": "Custom Tool",
            "icon": "plug",
            "needsProject": false,
            "entry": "dist/index.html",
            "tools": [
                {
                    "name": "ping",
                    "description": "Ping the custom panel",
                    "inputSchema": { "type": "object", "properties": {} }
                }
            ]
        }"#,
    )
    .expect("write manifest");

    let mut answer2 = cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.dispatch_agent_panel_request_for_test(
                panel_request(json!({
                    "requestId": "addon-list-2",
                    "threadId": "thread-selected",
                    "panel": "addon",
                    "addonAction": "list_tools",
                    "focusWindow": false,
                })),
                None,
                cx,
            )
        })
    });
    render_frames(cx, window);
    let response2 = answer2
        .try_recv()
        .expect("second list_tools answered")
        .panel;
    assert!(
        response2.ok,
        "second list_tools failed: {:?}",
        response2.error
    );
    let panels2 = response2
        .addon_result
        .as_ref()
        .and_then(|v| v.get("panels"))
        .and_then(serde_json::Value::as_array)
        .expect("addonResult.panels array");
    assert!(
        panels2.iter().any(|p| p["id"] == "custom-tool"
            && p["tools"]
                .as_array()
                .is_some_and(|t| t.iter().any(|tool| tool["name"] == "ping"))),
        "live re-scan should discover custom-tool and its ping tool: {panels2:?}"
    );
    cx.read(|cx| {
        let right = app.read(cx).right_panel_for_test().read(cx);
        assert!(
            right
                .addons_arc()
                .iter()
                .any(|addon| addon.manifest.id == "custom-tool"),
            "RightPanel add-on list should be updated live"
        );
    });

    // 3. Filtering by addonId returns only the requested panel.
    let mut answer3 = cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.dispatch_agent_panel_request_for_test(
                panel_request(json!({
                    "requestId": "addon-list-3",
                    "threadId": "thread-selected",
                    "panel": "addon",
                    "addonId": "custom-tool",
                    "addonAction": "list_tools",
                    "focusWindow": false,
                })),
                None,
                cx,
            )
        })
    });
    render_frames(cx, window);
    let response3 = answer3
        .try_recv()
        .expect("filtered list_tools answered")
        .panel;
    assert!(
        response3.ok,
        "filtered list_tools failed: {:?}",
        response3.error
    );
    let panels3 = response3
        .addon_result
        .as_ref()
        .and_then(|v| v.get("panels"))
        .and_then(serde_json::Value::as_array)
        .expect("filtered addonResult.panels array");
    assert_eq!(panels3.len(), 1, "panelId filter narrows to one panel");
    assert_eq!(panels3[0]["id"], "custom-tool", "filtered id matches");
}

#[gpui_kit::test]
fn agent_panels_call_tool_validates_and_routes_to_target_panel(cx: &mut TestAppContext) {
    let temp = tempfile::TempDir::new().expect("tempdir for panels");
    let custom_dir = temp.path().join("custom-tool");
    std::fs::create_dir_all(custom_dir.join("dist")).expect("create dist dir");
    std::fs::write(custom_dir.join("dist/index.html"), "<!doctype html>").expect("write entry");
    std::fs::write(
        custom_dir.join("conn-panel.json"),
        r#"{
            "id": "custom-tool",
            "name": "Custom Tool",
            "icon": "plug",
            "needsProject": false,
            "entry": "dist/index.html",
            "tools": [
                {
                    "name": "ping",
                    "description": "Ping the custom panel",
                    "inputSchema": { "type": "object" }
                }
            ]
        }"#,
    )
    .expect("write manifest");

    let _panels_guard = crate::panels::addons::set_test_panels_dir(temp.path().to_path_buf());
    #[cfg(feature = "panel-api")]
    let _api_guard =
        crate::panels::web_panel::set_test_api_panel_url(Some("http://127.0.0.1:5181".to_owned()));

    let (window, app) = mount_two_thread_app(cx);
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.learn_primary_environment_for_test("nick", cx);
            app.select_thread("thread-selected", cx);
        });
    });
    render_frames(cx, window);

    // 1. Background thread cannot execute live call_tool.
    let mut bg = cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.dispatch_agent_panel_request_for_test(
                panel_request(json!({
                    "requestId": "addon-call-bg",
                    "threadId": "thread-other",
                    "panel": "addon",
                    "addonId": "custom-tool",
                    "addonAction": "call_tool",
                    "addonTool": "ping",
                    "focusWindow": false,
                })),
                None,
                cx,
            )
        })
    });
    render_frames(cx, window);
    let bg_resp = bg.try_recv().expect("bg call answered").panel;
    assert!(!bg_resp.ok, "background call_tool must be refused");
    assert!(
        bg_resp
            .error
            .as_deref()
            .is_some_and(|e| e.contains("looking at another thread")),
        "unexpected error: {:?}",
        bg_resp.error
    );

    // 2. Unknown add-on id returns a clear error without opening the right panel.
    let mut unknown_panel = cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.dispatch_agent_panel_request_for_test(
                panel_request(json!({
                    "requestId": "addon-call-unknown-panel",
                    "threadId": "thread-selected",
                    "panel": "addon",
                    "addonId": "does-not-exist",
                    "addonAction": "call_tool",
                    "addonTool": "ping",
                    "focusWindow": true,
                })),
                None,
                cx,
            )
        })
    });
    render_frames(cx, window);
    let unknown_panel_resp = unknown_panel
        .try_recv()
        .expect("unknown panel answered")
        .panel;
    assert!(!unknown_panel_resp.ok, "unknown panel must fail");
    assert!(
        unknown_panel_resp
            .error
            .as_deref()
            .is_some_and(|e| e.contains("not installed")),
        "unexpected error: {:?}",
        unknown_panel_resp.error
    );

    // 3. Unknown tool name on a known add-on fails with available tool names listed.
    let mut unknown_tool = cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.dispatch_agent_panel_request_for_test(
                panel_request(json!({
                    "requestId": "addon-call-unknown-tool",
                    "threadId": "thread-selected",
                    "panel": "addon",
                    "addonId": "custom-tool",
                    "addonAction": "call_tool",
                    "addonTool": "bogus",
                    "focusWindow": true,
                })),
                None,
                cx,
            )
        })
    });
    render_frames(cx, window);
    let unknown_tool_resp = unknown_tool
        .try_recv()
        .expect("unknown tool answered")
        .panel;
    assert!(!unknown_tool_resp.ok, "unknown tool must fail");
    assert!(
        unknown_tool_resp
            .error
            .as_deref()
            .is_some_and(|e| e.contains("does not declare tool 'bogus'") && e.contains("ping")),
        "unexpected error: {:?}",
        unknown_tool_resp.error
    );

    // 4. Valid call_tool on a discovered add-on opens its tab and lazily mounts its WebPanelHost.
    let mut valid_addon = cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.dispatch_agent_panel_request_for_test(
                panel_request(json!({
                    "requestId": "addon-call-valid",
                    "threadId": "thread-selected",
                    "panel": "addon",
                    "addonId": "custom-tool",
                    "addonAction": "call_tool",
                    "addonTool": "ping",
                    "addonArgs": { "hello": "world" },
                    "focusWindow": true,
                })),
                None,
                cx,
            )
        })
    });
    render_frames(cx, window);
    let valid_addon_resp = valid_addon
        .try_recv()
        .expect("valid addon call answered in headless test")
        .panel;
    // Chromium is disabled in headless UI tests, so WebPanelHost fails immediately with a clear
    // surface-unavailable error AFTER opening and mounting the target add-on tab.
    assert!(
        !valid_addon_resp.ok
            && valid_addon_resp
                .error
                .as_deref()
                .is_some_and(|e| e.contains("unavailable")),
        "expected unavailable surface error in headless test, got: {valid_addon_resp:?}"
    );
    cx.read(|cx| {
        let app_ref = app.read(cx);
        assert!(
            app_ref.layout().right_panel_open,
            "call_tool must open the right panel"
        );
        assert_eq!(
            app_ref.layout().right_panel_tab,
            conn_state::RightPanelTab::Addon("custom-tool".to_owned()),
            "call_tool must switch to the target add-on tab"
        );
        assert!(
            app_ref
                .right_panel_for_test()
                .read(cx)
                .addon_mounted_for_test("custom-tool"),
            "call_tool must mount the add-on WebPanelHost"
        );
    });

    // 5. Valid call_tool on built-in "api" routes to RightPanelTab::Api and mounts web_api.
    #[cfg(feature = "panel-api")]
    {
        let mut valid_api = cx.update(|cx| {
            app.update(cx, |app, cx| {
                app.dispatch_agent_panel_request_for_test(
                    panel_request(json!({
                        "requestId": "addon-call-api",
                        "threadId": "thread-selected",
                        "panel": "addon",
                        "addonId": "api",
                        "addonAction": "call_tool",
                        "addonTool": "api_request",
                        "addonArgs": { "url": "http://127.0.0.1:8080/health" },
                        "focusWindow": true,
                    })),
                    None,
                    cx,
                )
            })
        });
        render_frames(cx, window);
        let _ = valid_api.try_recv().expect("api call answered");
        cx.read(|cx| {
            let app_ref = app.read(cx);
            assert_eq!(
                app_ref.layout().right_panel_tab,
                conn_state::RightPanelTab::Api,
                "api call_tool must switch to RightPanelTab::Api"
            );
            assert!(
                app_ref
                    .right_panel_for_test()
                    .read(cx)
                    .web_api_mounted_for_test(),
                "api call_tool must mount the web_api WebPanelHost"
            );
        });
    }
}

#[gpui_kit::test]
fn orbit_discovered_panels_appear_in_surface_menu_and_panel_list_tools(cx: &mut TestAppContext) {
    let temp = tempfile::TempDir::new().expect("tempdir for panels");
    let _panels_guard = crate::panels::addons::set_test_panels_dir(temp.path().to_path_buf());
    let _orbit_url_guard = crate::panels::addons::set_test_orbit_panel_url(None);
    #[cfg(feature = "panel-api")]
    let _api_guard = crate::panels::web_panel::set_test_api_panel_url(None);

    let (window, app) = mount_two_thread_app(cx);
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.learn_primary_environment_for_test("nick", cx);
            app.select_thread("thread-selected", cx);
        });
    });
    render_frames(cx, window);

    // 1. Dynamically push Orbit-discovered panels into ConnApp (simulating GET /api/v1/conn/panels).
    let orbit_panel = conn_desktop::orbit::OrbitPanelDescriptor {
        id: "orbit".to_owned(),
        name: "Orbit".to_owned(),
        icon: Some("orbit".to_owned()),
        url: "https://orbit.test".to_owned(),
        preview_url: None,
        orbit_project: Some("orbit-panel".to_owned()),
        needs_project: false,
        platforms: Vec::new(),
        capabilities: Vec::new(),
        tools: vec![conn_desktop::orbit::OrbitPanelTool {
            name: "orbit_navigate".to_owned(),
            description: "Navigate Orbit to a route".to_owned(),
            input_schema: json!({
                "type": "object",
                "properties": { "path": { "type": "string" } },
                "required": ["path"]
            }),
        }],
    };
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.apply_orbit_panels_for_test(vec![orbit_panel], cx);
        });
    });
    render_frames(cx, window);

    // 2. Orbit panel immediately appears in offered tabs and "Open a surface" (`panel_menu_items`).
    cx.read(|cx| {
        let app_ref = app.read(cx);
        let (offered, _) = app_ref.offered_and_visible_tabs_for_test();
        assert!(
            offered.contains(&conn_state::RightPanelTab::Addon("orbit".to_owned())),
            "Orbit panel must be offered in available right-panel tabs: {offered:?}"
        );
        let addons = app_ref.right_panel_for_test().read(cx).addons_arc();
        let menu = crate::panels::header::panel_menu_items(&offered, &addons, true);
        let orbit_row = menu
            .iter()
            .find(|item| item.tab == conn_state::RightPanelTab::Addon("orbit".to_owned()))
            .expect("Orbit panel must appear in panel_menu_items");
        assert_eq!(orbit_row.label, "Orbit");
        assert_eq!(orbit_row.icon, "brand/orbit.svg");
        assert!(orbit_row.available);

        // Also stays offered without a project because `needsProject` is false.
        let menu_no_project = crate::panels::header::panel_menu_items(&offered, &addons, false);
        assert!(
            menu_no_project
                .iter()
                .any(|item| item.tab == conn_state::RightPanelTab::Addon("orbit".to_owned())),
            "needsProject=false Orbit panel must remain offered without a project"
        );
    });

    // 3. `panel_list_tools` immediately includes the Orbit panel and its `orbit_navigate` tool.
    let mut list_rx = cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.dispatch_agent_panel_request_for_test(
                panel_request(json!({
                    "requestId": "orbit-list-tools",
                    "threadId": "thread-selected",
                    "panel": "addon",
                    "addonAction": "list_tools",
                    "focusWindow": false,
                })),
                None,
                cx,
            )
        })
    });
    render_frames(cx, window);
    let list_resp = list_rx.try_recv().expect("list_tools answered").panel;
    assert!(
        list_resp.ok,
        "list_tools should succeed: {:?}",
        list_resp.error
    );
    let panels = list_resp
        .addon_result
        .as_ref()
        .and_then(|v| v.get("panels"))
        .and_then(serde_json::Value::as_array)
        .expect("addonResult.panels array");
    let orbit_entry = panels
        .iter()
        .find(|p| p["id"] == "orbit")
        .expect("Orbit panel must appear in panel_list_tools");
    assert_eq!(orbit_entry["name"], "Orbit");
    assert_eq!(orbit_entry["needsProject"], false);
    assert!(
        orbit_entry["tools"]
            .as_array()
            .is_some_and(|tools| tools.iter().any(|t| t["name"] == "orbit_navigate")),
        "Orbit panel tool schema must be exposed in panel_list_tools: {orbit_entry:?}"
    );

    // 4. `panel_call_tool` routes to the Orbit panel and lazily mounts its WebPanelHost.
    let mut call_rx = cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.dispatch_agent_panel_request_for_test(
                panel_request(json!({
                    "requestId": "orbit-call-tool",
                    "threadId": "thread-selected",
                    "panel": "addon",
                    "addonId": "orbit",
                    "addonAction": "call_tool",
                    "addonTool": "orbit_navigate",
                    "addonArgs": { "path": "/tasks" },
                    "focusWindow": true,
                })),
                None,
                cx,
            )
        })
    });
    render_frames(cx, window);
    let call_resp = call_rx.try_recv().expect("call_tool answered").panel;
    assert!(
        !call_resp.ok
            && call_resp
                .error
                .as_deref()
                .is_some_and(|e| e.contains("unavailable")),
        "expected headless unavailable error after mounting Orbit panel, got: {call_resp:?}"
    );
    cx.read(|cx| {
        let app_ref = app.read(cx);
        assert_eq!(
            app_ref.layout().right_panel_tab,
            conn_state::RightPanelTab::Addon("orbit".to_owned())
        );
        assert!(
            app_ref
                .right_panel_for_test()
                .read(cx)
                .addon_mounted_for_test("orbit"),
            "call_tool must mount the Orbit WebPanelHost"
        );
    });
}

#[gpui_kit::test]
fn declarative_browser_routes_panel_open_and_preview_host_without_hidden_browser(
    cx: &mut TestAppContext,
) {
    use conn_panel_proto::PanelInbound;
    use conn_state::{PanelSurface, RightPanelTab};

    let _decl_guard = crate::panels::set_test_declarative_browser_enabled(Some(true));
    let (window, app) = mount_two_thread_app(cx);
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.learn_primary_environment_for_test("nick", cx);
            app.select_thread("thread-selected", cx);
        });
    });
    render_frames(cx, window);

    // DeclarativeBrowserPanel starts unmounted and no hidden BrowserPanel exists.
    cx.read(|cx| {
        let right = app.read(cx).right_panel_for_test().read(cx);
        assert!(
            right.declarative_browser_for_test().is_none(),
            "declarative browser starts unmounted before panel_open"
        );
        assert_eq!(
            right.browser_count_for_test(),
            0,
            "no hidden BrowserPanel exists initially"
        );
    });

    // Agent calls panel_open(panel: "browser"): lazily mounts DeclarativeBrowserPanel, wires
    // preview_handles, and NEVER creates a hidden BrowserPanel.
    let mut answer = cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.dispatch_agent_panel_request_for_test(
                panel_request(json!({
                    "requestId": "decl-browser-open-1",
                    "threadId": "thread-selected",
                    "panel": "browser",
                    "focusWindow": true,
                })),
                None,
                cx,
            )
        })
    });
    render_frames(cx, window);
    let resp = answer
        .try_recv()
        .expect("panel_open(browser) answered")
        .panel;
    assert!(resp.ok, "panel_open(browser) failed: {:?}", resp.error);

    let (tab_id, decl_entity, right_panel) = cx.read(|cx| {
        let app_ref = app.read(cx);
        assert!(
            app_ref.layout().right_panel_open,
            "panel_open(browser) opens the right panel"
        );
        assert_eq!(
            app_ref.layout().right_panel_tab,
            RightPanelTab::Browser,
            "panel_open(browser) selects Browser tab"
        );
        let tab_id = match app_ref.right_panel_tabs().active() {
            Some(PanelSurface::Browser(id)) => *id,
            other => panic!("expected active Browser surface, got {other:?}"),
        };
        let right_entity = app_ref.right_panel_for_test().clone();
        let right = right_entity.read(cx);
        assert_eq!(
            right.browser_count_for_test(),
            0,
            "declarative browser mode must never instantiate hidden BrowserPanel"
        );
        let decl = right
            .declarative_browser_for_test()
            .expect("panel_open(browser) must lazily mount DeclarativeBrowserPanel");
        assert!(
            decl.read(cx).has_preview_handles_for_test(),
            "DeclarativeBrowserPanel must receive preview_handles"
        );
        assert_eq!(
            decl.read(cx).bound_surface_for_test(tab_id).as_deref(),
            Some("thread:thread-selected:tab-1"),
            "active BrowserTabId must bind to thread's declarative surface"
        );
        (tab_id, decl, right_entity)
    });

    // Attach an inbound observer to verify PanelInbound::BrowserState syncs to conn-browser-panel.
    let (inbound_tx, mut inbound_rx) = tokio::sync::mpsc::unbounded_channel::<PanelInbound>();
    cx.update(|cx| {
        decl_entity.update(cx, |decl, _| {
            decl.set_inbound_observer_for_test(inbound_tx);
        });
    });

    // Simulate inbound preview_host Materialize + Navigate ("https://www.bol.com/").
    cx.update_window(window, |_, window, cx| {
        right_panel.update(cx, |panel, cx| {
            panel.host_preview_tab(
                tab_id,
                Some("thread:thread-selected".to_owned()),
                window,
                cx,
            );
            panel.navigate_preview_tab(
                tab_id,
                Some("thread:thread-selected".to_owned()),
                "https://www.bol.com/".to_owned(),
                window,
                cx,
            );
        });
    })
    .expect("window update for preview_host navigate");
    render_frames(cx, window);

    // Verify:
    // 1. Still zero hidden BrowserPanels (no fallback).
    // 2. Active surface's BrowserHandle PageFacts updated to bol.com.
    // 3. RightPanel top tab strip title & address match bol.com.
    // 4. PanelInbound::BrowserState emitted with https://www.bol.com/.
    cx.read(|cx| {
        let right = right_panel.read(cx);
        assert_eq!(
            right.browser_count_for_test(),
            0,
            "preview_host materialize/navigate must not fall back to hidden BrowserPanel"
        );
        assert_eq!(
            right.browser_tab_title(tab_id, cx),
            "www.bol.com",
            "top right-panel tab strip title must reflect declarative browser's active page"
        );
        assert_eq!(
            right.browser_address(tab_id, cx).as_deref(),
            Some("https://www.bol.com/"),
            "RightPanel browser_address must reflect declarative browser's navigated URL"
        );
        let handle = decl_entity
            .read(cx)
            .surface_host_handle_for_test("thread:thread-selected:tab-1")
            .expect("active surface must hold preview_host BrowserHandle");
        assert_eq!(
            handle.facts().url,
            "https://www.bol.com/",
            "preview_host BrowserHandle PageFacts must reflect navigated URL"
        );
    });

    let mut saw_bol_state = false;
    while let Ok(msg) = inbound_rx.try_recv() {
        if let PanelInbound::BrowserState {
            surface_id, url, ..
        } = msg
            && surface_id == "thread:thread-selected:tab-1"
            && url == "https://www.bol.com/"
        {
            saw_bol_state = true;
        }
    }
    assert!(
        saw_bol_state,
        "agent navigation must emit PanelInbound::BrowserState to keep declarative child in sync"
    );
}

#[gpui_kit::test]
fn profile_synced_panels_appear_live_and_filter_mobile_only(cx: &mut gpui_kit::TestAppContext) {
    let _env_guard = crate::panels::addons::set_test_orbit_panel_url(None);
    let temp = tempfile::TempDir::new().expect("tempdir");
    let _panels_dir_guard = crate::panels::addons::set_test_panels_dir(temp.path().to_path_buf());

    let (window, app) = mount_two_thread_app(cx);
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.select_thread("thread-selected", cx);
        });
    });
    render_frames(cx, window);

    let mut document = serde_json::Map::new();
    document.insert(
        "panels".to_owned(),
        json!({
            "schema": 1,
            "items": [
                {
                    "id": "billing",
                    "name": "Billing",
                    "icon": "chart",
                    "url": "https://billing.orbit",
                    "needsProject": false,
                    "platforms": ["desktop", "mobile"],
                    "tools": [
                        {
                            "name": "billing_summary",
                            "description": "Show billing summary",
                            "inputSchema": { "type": "object", "properties": {} }
                        }
                    ]
                },
                {
                    "id": "phone-only",
                    "name": "Phone Only",
                    "icon": "phone",
                    "url": "https://phone.orbit",
                    "platforms": ["mobile"]
                }
            ]
        }),
    );
    let mut sections = std::collections::BTreeMap::new();
    sections.insert(
        "panels".to_owned(),
        conn_desktop::orbit::SectionMeta {
            version: 1,
            updated_at: Some("2026-11-29T19:00:00Z".to_owned()),
            updated_by: Some("beast".to_owned()),
        },
    );

    let fetch = crate::orbit_sync::OrbitFetchResult {
        node: conn_desktop::orbit::OrbitNode {
            id: 8,
            name: "nick".to_owned(),
            wireguard_ip: "10.44.0.6".to_owned(),
            profile: Some(conn_desktop::orbit::OrbitProfile {
                id: 1,
                name: "Nick".to_owned(),
                settings_version: 2,
                updated_at: "2026-11-29T19:00:00Z".to_owned(),
            }),
            profile_channel: Some("private-conn-profile.abc123".to_owned()),
        },
        profiles: Vec::new(),
        settings: Some(conn_desktop::orbit::OrbitProfileSettings {
            profile_id: 1,
            version: 2,
            workspaces: Vec::new(),
            updated_at: "2026-11-29T19:00:00Z".to_owned(),
            document,
            sections: Some(sections),
        }),
        fleet: conn_desktop::orbit::OrbitFleet::default(),
    };

    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.apply_orbit_profile_fetch_for_test(fetch, cx);
        });
    });
    render_frames(cx, window);

    cx.read(|cx| {
        let app_ref = app.read(cx);
        let (offered, _) = app_ref.offered_and_visible_tabs_for_test();
        assert!(
            offered.contains(&conn_state::RightPanelTab::Addon("billing".to_owned())),
            "synced profile panel must appear in offered tabs: {offered:?}"
        );
        assert!(
            !offered.contains(&conn_state::RightPanelTab::Addon("phone-only".to_owned())),
            "mobile-only profile panel must not appear on desktop: {offered:?}"
        );
        let addons = app_ref.right_panel_for_test().read(cx).addons_arc();
        let billing = addons
            .iter()
            .find(|a| a.manifest.id == "billing")
            .expect("billing panel loaded");
        assert_eq!(
            billing.external_url().as_deref(),
            Some("https://billing.orbit")
        );
        assert_eq!(billing.manifest.tools.len(), 1);
        assert_eq!(billing.manifest.tools[0].name, "billing_summary");
    });

    // Clearing the `panels` section in a subsequent profile sync removes the panel live.
    let cleared = crate::orbit_sync::OrbitFetchResult {
        node: conn_desktop::orbit::OrbitNode {
            id: 8,
            name: "nick".to_owned(),
            wireguard_ip: "10.44.0.6".to_owned(),
            profile: Some(conn_desktop::orbit::OrbitProfile {
                id: 1,
                name: "Nick".to_owned(),
                settings_version: 3,
                updated_at: "2026-11-29T19:01:00Z".to_owned(),
            }),
            profile_channel: Some("private-conn-profile.abc123".to_owned()),
        },
        profiles: Vec::new(),
        settings: Some(conn_desktop::orbit::OrbitProfileSettings {
            profile_id: 1,
            version: 3,
            workspaces: Vec::new(),
            updated_at: "2026-11-29T19:01:00Z".to_owned(),
            document: serde_json::Map::new(),
            sections: Some(std::collections::BTreeMap::new()),
        }),
        fleet: conn_desktop::orbit::OrbitFleet::default(),
    };
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.apply_orbit_profile_fetch_for_test(cleared, cx);
        });
    });
    render_frames(cx, window);

    cx.read(|cx| {
        let (offered, _) = app.read(cx).offered_and_visible_tabs_for_test();
        assert!(
            !offered.contains(&conn_state::RightPanelTab::Addon("billing".to_owned())),
            "removed profile panel must disappear after profile sync"
        );
    });
}

#[gpui_kit::test]
fn external_panel_route_switching_and_orbit_project_metadata(cx: &mut TestAppContext) {
    let temp = tempfile::TempDir::new().expect("tempdir for panels");
    let _panels_guard = crate::panels::addons::set_test_panels_dir(temp.path().to_path_buf());
    let _orbit_url_guard = crate::panels::addons::set_test_orbit_panel_url(None);
    #[cfg(feature = "panel-api")]
    let _api_guard = crate::panels::web_panel::set_test_api_panel_url(None);

    let (window, app) = mount_two_thread_app(cx);
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.learn_primary_environment_for_test("nick", cx);
            app.select_thread("thread-selected", cx);
        });
    });
    render_frames(cx, window);

    // 1. Sync an Orbit-backed panel with `orbitProject: "orbit-panel"` and canonical `url`.
    let make_fetch = |version: i64, preview_url: Option<&str>| {
        let mut item = json!({
            "id": "orbit",
            "name": "Orbit",
            "icon": "orbit",
            "url": "https://orbit-panel.orbit",
            "orbitProject": "orbit-panel",
            "needsProject": false,
        });
        if let Some(preview) = preview_url {
            item["previewUrl"] = json!(preview);
        }
        let mut document = serde_json::Map::new();
        document.insert("panels".to_owned(), json!({ "schema": 1, "items": [item] }));
        let mut sections = std::collections::BTreeMap::new();
        sections.insert(
            "panels".to_owned(),
            conn_desktop::orbit::SectionMeta {
                version,
                updated_at: Some("2026-11-29T20:00:00Z".to_owned()),
                updated_by: Some("beast".to_owned()),
            },
        );
        crate::orbit_sync::OrbitFetchResult {
            node: conn_desktop::orbit::OrbitNode {
                id: 8,
                name: "nick".to_owned(),
                wireguard_ip: "10.44.0.6".to_owned(),
                profile: Some(conn_desktop::orbit::OrbitProfile {
                    id: 1,
                    name: "Nick".to_owned(),
                    settings_version: version + 1,
                    updated_at: "2026-11-29T20:00:00Z".to_owned(),
                }),
                profile_channel: Some("private-conn-profile.abc123".to_owned()),
            },
            profiles: Vec::new(),
            settings: Some(conn_desktop::orbit::OrbitProfileSettings {
                profile_id: 1,
                version: version + 1,
                workspaces: Vec::new(),
                updated_at: "2026-11-29T20:00:00Z".to_owned(),
                document,
                sections: Some(sections),
            }),
            fleet: conn_desktop::orbit::OrbitFleet::default(),
        }
    };

    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.apply_orbit_profile_fetch_for_test(make_fetch(1, None), cx);
        });
    });
    render_frames(cx, window);

    // 2. `panel_list_tools` exposes `orbitProject`, `url`, and `defaultUrl` so agents know which
    // Orbit project owns the panel before creating a feature instance.
    let mut list_rx = cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.dispatch_agent_panel_request_for_test(
                panel_request(json!({
                    "requestId": "route-list-1",
                    "threadId": "thread-selected",
                    "panel": "addon",
                    "addonId": "orbit",
                    "addonAction": "list_tools",
                    "focusWindow": false,
                })),
                None,
                cx,
            )
        })
    });
    render_frames(cx, window);
    let list_resp = list_rx.try_recv().expect("list_tools answered").panel;
    assert!(list_resp.ok);
    let orbit_meta = &list_resp.addon_result.as_ref().unwrap()["panels"][0];
    assert_eq!(orbit_meta["url"], "https://orbit-panel.orbit");
    assert_eq!(orbit_meta["defaultUrl"], "https://orbit-panel.orbit");
    assert_eq!(orbit_meta["orbitProject"], "orbit-panel");
    assert!(orbit_meta.get("previewUrl").is_none());

    // 3. `panel_set_route` switches to a feature-instance route while preserving `defaultUrl`.
    let mut switch_rx = cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.dispatch_agent_panel_request_for_test(
                panel_request(json!({
                    "requestId": "route-switch-1",
                    "threadId": "thread-selected",
                    "panel": "addon",
                    "addonId": "orbit",
                    "addonAction": "set_route",
                    "addonArgs": { "url": "https://feat-metrics.orbit-panel.test" },
                    "focusWindow": true,
                })),
                None,
                cx,
            )
        })
    });
    render_frames(cx, window);
    let switch_resp = switch_rx.try_recv().expect("set_route answered").panel;
    assert!(
        switch_resp.ok,
        "set_route should succeed: {:?}",
        switch_resp.error
    );
    let switched = switch_resp.addon_result.as_ref().unwrap();
    assert_eq!(switched["url"], "https://feat-metrics.orbit-panel.test");
    assert_eq!(switched["defaultUrl"], "https://orbit-panel.orbit");
    assert_eq!(
        switched["previewUrl"],
        "https://feat-metrics.orbit-panel.test"
    );
    assert_eq!(switched["orbitProject"], "orbit-panel");
    assert_eq!(switched["syncedToProfile"], true);

    cx.read(|cx| {
        let right = app.read(cx).right_panel_for_test().read(cx);
        let addons = right.addons_arc();
        let orbit = addons
            .iter()
            .find(|a| a.manifest.id == "orbit")
            .expect("orbit addon");
        assert_eq!(
            orbit.external_url().as_deref(),
            Some("https://feat-metrics.orbit-panel.test")
        );
        assert_eq!(
            orbit.default_url().as_deref(),
            Some("https://orbit-panel.orbit")
        );
        assert_eq!(
            orbit.preview_url(),
            Some("https://feat-metrics.orbit-panel.test")
        );
        assert!(right.addon_mounted_for_test("orbit"));
    });

    // 4. Unsafe route URLs are refused without altering the active route.
    let mut bad_rx = cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.dispatch_agent_panel_request_for_test(
                panel_request(json!({
                    "requestId": "route-bad-1",
                    "threadId": "thread-selected",
                    "panel": "addon",
                    "addonId": "orbit",
                    "addonAction": "set_route",
                    "addonArgs": { "url": "javascript:alert(1)" },
                    "focusWindow": false,
                })),
                None,
                cx,
            )
        })
    });
    render_frames(cx, window);
    let bad_resp = bad_rx.try_recv().expect("bad set_route answered").panel;
    assert!(!bad_resp.ok);

    // 5. Resetting with `url: null` restores canonical `defaultUrl` cleanly.
    let mut reset_rx = cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.dispatch_agent_panel_request_for_test(
                panel_request(json!({
                    "requestId": "route-reset-1",
                    "threadId": "thread-selected",
                    "panel": "addon",
                    "addonId": "orbit",
                    "addonAction": "set_route",
                    "addonArgs": { "url": null },
                    "focusWindow": false,
                })),
                None,
                cx,
            )
        })
    });
    render_frames(cx, window);
    let reset_resp = reset_rx.try_recv().expect("reset set_route answered").panel;
    assert!(reset_resp.ok);
    let reset_val = reset_resp.addon_result.as_ref().unwrap();
    assert_eq!(reset_val["url"], "https://orbit-panel.orbit");
    assert_eq!(reset_val["previewUrl"], serde_json::Value::Null);

    // 6. A remote Orbit profile update setting `previewUrl` switches the live panel route too.
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.apply_orbit_profile_fetch_for_test(
                make_fetch(2, Some("https://remote-feat.orbit-panel.test")),
                cx,
            );
        });
    });
    render_frames(cx, window);
    cx.read(|cx| {
        let addons = app.read(cx).right_panel_for_test().read(cx).addons_arc();
        let orbit = addons
            .iter()
            .find(|a| a.manifest.id == "orbit")
            .expect("orbit addon");
        assert_eq!(
            orbit.external_url().as_deref(),
            Some("https://remote-feat.orbit-panel.test")
        );
        assert_eq!(
            orbit.default_url().as_deref(),
            Some("https://orbit-panel.orbit")
        );
    });

    // 7. A local panel that shadows the profile panel's id keeps its route on this device.
    let local_dir = temp.path().join("orbit");
    std::fs::create_dir_all(&local_dir).expect("local orbit dir");
    std::fs::write(
        local_dir.join(crate::panels::addons::MANIFEST_FILENAME),
        json!({ "id": "orbit", "name": "Orbit (local)", "url": "http://127.0.0.1:5173" })
            .to_string(),
    )
    .expect("local manifest");
    let mut local_rx = cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.reload_panel_addons(cx);
            app.dispatch_agent_panel_request_for_test(
                panel_request(json!({
                    "requestId": "route-local-1",
                    "threadId": "thread-selected",
                    "panel": "addon",
                    "addonId": "orbit",
                    "addonAction": "set_route",
                    "addonArgs": { "url": "http://localhost:5174" },
                    "focusWindow": false,
                })),
                None,
                cx,
            )
        })
    });
    render_frames(cx, window);
    let local_resp = local_rx.try_recv().expect("local set_route answered").panel;
    assert!(local_resp.ok, "{:?}", local_resp.error);
    assert_eq!(
        local_resp.addon_result.as_ref().unwrap()["syncedToProfile"],
        false
    );

    // 8. A later profile update keeps that local route.
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.apply_orbit_profile_fetch_for_test(
                make_fetch(3, Some("https://other-feat.orbit-panel.test")),
                cx,
            );
        });
    });
    render_frames(cx, window);
    cx.read(|cx| {
        let addons = app.read(cx).right_panel_for_test().read(cx).addons_arc();
        let orbit = addons
            .iter()
            .find(|a| a.manifest.id == "orbit")
            .expect("orbit addon");
        assert_eq!(
            orbit.external_url().as_deref(),
            Some("http://localhost:5174")
        );
    });
}
