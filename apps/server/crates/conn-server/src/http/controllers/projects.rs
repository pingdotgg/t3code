//! `POST /api/projects/mutate`: `projects.mutate` over HTTP.

use std::sync::Arc;

use axum::{
    Extension, Json,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use conn_engine::EngineError;
use serde_json::Value;

use crate::{
    auth::Principal,
    http::{error_invalid, internal_reason, scope_required},
    scopes,
    table::{CallContext, Failure},
};

use super::app_state;

/// `POST /api/projects/mutate`: `projects.mutate` over HTTP, so `conn-server project add`
/// reaches a running server without a WebSocket (Orbit adds its project this way). The body
/// is the method's payload. It needs the same scopes as over `/ws`
/// (`requiredScopesForProjectMutation`): changing scripts, which run on the host, takes
/// `settings:write` too. Errors answer as `project/http.ts` does.
pub async fn mutate(
    Extension(principal): Extension<Principal>,
    Json(body): Json<Value>,
) -> Response {
    let state = match app_state().await {
        Ok(state) => state,
        Err(response) => return response,
    };
    let context = CallContext {
        principal: Some(Arc::new(principal)),
        ..CallContext::default()
    };
    if let Err(failure) = scopes::check("projects.mutate", &context, &body) {
        let (Failure::Fail(error) | Failure::Die(error)) = failure;
        let scope = error
            .get("requiredPermission")
            .and_then(Value::as_str)
            .unwrap_or("orchestration:operate");
        return scope_required(scope);
    }
    let Some(engine) = &state.engine else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    match engine.call("projects.mutate", body).await {
        Ok(result) => Json(result).into_response(),
        Err(EngineError::Rejected(error)) if is_invalid_project_command(&error) => error_invalid(),
        Err(EngineError::Rejected(error)) => {
            eprintln!("conn-server: project_mutation_failed: {error}");
            internal_reason("project_mutation_failed")
        }
        Err(EngineError::Internal(message)) => {
            eprintln!("conn-server: project_mutation_failed: {message}");
            internal_reason("project_mutation_failed")
        }
    }
}

/// `failProjectMutation`: a project the request names wrongly is the caller's error.
fn is_invalid_project_command(error: &Value) -> bool {
    matches!(
        error["cause"]["_tag"].as_str(),
        Some(
            "ProjectNotFoundError"
                | "ProjectConflictError"
                | "ProjectNotEmptyError"
                | "ProjectInvalidError"
        )
    )
}
