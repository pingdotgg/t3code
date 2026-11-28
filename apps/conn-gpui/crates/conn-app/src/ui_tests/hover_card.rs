//! Sidebar status dots and thread hover cards.

use conn_contract::from_json;
use conn_state::ShellState;
use gpui_kit::test::{TestEventExt as _, TestQueryExt as _, TestWindowExt as _};
use gpui_kit::{AppContext as _, MouseButton, TestAppContext};
use serde_json::json;

use super::{
    TEST_WINDOW_HEIGHT, ThreadSeedSpec, center_by_label, fixture_server_config, has_label,
    kitchen_sink_shell, kitchen_sink_thread, labelled, make_thread_shell, mount_app,
    orbit_filed_thread,
};

#[gpui_kit::test]
fn sidebar_status_dot_renders_10px_cutout_around_6px_dot(cx: &mut TestAppContext) {
    let (window, app) = mount_app(cx);
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.set_shell(kitchen_sink_shell(), cx);
            // Select a working thread so we assert both selected and unselected rows with dots.
            app.set_thread_for_test("thread-working-bg".to_owned(), kitchen_sink_thread(), cx);
        });
    });

    let _ = cx.update_window(window, |_, window, cx| {
        window.render_frame(cx);
        for thread_id in ["thread-working-bg", "thread-waiting", "thread-failed"] {
            let favicon = window
                .find_by_label(&format!("Thread favicon: {thread_id}"))
                .bounds();
            let cutout = window
                .find_by_label(&format!("Status cutout: {thread_id}"))
                .bounds();
            let width = f32::from(cutout.size.width);
            let height = f32::from(cutout.size.height);
            assert!(
                (width - 10.0).abs() <= 0.5 && (height - 10.0).abs() <= 0.5,
                "{thread_id} status cutout must be 10x10 (6px dot + 2px ring on each side), got {width:.1}x{height:.1}"
            );
            let center_x = f32::from(cutout.center().x);
            let center_y = f32::from(cutout.center().y);
            let expected_x = f32::from(favicon.right());
            let expected_y = f32::from(favicon.top());
            assert!(
                (center_x - expected_x).abs() <= 0.75 && (center_y - expected_y).abs() <= 0.75,
                "{thread_id} cutout center must sit on the icon corner (half-width/half-height) = ({expected_x:.1}, {expected_y:.1}), got ({center_x:.1}, {center_y:.1})"
            );
        }
    });
}

#[gpui_kit::test]
fn thread_hover_card_opens_for_the_hovered_row_and_closes_for_menus(cx: &mut TestAppContext) {
    let (window, app) = mount_app(cx);
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.set_shell(kitchen_sink_shell(), cx);
            app.set_thread_for_test("thread-selected".to_owned(), kitchen_sink_thread(), cx);
        });
    });
    let card = "Thread preview: Pinned active thread";
    assert!(
        !cx.update_window(window, |_, w, cx| has_label(w, cx, card))
            .unwrap_or(true)
    );

    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.open_thread_hover_for_test("thread-pinned", cx)
        });
    });
    assert_eq!(
        cx.read(|cx| app.read(cx).thread_hover.open_for().map(str::to_owned)),
        Some("thread-pinned".to_owned())
    );
    // The first frame measures the row; the card shows once that frame has re-rendered.
    for _ in 0..3 {
        let _ = cx.update_window(window, |_, w, cx| w.render_frame(cx));
        cx.run_until_parked();
    }
    assert!(
        cx.update_window(window, |_, w, cx| has_label(w, cx, card))
            .unwrap_or(false),
        "an open hover state must render the flyout inside the hovered row: {:?}",
        cx.update_window(window, |_, w, cx| {
            w.render_frame(cx);
            w.elements()
                .iter()
                .filter_map(|e| e.label().map(str::to_owned))
                .collect::<Vec<_>>()
        })
    );

    // A right-click opens the Thread Actions menu and must take the flyout down.
    let row_pt = match cx.update_window(window, |_, window, cx| {
        center_by_label(window, cx, "Selected kitchen-sink thread")
    }) {
        Ok(pt) => pt,
        Err(err) => panic!("failed to locate sidebar thread row: {err}"),
    };
    let _ = cx.update_window(window, |_, window, cx| {
        window.pointer_down(row_pt, MouseButton::Right, cx);
        window.pointer_up(row_pt, MouseButton::Right, cx);
        window.render_frame(cx);
    });
    assert!(
        !cx.update_window(window, |_, w, cx| has_label(w, cx, card))
            .unwrap_or(true),
        "opening the thread menu must close the hover flyout"
    );
}

#[test]
fn hover_card_model_lists_only_the_fields_the_thread_has() {
    use conn_contract::OrchestrationV2ProviderFailureClass as FailureClass;

    use conn_state::providers::ModelCatalog;

    use crate::sidebar::hover_card_state::{HoverError, hover_card_model};

    let shell = kitchen_sink_shell();
    let mut thread = shell
        .threads
        .iter()
        .find(|t| t.id == "thread-selected")
        .cloned()
        .expect("kitchen-sink thread");
    let project = shell.project("proj-parity");

    let plain = hover_card_model(&thread, project, None, &ModelCatalog::default());
    assert_eq!(plain.project, "conn-gpui");
    assert_eq!(plain.branch.as_deref(), Some("feat/parity-check"));
    assert_eq!(plain.model, "claude-sonnet-4-6");
    assert_eq!(plain.environment, None);
    assert_eq!(plain.subagents, None);
    assert_eq!(plain.handed_off_from, None);
    assert_eq!(plain.error, None);
    assert!(plain.pull_requests.is_empty());

    thread.subagent_count = Some(2);
    thread.provider_instance_history = Some(Some(vec![
        "codex".to_owned(),
        thread.provider_instance_id.clone(),
    ]));
    thread.last_error = Some(Some("boom".to_owned()));
    thread.last_error_class = Some(Some(FailureClass::UsageLimit));
    let rich = hover_card_model(&thread, project, Some("Mac mini"), &ModelCatalog::default());
    assert_eq!(rich.environment.as_deref(), Some("Mac mini"));
    assert_eq!(rich.subagents, Some(2));
    assert_eq!(rich.handed_off_from.as_deref(), Some("Codex"));
    assert_eq!(rich.error, Some(HoverError::UsageLimit));

    thread.last_error_class = Some(Some(FailureClass::ProviderError));
    assert_eq!(
        hover_card_model(&thread, project, None, &ModelCatalog::default()).error,
        Some(HoverError::Failed)
    );
    thread.last_error = Some(Some("  ".to_owned()));
    assert_eq!(
        hover_card_model(&thread, project, None, &ModelCatalog::default()).error,
        None
    );
}

/// One Claude provider whose models the hover card names the way the composer does.
fn claude_catalog() -> conn_state::providers::ModelCatalog {
    let provider = from_json(json!({
        "instanceId": "claude-default",
        "driver": "claudeAgent",
        "displayName": "Claude",
        "enabled": true,
        "installed": true,
        "status": "ready",
        "auth": {"status": "authenticated"},
        "checkedAt": "2026-11-21T00:00:00Z",
        "models": [{
            "slug": "claude-opus-5-5",
            "name": "Claude Opus 5.5",
            "isCustom": false,
            "capabilities": null
        }],
    }))
    .expect("a provider");
    conn_state::providers::ModelCatalog::from_providers(&[Some(provider)])
}

#[test]
fn hover_card_names_the_model_like_the_composer() {
    use conn_state::providers::ModelCatalog;

    use crate::sidebar::hover_card_state::hover_card_model;

    let mut thread = kitchen_sink_shell()
        .threads
        .iter()
        .find(|t| t.id == "thread-selected")
        .cloned()
        .expect("kitchen-sink thread");
    thread.model_selection.model = serde_json::Value::String("claude-opus-5-5".to_owned());
    let named = hover_card_model(&thread, None, None, &claude_catalog());
    assert_eq!(named.model, "Opus 5.5");
    // A model the catalog lacks keeps its slug.
    let unknown = hover_card_model(&thread, None, None, &ModelCatalog::default());
    assert_eq!(unknown.model, "claude-opus-5-5");
}

/// The row and the hover card show the same project: an Orbit filing (`orbitProject` metadata)
/// first, then the Conn project, else `No project`.
#[gpui_kit::test]
fn hover_card_shows_the_project_the_row_shows(cx: &mut TestAppContext) {
    use crate::sidebar::ThreadProject;
    use crate::sidebar::hover_card_state::hover_card_model;

    let spec = |id: &'static str, project_id: &'static str| ThreadSeedSpec {
        id,
        project_id,
        title: id,
        status: "completed",
        activity_run_status: None,
        pinned_at: None,
        settled_at: None,
        pending_kind: None,
    };
    // A short list, so every row is on screen.
    let parity = kitchen_sink_shell();
    let mut shell = ShellState::from_parts(parity.projects, Vec::new(), Vec::new(), Some(1));
    // Filed in Orbit only: the thread's Conn project is gone, as for a scratch thread.
    let mut orbit_only = make_thread_shell(spec("thread-orbit-only", "proj-gone"));
    orbit_only.orbit_project = Some(Some(conn_contract::OrbitProjectRef {
        id: 12,
        slug: "orbit".to_owned(),
    }));
    // Filed in Orbit and also in a Conn project: the filing wins, as on the row.
    let mut both = make_thread_shell(spec("thread-orbit-both", "proj-parity"));
    both.orbit_project = Some(Some(conn_contract::OrbitProjectRef {
        id: 12,
        slug: "orbit".to_owned(),
    }));
    let conn_only = make_thread_shell(spec("thread-conn-only", "proj-parity"));
    let neither = make_thread_shell(spec("thread-neither", "proj-gone"));
    shell.threads.extend([orbit_only, both, conn_only, neither]);

    let expected = [
        ("thread-orbit-only", "orbit"),
        ("thread-orbit-both", "orbit"),
        ("thread-conn-only", "conn-gpui"),
        ("thread-neither", "No project"),
    ];
    let (window, app) = mount_app(cx);
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.set_shell(shell.clone(), cx);
            app.set_thread_for_test("thread-conn-only".to_owned(), kitchen_sink_thread(), cx);
        })
    });
    for (id, name) in expected {
        let thread = shell.find_thread(id).expect("thread");
        let project = shell.project(&thread.project_id);
        assert_eq!(ThreadProject::of(thread, project).name(), name, "{id}");
        let catalog = conn_state::providers::ModelCatalog::default();
        assert_eq!(
            hover_card_model(thread, project, None, &catalog).project,
            name,
            "{id}: the card model"
        );
        cx.update(|cx| app.update(cx, |app, cx| app.open_thread_hover_for_test(id, cx)));
        // The row is measured, then the card is laid out beside it.
        for _ in 0..3 {
            let _ = cx.update_window(window, |_, w, cx| w.render_frame(cx));
            cx.run_until_parked();
        }
        assert!(
            labelled(cx, window, &format!("Project {name}")),
            "{id}: the card names the project {name}"
        );
    }
}

#[gpui_kit::test]
fn hover_card_shows_the_orbit_project_and_the_model_name_the_composer_shows(
    cx: &mut TestAppContext,
) {
    let (window, app) = mount_app(cx);
    let parity = kitchen_sink_shell();
    let shell = ShellState::from_parts(
        parity.projects,
        vec![orbit_filed_thread()],
        Vec::new(),
        Some(1),
    );
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.set_shell(shell, cx);
            app.set_server_config_for_test(fixture_server_config(), cx);
            app.open_thread_hover_for_test("thread-orbit-filed", cx);
        })
    });
    for _ in 0..3 {
        let _ = cx.update_window(window, |_, w, cx| w.render_frame(cx));
        cx.run_until_parked();
    }
    assert!(labelled(cx, window, "Project orbit"));
    assert!(!labelled(cx, window, "Project No project"));
    assert!(labelled(cx, window, "Model Opus 5.5"));
}

#[gpui_kit::test]
fn thread_hover_card_top_is_level_with_the_hovered_row(cx: &mut TestAppContext) {
    use conn_state::providers::ModelCatalog;

    use crate::sidebar::hover_card_state::{card_height, hover_card_model};

    let (window, app) = mount_app(cx);
    let mut shell = kitchen_sink_shell();
    let prs: Vec<conn_contract::ThreadPullRequestLink> = (0..40)
        .map(|n| {
            from_json(json!({
                "host": "github.com", "repository": "a/b", "number": n,
                "url": "https://example.test/pr", "source": "manual",
                "linkedAt": "2026-11-22T15:00:00.000Z", "snapshot": null, "stack": null
            }))
            .expect("pull request link")
        })
        .collect();
    for thread in shell.threads.iter_mut().filter(|t| t.id == "thread-failed") {
        thread.pull_requests = Some(prs.clone());
    }
    let thread = shell
        .threads
        .iter()
        .find(|t| t.id == "thread-failed")
        .cloned()
        .expect("thread");
    let model = hover_card_model(
        &thread,
        shell.project("proj-parity"),
        None,
        &ModelCatalog::default(),
    );
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.set_shell(shell, cx);
            app.set_thread_for_test("thread-selected".to_owned(), kitchen_sink_thread(), cx);
            app.open_thread_hover_for_test("thread-failed", cx);
        });
    });
    let (row, card) = cx
        .update_window(window, |_, w, cx| {
            for _ in 0..3 {
                w.render_frame(cx);
            }
            (
                w.find_by_label("Failed thread card").bounds(),
                w.find_by_label("Thread preview: Failed thread card")
                    .bounds(),
            )
        })
        .expect("window");
    assert!(
        (f32::from(card.top()) - f32::from(row.top())).abs() <= 1.0,
        "card top {:?} must sit level with the row top {:?}, not slide up the window",
        card.top(),
        row.top()
    );
    assert!(
        f32::from(card.left()) >= f32::from(row.right()),
        "card must open to the right of the row"
    );
    assert!(
        f32::from(card.bottom()) <= TEST_WINDOW_HEIGHT - 4.0,
        "card must stay inside the window"
    );
    // The pure height estimate that trims the list matches the laid-out card.
    let lines =
        ((f32::from(card.size.height) - card_height(&model, 0) - 17.0) / 26.0).round() as usize;
    let estimated = card_height(&model, lines);
    assert!(
        (estimated - f32::from(card.size.height)).abs() <= 1.0,
        "estimated {estimated} vs laid-out {:?} with {lines} lines",
        card.size.height
    );
}

#[gpui_kit::test]
fn a_threads_linked_issues_are_in_the_hover_card_and_not_on_the_row(cx: &mut TestAppContext) {
    let (window, app) = mount_app(cx);
    let mut shell = kitchen_sink_shell();
    let issue = |key: &str| {
        json!({
            "tracker": "github", "host": "github.com", "scope": "nckrtl/conn", "key": key,
            "projectId": "p", "url": "https://github.com/nckrtl/conn/issues/1", "source": "agent",
            "linkedAt": "2026-11-23T10:00:00.000Z", "displayKey": format!("#{key}"), "title": "t"
        })
    };
    for thread in &mut shell.threads {
        if thread.id == "thread-pinned" {
            let mut value = serde_json::to_value(&*thread).expect("a thread serializes");
            value["issues"] = json!([issue("1"), issue("2"), issue("3")]);
            *thread = from_json(value).expect("a thread with issues decodes");
        }
    }
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.set_shell(shell, cx);
            app.set_thread_for_test("thread-selected".to_owned(), kitchen_sink_thread(), cx);
        });
    });
    assert!(
        !cx.update_window(window, |_, w, cx| has_label(w, cx, "3 linked issues"))
            .unwrap_or(true),
        "the row no longer shows the linked issues"
    );
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.open_thread_hover_for_test("thread-pinned", cx)
        });
    });
    for _ in 0..3 {
        let _ = cx.update_window(window, |_, w, cx| w.render_frame(cx));
        cx.run_until_parked();
    }
    assert!(
        cx.update_window(window, |_, w, cx| has_label(w, cx, "3 linked issues"))
            .unwrap_or(false),
        "the hover card lists them"
    );
}
