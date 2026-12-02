//! `GET` and `POST /api/settings/provider-instances` (ADR 0274).

use axum::{
    Json,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};

use crate::{
    http::{MAX_MESSAGE_BYTES, internal_reason},
    settings::BatchError,
};

use super::app_state;

/// `GET /api/settings/provider-instances`: `providerInstances` of the settings as
/// `server.getSettings` sends them, secrets left out. Orbit reads what it provisioned here.
pub async fn provider_instances() -> Response {
    let state = match app_state().await {
        Ok(state) => state,
        Err(response) => return response,
    };
    let Some(environment) = &state.deps.environment else {
        return engine_unavailable();
    };
    crate::settings::refresh(environment).await;
    provider_instances_view(&environment.settings.for_client())
}

/// `POST /api/settings/provider-instances` (ADR 0274): up to 32 `providerInstanceMutation`s
/// of `server.updateSettings`, applied in order and saved once with one revision and the live
/// reconcile (`SettingsStore::apply_provider_instances`). A failed mutation saves nothing.
/// The credential and the engine are checked before the body is read. The body holds
/// secrets: nothing here logs it.
pub async fn mutate_provider_instances(body: axum::body::Body) -> Response {
    let state = match app_state().await {
        Ok(state) => state,
        Err(response) => return response,
    };
    let (Some(_), Some(environment)) = (&state.engine, &state.deps.environment) else {
        return engine_unavailable();
    };
    let Ok(body) = axum::body::to_bytes(body, MAX_MESSAGE_BYTES).await else {
        return StatusCode::PAYLOAD_TOO_LARGE.into_response();
    };
    let mutations = match provider_instance_mutations(&body) {
        Ok(mutations) => mutations,
        Err(message) => return invalid_mutation(0, message),
    };
    let environment = environment.clone();
    let saved = tokio::task::spawn_blocking(move || {
        environment.settings.apply_provider_instances(mutations)
    })
    .await;
    match saved {
        Ok(Ok(view)) => provider_instances_view(&view),
        Ok(Err(BatchError::Invalid { index, message })) => invalid_mutation(index, &message),
        Ok(Err(BatchError::Failed(error))) => {
            eprintln!(
                "conn-server: provider_instances_update_failed: {}",
                error.operation
            );
            internal_reason("provider_instances_update_failed")
        }
        Err(_) => internal_reason("provider_instances_update_failed"),
    }
}

/// The request's `mutations` list; each one is checked in order by the settings store.
fn provider_instance_mutations(body: &[u8]) -> Result<Vec<Value>, &'static str> {
    let body: Value = serde_json::from_slice(body).map_err(|_| "the body is not JSON")?;
    match body.get("mutations") {
        Some(Value::Array(mutations)) => Ok(mutations.clone()),
        _ => Err("the body holds no mutations list"),
    }
}

/// `{"providerInstances": …}` from a client view of the settings.
fn provider_instances_view(settings: &Value) -> Response {
    let instances = settings
        .get("providerInstances")
        .cloned()
        .unwrap_or_else(|| json!({}));
    Json(json!({ "providerInstances": instances })).into_response()
}

/// ADR 0274's 400 body, exactly: Orbit's Gateway reads `reason` and `index`.
fn invalid_mutation(index: usize, message: &str) -> Response {
    (
        StatusCode::BAD_REQUEST,
        Json(json!({ "reason": "invalid_mutation", "index": index, "message": message })),
    )
        .into_response()
}

/// ADR 0274's 503 body, exactly.
fn engine_unavailable() -> Response {
    (
        StatusCode::SERVICE_UNAVAILABLE,
        Json(json!({ "reason": "engine_unavailable" })),
    )
        .into_response()
}
