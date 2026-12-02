use laravel::model::model;

/// Stored one-time pairing link row in `app.sqlite`.
#[model(table = "pairing_links")]
pub struct PairingLink {
    #[key]
    pub id: String,
    pub code_hash: String,
    pub scopes_json: String,
    pub subject: String,
    pub label: Option<String>,
    pub created_at_ms: i64,
    pub expires_at_ms: i64,
    pub t3: bool,
    pub session_ttl_ms: Option<i64>,
}
