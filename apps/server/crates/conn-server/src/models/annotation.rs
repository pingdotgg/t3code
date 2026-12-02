use laravel::{model::model, time::Timestamp};

/// Stored page or device annotation row in `app.sqlite`.
#[model(table = "annotations")]
pub struct Annotation {
    pub id: i64,
    pub project_id: String,
    pub annotation_id: String,
    pub number: i64,
    pub revision: i64,
    pub status: String,
    pub comment: String,
    pub summary: Option<String>,
    pub question: bool,
    pub has_screenshot: bool,
    pub screenshot_file: Option<String>,
    pub created_at_iso: String,
    pub claimed_at_iso: Option<String>,
    pub completed_at_iso: Option<String>,
    pub payload_json: String,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,
}
