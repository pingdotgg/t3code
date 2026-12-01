//! Color conversions from `conn_theme::Rgba` to GPUI `Hsla` and theme-derived
//! syntax highlight colors. No hex literals belong in chat views.

use conn_theme::{Appearance, Rgba, Tokens, color_mix_srgb, parse_color};
use gpui_kit::{Hsla, Rgba as GpuiRgba};

/// Converts a `conn_theme::Rgba` into a GPUI `Hsla`.
pub(super) fn hsla(color: Rgba) -> Hsla {
    GpuiRgba {
        r: color.r,
        g: color.g,
        b: color.b,
        a: color.a,
    }
    .into()
}

/// Converts a `conn_theme::Rgba` into a GPUI `Hsla` with an overridden alpha.
pub(super) fn hsla_alpha(color: Rgba, alpha: f32) -> Hsla {
    hsla(color.with_alpha(alpha))
}

/// The same colour with its alpha dropped: the opaque form of a glass fill. GPUI has no backdrop
/// blur (gpui-kit#3598), so surfaces that web draws as translucent glass over a blur stay opaque
/// until one ships (Nick, 2026-11-23).
pub(super) fn opaque(color: Rgba) -> Hsla {
    hsla(color.with_alpha(1.0))
}

/// `fill` painted over the opaque `base` (source-over in sRGB, as GPUI composites): the colour
/// the eye sees where a translucent card sits on the page.
pub(super) fn composite_over(fill: Rgba, base: Rgba) -> Rgba {
    let a = fill.a.clamp(0.0, 1.0);
    let mix = |f: f32, b: f32| f * a + b * (1.0 - a);
    Rgba::new(
        mix(fill.r, base.r),
        mix(fill.g, base.g),
        mix(fill.b, base.b),
        1.0,
    )
}

/// The ends of a fade-out over text that sits on `surface`: the opaque surface where the text is
/// hidden, and the same colour at zero alpha where it shows. Ending anywhere else paints a band
/// of a different colour than the card behind it.
pub(super) fn fade_ends(surface: Rgba) -> (Hsla, Hsla) {
    (hsla(surface.with_alpha(1.0)), hsla(surface.with_alpha(0.0)))
}

/// The page the chat cards sit on: the chat pane's opaque `shell_card`.
pub(super) fn chat_page(tokens: &Tokens) -> Rgba {
    tokens.shell_card.with_alpha(1.0)
}

/// The surface of the changed-files card (lab `.m-changes-card`): the inset above in dark, the
/// page with 6% of the foreground in light.
pub(super) fn changed_files_surface(tokens: &Tokens) -> Rgba {
    let page = chat_page(tokens);
    match tokens.appearance {
        Appearance::Dark => color_mix_srgb(page, 0.944, tokens.foreground),
        Appearance::Light => color_mix_srgb(page, 0.94, tokens.foreground),
    }
}

/// The panel inside the changed-files card that holds its rows: a touch lighter than the card in
/// dark, white in light.
pub(super) fn changed_files_panel(tokens: &Tokens) -> Hsla {
    let white = Rgba::new(1.0, 1.0, 1.0, 1.0);
    hsla(match tokens.appearance {
        Appearance::Dark => color_mix_srgb(changed_files_surface(tokens), 0.94, white),
        Appearance::Light => white,
    })
}

/// The inset a sent message holds its file rows and quoted diff in (lab `--thread-card-surface`):
/// the chat page with 5.6% of the foreground in dark, the page itself in light. It is darker than
/// the message bubble around it.
pub(super) fn message_inset_surface(tokens: &Tokens) -> Hsla {
    let page = chat_page(tokens);
    hsla(match tokens.appearance {
        Appearance::Dark => color_mix_srgb(page, 0.944, tokens.foreground),
        Appearance::Light => page,
    })
}

/// The composer's attached banner surface and outline, also used by stashed messages.
pub(super) fn banner_surface(tokens: &Tokens) -> (Hsla, Hsla) {
    (hsla(tokens.shell_raised), hsla(tokens.shell_inner_border))
}

/// Assistant prose foreground matching Conn's `text-foreground/90`.
pub(super) fn prose_foreground(tokens: &Tokens) -> Hsla {
    hsla_alpha(tokens.foreground, 0.90)
}

/// Muted work-log icon color matching Conn's `text-icon-muted opacity-70`.
pub(super) fn muted_icon(tokens: &Tokens) -> Hsla {
    hsla_alpha(tokens.muted_foreground, 0.70)
}

/// Relative luminance in linear-ish sRGB (fast check for whether a surface is dark).
fn is_dark_surface(color: Rgba) -> bool {
    0.2126 * color.r + 0.7152 * color.g + 0.0722 * color.b < 0.35
}

/// Inline file-link chip accent matching Conn's `--context-chip-mention` (`oklch(0.62 0.11 215)`),
/// contrast-adapted for dark and light surfaces.
pub(super) fn file_chip_color(tokens: &Tokens) -> Hsla {
    let spec = match tokens.appearance {
        Appearance::Dark => "oklch(0.78 0.11 215)",
        Appearance::Light => "oklch(0.47 0.11 215)",
    };
    parse_color(spec)
        .map(hsla)
        .unwrap_or_else(|_| hsla(tokens.info_foreground))
}

/// Inline thread-link chip accent matching Conn's `--context-chip-thread` (`oklch(0.62 0.12 190)`),
/// contrast-adapted for dark and light surfaces.
pub(super) fn thread_chip_color(tokens: &Tokens) -> Hsla {
    let spec = match tokens.appearance {
        Appearance::Dark => "oklch(0.78 0.12 190)",
        Appearance::Light => "oklch(0.47 0.12 190)",
    };
    parse_color(spec)
        .map(hsla)
        .unwrap_or_else(|_| hsla(tokens.info_foreground))
}

/// Context-chip ink inside a user message bubble: matches `themePalette.ts` (`--context-chip-message`
/// uses `messageForeground` when the bubble flips polarity from the canvas, else the chip's accent).
pub(super) fn message_bubble_chip_color(tokens: &Tokens, accent: Hsla) -> Hsla {
    let canvas_dark = tokens.appearance == Appearance::Dark;
    let bubble_dark = is_dark_surface(composite_over(tokens.message_surface, chat_page(tokens)));
    if canvas_dark == bubble_dark {
        accent
    } else {
        hsla(tokens.message_foreground)
    }
}

/// Semantic syntax-highlighting role mapped onto active theme tokens at paint time.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(super) enum SyntaxRole {
    Plain,
    Comment,
    String,
    Keyword,
    Function,
    Type,
    Number,
    Constant,
    Operator,
    /// A variable or parameter. The chat draws it as plain code; the Files preview has a colour
    /// for it.
    Variable,
}

impl SyntaxRole {
    /// Resolves this syntax role to a GPUI color derived from `tokens`.
    pub(super) fn color(self, tokens: &Tokens) -> Hsla {
        match self {
            Self::Plain | Self::Variable => hsla(tokens.code_foreground),
            Self::Comment => hsla(tokens.muted_foreground),
            Self::String => hsla(tokens.success),
            Self::Keyword => hsla(tokens.primary),
            Self::Function => hsla(tokens.info),
            Self::Type => hsla(tokens.warning),
            Self::Number | Self::Constant => hsla(tokens.destructive),
            Self::Operator => hsla_alpha(tokens.code_foreground, 0.78),
        }
    }
}

#[cfg(test)]
mod opaque_tests {
    use super::{hsla, opaque};
    use conn_theme::{Tokens, builtin_themes};

    /// Every popover and menu fill is opaque in every built-in theme, and `opaque` keeps the
    /// colour of the glass fill it replaces.
    #[test]
    fn popover_and_glass_fills_are_opaque_in_every_theme() {
        for theme in builtin_themes() {
            let tokens = Tokens::derive(&theme);
            assert_eq!(hsla(tokens.popover).a, 1.0, "{} popover", theme.id);
            let glass = opaque(tokens.shell_overlay);
            assert_eq!(glass.a, 1.0, "{} shell_overlay", theme.id);
            let translucent = hsla(tokens.shell_overlay);
            assert!(
                (glass.h - translucent.h).abs() < 1e-4 && (glass.l - translucent.l).abs() < 1e-4,
                "{} keeps the colour",
                theme.id
            );
        }
    }
}
