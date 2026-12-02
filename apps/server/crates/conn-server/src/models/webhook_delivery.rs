use laravel::model::model;

/// Stored webhook delivery log row in `app.sqlite`.
#[model(table = "scheduled_task_webhook_deliveries")]
pub struct WebhookDelivery {
    #[key]
    pub delivery_id: String,
    pub task_id: String,
    pub received_at: String,
    pub method: String,
    #[column("query")]
    pub query_string: String,
    pub headers_json: String,
    pub body: String,
    pub body_bytes: i64,
    pub body_truncated: bool,
    pub outcome: String,
    pub signature_verified: bool,
    pub missing_fields_json: String,
    pub rendered_prompt: Option<String>,
    pub error: Option<String>,
}
