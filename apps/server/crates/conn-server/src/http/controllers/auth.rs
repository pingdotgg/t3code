//! Auth, token exchange, pairing, client session, and WebSocket ticket endpoints.

use std::net::SocketAddr;

use axum::{
    Extension, Form, Json,
    extract::{ConnectInfo, Path},
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
};
use conn_support::time::iso_from_ms;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::{
    AppState,
    auth::{self, ClientInfo, ExchangeError, PairingRequest, Principal, scope_response},
    http::{
        auth_invalid, bearer, error, internal, internal_reason, require_scope_blocking,
        scope_required, trace_id,
    },
};

use super::{app_state, no_store};

const GRANT_TYPE: &str = "urn:ietf:params:oauth:grant-type:token-exchange";
const ACCESS_TOKEN_TYPE: &str = "urn:ietf:params:oauth:token-type:access_token";
const BOOTSTRAP_TOKEN_TYPE: &str = "urn:t3:params:oauth:token-type:environment-bootstrap";

pub async fn session_state(headers: HeaderMap) -> Response {
    let state = match app_state().await {
        Ok(state) => state,
        Err(response) => return response,
    };
    let principal = match bearer(&headers).map(str::to_owned) {
        Some(token) => match state
            .auth
            .blocking(move |auth| auth.authenticate_bearer(&token))
            .await
        {
            Ok(Ok(principal)) => principal,
            Ok(Err(error)) => {
                eprintln!("conn-server: session auth check failed: {error}");
                return internal_reason("auth_verification_failed");
            }
            Err(error) => {
                eprintln!("conn-server: session auth task failed: {error}");
                return internal_reason("auth_verification_failed");
            }
        },
        None => None,
    };
    let Some(principal) = principal else {
        return Json(json!({ "authenticated": false, "auth": state.auth.descriptor() }))
            .into_response();
    };
    let mut body = scope_response(&principal.scopes);
    body["authenticated"] = json!(true);
    body["auth"] = state.auth.descriptor();
    body["sessionMethod"] = json!("bearer-access-token");
    body["expiresAt"] = json!(iso_from_ms(principal.expires_at_ms));
    Json(body).into_response()
}

/// `AuthTokenExchangeRequest`, form encoded.
#[derive(Debug, Deserialize)]
pub struct TokenRequest {
    grant_type: String,
    subject_token: String,
    subject_token_type: String,
    requested_token_type: String,
    scope: Option<String>,
    client_label: Option<String>,
    client_device_type: Option<String>,
    client_os: Option<String>,
}

pub async fn token(
    peer: Option<Extension<ConnectInfo<SocketAddr>>>,
    headers: HeaderMap,
    payload: Result<Form<TokenRequest>, axum::extract::rejection::FormRejection>,
) -> Response {
    let state = match app_state().await {
        Ok(state) => state,
        Err(response) => return response,
    };
    let Form(request) = match payload {
        Ok(form) => form,
        Err(_) => {
            return no_store(error(
                StatusCode::BAD_REQUEST,
                "EnvironmentRequestInvalidError",
                "invalid_request",
                "invalid_command",
            ));
        }
    };
    // The exchange writes `auth.json` and may read T3's pairing table: blocking work.
    let exchanged =
        tokio::task::spawn_blocking(move || exchange_token(&state, peer, &headers, request)).await;
    no_store(exchanged.unwrap_or_else(|_| internal_reason("access_token_issuance_failed")))
}

fn exchange_token(
    state: &AppState,
    peer: Option<Extension<ConnectInfo<SocketAddr>>>,
    headers: &HeaderMap,
    request: TokenRequest,
) -> Response {
    if request.grant_type != GRANT_TYPE
        || request.subject_token_type != BOOTSTRAP_TOKEN_TYPE
        || request.requested_token_type != ACCESS_TOKEN_TYPE
    {
        return error(
            StatusCode::BAD_REQUEST,
            "EnvironmentRequestInvalidError",
            "invalid_request",
            "invalid_command",
        );
    }
    // A DPoP client expects a key-bound token. A bearer token would drop that binding,
    // so refuse before the code is spent.
    if headers.contains_key("dpop") {
        return auth_invalid("invalid_credential");
    }
    let requested: Option<Vec<String>> = request
        .scope
        .as_deref()
        .map(|scope| scope.split_whitespace().map(str::to_owned).collect());
    let device_type = request.client_device_type.filter(|d| {
        matches!(
            d.as_str(),
            "desktop" | "mobile" | "tablet" | "bot" | "unknown"
        )
    });
    let client = ClientInfo::from_request(
        request.client_label,
        device_type,
        request.client_os.filter(|o| !o.trim().is_empty()),
        headers
            .get(header::USER_AGENT)
            .and_then(|v| v.to_str().ok()),
        peer.map(|Extension(ConnectInfo(addr))| addr.ip().to_canonical().to_string()),
    );
    match state
        .auth
        .exchange(&request.subject_token, requested.as_deref(), client)
    {
        Ok(issued) => Json(json!({
            "access_token": issued.token,
            "issued_token_type": ACCESS_TOKEN_TYPE,
            "token_type": "Bearer",
            "expires_in": issued.principal.expires_at_ms.saturating_sub(conn_support::time::now_ms()) / 1000,
            "scope": issued.principal.scopes.join(" "),
        }))
        .into_response(),
        Err(ExchangeError::InvalidCredential) => auth_invalid("invalid_credential"),
        Err(ExchangeError::InvalidScope) => error(
            StatusCode::BAD_REQUEST,
            "EnvironmentRequestInvalidError",
            "invalid_request",
            "invalid_scope",
        ),
        Err(ExchangeError::ScopeNotGranted) => error(
            StatusCode::BAD_REQUEST,
            "EnvironmentRequestInvalidError",
            "invalid_request",
            "scope_not_granted",
        ),
        Err(ExchangeError::Storage) => internal_reason("access_token_issuance_failed"),
    }
}

pub async fn ticket(headers: HeaderMap) -> Response {
    let state = match app_state().await {
        Ok(state) => state,
        Err(response) => return response,
    };
    issue_ticket(&state, &headers, None).await
}

pub async fn ticket_for(Path(route): Path<String>, headers: HeaderMap) -> Response {
    let state = match app_state().await {
        Ok(state) => state,
        Err(response) => return response,
    };
    if route != "rpc" && route != "media" {
        return StatusCode::NOT_FOUND.into_response();
    }
    issue_ticket(&state, &headers, Some(&route)).await
}

async fn issue_ticket(state: &AppState, headers: &HeaderMap, route: Option<&str>) -> Response {
    let Some(token) = bearer(headers).map(str::to_owned) else {
        return auth_invalid("missing_credential");
    };
    let route = route.map(str::to_owned);
    let issued = state
        .auth
        .blocking(move |auth| auth.issue_ticket(&token, route.as_deref()))
        .await;
    match issued {
        Ok(Ok(Some((ticket, expires_at_ms)))) => no_store(
            Json(json!({ "ticket": ticket, "expiresAt": iso_from_ms(expires_at_ms) }))
                .into_response(),
        ),
        Ok(Ok(None)) => auth_invalid("invalid_credential"),
        Ok(Err(crate::auth::AuthError::TicketCapacityReached(_))) => no_store(
            (
                StatusCode::TOO_MANY_REQUESTS,
                Json(json!({ "error": "websocket_ticket_capacity_reached" })),
            )
                .into_response(),
        ),
        Ok(Err(error)) => {
            eprintln!("conn-server: websocket ticket auth failed: {error}");
            internal_reason("websocket_ticket_issuance_failed")
        }
        Err(error) => {
            eprintln!("conn-server: websocket ticket task failed: {error}");
            internal_reason("websocket_ticket_issuance_failed")
        }
    }
}

/// `AuthCreatePairingCredentialInput`, plus Conn's `sessionTtl` for the session the code grants.
#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct PairingTokenRequest {
    label: Option<String>,
    scopes: Option<Vec<String>>,
    access: Option<String>,
    purpose: Option<String>,
    /// Any JSON value, so `null` and numbers reach [`session_ttl`] and get its 400.
    #[serde(default, deserialize_with = "present")]
    session_ttl: Option<Value>,
}

/// A field that is present, `null` included; a missing one stays `None` (`serde(default)`).
fn present<'de, D: serde::Deserializer<'de>>(deserializer: D) -> Result<Option<Value>, D::Error> {
    Value::deserialize(deserializer).map(Some)
}

/// A request's `sessionTtl`: only the string `until-revoked` is taken.
fn session_ttl(value: &Value) -> Option<u64> {
    value.as_str().and_then(auth::parse_session_ttl)
}

/// A `sessionTtl` other than `until-revoked`: 400.
fn invalid_session_ttl() -> Response {
    error(
        StatusCode::BAD_REQUEST,
        "EnvironmentRequestInvalidError",
        "invalid_session_ttl",
        "session_ttl_must_be_until_revoked",
    )
}

/// `POST /api/auth/pairing-token`: a one-time link with the standard scopes or the ones named,
/// each of which the caller must hold. Orbit's Gateway creates its device links here.
pub async fn pairing_token(
    Extension(principal): Extension<Principal>,
    body: Option<Json<PairingTokenRequest>>,
) -> Response {
    let state = match app_state().await {
        Ok(state) => state,
        Err(response) => return response,
    };
    let request = body.map(|Json(b)| b).unwrap_or_default();
    tokio::task::spawn_blocking(move || pairing_token_blocking(&state, &principal, request))
        .await
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

fn pairing_token_blocking(
    state: &AppState,
    principal: &Principal,
    request: PairingTokenRequest,
) -> Response {
    let session_ttl_ms = match &request.session_ttl {
        None => None,
        Some(ttl) => match session_ttl(ttl) {
            Some(ms) => Some(ms),
            None => return invalid_session_ttl(),
        },
    };
    // A peer-link code (`peerLinkPairingCodes`): the scopes its access needs, spent only by a link.
    if let (Some(access), Some("peer-link")) =
        (request.access.as_deref(), request.purpose.as_deref())
        && auth::is_mcp_access(access)
    {
        if let Some(missing) = auth::mcp_client_scopes(access)
            .iter()
            .find(|s| !principal.has_scope(s))
        {
            return scope_required(missing);
        }
        let label = request.label.filter(|l| !l.trim().is_empty());
        let issued = match state
            .auth
            .issue_peer_link_pairing(access, label, session_ttl_ms)
        {
            Ok(issued) => issued,
            Err(e) => return internal("pairing_credential_issuance_failed", e),
        };
        let mut body = json!({
            "id": issued.id,
            "credential": issued.code,
            "expiresAt": iso_from_ms(issued.expires_at_ms),
            "access": access,
            "purpose": "peer-link",
        });
        if let Some(label) = issued.label {
            body["label"] = json!(label);
        }
        return no_store(Json(body).into_response());
    }
    // MCP approval codes (`access` alone) are not served: only peer-link codes are. A
    // `purpose` without its `access` matches no branch of `AuthCreatePairingCredentialInput`,
    // so it is refused too, never issued as an ordinary pairing code.
    if request.access.is_some() || request.purpose.is_some() {
        return error(
            StatusCode::BAD_REQUEST,
            "EnvironmentRequestInvalidError",
            "invalid_request",
            "invalid_scope",
        );
    }
    let scopes: Vec<String> = request.scopes.unwrap_or_else(|| {
        auth::STANDARD_SCOPES
            .iter()
            .map(|s| s.to_string())
            .collect()
    });
    let mut unique = scopes.clone();
    unique.sort();
    unique.dedup();
    if scopes.is_empty()
        || unique.len() != scopes.len()
        || !scopes.iter().all(|s| auth::is_grant_scope(s))
    {
        return error(
            StatusCode::BAD_REQUEST,
            "EnvironmentRequestInvalidError",
            "invalid_request",
            "invalid_scope",
        );
    }
    if let Some(missing) = scopes.iter().find(|s| !principal.has_scope(s)) {
        return scope_required(missing);
    }
    let label = request.label.filter(|l| !l.trim().is_empty());
    let issued = match state.auth.issue_pairing(PairingRequest {
        scopes,
        label,
        ttl_ms: auth::PAIRING_CODE_TTL_MS,
        session_ttl_ms,
    }) {
        Ok(issued) => issued,
        Err(e) => return internal("pairing_credential_issuance_failed", e),
    };
    let mut body = json!({
        "id": issued.id,
        "credential": issued.code,
        "expiresAt": iso_from_ms(issued.expires_at_ms),
    });
    if let Some(label) = issued.label {
        body["label"] = json!(label);
    }
    // The T3 server sends no cache headers here; the body is a credential all the same.
    no_store(Json(body).into_response())
}

#[derive(Debug, Deserialize)]
pub struct IdRequest {
    id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionIdRequest {
    session_id: String,
}

pub async fn revoke_pairing_link(Json(request): Json<IdRequest>) -> Response {
    let state = match app_state().await {
        Ok(state) => state,
        Err(response) => return response,
    };
    tokio::task::spawn_blocking(move || match state.auth.revoke_pairing_link(&request.id) {
        Ok(revoked) => Json(json!({ "revoked": revoked })).into_response(),
        Err(e) => internal("pairing_link_revoke_failed", e),
    })
    .await
    .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

/// `GET /api/auth/clients`: the Gateway checks a session's owner here before revoking it.
pub async fn clients(Extension(principal): Extension<Principal>) -> Response {
    let state = match app_state().await {
        Ok(state) => state,
        Err(response) => return response,
    };
    tokio::task::spawn_blocking(move || {
        Json(state.auth.client_sessions(Some(&principal.session_id))).into_response()
    })
    .await
    .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

pub async fn revoke_client(
    Extension(principal): Extension<Principal>,
    Json(request): Json<SessionIdRequest>,
) -> Response {
    let state = match app_state().await {
        Ok(state) => state,
        Err(response) => return response,
    };
    tokio::task::spawn_blocking(move || {
        match state
            .auth
            .revoke_session(Some(&principal.session_id), &request.session_id)
        {
            Ok(Ok(revoked)) => Json(json!({ "revoked": revoked })).into_response(),
            Ok(Err(auth::RevokeCurrentSession)) => (
                StatusCode::FORBIDDEN,
                Json(json!({
                    "_tag": "EnvironmentOperationForbiddenError",
                    "code": "operation_forbidden",
                    "reason": "current_session_revoke_not_allowed",
                    "traceId": trace_id(),
                })),
            )
                .into_response(),
            Err(e) => internal("client_session_revoke_failed", e),
        }
    })
    .await
    .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

/// `POST /api/auth/logout` (Conn only): ends the caller's own session, which
/// `/api/auth/clients/revoke` refuses. Any session may call it, native or MCP. A repeat gets
/// the usual 401, which a caller counts as done. Sessions here are bearer tokens, so no
/// cookie to clear.
pub async fn logout(headers: HeaderMap) -> Response {
    let state = match app_state().await {
        Ok(state) => state,
        Err(response) => return response,
    };
    tokio::task::spawn_blocking(move || {
        let Some(token) = bearer(&headers) else {
            return auth_invalid("missing_credential");
        };
        match state.auth.logout(token) {
            Ok(Some(id)) => {
                no_store(Json(json!({ "sessionId": id, "revoked": true })).into_response())
            }
            Ok(None) => auth_invalid("invalid_credential"),
            Err(e) => internal("client_session_revoke_failed", e),
        }
    })
    .await
    .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtendRequest {
    session_id: Option<String>,
    /// Any JSON value, missing as `null`, so every value but `until-revoked` gets the 400.
    #[serde(default)]
    session_ttl: Value,
}

/// `POST /api/auth/clients/extend` (Conn only): moves a session's end out, the caller's own
/// without `sessionId`. Orbit upgrades held sessions here instead of pairing again, and a
/// peer link's holder upgrades its own MCP session.
pub async fn extend_client(headers: HeaderMap, Json(request): Json<ExtendRequest>) -> Response {
    let state = match app_state().await {
        Ok(state) => state,
        Err(response) => return response,
    };
    tokio::task::spawn_blocking(move || extend_client_blocking(&state, &headers, request))
        .await
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

fn extend_client_blocking(
    state: &AppState,
    headers: &HeaderMap,
    request: ExtendRequest,
) -> Response {
    // A peer link's MCP session may extend itself, so links upgrade without a re-pair.
    // Any other MCP session, and any `sessionId`, needs a native session with access:write.
    let mcp = match bearer(headers) {
        Some(token) => match state.auth.authenticate_mcp_client(token) {
            Ok(mcp) => mcp,
            Err(error) => {
                eprintln!("conn-server: extend auth check failed: {error}");
                return internal_reason("auth_verification_failed");
            }
        },
        None => None,
    };
    let id = match (mcp, request.session_id) {
        (Some(mcp), None) if mcp.peer_link => mcp.session_id,
        (Some(_), _) => return scope_required("access:write"),
        (None, session_id) => match require_scope_blocking(state, headers, "access:write") {
            Ok(principal) => session_id.unwrap_or(principal.session_id),
            Err(response) => return *response,
        },
    };
    let Some(ttl_ms) = session_ttl(&request.session_ttl) else {
        return invalid_session_ttl();
    };
    match state.auth.extend_session(&id, ttl_ms) {
        Ok(Ok(expires_at_ms)) => Json(json!({
            "sessionId": id,
            "expiresAt": iso_from_ms(expires_at_ms),
        }))
        .into_response(),
        Ok(Err(auth::ExtendError::NotFound)) => error(
            StatusCode::NOT_FOUND,
            "EnvironmentRequestInvalidError",
            "invalid_request",
            "client_session_not_found",
        ),
        Ok(Err(auth::ExtendError::CarriedFromT3)) => error(
            StatusCode::CONFLICT,
            "EnvironmentOperationForbiddenError",
            "operation_forbidden",
            "t3_session_extend_not_allowed",
        ),
        Err(e) => internal("client_session_extend_failed", e),
    }
}

pub async fn revoke_other_clients(Extension(principal): Extension<Principal>) -> Response {
    let state = match app_state().await {
        Ok(state) => state,
        Err(response) => return response,
    };
    tokio::task::spawn_blocking(move || {
        match state.auth.revoke_other_sessions(&principal.session_id) {
            Ok(count) => Json(json!({ "revokedCount": count })).into_response(),
            Err(e) => internal("client_session_revoke_failed", e),
        }
    })
    .await
    .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}
