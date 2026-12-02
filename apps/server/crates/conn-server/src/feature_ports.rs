//! Concrete `conn-features` adapters implementing `conn-mcp`'s feature port traits.
//!
//! `Deps` and `EngineHooks` hold [`ServerFeatures`] with the concrete services so RPC methods,
//! HTTP routes and engine cleanup hooks can call their full surfaces, while `/mcp` receives
//! trait-object ports through [`ServerFeatures::to_mcp`].

use std::{path::PathBuf, sync::Arc, time::Duration};

use conn_contract::{
    AgentPanelRequest, AgentPanelResponse, SaveTestLoginInput, ScheduledTask,
    ScheduledTaskListResult, TestLoginList, TestLoginSecrets, TestLoginSummary,
    TestLoginSummaryCreatedBy,
    source::{DesktopPanelResponse, FilesAction},
};
use conn_engine::BoxFuture;
use conn_mcp::{
    AnnotationsPort, PanelPortError, PanelsPort, ScheduledTaskRunOutcome, ScheduledTaskUpsertError,
    ScheduledTasksPort, SecretPermit, SecretsPort, TestLoginsPort,
};
use serde_json::Value;

/// The concrete feature services built once in `serve::feature_services` and shared by
/// `Deps`, `EngineHooks` and `/mcp`.
#[derive(Clone, Debug, Default)]
pub struct ServerFeatures {
    /// The browser: preview tabs and the HTML preview.
    pub preview: Option<conn_preview::tabs::Preview>,
    /// Device hosts; without them the device methods and tools answer that device access is off.
    pub devices: Option<conn_devices::Devices>,
    /// Scheduled tasks; without it the scheduled task methods and tools are not served.
    pub scheduled_tasks: Option<conn_features::scheduled::ScheduledTasks>,
    /// Annotations; without it the annotation methods and tools are not served.
    pub annotations: Option<conn_features::annotations::Annotations>,
    /// Shared by `secrets.answerRequest` and the agent secret tools.
    pub secrets: Option<conn_features::secrets::SecretRequests>,
    pub test_logins: Option<conn_features::test_logins::TestLogins>,
    /// Shared by `panels.requests`, `panels.respond` and the agent panel tools.
    pub panels: Option<conn_features::panels::PanelBroker>,
    /// Each thread call's compact result, for ACP agents that drop it (`McpProviderSessions`).
    pub tool_results: Option<conn_provider::McpToolResults>,
}

impl ServerFeatures {
    /// Adapts these services to the decoupled [`conn_mcp::Features`] ports.
    pub fn to_mcp(&self) -> conn_mcp::Features {
        conn_mcp::Features {
            preview: self.preview.clone(),
            devices: self.devices.clone(),
            scheduled_tasks: self
                .scheduled_tasks
                .clone()
                .map(|tasks| Arc::new(ScheduledTasksAdapter(tasks)) as Arc<dyn ScheduledTasksPort>),
            annotations: self
                .annotations
                .clone()
                .map(|store| Arc::new(AnnotationsAdapter(store)) as Arc<dyn AnnotationsPort>),
            secrets: self
                .secrets
                .clone()
                .map(|store| Arc::new(SecretsAdapter(store)) as Arc<dyn SecretsPort>),
            test_logins: self
                .test_logins
                .clone()
                .map(|store| Arc::new(TestLoginsAdapter(store)) as Arc<dyn TestLoginsPort>),
            panels: self
                .panels
                .clone()
                .map(|broker| Arc::new(PanelsAdapter(broker)) as Arc<dyn PanelsPort>),
            tool_results: self.tool_results.clone(),
        }
    }
}

#[derive(Clone, Debug)]
pub struct AnnotationsAdapter(pub conn_features::annotations::Annotations);

impl AnnotationsPort for AnnotationsAdapter {
    fn list(&self, project_id: &str) -> BoxFuture<'_, Result<Value, String>> {
        let project_id = project_id.to_owned();
        Box::pin(async move { self.0.list(&project_id).await.map_err(|e| e.to_string()) })
    }

    fn claim(
        &self,
        project_id: &str,
        id: Option<String>,
    ) -> BoxFuture<'_, Result<Option<Value>, String>> {
        let project_id = project_id.to_owned();
        Box::pin(async move {
            self.0
                .claim(&project_id, id)
                .await
                .map_err(|e| e.to_string())
        })
    }

    fn screenshot_path(
        &self,
        project_id: &str,
        id: String,
    ) -> BoxFuture<'_, Result<Option<PathBuf>, String>> {
        let project_id = project_id.to_owned();
        Box::pin(async move {
            self.0
                .screenshot_path(&project_id, id)
                .await
                .map_err(|e| e.to_string())
        })
    }

    fn complete(
        &self,
        project_id: &str,
        id: String,
        summary: Option<String>,
    ) -> BoxFuture<'_, Result<Value, String>> {
        let project_id = project_id.to_owned();
        Box::pin(async move {
            self.0
                .complete(&project_id, id, summary)
                .await
                .map_err(|e| e.to_string())
        })
    }

    fn release(
        &self,
        project_id: &str,
        id: String,
        summary: Option<String>,
        question: bool,
    ) -> BoxFuture<'_, Result<Value, String>> {
        let project_id = project_id.to_owned();
        Box::pin(async move {
            self.0
                .release(&project_id, id, summary, question)
                .await
                .map_err(|e| e.to_string())
        })
    }
}

#[derive(Clone, Debug)]
pub struct ScheduledTasksAdapter(pub conn_features::scheduled::ScheduledTasks);

impl ScheduledTasksPort for ScheduledTasksAdapter {
    fn list(&self) -> BoxFuture<'_, ScheduledTaskListResult> {
        Box::pin(async move { self.0.list().await })
    }

    fn find(&self, id: &str) -> BoxFuture<'_, Option<ScheduledTask>> {
        let id = id.to_owned();
        Box::pin(async move { self.0.find(&id).await })
    }

    fn upsert(
        &self,
        input: Value,
    ) -> BoxFuture<'_, Result<ScheduledTask, ScheduledTaskUpsertError>> {
        Box::pin(async move {
            let decoded: conn_features::scheduled::UpsertInput = serde_json::from_value(input)
                .map_err(|e| {
                    ScheduledTaskUpsertError::Internal(format!("bad scheduled task input: {e}"))
                })?;
            self.0.upsert(decoded).await.map_err(|error| match error {
                conn_features::scheduled::Failure::Task(err) => {
                    ScheduledTaskUpsertError::Task(err.message)
                }
                conn_features::scheduled::Failure::Invalid(msg) => {
                    ScheduledTaskUpsertError::Invalid(msg)
                }
            })
        })
    }

    fn delete(&self, id: &str) -> BoxFuture<'_, Result<String, String>> {
        let id = id.to_owned();
        Box::pin(async move { self.0.delete(&id).await.map_err(|e| e.message) })
    }

    fn run_now(&self, id: &str) -> BoxFuture<'_, Result<ScheduledTaskRunOutcome, String>> {
        let id = id.to_owned();
        Box::pin(async move {
            self.0
                .run_now(&id)
                .await
                .map(|outcome| ScheduledTaskRunOutcome {
                    task: outcome.task,
                    thread_id: outcome.thread_id,
                })
                .map_err(|e| e.message)
        })
    }
}

#[derive(Clone, Debug)]
pub struct SecretsAdapter(pub conn_features::secrets::SecretRequests);

impl SecretsPort for SecretsAdapter {
    fn reserve(&self) -> Result<SecretPermit, String> {
        self.0
            .reserve()
            .map(SecretPermit::new)
            .map_err(|e| e.message())
    }

    fn save_pasted(
        &self,
        thread: &str,
        namespace: &str,
        key: &str,
        value: String,
    ) -> BoxFuture<'_, Result<String, String>> {
        let (thread, namespace, key) = (thread.to_owned(), namespace.to_owned(), key.to_owned());
        Box::pin(async move {
            self.0
                .save_pasted(&thread, &namespace, &key, value)
                .await
                .map_err(|e| e.message())
        })
    }

    fn saved_ref(&self, thread: &str, item: &str) -> BoxFuture<'_, Result<Option<String>, String>> {
        let (thread, item) = (thread.to_owned(), item.to_owned());
        Box::pin(async move {
            self.0
                .saved_ref(&thread, &item)
                .await
                .map_err(|e| e.message())
        })
    }

    fn save_to_file(&self, thread: &str, item: &str) -> BoxFuture<'_, Result<String, String>> {
        let (thread, item) = (thread.to_owned(), item.to_owned());
        Box::pin(async move {
            self.0
                .save_to_file(&thread, &item)
                .await
                .map_err(|e| e.message())
        })
    }
}

#[derive(Clone, Debug)]
pub struct TestLoginsAdapter(pub conn_features::test_logins::TestLogins);

impl TestLoginsPort for TestLoginsAdapter {
    fn list(&self) -> BoxFuture<'_, Result<TestLoginList, String>> {
        Box::pin(async move { self.0.list().await.map_err(|e| e.to_string()) })
    }

    fn save(
        &self,
        input: SaveTestLoginInput,
        created_by: TestLoginSummaryCreatedBy,
    ) -> BoxFuture<'_, Result<TestLoginSummary, String>> {
        Box::pin(async move {
            self.0
                .save(input, created_by)
                .await
                .map_err(|e| e.to_string())
        })
    }

    fn reveal(&self, id: &str) -> BoxFuture<'_, Result<TestLoginSecrets, String>> {
        let id = id.to_owned();
        Box::pin(async move { self.0.reveal(&id).await.map_err(|e| e.to_string()) })
    }

    fn totp_code(&self, otp_secret: &str, now_ms: u64) -> Option<String> {
        conn_features::test_logins::totp::parse_totp_setup(otp_secret)
            .map(|setup| conn_features::test_logins::totp::totp_code(&setup, now_ms))
    }
}

#[derive(Clone, Debug)]
pub struct PanelsAdapter(pub conn_features::panels::PanelBroker);

impl PanelsPort for PanelsAdapter {
    fn has_desktop(&self) -> bool {
        self.0.has_desktop()
    }

    fn has_tab_host(&self) -> bool {
        self.0.has_tab_host()
    }

    fn show(
        &self,
        request: AgentPanelRequest,
        timeout: Duration,
    ) -> BoxFuture<'_, Result<AgentPanelResponse, PanelPortError>> {
        Box::pin(async move {
            self.0
                .show(request, timeout)
                .await
                .map_err(|e| PanelPortError {
                    reason: e.reason,
                    message: e.message,
                })
        })
    }

    fn show_to_tab_hosts(
        &self,
        request: AgentPanelRequest,
        timeout: Duration,
    ) -> BoxFuture<'_, Result<AgentPanelResponse, PanelPortError>> {
        Box::pin(async move {
            self.0
                .show_to_tab_hosts(request, timeout)
                .await
                .map_err(|e| PanelPortError {
                    reason: e.reason,
                    message: e.message,
                })
        })
    }

    fn show_action(
        &self,
        request: AgentPanelRequest,
        files_action: Option<FilesAction>,
        timeout: Duration,
    ) -> BoxFuture<'_, Result<DesktopPanelResponse, PanelPortError>> {
        Box::pin(async move {
            self.0
                .show_action(request, files_action, timeout)
                .await
                .map_err(|e| PanelPortError {
                    reason: e.reason,
                    message: e.message,
                })
        })
    }
}
