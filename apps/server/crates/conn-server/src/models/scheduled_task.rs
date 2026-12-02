use laravel::{crypt::Encrypted, model::model};

/// Stored scheduled task row in `app.sqlite`.
///
/// `webhook_secret` is encrypted at rest with `APP_KEY` (`laravel-app.key`) and excluded from
/// serialization. `created_at_iso` and `updated_at_iso` map to the `created_at` and `updated_at`
/// columns so the task service's injected clock controls ISO timestamps instead of Laravel's
/// automatic `Timestamp` columns.
#[model(table = "scheduled_tasks")]
pub struct ScheduledTaskRecord {
    #[key]
    pub task_id: String,
    pub title: String,
    pub prompt: String,
    pub enabled: bool,
    pub schedule_json: String,
    pub project_id: String,
    pub thread_id: Option<String>,
    pub thread_mode: Option<String>,
    pub workspace_strategy_json: String,
    pub model_selection_json: String,
    pub runtime_mode: String,
    pub interaction_mode: String,
    pub created_by: String,
    pub creation_source: String,
    #[column("created_at")]
    pub created_at_iso: String,
    #[column("updated_at")]
    pub updated_at_iso: String,
    pub next_run_at: Option<String>,
    pub last_run_at: Option<String>,
    pub last_run_status: String,
    pub last_run_error: Option<String>,
    pub run_count: i64,
    pub webhook_token: Option<String>,
    #[serde(skip)]
    pub webhook_secret: Option<Encrypted<String>>,
}
