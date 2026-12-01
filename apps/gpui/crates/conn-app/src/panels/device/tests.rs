//! Headless renders of the Device panel's loading and failure states.

use conn_contract::DeviceServiceState;
use conn_theme::Tokens;
use gpui_kit::test::{TestQueryExt as _, TestWindowExt as _};
use gpui_kit::{
    AnyWindowHandle, AppContext as _, Bounds, Entity, Point, TestAppContext, WindowBounds,
    WindowOptions, px, size,
};
use serde_json::json;

use super::DevicePanel;
use crate::theme::apply_kit_theme;

const HUB_DETAIL: &str = "Device support failed during waiting for the device hub to answer.";

/// The state `device.list` answers with when the local device hub never answered.
fn state(status: &str, revision: i64) -> DeviceServiceState {
    let detail = (status == "failed").then_some(HUB_DETAIL);
    serde_json::from_value(json!({
        "supportsHostRetry": true,
        "supportsToolUpdate": true,
        "supportsToolInspection": true,
        "hosts": [{
            "id": "local",
            "label": "This Mac",
            "platforms": [
                { "platform": "ios", "available": true },
                { "platform": "android", "available": false, "reason": "Android SDK not found." },
            ],
            "hubInstalled": true,
            "agentDeviceInstalled": true,
            "kind": "local",
        }],
        "hostStatus": status,
        "hostStatusDetail": detail,
        "hostStatuses": { "local": { "status": status, "detail": detail } },
        "devices": [],
        "sessions": [],
        "onboardingCompleted": true,
        "agentAccessEnabled": true,
        "hubBasePath": "/api/device-hub",
        "revision": revision,
        "easHosts": [],
        "simlockHosts": [],
    }))
    .expect("device state decodes")
}

fn mount(cx: &mut TestAppContext) -> (AnyWindowHandle, Entity<DevicePanel>) {
    let (window, panel) = cx.update(|cx| {
        gpui_kit::init(cx);
        let theme = conn_theme::theme_by_id("dark-ocean").expect("built-in theme");
        let tokens = Tokens::derive(&theme);
        apply_kit_theme(&tokens, cx);
        let options = WindowOptions {
            window_bounds: Some(WindowBounds::Windowed(Bounds::new(
                Point::default(),
                size(px(900.0), px(900.0)),
            ))),
            ..Default::default()
        };
        gpui_kit::open_window(options, cx, |window, cx| {
            window.activate_window();
            cx.new(|cx| DevicePanel::new(tokens, None, window, cx))
        })
        .expect("window opens")
    });
    (window, panel)
}

fn labels(cx: &mut TestAppContext, window: AnyWindowHandle) -> Vec<String> {
    cx.update_window(window, |_, window, cx| {
        window.render_frame(cx);
        window
            .elements()
            .iter()
            .filter_map(|e| e.label().map(str::to_owned))
            .collect()
    })
    .expect("window")
}

fn apply(cx: &mut TestAppContext, panel: &Entity<DevicePanel>, next: DeviceServiceState) {
    cx.update(|cx| panel.update(cx, |panel, cx| panel.apply_device_state(next, cx)));
}

#[gpui_kit::test]
fn a_failed_local_host_leaves_finding_devices_for_its_error_and_retry(cx: &mut TestAppContext) {
    let (window, panel) = mount(cx);

    // The hub is starting: the loading view.
    apply(cx, &panel, state("starting", 1));
    let starting = labels(cx, window);
    assert!(!starting.iter().any(|l| l == HUB_DETAIL), "{starting:?}");
    assert!(!starting.iter().any(|l| l == "Retry"), "{starting:?}");
    assert!(cx.update(|cx| panel.read(cx).loading_for_test()));

    // `device.list` answers with the failure: the error and one Retry replace the progress.
    apply(cx, &panel, state("failed", 3));
    let failed = labels(cx, window);
    assert!(!cx.update(|cx| panel.read(cx).loading_for_test()));
    assert_eq!(
        failed.iter().filter(|l| *l == HUB_DETAIL).count(),
        1,
        "{failed:?}"
    );
    assert_eq!(
        failed.iter().filter(|l| *l == "Retry").count(),
        1,
        "{failed:?}"
    );

    // A late, older "starting" state from the other channel does not bring the progress back.
    apply(cx, &panel, state("starting", 2));
    assert!(!cx.update(|cx| panel.read(cx).loading_for_test()));
    assert!(labels(cx, window).iter().any(|l| l == HUB_DETAIL));
}

#[gpui_kit::test]
fn a_failed_device_list_while_starting_shows_the_error_and_retry(cx: &mut TestAppContext) {
    let (window, panel) = mount(cx);
    apply(cx, &panel, state("starting", 1));
    cx.update(|cx| {
        panel.update(cx, |panel, cx| {
            panel.list_pending = false;
            panel.record_list_error("The device list did not answer within 120 seconds.".into());
            cx.notify();
        });
    });
    let shown = labels(cx, window);
    assert!(cx.update(|cx| panel.read(cx).loading_for_test()));
    assert!(
        shown
            .iter()
            .any(|l| l == "The device list did not answer within 120 seconds."),
        "{shown:?}"
    );
    assert!(shown.iter().any(|l| l == "Retry"), "{shown:?}");
}
