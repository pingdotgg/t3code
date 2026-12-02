use laravel::{crypt::Encrypted, model::model, time::Timestamp};

/// Stored test login row in `app.sqlite`.
///
/// `password` and `otp_secret` are encrypted at rest with `APP_KEY` (`laravel-app.key`) and
/// excluded from serialization.
#[model(table = "test_logins")]
pub struct TestLogin {
    pub id: i64,
    pub login_id: String,
    pub label: String,
    pub url: String,
    pub username: String,
    #[serde(skip)]
    pub password: Encrypted<String>,
    #[serde(skip)]
    pub otp_secret: Option<Encrypted<String>>,
    pub created_by: String,
    pub created_at_iso: String,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,
}
