//! Shared GPUI theme helpers bridging `conn_theme::Tokens` into GPUI colors and `gpui-kit`'s
//! global theme.

use conn_theme::{Appearance, Rgba as ThemeRgba, Tokens};
use gpui_kit::{App, Hsla, Rgba as GpuiRgba, px};

/// The app's monospace family: JetBrains Mono.
pub const MONO_FONT: &str = "JetBrains Mono";

/// Converts a `conn_theme::Rgba` into a GPUI `Rgba`.
#[must_use]
pub fn gpui_rgba(color: ThemeRgba) -> GpuiRgba {
    GpuiRgba {
        r: color.r,
        g: color.g,
        b: color.b,
        a: color.a,
    }
}

/// Converts a `conn_theme::Rgba` into a GPUI `Hsla`.
#[must_use]
pub fn hsla(color: ThemeRgba) -> Hsla {
    Hsla::from(gpui_rgba(color))
}

/// Converts a `conn_theme::Rgba` into a GPUI `Hsla` with an overridden alpha.
#[must_use]
pub fn hsla_alpha(color: ThemeRgba, alpha: f32) -> Hsla {
    hsla(color.with_alpha(alpha))
}

/// The selected-text highlight: the theme's own focus colour (`focus`, the `ring` token), thin
/// enough that the text on it reads as well as on the page. A light page takes less of it, as
/// the focus colour of a light theme is dark.
#[must_use]
pub fn selection_highlight(tokens: &Tokens) -> Hsla {
    let alpha = match tokens.appearance {
        Appearance::Dark => 0.38,
        Appearance::Light => 0.2,
    };
    hsla_alpha(tokens.ring, alpha)
}

/// Synchronizes `gpui-kit`'s global theme with Conn's active [`Tokens`] so
/// default kit colors and radii never leak into Conn surfaces.
pub fn apply_kit_theme(tokens: &Tokens, cx: &mut App) {
    // The appearance goes first, in an update of its own: a mode change loads the kit's own theme
    // for that mode once the update's closure has run, over every color the closure set.
    let mode = match tokens.appearance {
        Appearance::Light => gpui_kit::component::ThemeMode::Light,
        Appearance::Dark => gpui_kit::component::ThemeMode::Dark,
    };
    gpui_kit::component::Theme::update(cx, |theme| theme.mode = mode);
    gpui_kit::component::Theme::update(cx, |theme| {
        theme.font_size = px(13.0);
        theme.mono_font_family = MONO_FONT.into();
        theme.radius = px(8.0);
        theme.radius_lg = px(14.0);
        theme.shadow = false;
        theme.cursor_blink = theme
            .cursor_blink
            .with_idle_timeout(std::time::Duration::from_secs(10));

        let c = &mut theme.colors;
        c.background = hsla(tokens.background);
        c.foreground = hsla(tokens.foreground);
        c.border = hsla(tokens.shell_divider);
        c.accent = hsla(tokens.shell_highlight);
        c.accent_foreground = hsla(tokens.accent_foreground);
        c.primary = hsla(tokens.primary);
        c.primary_foreground = hsla(tokens.primary_foreground);
        c.secondary = hsla(tokens.secondary);
        c.secondary_foreground = hsla(tokens.secondary_foreground);
        c.muted = hsla(tokens.muted);
        c.muted_foreground = hsla(tokens.muted_foreground);
        // Opaque: kit popups must not let content show through (Nick, #332).
        c.popover = hsla(tokens.shell_overlay.with_alpha(1.0));
        c.popover_foreground = hsla(tokens.popover_foreground);
        c.sidebar = hsla(tokens.shell_panel);
        c.sidebar_foreground = hsla(tokens.sidebar_foreground);
        c.sidebar_border = hsla(tokens.shell_divider);
        c.sidebar_accent = hsla(tokens.sidebar_row_hover);
        c.sidebar_accent_foreground = hsla(tokens.sidebar_foreground);
        c.danger = hsla(tokens.destructive);
        c.danger_foreground = hsla(tokens.destructive_foreground);
        c.warning = hsla(tokens.warning);
        c.warning_foreground = hsla(tokens.warning_foreground);
        c.info = hsla(tokens.info);
        c.info_foreground = hsla(tokens.info_foreground);
        c.success = hsla(tokens.success);
        c.success_foreground = hsla(tokens.success_foreground);
        c.ring = hsla(tokens.ring);
        c.input = hsla(tokens.shell_divider_header);
        c.caret = hsla(tokens.foreground);
        c.selection = selection_highlight(tokens);
    });
}
