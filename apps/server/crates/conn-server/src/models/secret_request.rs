use laravel::{crypt::Encrypted, model::model, time::Timestamp};

/// Stored one-use secret request answer in `app.sqlite`, encrypted at rest with `APP_KEY`.
#[model(table = "secret_requests")]
pub struct SecretRequest {
    pub id: i64,
    pub reference: String,
    pub project_id: String,
    #[serde(skip)]
    pub value: Encrypted<String>,
    pub saved_at_ms: i64,
    pub expires_at_ms: i64,
    pub spent: bool,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,
}
