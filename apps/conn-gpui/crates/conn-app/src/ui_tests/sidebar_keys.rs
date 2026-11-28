//! Sidebar keyboard tests: row walking, menus, search, undo and thread jumps.

use std::time::Duration;

use conn_state::ThreadState;
use gpui_kit::test::{TestEventExt as _, TestWindowExt as _};
use gpui_kit::{AnyWindowHandle, AppContext as _, Entity, MouseButton, TestAppContext};

use crate::app::ConnApp;

use super::{
    center_by_label, click_row, command, focus_sidebar_row, has_label, hold, kitchen_sink_shell,
    kitchen_sink_thread, labelled, mount_app, mount_kitchen_sink, open_thread, press, render_twice,
    search_for, sidebar_rows, two_project_shell, type_into_composer,
};

fn focused_sidebar_row(
    cx: &mut TestAppContext,
    window: AnyWindowHandle,
    app: &Entity<ConnApp>,
) -> Option<String> {
    cx.update_window(window, |_, window, cx| {
        app.read(cx).sidebar_focused_row_for_test(window)
    })
    .ok()
    .flatten()
}

#[gpui_kit::test]
fn arrow_keys_walk_the_sidebar_rows_without_opening_them(cx: &mut TestAppContext) {
    let (window, app) = mount_kitchen_sink(cx);
    let rows = sidebar_rows(cx, &app);
    assert!(
        rows.len() >= 5 && rows.first().map(String::as_str) == Some("thread-pinned"),
        "the pinned thread leads the rows, then the active ones (rows: {rows:?})"
    );
    assert_eq!(
        rows.last().map(String::as_str),
        Some("shelf:settled"),
        "the settled shelf's header closes a collapsed list"
    );
    let selected = cx.read(|cx| app.read(cx).selected_thread_for_test().map(str::to_owned));

    focus_sidebar_row(cx, window, &app, &rows[0]);
    assert_eq!(
        focused_sidebar_row(cx, window, &app).as_deref(),
        Some(rows[0].as_str())
    );
    press(cx, window, "down");
    assert_eq!(
        focused_sidebar_row(cx, window, &app).as_deref(),
        Some(rows[1].as_str()),
        "ArrowDown moves to the next row"
    );
    press(cx, window, "up");
    press(cx, window, "up");
    assert_eq!(
        focused_sidebar_row(cx, window, &app).as_deref(),
        Some(rows[0].as_str()),
        "ArrowUp stops at the first row"
    );
    press(cx, window, "end");
    assert_eq!(
        focused_sidebar_row(cx, window, &app).as_deref(),
        rows.last().map(String::as_str),
        "End goes to the last row"
    );
    press(cx, window, "down");
    assert_eq!(
        focused_sidebar_row(cx, window, &app).as_deref(),
        rows.last().map(String::as_str),
        "ArrowDown stops at the last row"
    );
    press(cx, window, "home");
    assert_eq!(
        focused_sidebar_row(cx, window, &app).as_deref(),
        Some(rows[0].as_str()),
        "Home goes to the first row"
    );
    assert_eq!(
        cx.read(|cx| app.read(cx).selected_thread_for_test().map(str::to_owned)),
        selected,
        "moving the keyboard opens nothing"
    );
}

#[gpui_kit::test]
fn the_settled_shelf_expands_before_its_rows_take_the_keyboard(cx: &mut TestAppContext) {
    let (window, app) = mount_kitchen_sink(cx);
    focus_sidebar_row(cx, window, &app, "shelf:settled");
    assert!(!cx.read(|cx| app.read(cx).settled_shelf_open_for_test()));
    assert!(!sidebar_rows(cx, &app).contains(&"thread-settled-1".to_owned()));

    press(cx, window, "left");
    assert!(
        !cx.read(|cx| app.read(cx).settled_shelf_open_for_test()),
        "ArrowLeft on a collapsed shelf has nowhere to go"
    );
    press(cx, window, "right");
    assert!(
        cx.read(|cx| app.read(cx).settled_shelf_open_for_test()),
        "ArrowRight expands a collapsed shelf"
    );
    assert_eq!(
        focused_sidebar_row(cx, window, &app).as_deref(),
        Some("shelf:settled")
    );
    press(cx, window, "right");
    assert_eq!(
        focused_sidebar_row(cx, window, &app).as_deref(),
        Some("thread-settled-1"),
        "ArrowRight on an expanded shelf enters its first row"
    );
    press(cx, window, "left");
    assert_eq!(
        focused_sidebar_row(cx, window, &app).as_deref(),
        Some("shelf:settled"),
        "ArrowLeft goes back to the shelf"
    );
    press(cx, window, "left");
    assert!(
        !cx.read(|cx| app.read(cx).settled_shelf_open_for_test()),
        "ArrowLeft collapses an expanded shelf"
    );
    press(cx, window, "enter");
    assert!(
        cx.read(|cx| app.read(cx).settled_shelf_open_for_test()),
        "Enter toggles the shelf"
    );

    // The row that has the keyboard hides with the shelf; the shelf takes the keyboard.
    focus_sidebar_row(cx, window, &app, "thread-settled-1");
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.toggle_settled_shelf(cx);
        });
    });
    let _ = cx.update_window(window, |_, window, cx| {
        window.render_frame(cx);
        window.render_frame(cx);
        window.render_frame(cx);
    });
    assert_eq!(
        focused_sidebar_row(cx, window, &app).as_deref(),
        Some("shelf:settled"),
        "a row that went away hands the keyboard to its parent"
    );
}

#[gpui_kit::test]
fn enter_opens_the_focused_thread_and_f2_renames_it(cx: &mut TestAppContext) {
    let (window, app) = mount_kitchen_sink(cx);
    focus_sidebar_row(cx, window, &app, "thread-waiting");
    press(cx, window, "f2");
    assert_eq!(
        cx.read(|cx| app.read(cx).renaming_thread_for_test().map(str::to_owned))
            .as_deref(),
        Some("thread-waiting"),
        "F2 renames the focused thread"
    );
    cx.update(|cx| app.update(cx, |app, cx| app.cancel_thread_rename(cx)));

    focus_sidebar_row(cx, window, &app, "thread-failed");
    press(cx, window, "enter");
    assert_eq!(
        cx.read(|cx| app.read(cx).selected_thread_for_test().map(str::to_owned))
            .as_deref(),
        Some("thread-failed"),
        "Enter opens the focused thread"
    );
}

#[gpui_kit::test]
fn the_thread_menu_takes_the_arrow_keys(cx: &mut TestAppContext) {
    let (window, app) = mount_kitchen_sink(cx);
    let highlight =
        |cx: &mut TestAppContext| cx.read(|cx| app.read(cx).thread_menu_highlight_for_test());
    focus_sidebar_row(cx, window, &app, "thread-selected");
    press(cx, window, "shift-f10");
    assert!(
        cx.read(|cx| app.read(cx).thread_menu_open_for_test()),
        "Shift+F10 opens the menu below the row"
    );
    assert_eq!(
        highlight(cx).as_deref(),
        Some("Pin thread"),
        "a menu opened from the keyboard starts on its first action"
    );

    press(cx, window, "down");
    assert_eq!(highlight(cx).as_deref(), Some("Settle thread"));
    press(cx, window, "up");
    press(cx, window, "up");
    assert_eq!(
        highlight(cx).as_deref(),
        Some("Delete"),
        "ArrowUp wraps from the first action to the last"
    );
    press(cx, window, "home");
    assert_eq!(highlight(cx).as_deref(), Some("Pin thread"));

    // Down to `Copy`, then into its submenu and back out.
    for _ in 0..12 {
        if highlight(cx).as_deref() == Some("Copy") {
            break;
        }
        press(cx, window, "down");
    }
    assert_eq!(highlight(cx).as_deref(), Some("Copy"));
    press(cx, window, "right");
    assert!(
        cx.read(|cx| app.read(cx).thread_menu_copy_open_for_test()),
        "ArrowRight opens the submenu"
    );
    assert_eq!(highlight(cx).as_deref(), Some("Path"));
    press(cx, window, "down");
    assert_eq!(highlight(cx).as_deref(), Some("Branch"));
    press(cx, window, "left");
    assert!(!cx.read(|cx| app.read(cx).thread_menu_copy_open_for_test()));
    assert_eq!(
        highlight(cx).as_deref(),
        Some("Copy"),
        "ArrowLeft closes the submenu and goes back to its row"
    );
    press(cx, window, "right");
    press(cx, window, "escape");
    assert!(
        cx.read(|cx| app.read(cx).thread_menu_open_for_test()),
        "Escape closes the submenu first"
    );
    assert!(!cx.read(|cx| app.read(cx).thread_menu_copy_open_for_test()));

    // `Enter` on the submenu's `Path` copies it and closes the menu.
    press(cx, window, "right");
    press(cx, window, "enter");
    assert!(
        !cx.read(|cx| app.read(cx).thread_menu_open_for_test()),
        "Enter runs the highlighted action and closes the menu"
    );
    assert_eq!(
        cx.read(|cx| cx.read_from_clipboard().and_then(|item| item.text()))
            .as_deref(),
        Some("/tmp/conn-gpui-parity")
    );
    assert_eq!(
        focused_sidebar_row(cx, window, &app).as_deref(),
        Some("thread-selected"),
        "the keyboard goes back to the row that opened the menu"
    );

    press(cx, window, "shift-f10");
    press(cx, window, "escape");
    assert!(
        !cx.read(|cx| app.read(cx).thread_menu_open_for_test()),
        "Escape closes the menu"
    );
    assert_eq!(
        focused_sidebar_row(cx, window, &app).as_deref(),
        Some("thread-selected")
    );
}

#[gpui_kit::test]
fn the_draft_menu_takes_the_arrow_keys(cx: &mut TestAppContext) {
    let (window, app) = mount_app(cx);
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.set_shell(two_project_shell(), cx);
            app.set_thread_for_test("thread-selected".to_owned(), kitchen_sink_thread(), cx);
        });
    });
    let _ = cx.update_window(window, |_, window, cx| {
        app.update(cx, |app, cx| {
            app.open_project_draft("proj-other".to_owned(), Some(window), cx);
        });
    });
    type_into_composer(cx, window, &app, "menu draft");
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.select_thread("thread-selected".to_owned(), cx);
        });
    });
    let _ = cx.update_window(window, |_, window, cx| {
        window.render_frame(cx);
        window.render_frame(cx);
    });
    let draft = sidebar_rows(cx, &app)
        .into_iter()
        .find(|key| key.starts_with("draft:"))
        .expect("the typed draft has a row");
    focus_sidebar_row(cx, window, &app, &draft);
    press(cx, window, "shift-f10");
    let highlight = cx.read(|cx| app.read(cx).thread_menu_highlight_for_test());
    assert_eq!(highlight.as_deref(), Some("Copy"));
    press(cx, window, "down");
    press(cx, window, "down");
    assert_eq!(
        cx.read(|cx| app.read(cx).thread_menu_highlight_for_test())
            .as_deref(),
        Some("Discard draft")
    );
    press(cx, window, "enter");
    assert!(
        !cx.read(|cx| app.read(cx).thread_menu_open_for_test()),
        "Enter on Discard draft closes the menu"
    );
    let _ = cx.update_window(window, |_, window, cx| {
        assert!(
            !has_label(window, cx, "menu draft, Unsent draft, orbit"),
            "the draft is discarded"
        );
        assert!(has_label(window, cx, "Undo discard"), "and can be undone");
    });
    assert!(
        focused_sidebar_row(cx, window, &app).is_none()
            || sidebar_rows(cx, &app)
                .contains(&focused_sidebar_row(cx, window, &app).unwrap_or_default()),
        "the keyboard is on a row that is still there"
    );
}

#[gpui_kit::test]
fn command_z_undoes_a_discard_until_another_key_is_pressed(cx: &mut TestAppContext) {
    let (window, app) = mount_app(cx);
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.set_shell(kitchen_sink_shell(), cx);
            app.set_thread_for_test(
                "thread-pinned".to_owned(),
                ThreadState::new("thread-pinned"),
                cx,
            );
        });
    });
    type_into_composer(cx, window, &app, "reply I have not sent");
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.set_thread_for_test(
                "thread-selected".to_owned(),
                ThreadState::new("thread-selected"),
                cx,
            );
        });
    });
    let _ = cx.update_window(window, |_, window, cx| {
        window.render_frame(cx);
        window.render_frame(cx);
    });
    let discard = |cx: &mut TestAppContext| {
        let at = match cx.update_window(window, |_, window, cx| {
            center_by_label(window, cx, "Discard draft")
        }) {
            Ok(pt) => pt,
            Err(err) => panic!("failed to locate the discard button: {err}"),
        };
        let _ = cx.update_window(window, |_, window, cx| {
            window.pointer_move(at, None, cx);
            window.pointer_down(at, MouseButton::Left, cx);
            window.pointer_up(at, MouseButton::Left, cx);
            window.render_frame(cx);
            window.render_frame(cx);
        });
    };
    let pen = |cx: &mut TestAppContext| {
        cx.update_window(window, |_, window, cx| {
            has_label(window, cx, "Unsent draft")
        })
        .unwrap_or(false)
    };
    let notice = |cx: &mut TestAppContext| {
        cx.update_window(window, |_, window, cx| {
            has_label(window, cx, "Undo discard")
        })
        .unwrap_or(false)
    };

    // The keyboard is on the page body: `⌘Z` undoes the discard.
    assert!(pen(cx));
    discard(cx);
    assert!(!pen(cx) && notice(cx), "the discard shows its notice");
    press(cx, window, "cmd-z");
    assert!(pen(cx), "⌘Z brings the input back");
    assert!(!notice(cx), "and the notice goes");

    // Inside the composer a new notice owns `⌘Z` ...
    let chat = cx.read(|cx| app.read(cx).chat_for_test());
    let focus_composer = |cx: &mut TestAppContext| {
        let _ = cx.update_window(window, |_, window, cx| {
            chat.update(cx, |chat, cx| chat.focus_composer(window, cx));
            window.render_frame(cx);
        });
    };
    discard(cx);
    focus_composer(cx);
    press(cx, window, "cmd-z");
    assert!(pen(cx), "a new notice owns ⌘Z even in the composer");

    // ... until another key is pressed; then the composer keeps its own undo.
    discard(cx);
    focus_composer(cx);
    press(cx, window, "a");
    press(cx, window, "cmd-z");
    assert!(
        !pen(cx) && notice(cx),
        "after another key ⌘Z belongs to the text field"
    );
}

#[gpui_kit::test]
fn a_deleted_threads_unsent_input_is_forgotten(cx: &mut TestAppContext) {
    let (window, app) = mount_app(cx);
    let dir =
        std::env::temp_dir().join(format!("conn-forget-ui-{}", crate::drafts::new_draft_id()));
    let path = dir.join("drafts.json");
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.set_drafts_path_for_test(path.clone());
            app.set_shell(kitchen_sink_shell(), cx);
            app.set_thread_for_test(
                "thread-pinned".to_owned(),
                ThreadState::new("thread-pinned"),
                cx,
            );
        });
    });
    type_into_composer(cx, window, &app, "typed in a thread that is deleted");
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.set_thread_for_test(
                "thread-selected".to_owned(),
                ThreadState::new("thread-selected"),
                cx,
            );
            app.settle_drafts_for_test(cx);
        });
    });
    let saved = std::fs::read_to_string(&path).expect("the drafts file is written");
    assert!(saved.contains("typed in a thread that is deleted"));

    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.forget_thread_draft_for_test("thread-pinned", cx);
        });
    });
    let _ = cx.update_window(window, |_, window, cx| {
        window.render_frame(cx);
        window.render_frame(cx);
        assert!(
            !has_label(window, cx, "Unsent draft"),
            "the deleted thread's pen mark is gone"
        );
    });
    let saved = std::fs::read_to_string(&path).expect("the drafts file is rewritten");
    assert!(
        !saved.contains("typed in a thread that is deleted"),
        "the deleted thread's input leaves drafts.json"
    );
    let _ = std::fs::remove_dir_all(dir);
}

#[gpui_kit::test]
fn tab_closes_the_thread_menu_and_goes_on_from_its_row(cx: &mut TestAppContext) {
    let (window, app) = mount_kitchen_sink(cx);
    let rows = sidebar_rows(cx, &app);
    focus_sidebar_row(cx, window, &app, &rows[0]);
    press(cx, window, "shift-f10");
    assert!(cx.read(|cx| app.read(cx).thread_menu_open_for_test()));
    press(cx, window, "tab");
    assert!(
        !cx.read(|cx| app.read(cx).thread_menu_open_for_test()),
        "Tab closes the menu"
    );
    assert_eq!(
        focused_sidebar_row(cx, window, &app).as_deref(),
        Some(rows[1].as_str()),
        "and moves on to the row after the one that opened it"
    );
}

fn search_highlight(cx: &mut TestAppContext, app: &Entity<ConnApp>) -> Option<String> {
    cx.read(|cx| app.read(cx).search_highlight_for_test(cx))
}

#[gpui_kit::test]
fn the_search_box_works_its_results_with_the_arrow_keys(cx: &mut TestAppContext) {
    let (window, app) = mount_kitchen_sink(cx);
    search_for(cx, window, &app, "thread");
    let results = cx.read(|cx| app.read(cx).search_results_for_test(cx));
    assert_eq!(
        results.first().map(String::as_str),
        Some("thread-pinned"),
        "pinned results lead (results: {results:?})"
    );
    assert_eq!(
        results.last().map(String::as_str),
        Some("thread-settled-1"),
        "settled threads are results too, with the shelf collapsed (results: {results:?})"
    );
    assert_eq!(
        search_highlight(cx, &app).as_deref(),
        Some("thread-pinned"),
        "the first result starts highlighted"
    );

    press(cx, window, "down");
    assert_eq!(
        search_highlight(cx, &app).as_deref(),
        Some(results[1].as_str()),
        "ArrowDown highlights the next result"
    );
    press(cx, window, "up");
    press(cx, window, "up");
    assert_eq!(
        search_highlight(cx, &app).as_deref(),
        results.last().map(String::as_str),
        "ArrowUp wraps from the first result to the last"
    );
    press(cx, window, "down");
    assert_eq!(
        search_highlight(cx, &app).as_deref(),
        Some("thread-pinned"),
        "ArrowDown wraps from the last result to the first"
    );
    assert!(
        cx.update_window(window, |_, window, cx| {
            has_label(window, cx, "Thread search results")
        })
        .unwrap_or(false),
        "the results are a listbox for VoiceOver"
    );

    // `Enter` opens the highlighted result and ends the search.
    press(cx, window, "down");
    let highlighted = search_highlight(cx, &app);
    press(cx, window, "enter");
    assert_eq!(
        cx.read(|cx| app.read(cx).selected_thread_for_test().map(str::to_owned)),
        highlighted,
        "Enter opens the highlighted result"
    );
    assert_eq!(
        cx.read(|cx| app.read(cx).search_text_for_test(cx)),
        "",
        "and the search ends"
    );
}

#[gpui_kit::test]
fn escape_clears_the_search_and_a_search_with_no_results_has_nothing_to_walk(
    cx: &mut TestAppContext,
) {
    let (window, app) = mount_kitchen_sink(cx);
    search_for(cx, window, &app, "no thread has this");
    assert_eq!(search_highlight(cx, &app), None);
    let selected = cx.read(|cx| app.read(cx).selected_thread_for_test().map(str::to_owned));
    press(cx, window, "down");
    press(cx, window, "enter");
    assert_eq!(
        cx.read(|cx| app.read(cx).selected_thread_for_test().map(str::to_owned)),
        selected,
        "Enter opens nothing without results"
    );
    assert!(
        cx.update_window(window, |_, window, cx| {
            has_label(window, cx, "Clear thread search")
        })
        .unwrap_or(false),
        "the clear button has a name"
    );
    press(cx, window, "escape");
    assert_eq!(
        cx.read(|cx| app.read(cx).search_text_for_test(cx)),
        "",
        "Escape clears a search that has no results"
    );
}

#[gpui_kit::test]
fn command_shift_brackets_open_the_thread_above_or_below_and_stop_at_the_ends(
    cx: &mut TestAppContext,
) {
    let (window, app) = mount_kitchen_sink(cx);
    let order = cx.read(|cx| app.read(cx).traversal_ids_for_test());
    assert_eq!(
        order.first().map(String::as_str),
        Some("thread-pinned"),
        "pinned first (order: {order:?})"
    );
    assert!(
        !order.iter().any(|id| id == "thread-settled-1"),
        "a collapsed shelf is not walked (order: {order:?})"
    );
    let open = |cx: &mut TestAppContext| {
        cx.read(|cx| app.read(cx).selected_thread_for_test().map(str::to_owned))
    };
    assert_eq!(open(cx).as_deref(), Some("thread-selected"));
    let at = order
        .iter()
        .position(|id| id == "thread-selected")
        .unwrap_or(0);

    // Nothing has the keyboard yet.
    press(cx, window, "cmd-shift-]");
    assert_eq!(
        open(cx).as_deref(),
        order.get(at + 1).map(String::as_str),
        "⌘⇧] opens the next thread"
    );
    // Then the root has it, as it does once a click or a closed menu hands it back.
    let _ = cx.update_window(window, |_, window, cx| {
        let root = app.read(cx).root_focus_for_test();
        window.focus(&root, cx);
    });
    press(cx, window, "cmd-shift-[");
    assert_eq!(
        open(cx).as_deref(),
        Some("thread-selected"),
        "⌘⇧[ goes back"
    );

    for _ in 0..order.len() {
        press(cx, window, "cmd-shift-[");
    }
    assert_eq!(
        open(cx).as_deref(),
        Some("thread-pinned"),
        "⌘⇧[ stops at the first thread, with no wrap"
    );
    for _ in 0..=order.len() {
        press(cx, window, "cmd-shift-]");
    }
    assert_eq!(
        open(cx).as_deref(),
        order.last().map(String::as_str),
        "⌘⇧] stops at the last thread, with no wrap"
    );
}

#[gpui_kit::test]
fn a_settled_thread_shows_its_notice_and_command_z_takes_it_back_until_something_else_changes_it(
    cx: &mut TestAppContext,
) {
    let (window, app) = mount_kitchen_sink(cx);
    let notice = |cx: &mut TestAppContext, label: &str| {
        cx.update_window(window, |_, window, cx| has_label(window, cx, label))
            .unwrap_or(false)
    };
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.offer_settle_undo_for_test("thread-failed", cx);
            app.offer_settle_undo_for_test("thread-waiting", cx);
        });
    });
    render_twice(cx, window);
    assert!(
        notice(cx, "Settled 2 threads, ⌘Z to undo"),
        "settles stack in one notice"
    );
    assert!(notice(cx, "Undo settle"), "its button names what it undoes");

    // Pinning a thread ends the claim on its settle (`sendPin`).
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.pin_thread("thread-waiting".to_owned(), true, cx)
        });
    });
    render_twice(cx, window);
    assert!(
        notice(cx, "Settled 1 thread, ⌘Z to undo"),
        "the pinned thread left the notice"
    );

    // With no server to take the commands, the undo says so.
    press(cx, window, "cmd-z");
    assert!(
        notice(cx, "Failed to undo settle."),
        "⌘Z undoes the settle, and a refused one says why"
    );
    assert!(!notice(cx, "Undo settle"), "the notice is gone");
}

#[gpui_kit::test]
fn command_digits_open_the_thread_at_that_place_of_the_walk(cx: &mut TestAppContext) {
    let (window, app) = mount_kitchen_sink(cx);
    let order = cx.read(|cx| app.read(cx).traversal_ids_for_test());
    assert!(
        order.len() >= 5,
        "five threads to jump to (order: {order:?})"
    );

    press(cx, window, "cmd-1");
    assert_eq!(open_thread(cx, &app).as_deref(), Some(order[0].as_str()));
    press(cx, window, "cmd-3");
    assert_eq!(open_thread(cx, &app).as_deref(), Some(order[2].as_str()));
    press(cx, window, "cmd-9");
    assert_eq!(
        open_thread(cx, &app).as_deref(),
        Some(order[2].as_str()),
        "a place with no thread does nothing"
    );
    press(cx, window, "cmd-shift-1");
    press(cx, window, "1");
    assert_eq!(
        open_thread(cx, &app).as_deref(),
        Some(order[2].as_str()),
        "only ⌘ and a digit jump"
    );

    // The keys work from the search box too, and jump in the order the walk has, not the
    // order of the results.
    search_for(cx, window, &app, "thread");
    press(cx, window, "cmd-2");
    assert_eq!(open_thread(cx, &app).as_deref(), Some(order[1].as_str()));
}

#[gpui_kit::test]
fn holding_command_numbers_the_rows_after_a_beat(cx: &mut TestAppContext) {
    let (window, app) = mount_kitchen_sink(cx);
    let order = cx.read(|cx| app.read(cx).traversal_ids_for_test());
    // GPUI sends a modifier change to the focused element's handlers, so something has the
    // keyboard, as it does after any click. The window has to be active too: activating one
    // resets the modifiers it knows.
    let _ = cx.update_window(window, |_, window, cx| {
        let root = app.read(cx).root_focus_for_test();
        window.focus(&root, cx);
    });
    cx.run_until_parked();
    render_twice(cx, window);
    assert!(!labelled(cx, window, "⌘1"), "no numbers before ⌘ is held");

    hold(cx, window, command());
    cx.executor().advance_clock(Duration::from_millis(150));
    cx.run_until_parked();
    render_twice(cx, window);
    assert!(
        !labelled(cx, window, "⌘1"),
        "a quick ⌘ shortcut never flashes the numbers"
    );

    cx.executor().advance_clock(Duration::from_millis(100));
    cx.run_until_parked();
    render_twice(cx, window);
    for number in 1..=order.len().min(5) {
        assert!(
            labelled(cx, window, &format!("⌘{number}")),
            "row {number} wears its number once ⌘ has been held 200ms"
        );
    }
    assert!(!labelled(cx, window, "⌘6"), "only rows that exist have one");

    // Another modifier is another shortcut, and releasing hides the numbers at once.
    hold(
        cx,
        window,
        gpui_kit::Modifiers {
            shift: true,
            ..command()
        },
    );
    render_twice(cx, window);
    assert!(!labelled(cx, window, "⌘1"), "⌘⇧ is not the jump shortcut");
    hold(cx, window, command());
    cx.executor().advance_clock(Duration::from_millis(250));
    cx.run_until_parked();
    render_twice(cx, window);
    assert!(labelled(cx, window, "⌘1"));
    hold(cx, window, gpui_kit::Modifiers::default());
    render_twice(cx, window);
    assert!(!labelled(cx, window, "⌘1"), "released");
}

#[gpui_kit::test]
fn the_unpin_and_settle_notices_stack_by_kind_and_undo_names_what_failed(cx: &mut TestAppContext) {
    let (window, app) = mount_kitchen_sink(cx);
    for thread in ["thread-failed", "thread-waiting"] {
        cx.update(|cx| {
            app.update(cx, |app, cx| app.offer_unpin_undo_for_test(thread, cx));
        });
        render_twice(cx, window);
    }
    assert!(
        labelled(cx, window, "Unpinned 2 threads, ⌘Z to undo"),
        "unpins stack in one notice"
    );
    assert!(labelled(cx, window, "Undo unpin"));

    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.offer_settle_undo_for_test("thread-waiting", cx)
        });
    });
    render_twice(cx, window);
    assert!(
        labelled(cx, window, "Settled 1 thread, ⌘Z to undo"),
        "a different kind starts its own notice"
    );

    // With no server to take the commands, each undo says what failed.
    press(cx, window, "cmd-z");
    assert!(labelled(cx, window, "Failed to undo settle."));
    for _ in 0..4 {
        cx.executor().advance_clock(Duration::from_secs(6));
        cx.run_until_parked();
    }
    render_twice(cx, window);
    assert!(!labelled(cx, window, "Failed to undo settle."));
}

#[gpui_kit::test]
fn command_click_picks_threads_and_the_menu_acts_on_all_of_them(cx: &mut TestAppContext) {
    let (window, app) = mount_kitchen_sink(cx);
    let picked = |cx: &mut TestAppContext| cx.read(|cx| app.read(cx).thread_selection_for_test());

    hold(cx, window, command());
    click_row(cx, window, "Failed thread card", MouseButton::Left);
    click_row(cx, window, "Thread awaiting approval", MouseButton::Left);
    hold(cx, window, gpui_kit::Modifiers::default());
    assert_eq!(
        picked(cx),
        ["thread-failed", "thread-waiting"],
        "⌘-click picks, in the order picked"
    );
    assert_eq!(
        open_thread(cx, &app).as_deref(),
        Some("thread-selected"),
        "and opens nothing"
    );

    // A right-click on a picked row opens the bulk menu.
    click_row(cx, window, "Failed thread card", MouseButton::Right);
    for label in [
        "Settle (2)",
        "Regenerate titles (2)",
        "Mark unread (2)",
        "Delete (2)",
    ] {
        assert!(labelled(cx, window, label), "the bulk menu has `{label}`");
    }
    assert!(
        !labelled(cx, window, "Rename thread"),
        "and none of the single-thread rows"
    );
    press(cx, window, "escape");
    assert!(!cx.read(|cx| app.read(cx).thread_menu_open_for_test()));

    // Shift-click picks from the last thread picked to this one.
    hold(
        cx,
        window,
        gpui_kit::Modifiers {
            shift: true,
            ..gpui_kit::Modifiers::default()
        },
    );
    click_row(
        cx,
        window,
        "Unselected background working thread",
        MouseButton::Left,
    );
    hold(cx, window, gpui_kit::Modifiers::default());
    assert_eq!(
        picked(cx),
        ["thread-failed", "thread-waiting", "thread-working-bg"],
        "the range from the anchor joins"
    );
    click_row(cx, window, "Failed thread card", MouseButton::Right);
    assert!(labelled(cx, window, "Settle (3)"));
    press(cx, window, "escape");

    // The menu of a thread that is not picked is its own, and a plain click ends the selection.
    click_row(cx, window, "Pinned active thread", MouseButton::Right);
    assert!(labelled(cx, window, "Rename thread"));
    press(cx, window, "escape");
    click_row(cx, window, "Pinned active thread", MouseButton::Left);
    assert!(picked(cx).is_empty(), "opening a thread ends the selection");
    assert_eq!(open_thread(cx, &app).as_deref(), Some("thread-pinned"));
}

#[gpui_kit::test]
fn search_results_are_slim_options_that_take_no_tab_stop(cx: &mut TestAppContext) {
    let (window, app) = mount_kitchen_sink(cx);
    assert!(!sidebar_rows(cx, &app).is_empty());
    search_for(cx, window, &app, "thread");
    assert!(
        sidebar_rows(cx, &app).is_empty(),
        "no result is a row the keyboard can reach (tabIndex -1)"
    );
    assert!(
        labelled(cx, window, "Failed thread card, conn-gpui"),
        "a result is named by its title and project"
    );
    let results = cx.read(|cx| app.read(cx).search_results_for_test(cx));
    assert!(
        results.contains(&"thread-settled-1".to_owned()),
        "settled threads are results"
    );
    assert!(
        !labelled(cx, window, "Settle thread"),
        "a result has no hover controls, the card's settle button among them"
    );
    // Clicking a result opens it, and the keyboard stays in the box.
    click_row(
        cx,
        window,
        "Failed thread card, conn-gpui",
        MouseButton::Left,
    );
    assert_eq!(open_thread(cx, &app).as_deref(), Some("thread-failed"));
    assert_eq!(cx.read(|cx| app.read(cx).search_text_for_test(cx)), "");
}

#[gpui_kit::test]
fn keys_typed_while_an_input_method_composes_belong_to_it(cx: &mut TestAppContext) {
    let (window, app) = mount_kitchen_sink(cx);
    search_for(cx, window, &app, "thr");
    let before = search_highlight(cx, &app);
    assert!(before.is_some(), "the search has results");
    let _ = cx.update_window(window, |_, window, cx| {
        app.update(cx, |app, cx| {
            app.compose_in_search_for_test("e", window, cx)
        });
    });
    render_twice(cx, window);

    press(cx, window, "down");
    assert_eq!(
        search_highlight(cx, &app),
        before,
        "ArrowDown picks a candidate, it does not move the highlight"
    );
    press(cx, window, "enter");
    assert_eq!(
        open_thread(cx, &app).as_deref(),
        Some("thread-selected"),
        "Enter commits the composition, it does not open a result"
    );
    press(cx, window, "escape");
    assert!(
        !cx.read(|cx| app.read(cx).search_text_for_test(cx))
            .is_empty(),
        "Escape cancels the composition, it does not clear the search"
    );
}
