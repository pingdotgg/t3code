//! Linked environment tests: listed threads, remote children, switched-off environments and catalogs.

use conn_contract::from_json;
use conn_state::{ProjectShell, ShellState, ThreadState, TimelineEntry};
use gpui_kit::test::{TestEventExt as _, TestQueryExt as _, TestWindowExt as _};
use gpui_kit::{AppContext as _, MouseButton, TestAppContext};
use serde_json::json;

use super::{
    ThreadSeedSpec, center_by_label, has_label, kitchen_sink_shell, kitchen_sink_thread,
    linked_mini_shell, make_thread_shell, mount_app, open_thread, server_config_of,
};

#[gpui_kit::test]
fn threads_of_a_linked_environment_are_listed_and_name_their_environment_in_the_hover_card(
    cx: &mut TestAppContext,
) {
    let (window, app) = mount_app(cx);
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.set_shell(kitchen_sink_shell(), cx);
            let project: ProjectShell = match from_json(json!({
                "id": "proj-mini",
                "title": "orbit",
                "workspaceRoot": "/Users/mini/orbit",
                "defaultModelSelection": null,
                "scripts": [],
                "createdAt": "2026-11-20T09:00:00.000Z",
                "updatedAt": "2026-11-22T15:00:00.000Z",
            })) {
                Ok(project) => project,
                Err(err) => panic!("linked ProjectShell failed: {err}"),
            };
            let thread = make_thread_shell(ThreadSeedSpec {
                id: "thread-mini",
                project_id: "proj-mini",
                title: "Map Stalled Orbit Threads and PRs",
                status: "completed",
                activity_run_status: None,
                pinned_at: None,
                settled_at: None,
                pending_kind: None,
            });
            app.add_linked_shell_for_test(
                "mini",
                "mini",
                ShellState::from_parts(vec![project], vec![thread], Vec::new(), Some(1)),
                cx,
            );
        });
    });
    let _ = cx.update_window(window, |_, window, cx| {
        window.render_frame(cx);
        // The merged list shows the other environment's thread beside the primary one's, and
        // its row carries no machine icon: the hover card names the environment.
        let _ = window.find_by_label("Map Stalled Orbit Threads and PRs");
        let _ = window.find_by_label("Failed thread card");
        assert!(
            window.try_find_by_label("Environment mini").is_none(),
            "a row shows no environment icon"
        );
    });
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.open_thread_hover_for_test("thread-mini", cx)
        });
    });
    for _ in 0..3 {
        let _ = cx.update_window(window, |_, w, cx| w.render_frame(cx));
        cx.run_until_parked();
    }
    assert!(
        cx.update_window(window, |_, w, cx| has_label(w, cx, "Environment mini"))
            .unwrap_or(false),
        "the hover card names the environment"
    );
    cx.read(|cx| {
        let app = app.read(cx);
        assert_eq!(
            app.thread_environment_for_test("thread-mini").as_deref(),
            Some("mini")
        );
        assert_eq!(app.thread_environment_for_test("thread-failed"), None);
    });
}

#[gpui_kit::test]
fn remote_child_opens_from_its_parent_card_without_a_sidebar_row(cx: &mut TestAppContext) {
    let (window, app) = mount_app(cx);
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            let mut shell = kitchen_sink_shell();
            let thread = shell
                .threads
                .iter_mut()
                .find(|t| t.id == "thread-selected")
                .unwrap();
            thread.orbit_project = Some(Some(conn_contract::OrbitProjectRef {
                id: 85,
                slug: "mini".to_owned(),
            }));
            app.set_shell(shell, cx);
            let mut mini = linked_mini_shell("/work/mini", "Mini diagnostics");
            mini.threads[0].delegated_from = Some(
                from_json(json!({
                    "environmentId": "agent", "threadId": "thread-selected", "title": "Parent"
                }))
                .unwrap(),
            );
            app.add_linked_shell_for_test("mini", "mini", mini, cx);
            let mut parent = kitchen_sink_thread();
            parent
                .entries
                .retain(|row| matches!(row, TimelineEntry::Subagent { .. }));
            if let TimelineEntry::Subagent {
                child_thread_id,
                remote_child,
                ..
            } = &mut parent.entries[0]
            {
                *child_thread_id = None;
                *remote_child = Some(
                    from_json(json!({
                        "threadId": "thread-mini", "environmentId": "mini", "label": "Mini"
                    }))
                    .unwrap(),
                );
            }
            app.set_thread_for_test("thread-selected".to_owned(), parent, cx);
            app.select_workspace(Some(conn_state::orbit_filing_key(85)), cx);
        });
    });
    cx.update_window(window, |_, w, cx| w.render_frame(cx))
        .unwrap();
    cx.run_until_parked();
    cx.update_window(window, |_, w, cx| {
        w.render_frame(cx);
        assert!(w.try_find_by_label("Mini diagnostics").is_none());
        let card = center_by_label(w, cx, "Open Inspect sidebar card hover styles");
        w.pointer_down(card, MouseButton::Left, cx);
        w.pointer_up(card, MouseButton::Left, cx);
        w.render_frame(cx);
        assert!(w.try_find_by_label("Thread favicon: thread-mini").is_none());
    })
    .unwrap();
    assert_eq!(open_thread(cx, &app).as_deref(), Some("thread-mini"));
    assert_eq!(
        cx.read(|cx| app.read(cx).active_workspace_for_test().map(str::to_owned)),
        Some(conn_state::orbit_filing_key(85))
    );
    assert_eq!(
        cx.read(|cx| app.read(cx).thread_environment_for_test("thread-mini")),
        Some("mini".to_owned())
    );
}

#[gpui_kit::test]
fn a_saved_environment_lists_its_threads_while_it_is_offline_and_its_switch_takes_them_out_and_back(
    cx: &mut TestAppContext,
) {
    let (_window, app) = mount_app(cx);
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.set_shell(kitchen_sink_shell(), cx);
            // Restored from its last snapshot: no connection, as when it is asleep.
            app.add_linked_shell_for_test(
                "studio",
                "superheroicons / studio",
                linked_mini_shell("/work/studio", "Icon audit"),
                cx,
            );
        });
    });
    cx.read(|cx| {
        let app = app.read(cx);
        assert!(
            app.merged_thread_ids_for_test()
                .contains(&"thread-mini".to_owned())
        );
        let rows = app.linked_settings_rows();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].label, "superheroicons / studio");
        assert!(rows[0].enabled);
        assert_eq!(
            rows[0].state,
            crate::orbit_sync::LinkedEnvironmentState::Offline
        );
        assert_eq!(rows[0].thread_count, 1);
    });

    // Conn's switch: off takes the environment's threads out of the list and keeps it saved.
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.set_linked_environment_enabled("studio", false, cx);
        });
    });
    cx.read(|cx| {
        let app = app.read(cx);
        assert!(
            !app.merged_thread_ids_for_test()
                .contains(&"thread-mini".to_owned())
        );
        let rows = app.linked_settings_rows();
        assert_eq!(
            rows.len(),
            1,
            "it stays listed in Settings, to switch back on"
        );
        assert!(!rows[0].enabled);
        assert_eq!(
            rows[0].state,
            crate::orbit_sync::LinkedEnvironmentState::Off
        );
    });
}

/// `linked_mini_shell` with its project and thread renamed to `name`.
fn linked_shell_named(name: &str) -> ShellState {
    let mut shell = linked_mini_shell(&format!("/work/{name}"), name);
    shell.projects[0].id = format!("proj-{name}");
    shell.threads[0].id = format!("thread-{name}");
    shell.threads[0].project_id = format!("proj-{name}");
    shell
}

#[gpui_kit::test]
fn a_switched_off_environment_does_not_claim_a_configured_id_it_shares(cx: &mut TestAppContext) {
    // `a` and `b` report the same configured id (a copied state home). The parent lives on
    // `a`; its task on `c` asks for approval and names the parent's server by that id.
    let mut task = make_thread_shell(ThreadSeedSpec {
        id: "thread-task",
        project_id: "proj-c",
        title: "Task",
        status: "running",
        activity_run_status: Some("running"),
        pinned_at: None,
        settled_at: None,
        pending_kind: Some("command"),
    });
    task.delegated_from = Some(
        from_json(json!({
            "environmentId": "shared", "threadId": "thread-a", "title": "Parent"
        }))
        .unwrap(),
    );
    let mut c = linked_shell_named("c");
    c.threads = vec![task];
    let (_window, app) = mount_app(cx);
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.set_shell(kitchen_sink_shell(), cx);
            for (id, shell) in [
                ("a", linked_shell_named("a")),
                ("b", linked_shell_named("b")),
                ("c", c),
            ] {
                app.set_linked_config_for_test(id, server_config_of(&format!("{id}-config")));
                app.add_linked_shell_for_test(id, id, shell, cx);
            }
            app.set_linked_config_for_test("a", server_config_of("shared"));
            app.set_linked_config_for_test("b", server_config_of("shared"));
            app.set_linked_environment_enabled("b", false, cx);
        });
    });
    assert_eq!(
        cx.read(|cx| app.read(cx).merged_subagent_request_for_test("thread-a")),
        Some(conn_state::PendingSubagentRequest::Approval),
        "`b` is off, so the id names `a`"
    );
}

#[gpui_kit::test]
fn a_switched_away_primary_does_not_lend_its_configured_id_to_the_new_one(cx: &mut TestAppContext) {
    // The primary was `a` (config id `a-config`); the app switched to another server, which has
    // not reported its config yet. `a` is now linked and holds the parent; its task on `c`
    // names the parent's server `a-config`.
    let mut task = make_thread_shell(ThreadSeedSpec {
        id: "thread-task",
        project_id: "proj-c",
        title: "Task",
        status: "running",
        activity_run_status: Some("running"),
        pinned_at: None,
        settled_at: None,
        pending_kind: Some("command"),
    });
    task.delegated_from = Some(
        from_json(json!({
            "environmentId": "a-config", "threadId": "thread-a", "title": "Parent"
        }))
        .unwrap(),
    );
    let mut c = linked_shell_named("c");
    c.threads = vec![task];
    let (_window, app) = mount_app(cx);
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.learn_primary_environment_for_test("a-config", cx);
            app.switch_server_state_for_test(cx);
            app.set_shell(kitchen_sink_shell(), cx);
            for (id, configured, shell) in [
                ("a", "a-config", linked_shell_named("a")),
                ("c", "c-config", c),
            ] {
                app.set_linked_config_for_test(id, server_config_of(configured));
                app.add_linked_shell_for_test(id, id, shell, cx);
            }
        });
    });
    assert_eq!(
        cx.read(|cx| app.read(cx).merged_subagent_request_for_test("thread-a")),
        Some(conn_state::PendingSubagentRequest::Approval),
        "`a-config` names linked `a`, not the new primary"
    );
}

#[gpui_kit::test]
fn a_scratch_thread_on_another_machine_names_its_machine_on_the_meta_line(cx: &mut TestAppContext) {
    let (window, app) = mount_app(cx);
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.set_shell(kitchen_sink_shell(), cx);
            app.add_linked_shell_for_test(
                "mini",
                "mini",
                linked_mini_shell("/Users/mini/.conn/scratch", "Quick question"),
                cx,
            );
            app.set_linked_scratch_root_for_test("mini", "/Users/mini/.conn/scratch");
        });
    });
    let _ = cx.update_window(window, |_, window, cx| {
        window.render_frame(cx);
        // Conn's `scratchMachineLabel`: the scratch project's thread has no branch, so the
        // meta line says which machine it is on instead.
        let machine = window.find_by_label("Machine mini");
        let row = window.find_by_label("Quick question");
        assert!(row.bounds().contains(&machine.bounds().center()));
        // It names the machine once: the title line carries no second icon.
        assert!(
            window.try_find_by_label("Environment mini").is_none(),
            "a scratch row shows the machine label, not the icon"
        );
    });
}

#[gpui_kit::test]
fn the_shelf_counts_older_settled_threads_of_every_environment(cx: &mut TestAppContext) {
    let (_window, app) = mount_app(cx);
    let item = |before: &str, project: &str, count: i64| {
        from_json(json!({
            "kind": "snapshot",
            "snapshot": {
                "schemaVersion": 1,
                "snapshotSequence": 5,
                "projects": [{
                    "id": project, "title": project, "workspaceRoot": format!("/w/{project}"),
                    "defaultModelSelection": null, "scripts": [],
                    "createdAt": "2026-11-20T09:00:00.000Z", "updatedAt": "2026-11-22T15:00:00.000Z"
                }],
                "threads": [],
                "archivedThreads": [],
                "olderSettled": { "before": before, "asOfSequence": 5,
                    "counts": [{ "projectId": project, "count": count }] }
            }
        }))
        .expect("snapshot decodes")
    };
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            let mut primary = ShellState::default();
            primary.apply(item("2026-11-10T00:00:00.000Z", "proj-primary", 3));
            app.set_shell(primary, cx);
            let mut mini = ShellState::default();
            mini.apply(item("2026-11-12T00:00:00.000Z", "proj-mini", 5));
            app.add_linked_shell_for_test("mini", "mini", mini, cx);
        });
    });
    cx.read(|cx| {
        // 3 on this environment and 5 on mini: both count toward "Show more".
        assert_eq!(app.read(cx).unloaded_older_settled_for_test(), 8);
    });
}

#[gpui_kit::test]
fn the_composer_reads_the_catalog_of_the_open_threads_environment(cx: &mut TestAppContext) {
    let (_window, app) = mount_app(cx);
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.set_shell(kitchen_sink_shell(), cx);
            app.add_linked_shell_for_test(
                "mini",
                "mini",
                linked_mini_shell("/Users/mini/work", "Mini thread"),
                cx,
            );
            app.set_linked_config_for_test(
                "mini",
                std::sync::Arc::new(conn_state::providers::ServerConfigState::new()),
            );
            // A thread of this environment: its own catalog.
            app.set_thread_for_test("thread-selected".to_owned(), kitchen_sink_thread(), cx);
            assert!(app.active_server_config_is_primary_for_test());
            // A thread of mini: mini's catalog.
            app.set_thread_for_test(
                "thread-mini".to_owned(),
                ThreadState::new("thread-mini"),
                cx,
            );
            assert!(!app.active_server_config_is_primary_for_test());
            // And back.
            app.set_thread_for_test("thread-selected".to_owned(), kitchen_sink_thread(), cx);
            assert!(app.active_server_config_is_primary_for_test());
        });
    });
}

/// The context meter's popover opens when the pointer rests on the meter and closes when it
/// leaves the meter and the popover, with web's 150ms delays; a click pins it open.
#[gpui_kit::test]
fn the_context_meter_popover_closes_when_the_pointer_leaves(cx: &mut TestAppContext) {
    use std::time::Duration;

    let (_window, app) = mount_app(cx);
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.set_shell(kitchen_sink_shell(), cx);
            app.set_thread_for_test("thread-selected".to_owned(), kitchen_sink_thread(), cx);
        });
    });
    let composer = cx.update(|cx| app.read(cx).chat_for_test().read(cx).composer_for_test());
    let open =
        |cx: &mut TestAppContext| cx.update(|cx| composer.read(cx).context_meter_open_for_test());
    let settle = |cx: &mut TestAppContext| {
        cx.executor().advance_clock(Duration::from_millis(200));
        cx.run_until_parked();
    };
    let delay = Duration::from_millis(150);

    cx.update(|cx| {
        composer.update(cx, |composer, cx| {
            composer.set_context_window(Some(Default::default()), cx);
            composer.meter_trigger_hover(true, delay, cx);
        });
    });
    assert!(!open(cx), "hover alone waits out the open delay");
    settle(cx);
    assert!(open(cx), "resting on the meter opens the popover");

    cx.update(|cx| composer.update(cx, |c, cx| c.meter_trigger_hover(false, delay, cx)));
    settle(cx);
    assert!(!open(cx), "leaving the meter closes the popover");

    // A click pins it; the pointer leaving then does not close it.
    cx.update(|cx| {
        composer.update(cx, |c, cx| {
            c.meter_trigger_hover(true, delay, cx);
            c.meter_click(cx);
            c.meter_trigger_hover(false, delay, cx);
        });
    });
    settle(cx);
    assert!(open(cx), "a clicked popover stays open");
}

/// An Orbit Instance nobody linked, awake, as the Gateway lists it.
fn unlinked_instance(server_id: &str) -> conn_desktop::orbit::OrbitServerTarget {
    use conn_desktop::orbit::{OrbitServerTarget, OrbitTargetKind, OrbitTargetStatus};
    OrbitServerTarget {
        server_id: server_id.to_owned(),
        label: server_id.to_owned(),
        url: format!("https://{server_id}.example.test"),
        server_version: None,
        registered_by: None,
        status: OrbitTargetStatus::Registered,
        cleanup_pending: false,
        kind: OrbitTargetKind::Instance {
            instance_id: 42,
            instance_name: "issue-verification".to_owned(),
            project_id: Some(7),
            project_name: Some("dlf-leden".to_owned()),
            project_slug: Some("dlf-leden".to_owned()),
            node_name: Some("beast".to_owned()),
            instance_url: None,
            power_state: None,
        },
    }
}

/// A linked connection that never answers: the test reports its status itself.
fn silent_config() -> conn_client::ServerConfig {
    conn_client::ServerConfig {
        http_base_url: url::Url::parse("http://127.0.0.1:9").unwrap(),
        credential: conn_client::Credential::Bearer("test-token".to_owned()),
    }
}

/// Mounts the kitchen sink with `thread-selected` open and one unlinked Instance in the fleet,
/// then opens its subagent `thread-child` from the parent.
fn click_unlinked_subagent(cx: &mut TestAppContext) -> gpui_kit::Entity<crate::app::ConnApp> {
    let (_window, app) = mount_app(cx);
    // The linked connection runs on the client's own thread.
    cx.executor().allow_parking();
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.set_shell(kitchen_sink_shell(), cx);
            app.select_thread("thread-selected", cx);
            app.set_fleet_for_test(conn_desktop::orbit::OrbitFleet::from_targets(
                vec![unlinked_instance("env-dlf")],
                None,
            ));
            app.open_remote_child("env-dlf", "thread-child", cx);
        });
    });
    app
}

fn chat_notice(
    cx: &mut TestAppContext,
    app: &gpui_kit::Entity<crate::app::ConnApp>,
) -> Option<String> {
    cx.read(|cx| {
        app.read(cx)
            .chat_for_test()
            .read(cx)
            .notice_for_test()
            .map(str::to_owned)
    })
}

fn chat_error(
    cx: &mut TestAppContext,
    app: &gpui_kit::Entity<crate::app::ConnApp>,
) -> Option<String> {
    cx.read(|cx| app.read(cx).chat_for_test().read(cx).error_for_test())
}

#[gpui_kit::test]
fn a_subagent_on_an_unlinked_instance_links_it_through_orbit_and_opens_once_it_connects(
    cx: &mut TestAppContext,
) {
    let app = click_unlinked_subagent(cx);
    // The click switches the Instance on, as Settings › Connections does, and waits for it.
    cx.read(|cx| {
        let app = app.read(cx);
        // The click connects it for this work only: the user's own links stay as they were.
        assert!(app.linked_instance_settings_for_test().is_empty());
        assert!(app.linked_demand_for_test().contains("env-dlf"));
        assert_eq!(
            app.pending_child_for_test(),
            Some(("env-dlf".to_owned(), "thread-child".to_owned()))
        );
        assert_eq!(app.selected_thread_for_test(), Some("thread-selected"));
    });
    let notice = chat_notice(cx, &app).unwrap_or_default();
    assert!(notice.starts_with("Connecting to "), "notice: {notice}");
    assert_eq!(chat_error(cx, &app), None);

    // Orbit paired it: once it connects, the subagent opens on it.
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.connect_linked_for_test("env-dlf", silent_config(), cx);
            app.set_linked_status_for_test("env-dlf", conn_client::ConnectionStatus::Connected, cx);
        });
    });
    cx.read(|cx| {
        let app = app.read(cx);
        assert_eq!(app.selected_thread_for_test(), Some("thread-child"));
        assert_eq!(
            app.thread_environment_for_test("thread-child").as_deref(),
            Some("env-dlf")
        );
        assert_eq!(app.pending_child_for_test(), None);
    });
    assert_eq!(chat_notice(cx, &app), None);
    assert_eq!(chat_error(cx, &app), None);
}

#[gpui_kit::test]
fn a_waiting_subagent_does_not_open_after_the_user_moved_to_another_thread(
    cx: &mut TestAppContext,
) {
    let app = click_unlinked_subagent(cx);
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.select_thread("thread-pinned", cx);
            app.connect_linked_for_test("env-dlf", silent_config(), cx);
            app.set_linked_status_for_test("env-dlf", conn_client::ConnectionStatus::Connected, cx);
        });
    });
    cx.read(|cx| {
        let app = app.read(cx);
        assert_eq!(app.selected_thread_for_test(), Some("thread-pinned"));
        assert_eq!(app.pending_child_for_test(), None);
    });
    assert_eq!(chat_notice(cx, &app), None);
}

#[gpui_kit::test]
fn a_subagent_on_a_machine_orbit_does_not_list_says_so(cx: &mut TestAppContext) {
    let (_window, app) = mount_app(cx);
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.set_shell(kitchen_sink_shell(), cx);
            app.select_thread("thread-selected", cx);
            app.open_remote_child("env-gone", "thread-child", cx);
        });
    });
    cx.read(|cx| {
        let app = app.read(cx);
        assert_eq!(app.pending_child_for_test(), None);
        assert_eq!(app.selected_thread_for_test(), Some("thread-selected"));
        assert!(app.linked_instance_settings_for_test().is_empty());
    });
    let error = chat_error(cx, &app).unwrap_or_default();
    assert!(
        error.contains("Orbit doesn’t list env-gone"),
        "error: {error}"
    );
    assert_eq!(chat_notice(cx, &app), None);
}

#[gpui_kit::test]
fn leaving_the_parent_while_a_subagent_connects_clears_its_notice_at_once(cx: &mut TestAppContext) {
    let app = click_unlinked_subagent(cx);
    assert!(chat_notice(cx, &app).is_some());
    cx.update(|cx| app.update(cx, |app, cx| app.select_thread("thread-pinned", cx)));
    cx.read(|cx| assert_eq!(app.read(cx).pending_child_for_test(), None));
    assert_eq!(chat_notice(cx, &app), None);
    assert_eq!(chat_error(cx, &app), None);
}

#[gpui_kit::test]
fn a_saved_subagent_of_an_unconnected_instance_opens_and_links_that_instance(
    cx: &mut TestAppContext,
) {
    let (_window, app) = mount_app(cx);
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.set_shell(kitchen_sink_shell(), cx);
            app.select_thread("thread-selected", cx);
            app.set_fleet_for_test(conn_desktop::orbit::OrbitFleet::from_targets(
                vec![unlinked_instance("env-dlf")],
                None,
            ));
            // Its saved copy lists the child; nothing connects it.
            app.add_linked_shell_for_test(
                "env-dlf",
                "dlf-leden",
                linked_mini_shell("/srv/workspace", "Profile width"),
                cx,
            );
            app.open_remote_child("env-dlf", "thread-mini", cx);
        });
    });
    cx.read(|cx| {
        let app = app.read(cx);
        assert_eq!(app.selected_thread_for_test(), Some("thread-mini"));
        // The click connects it for this work only: the user's own links stay as they were.
        assert!(app.linked_instance_settings_for_test().is_empty());
        assert!(app.linked_demand_for_test().contains("env-dlf"));
        assert_eq!(app.pending_child_for_test(), None);
    });
}

/// After a restart nothing connected the asleep Instance yet: a receipt that names it by the id
/// its own server reports still finds it through its saved copy.
#[gpui_kit::test]
fn a_saved_subagent_named_by_its_servers_own_id_opens_before_that_server_connects(
    cx: &mut TestAppContext,
) {
    let (_window, app) = mount_app(cx);
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.set_shell(kitchen_sink_shell(), cx);
            app.select_thread("thread-selected", cx);
            app.set_fleet_for_test(conn_desktop::orbit::OrbitFleet::from_targets(
                vec![unlinked_instance("env-dlf")],
                None,
            ));
            app.add_linked_shell_for_test(
                "env-dlf",
                "dlf-leden",
                linked_mini_shell("/srv/workspace", "Profile width"),
                cx,
            );
            app.set_saved_server_id_for_test("env-dlf", "desc-dlf");
            app.open_remote_child("desc-dlf", "thread-mini", cx);
        });
    });
    cx.read(|cx| {
        let app = app.read(cx);
        assert_eq!(app.selected_thread_for_test(), Some("thread-mini"));
        // The click connects it for this work only: the user's own links stay as they were.
        assert!(app.linked_instance_settings_for_test().is_empty());
        assert!(app.linked_demand_for_test().contains("env-dlf"));
    });
    assert_eq!(chat_error(cx, &app), None);
}

#[gpui_kit::test]
fn a_new_thread_started_while_a_subagent_connects_shows_no_connecting_notice(
    cx: &mut TestAppContext,
) {
    let app = click_unlinked_subagent(cx);
    assert!(chat_notice(cx, &app).is_some());
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.open_project_draft("proj-parity".to_owned(), None, cx);
        });
    });
    assert!(cx.read(|cx| app.read(cx).open_draft_for_test().is_some()));
    assert_eq!(chat_notice(cx, &app), None);
}

fn remote_work(parent: &str, environment: &str, thread: &str) -> conn_cache::RemoteChildWork {
    conn_cache::RemoteChildWork {
        parent_thread_id: parent.to_owned(),
        environment_id: environment.to_owned(),
        thread_id: thread.to_owned(),
    }
}

/// Mounts the kitchen sink with two unlinked Instances in the fleet and nothing open.
fn mount_with_instances(cx: &mut TestAppContext) -> gpui_kit::Entity<crate::app::ConnApp> {
    let (_window, app) = mount_app(cx);
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.set_shell(kitchen_sink_shell(), cx);
            app.set_fleet_for_test(conn_desktop::orbit::OrbitFleet::from_targets(
                vec![unlinked_instance("env-dlf"), unlinked_instance("env-other")],
                None,
            ));
        });
    });
    app
}

#[gpui_kit::test]
fn two_children_on_one_machine_need_one_connection_released_when_the_last_finishes(
    cx: &mut TestAppContext,
) {
    let app = mount_with_instances(cx);
    let demand = |cx: &mut TestAppContext| {
        let mut ids: Vec<String> =
            cx.read(|cx| app.read(cx).work_demand_for_test().into_iter().collect());
        ids.sort();
        ids
    };
    // Two unsettled parents, each with a child running on env-dlf.
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.apply_work_demand_for_test(
                &[
                    remote_work("thread-selected", "env-dlf", "child-1"),
                    remote_work("thread-pinned", "env-dlf", "child-2"),
                ],
                cx,
            );
        });
    });
    assert_eq!(demand(cx), vec!["env-dlf".to_owned()]);
    cx.read(|cx| assert!(app.read(cx).linked_instance_settings_for_test().is_empty()));

    // One finishes: the other still needs the machine.
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.apply_work_demand_for_test(
                &[remote_work("thread-pinned", "env-dlf", "child-2")],
                cx,
            );
        });
    });
    assert_eq!(demand(cx), vec!["env-dlf".to_owned()]);

    // The last one finishes: no reason is left.
    cx.update(|cx| app.update(cx, |app, cx| app.apply_work_demand_for_test(&[], cx)));
    assert!(demand(cx).is_empty());
}

#[gpui_kit::test]
fn a_child_of_a_settled_parent_is_no_reason_to_connect(cx: &mut TestAppContext) {
    let app = mount_with_instances(cx);
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            // `thread-settled-1` is settled in the kitchen sink; an unknown parent is not the user's.
            app.apply_work_demand_for_test(
                &[
                    remote_work("thread-settled-1", "env-dlf", "child-1"),
                    remote_work("thread-unknown", "env-other", "child-2"),
                ],
                cx,
            );
        });
    });
    cx.read(|cx| assert!(app.read(cx).work_demand_for_test().is_empty()));
}

#[gpui_kit::test]
fn a_subagent_on_a_switched_off_machine_says_so_and_changes_no_setting(cx: &mut TestAppContext) {
    let app = mount_with_instances(cx);
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.select_thread("thread-selected", cx);
            app.set_linked_environment_enabled("env-dlf", false, cx);
            app.open_remote_child("env-dlf", "thread-child", cx);
        });
    });
    cx.read(|cx| {
        let app = app.read(cx);
        assert_eq!(app.pending_child_for_test(), None);
        assert!(!app.linked_demand_for_test().contains("env-dlf"));
        assert!(app.linked_instance_settings_for_test().is_empty());
    });
    let error = chat_error(cx, &app).unwrap_or_default();
    assert!(error.contains("switched off"), "error: {error}");
}

#[gpui_kit::test]
fn the_thread_in_view_holds_its_machine_until_the_user_leaves_it(cx: &mut TestAppContext) {
    let app = mount_with_instances(cx);
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.add_linked_shell_for_test(
                "env-dlf",
                "dlf-leden",
                linked_mini_shell("/srv/workspace", "Profile width"),
                cx,
            );
            app.select_thread("thread-mini", cx);
        });
    });
    cx.read(|cx| assert!(app.read(cx).linked_demand_for_test().contains("env-dlf")));
    cx.update(|cx| app.update(cx, |app, cx| app.select_thread("thread-selected", cx)));
    cx.read(|cx| assert!(!app.read(cx).linked_demand_for_test().contains("env-dlf")));
}

#[gpui_kit::test]
fn a_linked_machine_holding_an_unsettled_thread_of_the_users_stays_needed(cx: &mut TestAppContext) {
    let app = mount_with_instances(cx);
    let demand = |cx: &mut TestAppContext| cx.read(|cx| app.read(cx).work_demand_for_test());
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            // Its saved copy holds an unsettled thread; nothing runs there.
            app.add_linked_shell_for_test(
                "env-dlf",
                "dlf-leden",
                linked_mini_shell("/srv/workspace", "Profile width"),
                cx,
            );
            app.apply_work_demand_for_test(&[], cx);
        });
    });
    // Not linked by the user: its threads are not the user's list, so no reason to connect.
    assert!(!demand(cx).contains("env-dlf"), "{:?}", demand(cx));

    // Linked in Settings: its threads list, and an unsettled one keeps it needed.
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.set_linked_instance("env-dlf", true, cx);
            app.apply_work_demand_for_test(&[], cx);
        });
    });
    assert!(demand(cx).contains("env-dlf"), "{:?}", demand(cx));
    assert!(!demand(cx).contains("env-other"), "{:?}", demand(cx));
}

/// A task's agent opens as a page of the Tasks panel: its machine is held for the page (never
/// linked in Settings), its threads list no rows, and closing the page lets it go.
#[gpui_kit::test]
fn a_task_agent_page_holds_its_machine_without_listing_it_and_lets_go_on_close(
    cx: &mut TestAppContext,
) {
    let (window, app) = mount_app(cx);
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.set_shell(kitchen_sink_shell(), cx);
            app.select_thread("thread-selected", cx);
            app.set_fleet_for_test(conn_desktop::orbit::OrbitFleet::from_targets(
                vec![unlinked_instance("env-task")],
                None,
            ));
            // The task copy's threads, as its connection would list them.
            app.add_linked_shell_for_test(
                "env-task",
                "conn / task-6684",
                linked_mini_shell("/srv/workspace", "Orbit task 6684 thread 3608"),
                cx,
            );
        });
    });
    cx.update_window(window, |_, window, cx| {
        app.update(cx, |app, cx| {
            app.open_task_agent("env-task", "thread-mini", window, cx)
        });
    })
    .unwrap();
    cx.read(|cx| {
        let app = app.read(cx);
        assert_eq!(
            app.task_agent_for_test(),
            Some(("env-task".to_owned(), "thread-mini".to_owned()))
        );
        assert!(app.linked_demand_for_test().contains("env-task"));
        assert!(app.linked_instance_settings_for_test().is_empty());
        // The main chat and the sidebar stay where they were; the task copy lists no rows.
        assert_eq!(app.selected_thread_for_test(), Some("thread-selected"));
        assert!(
            !app.listed_thread_ids_for_test()
                .iter()
                .any(|id| id == "thread-mini"),
            "a task copy's threads are no rows"
        );
    });
    cx.update(|cx| app.update(cx, |app, cx| app.close_task_agent(cx)));
    cx.read(|cx| {
        let app = app.read(cx);
        assert_eq!(app.task_agent_for_test(), None);
        assert!(!app.linked_demand_for_test().contains("env-task"));
    });
}
