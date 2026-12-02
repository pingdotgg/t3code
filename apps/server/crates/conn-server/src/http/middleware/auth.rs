//! Bearer-token and scope middleware for Laravel-routed `conn-server` endpoints.
//!
//! Resolves [`AuthStoreSlot`] from the Laravel container, authenticates the `Authorization: Bearer`
//! header on a blocking thread, injects [`Principal`] into request extensions, and returns the
//! exact `EnvironmentAuthInvalidError` (401) and `EnvironmentScopeRequiredError` (403) JSON
//! envelopes expected by Conn clients.

use std::sync::Arc;

use axum::http::{StatusCode, header::AUTHORIZATION};
use laravel::http::{IntoResponse as _, Json, Middleware, Next, Request, Response, middleware};
use serde_json::{Value, json};

use crate::{
    auth::{self, AuthStore, Principal},
    laravel_app::AuthStoreSlot,
};

const PROVIDERS_MANAGE: &str = "providers:manage";

fn trace_id() -> String {
    auth::random_hex(16)
}

fn auth_invalid_response(reason: &str) -> Response {
    Json(json!({
        "_tag": "EnvironmentAuthInvalidError",
        "code": "auth_invalid",
        "reason": reason,
        "traceId": trace_id(),
    }))
    .with_status(StatusCode::UNAUTHORIZED)
}

fn internal_error_response(reason: &str) -> Response {
    Json(json!({
        "_tag": "EnvironmentInternalError",
        "code": "internal_error",
        "reason": reason,
        "traceId": trace_id(),
    }))
    .with_status(StatusCode::INTERNAL_SERVER_ERROR)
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

fn scope_required_response(scope: &str) -> Response {
    Json(scope_required_body(scope)).with_status(StatusCode::FORBIDDEN)
}

fn providers_manage_required_response() -> Response {
    let mut body = scope_required_body(PROVIDERS_MANAGE);
    body["reason"] = json!("scope_required");
    Json(body).with_status(StatusCode::FORBIDDEN)
}

fn extract_bearer(request: &Request) -> Option<String> {
    let value = request.headers().get(AUTHORIZATION)?.to_str().ok()?;
    let (scheme, token) = value.split_once(' ')?;
    if !scheme.eq_ignore_ascii_case("bearer") {
        return None;
    }
    let token = token.trim();
    (!token.is_empty()).then(|| token.to_owned())
}

async fn resolve_auth_store() -> Option<Arc<AuthStore>> {
    let slot = laravel::resolve::<AuthStoreSlot>().await.ok()?;
    slot.get().cloned()
}

async fn authenticate_request(request: &Request) -> Result<Principal, Response> {
    let Some(token) = extract_bearer(request) else {
        return Err(auth_invalid_response("missing_credential"));
    };
    let Some(store) = resolve_auth_store().await else {
        eprintln!("conn-server: auth middleware could not resolve AuthStore");
        return Err(internal_error_response("auth_store_unavailable"));
    };
    match store
        .blocking(move |auth| auth.authenticate_bearer(&token))
        .await
    {
        Ok(Ok(Some(principal))) => Ok(principal),
        Ok(Ok(None)) => Err(auth_invalid_response("invalid_credential")),
        Ok(Err(error)) => {
            eprintln!("conn-server: auth middleware failed to refresh auth store: {error}");
            Err(internal_error_response("auth_verification_failed"))
        }
        Err(error) => {
            eprintln!("conn-server: auth middleware blocking task failed: {error}");
            Err(internal_error_response("auth_verification_failed"))
        }
    }
}

/// Requires a valid native-audience bearer token and injects [`Principal`] into request
/// extensions.
#[middleware]
pub async fn require_bearer(mut request: Request, next: Next) -> Response {
    let principal = match authenticate_request(&request).await {
        Ok(principal) => principal,
        Err(response) => return response,
    };
    request.extensions_mut().insert(principal);
    next.run(request).await
}

/// Middleware guard that requires a valid native-audience bearer token with a specific scope,
/// injecting [`Principal`] into request extensions.
#[derive(Clone, Copy, Debug)]
pub struct RequireScope(&'static str);

/// Constructs a [`RequireScope`] middleware for `scope`.
pub const fn require_scope(scope: &'static str) -> RequireScope {
    RequireScope(scope)
}

impl Middleware for RequireScope {
    async fn handle(&self, mut request: Request, next: Next) -> laravel::Result<Response> {
        let principal = if let Some(existing) = request.extension::<Principal>().cloned() {
            existing
        } else {
            match authenticate_request(&request).await {
                Ok(principal) => {
                    request.extensions_mut().insert(principal.clone());
                    principal
                }
                Err(response) => return Ok(response),
            }
        };
        if !principal.has_scope(self.0) {
            return Ok(scope_required_response(self.0));
        }
        Ok(next.run(request).await)
    }
}

/// Requires `providers:manage` scope, returning the ADR 0274 403 envelope with
/// `reason: "scope_required"` when missing.
#[middleware]
pub async fn require_providers_manage(mut request: Request, next: Next) -> Response {
    let principal = if let Some(existing) = request.extension::<Principal>().cloned() {
        existing
    } else {
        match authenticate_request(&request).await {
            Ok(principal) => {
                request.extensions_mut().insert(principal.clone());
                principal
            }
            Err(response) => return response,
        }
    };
    if !principal.has_scope(PROVIDERS_MANAGE) {
        return providers_manage_required_response();
    }
    next.run(request).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        auth::{AuthStore, SessionRequest},
        laravel_app::AppHandle,
    };
    use laravel::testing::MakesHttpRequests as _;

    struct TempDir(std::path::PathBuf);

    impl TempDir {
        fn new(label: &str) -> Self {
            let path = std::env::temp_dir().join(format!(
                "conn-mw-auth-{label}-{}-{}",
                std::process::id(),
                conn_support::uuid_v4()
            ));
            std::fs::create_dir_all(&path).expect("create temp dir");
            Self(path)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    async fn boot_with_auth_routes() -> (TempDir, AppHandle, Arc<AuthStore>) {
        let dir = TempDir::new("guards");
        let app = AppHandle::boot_with_options(
            &dir.0,
            None,
            Some(Box::new(|routing| {
                routing.api(|route| {
                    route
                        .get("/test/bearer", |req: Request| async move {
                            let principal =
                                req.extension::<Principal>().expect("Principal injected");
                            Json(json!({ "sessionId": principal.session_id }))
                        })
                        .middleware(require_bearer);

                    route
                        .get("/test/scoped", |req: Request| async move {
                            let principal =
                                req.extension::<Principal>().expect("Principal injected");
                            Json(json!({ "sessionId": principal.session_id }))
                        })
                        .middleware(require_scope("settings:write"));

                    route
                        .get("/test/providers", |req: Request| async move {
                            let principal =
                                req.extension::<Principal>().expect("Principal injected");
                            Json(json!({ "sessionId": principal.session_id }))
                        })
                        .middleware(require_providers_manage);
                });
            })),
        )
        .await
        .expect("boot app");
        let auth = AuthStore::open_with_app(dir.0.clone(), app.clone()).expect("open auth");
        (dir, app, auth)
    }

    #[tokio::test]
    async fn require_bearer_enforces_401_and_injects_principal() {
        let (_dir, app, auth) = boot_with_auth_routes().await;
        let issued = auth
            .issue_session(SessionRequest {
                scopes: vec!["orchestration:read".into()],
                label: Some("client".into()),
                subject: None,
                ttl_ms: auth::SESSION_TTL_MS,
            })
            .expect("issue session");

        // Missing header -> 401 missing_credential
        let res = app.app().get("/api/test/bearer").await;
        res.assert_status(StatusCode::UNAUTHORIZED);
        let body: Value = res.json();
        assert_eq!(body["_tag"], "EnvironmentAuthInvalidError");
        assert_eq!(body["code"], "auth_invalid");
        assert_eq!(body["reason"], "missing_credential");
        assert!(body["traceId"].as_str().is_some_and(|s| !s.is_empty()));

        // Forged token -> 401 invalid_credential
        let res = app
            .app()
            .get("/api/test/bearer")
            .header("authorization", "Bearer forged-token")
            .await;
        res.assert_status(StatusCode::UNAUTHORIZED);
        let body: Value = res.json();
        assert_eq!(body["_tag"], "EnvironmentAuthInvalidError");
        assert_eq!(body["reason"], "invalid_credential");

        // Valid token -> 200 with injected Principal
        let res = app
            .app()
            .get("/api/test/bearer")
            .header("authorization", format!("Bearer {}", issued.token))
            .await;
        res.assert_ok();
        let body: Value = res.json();
        assert_eq!(body["sessionId"], issued.principal.session_id);

        app.shutdown().await;
    }

    #[tokio::test]
    async fn require_scope_and_providers_manage_enforce_403_envelopes() {
        let (_dir, app, auth) = boot_with_auth_routes().await;
        let read_only = auth
            .issue_session(SessionRequest {
                scopes: vec!["orchestration:read".into()],
                label: Some("reader".into()),
                subject: None,
                ttl_ms: auth::SESSION_TTL_MS,
            })
            .expect("issue read-only session");
        let full = auth
            .issue_session(SessionRequest {
                scopes: vec!["settings:write".into(), "providers:manage".into()],
                label: Some("admin".into()),
                subject: None,
                ttl_ms: auth::SESSION_TTL_MS,
            })
            .expect("issue admin session");

        // Missing settings:write -> 403 EnvironmentScopeRequiredError
        let res = app
            .app()
            .get("/api/test/scoped")
            .header("authorization", format!("Bearer {}", read_only.token))
            .await;
        res.assert_status(StatusCode::FORBIDDEN);
        let body: Value = res.json();
        assert_eq!(body["_tag"], "EnvironmentScopeRequiredError");
        assert_eq!(body["code"], "insufficient_scope");
        assert_eq!(body["requiredScope"], "orchestration:operate");
        assert_eq!(body["requiredPermission"], "settings:write");
        assert!(body.get("reason").is_none());

        // Has settings:write -> 200
        let res = app
            .app()
            .get("/api/test/scoped")
            .header("authorization", format!("Bearer {}", full.token))
            .await;
        res.assert_ok();

        // Missing providers:manage -> 403 with reason: "scope_required"
        let res = app
            .app()
            .get("/api/test/providers")
            .header("authorization", format!("Bearer {}", read_only.token))
            .await;
        res.assert_status(StatusCode::FORBIDDEN);
        let body: Value = res.json();
        assert_eq!(body["_tag"], "EnvironmentScopeRequiredError");
        assert_eq!(body["code"], "insufficient_scope");
        assert_eq!(body["requiredScope"], "orchestration:operate");
        assert_eq!(body["requiredPermission"], "providers:manage");
        assert_eq!(body["reason"], "scope_required");

        // Has providers:manage -> 200
        let res = app
            .app()
            .get("/api/test/providers")
            .header("authorization", format!("Bearer {}", full.token))
            .await;
        res.assert_ok();

        app.shutdown().await;
    }

    #[tokio::test]
    async fn middleware_returns_500_on_missing_or_failing_auth_store() {
        // Case 1: AuthStore not registered in container -> 500 EnvironmentInternalError.
        let missing_dir = TempDir::new("missing-store");
        let missing_app = AppHandle::boot_with_options(
            &missing_dir.0,
            None,
            Some(Box::new(|routing| {
                routing.api(|route| {
                    route
                        .get("/test/bearer", || async { Json(json!({ "ok": true })) })
                        .middleware(require_bearer);
                    route
                        .get("/test/scoped", || async { Json(json!({ "ok": true })) })
                        .middleware(require_scope("settings:write"));
                });
            })),
        )
        .await
        .expect("boot app without auth store");

        for path in ["/api/test/bearer", "/api/test/scoped"] {
            let res = missing_app
                .app()
                .get(path)
                .header("authorization", "Bearer any-token")
                .await;
            res.assert_status(StatusCode::INTERNAL_SERVER_ERROR);
            let body: Value = res.json();
            assert_eq!(
                body["_tag"], "EnvironmentInternalError",
                "missing AuthStore on {path} must return EnvironmentInternalError"
            );
            assert_eq!(
                body["code"], "internal_error",
                "missing AuthStore on {path} must use internal_error code"
            );
            assert!(
                body["traceId"].as_str().is_some_and(|s| !s.is_empty()),
                "error envelope must carry a traceId"
            );
        }
        missing_app.shutdown().await;

        // Case 2: AuthStore present and token cached, then DB refresh fails -> 500 fail closed.
        let (_dir, app, auth) = boot_with_auth_routes().await;
        let issued = auth
            .issue_session(SessionRequest {
                scopes: vec!["orchestration:read".into(), "settings:write".into()],
                label: Some("cached-client".into()),
                subject: None,
                ttl_ms: auth::SESSION_TTL_MS,
            })
            .expect("issue session");

        let ok_res = app
            .app()
            .get("/api/test/bearer")
            .header("authorization", format!("Bearer {}", issued.token))
            .await;
        ok_res.assert_ok();

        app.scope(async || {
            laravel::db::query!("DROP TABLE auth_meta")
                .statement()
                .await
        })
        .await
        .expect("drop auth_meta to force refresh error");

        let fail_res = app
            .app()
            .get("/api/test/bearer")
            .header("authorization", format!("Bearer {}", issued.token))
            .await;
        fail_res.assert_status(StatusCode::INTERNAL_SERVER_ERROR);
        let body: Value = fail_res.json();
        assert_eq!(
            body["_tag"], "EnvironmentInternalError",
            "refresh failure must fail closed with EnvironmentInternalError"
        );
        assert_eq!(
            body["code"], "internal_error",
            "refresh failure must return internal_error code"
        );
        app.shutdown().await;
    }
}
