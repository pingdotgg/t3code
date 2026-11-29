//! Lazy offscreen CEF host for web-based right-panel apps (`apps/panels/*`).
//!
//! Composes [`IsolatedSurface`] to share all offscreen CEF painting, resize/DPI, mouse/scroll,
//! keyboard/clipboard, and `run_js` machinery without duplicating `BrowserView` wiring. Owns an
//! authenticated [`WebBridge`] loopback server and pushes theme tokens + active thread/project
//! context live via `window.__connPanel` without reloading the page.

use std::fmt;

use conn_theme::{Appearance, Rgba, Tokens};
use gpui_kit::{
    AppContext as _, Context, Entity, IntoElement, ParentElement, Render, Styled, Subscription,
    Window, div,
};
use serde::Serialize;
use serde_json::{Map, Value, json};

use super::web_bridge::WebBridge;
use crate::chat::embedded_document::{IsolatedSurface, SurfaceEvent};

/// Environment variable that opts the API right-panel tab into the web panel host.
/// When unset or blank, `RightPanelTab::Api` renders native `conn-panel-api` identically to today.
pub(crate) const WEB_PANEL_API_URL_ENV: &str = "CONN_WEB_PANEL_API_URL";

/// Returns the configured web API panel URL when `CONN_WEB_PANEL_API_URL` is set and non-empty.
#[must_use]
pub(crate) fn configured_api_panel_url() -> Option<String> {
    std::env::var(WEB_PANEL_API_URL_ENV)
        .ok()
        .map(|raw| raw.trim().to_owned())
        .filter(|trimmed| !trimmed.is_empty())
}

/// Active thread/project context pushed to `window.__connPanel.setContext(...)`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WebPanelContext {
    pub(crate) owner_key: String,
    pub(crate) thread_id: Option<String>,
    pub(crate) project_id: Option<String>,
    pub(crate) workspace_root: Option<String>,
}

fn rgba_to_css(color: Rgba) -> String {
    let r = (color.r.clamp(0.0, 1.0) * 255.0).round() as u8;
    let g = (color.g.clamp(0.0, 1.0) * 255.0).round() as u8;
    let b = (color.b.clamp(0.0, 1.0) * 255.0).round() as u8;
    let a = color.a.clamp(0.0, 1.0);
    if (a * 255.0).round() as u8 == 255 {
        format!("#{r:02x}{g:02x}{b:02x}")
    } else {
        format!("rgba({r}, {g}, {b}, {a:.3})")
    }
}

/// Serializes Conn's [`Tokens`] into the `window.__connPanel.setTheme({ appearance, vars })` payload.
#[must_use]
pub(crate) fn theme_payload(tokens: &Tokens) -> Value {
    let appearance = match tokens.appearance {
        Appearance::Dark => "dark",
        Appearance::Light => "light",
    };

    let mut vars = Map::new();
    let entries: [(&str, String); 30] = [
        // The right-panel surface sits on Conn's shell card fill.
        ("--background", rgba_to_css(tokens.shell_card)),
        ("--foreground", rgba_to_css(tokens.foreground)),
        ("--muted", rgba_to_css(tokens.muted)),
        ("--muted-foreground", rgba_to_css(tokens.muted_foreground)),
        ("--card", rgba_to_css(tokens.card)),
        ("--card-foreground", rgba_to_css(tokens.card_foreground)),
        ("--popover", rgba_to_css(tokens.popover)),
        (
            "--popover-foreground",
            rgba_to_css(tokens.popover_foreground),
        ),
        ("--secondary", rgba_to_css(tokens.secondary)),
        (
            "--secondary-foreground",
            rgba_to_css(tokens.secondary_foreground),
        ),
        ("--border", rgba_to_css(tokens.border)),
        ("--ring", rgba_to_css(tokens.ring)),
        ("--primary", rgba_to_css(tokens.primary)),
        (
            "--primary-foreground",
            rgba_to_css(tokens.primary_foreground),
        ),
        ("--accent", rgba_to_css(tokens.accent)),
        ("--accent-foreground", rgba_to_css(tokens.accent_foreground)),
        ("--destructive", rgba_to_css(tokens.destructive)),
        (
            "--destructive-foreground",
            rgba_to_css(tokens.destructive_foreground),
        ),
        ("--success", rgba_to_css(tokens.success)),
        (
            "--success-foreground",
            rgba_to_css(tokens.success_foreground),
        ),
        ("--warning", rgba_to_css(tokens.warning)),
        (
            "--warning-foreground",
            rgba_to_css(tokens.warning_foreground),
        ),
        ("--info", rgba_to_css(tokens.info)),
        ("--info-foreground", rgba_to_css(tokens.info_foreground)),
        ("--code-background", rgba_to_css(tokens.code_background)),
        ("--shell-field", rgba_to_css(tokens.shell_field)),
        ("--shell-control", rgba_to_css(tokens.shell_control)),
        ("--shell-divider", rgba_to_css(tokens.shell_divider)),
        ("--radius", "0.5rem".to_owned()),
        ("--control-radius", "0.5rem".to_owned()),
    ];
    for (key, value) in entries {
        vars.insert(key.to_owned(), Value::String(value));
    }

    json!({
        "appearance": appearance,
        "vars": vars,
    })
}

/// Appends `?bridge=<url>&token=<token>` onto `base_url` when a bridge is running.
#[must_use]
fn build_panel_url(base_url: &str, bridge: Option<&WebBridge>) -> String {
    let Some(bridge) = bridge else {
        return base_url.to_owned();
    };
    let Ok(mut parsed) = url::Url::parse(base_url) else {
        return base_url.to_owned();
    };
    {
        let mut pairs = parsed.query_pairs_mut();
        pairs.append_pair("bridge", &bridge.url());
        pairs.append_pair("token", bridge.token());
    }
    parsed.into()
}

/// Builds a race-safe JS call to `window.__connPanel.<method>(payload)`, queueing onto
/// `window.__connPanelPending` if the page's module script has not registered the global yet.
fn build_panel_call_js(kind: &str, method: &str, payload: &Value) -> Option<String> {
    let json = serde_json::to_string(payload).ok()?;
    let escaped = json
        .replace('\u{2028}', "\\u2028")
        .replace('\u{2029}', "\\u2029");
    Some(format!(
        "(function(p){{\
            if(window.__connPanel&&typeof window.__connPanel.{method}===\"function\"){{\
                window.__connPanel.{method}(p);\
            }}else{{\
                (window.__connPanelPending=window.__connPanelPending||[]).push({{type:\"{kind}\",payload:p}});\
            }}\
        }})({escaped});"
    ))
}

/// GPUI entity hosting a mini web-app panel inside an offscreen CEF surface with live theme,
/// context, and authenticated loopback bridge sync.
pub(crate) struct WebPanelHost {
    surface: Entity<IsolatedSurface>,
    _surface_sub: Subscription,
    bridge: Option<WebBridge>,
    tokens: Tokens,
    context: WebPanelContext,
    page_loaded: bool,
}

impl fmt::Debug for WebPanelHost {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("WebPanelHost")
            .field("bridge", &self.bridge)
            .field("context", &self.context)
            .field("page_loaded", &self.page_loaded)
            .finish_non_exhaustive()
    }
}

impl WebPanelHost {
    /// Lazily starts the loopback [`WebBridge`] and mounts the offscreen CEF surface for `base_url`.
    pub(crate) fn new(
        base_url: &str,
        tokens: Tokens,
        context: WebPanelContext,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) -> Self {
        let bridge = match WebBridge::start() {
            Ok(bridge) => Some(bridge),
            Err(err) => {
                log::warn!("could not start web panel loopback bridge: {err}");
                None
            }
        };
        let target_url = build_panel_url(base_url, bridge.as_ref());
        let surface = cx.new(|cx| {
            let mut surface = IsolatedSurface::new_url(
                target_url,
                "web-panel-api",
                "API Panel",
                tokens.clone(),
                window,
                cx,
            );
            surface.set_annotator_surface("web-panel.api", "API Panel");
            surface
        });
        let surface_sub = cx.subscribe(&surface, |this, _, event: &SurfaceEvent, cx| {
            if matches!(event, SurfaceEvent::PageLoaded) {
                this.page_loaded = true;
                this.push_bridge(cx);
                this.push_theme(cx);
                this.push_context(cx);
            }
        });

        Self {
            surface,
            _surface_sub: surface_sub,
            bridge,
            tokens,
            context,
            page_loaded: false,
        }
    }

    pub(crate) fn set_tokens(&mut self, tokens: Tokens, cx: &mut Context<'_, Self>) {
        self.tokens = tokens.clone();
        self.surface
            .update(cx, |surface, cx| surface.set_tokens(tokens, cx));
        if self.page_loaded {
            self.push_theme(cx);
        }
    }

    pub(crate) fn set_context(&mut self, context: WebPanelContext, cx: &mut Context<'_, Self>) {
        if self.context == context {
            return;
        }
        self.context = context;
        if self.page_loaded {
            self.push_context(cx);
        }
    }

    pub(crate) fn set_visible(&mut self, visible: bool, cx: &mut Context<'_, Self>) {
        self.surface
            .update(cx, |surface, cx| surface.set_visible(visible, cx));
    }

    fn push_bridge(&self, cx: &Context<'_, Self>) {
        let Some(bridge) = self.bridge.as_ref() else {
            return;
        };
        let payload = json!({
            "url": bridge.url(),
            "token": bridge.token(),
        });
        if let Some(code) = build_panel_call_js("bridge", "setBridge", &payload) {
            self.surface.read(cx).run_js(&code);
        }
    }

    fn push_theme(&self, cx: &Context<'_, Self>) {
        let payload = theme_payload(&self.tokens);
        if let Some(code) = build_panel_call_js("theme", "setTheme", &payload) {
            self.surface.read(cx).run_js(&code);
        }
    }

    fn push_context(&self, cx: &Context<'_, Self>) {
        if let Ok(payload) = serde_json::to_value(&self.context)
            && let Some(code) = build_panel_call_js("context", "setContext", &payload)
        {
            self.surface.read(cx).run_js(&code);
        }
    }
}

impl Render for WebPanelHost {
    fn render(&mut self, _window: &mut Window, _cx: &mut Context<'_, Self>) -> impl IntoElement {
        div().size_full().child(self.surface.clone())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn theme_payload_includes_all_required_conn_css_variables() {
        let Some(dark_theme) = conn_theme::theme_by_id("dark-ocean") else {
            panic!("dark-ocean built-in theme must exist");
        };
        let dark_tokens = Tokens::derive(&dark_theme);
        let dark_payload = theme_payload(&dark_tokens);

        assert_eq!(
            dark_payload.get("appearance").and_then(Value::as_str),
            Some("dark"),
            "dark-ocean maps to dark appearance"
        );
        let Some(vars) = dark_payload.get("vars").and_then(Value::as_object) else {
            panic!("theme payload must include a vars object");
        };

        let required = [
            "--background",
            "--foreground",
            "--muted",
            "--muted-foreground",
            "--card",
            "--popover",
            "--secondary",
            "--border",
            "--ring",
            "--primary",
            "--primary-foreground",
            "--accent",
            "--accent-foreground",
            "--destructive",
            "--success",
            "--warning",
            "--code-background",
            "--radius",
            "--control-radius",
            "--shell-divider",
        ];
        for key in required {
            let value = vars.get(key).and_then(Value::as_str);
            assert!(
                value.is_some_and(|v| !v.is_empty()),
                "CSS variable {key} must be present and non-empty"
            );
        }
        assert_eq!(
            vars.get("--background").and_then(Value::as_str),
            Some("#161a1e"),
            "dark-ocean panel background matches shell_card"
        );
        assert_eq!(
            vars.get("--radius").and_then(Value::as_str),
            Some("0.5rem"),
            "radius matches Conn default"
        );

        let Some(light_theme) = conn_theme::theme_by_id("t3-code-light") else {
            panic!("t3-code-light built-in theme must exist");
        };
        let light_payload = theme_payload(&Tokens::derive(&light_theme));
        assert_eq!(
            light_payload.get("appearance").and_then(Value::as_str),
            Some("light"),
            "light theme maps to light appearance"
        );
    }

    #[test]
    fn build_panel_call_js_handles_direct_and_pending_queue() {
        let payload = json!({ "ownerKey": "env-1:thread-42" });
        let Some(js) = build_panel_call_js("context", "setContext", &payload) else {
            panic!("JS call should serialize");
        };
        assert!(
            js.contains("window.__connPanel.setContext(p)"),
            "calls window.__connPanel.setContext when ready"
        );
        assert!(
            js.contains("window.__connPanelPending"),
            "queues onto __connPanelPending before script boot"
        );
        assert!(
            js.contains("\"ownerKey\":\"env-1:thread-42\""),
            "embeds serialized JSON payload"
        );
    }
}
