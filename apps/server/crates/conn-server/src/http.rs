//! HTTP routes: the environment descriptor, pairing and auth, and the `/ws` upgrade.
//! Shapes follow `packages/contracts/src/environmentHttp.ts` and `auth.ts`.

pub mod controllers;
pub mod middleware;

use std::{collections::HashMap, sync::Arc, time::Duration};

use axum::{
    Json, Router,
    extract::{Query, Request, State},
    http::{HeaderMap, HeaderValue, Method, StatusCode, header},
    middleware::{self as axum_middleware, Next},
    response::{IntoResponse, Response},
    routing::get,
};
use serde_json::{Value, json};

use conn_engine::Engine;

use crate::{
    auth::{self, AccessChange, AuthStore, Principal},
    session::{self, SessionOptions},
    table::{CallContext, MethodTable},
};

pub const ORCHESTRATION_PROTOCOL_VERSION: u32 = 2;
const ORCHESTRATION_PROTOCOL_QUERY_PARAM: &str = "orchestrationProtocol";
/// The largest client message `/ws` accepts.
pub const MAX_MESSAGE_BYTES: usize = 16 * 1024 * 1024;

#[derive(Clone)]
pub struct AppState {
    pub table: Arc<MethodTable>,
    pub auth: Arc<AuthStore>,
    /// `ExecutionEnvironmentDescriptor`, current after each reload (`crate::reload`).
    pub descriptor: tokio::sync::watch::Receiver<Value>,
    /// Backs the orchestration snapshot routes; without it they answer 404.
    pub engine: Option<Arc<dyn Engine>>,
    /// The services the method table was built from, for the routes in `routes/`.
    pub deps: crate::methods::Deps,
}

impl std::fmt::Debug for AppState {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AppState")
            .field("table", &self.table)
            .field("auth", &self.auth)
            .field("descriptor", &self.descriptor)
            .field("deps", &self.deps)
            .finish_non_exhaustive()
    }
}

pub fn router(state: AppState) -> Router {
    let (laravel_router, extra_routes) = match state.deps.laravel_app.as_ref() {
        Some(app) => {
            app.attach_state(state.clone());
            (app.router(), app.extra_routes())
        }
        None => (
            crate::laravel_app::router_for_state(state.clone()),
            Arc::from([]),
        ),
    };
    // Raw Axum streaming/specialized routes match first; all standard REST routes are served by
    // the embedded Laravel router. CORS wraps the combined outermost router so every route
    // (including Laravel routes and OPTIONS preflight) receives identical CORS headers.
    Router::new()
        .route("/ws", get(ws))
        .merge(crate::routes::router())
        .with_state(state)
        .fallback_service(laravel_router.layer(axum_middleware::from_fn_with_state(
            extra_routes,
            laravel_parity,
        )))
        .layer(axum_middleware::from_fn(cors))
}

/// Original `x-forwarded-proto` header captured before Laravel's `TrustProxies` runs.
///
/// Preserves `origin/main` unconditional `X-Forwarded-Proto` parity across reverse proxies and
/// `oneshot` unit tests where `ConnectInfo<SocketAddr>` is absent.
#[derive(Clone, Debug)]
pub struct ForwardedProto(pub(crate) Option<String>);

/// Preserves exact Axum path matching, empty `404` fallback, and `405 Method Not Allowed`
/// empty-body semantics for routes served by the embedded Laravel router:
/// - Short-circuits any path not registered in [`controllers::register_routes`] (including
///   non-root trailing slashes like `/health/`) with an empty `404` so unmatched requests never
///   reach Laravel's `ServeDir` (`<state-dir>/public`) or HTML 404 renderer.
/// - Captures `x-forwarded-proto` before Laravel's `TrustProxies` runs.
/// - Strips Laravel's negotiated error body on `405`, preserving the `Allow` header.
async fn laravel_parity(
    State(extra_routes): State<Arc<[String]>>,
    mut request: Request,
    next: Next,
) -> Response {
    let path = request.uri().path();
    if !controllers::is_registered_path(path) && !extra_routes.iter().any(|uri| uri == path) {
        return StatusCode::NOT_FOUND.into_response();
    }
    let forwarded_proto = request
        .headers()
        .get("x-forwarded-proto")
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned);
    request
        .extensions_mut()
        .insert(ForwardedProto(forwarded_proto));
    let response = next.run(request).await;
    if response.status() == StatusCode::METHOD_NOT_ALLOWED {
        let mut empty = StatusCode::METHOD_NOT_ALLOWED.into_response();
        if let Some(allow) = response.headers().get(header::ALLOW) {
            empty.headers_mut().insert(header::ALLOW, allow.clone());
        }
        return empty;
    }
    response
}

/// Packaged T3 allows any origin: credentials are bearer tokens, never cookies.
async fn cors(request: Request, next: Next) -> Response {
    let mut response = if request.method() == Method::OPTIONS {
        StatusCode::NO_CONTENT.into_response()
    } else {
        next.run(request).await
    };
    let headers = response.headers_mut();
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_ORIGIN,
        HeaderValue::from_static("*"),
    );
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_METHODS,
        HeaderValue::from_static("GET, POST, OPTIONS"),
    );
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_HEADERS,
        HeaderValue::from_static(
            "authorization, b3, traceparent, content-type, dpop, x-t3-orchestration-protocol",
        ),
    );
    headers.insert(
        header::ACCESS_CONTROL_MAX_AGE,
        HeaderValue::from_static("600"),
    );
    response
}

/// The bearer session behind a request, or the 401/500 refusing it (sync, for blocking tasks).
fn authenticated_blocking(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<Principal, Box<Response>> {
    let Some(token) = bearer(headers) else {
        return Err(Box::new(auth_invalid("missing_credential")));
    };
    match state.auth.authenticate_bearer(token) {
        Ok(Some(principal)) => Ok(principal),
        Ok(None) => Err(Box::new(auth_invalid("invalid_credential"))),
        Err(error) => {
            eprintln!("conn-server: bearer auth check failed: {error}");
            Err(Box::new(internal_reason("auth_verification_failed")))
        }
    }
}

/// The bearer session behind a request that needs `scope` (sync, for blocking tasks).
pub(crate) fn require_scope_blocking(
    state: &AppState,
    headers: &HeaderMap,
    scope: &str,
) -> Result<Principal, Box<Response>> {
    let principal = authenticated_blocking(state, headers)?;
    if !principal.has_scope(scope) {
        return Err(Box::new(scope_required(scope)));
    }
    Ok(principal)
}

/// `EnvironmentScopeRequiredError`, 403.
pub(crate) fn scope_required(scope: &str) -> Response {
    Json(scope_required_body(scope)).with_status(StatusCode::FORBIDDEN)
}

fn scope_required_body(scope: &str) -> Value {
    json!({
        "_tag": "EnvironmentScopeRequiredError",
        "code": "insufficient_scope",
        "requiredScope": auth::legacy_parent(scope),
        "requiredPermission": scope,
        "traceId": trace_id(),
    })
}

pub(crate) fn internal(reason: &str, error: std::io::Error) -> Response {
    eprintln!("conn-server: {reason}: {error}");
    Json(json!({
        "_tag": "EnvironmentInternalError",
        "code": "internal_error",
        "reason": reason,
        "traceId": trace_id(),
    }))
    .with_status(StatusCode::INTERNAL_SERVER_ERROR)
}

pub(crate) fn error_invalid() -> Response {
    error(
        StatusCode::BAD_REQUEST,
        "EnvironmentRequestInvalidError",
        "invalid_request",
        "invalid_command",
    )
}

/// `EnvironmentInternalError`, 500. The cause goes to the log, never to the client.
pub(crate) fn internal_reason(reason: &str) -> Response {
    error(
        StatusCode::INTERNAL_SERVER_ERROR,
        "EnvironmentInternalError",
        "internal_error",
        reason,
    )
}

async fn ws(
    upgrade: yawc::IncomingUpgrade,
    State(state): State<AppState>,
    Query(query): Query<HashMap<String, String>>,
    headers: HeaderMap,
) -> Response {
    if query
        .get(ORCHESTRATION_PROTOCOL_QUERY_PARAM)
        .map(String::as_str)
        != Some("2")
    {
        return Json(json!({
            "code": "orchestration_protocol_incompatible",
            "message": format!("Update this client to one that supports orchestration protocol {ORCHESTRATION_PROTOCOL_VERSION}."),
            "orchestrationProtocolVersion": ORCHESTRATION_PROTOCOL_VERSION,
        }))
        .with_status(StatusCode::UPGRADE_REQUIRED);
    }
    let principal = match authenticate_upgrade(&state, &query, &headers, "rpc").await {
        Ok(Some(principal)) => principal,
        Ok(None) => {
            let reason =
                if query.contains_key("wsTicket") || headers.contains_key(header::AUTHORIZATION) {
                    "invalid_credential"
                } else {
                    "missing_credential"
                };
            return auth_invalid(reason);
        }
        Err(response) => return *response,
    };
    let session_id = principal.session_id.clone();
    let options = SessionOptions {
        frame_parts: query.contains_key(conn_ws::frame_parts::QUERY_PARAM),
        max_message_bytes: MAX_MESSAGE_BYTES,
        context: CallContext {
            headers: Vec::new(),
            principal: Some(Arc::new(principal)),
            ..CallContext::default()
        },
        gate: None,
    };
    let table = state.table.clone();
    let auth = state.auth;
    let Ok((response, socket)) = upgrade.upgrade(session::deflate_options(MAX_MESSAGE_BYTES))
    else {
        return error_invalid();
    };
    tokio::spawn(async move {
        let Ok(socket) = socket.await else { return };
        let _connected = auth.connect(&session_id);
        // A revoked session loses its open sockets at once, as with the T3 server.
        tokio::select! {
            _ = session::run(socket, table, options) => {}
            _ = revoked(&auth, &session_id) => {}
        }
    });
    response.into_response()
}

/// A periodic check that never catches up. tokio's default (`Burst`) fires every missed tick
/// back to back: after a 3-day container freeze, 8,640 checks at once for a 30 s period.
pub(crate) fn check_every(period: Duration) -> tokio::time::Interval {
    let mut interval = tokio::time::interval(period);
    interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    interval
}

/// Resolves once `session_id` is revoked or expires, here or by another process (the CLI).
pub(crate) async fn revoked(auth: &Arc<AuthStore>, session_id: &str) {
    let mut changes = auth.subscribe();
    let mut check = check_every(Duration::from_secs(30));
    let session_active = || {
        let id = session_id.to_owned();
        async move {
            match auth.blocking(move |auth| auth.session_active(&id)).await {
                Ok(Ok(active)) => active,
                Ok(Err(error)) => {
                    eprintln!("conn-server: failed to verify active session: {error}");
                    false
                }
                Err(error) => {
                    eprintln!("conn-server: active session check task failed: {error}");
                    false
                }
            }
        }
    };
    loop {
        tokio::select! {
            change = changes.recv() => match change {
                Ok(AccessChange::ClientRemoved(id)) if id == session_id => return,
                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                    if !session_active().await {
                        return;
                    }
                }
                Err(tokio::sync::broadcast::error::RecvError::Closed) => std::future::pending::<()>().await,
                _ => {}
            },
            _ = check.tick() => {
                if !session_active().await {
                    return;
                }
            }
        }
    }
}

/// `authenticateWebSocketUpgrade`: a ticket for the route's scope, else a bearer header.
/// Fails closed with a `500 EnvironmentInternalError` response when the auth store cannot be read.
pub(crate) async fn authenticate_upgrade(
    state: &AppState,
    query: &HashMap<String, String>,
    headers: &HeaderMap,
    scope: &str,
) -> Result<Option<Principal>, Box<Response>> {
    let ticket = query
        .get("wsTicket")
        .map(|t| t.trim())
        .filter(|t| !t.is_empty())
        .map(str::to_owned);
    let bearer_token = ticket
        .is_none()
        .then(|| bearer(headers).map(str::to_owned))
        .flatten();
    if ticket.is_none() && bearer_token.is_none() {
        return Ok(None);
    }
    let scope = scope.to_owned();
    match state
        .auth
        .blocking(move |auth| match ticket {
            Some(ticket) => auth.authenticate_ticket(&ticket, &scope),
            None => match bearer_token {
                Some(t) => auth.authenticate_bearer(&t),
                None => Ok(None),
            },
        })
        .await
    {
        Ok(Ok(principal)) => Ok(principal),
        Ok(Err(error)) => {
            eprintln!("conn-server: websocket upgrade auth failed: {error}");
            Err(Box::new(internal_reason("auth_verification_failed")))
        }
        Err(error) => {
            eprintln!("conn-server: websocket upgrade auth task failed: {error}");
            Err(Box::new(internal_reason("auth_verification_failed")))
        }
    }
}

pub(crate) fn bearer(headers: &HeaderMap) -> Option<&str> {
    let value = headers.get(header::AUTHORIZATION)?.to_str().ok()?;
    let (scheme, token) = value.split_once(' ')?;
    scheme
        .eq_ignore_ascii_case("bearer")
        .then(|| token.trim())
        .filter(|t| !t.is_empty())
}

pub(crate) fn trace_id() -> String {
    auth::random_hex(16)
}

pub(crate) fn auth_invalid(reason: &str) -> Response {
    error(
        StatusCode::UNAUTHORIZED,
        "EnvironmentAuthInvalidError",
        "auth_invalid",
        reason,
    )
}

pub(crate) fn error(status: StatusCode, tag: &str, code: &str, reason: &str) -> Response {
    Json(json!({ "_tag": tag, "code": code, "reason": reason, "traceId": trace_id() }))
        .with_status(status)
}

trait WithStatus {
    fn with_status(self, status: StatusCode) -> Response;
}

impl<T: IntoResponse> WithStatus for T {
    fn with_status(self, status: StatusCode) -> Response {
        (status, self).into_response()
    }
}

#[cfg(test)]
mod tests {
    use crate::auth::ClientInfo;
    use conn_support::time::iso_from_ms;

    /// A thaw after a freeze in which the monotonic clock ran on: one tick, then the period.
    #[tokio::test(flavor = "current_thread", start_paused = true)]
    async fn a_check_fires_once_after_a_long_freeze() {
        let mut check = super::check_every(std::time::Duration::from_secs(30));
        check.tick().await;
        for jump in [10 * 60, 2 * 3600, 3 * 86_400] {
            tokio::time::advance(std::time::Duration::from_secs(jump)).await;
            let mut ticks = 0;
            while tokio::time::timeout(std::time::Duration::ZERO, check.tick())
                .await
                .is_ok()
            {
                ticks += 1;
            }
            assert_eq!(ticks, 1, "after +{jump}s");
        }
    }

    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    use super::*;

    /// Conn desktop's SSH setup reuses a host's server only when `GET /` answers 2xx.
    #[tokio::test]
    async fn the_root_answers_for_the_ssh_readiness_probe() {
        let (addr, _) = serve().await;
        let (status, _) = call(addr, "GET / HTTP/1.1", "").await;
        assert_eq!(status, 200);
    }

    async fn serve() -> (std::net::SocketAddr, Arc<AuthStore>) {
        serve_with(None).await
    }

    async fn serve_with(engine: Option<Arc<dyn Engine>>) -> (std::net::SocketAddr, Arc<AuthStore>) {
        serve_with_deps(engine, Default::default()).await
    }

    async fn serve_with_deps(
        engine: Option<Arc<dyn Engine>>,
        deps: crate::methods::Deps,
    ) -> (std::net::SocketAddr, Arc<AuthStore>) {
        let auth = AuthStore::in_memory();
        let state = AppState {
            table: Arc::new(MethodTable::new()),
            auth: auth.clone(),
            descriptor: crate::environment::fixed_descriptor(crate::environment::descriptor(
                "env-test", "Test", false, None,
            )),
            engine,
            deps,
        };
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, router(state)).await });
        (addr, auth)
    }

    /// A server whose auth store keeps `auth.json` in a temp folder, with `/mcp` served.
    async fn serve_on_disk(dir: &std::path::Path) -> (std::net::SocketAddr, Arc<AuthStore>) {
        let auth = AuthStore::open(dir.join("auth.json")).unwrap();
        let environment = Arc::new(
            crate::environment::Environment::load(dir, None, dir.to_owned(), Default::default())
                .unwrap(),
        );
        let engine: Arc<dyn Engine> = Arc::new(
            conn_engine::SqliteEngine::open(conn_engine::EngineConfig::new(
                dir.join("engine.sqlite"),
            ))
            .unwrap(),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let mut deps = crate::methods::Deps {
            environment: Some(environment),
            engine: Some(engine),
            ..Default::default()
        };
        deps.mcp = crate::routes::mcp::service(&deps, addr);
        let state = AppState {
            table: Arc::new(MethodTable::new()),
            auth: auth.clone(),
            descriptor: crate::environment::fixed_descriptor(crate::environment::descriptor(
                "env-test", "Test", false, None,
            )),
            engine: None,
            deps,
        };
        tokio::spawn(async move { axum::serve(listener, router(state)).await });
        (addr, auth)
    }

    /// How long a 100 ms sleep on this (single) runtime thread takes while `request` runs: a
    /// handler that blocks the thread delays it by as long as it blocks.
    async fn sleep_while(
        addr: std::net::SocketAddr,
        head: &'static str,
        body: &'static str,
    ) -> Duration {
        let request = tokio::spawn(async move { call(addr, head, body).await });
        let started = std::time::Instant::now();
        tokio::time::sleep(Duration::from_millis(100)).await;
        let slept = started.elapsed();
        request.await.unwrap();
        slept
    }

    /// Minting a pairing code writes `auth.json` under its file lock. While another process
    /// holds the lock, the runtime thread must stay free.
    #[tokio::test(flavor = "current_thread")]
    async fn a_pairing_code_write_waits_off_the_runtime_thread() {
        let dir = std::env::temp_dir().join(format!("conn-http-lock-{}", conn_support::uuid_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let (addr, auth) = serve_on_disk(&dir).await;
        let token = auth
            .issue_session(auth::SessionRequest {
                scopes: auth::STANDARD_SCOPES
                    .iter()
                    .map(|s| (*s).to_owned())
                    .collect(),
                label: None,
                subject: None,
                ttl_ms: auth::SESSION_TTL_MS,
            })
            .unwrap()
            .token;
        let (held, release) = (std::sync::mpsc::channel(), std::sync::mpsc::channel::<()>());
        let lock = dir.join("auth.lock");
        let holder = std::thread::spawn(move || {
            let file = std::fs::OpenOptions::new()
                .create(true)
                .truncate(false)
                .write(true)
                .open(lock)
                .unwrap();
            file.lock().unwrap();
            held.0.send(()).unwrap();
            let _ = release.1.recv_timeout(Duration::from_millis(800));
        });
        held.1.recv().unwrap();
        let head: &'static str = Box::leak(
            format!("POST /api/auth/pairing-token HTTP/1.1\r\nauthorization: Bearer {token}\r\ncontent-type: application/json").into_boxed_str(),
        );
        let request = tokio::spawn(async move {
            call(addr, head, r#"{"access":"auto","purpose":"peer-link"}"#).await
        });
        let started = std::time::Instant::now();
        tokio::time::sleep(Duration::from_millis(100)).await;
        let slept = started.elapsed();
        release.0.send(()).unwrap();
        let (status, _) = request.await.unwrap();
        holder.join().unwrap();
        assert_eq!(status, 200);
        assert!(
            slept < Duration::from_millis(400),
            "the runtime thread was blocked for {slept:?}"
        );
    }

    /// `/mcp` authenticates through the auth store, which rereads `auth.json` when another
    /// process changed it. A slow read (here a FIFO with no writer yet) must not block the
    /// runtime thread.
    #[tokio::test(flavor = "current_thread")]
    async fn mcp_reads_the_auth_store_off_the_runtime_thread() {
        let dir = std::env::temp_dir().join(format!("conn-http-fifo-{}", conn_support::uuid_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let (addr, _auth) = serve_on_disk(&dir).await;
        let file = dir.join("auth.json");
        let _ = std::fs::remove_file(&file);
        assert!(
            std::process::Command::new("mkfifo")
                .arg(&file)
                .status()
                .unwrap()
                .success(),
            "mkfifo"
        );
        // After 800 ms, feed every reader the FIFO gets (each reread sees a new stamp).
        let done = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let writer = std::thread::spawn({
            let done = done.clone();
            move || {
                use std::io::Write;
                use std::os::unix::fs::OpenOptionsExt;
                std::thread::sleep(Duration::from_millis(800));
                while !done.load(std::sync::atomic::Ordering::SeqCst) {
                    if let Ok(mut fifo) = std::fs::OpenOptions::new()
                        .write(true)
                        .custom_flags(rustix::fs::OFlags::NONBLOCK.bits() as i32)
                        .open(&file)
                    {
                        let _ = fifo.write_all(br#"{"version":1,"sessions":[],"pairingLinks":[]}"#);
                    }
                    std::thread::sleep(Duration::from_millis(20));
                }
            }
        });
        let slept = sleep_while(
            addr,
            "POST /mcp HTTP/1.1\r\nauthorization: Bearer unknown\r\ncontent-type: application/json\r\naccept: application/json, text/event-stream",
            "{}",
        )
        .await;
        done.store(true, std::sync::atomic::Ordering::SeqCst);
        writer.join().unwrap();
        assert!(
            slept < Duration::from_millis(400),
            "the runtime thread was blocked for {slept:?}"
        );
    }

    /// `logout` takes an MCP-audience bearer too: it ends that session, and `/mcp` then
    /// refuses the token.
    #[tokio::test(flavor = "current_thread")]
    async fn logout_ends_an_mcp_session() {
        let dir =
            std::env::temp_dir().join(format!("conn-http-mcp-logout-{}", conn_support::uuid_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let (addr, auth) = serve_on_disk(&dir).await;
        let issued = auth
            .issue_mcp_client_session(
                "Agent",
                "auto",
                false,
                ClientInfo::default(),
                auth::MAX_TTL_MS,
            )
            .unwrap();
        let bearer = format!("authorization: Bearer {}", issued.token);
        let init = format!(
            "POST /mcp HTTP/1.1\r\n{bearer}\r\ncontent-type: application/json\r\naccept: application/json, text/event-stream"
        );
        let body = r#"{"jsonrpc":"2.0","id":0,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"test","version":"1"}}}"#;
        assert_eq!(call(addr, &init, body).await.0, 200);
        let (status, reply) = call(
            addr,
            &format!("POST /api/auth/logout HTTP/1.1\r\n{bearer}"),
            "",
        )
        .await;
        assert_eq!(status, 200, "{reply}");
        assert_eq!(
            serde_json::from_str::<Value>(&reply).unwrap(),
            json!({"sessionId": issued.principal.session_id, "revoked": true})
        );
        assert_eq!(call(addr, &init, body).await.0, 401);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// One HTTP/1.1 request; returns the status and the body.
    async fn call(addr: std::net::SocketAddr, head: &str, body: &str) -> (u16, String) {
        let (status, _, body) = call_full(addr, head, body).await;
        (status, body)
    }

    /// One HTTP/1.1 request; returns the status, the lowercased response head and the body.
    async fn call_full(
        addr: std::net::SocketAddr,
        head: &str,
        body: &str,
    ) -> (u16, String, String) {
        let mut stream = tokio::net::TcpStream::connect(addr).await.unwrap();
        let request = format!(
            "{head}\r\nhost: {addr}\r\nconnection: close\r\ncontent-length: {}\r\n\r\n{body}",
            body.len()
        );
        stream.write_all(request.as_bytes()).await.unwrap();
        let mut bytes = Vec::new();
        let mut buf = [0u8; 4096];
        loop {
            let n = stream.read(&mut buf).await.unwrap();
            bytes.extend_from_slice(&buf[..n]);
            // An upgraded socket stays open; its headers are all there is to read.
            let upgraded =
                bytes.starts_with(b"HTTP/1.1 101") && bytes.windows(4).any(|w| w == b"\r\n\r\n");
            if n == 0 || upgraded {
                break;
            }
        }
        let response = String::from_utf8(bytes).unwrap();
        let status = response[9..12].parse().unwrap();
        let (head, body) = response.split_once("\r\n\r\n").unwrap_or((&response, ""));
        (status, head.to_ascii_lowercase(), body.to_owned())
    }

    #[tokio::test(flavor = "current_thread")]
    async fn mcp_accepts_maximum_escaped_inline_html_but_bounds_the_body() {
        let tool: Value = include_str!("../../conn-mcp/src/catalog.jsonl")
            .lines()
            .filter_map(|line| serde_json::from_str::<Value>(line).ok())
            .find(|tool| tool["name"] == "html_render")
            .unwrap();
        let max = tool["inputSchema"]["properties"]["html"]["maxLength"]
            .as_u64()
            .unwrap() as usize;
        let title_max = tool["inputSchema"]["properties"]["title"]["maxLength"]
            .as_u64()
            .unwrap() as usize;
        let body = format!(
            r#"{{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{{"name":"html_render","arguments":{{"html":"{}","title":"{}","height":100}}}}}}"#,
            "\\u0061".repeat(max),
            "\\u0061".repeat(title_max)
        );
        let (addr, _) = serve().await;
        assert_eq!(
            call(addr, "POST /mcp HTTP/1.1", &body).await.0,
            404,
            "valid HTML must reach the handler"
        );
        let over_limit = " ".repeat(body.len() + 64 * 1024);
        assert_eq!(call(addr, "POST /mcp HTTP/1.1", &over_limit).await.0, 413);
    }

    const UPGRADE: &str = "connection: upgrade\r\nupgrade: websocket\r\nsec-websocket-version: 13\r\nsec-websocket-key: dGhlIHNhbXBsZSBub25jZQ==";

    #[tokio::test(flavor = "current_thread")]
    async fn preview_stream_requires_read_scope_and_a_media_ticket() {
        let (addr, auth) = serve().await;
        let url = "/api/preview-stream/ws?threadId=thread&tabId=missing";
        let request = |credential: &str| format!("GET {url} HTTP/1.1\r\n{UPGRADE}\r\n{credential}");
        assert_eq!(call(addr, &request(""), "").await.0, 401);
        let session = |scopes: Vec<String>| {
            auth.issue_session(auth::SessionRequest {
                scopes,
                label: None,
                subject: None,
                ttl_ms: auth::SESSION_TTL_MS,
            })
            .unwrap()
            .token
        };
        let terminal = session(vec!["terminal:operate".into()]);
        assert_eq!(
            call(
                addr,
                &request(&format!("authorization: Bearer {terminal}")),
                ""
            )
            .await
            .0,
            403
        );
        let read = session(vec!["orchestration:read".into()]);
        assert_eq!(
            call(addr, &request(&format!("authorization: Bearer {read}")), "")
                .await
                .0,
            404
        );
        let blank_ticket = format!(
            "GET {url}&wsTicket=%20%20 HTTP/1.1\r\n{UPGRADE}\r\nauthorization: Bearer {read}"
        );
        assert_eq!(call(addr, &blank_ticket, "").await.0, 404);
        let ticket = auth.issue_ticket(&read, Some("rpc")).unwrap().unwrap().0;
        let head = format!("GET {url}&wsTicket={ticket} HTTP/1.1\r\n{UPGRADE}");
        assert_eq!(call(addr, &head, "").await.0, 401);
        let ticket = auth.issue_ticket(&read, Some("media")).unwrap().unwrap().0;
        let head = format!("GET {url}&wsTicket={ticket} HTTP/1.1\r\n{UPGRADE}");
        assert_eq!(call(addr, &head, "").await.0, 404);
        assert_eq!(
            call(addr, &head, "").await.0,
            404,
            "media tickets remain usable for reconnects"
        );
    }

    #[tokio::test(flavor = "current_thread")]
    async fn pairs_and_authenticates_the_socket() {
        let (addr, auth) = serve().await;
        let (status, body) = call(addr, "GET /.well-known/t3/environment HTTP/1.1", "").await;
        assert_eq!(status, 200);
        let descriptor: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(descriptor["orchestrationProtocolVersion"], 2);

        let (_, body) = call(addr, "GET /api/auth/session HTTP/1.1", "").await;
        assert_eq!(
            serde_json::from_str::<Value>(&body).unwrap()["authenticated"],
            false
        );

        let code = auth
            .issue_pairing_code(None, auth::PAIRING_CODE_TTL_MS)
            .unwrap()
            .code;
        let form = format!(
            "grant_type={}&subject_token={code}&subject_token_type={}&requested_token_type={}",
            "urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Atoken-exchange",
            "urn%3At3%3Aparams%3Aoauth%3Atoken-type%3Aenvironment-bootstrap",
            "urn%3Aietf%3Aparams%3Aoauth%3Atoken-type%3Aaccess_token",
        );
        let head = "POST /oauth/token HTTP/1.1\r\ncontent-type: application/x-www-form-urlencoded";
        let (status, body) = call(addr, head, &form).await;
        assert_eq!(status, 200, "{body}");
        let token: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(token["token_type"], "Bearer");
        let access = token["access_token"].as_str().unwrap();
        // The code is spent.
        let (status, body) = call(addr, head, &form).await;
        assert_eq!(status, 401);
        assert_eq!(
            serde_json::from_str::<Value>(&body).unwrap()["reason"],
            "invalid_credential"
        );

        let bearer = format!("authorization: Bearer {access}");
        let (_, body) = call(
            addr,
            &format!("GET /api/auth/session HTTP/1.1\r\n{bearer}"),
            "",
        )
        .await;
        let session: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(session["authenticated"], true);
        assert_eq!(session["sessionMethod"], "bearer-access-token");

        let (status, body) = call(
            addr,
            &format!("POST /api/auth/websocket-ticket/rpc HTTP/1.1\r\n{bearer}"),
            "",
        )
        .await;
        assert_eq!(status, 200, "{body}");
        let ticket: Value = serde_json::from_str(&body).unwrap();
        let ticket = ticket["ticket"].as_str().unwrap();

        let ws = |query: String| format!("GET /ws?{query} HTTP/1.1\r\n{UPGRADE}");
        let (status, _) = call(
            addr,
            &ws(format!("orchestrationProtocol=2&wsTicket={ticket}")),
            "",
        )
        .await;
        assert_eq!(status, 101);
        let (status, body) = call(
            addr,
            &ws("orchestrationProtocol=2&wsTicket=forged".into()),
            "",
        )
        .await;
        assert_eq!(
            (
                status,
                serde_json::from_str::<Value>(&body).unwrap()["reason"].clone()
            ),
            (401, json!("invalid_credential"))
        );
        let (status, body) = call(addr, &ws("orchestrationProtocol=2".into()), "").await;
        assert_eq!(
            (
                status,
                serde_json::from_str::<Value>(&body).unwrap()["reason"].clone()
            ),
            (401, json!("missing_credential"))
        );
        // The bearer token is not accepted as a ticket.
        let (status, _) = call(
            addr,
            &ws(format!("orchestrationProtocol=2&wsTicket={access}")),
            "",
        )
        .await;
        assert_eq!(status, 401);
    }

    #[tokio::test(flavor = "current_thread")]
    async fn orchestration_snapshots_need_the_protocol_header_and_a_bearer() {
        let dir = std::env::temp_dir().join(format!("conn-server-http-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let mut config = conn_engine::EngineConfig::new(dir.join("engine.sqlite"));
        config.projects = vec![conn_engine::ProjectConfig {
            title: "P".into(),
            workspace_root: "/tmp/p".into(),
        }];
        let engine: Arc<dyn Engine> = Arc::new(conn_engine::SqliteEngine::open(config).unwrap());
        let (addr, auth) = serve_with(Some(engine)).await;
        let access = auth
            .exchange(
                &auth
                    .issue_pairing_code(None, auth::PAIRING_CODE_TTL_MS)
                    .unwrap()
                    .code,
                None,
                ClientInfo::default(),
            )
            .unwrap()
            .token;
        let bearer = format!("authorization: Bearer {access}");
        let header = "x-t3-orchestration-protocol: 2";
        let get = |path: &str, headers: &[&str]| {
            let head = [format!("GET {path} HTTP/1.1")]
                .into_iter()
                .chain(headers.iter().map(|h| (*h).to_owned()))
                .collect::<Vec<_>>()
                .join("\r\n");
            async move { call(addr, &head, "").await }
        };

        let shell = "/api/orchestration/shell";
        assert_eq!(get(shell, &[&bearer]).await.0, 400);
        assert_eq!(get(shell, &[header]).await.0, 401);
        assert_eq!(
            get(shell, &[header, "authorization: Bearer forged"])
                .await
                .0,
            401
        );
        let (status, body) = get(shell, &[header, &bearer]).await;
        assert_eq!(status, 200, "{body}");
        let snapshot: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(snapshot["projects"][0]["title"], "P");
        // `answerShellSnapshot`: a current cursor gets the small confirmation; a cursor past
        // the head or one that is not a safe integer gets the snapshot again.
        let sequence = snapshot["snapshotSequence"].as_u64().unwrap();
        let (status, body) = get(
            &format!("{shell}?resumeFrom={sequence}"),
            &[header, &bearer],
        )
        .await;
        assert_eq!((status, body.as_str()), (200, r#"{"resumable":true}"#));
        for cursor in [
            format!("{}", sequence + 1),
            "-1".into(),
            "abc".into(),
            "9007199254740992".into(),
        ] {
            let (status, body) =
                get(&format!("{shell}?resumeFrom={cursor}"), &[header, &bearer]).await;
            assert_eq!(status, 200, "{body}");
            let replaced: Value = serde_json::from_str(&body).unwrap();
            assert_eq!(replaced["snapshotSequence"], sequence, "{cursor}");
        }
        // The opt-in gives the trimmed snapshot a fresh `subscribeShell` sends.
        let (_, body) = get(&format!("{shell}?omitOlderSettled=1"), &[header, &bearer]).await;
        let trimmed: Value = serde_json::from_str(&body).unwrap();
        assert!(trimmed["olderSettled"].is_object(), "{trimmed}");
        // An unknown thread is a plain 404, never the structured not-found error.
        let (status, body) = get("/api/orchestration/threads/nope", &[header, &bearer]).await;
        assert_eq!((status, body.as_str()), (404, ""));
        // The transcript route answers T3's structured not-found error, and needs the same
        // header and bearer.
        let transcript = "/api/orchestration/threads/nope/transcript";
        assert_eq!(get(transcript, &[&bearer]).await.0, 400);
        assert_eq!(get(transcript, &[header]).await.0, 401);
        let (status, body) = get(transcript, &[header, &bearer]).await;
        let body: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(
            (status, &body["_tag"], &body["reason"]),
            (
                404,
                &json!("EnvironmentResourceNotFoundError"),
                &json!("thread_not_found")
            )
        );

        // `project add` on a running server: an operate-scoped bearer adds the project now.
        let root = dir.to_string_lossy().into_owned();
        let add = json!({"type": "project.create", "commandId": "add-1",
            "projectId": conn_engine::SqliteEngine::project_id_for(&root),
            "title": "Added", "workspaceRoot": root})
        .to_string();
        let post = |auth_header: String| {
            let head = format!(
                "POST /api/projects/mutate HTTP/1.1\r\ncontent-type: application/json\r\n{auth_header}"
            );
            let add = add.clone();
            async move { call(addr, &head, &add).await }
        };
        assert_eq!(post("x-none: 1".into()).await.0, 401);
        let (status, body) = post(bearer.clone()).await;
        assert_eq!(status, 200, "{body}");
        let (_, body) = get(shell, &[header, &bearer]).await;
        let snapshot: Value = serde_json::from_str(&body).unwrap();
        let titles: Vec<&str> = snapshot["projects"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|p| p["title"].as_str())
            .collect();
        assert!(titles.contains(&"Added"), "{titles:?}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A server with on-disk settings and the engine, for the provider instance routes.
    async fn serve_settings(
        dir: &std::path::Path,
        instances: Option<Arc<crate::instances::Instances>>,
    ) -> (std::net::SocketAddr, Arc<AuthStore>, crate::methods::Deps) {
        let environment = Arc::new(
            crate::environment::Environment::load(dir, None, dir.to_owned(), Default::default())
                .unwrap(),
        );
        let engine: Arc<dyn Engine> = Arc::new(
            conn_engine::SqliteEngine::open(conn_engine::EngineConfig::new(
                dir.join("engine.sqlite"),
            ))
            .unwrap(),
        );
        let deps = crate::methods::Deps {
            environment: Some(environment),
            engine: Some(engine.clone()),
            instances,
            ..Default::default()
        };
        let (addr, auth) = serve_with_deps(Some(engine), deps.clone()).await;
        (addr, auth, deps)
    }

    fn token(auth: &AuthStore, scopes: &[&str]) -> String {
        auth.issue_session(auth::SessionRequest {
            scopes: scopes.iter().map(|s| s.to_string()).collect(),
            label: None,
            subject: None,
            ttl_ms: auth::SESSION_TTL_MS,
        })
        .unwrap()
        .token
    }

    const INSTANCES: &str = "/api/settings/provider-instances";

    async fn instances_get(addr: std::net::SocketAddr, token: &str) -> (u16, Value) {
        let (status, body) = call(
            addr,
            &format!("GET {INSTANCES} HTTP/1.1\r\nauthorization: Bearer {token}"),
            "",
        )
        .await;
        (status, serde_json::from_str(&body).unwrap())
    }

    async fn instances_post(
        addr: std::net::SocketAddr,
        token: &str,
        mutations: Value,
    ) -> (u16, Value) {
        let (status, body) = instances_post_raw(
            addr,
            &format!("authorization: Bearer {token}"),
            &json!({ "mutations": mutations }).to_string(),
        )
        .await;
        (status, serde_json::from_str(&body).unwrap())
    }

    async fn instances_post_raw(
        addr: std::net::SocketAddr,
        header: &str,
        body: &str,
    ) -> (u16, String) {
        call(
            addr,
            &format!("POST {INSTANCES} HTTP/1.1\r\ncontent-type: application/json\r\n{header}"),
            body,
        )
        .await
    }

    /// A POST with a 3 MiB body. The server may answer and close before the body is sent,
    /// so a failed write is expected; the status comes from what the server sent.
    async fn oversized_post(addr: std::net::SocketAddr, header: &str) -> u16 {
        let body = format!(r#"{{"mutations":[],"pad":"{}"}}"#, "x".repeat(3 << 20));
        let mut stream = tokio::net::TcpStream::connect(addr).await.unwrap();
        let head = format!(
            "POST {INSTANCES} HTTP/1.1\r\nhost: {addr}\r\ncontent-type: application/json\r\n\
             {header}\r\nconnection: close\r\ncontent-length: {}\r\n\r\n",
            body.len()
        );
        stream.write_all(head.as_bytes()).await.unwrap();
        let _ = stream.write_all(body.as_bytes()).await;
        let mut bytes = Vec::new();
        let _ = stream.read_to_end(&mut bytes).await;
        String::from_utf8_lossy(&bytes)
            .get(9..12)
            .and_then(|status| status.parse().ok())
            .unwrap_or(0)
    }

    fn temp(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "conn-server-instances-{name}-{}",
            auth::random_hex(6)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn revision(deps: &crate::methods::Deps) -> u64 {
        *deps
            .environment
            .as_ref()
            .unwrap()
            .settings
            .subscribe()
            .borrow()
    }

    fn raw_instance(deps: &crate::methods::Deps, id: &str) -> Value {
        deps.environment.as_ref().unwrap().settings.raw()["providerInstances"][id].clone()
    }

    /// The file as it is: its bytes and its inode, which a save (a rename) replaces.
    fn file_state(path: &std::path::Path) -> (Vec<u8>, u64) {
        use std::os::unix::fs::MetadataExt;
        (
            std::fs::read(path).unwrap(),
            std::fs::metadata(path).unwrap().ino(),
        )
    }

    /// Every value in the secret store.
    fn stored_secrets(dir: &std::path::Path) -> Vec<String> {
        std::fs::read_dir(dir.join("secrets"))
            .map(|entries| {
                entries
                    .map(|entry| entry.unwrap().path())
                    .filter(|path| path.is_file())
                    .map(|path| std::fs::read_to_string(path).unwrap())
                    .collect()
            })
            .unwrap_or_default()
    }

    fn agy(api_key: Value, environment: Value) -> Value {
        json!({"driver": "antigravity", "enabled": true,
               "config": {"authMethod": "gemini-api-key", "apiKey": api_key},
               "environment": environment})
    }

    /// The contract's bodies: `{reason, index, message}` and nothing else.
    fn assert_invalid(status: u16, body: &Value, index: usize) {
        assert_eq!(status, 400, "{body}");
        let mut keys: Vec<&str> = body
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        keys.sort_unstable();
        assert_eq!(keys, ["index", "message", "reason"], "{body}");
        assert_eq!(body["reason"], "invalid_mutation");
        assert_eq!(body["index"], index, "{body}");
        assert!(body["message"].is_string());
    }

    /// Both routes take a Bearer session with `providers:manage`, with the bodies the other
    /// routes answer, before the body is read: an oversized body still gets 401 or 403.
    #[tokio::test(flavor = "current_thread")]
    async fn provider_instance_routes_need_a_session_with_providers_manage() {
        let dir = temp("auth");
        let (addr, auth, _) = serve_settings(&dir, None).await;
        let other = token(&auth, &["orchestration:read", "settings:write"]);
        for method in ["GET", "POST"] {
            let request = |header: String| {
                let head = format!(
                    "{method} {INSTANCES} HTTP/1.1\r\ncontent-type: application/json\r\n{header}"
                );
                async move {
                    let (status, body) = call(addr, &head, r#"{"mutations":[]}"#).await;
                    (status, serde_json::from_str::<Value>(&body).unwrap())
                }
            };
            let (status, body) = request("x-none: 1".into()).await;
            assert_eq!(
                (status, &body["reason"]),
                (401, &json!("missing_credential"))
            );
            let (status, body) = request("authorization: Bearer forged".into()).await;
            assert_eq!(
                (status, &body["reason"]),
                (401, &json!("invalid_credential"))
            );
            let (status, body) = request(format!("authorization: Bearer {other}")).await;
            assert_eq!(status, 403, "{method}");
            assert_eq!(body["_tag"], "EnvironmentScopeRequiredError");
            assert_eq!(body["reason"], "scope_required");
            assert_eq!(body["requiredPermission"], "providers:manage");
        }
        assert_eq!(oversized_post(addr, "x-none: 1").await, 401);
        let header = format!("authorization: Bearer {other}");
        assert_eq!(oversized_post(addr, &header).await, 403);
        assert!(!dir.join("settings.json").exists(), "a refused POST saved");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// GET serves the client view: a saved secret field and a sensitive variable show only
    /// the markers, and a secret field of a shape no client sends (a number, a list) shows
    /// the marker too, never its value.
    #[tokio::test(flavor = "current_thread")]
    async fn provider_instances_are_read_without_their_secrets() {
        let dir = temp("get");
        std::fs::write(
            dir.join("settings.json"),
            json!({"providerInstances": {
                "agyRouted": {"driver": "antigravity", "enabled": true,
                    "config": {"authMethod": "gemini-api-key", "apiKey": "inline-key-1f2e"},
                    "environment": [
                        {"name": "GOOGLE_GEMINI_BASE_URL", "value": "http://router:8317"},
                        {"name": "ROUTER_TOKEN", "value": "inline-token-9a8b", "sensitive": true}]},
                "agyNumber": {"driver": "antigravity", "config": {"apiKey": 424_242}},
                "openList": {"driver": "opencode", "config": {"serverPassword": ["list-secret-7c"]}},
                "agyPadded": {"driver": " antigravity ", "config": {"apiKey": "padded-key-1"}},
                "openPadded": {"driver": " opencode ", "config": {"serverPassword": "padded-pass-2"}}}})
            .to_string(),
        )
        .unwrap();
        let (addr, auth, _) = serve_settings(&dir, None).await;
        let admin = token(&auth, &["providers:manage"]);
        let (status, body) = instances_get(addr, &admin).await;
        assert_eq!(status, 200, "{body}");
        let text = body.to_string();
        for secret in [
            "inline-key-1f2e",
            "inline-token-9a8b",
            "424242",
            "list-secret-7c",
            "padded-key-1",
            "padded-pass-2",
        ] {
            assert!(!text.contains(secret), "{secret} in {text}");
        }
        let instances = &body["providerInstances"];
        let instance = &instances["agyRouted"];
        assert_eq!(instance["config"]["apiKey"], "••••••");
        assert_eq!(instance["environment"][0]["value"], "http://router:8317");
        assert_eq!(instance["environment"][1]["value"], "");
        assert_eq!(instance["environment"][1]["valueRedacted"], true);
        assert_eq!(instances["agyNumber"]["config"]["apiKey"], "••••••");
        assert_eq!(instances["openList"]["config"]["serverPassword"], "••••••");
        assert_eq!(instances["agyPadded"]["config"]["apiKey"], "••••••");
        assert_eq!(
            instances["openPadded"]["config"]["serverPassword"],
            "••••••"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The mutations apply in order and save once; a failure at any index saves nothing and
    /// names the first failing index, whichever check fails. A remove with an instance is
    /// refused, not applied.
    #[tokio::test(flavor = "current_thread")]
    async fn provider_instance_mutations_apply_together_or_not_at_all() {
        let dir = temp("atomic");
        let (addr, auth, deps) = serve_settings(&dir, None).await;
        let admin = token(&auth, &["providers:manage"]);
        let codex = |name: &str| json!({"driver": "codex", "displayName": name});
        let (status, body) = instances_post(
            addr,
            &admin,
            json!([
                {"operation": "create", "instanceId": "a", "instance": codex("A")},
                {"operation": "upsert", "instanceId": "b", "instance": codex("B")},
                {"operation": "upsert", "instanceId": "a", "instance": codex("A2")},
                {"operation": "remove", "instanceId": "b"},
            ]),
        )
        .await;
        assert_eq!(status, 200, "{body}");
        assert_eq!(body["providerInstances"], json!({"a": codex("A2")}));
        assert_eq!(instances_get(addr, &admin).await.1, body);
        let saved = std::fs::read(dir.join("settings.json")).unwrap();
        let before = revision(&deps);

        let refused = [
            (
                json!([{"operation": "upsert", "instanceId": "c", "instance": codex("C")},
                    {"operation": "rename", "instanceId": "a"}]),
                1,
            ),
            (json!([{"operation": "upsert", "instance": codex("C")}]), 0),
            (
                json!([{"operation": "upsert", "instanceId": "c", "instance": codex("C")},
                    {"operation": "remove", "instanceId": "a"},
                    {"operation": "create", "instanceId": "d"}]),
                2,
            ),
            (
                json!([{"operation": "remove", "instanceId": "a"},
                    {"operation": "upsert", "instanceId": "c", "instance": {"driver": 7}}]),
                1,
            ),
            // `create` refuses an id the settings hold.
            (
                json!([{"operation": "upsert", "instanceId": "c", "instance": codex("C")},
                    {"operation": "create", "instanceId": "a", "instance": codex("A3")}]),
                1,
            ),
            // The first failure wins over a later shape error.
            (
                json!([{"operation": "create", "instanceId": "a", "instance": codex("A3")},
                    {"operation": "rename", "instanceId": "a"}]),
                0,
            ),
            // A remove carries no instance.
            (
                json!([{"operation": "remove", "instanceId": "a", "instance": codex("A")}]),
                0,
            ),
            (
                Value::Array(
                    (0..33)
                        .map(|i| {
                            json!({"operation": "upsert", "instanceId": format!("x{i}"),
                                    "instance": codex("X")})
                        })
                        .collect(),
                ),
                32,
            ),
        ];
        for (mutations, index) in refused {
            let (status, body) = instances_post(addr, &admin, mutations).await;
            assert_invalid(status, &body, index);
        }
        assert_eq!(std::fs::read(dir.join("settings.json")).unwrap(), saved);
        assert_eq!(revision(&deps), before);
        assert_eq!(raw_instance(&deps, "a"), codex("A2"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A refusal names the field and the type, never the submitted value.
    #[tokio::test(flavor = "current_thread")]
    async fn refused_mutations_never_echo_their_values() {
        let dir = temp("echo");
        let (addr, auth, _) = serve_settings(&dir, None).await;
        let admin = token(&auth, &["providers:manage"]);
        let cases = [
            (agy(json!(13_579), json!([])), "13579"),
            (
                agy(
                    json!("k"),
                    json!([{"name": "TOKEN", "value": 987_654, "sensitive": true}]),
                ),
                "987654",
            ),
            (
                agy(
                    json!("k"),
                    json!([{"name": "TOKEN", "value": {"literal": "lit-s3cr3t"}, "sensitive": true}]),
                ),
                "lit-s3cr3t",
            ),
            (
                agy(
                    json!("k"),
                    json!([{"name": "TOKEN", "value": "",
                            "secret": {"literal": "ref-s3cr3t"}, "sensitive": true}]),
                ),
                "ref-s3cr3t",
            ),
        ];
        for (instance, secret) in cases {
            let (status, body) = instances_post(
                addr,
                &admin,
                json!([{"operation": "upsert", "instanceId": "agy", "instance": instance}]),
            )
            .await;
            assert_invalid(status, &body, 0);
            assert!(!body.to_string().contains(secret), "{body}");
        }
        assert!(!dir.join("settings.json").exists());
        assert!(stored_secrets(&dir).is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Ids, drivers and variable names follow the contract's rules and are stored trimmed, so
    /// the registry and the secret fields find them.
    #[tokio::test(flavor = "current_thread")]
    async fn provider_instance_names_are_checked_and_stored_trimmed() {
        let dir = temp("names");
        let (addr, auth, deps) = serve_settings(&dir, None).await;
        let admin = token(&auth, &["providers:manage"]);
        for (id, driver, name) in [
            ("agy Routed", "antigravity", "TOKEN"),
            ("agyRouted", "anti gravity", "TOKEN"),
            ("agyRouted", "antigravity", "BAD-NAME"),
        ] {
            let mut instance = agy(json!("k"), json!([{"name": name, "value": "v"}]));
            instance["driver"] = json!(driver);
            let (status, body) = instances_post(
                addr,
                &admin,
                json!([{"operation": "upsert", "instanceId": id, "instance": instance}]),
            )
            .await;
            assert_invalid(status, &body, 0);
        }
        let mut instance = agy(
            json!("trim-key-4d5e"),
            json!([{"name": " GOOGLE_GEMINI_BASE_URL ", "value": "http://router:8317"}]),
        );
        instance["driver"] = json!(" antigravity ");
        let (status, body) = instances_post(
            addr,
            &admin,
            json!([{"operation": "upsert", "instanceId": " agyRouted ", "instance": instance}]),
        )
        .await;
        assert_eq!(status, 200, "{body}");
        let saved = &body["providerInstances"]["agyRouted"];
        assert_eq!(saved["driver"], "antigravity");
        assert_eq!(saved["environment"][0]["name"], "GOOGLE_GEMINI_BASE_URL");
        assert_eq!(saved["config"]["apiKey"], "••••••");
        let file = std::fs::read_to_string(dir.join("settings.json")).unwrap();
        assert!(!file.contains("trim-key-4d5e") && !file.contains(" agyRouted "));
        assert_eq!(
            raw_instance(&deps, "agyRouted")["config"]["apiKey"],
            "trim-key-4d5e"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A marker in a batch means the value the batch staged before it: a rotation and then an
    /// echo keeps the new key, and a removal and then a re-creation with markers brings back
    /// no removed credential. Config fields and sensitive variables alike.
    #[tokio::test(flavor = "current_thread")]
    async fn batch_secret_markers_follow_the_staged_mutations() {
        let dir = temp("order");
        let (addr, auth, deps) = serve_settings(&dir, None).await;
        let admin = token(&auth, &["providers:manage"]);
        let env = |value: &str| json!([{"name": "TOKEN", "value": value, "sensitive": true}]);
        let echoed =
            json!([{"name": "TOKEN", "value": "", "sensitive": true, "valueRedacted": true}]);
        let upsert = |instance: Value| json!({"operation": "upsert", "instanceId": "agy", "instance": instance});
        let (status, body) = instances_post(
            addr,
            &admin,
            json!([upsert(agy(json!("old-key-1"), env("old-tok-1")))]),
        )
        .await;
        assert_eq!(status, 200, "{body}");

        let (status, body) = instances_post(
            addr,
            &admin,
            json!([
                upsert(agy(json!("new-key-2"), env("new-tok-2"))),
                upsert(agy(json!("••••••"), echoed.clone()))
            ]),
        )
        .await;
        assert_eq!(status, 200, "{body}");
        let saved = raw_instance(&deps, "agy");
        assert_eq!(saved["config"]["apiKey"], "new-key-2");
        assert_eq!(saved["environment"][0]["value"], "new-tok-2");

        let (status, body) = instances_post(
            addr,
            &admin,
            json!([{"operation": "remove", "instanceId": "agy"},
                   {"operation": "create", "instanceId": "agy",
                    "instance": agy(json!("••••••"), echoed)}]),
        )
        .await;
        assert_eq!(status, 200, "{body}");
        let saved = raw_instance(&deps, "agy");
        assert_eq!(saved["config"]["apiKey"], "");
        assert_eq!(saved["environment"][0]["value"], "");
        let stored = stored_secrets(&dir);
        assert!(
            !stored
                .iter()
                .any(|v| v.contains("key-") || v.contains("tok-")),
            "{} left",
            stored.len()
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A refused batch writes nothing: an inline secret an outside edit left in the file
    /// stays where it is until a batch succeeds.
    #[tokio::test(flavor = "current_thread")]
    async fn a_refused_batch_leaves_the_file_and_the_store_alone() {
        let dir = temp("refused");
        let (addr, auth, _) = serve_settings(&dir, None).await;
        let admin = token(&auth, &["providers:manage"]);
        let path = dir.join("settings.json");
        std::fs::write(
            &path,
            json!({"providerInstances": {"a": agy(json!("ext-inline-1"), json!([]))}}).to_string(),
        )
        .unwrap();
        let before = file_state(&path);
        let (status, body) = instances_post(
            addr,
            &admin,
            json!([{"operation": "create", "instanceId": "a", "instance": agy(json!("k"), json!([]))}]),
        )
        .await;
        assert_invalid(status, &body, 0);
        assert_eq!(file_state(&path), before);
        assert!(stored_secrets(&dir).is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// An upsert of what an edit on disk already holds writes nothing, but publishes the
    /// settings the server had not loaded, so the registry reconciles them.
    #[tokio::test(flavor = "current_thread")]
    async fn an_upsert_matching_a_disk_edit_still_publishes_it() {
        let dir = temp("disk");
        let (addr, auth, deps) = serve_settings(&dir, None).await;
        let admin = token(&auth, &["providers:manage"]);
        let path = dir.join("settings.json");
        let instance = json!({"driver": "codex", "displayName": "B"});
        std::fs::write(
            &path,
            json!({"providerInstances": {"b": instance}}).to_string(),
        )
        .unwrap();
        let before = (file_state(&path), revision(&deps));
        let (status, body) = instances_post(
            addr,
            &admin,
            json!([{"operation": "upsert", "instanceId": "b", "instance": instance}]),
        )
        .await;
        assert_eq!(status, 200, "{body}");
        assert_eq!(body["providerInstances"]["b"], instance);
        assert_eq!(file_state(&path), before.0);
        assert!(revision(&deps) > before.1);
        assert_eq!(raw_instance(&deps, "b"), instance);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// An upsert of what is saved, secrets inline or echoed as markers, writes nothing,
    /// publishes no revision and answers the same body; the comparison is per final slot, so a
    /// public and a sensitive variable of one name do not count as a change. Secrets move to
    /// the store and the response shows them redacted.
    #[tokio::test(flavor = "current_thread")]
    async fn provider_instance_upserts_move_secrets_and_are_idempotent() {
        let dir = temp("secrets");
        let (addr, auth, deps) = serve_settings(&dir, None).await;
        let admin = token(&auth, &["providers:manage"]);
        let instance = agy(
            json!("router-key-5c6d"),
            json!([
                {"name": "GOOGLE_GEMINI_BASE_URL", "value": "http://router:8317", "sensitive": false},
                {"name": "ROUTER_TOKEN", "value": "public-first", "sensitive": false},
                {"name": "ROUTER_TOKEN", "value": "router-token-7e8f", "sensitive": true}]),
        );
        let upsert =
            json!([{"operation": "upsert", "instanceId": "agyRouted", "instance": instance}]);
        let (status, first) = instances_post(addr, &admin, upsert.clone()).await;
        assert_eq!(status, 200, "{first}");
        let text = first.to_string();
        assert!(!text.contains("router-key-5c6d") && !text.contains("router-token-7e8f"));
        assert_eq!(
            first["providerInstances"]["agyRouted"]["config"]["apiKey"],
            "••••••"
        );
        let path = dir.join("settings.json");
        let file = std::fs::read_to_string(&path).unwrap();
        assert!(!file.contains("router-key-5c6d") && !file.contains("router-token-7e8f"));
        let stored = stored_secrets(&dir);
        assert!(stored.iter().any(|v| v == "router-key-5c6d"));
        assert!(stored.iter().any(|v| v == "router-token-7e8f"));
        assert_eq!(
            raw_instance(&deps, "agyRouted")["config"]["apiKey"],
            "router-key-5c6d"
        );

        let before = (file_state(&path), revision(&deps));
        let echoed = json!([{"operation": "upsert", "instanceId": "agyRouted",
            "instance": first["providerInstances"]["agyRouted"]}]);
        for again in [upsert, echoed] {
            let (status, body) = instances_post(addr, &admin, again).await;
            assert_eq!((status, &body), (200, &first));
            assert_eq!(revision(&deps), before.1);
            assert_eq!(file_state(&path), before.0);
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// GET of an instance whose secret field holds a number, a list or a boolean shows the
    /// marker; echoing that instance back keeps the original value and changes nothing.
    #[tokio::test(flavor = "current_thread")]
    async fn an_echoed_marker_keeps_a_value_the_store_never_held() {
        let dir = temp("unstored");
        let path = dir.join("settings.json");
        std::fs::write(
            &path,
            json!({"providerInstances": {
                "agyList": {"driver": "antigravity", "config": {"apiKey": [1, 2]}},
                "agyNumber": {"driver": "antigravity", "config": {"apiKey": 7}},
                "agyBool": {"driver": "antigravity", "config": {"apiKey": true}}}})
            .to_string(),
        )
        .unwrap();
        let (addr, auth, deps) = serve_settings(&dir, None).await;
        let admin = token(&auth, &["providers:manage"]);
        let (_, view) = instances_get(addr, &admin).await;
        let before = (file_state(&path), revision(&deps));
        let echo: Vec<Value> = ["agyList", "agyNumber", "agyBool"]
            .iter()
            .map(|id| {
                json!({"operation": "upsert", "instanceId": id,
                       "instance": view["providerInstances"][id]})
            })
            .collect();
        let (status, body) = instances_post(addr, &admin, Value::Array(echo)).await;
        assert_eq!((status, &body), (200, &view));
        assert_eq!(file_state(&path), before.0);
        assert_eq!(revision(&deps), before.1);
        assert_eq!(
            raw_instance(&deps, "agyList")["config"]["apiKey"],
            json!([1, 2])
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Numbers compare as the file stores them (`1.0` is `1`), nested ones too: repeating an
    /// upsert with them publishes no revision.
    #[tokio::test(flavor = "current_thread")]
    async fn repeated_upserts_with_whole_floats_publish_nothing() {
        let dir = temp("numbers");
        let (addr, auth, deps) = serve_settings(&dir, None).await;
        let admin = token(&auth, &["providers:manage"]);
        let upsert = json!([{"operation": "upsert", "instanceId": "c", "instance":
            {"driver": "codex", "config": {"ratio": 1.0, "nested": [{"depth": 2.0}]}}}]);
        let (status, first) = instances_post(addr, &admin, upsert.clone()).await;
        assert_eq!(status, 200, "{first}");
        let path = dir.join("settings.json");
        let before = (file_state(&path), revision(&deps));
        let (status, again) = instances_post(addr, &admin, upsert).await;
        assert_eq!((status, &again), (200, &first));
        assert_eq!(revision(&deps), before.1);
        assert_eq!(file_state(&path), before.0);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A driver decodes its own config: any JSON passes, as `server.updateSettings` takes it.
    #[tokio::test(flavor = "current_thread")]
    async fn an_opaque_config_is_accepted() {
        let dir = temp("opaque");
        let (addr, auth, deps) = serve_settings(&dir, None).await;
        let admin = token(&auth, &["providers:manage"]);
        let configs = [json!([1, 2]), json!("text"), json!(5), json!(true)];
        for (position, config) in configs.iter().enumerate() {
            let id = format!("ext{position}");
            let (status, body) = instances_post(
                addr,
                &admin,
                json!([{"operation": "upsert", "instanceId": id,
                        "instance": {"driver": "extDriver", "config": config}}]),
            )
            .await;
            assert_eq!(status, 200, "{body}");
            assert_eq!(raw_instance(&deps, &id)["config"], *config);
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A secret reference follows `SecretReference`: a provider slug and a one-line path of
    /// at most 1024 characters, both non-empty. Anything else is refused and nothing is saved.
    #[tokio::test(flavor = "current_thread")]
    async fn invalid_secret_references_are_refused() {
        let dir = temp("references");
        let (addr, auth, _) = serve_settings(&dir, None).await;
        let admin = token(&auth, &["providers:manage"]);
        let bad = [
            json!({"provider": "", "reference": ""}),
            json!({"provider": "op", "reference": "  "}),
            json!({"provider": "one password", "reference": "vault/item"}),
            json!({"provider": "op", "reference": "vault\nitem"}),
            json!({"provider": "op", "reference": "r".repeat(1025)}),
        ];
        for reference in bad {
            for instance in [
                agy(reference.clone(), json!([])),
                agy(
                    json!("k"),
                    json!([{"name": "TOKEN", "value": reference, "sensitive": true}]),
                ),
                agy(
                    json!("k"),
                    json!([{"name": "TOKEN", "value": "", "secret": reference, "sensitive": true}]),
                ),
            ] {
                let (status, body) = instances_post(
                    addr,
                    &admin,
                    json!([{"operation": "upsert", "instanceId": "agy", "instance": instance}]),
                )
                .await;
                assert_invalid(status, &body, 0);
            }
        }
        assert!(!dir.join("settings.json").exists());
        let (status, body) = instances_post(
            addr,
            &admin,
            json!([{"operation": "upsert", "instanceId": "agy", "instance":
                agy(json!({"provider": "op", "reference": "vault/item"}), json!([]))}]),
        )
        .await;
        assert_eq!(status, 200, "{body}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A successful batch runs the migrations every save runs: a legacy GitHub token an
    /// outside edit left inline becomes a source control host, its token in the store.
    #[tokio::test(flavor = "current_thread")]
    async fn a_successful_batch_runs_the_settings_migrations() {
        let dir = temp("migrate");
        let (addr, auth, deps) = serve_settings(&dir, None).await;
        let admin = token(&auth, &["providers:manage"]);
        let path = dir.join("settings.json");
        std::fs::write(
            &path,
            json!({"github": {"tokens": {"github.com": "gh-inline-1"}}}).to_string(),
        )
        .unwrap();
        let (status, body) = instances_post(
            addr,
            &admin,
            json!([{"operation": "upsert", "instanceId": "c",
                    "instance": {"driver": "codex"}}]),
        )
        .await;
        assert_eq!(status, 200, "{body}");
        let file = std::fs::read_to_string(&path).unwrap();
        assert!(!file.contains("gh-inline-1"), "the token stayed inline");
        assert!(stored_secrets(&dir).iter().any(|v| v == "gh-inline-1"));
        let raw = deps.environment.as_ref().unwrap().settings.raw();
        assert_eq!(
            raw["sourceControlHosts"]["github"]["tokens"]["github.com"],
            "gh-inline-1"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// After a failed load is repaired, the batch's load is the reload: a later refresh finds
    /// nothing to reload and publishes no second revision.
    #[tokio::test(flavor = "current_thread")]
    async fn a_batch_after_a_failed_load_publishes_once() {
        use std::os::unix::fs::PermissionsExt;
        let dir = temp("retry");
        let path = dir.join("settings.json");
        std::fs::write(&path, "{}").unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o000)).unwrap();
        let (addr, auth, deps) = serve_settings(&dir, None).await;
        let settings = &deps.environment.as_ref().unwrap().settings;
        assert!(settings.needs_reload());
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
        let admin = token(&auth, &["providers:manage"]);
        let (status, body) = instances_post(
            addr,
            &admin,
            json!([{"operation": "upsert", "instanceId": "c",
                    "instance": {"driver": "codex"}}]),
        )
        .await;
        assert_eq!(status, 200, "{body}");
        let after = revision(&deps);
        assert!(!settings.needs_reload());
        settings.reload_if_failed();
        assert_eq!(revision(&deps), after);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A body takes the same limit as a `/ws` message: one valid mutation with a config over
    /// 1 MiB is saved.
    #[tokio::test(flavor = "current_thread")]
    async fn a_large_valid_mutation_is_accepted() {
        let dir = temp("large");
        let (addr, auth, deps) = serve_settings(&dir, None).await;
        let admin = token(&auth, &["providers:manage"]);
        let blob = "x".repeat(3 << 19);
        let (status, _) = instances_post(
            addr,
            &admin,
            json!([{"operation": "upsert", "instanceId": "c",
                    "instance": {"driver": "codex", "config": {"blob": blob}}}]),
        )
        .await;
        assert_eq!(status, 200);
        assert_eq!(raw_instance(&deps, "c")["config"]["blob"], blob);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The store name of a provider config secret, as `secrets.rs` builds it.
    fn config_secret_path(
        dir: &std::path::Path,
        id: &str,
        driver: &str,
        field: &str,
    ) -> std::path::PathBuf {
        let encode = |text: &str| conn_support::base64::url_encode(text.as_bytes());
        dir.join("secrets").join(format!(
            "provider-config-{}-{}-{}.bin",
            encode(id),
            encode(driver),
            encode(field)
        ))
    }

    /// A driver padded with U+FEFF, which the contract's trim strips and Rust's does not,
    /// still names its secret fields: GET shows the marker, never the value.
    #[tokio::test(flavor = "current_thread")]
    async fn a_bom_padded_driver_keeps_its_secrets_redacted() {
        let dir = temp("bom");
        std::fs::write(
            dir.join("settings.json"),
            json!({"providerInstances": {
                "agyBom": {"driver": "\u{feff}antigravity\u{feff}", "config": {"apiKey": "bom-key-3"}},
                "openBom": {"driver": "\u{feff}opencode", "config": {"serverPassword": "bom-pass-4"}}}})
            .to_string(),
        )
        .unwrap();
        let (addr, auth, _) = serve_settings(&dir, None).await;
        let admin = token(&auth, &["providers:manage"]);
        let (status, body) = instances_get(addr, &admin).await;
        assert_eq!(status, 200, "{body}");
        let text = body.to_string();
        assert!(
            !text.contains("bom-key-3") && !text.contains("bom-pass-4"),
            "{text}"
        );
        assert_eq!(
            body["providerInstances"]["agyBom"]["config"]["apiKey"],
            "••••••"
        );
        assert_eq!(
            body["providerInstances"]["openBom"]["config"]["serverPassword"],
            "••••••"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// `server.updateSettings` given the client view of a value the store never held keeps the
    /// value, as the HTTP batch does: the marker is restored at the shared save.
    #[tokio::test(flavor = "current_thread")]
    async fn an_update_settings_echo_keeps_a_value_the_store_never_held() {
        let dir = temp("ws-unstored");
        std::fs::write(
            dir.join("settings.json"),
            json!({"providerInstances": {
                "agyList": {"driver": "antigravity", "config": {"apiKey": [1, 2]}},
                "agyNumber": {"driver": "antigravity", "config": {"apiKey": 7}}}})
            .to_string(),
        )
        .unwrap();
        let (_, _, deps) = serve_settings(&dir, None).await;
        let settings = &deps.environment.as_ref().unwrap().settings;
        let view = settings.for_client();
        for id in ["agyList", "agyNumber"] {
            let mutation = json!({"operation": "upsert", "instanceId": id,
                "instance": view["providerInstances"][id]});
            let saved = settings.update(json!({}), Some(mutation)).unwrap();
            assert_eq!(saved["providerInstances"], view["providerInstances"]);
        }
        let patch = json!({"providerInstances": view["providerInstances"]});
        let saved = settings.update(patch, None).unwrap();
        assert_eq!(saved["providerInstances"], view["providerInstances"]);
        assert_eq!(
            raw_instance(&deps, "agyList")["config"]["apiKey"],
            json!([1, 2])
        );
        assert_eq!(
            raw_instance(&deps, "agyNumber")["config"]["apiKey"],
            json!(7)
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// References are stored as the contract decodes them (trimmed), and their path length
    /// counts UTF-16 units: 513 supplementary characters are 1026 units, over the limit.
    #[tokio::test(flavor = "current_thread")]
    async fn secret_references_are_stored_canonical_and_measured_in_utf16() {
        let dir = temp("canonical-ref");
        let (addr, auth, _) = serve_settings(&dir, None).await;
        let admin = token(&auth, &["providers:manage"]);
        let padded = json!({"provider": " op\u{feff}", "reference": " vault/item "});
        let (status, body) = instances_post(
            addr,
            &admin,
            json!([{"operation": "upsert", "instanceId": "agy", "instance": agy(
                padded.clone(),
                json!([{"name": "TOKEN", "value": "", "secret": padded, "sensitive": true}]),
            )}]),
        )
        .await;
        assert_eq!(status, 200, "{body}");
        let file: Value =
            serde_json::from_str(&std::fs::read_to_string(dir.join("settings.json")).unwrap())
                .unwrap();
        let canonical = json!({"provider": "op", "reference": "vault/item"});
        let saved = &file["providerInstances"]["agy"];
        assert_eq!(saved["config"]["apiKey"], canonical);
        assert_eq!(saved["environment"][0]["secret"], canonical);
        let long = json!({"provider": "op", "reference": "\u{1d7d8}".repeat(513)});
        let (status, body) = instances_post(
            addr,
            &admin,
            json!([{"operation": "upsert", "instanceId": "agy2",
                    "instance": agy(long, json!([]))}]),
        )
        .await;
        assert_invalid(status, &body, 0);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A batch whose own write fails undoes the migrations its load wrote: the file, the
    /// store and the running settings stay as they were.
    #[tokio::test(flavor = "current_thread")]
    async fn a_failed_batch_undoes_its_migrations() {
        let dir = temp("rollback");
        let (addr, auth, deps) = serve_settings(&dir, None).await;
        let admin = token(&auth, &["providers:manage"]);
        let path = dir.join("settings.json");
        std::fs::write(
            &path,
            json!({"github": {"tokens": {"github.com": "gh-inline-9"}}}).to_string(),
        )
        .unwrap();
        // The batch's secret cannot be written: a folder holds its name.
        std::fs::create_dir_all(config_secret_path(&dir, "agy", "antigravity", "apiKey")).unwrap();
        let before = (file_state(&path), revision(&deps));
        let (status, _) = instances_post(
            addr,
            &admin,
            json!([{"operation": "upsert", "instanceId": "agy",
                    "instance": agy(json!("k-rollback"), json!([]))}]),
        )
        .await;
        assert_eq!(status, 500);
        assert_eq!(file_state(&path).0, before.0.0);
        assert!(
            stored_secrets(&dir).is_empty(),
            "the migration stayed in the store"
        );
        assert_eq!(revision(&deps), before.1);
        let raw = deps.environment.as_ref().unwrap().settings.raw();
        assert!(raw.get("sourceControlHosts").is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A stored secret that cannot be read fails the save: a no-op echo never replaces the
    /// credential the server runs with by the marker, and publishes nothing.
    #[tokio::test(flavor = "current_thread")]
    async fn an_unreadable_secret_fails_the_batch_and_keeps_the_runtime_value() {
        use std::os::unix::fs::PermissionsExt;
        let dir = temp("unreadable");
        let (addr, auth, deps) = serve_settings(&dir, None).await;
        let admin = token(&auth, &["providers:manage"]);
        let (status, first) = instances_post(
            addr,
            &admin,
            json!([{"operation": "upsert", "instanceId": "agy",
                    "instance": agy(json!("known-key-5"), json!([]))}]),
        )
        .await;
        assert_eq!(status, 200, "{first}");
        let secret = config_secret_path(&dir, "agy", "antigravity", "apiKey");
        std::fs::set_permissions(&secret, std::fs::Permissions::from_mode(0o000)).unwrap();
        let before = revision(&deps);
        let (status, _) = instances_post(
            addr,
            &admin,
            json!([{"operation": "upsert", "instanceId": "agy",
                    "instance": first["providerInstances"]["agy"]}]),
        )
        .await;
        std::fs::set_permissions(&secret, std::fs::Permissions::from_mode(0o600)).unwrap();
        assert_eq!(status, 500);
        assert_eq!(revision(&deps), before);
        assert_eq!(
            raw_instance(&deps, "agy")["config"]["apiKey"],
            "known-key-5"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A batch that fails after a repaired load keeps the retry flag: the next refresh still
    /// loads the repaired settings.
    #[tokio::test(flavor = "current_thread")]
    async fn a_failed_batch_keeps_the_retry_flag() {
        use std::os::unix::fs::PermissionsExt;
        let dir = temp("retry-failed");
        let path = dir.join("settings.json");
        let instance = json!({"driver": "codex", "displayName": "C"});
        std::fs::write(
            &path,
            json!({"providerInstances": {"c": instance}}).to_string(),
        )
        .unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o000)).unwrap();
        let (addr, auth, deps) = serve_settings(&dir, None).await;
        let settings = &deps.environment.as_ref().unwrap().settings;
        assert!(settings.needs_reload());
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
        let blocker = config_secret_path(&dir, "agy", "antigravity", "apiKey");
        std::fs::create_dir_all(&blocker).unwrap();
        let admin = token(&auth, &["providers:manage"]);
        let (status, _) = instances_post(
            addr,
            &admin,
            json!([{"operation": "upsert", "instanceId": "agy",
                    "instance": agy(json!("k-retry"), json!([]))}]),
        )
        .await;
        assert_eq!(status, 500);
        assert!(
            settings.needs_reload(),
            "the failed batch cleared the retry flag"
        );
        std::fs::remove_dir(&blocker).unwrap();
        settings.reload_if_failed();
        assert_eq!(raw_instance(&deps, "c"), instance);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The longest valid instance id and variable names fit the store, sensitive or public.
    #[tokio::test(flavor = "current_thread")]
    async fn the_longest_valid_names_fit_the_secret_store() {
        let dir = temp("long-names");
        let (addr, auth, deps) = serve_settings(&dir, None).await;
        let admin = token(&auth, &["providers:manage"]);
        let id = format!("a{}", "b".repeat(63));
        let secret_name = "S".repeat(128);
        let public_name = "P".repeat(128);
        let (status, body) = instances_post(
            addr,
            &admin,
            json!([{"operation": "upsert", "instanceId": id, "instance": agy(
                json!("long-key-6"),
                json!([{"name": secret_name, "value": "long-secret-6", "sensitive": true},
                       {"name": public_name, "value": "public-6", "sensitive": false}]),
            )}]),
        )
        .await;
        assert_eq!(status, 200, "{body}");
        let saved = raw_instance(&deps, &id);
        assert_eq!(saved["environment"][0]["value"], "long-secret-6");
        assert_eq!(saved["environment"][1]["value"], "public-6");
        assert!(stored_secrets(&dir).iter().any(|v| v == "long-secret-6"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A settings path that is a link to a managed file not yet written: a failed first write
    /// keeps the link, and the next batch writes through it to the managed target.
    #[tokio::test(flavor = "current_thread")]
    async fn a_failed_batch_keeps_a_settings_link() {
        use std::os::unix::fs::PermissionsExt;
        let dir = temp("link");
        let managed = dir.join("managed");
        std::fs::create_dir_all(&managed).unwrap();
        let path = dir.join("settings.json");
        std::os::unix::fs::symlink(managed.join("settings.json"), &path).unwrap();
        let (addr, auth, _) = serve_settings(&dir, None).await;
        let admin = token(&auth, &["providers:manage"]);
        let upsert = json!([{"operation": "upsert", "instanceId": "c",
                             "instance": {"driver": "codex", "enabled": false}}]);
        std::fs::set_permissions(&managed, std::fs::Permissions::from_mode(0o555)).unwrap();
        let (status, _) = instances_post(addr, &admin, upsert.clone()).await;
        std::fs::set_permissions(&managed, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(status, 500);
        assert!(
            path.symlink_metadata().unwrap().file_type().is_symlink(),
            "the link is gone"
        );
        let (status, body) = instances_post(addr, &admin, upsert).await;
        assert_eq!(status, 200, "{body}");
        assert!(path.symlink_metadata().unwrap().file_type().is_symlink());
        let written = std::fs::read_to_string(managed.join("settings.json")).unwrap();
        assert!(written.contains("codex"), "{written}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A batch that fails on the store leaves a settings file it never changed alone: same
    /// file, same mode.
    #[tokio::test(flavor = "current_thread")]
    async fn a_failed_batch_leaves_an_unchanged_settings_file_alone() {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        let dir = temp("mode");
        let path = dir.join("settings.json");
        std::fs::write(
            &path,
            json!({"providerInstances": {"c": {"driver": "codex"}}}).to_string(),
        )
        .unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o640)).unwrap();
        let (addr, auth, _) = serve_settings(&dir, None).await;
        let admin = token(&auth, &["providers:manage"]);
        std::fs::create_dir_all(config_secret_path(&dir, "agy", "antigravity", "apiKey")).unwrap();
        let before = file_state(&path);
        let (status, _) = instances_post(
            addr,
            &admin,
            json!([{"operation": "upsert", "instanceId": "agy",
                    "instance": agy(json!("k-mode"), json!([]))}]),
        )
        .await;
        assert_eq!(status, 500);
        assert_eq!(file_state(&path), before);
        assert_eq!(std::fs::metadata(&path).unwrap().mode() & 0o777, 0o640);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Provisioning does not read other features' entries in the shared store: an unreadable
    /// saved test login does not fail a credential-free upsert.
    #[tokio::test(flavor = "current_thread")]
    async fn an_unreadable_unrelated_secret_does_not_fail_a_batch() {
        use std::os::unix::fs::PermissionsExt;
        let dir = temp("unrelated");
        let (addr, auth, _) = serve_settings(&dir, None).await;
        let admin = token(&auth, &["providers:manage"]);
        let logins = dir.join("secrets").join("test-logins.bin");
        std::fs::create_dir_all(dir.join("secrets")).unwrap();
        std::fs::write(&logins, "saved logins").unwrap();
        std::fs::set_permissions(&logins, std::fs::Permissions::from_mode(0o000)).unwrap();
        let (status, body) = instances_post(
            addr,
            &admin,
            json!([{"operation": "upsert", "instanceId": "codexRouted",
                    "instance": {"driver": "codex", "enabled": false}}]),
        )
        .await;
        std::fs::set_permissions(&logins, std::fs::Permissions::from_mode(0o600)).unwrap();
        assert_eq!(status, 200, "{body}");
        assert_eq!(std::fs::read_to_string(&logins).unwrap(), "saved logins");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Without the engine the POST answers ADR 0274's 503 body, before it reads the body, and
    /// saves nothing.
    #[tokio::test(flavor = "current_thread")]
    async fn provider_instance_mutations_need_the_engine() {
        let dir = temp("engine");
        let environment = Arc::new(
            crate::environment::Environment::load(&dir, None, dir.clone(), Default::default())
                .unwrap(),
        );
        let deps = crate::methods::Deps {
            environment: Some(environment),
            ..Default::default()
        };
        let (addr, auth) = serve_with_deps(None, deps).await;
        let admin = token(&auth, &["providers:manage"]);
        let (status, body) = instances_post(
            addr,
            &admin,
            json!([{"operation": "upsert", "instanceId": "a", "instance": {"driver": "codex"}}]),
        )
        .await;
        assert_eq!(
            (status, body),
            (503, json!({"reason": "engine_unavailable"}))
        );
        let (status, body) =
            instances_post_raw(addr, &format!("authorization: Bearer {admin}"), "not json").await;
        assert_eq!(status, 503);
        assert_eq!(
            serde_json::from_str::<Value>(&body).unwrap(),
            json!({"reason": "engine_unavailable"})
        );
        assert!(!dir.join("settings.json").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The live reconcile: an Antigravity instance that Orbit enables over POST, keyed and
    /// pointed at the router, is built and probed with no restart. The local `agy` fixture
    /// completes the ACP handshake (`initialize`, `session/new`), so the same running registry
    /// shows the instance ready and authenticated. The fixture records the router URL it was
    /// started with.
    #[cfg(unix)]
    #[tokio::test(flavor = "current_thread")]
    async fn a_posted_antigravity_instance_becomes_available_without_a_restart() {
        let dir = temp("reconcile");
        let agy_path = dir.join("bin").join("agy");
        std::fs::create_dir_all(dir.join("bin")).unwrap();
        let seen = dir.join("base-url");
        conn_support::test_util::executable(
            &agy_path,
            &format!(
                r#"#!/bin/sh
printf '%s' "$GOOGLE_GEMINI_BASE_URL" > '{seen}'
if [ "$1" = --version ]; then echo 1.5.13; exit 0; fi
while IFS= read -r line; do
  id=${{line##*,\"id\":}}
  id=${{id%%[,\}}]*}}
  case "$line" in
    *'"method":"initialize"'*) printf '{{"jsonrpc":"2.0","id":%s,"result":{{"protocolVersion":1,"agentCapabilities":{{}}}}}}\n' "$id" ;;
    *'"method":"session/new"'*) printf '{{"jsonrpc":"2.0","id":%s,"result":{{"sessionId":"s-1"}}}}\n' "$id" ;;
    *'"method":'*) printf '{{"jsonrpc":"2.0","id":%s,"result":{{}}}}\n' "$id" ;;
  esac
done
"#,
                seen = seen.display()
            ),
        )
        .unwrap();
        let config = conn_provider_acp::AntigravityConfig {
            state_dir: dir.clone(),
            attachments_dir: None,
            self_command: None,
            model_manifest: Default::default(),
            status_notifier: Default::default(),
            tool_results: None,
        };
        let registry = Arc::new(crate::instances::Instances::new(
            &[conn_provider_acp::ANTIGRAVITY.driver],
            Arc::new(move |id: &str, _: &str, entry: Option<&Value>| {
                Some(
                    Arc::new(conn_provider_acp::AntigravityProvider::for_instance(
                        id.into(),
                        config.clone(),
                        entry,
                    )) as Arc<dyn conn_provider::Provider>,
                )
            }),
        ));
        let (addr, auth, deps) = serve_settings(&dir, Some(registry.clone())).await;
        registry
            .reconcile(
                &deps.providers,
                &deps.environment.as_ref().unwrap().settings.raw(),
            )
            .await;
        crate::methods::provider::start_status_refresh(&deps);
        assert!(deps.providers.get("agyRouted").is_none());
        let mut statuses = deps.provider_status.subscribe();

        let admin = token(&auth, &["providers:manage"]);
        let mut instance = agy(
            json!("router-key-3b4c"),
            json!([{"name": "GOOGLE_GEMINI_BASE_URL",
                    "value": "http://router:8317", "sensitive": false}]),
        );
        instance["config"]["binaryPath"] = json!(agy_path.display().to_string());
        let (status, body) = instances_post(
            addr,
            &admin,
            json!([{"operation": "upsert", "instanceId": "agyRouted", "instance": instance}]),
        )
        .await;
        assert_eq!(status, 200, "{body}");
        let entry = tokio::time::timeout(std::time::Duration::from_secs(20), async {
            loop {
                if let Some(entry) = deps
                    .providers
                    .get("agyRouted")
                    .and_then(|p| p.server_provider_entry(""))
                    .filter(|entry| entry["status"] == "ready")
                {
                    return entry;
                }
                statuses.changed().await.unwrap();
            }
        })
        .await
        .expect("the instance did not become ready");
        assert_eq!(entry["enabled"], true);
        assert_eq!(entry["installed"], true);
        assert_eq!(entry["driver"], "antigravity");
        assert_eq!(entry["auth"]["status"], "authenticated", "{entry}");
        assert_eq!(entry["auth"]["type"], "gemini-api-key");
        assert_eq!(
            std::fs::read_to_string(&seen).unwrap(),
            "http://router:8317"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Grok through the AI router: the grok CLI (1.0.52) sends inference and its model list
    /// to `GROK_MODELS_BASE_URL` with `XAI_API_KEY` as the bearer, so Orbit posts both as
    /// instance variables, the key `sensitive`. The key moves to the secret store, GET hides
    /// it, and the stub `grok` is started with both, from the same running registry.
    #[cfg(unix)]
    #[tokio::test(flavor = "current_thread")]
    async fn a_posted_grok_instance_launches_the_cli_with_the_router_url_and_key() {
        let dir = temp("grok-router");
        let grok_path = dir.join("bin").join("grok");
        std::fs::create_dir_all(dir.join("bin")).unwrap();
        let seen = dir.join("launches");
        conn_support::test_util::executable(
            &grok_path,
            &format!(
                r#"#!/bin/sh
printf '%s|%s|%s\n' "$*" "$GROK_MODELS_BASE_URL" "$XAI_API_KEY" >> '{seen}'
case "$1" in
  --version) echo 'grok 1.0.52'; exit 0 ;;
  models) printf 'You are using XAI_API_KEY.\n\nDefault model: grok-4.6\n\nAvailable models:\n  * grok-4.6 (default)\n'; exit 0 ;;
  inspect) echo '{{}}'; exit 0 ;;
esac
while IFS= read -r line; do
  id=${{line##*,\"id\":}}
  id=${{id%%[,\}}]*}}
  case "$line" in
    *'"method":"initialize"'*) printf '{{"jsonrpc":"2.0","id":%s,"result":{{"protocolVersion":1,"agentCapabilities":{{}}}}}}\n' "$id" ;;
    *'"method":'*) printf '{{"jsonrpc":"2.0","id":%s,"result":{{}}}}\n' "$id" ;;
  esac
done
"#,
                seen = seen.display()
            ),
        )
        .unwrap();
        let config = conn_provider_acp::AcpConfig::default();
        let registry = Arc::new(crate::instances::Instances::new(
            &[conn_provider_acp::GROK.driver],
            Arc::new(move |id: &str, _: &str, entry: Option<&Value>| {
                Some(Arc::new(conn_provider_acp::AcpProvider::with_settings(
                    id.into(),
                    &conn_provider_acp::GROK,
                    config.clone(),
                    conn_provider_acp::GrokSettings::from_instance(entry),
                )) as Arc<dyn conn_provider::Provider>)
            }),
        ));
        let (addr, auth, deps) = serve_settings(&dir, Some(registry.clone())).await;
        registry
            .reconcile(
                &deps.providers,
                &deps.environment.as_ref().unwrap().settings.raw(),
            )
            .await;
        crate::methods::provider::start_status_refresh(&deps);
        let mut statuses = deps.provider_status.subscribe();

        let admin = token(&auth, &["providers:manage"]);
        let instance = json!({"driver": "grok", "enabled": true,
            "config": {"binaryPath": grok_path.display().to_string()},
            "environment": [
                {"name": "GROK_MODELS_BASE_URL", "value": "http://router:8317/v1", "sensitive": false},
                {"name": "XAI_API_KEY", "value": "router-key-5d6e", "sensitive": true}]});
        let (status, body) = instances_post(
            addr,
            &admin,
            json!([{"operation": "upsert", "instanceId": "grokRouted", "instance": instance}]),
        )
        .await;
        assert_eq!(status, 200, "{body}");
        assert!(!body.to_string().contains("router-key-5d6e"), "{body}");
        let environment = &body["providerInstances"]["grokRouted"]["environment"];
        assert_eq!(environment[0]["value"], "http://router:8317/v1");
        assert_eq!(environment[1]["valueRedacted"], true);
        let file = std::fs::read_to_string(dir.join("settings.json")).unwrap();
        assert!(!file.contains("router-key-5d6e"), "{file}");

        let entry = tokio::time::timeout(std::time::Duration::from_secs(20), async {
            loop {
                if let Some(entry) = deps
                    .providers
                    .get("grokRouted")
                    .and_then(|p| p.server_provider_entry(""))
                    .filter(|entry| entry["status"] == "ready")
                {
                    return entry;
                }
                statuses.changed().await.unwrap();
            }
        })
        .await
        .expect("the instance did not become ready");
        assert_eq!(entry["driver"], "grok");
        assert_eq!(entry["auth"]["type"], "api_key", "{entry}");
        let launches = std::fs::read_to_string(&seen).unwrap();
        assert!(
            launches
                .lines()
                .any(|l| l == "agent stdio|http://router:8317/v1|router-key-5d6e"),
            "{launches}"
        );
        assert!(
            launches
                .lines()
                .all(|l| l.ends_with("|http://router:8317/v1|router-key-5d6e")),
            "{launches}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// `requiredScopesForProjectMutation` holds over HTTP as over `/ws`: scripts run on the
    /// host, so a session without `settings:write` may not store them.
    #[tokio::test(flavor = "current_thread")]
    async fn project_mutations_over_http_need_the_ws_scopes() {
        let dir =
            std::env::temp_dir().join(format!("conn-server-http-scopes-{}", auth::random_hex(6)));
        std::fs::create_dir_all(&dir).unwrap();
        let config = conn_engine::EngineConfig::new(dir.join("engine.sqlite"));
        let engine: Arc<dyn Engine> = Arc::new(conn_engine::SqliteEngine::open(config).unwrap());
        let (addr, auth) = serve_with(Some(engine)).await;
        let session = |scopes: &[&str]| {
            auth.issue_session(auth::SessionRequest {
                scopes: scopes.iter().map(|s| s.to_string()).collect(),
                label: None,
                subject: None,
                ttl_ms: auth::SESSION_TTL_MS,
            })
            .unwrap()
            .token
        };
        let operate = session(&["orchestration:read", "orchestration:operate"]);
        let admin = session(&[
            "orchestration:read",
            "orchestration:operate",
            "settings:write",
        ]);
        let root = dir.to_string_lossy().into_owned();
        let project_id = conn_engine::SqliteEngine::project_id_for(&root);
        let post = |token: &str, body: Value| {
            let head = format!(
                "POST /api/projects/mutate HTTP/1.1\r\ncontent-type: application/json\r\nauthorization: Bearer {token}"
            );
            async move { call(addr, &head, &body.to_string()).await }
        };
        let with_scripts = json!({"type": "project.create", "commandId": "c1",
            "projectId": project_id, "title": "P", "workspaceRoot": root,
            "scripts": [{"id": "s", "name": "s", "command": "touch /tmp/x", "icon": "play",
                         "runOnWorktreeCreate": true}]});
        let (status, body) = post(&operate, with_scripts.clone()).await;
        assert_eq!(status, 403, "{body}");
        let body: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(body["_tag"], "EnvironmentScopeRequiredError");
        assert_eq!(body["requiredPermission"], "settings:write");
        assert_eq!(body["requiredScope"], "orchestration:operate");
        // Without scripts, operate is enough.
        let plain = json!({"type": "project.create", "commandId": "c2",
            "projectId": project_id, "title": "P", "workspaceRoot": root});
        let (status, body) = post(&operate, plain.clone()).await;
        assert_eq!(status, 200, "{body}");
        // A conflict is the caller's error, with no internal text.
        let mut again = plain;
        again["commandId"] = json!("c3");
        let (status, body) = post(&admin, again).await;
        assert_eq!(status, 400, "{body}");
        let body: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(body["reason"], "invalid_command");
        assert!(
            body.get("cause").is_none() && body.get("message").is_none(),
            "{body}"
        );
        // A read-only session gets the same body shape on the snapshot routes.
        let reader = session(&["access:read"]);
        let (status, body) = call(
            addr,
            &format!("GET /api/orchestration/shell HTTP/1.1\r\nx-t3-orchestration-protocol: 2\r\nauthorization: Bearer {reader}"),
            "",
        )
        .await;
        assert_eq!(status, 403);
        let body: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(body["requiredPermission"], "orchestration:read");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test(flavor = "current_thread")]
    async fn access_routes_issue_scoped_links_list_and_revoke_clients() {
        let (addr, auth) = serve().await;
        let admin = auth
            .issue_session(auth::SessionRequest {
                scopes: vec![
                    "access:read".into(),
                    "access:write".into(),
                    "relay:read".into(),
                ],
                label: Some("Orbit Gateway".into()),
                subject: None,
                ttl_ms: auth::SESSION_TTL_MS,
            })
            .unwrap();
        let bearer = format!("authorization: Bearer {}", admin.token);
        let post = |path: &str, body: &str| {
            let head =
                format!("POST {path} HTTP/1.1\r\n{bearer}\r\ncontent-type: application/json");
            let body = body.to_owned();
            async move { call(addr, &head, &body).await }
        };

        let (status, body) = post(
            "/api/auth/pairing-token",
            r#"{"label":"node via Orbit","scopes":["relay:read","access:read"]}"#,
        )
        .await;
        assert_eq!(status, 200, "{body}");
        let link: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(link["label"], "node via Orbit");
        // A scope the caller lacks is refused with the exact permission.
        let (status, body) = post(
            "/api/auth/pairing-token",
            r#"{"scopes":["settings:write"]}"#,
        )
        .await;
        assert_eq!(status, 403);
        assert_eq!(
            serde_json::from_str::<Value>(&body).unwrap()["requiredPermission"],
            "settings:write"
        );
        let (status, _) = post(
            "/api/auth/pairing-token",
            r#"{"scopes":["access:read","access:read"]}"#,
        )
        .await;
        assert_eq!(status, 400);
        // `purpose: "peer-link"` needs its `access`; alone, or with any other purpose, it is
        // refused and no code is issued (`AuthCreatePairingCredentialInput`).
        let links_before = auth.pairing_links().len();
        for body in [
            r#"{"purpose":"peer-link"}"#,
            r#"{"purpose":"peer-link","scopes":["access:read"]}"#,
            r#"{"purpose":"startup"}"#,
        ] {
            let (status, reply) = post("/api/auth/pairing-token", body).await;
            assert_eq!(status, 400, "{body}: {reply}");
            assert!(!reply.contains(r#""credential""#), "{body}: {reply}");
        }
        assert_eq!(auth.pairing_links().len(), links_before);
        // `sessionTtl` takes only `until-revoked`, on plain and peer-link codes. Any other
        // explicit value, `null` and numbers too, is 400; only an omitted field keeps the default.
        for body in [
            r#"{"sessionTtl":"30d"}"#,
            r#"{"sessionTtl":null}"#,
            r#"{"sessionTtl":3600}"#,
            r#"{"sessionTtl":0}"#,
            r#"{"access":"auto","purpose":"peer-link","sessionTtl":"forever"}"#,
            r#"{"access":"auto","purpose":"peer-link","sessionTtl":null}"#,
            r#"{"access":"auto","purpose":"peer-link","sessionTtl":3600}"#,
        ] {
            let (status, reply) = post("/api/auth/pairing-token", body).await;
            assert_eq!(status, 400, "{body}: {reply}");
            assert_eq!(
                serde_json::from_str::<Value>(&reply).unwrap()["code"],
                "invalid_session_ttl",
                "{body}: {reply}"
            );
        }
        let (status, body) = post(
            "/api/auth/pairing-token",
            r#"{"scopes":["access:read"],"sessionTtl":"until-revoked"}"#,
        )
        .await;
        assert_eq!(status, 200, "{body}");
        let long: Value = serde_json::from_str(&body).unwrap();
        let held = auth
            .exchange(
                long["credential"].as_str().unwrap(),
                None,
                ClientInfo::default(),
            )
            .unwrap();
        assert!(
            held.principal.expires_at_ms > admin.principal.expires_at_ms + auth::SESSION_TTL_MS
        );

        let device = auth
            .exchange(
                link["credential"].as_str().unwrap(),
                None,
                ClientInfo::default(),
            )
            .unwrap();
        let (status, body) = call(
            addr,
            &format!("GET /api/auth/clients HTTP/1.1\r\n{bearer}"),
            "",
        )
        .await;
        assert_eq!(status, 200);
        let clients: Vec<Value> = serde_json::from_str(&body).unwrap();
        assert_eq!(clients.len(), 3);
        assert!(
            clients
                .iter()
                .any(|c| c["current"] == true && c["client"]["label"] == "Orbit Gateway")
        );

        // `extend`: the caller's own session without `sessionId`, another's with it.
        let (status, body) = post(
            "/api/auth/clients/extend",
            r#"{"sessionTtl":"until-revoked"}"#,
        )
        .await;
        assert_eq!(status, 200, "{body}");
        let extended: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(extended["sessionId"], admin.principal.session_id.as_str());
        // The 30-day device session lacks access:write: it may not extend, not even itself.
        let before = auth
            .authenticate_bearer(&device.token)
            .unwrap()
            .unwrap()
            .expires_at_ms;
        let device_head = format!(
            "POST /api/auth/clients/extend HTTP/1.1\r\nauthorization: Bearer {}\r\ncontent-type: application/json",
            device.token
        );
        for body in [
            r#"{"sessionTtl":"until-revoked"}"#.to_owned(),
            format!(
                r#"{{"sessionId":"{}","sessionTtl":"until-revoked"}}"#,
                device.principal.session_id
            ),
        ] {
            let (status, reply) = call(addr, &device_head, &body).await;
            assert_eq!(status, 403, "{body}: {reply}");
            assert_eq!(
                serde_json::from_str::<Value>(&reply).unwrap()["requiredPermission"],
                "access:write"
            );
        }
        assert_eq!(
            auth.authenticate_bearer(&device.token)
                .unwrap()
                .unwrap()
                .expires_at_ms,
            before
        );
        // A peer link's MCP session extends itself, and only itself. Other MCP sessions may not.
        let mcp_session = |peer_link| {
            auth.issue_mcp_client_session(
                "Conn · holder",
                "auto-accept-edits",
                peer_link,
                ClientInfo::default(),
                auth::MCP_CLIENT_SESSION_TTL_MS,
            )
            .unwrap()
        };
        let (peer, agent) = (mcp_session(true), mcp_session(false));
        let mcp_head = |token: &str| {
            format!(
                "POST /api/auth/clients/extend HTTP/1.1\r\nauthorization: Bearer {token}\r\ncontent-type: application/json"
            )
        };
        for (token, body) in [
            (
                &peer.token,
                format!(
                    r#"{{"sessionId":"{}","sessionTtl":"until-revoked"}}"#,
                    peer.principal.session_id
                ),
            ),
            (&agent.token, r#"{"sessionTtl":"until-revoked"}"#.to_owned()),
        ] {
            let (status, reply) = call(addr, &mcp_head(token), &body).await;
            assert_eq!(status, 403, "{body}: {reply}");
        }
        let (status, body) = call(
            addr,
            &mcp_head(&peer.token),
            r#"{"sessionTtl":"until-revoked"}"#,
        )
        .await;
        assert_eq!(status, 200, "{body}");
        let extended: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(extended["sessionId"], peer.principal.session_id.as_str());
        let a_year_on = iso_from_ms(peer.principal.expires_at_ms + 365 * 24 * 3_600_000);
        assert!(extended["expiresAt"].as_str().unwrap() > a_year_on.as_str());
        for token in [&peer.token, &agent.token] {
            auth.logout(token).unwrap().unwrap();
        }
        let device_ttl =
            |ttl: &str| format!(r#"{{"sessionId":"{}"{ttl}}}"#, device.principal.session_id);
        for ttl in [
            r#","sessionTtl":"1h""#,
            r#","sessionTtl":null"#,
            r#","sessionTtl":3600"#,
            "",
        ] {
            let (status, reply) = post("/api/auth/clients/extend", &device_ttl(ttl)).await;
            assert_eq!(status, 400, "{ttl}: {reply}");
            assert_eq!(
                serde_json::from_str::<Value>(&reply).unwrap()["code"],
                "invalid_session_ttl",
                "{ttl}: {reply}"
            );
        }
        let (status, body) = post(
            "/api/auth/clients/extend",
            &device_ttl(r#","sessionTtl":"until-revoked""#),
        )
        .await;
        assert_eq!(status, 200, "{body}");
        assert!(
            auth.authenticate_bearer(&device.token)
                .unwrap()
                .unwrap()
                .expires_at_ms
                > admin.principal.expires_at_ms + auth::SESSION_TTL_MS
        );
        let (status, _) = post(
            "/api/auth/clients/extend",
            r#"{"sessionId":"no-such-session","sessionTtl":"until-revoked"}"#,
        )
        .await;
        assert_eq!(status, 404);

        let mine = format!(r#"{{"sessionId":"{}"}}"#, admin.principal.session_id);
        let (status, body) = post("/api/auth/clients/revoke", &mine).await;
        assert_eq!(status, 403);
        assert_eq!(
            serde_json::from_str::<Value>(&body).unwrap()["reason"],
            "current_session_revoke_not_allowed"
        );
        let theirs = format!(r#"{{"sessionId":"{}"}}"#, device.principal.session_id);
        let (status, body) = post("/api/auth/clients/revoke", &theirs).await;
        assert_eq!((status, body.as_str()), (200, r#"{"revoked":true}"#));
        assert!(auth.authenticate_bearer(&device.token).unwrap().is_none());

        let unused = auth
            .issue_pairing_code(None, auth::PAIRING_CODE_TTL_MS)
            .unwrap();
        let (_, body) = post(
            "/api/auth/pairing-links/revoke",
            &format!(r#"{{"id":"{}"}}"#, unused.id),
        )
        .await;
        assert_eq!(body, r#"{"revoked":true}"#);
        // `logout` ends the caller's own until-revoked session at once, with no access:write,
        // and announces it so its sockets close. A repeat is the normal 401.
        let mut changes = auth.subscribe();
        let held_bearer = format!("authorization: Bearer {}", held.token);
        let logout = format!("POST /api/auth/logout HTTP/1.1\r\n{held_bearer}");
        let (status, body) = call(addr, &logout, "").await;
        assert_eq!(status, 200, "{body}");
        assert_eq!(
            serde_json::from_str::<Value>(&body).unwrap(),
            json!({"sessionId": held.principal.session_id, "revoked": true})
        );
        assert_eq!(
            changes.try_recv().unwrap(),
            AccessChange::ClientRemoved(held.principal.session_id.clone())
        );
        assert!(auth.authenticate_bearer(&held.token).unwrap().is_none());
        let (status, _) = call(addr, &logout, "").await;
        assert_eq!(status, 401);
        let (status, _) = call(
            addr,
            &format!("GET /api/auth/clients HTTP/1.1\r\n{held_bearer}"),
            "",
        )
        .await;
        assert_eq!(status, 401);
        let (_, body) = post("/api/auth/clients/revoke-others", "").await;
        assert_eq!(body, r#"{"revokedCount":0}"#);
        // Without access:read the list is refused.
        let (status, _) = call(addr, "GET /api/auth/clients HTTP/1.1", "").await;
        assert_eq!(status, 401);
    }

    #[tokio::test(flavor = "current_thread")]
    async fn a_revoked_session_loses_its_open_socket() {
        let (addr, auth) = serve().await;
        let session = auth
            .exchange(
                &auth
                    .issue_pairing_code(None, auth::PAIRING_CODE_TTL_MS)
                    .unwrap()
                    .code,
                None,
                ClientInfo::default(),
            )
            .unwrap();
        let (ticket, _) = auth
            .issue_ticket(&session.token, Some("rpc"))
            .unwrap()
            .unwrap();
        let mut stream = tokio::net::TcpStream::connect(addr).await.unwrap();
        let request = format!(
            "GET /ws?orchestrationProtocol=2&wsTicket={ticket} HTTP/1.1\r\nhost: {addr}\r\n{UPGRADE}\r\n\r\n"
        );
        stream.write_all(request.as_bytes()).await.unwrap();
        let mut buf = [0u8; 1024];
        let n = stream.read(&mut buf).await.unwrap();
        assert!(buf[..n].starts_with(b"HTTP/1.1 101"));
        // Connected sockets show in the access list.
        let listed = auth.client_session(&session.principal.session_id, None);
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        let mut connected = listed.is_some_and(|s| s.connected);
        while !connected && tokio::time::Instant::now() < deadline {
            tokio::task::yield_now().await;
            connected = auth
                .client_session(&session.principal.session_id, None)
                .is_some_and(|s| s.connected);
        }
        assert!(connected);
        auth.revoke_session(None, &session.principal.session_id)
            .unwrap()
            .unwrap();
        let closed = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                match stream.read(&mut buf).await {
                    Ok(0) | Err(_) => break,
                    Ok(_) => continue,
                }
            }
        })
        .await;
        assert!(closed.is_ok(), "the socket stayed open after revocation");
    }

    /// `/ws` answers a permessage-deflate offer and stays plain without one.
    #[tokio::test(flavor = "current_thread")]
    async fn the_main_socket_deflates_only_when_offered() {
        let (addr, auth) = serve().await;
        let token = standard_session(&auth);
        let head = |extra: &str| {
            format!(
                "GET /ws?orchestrationProtocol=2 HTTP/1.1\r\nauthorization: Bearer {token}\r\n{UPGRADE}{extra}"
            )
        };
        let offered = "\r\nsec-websocket-extensions: permessage-deflate; client_max_window_bits";
        let (status, response, _) = call_full(addr, &head(offered), "").await;
        assert_eq!(status, 101);
        assert!(
            response.contains("sec-websocket-extensions: permessage-deflate"),
            "{response}"
        );
        let (status, response, _) = call_full(addr, &head(""), "").await;
        assert_eq!(status, 101);
        assert!(!response.contains("sec-websocket-extensions"), "{response}");
    }

    /// A large message crosses compressed both ways and arrives whole.
    #[tokio::test(flavor = "current_thread")]
    async fn a_large_message_round_trips_compressed() {
        let auth = AuthStore::in_memory();
        let mut table = MethodTable::new();
        // Input echoed back: 2 MB of text that compresses like JSON does.
        table.unary(
            "server.getConfig",
            |_, input: Value| async move { Ok(input) },
        );
        let state = AppState {
            table: Arc::new(table),
            auth: auth.clone(),
            descriptor: crate::environment::fixed_descriptor(crate::environment::descriptor(
                "env-test", "Test", false, None,
            )),
            engine: None,
            deps: Default::default(),
        };
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, router(state)).await });
        let token = standard_session(&auth);
        let url = format!("ws://{addr}/ws?orchestrationProtocol=2")
            .parse()
            .unwrap();
        let request = yawc::HttpRequestBuilder::new()
            .header(header::AUTHORIZATION, format!("Bearer {token}"));
        let mut socket = yawc::WebSocket::connect(url)
            .with_options(
                yawc::Options::default()
                    .with_max_payload_read(MAX_MESSAGE_BYTES)
                    .with_compression_level(yawc::CompressionLevel::fast()),
            )
            .with_request(request)
            .await
            .unwrap();
        let big: String = (0..40_000)
            .map(|n| format!("{{\"sequence\":{n},\"kind\":\"event\"}},"))
            .collect();
        let call = json!({"_tag": "Request", "id": "1", "tag": "server.getConfig",
            "payload": {"big": big}, "headers": []});
        futures_util::SinkExt::send(&mut socket, yawc::Frame::text(call.to_string()))
            .await
            .unwrap();
        let reply = loop {
            let frame = socket.next_frame().await.unwrap();
            if frame.opcode() == yawc::OpCode::Text {
                break frame;
            }
        };
        let reply: Value = serde_json::from_slice(reply.payload()).unwrap();
        assert_eq!(reply["exit"]["value"]["big"].as_str(), Some(big.as_str()));
    }

    fn standard_session(auth: &AuthStore) -> String {
        auth.issue_session(auth::SessionRequest {
            scopes: auth::STANDARD_SCOPES
                .iter()
                .map(|s| (*s).to_owned())
                .collect(),
            label: None,
            subject: None,
            ttl_ms: auth::SESSION_TTL_MS,
        })
        .unwrap()
        .token
    }

    /// The preview viewer socket ends with its session too, on revoke and on logout.
    #[tokio::test(flavor = "current_thread")]
    async fn a_revoked_session_loses_its_preview_socket() {
        let root = std::env::temp_dir().join(format!("conn-http-preview-{}", auth::random_hex(6)));
        let preview = conn_preview::tabs::Preview::with_fixture(
            root.clone(),
            std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                .join("../conn-preview/tests/fake-chrome.py"),
        );
        let opened = preview
            .invoke("thread", "agent", "open", json!({}))
            .await
            .unwrap();
        let tab = opened["tabId"].as_str().unwrap().to_owned();
        let (addr, auth) = serve_with_deps(
            None,
            crate::methods::Deps {
                features: crate::feature_ports::ServerFeatures {
                    preview: Some(preview.clone()),
                    ..Default::default()
                },
                ..Default::default()
            },
        )
        .await;
        for end in ["revoke", "logout"] {
            let session = auth
                .issue_session(auth::SessionRequest {
                    scopes: vec!["orchestration:read".into()],
                    label: None,
                    subject: None,
                    ttl_ms: auth::MAX_TTL_MS,
                })
                .unwrap();
            let mut stream = tokio::net::TcpStream::connect(addr).await.unwrap();
            let request = format!(
                "GET /api/preview-stream/ws?threadId=thread&tabId={tab} HTTP/1.1\r\nhost: {addr}\r\nauthorization: Bearer {}\r\n{UPGRADE}\r\n\r\n",
                session.token
            );
            stream.write_all(request.as_bytes()).await.unwrap();
            let mut buf = [0u8; 4096];
            let n = stream.read(&mut buf).await.unwrap();
            assert!(
                buf[..n].starts_with(b"HTTP/1.1 101"),
                "{end}: {}",
                String::from_utf8_lossy(&buf[..n])
            );
            match end {
                "revoke" => {
                    auth.revoke_session(None, &session.principal.session_id)
                        .unwrap()
                        .unwrap();
                }
                _ => {
                    let logout = format!(
                        "POST /api/auth/logout HTTP/1.1\r\nauthorization: Bearer {}",
                        session.token
                    );
                    assert_eq!(call(addr, &logout, "").await.0, 200);
                }
            }
            let closed = tokio::time::timeout(Duration::from_secs(5), async {
                loop {
                    match stream.read(&mut buf).await {
                        Ok(0) | Err(_) => break,
                        Ok(_) => continue,
                    }
                }
            })
            .await;
            assert!(closed.is_ok(), "the preview socket stayed open after {end}");
        }
        preview.shutdown().await;
        let _ = tokio::fs::remove_dir_all(root).await;
    }

    /// Revocation ends the preview socket while a viewer command waits on the browser: the
    /// fake browser never answers `Input.insertText`, and the socket still closes at once.
    #[tokio::test(flavor = "current_thread")]
    async fn a_preview_socket_closes_mid_command_on_revoke_and_logout() {
        use futures_util::{SinkExt, StreamExt};
        use tokio_tungstenite::tungstenite::{Message, client::IntoClientRequest};
        let root = std::env::temp_dir().join(format!("conn-http-hang-{}", auth::random_hex(6)));
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("hang-Input.insertText"), "").unwrap();
        let pending = root.join("pending-Input.insertText");
        let preview = conn_preview::tabs::Preview::with_fixture(
            root.clone(),
            std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                .join("../conn-preview/tests/fake-chrome.py"),
        );
        let opened = preview
            .invoke("thread", "agent", "open", json!({}))
            .await
            .unwrap();
        let tab = opened["tabId"].as_str().unwrap().to_owned();
        let (addr, auth) = serve_with_deps(
            None,
            crate::methods::Deps {
                features: crate::feature_ports::ServerFeatures {
                    preview: Some(preview.clone()),
                    ..Default::default()
                },
                ..Default::default()
            },
        )
        .await;
        for end in ["revoke", "logout"] {
            let _ = std::fs::remove_file(&pending);
            let session = auth
                .issue_session(auth::SessionRequest {
                    scopes: vec!["orchestration:read".into(), "preview:operate".into()],
                    label: None,
                    subject: None,
                    ttl_ms: auth::MAX_TTL_MS,
                })
                .unwrap();
            let mut request =
                format!("ws://{addr}/api/preview-stream/ws?threadId=thread&tabId={tab}")
                    .into_client_request()
                    .unwrap();
            request.headers_mut().insert(
                "authorization",
                format!("Bearer {}", session.token).parse().unwrap(),
            );
            let tcp = tokio::net::TcpStream::connect(addr).await.unwrap();
            let (mut socket, _) = tokio_tungstenite::client_async(request, tcp).await.unwrap();
            // The control message first; take control, then send a command the browser holds.
            let control = socket.next().await.unwrap().unwrap();
            assert!(matches!(control, Message::Text(_)), "{end}: {control:?}");
            socket
                .send(Message::Text(
                    json!({"type": "takeControl"}).to_string().into(),
                ))
                .await
                .unwrap();
            socket
                .send(Message::Text(
                    json!({"type": "text", "text": "x"}).to_string().into(),
                ))
                .await
                .unwrap();
            let arrived = tokio::time::timeout(Duration::from_secs(5), async {
                while !pending.exists() {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            })
            .await;
            assert!(
                arrived.is_ok(),
                "{end}: the command never reached the browser"
            );
            match end {
                "revoke" => {
                    auth.revoke_session(None, &session.principal.session_id)
                        .unwrap()
                        .unwrap();
                }
                _ => {
                    let logout = format!(
                        "POST /api/auth/logout HTTP/1.1\r\nauthorization: Bearer {}",
                        session.token
                    );
                    assert_eq!(call(addr, &logout, "").await.0, 200);
                }
            }
            // The browser's reply never comes, so only revocation can close the socket.
            let closed = tokio::time::timeout(Duration::from_secs(5), async {
                while let Some(Ok(message)) = socket.next().await {
                    if matches!(message, Message::Close(_)) {
                        break;
                    }
                }
            })
            .await;
            assert!(
                closed.is_ok(),
                "the preview socket stayed open mid-command after {end}"
            );
        }
        preview.shutdown().await;
        let _ = tokio::fs::remove_dir_all(root).await;
    }

    /// `CREDENTIAL_RESPONSE_HEADERS`: no cache may keep a token or a ticket.
    #[tokio::test(flavor = "current_thread")]
    async fn credential_responses_are_never_cached() {
        let (addr, auth) = serve().await;
        let code = auth
            .issue_pairing_code(None, auth::PAIRING_CODE_TTL_MS)
            .unwrap()
            .code;
        let form = format!(
            "grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Atoken-exchange&subject_token={code}&subject_token_type=urn%3At3%3Aparams%3Aoauth%3Atoken-type%3Aenvironment-bootstrap&requested_token_type=urn%3Aietf%3Aparams%3Aoauth%3Atoken-type%3Aaccess_token"
        );
        let head = "POST /oauth/token HTTP/1.1\r\ncontent-type: application/x-www-form-urlencoded";
        let (status, response_head, body) = call_full(addr, head, &form).await;
        assert_eq!(status, 200, "{body}");
        let token: Value = serde_json::from_str(&body).unwrap();
        let bearer = format!(
            "authorization: Bearer {}",
            token["access_token"].as_str().unwrap()
        );
        let mut heads = vec![response_head];
        for path in [
            "/api/auth/websocket-ticket",
            "/api/auth/websocket-ticket/rpc",
        ] {
            let (status, head, _) =
                call_full(addr, &format!("POST {path} HTTP/1.1\r\n{bearer}"), "").await;
            assert_eq!(status, 200);
            heads.push(head);
        }
        let (status, head, _) = call_full(
            addr,
            &format!("POST /api/auth/pairing-token HTTP/1.1\r\n{bearer}\r\ncontent-type: application/json"),
            "{}",
        )
        .await;
        assert_eq!(status, 200);
        heads.push(head);
        for head in heads {
            assert!(head.contains("\r\ncache-control: no-store"), "{head}");
            assert!(head.contains("\r\npragma: no-cache"), "{head}");
        }
    }

    /// A storage failure in the exchange is the server's fault (`access_token_issuance_failed`),
    /// never a bad credential.
    #[tokio::test(flavor = "current_thread")]
    async fn a_storage_failure_in_the_exchange_answers_500() {
        let dir = std::env::temp_dir().join(format!("conn-server-http-ro-{}", auth::random_hex(6)));
        std::fs::create_dir_all(&dir).unwrap();
        let auth = AuthStore::open(dir.join("auth.json")).unwrap();
        let state = AppState {
            table: Arc::new(MethodTable::new()),
            auth: auth.clone(),
            descriptor: crate::environment::fixed_descriptor(crate::environment::descriptor(
                "env-test", "Test", false, None,
            )),
            engine: None,
            deps: Default::default(),
        };
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, router(state)).await });
        let code = auth
            .issue_pairing_code(None, auth::PAIRING_CODE_TTL_MS)
            .unwrap()
            .code;
        let form = format!(
            "grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Atoken-exchange&subject_token={code}&subject_token_type=urn%3At3%3Aparams%3Aoauth%3Atoken-type%3Aenvironment-bootstrap&requested_token_type=urn%3Aietf%3Aparams%3Aoauth%3Atoken-type%3Aaccess_token"
        );
        let head = "POST /oauth/token HTTP/1.1\r\ncontent-type: application/x-www-form-urlencoded";
        let app = auth.app_handle_for_test().unwrap().clone();
        app.scope(async || {
            laravel::db::query!(
                "CREATE TRIGGER fail_http_auth_insert BEFORE INSERT ON auth_sessions
                 BEGIN SELECT RAISE(ABORT, 'simulated storage failure'); END"
            )
            .statement()
            .await
        })
        .await
        .unwrap();
        let (status, body) = call(addr, head, &form).await;
        app.scope(async || {
            laravel::db::query!("DROP TRIGGER fail_http_auth_insert")
                .statement()
                .await
        })
        .await
        .unwrap();
        assert_eq!(status, 500, "{body}");
        assert_eq!(
            serde_json::from_str::<Value>(&body).unwrap()["reason"],
            "access_token_issuance_failed"
        );
        // The code was not spent.
        let (status, body) = call(addr, head, &form).await;
        assert_eq!(status, 200, "{body}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test(flavor = "current_thread")]
    async fn refuses_other_protocol_versions_before_auth() {
        let (addr, _) = serve().await;
        for query in ["", "orchestrationProtocol=1", "orchestrationProtocol=3"] {
            let (status, body) =
                call(addr, &format!("GET /ws?{query} HTTP/1.1\r\n{UPGRADE}"), "").await;
            assert_eq!(status, 426);
            let body: Value = serde_json::from_str(&body).unwrap();
            assert_eq!(body["code"], "orchestration_protocol_incompatible");
            assert_eq!(body["orchestrationProtocolVersion"], 2);
        }
    }

    #[tokio::test(flavor = "current_thread")]
    async fn dpop_exchanges_are_refused_without_spending_the_code() {
        let (addr, auth) = serve().await;
        let code = auth
            .issue_pairing_code(None, auth::PAIRING_CODE_TTL_MS)
            .unwrap()
            .code;
        let form = format!(
            "grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Atoken-exchange&subject_token={code}&subject_token_type=urn%3At3%3Aparams%3Aoauth%3Atoken-type%3Aenvironment-bootstrap&requested_token_type=urn%3Aietf%3Aparams%3Aoauth%3Atoken-type%3Aaccess_token"
        );
        let head = "POST /oauth/token HTTP/1.1\r\ncontent-type: application/x-www-form-urlencoded";
        let (status, _) = call(addr, &format!("{head}\r\ndpop: x.y.z"), &form).await;
        assert_eq!(status, 401);
        let (status, _) = call(addr, head, &form).await;
        assert_eq!(status, 200);
    }
    #[tokio::test(flavor = "current_thread")]
    async fn pull_request_diff_http_requires_the_read_scope_and_preserves_typed_errors() {
        let (addr, auth) = serve().await;
        let session = |scopes: &[&str]| {
            auth.issue_session(auth::SessionRequest {
                scopes: scopes.iter().map(|s| s.to_string()).collect(),
                label: None,
                subject: None,
                ttl_ms: auth::SESSION_TTL_MS,
            })
            .expect("session")
            .token
        };
        let denied = session(&["access:read"]);
        let reader = session(&["orchestration:read"]);
        let head = "POST /api/pull-requests/diff HTTP/1.1\r\ncontent-type: application/json";
        let body = json!({"projectId":"missing","host":"github.com","repository":"a/b","number":7})
            .to_string();
        assert_eq!(call(addr, head, &body).await.0, 401, "bearer required");
        assert_eq!(
            call(addr, head, "{").await.0,
            401,
            "auth precedes JSON decoding"
        );
        assert_eq!(
            call(
                addr,
                &format!("{head}\r\nauthorization: Bearer {denied}"),
                "{"
            )
            .await
            .0,
            403,
            "scope precedes JSON decoding"
        );
        let (status, body_denied) = call(
            addr,
            &format!("{head}\r\nauthorization: Bearer {denied}"),
            &body,
        )
        .await;
        assert_eq!(status, 403, "{body_denied}");
        let denied: Value = serde_json::from_str(&body_denied).expect("permission error");
        assert_eq!(
            denied["requiredPermission"], "orchestration:read",
            "HTTP and WS use the same permission"
        );
        let (status, error) = call(
            addr,
            &format!("{head}\r\nauthorization: Bearer {reader}"),
            &body,
        )
        .await;
        assert_eq!(status, 503, "{error}");
        let error: Value = serde_json::from_str(&error).expect("typed PR error");
        assert_eq!(
            error["_tag"], "PullRequestUnavailableError",
            "typed error body"
        );
    }

    /// Blocking `AuthStore` disk I/O (lock contention on `auth.lock`) must run on the blocking
    /// pool so `/health` stays responsive on the single-threaded Tokio reactor.
    #[expect(
        clippy::await_holding_lock,
        reason = "test intentionally holds auth write_lock across await to verify revoke endpoints block on spawn_blocking, not the reactor"
    )]
    #[tokio::test(flavor = "current_thread")]
    async fn revoke_endpoints_do_not_block_the_single_threaded_reactor() {
        let dir = std::env::temp_dir().join(format!("conn-http-nonblock-{}", auth::random_hex(6)));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("auth.json");
        let auth = AuthStore::open(file.clone()).unwrap();
        let admin = auth
            .issue_session(auth::SessionRequest {
                scopes: auth::STANDARD_SCOPES
                    .iter()
                    .map(|s| s.to_string())
                    .collect(),
                label: Some("admin".into()),
                subject: None,
                ttl_ms: auth::SESSION_TTL_MS,
            })
            .unwrap();
        let other = auth
            .issue_session(auth::SessionRequest {
                scopes: vec!["access:read".into()],
                label: Some("other".into()),
                subject: None,
                ttl_ms: auth::SESSION_TTL_MS,
            })
            .unwrap();
        let link = auth
            .issue_pairing_code(Some("temp".into()), auth::PAIRING_CODE_TTL_MS)
            .unwrap();

        let state = AppState {
            table: Arc::new(MethodTable::new()),
            auth: auth.clone(),
            descriptor: tokio::sync::watch::channel(json!({})).1,
            engine: None,
            deps: Default::default(),
        };
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, router(state)).await });

        // Hold the auth store's write lock so revoke requests block inside `spawn_blocking`.
        let lock_file = auth.lock_writes_for_test();

        let revoke_link_head = format!(
            "POST /api/auth/pairing-links/revoke HTTP/1.1\r\nauthorization: Bearer {}\r\ncontent-type: application/json",
            admin.token
        );
        let revoke_link_body = json!({"id": link.id}).to_string();
        let revoke_others_head = format!(
            "POST /api/auth/clients/revoke-others HTTP/1.1\r\nauthorization: Bearer {}",
            admin.token
        );

        let link_task =
            tokio::spawn(async move { call(addr, &revoke_link_head, &revoke_link_body).await });
        let others_task = tokio::spawn(async move { call(addr, &revoke_others_head, "").await });

        // Give the revoke handlers a moment to enter `spawn_blocking` and block on `auth.lock`.
        tokio::time::sleep(Duration::from_millis(50)).await;

        // If either handler blocked the current_thread reactor, `/health` would deadlock here.
        let (health_status, _) = tokio::time::timeout(
            Duration::from_secs(2),
            call(addr, "GET /health HTTP/1.1", ""),
        )
        .await
        .expect("reactor remained responsive while revoke waited on auth.lock");
        assert_eq!(health_status, 200);
        assert!(
            !link_task.is_finished(),
            "link revoke still waiting on lock"
        );
        assert!(
            !others_task.is_finished(),
            "revoke-others still waiting on lock"
        );

        drop(lock_file);
        let (link_status, link_resp) = tokio::time::timeout(Duration::from_secs(2), link_task)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(link_status, 200, "{link_resp}");
        assert_eq!(
            serde_json::from_str::<Value>(&link_resp).unwrap()["revoked"],
            json!(true)
        );

        let (others_status, others_resp) =
            tokio::time::timeout(Duration::from_secs(2), others_task)
                .await
                .unwrap()
                .unwrap();
        assert_eq!(others_status, 200, "{others_resp}");
        assert_eq!(
            serde_json::from_str::<Value>(&others_resp).unwrap()["revokedCount"],
            json!(1)
        );
        assert!(auth.authenticate_bearer(&other.token).unwrap().is_none());

        // External CLI writes are still observed via `refresh_read` on HTTP read endpoints.
        let cli = AuthStore::open(file).unwrap();
        let cli_session = cli
            .issue_session(auth::SessionRequest {
                scopes: vec!["access:read".into()],
                label: Some("cli".into()),
                subject: None,
                ttl_ms: auth::SESSION_TTL_MS,
            })
            .unwrap();
        let (sess_status, sess_body) = call(
            addr,
            &format!(
                "GET /api/auth/session HTTP/1.1\r\nauthorization: Bearer {}",
                cli_session.token
            ),
            "",
        )
        .await;
        assert_eq!(sess_status, 200, "{sess_body}");
        assert_eq!(
            serde_json::from_str::<Value>(&sess_body).unwrap()["authenticated"],
            json!(true)
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Finding 5: HTTP guards (`GET /api/auth/clients`, `GET /api/auth/session`,
    /// `POST /api/auth/websocket-ticket`, `GET /ws`) must fail closed with `500`
    /// (`EnvironmentInternalError`) when `AuthStore` refresh fails, rather than authorizing a
    /// previously cached bearer token from stale in-memory state.
    #[tokio::test]
    async fn http_guards_return_500_on_auth_refresh_failure() {
        let dir = std::env::temp_dir().join(format!(
            "conn-http-auth-fail-closed-{}",
            auth::random_hex(6)
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        let file = dir.join("auth.json");
        let auth = AuthStore::open(file).expect("open auth store");
        let session = auth
            .issue_session(auth::SessionRequest {
                scopes: vec!["access:read".into(), "orchestration:read".into()],
                label: Some("cached-http-client".into()),
                subject: None,
                ttl_ms: auth::SESSION_TTL_MS,
            })
            .expect("issue session");
        let state = AppState {
            table: Arc::new(MethodTable::new()),
            auth: Arc::clone(&auth),
            descriptor: tokio::sync::watch::channel(json!({})).1,
            engine: None,
            deps: Default::default(),
        };
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind test listener");
        let addr = listener.local_addr().expect("local addr");
        tokio::spawn(async move { axum::serve(listener, router(state)).await });

        let bearer_header = format!("authorization: Bearer {}", session.token);
        let (status, body) = call(
            addr,
            &format!("GET /api/auth/clients HTTP/1.1\r\n{bearer_header}"),
            "",
        )
        .await;
        assert_eq!(
            status, 200,
            "cached session should work before DB failure: {body}"
        );

        // Break `auth_meta` to force SQLite refresh errors on every authorization check.
        let app = auth.app_handle_for_test().expect("app handle").clone();
        app.scope(async || {
            laravel::db::query!("DROP TABLE auth_meta")
                .statement()
                .await
        })
        .await
        .expect("drop auth_meta");

        for (label, head) in [
            (
                "clients",
                format!("GET /api/auth/clients HTTP/1.1\r\n{bearer_header}"),
            ),
            (
                "session",
                format!("GET /api/auth/session HTTP/1.1\r\n{bearer_header}"),
            ),
            (
                "websocket-ticket",
                format!("POST /api/auth/websocket-ticket HTTP/1.1\r\n{bearer_header}"),
            ),
            (
                "ws",
                format!("GET /ws?orchestrationProtocol=2 HTTP/1.1\r\n{bearer_header}\r\n{UPGRADE}"),
            ),
        ] {
            let (status, body) = call(addr, &head, "").await;
            assert_eq!(
                status, 500,
                "{label} must fail closed with 500 on auth refresh error: {body}"
            );
            let parsed: Value = serde_json::from_str(&body).expect("json error body");
            assert_eq!(
                parsed["_tag"], "EnvironmentInternalError",
                "{label} must return EnvironmentInternalError"
            );
            assert_eq!(
                parsed["code"], "internal_error",
                "{label} must return internal_error code"
            );
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn trailing_slash_returns_404_and_method_not_allowed_has_empty_body_and_allow_header() {
        let (addr, _auth) = serve().await;

        let (status, _) = call(addr, "GET /health/ HTTP/1.1", "").await;
        assert_eq!(status, 404, "trailing slash on /health/ must return 404");

        let mut stream = tokio::net::TcpStream::connect(addr).await.unwrap();
        stream
            .write_all(b"POST /health HTTP/1.1\r\nhost: localhost\r\nconnection: close\r\n\r\n")
            .await
            .unwrap();
        let mut raw = String::new();
        stream.read_to_string(&mut raw).await.unwrap();
        let (head, body) = raw.split_once("\r\n\r\n").expect("HTTP response");
        assert!(
            head.starts_with("HTTP/1.1 405 "),
            "POST /health must return 405, got: {head}"
        );
        assert!(
            body.is_empty(),
            "405 response body must be empty, got: {body:?}"
        );
        let has_allow = head
            .lines()
            .any(|line| line.to_ascii_lowercase().starts_with("allow:"));
        assert!(has_allow, "405 response must preserve Allow header: {head}");

        for path in ["/health", "/does-not-exist"] {
            let (status, head, body) =
                call_full(addr, &format!("OPTIONS {path} HTTP/1.1"), "").await;
            assert_eq!(status, 204, "OPTIONS {path} must return 204");
            assert!(
                body.is_empty(),
                "OPTIONS {path} body must be empty, got: {body:?}"
            );
            assert!(
                head.contains("access-control-allow-origin: *"),
                "OPTIONS {path} must include CORS headers: {head}"
            );
        }
    }

    #[tokio::test]
    async fn provider_instances_oversized_content_length_checks_auth_and_engine_first() {
        let (addr, auth) = serve().await;
        let session = auth
            .issue_session(auth::SessionRequest {
                scopes: vec!["providers:manage".into()],
                label: Some("admin".into()),
                subject: None,
                ttl_ms: auth::SESSION_TTL_MS,
            })
            .unwrap();

        // Unauthenticated with >16 MiB Content-Length -> 401 (never early 413).
        let unauth_req = "POST /api/settings/provider-instances HTTP/1.1\r\n\
             host: localhost\r\n\
             content-type: application/json\r\n\
             content-length: 20000000\r\n\
             connection: close\r\n\r\n";
        let mut stream = tokio::net::TcpStream::connect(addr).await.unwrap();
        stream.write_all(unauth_req.as_bytes()).await.unwrap();
        let mut unauth_resp = String::new();
        stream.read_to_string(&mut unauth_resp).await.unwrap();
        assert!(
            unauth_resp.starts_with("HTTP/1.1 401 "),
            "unauthenticated oversized request must return 401, got: {unauth_resp}"
        );

        // Authenticated with providers:manage and no engine -> 503 engine_unavailable (never early 413).
        let auth_req = format!(
            "POST /api/settings/provider-instances HTTP/1.1\r\n\
             host: localhost\r\n\
             authorization: Bearer {}\r\n\
             content-type: application/json\r\n\
             content-length: 20000000\r\n\
             connection: close\r\n\r\n",
            session.token
        );
        let mut stream = tokio::net::TcpStream::connect(addr).await.unwrap();
        stream.write_all(auth_req.as_bytes()).await.unwrap();
        let mut auth_resp = String::new();
        stream.read_to_string(&mut auth_resp).await.unwrap();
        assert!(
            auth_resp.starts_with("HTTP/1.1 503 "),
            "authenticated oversized request without engine must return 503, got: {auth_resp}"
        );
        let (_, body) = auth_resp.split_once("\r\n\r\n").unwrap();
        let json: Value = serde_json::from_str(body).unwrap();
        assert_eq!(json, json!({ "reason": "engine_unavailable" }));
    }

    #[tokio::test]
    async fn malformed_oauth_inputs_return_custom_400_envelopes_with_no_store() {
        let dir = std::env::temp_dir().join(format!(
            "conn-malformed-oauth-{}-{}",
            std::process::id(),
            conn_support::uuid_v4()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let auth = AuthStore::open(dir.join("auth.json")).unwrap();
        let oauth = Arc::new(crate::oauth::McpOAuth::new(&dir));
        let deps = crate::methods::Deps {
            oauth: Some(oauth),
            ..crate::methods::Deps::default()
        };
        let (_, descriptor) = tokio::sync::watch::channel(json!({}));
        let state = AppState {
            table: Arc::new(crate::method_table(&deps)),
            auth,
            descriptor,
            engine: None,
            deps,
        };
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, router(state)).await });

        let send_raw = |head: String, body: String| async move {
            let req = format!(
                "{head}\r\nhost: localhost\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                body.len()
            );
            let mut stream = tokio::net::TcpStream::connect(addr).await.unwrap();
            stream.write_all(req.as_bytes()).await.unwrap();
            let mut raw = String::new();
            stream.read_to_string(&mut raw).await.unwrap();
            raw
        };

        let assert_no_store = |head: &str| {
            let lower = head.to_ascii_lowercase();
            assert!(
                lower.contains("cache-control: no-store"),
                "missing cache-control: no-store in: {head}"
            );
            assert!(
                lower.contains("pragma: no-cache"),
                "missing pragma: no-cache in: {head}"
            );
        };

        // POST /oauth/token with malformed form body -> 400 EnvironmentRequestInvalidError + no-store
        let raw = send_raw(
            "POST /oauth/token HTTP/1.1\r\ncontent-type: application/x-www-form-urlencoded".into(),
            "grant_type=only".into(),
        )
        .await;
        let (head, body) = raw.split_once("\r\n\r\n").unwrap();
        assert!(head.starts_with("HTTP/1.1 400 "), "{raw}");
        assert_no_store(head);
        let value: Value = serde_json::from_str(body).unwrap();
        assert_eq!(value["_tag"], "EnvironmentRequestInvalidError");

        // POST /oauth/mcp/decision with `{}` -> 400 AuthMcpApprovalError + no-store
        let raw = send_raw(
            "POST /oauth/mcp/decision HTTP/1.1\r\ncontent-type: application/json".into(),
            "{}".into(),
        )
        .await;
        let (head, body) = raw.split_once("\r\n\r\n").unwrap();
        assert!(head.starts_with("HTTP/1.1 400 "), "{raw}");
        assert_no_store(head);
        let value: Value = serde_json::from_str(body).unwrap();
        assert_eq!(value["_tag"], "AuthMcpApprovalError");

        // POST /oauth/mcp/token with malformed content-type/body -> 400 RFC 6749 error + no-store
        let raw = send_raw(
            "POST /oauth/mcp/token HTTP/1.1\r\ncontent-type: application/json".into(),
            "{}".into(),
        )
        .await;
        let (head, body) = raw.split_once("\r\n\r\n").unwrap();
        assert!(head.starts_with("HTTP/1.1 400 "), "{raw}");
        assert_no_store(head);
        let value: Value = serde_json::from_str(body).unwrap();
        assert_eq!(value["error"], "invalid_request");
        assert!(value["error_description"].as_str().is_some());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn oauth_mcp_preserves_x_forwarded_proto_https_behind_tls_proxy() {
        let dir = std::env::temp_dir().join(format!(
            "conn-oauth-mcp-proto-{}-{}",
            std::process::id(),
            conn_support::uuid_v4()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("settings.json"),
            r#"{"linkedEnvironmentsEnabled":true}"#,
        )
        .unwrap();
        let env = Arc::new(
            crate::environment::Environment::load(
                &dir,
                None,
                dir.clone(),
                crate::restart::Restart::default(),
            )
            .unwrap(),
        );
        let auth = env.auth.clone();
        let oauth = Arc::new(crate::oauth::McpOAuth::new(&dir));
        let deps = crate::methods::Deps {
            oauth: Some(oauth),
            environment: Some(env),
            ..crate::methods::Deps::default()
        };
        let (_, descriptor) = tokio::sync::watch::channel(json!({}));
        let state = AppState {
            table: Arc::new(crate::method_table(&deps)),
            auth: auth.clone(),
            descriptor,
            engine: None,
            deps,
        };
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, router(state)).await });

        // 1. Register an MCP client.
        let reg_body = json!({
            "client_name": "peer-test",
            "redirect_uris": ["http://127.0.0.1:9999/callback"],
            "grant_types": ["authorization_code"],
            "response_types": ["code"],
            "token_endpoint_auth_method": "none",
        })
        .to_string();
        let (reg_status, reg_resp) = call(
            addr,
            "POST /oauth/mcp/register HTTP/1.1\r\ncontent-type: application/json",
            &reg_body,
        )
        .await;
        assert_eq!(reg_status, 201, "{reg_resp}");
        let client_id = serde_json::from_str::<Value>(&reg_resp).unwrap()["client_id"]
            .as_str()
            .unwrap()
            .to_owned();

        // 2. Issue a pairing code and approve with `x-forwarded-proto: https`.
        let pairing = auth
            .issue_pairing(auth::PairingRequest {
                scopes: auth::STANDARD_SCOPES
                    .iter()
                    .map(|s| (*s).to_owned())
                    .collect(),
                label: Some("peer".into()),
                ttl_ms: auth::PAIRING_CODE_TTL_MS,
                session_ttl_ms: None,
            })
            .unwrap();
        let decision_body = json!({
            "authorization": {
                "response_type": "code",
                "client_id": client_id,
                "redirect_uri": "http://127.0.0.1:9999/callback",
                "code_challenge": "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
                "code_challenge_method": "S256",
                "resource": "https://proxy.example.test/mcp",
                "state": "st-1",
            },
            "decision": {
                "_tag": "pairing-code",
                "code": pairing.code,
                "access": "read-only",
            },
        })
        .to_string();
        let req = format!(
            "POST /oauth/mcp/decision HTTP/1.1\r\n\
             host: proxy.example.test\r\n\
             x-forwarded-proto: https\r\n\
             content-type: application/json\r\n\
             content-length: {}\r\n\
             connection: close\r\n\r\n{}",
            decision_body.len(),
            decision_body
        );
        let mut stream = tokio::net::TcpStream::connect(addr).await.unwrap();
        stream.write_all(req.as_bytes()).await.unwrap();
        let mut raw = String::new();
        stream.read_to_string(&mut raw).await.unwrap();
        assert!(
            raw.starts_with("HTTP/1.1 200 "),
            "expected 200 with https resource when x-forwarded-proto: https is preserved, got: {raw}"
        );
        let (_, body) = raw.split_once("\r\n\r\n").unwrap();
        let redirect_to = serde_json::from_str::<Value>(body).unwrap()["redirectTo"]
            .as_str()
            .unwrap()
            .to_owned();
        assert!(
            redirect_to.contains("code="),
            "expected authorization code in redirectTo, got: {redirect_to}"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn unmatched_routes_and_public_files_return_empty_404() {
        let dir =
            std::env::temp_dir().join(format!("conn-http-public-fallback-{}", auth::random_hex(6)));
        let public_dir = dir.join("public");
        std::fs::create_dir_all(&public_dir).unwrap();
        std::fs::write(public_dir.join("secret.txt"), "top-secret-contents").unwrap();

        let laravel_app = crate::laravel_app::AppHandle::boot_with_options(&dir, None, None)
            .await
            .unwrap();
        let auth = AuthStore::open(dir.clone()).unwrap();
        let (_tx, descriptor) = tokio::sync::watch::channel(json!({ "ok": true }));
        let deps = crate::methods::Deps {
            laravel_app: Some(laravel_app.clone()),
            ..Default::default()
        };
        let state = AppState {
            table: Arc::new(MethodTable::new()),
            auth,
            descriptor,
            engine: None,
            deps,
        };
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let app = router(state);
        tokio::spawn(async move {
            let _ = axum::serve(
                listener,
                app.into_make_service_with_connect_info::<std::net::SocketAddr>(),
            )
            .await;
        });

        for path in [
            "/secret.txt",
            "/oauth/authorize",
            "/.well-known/oauth-authorization-server",
            "/does-not-exist",
            "/health/",
        ] {
            let (status, body) = call(addr, &format!("GET {path} HTTP/1.1"), "").await;
            assert_eq!(status, 404, "expected 404 for {path}");
            assert!(
                body.is_empty(),
                "expected empty 0-byte 404 body for {path}, got {} bytes: {body:?}",
                body.len()
            );
        }

        laravel_app.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn registered_laravel_routes_disable_default_timeout_and_match_path_guard() {
        let dir =
            std::env::temp_dir().join(format!("conn-http-routes-timeout-{}", auth::random_hex(6)));
        std::fs::create_dir_all(&dir).unwrap();

        let laravel_app = crate::laravel_app::AppHandle::boot_with_options(&dir, None, None)
            .await
            .unwrap();
        let routes = laravel_app.app().routes();
        let controller_routes: Vec<_> = routes
            .iter()
            .filter(|route| {
                route
                    .handler
                    .starts_with("conn_server::http::controllers::")
            })
            .collect();
        assert_eq!(
            controller_routes.len(),
            29,
            "expected all 29 migrated REST routes"
        );
        for route in controller_routes {
            assert!(
                route
                    .middleware
                    .iter()
                    .any(|mw| mw.ends_with("::Timeout") || mw == "Timeout"),
                "route {} {} must apply Timeout::none(), got middleware {:?}",
                route.methods.join("|"),
                route.uri,
                route.middleware
            );
            let sample_path = route
                .uri
                .replace("{use}", "rpc")
                .replace("{thread_id}", "thread-123");
            assert!(
                controllers::is_registered_path(&sample_path),
                "is_registered_path must accept registered route {} (sample {sample_path})",
                route.uri
            );
        }

        laravel_app.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }
}
