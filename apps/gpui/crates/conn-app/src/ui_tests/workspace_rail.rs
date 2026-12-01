//! Workspace rail tests: reordering, menus, removal and the workspace editor.

use gpui_kit::test::{TestEventExt as _, TestQueryExt as _, TestWindowExt as _};
use gpui_kit::{AnyWindowHandle, AppContext as _, Entity, MouseButton, Point, TestAppContext, px};

use crate::app::ConnApp;

use super::{
    center_by_label, click_row, drag_row, kitchen_sink_shell, labelled, linked_mini_shell,
    mount_app, press, release, render_twice, row_center,
};

// ---- the workspace rail: drag to reorder, right-click menu, remove ----

fn rail_workspace(id: &str, name: &str) -> conn_desktop::orbit::OrbitWorkspace {
    conn_desktop::orbit::OrbitWorkspace {
        id: id.to_owned(),
        name: name.to_owned(),
        color: "#3b82f6".to_owned(),
        icon: None,
        image: None,
        project_refs: Vec::new(),
        project_keys: Vec::new(),
    }
}

fn mount_rail(cx: &mut TestAppContext) -> (AnyWindowHandle, Entity<ConnApp>) {
    let (window, app) = mount_app(cx);
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.set_rail_workspaces_for_test(
                vec![
                    rail_workspace("ws-a", "Alpha"),
                    rail_workspace("ws-b", "Beta"),
                    rail_workspace("ws-c", "Gamma"),
                ],
                cx,
            );
        });
    });
    render_twice(cx, window);
    (window, app)
}

fn rail_ids(cx: &mut TestAppContext, app: &Entity<ConnApp>) -> Vec<String> {
    cx.read(|cx| app.read(cx).rail_workspace_ids_for_test())
}

#[gpui_kit::test]
fn dragging_a_workspace_tile_makes_room_and_a_drop_reorders_the_rail(cx: &mut TestAppContext) {
    let (window, app) = mount_rail(cx);
    let alpha = row_center(cx, window, "Workspace Alpha");
    let gamma = row_center(cx, window, "Workspace Gamma");

    drag_row(cx, window, alpha, gamma);
    assert_eq!(
        cx.read(|cx| app.read(cx).rail_held_for_test()),
        Some(("ws-a".to_owned(), "ws-c".to_owned())),
        "held over Gamma's place"
    );
    assert!(
        !labelled(cx, window, "Workspace Alpha"),
        "the held tile has left its place for the pointer to carry"
    );
    assert_eq!(
        rail_ids(cx, &app),
        ["ws-a", "ws-b", "ws-c"],
        "nothing is saved yet"
    );

    release(cx, window, gamma);
    assert_eq!(rail_ids(cx, &app), ["ws-b", "ws-c", "ws-a"]);
    assert!(cx.read(|cx| app.read(cx).rail_held_for_test()).is_none());
    assert_eq!(
        cx.read(|cx| app.read(cx).active_workspace_for_test().map(str::to_owned)),
        None,
        "the click that ends a drag selects nothing"
    );
    let first = row_center(cx, window, "Workspace Beta");
    let last = row_center(cx, window, "Workspace Alpha");
    assert!(first.y < last.y, "the rail draws the new order");
}

#[gpui_kit::test]
fn a_press_that_moves_less_than_six_pixels_selects_the_workspace(cx: &mut TestAppContext) {
    let (window, app) = mount_rail(cx);
    let beta = row_center(cx, window, "Workspace Beta");
    let _ = cx.update_window(window, |_, window, cx| {
        window.pointer_move(beta, None, cx);
        window.pointer_down(beta, MouseButton::Left, cx);
        window.pointer_move(
            Point {
                x: beta.x,
                y: beta.y + px(4.0),
            },
            Some(MouseButton::Left),
            cx,
        );
        window.pointer_up(beta, MouseButton::Left, cx);
        window.render_frame(cx);
    });
    assert!(cx.read(|cx| app.read(cx).rail_held_for_test()).is_none());
    assert_eq!(rail_ids(cx, &app), ["ws-a", "ws-b", "ws-c"]);
    assert_eq!(
        cx.read(|cx| app.read(cx).active_workspace_for_test().map(str::to_owned)),
        Some("ws-b".to_owned()),
        "a click still selects"
    );
}

#[gpui_kit::test]
fn escape_lets_go_of_a_held_workspace_tile_without_a_drop(cx: &mut TestAppContext) {
    let (window, app) = mount_rail(cx);
    let alpha = row_center(cx, window, "Workspace Alpha");
    let gamma = row_center(cx, window, "Workspace Gamma");
    drag_row(cx, window, alpha, gamma);
    assert!(cx.read(|cx| app.read(cx).rail_held_for_test()).is_some());
    press(cx, window, "escape");
    assert!(cx.read(|cx| app.read(cx).rail_held_for_test()).is_none());
    release(cx, window, gamma);
    assert_eq!(
        rail_ids(cx, &app),
        ["ws-a", "ws-b", "ws-c"],
        "nothing moved"
    );
    assert!(labelled(cx, window, "Workspace Alpha"), "the tile is back");
}

#[gpui_kit::test]
fn a_lone_workspace_has_nothing_to_reorder(cx: &mut TestAppContext) {
    let (window, app) = mount_app(cx);
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.set_rail_workspaces_for_test(vec![rail_workspace("ws-a", "Alpha")], cx);
        });
    });
    render_twice(cx, window);
    let alpha = row_center(cx, window, "Workspace Alpha");
    drag_row(
        cx,
        window,
        alpha,
        Point {
            x: alpha.x,
            y: alpha.y + px(120.0),
        },
    );
    assert!(cx.read(|cx| app.read(cx).rail_held_for_test()).is_none());
    release(cx, window, alpha);
}

#[gpui_kit::test]
fn right_clicking_a_workspace_tile_offers_remove_workspace(cx: &mut TestAppContext) {
    let (window, app) = mount_rail(cx);
    click_row(cx, window, "Workspace Beta", MouseButton::Right);
    assert!(cx.read(|cx| app.read(cx).rail_menu_open_for_test()));
    assert!(labelled(cx, window, "Remove workspace"));
    assert_eq!(
        cx.read(|cx| app.read(cx).active_workspace_for_test().map(str::to_owned)),
        None,
        "a right-click selects nothing"
    );
    press(cx, window, "escape");
    assert!(
        !cx.read(|cx| app.read(cx).rail_menu_open_for_test()),
        "Escape closes the menu"
    );
}

#[gpui_kit::test]
fn removing_a_workspace_drops_it_and_the_active_one_falls_back_to_all_projects(
    cx: &mut TestAppContext,
) {
    let (window, app) = mount_rail(cx);
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.select_workspace(Some("ws-b".to_owned()), cx);
            app.remove_workspace_for_test("ws-c", cx);
        });
    });
    render_twice(cx, window);
    assert_eq!(rail_ids(cx, &app), ["ws-a", "ws-b"]);
    assert_eq!(
        cx.read(|cx| app.read(cx).active_workspace_for_test().map(str::to_owned)),
        Some("ws-b".to_owned()),
        "removing another workspace keeps the one in scope"
    );
    cx.update(|cx| app.update(cx, |app, cx| app.remove_workspace_for_test("ws-b", cx)));
    render_twice(cx, window);
    assert_eq!(rail_ids(cx, &app), ["ws-a"]);
    assert_eq!(
        cx.read(|cx| app.read(cx).active_workspace_for_test().map(str::to_owned)),
        None,
        "the removed workspace was in scope"
    );
    assert!(!labelled(cx, window, "Workspace Beta"));
}

fn mount_with_two_environments(cx: &mut TestAppContext) -> (AnyWindowHandle, Entity<ConnApp>) {
    let (window, app) = mount_app(cx);
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.set_shell(kitchen_sink_shell(), cx);
            // The rail starts with no workspace, not the ones saved on this machine.
            app.set_rail_workspaces_for_test(Vec::new(), cx);
            app.add_linked_shell_for_test(
                "mini",
                "mini",
                linked_mini_shell("/Users/mini/work", "Mini thread"),
                cx,
            );
        });
    });
    (window, app)
}

#[gpui_kit::test]
fn the_rail_plus_opens_the_workspace_editor_and_a_created_workspace_scopes_the_sidebar(
    cx: &mut TestAppContext,
) {
    let (window, app) = mount_with_two_environments(cx);
    // The `+` is a workspace editor, not the folder picker.
    let plus = match cx.update_window(window, |_, window, cx| {
        center_by_label(window, cx, "New workspace")
    }) {
        Ok(pt) => pt,
        Err(err) => panic!("no rail + button: {err}"),
    };
    let _ = cx.update_window(window, |_, window, cx| {
        window.pointer_down(plus, MouseButton::Left, cx);
        window.pointer_up(plus, MouseButton::Left, cx);
        window.render_frame(cx);
    });
    let editor = cx
        .read(|cx| app.read(cx).workspace_editor_for_test())
        .expect("the + opens the workspace editor");

    // The picker lists the projects of every connected environment, under their machines.
    let listed = cx.read(|cx| editor.read(cx).listed_for_test());
    assert!(
        listed.contains(&"primary:proj-parity".to_owned()),
        "{listed:?}"
    );
    assert!(listed.contains(&"mini:proj-mini".to_owned()), "{listed:?}");

    let _ = cx.update_window(window, |_, window, cx| {
        editor.update(cx, |editor, cx| {
            editor.set_name_for_test("  Orbit   work ", window, cx);
            editor.style_for_test("violet", Some("rocket"), cx);
            editor.toggle_for_test("mini:proj-mini", true, cx);
            editor.save_for_test(cx);
        });
    });
    cx.read(|cx| {
        let app = app.read(cx);
        let saved = app.workspaces_for_test();
        assert_eq!(saved.len(), 1);
        assert_eq!(
            saved[0].name, "Orbit work",
            "the name is trimmed and collapsed"
        );
        assert_eq!(saved[0].color, "violet");
        assert_eq!(saved[0].icon.as_deref(), Some("rocket"));
        assert_eq!(saved[0].project_refs, ["mini:proj-mini"]);
        assert_eq!(
            app.active_workspace_for_test(),
            Some(saved[0].id.as_str()),
            "a created workspace is selected"
        );
        assert!(
            app.workspace_editor_for_test().is_none(),
            "the editor closes"
        );
    });
    // The sidebar now shows only the threads of its projects.
    let _ = cx.update_window(window, |_, window, cx| {
        window.render_frame(cx);
        let _ = window.find_by_label("Mini thread");
        assert!(
            window.try_find_by_label("Failed thread card").is_none(),
            "a thread of another project is out of the workspace"
        );
    });
}

#[gpui_kit::test]
fn the_workspace_editor_refuses_a_taken_name_edits_and_deletes(cx: &mut TestAppContext) {
    let (window, app) = mount_with_two_environments(cx);
    let create = |cx: &mut TestAppContext, name: &str| {
        let _ = cx.update_window(window, |_, window, cx| {
            app.update(cx, |app, cx| app.open_workspace_editor(None, window, cx));
        });
        let editor = cx
            .read(|cx| app.read(cx).workspace_editor_for_test())
            .expect("an editor");
        let _ = cx.update_window(window, |_, window, cx| {
            editor.update(cx, |editor, cx| {
                editor.set_name_for_test(name, window, cx);
                editor.save_for_test(cx);
            });
        });
        editor
    };
    let first = create(cx, "Orbit");
    cx.read(|cx| {
        assert!(
            app.read(cx).workspace_editor_for_test().is_none(),
            "{:?}",
            first.read(cx).error_for_test()
        )
    });

    // The same name in another case is taken: the editor stays open and says why.
    let second = create(cx, "orbit");
    cx.read(|cx| {
        assert!(app.read(cx).workspace_editor_for_test().is_some());
        assert_eq!(
            second.read(cx).error_for_test().as_deref(),
            Some("A workspace named \"orbit\" already exists.")
        );
        assert_eq!(app.read(cx).workspaces_for_test().len(), 1);
    });
    let _ = cx.update_window(window, |_, window, cx| {
        second.update(cx, |editor, cx| {
            editor.set_name_for_test("", window, cx);
            editor.save_for_test(cx);
        });
    });
    cx.read(|cx| {
        assert_eq!(
            second.read(cx).error_for_test().as_deref(),
            Some("Give the workspace a name.")
        );
    });

    // Edit… opens the workspace with its own values, and a save renames it in place.
    let id = cx.read(|cx| app.read(cx).workspaces_for_test()[0].id.clone());
    let _ = cx.update_window(window, |_, window, cx| {
        app.update(cx, |app, cx| {
            app.workspace_editor_for_test_close(window, cx);
            app.open_workspace_editor(Some(id.clone()), window, cx);
        });
    });
    let editing = cx
        .read(|cx| app.read(cx).workspace_editor_for_test())
        .expect("the Edit… editor");
    let _ = cx.update_window(window, |_, window, cx| {
        editing.update(cx, |editor, cx| {
            editor.set_name_for_test("Orbit core", window, cx);
            editor.save_for_test(cx);
        });
    });
    cx.read(|cx| {
        let saved = app.read(cx).workspaces_for_test();
        assert_eq!(saved.len(), 1);
        assert_eq!(saved[0].id, id);
        assert_eq!(saved[0].name, "Orbit core");
    });

    // Delete removes it, and the sidebar shows every project again.
    let _ = cx.update_window(window, |_, window, cx| {
        app.update(cx, |app, cx| {
            app.open_workspace_editor(Some(id.clone()), window, cx)
        });
    });
    let deleting = cx
        .read(|cx| app.read(cx).workspace_editor_for_test())
        .expect("an editor");
    cx.update(|cx| deleting.update(cx, |editor, cx| editor.delete_for_test(cx)));
    cx.read(|cx| {
        let app = app.read(cx);
        assert!(app.workspaces_for_test().is_empty());
        assert_eq!(app.active_workspace_for_test(), None);
    });
}

#[gpui_kit::test]
fn a_letter_an_icon_and_an_image_workspace_tile_have_the_same_size_and_shape(
    cx: &mut TestAppContext,
) {
    let picture = image::DynamicImage::ImageRgba8(image::RgbaImage::from_pixel(
        120,
        80,
        image::Rgba([250, 250, 250, 255]),
    ));
    let url = crate::workspace_image::data_url_from_image(&picture).expect("a data url");
    let workspace = |id: &str, name: &str, icon: Option<&str>, image: Option<&str>| {
        conn_desktop::orbit::OrbitWorkspace {
            id: id.to_owned(),
            name: name.to_owned(),
            color: "blue".to_owned(),
            icon: icon.map(str::to_owned),
            image: image.map(str::to_owned),
            project_refs: Vec::new(),
            project_keys: Vec::new(),
        }
    };
    let (window, app) = mount_app(cx);
    cx.update(|cx| {
        app.update(cx, |app, cx| {
            app.set_rail_workspaces_for_test(
                vec![
                    workspace("w-letter", "Letter", None, None),
                    workspace("w-icon", "Icon", Some("rocket"), None),
                    workspace("w-image", "Image", None, Some(&url)),
                ],
                cx,
            );
        });
    });
    let _ = cx.update_window(window, |_, window, cx| {
        window.render_frame(cx);
        let sizes: Vec<(f32, f32)> = ["Badge Letter", "Badge Icon", "Badge Image"]
            .iter()
            .map(|label| {
                let bounds = window.find_by_label(label).bounds();
                (f32::from(bounds.size.width), f32::from(bounds.size.height))
            })
            .collect();
        // `size-7`: every kind is the same 28px square inside the 38px button.
        assert_eq!(sizes, vec![(28.0, 28.0); 3], "{sizes:?}");
        let button = window.find_by_label("Workspace Image").bounds();
        assert_eq!(
            (f32::from(button.size.width), f32::from(button.size.height)),
            (38.0, 38.0)
        );
    });
}
