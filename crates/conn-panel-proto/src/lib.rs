//! Minimal GPUI-free protocol between `ConnApp` (host) and an out-of-process declarative panel
//! child over line-delimited JSON on stdio.
#![forbid(unsafe_code)]

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};

/// Messages sent from a panel child process to `ConnApp` over stdout.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum PanelOutbound {
    /// Replaces the declarative native UI tree rendered by the host.
    Render { tree: UiNode },
    /// Dispatches an imperative command to a host-owned CEF browser surface.
    BrowserCommand {
        surface_id: String,
        command: BrowserCmd,
    },
}

/// Messages sent from `ConnApp` to a panel child process over stdin.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum PanelInbound {
    /// Initial handshake sent right after spawning (and again after a hot-reload restart).
    Init {
        owner_key: String,
        #[serde(default)]
        thread_id: Option<String>,
        #[serde(default)]
        project_id: Option<String>,
        #[serde(default)]
        workspace_root: Option<String>,
    },
    /// Active thread or project context changed while the child is running.
    ContextChanged {
        owner_key: String,
        #[serde(default)]
        thread_id: Option<String>,
        #[serde(default)]
        project_id: Option<String>,
        #[serde(default)]
        workspace_root: Option<String>,
    },
    /// Native UI interaction fired by a rendered [`UiNode`].
    UiEvent { id: String, kind: UiEventKind },
    /// Authoritative navigation/load state snapshot for one CEF surface.
    BrowserState {
        surface_id: String,
        url: String,
        title: String,
        loading: bool,
        can_go_back: bool,
        can_go_forward: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        appearance: Option<ColorScheme>,
    },
}

/// User interaction payload delivered in [`PanelInbound::UiEvent`].
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum UiEventKind {
    Click,
    Submit { value: String },
    Change { value: String },
}

/// Color-scheme emulation mode for an embedded Chromium surface.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ColorScheme {
    #[default]
    System,
    Light,
    Dark,
}

impl ColorScheme {
    /// Cycles `System -> Dark -> Light -> System`.
    #[must_use]
    pub const fn next(self) -> Self {
        match self {
            Self::System => Self::Dark,
            Self::Dark => Self::Light,
            Self::Light => Self::System,
        }
    }

    /// Lowercase wire/CDP label (`"system"`, `"light"`, `"dark"`).
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::System => "system",
            Self::Light => "light",
            Self::Dark => "dark",
        }
    }
}

/// Imperative browser actions forwarded from the panel child to the host's CEF [`BrowserView`].
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum BrowserCmd {
    Navigate { url: String },
    Back,
    Forward,
    Reload,
    Stop,
    SetAppearance { scheme: ColorScheme },
    OpenDevTools,
    OpenExternal { url: String },
}

/// Closed set of superheroicons glyphs available to declarative panel children.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum IconName {
    ArrowLeft,
    ArrowRight,
    Refresh,
    Plus,
    X,
    Code,
    ComputerDesktop,
    ExternalLink,
    Globe,
    DeviceMobile,
    Sun,
    Moon,
    RotateCw,
    MoreVertical,
    CommentText,
    Key,
}

/// Host-rendered chrome slot embedded inside a declarative panel tree.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HostSlotKind {
    /// Project annotations button (waiting count badge, active/watching tint, queue popover).
    Annotations,
    /// HTTPS Vault logins button and active passkey ceremony status inside the address bar.
    VaultButton,
}

/// One entry inside a [`UiNode::MenuButton`] popup menu.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct MenuItem {
    pub id: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<IconName>,
    #[serde(default)]
    pub disabled: bool,
}

/// Minimal declarative UI node tree reconciled into native GPUI elements by `ConnApp`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum UiNode {
    Column {
        #[serde(default)]
        gap: f32,
        #[serde(default)]
        children: Vec<UiNode>,
    },
    Row {
        #[serde(default)]
        gap: f32,
        #[serde(default)]
        padding_x: f32,
        #[serde(default)]
        padding_y: f32,
        #[serde(default)]
        border_bottom: bool,
        #[serde(default)]
        children: Vec<UiNode>,
    },
    /// Rounded toolbar pill container (`rounded-full`, `shell_control`, `1px` border).
    PillGroup {
        #[serde(default)]
        accent_when_annotating: bool,
        #[serde(default)]
        children: Vec<UiNode>,
    },
    Spacer,
    Divider,
    IconButton {
        id: String,
        icon: IconName,
        #[serde(default)]
        tooltip: Option<String>,
        #[serde(default)]
        active: bool,
        #[serde(default)]
        disabled: bool,
        #[serde(default)]
        spinning: bool,
    },
    /// Icon trigger that opens a glass popup menu of [`MenuItem`] actions on the host.
    MenuButton {
        id: String,
        icon: IconName,
        #[serde(default)]
        tooltip: Option<String>,
        #[serde(default)]
        items: Vec<MenuItem>,
    },
    /// Inline slot filled by host-owned chrome (e.g. annotations queue trigger or Vault logins).
    HostSlot {
        kind: HostSlotKind,
    },
    Button {
        id: String,
        label: String,
        #[serde(default)]
        active: bool,
        #[serde(default)]
        disabled: bool,
    },
    TextInput {
        id: String,
        value: String,
        #[serde(default)]
        placeholder: String,
        #[serde(default)]
        submit_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        trailing_slot: Option<HostSlotKind>,
    },
    Text {
        text: String,
        #[serde(default)]
        muted: bool,
        #[serde(default)]
        mono: bool,
    },
    Badge {
        text: String,
    },
    /// Reserves a `flex_1` slot where the host paints the live CEF `BrowserView` for `surface_id`.
    BrowserSlot {
        surface_id: String,
    },
}

/// Serializes `message` as a single newline-terminated JSON frame.
///
/// # Errors
///
/// Returns the JSON serialization error if `message` cannot be encoded.
pub fn encode_line<T: Serialize>(message: &T) -> Result<String, serde_json::Error> {
    let mut line = serde_json::to_string(message)?;
    line.push('\n');
    Ok(line)
}

/// Parses one JSON line (with or without trailing newline) into `T`.
///
/// # Errors
///
/// Returns the JSON deserialization error if `line` is malformed or incompatible with `T`.
pub fn decode_line<T: DeserializeOwned>(line: &str) -> Result<T, serde_json::Error> {
    serde_json::from_str(line.trim())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn outbound_render_tree_roundtrips_as_ndjson() {
        let tree = UiNode::Column {
            gap: 0.0,
            children: vec![
                UiNode::Row {
                    gap: 8.0,
                    padding_x: 8.0,
                    padding_y: 7.5,
                    border_bottom: true,
                    children: vec![
                        UiNode::PillGroup {
                            accent_when_annotating: false,
                            children: vec![
                                UiNode::IconButton {
                                    id: "nav.back".into(),
                                    icon: IconName::ArrowLeft,
                                    tooltip: Some("Back".into()),
                                    active: false,
                                    disabled: true,
                                    spinning: false,
                                },
                                UiNode::IconButton {
                                    id: "nav.reload".into(),
                                    icon: IconName::Refresh,
                                    tooltip: Some("Reload".into()),
                                    active: false,
                                    disabled: false,
                                    spinning: true,
                                },
                            ],
                        },
                        UiNode::Button {
                            id: "tab.1".into(),
                            label: "Example".into(),
                            active: true,
                            disabled: false,
                        },
                        UiNode::TextInput {
                            id: "url.input".into(),
                            value: "https://example.com".into(),
                            placeholder: "Search or enter URL".into(),
                            submit_id: Some("url.submit".into()),
                            trailing_slot: Some(HostSlotKind::VaultButton),
                        },
                        UiNode::PillGroup {
                            accent_when_annotating: true,
                            children: vec![
                                UiNode::HostSlot {
                                    kind: HostSlotKind::Annotations,
                                },
                                UiNode::MenuButton {
                                    id: "browser.more".into(),
                                    icon: IconName::MoreVertical,
                                    tooltip: Some("More".into()),
                                    items: vec![
                                        MenuItem {
                                            id: "nav.devtools".into(),
                                            label: "Open DevTools".into(),
                                            icon: Some(IconName::Code),
                                            disabled: false,
                                        },
                                        MenuItem {
                                            id: "nav.external".into(),
                                            label: "Open in system browser".into(),
                                            icon: Some(IconName::ExternalLink),
                                            disabled: true,
                                        },
                                    ],
                                },
                            ],
                        },
                        UiNode::Spacer,
                        UiNode::Divider,
                        UiNode::Text {
                            text: "200 OK".into(),
                            muted: true,
                            mono: true,
                        },
                        UiNode::Badge {
                            text: "Live".into(),
                        },
                    ],
                },
                UiNode::BrowserSlot {
                    surface_id: "tab-1".into(),
                },
            ],
        };
        let msg = PanelOutbound::Render { tree };
        let line = encode_line(&msg).unwrap_or_else(|err| panic!("encode failed: {err}"));
        assert!(
            line.ends_with('\n'),
            "encoded NDJSON frame must end with a newline"
        );
        assert_eq!(
            line.matches('\n').count(),
            1,
            "encoded NDJSON frame must stay on a single line"
        );
        let decoded: PanelOutbound =
            decode_line(&line).unwrap_or_else(|err| panic!("decode failed: {err}"));
        assert_eq!(decoded, msg, "Render message must roundtrip losslessly");
    }

    #[test]
    fn browser_commands_and_inbound_events_roundtrip() {
        let outbound_cases = [
            PanelOutbound::BrowserCommand {
                surface_id: "s1".into(),
                command: BrowserCmd::Navigate {
                    url: "https://example.com".into(),
                },
            },
            PanelOutbound::BrowserCommand {
                surface_id: "s1".into(),
                command: BrowserCmd::Back,
            },
            PanelOutbound::BrowserCommand {
                surface_id: "s1".into(),
                command: BrowserCmd::Forward,
            },
            PanelOutbound::BrowserCommand {
                surface_id: "s1".into(),
                command: BrowserCmd::Reload,
            },
            PanelOutbound::BrowserCommand {
                surface_id: "s1".into(),
                command: BrowserCmd::Stop,
            },
            PanelOutbound::BrowserCommand {
                surface_id: "s1".into(),
                command: BrowserCmd::SetAppearance {
                    scheme: ColorScheme::Dark,
                },
            },
            PanelOutbound::BrowserCommand {
                surface_id: "s1".into(),
                command: BrowserCmd::OpenDevTools,
            },
            PanelOutbound::BrowserCommand {
                surface_id: "s1".into(),
                command: BrowserCmd::OpenExternal {
                    url: "https://example.com".into(),
                },
            },
        ];
        for msg in outbound_cases {
            let encoded = encode_line(&msg).unwrap_or_else(|err| panic!("encode failed: {err}"));
            let decoded: PanelOutbound =
                decode_line(&encoded).unwrap_or_else(|err| panic!("decode failed: {err}"));
            assert_eq!(decoded, msg, "outbound browser command must roundtrip");
        }

        let inbound_cases = [
            PanelInbound::Init {
                owner_key: "thread:1".into(),
                thread_id: Some("t1".into()),
                project_id: Some("p1".into()),
                workspace_root: Some("/tmp/repo".into()),
            },
            PanelInbound::ContextChanged {
                owner_key: "thread:2".into(),
                thread_id: Some("t2".into()),
                project_id: None,
                workspace_root: None,
            },
            PanelInbound::UiEvent {
                id: "nav.reload".into(),
                kind: UiEventKind::Click,
            },
            PanelInbound::UiEvent {
                id: "url.submit".into(),
                kind: UiEventKind::Submit {
                    value: "localhost:3000".into(),
                },
            },
            PanelInbound::UiEvent {
                id: "url.input".into(),
                kind: UiEventKind::Change {
                    value: "local".into(),
                },
            },
            PanelInbound::BrowserState {
                surface_id: "s1".into(),
                url: "http://localhost:3000".into(),
                title: "Dev Server".into(),
                loading: true,
                can_go_back: true,
                can_go_forward: false,
                appearance: Some(ColorScheme::Dark),
            },
        ];
        for msg in inbound_cases {
            let encoded = encode_line(&msg).unwrap_or_else(|err| panic!("encode failed: {err}"));
            let decoded: PanelInbound =
                decode_line(&encoded).unwrap_or_else(|err| panic!("decode failed: {err}"));
            assert_eq!(decoded, msg, "inbound message must roundtrip");
        }
    }

    #[test]
    fn color_scheme_cycles_and_formats() {
        assert_eq!(ColorScheme::System.as_str(), "system", "system label");
        assert_eq!(ColorScheme::Dark.as_str(), "dark", "dark label");
        assert_eq!(ColorScheme::Light.as_str(), "light", "light label");
        assert_eq!(
            ColorScheme::System.next(),
            ColorScheme::Dark,
            "system advances to dark"
        );
        assert_eq!(
            ColorScheme::Dark.next(),
            ColorScheme::Light,
            "dark advances to light"
        );
        assert_eq!(
            ColorScheme::Light.next(),
            ColorScheme::System,
            "light wraps to system"
        );
    }
}
