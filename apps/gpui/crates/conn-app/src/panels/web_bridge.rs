//! Authenticated loopback HTTP bridge & static asset server for web-hosted panels in `conn-app`.
//!
//! Lazily started on `127.0.0.1:0` only when a web panel actually mounts.
//! - Static files for registered add-on directories are served under `GET /panels/<id>/<rel_path>`
//!   (and `GET /panels/<id>/` -> `entry`), with strict canonical path containment inside the
//!   add-on's root directory.
//! - Bridge API endpoints (`/health`, `/api/send`) require a per-session 256-bit hex bearer token
//!   (`Authorization: Bearer <token>`) and enforce the panel's declared capabilities (e.g.
//!   `"api.send"`).
//! - `GET`/`POST /api/requests` read and write the saved requests of the host's current project,
//!   only for a bridge the host gave a requests store (the bundled API Client).
//! - CORS headers allow `http://localhost:*` and `http://127.0.0.1:*` so Vite HMR and standalone
//!   browser tabs can talk to the bridge seamlessly while blocking arbitrary web origins.

use std::collections::{HashMap, HashSet};
use std::fmt;
use std::fs::{self, File};
use std::io::{self, Read as _};
use std::net::{Ipv4Addr, TcpListener as StdTcpListener};
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::watch;

/// Cap on the request head (request line + headers).
const MAX_HEAD_BYTES: usize = 64 * 1024;
/// Cap on a `POST /api/send` JSON body (accommodates large request payloads).
const MAX_BODY_BYTES: usize = 25 * 1024 * 1024;
/// Cap on one served static asset file.
const MAX_STATIC_FILE_BYTES: u64 = 50 * 1024 * 1024;
/// Timeout for reading headers or body bytes from a local panel client.
const READ_TIMEOUT: Duration = Duration::from_secs(10);

/// Capability required to call `POST /api/send` for arbitrary URLs (loopback panels only).
pub(crate) const CAPABILITY_API_SEND: &str = "api.send";

/// Scoped capability allowing trusted Orbit-hosted panels (`https://*.orbit` / `https://*.test`)
/// to call `POST /api/send` strictly for `https://gateway.orbit/api/v1/*` requests.
pub(crate) const CAPABILITY_ORBIT_GATEWAY: &str = "orbit.gateway";

/// Static directory registration for one web-panel add-on.
#[derive(Clone, Debug)]
pub(crate) struct StaticAddonRoot {
    /// Canonical root directory of the add-on on disk.
    pub(crate) root_dir: PathBuf,
    /// Validated relative path to the add-on's HTML entrypoint (e.g. `"dist/index.html"`).
    pub(crate) entry_rel_path: String,
}

/// Configuration for a [`WebBridge`] instance.
#[derive(Clone, Debug, Default)]
pub(crate) struct WebBridgeConfig {
    #[cfg_attr(
        all(not(feature = "panel-api"), not(test)),
        expect(dead_code, reason = "Nodes sessions require panel-api")
    )]
    pub(crate) orbit_panel: bool,
    /// Registered add-on static roots keyed by add-on id.
    pub(crate) static_roots: HashMap<String, StaticAddonRoot>,
    /// Capabilities granted to callers holding this bridge's bearer token.
    pub(crate) capabilities: HashSet<String>,
    /// Additional exact `Origin` values (e.g. `https://orbit-panel.test`) allowed by CORS
    /// alongside loopback origins for this panel's isolated bridge.
    pub(crate) allowed_origins: HashSet<String>,
    /// The saved-requests file this bridge may read and write. Set by the host for the bundled
    /// API Client only, never from a manifest.
    pub(crate) requests_store: Option<PathBuf>,
    /// The page origin allowed to call `/api/requests` (the configured dev origin); `None` means
    /// the bridge's own origin, which serves the bundled files.
    pub(crate) requests_origin: Option<String>,
}

/// The project whose saved requests a bridge may reach, as the host last set it.
#[derive(Debug, Default)]
struct RequestsScope {
    current: Option<String>,
    /// Projects this host has shown: a write that flushes after a switch may still land there.
    held: HashSet<String>,
}

#[cfg_attr(
    not(feature = "panel-api"),
    expect(dead_code, reason = "Saved-request routes require panel-api")
)]
struct RequestsAccess {
    path: PathBuf,
    origin: String,
    scope: Arc<Mutex<RequestsScope>>,
}

struct BridgeState {
    #[cfg(feature = "panel-api")]
    nodes: Option<(super::nodes_relay::Relay, String)>,
    expected_token: Arc<str>,
    static_roots: HashMap<String, StaticAddonRoot>,
    capabilities: HashSet<String>,
    allowed_origins: HashSet<String>,
    #[cfg_attr(
        not(feature = "panel-api"),
        expect(dead_code, reason = "Saved-request routes require panel-api")
    )]
    requests: Option<RequestsAccess>,
}

/// Loopback HTTP bridge bound to `127.0.0.1:0`. Dropping it signals clean shutdown.
pub(crate) struct WebBridge {
    #[cfg(feature = "panel-api")]
    pub(super) nodes: Option<super::nodes_relay::Relay>,
    port: u16,
    token: String,
    shutdown: Option<watch::Sender<bool>>,
    requests_scope: Option<Arc<Mutex<RequestsScope>>>,
}

impl fmt::Debug for WebBridge {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("WebBridge")
            .field("port", &self.port)
            .finish_non_exhaustive()
    }
}

impl WebBridge {
    /// Binds an ephemeral loopback port with default `"api.send"` capability and no static roots.
    #[cfg(all(test, feature = "panel-api"))]
    pub(crate) fn start() -> io::Result<Self> {
        let mut capabilities = HashSet::new();
        capabilities.insert(CAPABILITY_API_SEND.to_owned());
        Self::start_with_config(WebBridgeConfig {
            orbit_panel: false,
            static_roots: HashMap::new(),
            capabilities,
            allowed_origins: HashSet::new(),
            requests_store: None,
            requests_origin: None,
        })
    }

    /// Binds an ephemeral loopback port with explicit static add-on roots and capabilities,
    /// spawning the accept loop on [`crate::live::RT`].
    pub(crate) fn start_with_config(config: WebBridgeConfig) -> io::Result<Self> {
        let token = random_token_hex()?;
        let std_listener = StdTcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
        let port = std_listener.local_addr()?.port();
        std_listener.set_nonblocking(true)?;

        let (shutdown_tx, mut shutdown_rx) = watch::channel(false);
        let listener = {
            let _guard = crate::live::RT.enter();
            TcpListener::from_std(std_listener)?
        };
        #[cfg(feature = "panel-api")]
        let nodes = (config.orbit_panel && config.capabilities.contains(CAPABILITY_ORBIT_GATEWAY))
            .then(super::nodes_relay::Relay::default);
        let own_origin = format!("http://127.0.0.1:{port}");
        let requests = config.requests_store.map(|path| RequestsAccess {
            path,
            origin: config.requests_origin.unwrap_or(own_origin),
            scope: Arc::new(Mutex::new(RequestsScope::default())),
        });
        let requests_scope = requests.as_ref().map(|access| Arc::clone(&access.scope));
        let state = Arc::new(BridgeState {
            #[cfg(feature = "panel-api")]
            nodes: nodes
                .clone()
                .map(|relay| (relay, format!("http://127.0.0.1:{port}"))),
            expected_token: Arc::from(token.as_str()),
            static_roots: config.static_roots,
            capabilities: config.capabilities,
            allowed_origins: config.allowed_origins,
            requests,
        });

        crate::live::RT.spawn(async move {
            loop {
                tokio::select! {
                    _ = shutdown_rx.changed() => break,
                    accepted = listener.accept() => {
                        match accepted {
                            Ok((stream, _peer)) => {
                                let state = Arc::clone(&state);
                                tokio::spawn(handle_connection(stream, state));
                            }
                            Err(_) => {
                                tokio::time::sleep(Duration::from_millis(25)).await;
                            }
                        }
                    }
                }
            }
        });

        Ok(Self {
            #[cfg(feature = "panel-api")]
            nodes,
            port,
            token,
            shutdown: Some(shutdown_tx),
            requests_scope,
        })
    }

    /// Points `/api/requests` at `project_id`'s saved requests; `None` (projectless) has none.
    pub(crate) fn set_requests_scope(&self, project_id: Option<&str>) {
        let Some(scope) = &self.requests_scope else {
            return;
        };
        let mut scope = scope.lock().unwrap_or_else(|poison| poison.into_inner());
        let project = project_id.map(str::trim).filter(|id| !id.is_empty());
        if let Some(project) = project {
            scope.held.insert(project.to_owned());
        }
        scope.current = project.map(str::to_owned);
    }

    /// Base URL of this bridge (`http://127.0.0.1:<port>`).
    #[must_use]
    pub(crate) fn url(&self) -> String {
        format!("http://127.0.0.1:{}", self.port)
    }

    /// Per-session 32-byte hex bearer token (64 hex chars).
    #[must_use]
    pub(crate) fn token(&self) -> &str {
        &self.token
    }
}

impl Drop for WebBridge {
    fn drop(&mut self) {
        #[cfg(feature = "panel-api")]
        if let Some(nodes) = &self.nodes {
            nodes.revoke("Panel closed");
        }
        if let Some(tx) = self.shutdown.take() {
            let _ = tx.send(true);
        }
    }
}

/// 32 random bytes from the OS CSPRNG (`/dev/urandom`), formatted as 64 lowercase hex characters.
fn random_token_hex() -> io::Result<String> {
    let mut bytes = [0_u8; 32];
    File::open("/dev/urandom")?.read_exact(&mut bytes)?;
    Ok(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0_u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

/// Returns `true` only when `raw` targets the Orbit Gateway API (`https://gateway.orbit/api/v1/...`)
/// with no embedded credentials or non-default port.
#[cfg(any(test, feature = "panel-api"))]
pub(crate) fn is_allowed_orbit_gateway_url(raw: &str) -> bool {
    let Ok(parsed) = url::Url::parse(raw.trim()) else {
        return false;
    };
    if parsed.scheme() != "https" {
        return false;
    }
    if !parsed.username().is_empty() || parsed.password().is_some() || parsed.port().is_some() {
        return false;
    }
    if !parsed
        .host_str()
        .is_some_and(|host| host.eq_ignore_ascii_case("gateway.orbit"))
    {
        return false;
    }
    // The parser already resolves some dot segments, so check the path as written too.
    let after_scheme = raw.trim().split_once("://").map_or("", |(_, rest)| rest);
    let raw_path = after_scheme
        .find(['/', '\\'])
        .map_or("", |start| &after_scheme[start..]);
    let raw_path = raw_path.split(['?', '#']).next().unwrap_or("");
    parsed.path().starts_with("/api/v1/")
        && !has_unsafe_path_segment(parsed.path())
        && !has_unsafe_path_segment(raw_path)
}

/// True when a path segment percent-decodes to `.` or `..`, holds `/` or `\`, or fails to
/// decode. Orbit's Caddy decodes and resolves these before routing. Mirrors
/// `conn_orbit::gateway::has_unsafe_segment`, which conn-app does not depend on.
#[cfg(any(test, feature = "panel-api"))]
fn has_unsafe_path_segment(path: &str) -> bool {
    path.split('/')
        .any(|segment| match percent_decode_segment(segment) {
            None => true,
            Some(decoded) => {
                decoded == "." || decoded == ".." || decoded.contains('/') || decoded.contains('\\')
            }
        })
}

#[cfg(any(test, feature = "panel-api"))]
fn percent_decode_segment(segment: &str) -> Option<String> {
    let bytes = segment.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' {
            let hex = std::str::from_utf8(bytes.get(index + 1..index + 3)?).ok()?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            index += 3;
        } else {
            out.push(bytes[index]);
            index += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// Drops caller headers that could change where a scoped `orbit.gateway` request is routed or
/// what it claims to come from, so `Host` always comes from the validated URL.
#[cfg(feature = "panel-api")]
fn strip_orbit_gateway_routing_headers(headers: &mut Vec<conn_api_client::ApiHeader>) {
    headers.retain(|header| {
        let name = header.name.trim().to_ascii_lowercase();
        !matches!(
            name.as_str(),
            "host" | ":authority" | "origin" | "referer" | "forwarded"
        ) && !name.starts_with("x-forwarded-")
    });
}

/// Returns `true` for `http://localhost[:port]`, `http://127.0.0.1[:port]`, `http://[::1][:port]`,
/// or an explicit origin granted to this panel's bridge (`extra_allowed`).
fn is_allowed_origin(origin: &str, extra_allowed: &HashSet<String>) -> bool {
    if extra_allowed.contains(origin) {
        return true;
    }
    let Some(rest) = origin.strip_prefix("http://") else {
        return false;
    };
    let host_port = if let Some(after_v6) = rest.strip_prefix("[::1]") {
        after_v6
    } else if let Some(after_local) = rest.strip_prefix("localhost") {
        after_local
    } else if let Some(after_ip) = rest.strip_prefix("127.0.0.1") {
        after_ip
    } else {
        return false;
    };
    if host_port.is_empty() {
        return true;
    }
    let Some(port_str) = host_port.strip_prefix(':') else {
        return false;
    };
    !port_str.is_empty()
        && port_str.bytes().all(|b| b.is_ascii_digit())
        && port_str.parse::<u16>().is_ok()
}

fn cors_headers(origin: Option<&str>, extra_allowed: &HashSet<String>) -> String {
    match origin {
        Some(orig) if is_allowed_origin(orig, extra_allowed) => format!(
            "Access-Control-Allow-Origin: {orig}\r\n\
             Vary: Origin\r\n\
             Access-Control-Allow-Methods: GET, POST, OPTIONS\r\n\
             Access-Control-Allow-Headers: Authorization, Content-Type\r\n\
             Access-Control-Max-Age: 600\r\n"
        ),
        _ => String::new(),
    }
}

fn build_http_response(
    status_code: u16,
    reason: &str,
    content_type: Option<&str>,
    cors: &str,
    body: &[u8],
) -> Vec<u8> {
    let ct_line = match content_type {
        Some(ct) => format!("Content-Type: {ct}\r\n"),
        None => String::new(),
    };
    let head = format!(
        "HTTP/1.1 {status_code} {reason}\r\n\
         {ct_line}\
         {cors}\
         Content-Length: {}\r\n\
         Cache-Control: no-store\r\n\
         Connection: close\r\n\r\n",
        body.len()
    );
    let mut out = Vec::with_capacity(head.len() + body.len());
    out.extend_from_slice(head.as_bytes());
    out.extend_from_slice(body);
    out
}

fn json_error_body(message: &str) -> Vec<u8> {
    serde_json::to_vec(&serde_json::json!({ "error": message }))
        .unwrap_or_else(|_| b"{\"error\":\"internal error\"}".to_vec())
}

/// Maps a file extension to an accurate HTTP `Content-Type` header value.
#[must_use]
pub(crate) fn content_type_for_path(path: &Path) -> &'static str {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_ascii_lowercase);
    match ext.as_deref() {
        Some("html" | "htm") => "text/html; charset=utf-8",
        Some("js" | "mjs" | "cjs") => "application/javascript; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("json" | "map") => "application/json; charset=utf-8",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        Some("ico") => "image/x-icon",
        Some("woff2") => "font/woff2",
        Some("woff") => "font/woff",
        Some("ttf") => "font/ttf",
        Some("otf") => "font/otf",
        Some("wasm") => "application/wasm",
        Some("txt") => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

/// Percent-decodes a URL path segment/subpath into UTF-8. Returns `None` on malformed `%` escapes
/// or invalid UTF-8.
fn percent_decode_path(raw: &str) -> Option<String> {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return None;
            }
            let hi = (bytes[i + 1] as char).to_digit(16)?;
            let lo = (bytes[i + 2] as char).to_digit(16)?;
            out.push(((hi << 4) | lo) as u8);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

enum StaticLookupError {
    Forbidden,
    NotFound,
}

/// Validates a decoded relative URL path for traversal and resolves it inside `root.root_dir`.
fn resolve_static_file(
    root: &StaticAddonRoot,
    raw_rel: &str,
) -> Result<PathBuf, StaticLookupError> {
    let canonical_root =
        fs::canonicalize(&root.root_dir).map_err(|_| StaticLookupError::NotFound)?;

    let rel_str = if raw_rel.is_empty() {
        root.entry_rel_path.clone()
    } else {
        let decoded = percent_decode_path(raw_rel).ok_or(StaticLookupError::Forbidden)?;
        if decoded.contains('\0') || decoded.contains('\\') || decoded.starts_with('/') {
            return Err(StaticLookupError::Forbidden);
        }
        let mut clean_segments = Vec::new();
        for component in Path::new(&decoded).components() {
            match component {
                Component::Normal(seg) => {
                    let s = seg.to_str().ok_or(StaticLookupError::Forbidden)?;
                    clean_segments.push(s.to_owned());
                }
                Component::CurDir => {}
                Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                    return Err(StaticLookupError::Forbidden);
                }
            }
        }
        if clean_segments.is_empty() {
            root.entry_rel_path.clone()
        } else {
            clean_segments.join("/")
        }
    };

    let check_candidate = |candidate: PathBuf| -> Result<PathBuf, StaticLookupError> {
        let canonical = match fs::canonicalize(&candidate) {
            Ok(path) => path,
            Err(err) if err.kind() == io::ErrorKind::NotFound => {
                return Err(StaticLookupError::NotFound);
            }
            Err(_) => return Err(StaticLookupError::Forbidden),
        };
        if !canonical.starts_with(&canonical_root) {
            return Err(StaticLookupError::Forbidden);
        }
        let meta = fs::metadata(&canonical).map_err(|_| StaticLookupError::NotFound)?;
        if !meta.is_file() {
            return Err(StaticLookupError::NotFound);
        }
        if meta.len() > MAX_STATIC_FILE_BYTES {
            return Err(StaticLookupError::Forbidden);
        }
        Ok(canonical)
    };

    match check_candidate(canonical_root.join(&rel_str)) {
        Ok(path) => Ok(path),
        Err(StaticLookupError::Forbidden) => Err(StaticLookupError::Forbidden),
        Err(StaticLookupError::NotFound) => {
            // Also resolve relative to the entry file's directory (e.g. `dist/`) when
            // `GET /panels/<id>/` served `dist/index.html` and the page loads `./assets/...`.
            if let Some(entry_parent) = Path::new(&root.entry_rel_path)
                .parent()
                .filter(|parent| !parent.as_os_str().is_empty())
            {
                check_candidate(canonical_root.join(entry_parent).join(&rel_str))
            } else {
                Err(StaticLookupError::NotFound)
            }
        }
    }
}

async fn serve_static_panel_request(
    path: &str,
    cors: &str,
    static_roots: &HashMap<String, StaticAddonRoot>,
) -> Vec<u8> {
    let Some(rest) = path.strip_prefix("/panels/") else {
        return build_http_response(
            404,
            "Not Found",
            Some("application/json; charset=utf-8"),
            cors,
            &json_error_body("Not found"),
        );
    };
    let (addon_id, rel_path) = match rest.split_once('/') {
        Some((id, rel)) => (id, rel),
        None => (rest, ""),
    };
    if addon_id.is_empty() {
        return build_http_response(
            404,
            "Not Found",
            Some("application/json; charset=utf-8"),
            cors,
            &json_error_body("Not found"),
        );
    }
    let Some(root) = static_roots.get(addon_id) else {
        return build_http_response(
            404,
            "Not Found",
            Some("application/json; charset=utf-8"),
            cors,
            &json_error_body("Unknown panel add-on"),
        );
    };

    let resolved = match resolve_static_file(root, rel_path) {
        Ok(file_path) => file_path,
        Err(StaticLookupError::Forbidden) => {
            return build_http_response(
                403,
                "Forbidden",
                Some("application/json; charset=utf-8"),
                cors,
                &json_error_body("Forbidden"),
            );
        }
        Err(StaticLookupError::NotFound) => {
            return build_http_response(
                404,
                "Not Found",
                Some("application/json; charset=utf-8"),
                cors,
                &json_error_body("Not found"),
            );
        }
    };

    match tokio::fs::read(&resolved).await {
        Ok(bytes) => {
            let ct = content_type_for_path(&resolved);
            build_http_response(200, "OK", Some(ct), cors, &bytes)
        }
        Err(_) => build_http_response(
            404,
            "Not Found",
            Some("application/json; charset=utf-8"),
            cors,
            &json_error_body("Not found"),
        ),
    }
}

struct ParsedHead {
    method: String,
    path: String,
    origin: Option<String>,
    authorization: Option<String>,
    content_length: usize,
    body_prefix: Vec<u8>,
}

async fn read_request_head(stream: &mut TcpStream) -> Option<ParsedHead> {
    let mut buf = Vec::with_capacity(2048);
    let mut chunk = [0_u8; 2048];
    let split_pos = loop {
        let read = tokio::time::timeout(READ_TIMEOUT, stream.read(&mut chunk))
            .await
            .ok()?
            .ok()?;
        if read == 0 {
            return None;
        }
        buf.extend_from_slice(&chunk[..read]);
        if let Some(pos) = buf.windows(4).position(|window| window == b"\r\n\r\n") {
            break pos;
        }
        if buf.len() > MAX_HEAD_BYTES {
            return None;
        }
    };

    let head_str = std::str::from_utf8(&buf[..split_pos]).ok()?;
    let mut lines = head_str.split("\r\n");
    let request_line = lines.next()?;
    let mut parts = request_line.split_whitespace();
    let method = parts.next()?.to_owned();
    let target = parts.next()?;
    let path = target.split('?').next().unwrap_or(target).to_owned();

    let mut origin = None;
    let mut authorization = None;
    let mut content_length = 0_usize;

    for line in lines {
        let Some((name, value)) = line.split_once(':') else {
            continue;
        };
        let lower = name.trim().to_ascii_lowercase();
        let trimmed = value.trim();
        match lower.as_str() {
            "origin" => origin = Some(trimmed.to_owned()),
            "authorization" => authorization = Some(trimmed.to_owned()),
            "content-length" => {
                content_length = trimmed.parse::<usize>().ok()?;
            }
            _ => {}
        }
    }

    let body_prefix = buf[split_pos + 4..].to_vec();
    Some(ParsedHead {
        method,
        path,
        origin,
        authorization,
        content_length,
        body_prefix,
    })
}

#[cfg(feature = "panel-api")]
async fn read_exact_body(
    stream: &mut TcpStream,
    prefix: Vec<u8>,
    content_length: usize,
) -> Option<Vec<u8>> {
    if content_length > MAX_BODY_BYTES {
        return None;
    }
    let mut body = prefix;
    if body.len() >= content_length {
        body.truncate(content_length);
        return Some(body);
    }
    body.reserve(content_length - body.len());
    let mut chunk = [0_u8; 8192];
    while body.len() < content_length {
        let remaining = content_length - body.len();
        let to_read = remaining.min(chunk.len());
        let read = tokio::time::timeout(READ_TIMEOUT, stream.read(&mut chunk[..to_read]))
            .await
            .ok()?
            .ok()?;
        if read == 0 {
            return None;
        }
        body.extend_from_slice(&chunk[..read]);
    }
    Some(body)
}

async fn handle_connection(mut stream: TcpStream, state: Arc<BridgeState>) {
    let Some(head) = read_request_head(&mut stream).await else {
        return;
    };

    let origin_ref = head.origin.as_deref();
    let cors = cors_headers(origin_ref, &state.allowed_origins);

    // CORS preflight does not include Authorization.
    if head.method == "OPTIONS" {
        let response = if let Some(orig) = origin_ref
            && !is_allowed_origin(orig, &state.allowed_origins)
        {
            build_http_response(
                403,
                "Forbidden",
                Some("application/json; charset=utf-8"),
                "",
                &json_error_body("Origin not allowed"),
            )
        } else {
            build_http_response(204, "No Content", None, &cors, &[])
        };
        let _ = stream.write_all(&response).await;
        let _ = stream.shutdown().await;
        return;
    }

    // Static add-on assets under `/panels/<id>/...` are loaded directly by Chromium without
    // bearer headers; path containment is enforced strictly inside the registered add-on root.
    if head.method == "GET" && head.path.starts_with("/panels/") {
        let response = serve_static_panel_request(&head.path, &cors, &state.static_roots).await;
        let _ = stream.write_all(&response).await;
        let _ = stream.shutdown().await;
        return;
    }

    // Authenticate bearer token on every non-static, non-OPTIONS endpoint.
    let authorized = head
        .authorization
        .as_deref()
        .and_then(|value| value.strip_prefix("Bearer "))
        .is_some_and(|provided| {
            constant_time_eq(provided.as_bytes(), state.expected_token.as_bytes())
        });

    if !authorized {
        let response = build_http_response(
            401,
            "Unauthorized",
            Some("application/json; charset=utf-8"),
            &cors,
            &json_error_body("Unauthorized"),
        );
        let _ = stream.write_all(&response).await;
        let _ = stream.shutdown().await;
        return;
    }

    let response = match (head.method.as_str(), head.path.as_str()) {
        #[cfg(feature = "panel-api")]
        (method, path) if path.starts_with("/api/desktop-nodes/") => {
            let result = async {
                let (relay, local) = state
                    .nodes
                    .as_ref()
                    .ok_or((403, "Orbit Panel capability required"))?;
                if !origin_ref.is_some_and(|o| {
                    state.allowed_origins.contains(o)
                        || (state.allowed_origins.is_empty() && o == local)
                }) {
                    return Err((403, "Mounted Orbit Panel origin required"));
                }
                match (method, path) {
                    ("GET", "/api/desktop-nodes/status") => Ok(relay.status()),
                    ("POST", _) if head.content_length <= 512 => {
                        let body =
                            read_exact_body(&mut stream, head.body_prefix, head.content_length)
                                .await
                                .ok_or((400, "Incomplete request"))?;
                        relay.command(path, &body, local)
                    }
                    ("POST", _) => Err((413, "Request too large")),
                    _ => Err((404, "Unknown Nodes relay control")),
                }
            }
            .await;
            match result {
                Ok(status) => build_http_response(
                    200,
                    "OK",
                    Some("application/json"),
                    &cors,
                    &serde_json::to_vec(&status)
                        .unwrap_or_else(|_| json_error_body("Failed to serialize status")),
                ),
                Err((code, message)) => build_http_response(
                    code,
                    "Rejected",
                    Some("application/json"),
                    &cors,
                    &json_error_body(message),
                ),
            }
        }
        ("GET", "/health") => {
            let body = serde_json::to_vec(&serde_json::json!({
                "ok": true,
                "panel": "api",
            }))
            .unwrap_or_else(|_| b"{\"ok\":true}".to_vec());
            build_http_response(
                200,
                "OK",
                Some("application/json; charset=utf-8"),
                &cors,
                &body,
            )
        }
        ("POST", "/api/send") => {
            let has_api_send = state.capabilities.contains(CAPABILITY_API_SEND);
            let has_orbit_gateway = state.capabilities.contains(CAPABILITY_ORBIT_GATEWAY);
            if !has_api_send && !has_orbit_gateway {
                build_http_response(
                    403,
                    "Forbidden",
                    Some("application/json; charset=utf-8"),
                    &cors,
                    &json_error_body("Missing capability: api.send"),
                )
            } else if head.content_length > MAX_BODY_BYTES {
                build_http_response(
                    413,
                    "Payload Too Large",
                    Some("application/json; charset=utf-8"),
                    &cors,
                    &json_error_body("Request payload too large"),
                )
            } else {
                #[cfg(feature = "panel-api")]
                {
                    match read_exact_body(&mut stream, head.body_prefix, head.content_length).await
                    {
                        None => build_http_response(
                            400,
                            "Bad Request",
                            Some("application/json; charset=utf-8"),
                            &cors,
                            &json_error_body("Incomplete request body"),
                        ),
                        Some(raw_body) => {
                            match serde_json::from_slice::<conn_api_client::ApiRequest>(&raw_body) {
                                Err(err) => build_http_response(
                                    400,
                                    "Bad Request",
                                    Some("application/json; charset=utf-8"),
                                    &cors,
                                    &json_error_body(&format!("Invalid request payload: {err}")),
                                ),
                                Ok(mut api_request) => {
                                    if !has_api_send && has_orbit_gateway {
                                        if !is_allowed_orbit_gateway_url(&api_request.url) {
                                            build_http_response(
                                                403,
                                                "Forbidden",
                                                Some("application/json; charset=utf-8"),
                                                &cors,
                                                &json_error_body(
                                                    "Target URL is outside the orbit.gateway capability (only https://gateway.orbit/api/v1/* is permitted)",
                                                ),
                                            )
                                        } else {
                                            strip_orbit_gateway_routing_headers(
                                                &mut api_request.headers,
                                            );
                                            let api_response =
                                                conn_api_client::send_without_redirects(
                                                    &api_request,
                                                )
                                                .await;
                                            let body = serde_json::to_vec(&api_response)
                                                .unwrap_or_else(|_| {
                                                    json_error_body("Failed to serialize response")
                                                });
                                            build_http_response(
                                                200,
                                                "OK",
                                                Some("application/json; charset=utf-8"),
                                                &cors,
                                                &body,
                                            )
                                        }
                                    } else {
                                        let api_response =
                                            conn_api_client::send(&api_request).await;
                                        let body = serde_json::to_vec(&api_response)
                                            .unwrap_or_else(|_| {
                                                json_error_body("Failed to serialize response")
                                            });
                                        build_http_response(
                                            200,
                                            "OK",
                                            Some("application/json; charset=utf-8"),
                                            &cors,
                                            &body,
                                        )
                                    }
                                }
                            }
                        }
                    }
                }
                #[cfg(not(feature = "panel-api"))]
                {
                    let _ = head.body_prefix;
                    build_http_response(
                        501,
                        "Not Implemented",
                        Some("application/json; charset=utf-8"),
                        &cors,
                        &json_error_body("API client is not enabled in this build"),
                    )
                }
            }
        }
        #[cfg(feature = "panel-api")]
        ("GET" | "POST", "/api/requests") if state.requests.is_some() => {
            let is_get = head.method == "GET";
            handle_requests(
                &mut stream,
                head.origin.as_deref(),
                is_get,
                head.content_length,
                head.body_prefix,
                &state,
                &cors,
            )
            .await
        }
        _ => build_http_response(
            404,
            "Not Found",
            Some("application/json; charset=utf-8"),
            &cors,
            &json_error_body("Not found"),
        ),
    };

    let _ = stream.write_all(&response).await;
    let _ = stream.shutdown().await;
}

/// The body of `POST /api/requests`: the scope the panel read, and that project's requests.
#[cfg(feature = "panel-api")]
#[derive(serde::Deserialize)]
struct SaveRequests {
    scope: String,
    /// What the panel last read or saved for this scope; edits merge against it by request id.
    #[serde(default)]
    base: Option<conn_api_client::store::ApiProjectRequests>,
    project: conn_api_client::store::ApiProjectRequests,
}

/// `GET` returns `{ scope, project }` for the host's current project (`scope: null` when
/// projectless). `POST` replaces one project's requests, only for a project this host has shown,
/// so a panel can neither pick another project nor write under a scope it was never given.
#[cfg(feature = "panel-api")]
async fn handle_requests(
    stream: &mut TcpStream,
    origin: Option<&str>,
    is_get: bool,
    content_length: usize,
    body_prefix: Vec<u8>,
    state: &BridgeState,
    cors: &str,
) -> Vec<u8> {
    let json = Some("application/json; charset=utf-8");
    let Some(access) = state.requests.as_ref() else {
        return build_http_response(404, "Not Found", json, cors, &json_error_body("Not found"));
    };
    // Only the authorized page: another loopback origin holding a leaked token gets nothing.
    if origin.is_some_and(|origin| origin != access.origin) {
        return build_http_response(
            403,
            "Forbidden",
            json,
            cors,
            &json_error_body("Origin not allowed"),
        );
    }
    if is_get {
        let current = access
            .scope
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .current
            .clone();
        let project = current
            .as_deref()
            .and_then(|key| conn_api_client::store::read_project_from_file(&access.path, key));
        let body = serde_json::to_vec(&serde_json::json!({ "scope": current, "project": project }))
            .unwrap_or_else(|_| json_error_body("Failed to serialize requests"));
        return build_http_response(200, "OK", json, cors, &body);
    }
    if content_length > MAX_BODY_BYTES {
        return build_http_response(
            413,
            "Payload Too Large",
            json,
            cors,
            &json_error_body("Request payload too large"),
        );
    }
    let Some(raw) = read_exact_body(stream, body_prefix, content_length).await else {
        return build_http_response(
            400,
            "Bad Request",
            json,
            cors,
            &json_error_body("Incomplete request body"),
        );
    };
    let save = match serde_json::from_slice::<SaveRequests>(&raw) {
        Ok(save) => save,
        Err(err) => {
            return build_http_response(
                400,
                "Bad Request",
                json,
                cors,
                &json_error_body(&format!("Invalid requests payload: {err}")),
            );
        }
    };
    let held = access
        .scope
        .lock()
        .unwrap_or_else(|poison| poison.into_inner())
        .held
        .contains(&save.scope);
    if !held {
        return build_http_response(
            409,
            "Conflict",
            json,
            cors,
            &json_error_body("Requests scope is not this panel's project"),
        );
    }
    match conn_api_client::store::write_project_to_file(
        &access.path,
        &save.scope,
        save.base.as_ref(),
        save.project,
    ) {
        Ok(merged) => {
            let body = serde_json::to_vec(&serde_json::json!({ "ok": true, "project": merged }))
                .unwrap_or_else(|_| json_error_body("Failed to serialize requests"));
            build_http_response(200, "OK", json, cors, &body)
        }
        Err(err) => build_http_response(
            500,
            "Internal Server Error",
            json,
            cors,
            &json_error_body(&format!("Could not save requests: {err}")),
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn allowed_origin_matches_only_local_loopback_hosts() {
        let empty = HashSet::new();
        assert!(
            is_allowed_origin("http://localhost:5181", &empty),
            "localhost with port is allowed"
        );
        assert!(
            is_allowed_origin("http://127.0.0.1:5181", &empty),
            "127.0.0.1 with port is allowed"
        );
        assert!(
            is_allowed_origin("http://localhost", &empty),
            "bare localhost is allowed"
        );
        assert!(
            is_allowed_origin("http://[::1]:5181", &empty),
            "IPv6 loopback is allowed"
        );
        assert!(
            !is_allowed_origin("http://localhost.evil.com:5181", &empty),
            "lookalike host is rejected"
        );
        assert!(
            !is_allowed_origin("https://example.com", &empty),
            "remote https origin is rejected"
        );
        assert!(
            !is_allowed_origin("http://127.0.0.1:99999", &empty),
            "out-of-range port is rejected"
        );

        let mut orbit_origin = HashSet::new();
        orbit_origin.insert("https://orbit-panel.test".to_owned());
        assert!(
            is_allowed_origin("https://orbit-panel.test", &orbit_origin),
            "explicitly registered Orbit panel origin is allowed"
        );
        assert!(
            !is_allowed_origin("https://other.test", &orbit_origin),
            "other origins remain rejected"
        );
    }

    #[cfg(feature = "panel-api")]
    #[test]
    fn orbit_gateway_requests_drop_routing_headers() {
        use conn_api_client::ApiHeader;
        let mut headers = vec![
            ApiHeader::new("Accept", "application/json"),
            ApiHeader::new(" Host ", "evil.example"),
            ApiHeader::new(":authority", "evil.example"),
            ApiHeader::new("Origin", "https://orbit-panel.test"),
            ApiHeader::new("Referer", "https://orbit-panel.test/"),
            ApiHeader::new("Forwarded", "host=evil.example"),
            ApiHeader::new("X-Forwarded-Host", "evil.example"),
            ApiHeader::new("x-forwarded-for", "10.0.0.1"),
            ApiHeader::new("X-Request-Id", "abc"),
        ];
        strip_orbit_gateway_routing_headers(&mut headers);
        let names: Vec<&str> = headers.iter().map(|h| h.name.as_str()).collect();
        assert_eq!(names, ["Accept", "X-Request-Id"]);
    }

    #[test]
    fn orbit_gateway_url_policy_allows_only_gateway_api_v1() {
        assert!(is_allowed_orbit_gateway_url(
            "https://gateway.orbit/api/v1/nodes"
        ));
        assert!(is_allowed_orbit_gateway_url(
            "https://gateway.orbit/api/v1/processes/12/logs?lines=100"
        ));
        assert!(is_allowed_orbit_gateway_url(
            "https://GATEWAY.ORBIT/api/v1/broadcasting/auth"
        ));
        assert!(is_allowed_orbit_gateway_url(
            "https://gateway.orbit/api/v1/nodes?x=1"
        ));
        for bypass in [
            "https://gateway.orbit/api/v1/..%2f..%2fadmin",
            "https://gateway.orbit/api/v1/..%2F..%2Fadmin",
            "https://gateway.orbit/api/v1/%2e%2e/x",
            "https://gateway.orbit/api/v1/%2E%2e/x",
            "https://gateway.orbit/api/v1/.%2e/x",
            "https://gateway.orbit/api/v1/%2e/x",
            "https://gateway.orbit/api/v1/..%5c",
            "https://gateway.orbit/api/v1/..%5Cadmin",
            "https://gateway.orbit/api/v1/nodes%2f..%2f..%2fadmin",
            "https://gateway.orbit/api/v1/bad%zz",
        ] {
            assert!(!is_allowed_orbit_gateway_url(bypass), "{bypass}");
        }

        assert!(!is_allowed_orbit_gateway_url(
            "http://gateway.orbit/api/v1/nodes"
        ));
        assert!(!is_allowed_orbit_gateway_url(
            "https://gateway.orbit:8443/api/v1/nodes"
        ));
        assert!(!is_allowed_orbit_gateway_url(
            "https://user:pass@gateway.orbit/api/v1/nodes"
        ));
        assert!(!is_allowed_orbit_gateway_url(
            "https://gateway.orbit/api/v1/../admin"
        ));
        assert!(!is_allowed_orbit_gateway_url("https://gateway.orbit/"));
        assert!(!is_allowed_orbit_gateway_url(
            "https://evil.orbit/api/v1/nodes"
        ));
        assert!(!is_allowed_orbit_gateway_url(
            "http://127.0.0.1:3773/health"
        ));
        assert!(!is_allowed_orbit_gateway_url(
            "https://example.com/api/v1/nodes"
        ));
    }

    #[test]
    fn content_types_match_common_web_assets() {
        assert_eq!(
            content_type_for_path(Path::new("index.html")),
            "text/html; charset=utf-8"
        );
        assert_eq!(
            content_type_for_path(Path::new("assets/app.js")),
            "application/javascript; charset=utf-8"
        );
        assert_eq!(
            content_type_for_path(Path::new("assets/app.css")),
            "text/css; charset=utf-8"
        );
        assert_eq!(
            content_type_for_path(Path::new("logo.svg")),
            "image/svg+xml"
        );
        assert_eq!(content_type_for_path(Path::new("icon.png")), "image/png");
        assert_eq!(
            content_type_for_path(Path::new("manifest.json")),
            "application/json; charset=utf-8"
        );
        assert_eq!(content_type_for_path(Path::new("font.woff2")), "font/woff2");
    }

    #[test]
    fn web_bridge_serves_static_addon_files_and_blocks_traversal() {
        let temp = TempDir::new().expect("tempdir");
        let outside_secret = temp.path().join("secret.txt");
        fs::write(&outside_secret, "TOP SECRET").expect("write secret");

        let addon_root = temp.path().join("my-addon");
        fs::create_dir_all(addon_root.join("dist/assets")).expect("create dist/assets");
        fs::write(
            addon_root.join("dist/index.html"),
            "<!doctype html><h1>Hello Addon</h1>",
        )
        .expect("write index.html");
        fs::write(
            addon_root.join("dist/assets/main.js"),
            "console.log('addon');",
        )
        .expect("write main.js");
        fs::write(addon_root.join("dist/assets/style.css"), "body{margin:0;}")
            .expect("write style.css");

        #[cfg(unix)]
        std::os::unix::fs::symlink(&outside_secret, addon_root.join("dist/leak.txt"))
            .expect("create escaping symlink");

        let mut static_roots = HashMap::new();
        static_roots.insert(
            "my-addon".to_owned(),
            StaticAddonRoot {
                root_dir: fs::canonicalize(&addon_root).expect("canonical root"),
                entry_rel_path: "dist/index.html".to_owned(),
            },
        );
        let bridge = WebBridge::start_with_config(WebBridgeConfig {
            orbit_panel: false,
            static_roots,
            capabilities: HashSet::new(), // no api.send capability
            allowed_origins: HashSet::new(),
            requests_store: None,
            requests_origin: None,
        })
        .expect("start bridge");

        let result: Result<(), String> = crate::live::RT.block_on(async {
            let client = reqwest::Client::new();

            // 1. GET /panels/<id>/ -> serves entry HTML
            let root_res = client
                .get(format!("{}/panels/my-addon/", bridge.url()))
                .send()
                .await
                .map_err(|e| format!("root fetch failed: {e}"))?;
            assert_eq!(root_res.status().as_u16(), 200);
            assert_eq!(
                root_res
                    .headers()
                    .get("content-type")
                    .and_then(|v| v.to_str().ok()),
                Some("text/html; charset=utf-8")
            );
            let html = root_res.text().await.map_err(|e| e.to_string())?;
            assert!(html.contains("Hello Addon"));

            // 2. GET /panels/<id>/dist/assets/main.js -> JS content-type
            let js_res = client
                .get(format!(
                    "{}/panels/my-addon/dist/assets/main.js",
                    bridge.url()
                ))
                .send()
                .await
                .map_err(|e| format!("js fetch failed: {e}"))?;
            assert_eq!(js_res.status().as_u16(), 200);
            assert_eq!(
                js_res
                    .headers()
                    .get("content-type")
                    .and_then(|v| v.to_str().ok()),
                Some("application/javascript; charset=utf-8")
            );

            // 3. Relative-to-entry asset lookup: /panels/<id>/assets/style.css -> dist/assets/style.css
            let css_res = client
                .get(format!("{}/panels/my-addon/assets/style.css", bridge.url()))
                .send()
                .await
                .map_err(|e| format!("css fetch failed: {e}"))?;
            assert_eq!(css_res.status().as_u16(), 200);
            assert_eq!(
                css_res
                    .headers()
                    .get("content-type")
                    .and_then(|v| v.to_str().ok()),
                Some("text/css; charset=utf-8")
            );

            // 4. Raw HTTP traversal attempts (bypassing client URL normalization) -> 403
            for bad_path in [
                "/panels/my-addon/../../secret.txt",
                "/panels/my-addon/%2e%2e/secret.txt",
            ] {
                let mut raw_stream = TcpStream::connect((Ipv4Addr::LOCALHOST, bridge.port))
                    .await
                    .map_err(|e| format!("raw connect failed: {e}"))?;
                let req = format!(
                    "GET {bad_path} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n"
                );
                raw_stream
                    .write_all(req.as_bytes())
                    .await
                    .map_err(|e| format!("raw write failed: {e}"))?;
                let mut resp_bytes = Vec::new();
                raw_stream
                    .read_to_end(&mut resp_bytes)
                    .await
                    .map_err(|e| format!("raw read failed: {e}"))?;
                let resp_str = String::from_utf8_lossy(&resp_bytes);
                assert!(
                    resp_str.starts_with("HTTP/1.1 403 "),
                    "traversal path `{bad_path}` must return 403, got: {resp_str}"
                );
            }

            // 5. Symlink escaping root -> 403
            #[cfg(unix)]
            {
                let symlink_res = client
                    .get(format!("{}/panels/my-addon/dist/leak.txt", bridge.url()))
                    .send()
                    .await
                    .map_err(|e| format!("symlink fetch failed: {e}"))?;
                assert_eq!(
                    symlink_res.status().as_u16(),
                    403,
                    "symlink escaping add-on root must return 403"
                );
            }

            // 6. Unknown add-on -> 404
            let unknown_res = client
                .get(format!("{}/panels/does-not-exist/", bridge.url()))
                .send()
                .await
                .map_err(|e| format!("unknown fetch failed: {e}"))?;
            assert_eq!(unknown_res.status().as_u16(), 404);

            // 7. POST /api/send with valid bearer token but missing `api.send` capability -> 403
            let no_cap_res = client
                .post(format!("{}/api/send", bridge.url()))
                .header("Authorization", format!("Bearer {}", bridge.token()))
                .json(&serde_json::json!({
                    "method": "GET",
                    "url": "http://127.0.0.1:1/",
                    "headers": [],
                    "body": null
                }))
                .send()
                .await
                .map_err(|e| format!("no-cap send failed: {e}"))?;
            assert_eq!(
                no_cap_res.status().as_u16(),
                403,
                "missing api.send capability must return 403"
            );

            Ok(())
        });

        assert!(result.is_ok(), "static server test failed: {result:?}");
    }

    #[cfg(feature = "panel-api")]
    #[test]
    fn web_bridge_auth_and_local_http_execution() {
        let Ok(bridge) = WebBridge::start() else {
            panic!("web bridge should bind loopback");
        };
        assert_eq!(
            bridge.token().len(),
            64,
            "32 random bytes encode as 64 hex chars"
        );

        let result: Result<(), String> = crate::live::RT.block_on(async {
            let client = reqwest::Client::new();
            let health_url = format!("{}/health", bridge.url());
            let send_url = format!("{}/api/send", bridge.url());

            // 1. Missing bearer token -> 401
            let unauth = client
                .get(&health_url)
                .send()
                .await
                .map_err(|e| format!("unauth health failed: {e}"))?;
            assert_eq!(
                unauth.status().as_u16(),
                401,
                "missing bearer token must return 401"
            );

            // 2. Wrong bearer token -> 401
            let wrong = client
                .post(&send_url)
                .header("Authorization", "Bearer deadbeef")
                .header("Origin", "http://localhost:5181")
                .json(&serde_json::json!({
                    "method": "GET",
                    "url": "http://127.0.0.1:1/",
                    "headers": [],
                    "body": null
                }))
                .send()
                .await
                .map_err(|e| format!("wrong-token request failed: {e}"))?;
            assert_eq!(
                wrong.status().as_u16(),
                401,
                "wrong bearer token must return 401"
            );
            assert_eq!(
                wrong
                    .headers()
                    .get("access-control-allow-origin")
                    .and_then(|v| v.to_str().ok()),
                Some("http://localhost:5181"),
                "allowed origin receives CORS header even on 401"
            );

            // 3. Valid bearer token on /health -> 200
            let health = client
                .get(&health_url)
                .header("Authorization", format!("Bearer {}", bridge.token()))
                .send()
                .await
                .map_err(|e| format!("auth health failed: {e}"))?;
            assert_eq!(
                health.status().as_u16(),
                200,
                "valid bearer token on /health returns 200"
            );

            // 4. Spin up a local echo target server and execute a real POST /api/send through conn-api-client
            let target_listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
                .await
                .map_err(|e| format!("target bind failed: {e}"))?;
            let target_port = target_listener
                .local_addr()
                .map_err(|e| format!("target addr failed: {e}"))?
                .port();

            let target_task = tokio::spawn(async move {
                if let Ok((mut sock, _)) = target_listener.accept().await {
                    let mut req_buf = [0_u8; 4096];
                    let _ = sock.read(&mut req_buf).await;
                    let payload = r#"{"greeting":"hello from local target"}"#;
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\n\
                         Content-Type: application/json\r\n\
                         X-Spike-Echo: ok\r\n\
                         Content-Length: {}\r\n\
                         Connection: close\r\n\r\n{payload}",
                        payload.len()
                    );
                    let _ = sock.write_all(resp.as_bytes()).await;
                    let _ = sock.shutdown().await;
                }
            });

            let send_res = client
                .post(&send_url)
                .header("Authorization", format!("Bearer {}", bridge.token()))
                .header("Origin", "http://localhost:5181")
                .json(&serde_json::json!({
                    "method": "GET",
                    "url": format!("http://127.0.0.1:{target_port}/ping"),
                    "headers": [{ "name": "Accept", "value": "application/json" }],
                    "body": null
                }))
                .send()
                .await
                .map_err(|e| format!("bridge /api/send failed: {e}"))?;

            assert_eq!(
                send_res.status().as_u16(),
                200,
                "valid token on /api/send returns 200"
            );
            let parsed: conn_api_client::ApiResponse = send_res
                .json()
                .await
                .map_err(|e| format!("decode ApiResponse failed: {e}"))?;
            assert_eq!(parsed.error, None, "no transport error");
            assert_eq!(parsed.status, 200, "target HTTP 200 propagated");
            assert_eq!(
                parsed.body, r#"{"greeting":"hello from local target"}"#,
                "target response body matches"
            );
            assert_eq!(
                parsed.header("x-spike-echo"),
                Some("ok"),
                "target response headers preserved"
            );

            let _ = target_task.await;
            Ok(())
        });

        assert!(result.is_ok(), "bridge test failed: {result:?}");
    }

    #[cfg(feature = "panel-api")]
    #[test]
    fn nodes_relay_requires_the_mounted_orbit_panel_bearer_origin_and_capability() {
        let origin = "https://panel-dev.orbit-panel.test:5173";
        for (is_orbit, has_grant, permitted) in [
            (true, true, true),
            (false, true, false),
            (true, false, false),
        ] {
            let bridge = WebBridge::start_with_config(WebBridgeConfig {
                orbit_panel: is_orbit,
                static_roots: HashMap::new(),
                capabilities: if has_grant {
                    HashSet::from([CAPABILITY_ORBIT_GATEWAY.to_owned()])
                } else {
                    HashSet::new()
                },
                allowed_origins: HashSet::from([origin.to_owned()]),
                requests_store: None,
                requests_origin: None,
            })
            .unwrap();
            crate::live::RT.block_on(async {
                let client = reqwest::Client::new();
                let url = format!("{}/api/desktop-nodes", bridge.url());
                let get =
                    |origin: &str| client.get(format!("{url}/status")).header("Origin", origin);
                assert_eq!(get(origin).send().await.unwrap().status(), 401);
                assert_eq!(
                    get("https://elsewhere.test")
                        .bearer_auth(bridge.token())
                        .send()
                        .await
                        .unwrap()
                        .status(),
                    403
                );
                assert_eq!(
                    client
                        .get(format!("{url}/status"))
                        .bearer_auth(bridge.token())
                        .send()
                        .await
                        .unwrap()
                        .status(),
                    403
                );
                let r = get(origin)
                    .bearer_auth(bridge.token())
                    .send()
                    .await
                    .unwrap();
                if !permitted {
                    assert_eq!(r.status(), 403);
                    return;
                }
                assert_eq!(
                    r.json::<serde_json::Value>().await.unwrap()["state"],
                    "detached"
                );
                let select = || {
                    client
                        .post(format!("{url}/select"))
                        .header("Origin", origin)
                        .bearer_auth(bridge.token())
                        .json(&serde_json::json!({"projectId":89,"instanceId":4197}))
                };
                assert_eq!(select().send().await.unwrap().status(), 403);
                bridge.nodes.as_ref().unwrap().user_input();
                assert_eq!(
                    select()
                        .send()
                        .await
                        .unwrap()
                        .json::<serde_json::Value>()
                        .await
                        .unwrap()["state"],
                    "awaitingBrowser"
                );
                let detach = || {
                    client
                        .post(format!("{url}/detach"))
                        .header("Origin", origin)
                        .bearer_auth(bridge.token())
                };
                for invalid in ["", "null", "[]", r#"{"extra":true}"#, "{broken"] {
                    assert_eq!(detach().body(invalid).send().await.unwrap().status(), 400);
                }
                assert_eq!(
                    detach()
                        .body(" ".repeat(513))
                        .send()
                        .await
                        .unwrap()
                        .status(),
                    413
                );
                assert_eq!(
                    get(origin)
                        .bearer_auth(bridge.token())
                        .send()
                        .await
                        .unwrap()
                        .json::<serde_json::Value>()
                        .await
                        .unwrap()["state"],
                    "awaitingBrowser"
                );
                let detached = detach().body("{}").send().await.unwrap();
                assert_eq!(detached.status(), 200);
                let status = detached.json::<serde_json::Value>().await.unwrap();
                assert_eq!(status["state"], "detached");
                assert_eq!(status["reason"], "Detached");
                assert!(status["selectionId"].is_null());
            });
        }
    }

    #[cfg(feature = "panel-api")]
    #[test]
    fn orbit_gateway_capability_restricts_targets_and_allows_panel_cors_origin() {
        let mut capabilities = HashSet::new();
        capabilities.insert(CAPABILITY_ORBIT_GATEWAY.to_owned());
        let mut allowed_origins = HashSet::new();
        allowed_origins.insert("https://orbit-panel.test".to_owned());

        let bridge = WebBridge::start_with_config(WebBridgeConfig {
            orbit_panel: false,
            static_roots: HashMap::new(),
            capabilities,
            allowed_origins,
            requests_store: None,
            requests_origin: None,
        })
        .expect("start scoped orbit.gateway bridge");

        let result: Result<(), String> = crate::live::RT.block_on(async {
            let client = reqwest::Client::new();
            let send_url = format!("{}/api/send", bridge.url());

            // 1. CORS preflight accepts the panel's exact Orbit origin and rejects others.
            let ok_preflight = client
                .request(reqwest::Method::OPTIONS, &send_url)
                .header("Origin", "https://orbit-panel.test")
                .send()
                .await
                .map_err(|e| format!("ok preflight failed: {e}"))?;
            assert_eq!(ok_preflight.status().as_u16(), 204);
            assert_eq!(
                ok_preflight
                    .headers()
                    .get("access-control-allow-origin")
                    .and_then(|v| v.to_str().ok()),
                Some("https://orbit-panel.test")
            );

            let bad_preflight = client
                .request(reqwest::Method::OPTIONS, &send_url)
                .header("Origin", "https://evil.test")
                .send()
                .await
                .map_err(|e| format!("bad preflight failed: {e}"))?;
            assert_eq!(bad_preflight.status().as_u16(), 403);

            // 2. Non-gateway target URLs are refused with 403 even with a valid bearer token.
            for forbidden_url in [
                "http://127.0.0.1:3773/health",
                "https://example.com/api/v1/nodes",
                "https://gateway.orbit/api/v1/../admin",
            ] {
                let res = client
                    .post(&send_url)
                    .header("Authorization", format!("Bearer {}", bridge.token()))
                    .header("Origin", "https://orbit-panel.test")
                    .json(&serde_json::json!({
                        "method": "GET",
                        "url": forbidden_url,
                        "headers": [],
                        "body": null
                    }))
                    .send()
                    .await
                    .map_err(|e| format!("forbidden send failed: {e}"))?;
                assert_eq!(
                    res.status().as_u16(),
                    403,
                    "orbit.gateway must reject {forbidden_url}"
                );
            }
            Ok(())
        });

        assert!(
            result.is_ok(),
            "orbit.gateway bridge test failed: {result:?}"
        );
    }

    #[cfg(feature = "panel-api")]
    #[test]
    fn requests_reach_only_the_hosts_project_and_only_with_a_requests_store() {
        use conn_api_client::store::{ApiRequestStore, read_project_from_file};
        let temp = TempDir::new().expect("tempdir");
        let path = temp.path().join("api-requests.json");
        // An upgraded profile: the native panel's file, keyed by project id, as it was saved.
        let native = r#"{"state":{"byProjectKey":{"proj-a":{"requests":[{"id":"req00001","method":"POST","url":"https://a.test/items","headers":[{"id":"hdr00001","name":"Accept","value":"application/json","enabled":true}],"body":"{}"}],"selectedId":"req00001"},"proj-b":{"requests":[{"id":"req00002","method":"GET","url":"https://b.test/","headers":[],"body":""}],"selectedId":"req00002"}}},"version":1}"#;
        fs::write(&path, native).expect("seed native file");

        let mut capabilities = HashSet::new();
        capabilities.insert(CAPABILITY_API_SEND.to_owned());
        let trusted = WebBridge::start_with_config(WebBridgeConfig {
            capabilities: capabilities.clone(),
            requests_store: Some(path.clone()),
            ..WebBridgeConfig::default()
        })
        .expect("trusted bridge");
        let foreign = WebBridge::start_with_config(WebBridgeConfig {
            capabilities,
            ..WebBridgeConfig::default()
        })
        .expect("foreign bridge");
        foreign.set_requests_scope(Some("proj-a"));

        let result: Result<(), String> = crate::live::RT.block_on(async {
            let client = reqwest::Client::new();
            let get = |bridge: &WebBridge, token: &str| {
                client
                    .get(format!("{}/api/requests", bridge.url()))
                    .header("Authorization", format!("Bearer {token}"))
                    .send()
            };
            let post = |bridge: &WebBridge, body: serde_json::Value| {
                client
                    .post(format!("{}/api/requests", bridge.url()))
                    .header("Authorization", format!("Bearer {}", bridge.token()))
                    .json(&body)
                    .send()
            };
            let status = |r: Result<reqwest::Response, reqwest::Error>| {
                r.map(|r| r.status().as_u16()).map_err(|e| e.to_string())
            };

            // A bridge without a requests store (any other add-on) has no such endpoint.
            if status(get(&foreign, foreign.token()).await)? != 404 {
                return Err("foreign bridge read saved requests".into());
            }
            // A wrong token is refused.
            if status(get(&trusted, "0".repeat(64).as_str()).await)? != 401 {
                return Err("wrong token read saved requests".into());
            }
            // Projectless: no scope, no requests.
            let body: serde_json::Value = get(&trusted, trusted.token())
                .await
                .map_err(|e| e.to_string())?
                .json()
                .await
                .map_err(|e| e.to_string())?;
            if body != serde_json::json!({ "scope": null, "project": null }) {
                return Err(format!("projectless read {body}"));
            }

            let other_origin = client
                .get(format!("{}/api/requests", trusted.url()))
                .header("Authorization", format!("Bearer {}", trusted.token()))
                .header("Origin", "http://127.0.0.1:5182")
                .send()
                .await;
            if status(other_origin)? != 403 {
                return Err("another loopback origin read saved requests".into());
            }

            trusted.set_requests_scope(Some("proj-a"));
            let body: serde_json::Value = get(&trusted, trusted.token())
                .await
                .map_err(|e| e.to_string())?
                .json()
                .await
                .map_err(|e| e.to_string())?;
            if body["scope"] != "proj-a" || body["project"]["requests"][0]["id"] != "req00001" {
                return Err(format!("existing request not visible: {body}"));
            }

            // A project this host never showed cannot be written.
            let stray = serde_json::json!({ "scope": "proj-b", "project": { "requests": [], "selectedId": null } });
            if status(post(&trusted, stray.clone()).await)? != 409 {
                return Err("wrote a project the host never showed".into());
            }

            let mut edited = body["project"].clone();
            edited["requests"][0]["url"] = "https://a.test/items/edited".into();
            let save = serde_json::json!({ "scope": "proj-a", "project": edited });
            // Switch away first: the flush for the project just left still lands there.
            trusted.set_requests_scope(Some("proj-b"));
            if status(post(&trusted, save).await)? != 200 {
                return Err("flush after switch refused".into());
            }
            let body: serde_json::Value = get(&trusted, trusted.token())
                .await
                .map_err(|e| e.to_string())?
                .json()
                .await
                .map_err(|e| e.to_string())?;
            if body["scope"] != "proj-b" || body["project"]["requests"][0]["id"] != "req00002" {
                return Err(format!("scopes bled: {body}"));
            }
            Ok(())
        });
        assert!(result.is_ok(), "requests bridge test failed: {result:?}");

        let a = read_project_from_file(&path, "proj-a").expect("proj-a kept");
        assert_eq!(a.requests[0].id, "req00001", "request id preserved");
        assert_eq!(
            a.requests[0].url, "https://a.test/items/edited",
            "edit saved"
        );
        assert_eq!(
            a.requests[0].headers[0].id, "hdr00001",
            "header row id preserved"
        );
        let reread =
            ApiRequestStore::from_persisted_json(&fs::read_to_string(&path).expect("read"))
                .expect("still the native format");
        assert_eq!(reread.by_project_key.len(), 2, "proj-b untouched");
    }
}
