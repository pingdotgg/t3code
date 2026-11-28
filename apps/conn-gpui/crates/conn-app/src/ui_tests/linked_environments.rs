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
