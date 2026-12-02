//! Test-only adapters wrapping `conn-features` stores as `conn-mcp` port trait objects.

use std::{path::PathBuf, sync::Arc, time::Duration};

use conn_contract::{
    AgentPanelRequest, AgentPanelResponse, SaveTestLoginInput, ScheduledTask,
    ScheduledTaskListResult, TestLoginList, TestLoginSecrets, TestLoginSummary,
    TestLoginSummaryCreatedBy,
    source::{DesktopPanelResponse, FilesAction},
};
use conn_engine::BoxFuture;
use serde_json::Value;

use crate::ports::{
    AnnotationsPort, PanelPortError, PanelsPort, ScheduledTaskRunOutcome, ScheduledTaskUpsertError,
    ScheduledTasksPort, SecretPermit, SecretsPort, TestLoginsPort,
};

struct AnnotationsAdapter(conn_features::annotations::Annotations);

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

struct ScheduledTasksAdapter(conn_features::scheduled::ScheduledTasks);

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

struct SecretsAdapter(conn_features::secrets::SecretRequests);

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

struct TestLoginsAdapter(conn_features::test_logins::TestLogins);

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

struct PanelsAdapter(conn_features::panels::PanelBroker);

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

pub(super) fn annotations(
    store: conn_features::annotations::Annotations,
) -> Arc<dyn AnnotationsPort> {
    Arc::new(AnnotationsAdapter(store))
}

pub(super) fn scheduled_tasks(
    store: conn_features::scheduled::ScheduledTasks,
) -> Arc<dyn ScheduledTasksPort> {
    Arc::new(ScheduledTasksAdapter(store))
}

pub(super) fn secrets(store: conn_features::secrets::SecretRequests) -> Arc<dyn SecretsPort> {
    Arc::new(SecretsAdapter(store))
}

pub(super) fn test_logins(
    store: conn_features::test_logins::TestLogins,
) -> Arc<dyn TestLoginsPort> {
    Arc::new(TestLoginsAdapter(store))
}

pub(super) fn panels(broker: conn_features::panels::PanelBroker) -> Arc<dyn PanelsPort> {
    Arc::new(PanelsAdapter(broker))
}
