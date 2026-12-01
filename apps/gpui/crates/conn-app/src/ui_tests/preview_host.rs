//! The preview host through the app: browser tabs register with their thread's server as they
//! open, stay registered when another thread shows, release on close, and register again after
//! a reconnect.

use std::sync::Arc;
use std::time::{Duration, Instant};

use conn_state::PanelSurface;
use gpui_kit::test::TestWindowExt as _;
use gpui_kit::{AppContext as _, TestAppContext};

use super::mount_two_thread_app;
use crate::preview_host::EnvConnection;
use crate::preview_host::tests::FakeServer;

/// Polls (the host works on the app's Tokio runtime) until `condition` holds.
fn wait_for(what: &str, condition: impl Fn() -> bool) {
    let began = Instant::now();
    while !condition() {
        assert!(
            began.elapsed() < Duration::from_secs(10),
            "timed out waiting for {what}"
        );
        std::thread::sleep(Duration::from_millis(10));
    }
}

#[gpui_kit::test]
fn browser_tabs_register_per_thread_and_follow_the_connection(cx: &mut TestAppContext) {
    let (window, app) = mount_two_thread_app(cx);
    let frames = |cx: &mut TestAppContext| {
        for _ in 0..3 {
            let _ = cx.update_window(window, |_, w, cx| w.render_frame(cx));
            cx.run_until_parked();
        }
    };
    let server = Arc::new(FakeServer::default());
    let environment = cx.update(|cx| {
        app.read(cx)
            .panel_owner_for_test("thread-selected")
            .environment
    });
    let link = |connected: bool| EnvConnection {
        environment: environment.clone(),
        api: server.clone(),
        connection: None,
        connected,
    };
    let browser_id = |surface: &PanelSurface| match surface {
        PanelSurface::Browser(id) => *id,
        other => panic!("{other:?} is not a browser tab"),
    };

    // A tab opens on thread A: it registers under a record the server made for that thread.
    cx.update(|cx| app.update(cx, |app, cx| app.select_thread("thread-selected", cx)));
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.set_preview_envs_for_test(vec![link(true)], cx);
            app.open_browser_tab("https://one.example/".into(), false, cx)
        })
    });
    frames(cx);
    wait_for("thread A's registration", || {
        server.registrations().len() == 1
    });
    assert_eq!(server.registrations()[0].0, "thread-selected");
    let one = cx.update(|cx| browser_id(&app.read(cx).right_panel_tabs().tabs()[0]));
    assert_eq!(
        cx.update(|cx| app.read(cx).preview_hosted_for_test()),
        [(one, Some(server.registrations()[0].1.clone()))]
    );

    // Thread B shows with a tab of its own: A's tab stays registered, parked.
    cx.update(|cx| app.update(cx, |app, cx| app.select_thread("thread-other", cx)));
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.add_right_panel_tab(conn_state::RightPanelTab::Browser, cx)
        })
    });
    frames(cx);
    wait_for("thread B's registration", || {
        server.registrations().len() == 2
    });
    assert_eq!(server.registrations()[1].0, "thread-other");
    // The host registers a tab, then opens its request stream: the stream trails the registration.
    wait_for("both tabs' request streams", || server.live_streams() == 2);
    assert!(
        server.closed().is_empty(),
        "a parked thread's tab stays registered"
    );

    // Back on A, closing its tab releases the registration and the record; B's stays.
    cx.update(|cx| app.update(cx, |app, cx| app.select_thread("thread-selected", cx)));
    frames(cx);
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.close_right_panel_tab(&PanelSurface::Browser(one), cx)
        })
    });
    frames(cx);
    wait_for("the close", || server.closed().len() == 1);
    assert_eq!(server.closed()[0], server.registrations()[0].1);
    wait_for("the stream to end", || server.live_streams() == 1);

    // A reconnect: the remaining tab registers again, under the record it already has.
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.set_preview_envs_for_test(vec![link(false)], cx)
        })
    });
    wait_for("the stream to end on disconnect", || {
        server.live_streams() == 0
    });
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.set_preview_envs_for_test(vec![link(true)], cx)
        })
    });
    wait_for("the registration after the reconnect", || {
        server.registrations().len() == 3
    });
    assert_eq!(server.registrations()[2], server.registrations()[1]);
    wait_for("the request stream after the reconnect", || {
        server.live_streams() == 1
    });

    // A thread deleted here takes its tabs, registrations and records with it.
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            let owner = app.panel_owner_for_test("thread-other");
            app.release_thread_panel(&owner, cx)
        })
    });
    frames(cx);
    wait_for("the second close", || server.closed().len() == 2);
    wait_for("the last stream to end", || server.live_streams() == 0);
}

/// Chromium starts on its first use, not at launch: opening threads asks for nothing; a Browser
/// tab asks for it; and an agent's page in a hidden tab, made with no frame drawn, asks for it too.
#[gpui_kit::test]
fn chromium_starts_on_the_first_browser_or_agent_page(cx: &mut TestAppContext) {
    use crate::runtime_warmup::requests;

    let (window, app) = mount_two_thread_app(cx);
    let frames = |cx: &mut TestAppContext| {
        for _ in 0..3 {
            let _ = cx.update_window(window, |_, w, cx| w.render_frame(cx));
            cx.run_until_parked();
        }
    };
    let before = requests();
    cx.update(|cx| app.update(cx, |app, cx| app.select_thread("thread-selected", cx)));
    cx.update(|cx| app.update(cx, |app, cx| app.select_thread("thread-other", cx)));
    frames(cx);
    assert_eq!(requests(), before, "no browser yet: Chromium stays off");

    // An agent opens a page in a background tab. Its page is made without the tab showing.
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.open_browser_tab("https://agent.example/".into(), true, cx)
        })
    });
    let id = cx.update(|cx| {
        app.read(cx)
            .right_panel_tabs()
            .tabs()
            .iter()
            .find_map(|surface| match surface {
                PanelSurface::Browser(id) => Some(*id),
                _ => None,
            })
            .expect("a browser tab")
    });
    let panel = cx.update(|cx| app.read(cx).right_panel_for_test().clone());
    let _ = cx.update_window(window, |_, window, cx| {
        panel.update(cx, |panel, cx| {
            panel.host_browser(id, window, cx);
        });
    });
    assert!(
        requests() > before,
        "the agent's hidden page asks Chromium to start"
    );

    // A Browser tab the user opens asks for it as well.
    let after_agent = requests();
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.open_browser_tab("https://user.example/".into(), false, cx)
        })
    });
    frames(cx);
    assert!(requests() > after_agent, "the shown Browser tab asks too");
}

/// An agent's `preview_open` on a thread the user is not looking at asks for a Browser panel
/// there (`open_desktop_tab`). The tab it makes registers at once, without the thread showing,
/// so the agent drives it instead of falling back to the server's own browser.
#[gpui_kit::test]
fn a_background_threads_new_browser_tab_registers_without_showing(cx: &mut TestAppContext) {
    let (window, app) = mount_two_thread_app(cx);
    let server = Arc::new(FakeServer::default());
    let environment = cx.update(|cx| {
        app.read(cx)
            .panel_owner_for_test("thread-selected")
            .environment
    });
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.select_thread("thread-selected", cx);
            app.set_preview_envs_for_test(
                vec![EnvConnection {
                    environment,
                    api: server.clone(),
                    connection: None,
                    connected: true,
                }],
                cx,
            );
        })
    });
    let request = super::panel_request(serde_json::json!({
        "requestId": "preview-open-1",
        "threadId": "thread-other",
        "panel": "browser",
        "focusWindow": false,
    }));
    let refused = cx
        .update_window(window, |_, window, cx| {
            app.update(cx, |app, cx| {
                app.prepare_background_panel_for_test(&request, window, cx)
            })
        })
        .expect("window");
    assert_eq!(refused, None);
    wait_for("the background thread's registration", || {
        server.registrations().len() == 1
    });
    assert_eq!(server.registrations()[0].0, "thread-other");
    cx.update(|cx| {
        assert_eq!(
            app.read(cx).layout().selected_thread_id.as_deref(),
            Some("thread-selected"),
            "an agent never switches threads"
        );
    });

    // The host's streams end before the test does: the test scheduler refuses late wakeups.
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            let owner = app.panel_owner_for_test("thread-other");
            app.release_thread_panel(&owner, cx)
        })
    });
    wait_for("the close", || server.closed().len() == 1);
    wait_for("the stream to end", || server.live_streams() == 0);
}

/// A web-panel add-on a thread opens registers as its own desktop tab, under a panel id no
/// Browser tab can take, and closing the panel releases the registration and record.
#[gpui_kit::test]
fn a_threads_web_panel_registers_as_a_desktop_tab(cx: &mut TestAppContext) {
    use crate::panels::addons::{PanelAddon, PanelAddonManifest};
    use crate::preview_host::{is_panel_tab, panel_tab_id};

    let (window, app) = mount_two_thread_app(cx);
    let frames = |cx: &mut TestAppContext| {
        for _ in 0..3 {
            let _ = cx.update_window(window, |_, w, cx| w.render_frame(cx));
            cx.run_until_parked();
        }
    };
    let server = Arc::new(FakeServer::default());
    let owner = cx.update(|cx| app.read(cx).panel_owner_for_test("thread-selected"));
    let addon = PanelAddon {
        manifest: PanelAddonManifest {
            id: "gateway-demo".to_owned(),
            name: "Gateway Demo".to_owned(),
            icon: None,
            needs_project: false,
            entry: None,
            url: Some("https://gateway-demo.example/".to_owned()),
            preview_url: None,
            orbit_project: None,
            dev_url: None,
            capabilities: vec!["orbit.gateway".to_owned()],
            tools: Vec::new(),
        },
        root_dir: None,
        entry_rel_path: None,
        synced: false,
        bundled: false,
    };
    let tab = conn_state::RightPanelTab::Addon("gateway-demo".to_owned());
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.select_thread("thread-selected", cx);
            app.right_panel_for_test()
                .update(cx, |panel, _| panel.set_addons_for_test(Arc::from([addon])));
            app.set_preview_envs_for_test(
                vec![EnvConnection {
                    environment: owner.environment.clone(),
                    api: server.clone(),
                    connection: None,
                    connected: true,
                }],
                cx,
            );
            app.add_right_panel_tab(tab.clone(), cx);
        })
    });
    frames(cx);
    wait_for("the panel's registration", || {
        server.registrations().len() == 1
    });
    assert_eq!(server.registrations()[0].0, "thread-selected");
    let id = panel_tab_id(&owner, "gateway-demo");
    assert!(is_panel_tab(id));
    assert_eq!(
        cx.update(|cx| app.read(cx).preview_hosted_for_test()),
        [(id, Some(server.registrations()[0].1.clone()))]
    );

    // Thread B opens the same panel and its single-page app moves on (`pushState`, no load):
    // only B's tab takes the new address, and the host reports it. A's agent still sees the
    // address its own tab last had, not the page B shows.
    let other = cx.update(|cx| app.read(cx).panel_owner_for_test("thread-other"));
    let other_id = panel_tab_id(&other, "gateway-demo");
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.select_thread("thread-other", cx);
            app.add_right_panel_tab(tab.clone(), cx);
        })
    });
    frames(cx);
    wait_for("thread B's panel registration", || {
        server.registrations().len() == 2
    });
    let route = "https://gateway-demo.example/b-route";
    cx.update(|cx| {
        let panel = app.read(cx).right_panel_for_test().clone();
        panel.update(cx, |panel, cx| {
            panel.addon_address_changed_for_test("gateway-demo", route, cx)
        });
    });
    let url_of =
        |cx: &mut TestAppContext, id| cx.update(|cx| app.read(cx).preview_url_for_test(id));
    assert_eq!(url_of(cx, other_id), route);
    assert_eq!(url_of(cx, id), "https://gateway-demo.example/");
    let (a_record, b_record) = (
        server.registrations()[0].1.clone(),
        server.registrations()[1].1.clone(),
    );
    wait_for("B's report of the route", || {
        server.reported(&b_record, route)
    });
    assert!(!server.reported(&a_record, route));

    // Back on A, the page is A's: A's tab takes the route the page shows, with no load, and the
    // host reports it. B's keeps its own last address.
    cx.update(|cx| app.update(cx, |app, cx| app.select_thread("thread-selected", cx)));
    frames(cx);
    assert_eq!(url_of(cx, id), route);
    wait_for("A's report after the switch", || {
        server.reported(&a_record, route)
    });
    let a_route = "https://gateway-demo.example/a-route";
    cx.update(|cx| {
        let panel = app.read(cx).right_panel_for_test().clone();
        panel.update(cx, |panel, cx| {
            panel.addon_address_changed_for_test("gateway-demo", a_route, cx)
        });
    });
    assert_eq!(url_of(cx, id), a_route);
    assert_eq!(url_of(cx, other_id), route);

    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.close_right_panel_tab(&PanelSurface::Kind(tab.clone()), cx)
        })
    });
    frames(cx);
    wait_for("the panel's close", || server.closed().len() == 1);
    assert_eq!(server.closed()[0], server.registrations()[0].1);
    wait_for("its stream to end", || server.live_streams() == 1);

    // No run may outlive the app: B's panel closes too.
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.select_thread("thread-other", cx);
            app.close_right_panel_tab(&PanelSurface::Kind(tab), cx)
        })
    });
    frames(cx);
    wait_for("B's stream to end", || server.live_streams() == 0);
}
