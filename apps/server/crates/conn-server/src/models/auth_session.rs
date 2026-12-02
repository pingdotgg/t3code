use laravel::model::model;

/// Stored auth session row in `app.sqlite`.
#[model(table = "auth_sessions")]
pub struct AuthSession {
    #[key]
    pub session_id: String,
    pub token_hash: String,
    pub subject: String,
    pub scopes_json: String,
    pub method: String,
    pub client_label: Option<String>,
    pub client_ip_address: Option<String>,
    pub client_user_agent: Option<String>,
    pub client_device_type: String,
    pub client_os: Option<String>,
    pub client_browser: Option<String>,
    pub issued_at_ms: i64,
    pub expires_at_ms: i64,
    pub last_connected_at_ms: Option<i64>,
    pub runtime_mode_ceiling: Option<String>,
    pub peer_link: bool,
    pub t3_signed: bool,
}
