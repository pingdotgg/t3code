//! Standalone GPUI-free declarative browser panel program speaking `conn-panel-proto` over stdio.
//!
//! Designed to compile in ~1 second with zero GPUI or `conn-app` dependencies so `ConnApp` can
//! hot-reload the native browser toolbar live without restarting the host or dropping live CEF
//! browser surfaces.
#![forbid(unsafe_code)]

use std::collections::HashMap;
use std::io::{self, BufRead, Write};

use conn_panel_proto::{
    BrowserCmd, ColorScheme, HostSlotKind, IconName, MenuItem, PanelInbound, PanelOutbound,
    UiEventKind, UiNode, decode_line, encode_line,
};

const DEFAULT_OWNER: &str = "default";
const SEARCH_URL: &str = "https://duckduckgo.com/?q=";
const URL_INPUT_ID: &str = "url.input";
const URL_SUBMIT_ID: &str = "url.submit";
const TAB_SELECT_PREFIX: &str = "tab.select:";
const TAB_CLOSE_PREFIX: &str = "tab.close:";

/// One logical browser tab whose CEF `BrowserView` lives on the host under `surface_id`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TabState {
    pub surface_id: String,
    pub url: String,
    pub url_draft: String,
    pub title: String,
    pub loading: bool,
    pub can_go_back: bool,
    pub can_go_forward: bool,
    pub appearance: ColorScheme,
}

impl TabState {
    fn new(surface_id: String) -> Self {
        Self {
            surface_id,
            url: String::new(),
            url_draft: String::new(),
            title: String::new(),
            loading: false,
            can_go_back: false,
            can_go_forward: false,
            appearance: ColorScheme::System,
        }
    }

    fn has_openable_url(&self) -> bool {
        let url = self.url.trim();
        !url.is_empty() && !url.eq_ignore_ascii_case("about:blank")
    }
}

/// Per-owner (thread / project) browser tab set.
#[derive(Clone, Debug)]
struct OwnerState {
    next_tab_seq: u64,
    tabs: Vec<TabState>,
    active_surface_id: String,
}

impl OwnerState {
    fn new(owner_key: &str) -> Self {
        let first_id = surface_id_for(owner_key, 1);
        Self {
            next_tab_seq: 2,
            tabs: vec![TabState::new(first_id.clone())],
            active_surface_id: first_id,
        }
    }

    fn active_tab(&self) -> Option<&TabState> {
        self.tabs
            .iter()
            .find(|t| t.surface_id == self.active_surface_id)
            .or_else(|| self.tabs.first())
    }

    fn active_tab_mut(&mut self) -> Option<&mut TabState> {
        let active = self.active_surface_id.clone();
        if let Some(pos) = self.tabs.iter().position(|t| t.surface_id == active) {
            return self.tabs.get_mut(pos);
        }
        self.tabs.first_mut()
    }

    fn open_tab(&mut self, owner_key: &str) -> &TabState {
        let id = surface_id_for(owner_key, self.next_tab_seq);
        self.next_tab_seq = self.next_tab_seq.saturating_add(1);
        self.tabs.push(TabState::new(id.clone()));
        self.active_surface_id = id;
        // Just pushed a tab above, so `last()` always exists.
        self.tabs
            .last()
            .unwrap_or_else(|| unreachable!("tab just pushed"))
    }

    fn close_tab(&mut self, surface_id: &str) -> bool {
        if self.tabs.len() <= 1 {
            return false;
        }
        let Some(pos) = self.tabs.iter().position(|t| t.surface_id == surface_id) else {
            return false;
        };
        self.tabs.remove(pos);
        if self.active_surface_id == surface_id {
            let next_idx = pos.min(self.tabs.len().saturating_sub(1));
            if let Some(tab) = self.tabs.get(next_idx) {
                self.active_surface_id = tab.surface_id.clone();
            }
        }
        true
    }

    #[expect(
        clippy::too_many_arguments,
        reason = "mirrors PanelInbound::BrowserState fields directly"
    )]
    fn adopt_or_update_surface(
        &mut self,
        surface_id: &str,
        url: String,
        title: String,
        loading: bool,
        can_go_back: bool,
        can_go_forward: bool,
        appearance: Option<ColorScheme>,
    ) {
        if let Some(tab) = self.tabs.iter_mut().find(|t| t.surface_id == surface_id) {
            if tab.url != url {
                tab.url_draft = display_url(&url);
                tab.url = url;
            }
            tab.title = title;
            tab.loading = loading;
            tab.can_go_back = can_go_back;
            tab.can_go_forward = can_go_forward;
            if let Some(scheme) = appearance {
                tab.appearance = scheme;
            }
            return;
        }
        let mut tab = TabState::new(surface_id.to_owned());
        tab.url_draft = display_url(&url);
        tab.url = url;
        tab.title = title;
        tab.loading = loading;
        tab.can_go_back = can_go_back;
        tab.can_go_forward = can_go_forward;
        if let Some(scheme) = appearance {
            tab.appearance = scheme;
        }
        if let Some(seq) = parse_surface_seq(surface_id) {
            self.next_tab_seq = self.next_tab_seq.max(seq.saturating_add(1));
        }
        self.tabs.push(tab);
    }
}

/// Stateful reducer for the standalone declarative browser panel.
#[derive(Clone, Debug)]
pub struct BrowserPanelApp {
    active_owner: String,
    owners: HashMap<String, OwnerState>,
}

impl Default for BrowserPanelApp {
    fn default() -> Self {
        Self::new()
    }
}

impl BrowserPanelApp {
    /// Creates a new app state with a default owner and one empty tab.
    #[must_use]
    pub fn new() -> Self {
        let mut owners = HashMap::new();
        owners.insert(DEFAULT_OWNER.to_owned(), OwnerState::new(DEFAULT_OWNER));
        Self {
            active_owner: DEFAULT_OWNER.to_owned(),
            owners,
        }
    }

    /// Processes one inbound message from `ConnApp` and returns outbound messages to emit.
    pub fn handle(&mut self, msg: PanelInbound) -> Vec<PanelOutbound> {
        match msg {
            PanelInbound::Init { owner_key, .. }
            | PanelInbound::ContextChanged { owner_key, .. } => {
                let key = normalize_owner_key(&owner_key);
                self.active_owner = key.clone();
                self.owners
                    .entry(key.clone())
                    .or_insert_with(|| OwnerState::new(&key));
                vec![PanelOutbound::Render {
                    tree: self.render_tree(),
                }]
            }
            PanelInbound::BrowserState {
                surface_id,
                url,
                title,
                loading,
                can_go_back,
                can_go_forward,
                appearance,
            } => {
                let target_owner = owner_key_from_surface(&surface_id)
                    .map(str::to_owned)
                    .unwrap_or_else(|| self.active_owner.clone());
                let owner = self
                    .owners
                    .entry(target_owner.clone())
                    .or_insert_with(|| OwnerState::new(&target_owner));
                owner.adopt_or_update_surface(
                    &surface_id,
                    url,
                    title,
                    loading,
                    can_go_back,
                    can_go_forward,
                    appearance,
                );
                if target_owner == self.active_owner {
                    vec![PanelOutbound::Render {
                        tree: self.render_tree(),
                    }]
                } else {
                    Vec::new()
                }
            }
            PanelInbound::UiEvent { id, kind } => self.handle_ui_event(&id, kind),
        }
    }

    fn handle_ui_event(&mut self, id: &str, kind: UiEventKind) -> Vec<PanelOutbound> {
        let owner_key = self.active_owner.clone();
        let owner = self
            .owners
            .entry(owner_key.clone())
            .or_insert_with(|| OwnerState::new(&owner_key));

        match kind {
            UiEventKind::Change { value } => {
                if id == URL_INPUT_ID
                    && let Some(tab) = owner.active_tab_mut()
                {
                    tab.url_draft = value;
                }
                // Keep typing 100% local to the host InputState without round-trip re-renders.
                Vec::new()
            }
            UiEventKind::Submit { value } => {
                if id != URL_SUBMIT_ID && id != URL_INPUT_ID {
                    return Vec::new();
                }
                let normalized = normalize_url(&value);
                let Some(tab) = owner.active_tab_mut() else {
                    return Vec::new();
                };
                let surface_id = tab.surface_id.clone();
                tab.url = normalized.clone();
                tab.url_draft = display_url(&normalized);
                tab.loading = normalized != "about:blank";
                vec![
                    PanelOutbound::BrowserCommand {
                        surface_id,
                        command: BrowserCmd::Navigate { url: normalized },
                    },
                    PanelOutbound::Render {
                        tree: self.render_tree(),
                    },
                ]
            }
            UiEventKind::Click => self.handle_click(id),
        }
    }

    fn handle_click(&mut self, id: &str) -> Vec<PanelOutbound> {
        let owner_key = self.active_owner.clone();
        let owner = self
            .owners
            .entry(owner_key.clone())
            .or_insert_with(|| OwnerState::new(&owner_key));

        if id == "tab.new" {
            owner.open_tab(&owner_key);
            return vec![PanelOutbound::Render {
                tree: self.render_tree(),
            }];
        }
        if let Some(surface_id) = id.strip_prefix(TAB_SELECT_PREFIX) {
            if !owner.tabs.iter().any(|t| t.surface_id == surface_id) {
                if let Some(seq) = parse_surface_seq(surface_id) {
                    owner.next_tab_seq = owner.next_tab_seq.max(seq.saturating_add(1));
                }
                owner.tabs.push(TabState::new(surface_id.to_owned()));
            }
            owner.active_surface_id = surface_id.to_owned();
            return vec![PanelOutbound::Render {
                tree: self.render_tree(),
            }];
        }
        if let Some(surface_id) = id.strip_prefix(TAB_CLOSE_PREFIX) {
            if owner.close_tab(surface_id) {
                return vec![PanelOutbound::Render {
                    tree: self.render_tree(),
                }];
            }
            return Vec::new();
        }

        let Some(tab) = owner.active_tab_mut() else {
            return Vec::new();
        };
        let surface_id = tab.surface_id.clone();
        match id {
            "nav.back" => {
                if tab.can_go_back {
                    vec![PanelOutbound::BrowserCommand {
                        surface_id,
                        command: BrowserCmd::Back,
                    }]
                } else {
                    Vec::new()
                }
            }
            "nav.forward" => {
                if tab.can_go_forward {
                    vec![PanelOutbound::BrowserCommand {
                        surface_id,
                        command: BrowserCmd::Forward,
                    }]
                } else {
                    Vec::new()
                }
            }
            "nav.reload" => {
                let command = if tab.loading {
                    BrowserCmd::Stop
                } else {
                    BrowserCmd::Reload
                };
                vec![PanelOutbound::BrowserCommand {
                    surface_id,
                    command,
                }]
            }
            "appearance.toggle" => {
                tab.appearance = tab.appearance.next();
                let scheme = tab.appearance;
                vec![
                    PanelOutbound::BrowserCommand {
                        surface_id,
                        command: BrowserCmd::SetAppearance { scheme },
                    },
                    PanelOutbound::Render {
                        tree: self.render_tree(),
                    },
                ]
            }
            "nav.devtools" => vec![PanelOutbound::BrowserCommand {
                surface_id,
                command: BrowserCmd::OpenDevTools,
            }],
            "nav.external" => {
                if tab.has_openable_url() {
                    let url = tab.url.clone();
                    vec![PanelOutbound::BrowserCommand {
                        surface_id,
                        command: BrowserCmd::OpenExternal { url },
                    }]
                } else {
                    Vec::new()
                }
            }
            _ => Vec::new(),
        }
    }

    /// Builds the current declarative UI tree for the active owner.
    #[must_use]
    pub fn render_tree(&self) -> UiNode {
        let Some(owner) = self.owners.get(&self.active_owner) else {
            return UiNode::Column {
                gap: 0.0,
                children: Vec::new(),
            };
        };
        let Some(active) = owner.active_tab() else {
            return UiNode::Column {
                gap: 0.0,
                children: Vec::new(),
            };
        };

        let (appearance_icon, appearance_tooltip) = match active.appearance {
            ColorScheme::System => (
                IconName::ComputerDesktop,
                "Appearance: System (click for Dark)",
            ),
            ColorScheme::Dark => (IconName::Moon, "Appearance: Dark (click for Light)"),
            ColorScheme::Light => (IconName::Sun, "Appearance: Light (click for System)"),
        };

        let nav_pill = UiNode::PillGroup {
            accent_when_annotating: false,
            children: vec![
                UiNode::IconButton {
                    id: "nav.back".to_owned(),
                    icon: IconName::ArrowLeft,
                    tooltip: Some("Back".to_owned()),
                    active: false,
                    disabled: !active.can_go_back,
                    spinning: false,
                },
                UiNode::IconButton {
                    id: "nav.forward".to_owned(),
                    icon: IconName::ArrowRight,
                    tooltip: Some("Forward".to_owned()),
                    active: false,
                    disabled: !active.can_go_forward,
                    spinning: false,
                },
                UiNode::IconButton {
                    id: "nav.reload".to_owned(),
                    icon: IconName::Refresh,
                    tooltip: Some(
                        if active.loading {
                            "Stop loading"
                        } else {
                            "Reload"
                        }
                        .to_owned(),
                    ),
                    active: false,
                    disabled: false,
                    spinning: active.loading,
                },
            ],
        };

        let address_bar = UiNode::TextInput {
            id: URL_INPUT_ID.to_owned(),
            value: active.url_draft.clone(),
            placeholder: "Search or enter URL".to_owned(),
            submit_id: Some(URL_SUBMIT_ID.to_owned()),
            trailing_slot: Some(HostSlotKind::VaultButton),
        };

        let actions_pill = UiNode::PillGroup {
            accent_when_annotating: true,
            children: vec![
                UiNode::IconButton {
                    id: "appearance.toggle".to_owned(),
                    icon: appearance_icon,
                    tooltip: Some(appearance_tooltip.to_owned()),
                    active: active.appearance != ColorScheme::System,
                    disabled: false,
                    spinning: false,
                },
                UiNode::HostSlot {
                    kind: HostSlotKind::Annotations,
                },
                UiNode::MenuButton {
                    id: "browser.more".to_owned(),
                    icon: IconName::MoreVertical,
                    tooltip: Some("More".to_owned()),
                    items: vec![
                        MenuItem {
                            id: "nav.devtools".to_owned(),
                            label: "Open DevTools".to_owned(),
                            icon: Some(IconName::Code),
                            disabled: false,
                        },
                        MenuItem {
                            id: "nav.external".to_owned(),
                            label: "Open in system browser".to_owned(),
                            icon: Some(IconName::ExternalLink),
                            disabled: !active.has_openable_url(),
                        },
                    ],
                },
            ],
        };

        let toolbar_row = UiNode::Row {
            gap: 8.0,
            padding_x: 8.0,
            padding_y: 7.5,
            border_bottom: true,
            children: vec![nav_pill, address_bar, actions_pill],
        };

        UiNode::Column {
            gap: 0.0,
            children: vec![
                toolbar_row,
                UiNode::BrowserSlot {
                    surface_id: active.surface_id.clone(),
                },
            ],
        }
    }
}

/// Runs the line-delimited JSON event loop over `reader`/`writer`, returning `Ok(())` on EOF.
///
/// # Errors
///
/// Returns an I/O error if reading from `reader` or writing to `writer` fails.
pub fn run_stdio<R: BufRead, W: Write>(mut reader: R, mut writer: W) -> io::Result<()> {
    let mut app = BrowserPanelApp::new();
    let mut line = String::new();
    loop {
        line.clear();
        let read = reader.read_line(&mut line)?;
        if read == 0 {
            return Ok(());
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let inbound = match decode_line::<PanelInbound>(trimmed) {
            Ok(msg) => msg,
            Err(err) => {
                let _ = writeln!(
                    io::stderr(),
                    "conn-browser-panel: invalid inbound JSON: {err}"
                );
                continue;
            }
        };
        for outbound in app.handle(inbound) {
            let encoded = encode_line(&outbound)
                .map_err(|err| io::Error::new(io::ErrorKind::InvalidData, err))?;
            writer.write_all(encoded.as_bytes())?;
        }
        writer.flush()?;
    }
}

/// Normalizes user-typed address bar input into a navigable URL.
///
/// - `localhost:3000` / `127.0.0.1:8080` / `*.local` -> `http://...`
/// - `example.com` / `docs.rs/serde` -> `https://...`
/// - Already-schemed (`https://`, `http://`, `about:`, `file:`, `data:`) -> preserved
/// - Free-form search query (`rust lifetimes`) -> DuckDuckGo search URL
#[must_use]
pub fn normalize_url(raw: &str) -> String {
    let typed = raw.trim();
    if typed.is_empty() {
        return "about:blank".to_owned();
    }
    if has_scheme_with_authority(typed) || is_opaque_url(typed) {
        return typed.to_owned();
    }
    if !typed.contains(char::is_whitespace)
        && let Some(host) = host_of(typed)
    {
        let scheme = if is_local_host(&host) {
            "http"
        } else {
            "https"
        };
        return format!("{scheme}://{typed}");
    }
    format!("{SEARCH_URL}{}", encode_uri_component(typed))
}

fn display_url(url: &str) -> String {
    if url.eq_ignore_ascii_case("about:blank") {
        String::new()
    } else {
        url.to_owned()
    }
}

fn normalize_owner_key(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        DEFAULT_OWNER.to_owned()
    } else {
        trimmed.to_owned()
    }
}

fn surface_id_for(owner_key: &str, seq: u64) -> String {
    format!("{owner_key}:tab-{seq}")
}

fn owner_key_from_surface(surface_id: &str) -> Option<&str> {
    let (owner, suffix) = surface_id.rsplit_once(":tab-")?;
    if owner.is_empty() || suffix.is_empty() {
        return None;
    }
    Some(owner)
}

fn parse_surface_seq(surface_id: &str) -> Option<u64> {
    let (_, suffix) = surface_id.rsplit_once(":tab-")?;
    suffix.parse::<u64>().ok()
}

fn has_scheme_with_authority(text: &str) -> bool {
    let Some((scheme, _)) = text.split_once("://") else {
        return false;
    };
    scheme
        .chars()
        .next()
        .is_some_and(|c| c.is_ascii_alphabetic())
        && scheme
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '.' | '-'))
}

fn is_opaque_url(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    ["about:", "data:", "blob:", "file:"]
        .iter()
        .any(|scheme| lower.starts_with(scheme))
}

fn host_of(text: &str) -> Option<String> {
    let authority = text.split(['/', '?', '#']).next().unwrap_or_default();
    let authority = authority.rsplit('@').next().unwrap_or(authority);
    let (host, has_port) = match authority.rsplit_once(':') {
        Some((host, port)) if !port.is_empty() && port.bytes().all(|b| b.is_ascii_digit()) => {
            (host, true)
        }
        _ => (authority, false),
    };
    if host.is_empty() {
        return None;
    }
    let is_ip_literal = host.starts_with('[') && host.ends_with(']');
    let is_dotted = {
        let trimmed = host.trim_end_matches('.');
        let labels: Vec<&str> = trimmed.split('.').collect();
        labels.len() >= 2 && labels.iter().all(|label| !label.is_empty())
    };
    let is_valid_chars = host
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '.' | '_' | '[' | ']' | ':'));
    if !is_valid_chars {
        return None;
    }
    (has_port || is_ip_literal || host.eq_ignore_ascii_case("localhost") || is_dotted)
        .then(|| host.to_ascii_lowercase())
}

fn is_local_host(host: &str) -> bool {
    if host == "localhost"
        || host.ends_with(".localhost")
        || host.ends_with(".local")
        || host == "[::1]"
        || host == "[::]"
    {
        return true;
    }
    let octets: Vec<u8> = host
        .split('.')
        .filter_map(|part| part.parse::<u8>().ok())
        .collect();
    if octets.len() != 4 || host.split('.').count() != 4 {
        return false;
    }
    matches!(
        (octets[0], octets[1]),
        (127, _) | (10, _) | (192, 168) | (0, _) | (169, 254)
    ) || (octets[0] == 172 && (16..=31).contains(&octets[1]))
}

fn encode_uri_component(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for byte in text.bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&byte) {
            out.push(char::from(byte));
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn find_browser_slot(node: &UiNode) -> Option<&str> {
        match node {
            UiNode::BrowserSlot { surface_id } => Some(surface_id.as_str()),
            UiNode::Column { children, .. }
            | UiNode::Row { children, .. }
            | UiNode::PillGroup { children, .. } => children.iter().find_map(find_browser_slot),
            _ => None,
        }
    }

    #[test]
    fn render_tree_matches_three_pill_toolbar_without_inner_tabs() {
        let mut app = BrowserPanelApp::new();
        let out = app.handle(PanelInbound::Init {
            owner_key: "thread-a".into(),
            thread_id: Some("thread-a".into()),
            project_id: None,
            workspace_root: None,
        });
        let PanelOutbound::Render { tree } = &out[0] else {
            panic!("expected Render after Init");
        };
        let UiNode::Column { children, .. } = tree else {
            panic!("root must be a Column");
        };
        assert_eq!(
            children.len(),
            2,
            "root column must contain only [toolbar_row, BrowserSlot] with no inner tab strip"
        );
        let UiNode::Row {
            children: toolbar, ..
        } = &children[0]
        else {
            panic!("first root child must be toolbar Row");
        };
        assert_eq!(
            toolbar.len(),
            3,
            "toolbar must have exactly [nav_pill, address_bar, actions_pill]"
        );
        assert!(
            matches!(&toolbar[0], UiNode::PillGroup { accent_when_annotating: false, children } if children.len() == 3),
            "left pill must hold back/forward/reload"
        );
        assert!(
            matches!(
                &toolbar[1],
                UiNode::TextInput {
                    trailing_slot: Some(HostSlotKind::VaultButton),
                    ..
                }
            ),
            "center pill must be the address bar with VaultButton trailing slot"
        );
        let UiNode::PillGroup {
            accent_when_annotating: true,
            children: actions,
        } = &toolbar[2]
        else {
            panic!("right pill must be PillGroup with accent_when_annotating");
        };
        assert_eq!(
            actions.len(),
            3,
            "right pill must hold theme toggle, Annotations HostSlot, and overflow MenuButton"
        );
        assert!(
            matches!(
                &actions[0],
                UiNode::IconButton {
                    id,
                    icon: IconName::ComputerDesktop,
                    ..
                } if id == "appearance.toggle"
            ),
            "system appearance toggle must use the computer-desktop icon"
        );
        assert!(
            matches!(
                &actions[1],
                UiNode::HostSlot {
                    kind: HostSlotKind::Annotations
                }
            ),
            "middle action must be Annotations HostSlot"
        );
        assert!(
            matches!(&actions[2], UiNode::MenuButton { id, items, .. } if id == "browser.more" && items.len() == 2),
            "rightmost action must be overflow MenuButton with DevTools + Open in system browser"
        );
    }

    #[test]
    fn tab_select_adopts_host_managed_surfaces_immediately() {
        let mut app = BrowserPanelApp::new();
        let _ = app.handle(PanelInbound::Init {
            owner_key: "thread-a".into(),
            thread_id: Some("thread-a".into()),
            project_id: None,
            workspace_root: None,
        });
        let out = app.handle(PanelInbound::UiEvent {
            id: "tab.select:thread-a:tab-5".into(),
            kind: UiEventKind::Click,
        });
        let PanelOutbound::Render { tree } = &out[0] else {
            panic!("expected Render after selecting unseen host surface");
        };
        assert_eq!(
            find_browser_slot(tree),
            Some("thread-a:tab-5"),
            "tab.select must adopt and render a host-created surface immediately"
        );
    }

    #[test]
    fn url_normalization_matches_local_public_and_search_rules() {
        assert_eq!(
            normalize_url("localhost:3000"),
            "http://localhost:3000",
            "localhost with port gets http"
        );
        assert_eq!(
            normalize_url("127.0.0.1:8080/api"),
            "http://127.0.0.1:8080/api",
            "loopback IP gets http"
        );
        assert_eq!(
            normalize_url("example.com"),
            "https://example.com",
            "public host gets https"
        );
        assert_eq!(
            normalize_url("https://conn.dev/docs"),
            "https://conn.dev/docs",
            "explicit scheme preserved"
        );
        assert_eq!(
            normalize_url("rust lifetimes"),
            "https://duckduckgo.com/?q=rust%20lifetimes",
            "free-form query searches DuckDuckGo"
        );
        assert_eq!(
            normalize_url("   "),
            "about:blank",
            "blank resets to about:blank"
        );
    }

    #[test]
    fn tabs_context_switching_and_appearance_toggle_work_per_owner() {
        let mut app = BrowserPanelApp::new();
        let out = app.handle(PanelInbound::Init {
            owner_key: "thread-a".into(),
            thread_id: Some("thread-a".into()),
            project_id: None,
            workspace_root: None,
        });
        assert_eq!(out.len(), 1, "Init emits initial Render");
        let PanelOutbound::Render { tree } = &out[0] else {
            panic!("expected Render after Init");
        };
        assert_eq!(
            find_browser_slot(tree),
            Some("thread-a:tab-1"),
            "owner starts on tab-1"
        );

        let out = app.handle(PanelInbound::UiEvent {
            id: "tab.new".into(),
            kind: UiEventKind::Click,
        });
        let PanelOutbound::Render { tree } = &out[0] else {
            panic!("expected Render after tab.new");
        };
        assert_eq!(
            find_browser_slot(tree),
            Some("thread-a:tab-2"),
            "tab.new opens and activates tab-2"
        );

        let out = app.handle(PanelInbound::UiEvent {
            id: "appearance.toggle".into(),
            kind: UiEventKind::Click,
        });
        assert_eq!(
            out[0],
            PanelOutbound::BrowserCommand {
                surface_id: "thread-a:tab-2".into(),
                command: BrowserCmd::SetAppearance {
                    scheme: ColorScheme::Dark,
                },
            },
            "appearance toggle sends Dark command for active surface"
        );

        let out = app.handle(PanelInbound::ContextChanged {
            owner_key: "thread-b".into(),
            thread_id: Some("thread-b".into()),
            project_id: None,
            workspace_root: None,
        });
        let PanelOutbound::Render { tree } = &out[0] else {
            panic!("expected Render after ContextChanged");
        };
        assert_eq!(
            find_browser_slot(tree),
            Some("thread-b:tab-1"),
            "switching owner switches to that owner's tab"
        );

        let out = app.handle(PanelInbound::ContextChanged {
            owner_key: "thread-a".into(),
            thread_id: Some("thread-a".into()),
            project_id: None,
            workspace_root: None,
        });
        let PanelOutbound::Render { tree } = &out[0] else {
            panic!("expected Render when returning to thread-a");
        };
        assert_eq!(
            find_browser_slot(tree),
            Some("thread-a:tab-2"),
            "returning to thread-a preserves active tab"
        );
    }

    #[test]
    fn browser_state_restores_surviving_surfaces_after_restart() {
        let mut app = BrowserPanelApp::new();
        let _ = app.handle(PanelInbound::Init {
            owner_key: "thread-a".into(),
            thread_id: Some("thread-a".into()),
            project_id: None,
            workspace_root: None,
        });
        let out = app.handle(PanelInbound::BrowserState {
            surface_id: "thread-a:tab-2".into(),
            url: "https://example.com".into(),
            title: "Example Domain".into(),
            loading: false,
            can_go_back: true,
            can_go_forward: false,
            appearance: Some(ColorScheme::Dark),
        });
        assert_eq!(out.len(), 1, "BrowserState emits updated Render");
        let out = app.handle(PanelInbound::UiEvent {
            id: "tab.select:thread-a:tab-2".into(),
            kind: UiEventKind::Click,
        });
        let PanelOutbound::Render { tree } = &out[0] else {
            panic!("expected Render when selecting adopted tab-2");
        };
        assert_eq!(
            find_browser_slot(tree),
            Some("thread-a:tab-2"),
            "adopted surviving tab is selectable"
        );
    }
}
