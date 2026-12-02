//! Protocol version middleware for `/api/orchestration/*` routes.

use axum::http::StatusCode;
use laravel::http::{IntoResponse as _, Json, Next, Request, Response, middleware};
use serde_json::json;

use crate::auth;

const ORCHESTRATION_PROTOCOL_HEADER: &str = "x-t3-orchestration-protocol";

/// Requires `x-t3-orchestration-protocol: 2` before bearer authentication runs.
#[middleware]
pub async fn require_orchestration_protocol(request: Request, next: Next) -> Response {
    if request
        .headers()
        .get(ORCHESTRATION_PROTOCOL_HEADER)
        .and_then(|v| v.to_str().ok())
        != Some("2")
    {
        return Json(json!({
            "_tag": "EnvironmentRequestInvalidError",
            "code": "invalid_request",
            "reason": "invalid_command",
            "traceId": auth::random_hex(16),
        }))
        .with_status(StatusCode::BAD_REQUEST);
    }
    next.run(request).await
}
