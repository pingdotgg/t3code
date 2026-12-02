//! Standard REST HTTP controllers registered on `laravel::routing::Router`.

pub mod auth;
pub mod definitions;
pub mod oauth_mcp;
pub mod orchestration;
pub mod projects;
pub mod pull_requests;
pub mod settings;
pub mod system;

use axum::{
    http::{HeaderValue, StatusCode, header},
    response::{IntoResponse, Response},
};
use laravel::http::middleware::LimitBody;

use crate::{
    AppState,
    http::middleware::{
        require_bearer, require_orchestration_protocol, require_providers_manage, require_scope,
    },
    laravel_app::LateAppState,
};

/// Resolves [`AppState`] from the Laravel container's [`LateAppState`] singleton.
pub(crate) async fn app_state() -> Result<AppState, Response> {
    let slot = laravel::resolve::<LateAppState>()
        .await
        .map_err(|_| StatusCode::SERVICE_UNAVAILABLE.into_response())?;
    slot.get()
        .cloned()
        .ok_or_else(|| StatusCode::SERVICE_UNAVAILABLE.into_response())
}

/// `CREDENTIAL_RESPONSE_HEADERS`: no cache may keep a response that carries a credential.
pub(crate) fn no_store(mut response: Response) -> Response {
    let headers = response.headers_mut();
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(header::PRAGMA, HeaderValue::from_static("no-cache"));
    response
}

/// Registers all standard REST HTTP routes on the embedded Laravel router.
pub fn register_routes(routing: &mut laravel::routing::Routing) {
    routing.routes(|route| {
        // SystemController
        route.get("/", system::root);
        route.get("/health", system::health);
        route.get("/.well-known/t3/environment", system::descriptor);

        // AuthController
        route.get("/api/auth/session", auth::session_state);
        route.post("/oauth/token", auth::token);
        route.post("/api/auth/websocket-ticket", auth::ticket);
        route.post("/api/auth/websocket-ticket/{use}", auth::ticket_for);
        route
            .post("/api/auth/pairing-token", auth::pairing_token)
            .middleware(require_scope("access:write"));
        route
            .post("/api/auth/pairing-links/revoke", auth::revoke_pairing_link)
            .middleware(require_scope("access:write"));
        route
            .get("/api/auth/clients", auth::clients)
            .middleware(require_scope("access:read"));
        route
            .post("/api/auth/clients/revoke", auth::revoke_client)
            .middleware(require_scope("access:write"));
        route.post("/api/auth/clients/extend", auth::extend_client);
        route.post("/api/auth/logout", auth::logout);
        route
            .post(
                "/api/auth/clients/revoke-others",
                auth::revoke_other_clients,
            )
            .middleware(require_scope("access:write"));

        // OAuthMcpController
        route.post("/oauth/mcp/register", oauth_mcp::register);
        route.post("/oauth/mcp/decision", oauth_mcp::decision);
        route.post("/oauth/mcp/token", oauth_mcp::token);

        // OrchestrationController (protocol check MUST run before bearer auth)
        route
            .get("/api/orchestration/shell", orchestration::shell_snapshot)
            .middleware((
                require_orchestration_protocol,
                require_scope("orchestration:read"),
            ));
        route
            .get(
                "/api/orchestration/threads/{thread_id}",
                orchestration::thread_snapshot,
            )
            .middleware((
                require_orchestration_protocol,
                require_scope("orchestration:read"),
            ));
        route
            .get(
                "/api/orchestration/threads/{thread_id}/transcript",
                orchestration::thread_transcript,
            )
            .middleware((
                require_orchestration_protocol,
                require_scope("orchestration:read"),
            ));
        route
            .get(
                "/api/orchestration/threads/{thread_id}/history",
                orchestration::thread_history,
            )
            .middleware((
                require_orchestration_protocol,
                require_scope("orchestration:read"),
            ));
        route
            .get(
                "/api/orchestration/threads/{thread_id}/outline",
                orchestration::thread_outline,
            )
            .middleware((
                require_orchestration_protocol,
                require_scope("orchestration:read"),
            ));
        route
            .get(
                "/api/orchestration/threads/{thread_id}/window",
                orchestration::thread_window,
            )
            .middleware((
                require_orchestration_protocol,
                require_scope("orchestration:read"),
            ));

        // ProjectsController
        route
            .post("/api/projects/mutate", projects::mutate)
            .middleware(require_bearer);

        // SettingsController
        route
            .get(
                "/api/settings/provider-instances",
                settings::provider_instances,
            )
            .middleware(require_providers_manage);
        route
            .post(
                "/api/settings/provider-instances",
                settings::mutate_provider_instances,
            )
            .middleware((require_providers_manage, LimitBody::none()));

        // DefinitionsController
        route
            .post("/api/files/definition", definitions::definition)
            .middleware((
                require_scope("filesystem:read"),
                require_scope("terminal:operate"),
            ));
        route
            .post("/api/files/prepare-php", definitions::prepare_php)
            .middleware((
                require_scope("filesystem:read"),
                require_scope("terminal:operate"),
            ));

        // PullRequestsController
        route
            .post("/api/pull-requests/diff", pull_requests::diff)
            .middleware(require_scope("orchestration:read"));
    });
}
