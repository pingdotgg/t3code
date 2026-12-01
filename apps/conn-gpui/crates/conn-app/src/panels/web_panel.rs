//! Lazy offscreen CEF host for web-based right-panel apps (`apps/conn-gpui/panels/*` and add-ons).
//!
//! Composes [`IsolatedSurface`] to share all offscreen CEF painting, resize/DPI, mouse/scroll,
//! keyboard/clipboard, Annotator DOM hit-testing, and `run_js` machinery without duplicating
//! `BrowserView` wiring. Owns an authenticated [`WebBridge`] loopback server (which also serves
//! offline add-on static assets) and pushes theme tokens + active thread/project context live via
//! `window.__connPanel` without reloading the page.

use std::collections::{HashMap, HashSet};
use std::fmt;
use std::sync::Arc;
use std::time::Duration;

use conn_preview_driver::PagePolicy;
use conn_state::BrowserTabId;
use conn_theme::{Appearance, Rgba, Tokens};
use gpui_kit::{
    AppContext as _, Context, Entity, EventEmitter, IntoElement, ParentElement, Render, Styled,
    Subscription, Window, div,
};
use serde::Serialize;
use serde_json::{Map, Value, json};
use tokio::sync::oneshot;

use super::addons::PanelAddon;
#[cfg(feature = "panel-api")]
use super::web_bridge::CAPABILITY_API_SEND;
use super::web_bridge::{CAPABILITY_ORBIT_GATEWAY, StaticAddonRoot, WebBridge, WebBridgeConfig};
use crate::chat::embedded_document::{IsolatedSurface, SurfaceEvent};
use crate::preview_host::{BrowserHandle, PageFacts};

/// Environment variable that opts the API right-panel tab into the web panel host.
/// When unset or blank, `RightPanelTab::Api` renders native `conn-panel-api` identically to today.
#[cfg(feature = "panel-api")]
pub(crate) const WEB_PANEL_API_URL_ENV: &str = "CONN_WEB_PANEL_API_URL";

/// Default timeout for a live `window.__connPanel.handleToolCall(tool, args)` evaluation.
const TOOL_CALL_TIMEOUT: Duration = Duration::from_secs(30);

/// Maximum time to wait for a newly mounted web panel's initial `PageLoaded` before failing a
/// queued `invoke_tool` call.
const PAGE_LOAD_WAIT_TIMEOUT: Duration = Duration::from_secs(12);

#[cfg(all(test, feature = "panel-api"))]
std::thread_local! {
    static TEST_WEB_PANEL_API_URL: std::cell::RefCell<Option<Option<String>>> =
        const { std::cell::RefCell::new(None) };
}

/// Thread-local override for [`configured_api_panel_url`] in tests so parallel tests never race
/// on process-wide `CONN_WEB_PANEL_API_URL`.
#[cfg(all(test, feature = "panel-api"))]
pub(crate) struct TestApiPanelUrlGuard {
    previous: Option<Option<String>>,
}

#[cfg(all(test, feature = "panel-api"))]
impl Drop for TestApiPanelUrlGuard {
    fn drop(&mut self) {
        let previous = self.previous.take();
        TEST_WEB_PANEL_API_URL.with(|slot| *slot.borrow_mut() = previous);
    }
}

#[cfg(all(test, feature = "panel-api"))]
pub(crate) fn set_test_api_panel_url(url: Option<String>) -> TestApiPanelUrlGuard {
    let previous = TEST_WEB_PANEL_API_URL.with(|slot| slot.borrow_mut().replace(url));
    TestApiPanelUrlGuard { previous }
}

/// Returns the configured web API panel URL when `CONN_WEB_PANEL_API_URL` is set and non-empty.
#[cfg(feature = "panel-api")]
#[must_use]
pub(crate) fn configured_api_panel_url() -> Option<String> {
    #[cfg(test)]
    if let Some(overridden) = TEST_WEB_PANEL_API_URL.with(|slot| slot.borrow().clone()) {
        return overridden
            .map(|raw| raw.trim().to_owned())
            .filter(|trimmed| !trimmed.is_empty());
    }
    std::env::var(WEB_PANEL_API_URL_ENV)
        .ok()
        .map(|raw| raw.trim().to_owned())
        .filter(|trimmed| !trimmed.is_empty())
}

/// Configuration for launching a [`WebPanelHost`].
#[derive(Clone, Debug)]
pub(crate) struct WebPanelConfig {
    /// Stable panel identifier (e.g. `"api"` or an add-on's `manifest.id`).
    pub(crate) id: String,
    /// Human-readable surface label for accessibility and Annotator surfaces.
    pub(crate) label: String,
    /// External URL override (`CONN_WEB_PANEL_<ID>_URL` or `manifest.devUrl`). When `None`,
    /// `static_root` is served via this host's loopback [`WebBridge`].
    pub(crate) external_url: Option<String>,
    /// Optional local static directory served under `/panels/<id>/...` on [`WebBridge`].
    pub(crate) static_root: Option<StaticAddonRoot>,
    /// Bridge capabilities granted to this web panel (e.g. `["api.send"]`).
    pub(crate) capabilities: Vec<String>,
    /// The saved-requests file, for the trusted API Client only (never from a manifest).
    pub(crate) requests_store: Option<std::path::PathBuf>,
}

impl WebPanelConfig {
    /// Configuration for the opt-in web API panel (`CONN_WEB_PANEL_API_URL`).
    #[cfg(feature = "panel-api")]
    #[must_use]
    pub(crate) fn for_web_api(url: String) -> Self {
        Self {
            id: "api".to_owned(),
            label: "API Panel".to_owned(),
            external_url: Some(url),
            static_root: None,
            capabilities: vec![CAPABILITY_API_SEND.to_owned()],
            requests_store: conn_api_client::store::default_store_path(),
        }
    }

    /// Configuration for a discovered `conn-panel.json` add-on or dynamic Orbit panel.
    #[must_use]
    pub(crate) fn for_addon(addon: &PanelAddon) -> Self {
        let static_root = match (&addon.root_dir, &addon.entry_rel_path) {
            (Some(root_dir), Some(entry_rel_path)) => Some(StaticAddonRoot {
                root_dir: root_dir.clone(),
                entry_rel_path: entry_rel_path.clone(),
            }),
            _ => None,
        };
        Self {
            id: addon.manifest.id.clone(),
            label: addon.manifest.name.clone(),
            external_url: addon.external_url(),
            static_root,
            // Only at the panel's configured origin; a route elsewhere gets no bridge.
            capabilities: addon.bridge_capabilities(),
            requests_store: trusted_requests_store(addon),
        }
    }

    /// Returns the subset of declared bridge capabilities permitted for `base_url`.
    ///
    /// - Loopback URLs may use any declared capability (e.g. `api.send`, `orbit.gateway`).
    /// - Orbit-hosted HTTPS URLs (`https://*.orbit`, `https://*.test`) may ONLY use the strictly
    ///   scoped `orbit.gateway` capability (never arbitrary `api.send`).
    /// - Arbitrary public HTTPS URLs receive zero bridge capabilities.
    #[must_use]
    pub(crate) fn effective_capabilities(&self, base_url: &str) -> HashSet<String> {
        if super::addons::is_loopback_url(base_url) {
            return self.capabilities.iter().cloned().collect();
        }
        if super::addons::is_orbit_hosted_panel_url(base_url)
            && self
                .capabilities
                .iter()
                .any(|cap| cap == CAPABILITY_ORBIT_GATEWAY)
        {
            let mut caps = HashSet::new();
            caps.insert(CAPABILITY_ORBIT_GATEWAY.to_owned());
            return caps;
        }
        HashSet::new()
    }

    /// True when this panel needs a local loopback [`WebBridge`] started (either to serve local
    /// static `entry` files, expose declared capabilities to a loopback URL, or expose the
    /// scoped `orbit.gateway` capability to an Orbit-hosted `https://*.orbit` / `https://*.test`
    /// panel).
    #[must_use]
    pub(crate) fn needs_bridge(&self) -> bool {
        match &self.external_url {
            None => self.static_root.is_some() || !self.capabilities.is_empty(),
            Some(external) => !self.effective_capabilities(external).is_empty(),
        }
    }

    /// The exact origin of a remote (non-loopback) panel that may hold bridge credentials.
    /// Credentials reach only documents of this origin; `None` for bundled and loopback panels.
    #[must_use]
    pub(crate) fn remote_bridge_origin(&self) -> Option<String> {
        let external = self.external_url.as_deref()?;
        if super::addons::is_loopback_url(external)
            || self.effective_capabilities(external).is_empty()
        {
            return None;
        }
        super::addons::origin_of_url(external)
    }

    /// The one origin whose documents may receive the bridge credentials: the remote origin, the
    /// configured loopback dev origin (scheme, host and port), or the bridge's own origin for
    /// bundled files. A navigation or redirect anywhere else gets nothing.
    #[must_use]
    pub(crate) fn credential_origin(&self, bridge_url: Option<&str>) -> Option<String> {
        match self.external_url.as_deref() {
            Some(external) if super::addons::is_loopback_url(external) => {
                super::addons::origin_of_url(external)
            }
            Some(_) => self.remote_bridge_origin(),
            None => bridge_url.and_then(super::addons::origin_of_url),
        }
    }

    /// The bridge setup for this panel. A remote panel gets no static root, so its origin
    /// cannot read the add-on directory through the bridge.
    #[must_use]
    pub(crate) fn bridge_config(&self) -> WebBridgeConfig {
        let mut static_roots = HashMap::new();
        let remote = self
            .external_url
            .as_deref()
            .is_some_and(|url| !super::addons::is_loopback_url(url));
        if !remote && let Some(root) = self.static_root.clone() {
            static_roots.insert(self.id.clone(), root);
        }
        let capabilities = match &self.external_url {
            None => self.capabilities.iter().cloned().collect(),
            Some(external) => self.effective_capabilities(external),
        };
        // Saved requests never reach a remote origin.
        let requests_store = if remote {
            None
        } else {
            self.requests_store.clone()
        };
        WebBridgeConfig {
            orbit_panel: self.id == "orbit",
            static_roots,
            capabilities,
            allowed_origins: self.remote_bridge_origin().into_iter().collect(),
            requests_store,
            requests_origin: self.credential_origin(None),
        }
    }

    /// True when the local [`WebBridge`] URL + bearer token may be exposed to `base_url`.
    #[must_use]
    pub(crate) fn should_attach_bridge_credentials(&self, base_url: &str) -> bool {
        !self.effective_capabilities(base_url).is_empty()
    }

    fn resolved_base_url(&self, bridge_url: Option<&str>) -> String {
        if let Some(external) = &self.external_url {
            return external.clone();
        }
        let (Some(bridge_url), Some(static_root)) = (bridge_url, self.static_root.as_ref()) else {
            return String::new();
        };
        format!(
            "{bridge_url}/panels/{}/{}",
            self.id, static_root.entry_rel_path
        )
    }

    /// Resolves the final navigation URL and whether bridge credentials are authorized for it.
    ///
    /// Loopback URLs receive `?bridge=...&token=...` in the initial URL as well as
    /// `window.__connPanel.setBridge(...)`. Remote Orbit HTTPS URLs keep a clean navigation URL
    /// (so bearer tokens never hit HTTP logs or Service Worker cache keys) and receive credentials
    /// strictly in-memory via `window.__connPanel.setBridge(...)` on `PageLoaded`.
    #[must_use]
    pub(crate) fn resolve_target_url(&self, bridge: Option<(&str, &str)>) -> (String, bool) {
        let base_url = self.resolved_base_url(bridge.map(|(url, _)| url));
        let attach_credentials =
            bridge.is_some() && self.should_attach_bridge_credentials(&base_url);
        let target_url = if attach_credentials && super::addons::is_loopback_url(&base_url) {
            build_panel_url_with_bridge(&base_url, bridge)
        } else {
            base_url
        };
        (target_url, attach_credentials)
    }
}

/// Only the API Client that ships in the app bundle, at its configured origin, reads and writes
/// the saved requests; user, profile and Orbit panels with the same id do not.
fn trusted_requests_store(addon: &PanelAddon) -> Option<std::path::PathBuf> {
    #[cfg(feature = "panel-api")]
    if addon.bundled
        && !addon.synced
        && addon.manifest.id == super::addons::API_CLIENT_ADDON_ID
        && addon
            .bridge_capabilities()
            .iter()
            .any(|cap| cap == CAPABILITY_API_SEND)
    {
        return conn_api_client::store::default_store_path();
    }
    #[cfg(not(feature = "panel-api"))]
    let _ = addon;
    None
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

/// Appends `?bridge=<url>&token=<token>` onto `base_url` when bridge credentials are provided.
#[must_use]
fn build_panel_url_with_bridge(base_url: &str, bridge: Option<(&str, &str)>) -> String {
    if base_url.is_empty() {
        return String::new();
    }
    let Some((bridge_url, token)) = bridge else {
        return base_url.to_owned();
    };
    let Ok(mut parsed) = url::Url::parse(base_url) else {
        return base_url.to_owned();
    };
    {
        let mut pairs = parsed.query_pairs_mut();
        pairs.append_pair("bridge", bridge_url);
        pairs.append_pair("token", token);
    }
    parsed.into()
}

fn escape_js_json(raw: String) -> String {
    raw.replace('\u{2028}', "\\u2028")
        .replace('\u{2029}', "\\u2029")
}

/// Builds a race-safe JS call to `window.__connPanel.<method>(payload)`, queueing onto
/// `window.__connPanelPending` if the page's module script has not registered the global yet.
fn build_panel_call_js(kind: &str, method: &str, payload: &Value) -> Option<String> {
    let escaped = escape_js_json(serde_json::to_string(payload).ok()?);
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

/// Builds the `setBridge` call for a loaded document, or `None` when it must get nothing.
///
/// With an `authorized_origin` (remote panels), the loaded URL must have exactly that origin,
/// and the script re-checks `location.origin` so a navigation after the load event cannot
/// receive the token either.
fn build_bridge_delivery_js(
    authorized_origin: Option<&str>,
    loaded_url: &str,
    payload: &Value,
) -> Option<String> {
    let call = build_panel_call_js("bridge", "setBridge", payload)?;
    let Some(origin) = authorized_origin else {
        return Some(call);
    };
    if super::addons::origin_of_url(loaded_url).as_deref() != Some(origin) {
        return None;
    }
    let origin_json = serde_json::to_string(origin).ok()?;
    Some(format!("if(location.origin==={origin_json}){{{call}}}"))
}

/// Builds an async JS expression invoking `window.__connPanel.handleToolCall(tool, args)`,
/// briefly waiting for the page's module script to register `window.__connPanel` on cold boot.
fn build_tool_call_js(tool: &str, args: &Value) -> Result<String, String> {
    let tool_json = escape_js_json(
        serde_json::to_string(tool)
            .map_err(|err| format!("failed to serialize tool name: {err}"))?,
    );
    let args_json = escape_js_json(
        serde_json::to_string(args)
            .map_err(|err| format!("failed to serialize tool args: {err}"))?,
    );
    Ok(format!(
        "(async function(tool, args) {{\
            const deadline = Date.now() + 5000;\
            while ((!window.__connPanel || typeof window.__connPanel.handleToolCall !== \"function\") && Date.now() < deadline) {{\
                await new Promise((resolve) => setTimeout(resolve, 50));\
            }}\
            if (!window.__connPanel || typeof window.__connPanel.handleToolCall !== \"function\") {{\
                throw new Error(\"Panel does not implement window.__connPanel.handleToolCall\");\
            }}\
            return await window.__connPanel.handleToolCall(tool, args);\
        }})({tool_json}, {args_json})"
    ))
}

/// Extracts a return value or error message from a CDP `Runtime.evaluate` reply payload.
fn parse_cdp_eval_reply(reply: &Value) -> Result<Value, String> {
    if let Some(details) = reply.get("exceptionDetails") {
        let message = details
            .pointer("/exception/description")
            .and_then(Value::as_str)
            .or_else(|| details.pointer("/exception/value").and_then(Value::as_str))
            .or_else(|| details.get("text").and_then(Value::as_str))
            .unwrap_or("Uncaught exception in panel tool handler");
        return Err(message.to_owned());
    }
    Ok(reply
        .pointer("/result/value")
        .cloned()
        .unwrap_or(Value::Null))
}

fn evaluate_tool_call_on_cdp(
    cdp: conn_web::CdpHandle,
    tool: &str,
    args: &Value,
    timeout: Duration,
) -> oneshot::Receiver<Result<Value, String>> {
    let (result_tx, result_rx) = oneshot::channel();
    let expression = match build_tool_call_js(tool, args) {
        Ok(expr) => expr,
        Err(err) => {
            let _ = result_tx.send(Err(err));
            return result_rx;
        }
    };
    let tool_name = tool.to_owned();
    crate::live::RT.spawn(async move {
        let (cdp_tx, cdp_rx) = oneshot::channel::<Result<Value, String>>();
        cdp.send(
            "Runtime.evaluate",
            json!({
                "expression": expression,
                "awaitPromise": true,
                "returnByValue": true,
            }),
            Box::new(move |reply| {
                let _ = cdp_tx.send(reply);
            }),
        );
        let outcome = match tokio::time::timeout(timeout, cdp_rx).await {
            Ok(Ok(Ok(reply))) => parse_cdp_eval_reply(&reply),
            Ok(Ok(Err(err))) => Err(format!(
                "CDP evaluation failed for tool '{tool_name}': {err}"
            )),
            Ok(Err(_)) => Err(format!(
                "Panel surface closed while running tool '{tool_name}'"
            )),
            Err(_) => Err(format!(
                "Tool call '{tool_name}' timed out after {}s",
                timeout.as_secs()
            )),
        };
        let _ = result_tx.send(outcome);
    });
    result_rx
}

/// The size a hidden panel's page gets until the panel is laid out.
const HIDDEN_PAGE_BOUNDS: conn_web::Rect = conn_web::Rect {
    x: 0.0,
    y: 0.0,
    width: 900.0,
    height: 700.0,
};

/// The query parameters that carry a loopback panel's bridge credentials in its address.
pub(crate) const BRIDGE_URL_PARAMS: [&str; 2] = ["bridge", "token"];

/// [`BRIDGE_URL_PARAMS`] as the preview policy's private parameters, which the preview host
/// cuts from every answer a panel tab gives.
pub(crate) fn bridge_url_params() -> Vec<String> {
    BRIDGE_URL_PARAMS
        .iter()
        .map(|&key| key.to_owned())
        .collect()
}

/// `raw` without the bridge credentials a loopback panel's address carries, so they never reach
/// the server or an agent through the tab's reported address. The same cut as every answer's.
fn public_panel_url(raw: &str) -> String {
    conn_preview_driver::strip_query_params(raw, &bridge_url_params())
}

/// What a web panel tells its owner.
#[derive(Debug)]
pub(crate) enum WebPanelEvent {
    /// The panel loaded a page; the preview host reports its address.
    PageChanged,
    /// The user clicked a link off the panel's origin, or a new-tab link: it opens in a browser
    /// tab, and the panel stays where it is.
    OpenTab { url: String, background: bool },
}

struct PendingToolCall {
    id: u64,
    tool: String,
    args: Value,
    reply: oneshot::Sender<Result<Value, String>>,
}

/// GPUI entity hosting a mini web-app panel inside an offscreen CEF surface with live theme,
/// context, authenticated loopback bridge, static asset serving, and Annotator surface sync.
pub(crate) struct WebPanelHost {
    surface: Entity<IsolatedSurface>,
    _surface_sub: Subscription,
    bridge: Option<WebBridge>,
    attach_bridge_credentials: bool,
    /// Set for remote panels: credentials go only to documents of this exact origin.
    bridge_origin: Option<String>,
    tokens: Tokens,
    context: WebPanelContext,
    page_loaded: bool,
    next_tool_call_id: u64,
    pending_tool_calls: Vec<PendingToolCall>,
    /// The address the panel was made with, credentials included.
    target_url: String,
    /// The main frame's address: the last load, or a same-document change such as the
    /// `pushState` of a single-page panel.
    address: Option<String>,
    /// The name agents see for this panel's desktop tabs, such as "Orbit (panel)".
    preview_title: String,
    /// The desktop tabs agents drive this panel through: one per thread that holds it.
    preview_handles: Vec<(BrowserTabId, Arc<BrowserHandle>)>,
    /// Whether the page's control went to the handles since the page was made.
    control_attached: bool,
    /// The desktop tab whose thread the shared page shows now. Agents of other threads holding
    /// this panel are refused while it shows someone else's.
    serving: tokio::sync::watch::Sender<Option<BrowserTabId>>,
}

impl EventEmitter<WebPanelEvent> for WebPanelHost {}

impl Drop for WebPanelHost {
    fn drop(&mut self) {
        self.serving.send_replace(None);
        for (_, handle) in &self.preview_handles {
            handle.set_control(None);
            handle.set_panel_gate(None);
        }
    }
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
    /// Lazily starts the loopback [`WebBridge`] and mounts the offscreen CEF surface for `config`.
    pub(crate) fn new(
        config: WebPanelConfig,
        tokens: Tokens,
        context: WebPanelContext,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) -> Self {
        let bridge = if config.needs_bridge() {
            match WebBridge::start_with_config(config.bridge_config()) {
                Ok(bridge) => Some(bridge),
                Err(err) => {
                    log::warn!("could not start web panel loopback bridge: {err}");
                    None
                }
            }
        } else {
            None
        };
        if let Some(bridge) = &bridge {
            bridge.set_requests_scope(context.project_id.as_deref());
        }
        let bridge_url_owned = bridge.as_ref().map(WebBridge::url);
        let bridge_parts = bridge
            .as_ref()
            .zip(bridge_url_owned.as_deref())
            .map(|(bridge, url)| (url, bridge.token()));
        let (target_url, attach_bridge_credentials) = config.resolve_target_url(bridge_parts);
        let config_bridge_origin = config.credential_origin(bridge_url_owned.as_deref());
        let ax_id = format!("web-panel-{}", config.id);
        let annotator_id = format!("web-panel.{}", config.id);
        let label = config.label;
        let preview_title = format!("{label} (panel)");
        let surface_url = target_url.clone();
        let surface_url_origin = target_url.clone();
        let surface = cx.new(|cx| {
            let mut surface = IsolatedSurface::new_url(
                surface_url,
                ax_id,
                label.clone(),
                tokens.clone(),
                window,
                cx,
            );
            surface.set_annotator_surface(annotator_id, label);
            // The panel never leaves the origin it was made with, whatever it clicks or follows.
            surface.set_navigation_origin(super::addons::origin_of_url(&surface_url_origin));
            surface
        });
        let surface_sub = cx.subscribe(&surface, |this, _, event: &SurfaceEvent, cx| {
            #[cfg(feature = "panel-api")]
            if let Some(nodes) = this.bridge.as_ref().and_then(|b| b.nodes.as_ref()) {
                match event {
                    SurfaceEvent::UserInput => nodes.user_input(),
                    SurfaceEvent::PageLoaded { .. } => nodes.revoke("Panel navigated"),
                    _ => {}
                }
            }
            match event {
                SurfaceEvent::PageLoaded { url } => {
                    this.page_loaded = true;
                    this.address = Some(url.clone());
                    this.push_bridge(url, cx);
                    this.push_theme(cx);
                    this.push_context(cx);
                    this.flush_pending_tool_calls(cx);
                    this.sync_preview_handles(cx);
                    cx.emit(WebPanelEvent::PageChanged);
                }
                SurfaceEvent::AddressChanged { url } => this.address_changed(url, cx),
                SurfaceEvent::OpenTab(request) => cx.emit(WebPanelEvent::OpenTab {
                    url: request.url.clone(),
                    background: request.background,
                }),
                SurfaceEvent::Message(_) | SurfaceEvent::UserInput => {}
            }
        });

        Self {
            surface,
            _surface_sub: surface_sub,
            bridge,
            attach_bridge_credentials,
            bridge_origin: config_bridge_origin,
            tokens,
            context,
            page_loaded: false,
            next_tool_call_id: 1,
            pending_tool_calls: Vec::new(),
            target_url,
            address: None,
            preview_title,
            preview_handles: Vec::new(),
            control_attached: false,
            serving: tokio::sync::watch::Sender::new(None),
        }
    }

    /// Records whose thread the shared page shows now: `tab` is that thread's desktop tab for
    /// this panel, `None` for no thread (a draft).
    pub(crate) fn set_serving_tab(&self, tab: Option<BrowserTabId>, cx: &mut Context<'_, Self>) {
        let changed = self.serving.send_if_modified(|held| {
            let changed = *held != tab;
            *held = tab;
            changed
        });
        // The page is now the new thread's; the others keep what they last saw. Its tab took
        // new facts without a load, so the host must hear of them.
        if changed && self.write_preview_facts() {
            cx.emit(WebPanelEvent::PageChanged);
        }
    }

    /// The main frame moved to `url`. Only the serving thread's tab takes it.
    fn address_changed(&mut self, url: &str, cx: &mut Context<'_, Self>) {
        if self.address.as_deref() == Some(url) {
            return;
        }
        self.address = Some(url.to_owned());
        if self.write_preview_facts() {
            cx.emit(WebPanelEvent::PageChanged);
        }
    }

    /// The title of this panel's desktop tabs, which tells agents it is a panel.
    pub(crate) fn preview_title(&self) -> &str {
        &self.preview_title
    }

    /// The origin agents may navigate this panel within: the one it was made with.
    pub(crate) fn origin(&self) -> Option<String> {
        super::addons::origin_of_url(&self.target_url)
    }

    /// The address the panel shows, without bridge credentials.
    pub(crate) fn current_url(&self) -> String {
        public_panel_url(self.address.as_deref().unwrap_or(&self.target_url))
    }

    /// Hands the panel the desktop tabs agents drive it through, with what they may do there.
    /// The panel's page, once it exists, is theirs; tabs no longer listed let go of it.
    pub(crate) fn set_preview_handles(
        &mut self,
        handles: Vec<(BrowserTabId, Arc<BrowserHandle>)>,
        policy: PagePolicy,
        cx: &mut Context<'_, Self>,
    ) {
        let policy = PagePolicy {
            origin: self.origin(),
            name: format!("the {} tab", self.preview_title),
            ..policy
        };
        let control = self.surface.read(cx).control();
        for (_, old) in &self.preview_handles {
            if !handles.iter().any(|(_, handle)| Arc::ptr_eq(handle, old)) {
                old.set_control(None);
                old.set_panel_gate(None);
            }
        }
        for (_, handle) in &handles {
            handle.set_policy(policy.clone());
            // Before the page: no request may reach it unchecked.
            handle.set_panel_gate(Some(self.serving.subscribe()));
            let known = self
                .preview_handles
                .iter()
                .any(|(_, old)| Arc::ptr_eq(handle, old));
            if (!known || !self.control_attached) && control.is_some() {
                handle.set_control(control.clone());
            }
        }
        self.preview_handles = handles;
        self.control_attached = control.is_some();
        if self.write_preview_facts() {
            cx.emit(WebPanelEvent::PageChanged);
        }
    }

    /// Makes the panel's page even while it is hidden, for an agent's request.
    pub(crate) fn make_page_for_agent(&mut self, cx: &mut Context<'_, Self>) {
        self.surface.update(cx, |surface, cx| {
            surface.make_view_while_hidden(HIDDEN_PAGE_BOUNDS, cx);
        });
    }

    /// Gives the handles the page once it exists, and the panel's address and title.
    fn sync_preview_handles(&mut self, cx: &mut Context<'_, Self>) {
        if !self.control_attached
            && let Some(control) = self.surface.read(cx).control()
        {
            for (_, handle) in &self.preview_handles {
                handle.set_control(Some(control.clone()));
            }
            self.control_attached = true;
        }
        self.write_preview_facts();
    }

    /// The page's address and title go to the tab of the thread it shows. The other threads'
    /// tabs keep their own last facts: the page is not theirs now. Whether that tab's facts
    /// changed.
    fn write_preview_facts(&self) -> bool {
        let Some(serving) = *self.serving.borrow() else {
            return false;
        };
        let Some((_, handle)) = self.preview_handles.iter().find(|(id, _)| *id == serving) else {
            return false;
        };
        handle.set_facts(PageFacts {
            url: self.current_url(),
            title: self.preview_title.clone(),
            ..PageFacts::default()
        })
    }

    /// The address the panel was made with, without bridge credentials: what a thread's tab
    /// shows before the shared page serves it.
    pub(crate) fn resting_url(&self) -> String {
        public_panel_url(&self.target_url)
    }

    /// Stands in for the main frame's address changing to `url`, by a load or a `pushState`.
    #[cfg(test)]
    pub(crate) fn address_changed_for_test(&mut self, url: &str, cx: &mut Context<'_, Self>) {
        self.address_changed(url, cx);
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
        #[cfg(feature = "panel-api")]
        if let Some(nodes) = self.bridge.as_ref().and_then(|b| b.nodes.as_ref()) {
            nodes.revoke("Panel context changed");
        }
        if let Some(bridge) = &self.bridge {
            bridge.set_requests_scope(context.project_id.as_deref());
        }
        self.context = context;
        if self.page_loaded {
            self.push_context(cx);
        }
    }

    pub(super) fn tab_closed(&self) {
        #[cfg(feature = "panel-api")]
        if let Some(nodes) = self
            .bridge
            .as_ref()
            .and_then(|bridge| bridge.nodes.as_ref())
        {
            nodes.revoke("Panel closed");
        }
    }

    pub(crate) fn set_visible(&mut self, visible: bool, cx: &mut Context<'_, Self>) {
        self.surface
            .update(cx, |surface, cx| surface.set_visible(visible, cx));
    }

    /// Reloads the web panel's current page and re-pushes theme/context once it finishes loading.
    pub(crate) fn reload(&mut self, cx: &mut Context<'_, Self>) {
        self.page_loaded = false;
        self.surface.read(cx).reload_page();
    }

    /// Invokes `window.__connPanel.handleToolCall(tool, args)` via CDP `Runtime.evaluate`
    /// (`awaitPromise: true, returnByValue: true`) with a bounded timeout.
    ///
    /// If the offscreen surface is still loading its initial `PageLoaded`, the call is queued
    /// cleanly and dispatched as soon as the page finishes loading (bounded by
    /// `PAGE_LOAD_WAIT_TIMEOUT`).
    pub(crate) fn invoke_tool(
        &mut self,
        tool: &str,
        args: Value,
        cx: &mut Context<'_, Self>,
    ) -> oneshot::Receiver<Result<Value, String>> {
        if self.page_loaded {
            if let Some(cdp) = self.surface.read(cx).cdp() {
                return evaluate_tool_call_on_cdp(cdp, tool, &args, TOOL_CALL_TIMEOUT);
            }
            let (tx, rx) = oneshot::channel();
            let _ = tx.send(Err("Web panel surface is not ready yet.".to_owned()));
            return rx;
        }
        if let Some(reason) = self.surface.read(cx).unavailable_reason() {
            let (tx, rx) = oneshot::channel();
            let _ = tx.send(Err(format!("Web panel surface is unavailable: {reason}")));
            return rx;
        }

        let (tx, rx) = oneshot::channel();
        let id = self.next_tool_call_id;
        self.next_tool_call_id = self.next_tool_call_id.wrapping_add(1);
        self.pending_tool_calls.push(PendingToolCall {
            id,
            tool: tool.to_owned(),
            args,
            reply: tx,
        });
        cx.spawn(async move |this, cx| {
            cx.background_executor().timer(PAGE_LOAD_WAIT_TIMEOUT).await;
            let _ = this.update(cx, |host, cx| {
                if let Some(pos) = host.pending_tool_calls.iter().position(|c| c.id == id) {
                    let pending = host.pending_tool_calls.remove(pos);
                    let message = host.surface.read(cx).unavailable_reason().map_or_else(
                        || {
                            format!(
                                "Web panel did not finish loading within {}s.",
                                PAGE_LOAD_WAIT_TIMEOUT.as_secs()
                            )
                        },
                        |reason| format!("Web panel surface is unavailable: {reason}"),
                    );
                    let _ = pending.reply.send(Err(message));
                }
            });
        })
        .detach();
        rx
    }

    fn flush_pending_tool_calls(&mut self, cx: &mut Context<'_, Self>) {
        if self.pending_tool_calls.is_empty() {
            return;
        }
        let pending = std::mem::take(&mut self.pending_tool_calls);
        let cdp = self.surface.read(cx).cdp();
        for call in pending {
            let Some(cdp) = cdp.clone() else {
                let _ = call
                    .reply
                    .send(Err("Web panel surface is not ready yet.".to_owned()));
                continue;
            };
            let eval_rx = evaluate_tool_call_on_cdp(cdp, &call.tool, &call.args, TOOL_CALL_TIMEOUT);
            let reply = call.reply;
            crate::live::RT.spawn(async move {
                let outcome = match eval_rx.await {
                    Ok(res) => res,
                    Err(_) => Err("Panel tool call cancelled.".to_owned()),
                };
                let _ = reply.send(outcome);
            });
        }
    }

    fn push_bridge(&self, loaded_url: &str, cx: &Context<'_, Self>) {
        if !self.attach_bridge_credentials {
            return;
        }
        let Some(bridge) = self.bridge.as_ref() else {
            return;
        };
        let payload = json!({
            "url": bridge.url(),
            "token": bridge.token(),
        });
        if let Some(code) =
            build_bridge_delivery_js(self.bridge_origin.as_deref(), loaded_url, &payload)
        {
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

    #[cfg(feature = "panel-api")]
    #[gpui_kit::test]
    fn closing_orbit_revokes_nodes_but_switching_tabs_preserves_selection(
        cx: &mut gpui_kit::TestAppContext,
    ) {
        use super::super::RightPanel;
        use conn_state::{PanelSurface, RightPanelTab};

        let tokens = Tokens::derive(&conn_theme::theme_by_id("dark-ocean").unwrap());
        cx.update(|cx| {
            gpui_kit::init(cx);
            crate::theme::apply_kit_theme(&tokens, cx);
        });
        let (panel, _) = cx.add_window_view(|window, cx| {
            let mut panel = RightPanel::new(tokens.clone(), None, window, cx);
            let context = panel.web_panel_context();
            let host = cx.new(|cx| {
                WebPanelHost::new(
                    WebPanelConfig {
                        id: "orbit".into(),
                        label: "Orbit".into(),
                        external_url: Some("https://panel-dev.orbit-panel.test:5173".into()),
                        static_root: None,
                        capabilities: vec![CAPABILITY_ORBIT_GATEWAY.into()],
                        requests_store: None,
                    },
                    tokens.clone(),
                    context,
                    window,
                    cx,
                )
            });
            panel.addon_hosts.insert("orbit".into(), host);
            panel
        });
        let relay = panel.read_with(cx, |panel, cx| {
            panel.addon_hosts["orbit"]
                .read(cx)
                .bridge
                .as_ref()
                .unwrap()
                .nodes
                .as_ref()
                .unwrap()
                .clone()
        });
        let orbit = PanelSurface::Kind(RightPanelTab::Addon("orbit".into()));
        for shell_close in [false, true] {
            panel.update(cx, |panel, cx| panel.set_surface(&orbit, cx));
            relay.user_input();
            let selected = relay
                .command(
                    "/api/desktop-nodes/select",
                    br#"{"projectId":89,"instanceId":4197}"#,
                    "http://127.0.0.1:12345",
                )
                .unwrap();
            panel.update(cx, |panel, cx| panel.set_tab(RightPanelTab::Files, cx));
            assert_eq!(
                serde_json::to_value(relay.status()).unwrap()["state"],
                "awaitingBrowser"
            );
            panel.update(cx, |panel, cx| {
                if shell_close {
                    panel.close_surface(&orbit, cx);
                } else {
                    panel.close_tab(&orbit, cx);
                }
                assert!(panel.addon_hosts.contains_key("orbit"));
            });
            let status = serde_json::to_value(relay.status()).unwrap();
            assert_eq!(status["state"], "detached");
            assert_eq!(status["reason"], "Panel closed");
            let pair = serde_json::to_vec(&json!({
                "selectionId": serde_json::to_value(selected).unwrap()["selectionId"],
                "browserId": uuid::Uuid::new_v4()
            }))
            .unwrap();
            assert_eq!(
                relay
                    .command("/api/desktop-nodes/pair", &pair, "http://127.0.0.1:12345")
                    .err()
                    .unwrap()
                    .0,
                409
            );
        }
    }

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

    #[test]
    fn build_tool_call_js_invokes_handle_tool_call_safely() {
        let js = build_tool_call_js(
            "api_request",
            &json!({ "url": "http://127.0.0.1:8080/health", "method": "GET" }),
        )
        .expect("tool call JS should build");
        assert!(js.contains("window.__connPanel.handleToolCall"));
        assert!(js.contains("\"api_request\""));
        assert!(js.contains("http://127.0.0.1:8080/health"));
    }

    #[test]
    fn parse_cdp_eval_reply_handles_values_and_exceptions() {
        let ok_reply = json!({
            "result": { "type": "object", "value": { "status": 200, "ok": true } }
        });
        assert_eq!(
            parse_cdp_eval_reply(&ok_reply),
            Ok(json!({ "status": 200, "ok": true }))
        );

        let err_reply = json!({
            "result": { "type": "object", "subtype": "error" },
            "exceptionDetails": {
                "text": "Uncaught (in promise)",
                "exception": { "description": "Error: Unknown tool: bogus" }
            }
        });
        assert_eq!(
            parse_cdp_eval_reply(&err_reply),
            Err("Error: Unknown tool: bogus".to_owned())
        );
    }

    #[test]
    fn remote_orbit_panel_does_not_receive_web_bridge_token() {
        let orbit_addon = PanelAddon {
            manifest: super::super::addons::PanelAddonManifest {
                id: "orbit".to_owned(),
                name: "Orbit".to_owned(),
                icon: Some("server".to_owned()),
                needs_project: false,
                entry: None,
                url: Some("https://orbit.test".to_owned()),
                preview_url: None,
                orbit_project: None,
                dev_url: None,
                capabilities: Vec::new(),
                tools: Vec::new(),
            },
            root_dir: None,
            entry_rel_path: None,
            synced: false,
            bundled: false,
        };
        let config = WebPanelConfig::for_addon(&orbit_addon);
        assert!(
            !config.needs_bridge(),
            "remote Orbit panel with no local entry/capabilities must not start a WebBridge"
        );
        assert!(
            !config.should_attach_bridge_credentials("https://orbit.test"),
            "remote Orbit panel must never attach bridge credentials"
        );
        let (target_url, attach) =
            config.resolve_target_url(Some(("http://127.0.0.1:54321", "super-secret-token")));
        assert_eq!(target_url, "https://orbit.test");
        assert!(!attach);
        assert!(!target_url.contains("token="));
        assert!(!target_url.contains("bridge="));

        // Even if a remote HTTPS panel tried to declare local capabilities, never leak the token
        // to a non-loopback origin.
        let mut remote_with_caps = config;
        remote_with_caps.capabilities = vec!["api.send".to_owned()];
        assert!(!remote_with_caps.needs_bridge());
        let (remote_url, remote_attach) = remote_with_caps
            .resolve_target_url(Some(("http://127.0.0.1:54321", "super-secret-token")));
        assert_eq!(remote_url, "https://orbit.test");
        assert!(!remote_attach);
    }

    #[test]
    fn orbit_hosted_panel_with_orbit_gateway_capability_uses_clean_url_and_scoped_bridge() {
        let orbit_addon = PanelAddon {
            manifest: super::super::addons::PanelAddonManifest {
                id: "orbit".to_owned(),
                name: "Orbit".to_owned(),
                icon: Some("orbit".to_owned()),
                needs_project: false,
                entry: None,
                url: Some("https://orbit-panel.test".to_owned()),
                preview_url: None,
                orbit_project: Some("orbit-panel".to_owned()),
                dev_url: None,
                capabilities: vec![CAPABILITY_ORBIT_GATEWAY.to_owned(), "api.send".to_owned()],
                tools: Vec::new(),
            },
            root_dir: None,
            entry_rel_path: None,
            synced: false,
            bundled: false,
        };
        let config = WebPanelConfig::for_addon(&orbit_addon);
        assert!(config.needs_bridge());
        let caps = config.effective_capabilities("https://orbit-panel.test");
        assert!(caps.contains(CAPABILITY_ORBIT_GATEWAY));
        assert!(
            !caps.contains("api.send"),
            "remote Orbit panel must never escalate to unrestricted api.send"
        );
        let (target_url, attach) =
            config.resolve_target_url(Some(("http://127.0.0.1:54321", "tok-orbit")));
        assert!(attach, "in-memory setBridge push is authorized");
        assert_eq!(
            target_url, "https://orbit-panel.test",
            "navigation URL must stay clean without ?bridge= or ?token="
        );

        // Public non-Orbit HTTPS origins never receive orbit.gateway even if declared.
        let public_cfg = WebPanelConfig {
            id: "public".to_owned(),
            label: "Public".to_owned(),
            external_url: Some("https://example.com".to_owned()),
            static_root: None,
            capabilities: vec![CAPABILITY_ORBIT_GATEWAY.to_owned()],
            requests_store: None,
        };
        assert!(!public_cfg.needs_bridge());
        assert!(
            public_cfg
                .effective_capabilities("https://example.com")
                .is_empty()
        );
        let (public_url, public_attach) =
            public_cfg.resolve_target_url(Some(("http://127.0.0.1:54321", "tok-orbit")));
        assert_eq!(public_url, "https://example.com");
        assert!(!public_attach);
    }

    #[test]
    fn remote_panel_bridge_gets_no_static_root_but_loopback_keeps_it() {
        let root = StaticAddonRoot {
            root_dir: std::path::PathBuf::from("/tmp/orbit-addon"),
            entry_rel_path: "dist/index.html".to_owned(),
        };
        let config = |external: Option<&str>| WebPanelConfig {
            id: "orbit".to_owned(),
            label: "Orbit".to_owned(),
            external_url: external.map(str::to_owned),
            static_root: Some(root.clone()),
            capabilities: vec![CAPABILITY_ORBIT_GATEWAY.to_owned()],
            requests_store: None,
        };

        let remote = config(Some("https://orbit-panel.test")).bridge_config();
        assert!(
            remote.static_roots.is_empty(),
            "remote origin reads no files"
        );
        assert!(remote.allowed_origins.contains("https://orbit-panel.test"));

        let loopback = config(Some("http://127.0.0.1:5173")).bridge_config();
        assert!(loopback.static_roots.contains_key("orbit"));
        assert!(loopback.allowed_origins.is_empty());

        let bundled = config(None).bridge_config();
        assert!(bundled.static_roots.contains_key("orbit"));
        assert!(bundled.allowed_origins.is_empty());
    }

    #[test]
    fn bridge_config_scopes_nodes_by_id_and_preserves_saved_requests() {
        let store = std::path::PathBuf::from("/tmp/requests.json");
        for id in ["orbit", "api", "other", "orbit-other", "Orbit"] {
            for (url, requests, origin) in [
                (None, Some(store.clone()), None),
                (
                    Some("http://127.0.0.1:5173/panel"),
                    Some(store.clone()),
                    Some("http://127.0.0.1:5173"),
                ),
                (
                    Some("https://orbit-panel.test/panel"),
                    None,
                    Some("https://orbit-panel.test"),
                ),
            ] {
                let bridge = WebPanelConfig {
                    id: id.into(),
                    label: id.into(),
                    external_url: url.map(str::to_owned),
                    static_root: None,
                    capabilities: vec![CAPABILITY_ORBIT_GATEWAY.into()],
                    requests_store: Some(store.clone()),
                }
                .bridge_config();
                assert_eq!(bridge.orbit_panel, id == "orbit");
                assert_eq!(bridge.requests_store, requests);
                assert_eq!(bridge.requests_origin.as_deref(), origin);
            }
        }
    }

    #[test]
    fn a_panels_reported_url_never_carries_bridge_credentials() {
        assert_eq!(
            public_panel_url(
                "http://127.0.0.1:5000/panels/api/dist/index.html?bridge=http%3A%2F%2F127.0.0.1%3A5000&token=secret"
            ),
            "http://127.0.0.1:5000/panels/api/dist/index.html"
        );
        assert_eq!(
            public_panel_url("http://127.0.0.1:5000/a?view=nodes&token=secret"),
            "http://127.0.0.1:5000/a?view=nodes"
        );
        assert_eq!(
            public_panel_url("https://orbit-panel.test/nodes?view=all"),
            "https://orbit-panel.test/nodes?view=all"
        );
    }

    #[test]
    fn remote_bridge_credentials_reach_only_the_authorized_origin() {
        let payload = json!({ "url": "http://127.0.0.1:1", "token": "tok" });
        let origin = Some("https://orbit-panel.test");

        let Some(js) =
            build_bridge_delivery_js(origin, "https://orbit-panel.test/app?x=1", &payload)
        else {
            panic!("same-origin document gets the bridge");
        };
        assert!(js.starts_with("if(location.origin===\"https://orbit-panel.test\")"));
        assert!(js.contains("setBridge"));

        for redirected in [
            "https://evil.example/",
            "https://orbit-panel.test.evil.example/",
            "http://orbit-panel.test/",
            "https://orbit-panel.test:8443/",
            "about:blank",
            "",
        ] {
            assert!(
                build_bridge_delivery_js(origin, redirected, &payload).is_none(),
                "{redirected} must get nothing"
            );
        }

        // Bundled and loopback panels keep main's unconditional delivery.
        let Some(local) = build_bridge_delivery_js(None, "https://anything.example/", &payload)
        else {
            panic!("local panels always get the bridge");
        };
        assert!(local.starts_with("(function(p)"));
        assert_eq!(
            WebPanelConfig {
                id: "l".to_owned(),
                label: "L".to_owned(),
                external_url: Some("http://127.0.0.1:5173".to_owned()),
                static_root: None,
                capabilities: vec![CAPABILITY_ORBIT_GATEWAY.to_owned()],
                requests_store: None,
            }
            .remote_bridge_origin(),
            None
        );
    }

    #[test]
    fn local_and_loopback_panels_with_capabilities_keep_web_bridge_credentials() {
        // 1. Local static add-on declaring `api.send` receives bridge + token.
        let local_static = PanelAddon {
            manifest: super::super::addons::PanelAddonManifest {
                id: "api-addon".to_owned(),
                name: "API Client".to_owned(),
                icon: Some("plug".to_owned()),
                needs_project: false,
                entry: Some("dist/index.html".to_owned()),
                url: None,
                preview_url: None,
                orbit_project: None,
                dev_url: None,
                capabilities: vec!["api.send".to_owned()],
                tools: Vec::new(),
            },
            root_dir: Some(std::path::PathBuf::from("/tmp/api-addon")),
            entry_rel_path: Some("dist/index.html".to_owned()),
            synced: false,
            bundled: false,
        };
        let static_cfg = WebPanelConfig::for_addon(&local_static);
        assert!(static_cfg.needs_bridge());
        let (static_url, static_attach) =
            static_cfg.resolve_target_url(Some(("http://127.0.0.1:54321", "tok123")));
        assert!(static_attach);
        assert!(static_url.starts_with("http://127.0.0.1:54321/panels/api-addon/dist/index.html?"));
        assert!(static_url.contains("bridge=http%3A%2F%2F127.0.0.1%3A54321"));
        assert!(static_url.contains("token=tok123"));

        // 2. Local loopback devUrl with `api.send` receives bridge + token.
        let loopback_dev = WebPanelConfig {
            id: "api".to_owned(),
            label: "API Panel".to_owned(),
            external_url: Some("http://127.0.0.1:5181".to_owned()),
            static_root: None,
            capabilities: vec!["api.send".to_owned()],
            requests_store: None,
        };
        assert!(loopback_dev.needs_bridge());
        let (dev_url, dev_attach) =
            loopback_dev.resolve_target_url(Some(("http://127.0.0.1:54321", "tok123")));
        assert!(dev_attach);
        assert!(dev_url.contains("token=tok123"));

        // 3. Loopback devUrl WITHOUT capabilities does not need a bridge or token.
        let loopback_no_caps = WebPanelConfig {
            id: "notes".to_owned(),
            label: "Notes".to_owned(),
            external_url: Some("http://127.0.0.1:5182".to_owned()),
            static_root: None,
            capabilities: Vec::new(),
            requests_store: None,
        };
        assert!(!loopback_no_caps.needs_bridge());
        let (no_caps_url, no_caps_attach) =
            loopback_no_caps.resolve_target_url(Some(("http://127.0.0.1:54321", "tok123")));
        assert_eq!(no_caps_url, "http://127.0.0.1:5182");
        assert!(!no_caps_attach);
    }

    #[test]
    fn bridge_credentials_reach_only_the_configured_origin() {
        let dev = WebPanelConfig {
            id: "api-addon".to_owned(),
            label: "API Client".to_owned(),
            external_url: Some("http://127.0.0.1:5181/".to_owned()),
            static_root: None,
            capabilities: vec!["api.send".to_owned()],
            requests_store: Some(std::path::PathBuf::from("/tmp/api-requests.json")),
        };
        let origin = dev.credential_origin(Some("http://127.0.0.1:40000"));
        assert_eq!(origin.as_deref(), Some("http://127.0.0.1:5181"));
        let payload = json!({ "url": "http://127.0.0.1:40000", "token": "t" });
        for other in [
            "http://127.0.0.1:5182/",
            "http://localhost:5181/",
            "https://127.0.0.1:5181/",
        ] {
            assert!(
                build_bridge_delivery_js(origin.as_deref(), other, &payload).is_none(),
                "{other}"
            );
        }
        assert!(
            build_bridge_delivery_js(origin.as_deref(), "http://127.0.0.1:5181/x", &payload)
                .is_some()
        );
        let bundled = WebPanelConfig {
            external_url: None,
            ..dev
        };
        assert_eq!(
            bundled
                .credential_origin(Some("http://127.0.0.1:40000"))
                .as_deref(),
            Some("http://127.0.0.1:40000")
        );
    }
}
