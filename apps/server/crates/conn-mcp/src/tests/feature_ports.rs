//! Minimal in-memory test fakes implementing `conn-mcp`'s feature port traits so `conn-mcp`
//! tests run with zero dependency on concrete server stores.

use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use conn_contract::{
    AgentPanelRequest, AgentPanelResponse, AnnotationCapture, ModelSelection, OrchestrationV2Actor,
    OrchestrationV2CreationSource, OrchestrationV2ThreadLaunchWorkspaceStrategy,
    ProviderInteractionMode, RuntimeMode, SaveTestLoginInput, ScheduledTask,
    ScheduledTaskListResult, ScheduledTaskRunStatus, ScheduledTaskSchedule,
    ScheduledTaskThreadMode, SecretRequestAnswerInput, SecretRequestAnswerInputAnswer,
    TestLoginList, TestLoginSecrets, TestLoginSummary, TestLoginSummaryCreatedBy, from_json,
    source::{DesktopPanelRequest, DesktopPanelResponse, FilesAction},
    to_json,
};
use conn_engine::{BoxFuture, Engine};
use serde_json::{Value, json};
use tokio::sync::{mpsc, oneshot};

use crate::ports::{
    AnnotationsPort, PanelPortError, PanelsPort, ScheduledTaskRunOutcome, ScheduledTaskUpsertError,
    ScheduledTasksPort, SecretPermit, SecretsPort, TestLoginsPort,
};

// ---- FakePanelsPort -----------------------------------------------------------------------

struct PendingPanel {
    remaining: usize,
    connection: Option<u64>,
    answer: oneshot::Sender<DesktopPanelResponse>,
}

struct PanelSubscriber {
    connection: u64,
    files_thread: Option<String>,
    files_only: bool,
    hosts_agent_tabs: bool,
    tx: mpsc::Sender<DesktopPanelRequest>,
}

#[derive(Default)]
struct PanelState {
    subscribers: Vec<PanelSubscriber>,
    pending: HashMap<String, PendingPanel>,
}

#[derive(Clone, Default)]
pub(super) struct FakePanelsPort {
    inner: Arc<Mutex<PanelState>>,
}

struct PendingGuard {
    broker: FakePanelsPort,
    id: String,
}

impl Drop for PendingGuard {
    fn drop(&mut self) {
        self.broker.inner.lock().unwrap().pending.remove(&self.id);
    }
}

impl FakePanelsPort {
    pub(super) fn subscribe(&self) -> Result<mpsc::Receiver<DesktopPanelRequest>, ()> {
        self.subscribe_with(0, None, false, false)
    }

    pub(super) fn subscribe_for(
        &self,
        connection: u64,
        files_thread: Option<String>,
        files_only: bool,
    ) -> Result<mpsc::Receiver<DesktopPanelRequest>, ()> {
        self.subscribe_with(connection, files_thread, files_only, false)
    }

    pub(super) fn subscribe_tab_host(&self) -> Result<mpsc::Receiver<DesktopPanelRequest>, ()> {
        self.subscribe_with(0, None, false, true)
    }

    fn subscribe_with(
        &self,
        connection: u64,
        files_thread: Option<String>,
        files_only: bool,
        hosts_agent_tabs: bool,
    ) -> Result<mpsc::Receiver<DesktopPanelRequest>, ()> {
        let mut state = self.inner.lock().unwrap();
        state.subscribers.retain(|s| !s.tx.is_closed());
        let (tx, rx) = mpsc::channel(16);
        state.subscribers.push(PanelSubscriber {
            connection,
            files_thread,
            files_only,
            hosts_agent_tabs,
            tx,
        });
        Ok(rx)
    }

    pub(super) fn respond(&self, response: AgentPanelResponse) {
        self.respond_from(
            0,
            DesktopPanelResponse {
                panel: response,
                selection: None,
            },
        );
    }

    pub(super) fn respond_from(&self, connection: u64, response: DesktopPanelResponse) {
        let mut state = self.inner.lock().unwrap();
        let Some(entry) = state.pending.get_mut(&response.panel.request_id) else {
            return;
        };
        if entry.connection.is_some_and(|id| id != connection) {
            return;
        }
        entry.remaining = entry.remaining.saturating_sub(1);
        if (response.panel.ok || entry.remaining == 0)
            && let Some(entry) = state.pending.remove(&response.panel.request_id)
        {
            let _ = entry.answer.send(response);
        }
    }

    async fn show_inner(
        &self,
        mut request: AgentPanelRequest,
        files_action: Option<FilesAction>,
        tab_hosts_only: bool,
        timeout: Duration,
    ) -> Result<DesktopPanelResponse, PanelPortError> {
        let (rx, _guard) = {
            let mut state = self.inner.lock().unwrap();
            state.subscribers.retain(|s| !s.tx.is_closed());
            if state.subscribers.is_empty()
                || (files_action.is_none()
                    && state
                        .subscribers
                        .iter()
                        .all(|s| s.files_only || (tab_hosts_only && !s.hosts_agent_tabs)))
            {
                return Err(PanelPortError {
                    reason: "no_desktop",
                    message: "No Conn desktop app is connected to this server, so nothing can show the panel. Ask the user to open Conn on their Mac.".into(),
                });
            }
            request.request_id = conn_support::uuid_v4();
            let targets: Vec<_> = state
                .subscribers
                .iter()
                .filter(|s| {
                    if files_action.is_some() {
                        s.files_thread.as_deref() == Some(&request.thread_id)
                    } else {
                        !s.files_only && (!tab_hosts_only || s.hosts_agent_tabs)
                    }
                })
                .collect();
            if files_action.is_some() && targets.len() != 1 {
                return Err(PanelPortError {
                    reason: "rejected",
                    message: "Open this thread in Conn GPUI to use Files.".into(),
                });
            }
            let connection = files_action
                .as_ref()
                .and_then(|_| targets.first().map(|s| s.connection));
            let envelope = DesktopPanelRequest {
                panel: request.clone(),
                files_action,
            };
            let mut remaining = 0;
            for subscriber in targets {
                if subscriber.tx.try_send(envelope.clone()).is_ok() {
                    remaining += 1;
                }
            }
            if remaining == 0 {
                return Err(PanelPortError {
                    reason: "rejected",
                    message: "Conn could not receive the panel request.".into(),
                });
            }
            let (tx, rx) = oneshot::channel();
            state.pending.insert(
                request.request_id.clone(),
                PendingPanel {
                    remaining,
                    connection,
                    answer: tx,
                },
            );
            (
                rx,
                PendingGuard {
                    broker: self.clone(),
                    id: request.request_id.clone(),
                },
            )
        };
        let panel_val = to_json(&request.panel);
        let panel = panel_val.as_str().unwrap_or("requested");
        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(mut response)) if response.panel.ok => {
                response
                    .panel
                    .device_name
                    .get_or_insert_with(|| "Conn desktop".into());
                Ok(response)
            }
            Ok(Ok(response)) => Err(PanelPortError {
                reason: "rejected",
                message: response
                    .panel
                    .error
                    .unwrap_or_else(|| format!("Conn could not show the {panel} panel.")),
            }),
            Ok(Err(_)) => Err(PanelPortError {
                reason: "rejected",
                message: format!("Conn could not show the {panel} panel."),
            }),
            Err(_) => Err(PanelPortError {
                reason: "timeout",
                message: format!(
                    "No Conn desktop showed the {panel} panel within {} s.",
                    timeout.as_secs()
                ),
            }),
        }
    }
}

impl PanelsPort for FakePanelsPort {
    fn has_desktop(&self) -> bool {
        self.inner
            .lock()
            .unwrap()
            .subscribers
            .iter()
            .any(|s| !s.files_only && !s.tx.is_closed())
    }

    fn has_tab_host(&self) -> bool {
        self.inner
            .lock()
            .unwrap()
            .subscribers
            .iter()
            .any(|s| !s.files_only && s.hosts_agent_tabs && !s.tx.is_closed())
    }

    fn show(
        &self,
        request: AgentPanelRequest,
        timeout: Duration,
    ) -> BoxFuture<'_, Result<AgentPanelResponse, PanelPortError>> {
        Box::pin(async move {
            self.show_inner(request, None, false, timeout)
                .await
                .map(|r| r.panel)
        })
    }

    fn show_to_tab_hosts(
        &self,
        request: AgentPanelRequest,
        timeout: Duration,
    ) -> BoxFuture<'_, Result<AgentPanelResponse, PanelPortError>> {
        Box::pin(async move {
            self.show_inner(request, None, true, timeout)
                .await
                .map(|r| r.panel)
        })
    }

    fn show_action(
        &self,
        request: AgentPanelRequest,
        files_action: Option<FilesAction>,
        timeout: Duration,
    ) -> BoxFuture<'_, Result<DesktopPanelResponse, PanelPortError>> {
        Box::pin(async move { self.show_inner(request, files_action, false, timeout).await })
    }
}

// ---- FakeScheduledTasksPort ---------------------------------------------------------------

#[derive(Clone, Default)]
pub(super) struct FakeScheduledTasksPort {
    tasks: Arc<Mutex<Vec<ScheduledTask>>>,
}

impl ScheduledTasksPort for FakeScheduledTasksPort {
    fn list(&self) -> BoxFuture<'_, ScheduledTaskListResult> {
        Box::pin(async move {
            let tasks = self
                .tasks
                .lock()
                .unwrap()
                .iter()
                .cloned()
                .map(Some)
                .collect();
            ScheduledTaskListResult {
                tasks,
                time_zone: Some("UTC".into()),
            }
        })
    }

    fn find(&self, id: &str) -> BoxFuture<'_, Option<ScheduledTask>> {
        let id = id.to_owned();
        Box::pin(async move {
            self.tasks
                .lock()
                .unwrap()
                .iter()
                .find(|t| t.id == id)
                .cloned()
        })
    }

    fn upsert(
        &self,
        input: Value,
    ) -> BoxFuture<'_, Result<ScheduledTask, ScheduledTaskUpsertError>> {
        Box::pin(async move {
            let title = input["title"]
                .as_str()
                .unwrap_or_default()
                .trim()
                .to_owned();
            let prompt = input["prompt"]
                .as_str()
                .unwrap_or_default()
                .trim()
                .to_owned();
            if title.is_empty() || prompt.is_empty() {
                return Err(ScheduledTaskUpsertError::Invalid(
                    "Expected a non-blank string for title and prompt".into(),
                ));
            }
            let schedule: ScheduledTaskSchedule = from_json(input["schedule"].clone())
                .map_err(|e| ScheduledTaskUpsertError::Invalid(format!("Invalid schedule: {e}")))?;
            let id = match (
                input.get("id").and_then(Value::as_str),
                input.get("commandId").and_then(Value::as_str),
            ) {
                (Some(id), _) => id.to_owned(),
                (None, Some(cmd)) => format!("scheduled-task:{cmd}"),
                (None, None) => format!("scheduled-task:{}", conn_support::uuid_v4()),
            };
            let enabled = input["enabled"].as_bool().unwrap_or(true);
            let mut tasks = self.tasks.lock().unwrap();
            let existing = tasks.iter().find(|t| t.id == id).cloned();
            if input.get("requireExisting").and_then(Value::as_bool) == Some(true)
                && existing.is_none()
            {
                return Err(ScheduledTaskUpsertError::Task(
                    "Schedule task not found.".into(),
                ));
            }
            let thread_mode: ScheduledTaskThreadMode = input
                .get("threadMode")
                .filter(|v| !v.is_null())
                .and_then(|v| from_json(v.clone()).ok())
                .unwrap_or_else(|| {
                    existing
                        .as_ref()
                        .and_then(|e| e.thread_mode)
                        .unwrap_or_else(|| {
                            if input.get("threadId").and_then(Value::as_str).is_some() {
                                ScheduledTaskThreadMode::Continue
                            } else {
                                ScheduledTaskThreadMode::NewThread
                            }
                        })
                });
            let thread_id = if thread_mode == ScheduledTaskThreadMode::NewThread {
                None
            } else {
                input
                    .get("threadId")
                    .and_then(Value::as_str)
                    .map(str::to_owned)
                    .or_else(|| existing.as_ref().and_then(|e| e.thread_id.clone()))
            };
            let workspace_strategy: OrchestrationV2ThreadLaunchWorkspaceStrategy =
                from_json(input["workspaceStrategy"].clone()).map_err(|e| {
                    ScheduledTaskUpsertError::Internal(format!("bad workspaceStrategy: {e}"))
                })?;
            let model_selection: ModelSelection = from_json(input["modelSelection"].clone())
                .map_err(|e| {
                    ScheduledTaskUpsertError::Internal(format!("bad modelSelection: {e}"))
                })?;
            let runtime_mode: RuntimeMode = from_json(input["runtimeMode"].clone())
                .map_err(|e| ScheduledTaskUpsertError::Internal(format!("bad runtimeMode: {e}")))?;
            let interaction_mode: ProviderInteractionMode =
                from_json(input["interactionMode"].clone()).map_err(|e| {
                    ScheduledTaskUpsertError::Internal(format!("bad interactionMode: {e}"))
                })?;
            let created_by: OrchestrationV2Actor = input
                .get("createdBy")
                .filter(|v| !v.is_null())
                .and_then(|v| from_json(v.clone()).ok())
                .or_else(|| existing.as_ref().map(|e| e.created_by))
                .unwrap_or(OrchestrationV2Actor::User);
            let creation_source: OrchestrationV2CreationSource = input
                .get("creationSource")
                .filter(|v| !v.is_null())
                .and_then(|v| from_json(v.clone()).ok())
                .unwrap_or(OrchestrationV2CreationSource::Web);
            let next_run_at = (enabled && !matches!(schedule, ScheduledTaskSchedule::Webhook(_)))
                .then(|| "2026-07-01T10:00:00.000Z".to_owned());
            let task = ScheduledTask {
                id: id.clone(),
                title,
                prompt,
                enabled,
                schedule,
                project_id: input["projectId"].as_str().unwrap_or_default().to_owned(),
                thread_id,
                thread_mode: Some(thread_mode),
                workspace_strategy,
                model_selection,
                runtime_mode,
                interaction_mode,
                created_by,
                creation_source,
                created_at: existing.as_ref().map_or_else(
                    || "2026-07-01T09:00:00.000Z".into(),
                    |e| e.created_at.clone(),
                ),
                updated_at: "2026-07-01T09:00:00.000Z".into(),
                next_run_at,
                last_run_at: existing.as_ref().and_then(|e| e.last_run_at.clone()),
                last_run_status: existing
                    .as_ref()
                    .map_or(ScheduledTaskRunStatus::Never, |e| e.last_run_status),
                last_run_error: existing.as_ref().and_then(|e| e.last_run_error.clone()),
                run_count: existing.as_ref().map_or(0, |e| e.run_count),
                webhook: None,
                blocked_by_policy: None,
            };
            match tasks.iter_mut().find(|t| t.id == id) {
                Some(slot) => *slot = task.clone(),
                None => tasks.push(task.clone()),
            }
            Ok(task)
        })
    }

    fn delete(&self, id: &str) -> BoxFuture<'_, Result<String, String>> {
        let id = id.to_owned();
        Box::pin(async move {
            self.tasks.lock().unwrap().retain(|t| t.id != id);
            Ok(id)
        })
    }

    fn run_now(&self, id: &str) -> BoxFuture<'_, Result<ScheduledTaskRunOutcome, String>> {
        let id = id.to_owned();
        Box::pin(async move {
            let mut tasks = self.tasks.lock().unwrap();
            let Some(task) = tasks.iter_mut().find(|t| t.id == id) else {
                return Err("Schedule task not found.".into());
            };
            task.run_count += 1;
            task.last_run_status = ScheduledTaskRunStatus::Succeeded;
            task.last_run_at = Some("2026-07-01T09:05:00.000Z".into());
            let thread_id = task.thread_id.clone();
            Ok(ScheduledTaskRunOutcome {
                task: task.clone(),
                thread_id,
            })
        })
    }
}

// ---- FakeAnnotationsPort ------------------------------------------------------------------

#[derive(Clone)]
struct FakeAnnotation {
    project_id: String,
    id: String,
    number: i64,
    status: String,
    comment: String,
    summary: Option<String>,
    question: bool,
    screenshot_path: Option<PathBuf>,
}

impl FakeAnnotation {
    fn to_json(&self) -> Value {
        let mut obj = json!({
            "id": self.id,
            "projectId": self.project_id,
            "number": self.number,
            "revision": 1,
            "status": self.status,
            "comment": self.comment,
            "question": self.question,
            "hasScreenshot": self.screenshot_path.is_some(),
            "createdAt": "2026-07-01T09:00:00.000Z",
        });
        if let Some(summary) = &self.summary {
            obj["summary"] = json!(summary);
        }
        obj
    }
}

#[derive(Clone)]
pub(super) struct FakeAnnotationsPort {
    dir: PathBuf,
    items: Arc<Mutex<Vec<FakeAnnotation>>>,
}

impl FakeAnnotationsPort {
    pub(super) fn new(dir: &Path) -> Self {
        Self {
            dir: dir.to_path_buf(),
            items: Arc::new(Mutex::new(Vec::new())),
        }
    }

    pub(super) async fn create(
        &self,
        project_id: &str,
        capture: AnnotationCapture,
    ) -> Result<Value, String> {
        let mut items = self.items.lock().unwrap();
        let number = i64::try_from(
            items
                .iter()
                .filter(|item| item.project_id == project_id)
                .count()
                + 1,
        )
        .unwrap_or(1);
        let screenshot_path = if capture.screenshot.is_some() {
            let shots_dir = self.dir.join("screenshots");
            std::fs::create_dir_all(&shots_dir).map_err(|e| e.to_string())?;
            let path = shots_dir.join(format!("{}.jpg", capture.id));
            std::fs::write(&path, b"jpeg").map_err(|e| e.to_string())?;
            Some(path)
        } else {
            None
        };
        let entry = FakeAnnotation {
            project_id: project_id.to_owned(),
            id: capture.id,
            number,
            status: "todo".into(),
            comment: capture.comment,
            summary: None,
            question: false,
            screenshot_path,
        };
        let out = entry.to_json();
        items.push(entry);
        Ok(out)
    }
}

impl AnnotationsPort for FakeAnnotationsPort {
    fn list(&self, project_id: &str) -> BoxFuture<'_, Result<Value, String>> {
        let project_id = project_id.to_owned();
        Box::pin(async move {
            let items: Vec<Value> = self
                .items
                .lock()
                .unwrap()
                .iter()
                .filter(|item| item.project_id == project_id)
                .map(FakeAnnotation::to_json)
                .collect();
            Ok(json!({ "annotations": items }))
        })
    }

    fn claim(
        &self,
        project_id: &str,
        id: Option<String>,
    ) -> BoxFuture<'_, Result<Option<Value>, String>> {
        let project_id = project_id.to_owned();
        Box::pin(async move {
            let mut items = self.items.lock().unwrap();
            let found = match id {
                Some(id) => items
                    .iter_mut()
                    .find(|item| item.project_id == project_id && item.id == id),
                None => items.iter_mut().find(|item| {
                    item.project_id == project_id && item.status == "todo" && !item.question
                }),
            };
            let Some(entry) = found else {
                return Ok(None);
            };
            entry.status = "in_progress".into();
            entry.question = false;
            Ok(Some(entry.to_json()))
        })
    }

    fn screenshot_path(
        &self,
        project_id: &str,
        id: String,
    ) -> BoxFuture<'_, Result<Option<PathBuf>, String>> {
        let project_id = project_id.to_owned();
        Box::pin(async move {
            Ok(self
                .items
                .lock()
                .unwrap()
                .iter()
                .find(|item| item.project_id == project_id && item.id == id)
                .and_then(|item| item.screenshot_path.clone()))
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
            let mut items = self.items.lock().unwrap();
            let Some(entry) = items
                .iter_mut()
                .find(|item| item.project_id == project_id && item.id == id)
            else {
                return Err(format!("Annotation {id} not found."));
            };
            if entry.status != "in_progress" {
                return Err(format!(
                    "Annotation {id} is {}; it must be in_progress. Read the list again.",
                    entry.status
                ));
            }
            entry.status = "done".into();
            entry.summary = summary;
            Ok(entry.to_json())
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
            let mut items = self.items.lock().unwrap();
            let Some(entry) = items
                .iter_mut()
                .find(|item| item.project_id == project_id && item.id == id)
            else {
                return Err(format!("Annotation {id} not found."));
            };
            entry.status = "todo".into();
            entry.summary = summary;
            entry.question = question;
            Ok(entry.to_json())
        })
    }
}

// ---- FakeSecretsPort ----------------------------------------------------------------------

#[derive(Debug)]
pub(super) struct FakeSecretError(pub(super) &'static str);

struct StoredSecret {
    reference: String,
    value: String,
    delivery: String,
}

#[derive(Default)]
struct SecretsState {
    by_item: HashMap<String, StoredSecret>,
    files: HashMap<String, PathBuf>,
}

#[derive(Clone)]
pub(super) struct FakeSecretsPort {
    dir: PathBuf,
    engine: Arc<dyn Engine>,
    state: Arc<Mutex<SecretsState>>,
}

impl FakeSecretsPort {
    pub(super) fn new(dir: &Path, engine: Arc<dyn Engine>) -> Self {
        Self {
            dir: dir.to_path_buf(),
            engine,
            state: Arc::new(Mutex::new(SecretsState::default())),
        }
    }

    pub(super) async fn answer(
        &self,
        input: SecretRequestAnswerInput,
    ) -> Result<(), FakeSecretError> {
        let projection = self
            .engine
            .get_thread_projection(input.thread_id.as_str().into())
            .await
            .map_err(|_| FakeSecretError("load_failed"))?;
        let item = projection
            .get("turnItems")
            .and_then(Value::as_array)
            .and_then(|items| {
                items
                    .iter()
                    .find(|i| i.get("id").and_then(Value::as_str) == Some(&input.turn_item_id))
            })
            .ok_or(FakeSecretError("not_found"))?;
        if item.get("secretStatus").and_then(Value::as_str) != Some("pending") {
            return Err(FakeSecretError("already_answered"));
        }
        let delivery = item
            .get("delivery")
            .and_then(Value::as_str)
            .unwrap_or("secretRef")
            .to_owned();
        let saved = match input.answer {
            SecretRequestAnswerInputAnswer::Save(save) => {
                let key = format!("{}\0{}", input.thread_id, input.turn_item_id);
                let reference = format!("secret-ref:{}", conn_support::uuid_v4().replace('-', ""));
                self.state.lock().unwrap().by_item.insert(
                    key,
                    StoredSecret {
                        reference,
                        value: save.secret,
                        delivery,
                    },
                );
                true
            }
            SecretRequestAnswerInputAnswer::Decline(_) => false,
            SecretRequestAnswerInputAnswer::Reference(_) => {
                return Err(FakeSecretError("reference_unreadable"));
            }
        };
        let status = if saved { "saved" } else { "declined" };
        let mut command = item.clone();
        if let Some(fields) = command.as_object_mut() {
            fields.insert(
                "commandId".into(),
                json!(format!("secret-request:{}:{status}", input.turn_item_id)),
            );
            fields.insert("turnItemId".into(), json!(input.turn_item_id));
            fields.insert("secretStatus".into(), json!(status));
        }
        self.engine
            .record_secret_request(command)
            .await
            .map_err(|_| FakeSecretError("record_failed"))?;
        Ok(())
    }

    pub(super) async fn saved_ref(
        &self,
        thread: &str,
        item: &str,
    ) -> Result<Option<String>, FakeSecretError> {
        let key = format!("{thread}\0{item}");
        Ok(self
            .state
            .lock()
            .unwrap()
            .by_item
            .get(&key)
            .map(|s| s.reference.clone()))
    }

    pub(super) async fn save_to_file(
        &self,
        thread: &str,
        item: &str,
    ) -> Result<String, FakeSecretError> {
        let key = format!("{thread}\0{item}");
        let mut state = self.state.lock().unwrap();
        if let Some(path) = state.files.get(&key) {
            return Ok(path.to_string_lossy().into_owned());
        }
        let Some(stored) = state.by_item.get(&key) else {
            return Err(FakeSecretError("ref_unavailable"));
        };
        if stored.delivery != "file" {
            return Err(FakeSecretError("not_a_file_request"));
        }
        let stored = state.by_item.remove(&key).unwrap();
        let path = self.write_secret_file(&stored.reference, &stored.value)?;
        state.files.insert(key, path.clone());
        Ok(path.to_string_lossy().into_owned())
    }

    fn write_secret_file(&self, name: &str, value: &str) -> Result<PathBuf, FakeSecretError> {
        let files_dir = self.dir.join("secrets/files");
        std::fs::create_dir_all(&files_dir).map_err(|_| FakeSecretError("store_failed"))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            let _ = std::fs::set_permissions(&files_dir, std::fs::Permissions::from_mode(0o700));
        }
        let file_name = name.strip_prefix("secret-ref:").unwrap_or(name);
        let path = files_dir.join(file_name);
        conn_support::fs::write_private(&path, value.as_bytes())
            .map_err(|_| FakeSecretError("store_failed"))?;
        Ok(path)
    }
}

impl SecretsPort for FakeSecretsPort {
    fn reserve(&self) -> Result<SecretPermit, String> {
        Ok(SecretPermit::new(()))
    }

    fn save_pasted(
        &self,
        thread: &str,
        namespace: &str,
        key: &str,
        value: String,
    ) -> BoxFuture<'_, Result<String, String>> {
        let cache_key = format!("pasted\0{thread}\0{namespace}\0{key}");
        Box::pin(async move {
            let mut state = self.state.lock().unwrap();
            if let Some(path) = state.files.get(&cache_key) {
                return Ok(path.to_string_lossy().into_owned());
            }
            let file_name = conn_support::uuid_v4().replace('-', "");
            let path = self
                .write_secret_file(&file_name, &value)
                .map_err(|e| e.0.to_owned())?;
            state.files.insert(cache_key, path.clone());
            Ok(path.to_string_lossy().into_owned())
        })
    }

    fn saved_ref(&self, thread: &str, item: &str) -> BoxFuture<'_, Result<Option<String>, String>> {
        let (thread, item) = (thread.to_owned(), item.to_owned());
        Box::pin(async move {
            FakeSecretsPort::saved_ref(self, &thread, &item)
                .await
                .map_err(|e| e.0.to_owned())
        })
    }

    fn save_to_file(&self, thread: &str, item: &str) -> BoxFuture<'_, Result<String, String>> {
        let (thread, item) = (thread.to_owned(), item.to_owned());
        Box::pin(async move {
            FakeSecretsPort::save_to_file(self, &thread, &item)
                .await
                .map_err(|e| e.0.to_owned())
        })
    }
}

// ---- FakeTestLoginsPort -------------------------------------------------------------------

#[derive(Clone)]
struct FakeLogin {
    id: String,
    label: String,
    url: String,
    username: String,
    password: String,
    otp_secret: Option<String>,
    created_at: String,
    created_by: TestLoginSummaryCreatedBy,
}

#[derive(Clone, Default)]
pub(super) struct FakeTestLoginsPort {
    logins: Arc<Mutex<Vec<FakeLogin>>>,
    fail_store: Arc<AtomicBool>,
}

impl FakeTestLoginsPort {
    pub(super) fn set_fail_store(&self, fail: bool) {
        self.fail_store.store(fail, Ordering::Release);
    }
}

impl TestLoginsPort for FakeTestLoginsPort {
    fn list(&self) -> BoxFuture<'_, Result<TestLoginList, String>> {
        Box::pin(async move {
            if self.fail_store.load(Ordering::Acquire) {
                return Err("Conn could not read or save its test logins.".into());
            }
            let items = self
                .logins
                .lock()
                .unwrap()
                .iter()
                .map(|l| TestLoginSummary {
                    id: l.id.clone(),
                    label: l.label.clone(),
                    url: l.url.clone(),
                    username: l.username.clone(),
                    has_otp: l.otp_secret.is_some(),
                    created_at: l.created_at.clone(),
                    created_by: l.created_by,
                })
                .collect();
            Ok(TestLoginList { items })
        })
    }

    fn save(
        &self,
        input: SaveTestLoginInput,
        created_by: TestLoginSummaryCreatedBy,
    ) -> BoxFuture<'_, Result<TestLoginSummary, String>> {
        Box::pin(async move {
            if self.fail_store.load(Ordering::Acquire) {
                return Err("Conn could not read or save its test logins.".into());
            }
            let otp_secret = input
                .otp_secret
                .map(|s| conn_support::text::js_trim(&s).to_owned())
                .filter(|s| !s.is_empty());
            let entry = FakeLogin {
                id: conn_support::uuid_v4(),
                label: conn_support::text::js_trim(&input.label.unwrap_or_default()).to_owned(),
                url: conn_support::text::js_trim(&input.url).to_owned(),
                username: input.username,
                password: input.password,
                otp_secret,
                created_at: "2026-07-01T09:00:00.000Z".into(),
                created_by,
            };
            let summary = TestLoginSummary {
                id: entry.id.clone(),
                label: entry.label.clone(),
                url: entry.url.clone(),
                username: entry.username.clone(),
                has_otp: entry.otp_secret.is_some(),
                created_at: entry.created_at.clone(),
                created_by: entry.created_by,
            };
            self.logins.lock().unwrap().push(entry);
            Ok(summary)
        })
    }

    fn reveal(&self, id: &str) -> BoxFuture<'_, Result<TestLoginSecrets, String>> {
        let id = id.to_owned();
        Box::pin(async move {
            if self.fail_store.load(Ordering::Acquire) {
                return Err("Conn could not read or save its test logins.".into());
            }
            self.logins
                .lock()
                .unwrap()
                .iter()
                .find(|l| l.id == id)
                .map(|l| TestLoginSecrets {
                    password: l.password.clone(),
                    otp_secret: l.otp_secret.clone(),
                })
                .ok_or_else(|| "No test login with this id.".into())
        })
    }

    fn totp_code(&self, otp_secret: &str, _now_ms: u64) -> Option<String> {
        (!otp_secret.trim().is_empty()).then(|| "123456".to_owned())
    }
}
