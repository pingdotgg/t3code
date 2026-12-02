//! `/api/orchestration/*` snapshot, transcript, history, outline, and window endpoints.

use std::{collections::HashMap, sync::Arc};

use axum::{
    Json,
    extract::{Path, Query},
    http::{HeaderValue, StatusCode, header},
    response::{IntoResponse, Response},
};
use conn_engine::{Engine, EngineError, ThreadHistory, ThreadTranscript};
use serde::Deserialize;
use serde_json::json;

use crate::http::{error, internal_reason, trace_id};

use super::app_state;

/// Full-thread exports at once, as T3's `transcriptExportPermits`: each holds a whole
/// projection in memory.
static TRANSCRIPT_EXPORTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);

async fn engine() -> Result<Arc<dyn Engine>, Response> {
    let state = app_state().await?;
    state
        .engine
        .clone()
        .ok_or_else(|| StatusCode::NOT_FOUND.into_response())
}

fn snapshot_failed<E>(reason: &str, error: EngineError<E>) -> Response {
    if let EngineError::Internal(message) = &error {
        eprintln!("{reason}: {message}");
    }
    (
        StatusCode::INTERNAL_SERVER_ERROR,
        Json(json!({
            "_tag": "EnvironmentInternalError",
            "code": "internal_error",
            "reason": reason,
            "traceId": trace_id(),
        })),
    )
        .into_response()
}

fn history_result<T: serde::Serialize, E>(result: Result<Option<T>, EngineError<E>>) -> Response {
    match result {
        Ok(Some(value)) => Json(value).into_response(),
        Ok(None) => StatusCode::NOT_FOUND.into_response(),
        Err(error) => snapshot_failed("orchestration_thread_history_failed", error),
    }
}

/// `GET /api/orchestration/shell` (`answerShellSnapshot`): `{"resumable":true}` when the
/// shell stream can resume from `resumeFrom`, else the snapshot with the query's omissions,
/// as `subscribeShell` trims it.
pub async fn shell_snapshot(Query(query): Query<HashMap<String, String>>) -> Response {
    let engine = match engine().await {
        Ok(engine) => engine,
        Err(response) => return response,
    };
    let flag = |name: &str| query.get(name).is_some_and(|v| v == "1");
    let options = conn_engine::HttpShellQuery {
        omit_idle_subagents: flag("omitIdleSubagents"),
        omit_older_settled: flag("omitOlderSettled"),
        // `Number.isSafeInteger(resumeFrom) && resumeFrom >= 0`.
        resume_from: query
            .get("resumeFrom")
            .and_then(|v| v.parse::<u64>().ok())
            .filter(|v| *v < (1 << 53)),
    };
    match engine.http_shell_snapshot(options).await {
        Ok(Some(snapshot)) => Json(snapshot).into_response(),
        Ok(None) => Json(json!({"resumable": true})).into_response(),
        Err(error) => snapshot_failed("orchestration_snapshot_failed", error),
    }
}

/// `GET /api/orchestration/threads/:threadId`. An unknown thread is a plain 404, never the
/// structured not-found error, which would make the client mark the thread deleted.
pub async fn thread_snapshot(Path(thread_id): Path<String>) -> Response {
    let engine = match engine().await {
        Ok(engine) => engine,
        Err(response) => return response,
    };
    match engine.thread_snapshot(thread_id.into()).await {
        Ok(Some(snapshot)) => Json(snapshot).into_response(),
        Ok(None) => StatusCode::NOT_FOUND.into_response(),
        Err(error) => snapshot_failed("orchestration_thread_snapshot_failed", error),
    }
}

pub async fn thread_outline(Path(thread_id): Path<String>) -> Response {
    let engine = match engine().await {
        Ok(engine) => engine,
        Err(response) => return response,
    };
    history_result(engine.thread_outline(thread_id.into()).await)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowQuery {
    entry_id: String,
}

pub async fn thread_window(
    Path(thread_id): Path<String>,
    Query(query): Query<WindowQuery>,
) -> Response {
    let engine = match engine().await {
        Ok(engine) => engine,
        Err(response) => return response,
    };
    history_result(engine.thread_window(thread_id.into(), query.entry_id).await)
}

/// `GET /api/orchestration/threads/:threadId/transcript` (`OrchestrationV2ThreadTranscript`):
/// the thread's visible turn items for the composer's context import.
pub async fn thread_transcript(Path(thread_id): Path<String>) -> Response {
    let state = match app_state().await {
        Ok(state) => state,
        Err(response) => return response,
    };
    let Some(engine) = state.engine.clone() else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let Ok(_permit) = TRANSCRIPT_EXPORTS.acquire().await else {
        return internal_reason("orchestration_thread_snapshot_failed");
    };
    let environment_id = state.descriptor.borrow()["environmentId"]
        .as_str()
        .unwrap_or("")
        .to_owned();
    let limit = conn_contract::PROVIDER_SEND_TURN_MAX_FILE_BYTES;
    // The engine reads and encodes off the runtime thread, and stops at the limit.
    match engine
        .thread_transcript(thread_id.into(), environment_id, limit)
        .await
    {
        Ok(ThreadTranscript::Body(body)) => (
            [(
                header::CONTENT_TYPE,
                HeaderValue::from_static("application/json"),
            )],
            body,
        )
            .into_response(),
        Ok(ThreadTranscript::NotFound) => error(
            StatusCode::NOT_FOUND,
            "EnvironmentResourceNotFoundError",
            "not_found",
            "thread_not_found",
        ),
        Ok(ThreadTranscript::TooLarge) => error(
            StatusCode::BAD_REQUEST,
            "EnvironmentRequestInvalidError",
            "invalid_request",
            "thread_transcript_too_large",
        ),
        Err(error) => snapshot_failed("orchestration_thread_snapshot_failed", error),
    }
}

/// `GET /api/orchestration/threads/:threadId/history?cursor=` (`OrchestrationV2ThreadHistoryPage`):
/// the page before a bounded snapshot's or an earlier page's cursor (T3's `threadHistoryPage`).
pub async fn thread_history(
    Path(thread_id): Path<String>,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    let engine = match engine().await {
        Ok(engine) => engine,
        Err(response) => return response,
    };
    let invalid = || {
        error(
            StatusCode::BAD_REQUEST,
            "EnvironmentRequestInvalidError",
            "invalid_request",
            "invalid_history_cursor",
        )
    };
    let Some(cursor) = query.get("cursor").cloned() else {
        return invalid();
    };
    let view = match query.get("view").map(String::as_str) {
        Some("messages") => conn_engine::HistoryView::Messages,
        Some("conversation") => conn_engine::HistoryView::Conversation,
        _ => conn_engine::HistoryView::Timeline,
    };
    match engine
        .thread_history_page(
            thread_id.into(),
            cursor,
            query.get("throughEntryId").cloned(),
            view,
        )
        .await
    {
        Ok(ThreadHistory::Page(page)) => Json(page).into_response(),
        Ok(ThreadHistory::NotFound) => error(
            StatusCode::NOT_FOUND,
            "EnvironmentResourceNotFoundError",
            "not_found",
            "thread_not_found",
        ),
        Ok(ThreadHistory::InvalidCursor) => invalid(),
        Err(error) => snapshot_failed("orchestration_thread_history_failed", error),
    }
}
