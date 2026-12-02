//! Feature port traits that decouple `/mcp` from concrete feature stores (`conn-features`).
//!
//! Each port models only the surface `/mcp` tools call, returning plain error messages or
//! small port-local error types so `conn-mcp` has no production dependency on `conn-features`.

use std::{any::Any, path::PathBuf, time::Duration};

use conn_contract::{
    AgentPanelRequest, AgentPanelResponse, SaveTestLoginInput, ScheduledTask,
    ScheduledTaskListResult, TestLoginList, TestLoginSecrets, TestLoginSummary,
    TestLoginSummaryCreatedBy,
    source::{DesktopPanelResponse, FilesAction},
};
use conn_engine::BoxFuture;
use serde_json::Value;

/// Annotation store operations used by `/mcp` tools (`annotations_*`).
pub trait AnnotationsPort: Send + Sync {
    fn list(&self, project_id: &str) -> BoxFuture<'_, Result<Value, String>>;
    fn claim(
        &self,
        project_id: &str,
        id: Option<String>,
    ) -> BoxFuture<'_, Result<Option<Value>, String>>;
    fn screenshot_path(
        &self,
        project_id: &str,
        id: String,
    ) -> BoxFuture<'_, Result<Option<PathBuf>, String>>;
    fn complete(
        &self,
        project_id: &str,
        id: String,
        summary: Option<String>,
    ) -> BoxFuture<'_, Result<Value, String>>;
    fn release(
        &self,
        project_id: &str,
        id: String,
        summary: Option<String>,
        question: bool,
    ) -> BoxFuture<'_, Result<Value, String>>;
}

/// How [`ScheduledTasksPort::upsert`] fails.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ScheduledTaskUpsertError {
    /// A task-level failure reported as `orchestration_error`.
    Task(String),
    /// Schema or input validation failure reported as MCP `InvalidParams`.
    Invalid(String),
    /// Unexpected internal failure decoding the tool-built payload.
    Internal(String),
}

/// The result of [`ScheduledTasksPort::run_now`]: the updated task and the thread it started.
#[derive(Clone, Debug)]
pub struct ScheduledTaskRunOutcome {
    pub task: ScheduledTask,
    pub thread_id: Option<String>,
}

/// Scheduled task store operations used by `/mcp` tools (`schedule_task`,
/// `list_scheduled_tasks`, `delete_scheduled_task`, `run_scheduled_task_now`).
pub trait ScheduledTasksPort: Send + Sync {
    fn list(&self) -> BoxFuture<'_, ScheduledTaskListResult>;
    fn find(&self, id: &str) -> BoxFuture<'_, Option<ScheduledTask>>;
    fn upsert(
        &self,
        input: Value,
    ) -> BoxFuture<'_, Result<ScheduledTask, ScheduledTaskUpsertError>>;
    fn delete(&self, id: &str) -> BoxFuture<'_, Result<String, String>>;
    fn run_now(&self, id: &str) -> BoxFuture<'_, Result<ScheduledTaskRunOutcome, String>>;
}

/// RAII guard holding one reserved secret-request wait slot until dropped.
pub struct SecretPermit {
    _guard: Box<dyn Any + Send + Sync>,
}

impl SecretPermit {
    pub fn new<T: Send + Sync + 'static>(guard: T) -> Self {
        Self {
            _guard: Box::new(guard),
        }
    }
}

impl std::fmt::Debug for SecretPermit {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SecretPermit").finish_non_exhaustive()
    }
}

/// Secret request store operations used by `/mcp` tools (`request_secret`).
pub trait SecretsPort: Send + Sync {
    fn reserve(&self) -> Result<SecretPermit, String>;
    fn save_pasted(
        &self,
        thread: &str,
        namespace: &str,
        key: &str,
        value: String,
    ) -> BoxFuture<'_, Result<String, String>>;
    fn saved_ref(&self, thread: &str, item: &str) -> BoxFuture<'_, Result<Option<String>, String>>;
    fn save_to_file(&self, thread: &str, item: &str) -> BoxFuture<'_, Result<String, String>>;
}

/// Test login store operations used by `/mcp` tools (`save_test_login`,
/// `request_credentials`, `fill_credential`).
pub trait TestLoginsPort: Send + Sync {
    fn list(&self) -> BoxFuture<'_, Result<TestLoginList, String>>;
    fn save(
        &self,
        input: SaveTestLoginInput,
        created_by: TestLoginSummaryCreatedBy,
    ) -> BoxFuture<'_, Result<TestLoginSummary, String>>;
    fn reveal(&self, id: &str) -> BoxFuture<'_, Result<TestLoginSecrets, String>>;
    /// Generates an RFC 6238 one-time code for `otp_secret` at `now_ms`, or `None` if invalid.
    fn totp_code(&self, otp_secret: &str, now_ms: u64) -> Option<String>;
}

/// Error returned by [`PanelsPort`] display operations.
#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
#[error("{message}")]
pub struct PanelPortError {
    pub reason: &'static str,
    pub message: String,
}

/// Desktop panel broker operations used by `/mcp` tools (`panel_*`, `database_query`,
/// `mcp_connect`, `mcp_call`, `files_*`, `preview_*`).
pub trait PanelsPort: Send + Sync {
    fn has_desktop(&self) -> bool;
    fn has_tab_host(&self) -> bool;
    fn show(
        &self,
        request: AgentPanelRequest,
        timeout: Duration,
    ) -> BoxFuture<'_, Result<AgentPanelResponse, PanelPortError>>;
    fn show_to_tab_hosts(
        &self,
        request: AgentPanelRequest,
        timeout: Duration,
    ) -> BoxFuture<'_, Result<AgentPanelResponse, PanelPortError>>;
    fn show_action(
        &self,
        request: AgentPanelRequest,
        files_action: Option<FilesAction>,
        timeout: Duration,
    ) -> BoxFuture<'_, Result<DesktopPanelResponse, PanelPortError>>;
}
