//! Right panel and browser tab tests: the launcher, tab lifetimes and parked browsers.

use conn_client::ClientEvent;
use conn_contract::from_json;
use conn_state::ThreadShell;
use gpui_kit::test::TestWindowExt as _;
use gpui_kit::{AppContext as _, TestAppContext};
use serde_json::json;

use super::{mount_app, mount_two_thread_app, open_thread_browser, press, render_frames};

/// Closing a browser tab releases its browser (and with it the last frame and the Chromium
/// view): no handle keeps the closed panel alive.
#[gpui_kit::test]
fn closing_a_browser_tab_releases_its_browser(cx: &mut TestAppContext) {
    let (window, app) = mount_app(cx);
    let frames = |cx: &mut TestAppContext| {
        for _ in 0..3 {
            let _ = cx.update_window(window, |_, w, cx| w.render_frame(cx));
            cx.run_until_parked();
        }
    };
    for _ in 0..2 {
        cx.update(|cx| {
            app.update(cx, |app, cx| {
                app.add_right_panel_tab(conn_state::RightPanelTab::Browser, cx);
            });
        });
        frames(cx);
    }
    let first = cx.update(|cx| app.read(cx).right_panel_tabs().tabs()[0].clone());
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.select_right_panel_surface(first.clone(), cx)
        })
    });
    frames(cx);
    let conn_state::PanelSurface::Browser(id) = first else {
        panic!("the add menu opens browser tabs");
    };
    let Some(weak) = cx.update(|cx| app.read(cx).browser_weak_for_test(id, cx)) else {
        panic!("the shown tab has a browser");
    };
    cx.update(|cx| app.update(cx, |app, cx| app.close_right_panel_tab(&first, cx)));
    frames(cx);
    assert!(
        weak.upgrade().is_none(),
        "the closed tab's browser is released"
    );
}

/// A link opened in background tab B keeps its address when its opener A closes before B was
/// ever shown: B loads the link, not a blank page.
#[gpui_kit::test]
fn closing_the_opener_keeps_a_background_tabs_link(cx: &mut TestAppContext) {
    let (window, app) = mount_app(cx);
    let frames = |cx: &mut TestAppContext| {
        for _ in 0..3 {
            let _ = cx.update_window(window, |_, w, cx| w.render_frame(cx));
            cx.run_until_parked();
        }
    };
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.add_right_panel_tab(conn_state::RightPanelTab::Browser, cx);
        });
    });
    frames(cx);
    let opener = cx.update(|cx| app.read(cx).right_panel_tabs().tabs()[0].clone());
    const LINK: &str = "http://localhost:3000/docs";
    cx.update(|cx| app.update(cx, |app, cx| app.open_browser_tab(LINK.into(), true, cx)));
    frames(cx);
    let background = cx.update(|cx| app.read(cx).right_panel_tabs().tabs()[1].clone());
    assert_eq!(
        cx.update(|cx| app.read(cx).right_panel_tabs().active().cloned()),
        Some(opener.clone()),
        "a background tab leaves the opener showing"
    );
    cx.update(|cx| app.update(cx, |app, cx| app.close_right_panel_tab(&opener, cx)));
    frames(cx);
    let conn_state::PanelSurface::Browser(id) = background else {
        panic!("the link opens a browser tab");
    };
    let target = cx.update(|cx| app.read(cx).browser_target_for_test(id, cx));
    assert_eq!(target.as_deref(), Some(LINK));
}

/// A link on a page of a thread that is not shown (its agent clicked it) opens its tab in that
/// thread's panel, where the agent can drive it. The shown thread's panel does not change.
#[gpui_kit::test]
fn a_parked_pages_link_opens_its_tab_in_the_pages_thread(cx: &mut TestAppContext) {
    use conn_state::PanelSurface;
    const LINK: &str = "https://docs.example/";
    let (window, app) = mount_two_thread_app(cx);
    let (opener, _) = open_thread_browser(cx, window, &app, "thread-selected");
    let (shown, _) = open_thread_browser(cx, window, &app, "thread-other");
    let shown_tabs =
        |cx: &mut TestAppContext| cx.update(|cx| app.read(cx).right_panel_tabs().tabs().to_vec());
    let before = shown_tabs(cx);

    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.open_browser_tab_from(LINK.into(), false, Some(opener), cx)
        })
    });
    render_frames(cx, window);
    assert_eq!(shown_tabs(cx), before, "the shown thread keeps its tabs");
    cx.update(|cx| {
        assert_eq!(
            app.read(cx).right_panel_tabs().active(),
            Some(&PanelSurface::Browser(shown))
        );
    });

    cx.update(|cx| app.update(cx, |app, cx| app.select_thread("thread-selected", cx)));
    render_frames(cx, window);
    let (tabs, active) = cx.update(|cx| {
        let app = app.read(cx);
        (
            app.right_panel_tabs().browser_ids().collect::<Vec<_>>(),
            app.right_panel_tabs().active().cloned(),
        )
    });
    assert_eq!(tabs.len(), 2, "the link's tab joined the opener's thread");
    let link_tab = tabs[1];
    assert_eq!(active, Some(PanelSurface::Browser(link_tab)));
    let target = cx.update(|cx| app.read(cx).browser_target_for_test(link_tab, cx));
    assert_eq!(target.as_deref(), Some(LINK));
}

/// Each thread has its own browser tabs (`rightPanelStore.byThreadKey`). A tab that does not
/// show keeps its browser, so its page (scroll, form values) is still there when it shows
/// again, after a thread switch or a sibling tab's close. A deleted thread's browsers go.
#[gpui_kit::test]
fn browser_tabs_keep_their_pages_per_thread(cx: &mut TestAppContext) {
    use conn_state::PanelSurface;
    const ONE: &str = "https://one.example/";
    const TWO: &str = "https://two.example/";
    let (window, app) = mount_two_thread_app(cx);
    let frames = |cx: &mut TestAppContext| {
        for _ in 0..3 {
            let _ = cx.update_window(window, |_, w, cx| w.render_frame(cx));
            cx.run_until_parked();
        }
    };
    let tabs =
        |cx: &mut TestAppContext| cx.update(|cx| app.read(cx).right_panel_tabs().tabs().to_vec());
    let browser_id = |surface: &PanelSurface| match surface {
        PanelSurface::Browser(id) => *id,
        other => panic!("{other:?} is not a browser tab"),
    };

    cx.update(|cx| app.update(cx, |app, cx| app.select_thread("thread-selected", cx)));
    for url in [ONE, TWO] {
        cx.update(|cx| app.update(cx, |app, cx| app.open_browser_tab(url.into(), false, cx)));
        frames(cx);
    }
    let a_tabs = tabs(cx);
    let [one, two] = [browser_id(&a_tabs[0]), browser_id(&a_tabs[1])];
    let page_one = cx
        .update(|cx| app.read(cx).browser_weak_for_test(one, cx))
        .expect("the first tab was shown, so it has a browser");

    cx.update(|cx| app.update(cx, |app, cx| app.select_thread("thread-other", cx)));
    frames(cx);
    assert!(tabs(cx).is_empty(), "another thread starts with no tabs");
    assert!(!cx.update(|cx| app.read(cx).layout().right_panel_open));
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.add_right_panel_tab(conn_state::RightPanelTab::Browser, cx)
        })
    });
    frames(cx);
    let b_tab = browser_id(&tabs(cx)[0]);
    assert!(
        ![one, two].contains(&b_tab),
        "browser ids differ across threads"
    );
    let page_b = cx
        .update(|cx| app.read(cx).browser_weak_for_test(b_tab, cx))
        .expect("the shown tab has a browser");

    cx.update(|cx| app.update(cx, |app, cx| app.select_thread("thread-selected", cx)));
    frames(cx);
    assert_eq!(tabs(cx), a_tabs, "thread A gets its tabs back");
    assert!(cx.update(|cx| app.read(cx).layout().right_panel_open));
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.close_right_panel_tab(&PanelSurface::Browser(two), cx)
        })
    });
    frames(cx);
    assert_eq!(
        cx.update(|cx| app.read(cx).browser_weak_for_test(one, cx))
            .and_then(|weak| weak.upgrade())
            .map(|page| page.entity_id()),
        page_one.upgrade().map(|page| page.entity_id()),
        "the first page is the same browser after the switch and the close"
    );
    assert_eq!(
        cx.update(|cx| app.read(cx).browser_target_for_test(one, cx))
            .as_deref(),
        Some(ONE)
    );
    assert!(page_b.upgrade().is_some(), "a hidden thread keeps its page");

    // What a delete made here does once the server took it.
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            let owner = app.panel_owner_for_test("thread-other");
            app.release_thread_panel(&owner, cx)
        })
    });
    frames(cx);
    assert!(
        page_b.upgrade().is_none(),
        "a deleted thread's browser is released"
    );
}

/// `thread.removed` as the TypeScript server sends it for both a delete and an archive.
fn thread_removed(id: &str) -> ClientEvent {
    match from_json(json!({
        "kind": "thread.removed",
        "sequence": 10_000,
        "location": "active",
        "threadId": id,
    })) {
        Ok(item) => ClientEvent::Shell(item),
        Err(err) => panic!("thread.removed failed: {err}"),
    }
}

/// The server's word that `thread` moved to the archive.
fn thread_archived(thread: &ThreadShell) -> ClientEvent {
    thread_updated(thread, "archive")
}

/// `thread.updated` placing `thread` in `location` (`active` brings an archived thread back).
fn thread_updated(thread: &ThreadShell, location: &str) -> ClientEvent {
    let thread = match serde_json::to_value(thread) {
        Ok(value) => value,
        Err(err) => panic!("ThreadShell did not serialize: {err}"),
    };
    match from_json(json!({
        "kind": "thread.updated",
        "sequence": 10_001,
        "location": location,
        "thread": thread,
    })) {
        Ok(item) => ClientEvent::Shell(item),
        Err(err) => panic!("thread.updated failed: {err}"),
    }
}

/// Shell events close no browser tabs. `thread.removed` is what the TypeScript server sends for
/// an archive as well as a delete, and the thread can come back; an archive, a workspace filter
/// and a server switch only change what the shell lists. The browser cap bounds what is left.
#[gpui_kit::test]
fn shell_events_close_no_browser_tabs(cx: &mut TestAppContext) {
    const PAGE: &str = "https://docs.example/";
    let (window, app) = mount_two_thread_app(cx);
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.select_thread("thread-selected", cx);
            app.open_browser_tab(PAGE.into(), false, cx);
        })
    });
    render_frames(cx, window);
    let tabs = cx.update(|cx| app.read(cx).right_panel_tabs().tabs().to_vec());
    let id = cx
        .update(|cx| app.read(cx).right_panel_tabs().browser_ids().last())
        .expect("a browser tab is open");
    let removed = cx
        .update(|cx| app.read(cx).browser_weak_for_test(id, cx))
        .expect("the shown tab has a browser");
    let (_, archived) = open_thread_browser(cx, window, &app, "thread-pinned");
    let (_, filtered) = open_thread_browser(cx, window, &app, "thread-other");
    let (_, shown) = open_thread_browser(cx, window, &app, "thread-waiting");
    let shell_thread = |cx: &mut TestAppContext, id: &str| {
        cx.update(|cx| app.read(cx).shell().find_thread(id).cloned())
            .expect("the thread is listed")
    };
    let (selected, pinned) = (
        shell_thread(cx, "thread-selected"),
        shell_thread(cx, "thread-pinned"),
    );

    // The TypeScript server archives with `thread.removed` (location active), then a restore
    // brings the thread back with `thread.updated`.
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.apply_event_for_test(thread_removed("thread-selected"), cx);
            app.apply_event_for_test(thread_updated(&selected, "active"), cx);
            app.apply_event_for_test(thread_archived(&pinned), cx);
            // The filter hides thread-other's project from the sidebar.
            app.select_workspace(Some("proj-parity".to_owned()), cx);
        })
    });
    render_frames(cx, window);
    assert!(removed.upgrade().is_some(), "thread.removed closes nothing");
    assert!(archived.upgrade().is_some(), "an archive closes nothing");
    assert!(
        filtered.upgrade().is_some(),
        "a workspace filter closes nothing"
    );
    cx.update(|cx| app.update(cx, |app, cx| app.select_thread("thread-selected", cx)));
    render_frames(cx, window);
    assert_eq!(
        cx.update(|cx| app.read(cx).right_panel_tabs().tabs().to_vec()),
        tabs,
        "the restored thread has its tabs"
    );
    assert_eq!(
        cx.update(|cx| app.read(cx).browser_target_for_test(id, cx))
            .as_deref(),
        Some(PAGE),
        "and its page"
    );

    // A server switch empties the shell and the selection.
    cx.update(|cx| app.update(cx, |app, cx| app.switch_server_state_for_test(cx)));
    render_frames(cx, window);
    for (page, what) in [
        (&removed, "restored"),
        (&archived, "archived"),
        (&filtered, "filtered"),
        (&shown, "shown"),
    ] {
        assert!(
            page.upgrade().is_some(),
            "a server switch closes nothing ({what})"
        );
    }
}

/// `Cmd+T` opens the `+` menu, but not while a dialog such as Settings is open: the shortcut
/// leaves the keyboard where it is (`LAUNCHER_SHORTCUT_BLOCKING_LAYERS`).
#[gpui_kit::test]
fn cmd_t_does_nothing_while_settings_is_open(cx: &mut TestAppContext) {
    let (window, app) = mount_two_thread_app(cx);
    let _ = open_thread_browser(cx, window, &app, "thread-selected");
    let menu_open =
        |cx: &mut TestAppContext| cx.update(|cx| app.read(cx).right_panel_add_menu_open_for_test());
    let _ = cx.update_window(window, |_, window, cx| {
        app.update(cx, |app, cx| app.open_settings(window, cx));
        window.render_frame(cx);
    });
    let focused_before = cx
        .update_window(window, |_, window, cx| window.focused(cx))
        .ok()
        .flatten();
    press(cx, window, "cmd-t");
    assert!(!menu_open(cx), "the + menu stays shut behind Settings");
    let focused_after = cx
        .update_window(window, |_, window, cx| window.focused(cx))
        .ok()
        .flatten();
    assert_eq!(focused_after, focused_before, "Settings keeps the keyboard");

    let _ = cx.update_window(window, |_, window, cx| {
        app.update(cx, |app, cx| app.open_settings(window, cx));
        window.render_frame(cx);
    });
    press(cx, window, "cmd-t");
    assert!(
        menu_open(cx),
        "with Settings closed, Cmd+T opens the + menu"
    );
}

/// Browsers parked in tabs that do not show stay live up to a cap; past it the least recently
/// shown one closes. Its tab stays with address and title, and loads the page again when shown.
#[gpui_kit::test]
fn parked_browsers_beyond_the_cap_close_least_recently_shown_first(cx: &mut TestAppContext) {
    let (window, app) = mount_two_thread_app(cx);
    cx.update(|cx| app.update(cx, |app, cx| app.select_thread("thread-selected", cx)));
    // One shown and six parked fill the cap; the eighth tab pushes the first one out.
    let urls: Vec<String> = (1..=8)
        .map(|n| format!("https://page{n}.example/"))
        .collect();
    let mut pages = Vec::new();
    for url in &urls {
        cx.update(|cx| app.update(cx, |app, cx| app.open_browser_tab(url.clone(), false, cx)));
        render_frames(cx, window);
        let id = cx
            .update(|cx| app.read(cx).right_panel_tabs().browser_ids().last())
            .expect("a browser tab is open");
        let page = cx
            .update(|cx| app.read(cx).browser_weak_for_test(id, cx))
            .expect("the shown tab has a browser");
        pages.push((id, page));
    }
    assert!(
        pages[0].1.upgrade().is_none(),
        "the least recently shown browser closed"
    );
    assert!(pages[1..].iter().all(|(_, page)| page.upgrade().is_some()));
    assert_eq!(
        cx.update(|cx| app.read(cx).right_panel_tabs().browser_ids().count()),
        8,
        "every tab stays"
    );
    let (first, _) = pages[0];
    let title = cx.update(|cx| {
        app.read(cx)
            .right_panel_for_test()
            .read(cx)
            .browser_tab_title(first, cx)
    });
    assert_eq!(title, "page1.example", "the closed tab keeps its title");

    // Shown again, it loads its address in a new browser, and the next oldest closes.
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.select_right_panel_surface(conn_state::PanelSurface::Browser(first), cx)
        })
    });
    render_frames(cx, window);
    assert_eq!(
        cx.update(|cx| app.read(cx).browser_target_for_test(first, cx))
            .as_deref(),
        Some(urls[0].as_str())
    );
    assert!(
        pages[1].1.upgrade().is_none(),
        "now the second tab is the oldest"
    );
    assert!(pages[2..].iter().all(|(_, page)| page.upgrade().is_some()));
}
