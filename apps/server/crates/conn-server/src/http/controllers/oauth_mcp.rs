//! `/oauth/mcp/register`, `/oauth/mcp/decision` and `/oauth/mcp/token`: the MCP OAuth steps
//! another environment's peer link takes (`crate::oauth`). Shapes follow the `mcpOAuth`
//! group of `packages/contracts/src/environmentHttp.ts`.

use std::{net::SocketAddr, sync::Arc};

use axum::{
    Extension, Form, Json,
    body::Bytes,
    extract::ConnectInfo,
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::{
    AppState,
    auth::ClientInfo,
    oauth::{AuthorizationRequest, Decision, McpOAuth, Registration, TokenRequest, Urls},
};

use super::{app_state, no_store};

/// Builds OAuth endpoint URLs from `Host` and `X-Forwarded-Proto`.
///
/// Falls back to [`crate::http::ForwardedProto`] captured before Laravel's `TrustProxies` runs so
/// `origin/main` unconditional `X-Forwarded-Proto` parity holds across reverse proxies and
/// `oneshot` tests without `ConnectInfo`.
fn urls(headers: &HeaderMap, forwarded_proto: Option<&crate::http::ForwardedProto>) -> Urls {
    let proto = headers
        .get("x-forwarded-proto")
        .and_then(|v| v.to_str().ok())
        .or_else(|| forwarded_proto.and_then(|p| p.0.as_deref()));
    Urls::from_host(
        headers.get(header::HOST).and_then(|v| v.to_str().ok()),
        proto == Some("https"),
    )
}

/// The service with its signing key loaded (a blocking read on first use).
async fn service(state: &AppState) -> Option<Arc<McpOAuth>> {
    let oauth = state.deps.oauth.clone()?;
    let loading = oauth.clone();
    match tokio::task::spawn_blocking(move || loading.load_key()).await {
        Ok(Ok(())) => Some(oauth),
        Ok(Err(error)) => {
            eprintln!("conn-server: could not read the MCP OAuth signing key: {error}");
            None
        }
        Err(_) => None,
    }
}

fn links_enabled(state: &AppState) -> bool {
    state
        .deps
        .environment
        .as_ref()
        .is_some_and(|e| e.settings.raw().get("linkedEnvironmentsEnabled") == Some(&json!(true)))
}

fn registration_error(error: &str, description: &str) -> Response {
    no_store(
        (
            StatusCode::BAD_REQUEST,
            Json(json!({"error": error, "error_description": description})),
        )
            .into_response(),
    )
}

pub async fn register(body: Bytes) -> Response {
    let state = match app_state().await {
        Ok(state) => state,
        Err(response) => return response,
    };
    let Some(oauth) = service(&state).await else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let metadata: Registration = match serde_json::from_slice(&body) {
        Ok(metadata) => metadata,
        Err(error) => {
            return registration_error(
                "invalid_client_metadata",
                &format!("Invalid client metadata: {error}"),
            );
        }
    };
    match oauth.register(metadata, links_enabled(&state)) {
        Ok(client) => no_store(
            (
                StatusCode::CREATED,
                Json(json!({
                    "client_id": client.client_id,
                    "client_name": client.name,
                    "redirect_uris": client.redirect_uris,
                    "grant_types": ["authorization_code"],
                    "response_types": ["code"],
                    "token_endpoint_auth_method": "none",
                })),
            )
                .into_response(),
        ),
        Err(error) => registration_error(error.error, &error.description),
    }
}

#[derive(Debug, Deserialize)]
pub struct DecisionRequest {
    authorization: AuthorizationRequest,
    decision: Value,
}

fn approval_error(message: &str) -> Response {
    no_store(
        (
            StatusCode::BAD_REQUEST,
            Json(json!({"_tag": "AuthMcpApprovalError", "message": message})),
        )
            .into_response(),
    )
}

pub async fn decision(
    forwarded_proto: Option<Extension<crate::http::ForwardedProto>>,
    headers: HeaderMap,
    payload: Result<Json<DecisionRequest>, axum::extract::rejection::JsonRejection>,
) -> Response {
    let state = match app_state().await {
        Ok(state) => state,
        Err(response) => return response,
    };
    let Some(oauth) = service(&state).await else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let Json(request) = match payload {
        Ok(json) => json,
        Err(error) => return approval_error(&format!("Invalid approval request: {error}")),
    };
    let auth = state.auth.clone();
    let urls = urls(&headers, forwarded_proto.as_deref());
    // Spending the code writes `auth.json`.
    let decided = tokio::task::spawn_blocking(move || {
        oauth.decide(&auth, &urls, &request.authorization, &request.decision)
    })
    .await;
    match decided {
        Ok(Decision::Redirect(to)) => no_store(Json(json!({"redirectTo": to})).into_response()),
        Ok(Decision::PageError(message)) => approval_error(&message),
        Err(_) => approval_error("The code could not be checked. Try again."),
    }
}

pub async fn token(
    peer: Option<Extension<ConnectInfo<SocketAddr>>>,
    forwarded_proto: Option<Extension<crate::http::ForwardedProto>>,
    headers: HeaderMap,
    payload: Result<Form<TokenRequest>, axum::extract::rejection::FormRejection>,
) -> Response {
    let state = match app_state().await {
        Ok(state) => state,
        Err(response) => return response,
    };
    let Some(oauth) = service(&state).await else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let Form(request) = match payload {
        Ok(form) => form,
        Err(error) => return registration_error("invalid_request", &error.body_text()),
    };
    let auth = state.auth.clone();
    let urls = urls(&headers, forwarded_proto.as_deref());
    let client = ClientInfo::from_request(
        None,
        None,
        None,
        headers
            .get(header::USER_AGENT)
            .and_then(|v| v.to_str().ok()),
        peer.map(|Extension(ConnectInfo(addr))| addr.ip().to_canonical().to_string()),
    );
    let exchanged =
        tokio::task::spawn_blocking(move || oauth.exchange(&auth, &urls, &request, client)).await;
    match exchanged {
        Ok(Ok(body)) => no_store(Json(body).into_response()),
        Ok(Err(error)) => no_store(
            (
                StatusCode::BAD_REQUEST,
                Json(json!({"error": error.error, "error_description": error.description})),
            )
                .into_response(),
        ),
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}
