//! The terminal's saved look (Settings → Terminal), shared by the right-panel Terminal tab and
//! the bottom drawer, which are the same view.
//!
//! The model is [`conn_state::terminal_settings::TerminalSettings`]. This keeps it in a GPUI
//! global, loads it at start and writes it back to `terminal-settings.json` beside the other
//! `conn-gpui` files on every change. A change refreshes every window, so the terminal repaints
//! with the new font at once.

use std::path::PathBuf;

use conn_state::terminal_settings::TerminalSettings;
use gpui_kit::{App, Global};

#[derive(Default)]
struct Store {
    settings: TerminalSettings,
    path: Option<PathBuf>,
}

impl Global for Store {}

/// Loads the saved settings (the defaults when there is no file) into the app.
pub fn init(cx: &mut App) {
    let path = conn_ui::prefs::settings_path("terminal-settings.json");
    let settings = path
        .as_deref()
        .and_then(|p| std::fs::read_to_string(p).ok())
        .map(|json| TerminalSettings::from_json(&json))
        .unwrap_or_default();
    cx.set_global(Store { settings, path });
}

/// The settings now in force (the defaults before [`init`]).
#[must_use]
pub fn current(cx: &App) -> TerminalSettings {
    cx.try_global::<Store>()
        .map(|store| store.settings.clone())
        .unwrap_or_default()
}

/// Changes the settings, saves them, and repaints every window.
pub fn update(cx: &mut App, change: impl FnOnce(&mut TerminalSettings)) {
    let store = cx.default_global::<Store>();
    let mut next = store.settings.clone();
    change(&mut next);
    let next = next.clamped();
    if next == store.settings {
        return;
    }
    store.settings = next;
    if let Some(path) = &store.path {
        let _ = conn_ui::prefs::write_private_file(path, &store.settings.to_json());
    }
    cx.refresh_windows();
}
