//! Unauthenticated upload endpoint: the signed, short-lived URL is the credential.
use crate::attachment_store::{self, UploadError};
use axum::{
    body::Body,
    extract::{ConnectInfo, FromRequestParts, Path, State},
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::post,
    Router,
};
use futures_util::StreamExt;
use std::{
    net::IpAddr,
    path::PathBuf,
    sync::Arc,
    time::{SystemTime, UNIX_EPOCH},
};
use tokio::io::AsyncWriteExt;

mod space;

/// Derived independently for the WebSocket upgrade and for the POST carrying the bytes.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum UploadRoute {
    #[default]
    Restricted,
    Loopback,
    Tailnet,
}

impl UploadRoute {
    fn classify(peer: Option<IpAddr>, headers: &HeaderMap) -> Self {
        // A proxy can itself be local or on the tailnet. Headers may veto a direct
        // route, but cannot supply a peer address or upgrade a restricted route.
        if headers.keys().any(|header| {
            let name = header.as_str();
            matches!(
                name,
                "forwarded" | "via" | "x-real-ip" | "true-client-ip" | "x-forwarded"
            ) || name.starts_with("x-forwarded-")
                || name.starts_with("cf-")
                || name.starts_with("tailscale-")
        }) {
            return Self::Restricted;
        }
        match peer.map(|ip| ip.to_canonical()) {
            Some(ip) if ip.is_loopback() => Self::Loopback,
            Some(IpAddr::V4(ip)) if matches!(ip.octets(), [100, 64..=127, _, _]) => Self::Tailnet,
            Some(IpAddr::V6(ip)) if ip.segments()[..3] == [0xfd7a, 0x115c, 0xa1e0] => Self::Tailnet,
            _ => Self::Restricted,
        }
    }

    pub(crate) fn max_file_bytes(self) -> u64 {
        match self {
            Self::Restricted => attachment_store::MAX_FILE_BYTES,
            Self::Loopback | Self::Tailnet => attachment_store::MAX_DIRECT_FILE_BYTES,
        }
    }

    pub(crate) fn capability(self) -> serde_json::Value {
        let mut value = serde_json::json!({"maxUploadBytes": self.max_file_bytes()});
        if self == Self::Tailnet {
            value["tailscalePeer"] = serde_json::Value::Bool(true);
        }
        value
    }
}

impl<S: Send + Sync> FromRequestParts<S> for UploadRoute {
    type Rejection = std::convert::Infallible;

    async fn from_request_parts(
        parts: &mut axum::http::request::Parts,
        _: &S,
    ) -> Result<Self, Self::Rejection> {
        let peer = parts
            .extensions
            .get::<ConnectInfo<crate::auth_http::SocketPeer>>()
            .map(|peer| peer.0.ip());
        Ok(Self::classify(peer, &parts.headers))
    }
}

struct PartFile {
    path: PathBuf,
    _space: Option<space::Reservation>,
}
impl Drop for PartFile {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

fn begin_upload(
    directory: &std::path::Path,
    claims: &attachment_store::UploadClaims,
) -> Result<(PartFile, std::fs::File), (StatusCode, &'static str)> {
    let path = attachment_store::upload_part_path(directory, claims).map_err(|_| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            "Failed to resolve attachment path.",
        )
    })?;
    let space = if claims.size_bytes > attachment_store::MAX_FILE_BYTES {
        Some(space::reserve(directory, claims.size_bytes).ok_or((
            StatusCode::INSUFFICIENT_STORAGE,
            "Not enough disk space for this file.",
        ))?)
    } else {
        None
    };
    let file = std::fs::File::create_new(&path).map_err(|_| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            "Failed to persist upload.",
        )
    })?;
    Ok((
        PartFile {
            path,
            _space: space,
        },
        file,
    ))
}

#[derive(Clone)]
pub struct UploadState {
    pub directory: PathBuf,
    pub signing_key: [u8; 32],
}
pub fn router(state: Arc<UploadState>) -> Router {
    Router::new()
        .route("/api/attachments/upload/{token}", post(upload))
        .with_state(state)
}
async fn upload(
    State(state): State<Arc<UploadState>>,
    Path(token): Path<String>,
    route: UploadRoute,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|v| v.as_millis() as i64)
        .unwrap_or(i64::MAX);
    let Some(claims) = attachment_store::verify_upload(&state.signing_key, &token, now) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    if let Some(length) = headers.get(header::CONTENT_LENGTH) {
        if length.to_str().ok().and_then(|s| s.parse::<u64>().ok()) != Some(claims.size_bytes) {
            return (
                StatusCode::BAD_REQUEST,
                "Content-Length must match the upload size.",
            )
                .into_response();
        }
    }
    // The bytes can travel over a different route from the URL request.
    if claims.size_bytes > route.max_file_bytes() {
        return (
            StatusCode::PAYLOAD_TOO_LARGE,
            "This connection accepts files up to 50 MB.",
        )
            .into_response();
    }
    let directory = state.directory.clone();
    let pending = claims.clone();
    let (part, file) =
        match tokio::task::spawn_blocking(move || begin_upload(&directory, &pending)).await {
            Ok(Ok(opened)) => opened,
            Ok(Err(error)) => return error.into_response(),
            Err(_) => return StatusCode::INTERNAL_SERVER_ERROR.into_response(),
        };
    let mut file = tokio::fs::File::from_std(file);
    let mut stream = body.into_data_stream();
    let mut received = 0u64;
    while let Some(chunk) = stream.next().await {
        let chunk = match chunk {
            Ok(c) => c,
            Err(_) => {
                return (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "Failed to persist upload.",
                )
                    .into_response()
            }
        };
        received = received.saturating_add(chunk.len() as u64);
        if received > claims.size_bytes {
            return (
                StatusCode::BAD_REQUEST,
                format!("Body was {received} bytes, expected {}.", claims.size_bytes),
            )
                .into_response();
        }
        if file.write_all(&chunk).await.is_err() {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                "Failed to persist upload.",
            )
                .into_response();
        }
    }
    if received != claims.size_bytes {
        return (
            StatusCode::BAD_REQUEST,
            format!("Body was {received} bytes, expected {}.", claims.size_bytes),
        )
            .into_response();
    }
    if file.flush().await.is_err() {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            "Failed to persist upload.",
        )
            .into_response();
    }
    drop(file);
    let directory = state.directory.clone();
    match tokio::task::spawn_blocking(move || {
        let result = attachment_store::publish_part(&directory, &claims, &part.path);
        if result.is_ok() {
            if let Some(path) =
                crate::attachment_paths::find_by_id(&directory, &claims.attachment_id)
            {
                crate::document_text::ensure(&path);
            }
        }
        result
    })
    .await
    {
        Ok(Ok(())) => StatusCode::NO_CONTENT.into_response(),
        Ok(Err(UploadError::Conflict)) => {
            (StatusCode::CONFLICT, "Attachment already uploaded.").into_response()
        }
        Ok(Err(UploadError::Size(actual, expected))) => (
            StatusCode::BAD_REQUEST,
            format!("Body was {actual} bytes, expected {expected}."),
        )
            .into_response(),
        _ => (
            StatusCode::INTERNAL_SERVER_ERROR,
            "Failed to persist upload.",
        )
            .into_response(),
    }
}
#[cfg(test)]
mod direct_tests;

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn endpoint_authenticates_and_enforces_lengths_and_immutability() {
        let directory =
            std::env::temp_dir().join(format!("attachment-http-{}", uuid::Uuid::new_v4()));
        let state = Arc::new(UploadState {
            directory: directory.clone(),
            signing_key: [7; 32],
        });
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_millis() as i64;
        let (_, token) = attachment_store::create_upload(
            &state.signing_key,
            "file",
            "a.txt",
            "text/plain",
            3,
            now,
        )
        .unwrap();
        let call = |token: String, headers: HeaderMap, body: &'static str| {
            upload(
                State(state.clone()),
                Path(token),
                UploadRoute::Restricted,
                headers,
                Body::from(body),
            )
        };
        assert_eq!(
            call("bad".into(), HeaderMap::new(), "abc").await.status(),
            StatusCode::NOT_FOUND
        );
        let mut headers = HeaderMap::new();
        headers.insert(header::CONTENT_LENGTH, "2".parse().unwrap());
        assert_eq!(
            call(token.clone(), headers, "abc").await.status(),
            StatusCode::BAD_REQUEST
        );
        assert_eq!(
            call(token.clone(), HeaderMap::new(), "ab").await.status(),
            StatusCode::BAD_REQUEST
        );
        assert_eq!(
            call(token.clone(), HeaderMap::new(), "abcd").await.status(),
            StatusCode::BAD_REQUEST
        );
        assert_eq!(
            call(token.clone(), HeaderMap::new(), "abc").await.status(),
            StatusCode::NO_CONTENT
        );
        assert_eq!(
            call(token.clone(), HeaderMap::new(), "abc").await.status(),
            StatusCode::NO_CONTENT
        );
        assert_eq!(
            call(token, HeaderMap::new(), "xyz").await.status(),
            StatusCode::CONFLICT
        );
        let _ = std::fs::remove_dir_all(directory);
    }
}
