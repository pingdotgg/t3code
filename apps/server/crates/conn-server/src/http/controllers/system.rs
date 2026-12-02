//! System endpoints: `GET /`, `GET /health`, `GET /.well-known/t3/environment`.

use axum::{
    Json,
    http::header,
    response::{IntoResponse, Response},
};
use serde_json::json;

use super::app_state;

/// The T3 server serves its web client here. This server has none (clients are the Conn apps),
/// but the root must still answer 2xx: Conn desktop's SSH setup (`__ssh-helper wait-ready`,
/// `packages/ssh`) probes `GET /` on the host's loopback server before it reuses it, and
/// without a 2xx it would neither attach nor start a second server.
pub async fn root() -> Response {
    (
        [(header::CONTENT_TYPE, "text/html; charset=utf-8")],
        "<!doctype html><meta charset=\"utf-8\"><title>Conn Server</title>\
         <p>This is a Conn Server. Connect to it from a Conn app.</p>\n",
    )
        .into_response()
}

pub async fn health() -> Response {
    let state = match app_state().await {
        Ok(state) => state,
        Err(response) => return response,
    };
    let coverage = state.table.coverage();
    // The T3 server has no `/health`; this route is how a caller tells the Conn Server apart.
    Json(json!({
        "status": "ok",
        "server": "conn-server",
        "version": env!("CARGO_PKG_VERSION"),
        "contractDigest": conn_contract::contract_digest(),
        "methods": { "implemented": coverage.implemented, "total": coverage.total },
    }))
    .into_response()
}

pub async fn descriptor() -> Response {
    let state = match app_state().await {
        Ok(state) => state,
        Err(response) => return response,
    };
    Json(state.descriptor.borrow().clone()).into_response()
}
