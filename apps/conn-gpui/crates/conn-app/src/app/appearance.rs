//! Themes and transparency: resolving, applying, saving and watching the theme.

use conn_theme::Tokens;
use gpui_kit::Context;

use crate::theme::apply_kit_theme;

use super::{ConnApp, ThemeSource};

impl ConnApp {
    /// Dev loop: applies `CONN_GPUI_THEME_FILE` now and again whenever the file changes, so
    /// theme colors and the shell tokens derived from them can be tuned live, no rebuild.
    pub(super) fn watch_theme_file(path: std::path::PathBuf, cx: &mut Context<'_, Self>) {
        cx.spawn(async move |this, cx| {
            let mut seen: Option<std::time::SystemTime> = None;
            loop {
                let modified = std::fs::metadata(&path).and_then(|m| m.modified()).ok();
                if modified.is_some() && modified != seen {
                    seen = modified;
                    let loaded = crate::live::load_theme_file(&path);
                    let alive = this.update(cx, |app, cx| match loaded {
                        Ok((theme, tokens)) => {
                            eprintln!("theme file: applied {}", path.display());
                            app.theme_id = theme.id;
                            app.set_tokens(tokens, cx);
                        }
                        Err(error) => eprintln!("theme file: {error}"),
                    });
                    if alive.is_err() {
                        break;
                    }
                }
                cx.background_executor()
                    .timer(std::time::Duration::from_millis(300))
                    .await;
            }
        })
        .detach();
    }

    /// Resolves a theme definition from built-in themes or Orbit-synced custom themes.
    pub(super) fn resolve_theme(
        &self,
        theme_id: &str,
    ) -> Option<(conn_theme::ThemeDefinition, Tokens)> {
        if let Some(found) = crate::live::tokens_for(theme_id) {
            return Some(found);
        }
        let custom = self
            .orbit
            .custom_themes
            .iter()
            .find(|t| t.id == theme_id)
            .cloned()
            // A custom theme saved for this launch before the Orbit profile has arrived.
            .or_else(|| {
                self.boot_theme
                    .resolve(None)
                    .filter(|saved| saved.id == theme_id)
            })?;
        let tokens = Tokens::derive(&custom);
        Some((custom, tokens))
    }

    /// Switches to a built-in or Orbit-synced custom theme by id and syncs the choice to Orbit.
    pub(crate) fn set_theme(&mut self, theme_id: &str, cx: &mut Context<'_, Self>) -> bool {
        self.apply_theme_choice(theme_id, ThemeSource::User, cx)
    }

    /// Switches to a theme locally without pushing to Orbit (used by automation captures).
    #[cfg(feature = "automation")]
    pub(crate) fn set_theme_local(&mut self, theme_id: &str, cx: &mut Context<'_, Self>) -> bool {
        self.apply_theme_choice(theme_id, ThemeSource::Automation, cx)
    }

    /// Applies a theme synced from the Orbit profile (a fetch or a backup restore).
    /// Returns whether the theme is known; the same theme as now changes nothing.
    pub(crate) fn adopt_synced_theme(
        &mut self,
        theme_id: &str,
        follow_system: bool,
        cx: &mut Context<'_, Self>,
    ) -> bool {
        self.apply_theme_choice(theme_id, ThemeSource::Synced { follow_system }, cx)
    }

    pub(super) fn apply_theme_choice(
        &mut self,
        theme_id: &str,
        source: ThemeSource,
        cx: &mut Context<'_, Self>,
    ) -> bool {
        let Some((theme, tokens)) = self.resolve_theme(theme_id) else {
            return false;
        };
        let mut shown = tokens.clone();
        if self.reduce_transparency {
            crate::theme::reduce_transparency(&mut shown);
        }
        if theme.id != self.theme_id || shown != self.tokens {
            self.theme_id = theme.id.clone();
            self.theme_changes += 1;
            self.set_tokens(tokens, cx);
        }
        match source {
            ThemeSource::User => {
                self.save_boot_theme(&theme, false);
                self.push_orbit_appearance(&theme, cx);
            }
            ThemeSource::Synced { follow_system } => self.save_boot_theme(&theme, follow_system),
            // Automation captures switch themes for a moment; the saved choice stays.
            ThemeSource::Automation => {}
        }
        true
    }

    /// Saves `theme` as the next launch's first-frame theme, with both Orbit slot themes when
    /// the choice follows the macOS appearance. Writes only when the record changed.
    pub(super) fn save_boot_theme(
        &mut self,
        theme: &conn_theme::ThemeDefinition,
        follow_system: bool,
    ) {
        let slots = if follow_system {
            let light_id = self.orbit.light_theme_id.clone();
            let dark_id = self.orbit.dark_theme_id.clone();
            self.resolve_theme(&light_id)
                .zip(self.resolve_theme(&dark_id))
                .map(|((light, _), (dark, _))| (light, dark))
        } else {
            None
        };
        let mut next = self.boot_theme.clone();
        next.record(theme, slots.as_ref().map(|(l, d)| (l, d)));
        next.reduce_transparency = self.reduce_transparency;
        if next != self.boot_theme {
            next.save();
            self.boot_theme = next;
        }
    }

    /// Toggles Reduce Transparency across the shell, matching Conn's
    /// `@media (prefers-reduced-transparency: reduce)` (`--shell-fill: var(--sidebar);
    /// --shell-inner-fill: var(--shell-card);`).
    pub(super) fn set_reduce_transparency(&mut self, enabled: bool, cx: &mut Context<'_, Self>) {
        self.apply_reduce_transparency_choice(enabled, true, cx);
    }

    pub(super) fn apply_reduce_transparency_choice(
        &mut self,
        enabled: bool,
        push_to_orbit: bool,
        cx: &mut Context<'_, Self>,
    ) {
        if self.reduce_transparency == enabled {
            return;
        }
        self.reduce_transparency = enabled;
        if self.boot_theme.reduce_transparency != enabled {
            self.boot_theme.reduce_transparency = enabled;
            self.boot_theme.save();
        }
        let theme_id = self.theme_id.clone();
        if let Some((_, tokens)) = self.resolve_theme(&theme_id) {
            self.set_tokens(tokens, cx);
        } else {
            cx.notify();
        }
        if push_to_orbit {
            self.push_orbit_desktop_settings(enabled, cx);
        }
    }

    /// Replaces the active theme tokens and updates `gpui-kit`'s global theme.
    pub(crate) fn set_tokens(&mut self, mut tokens: Tokens, cx: &mut Context<'_, Self>) {
        if self.reduce_transparency {
            crate::theme::reduce_transparency(&mut tokens);
        }
        apply_kit_theme(&tokens, cx);
        crate::vibrancy::sync_appearance(tokens.appearance);
        self.chat
            .update(cx, |chat, cx| chat.set_tokens(tokens.clone(), cx));
        self.right_panel
            .update(cx, |panel, cx| panel.set_tokens(tokens.clone(), cx));
        if let Some(modal) = &self.settings_modal {
            let theme_id = self.theme_id.clone();
            modal.update(cx, |m, cx| m.set_tokens(theme_id, tokens.clone(), cx));
        }
        if let Some(palette) = &self.command_palette {
            palette.update(cx, |p, cx| p.set_tokens(tokens.clone(), cx));
        }
        if let Some(viewer) = &self.image_viewer {
            viewer.update(cx, |v, cx| v.set_tokens(tokens.clone(), cx));
        }
        if let Some(editor) = &self.workspace_editor {
            editor.update(cx, |e, cx| e.set_tokens(tokens.clone(), cx));
        }
        self.tokens = tokens;
        cx.notify();
    }
}
