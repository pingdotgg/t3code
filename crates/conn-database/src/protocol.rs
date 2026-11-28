//! Line-delimited JSON protocol between `DatabaseHelperClient` and `conn-database-helper`.

use serde::{Deserialize, Serialize};

use crate::types::{DatabaseRequest, DatabaseResponse};

/// A single JSON-line request sent to `conn-database-helper` over stdin.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HelperRequest {
    pub id: u64,
    pub request: DatabaseRequest,
}

/// A single JSON-line response written by `conn-database-helper` over stdout.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct HelperResponse {
    pub id: u64,
    pub response: DatabaseResponse,
}
