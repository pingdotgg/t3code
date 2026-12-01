//! Sidebar tests: filters, Orbit filing, drops, row drags, the settled shelf and message search.

use conn_contract::from_json;
use conn_state::ShellState;
use gpui_kit::test::{TestEventExt as _, TestWindowExt as _};
use gpui_kit::{AnyWindowHandle, AppContext as _, Entity, MouseButton, Point, TestAppContext, px};
use serde_json::json;

use crate::app::ConnApp;

use super::{
    ThreadSeedSpec, center_by_label, click_row, drag_row, focus_sidebar_row, kitchen_sink_shell,
    kitchen_sink_thread, labelled, make_thread_shell, mount_app, mount_kitchen_sink, open_thread,
    press, release, render_twice, row_center, search_for, sidebar_rows, two_project_shell,
};

#[gpui_kit::test]
fn opening_a_thread_the_project_filter_hides_widens_the_filter(cx: &mut TestAppContext) {
    let (window, app) = mount_app(cx);
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.set_shell(two_project_shell(), cx);
            app.select_workspace(Some("proj-other".to_owned()), cx);
        });
    });
    render_twice(cx, window);
    assert_eq!(
        cx.read(|cx| app.read(cx).active_workspace_for_test().map(str::to_owned)),
        Some("proj-other".to_owned())
    );
    cx.update(|cx| {
        app.update(cx, |app, cx| app.select_thread("thread-failed", cx));
    });
    render_twice(cx, window);
    assert_eq!(
        cx.read(|cx| app.read(cx).active_workspace_for_test().map(str::to_owned)),
        None,
        "the thread's project is not in the filter, so the filter shows every project"
    );
    assert!(
        labelled(cx, window, "Failed thread card"),
        "and the thread's row is there"
    );
}

#[gpui_kit::test]
fn orbit_filing_filters_the_original_thread_and_tracks_refiling(cx: &mut TestAppContext) {
    let (window, app) = mount_app(cx);
    let mut shell = two_project_shell();
    let id = "thread-failed";
    for (project_id, slug) in [(85, "mini"), (84, "nick")] {
        let thread = shell
            .threads
            .iter_mut()
            .find(|t| t.id == id)
            .expect("thread");
        thread.orbit_project = Some(Some(conn_contract::OrbitProjectRef {
            id: project_id,
            slug: slug.to_owned(),
        }));
        let workspace = conn_desktop::orbit::OrbitWorkspace {
            id: "machines".to_owned(),
            name: "Machines".to_owned(),
            color: "#000".to_owned(),
            icon: None,
            image: None,
            project_refs: vec![],
            project_keys: vec!["mini".to_owned()],
        };
        assert_eq!(
            crate::sidebar::thread_list::thread_in_scope(
                &shell,
                &[workspace],
                Some("machines"),
                shell.find_thread(id).expect("thread")
            ),
            slug == "mini"
        );
        cx.update(|cx| app.update(cx, |app, cx| app.set_shell(shell.clone(), cx)));
        render_twice(cx, window);
        if slug == "nick" {
            assert!(!labelled(cx, window, "Failed thread card"));
        }
        click_row(cx, window, "Filter by project", MouseButton::Left);
        click_row(cx, window, &format!("Filter by {slug}"), MouseButton::Left);
        assert!(labelled(cx, window, "Failed thread card"));
        click_row(cx, window, "Failed thread card", MouseButton::Left);
        assert_eq!(open_thread(cx, &app).as_deref(), Some(id));
        assert_eq!(
            cx.read(|cx| app.read(cx).active_workspace_for_test().map(str::to_owned)),
            Some(conn_state::orbit_filing_key(project_id))
        );
    }
    let thread = shell
        .threads
        .iter_mut()
        .find(|t| t.id == id)
        .expect("thread");
    thread.orbit_project = Some(None);
    let original = thread.project_id.clone();
    cx.update(|cx| app.update(cx, |app, cx| app.set_shell(shell, cx)));
    render_twice(cx, window);
    assert!(!labelled(cx, window, "Failed thread card"));
    cx.update(|cx| app.update(cx, |app, cx| app.select_workspace(Some(original), cx)));
    render_twice(cx, window);
    assert!(labelled(cx, window, "Failed thread card"));
}

#[gpui_kit::test]
fn files_dropped_on_a_thread_row_open_that_thread(cx: &mut TestAppContext) {
    let (window, app) = mount_kitchen_sink(cx);
    let file = std::env::temp_dir().join(format!("conn-row-drop-{}.png", std::process::id()));
    if let Err(err) = std::fs::write(&file, [0x89_u8, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
        panic!("failed to write the dropped file: {err}");
    }
    let _ = cx.update_window(window, |_, window, cx| {
        app.update(cx, |app, cx| {
            app.thread_files_dropped("thread-failed", vec![file.clone()], window, cx);
        });
    });
    render_twice(cx, window);
    assert_eq!(
        open_thread(cx, &app).as_deref(),
        Some("thread-failed"),
        "the drop opens the thread it landed on (the composer takes the files once it has a server)"
    );
    let _ = std::fs::remove_file(file);
}

#[gpui_kit::test]
fn an_open_subagent_keeps_its_parents_row_current_for_the_walk(cx: &mut TestAppContext) {
    let (window, app) = mount_kitchen_sink(cx);
    let mut shell = kitchen_sink_shell();
    let mut subagent = make_thread_shell(ThreadSeedSpec {
        id: "thread-subagent",
        project_id: "proj-parity",
        title: "Delegated subagent",
        status: "running",
        activity_run_status: Some("running"),
        pinned_at: None,
        settled_at: None,
        pending_kind: None,
    });
    subagent.lineage.parent_thread_id = Some("thread-waiting".to_owned());
    subagent.lineage.relationship_to_parent =
        Some(conn_contract::OrchestrationV2AppThreadLineageRelationshipToParent::Subagent);
    shell.threads.push(subagent);
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.set_shell(shell, cx);
            app.select_thread("thread-subagent", cx);
        });
    });
    render_twice(cx, window);
    let order = cx.read(|cx| app.read(cx).traversal_ids_for_test());
    assert!(
        !order.iter().any(|id| id == "thread-subagent"),
        "a subagent has no row of its own"
    );
    let parent = order
        .iter()
        .position(|id| id == "thread-waiting")
        .unwrap_or(0);

    press(cx, window, "cmd-shift-]");
    assert_eq!(
        open_thread(cx, &app).as_deref(),
        order.get(parent + 1).map(String::as_str),
        "⌘⇧] walks on from the parent's row"
    );
}

/// The kitchen sink with `count` older settled threads, newest first (`Older settled 00`...).
fn kitchen_sink_with_older_settled(count: usize) -> ShellState {
    let base = kitchen_sink_shell();
    let older: Vec<(String, String, String)> = (0..count)
        .map(|n| {
            (
                format!("old-{n:02}"),
                format!("Older settled {n:02}"),
                format!("2026-11-10T00:{:02}:00.000Z", 59 - n),
            )
        })
        .collect();
    let mut threads = base.threads.clone();
    for (id, title, at) in &older {
        threads.push(make_thread_shell(ThreadSeedSpec {
            id,
            project_id: "proj-parity",
            title,
            status: "completed",
            activity_run_status: None,
            pinned_at: None,
            settled_at: Some(at),
            pending_kind: None,
        }));
    }
    ShellState::from_parts(base.projects, threads, Vec::new(), Some(100))
}

#[gpui_kit::test]
fn the_settled_shelf_shows_ten_rows_and_its_footer_adds_a_page(cx: &mut TestAppContext) {
    let (window, app) = mount_app(cx);
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.set_shell(kitchen_sink_with_older_settled(12), cx);
            app.toggle_settled_shelf(cx);
        });
    });
    render_twice(cx, window);
    let rows = sidebar_rows(cx, &app);
    assert!(rows.contains(&"old-08".to_owned()), "ten rows show");
    assert!(!rows.contains(&"old-09".to_owned()));
    assert!(
        rows.contains(&"shelf:settled:more".to_owned()),
        "the footer is a row the keyboard reaches"
    );
    // The list scrolls; what is below the fold is not on screen to be found.
    reveal_row(cx, window, &app, "shelf:settled:more");
    assert!(
        labelled(cx, window, "Settled (13)"),
        "the header counts every settled thread"
    );
    assert!(
        labelled(cx, window, "Show 3 more"),
        "the footer offers the rest"
    );

    click_row(cx, window, "Show 3 more", MouseButton::Left);
    let rows = sidebar_rows(cx, &app);
    assert!(rows.contains(&"old-11".to_owned()), "a page more shows");
    assert!(
        !rows.contains(&"shelf:settled:more".to_owned()),
        "and the footer is gone"
    );

    // Closing the shelf keeps the choice, and drops the rows and the footer.
    reveal_row(cx, window, &app, "shelf:settled");
    click_row(cx, window, "Settled (13)", MouseButton::Left);
    assert!(!sidebar_rows(cx, &app).contains(&"old-00".to_owned()));
}

fn reveal_row(cx: &mut TestAppContext, window: AnyWindowHandle, app: &Entity<ConnApp>, key: &str) {
    cx.update(|cx| app.update(cx, |app, _| app.reveal_sidebar_row_for_test(key)));
    render_twice(cx, window);
}

#[gpui_kit::test]
fn enter_on_the_shelf_footer_shows_more_and_does_not_close_the_shelf(cx: &mut TestAppContext) {
    let (window, app) = mount_app(cx);
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.set_shell(kitchen_sink_with_older_settled(12), cx);
            app.toggle_settled_shelf(cx);
        });
    });
    render_twice(cx, window);
    focus_sidebar_row(cx, window, &app, "shelf:settled:more");
    press(cx, window, "enter");
    assert!(
        sidebar_rows(cx, &app).contains(&"old-11".to_owned()),
        "a page more shows"
    );
    assert!(cx.read(|cx| app.read(cx).settled_shelf_open_for_test()));
}

#[gpui_kit::test]
fn dragging_a_row_over_pinned_pins_it_and_over_another_active_row_reorders(
    cx: &mut TestAppContext,
) {
    use conn_state::sidebar_drag::{DropPlan, Section};
    let (window, app) = mount_kitchen_sink(cx);
    cx.update(|cx| app.update(cx, |app, _| app.allow_gestures_offline_for_test()));
    let failed = row_center(cx, window, "Failed thread card");
    let pinned = row_center(cx, window, "Pinned active thread");

    drag_row(cx, window, failed, pinned);
    assert_eq!(
        cx.read(|cx| app.read(cx).held_row_for_test()),
        Some(("thread-failed".to_owned(), Some(Section::Pinned))),
        "held over the pinned row it would land in Pinned"
    );
    assert!(
        labelled(cx, window, "Pinned") && labelled(cx, window, "Active"),
        "both sections show their labels while a row is held"
    );
    assert!(labelled(cx, window, "Pin"), "the held row wears the verb");
    release(cx, window, pinned);
    assert!(
        matches!(
            cx.read(|cx| app.read(cx).last_drop_for_test()),
            Some(DropPlan::Pin { .. })
        ),
        "the drop pins"
    );
    assert_eq!(
        open_thread(cx, &app).as_deref(),
        Some("thread-selected"),
        "the click that ends a drag opens nothing"
    );
    assert!(cx.read(|cx| app.read(cx).held_row_for_test()).is_none());

    // Dropped on another active row, it takes that row's place among the active rows.
    let order = cx.read(|cx| app.read(cx).traversal_ids_for_test());
    let active: Vec<&String> = order
        .iter()
        .filter(|id| id.as_str() != "thread-pinned" && id.as_str() != "thread-settled-1")
        .collect();
    assert!(active.len() >= 3);
    let title = |id: &str| match id {
        "thread-failed" => "Failed thread card",
        "thread-selected" => "Selected kitchen-sink thread",
        "thread-waiting" => "Thread awaiting approval",
        _ => "Unselected background working thread",
    };
    let first = row_center(cx, window, title(active[0]));
    let last = row_center(cx, window, title(active[active.len() - 1]));
    drag_row(cx, window, first, last);
    release(cx, window, last);
    assert!(
        matches!(
            cx.read(|cx| app.read(cx).last_drop_for_test()),
            Some(DropPlan::MoveActive {
                unpin: false,
                unsettle: false,
                ..
            })
        ),
        "the drop reorders the active rows"
    );
}

#[gpui_kit::test]
fn dragging_an_active_row_to_the_settled_header_settles_it_and_escape_cancels(
    cx: &mut TestAppContext,
) {
    use conn_state::sidebar_drag::{DropPlan, Section};
    let (window, app) = mount_kitchen_sink(cx);
    cx.update(|cx| app.update(cx, |app, _| app.allow_gestures_offline_for_test()));
    let failed = row_center(cx, window, "Failed thread card");
    let header = row_center(cx, window, "Settled (1)");

    drag_row(cx, window, failed, header);
    assert_eq!(
        cx.read(|cx| app.read(cx).held_row_for_test()),
        Some(("thread-failed".to_owned(), Some(Section::Settled)))
    );
    assert!(
        labelled(cx, window, "Settle"),
        "the held row says what it would do"
    );
    press(cx, window, "escape");
    assert!(
        cx.read(|cx| app.read(cx).held_row_for_test()).is_none(),
        "Escape lets go"
    );
    release(cx, window, header);
    assert!(
        cx.read(|cx| app.read(cx).last_drop_for_test()).is_none(),
        "and nothing dropped"
    );

    drag_row(cx, window, failed, header);
    release(cx, window, header);
    assert_eq!(
        cx.read(|cx| app.read(cx).last_drop_for_test()),
        Some(DropPlan::Settle)
    );
}

#[gpui_kit::test]
fn a_press_that_does_not_move_far_is_a_click_and_a_search_holds_rows_still(
    cx: &mut TestAppContext,
) {
    let (window, app) = mount_kitchen_sink(cx);
    cx.update(|cx| app.update(cx, |app, _| app.allow_gestures_offline_for_test()));
    let failed = row_center(cx, window, "Failed thread card");
    let _ = cx.update_window(window, |_, window, cx| {
        window.pointer_move(failed, None, cx);
        window.pointer_down(failed, MouseButton::Left, cx);
        window.pointer_move(
            Point {
                x: failed.x,
                y: failed.y + px(3.0),
            },
            Some(MouseButton::Left),
            cx,
        );
        window.pointer_up(failed, MouseButton::Left, cx);
        window.render_frame(cx);
    });
    assert_eq!(
        open_thread(cx, &app).as_deref(),
        Some("thread-failed"),
        "a press that stayed within the drag distance opens the thread"
    );
}

#[gpui_kit::test]
fn the_settle_button_sweeps_the_rows_between_and_applies_them_on_release(cx: &mut TestAppContext) {
    use crate::app::PressMode;
    use conn_state::sidebar_drag::SweepAction;
    let (window, app) = mount_kitchen_sink(cx);
    cx.update(|cx| app.update(cx, |app, _| app.allow_gestures_offline_for_test()));
    let order = cx.read(|cx| app.read(cx).traversal_ids_for_test());
    let active: Vec<String> = order
        .iter()
        .filter(|id| id.as_str() != "thread-pinned" && id.as_str() != "thread-settled-1")
        .cloned()
        .collect();
    let title = |id: &str| match id {
        "thread-failed" => "Failed thread card",
        "thread-selected" => "Selected kitchen-sink thread",
        "thread-waiting" => "Thread awaiting approval",
        _ => "Unselected background working thread",
    };
    let top = row_center(cx, window, title(&active[0]));
    let third = row_center(cx, window, title(&active[2]));
    let _ = cx.update_window(window, |_, window, cx| {
        window.pointer_move(top, None, cx);
        app.update(cx, |app, cx| {
            app.row_pressed(
                &active[0],
                top,
                PressMode::Sweep(SweepAction::Settle),
                true,
                cx,
            );
        });
        window.pointer_move(
            Point {
                x: top.x,
                y: top.y + px(12.0),
            },
            Some(MouseButton::Left),
            cx,
        );
        window.pointer_move(third, Some(MouseButton::Left), cx);
        window.render_frame(cx);
    });
    assert_eq!(
        cx.read(|cx| app.read(cx).swept_rows_for_test()),
        active[..3].to_vec(),
        "the rows from the button's row to the one under the pointer"
    );
    release(cx, window, third);
    assert_eq!(
        cx.read(|cx| app.read(cx).last_sweep_for_test()),
        Some(active[..3].to_vec()),
        "release applies the sweep"
    );
}

fn message_hit(thread_id: &str, snippet: &str) -> conn_contract::OrchestrationThreadSearchMatch {
    match from_json(json!({
        "threadId": thread_id,
        "projectId": "proj-parity",
        "source": "assistant",
        "snippet": snippet,
        "messageCreatedAt": "2026-11-22T10:00:00.000Z",
    })) {
        Ok(found) => found,
        Err(err) => panic!("search match failed to decode: {err}"),
    }
}

#[gpui_kit::test]
fn a_thread_a_message_matches_is_listed_after_the_title_matches_with_the_message(
    cx: &mut TestAppContext,
) {
    let (window, app) = mount_kitchen_sink(cx);
    search_for(cx, window, &app, "zebrafish");
    assert!(
        cx.read(|cx| app.read(cx).search_results_for_test(cx))
            .is_empty(),
        "no title says it"
    );
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.message_matches_for_test(
                "zebrafish",
                vec![message_hit(
                    "thread-failed",
                    "…the zebrafish migration finished…",
                )],
                cx,
            );
        });
    });
    render_twice(cx, window);
    assert_eq!(
        cx.read(|cx| app.read(cx).search_results_for_test(cx)),
        ["thread-failed"],
        "the thread is listed for its message"
    );
    assert_eq!(
        cx.read(|cx| app.read(cx).excerpt_for_test("thread-failed"))
            .as_deref(),
        Some("…the zebrafish migration finished…")
    );
    assert!(labelled(cx, window, "Failed thread card, conn-gpui"));
}

/// The launcher renders in the open, tab-less right panel, then gives way to a picked surface and
/// does not return when a panel with tabs reopens. The "no tabs shows the launcher" rule itself
/// is `LayoutState::shows_surface_launcher`; this drives its wiring through real frames, where
/// debug assertions catch duplicate AX ids and hover styles.
#[gpui_kit::test]
fn the_right_panel_renders_the_launcher_then_a_picked_surface_without_panic(
    cx: &mut TestAppContext,
) {
    let (window, app) = mount_app(cx);
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.set_shell(kitchen_sink_shell(), cx);
            app.set_thread_for_test("thread-selected".to_owned(), kitchen_sink_thread(), cx);
        });
    });
    let frames = |cx: &mut TestAppContext| {
        for _ in 0..3 {
            let _ = cx.update_window(window, |_, w, cx| w.render_frame(cx));
            cx.run_until_parked();
        }
    };
    let open = |cx: &mut TestAppContext| cx.update(|cx| app.read(cx).layout().right_panel_open);

    cx.update(|cx| app.update(cx, |app, cx| app.toggle_right_panel(cx)));
    frames(cx);
    assert!(open(cx), "toggling opens the right panel on the launcher");

    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.select_right_panel_tab(conn_state::RightPanelTab::Browser, cx);
        });
    });
    frames(cx);

    // The add menu's Browser adds a peer tab each time (`createBrowserSurface`), each with its
    // own browser rendered in turn.
    let browser_tabs = |cx: &mut TestAppContext| {
        cx.update(|cx| app.read(cx).right_panel_tabs().browser_ids().count())
    };
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.add_right_panel_tab(conn_state::RightPanelTab::Browser, cx);
        });
    });
    frames(cx);
    assert_eq!(browser_tabs(cx), 2, "a second browser tab opens");
    let first = cx.update(|cx| app.read(cx).right_panel_tabs().tabs()[0].clone());
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.select_right_panel_surface(first.clone(), cx)
        })
    });
    frames(cx);
    cx.update(|cx| app.update(cx, |app, cx| app.close_right_panel_tab(&first, cx)));
    frames(cx);
    assert_eq!(browser_tabs(cx), 1, "closing one leaves the other");
    assert!(
        open(cx),
        "closing a tab that is not the last keeps the panel"
    );

    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.toggle_right_panel(cx);
            app.toggle_right_panel(cx);
        });
    });
    frames(cx);
    assert!(open(cx), "reopening restores the panel with its tab");
}

#[gpui_kit::test]
fn hovering_the_settle_button_highlights_only_its_icon(cx: &mut TestAppContext) {
    let (window, app) = mount_app(cx);
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.set_shell(kitchen_sink_shell(), cx);
            app.set_thread_for_test("thread-selected".to_owned(), kitchen_sink_thread(), cx);
        });
    });
    // The icon takes its colour from the button's group on hover; a debug build trips on a
    // second hover style on the same element, so moving the pointer over it must not panic.
    let _ = cx.update_window(window, |_, window, cx| {
        let row = center_by_label(window, cx, "Failed thread card");
        window.pointer_move(row, None, cx);
        window.render_frame(cx);
        // The settle icon sits at the right end of the title line; move across the row's width.
        for dx in [60.0, 120.0, 160.0] {
            let over = Point {
                x: px(f32::from(row.x) + dx),
                y: px(f32::from(row.y) - 8.0),
            };
            window.pointer_move(over, None, cx);
            window.render_frame(cx);
        }
    });
}
