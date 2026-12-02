//! File definition and PHP navigation warming endpoints.

use std::sync::Arc;

use axum::{
    Json,
    extract::Query,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use conn_contract::source::{DefinitionRequest, PreparePhpNavigation};

use crate::{AppState, methods::files::Layout};

use super::app_state;

#[derive(Debug, serde::Deserialize)]
pub struct Options {
    #[serde(default)]
    mode: conn_files::navigation::DefinitionMode,
}

async fn navigation_workspace(
    state: &AppState,
    thread: &str,
) -> Result<(Arc<conn_files::Files>, String), Box<Response>> {
    let Some(files) = state.deps.files.clone() else {
        return Err(Box::new(StatusCode::SERVICE_UNAVAILABLE.into_response()));
    };
    let Some(root) = Layout::load(state.engine.as_ref())
        .await
        .thread_root(thread)
    else {
        return Err(Box::new(
            (StatusCode::NOT_FOUND, "Thread workspace is unavailable.").into_response(),
        ));
    };
    Ok((files, root))
}

pub async fn prepare_php(Json(input): Json<PreparePhpNavigation>) -> Response {
    let state = match app_state().await {
        Ok(state) => state,
        Err(response) => return response,
    };
    let (files, root) = match navigation_workspace(&state, &input.thread_id).await {
        Ok(workspace) => workspace,
        Err(response) => return *response,
    };
    files
        .navigation
        .warm_php(&root, input.path, &files.internal)
        .await
        .map(Json)
        .map_err(|message| (StatusCode::UNPROCESSABLE_ENTITY, message))
        .into_response()
}

pub async fn definition(
    Query(options): Query<Options>,
    Json(input): Json<DefinitionRequest>,
) -> Response {
    let state = match app_state().await {
        Ok(state) => state,
        Err(response) => return response,
    };
    let (files, root) = match navigation_workspace(&state, &input.thread_id).await {
        Ok(workspace) => workspace,
        Err(response) => return *response,
    };
    files
        .navigation
        .lookup(&root, input.query, &files.internal, options.mode)
        .await
        .map(Json)
        .map_err(|message| (StatusCode::UNPROCESSABLE_ENTITY, message))
        .into_response()
}
