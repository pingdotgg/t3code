use laravel::{model::model, time::Timestamp};

/// Stored pull request review guide row in `app.sqlite`.
#[model(table = "pull_request_review_guides")]
pub struct PullRequestReviewGuide {
    pub id: i64,
    pub host: String,
    pub repository: String,
    pub number: i64,
    pub guide_json: String,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,
}
