//! Pairing links, bearer sessions and WebSocket tickets, as Conn clients and Orbit use them for
//! a direct (non-relay) environment. Reference: `apps/server/src/auth/EnvironmentAuth.ts`,
//! `PairingGrantStore.ts`, `SessionStore.ts`.
//!
//! Every credential is a random secret the client holds; the store keeps only its SHA-256
//! hash. Sessions and pairing links persist in one 0600 JSON file (`auth.json`), which the
//! `auth` and `pair` subcommands change while the server runs: every write takes a lock file,
//! and the server reloads the file whenever its stamp changes. Tickets and live connection
//! counts stay in memory.
//!
//! Sessions carried over from a T3 server (`t3_carry.rs`) keep the token the client already
//! holds: T3 signs its session claims with the `server-signing-key` secret in the shared secret
//! store, and those sessions are checked the same way (`T3SignedSession`).

use std::{
    collections::{HashMap, VecDeque},
    fs, io,
    path::{Path, PathBuf},
    sync::{Arc, LazyLock, Mutex},
    time::Duration,
};

use conn_contract::{
    AuthClientMetadata, AuthClientMetadataDeviceType, AuthClientSession, AuthEnvironmentScope,
    AuthPairingLink, from_json,
};
use conn_support::{
    fs::write_private,
    hex::hex,
    hmac::{constant_time_eq, hmac_sha256},
    time::iso_from_ms,
    uuid_v4,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::sync::broadcast;

use crate::laravel_app::AppHandle;

/// `AuthStandardClientScopes` in `packages/contracts/src/auth.ts`.
pub const STANDARD_SCOPES: &[&str] = &[
    "orchestration:read",
    "orchestration:operate",
    "settings:write",
    "providers:manage",
    "environment:maintain",
    "preview:operate",
    "diagnostics:read",
    "terminal:read",
    "terminal:operate",
    "source-control:write",
    "filesystem:read",
    "filesystem:write",
    "relay:read",
    "access:read",
    "access:write",
    "relay:write",
];
/// Every scope a grant may name (`AuthGrantScope`): the environment scopes but `review:write`,
/// so the standard ones plus `relay:configure`, which no standard client gets.
const GRANT_SCOPES: &[&str] = &[
    "orchestration:read",
    "orchestration:operate",
    "settings:write",
    "providers:manage",
    "environment:maintain",
    "preview:operate",
    "diagnostics:read",
    "terminal:read",
    "terminal:operate",
    "source-control:write",
    "filesystem:read",
    "filesystem:write",
    "relay:read",
    "access:read",
    "access:write",
    "relay:write",
    "relay:configure",
];
/// Scopes clients from before granular permissions know; `scopes` lists only these.
const LEGACY_SCOPES: &[&str] = &[
    "orchestration:read",
    "orchestration:operate",
    "terminal:operate",
    "review:write",
    "access:read",
    "access:write",
    "relay:read",
    "relay:write",
];

pub const PAIRING_CODE_ALPHABET: &[u8] = b"23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
pub const PAIRING_CODE_LENGTH: usize = 12;

const MINUTE_MS: u64 = 60_000;
pub const PAIRING_CODE_TTL_MS: u64 = 5 * MINUTE_MS;
pub const STARTUP_PAIRING_CODE_TTL_MS: u64 = 24 * 60 * MINUTE_MS;
pub const SESSION_TTL_MS: u64 = 30 * 24 * 60 * MINUTE_MS;
pub const TICKET_TTL_MS: u64 = 5 * MINUTE_MS;
/// The longest life a session or pairing link can get: ten years.
pub const MAX_TTL_MS: u64 = 10 * 366 * 24 * 60 * MINUTE_MS;
/// The session lifetime that ends only on revoke. Stored as [`MAX_TTL_MS`], so every reader
/// still gets a real `expiresAt`.
pub const UNTIL_REVOKED: &str = "until-revoked";

/// Subjects as `EnvironmentAuth.ts` names them.
pub const SUBJECT_ONE_TIME_TOKEN: &str = "one-time-token";
pub const SUBJECT_CLI_SESSION: &str = "cli-issued-session";
pub const SUBJECT_DESKTOP_BOOTSTRAP: &str = "desktop-bootstrap";
/// Sessions MCP OAuth issues to outside agents and peer links (`MCP_CLIENT_SUBJECT`).
pub const SUBJECT_MCP_CLIENT: &str = "mcp-client";
/// Pairing links bound to one purpose (`AuthPairingLinks.ts`): only the MCP sign-in they were
/// made for may spend them, never a plain pairing.
pub const MCP_APPROVAL_SUBJECT_PREFIX: &str = "mcp-approval:";
pub const PEER_LINK_PAIRING_SUBJECT_PREFIX: &str = "mcp-approval:peer-link:";
/// `MCP_CLIENT_SESSION_TTL`: 30 days.
pub const MCP_CLIENT_SESSION_TTL_MS: u64 = 30 * 24 * 60 * MINUTE_MS;
const METHOD_BEARER: &str = "bearer-access-token";

type Hash = [u8; 32];

/// Who a request acts as.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Principal {
    pub session_id: String,
    pub subject: String,
    pub scopes: Vec<String>,
    pub expires_at_ms: u64,
}

impl Principal {
    pub fn has_scope(&self, scope: &str) -> bool {
        self.scopes.iter().any(|s| s == scope)
    }
}

/// `ServerAuthDescriptor` for a server paired by one-time code, then bearer tokens. No browser
/// cookie sessions and no DPoP. [`AuthStore::descriptor`] adds the desktop's bootstrap.
pub fn descriptor() -> serde_json::Value {
    descriptor_for("remote-reachable", &["one-time-token"])
}

fn descriptor_for(policy: &str, bootstrap_methods: &[&str]) -> serde_json::Value {
    serde_json::json!({
        "policy": policy,
        "bootstrapMethods": bootstrap_methods,
        "sessionMethods": ["bearer-access-token"],
        "sessionCookieName": "conn_session",
        "serverUpdateScope": "environment:maintain",
    })
}

/// The credential Conn desktop hands its local backend (`DesktopBackendBootstrap`). With a
/// secret, valid tokens rotate every 12 hours (`desktopBootstrapToken.ts`); without one, the
/// token itself works for 24 hours. Either may be exchanged any number of times.
#[derive(Clone)]
pub struct DesktopBootstrap {
    pub token: String,
    pub secret: Option<String>,
    pub expires_at_ms: u64,
    /// Bound to a non-loopback host: one-time codes work too (`remote-reachable`).
    pub remote_reachable: bool,
}

impl std::fmt::Debug for DesktopBootstrap {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("DesktopBootstrap")
            .field("token", &"<redacted>")
            .field("secret", &self.secret.as_ref().map(|_| "<redacted>"))
            .field("expires_at_ms", &self.expires_at_ms)
            .field("remote_reachable", &self.remote_reachable)
            .finish()
    }
}

const DESKTOP_TOKEN_WINDOW_MS: u64 = 12 * 60 * MINUTE_MS;
const DESKTOP_TOKEN_TTL_MS: u64 = 24 * 60 * MINUTE_MS;

impl DesktopBootstrap {
    pub fn new(token: String, secret: Option<String>, remote_reachable: bool) -> Self {
        Self {
            token,
            secret,
            expires_at_ms: expires_at(now_ms(), DESKTOP_TOKEN_TTL_MS),
            remote_reachable,
        }
    }

    fn accepts(&self, credential: &str, now: u64) -> bool {
        match &self.secret {
            Some(secret) => {
                let window = now / DESKTOP_TOKEN_WINDOW_MS;
                [window.saturating_sub(1), window, window + 1]
                    .into_iter()
                    .any(|w| {
                        constant_time_eq(desktop_token(secret, w).as_bytes(), credential.as_bytes())
                    })
            }
            None => {
                now < self.expires_at_ms
                    && constant_time_eq(self.token.as_bytes(), credential.as_bytes())
            }
        }
    }
}

/// `deriveToken`: hex HMAC-SHA256 of `t3-desktop-bootstrap:<window>` under the secret.
pub fn desktop_token(secret: &str, window: u64) -> String {
    hex(&hmac_sha256(
        secret.as_bytes(),
        format!("t3-desktop-bootstrap:{window}").as_bytes(),
    ))
}

/// `authScopeResponse`: legacy `scopes` plus the full grant as `permissions`.
pub fn scope_response(scopes: &[String]) -> serde_json::Value {
    serde_json::json!({ "scopes": legacy_scopes(scopes), "permissions": scopes })
}

fn legacy_scopes(scopes: &[String]) -> Vec<&String> {
    scopes
        .iter()
        .filter(|s| LEGACY_SCOPES.contains(&s.as_str()))
        .collect()
}

/// `authScopeRequiredResponse`: the scope a client from before granular permissions knows,
/// plus the exact permission.
pub fn legacy_parent(scope: &str) -> &str {
    match scope {
        "filesystem:read" | "diagnostics:read" => "orchestration:read",
        "settings:write"
        | "providers:manage"
        | "environment:maintain"
        | "preview:operate"
        | "source-control:write"
        | "filesystem:write" => "orchestration:operate",
        "terminal:read" => "terminal:operate",
        "relay:configure" => "relay:write",
        other => other,
    }
}

pub fn is_grant_scope(scope: &str) -> bool {
    GRANT_SCOPES.contains(&scope)
}

/// `AuthClientMetadata`, as stored.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClientInfo {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ip_address: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user_agent: Option<String>,
    /// `desktop`, `mobile`, `tablet`, `bot` or `unknown`.
    #[serde(default = "unknown_device")]
    pub device_type: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub os: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub browser: Option<String>,
}

fn unknown_device() -> String {
    "unknown".into()
}

impl ClientInfo {
    /// What a client tells about itself when it pairs: its own label, device type and OS, and
    /// what its user agent shows.
    pub fn from_request(
        label: Option<String>,
        device_type: Option<String>,
        os: Option<String>,
        user_agent: Option<&str>,
        ip_address: Option<String>,
    ) -> Self {
        let ua = user_agent.unwrap_or_default();
        Self {
            label: label.filter(|l| !l.trim().is_empty()),
            ip_address,
            user_agent: user_agent.map(str::to_owned),
            device_type: device_type.unwrap_or_else(|| device_from_user_agent(ua).into()),
            os: os.or_else(|| os_from_user_agent(ua).map(str::to_owned)),
            browser: browser_from_user_agent(ua).map(str::to_owned),
        }
    }

    pub fn bot(label: Option<String>) -> Self {
        Self {
            label,
            device_type: "bot".into(),
            ..Self::default()
        }
    }

    pub fn to_contract(&self) -> AuthClientMetadata {
        AuthClientMetadata {
            label: self.label.clone(),
            ip_address: self.ip_address.clone(),
            user_agent: self.user_agent.clone(),
            device_type: from_json(serde_json::Value::String(self.device_type.clone()))
                .unwrap_or(AuthClientMetadataDeviceType::Unknown),
            os: self.os.clone(),
            browser: self.browser.clone(),
        }
    }
}

fn device_from_user_agent(ua: &str) -> &'static str {
    if ua.is_empty() {
        "unknown"
    } else if ua.contains("iPad") || ua.contains("Tablet") {
        "tablet"
    } else if ua.contains("Mobile") || ua.contains("iPhone") || ua.contains("Android") {
        "mobile"
    } else if ua.contains("bot") || ua.starts_with("curl/") || ua.starts_with("node") {
        "bot"
    } else if ua.starts_with("Mozilla/") {
        "desktop"
    } else {
        "unknown"
    }
}

fn os_from_user_agent(ua: &str) -> Option<&'static str> {
    [
        ("iPhone", "iOS"),
        ("iPad", "iPadOS"),
        ("Android", "Android"),
        ("Mac OS X", "macOS"),
        ("Windows", "Windows"),
        ("CrOS", "ChromeOS"),
        ("Linux", "Linux"),
    ]
    .into_iter()
    .find(|(needle, _)| ua.contains(needle))
    .map(|(_, os)| os)
}

fn browser_from_user_agent(ua: &str) -> Option<&'static str> {
    [
        ("Electron/", "Electron"),
        ("Edg/", "Edge"),
        ("Firefox/", "Firefox"),
        ("Chrome/", "Chrome"),
        ("Safari/", "Safari"),
    ]
    .into_iter()
    .find(|(needle, _)| ua.contains(needle))
    .map(|(_, browser)| browser)
}

#[derive(Clone)]
pub struct IssuedPairingCode {
    pub id: String,
    pub code: String,
    pub label: Option<String>,
    pub scopes: Vec<String>,
    pub created_at_ms: u64,
    pub expires_at_ms: u64,
}

impl std::fmt::Debug for IssuedPairingCode {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("IssuedPairingCode")
            .field("id", &self.id)
            .field("code", &"<redacted>")
            .field("label", &self.label)
            .field("scopes", &self.scopes)
            .field("created_at_ms", &self.created_at_ms)
            .field("expires_at_ms", &self.expires_at_ms)
            .finish()
    }
}

pub struct IssuedSession {
    pub token: String,
    pub principal: Principal,
    pub client: ClientInfo,
}

impl std::fmt::Debug for IssuedSession {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("IssuedSession")
            .field("token", &"<redacted>")
            .field("principal", &self.principal)
            .field("client", &self.client)
            .finish()
    }
}

/// Failure checking or loading the backing auth store during authorization.
#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
pub enum AuthError {
    #[error("auth store unavailable: {0}")]
    StoreUnavailable(String),
    #[error("websocket ticket capacity limit reached ({0} active tickets)")]
    TicketCapacityReached(usize),
}

#[derive(Debug, PartialEq, Eq)]
pub enum ExchangeError {
    /// Unknown, spent, or expired code.
    InvalidCredential,
    /// The request named a scope that does not exist.
    InvalidScope,
    /// None of the requested scopes is in the grant.
    ScopeNotGranted,
    /// The new session could not be saved; nothing changed.
    Storage,
}

/// Why a pairing code could not approve an MCP sign-in (`ServerAuthMcpApprovalCodeError`).
#[derive(Debug, PartialEq, Eq)]
pub enum McpCodeError {
    UnknownOrUsed,
    InsufficientScope,
    Storage,
}

impl McpCodeError {
    /// The T3 server's words for each reason.
    pub fn message(&self) -> &'static str {
        match self {
            McpCodeError::InsufficientScope => {
                "That pairing code cannot grant this access. It has not been used, so choose an access level it grants, or create a code with the standard scopes."
            }
            McpCodeError::UnknownOrUsed => {
                "That pairing code is unknown, expired, or already used."
            }
            McpCodeError::Storage => "The code could not be checked. Try again.",
        }
    }
}

/// An MCP OAuth client, as `/mcp` sees it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct McpClientSession {
    pub session_id: String,
    pub label: String,
    /// `AuthMcpClientAccess`.
    pub access: String,
    pub peer_link: bool,
}

/// `AuthMcpClientAccess` levels.
pub const MCP_ACCESS_LEVELS: &[&str] = &[
    "read-only",
    "approval-required",
    "auto-accept-edits",
    "auto",
    "full-access",
];

pub fn is_mcp_access(level: &str) -> bool {
    MCP_ACCESS_LEVELS.contains(&level)
}

/// `mcpClientScopes`: the scopes an agent session gets for an access level.
pub fn mcp_client_scopes(access: &str) -> Vec<String> {
    let scopes: &[&str] = match access {
        "read-only" => &["orchestration:read"],
        "full-access" => &[
            "orchestration:read",
            "orchestration:operate",
            "settings:write",
            "source-control:write",
        ],
        _ => &["orchestration:read", "orchestration:operate"],
    };
    scopes.iter().map(|s| (*s).to_owned()).collect()
}

/// Why [`AuthStore::extend_session`] refused.
#[derive(Debug, PartialEq, Eq)]
pub enum ExtendError {
    NotFound,
    CarriedFromT3,
}

/// What a spent MCP sign-in code grants.
#[derive(Debug, PartialEq, Eq)]
pub struct McpGrant {
    pub access: String,
    pub session_ttl_ms: u64,
}

/// A client may not revoke its own session (`current_session_revoke_not_allowed`).
#[derive(Debug, PartialEq, Eq)]
pub struct RevokeCurrentSession;

/// What a pairing link grants.
#[derive(Clone, Debug)]
pub struct PairingRequest {
    pub scopes: Vec<String>,
    pub label: Option<String>,
    pub ttl_ms: u64,
    /// The life of the session the code grants; `None` keeps [`SESSION_TTL_MS`].
    pub session_ttl_ms: Option<u64>,
}

impl PairingRequest {
    pub fn standard(label: Option<String>, ttl_ms: u64) -> Self {
        Self {
            scopes: STANDARD_SCOPES.iter().map(|s| s.to_string()).collect(),
            label,
            ttl_ms,
            session_ttl_ms: None,
        }
    }
}

/// A session issued without pairing (`t3 auth session issue`).
#[derive(Clone, Debug)]
pub struct SessionRequest {
    pub scopes: Vec<String>,
    pub label: Option<String>,
    pub subject: Option<String>,
    pub ttl_ms: u64,
}

/// One change to what `subscribeAuthAccess` shows. Carries ids; readers look up the rest.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum AccessChange {
    PairingLinkUpserted(String),
    PairingLinkRemoved(String),
    ClientUpserted(String),
    ClientRemoved(String),
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredPairing {
    id: String,
    code_hash: String,
    scopes: Vec<String>,
    subject: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    label: Option<String>,
    created_at_ms: u64,
    expires_at_ms: u64,
    /// Carried over from a T3 server (`t3_carry.rs`).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    t3: bool,
    /// The life of the session this code grants (`sessionTtl`); none keeps the default.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    session_ttl_ms: Option<u64>,
}

impl StoredPairing {
    /// A code made for one MCP sign-in (`mcp-approval:…`), not a pairing link a client shows.
    fn purpose_bound(&self) -> bool {
        self.subject.starts_with(MCP_APPROVAL_SUBJECT_PREFIX)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredSession {
    id: String,
    token_hash: String,
    subject: String,
    scopes: Vec<String>,
    #[serde(default = "bearer_method")]
    method: String,
    #[serde(default)]
    client: ClientInfo,
    issued_at_ms: u64,
    expires_at_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    last_connected_at_ms: Option<u64>,
    /// An MCP client's approved runtime mode (`runtimeModeCeiling`); none for read-only.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    runtime_mode_ceiling: Option<String>,
    /// An MCP client session another environment holds as its peer link.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    peer_link: bool,
    /// A session carried over from a T3 server: its client holds a token T3 signed, not a
    /// random one. `token_hash` is then only the map key ([`t3_session_key`]); no bearer
    /// token is looked up by it.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    t3_signed: bool,
}

fn bearer_method() -> String {
    METHOD_BEARER.into()
}

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AuthFile {
    version: u32,
    sessions: Vec<StoredSession>,
    pairing_links: Vec<StoredPairing>,
    /// T3 pairing codes spent or revoked here. T3's table still lists them as unspent, so
    /// neither a later carry-over nor [`AuthStore::exchange`]'s look into T3's table may take
    /// them again. Each goes when its code would have expired.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    spent_t3_pairing: Vec<SpentT3Pairing>,
    /// When T3's state was last carried over into this file. A code T3's CLI wrote after it
    /// may be exchanged from T3's table; one from before was carried (or deliberately left
    /// out) and is decided by this file alone. A file without it (carried by an older
    /// version, whose spent codes left no record) takes no code from T3's table.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    t3_carried_at_ms: Option<u64>,
}

/// See `exchange_t3_code`: how long before the carry a T3 code may have been stamped and
/// still missed it.
const T3_CARRY_MARGIN_MS: u64 = 5 * 60 * 1000;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SpentT3Pairing {
    id: String,
    expires_at_ms: u64,
}

#[derive(Clone, Serialize, Deserialize)]
struct Ticket {
    session: Hash,
    audience: Option<String>,
    expires_at_ms: u64,
}

/// Legacy #596 marker key in `legacy_imports` (retained for backwards compatibility; NOT
/// sufficient on its own to retire `auth.json` without a T3-only reconciliation pass).
const LEGACY_IMPORT_SOURCE: &str = "auth_json";
/// Versioned completion marker in `legacy_imports` written only after full #597 reconciliation;
/// required before retiring `auth.json` on disk.
const LEGACY_IMPORT_SOURCE_V2: &str = "auth_json_v2";
/// Marker key in `legacy_imports` tracking that Conn-native records from `auth.json` were
/// already imported once, so subsequent T3 carry retries only reconcile T3-origin records.
const LEGACY_IMPORT_NATIVE_SOURCE: &str = "auth_json_native";
/// `auth_meta` key prefix tracking the SHA-256 digest of the last applied `auth.json` carry.
const AUTH_META_CARRY_DIGEST_PREFIX: &str = "auth_json_carry_digest:";
/// `auth_meta` key prefix recording T3-carried sessions revoked or dropped in SQLite so a later
/// carry pass can never resurrect them.
const AUTH_META_REVOKED_T3_SESSION_PREFIX: &str = "t3_revoked_session:";
/// Maximum number of WS ticket keys kept in `AuthStore`'s bounded sweep ring.
const MAX_TRACKED_TICKET_KEYS: usize = 1024;
/// Maximum number of active WS tickets tracked per session so one bearer cannot evict other
/// clients' unexpired tickets.
const MAX_TRACKED_TICKETS_PER_SESSION: usize = 64;

#[derive(Clone, Default)]
struct DbAuthState {
    file: AuthFile,
    revoked_t3_sessions: HashMap<String, u64>,
    revision: i64,
}

#[derive(Clone, Default)]
struct State {
    pairing: HashMap<Hash, StoredPairing>,
    sessions: HashMap<Hash, StoredSession>,
    /// In-memory WS ticket fallback when `AuthStore::in_memory()` is used without `AppHandle`.
    tickets: HashMap<Hash, Ticket>,
    /// Open sockets per session id.
    connections: HashMap<String, usize>,
    /// When each session last opened a socket, kept in memory so a socket open writes no
    /// file. Holds only ids of live sessions.
    last_connected: HashMap<String, u64>,
    /// `AuthFile::spent_t3_pairing`: id to the code's expiry.
    spent_t3: HashMap<String, u64>,
    /// T3-carried sessions revoked or dropped here: session id to expiry.
    revoked_t3_sessions: HashMap<String, u64>,
    /// `AuthFile::t3_carried_at_ms`.
    t3_carried_at: Option<u64>,
    /// Monotonically incremented `auth_meta.revision` last loaded from `app.sqlite`.
    revision: i64,
}

impl State {
    /// Drops what expired. Returns the changes to announce.
    fn purge(&mut self, now: u64) -> Vec<AccessChange> {
        let mut changes = Vec::new();
        self.pairing.retain(|_, grant| {
            let keep = grant.expires_at_ms > now;
            // Approval and peer-link codes are never listed, so their end is not announced.
            if !keep && !grant.purpose_bound() {
                changes.push(AccessChange::PairingLinkRemoved(grant.id.clone()));
            }
            keep
        });
        self.sessions.retain(|_, session| {
            let keep = session.expires_at_ms > now;
            if !keep {
                changes.push(AccessChange::ClientRemoved(session.id.clone()));
            }
            keep
        });
        self.tickets.retain(|_, ticket| ticket.expires_at_ms > now);
        self.spent_t3
            .retain(|_, expires_at_ms| *expires_at_ms > now);
        self.revoked_t3_sessions
            .retain(|_, expires_at_ms| *expires_at_ms > now);
        let sessions = &self.sessions;
        self.last_connected
            .retain(|id, _| sessions.values().any(|s| &s.id == id));
        changes
    }

    fn session_by_id(&self, id: &str) -> Option<(&Hash, &StoredSession)> {
        self.sessions.iter().find(|(_, s)| s.id == id)
    }
}

pub struct AuthStore {
    state: Mutex<State>,
    write_lock: Mutex<()>,
    desktop: Mutex<Option<DesktopBootstrap>>,
    /// T3's `server-signing-key`, read once when a T3-signed token first arrives.
    t3_key: Mutex<Option<Option<Vec<u8>>>>,
    /// Bounded ring of issued WS ticket cache keys, owning session id, and expiry so expired
    /// entries are explicitly forgotten from `laravel::cache`'s `MemoryStore` and per-session
    /// caps prevent cross-session eviction.
    ticket_keys: Mutex<VecDeque<(String, String, u64)>>,
    /// State directory (`<state-dir>`); `None` keeps everything in memory (tests).
    state_dir: Option<PathBuf>,
    /// Embedded Laravel application backing `app.sqlite` and `laravel::cache`.
    app: Option<AppHandle>,
    changes: broadcast::Sender<AccessChange>,
}

impl std::fmt::Debug for AuthStore {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // The state holds token hashes and pairing codes.
        f.debug_struct("AuthStore")
            .field("state_dir", &self.state_dir)
            .finish_non_exhaustive()
    }
}

impl AuthStore {
    pub fn in_memory() -> Arc<Self> {
        Arc::new(Self::new(None, None))
    }

    fn new(state_dir: Option<PathBuf>, app: Option<AppHandle>) -> Self {
        Self {
            state: Mutex::default(),
            write_lock: Mutex::default(),
            desktop: Mutex::default(),
            t3_key: Mutex::default(),
            ticket_keys: Mutex::default(),
            state_dir,
            app,
            changes: broadcast::channel(64).0,
        }
    }

    /// Finalizes the legacy `auth.json` import marker once `t3-carry.pending` has been removed,
    /// reconciling any final carry-digest changes without resurrecting revoked sessions.
    pub fn finalize_legacy_import(&self) -> io::Result<()> {
        let (Some(state_dir), Some(app)) = (&self.state_dir, &self.app) else {
            return Ok(());
        };
        ensure_imported(state_dir, app)?;
        let mut state = self.lock();
        self.reload(&mut state)
    }

    /// Opens the auth store backed by `app.sqlite` and `laravel::cache` using an already-booted
    /// [`AppHandle`]. Runs the safe one-shot legacy import from `<state-dir>/auth.json` if needed
    /// and registers the store in the Laravel container.
    pub fn open_with_app(state_dir: PathBuf, app: AppHandle) -> io::Result<Arc<Self>> {
        ensure_imported(&state_dir, &app)?;
        let store = Arc::new(Self::new(Some(state_dir), Some(app.clone())));
        {
            let mut state = store.lock();
            store.reload(&mut state)?;
        }
        app.set_auth_store(Arc::clone(&store));
        Ok(store)
    }

    /// Loads the sessions and pairing links for `path` (either `<state-dir>/auth.json` or
    /// `<state-dir>`), booting an embedded [`AppHandle`] for `<state-dir>/app.sqlite`.
    pub fn open(path: PathBuf) -> io::Result<Arc<Self>> {
        let state_dir = if path.file_name().and_then(|n| n.to_str()) == Some("auth.json") {
            path.parent()
                .map(Path::to_path_buf)
                .unwrap_or_else(|| PathBuf::from("."))
        } else {
            path
        };
        let dir = state_dir.clone();
        let app = run_async(async move { AppHandle::boot(&dir).await })
            .map_err(|error| io::Error::other(format!("cannot boot auth app.sqlite: {error}")))?;
        Self::open_with_app(state_dir, app)
    }

    /// Accept Conn desktop's bootstrap credential from now on.
    pub fn set_desktop_bootstrap(&self, bootstrap: DesktopBootstrap) {
        *crate::lock(&self.desktop) = Some(bootstrap);
    }

    /// `ServerAuthDescriptor`, as `EnvironmentAuthPolicy` resolves it for how this server started.
    pub fn descriptor(&self) -> serde_json::Value {
        match &*crate::lock(&self.desktop) {
            Some(desktop) if desktop.remote_reachable => {
                descriptor_for("remote-reachable", &["desktop-bootstrap", "one-time-token"])
            }
            Some(_) => descriptor_for("desktop-managed-local", &["desktop-bootstrap"]),
            None => descriptor(),
        }
    }

    fn desktop_accepts(&self, credential: &str) -> bool {
        crate::lock(&self.desktop)
            .as_ref()
            .is_some_and(|d| d.accepts(credential, now_ms()))
    }

    /// Changes to sessions and pairing links, for `subscribeAuthAccess` and open sockets.
    pub fn subscribe(&self) -> broadcast::Receiver<AccessChange> {
        self.changes.subscribe()
    }

    /// A pairing link with the standard client scopes.
    pub fn issue_pairing_code(
        &self,
        label: Option<String>,
        ttl_ms: u64,
    ) -> io::Result<IssuedPairingCode> {
        self.issue_pairing(PairingRequest::standard(label, ttl_ms))
    }

    /// A one-time pairing link. The caller has checked the scopes.
    pub fn issue_pairing(&self, request: PairingRequest) -> io::Result<IssuedPairingCode> {
        let code = pairing_code();
        let now = now_ms();
        let link = StoredPairing {
            id: uuid_v4(),
            code_hash: hex(&hash(&code)),
            scopes: request.scopes,
            subject: SUBJECT_ONE_TIME_TOKEN.into(),
            label: request.label,
            created_at_ms: now,
            expires_at_ms: expires_at(now, request.ttl_ms),
            t3: false,
            session_ttl_ms: request.session_ttl_ms,
        };
        let issued = IssuedPairingCode {
            id: link.id.clone(),
            code: code.clone(),
            label: link.label.clone(),
            scopes: link.scopes.clone(),
            created_at_ms: now,
            expires_at_ms: link.expires_at_ms,
        };
        self.write(|state| {
            state.pairing.insert(hash(&code), link.clone());
            ((), vec![AccessChange::PairingLinkUpserted(link.id.clone())])
        })?;
        Ok(issued)
    }

    /// Spends a pairing code for a bearer session. `requested` narrows the grant.
    pub fn exchange(
        &self,
        code: &str,
        requested: Option<&[String]>,
        client: ClientInfo,
    ) -> Result<IssuedSession, ExchangeError> {
        if let Some(requested) = requested
            && requested
                .iter()
                .any(|s| !is_grant_scope(s) && s != "review:write")
        {
            return Err(ExchangeError::InvalidScope);
        }
        if self.desktop_accepts(code.trim()) {
            let scopes = narrow(
                STANDARD_SCOPES.iter().map(|s| s.to_string()).collect(),
                requested,
            );
            if scopes.is_empty() {
                return Err(ExchangeError::ScopeNotGranted);
            }
            let (token, session) = new_session(
                SUBJECT_DESKTOP_BOOTSTRAP.into(),
                scopes,
                client,
                SESSION_TTL_MS,
            );
            let issued = IssuedSession {
                token: token.clone(),
                principal: principal_of(&session),
                client: session.client.clone(),
            };
            let id = session.id.clone();
            // `replaceActiveForSubjectAndMethod`: the desktop holds one session at a time.
            let written = self.write(|state| {
                let mut changes = Vec::new();
                state.sessions.retain(|_, s| {
                    let replaced =
                        s.subject == SUBJECT_DESKTOP_BOOTSTRAP && s.method == session.method;
                    if replaced {
                        if s.t3_signed {
                            state
                                .revoked_t3_sessions
                                .insert(s.id.clone(), s.expires_at_ms);
                        }
                        changes.push(AccessChange::ClientRemoved(s.id.clone()));
                    }
                    !replaced
                });
                state.sessions.insert(hash(&token), session);
                changes.push(AccessChange::ClientUpserted(id));
                ((), changes)
            });
            return match written {
                Ok(()) => Ok(issued),
                Err(error) => {
                    eprintln!("conn-server: could not save auth state: {error}");
                    Err(ExchangeError::Storage)
                }
            };
        }
        // Codes are case-insensitive, as `PAIRING_TOKEN_PATTERN` is.
        let key = hash(&code.trim().to_ascii_uppercase());
        let now = now_ms();
        let client_for_write = client.clone();
        let written = self.write(|state| {
            // A purpose-bound code (`mcp-approval:…`) is only for the MCP sign-in it was made for.
            let Some(grant) = state
                .pairing
                .get(&key)
                .filter(|g| !g.subject.starts_with(MCP_APPROVAL_SUBJECT_PREFIX))
            else {
                return (Err(ExchangeError::InvalidCredential), Vec::new());
            };
            let scopes = narrow(grant.scopes.clone(), requested);
            if scopes.is_empty() {
                return (Err(ExchangeError::ScopeNotGranted), Vec::new());
            }
            let Some(grant) = state.pairing.remove(&key) else {
                return (Err(ExchangeError::InvalidCredential), Vec::new());
            };
            if grant.t3 {
                state.spent_t3.insert(grant.id.clone(), grant.expires_at_ms);
            }
            let mut client = client_for_write;
            if client.label.is_none() {
                client.label = grant.label.clone();
            }
            let ttl_ms = grant.session_ttl_ms.unwrap_or(SESSION_TTL_MS);
            let (token, session) =
                new_session_at(grant.subject.clone(), scopes, client, ttl_ms, now);
            let issued = IssuedSession {
                token: token.clone(),
                principal: principal_of(&session),
                client: session.client.clone(),
            };
            let id = session.id.clone();
            state.sessions.insert(hash(&token), session);
            (
                Ok(issued),
                vec![
                    AccessChange::PairingLinkRemoved(grant.id),
                    AccessChange::ClientUpserted(id),
                ],
            )
        });
        let outcome = match written {
            Ok(outcome) => outcome,
            Err(error) => {
                eprintln!("conn-server: could not save auth state: {error}");
                return Err(ExchangeError::Storage);
            }
        };
        if matches!(outcome, Err(ExchangeError::InvalidCredential)) {
            return self.exchange_t3_code(code, requested, client);
        }
        outcome
    }

    /// A code T3's CLI made in this state folder after the carry-over (Conn desktop's SSH
    /// setup runs `t3 auth pairing create`): spent here once, as a code of this server.
    fn exchange_t3_code(
        &self,
        code: &str,
        requested: Option<&[String]>,
        client: ClientInfo,
    ) -> Result<IssuedSession, ExchangeError> {
        let Some(dir) = self.state_dir.as_deref() else {
            return Err(ExchangeError::InvalidCredential);
        };
        let now = now_ms();
        let link = match crate::t3_carry::read_t3_pairing_code(dir, code, now) {
            Ok(Some(link)) => link,
            Ok(None) => return Err(ExchangeError::InvalidCredential),
            Err(error) => {
                eprintln!("conn-server: cannot read the T3 server's pairing codes: {error}");
                return Err(ExchangeError::InvalidCredential);
            }
        };
        let written = self.write(|state| {
            // Spent, revoked or carried over here: this server's record decides. Only a code
            // made after the carry-over is T3's table's to give, and only while it is valid
            // (checked again under the lock: the spent record goes at the code's expiry).
            // T3 stamps `createdAt` before it inserts the row, so a code stamped shortly
            // before the read may still miss the carry: a margin takes it here. A carried
            // code inside the margin is in `state.pairing` or `spent_t3`, checked below.
            let made_after_carry = state
                .t3_carried_at
                .is_some_and(|at| link.created_at_ms >= at.saturating_sub(T3_CARRY_MARGIN_MS));
            if !made_after_carry
                || link.expires_at_ms <= now
                || state.spent_t3.contains_key(&link.id)
                || state.pairing.values().any(|l| l.id == link.id)
            {
                return (Err(ExchangeError::InvalidCredential), Vec::new());
            }
            let scopes = narrow(link.scopes.clone(), requested);
            if scopes.is_empty() {
                return (Err(ExchangeError::ScopeNotGranted), Vec::new());
            }
            let mut client = client;
            if client.label.is_none() {
                client.label = link.label.clone();
            }
            let (token, session) =
                new_session_at(link.subject.clone(), scopes, client, SESSION_TTL_MS, now);
            let issued = IssuedSession {
                token: token.clone(),
                principal: principal_of(&session),
                client: session.client.clone(),
            };
            let id = session.id.clone();
            state.sessions.insert(hash(&token), session);
            state.spent_t3.insert(link.id.clone(), link.expires_at_ms);
            (Ok(issued), vec![AccessChange::ClientUpserted(id)])
        });
        match written {
            Ok(outcome) => outcome,
            Err(error) => {
                eprintln!("conn-server: could not save auth state: {error}");
                Err(ExchangeError::Storage)
            }
        }
    }

    /// A bearer session without pairing, for headless clients (`auth session issue`).
    pub fn issue_session(&self, request: SessionRequest) -> io::Result<IssuedSession> {
        let subject = request
            .subject
            .unwrap_or_else(|| SUBJECT_CLI_SESSION.into());
        let (token, session) = new_session(
            subject,
            request.scopes,
            ClientInfo::bot(request.label),
            request.ttl_ms,
        );
        let issued = IssuedSession {
            token: token.clone(),
            principal: principal_of(&session),
            client: session.client.clone(),
        };
        self.write(|state| {
            let id = session.id.clone();
            state.sessions.insert(hash(&token), session.clone());
            ((), vec![AccessChange::ClientUpserted(id)])
        })?;
        Ok(issued)
    }

    /// A one-time code that links another environment at `access` (`purpose: "peer-link"`):
    /// it carries exactly the scopes that access needs, and only a peer link may spend it.
    pub fn issue_peer_link_pairing(
        &self,
        access: &str,
        label: Option<String>,
        session_ttl_ms: Option<u64>,
    ) -> io::Result<IssuedPairingCode> {
        let code = pairing_code();
        let now = now_ms();
        let link = StoredPairing {
            id: uuid_v4(),
            code_hash: hex(&hash(&code)),
            scopes: mcp_client_scopes(access),
            subject: format!("{PEER_LINK_PAIRING_SUBJECT_PREFIX}{access}"),
            label,
            created_at_ms: now,
            expires_at_ms: expires_at(now, PAIRING_CODE_TTL_MS),
            t3: false,
            session_ttl_ms,
        };
        let issued = IssuedPairingCode {
            id: link.id.clone(),
            code: code.clone(),
            label: link.label.clone(),
            scopes: link.scopes.clone(),
            created_at_ms: now,
            expires_at_ms: link.expires_at_ms,
        };
        // Purpose-bound codes stay out of the pairing links clients show
        // (`PairingGrantStore.issue`): no upsert event.
        self.write(|state| {
            state.pairing.insert(hash(&code), link.clone());
            ((), Vec::new())
        })?;
        Ok(issued)
    }

    /// Spends a pairing code for an MCP sign-in at `access` (`consumeMcpApprovalCode`). A plain
    /// one-time code works when it carries the access's scopes; a purpose-bound one only for
    /// its own purpose (`peer_link`) and level. Returns what the session gets.
    pub fn consume_mcp_code(
        &self,
        code: &str,
        access: &str,
        peer_link: bool,
    ) -> Result<McpGrant, McpCodeError> {
        let key = hash(&code.trim().to_ascii_uppercase());
        let allowed = format!(
            "{}{access}",
            if peer_link {
                PEER_LINK_PAIRING_SUBJECT_PREFIX
            } else {
                MCP_APPROVAL_SUBJECT_PREFIX
            }
        );
        let required = mcp_client_scopes(access);
        let written = self.write(|state| {
            let Some(grant) = state.pairing.get(&key) else {
                return (Err(McpCodeError::UnknownOrUsed), Vec::new());
            };
            // T3 names a missing scope before a purpose that does not match.
            if !required.iter().all(|s| grant.scopes.contains(s)) {
                return (Err(McpCodeError::InsufficientScope), Vec::new());
            }
            if grant.subject.starts_with(MCP_APPROVAL_SUBJECT_PREFIX) && grant.subject != allowed {
                return (Err(McpCodeError::UnknownOrUsed), Vec::new());
            }
            let Some(grant) = state.pairing.remove(&key) else {
                return (Err(McpCodeError::UnknownOrUsed), Vec::new());
            };
            if grant.t3 {
                state.spent_t3.insert(grant.id.clone(), grant.expires_at_ms);
            }
            let level = grant
                .subject
                .strip_prefix(MCP_APPROVAL_SUBJECT_PREFIX)
                .filter(|level| is_mcp_access(level))
                .unwrap_or(access);
            let outcome = Ok(McpGrant {
                access: level.to_owned(),
                session_ttl_ms: grant.session_ttl_ms.unwrap_or(MCP_CLIENT_SESSION_TTL_MS),
            });
            // `consumeAvailable`: a spent approval or peer-link code is not announced.
            let changes = if grant.purpose_bound() {
                Vec::new()
            } else {
                vec![AccessChange::PairingLinkRemoved(grant.id)]
            };
            (outcome, changes)
        });
        match written {
            Ok(outcome) => outcome,
            Err(error) => {
                eprintln!("conn-server: could not save auth state: {error}");
                Err(McpCodeError::Storage)
            }
        }
    }

    /// A session for an MCP client signed in through OAuth (`issueMcpClientSession`).
    pub fn issue_mcp_client_session(
        &self,
        label: &str,
        access: &str,
        peer_link: bool,
        client: ClientInfo,
        ttl_ms: u64,
    ) -> io::Result<IssuedSession> {
        let mut client = client;
        client.label = Some(label.to_owned());
        client.device_type = "bot".into();
        let (token, mut session) = new_session(
            SUBJECT_MCP_CLIENT.into(),
            mcp_client_scopes(access),
            client,
            ttl_ms,
        );
        session.runtime_mode_ceiling = (access != "read-only").then(|| access.to_owned());
        session.peer_link = peer_link;
        let issued = IssuedSession {
            token: token.clone(),
            principal: principal_of(&session),
            client: session.client.clone(),
        };
        self.write(|state| {
            let id = session.id.clone();
            state.sessions.insert(hash(&token), session.clone());
            ((), vec![AccessChange::ClientUpserted(id)])
        })?;
        Ok(issued)
    }

    #[cfg(test)]
    pub(crate) fn lock_writes_for_test(&self) -> std::sync::MutexGuard<'_, ()> {
        crate::lock(&self.write_lock)
    }

    #[cfg(test)]
    pub(crate) fn app_handle_for_test(&self) -> Option<&AppHandle> {
        self.app.as_ref()
    }

    #[cfg(test)]
    pub(crate) fn tracked_ticket_count(&self) -> usize {
        crate::lock(&self.ticket_keys).len()
    }

    /// Runs a blocking auth store operation on Tokio's blocking pool so disk I/O
    /// (`auth.json` stat/read/lock/write) never stalls the single-threaded reactor.
    pub async fn blocking<T, F>(self: &Arc<Self>, op: F) -> io::Result<T>
    where
        T: Send + 'static,
        F: FnOnce(&AuthStore) -> T + Send + 'static,
    {
        let auth = Arc::clone(self);
        tokio::task::spawn_blocking(move || op(&auth))
            .await
            .map_err(|error| io::Error::other(format!("auth blocking task failed: {error}")))
    }

    /// The MCP client behind a bearer token (`authenticateMcpClient`), or `None` for any other
    /// session. Fails closed with [`AuthError`] when the backing store cannot be refreshed.
    pub fn authenticate_mcp_client(
        &self,
        token: &str,
    ) -> Result<Option<McpClientSession>, AuthError> {
        let now = now_ms();
        let state = self.try_refresh_read()?;
        let Some((_, session)) = self.resolve(&state, token, now) else {
            return Ok(None);
        };
        if session.subject != SUBJECT_MCP_CLIENT {
            return Ok(None);
        }
        let access = if session.scopes.iter().any(|s| s == "orchestration:operate") {
            session
                .runtime_mode_ceiling
                .clone()
                .unwrap_or_else(|| "approval-required".to_owned())
        } else {
            "read-only".to_owned()
        };
        Ok(Some(McpClientSession {
            session_id: session.id.clone(),
            label: session
                .client
                .label
                .clone()
                .unwrap_or_else(|| "MCP client".to_owned()),
            access,
            peer_link: session.peer_link,
        }))
    }

    /// The session behind a bearer token on the native HTTP and WebSocket paths. An MCP client
    /// session is refused here: it is only accepted by `/mcp` (`rejectMcpClientAudience`).
    /// Fails closed with [`AuthError`] when the backing store cannot be refreshed.
    pub fn authenticate_bearer(&self, token: &str) -> Result<Option<Principal>, AuthError> {
        let now = now_ms();
        let state = self.try_refresh_read()?;
        Ok(self
            .resolve(&state, token, now)
            .filter(|(_, s)| native_audience(s))
            .map(|(_, s)| principal_of(&s)))
    }

    /// A short-lived ticket for a WebSocket upgrade, which cannot carry headers.
    /// Fails closed with [`AuthError`] when the backing store or ticket cache fails.
    pub fn issue_ticket(
        &self,
        bearer_token: &str,
        audience: Option<&str>,
    ) -> Result<Option<(String, u64)>, AuthError> {
        self.issue_ticket_with_ttl(bearer_token, audience, TICKET_TTL_MS)
    }

    fn issue_ticket_with_ttl(
        &self,
        bearer_token: &str,
        audience: Option<&str>,
        ttl_ms: u64,
    ) -> Result<Option<(String, u64)>, AuthError> {
        let now = now_ms();
        let mut state = self.try_refresh_read()?;
        state.tickets.retain(|_, t| t.expires_at_ms > now);
        let Some((session, _)) = self
            .resolve(&state, bearer_token, now)
            .filter(|(_, s)| native_audience(s))
        else {
            return Ok(None);
        };
        let ticket_str = random_hex(32);
        let expires_at_ms = expires_at(now, ttl_ms);
        let ticket_hash = hash(&ticket_str);
        let ticket = Ticket {
            session,
            audience: audience.map(str::to_owned),
            expires_at_ms,
        };
        if let Some(app) = self.app.clone() {
            let session_id = hex(&ticket.session);
            drop(state);
            let cache_key = ticket_cache_key(&ticket_hash);
            let mut keys = crate::lock(&self.ticket_keys);
            let mut to_forget = Vec::new();
            // 1. Evict expired tickets first.
            keys.retain(|(key, _, exp)| {
                if *exp <= now {
                    to_forget.push(key.clone());
                    false
                } else {
                    true
                }
            });
            // 2. Enforce per-session cap so one bearer cannot evict other sessions' tickets.
            let mut session_count = keys.iter().filter(|(_, sid, _)| sid == &session_id).count();
            while session_count >= MAX_TRACKED_TICKETS_PER_SESSION {
                if let Some(pos) = keys.iter().position(|(_, sid, _)| sid == &session_id)
                    && let Some((old_key, _, _)) = keys.remove(pos)
                {
                    to_forget.push(old_key);
                    session_count -= 1;
                } else {
                    break;
                }
            }
            // 3. Enforce global cap fairly: when full of live tickets, evict the issuer's own
            // oldest ticket first; if the issuer holds zero live tickets and all slots hold other
            // sessions' live tickets, decline issuance cleanly instead of evicting another
            // client's live ticket.
            while keys.len() >= MAX_TRACKED_TICKET_KEYS {
                if let Some(pos) = keys.iter().position(|(_, sid, _)| sid == &session_id)
                    && let Some((old_key, _, _)) = keys.remove(pos)
                {
                    to_forget.push(old_key);
                } else {
                    return Err(AuthError::TicketCapacityReached(MAX_TRACKED_TICKET_KEYS));
                }
            }
            let cache_key_put = cache_key.clone();
            let put_result = run_async(async move {
                app.scope(async || -> laravel::Result<()> {
                    for old_key in to_forget {
                        let _ = laravel::cache::forget(&old_key).await;
                    }
                    laravel::cache::put(
                        &cache_key_put,
                        &ticket,
                        Duration::from_millis(ttl_ms.max(1)),
                    )
                    .await
                })
                .await
            });
            if let Err(error) = put_result {
                eprintln!("conn-server: could not cache ws ticket: {error}");
                return Err(AuthError::StoreUnavailable(format!(
                    "could not cache ws ticket: {error}"
                )));
            }
            keys.push_back((cache_key, session_id, expires_at_ms));
        } else {
            state.tickets.insert(ticket_hash, ticket);
        }
        Ok(Some((ticket_str, expires_at_ms)))
    }

    /// The session behind a ticket. A ticket minted for one route (`rpc`, `media`) is
    /// refused on another; an unbound ticket from the bare path works on both.
    /// Tickets are multi-use within their 5-minute TTL (`cache::get`, never `cache::pull`).
    /// Fails closed with [`AuthError`] when the backing store or ticket cache fails.
    pub fn authenticate_ticket(
        &self,
        ticket: &str,
        route: &str,
    ) -> Result<Option<Principal>, AuthError> {
        let now = now_ms();
        let ticket_hash = hash(ticket);
        let ticket = if let Some(app) = self.app.clone() {
            let cache_key = ticket_cache_key(&ticket_hash);
            let cached = run_async(async move {
                app.scope(async || -> laravel::Result<Option<Ticket>> {
                    let ticket = laravel::cache::get::<Ticket>(&cache_key).await?;
                    if let Some(ref found) = ticket
                        && found.expires_at_ms <= now
                    {
                        let _ = laravel::cache::forget(&cache_key).await;
                        return Ok(None);
                    }
                    Ok(ticket)
                })
                .await
            })
            .map_err(|error| {
                eprintln!("conn-server: could not read ws ticket cache: {error}");
                AuthError::StoreUnavailable(format!("could not read ws ticket cache: {error}"))
            })?;
            let Some(ticket) = cached else {
                return Ok(None);
            };
            ticket
        } else {
            let state = self.try_refresh_read()?;
            let Some(ticket) = state
                .tickets
                .get(&ticket_hash)
                .filter(|t| t.expires_at_ms > now)
                .cloned()
            else {
                return Ok(None);
            };
            ticket
        };
        if ticket.audience.as_deref().is_some_and(|aud| aud != route) {
            return Ok(None);
        }
        let state = self.try_refresh_read()?;
        Ok(state
            .sessions
            .get(&ticket.session)
            .filter(|s| s.expires_at_ms > now && native_audience(s))
            .map(principal_of))
    }

    /// Whether a session is still live. Open sockets close when this turns false.
    /// Fails closed with [`AuthError`] when the backing store cannot be refreshed.
    pub fn session_active(&self, session_id: &str) -> Result<bool, AuthError> {
        let now = now_ms();
        let state = self.try_refresh_read()?;
        Ok(state
            .session_by_id(session_id)
            .is_some_and(|(_, s)| s.expires_at_ms > now))
    }

    /// Whether a live session carries `label`. `t3-orbit-register` issues one labeled
    /// "Orbit Gateway", so this says whether Orbit has registered this server.
    /// Fails closed with [`AuthError`] when the backing store cannot be refreshed.
    pub fn has_session_labeled(&self, label: &str) -> Result<bool, AuthError> {
        let now = now_ms();
        let state = self.try_refresh_read()?;
        Ok(state
            .sessions
            .values()
            .any(|s| s.expires_at_ms > now && s.client.label.as_deref() == Some(label)))
    }

    /// Unspent, unexpired pairing links, oldest first. Purpose-bound codes are not listed
    /// (`EnvironmentAuth.listPairingLinks`).
    pub fn pairing_links(&self) -> Vec<AuthPairingLink> {
        let state = self.refresh_read_best_effort();
        let mut links: Vec<&StoredPairing> = state
            .pairing
            .values()
            .filter(|l| !l.purpose_bound())
            .collect();
        links.sort_by_key(|l| (l.created_at_ms, l.id.clone()));
        links.into_iter().map(pairing_to_contract).collect()
    }

    pub fn pairing_link(&self, id: &str) -> Option<AuthPairingLink> {
        let state = self.refresh_read_best_effort();
        state
            .pairing
            .values()
            .find(|l| l.id == id && !l.purpose_bound())
            .map(pairing_to_contract)
    }

    /// Live client sessions, newest first. `current` marks the caller's own.
    pub fn client_sessions(&self, current: Option<&str>) -> Vec<AuthClientSession> {
        let state = self.refresh_read_best_effort();
        let mut sessions: Vec<&StoredSession> = state.sessions.values().collect();
        sessions.sort_by_key(|s| (std::cmp::Reverse(s.issued_at_ms), s.id.clone()));
        sessions
            .into_iter()
            .map(|s| session_to_contract(s, &state, current))
            .collect()
    }

    pub fn client_session(&self, id: &str, current: Option<&str>) -> Option<AuthClientSession> {
        let state = self.refresh_read_best_effort();
        state
            .session_by_id(id)
            .map(|(_, s)| session_to_contract(s, &state, current))
    }

    /// Drops every session carried over from T3. An inert rehearsal copy calls it, so the
    /// original's clients cannot drive the copy; sessions issued here stay.
    pub fn drop_t3_sessions(&self) -> io::Result<usize> {
        self.write(|state| {
            let before = state.sessions.len();
            let revoked_t3 = &mut state.revoked_t3_sessions;
            state.sessions.retain(|_, s| {
                if s.t3_signed {
                    revoked_t3.insert(s.id.clone(), s.expires_at_ms);
                    false
                } else {
                    true
                }
            });
            (before - state.sessions.len(), Vec::new())
        })
    }

    pub fn revoke_pairing_link(&self, id: &str) -> io::Result<bool> {
        self.write(|state| {
            let before = state.pairing.len();
            let spent = &mut state.spent_t3;
            state.pairing.retain(|_, l| {
                let keep = l.id != id;
                if !keep && l.t3 {
                    spent.insert(l.id.clone(), l.expires_at_ms);
                }
                keep
            });
            let revoked = state.pairing.len() != before;
            let changes = if revoked {
                vec![AccessChange::PairingLinkRemoved(id.to_owned())]
            } else {
                Vec::new()
            };
            (revoked, changes)
        })
    }

    /// Revokes one session. A client may not revoke its own (`current`).
    pub fn revoke_session(
        &self,
        current: Option<&str>,
        id: &str,
    ) -> io::Result<Result<bool, RevokeCurrentSession>> {
        if current == Some(id) {
            return Ok(Err(RevokeCurrentSession));
        }
        self.end_session(id).map(Ok)
    }

    /// Ends the session behind `token`, native or MCP (`/api/auth/logout`). Returns its id, or
    /// `None` when the token names no live session.
    pub fn logout(&self, token: &str) -> io::Result<Option<String>> {
        let now = now_ms();
        self.write(|state| {
            let Some((key, session)) = self.resolve(state, token, now) else {
                return (None, Vec::new());
            };
            if let Some(removed) = state.sessions.remove(&key)
                && removed.t3_signed
            {
                state
                    .revoked_t3_sessions
                    .insert(removed.id, removed.expires_at_ms);
            }
            let ended = session.id.clone();
            (Some(ended), vec![AccessChange::ClientRemoved(session.id)])
        })
    }

    fn end_session(&self, id: &str) -> io::Result<bool> {
        self.write(|state| {
            let before = state.sessions.len();
            let revoked_t3 = &mut state.revoked_t3_sessions;
            state.sessions.retain(|_, s| {
                let keep = s.id != id;
                if !keep && s.t3_signed {
                    revoked_t3.insert(s.id.clone(), s.expires_at_ms);
                }
                keep
            });
            let revoked = state.sessions.len() != before;
            let changes = if revoked {
                vec![AccessChange::ClientRemoved(id.to_owned())]
            } else {
                Vec::new()
            };
            (revoked, changes)
        })
    }

    /// Moves session `id`'s end out to `ttl_ms` from now. Never shortens it. A session carried
    /// over from T3 is refused: the `exp` in its signed token bounds it. Returns the new end.
    pub fn extend_session(&self, id: &str, ttl_ms: u64) -> io::Result<Result<u64, ExtendError>> {
        let now = now_ms();
        self.write(|state| {
            let Some(session) = state.sessions.values_mut().find(|s| s.id == id) else {
                return (Err(ExtendError::NotFound), Vec::new());
            };
            if session.t3_signed {
                return (Err(ExtendError::CarriedFromT3), Vec::new());
            }
            session.expires_at_ms = session.expires_at_ms.max(expires_at(now, ttl_ms));
            (
                Ok(session.expires_at_ms),
                vec![AccessChange::ClientUpserted(id.to_owned())],
            )
        })
    }

    /// Revokes every session but `current`. Returns how many.
    pub fn revoke_other_sessions(&self, current: &str) -> io::Result<usize> {
        self.write(|state| {
            let mut removed = Vec::new();
            let revoked_t3 = &mut state.revoked_t3_sessions;
            state.sessions.retain(|_, s| {
                let keep = s.id == current;
                if !keep {
                    if s.t3_signed {
                        revoked_t3.insert(s.id.clone(), s.expires_at_ms);
                    }
                    removed.push(s.id.clone());
                }
                keep
            });
            let count = removed.len();
            let changes = removed
                .into_iter()
                .map(AccessChange::ClientRemoved)
                .collect();
            (count, changes)
        })
    }

    /// Marks a socket of `session_id` open until the guard drops. Records the connect time in
    /// memory only: a socket open touches no file.
    pub fn connect(self: &Arc<Self>, session_id: &str) -> ConnectionGuard {
        let mut state = self.lock();
        *state.connections.entry(session_id.to_owned()).or_default() += 1;
        if state.session_by_id(session_id).is_some() {
            state.last_connected.insert(session_id.to_owned(), now_ms());
        }
        drop(state);
        self.announce(vec![AccessChange::ClientUpserted(session_id.to_owned())]);
        ConnectionGuard {
            store: self.clone(),
            session_id: session_id.to_owned(),
        }
    }

    fn disconnect(&self, session_id: &str) {
        let mut state = self.lock();
        if let Some(count) = state.connections.get_mut(session_id) {
            *count -= 1;
            if *count == 0 {
                state.connections.remove(session_id);
            }
        }
        drop(state);
        let _ = self
            .changes
            .send(AccessChange::ClientUpserted(session_id.to_owned()));
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, State> {
        crate::lock(&self.state)
    }

    /// The live session a bearer token names, with its map key. A token this server issued
    /// is found by its hash. A token a T3 server issued before the switch is checked as T3's
    /// `SessionStore.verify` checks it: signature, claims, expiry, and a session that was
    /// carried over and not revoked since; the claims' expiry, runtime mode ceiling and peer
    /// link mark then apply.
    fn resolve(&self, state: &State, token: &str, now: u64) -> Option<(Hash, StoredSession)> {
        let key = hash(token);
        if let Some(session) = state.sessions.get(&key) {
            return (!session.t3_signed && session.expires_at_ms > now)
                .then(|| (key, session.clone()));
        }
        if !token.contains('.') || !state.sessions.values().any(|s| s.t3_signed) {
            return None;
        }
        let claims = self.t3_claims(token, now)?;
        let key = t3_session_key(&claims.sid);
        let session = state
            .sessions
            .get(&key)
            .filter(|s| s.t3_signed && s.id == claims.sid && s.expires_at_ms > now)?;
        // T3 picks the audience (native or MCP) by the signed subject; the row's must match.
        if session.subject != claims.sub {
            return None;
        }
        let mut session = session.clone();
        session.expires_at_ms = session.expires_at_ms.min(claims.exp);
        session.runtime_mode_ceiling = claims.rtc;
        session.peer_link = claims.plk == Some(1);
        Some((key, session))
    }

    /// The claims of a session token T3 signed with its `server-signing-key`, when the
    /// signature holds and it has not expired. DPoP-bound tokens (`jkt`) are refused: this
    /// server checks no proofs.
    fn t3_claims(&self, token: &str, now: u64) -> Option<T3SessionClaims> {
        let (payload, signature) = token.split_once('.')?;
        let key = self.t3_signing_key()?;
        let expected = hmac_sha256(&key, payload.as_bytes());
        let given = conn_support::base64::url_decode(signature)?;
        if !constant_time_eq(&expected, &given) {
            return None;
        }
        let claims: T3SessionClaims =
            serde_json::from_slice(&conn_support::base64::url_decode(payload)?).ok()?;
        (matches!(claims.v, 1 | 2)
            && claims.kind == "session"
            && claims.jkt.is_none()
            && claims.method == METHOD_BEARER
            && claims.exp > now)
            .then_some(claims)
    }

    fn t3_signing_key(&self) -> Option<Vec<u8>> {
        let mut cached = crate::lock(&self.t3_key);
        if cached.is_none() {
            let dir = self.state_dir.as_ref()?.join("secrets");
            let key = conn_support::secret_store::read(&dir, T3_SIGNING_SECRET_NAME)
                .unwrap_or_else(|error| {
                    eprintln!("conn-server: cannot read the T3 signing key: {error}");
                    None
                })
                .filter(|k| !k.is_empty());
            *cached = Some(key);
        }
        cached.clone().flatten()
    }

    /// Locks `self.state` after checking whether another process incremented `auth_meta.revision`
    /// in `app.sqlite`. Performs DB reads outside the mutex so I/O never stalls lock-only
    /// operations like `connect`/`disconnect`. Fails closed with [`AuthError`] on DB read error.
    fn try_refresh_read(&self) -> Result<std::sync::MutexGuard<'_, State>, AuthError> {
        let now = now_ms();
        let Some(app) = self.app.clone() else {
            let mut state = self.lock();
            let changes = state.purge(now);
            self.announce(changes);
            return Ok(state);
        };
        let db_revision = read_db_revision(&app).map_err(|error| {
            eprintln!("conn-server: could not read auth revision: {error}");
            AuthError::StoreUnavailable(error.to_string())
        })?;
        let prev_revision = {
            let mut state = self.lock();
            if db_revision == state.revision {
                let changes = state.purge(now);
                self.announce(changes);
                return Ok(state);
            }
            state.revision
        };
        // Revision changed in SQLite: reload atomically without holding `self.state`.
        let loaded = load_db_state(&app).map_err(|error| {
            eprintln!("conn-server: could not read auth tables: {error}");
            AuthError::StoreUnavailable(error.to_string())
        })?;
        let mut state = self.lock();
        if state.revision != prev_revision && state.revision >= loaded.revision {
            // Another write or reload already updated `state` to an equal or newer revision.
            let changes = state.purge(now);
            self.announce(changes);
            return Ok(state);
        }
        let changes = apply_reloaded_at(&mut state, loaded, now);
        self.announce(changes);
        Ok(state)
    }

    /// Best-effort refresh for non-authorization listing helpers (`pairing_links`, `client_sessions`).
    /// Authorization paths must use [`Self::try_refresh_read`] and fail closed on error.
    fn refresh_read_best_effort(&self) -> std::sync::MutexGuard<'_, State> {
        match self.try_refresh_read() {
            Ok(state) => state,
            Err(_) => {
                let mut state = self.lock();
                let changes = state.purge(now_ms());
                self.announce(changes);
                state
            }
        }
    }

    /// Replaces the persistent part of `state` with `app.sqlite`'s content.
    fn reload(&self, state: &mut State) -> io::Result<()> {
        let Some(app) = self.app.clone() else {
            return Ok(());
        };
        let loaded = load_db_state(&app)?;
        replace_persistent_at(state, loaded, now_ms());
        Ok(())
    }

    /// Runs `change` against fresh SQLite state inside ONE atomic write transaction:
    /// acquires SQLite's write lock BEFORE reading auth tables, applies `change`, writes updated
    /// rows + bumped `auth_meta.revision`, commits, and only then updates in-memory state and
    /// broadcasts [`AccessChange`] events. When the save fails, memory stays as it was.
    fn write<R: Send>(
        &self,
        change: impl FnOnce(&mut State) -> (R, Vec<AccessChange>) + Send,
    ) -> io::Result<R> {
        let _write_guard = crate::lock(&self.write_lock);
        let now = now_ms();
        let Some(app) = self.app.clone() else {
            let mut state = self.lock();
            let purge_changes = state.purge(now);
            let (result, mutation_changes) = change(&mut state);
            drop(state);
            self.announce(purge_changes);
            self.announce(mutation_changes);
            return Ok(result);
        };

        const NO_AUTH_CHANGE_SENTINEL: &str = "__conn_auth_no_change__";
        // Run the synchronous `change` closure on the caller's stack while the worker thread
        // holds the SQLite write transaction open, so callers never need `'static` borrows.
        let (loaded_tx, loaded_rx) = std::sync::mpsc::sync_channel::<DbAuthState>(1);
        let (after_tx, after_rx) = tokio::sync::oneshot::channel::<Option<DbAuthState>>();
        let (done_tx, done_rx) = std::sync::mpsc::sync_channel::<laravel::Result<i64>>(1);
        auth_worker_tx()
            .send(Box::pin(async move {
                let res = app
                    .scope(async move || {
                        laravel::db::transaction(async move |tx| {
                            // Acquire SQLite's RESERVED write lock BEFORE any SELECT so concurrent
                            // processes serialize cleanly and never overwrite each other's writes.
                            acquire_write_lock_tx(tx).await?;
                            let loaded = load_db_state_tx(tx).await?;
                            if loaded_tx.send(loaded).is_err() {
                                return Err(laravel::Error::msg(NO_AUTH_CHANGE_SENTINEL));
                            }
                            let Ok(Some(after_snapshot)) = after_rx.await else {
                                return Err(laravel::Error::msg(NO_AUTH_CHANGE_SENTINEL));
                            };
                            persist_db_state_tx(tx, after_snapshot).await
                        })
                        .await
                    })
                    .await;
                let _ = done_tx.send(res);
            }))
            .expect("auth DB worker channel closed");

        let loaded = match loaded_rx.recv() {
            Ok(loaded) => loaded,
            Err(_) => {
                let err = done_rx
                    .recv()
                    .expect("auth DB worker exited")
                    .expect_err("worker exited without sending loaded state");
                return Err(io::Error::other(format!(
                    "cannot persist auth tables: {err}"
                )));
            }
        };

        let mut before_state = State::default();
        replace_persistent_at(&mut before_state, loaded.clone(), now);
        let mut next = before_state.clone();
        let (result, mutation_changes) = change(&mut next);
        // Saved whenever the stored records changed, announced or not: a spent
        // approval or peer-link code announces nothing but must not come back in
        // another process.
        let persisted_changed = !mutation_changes.is_empty()
            || next.pairing != before_state.pairing
            || next.sessions != before_state.sessions
            || next.spent_t3 != before_state.spent_t3
            || next.revoked_t3_sessions != before_state.revoked_t3_sessions
            || next.t3_carried_at != before_state.t3_carried_at;

        if !persisted_changed {
            let _ = after_tx.send(None);
            let _ = done_rx.recv();
            let mut state = self.lock();
            let reload_changes = if loaded.revision != state.revision {
                apply_reloaded_at(&mut state, loaded, now)
            } else {
                state.purge(now)
            };
            drop(state);
            self.announce(reload_changes);
            return Ok(result);
        }

        let after_snapshot = snapshot_from_state(&next);
        let _ = after_tx.send(Some(after_snapshot.clone()));
        match done_rx.recv().expect("auth DB worker exited") {
            Ok(new_rev) => {
                // Update in-memory cache and broadcast strictly AFTER SQLite commit.
                let mut state = self.lock();
                let reload_changes = if loaded.revision != state.revision {
                    apply_reloaded_at(&mut state, loaded, now)
                } else {
                    state.purge(now)
                };
                let mut committed = after_snapshot;
                committed.revision = new_rev;
                replace_persistent_at(&mut state, committed, now);
                drop(state);
                self.announce(reload_changes);
                self.announce(mutation_changes);
                Ok(result)
            }
            Err(error) => Err(io::Error::other(format!(
                "cannot persist auth tables: {error}"
            ))),
        }
    }

    fn announce(&self, changes: Vec<AccessChange>) {
        for change in changes {
            let _ = self.changes.send(change);
        }
    }
}

/// Keeps a session counted as connected while a socket is open.
pub struct ConnectionGuard {
    store: Arc<AuthStore>,
    session_id: String,
}

impl std::fmt::Debug for ConnectionGuard {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ConnectionGuard").finish_non_exhaustive()
    }
}

impl Drop for ConnectionGuard {
    fn drop(&mut self) {
        self.store.disconnect(&self.session_id);
    }
}

fn new_session(
    subject: String,
    scopes: Vec<String>,
    client: ClientInfo,
    ttl_ms: u64,
) -> (String, StoredSession) {
    new_session_at(subject, scopes, client, ttl_ms, now_ms())
}

fn new_session_at(
    subject: String,
    scopes: Vec<String>,
    client: ClientInfo,
    ttl_ms: u64,
    now: u64,
) -> (String, StoredSession) {
    let token = random_hex(32);
    let session = StoredSession {
        id: uuid_v4(),
        token_hash: hex(&hash(&token)),
        subject,
        scopes,
        method: METHOD_BEARER.into(),
        client,
        issued_at_ms: now,
        expires_at_ms: expires_at(now, ttl_ms),
        last_connected_at_ms: None,
        runtime_mode_ceiling: None,
        peer_link: false,
        t3_signed: false,
    };
    (token, session)
}

/// The grant, narrowed to the requested scopes it holds.
fn narrow(grant: Vec<String>, requested: Option<&[String]>) -> Vec<String> {
    let Some(requested) = requested else {
        return grant;
    };
    let mut granted: Vec<String> = Vec::new();
    for scope in requested {
        if grant.contains(scope) && !granted.contains(scope) {
            granted.push(scope.clone());
        }
    }
    granted
}

/// The wall clock, which every expiry here reads, as the T3 server's `DateTime.now`. A test
/// moves it forward with [`tests::jump_wall`] to act out a container that was frozen.
fn now_ms() -> u64 {
    let now = conn_support::time::now_ms();
    #[cfg(test)]
    let now = now.saturating_add(tests::WALL_OFFSET_MS.with(std::cell::Cell::get));
    now
}

/// When something made at `now` with `ttl_ms` to live expires. The life is capped at
/// [`MAX_TTL_MS`], so no TTL overflows.
fn expires_at(now: u64, ttl_ms: u64) -> u64 {
    now.saturating_add(ttl_ms.min(MAX_TTL_MS))
}

/// Whether a session may use the native HTTP and WebSocket paths: every session but an MCP
/// client's (`rejectMcpClientAudience` in `EnvironmentAuth.ts`).
fn native_audience(session: &StoredSession) -> bool {
    session.subject != SUBJECT_MCP_CLIENT
}

/// T3's session signing secret (`SessionStore.ts`, `SIGNING_SECRET_NAME`).
const T3_SIGNING_SECRET_NAME: &str = "server-signing-key";

/// `SessionClaims` in T3's `SessionStore.ts`, the fields this server reads.
#[derive(Deserialize)]
struct T3SessionClaims {
    v: u8,
    kind: String,
    sid: String,
    sub: String,
    method: String,
    #[serde(default)]
    jkt: Option<String>,
    #[serde(default)]
    rtc: Option<String>,
    #[serde(default)]
    plk: Option<u8>,
    exp: u64,
}

/// The map key of a session carried over from T3. No bearer token reaches it: tokens are
/// hashed alone, and a session with `t3_signed` is never found by a token's hash.
fn t3_session_key(session_id: &str) -> Hash {
    hash(&format!("t3-signed-session:{session_id}"))
}

/// A T3 session as `t3_carry.rs` reads it from `auth_sessions`.
pub(crate) struct T3Session {
    pub id: String,
    pub subject: String,
    pub scopes: Vec<String>,
    pub client: ClientInfo,
    pub issued_at_ms: u64,
    pub expires_at_ms: u64,
    pub last_connected_at_ms: Option<u64>,
}

/// A T3 pairing link as `t3_carry.rs` reads it from `auth_pairing_links`.
pub(crate) struct T3PairingLink {
    pub id: String,
    pub credential: String,
    pub scopes: Vec<String>,
    pub subject: String,
    pub label: Option<String>,
    pub created_at_ms: u64,
    pub expires_at_ms: u64,
}

/// Writes `auth.json` from a T3 server's live sessions and pairing links. Pairing codes are
/// kept as their hash, as every code here is; the T3 sessions keep their tokens valid
/// ([`AuthStore::resolve`]).
/// Under the auth file's lock, so a CLI write cannot be lost. An `auth.json` that appeared
/// meanwhile is kept (`false`). With `replace` (an earlier carry-over's file, read again from
/// T3), sessions and pairing links issued here since are kept; T3's are read afresh.
///
/// `read_at` is when T3's table was read: a code T3 makes after it is the fallback's
/// (`t3CarriedAtMs`). On `replace` over an existing file, T3's sessions and codes come back
/// only when this file still holds them or T3 made them after the file's carry: one revoked
/// or spent here never returns, even from a file an older version wrote.
pub(crate) fn write_t3_import(
    path: &Path,
    mut sessions: Vec<T3Session>,
    mut links: Vec<T3PairingLink>,
    replace: bool,
    read_at: u64,
) -> io::Result<bool> {
    let _lock = lock_file(path)?;
    if !replace && path.exists() {
        return Ok(false);
    }
    // A file that cannot be read stops the start: it may hold sessions issued here.
    let (earlier, existed): (AuthFile, bool) = match fs::read(path) {
        Ok(bytes) => (
            serde_json::from_slice(&bytes)
                .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?,
            true,
        ),
        Err(error) if error.kind() == io::ErrorKind::NotFound => (AuthFile::default(), false),
        Err(error) => return Err(error),
    };
    if existed {
        let after = |at: u64| earlier.t3_carried_at_ms.is_some_and(|cut| at >= cut);
        sessions.retain(|s| {
            after(s.issued_at_ms) || earlier.sessions.iter().any(|e| e.t3_signed && e.id == s.id)
        });
        links.retain(|l| {
            after(l.created_at_ms) || earlier.pairing_links.iter().any(|e| e.t3 && e.id == l.id)
        });
    }
    let own_sessions: Vec<StoredSession> = earlier
        .sessions
        .into_iter()
        .filter(|s| !s.t3_signed)
        .collect();
    let own_links: Vec<StoredPairing> = earlier
        .pairing_links
        .into_iter()
        .filter(|l| !l.t3)
        .collect();
    let spent = earlier.spent_t3_pairing;
    let mut file = AuthFile {
        version: 1,
        sessions: sessions
            .into_iter()
            .map(|s| StoredSession {
                token_hash: hex(&t3_session_key(&s.id)),
                id: s.id,
                subject: s.subject,
                scopes: s.scopes,
                method: METHOD_BEARER.into(),
                client: s.client,
                issued_at_ms: s.issued_at_ms,
                expires_at_ms: s.expires_at_ms,
                last_connected_at_ms: s.last_connected_at_ms,
                runtime_mode_ceiling: None,
                peer_link: false,
                t3_signed: true,
            })
            .collect(),
        pairing_links: links
            .into_iter()
            .filter(|l| !spent.iter().any(|s| s.id == l.id))
            .map(|l| StoredPairing {
                id: l.id,
                code_hash: hex(&hash(&l.credential.trim().to_ascii_uppercase())),
                scopes: l.scopes,
                subject: l.subject,
                label: l.label,
                created_at_ms: l.created_at_ms,
                expires_at_ms: l.expires_at_ms,
                t3: true,
                session_ttl_ms: None,
            })
            .collect(),
        spent_t3_pairing: spent,
        t3_carried_at_ms: Some(read_at),
    };
    file.sessions.extend(own_sessions);
    file.pairing_links.extend(own_links);
    let bytes = serde_json::to_vec_pretty(&file).map_err(io::Error::other)?;
    write_private(path, &bytes)?;
    Ok(true)
}

fn principal_of(session: &StoredSession) -> Principal {
    Principal {
        session_id: session.id.clone(),
        subject: session.subject.clone(),
        scopes: session.scopes.clone(),
        expires_at_ms: session.expires_at_ms,
    }
}

fn contract_scopes(scopes: &[&String]) -> Vec<AuthEnvironmentScope> {
    scopes
        .iter()
        .filter_map(|s| from_json(serde_json::Value::String((*s).clone())).ok())
        .collect()
}

/// The full grant. A scope this build does not know is left out, as the client's decode
/// would drop it anyway.
fn permissions(scopes: &[String]) -> Option<Vec<Option<AuthEnvironmentScope>>> {
    Some(
        scopes
            .iter()
            .filter_map(|s| from_json(serde_json::Value::String(s.clone())).ok())
            .map(Some)
            .collect(),
    )
}

fn pairing_to_contract(link: &StoredPairing) -> AuthPairingLink {
    AuthPairingLink {
        id: link.id.clone(),
        scopes: contract_scopes(&legacy_scopes(&link.scopes)),
        permissions: permissions(&link.scopes),
        subject: link.subject.clone(),
        label: link.label.clone(),
        created_at: iso_from_ms(link.created_at_ms),
        expires_at: iso_from_ms(link.expires_at_ms),
        // Only a T3 Connect device's request makes a link with one; this server refuses
        // DPoP, so it serves no T3 Connect device.
        connect_device_request: None,
    }
}

fn session_to_contract(
    session: &StoredSession,
    state: &State,
    current: Option<&str>,
) -> AuthClientSession {
    let last_connected_at_ms = state
        .last_connected
        .get(&session.id)
        .copied()
        .max(session.last_connected_at_ms);
    AuthClientSession {
        session_id: session.id.clone(),
        subject: session.subject.clone(),
        scopes: contract_scopes(&legacy_scopes(&session.scopes)),
        permissions: permissions(&session.scopes),
        method: from_json(serde_json::Value::String(session.method.clone()))
            .unwrap_or(conn_contract::ServerAuthSessionMethod::BearerAccessToken),
        client: session.client.to_contract(),
        issued_at: iso_from_ms(session.issued_at_ms),
        expires_at: iso_from_ms(session.expires_at_ms),
        last_connected_at: last_connected_at_ms.map(iso_from_ms),
        connected: state.connections.get(&session.id).is_some_and(|n| *n > 0),
        current: current == Some(session.id.as_str()),
    }
}

type BoxedAuthFuture = std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>>;

fn auth_worker_tx() -> &'static tokio::sync::mpsc::UnboundedSender<BoxedAuthFuture> {
    static WORKER_TX: LazyLock<tokio::sync::mpsc::UnboundedSender<BoxedAuthFuture>> =
        LazyLock::new(|| {
            let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<BoxedAuthFuture>();
            std::thread::Builder::new()
                .name("conn-auth-db".to_owned())
                .spawn(move || {
                    let rt = tokio::runtime::Builder::new_current_thread()
                        .enable_all()
                        .build()
                        .expect("build auth DB current_thread runtime");
                    rt.block_on(async move {
                        while let Some(fut) = rx.recv().await {
                            tokio::spawn(fut);
                        }
                    });
                })
                .expect("spawn auth DB worker thread");
            tx
        });
    &WORKER_TX
}

fn run_async<T: Send + 'static>(
    future: impl std::future::Future<Output = T> + Send + 'static,
) -> T {
    let (reply_tx, reply_rx) = std::sync::mpsc::sync_channel(1);
    auth_worker_tx()
        .send(Box::pin(async move {
            let result = future.await;
            let _ = reply_tx.send(result);
        }))
        .expect("auth DB worker channel closed");
    reply_rx.recv().expect("auth DB worker exited")
}

fn ticket_cache_key(ticket_hash: &Hash) -> String {
    format!("ws_ticket:{}", hex(ticket_hash))
}

fn t3_carry_pending_lists_auth(state_dir: &Path) -> io::Result<bool> {
    match fs::read_to_string(state_dir.join("t3-carry.pending")) {
        Ok(content) => Ok(content.lines().any(|line| line.trim() == "auth.json")),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error),
    }
}

/// Returns `true` when `state_dir` is a T3 state directory whose first Conn daemon cutover
/// has not started yet (`statev2.sqlite` exists, `engine.sqlite` does not).
fn t3_cutover_unstarted(state_dir: &Path) -> io::Result<bool> {
    Ok(state_dir.join("statev2.sqlite").try_exists()?
        && !state_dir.join("engine.sqlite").try_exists()?)
}

fn retire_legacy_auth_file(state_dir: &Path) {
    let auth_path = state_dir.join("auth.json");
    match fs::remove_file(&auth_path) {
        Ok(()) => {}
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(_) => {}
    }
}

fn retire_legacy_auth_file_after_checkpoint(state_dir: &Path, app: &AppHandle) {
    let auth_path = state_dir.join("auth.json");
    if !auth_path.try_exists().unwrap_or(false) {
        return;
    }
    let app_cp = app.clone();
    match run_async(async move { app_cp.durable_checkpoint().await }) {
        Ok(true) => retire_legacy_auth_file(state_dir),
        Ok(false) => {
            eprintln!(
                "conn-server: auth: WAL checkpoint busy; retaining {} for retry on next boot",
                auth_path.display()
            );
        }
        Err(error) => {
            eprintln!(
                "conn-server: auth: WAL checkpoint failed ({error}); retaining {} for retry on next boot",
                auth_path.display()
            );
        }
    }
}

fn ms_to_i64(ms: u64) -> i64 {
    i64::try_from(ms).unwrap_or(i64::MAX)
}

fn i64_to_ms(ms: i64) -> u64 {
    u64::try_from(ms).unwrap_or(0)
}

/// Safe one-shot legacy import of `<state-dir>/auth.json` into `app.sqlite`.
///
/// - Skips if `legacy_imports` already has the verified completion marker `source = "auth_json_v2"`
///   (rechecked inside the write transaction after acquiring SQLite's write lock), and retries
///   retiring any leftover `auth.json` on disk once T3 cutover is complete.
/// - Handles upgrades from PR #596 cleanly:
///   - If legacy `legacy_imports("auth_json")` exists without `"auth_json_v2"` and `auth.json` is
///     still on disk, runs T3-only reconciliation against `auth.json` (never re-inserting native
///     rows), records `"auth_json_native"` and `"auth_json_v2"`, durably checkpoints, and only then
///     retires `auth.json`.
///   - If an interrupted #596 carry already wrote `auth_json_carry_digest:*` without
///     `"auth_json_native"`, treats native credentials as already imported, records
///     `"auth_json_native"` without re-inserting native rows, and reconciles only T3 rows.
/// - Holds `auth.lock` across checking pending/cutover markers, reading and hashing `auth.json`,
///   applying the SQLite transaction, and retiring `auth.json`, so no process can read a stale
///   carry generation and apply it after a newer generation.
/// - Whenever the carry digest changed (including during finalization when `mark_imported` is
///   true) or when upgrading from #596, reconciles all T3-origin rows from the latest `auth.json`
///   so sessions/links revoked upstream in T3 are removed, while skipping any T3 session
///   previously revoked locally in SQLite (`t3_revoked_session:<id>`).
/// - Tracks Conn-native `auth.json` import separately (`legacy_imports("auth_json_native")`) so
///   subsequent T3 carry retries or finalization with a changed digest only reconcile T3-origin
///   records and never resurrect revoked native sessions or spent native pairing links.
/// - Writes `legacy_imports("auth_json_v2")` (and `"auth_json"`) and retires `auth.json` on disk
///   ONLY when `t3-carry.pending` does not list `auth.json` AND T3 cutover is not unstarted
///   (`!(statev2.sqlite && !engine.sqlite)`).
fn ensure_imported(state_dir: &Path, app: &AppHandle) -> io::Result<()> {
    let app_check = app.clone();
    let already_imported_v2 = run_async(async move {
        app_check
            .scope(async || -> laravel::Result<bool> {
                let source = LEGACY_IMPORT_SOURCE_V2;
                let row = laravel::db::query!(
                    "SELECT source FROM legacy_imports WHERE source = {source}"
                )
                .select()
                .await?
                .into_iter()
                .next();
                Ok(row.is_some())
            })
            .await
    })
    .map_err(|error| io::Error::other(format!("cannot check legacy_imports: {error}")))?;
    let auth_path = state_dir.join("auth.json");
    if already_imported_v2 {
        if auth_path.try_exists().unwrap_or(false) {
            let _import_lock = lock_file(&auth_path)?;
            if !t3_carry_pending_lists_auth(state_dir).unwrap_or(true)
                && !t3_cutover_unstarted(state_dir).unwrap_or(true)
            {
                retire_legacy_auth_file_after_checkpoint(state_dir, app);
            }
        }
        return Ok(());
    }

    // Hold `auth.lock` across reading `auth.json` and applying it to SQLite so concurrent CLI and
    // daemon processes cannot read an older carry generation, pause, and overwrite a newer one.
    let _import_lock = lock_file(&auth_path)?;
    let pending = t3_carry_pending_lists_auth(state_dir)?;
    let unstarted_t3 = t3_cutover_unstarted(state_dir)?;
    let legacy_file: Option<(AuthFile, String)> = if auth_path.try_exists()? {
        match fs::read(&auth_path) {
            Ok(bytes) => {
                let digest = hex(&Sha256::digest(&bytes));
                let parsed: AuthFile = serde_json::from_slice(&bytes)
                    .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
                Some((parsed, digest))
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => None,
            Err(error) => return Err(error),
        }
    } else {
        None
    };

    let mark_imported = !pending && !unstarted_t3;
    let imported_at_ms = ms_to_i64(now_ms());
    let app_tx = app.clone();
    run_async(async move {
        app_tx
            .scope(async move || -> laravel::Result<()> {
                laravel::db::transaction(async move |tx| {
                    // Acquire SQLite's write lock BEFORE rechecking `legacy_imports` and carry
                    // state so concurrent opens serialize cleanly.
                    acquire_write_lock_tx(tx).await?;
                    let source_v2 = LEGACY_IMPORT_SOURCE_V2;
                    let already_v2 = laravel::db::query!(
                        tx,
                        "SELECT source FROM legacy_imports WHERE source = {source_v2}"
                    )
                    .select()
                    .await?
                    .into_iter()
                    .next();
                    if already_v2.is_some() {
                        return Ok(());
                    }

                    let source_v1 = LEGACY_IMPORT_SOURCE;
                    let legacy_v1_present = laravel::db::query!(
                        tx,
                        "SELECT source FROM legacy_imports WHERE source = {source_v1}"
                    )
                    .select()
                    .await?
                    .into_iter()
                    .next()
                    .is_some();

                    let native_source = LEGACY_IMPORT_NATIVE_SOURCE;
                    let native_marker_present = laravel::db::query!(
                        tx,
                        "SELECT source FROM legacy_imports WHERE source = {native_source}"
                    )
                    .select()
                    .await?
                    .into_iter()
                    .next()
                    .is_some();

                    let applied_digest_key: Option<String> = laravel::db::query!(
                        tx,
                        "SELECT key FROM auth_meta WHERE key LIKE 'auth_json_carry_digest:%' LIMIT 1"
                    )
                    .select()
                    .await?
                    .into_iter()
                    .next()
                    .and_then(|row| row.try_get::<String>("key").ok());

                    // Upgrading from PR #596:
                    // 1) Legacy `auth_json` exists without `auth_json_v2` (may have skipped T3
                    //    deletion on finalize), OR
                    // 2) An interrupted #596 carry wrote `auth_json_carry_digest:*` without
                    //    `auth_json_native`.
                    // In both cases, native credentials were already imported by #596 and MUST NOT
                    // be re-inserted, while T3-origin rows must be reconciled against `auth.json`.
                    let upgrading_from_596 =
                        legacy_v1_present || (!native_marker_present && applied_digest_key.is_some());
                    let native_already_imported =
                        native_marker_present || legacy_v1_present || applied_digest_key.is_some();

                    if let Some((file, digest)) = legacy_file {
                        let digest_key = format!("{AUTH_META_CARRY_DIGEST_PREFIX}{digest}");
                        let should_reconcile = upgrading_from_596
                            || applied_digest_key.as_deref() != Some(digest_key.as_str());
                        if should_reconcile {
                            // Whenever the carry digest changed (including during finalization
                            // when `mark_imported` is true) or when upgrading from #596, reconcile
                            // all T3-origin rows from the latest `auth.json` so sessions/links
                            // revoked upstream in T3 are deleted, while Conn-native credentials
                            // stay untouched.
                            laravel::db::query!(
                                tx,
                                "DELETE FROM auth_sessions WHERE t3_signed = 1"
                            )
                            .statement()
                            .await?;
                            laravel::db::query!(tx, "DELETE FROM pairing_links WHERE t3 = 1")
                                .statement()
                                .await?;
                            for s in file.sessions {
                                if native_already_imported && !s.t3_signed {
                                    continue;
                                }
                                let scopes_json =
                                    serde_json::to_string(&s.scopes).unwrap_or_else(|_| "[]".into());
                                let issued_at_ms = ms_to_i64(s.issued_at_ms);
                                let expires_at_ms = ms_to_i64(s.expires_at_ms);
                                let last_connected_at_ms = s.last_connected_at_ms.map(ms_to_i64);
                                let revoked_key =
                                    format!("{AUTH_META_REVOKED_T3_SESSION_PREFIX}{}", s.id);
                                laravel::db::query!(
                                    tx,
                                    "INSERT OR IGNORE INTO auth_sessions (
                                        session_id, token_hash, subject, scopes_json, method,
                                        client_label, client_ip_address, client_user_agent,
                                        client_device_type, client_os, client_browser,
                                        issued_at_ms, expires_at_ms, last_connected_at_ms,
                                        runtime_mode_ceiling, peer_link, t3_signed
                                    ) SELECT
                                        {s.id}, {s.token_hash}, {s.subject}, {scopes_json}, {s.method},
                                        {s.client.label}, {s.client.ip_address}, {s.client.user_agent},
                                        {s.client.device_type}, {s.client.os}, {s.client.browser},
                                        {issued_at_ms}, {expires_at_ms}, {last_connected_at_ms},
                                        {s.runtime_mode_ceiling}, {s.peer_link}, {s.t3_signed}
                                      WHERE NOT ({s.t3_signed} AND EXISTS (
                                          SELECT 1 FROM auth_meta WHERE key = {revoked_key}
                                      ))"
                                )
                                .statement()
                                .await?;
                            }
                            for spent in file.spent_t3_pairing {
                                let expires_at_ms = ms_to_i64(spent.expires_at_ms);
                                laravel::db::query!(
                                    tx,
                                    "INSERT OR IGNORE INTO auth_spent_t3_pairings (id, expires_at_ms)
                                     VALUES ({spent.id}, {expires_at_ms})"
                                )
                                .statement()
                                .await?;
                            }
                            for l in file.pairing_links {
                                if native_already_imported && !l.t3 {
                                    continue;
                                }
                                let scopes_json =
                                    serde_json::to_string(&l.scopes).unwrap_or_else(|_| "[]".into());
                                let created_at_ms = ms_to_i64(l.created_at_ms);
                                let expires_at_ms = ms_to_i64(l.expires_at_ms);
                                let session_ttl_ms = l.session_ttl_ms.map(ms_to_i64);
                                laravel::db::query!(
                                    tx,
                                    "INSERT OR IGNORE INTO pairing_links (
                                        id, code_hash, scopes_json, subject, label,
                                        created_at_ms, expires_at_ms, t3, session_ttl_ms
                                    ) SELECT
                                        {l.id}, {l.code_hash}, {scopes_json}, {l.subject}, {l.label},
                                        {created_at_ms}, {expires_at_ms}, {l.t3}, {session_ttl_ms}
                                      WHERE NOT EXISTS (
                                          SELECT 1 FROM auth_spent_t3_pairings WHERE id = {l.id}
                                      )"
                                )
                                .statement()
                                .await?;
                            }
                            if let Some(carried_at) = file.t3_carried_at_ms {
                                let carried_i64 = ms_to_i64(carried_at);
                                laravel::db::query!(
                                    tx,
                                    "INSERT INTO auth_meta (key, int_value)
                                     VALUES ('t3_carried_at_ms', {carried_i64})
                                     ON CONFLICT(key) DO UPDATE SET int_value = excluded.int_value"
                                )
                                .statement()
                                .await?;
                            } else {
                                laravel::db::query!(
                                    tx,
                                    "DELETE FROM auth_meta WHERE key = 't3_carried_at_ms'"
                                )
                                .statement()
                                .await?;
                            }
                            if !native_marker_present {
                                laravel::db::query!(
                                    tx,
                                    "INSERT OR IGNORE INTO legacy_imports (source, imported_at_ms)
                                     VALUES ({native_source}, {imported_at_ms})"
                                )
                                .statement()
                                .await?;
                            }
                            laravel::db::query!(
                                tx,
                                "DELETE FROM auth_meta WHERE key LIKE 'auth_json_carry_digest:%'"
                            )
                            .statement()
                            .await?;
                            laravel::db::query!(
                                tx,
                                "INSERT INTO auth_meta (key, int_value) VALUES ({digest_key}, 1)"
                            )
                            .statement()
                            .await?;
                            laravel::db::query!(
                                tx,
                                "INSERT INTO auth_meta (key, int_value) VALUES ('revision', 1)
                                 ON CONFLICT(key) DO UPDATE SET int_value = COALESCE(int_value, 0) + 1"
                            )
                            .statement()
                            .await?;
                        }
                    } else if !native_marker_present && native_already_imported {
                        laravel::db::query!(
                            tx,
                            "INSERT OR IGNORE INTO legacy_imports (source, imported_at_ms)
                             VALUES ({native_source}, {imported_at_ms})"
                        )
                        .statement()
                        .await?;
                    }
                    if mark_imported {
                        laravel::db::query!(
                            tx,
                            "INSERT OR IGNORE INTO legacy_imports (source, imported_at_ms)
                             VALUES ({source_v1}, {imported_at_ms})"
                        )
                        .statement()
                        .await?;
                        laravel::db::query!(
                            tx,
                            "INSERT OR IGNORE INTO legacy_imports (source, imported_at_ms)
                             VALUES ({source_v2}, {imported_at_ms})"
                        )
                        .statement()
                        .await?;
                    }
                    Ok(())
                })
                .await
            })
            .await
    })
    .map_err(|error| io::Error::other(format!("cannot import legacy auth.json: {error}")))?;

    if mark_imported {
        retire_legacy_auth_file_after_checkpoint(state_dir, app);
    }
    Ok(())
}

async fn acquire_write_lock_tx(tx: &mut laravel::db::AnyTransaction<'_>) -> laravel::Result<()> {
    laravel::db::query!(
        tx,
        "INSERT INTO auth_meta (key, int_value) VALUES ('revision', 0)
         ON CONFLICT(key) DO UPDATE SET int_value = COALESCE(int_value, 0)"
    )
    .statement()
    .await?;
    Ok(())
}

fn read_db_revision(app: &AppHandle) -> io::Result<i64> {
    let app = app.clone();
    run_async(async move {
        app.scope(async || -> laravel::Result<i64> {
            let row = laravel::db::query!("SELECT int_value FROM auth_meta WHERE key = 'revision'")
                .select()
                .await?
                .into_iter()
                .next();
            match row {
                Some(row) => Ok(row.try_get::<Option<i64>>("int_value")?.unwrap_or(0)),
                None => Ok(0),
            }
        })
        .await
    })
    .map_err(|error| io::Error::other(format!("cannot read auth revision: {error}")))
}

async fn load_db_state_tx(
    tx: &mut laravel::db::AnyTransaction<'_>,
) -> laravel::Result<DbAuthState> {
    let session_rows = laravel::db::query!(
        tx,
        "SELECT session_id, token_hash, subject, scopes_json, method,
                client_label, client_ip_address, client_user_agent,
                client_device_type, client_os, client_browser,
                issued_at_ms, expires_at_ms, last_connected_at_ms,
                runtime_mode_ceiling, peer_link, t3_signed
         FROM auth_sessions"
    )
    .select()
    .await?;

    let mut sessions = Vec::with_capacity(session_rows.len());
    for row in session_rows {
        let scopes_json: String = row.try_get("scopes_json")?;
        let scopes: Vec<String> = serde_json::from_str(&scopes_json).unwrap_or_default();
        sessions.push(StoredSession {
            id: row.try_get("session_id")?,
            token_hash: row.try_get("token_hash")?,
            subject: row.try_get("subject")?,
            scopes,
            method: row.try_get("method")?,
            client: ClientInfo {
                label: row.try_get("client_label")?,
                ip_address: row.try_get("client_ip_address")?,
                user_agent: row.try_get("client_user_agent")?,
                device_type: row.try_get("client_device_type")?,
                os: row.try_get("client_os")?,
                browser: row.try_get("client_browser")?,
            },
            issued_at_ms: i64_to_ms(row.try_get::<i64>("issued_at_ms")?),
            expires_at_ms: i64_to_ms(row.try_get::<i64>("expires_at_ms")?),
            last_connected_at_ms: row
                .try_get::<Option<i64>>("last_connected_at_ms")?
                .map(i64_to_ms),
            runtime_mode_ceiling: row.try_get("runtime_mode_ceiling")?,
            peer_link: row.try_get::<bool>("peer_link")?,
            t3_signed: row.try_get::<bool>("t3_signed")?,
        });
    }

    let link_rows = laravel::db::query!(
        tx,
        "SELECT id, code_hash, scopes_json, subject, label,
                created_at_ms, expires_at_ms, t3, session_ttl_ms
         FROM pairing_links"
    )
    .select()
    .await?;

    let mut pairing_links = Vec::with_capacity(link_rows.len());
    for row in link_rows {
        let scopes_json: String = row.try_get("scopes_json")?;
        let scopes: Vec<String> = serde_json::from_str(&scopes_json).unwrap_or_default();
        pairing_links.push(StoredPairing {
            id: row.try_get("id")?,
            code_hash: row.try_get("code_hash")?,
            scopes,
            subject: row.try_get("subject")?,
            label: row.try_get("label")?,
            created_at_ms: i64_to_ms(row.try_get::<i64>("created_at_ms")?),
            expires_at_ms: i64_to_ms(row.try_get::<i64>("expires_at_ms")?),
            t3: row.try_get::<bool>("t3")?,
            session_ttl_ms: row.try_get::<Option<i64>>("session_ttl_ms")?.map(i64_to_ms),
        });
    }

    let spent_rows =
        laravel::db::query!(tx, "SELECT id, expires_at_ms FROM auth_spent_t3_pairings")
            .select()
            .await?;
    let mut spent_t3_pairing = Vec::with_capacity(spent_rows.len());
    for row in spent_rows {
        spent_t3_pairing.push(SpentT3Pairing {
            id: row.try_get("id")?,
            expires_at_ms: i64_to_ms(row.try_get::<i64>("expires_at_ms")?),
        });
    }

    let meta_rows = laravel::db::query!(tx, "SELECT key, int_value FROM auth_meta")
        .select()
        .await?;
    let mut revision = 0i64;
    let mut t3_carried_at_ms = None;
    let mut revoked_t3_sessions = HashMap::new();
    for row in meta_rows {
        let key: String = row.try_get("key")?;
        let val: Option<i64> = row.try_get("int_value")?;
        if key == "revision" {
            revision = val.unwrap_or(0);
        } else if key == "t3_carried_at_ms" {
            t3_carried_at_ms = val.map(i64_to_ms);
        } else if let Some(session_id) = key.strip_prefix(AUTH_META_REVOKED_T3_SESSION_PREFIX) {
            revoked_t3_sessions.insert(session_id.to_owned(), val.map_or(0, i64_to_ms));
        }
    }

    Ok(DbAuthState {
        file: AuthFile {
            version: 1,
            sessions,
            pairing_links,
            spent_t3_pairing,
            t3_carried_at_ms,
        },
        revoked_t3_sessions,
        revision,
    })
}

/// Reads all auth tables and `auth_meta.revision` inside ONE single SQLite read transaction so a
/// concurrent write can never pair stale rows with a newer revision.
fn load_db_state(app: &AppHandle) -> io::Result<DbAuthState> {
    let app = app.clone();
    run_async(async move {
        app.scope(async || -> laravel::Result<DbAuthState> {
            laravel::db::transaction(async |tx| load_db_state_tx(tx).await).await
        })
        .await
    })
    .map_err(|error| io::Error::other(format!("cannot load auth tables: {error}")))
}

fn snapshot_from_state(state: &State) -> DbAuthState {
    DbAuthState {
        file: AuthFile {
            version: 1,
            sessions: state.sessions.values().cloned().collect(),
            pairing_links: state.pairing.values().cloned().collect(),
            spent_t3_pairing: state
                .spent_t3
                .iter()
                .map(|(id, expires_at_ms)| SpentT3Pairing {
                    id: id.clone(),
                    expires_at_ms: *expires_at_ms,
                })
                .collect(),
            t3_carried_at_ms: state.t3_carried_at,
        },
        revoked_t3_sessions: state.revoked_t3_sessions.clone(),
        revision: state.revision,
    }
}

async fn persist_db_state_tx(
    tx: &mut laravel::db::AnyTransaction<'_>,
    snapshot: DbAuthState,
) -> laravel::Result<i64> {
    let DbAuthState {
        file,
        revoked_t3_sessions,
        revision: _,
    } = snapshot;

    laravel::db::query!(tx, "DELETE FROM auth_sessions")
        .statement()
        .await?;
    for s in file.sessions {
        let scopes_json = serde_json::to_string(&s.scopes).unwrap_or_else(|_| "[]".into());
        let issued_at_ms = ms_to_i64(s.issued_at_ms);
        let expires_at_ms = ms_to_i64(s.expires_at_ms);
        let last_connected_at_ms = s.last_connected_at_ms.map(ms_to_i64);
        laravel::db::query!(
            tx,
            "INSERT INTO auth_sessions (
                session_id, token_hash, subject, scopes_json, method,
                client_label, client_ip_address, client_user_agent,
                client_device_type, client_os, client_browser,
                issued_at_ms, expires_at_ms, last_connected_at_ms,
                runtime_mode_ceiling, peer_link, t3_signed
            ) VALUES (
                {s.id}, {s.token_hash}, {s.subject}, {scopes_json}, {s.method},
                {s.client.label}, {s.client.ip_address}, {s.client.user_agent},
                {s.client.device_type}, {s.client.os}, {s.client.browser},
                {issued_at_ms}, {expires_at_ms}, {last_connected_at_ms},
                {s.runtime_mode_ceiling}, {s.peer_link}, {s.t3_signed}
            )"
        )
        .statement()
        .await?;
    }

    laravel::db::query!(tx, "DELETE FROM pairing_links")
        .statement()
        .await?;
    for l in file.pairing_links {
        let scopes_json = serde_json::to_string(&l.scopes).unwrap_or_else(|_| "[]".into());
        let created_at_ms = ms_to_i64(l.created_at_ms);
        let expires_at_ms = ms_to_i64(l.expires_at_ms);
        let session_ttl_ms = l.session_ttl_ms.map(ms_to_i64);
        laravel::db::query!(
            tx,
            "INSERT INTO pairing_links (
                id, code_hash, scopes_json, subject, label,
                created_at_ms, expires_at_ms, t3, session_ttl_ms
            ) VALUES (
                {l.id}, {l.code_hash}, {scopes_json}, {l.subject}, {l.label},
                {created_at_ms}, {expires_at_ms}, {l.t3}, {session_ttl_ms}
            )"
        )
        .statement()
        .await?;
    }

    laravel::db::query!(tx, "DELETE FROM auth_spent_t3_pairings")
        .statement()
        .await?;
    for spent in file.spent_t3_pairing {
        let expires_at_ms = ms_to_i64(spent.expires_at_ms);
        laravel::db::query!(
            tx,
            "INSERT INTO auth_spent_t3_pairings (id, expires_at_ms)
             VALUES ({spent.id}, {expires_at_ms})"
        )
        .statement()
        .await?;
    }

    laravel::db::query!(
        tx,
        "DELETE FROM auth_meta WHERE key LIKE 't3_revoked_session:%'"
    )
    .statement()
    .await?;
    for (session_id, expires_at_ms) in revoked_t3_sessions {
        let key = format!("{AUTH_META_REVOKED_T3_SESSION_PREFIX}{session_id}");
        let exp = ms_to_i64(expires_at_ms);
        laravel::db::query!(
            tx,
            "INSERT INTO auth_meta (key, int_value) VALUES ({key}, {exp})"
        )
        .statement()
        .await?;
    }

    if let Some(carried_at) = file.t3_carried_at_ms {
        let carried_i64 = ms_to_i64(carried_at);
        laravel::db::query!(
            tx,
            "INSERT INTO auth_meta (key, int_value)
             VALUES ('t3_carried_at_ms', {carried_i64})
             ON CONFLICT(key) DO UPDATE SET int_value = excluded.int_value"
        )
        .statement()
        .await?;
    }

    laravel::db::query!(
        tx,
        "INSERT INTO auth_meta (key, int_value) VALUES ('revision', 1)
         ON CONFLICT(key) DO UPDATE SET int_value = COALESCE(int_value, 0) + 1"
    )
    .statement()
    .await?;
    let row = laravel::db::query!(tx, "SELECT int_value FROM auth_meta WHERE key = 'revision'")
        .select()
        .await?
        .into_iter()
        .next();
    let new_rev = row
        .and_then(|r| r.try_get::<Option<i64>>("int_value").ok().flatten())
        .unwrap_or(1);
    Ok(new_rev)
}

fn replace_persistent_at(state: &mut State, loaded: DbAuthState, now: u64) {
    state.sessions.clear();
    state.pairing.clear();
    state.spent_t3 = loaded
        .file
        .spent_t3_pairing
        .into_iter()
        .map(|s| (s.id, s.expires_at_ms))
        .collect();
    state.revoked_t3_sessions = loaded.revoked_t3_sessions;
    state.t3_carried_at = loaded.file.t3_carried_at_ms;
    for session in loaded.file.sessions {
        if let Some(hash) = decode_hex(&session.token_hash) {
            state.sessions.insert(hash, session);
        }
    }
    for link in loaded.file.pairing_links {
        if let Some(hash) = decode_hex(&link.code_hash) {
            state.pairing.insert(hash, link);
        }
    }
    state.revision = loaded.revision;
    state.purge(now);
}

fn apply_reloaded_at(state: &mut State, loaded: DbAuthState, now: u64) -> Vec<AccessChange> {
    let before_links: Vec<String> = state.pairing.values().map(|l| l.id.clone()).collect();
    let hidden_before: Vec<String> = state
        .pairing
        .values()
        .filter(|l| l.purpose_bound())
        .map(|l| l.id.clone())
        .collect();
    let before_sessions: Vec<StoredSession> = state.sessions.values().cloned().collect();
    replace_persistent_at(state, loaded, now);
    let mut changes = Vec::new();
    for id in &before_links {
        if !state.pairing.values().any(|l| &l.id == id) {
            changes.push(AccessChange::PairingLinkRemoved(id.clone()));
        }
    }
    // Approval and peer-link codes were never announced, so their end is not either.
    changes.retain(|change| match change {
        AccessChange::PairingLinkRemoved(id) => !hidden_before.contains(id),
        _ => true,
    });
    for link in state.pairing.values() {
        if !before_links.contains(&link.id) && !link.purpose_bound() {
            changes.push(AccessChange::PairingLinkUpserted(link.id.clone()));
        }
    }
    for old in &before_sessions {
        if !state.sessions.values().any(|s| s.id == old.id) {
            changes.push(AccessChange::ClientRemoved(old.id.clone()));
        }
    }
    for session in state.sessions.values() {
        if !before_sessions.contains(session) {
            changes.push(AccessChange::ClientUpserted(session.id.clone()));
        }
    }
    changes
}

/// Holds `<file>.lock` exclusively until dropped, so the server and the CLI never write over
/// each other's change.
fn lock_file(path: &Path) -> io::Result<fs::File> {
    let lock = path.with_extension("lock");
    if let Some(dir) = lock.parent() {
        fs::create_dir_all(dir)?;
    }
    let file = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(lock)?;
    file.lock()?;
    Ok(file)
}

fn hash(secret: &str) -> Hash {
    Sha256::digest(secret.as_bytes()).into()
}

fn random_bytes<const N: usize>() -> [u8; N] {
    let mut bytes = [0u8; N];
    getrandom::fill(&mut bytes).expect("the OS random source is available");
    bytes
}

/// `bytes` random bytes as lowercase hex.
pub fn random_hex(bytes: usize) -> String {
    let mut out = Vec::with_capacity(bytes);
    while out.len() < bytes {
        out.extend_from_slice(&random_bytes::<32>());
    }
    out.truncate(bytes);
    hex(&out)
}

/// A pairing code as `PairingGrantStore` makes them: rejection-sampled, no modulo bias.
fn pairing_code() -> String {
    let limit = 256 / PAIRING_CODE_ALPHABET.len() * PAIRING_CODE_ALPHABET.len();
    let mut code = String::with_capacity(PAIRING_CODE_LENGTH);
    while code.len() < PAIRING_CODE_LENGTH {
        for byte in random_bytes::<16>() {
            if usize::from(byte) < limit && code.len() < PAIRING_CODE_LENGTH {
                code.push(
                    PAIRING_CODE_ALPHABET[byte as usize % PAIRING_CODE_ALPHABET.len()] as char,
                );
            }
        }
    }
    code
}

fn decode_hex(text: &str) -> Option<Hash> {
    let mut out = [0u8; 32];
    if text.len() != 64 {
        return None;
    }
    for (i, pair) in text.as_bytes().chunks(2).enumerate() {
        let pair = std::str::from_utf8(pair).ok()?;
        out[i] = u8::from_str_radix(pair, 16).ok()?;
    }
    Some(out)
}

/// Parses a TTL as the TypeScript CLI takes it: `90s`, `5m`, `1h`, `30d`, `15 minutes`.
pub fn parse_ttl_ms(text: &str) -> Option<u64> {
    let text = text.trim();
    if text == UNTIL_REVOKED {
        return Some(MAX_TTL_MS);
    }
    let split = text
        .find(|c: char| !c.is_ascii_digit())
        .unwrap_or(text.len());
    let (number, unit) = text.split_at(split);
    let number: u64 = number.parse().ok()?;
    let unit_ms = match unit.trim() {
        "" | "s" | "sec" | "secs" | "second" | "seconds" => 1000,
        "m" | "min" | "mins" | "minute" | "minutes" => MINUTE_MS,
        "h" | "hr" | "hrs" | "hour" | "hours" => 60 * MINUTE_MS,
        "d" | "day" | "days" => 24 * 60 * MINUTE_MS,
        "w" | "week" | "weeks" => 7 * 24 * 60 * MINUTE_MS,
        _ => return None,
    };
    number.checked_mul(unit_ms).filter(|ms| *ms > 0)
}

/// A request's `sessionTtl`: only [`UNTIL_REVOKED`] is taken.
pub fn parse_session_ttl(text: &str) -> Option<u64> {
    (text == UNTIL_REVOKED).then_some(MAX_TTL_MS)
}

/// Splits `a,b c` into scopes and checks each is a grant scope.
pub fn parse_scopes(text: &str) -> Result<Vec<String>, String> {
    let mut scopes: Vec<String> = Vec::new();
    for scope in text.split([',', ' ']).filter(|s| !s.is_empty()) {
        if !is_grant_scope(scope) {
            return Err(format!("unknown scope `{scope}`"));
        }
        if !scopes.iter().any(|s| s == scope) {
            scopes.push(scope.to_owned());
        }
    }
    if scopes.is_empty() {
        return Err("no scopes".into());
    }
    Ok(scopes)
}

#[cfg(test)]
mod tests {
    use super::*;

    thread_local! {
        /// How far this test thread's wall clock is ahead of the system's.
        pub(super) static WALL_OFFSET_MS: std::cell::Cell<u64> = const { std::cell::Cell::new(0) };
    }

    pub(super) fn jump_wall(by_ms: u64) {
        WALL_OFFSET_MS.with(|offset| offset.set(offset.get() + by_ms));
    }

    /// `rejectMcpClientAudience`: an MCP OAuth token works on `/mcp` only, never as a native
    /// bearer, for a WebSocket ticket, or behind a ticket minted before.
    #[test]
    fn mcp_client_sessions_are_refused_outside_mcp() {
        let store = AuthStore::in_memory();
        let issued = store
            .issue_mcp_client_session(
                "Conn · peer",
                "full-access",
                true,
                ClientInfo::default(),
                MCP_CLIENT_SESSION_TTL_MS,
            )
            .unwrap();
        assert!(
            store
                .authenticate_mcp_client(&issued.token)
                .unwrap()
                .is_some(),
            "/mcp takes it"
        );
        assert!(
            store.authenticate_bearer(&issued.token).unwrap().is_none(),
            "a native bearer path refuses it"
        );
        assert!(
            store
                .issue_ticket(&issued.token, Some("rpc"))
                .unwrap()
                .is_none(),
            "no WebSocket ticket for it"
        );
        // A ticket that names the session (as one minted before this check) is refused too.
        let ticket = "fixture-ticket";
        {
            let mut state = store.lock();
            state.tickets.insert(
                hash(ticket),
                Ticket {
                    session: hash(&issued.token),
                    audience: None,
                    expires_at_ms: now_ms() + 60_000,
                },
            );
        }
        assert!(store.authenticate_ticket(ticket, "rpc").unwrap().is_none());
    }

    /// Orbit freezes a container and its wall clock jumps on wake. Every expiry here reads
    /// the wall clock, as T3's `PairingGrantStore.ts` and `SessionStore.ts` read
    /// `DateTime.now`: a 5-minute pairing code and WebSocket ticket are gone after 10
    /// minutes, a 30-day session lives through 3 days and ends after 30.
    #[test]
    fn expiries_follow_the_wall_clock_after_a_freeze() {
        const MIN: u64 = MINUTE_MS;
        let store = AuthStore::in_memory();
        let session = store
            .issue_session(SessionRequest {
                scopes: vec!["access:read".into()],
                label: None,
                subject: None,
                ttl_ms: SESSION_TTL_MS,
            })
            .unwrap();
        let id = session.principal.session_id.clone();
        let fresh_code = |ttl| store.issue_pairing_code(None, ttl).unwrap().code;
        let pairing = |code: &str| store.exchange(code, None, ClientInfo::bot(None)).is_ok();
        let ticket = || {
            store
                .issue_ticket(&session.token, Some("rpc"))
                .unwrap()
                .unwrap()
                .0
        };

        let code = fresh_code(PAIRING_CODE_TTL_MS);
        let startup_code = fresh_code(STARTUP_PAIRING_CODE_TTL_MS);
        let rpc_ticket = ticket();
        assert!(
            pairing(&fresh_code(PAIRING_CODE_TTL_MS)),
            "a fresh code pairs"
        );
        assert!(
            store
                .authenticate_ticket(&ticket(), "rpc")
                .unwrap()
                .is_some()
        );
        jump_wall(10 * MIN);
        assert!(!pairing(&code), "a 5-minute code after 10 minutes");
        assert!(
            store
                .authenticate_ticket(&rpc_ticket, "rpc")
                .unwrap()
                .is_none()
        );
        assert!(store.authenticate_bearer(&session.token).unwrap().is_some());
        assert!(store.session_active(&id).unwrap());

        let code = fresh_code(PAIRING_CODE_TTL_MS);
        jump_wall(2 * 60 * MIN);
        assert!(!pairing(&code), "a 5-minute code after 2 hours");
        assert!(
            store.session_active(&id).unwrap(),
            "a 30-day session after 2 hours"
        );

        let rpc_ticket = ticket();
        jump_wall(3 * 24 * 60 * MIN);
        assert!(!pairing(&startup_code), "a 24-hour code after 3 days");
        assert!(
            store
                .authenticate_ticket(&rpc_ticket, "rpc")
                .unwrap()
                .is_none()
        );
        assert!(store.authenticate_bearer(&session.token).unwrap().is_some());
        assert!(
            store.session_active(&id).unwrap(),
            "a 30-day session after 3 days"
        );

        jump_wall(27 * 24 * 60 * MIN);
        assert!(store.authenticate_bearer(&session.token).unwrap().is_none());
        assert!(
            !store.session_active(&id).unwrap(),
            "the session ends at 30 days"
        );
    }

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("conn-server-{name}-{}", random_hex(6)));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn parses_ttls_and_scopes_like_the_cli() {
        assert_eq!(parse_ttl_ms("5m"), Some(5 * MINUTE_MS));
        assert_eq!(parse_ttl_ms("15 minutes"), Some(15 * MINUTE_MS));
        assert_eq!(parse_ttl_ms("1h"), Some(60 * MINUTE_MS));
        assert_eq!(parse_ttl_ms("30d"), Some(30 * 24 * 60 * MINUTE_MS));
        assert_eq!(parse_ttl_ms("90s"), Some(90_000));
        assert_eq!(parse_ttl_ms("soon"), None);
        assert_eq!(parse_ttl_ms("0m"), None);
        assert_eq!(parse_ttl_ms("until-revoked"), Some(MAX_TTL_MS));
        assert_eq!(parse_session_ttl("until-revoked"), Some(MAX_TTL_MS));
        assert_eq!(parse_session_ttl("30d"), None);
        assert_eq!(
            parse_scopes("access:read,access:write access:read").unwrap(),
            vec!["access:read", "access:write"]
        );
        assert!(parse_scopes("review:write").is_err());
        assert!(parse_scopes("").is_err());
    }

    /// A peer-link code is purpose-bound: it is never announced as a pairing link nor listed,
    /// here or in another process that reads the file (`PairingGrantStore.issue`,
    /// `EnvironmentAuth.listPairingLinks`).
    #[test]
    fn peer_link_codes_stay_out_of_pairing_links_and_events() {
        let dir = temp_dir("auth-peer-link-hidden");
        let file = dir.join("auth.json");
        let store = AuthStore::open(file.clone()).unwrap();
        let other = AuthStore::open(file).unwrap();
        let mut events = store.subscribe();
        let mut other_events = other.subscribe();
        let issued = store.issue_peer_link_pairing("auto", None, None).unwrap();
        assert!(events.try_recv().is_err(), "an upsert was announced");
        assert!(store.pairing_links().is_empty());
        assert!(store.pairing_link(&issued.id).is_none());
        assert!(other.pairing_links().is_empty());
        assert!(other.pairing_link(&issued.id).is_none());
        assert!(
            other_events.try_recv().is_err(),
            "a reload announced the code"
        );
        // A plain code is still listed and announced.
        let plain = store.issue_pairing_code(None, PAIRING_CODE_TTL_MS).unwrap();
        assert!(matches!(
            events.try_recv(),
            Ok(AccessChange::PairingLinkUpserted(id)) if id == plain.id
        ));
        assert_eq!(store.pairing_links().len(), 1);
        // Spending the peer-link code announces nothing either, here or on a reload
        // (`consumeAvailable` skips approval subjects; Codex finding 4 of #151).
        let _ = other_events.try_recv();
        assert_eq!(
            store
                .consume_mcp_code(&issued.code, "auto", true)
                .ok()
                .map(|grant| grant.access)
                .as_deref(),
            Some("auto")
        );
        assert!(events.try_recv().is_err(), "the spent code was announced");
        // Spent means spent in a process that opens the file afresh too.
        let reopened = AuthStore::open(dir.join("auth.json")).unwrap();
        assert!(
            reopened
                .consume_mcp_code(&issued.code, "auto", true)
                .is_err(),
            "a spent peer-link code came back from the file"
        );
        assert_eq!(other.pairing_links().len(), 1);
        while let Ok(change) = other_events.try_recv() {
            assert!(
                !matches!(&change, AccessChange::PairingLinkRemoved(id) if *id == issued.id),
                "a reload announced the spent code"
            );
        }
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn pairing_codes_are_single_use_and_case_insensitive() {
        let store = AuthStore::in_memory();
        let issued = store.issue_pairing_code(None, PAIRING_CODE_TTL_MS).unwrap();
        assert_eq!(issued.code.len(), PAIRING_CODE_LENGTH);
        assert!(
            issued
                .code
                .bytes()
                .all(|b| PAIRING_CODE_ALPHABET.contains(&b))
        );
        assert_eq!(store.pairing_links().len(), 1);
        let session = store
            .exchange(
                &issued.code.to_ascii_lowercase(),
                None,
                ClientInfo::default(),
            )
            .unwrap();
        assert_eq!(session.principal.scopes.len(), STANDARD_SCOPES.len());
        assert!(store.pairing_links().is_empty());
        assert_eq!(
            store
                .exchange(&issued.code, None, ClientInfo::default())
                .unwrap_err(),
            ExchangeError::InvalidCredential
        );
        assert_eq!(
            store.authenticate_bearer(&session.token).unwrap(),
            Some(session.principal)
        );
        assert_eq!(store.authenticate_bearer("nope").unwrap(), None);
    }

    #[test]
    fn exchange_narrows_and_checks_scopes() {
        let store = AuthStore::in_memory();
        let code = store
            .issue_pairing_code(None, PAIRING_CODE_TTL_MS)
            .unwrap()
            .code;
        assert_eq!(
            store
                .exchange(&code, Some(&["root".into()]), ClientInfo::default())
                .unwrap_err(),
            ExchangeError::InvalidScope
        );
        // A rejected scope does not spend the code.
        let session = store
            .exchange(
                &code,
                Some(&["orchestration:read".into()]),
                ClientInfo::default(),
            )
            .unwrap();
        assert_eq!(
            session.principal.scopes,
            vec!["orchestration:read".to_owned()]
        );
        let code = store
            .issue_pairing_code(None, PAIRING_CODE_TTL_MS)
            .unwrap()
            .code;
        assert_eq!(
            store
                .exchange(&code, Some(&["review:write".into()]), ClientInfo::default())
                .unwrap_err(),
            ExchangeError::ScopeNotGranted
        );
    }

    #[test]
    fn a_scoped_link_grants_only_its_scopes_and_keeps_its_label() {
        let store = AuthStore::in_memory();
        let scopes: Vec<String> = ["relay:read", "access:read", "access:write", "relay:write"]
            .map(str::to_owned)
            .into();
        let issued = store
            .issue_pairing(PairingRequest {
                scopes: scopes.clone(),
                label: Some("node via Orbit".into()),
                ttl_ms: PAIRING_CODE_TTL_MS,
                session_ttl_ms: None,
            })
            .unwrap();
        let link = &store.pairing_links()[0];
        assert_eq!(link.label.as_deref(), Some("node via Orbit"));
        assert_eq!(link.permissions.as_ref().unwrap().len(), 4);
        let session = store
            .exchange(&issued.code, None, ClientInfo::default())
            .unwrap();
        assert_eq!(session.principal.scopes, scopes);
        assert_eq!(session.client.label.as_deref(), Some("node via Orbit"));
    }

    #[test]
    fn expired_codes_are_refused() {
        let store = AuthStore::in_memory();
        let code = store.issue_pairing_code(None, 0).unwrap().code;
        assert_eq!(
            store
                .exchange(&code, None, ClientInfo::default())
                .unwrap_err(),
            ExchangeError::InvalidCredential
        );
    }

    #[test]
    fn tickets_are_bound_to_their_route_and_session() {
        let store = AuthStore::in_memory();
        let code = store
            .issue_pairing_code(None, PAIRING_CODE_TTL_MS)
            .unwrap()
            .code;
        let session = store.exchange(&code, None, ClientInfo::default()).unwrap();
        assert!(
            store
                .issue_ticket("not-a-token", Some("rpc"))
                .unwrap()
                .is_none()
        );
        let (rpc, _) = store
            .issue_ticket(&session.token, Some("rpc"))
            .unwrap()
            .unwrap();
        assert_eq!(
            store.authenticate_ticket(&rpc, "rpc").unwrap(),
            Some(session.principal.clone())
        );
        assert_eq!(store.authenticate_ticket(&rpc, "media").unwrap(), None);
        let (any, _) = store.issue_ticket(&session.token, None).unwrap().unwrap();
        assert!(store.authenticate_ticket(&any, "media").unwrap().is_some());
        // The bearer token itself is not a ticket.
        assert_eq!(
            store.authenticate_ticket(&session.token, "rpc").unwrap(),
            None
        );
    }

    /// `sessionTtl: "until-revoked"` on a code: the session it grants lasts until revoked,
    /// through a restart. Codes without it keep the 30-day default.
    #[test]
    fn a_code_with_a_session_ttl_grants_a_long_session() {
        let dir = temp_dir("auth-session-ttl");
        let file = dir.join("auth.json");
        let store = AuthStore::open(file.clone()).unwrap();
        let long = store
            .issue_pairing(PairingRequest {
                session_ttl_ms: Some(MAX_TTL_MS),
                ..PairingRequest::standard(None, PAIRING_CODE_TTL_MS)
            })
            .unwrap();
        assert!(long.expires_at_ms <= now_ms() + PAIRING_CODE_TTL_MS);
        let peer = store
            .issue_peer_link_pairing("auto", None, Some(MAX_TTL_MS))
            .unwrap();
        let plain = store.issue_peer_link_pairing("auto", None, None).unwrap();
        let store = AuthStore::open(file).unwrap();
        let before = now_ms();
        let issued = store
            .exchange(&long.code, None, ClientInfo::default())
            .unwrap();
        assert!(issued.principal.expires_at_ms >= before + MAX_TTL_MS);
        assert_eq!(
            store.consume_mcp_code(&peer.code, "auto", true).unwrap(),
            McpGrant {
                access: "auto".into(),
                session_ttl_ms: MAX_TTL_MS
            }
        );
        assert_eq!(
            store
                .consume_mcp_code(&plain.code, "auto", true)
                .unwrap()
                .session_ttl_ms,
            MCP_CLIENT_SESSION_TTL_MS
        );
        let default = store
            .exchange(
                &store
                    .issue_pairing_code(None, PAIRING_CODE_TTL_MS)
                    .unwrap()
                    .code,
                None,
                ClientInfo::default(),
            )
            .unwrap();
        assert!(default.principal.expires_at_ms <= now_ms() + SESSION_TTL_MS);
        fs::remove_dir_all(dir).unwrap();
    }

    /// `extend` moves a session's end out but never in, announces it, and a revoke still ends
    /// an until-revoked session at once.
    #[test]
    fn extend_never_shortens_and_revoke_still_ends_the_session() {
        let store = AuthStore::in_memory();
        let me = store
            .issue_session(SessionRequest {
                scopes: vec!["access:write".into()],
                label: None,
                subject: None,
                ttl_ms: SESSION_TTL_MS,
            })
            .unwrap();
        let held = store
            .issue_session(SessionRequest {
                scopes: vec!["orchestration:read".into()],
                label: None,
                subject: None,
                ttl_ms: SESSION_TTL_MS,
            })
            .unwrap();
        let id = held.principal.session_id.clone();
        let mut changes = store.subscribe();
        let long = store.extend_session(&id, MAX_TTL_MS).unwrap().unwrap();
        assert!(long >= held.principal.expires_at_ms + MAX_TTL_MS - SESSION_TTL_MS);
        assert_eq!(
            changes.try_recv().unwrap(),
            AccessChange::ClientUpserted(id.clone())
        );
        assert_eq!(
            store
                .authenticate_bearer(&held.token)
                .unwrap()
                .unwrap()
                .expires_at_ms,
            long
        );
        assert_eq!(store.extend_session(&id, MINUTE_MS).unwrap(), Ok(long));
        assert_eq!(
            store.extend_session("no-such-session", MAX_TTL_MS).unwrap(),
            Err(ExtendError::NotFound)
        );
        assert_eq!(
            store
                .revoke_session(Some(&me.principal.session_id), &id)
                .unwrap(),
            Ok(true)
        );
        assert_eq!(store.authenticate_bearer(&held.token).unwrap(), None);
    }

    #[test]
    fn revocation_ends_the_session_and_its_tickets_and_announces_it() {
        let store = AuthStore::in_memory();
        let mut changes = store.subscribe();
        let me = store
            .exchange(
                &store
                    .issue_pairing_code(None, PAIRING_CODE_TTL_MS)
                    .unwrap()
                    .code,
                None,
                ClientInfo::default(),
            )
            .unwrap();
        let other = store
            .exchange(
                &store
                    .issue_pairing_code(None, PAIRING_CODE_TTL_MS)
                    .unwrap()
                    .code,
                None,
                ClientInfo::default(),
            )
            .unwrap();
        let (ticket, _) = store
            .issue_ticket(&other.token, Some("rpc"))
            .unwrap()
            .unwrap();
        let me_id = me.principal.session_id.as_str();
        assert_eq!(
            store.revoke_session(Some(me_id), me_id).unwrap(),
            Err(RevokeCurrentSession)
        );
        let sessions = store.client_sessions(Some(me_id));
        assert_eq!(sessions.len(), 2);
        assert!(sessions.iter().any(|s| s.current));
        let other_id = other.principal.session_id.clone();
        assert_eq!(
            store.revoke_session(Some(me_id), &other_id).unwrap(),
            Ok(true)
        );
        assert_eq!(
            store.revoke_session(Some(me_id), &other_id).unwrap(),
            Ok(false)
        );
        assert_eq!(store.authenticate_bearer(&other.token).unwrap(), None);
        assert_eq!(store.authenticate_ticket(&ticket, "rpc").unwrap(), None);
        assert!(!store.session_active(&other_id).unwrap());
        let mut seen = Vec::new();
        while let Ok(change) = changes.try_recv() {
            seen.push(change);
        }
        assert!(seen.contains(&AccessChange::ClientRemoved(other_id)));
        assert_eq!(store.revoke_other_sessions(me_id).unwrap(), 0);
    }

    #[test]
    fn connections_mark_a_session_connected_until_the_socket_closes() {
        let store = AuthStore::in_memory();
        let session = store
            .exchange(
                &store
                    .issue_pairing_code(None, PAIRING_CODE_TTL_MS)
                    .unwrap()
                    .code,
                None,
                ClientInfo::default(),
            )
            .unwrap();
        let id = session.principal.session_id;
        let guard = store.connect(&id);
        let listed = store.client_session(&id, None).unwrap();
        assert!(listed.connected);
        assert!(listed.last_connected_at.is_some());
        drop(guard);
        assert!(!store.client_session(&id, None).unwrap().connected);
    }

    /// Opening a socket touches no file: the connect time lives in memory.
    #[test]
    fn connecting_does_not_write_the_file() {
        let dir = temp_dir("auth-connect");
        let file = dir.join("auth.json");
        let store = AuthStore::open(file.clone()).unwrap();
        let session = store
            .exchange(
                &store
                    .issue_pairing_code(None, PAIRING_CODE_TTL_MS)
                    .unwrap()
                    .code,
                None,
                ClientInfo::default(),
            )
            .unwrap();
        let db_path = dir.join(crate::laravel_app::APP_DB_FILE);
        let rev_before = read_db_revision(store.app.as_ref().unwrap()).unwrap();
        let mtime_before = fs::metadata(&db_path).unwrap().modified().unwrap();
        let id = session.principal.session_id;
        let mut changes = store.subscribe();
        let guard = store.connect(&id);
        assert_eq!(
            read_db_revision(store.app.as_ref().unwrap()).unwrap(),
            rev_before
        );
        assert_eq!(
            fs::metadata(&db_path).unwrap().modified().unwrap(),
            mtime_before
        );
        assert_eq!(
            changes.try_recv().unwrap(),
            AccessChange::ClientUpserted(id.clone())
        );
        let listed = store.client_session(&id, None).unwrap();
        assert!(listed.connected);
        assert!(listed.last_connected_at.is_some());
        // Another process's write does not lose it.
        let cli = AuthStore::open(file).unwrap();
        cli.issue_pairing_code(None, PAIRING_CODE_TTL_MS).unwrap();
        assert!(
            store
                .client_session(&id, None)
                .unwrap()
                .last_connected_at
                .is_some()
        );
        drop(guard);
        assert!(!store.client_session(&id, None).unwrap().connected);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn state_survives_a_restart_and_only_hashes_are_stored() {
        let dir = temp_dir("auth");
        let file = dir.join("auth.json");
        let store = AuthStore::open(file.clone()).unwrap();
        let code = store
            .issue_pairing_code(None, PAIRING_CODE_TTL_MS)
            .unwrap()
            .code;
        let session = store.exchange(&code, None, ClientInfo::default()).unwrap();
        let link = store
            .issue_pairing_code(Some("later".into()), PAIRING_CODE_TTL_MS)
            .unwrap();
        let db_bytes = fs::read(dir.join(crate::laravel_app::APP_DB_FILE)).unwrap();
        assert!(
            !db_bytes
                .windows(session.token.len())
                .any(|w| w == session.token.as_bytes())
        );
        assert!(
            !db_bytes
                .windows(link.code.len())
                .any(|w| w == link.code.as_bytes())
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(dir.join(crate::laravel_app::APP_KEY_FILE))
                .unwrap()
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o600);
        }
        let reopened = AuthStore::open(file).unwrap();
        assert_eq!(
            reopened.authenticate_bearer(&session.token).unwrap(),
            Some(session.principal)
        );
        assert_eq!(reopened.pairing_links().len(), 1);
        fs::remove_dir_all(dir).unwrap();
    }

    /// A write that fails leaves memory as it was: the code stays unspent, no session appears
    /// that nobody holds, and the caller learns it was a storage failure.
    #[test]
    fn a_failed_write_changes_nothing() {
        let dir = temp_dir("auth-readonly");
        let file = dir.join("auth.json");
        let store = AuthStore::open(file.clone()).unwrap();
        let code = store
            .issue_pairing_code(None, PAIRING_CODE_TTL_MS)
            .unwrap()
            .code;
        let app = store.app.as_ref().unwrap().clone();
        let rev_before = read_db_revision(&app).unwrap();
        // Force a SQLite write failure inside the transaction.
        let app_fail = app.clone();
        run_async(async move {
            app_fail
                .scope(async || {
                    laravel::db::query!(
                        "CREATE TRIGGER fail_auth_insert BEFORE INSERT ON auth_sessions
                         BEGIN SELECT RAISE(ABORT, 'simulated storage failure'); END"
                    )
                    .statement()
                    .await
                })
                .await
        })
        .unwrap();
        let failed = store.exchange(&code, None, ClientInfo::default());
        let sessions_while_failed = store.client_sessions(None).len();
        let links_while_failed = store.pairing_links().len();
        let app_clear = app.clone();
        run_async(async move {
            app_clear
                .scope(async || {
                    laravel::db::query!("DROP TRIGGER fail_auth_insert")
                        .statement()
                        .await
                })
                .await
        })
        .unwrap();
        assert_eq!(failed.unwrap_err(), ExchangeError::Storage);
        assert_eq!((sessions_while_failed, links_while_failed), (0, 1));
        assert_eq!(read_db_revision(&app).unwrap(), rev_before);
        // The next write saves only what it made; the code still works once.
        let session = store.exchange(&code, None, ClientInfo::default()).unwrap();
        let reopened = AuthStore::open(file).unwrap();
        assert_eq!(reopened.client_sessions(None).len(), 1);
        assert!(
            reopened
                .authenticate_bearer(&session.token)
                .unwrap()
                .is_some()
        );
        assert!(reopened.pairing_links().is_empty());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn another_process_writes_are_seen_and_announced() {
        let dir = temp_dir("auth-shared");
        let file = dir.join("auth.json");
        let server = AuthStore::open(file.clone()).unwrap();
        let mut changes = server.subscribe();
        // What `auth session issue` does in its own process while the server runs.
        let cli = AuthStore::open(file).unwrap();
        let issued = cli
            .issue_session(SessionRequest {
                scopes: vec!["access:read".into(), "access:write".into()],
                label: Some("Orbit Gateway".into()),
                subject: None,
                ttl_ms: SESSION_TTL_MS,
            })
            .unwrap();
        let principal = server.authenticate_bearer(&issued.token).unwrap().unwrap();
        assert_eq!(principal.subject, SUBJECT_CLI_SESSION);
        assert_eq!(
            changes.try_recv().unwrap(),
            AccessChange::ClientUpserted(principal.session_id.clone())
        );
        let listed = server.client_session(&principal.session_id, None).unwrap();
        assert_eq!(listed.client.label.as_deref(), Some("Orbit Gateway"));
        // The server's own write keeps the CLI's session.
        server
            .issue_pairing_code(None, PAIRING_CODE_TTL_MS)
            .unwrap();
        assert!(cli.authenticate_bearer(&issued.token).unwrap().is_some());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn the_desktop_credential_is_reusable_and_rotates_with_its_secret() {
        let store = AuthStore::in_memory();
        assert!(
            store
                .exchange("desktop-token", None, ClientInfo::default())
                .is_err()
        );
        store.set_desktop_bootstrap(DesktopBootstrap::new("desktop-token".into(), None, false));
        assert_eq!(store.descriptor()["policy"], "desktop-managed-local");
        for _ in 0..2 {
            let session = store
                .exchange("desktop-token", None, ClientInfo::default())
                .unwrap();
            assert_eq!(session.principal.subject, SUBJECT_DESKTOP_BOOTSTRAP);
        }
        store.set_desktop_bootstrap(DesktopBootstrap::new(
            "ignored".into(),
            Some("s3cret".into()),
            true,
        ));
        assert_eq!(
            store.descriptor()["bootstrapMethods"],
            serde_json::json!(["desktop-bootstrap", "one-time-token"])
        );
        let window = now_ms() / DESKTOP_TOKEN_WINDOW_MS;
        assert!(
            store
                .exchange(
                    &desktop_token("s3cret", window),
                    None,
                    ClientInfo::default()
                )
                .is_ok()
        );
        assert!(
            store
                .exchange(
                    &desktop_token("s3cret", window - 1),
                    None,
                    ClientInfo::default()
                )
                .is_ok()
        );
        assert!(
            store
                .exchange(
                    &desktop_token("s3cret", window - 2),
                    None,
                    ClientInfo::default()
                )
                .is_err()
        );
        assert!(
            store
                .exchange("ignored", None, ClientInfo::default())
                .is_err()
        );
    }

    /// `replaceActiveForSubjectAndMethod`: each desktop exchange replaces the desktop's
    /// earlier session, so they do not pile up. Other sessions stay.
    #[test]
    fn a_desktop_exchange_replaces_the_earlier_desktop_session() {
        let store = AuthStore::in_memory();
        store.set_desktop_bootstrap(DesktopBootstrap::new("desktop-token".into(), None, false));
        let other = store
            .issue_session(SessionRequest {
                scopes: vec!["access:read".into()],
                label: None,
                subject: None,
                ttl_ms: SESSION_TTL_MS,
            })
            .unwrap();
        let first = store
            .exchange("desktop-token", None, ClientInfo::default())
            .unwrap();
        let mut changes = store.subscribe();
        let second = store
            .exchange("desktop-token", None, ClientInfo::default())
            .unwrap();
        assert_eq!(store.authenticate_bearer(&first.token).unwrap(), None);
        assert!(store.authenticate_bearer(&second.token).unwrap().is_some());
        assert!(store.authenticate_bearer(&other.token).unwrap().is_some());
        assert_eq!(store.client_sessions(None).len(), 2);
        let mut seen = Vec::new();
        while let Ok(change) = changes.try_recv() {
            seen.push(change);
        }
        assert!(seen.contains(&AccessChange::ClientRemoved(first.principal.session_id)));
    }

    /// A scope this build does not know (a newer CLI wrote it) is left out of `permissions`,
    /// never sent as `null`.
    #[test]
    fn unknown_scopes_are_left_out_of_permissions() {
        let store = AuthStore::in_memory();
        let issued = store
            .issue_session(SessionRequest {
                scopes: vec!["orchestration:read".into(), "future:scope".into()],
                label: None,
                subject: None,
                ttl_ms: SESSION_TTL_MS,
            })
            .unwrap();
        let listed = store
            .client_session(&issued.principal.session_id, None)
            .unwrap();
        let json = serde_json::to_value(&listed).unwrap();
        assert_eq!(
            json["permissions"],
            serde_json::json!(["orchestration:read"])
        );
    }

    /// No TTL can overflow an expiry; the CLI takes any number.
    #[test]
    fn huge_ttls_saturate_to_the_cap() {
        let store = AuthStore::in_memory();
        let issued = store
            .issue_session(SessionRequest {
                scopes: vec!["orchestration:read".into()],
                label: None,
                subject: None,
                ttl_ms: u64::MAX,
            })
            .unwrap();
        assert!(store.authenticate_bearer(&issued.token).unwrap().is_some());
        assert!(issued.principal.expires_at_ms <= now_ms() + MAX_TTL_MS);
        let code = store.issue_pairing_code(None, u64::MAX).unwrap();
        assert!(code.expires_at_ms > now_ms());
    }

    #[test]
    fn user_agents_describe_the_client() {
        let info = ClientInfo::from_request(
            Some("Phone".into()),
            None,
            None,
            Some(
                "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile/15E148 Safari/604.1",
            ),
            Some("10.0.0.2".into()),
        );
        assert_eq!(info.device_type, "mobile");
        assert_eq!(info.os.as_deref(), Some("iOS"));
        assert_eq!(info.browser.as_deref(), Some("Safari"));
        let contract = info.to_contract();
        assert_eq!(contract.ip_address.as_deref(), Some("10.0.0.2"));
    }

    /// A session token as T3's `SessionStore.signClaims` makes it.
    fn t3_token(key: &[u8], claims: serde_json::Value) -> String {
        let payload = conn_support::base64::url_encode(claims.to_string().as_bytes());
        let signature = conn_support::base64::url_encode(&hmac_sha256(key, payload.as_bytes()));
        format!("{payload}.{signature}")
    }

    fn t3_session(id: &str, subject: &str, expires_at_ms: u64) -> T3Session {
        T3Session {
            id: id.into(),
            subject: subject.into(),
            scopes: vec!["orchestration:read".into(), "orchestration:operate".into()],
            client: ClientInfo {
                label: Some("phone".into()),
                device_type: "mobile".into(),
                ..ClientInfo::default()
            },
            issued_at_ms: now_ms() - 1_000,
            expires_at_ms,
            last_connected_at_ms: None,
        }
    }

    #[test]
    fn a_repeated_carry_keeps_what_was_issued_here() {
        let dir = temp_dir("auth-t3-recarry");
        let file = dir.join("auth.json");
        let later = now_ms() + 60 * MINUTE_MS;
        let link = |id: &str, code: &str| T3PairingLink {
            id: id.into(),
            credential: code.into(),
            scopes: vec![],
            subject: "one-time-token".into(),
            label: None,
            created_at_ms: now_ms(),
            expires_at_ms: later,
        };
        let session = |id: &str| T3Session {
            id: id.into(),
            subject: "one-time-token".into(),
            scopes: vec![],
            client: ClientInfo::default(),
            issued_at_ms: now_ms(),
            expires_at_ms: later,
            last_connected_at_ms: None,
        };
        assert!(
            write_t3_import(
                &file,
                vec![session("a"), session("b")],
                vec![link("p1", "AAAA")],
                false,
                now_ms(),
            )
            .unwrap()
        );
        // Without `replace`, an existing file is kept.
        assert!(!write_t3_import(&file, vec![], vec![], false, now_ms()).unwrap());
        // Simulate `t3_carry::carry_t3_state` marking `auth.json` pending until thread import.
        fs::write(dir.join("t3-carry.pending"), "auth.json\n").unwrap();
        let store = AuthStore::open(file.clone()).unwrap();
        let own = store
            .issue_session(SessionRequest {
                scopes: vec!["orchestration:read".into()],
                label: Some("cli".into()),
                subject: None,
                ttl_ms: 60 * MINUTE_MS,
            })
            .unwrap();
        drop(store);
        // T3 revoked "b" and spent "p1" in between: the re-read drops them, keeps the CLI one.
        assert!(write_t3_import(&file, vec![session("a")], vec![], true, now_ms()).unwrap());
        let store = AuthStore::open(file.clone()).unwrap();
        let ids: Vec<String> = store
            .client_sessions(None)
            .into_iter()
            .map(|s| s.session_id)
            .collect();
        assert!(ids.contains(&"a".to_owned()) && !ids.contains(&"b".to_owned()));
        assert!(store.authenticate_bearer(&own.token).unwrap().is_some());
        assert!(store.pairing_links().is_empty());
        drop(store);
        // A re-read never brings back what this file dropped (revoked or spent here), even
        // from a file without a carry time; what T3 made after the carry comes in.
        let mut bare: serde_json::Value =
            serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
        bare.as_object_mut().unwrap().remove("t3CarriedAtMs");
        fs::write(&file, serde_json::to_vec(&bare).unwrap()).unwrap();
        assert!(
            write_t3_import(&file, vec![session("b")], vec![link("p1", "AAAA")], true, 0).unwrap()
        );
        let store = AuthStore::open(file.clone()).unwrap();
        assert!(
            store
                .client_sessions(None)
                .iter()
                .all(|s| s.session_id != "b")
        );
        assert!(store.pairing_links().is_empty());
        drop(store);
        let mut late = link("p2", "BBBB");
        late.created_at_ms = u64::MAX / 2;
        assert!(write_t3_import(&file, vec![], vec![late], true, 0).unwrap());
        assert_eq!(AuthStore::open(file).unwrap().pairing_links().len(), 1);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn accepts_tokens_of_sessions_carried_over_from_t3() {
        let dir = temp_dir("auth-t3-carry");
        let key = [7u8; 32];
        conn_support::secret_store::write(&dir.join("secrets"), "server-signing-key", &key)
            .unwrap();
        let later = now_ms() + 60 * MINUTE_MS;
        write_t3_import(
            &dir.join("auth.json"),
            vec![
                t3_session("s-native", "one-time-token", later),
                t3_session("s-peer", SUBJECT_MCP_CLIENT, later),
            ],
            vec![T3PairingLink {
                id: "p1".into(),
                credential: "abcdefghjkmn".into(),
                scopes: vec!["orchestration:read".into()],
                subject: "one-time-token".into(),
                label: Some("laptop".into()),
                created_at_ms: now_ms(),
                expires_at_ms: later,
            }],
            false,
            now_ms(),
        )
        .unwrap();
        let store = AuthStore::open(dir.join("auth.json")).unwrap();
        let claims = |sid: &str, exp: u64| {
            serde_json::json!({"v": 1, "kind": "session", "sid": sid, "sub": "one-time-token",
                "scopes": ["orchestration:read"], "method": "bearer-access-token",
                "iat": now_ms(), "exp": exp})
        };
        let token = t3_token(&key, claims("s-native", later));
        let principal = store
            .authenticate_bearer(&token)
            .unwrap()
            .expect("T3 token accepted");
        assert_eq!(principal.session_id, "s-native");
        assert!(
            principal.has_scope("orchestration:operate"),
            "the row's scopes apply"
        );
        assert!(store.issue_ticket(&token, Some("rpc")).unwrap().is_some());
        assert!(store.authenticate_mcp_client(&token).unwrap().is_none());

        // Another key, an expired token, a DPoP-bound one, an unknown session: refused.
        assert!(
            store
                .authenticate_bearer(&t3_token(&[8u8; 32], claims("s-native", later)))
                .unwrap()
                .is_none()
        );
        assert!(
            store
                .authenticate_bearer(&t3_token(&key, claims("s-native", now_ms() - 1)))
                .unwrap()
                .is_none()
        );
        let mut bound = claims("s-native", later);
        bound["jkt"] = "thumb".into();
        assert!(
            store
                .authenticate_bearer(&t3_token(&key, bound))
                .unwrap()
                .is_none()
        );
        assert!(
            store
                .authenticate_bearer(&t3_token(&key, claims("s-other", later)))
                .unwrap()
                .is_none()
        );
        // A version T3 does not know, or a subject other than the session's: refused.
        let mut unknown = claims("s-native", later);
        unknown["v"] = 9.into();
        assert!(
            store
                .authenticate_bearer(&t3_token(&key, unknown))
                .unwrap()
                .is_none()
        );
        let mut other_sub = claims("s-native", later);
        other_sub["sub"] = SUBJECT_MCP_CLIENT.into();
        assert!(
            store
                .authenticate_mcp_client(&t3_token(&key, other_sub))
                .unwrap()
                .is_none()
        );
        // The map key is no token.
        assert!(
            store
                .authenticate_bearer("t3-signed-session:s-native")
                .unwrap()
                .is_none()
        );

        // A peer link's MCP session keeps its signed ceiling and mark.
        let mut peer = claims("s-peer", later);
        peer["sub"] = SUBJECT_MCP_CLIENT.into();
        peer["rtc"] = "full-access".into();
        peer["plk"] = 1.into();
        let peer = t3_token(&key, peer);
        let mcp = store
            .authenticate_mcp_client(&peer)
            .unwrap()
            .expect("peer token accepted on /mcp");
        assert_eq!(mcp.access, "full-access");
        assert!(mcp.peer_link);
        assert!(
            store.authenticate_bearer(&peer).unwrap().is_none(),
            "MCP sessions stay off native paths"
        );

        // The pairing code is spent as any code here, case-insensitively.
        assert_eq!(store.pairing_links().len(), 1);
        assert!(
            store
                .exchange("ABCDEFGHJKMN", None, ClientInfo::default())
                .is_ok()
        );

        // Its signed `exp` bounds it, so it cannot be extended.
        assert_eq!(
            store.extend_session("s-native", MAX_TTL_MS).unwrap(),
            Err(ExtendError::CarriedFromT3)
        );

        // Revoking ends the carried session.
        assert!(store.revoke_session(None, "s-native").unwrap().unwrap());
        assert!(store.authenticate_bearer(&token).unwrap().is_none());
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn legacy_import_failure_does_not_mark_imported() {
        use std::os::unix::fs::PermissionsExt;

        let dir = temp_dir("auth-legacy-retry");
        let auth_path = dir.join("auth.json");
        let later = now_ms() + 60 * MINUTE_MS;
        let token = "legacy-retry-token";
        let legacy = AuthFile {
            version: 1,
            sessions: vec![StoredSession {
                id: "s-retry".into(),
                token_hash: hex(&hash(token)),
                subject: SUBJECT_CLI_SESSION.into(),
                scopes: vec!["orchestration:read".into()],
                method: METHOD_BEARER.into(),
                client: ClientInfo::default(),
                issued_at_ms: now_ms(),
                expires_at_ms: later,
                last_connected_at_ms: None,
                runtime_mode_ceiling: None,
                peer_link: false,
                t3_signed: false,
            }],
            pairing_links: Vec::new(),
            spent_t3_pairing: Vec::new(),
            t3_carried_at_ms: None,
        };
        write_private(&auth_path, &serde_json::to_vec(&legacy).unwrap()).unwrap();

        // Make auth.json unreadable: open must fail and leave legacy_imports unmarked.
        fs::set_permissions(&auth_path, fs::Permissions::from_mode(0o000)).unwrap();
        let err = AuthStore::open(auth_path.clone()).expect_err("unreadable auth.json must fail");
        assert_eq!(err.kind(), io::ErrorKind::PermissionDenied);

        // Restore permissions and retry: legacy_imports("auth_json") must not have been written,
        // so the retry imports the session from auth.json.
        fs::set_permissions(&auth_path, fs::Permissions::from_mode(0o600)).unwrap();
        let store = AuthStore::open(auth_path).expect("retry after restoring permissions succeeds");
        let principal = store
            .authenticate_bearer(token)
            .unwrap()
            .expect("legacy session imported on retry");
        assert_eq!(principal.session_id, "s-retry");
        let _ = fs::remove_dir_all(&dir);
    }

    /// Finding 1: Two independent `AuthStore` instances racing a session revocation against a
    /// concurrent pairing/session write must serialize inside SQLite's write lock so the revoked
    /// session can never be resurrected by a stale snapshot.
    #[test]
    fn concurrent_cross_process_writes_do_not_resurrect_revoked_sessions() {
        let dir = temp_dir("auth-concurrent-writes");
        let file = dir.join("auth.json");
        let server = AuthStore::open(file.clone()).expect("open server auth store");
        let cli = AuthStore::open(file.clone()).expect("open cli auth store");

        let mut victims = Vec::new();
        for i in 0..20 {
            let issued = server
                .issue_session(SessionRequest {
                    scopes: vec!["orchestration:read".into()],
                    label: Some(format!("victim-{i}")),
                    subject: None,
                    ttl_ms: SESSION_TTL_MS,
                })
                .expect("issue victim session");
            victims.push(issued);
        }

        // Prime CLI's in-memory cache so it holds all 20 victim sessions before racing.
        for victim in &victims {
            assert!(
                cli.authenticate_bearer(&victim.token)
                    .expect("prime cli auth")
                    .is_some(),
                "cli should initially see victim session"
            );
        }

        let barrier = Arc::new(std::sync::Barrier::new(2));
        let server_revoker = Arc::clone(&server);
        let cli_writer = Arc::clone(&cli);
        let victim_ids: Vec<String> = victims
            .iter()
            .map(|v| v.principal.session_id.clone())
            .collect();
        let b1 = Arc::clone(&barrier);
        let b2 = Arc::clone(&barrier);

        let revoker_handle = std::thread::spawn(move || {
            b1.wait();
            for id in &victim_ids {
                let revoked = server_revoker
                    .revoke_session(None, id)
                    .expect("revoke session io")
                    .expect("revoke other session");
                assert!(revoked, "victim session {id} must be revoked");
            }
        });

        let writer_handle = std::thread::spawn(move || {
            b2.wait();
            let mut created_tokens = Vec::new();
            for i in 0..20 {
                cli_writer
                    .issue_pairing_code(Some(format!("cli-link-{i}")), PAIRING_CODE_TTL_MS)
                    .expect("cli issue pairing code");
                let created = cli_writer
                    .issue_session(SessionRequest {
                        scopes: vec!["orchestration:read".into()],
                        label: Some(format!("cli-session-{i}")),
                        subject: None,
                        ttl_ms: SESSION_TTL_MS,
                    })
                    .expect("cli issue session");
                created_tokens.push(created.token);
            }
            created_tokens
        });

        revoker_handle.join().expect("revoker thread");
        let created_tokens = writer_handle.join().expect("writer thread");

        let reopened = AuthStore::open(file).expect("reopen auth store");
        for victim in &victims {
            assert!(
                server
                    .authenticate_bearer(&victim.token)
                    .expect("server check")
                    .is_none(),
                "revoked session must stay revoked on server"
            );
            assert!(
                cli.authenticate_bearer(&victim.token)
                    .expect("cli check")
                    .is_none(),
                "revoked session must stay revoked on cli"
            );
            assert!(
                reopened
                    .authenticate_bearer(&victim.token)
                    .expect("reopened check")
                    .is_none(),
                "revoked session must stay revoked after reopen"
            );
        }
        for token in &created_tokens {
            assert!(
                reopened
                    .authenticate_bearer(token)
                    .expect("reopened check created")
                    .is_some(),
                "concurrently created cli session must survive"
            );
        }
        assert_eq!(
            reopened.pairing_links().len(),
            20,
            "all concurrently issued pairing links must survive"
        );
        let _ = fs::remove_dir_all(&dir);
    }

    /// Finding 2: `load_db_state()` reads all auth tables and `auth_meta.revision` inside ONE
    /// SQLite read transaction so a concurrent revocation/update can never pair stale session rows
    /// with a newer revision.
    #[test]
    fn load_db_state_reads_consistent_snapshot_and_revision() {
        let dir = temp_dir("auth-consistent-snapshot");
        let file = dir.join("auth.json");
        let store = AuthStore::open(file).expect("open auth store");
        let app = store.app.as_ref().expect("app handle").clone();

        // Seed revision = 1 with matching session `rev-1`.
        let seed_app = app.clone();
        let later = ms_to_i64(now_ms() + 60 * MINUTE_MS);
        let issued = ms_to_i64(now_ms());
        run_async(async move {
            seed_app
                .scope(async || -> laravel::Result<()> {
                    laravel::db::transaction(async |tx| {
                        let hash_hex = hex(&hash("token-1"));
                        laravel::db::query!(
                            tx,
                            "INSERT INTO auth_sessions (
                                session_id, token_hash, subject, scopes_json, method,
                                client_device_type, issued_at_ms, expires_at_ms, peer_link, t3_signed
                            ) VALUES (
                                'rev-1', {hash_hex}, 'cli-issued-session', '[]', 'bearer-access-token',
                                'bot', {issued}, {later}, 0, 0
                            )"
                        )
                        .statement()
                        .await?;
                        laravel::db::query!(
                            tx,
                            "INSERT INTO auth_meta (key, int_value) VALUES ('revision', 1)
                             ON CONFLICT(key) DO UPDATE SET int_value = 1"
                        )
                        .statement()
                        .await?;
                        Ok(())
                    })
                    .await
                })
                .await
        })
        .expect("seed rev-1");

        let done = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let done_writer = Arc::clone(&done);
        let writer_app = app.clone();
        let writer = std::thread::spawn(move || {
            for rev in 2i64..=60 {
                let sid = format!("rev-{rev}");
                let tok = hex(&hash(&format!("token-{rev}")));
                let step_app = writer_app.clone();
                run_async(async move {
                    step_app
                        .scope(async || -> laravel::Result<()> {
                            laravel::db::transaction(async |tx| {
                                laravel::db::query!(tx, "DELETE FROM auth_sessions")
                                    .statement()
                                    .await?;
                                laravel::db::query!(
                                    tx,
                                    "INSERT INTO auth_sessions (
                                        session_id, token_hash, subject, scopes_json, method,
                                        client_device_type, issued_at_ms, expires_at_ms, peer_link, t3_signed
                                    ) VALUES (
                                        {sid}, {tok}, 'cli-issued-session', '[]', 'bearer-access-token',
                                        'bot', {issued}, {later}, 0, 0
                                    )"
                                )
                                .statement()
                                .await?;
                                laravel::db::query!(
                                    tx,
                                    "UPDATE auth_meta SET int_value = {rev} WHERE key = 'revision'"
                                )
                                .statement()
                                .await?;
                                Ok(())
                            })
                            .await
                        })
                        .await
                })
                .expect("atomic revision update");
            }
            done_writer.store(true, std::sync::atomic::Ordering::Release);
        });

        let mut reads = 0usize;
        while !done.load(std::sync::atomic::Ordering::Acquire) || reads < 10 {
            let loaded = load_db_state(&app).expect("atomic load_db_state");
            assert_eq!(
                loaded.file.sessions.len(),
                1,
                "snapshot must contain exactly 1 session row at rev {}",
                loaded.revision
            );
            assert_eq!(
                loaded.file.sessions[0].id,
                format!("rev-{}", loaded.revision),
                "session row must match auth_meta.revision from the same SQLite snapshot"
            );
            reads += 1;
        }
        writer.join().expect("writer thread");
        let _ = fs::remove_dir_all(&dir);
    }

    /// Finding 3: Revoking a T3-carried session (or dropping all T3 sessions in `--inert`) while
    /// `t3-carry.pending` lists `auth.json` must NEVER be undone when `finish_carry()` removes
    /// `t3-carry.pending` and `AuthStore` reopens; `legacy_imports("auth_json")` must be cleanly
    /// finalized.
    #[test]
    fn revoked_carried_sessions_stay_revoked_after_finish_carry() {
        let dir = temp_dir("auth-carry-revoke-persist");
        let key = [9u8; 32];
        conn_support::secret_store::write(&dir.join("secrets"), "server-signing-key", &key)
            .expect("write signing key");
        let later = now_ms() + 60 * MINUTE_MS;
        let auth_path = dir.join("auth.json");
        let pending_path = dir.join("t3-carry.pending");

        write_t3_import(
            &auth_path,
            vec![
                t3_session("s-keep", "one-time-token", later),
                t3_session("s-revoked", "one-time-token", later),
            ],
            Vec::new(),
            false,
            now_ms(),
        )
        .expect("write carried auth.json");
        fs::write(&pending_path, "auth.json\n").expect("write t3-carry.pending");

        let claims = |sid: &str| {
            serde_json::json!({
                "v": 1, "kind": "session", "sid": sid, "sub": "one-time-token",
                "scopes": ["orchestration:read"], "method": "bearer-access-token",
                "iat": now_ms(), "exp": later
            })
        };
        let keep_tok = t3_token(&key, claims("s-keep"));
        let revoked_tok = t3_token(&key, claims("s-revoked"));

        let store = AuthStore::open(auth_path.clone()).expect("open during pending carry");
        assert!(
            store
                .authenticate_bearer(&keep_tok)
                .expect("auth keep")
                .is_some(),
            "s-keep should authenticate after initial carry"
        );
        assert!(
            store
                .authenticate_bearer(&revoked_tok)
                .expect("auth revoked")
                .is_some(),
            "s-revoked should authenticate before revoke"
        );

        // Revoke s-revoked in SQLite while t3-carry.pending still lists auth.json.
        assert!(
            store
                .revoke_session(None, "s-revoked")
                .expect("revoke io")
                .expect("revoke ok"),
            "s-revoked must be revoked"
        );
        drop(store);

        // Reopen while t3-carry.pending still exists (e.g., CLI open): s-revoked must stay gone.
        let mid = AuthStore::open(auth_path.clone()).expect("reopen while pending");
        assert!(
            mid.authenticate_bearer(&revoked_tok)
                .expect("mid check revoked")
                .is_none(),
            "s-revoked must not resurrect while carry is still pending"
        );
        assert!(
            mid.authenticate_bearer(&keep_tok)
                .expect("mid check keep")
                .is_some(),
            "s-keep must remain valid"
        );
        drop(mid);

        // Simulate finish_carry() removing t3-carry.pending while auth.json remains on disk.
        fs::remove_file(&pending_path).expect("remove t3-carry.pending");
        assert!(
            auth_path.exists(),
            "auth.json is still present before finalization"
        );

        // Reopen after finish_carry(): s-revoked must stay revoked, legacy_imports finalized,
        // and auth.json cleanly retired from disk.
        let after = AuthStore::open(auth_path.clone()).expect("reopen after finish_carry");
        assert!(
            !auth_path.exists(),
            "auth.json must be retired on disk after verified complete import"
        );
        assert!(
            after
                .authenticate_bearer(&revoked_tok)
                .expect("after check revoked")
                .is_none(),
            "s-revoked must stay revoked after finish_carry removes t3-carry.pending"
        );
        assert!(
            after
                .authenticate_bearer(&keep_tok)
                .expect("after check keep")
                .is_some(),
            "s-keep must remain valid after finish_carry"
        );
        let app = after.app.as_ref().expect("app handle").clone();
        let finalized = run_async(async move {
            app.scope(async || -> laravel::Result<bool> {
                let source = LEGACY_IMPORT_SOURCE;
                let row = laravel::db::query!(
                    "SELECT source FROM legacy_imports WHERE source = {source}"
                )
                .select()
                .await?
                .into_iter()
                .next();
                Ok(row.is_some())
            })
            .await
        })
        .expect("query legacy_imports");
        assert!(
            finalized,
            "legacy_imports('auth_json') must be finalized after carry finishes"
        );
        drop(after);
        let _ = fs::remove_dir_all(&dir);

        // Also verify `--inert` (`drop_t3_sessions`) stays dropped across finish_carry().
        let inert_dir = temp_dir("auth-carry-inert-drop");
        conn_support::secret_store::write(&inert_dir.join("secrets"), "server-signing-key", &key)
            .expect("write inert signing key");
        let inert_auth = inert_dir.join("auth.json");
        let inert_pending = inert_dir.join("t3-carry.pending");
        write_t3_import(
            &inert_auth,
            vec![t3_session("s-keep", "one-time-token", later)],
            Vec::new(),
            false,
            now_ms(),
        )
        .expect("write inert carried auth.json");
        fs::write(&inert_pending, "auth.json\n").expect("write inert pending");

        let inert_store = AuthStore::open(inert_auth.clone()).expect("open inert store");
        assert_eq!(
            inert_store.drop_t3_sessions().expect("drop t3 sessions"),
            1,
            "inert should drop the carried T3 session"
        );
        fs::remove_file(&inert_pending).expect("finish inert carry");
        inert_store
            .finalize_legacy_import()
            .expect("finalize inert legacy import");
        drop(inert_store);

        let reopened_inert = AuthStore::open(inert_auth).expect("reopen inert store");
        assert!(
            reopened_inert
                .authenticate_bearer(&keep_tok)
                .expect("inert auth check")
                .is_none(),
            "inert-dropped T3 session must never resurrect after finish_carry"
        );
        let _ = fs::remove_dir_all(&inert_dir);
    }

    /// Finding 5: Authorization paths must fail closed with `AuthError::StoreUnavailable` when
    /// SQLite revision check or reload fails, rather than returning a stale cached session.
    #[test]
    fn auth_refresh_failure_fails_closed_instead_of_returning_stale_cache() {
        let dir = temp_dir("auth-fail-closed");
        let file = dir.join("auth.json");
        let store = AuthStore::open(file).expect("open auth store");

        let native = store
            .issue_session(SessionRequest {
                scopes: vec!["orchestration:read".into()],
                label: Some("cached-native".into()),
                subject: None,
                ttl_ms: SESSION_TTL_MS,
            })
            .expect("issue native session");
        let mcp = store
            .issue_mcp_client_session(
                "cached-mcp",
                "auto",
                false,
                ClientInfo::default(),
                MCP_CLIENT_SESSION_TTL_MS,
            )
            .expect("issue mcp session");
        let (ticket, _) = store
            .issue_ticket(&native.token, Some("rpc"))
            .expect("issue ticket ok")
            .expect("ticket minted");

        // Confirm sessions are cached and authenticate cleanly before DB failure.
        assert!(
            store
                .authenticate_bearer(&native.token)
                .expect("native ok")
                .is_some(),
            "native token should be cached"
        );
        assert!(
            store
                .authenticate_ticket(&ticket, "rpc")
                .expect("ticket ok")
                .is_some(),
            "ticket should authenticate before DB failure"
        );
        assert!(
            store
                .authenticate_mcp_client(&mcp.token)
                .expect("mcp ok")
                .is_some(),
            "mcp token should be cached"
        );

        // Break `auth_meta` so revision checks fail.
        let app = store.app.as_ref().expect("app handle").clone();
        run_async(async move {
            app.scope(async || {
                laravel::db::query!("DROP TABLE auth_meta")
                    .statement()
                    .await
            })
            .await
        })
        .expect("drop auth_meta");

        assert!(
            matches!(
                store.authenticate_bearer(&native.token),
                Err(AuthError::StoreUnavailable(_))
            ),
            "authenticate_bearer must fail closed on DB refresh error"
        );
        assert!(
            matches!(
                store.authenticate_ticket(&ticket, "rpc"),
                Err(AuthError::StoreUnavailable(_))
            ),
            "authenticate_ticket must fail closed on DB refresh error"
        );
        assert!(
            matches!(
                store.authenticate_mcp_client(&mcp.token),
                Err(AuthError::StoreUnavailable(_))
            ),
            "authenticate_mcp_client must fail closed on DB refresh error"
        );
        assert!(
            matches!(
                store.issue_ticket(&native.token, Some("rpc")),
                Err(AuthError::StoreUnavailable(_))
            ),
            "issue_ticket must fail closed on DB refresh error"
        );
        assert!(
            matches!(
                store.session_active(&native.principal.session_id),
                Err(AuthError::StoreUnavailable(_))
            ),
            "session_active must fail closed on DB refresh error"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    /// Finding 6: Invalid UTF-8 or unreadable `t3-carry.pending` must return an `io::Error`
    /// (only `NotFound` returns `Ok(false)`) and must not prematurely mark `legacy_imports`.
    #[test]
    fn t3_carry_pending_invalid_utf8_and_unreadable_fail_without_marking_imported() {
        let dir = temp_dir("auth-pending-io-errors");
        let auth_path = dir.join("auth.json");
        let pending_path = dir.join("t3-carry.pending");
        let token = "pending-err-token";
        let legacy = AuthFile {
            version: 1,
            sessions: vec![StoredSession {
                id: "s-pending-err".into(),
                token_hash: hex(&hash(token)),
                subject: SUBJECT_CLI_SESSION.into(),
                scopes: vec!["orchestration:read".into()],
                method: METHOD_BEARER.into(),
                client: ClientInfo::default(),
                issued_at_ms: now_ms(),
                expires_at_ms: now_ms() + 60 * MINUTE_MS,
                last_connected_at_ms: None,
                runtime_mode_ceiling: None,
                peer_link: false,
                t3_signed: false,
            }],
            pairing_links: Vec::new(),
            spent_t3_pairing: Vec::new(),
            t3_carried_at_ms: None,
        };
        write_private(
            &auth_path,
            &serde_json::to_vec(&legacy).expect("serialize legacy"),
        )
        .expect("write auth.json");

        // Invalid UTF-8 in `t3-carry.pending` -> Err(InvalidData), open fails, marker unmarked.
        fs::write(&pending_path, [0xff, 0xfe, 0x80]).expect("write invalid utf8 pending");
        let utf8_err = t3_carry_pending_lists_auth(&dir)
            .expect_err("invalid UTF-8 in t3-carry.pending must error");
        assert_eq!(
            utf8_err.kind(),
            io::ErrorKind::InvalidData,
            "invalid UTF-8 should yield InvalidData"
        );
        let open_err = AuthStore::open(auth_path.clone())
            .expect_err("AuthStore::open must fail on invalid UTF-8 t3-carry.pending");
        assert_eq!(
            open_err.kind(),
            io::ErrorKind::InvalidData,
            "open should propagate InvalidData"
        );

        // Unreadable `t3-carry.pending` -> Err(PermissionDenied), open fails, marker unmarked.
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::write(&pending_path, "auth.json\n").expect("write valid pending");
            fs::set_permissions(&pending_path, fs::Permissions::from_mode(0o000))
                .expect("chmod 000");
            let perm_err = t3_carry_pending_lists_auth(&dir)
                .expect_err("unreadable t3-carry.pending must error");
            assert_eq!(
                perm_err.kind(),
                io::ErrorKind::PermissionDenied,
                "unreadable t3-carry.pending should yield PermissionDenied"
            );
            let open_perm_err = AuthStore::open(auth_path.clone())
                .expect_err("AuthStore::open must fail on unreadable t3-carry.pending");
            assert_eq!(
                open_perm_err.kind(),
                io::ErrorKind::PermissionDenied,
                "open should propagate PermissionDenied"
            );
            fs::set_permissions(&pending_path, fs::Permissions::from_mode(0o600))
                .expect("restore permissions");
        }

        // Removing `t3-carry.pending` allows import to succeed because legacy_imports was unmarked.
        fs::remove_file(&pending_path).expect("remove pending");
        let store = AuthStore::open(auth_path).expect("open succeeds after fixing pending file");
        let principal = store
            .authenticate_bearer(token)
            .expect("auth check ok")
            .expect("legacy session imported once pending error resolved");
        assert_eq!(
            principal.session_id, "s-pending-err",
            "expected legacy session id"
        );
        let _ = fs::remove_dir_all(&dir);
    }

    /// Finding 7: Expired WS tickets are actively forgotten from `laravel::cache`'s `MemoryStore`
    /// via `AuthStore`'s bounded ticket ring so memory cannot grow without bound.
    #[test]
    fn expired_ws_tickets_are_pruned_from_laravel_cache() {
        let dir = temp_dir("auth-ws-ticket-prune");
        let file = dir.join("auth.json");
        let store = AuthStore::open(file).expect("open auth store");
        let session = store
            .issue_session(SessionRequest {
                scopes: vec!["orchestration:read".into()],
                label: Some("ws-client".into()),
                subject: None,
                ttl_ms: SESSION_TTL_MS,
            })
            .expect("issue session");

        let mut old_keys = Vec::new();
        for _ in 0..MAX_TRACKED_TICKETS_PER_SESSION {
            let (ticket, _) = store
                .issue_ticket_with_ttl(&session.token, Some("rpc"), TICKET_TTL_MS)
                .expect("issue ticket ok")
                .expect("ticket minted");
            old_keys.push(ticket_cache_key(&hash(&ticket)));
        }
        assert_eq!(
            store.tracked_ticket_count(),
            MAX_TRACKED_TICKETS_PER_SESSION,
            "all live tickets up to the per-session cap should be tracked"
        );

        // Advance test wall clock past `TICKET_TTL_MS` while `MemoryStore`'s own wall clock has
        // NOT expired the entries yet, then issue one fresh ticket to trigger active pruning.
        jump_wall(TICKET_TTL_MS + 1);
        let (fresh_ticket, _) = store
            .issue_ticket_with_ttl(&session.token, Some("rpc"), TICKET_TTL_MS)
            .expect("issue fresh ticket ok")
            .expect("fresh ticket minted");
        assert_eq!(
            store.tracked_ticket_count(),
            1,
            "expired tickets must be pruned from the bounded ring on issue"
        );

        // Verify every expired key was actively removed from `laravel::cache` (`cache::forget`),
        // not merely filtered out on read.
        let app = store.app.as_ref().expect("app handle").clone();
        let fresh_key = ticket_cache_key(&hash(&fresh_ticket));
        let (remaining_old, fresh_present) = run_async(async move {
            app.scope(async || -> laravel::Result<(usize, bool)> {
                let mut count = 0usize;
                for key in &old_keys {
                    if laravel::cache::get::<Ticket>(key).await?.is_some() {
                        count += 1;
                    }
                }
                let fresh = laravel::cache::get::<Ticket>(&fresh_key).await?.is_some();
                Ok((count, fresh))
            })
            .await
        })
        .expect("inspect laravel cache");
        assert_eq!(
            remaining_old, 0,
            "all expired WS ticket keys must be actively forgotten from MemoryStore"
        );
        assert!(fresh_present, "newly issued WS ticket must remain cached");

        // Also verify real short-TTL expiry + ring cap eviction keeps tracked count bounded.
        for _ in 0..20 {
            let _ = store
                .issue_ticket_with_ttl(&session.token, Some("rpc"), 15)
                .expect("short ttl ticket ok")
                .expect("short ttl ticket minted");
        }
        std::thread::sleep(Duration::from_millis(30));
        let _ = store
            .issue_ticket_with_ttl(&session.token, Some("rpc"), TICKET_TTL_MS)
            .expect("post-sleep ticket ok")
            .expect("post-sleep ticket minted");
        assert_eq!(
            store.tracked_ticket_count(),
            2,
            "all 20 short-TTL tickets must be pruned after real time expiry"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn cli_open_before_first_daemon_boot_leaves_t3_import_eligible() {
        let dir = std::env::temp_dir().join(format!(
            "conn-auth-t3-cli-first-{}-{}",
            std::process::id(),
            conn_support::uuid_v4()
        ));
        fs::create_dir_all(&dir).expect("create temp dir");

        // Simulate an unstarted T3 state dir: statev2.sqlite exists, engine.sqlite does NOT.
        fs::write(dir.join("statev2.sqlite"), b"stub").expect("write statev2.sqlite");

        // CLI opens AuthStore (e.g. `auth session list` / `auth session issue`) before daemon boot.
        let cli_store = AuthStore::open(dir.join("auth.json")).expect("cli open");
        let pre_boot_session = cli_store
            .issue_session(SessionRequest {
                scopes: vec!["orchestration:read".into()],
                label: Some("pre-boot-cli".into()),
                subject: None,
                ttl_ms: SESSION_TTL_MS,
            })
            .expect("issue pre-boot session");
        drop(cli_store);

        // Now simulate daemon carry_t3_state writing auth.json + t3-carry.pending, then creating
        // engine.sqlite, opening AuthStore, removing t3-carry.pending, and calling finalize.
        let t3_token = "t3-carried-token-00000000000000000000000000000000000000000000000";
        let now = now_ms();
        let auth_file = AuthFile {
            version: 1,
            pairing_links: Vec::new(),
            sessions: vec![StoredSession {
                id: "s-t3-carried".into(),
                token_hash: hex(&hash(t3_token)),
                subject: "owner".into(),
                scopes: vec!["orchestration:read".into()],
                method: "pairing".into(),
                client: ClientInfo {
                    label: Some("carried-client".into()),
                    ..Default::default()
                },
                issued_at_ms: now,
                expires_at_ms: now + SESSION_TTL_MS,
                last_connected_at_ms: None,
                runtime_mode_ceiling: None,
                peer_link: false,
                t3_signed: true,
            }],
            spent_t3_pairing: Vec::new(),
            t3_carried_at_ms: Some(now),
        };
        let auth_path = dir.join("auth.json");
        let pending_path = dir.join("t3-carry.pending");
        fs::write(&pending_path, "auth.json\n").expect("write t3-carry.pending");
        fs::write(
            &auth_path,
            serde_json::to_vec(&auth_file).expect("serialize auth.json"),
        )
        .expect("write auth.json");
        fs::write(dir.join("engine.sqlite"), b"stub").expect("write engine.sqlite");

        let daemon_store = AuthStore::open(auth_path.clone()).expect("daemon open");
        assert!(
            daemon_store
                .authenticate_bearer(&pre_boot_session.token)
                .expect("check pre-boot")
                .is_some(),
            "pre-boot Conn session must be preserved"
        );
        assert!(
            daemon_store
                .client_sessions(None)
                .iter()
                .any(|s| s.session_id == "s-t3-carried"),
            "T3 carried session must be imported even after CLI opened AuthStore first"
        );
        assert!(
            auth_path.exists(),
            "auth.json must stay while t3-carry.pending is present"
        );

        fs::remove_file(&pending_path).expect("remove pending");
        daemon_store
            .finalize_legacy_import()
            .expect("finalize legacy import");
        assert!(
            !auth_path.exists(),
            "auth.json must be retired after finalize_legacy_import"
        );

        drop(daemon_store);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn changed_carry_digest_does_not_resurrect_revoked_native_credentials() {
        let dir = std::env::temp_dir().join(format!(
            "conn-auth-native-no-resurrect-{}-{}",
            std::process::id(),
            conn_support::uuid_v4()
        ));
        fs::create_dir_all(&dir).expect("create temp dir");
        let auth_path = dir.join("auth.json");
        let pending_path = dir.join("t3-carry.pending");
        let now = now_ms();

        let native_tok = "native-token-000000000000000000000000000000000000000000000000000";
        let native_code = "native-pair-code-1234";
        let t3_tok = "t3-token-0000000000000000000000000000000000000000000000000000000";

        let mut auth_file = AuthFile {
            version: 1,
            pairing_links: vec![StoredPairing {
                id: "p-native".into(),
                code_hash: hex(&hash(native_code)),
                scopes: vec!["orchestration:read".into()],
                subject: "owner".into(),
                label: Some("native-link".into()),
                created_at_ms: now,
                expires_at_ms: now + SESSION_TTL_MS,
                t3: false,
                session_ttl_ms: None,
            }],
            sessions: vec![
                StoredSession {
                    id: "s-native".into(),
                    token_hash: hex(&hash(native_tok)),
                    subject: "owner".into(),
                    scopes: vec!["orchestration:read".into()],
                    method: "pairing".into(),
                    client: ClientInfo {
                        label: Some("native-client".into()),
                        ..Default::default()
                    },
                    issued_at_ms: now,
                    expires_at_ms: now + SESSION_TTL_MS,
                    last_connected_at_ms: None,
                    runtime_mode_ceiling: None,
                    peer_link: false,
                    t3_signed: false,
                },
                StoredSession {
                    id: "s-t3".into(),
                    token_hash: hex(&hash(t3_tok)),
                    subject: "owner".into(),
                    scopes: vec!["orchestration:read".into()],
                    method: "pairing".into(),
                    client: ClientInfo {
                        label: Some("t3-client".into()),
                        ..Default::default()
                    },
                    issued_at_ms: now,
                    expires_at_ms: now + SESSION_TTL_MS,
                    last_connected_at_ms: None,
                    runtime_mode_ceiling: None,
                    peer_link: false,
                    t3_signed: true,
                },
            ],
            spent_t3_pairing: Vec::new(),
            t3_carried_at_ms: Some(now),
        };
        fs::write(&pending_path, "auth.json\n").expect("write pending");
        fs::write(&auth_path, serde_json::to_vec(&auth_file).unwrap()).expect("write auth.json");

        let first = AuthStore::open(auth_path.clone()).expect("first open");
        assert!(
            first
                .revoke_session(None, "s-native")
                .expect("revoke native ok")
                .expect("not current")
        );
        assert!(
            first
                .revoke_pairing_link("p-native")
                .expect("revoke native link")
        );
        drop(first);

        // Change carry digest by updating t3_carried_at_ms in auth.json while still pending.
        auth_file.t3_carried_at_ms = Some(now + 1000);
        fs::write(&auth_path, serde_json::to_vec(&auth_file).unwrap()).expect("rewrite auth.json");

        let second = AuthStore::open(auth_path).expect("second open");
        assert!(
            second
                .authenticate_bearer(native_tok)
                .expect("check native tok")
                .is_none(),
            "revoked Conn-native session must NOT be resurrected on changed carry digest"
        );
        assert!(
            second.pairing_link("p-native").is_none(),
            "revoked/spent Conn-native pairing link must NOT be resurrected on changed carry digest"
        );
        assert!(
            second
                .client_sessions(None)
                .iter()
                .any(|s| s.session_id == "s-t3"),
            "T3-origin session must still be reconciled"
        );

        drop(second);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn per_session_ws_ticket_cap_prevents_cross_session_eviction() {
        let dir = std::env::temp_dir().join(format!(
            "conn-auth-ticket-cap-{}-{}",
            std::process::id(),
            conn_support::uuid_v4()
        ));
        fs::create_dir_all(&dir).expect("create temp dir");
        let store = AuthStore::open(dir.join("auth.json")).expect("open store");

        let victim = store
            .issue_session(SessionRequest {
                scopes: vec!["orchestration:read".into()],
                label: Some("victim".into()),
                subject: None,
                ttl_ms: SESSION_TTL_MS,
            })
            .expect("victim session");
        let spammer = store
            .issue_session(SessionRequest {
                scopes: vec!["orchestration:read".into()],
                label: Some("spammer".into()),
                subject: None,
                ttl_ms: SESSION_TTL_MS,
            })
            .expect("spammer session");

        let (victim_ticket, _) = store
            .issue_ticket(&victim.token, Some("rpc"))
            .expect("victim ticket ok")
            .expect("victim ticket");

        // Spammer mints far more than MAX_TRACKED_TICKETS_PER_SESSION tickets.
        let mut spammer_tickets = Vec::new();
        for _ in 0..(MAX_TRACKED_TICKETS_PER_SESSION + 20) {
            let (t, _) = store
                .issue_ticket(&spammer.token, Some("rpc"))
                .expect("spammer ticket ok")
                .expect("spammer ticket");
            spammer_tickets.push(t);
        }

        // Victim's unexpired ticket must STILL authenticate!
        assert!(
            store
                .authenticate_ticket(&victim_ticket, "rpc")
                .expect("victim auth ok")
                .is_some(),
            "spammer minting tickets must never evict another session's unexpired ticket"
        );
        // Spammer's oldest ticket was evicted, newest still works.
        assert!(
            store
                .authenticate_ticket(&spammer_tickets[0], "rpc")
                .expect("spammer oldest ok")
                .is_none(),
            "spammer's oldest ticket should be evicted once per-session cap is exceeded"
        );
        assert!(
            store
                .authenticate_ticket(spammer_tickets.last().unwrap(), "rpc")
                .expect("spammer newest ok")
                .is_some(),
            "spammer's newest ticket must remain valid"
        );
        assert_eq!(
            store.tracked_ticket_count(),
            MAX_TRACKED_TICKETS_PER_SESSION + 1
        );

        drop(store);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn final_carry_digest_change_reconciles_upstream_revoked_t3_session_when_mark_imported() {
        let dir = std::env::temp_dir().join(format!(
            "conn-auth-final-reconcile-{}-{}",
            std::process::id(),
            conn_support::uuid_v4()
        ));
        fs::create_dir_all(&dir).expect("create temp dir");
        let auth_path = dir.join("auth.json");
        let pending_path = dir.join("t3-carry.pending");
        let now = now_ms();

        let native_tok = "native-final-0000000000000000000000000000000000000000000000000000";
        let gen_a = AuthFile {
            version: 1,
            pairing_links: vec![StoredPairing {
                id: "p-t3-revoked".into(),
                code_hash: hex(&hash("t3-pair-code-revoked")),
                scopes: vec!["orchestration:read".into()],
                subject: "owner".into(),
                label: Some("t3-link".into()),
                created_at_ms: now,
                expires_at_ms: now + SESSION_TTL_MS,
                t3: true,
                session_ttl_ms: None,
            }],
            sessions: vec![
                StoredSession {
                    id: "s-native".into(),
                    token_hash: hex(&hash(native_tok)),
                    subject: "owner".into(),
                    scopes: vec!["orchestration:read".into()],
                    method: "pairing".into(),
                    client: ClientInfo {
                        label: Some("native-client".into()),
                        ..Default::default()
                    },
                    issued_at_ms: now,
                    expires_at_ms: now + SESSION_TTL_MS,
                    last_connected_at_ms: None,
                    runtime_mode_ceiling: None,
                    peer_link: false,
                    t3_signed: false,
                },
                StoredSession {
                    id: "s-revoked-upstream".into(),
                    token_hash: hex(&t3_session_key("s-revoked-upstream")),
                    subject: "owner".into(),
                    scopes: vec!["orchestration:read".into()],
                    method: "pairing".into(),
                    client: ClientInfo {
                        label: Some("revoked-t3".into()),
                        ..Default::default()
                    },
                    issued_at_ms: now,
                    expires_at_ms: now + SESSION_TTL_MS,
                    last_connected_at_ms: None,
                    runtime_mode_ceiling: None,
                    peer_link: false,
                    t3_signed: true,
                },
                StoredSession {
                    id: "s-kept-t3".into(),
                    token_hash: hex(&t3_session_key("s-kept-t3")),
                    subject: "owner".into(),
                    scopes: vec!["orchestration:read".into()],
                    method: "pairing".into(),
                    client: ClientInfo {
                        label: Some("kept-t3".into()),
                        ..Default::default()
                    },
                    issued_at_ms: now,
                    expires_at_ms: now + SESSION_TTL_MS,
                    last_connected_at_ms: None,
                    runtime_mode_ceiling: None,
                    peer_link: false,
                    t3_signed: true,
                },
            ],
            spent_t3_pairing: Vec::new(),
            t3_carried_at_ms: Some(now),
        };
        fs::write(&pending_path, "auth.json\n").expect("write pending");
        fs::write(&auth_path, serde_json::to_vec(&gen_a).unwrap()).expect("write gen A");

        let store = AuthStore::open(auth_path.clone()).expect("open gen A");
        assert!(
            store
                .client_sessions(None)
                .iter()
                .any(|s| s.session_id == "s-revoked-upstream"),
            "gen A imports T3 session"
        );
        // Revoke the Conn-native session locally and issue a fresh Conn-native session in SQLite.
        assert!(
            store
                .revoke_session(None, "s-native")
                .expect("revoke native")
                .expect("not current")
        );
        let local = store
            .issue_session(SessionRequest {
                scopes: vec!["orchestration:read".into()],
                label: Some("fresh-local".into()),
                subject: None,
                ttl_ms: SESSION_TTL_MS,
            })
            .expect("issue fresh local");

        // Upstream T3 revokes `s-revoked-upstream` and `p-t3-revoked`, writes gen B, and clears
        // `t3-carry.pending` so finalization runs with `mark_imported == true`.
        let gen_b = AuthFile {
            version: 1,
            pairing_links: Vec::new(),
            sessions: vec![gen_a.sessions[0].clone(), gen_a.sessions[2].clone()],
            spent_t3_pairing: Vec::new(),
            t3_carried_at_ms: Some(now + 2_000),
        };
        fs::write(&auth_path, serde_json::to_vec(&gen_b).unwrap()).expect("write gen B");
        fs::remove_file(&pending_path).expect("clear pending");

        store
            .finalize_legacy_import()
            .expect("finalize legacy import with digest change");

        let sessions = store.client_sessions(None);
        assert!(
            !sessions
                .iter()
                .any(|s| s.session_id == "s-revoked-upstream"),
            "T3 session revoked upstream must be deleted even when mark_imported == true"
        );
        assert!(
            store.pairing_link("p-t3-revoked").is_none(),
            "T3 pairing link removed upstream must be deleted even when mark_imported == true"
        );
        assert!(
            sessions.iter().any(|s| s.session_id == "s-kept-t3"),
            "remaining T3 session must stay valid"
        );
        assert!(
            !sessions.iter().any(|s| s.session_id == "s-native"),
            "locally revoked Conn-native session must stay revoked"
        );
        assert!(
            store
                .authenticate_bearer(&local.token)
                .expect("local auth")
                .is_some(),
            "Conn-native session issued in SQLite must stay intact"
        );
        assert!(
            !auth_path.exists(),
            "auth.json must be retired after finalization"
        );

        drop(store);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn ensure_imported_holds_auth_lock_across_read_and_apply() {
        let dir = std::env::temp_dir().join(format!(
            "conn-auth-lock-order-{}-{}",
            std::process::id(),
            conn_support::uuid_v4()
        ));
        fs::create_dir_all(&dir).expect("create temp dir");
        let auth_path = dir.join("auth.json");
        let pending_path = dir.join("t3-carry.pending");
        let now = now_ms();

        let mk_file = |ids: &[&str], carried: u64| AuthFile {
            version: 1,
            pairing_links: Vec::new(),
            sessions: ids
                .iter()
                .map(|id| StoredSession {
                    id: (*id).to_owned(),
                    token_hash: hex(&t3_session_key(id)),
                    subject: "owner".into(),
                    scopes: vec!["orchestration:read".into()],
                    method: "pairing".into(),
                    client: ClientInfo::default(),
                    issued_at_ms: now,
                    expires_at_ms: now + SESSION_TTL_MS,
                    last_connected_at_ms: None,
                    runtime_mode_ceiling: None,
                    peer_link: false,
                    t3_signed: true,
                })
                .collect(),
            spent_t3_pairing: Vec::new(),
            t3_carried_at_ms: Some(carried),
        };

        fs::write(&pending_path, "auth.json\n").expect("write pending");
        fs::write(
            &auth_path,
            serde_json::to_vec(&mk_file(&["s-a"], now)).unwrap(),
        )
        .expect("write gen A");

        // Hold auth.lock while updating auth.json to gen B; a concurrent AuthStore::open must
        // block on auth.lock until gen B is in place and never observe stale gen A.
        let lock = lock_file(&auth_path).expect("acquire auth.lock");
        let auth_path_bg = auth_path.clone();
        let opener = std::thread::spawn(move || AuthStore::open(auth_path_bg));
        std::thread::sleep(Duration::from_millis(50));
        assert!(
            !opener.is_finished(),
            "ensure_imported must wait on auth.lock before reading auth.json"
        );
        fs::write(
            &auth_path,
            serde_json::to_vec(&mk_file(&["s-b"], now + 1_000)).unwrap(),
        )
        .expect("write gen B under lock");
        fs::remove_file(&pending_path).expect("clear pending under lock");
        drop(lock);

        let store = opener
            .join()
            .expect("opener thread")
            .expect("open succeeded");
        let ids: Vec<String> = store
            .client_sessions(None)
            .into_iter()
            .map(|s| s.session_id)
            .collect();
        assert_eq!(ids, vec!["s-b".to_owned()]);

        drop(store);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn saturated_ws_ticket_ring_evicts_own_oldest_or_declines_without_evicting_others() {
        let dir = std::env::temp_dir().join(format!(
            "conn-auth-ticket-saturation-{}-{}",
            std::process::id(),
            conn_support::uuid_v4()
        ));
        fs::create_dir_all(&dir).expect("create temp dir");
        let store = AuthStore::open(dir.join("auth.json")).expect("open store");

        let sessions_needed = MAX_TRACKED_TICKET_KEYS / MAX_TRACKED_TICKETS_PER_SESSION;
        assert_eq!(
            sessions_needed * MAX_TRACKED_TICKETS_PER_SESSION,
            MAX_TRACKED_TICKET_KEYS
        );

        let mut tokens = Vec::with_capacity(sessions_needed);
        let mut first_tickets = Vec::with_capacity(sessions_needed);
        for i in 0..sessions_needed {
            let issued = store
                .issue_session(SessionRequest {
                    scopes: vec!["orchestration:read".into()],
                    label: Some(format!("client-{i}")),
                    subject: None,
                    ttl_ms: SESSION_TTL_MS,
                })
                .expect("issue session");
            let mut oldest = None;
            for _ in 0..MAX_TRACKED_TICKETS_PER_SESSION {
                let (ticket, _) = store
                    .issue_ticket(&issued.token, Some("rpc"))
                    .expect("issue ticket ok")
                    .expect("ticket");
                if oldest.is_none() {
                    oldest = Some(ticket);
                }
            }
            tokens.push(issued.token);
            first_tickets.push(oldest.expect("at least one ticket"));
        }
        assert_eq!(store.tracked_ticket_count(), MAX_TRACKED_TICKET_KEYS);

        // A new session with 0 tickets in the saturated ring MUST be declined cleanly instead of
        // evicting another client's live unexpired ticket.
        let newcomer = store
            .issue_session(SessionRequest {
                scopes: vec!["orchestration:read".into()],
                label: Some("newcomer".into()),
                subject: None,
                ttl_ms: SESSION_TTL_MS,
            })
            .expect("issue newcomer");
        assert_eq!(
            store.issue_ticket(&newcomer.token, Some("rpc")),
            Err(AuthError::TicketCapacityReached(MAX_TRACKED_TICKET_KEYS)),
            "newcomer must be declined cleanly when all 1,024 slots hold other clients' live tickets"
        );
        assert!(
            store
                .authenticate_ticket(&first_tickets[0], "rpc")
                .expect("auth ok")
                .is_some(),
            "oldest live ticket of session 0 must NOT be evicted by newcomer"
        );

        // An existing session (session 1) that already holds live tickets in the saturated ring
        // succeeds by evicting its OWN oldest ticket while leaving session 0's oldest ticket intact.
        let (fresh_for_s1, _) = store
            .issue_ticket(&tokens[1], Some("rpc"))
            .expect("existing session reissue ok")
            .expect("fresh ticket");
        assert!(
            store
                .authenticate_ticket(&fresh_for_s1, "rpc")
                .expect("fresh auth")
                .is_some(),
            "fresh ticket for session 1 must work"
        );
        assert!(
            store
                .authenticate_ticket(&first_tickets[1], "rpc")
                .expect("s1 oldest auth")
                .is_none(),
            "session 1's own oldest ticket should have been evicted"
        );
        assert!(
            store
                .authenticate_ticket(&first_tickets[0], "rpc")
                .expect("s0 oldest auth")
                .is_some(),
            "session 0's oldest live ticket must STILL remain valid"
        );
        assert_eq!(store.tracked_ticket_count(), MAX_TRACKED_TICKET_KEYS);

        drop(store);
        let _ = fs::remove_dir_all(&dir);
    }

    /// Round 3 H1(a): Upgrading from PR #596 with legacy `legacy_imports("auth_json")` (without
    /// `"auth_json_v2"`) and `auth.json` still on disk must reconcile T3-origin rows against
    /// `auth.json` (removing upstream-revoked T3 rows that #596 left behind) WITHOUT resurrecting
    /// revoked native sessions or spent native pairing links, record `"auth_json_v2"`, and only
    /// then retire `auth.json`.
    #[test]
    fn upgrading_from_596_auth_json_marker_reconciles_t3_without_resurrecting_native() {
        let dir = temp_dir("auth-upgrade-596-marker");
        let key = [17u8; 32];
        conn_support::secret_store::write(&dir.join("secrets"), "server-signing-key", &key)
            .expect("write signing key");
        let now = now_ms();
        let later = now + 60 * MINUTE_MS;
        let auth_path = dir.join("auth.json");

        // Final `auth.json` left on disk by #596: T3 upstream revoked `s-t3-revoked` and
        // `p-t3-revoked`, keeping `s-t3-keep` and `p-t3-keep`, while still containing an old
        // native session (`s-native-revoked`) and native pairing link (`p-native-spent`) that
        // were already imported and revoked/spent in SQLite.
        let native_revoked_token =
            "1111111111111111111111111111111111111111111111111111111111111111";
        let native_keep_token = "2222222222222222222222222222222222222222222222222222222222222222";
        let t3_keep_hash = hex(&t3_session_key("s-t3-keep"));
        let t3_revoked_hash = hex(&t3_session_key("s-t3-revoked"));
        let auth_file = AuthFile {
            version: 1,
            t3_carried_at_ms: Some(now),
            spent_t3_pairing: Vec::new(),
            sessions: vec![
                StoredSession {
                    id: "s-t3-keep".to_owned(),
                    token_hash: t3_keep_hash.clone(),
                    subject: SUBJECT_ONE_TIME_TOKEN.to_owned(),
                    scopes: vec!["orchestration:read".to_owned()],
                    method: METHOD_BEARER.to_owned(),
                    client: ClientInfo::default(),
                    issued_at_ms: now,
                    expires_at_ms: later,
                    last_connected_at_ms: None,
                    runtime_mode_ceiling: None,
                    peer_link: false,
                    t3_signed: true,
                },
                StoredSession {
                    id: "s-native-revoked".to_owned(),
                    token_hash: hex(&hash(native_revoked_token)),
                    subject: SUBJECT_CLI_SESSION.to_owned(),
                    scopes: vec!["orchestration:read".to_owned()],
                    method: METHOD_BEARER.to_owned(),
                    client: ClientInfo::default(),
                    issued_at_ms: now,
                    expires_at_ms: later,
                    last_connected_at_ms: None,
                    runtime_mode_ceiling: None,
                    peer_link: false,
                    t3_signed: false,
                },
            ],
            pairing_links: vec![
                StoredPairing {
                    id: "p-t3-keep".to_owned(),
                    code_hash: hex(&hash("T3KEEP123456")),
                    scopes: vec!["orchestration:read".to_owned()],
                    subject: SUBJECT_ONE_TIME_TOKEN.to_owned(),
                    label: Some("T3 Keep".to_owned()),
                    created_at_ms: now,
                    expires_at_ms: later,
                    t3: true,
                    session_ttl_ms: None,
                },
                StoredPairing {
                    id: "p-native-spent".to_owned(),
                    code_hash: hex(&hash("NATIVESPENT1")),
                    scopes: vec!["orchestration:read".to_owned()],
                    subject: SUBJECT_ONE_TIME_TOKEN.to_owned(),
                    label: Some("Native Spent".to_owned()),
                    created_at_ms: now,
                    expires_at_ms: later,
                    t3: false,
                    session_ttl_ms: None,
                },
            ],
        };
        let bytes = serde_json::to_vec(&auth_file).expect("serialize auth.json");
        let digest = hex(&Sha256::digest(&bytes));
        fs::write(&auth_path, &bytes).expect("write auth.json");

        // Seed #596 SQLite state: legacy `auth_json` marker WITHOUT `auth_json_v2` or
        // `auth_json_native`, matching carry digest, stale upstream-revoked T3 rows left behind
        // by #596, plus an existing native session (and `s-native-revoked` / `p-native-spent`
        // already deleted).
        let dir_boot = dir.clone();
        let app =
            run_async(async move { AppHandle::boot_with_options(&dir_boot, None, None).await })
                .expect("boot app");
        let app_seed = app.clone();
        let digest_key = format!("{AUTH_META_CARRY_DIGEST_PREFIX}{digest}");
        let native_keep_hash = hex(&hash(native_keep_token));
        let t3_link_revoked_hash = hex(&hash("T3REVOKED123"));
        let now_i64 = ms_to_i64(now);
        let later_i64 = ms_to_i64(later);
        run_async(async move {
            app_seed
                .scope(async || -> laravel::Result<()> {
                    let v1 = LEGACY_IMPORT_SOURCE;
                    laravel::db::query!(
                        "INSERT INTO legacy_imports (source, imported_at_ms) VALUES ({v1}, {now_i64})"
                    )
                    .statement()
                    .await?;
                    laravel::db::query!(
                        "INSERT INTO auth_meta (key, int_value) VALUES ({digest_key}, 1)"
                    )
                    .statement()
                    .await?;
                    laravel::db::query!(
                        "INSERT INTO auth_sessions (
                            session_id, token_hash, subject, scopes_json, method,
                            client_device_type, issued_at_ms, expires_at_ms, peer_link, t3_signed
                        ) VALUES
                            ('s-t3-revoked', {t3_revoked_hash}, 'one-time-token', '[\"orchestration:read\"]', 'bearer-access-token', 'bot', {now_i64}, {later_i64}, 0, 1),
                            ('s-t3-keep', {t3_keep_hash}, 'one-time-token', '[\"orchestration:read\"]', 'bearer-access-token', 'bot', {now_i64}, {later_i64}, 0, 1),
                            ('s-native-keep', {native_keep_hash}, 'cli-issued-session', '[\"orchestration:read\"]', 'bearer-access-token', 'bot', {now_i64}, {later_i64}, 0, 0)"
                    )
                    .statement()
                    .await?;
                    laravel::db::query!(
                        "INSERT INTO pairing_links (
                            id, code_hash, scopes_json, subject, label,
                            created_at_ms, expires_at_ms, t3, session_ttl_ms
                        ) VALUES (
                            'p-t3-revoked', {t3_link_revoked_hash}, '[\"orchestration:read\"]',
                            'one-time-token', 'Revoked T3', {now_i64}, {later_i64}, 1, NULL
                        )"
                    )
                    .statement()
                    .await?;
                    Ok(())
                })
                .await
        })
        .expect("seed #596 state");
        run_async(async move { app.shutdown().await });

        let claims = |sid: &str| {
            serde_json::json!({
                "v": 1, "kind": "session", "sid": sid, "sub": "one-time-token",
                "scopes": ["orchestration:read"], "method": "bearer-access-token",
                "iat": now, "exp": later
            })
        };
        let t3_revoked_tok = t3_token(&key, claims("s-t3-revoked"));
        let t3_keep_tok = t3_token(&key, claims("s-t3-keep"));

        // Opening AuthStore upgrades from #596: reconciles T3 rows, skips native rows, writes v2,
        // and retires auth.json.
        let store = AuthStore::open(auth_path.clone()).expect("open upgraded store");
        assert!(
            !auth_path.exists(),
            "auth.json must be retired after #596 upgrade reconciliation and v2 marker"
        );
        assert!(
            store
                .authenticate_bearer(&t3_revoked_tok)
                .expect("check t3 revoked")
                .is_none(),
            "upstream-revoked T3 session left behind by #596 must be removed on upgrade"
        );
        assert!(
            store
                .authenticate_bearer(&t3_keep_tok)
                .expect("check t3 keep")
                .is_some(),
            "surviving T3 session must remain valid"
        );
        assert!(
            store
                .authenticate_bearer(native_keep_token)
                .expect("check native keep")
                .is_some(),
            "existing native session must remain valid"
        );
        assert!(
            store
                .authenticate_bearer(native_revoked_token)
                .expect("check native revoked")
                .is_none(),
            "revoked native session from legacy auth.json must NOT be resurrected on #596 upgrade"
        );
        let links = store.pairing_links();
        let link_ids: Vec<&str> = links.iter().map(|l| l.id.as_str()).collect();
        assert_eq!(
            link_ids,
            vec!["p-t3-keep"],
            "upstream-revoked T3 link must be removed and spent native link must NOT resurrect"
        );

        let app_check = store.app.as_ref().expect("app handle").clone();
        let (has_v2, has_native) = run_async(async move {
            app_check
                .scope(async || -> laravel::Result<(bool, bool)> {
                    let v2 = LEGACY_IMPORT_SOURCE_V2;
                    let native = LEGACY_IMPORT_NATIVE_SOURCE;
                    let has_v2 = !laravel::db::query!(
                        "SELECT source FROM legacy_imports WHERE source = {v2}"
                    )
                    .select()
                    .await?
                    .is_empty();
                    let has_native = !laravel::db::query!(
                        "SELECT source FROM legacy_imports WHERE source = {native}"
                    )
                    .select()
                    .await?
                    .is_empty();
                    Ok((has_v2, has_native))
                })
                .await
        })
        .expect("query markers");
        assert!(has_v2, "auth_json_v2 marker must be recorded");
        assert!(has_native, "auth_json_native marker must be recorded");

        drop(store);
        let _ = fs::remove_dir_all(&dir);
    }

    /// Round 3 H1(b): Upgrading from an interrupted PR #596 carry that already recorded
    /// `auth_json_carry_digest:*` WITHOUT `auth_json_native` must treat native credentials as
    /// already imported (recording `auth_json_native` without re-inserting native rows) and
    /// reconcile only T3-origin rows when the carry digest changes.
    #[test]
    fn upgrading_from_interrupted_596_carry_digest_does_not_resurrect_native() {
        let dir = temp_dir("auth-upgrade-596-carry-digest");
        let key = [19u8; 32];
        conn_support::secret_store::write(&dir.join("secrets"), "server-signing-key", &key)
            .expect("write signing key");
        let now = now_ms();
        let later = now + 60 * MINUTE_MS;
        let auth_path = dir.join("auth.json");
        let pending_path = dir.join("t3-carry.pending");
        fs::write(&pending_path, "auth.json\n").expect("write t3-carry.pending");

        let native_revoked_token =
            "3333333333333333333333333333333333333333333333333333333333333333";
        let refreshed_file = AuthFile {
            version: 1,
            t3_carried_at_ms: Some(now),
            spent_t3_pairing: Vec::new(),
            sessions: vec![
                StoredSession {
                    id: "s-t3-new".to_owned(),
                    token_hash: hex(&t3_session_key("s-t3-new")),
                    subject: SUBJECT_ONE_TIME_TOKEN.to_owned(),
                    scopes: vec!["orchestration:read".to_owned()],
                    method: METHOD_BEARER.to_owned(),
                    client: ClientInfo::default(),
                    issued_at_ms: now,
                    expires_at_ms: later,
                    last_connected_at_ms: None,
                    runtime_mode_ceiling: None,
                    peer_link: false,
                    t3_signed: true,
                },
                StoredSession {
                    id: "s-native-revoked".to_owned(),
                    token_hash: hex(&hash(native_revoked_token)),
                    subject: SUBJECT_CLI_SESSION.to_owned(),
                    scopes: vec!["orchestration:read".to_owned()],
                    method: METHOD_BEARER.to_owned(),
                    client: ClientInfo::default(),
                    issued_at_ms: now,
                    expires_at_ms: later,
                    last_connected_at_ms: None,
                    runtime_mode_ceiling: None,
                    peer_link: false,
                    t3_signed: false,
                },
            ],
            pairing_links: vec![StoredPairing {
                id: "p-native-spent".to_owned(),
                code_hash: hex(&hash("NATIVESPENT2")),
                scopes: vec!["orchestration:read".to_owned()],
                subject: SUBJECT_ONE_TIME_TOKEN.to_owned(),
                label: Some("Native Spent".to_owned()),
                created_at_ms: now,
                expires_at_ms: later,
                t3: false,
                session_ttl_ms: None,
            }],
        };
        fs::write(
            &auth_path,
            serde_json::to_vec(&refreshed_file).expect("serialize refreshed auth.json"),
        )
        .expect("write refreshed auth.json");

        // Seed interrupted #596 carry state: `auth_json_carry_digest:<old>` exists, NO
        // `auth_json`, NO `auth_json_v2`, NO `auth_json_native`, and stale T3 row `s-t3-old`.
        let dir_boot = dir.clone();
        let app =
            run_async(async move { AppHandle::boot_with_options(&dir_boot, None, None).await })
                .expect("boot app");
        let app_seed = app.clone();
        let old_digest_key = format!("{AUTH_META_CARRY_DIGEST_PREFIX}deadbeef");
        let old_t3_hash = hex(&t3_session_key("s-t3-old"));
        let now_i64 = ms_to_i64(now);
        let later_i64 = ms_to_i64(later);
        run_async(async move {
            app_seed
                .scope(async || -> laravel::Result<()> {
                    laravel::db::query!(
                        "INSERT INTO auth_meta (key, int_value) VALUES ({old_digest_key}, 1)"
                    )
                    .statement()
                    .await?;
                    laravel::db::query!(
                        "INSERT INTO auth_sessions (
                            session_id, token_hash, subject, scopes_json, method,
                            client_device_type, issued_at_ms, expires_at_ms, peer_link, t3_signed
                        ) VALUES (
                            's-t3-old', {old_t3_hash}, 'one-time-token', '[\"orchestration:read\"]',
                            'bearer-access-token', 'bot', {now_i64}, {later_i64}, 0, 1
                        )"
                    )
                    .statement()
                    .await?;
                    Ok(())
                })
                .await
        })
        .expect("seed interrupted #596 carry state");
        run_async(async move { app.shutdown().await });

        let claims = |sid: &str| {
            serde_json::json!({
                "v": 1, "kind": "session", "sid": sid, "sub": "one-time-token",
                "scopes": ["orchestration:read"], "method": "bearer-access-token",
                "iat": now, "exp": later
            })
        };
        let t3_old_tok = t3_token(&key, claims("s-t3-old"));
        let t3_new_tok = t3_token(&key, claims("s-t3-new"));

        let store = AuthStore::open(auth_path.clone()).expect("open upgraded store");
        assert!(
            auth_path.exists(),
            "auth.json must stay on disk while t3-carry.pending is present"
        );
        assert!(
            store
                .authenticate_bearer(&t3_old_tok)
                .expect("check t3 old")
                .is_none(),
            "old T3 session must be reconciled away"
        );
        assert!(
            store
                .authenticate_bearer(&t3_new_tok)
                .expect("check t3 new")
                .is_some(),
            "new T3 session must be imported"
        );
        assert!(
            store
                .authenticate_bearer(native_revoked_token)
                .expect("check native revoked")
                .is_none(),
            "revoked native session must NOT resurrect when upgrading from interrupted #596 carry"
        );
        assert!(
            store.pairing_links().is_empty(),
            "spent native pairing link must NOT resurrect when upgrading from interrupted #596 carry"
        );

        let app_check = store.app.as_ref().expect("app handle").clone();
        let (has_v2, has_native) = run_async(async move {
            app_check
                .scope(async || -> laravel::Result<(bool, bool)> {
                    let v2 = LEGACY_IMPORT_SOURCE_V2;
                    let native = LEGACY_IMPORT_NATIVE_SOURCE;
                    let has_v2 = !laravel::db::query!(
                        "SELECT source FROM legacy_imports WHERE source = {v2}"
                    )
                    .select()
                    .await?
                    .is_empty();
                    let has_native = !laravel::db::query!(
                        "SELECT source FROM legacy_imports WHERE source = {native}"
                    )
                    .select()
                    .await?
                    .is_empty();
                    Ok((has_v2, has_native))
                })
                .await
        })
        .expect("query markers");
        assert!(
            !has_v2,
            "auth_json_v2 must NOT be written while t3-carry.pending is still present"
        );
        assert!(
            has_native,
            "auth_json_native must be backfilled on upgrade from interrupted #596 carry"
        );

        drop(store);
        let _ = fs::remove_dir_all(&dir);
    }
}
