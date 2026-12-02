//! Scheduled tasks: the store, the schedule rules, the timer, and runs that start turns
//! through the engine. Behaviour follows `apps/server/src/scheduledTasks/ScheduledTaskService.ts`.
//!
//! State lives in `<state-dir>/app.sqlite` (`scheduled_tasks`, `scheduled_task_webhook_deliveries`,
//! `scheduled_task_webhook_replay_keys`) with `webhook_secret` encrypted at rest using `APP_KEY`,
//! mirrored in memory as the list of tasks (at most [`MAX_TASKS`]). One task (the timer)
//! sleeps until the earliest next run, or until a change; it never polls.

use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    sync::{Arc, Mutex as StdMutex},
    time::Duration,
};

use conn_contract::{
    ModelSelection, OrchestrationV2Actor, OrchestrationV2CreationSource,
    OrchestrationV2ThreadLaunchWorkspaceStrategy, ProviderInteractionMode, RuntimeMode,
    ScheduledTask, ScheduledTaskListResult, ScheduledTaskRunStatus, ScheduledTaskSchedule,
    ScheduledTaskThreadMode, from_json, to_json,
};
use conn_engine::BoxFuture;
use conn_mcp::{ScheduledTaskRunOutcome, ScheduledTaskUpsertError, ScheduledTasksPort};
use jiff::tz::TimeZone;
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::sync::{Mutex, Notify, mpsc, watch};

use crate::{
    laravel_app::AppHandle,
    services::{clock::Clock, secrets::SecretRequests},
};

mod engine;
pub mod schedule;
pub mod webhook;

pub use engine::EngineRunner;

/// `resolveScheduledTaskBaseRef`: the primary remote's default branch (or `main`, `master`)
/// when that remote ref exists, else a local `main` or `master`, else `main`. A run's worktree
/// starts there, so each run sees the newest default branch.
pub async fn base_ref(project_root: &Path) -> String {
    use conn_vcs::repo::{primary_remote, ref_exists, remote_default_branch};
    const CONVENTIONAL: [&str; 2] = ["main", "master"];
    if let Ok(Some(remote)) = primary_remote(project_root).await {
        let default = remote_default_branch(project_root, &remote)
            .await
            .ok()
            .flatten();
        for branch in default.iter().map(String::as_str).chain(CONVENTIONAL) {
            let full = format!("refs/remotes/{remote}/{branch}");
            if ref_exists(project_root, &full).await.unwrap_or(false) {
                return format!("{remote}/{branch}");
            }
        }
    }
    for branch in CONVENTIONAL {
        if ref_exists(project_root, &format!("refs/heads/{branch}"))
            .await
            .unwrap_or(false)
        {
            return branch.to_owned();
        }
    }
    "main".to_owned()
}
use schedule::{format_iso, is_missed_fixed_time_run, is_same_schedule, next_run_at, parse_iso};

/// The most tasks one server keeps. The T3 server has no limit; a bound keeps the list, the
/// table and every subscriber's copy small.
pub const MAX_TASKS: usize = 500;
/// The longest the timer sleeps before it reads the wall clock again, so a clock change or a
/// host that slept is seen within this time (the T3 server's due hint ages out after the same).
const MAX_SLEEP: Duration = Duration::from_secs(10 * 60);
/// The shortest wait after a timer pass that left a due task where it was (its row could not
/// be saved, for example on a full disk): the T3 server's poll interval (`Scheduler.ts`).
const STALLED_RETRY: Duration = Duration::from_secs(5);
/// `RUN_OUTCOME_WAIT_MS`: how long a run's outcome is followed after its message went out.
pub const RUN_OUTCOME_WAIT: Duration = Duration::from_secs(24 * 60 * 60);
/// Legacy JSON file name (also written by `t3_carry` before `ScheduledTasks::start`).
const FILE_NAME: &str = "scheduled-tasks.json";
/// Legacy #596 marker key in `legacy_imports` preventing re-import after user deletions.
/// Retained for #596 upgrade compatibility; NOT sufficient on its own to unlink the legacy file
/// because #596 wrote it even when entries were skipped.
const LEGACY_IMPORT_SOURCE: &str = "scheduled_tasks";
/// Verified completion marker in `legacy_imports` written only when every entry in
/// `scheduled-tasks.json` decoded and imported cleanly; required before retiring the file.
const LEGACY_IMPORT_SOURCE_V2: &str = "scheduled_tasks_v2";

fn legacy_task_marker(id: &str) -> String {
    format!("{LEGACY_IMPORT_SOURCE}:task:{id}")
}

/// `ScheduledTaskError`, the contract's failure for every scheduled task method.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{message}")]
pub struct TaskError {
    pub message: String,
    pub task_id: Option<String>,
}

impl TaskError {
    fn new(message: impl Into<String>, task_id: Option<&str>) -> Self {
        Self {
            message: message.into(),
            task_id: task_id.map(str::to_owned),
        }
    }

    /// The contract's tagged error.
    pub fn to_contract(&self) -> Value {
        let mut error = json!({"_tag": "ScheduledTaskError", "message": self.message});
        if let Some(id) = &self.task_id {
            error["taskId"] = json!(id);
        }
        error
    }
}

/// An upsert's schedule after decoding: a timed one, or a webhook whose secret is not read yet.
enum Requested {
    Schedule(ScheduledTaskSchedule),
    Webhook(conn_contract::ScheduledTaskUpsertScheduleWebhook),
}

/// How a call fails: a typed task error, or input the contract's schema refuses (a defect
/// over RPC, as Effect answers a payload that does not decode).
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum Failure {
    #[error(transparent)]
    Task(#[from] TaskError),
    #[error("{0}")]
    Invalid(String),
}

/// `ScheduledTaskUpsertInput`, with the schedule kept as JSON until it is checked: a webhook
/// schedule may carry a signing secret, and this type never holds one.
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpsertInput {
    #[serde(default)]
    pub id: Option<String>,
    #[serde(default)]
    pub require_existing: Option<bool>,
    #[serde(default)]
    pub command_id: Option<String>,
    pub title: String,
    pub prompt: String,
    pub enabled: bool,
    pub schedule: Value,
    pub project_id: String,
    /// Absent and `null` both keep the stored binding (`input.threadId ?? existing.threadId`).
    #[serde(default)]
    pub thread_id: Option<String>,
    #[serde(default)]
    pub thread_mode: Option<ScheduledTaskThreadMode>,
    pub workspace_strategy: OrchestrationV2ThreadLaunchWorkspaceStrategy,
    pub model_selection: ModelSelection,
    pub runtime_mode: RuntimeMode,
    pub interaction_mode: ProviderInteractionMode,
    #[serde(default)]
    pub created_by: Option<OrchestrationV2Actor>,
    #[serde(default)]
    pub creation_source: Option<OrchestrationV2CreationSource>,
}

impl std::fmt::Debug for UpsertInput {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // The schedule is left out: a webhook schedule can carry a signing secret.
        f.debug_struct("UpsertInput")
            .field("id", &self.id)
            .field("title", &self.title)
            .field("project_id", &self.project_id)
            .finish_non_exhaustive()
    }
}

/// A thread's row as runs need it (`getThreadShell`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ThreadShell {
    pub project_id: String,
    pub deleted: bool,
    pub archived: bool,
}

/// A new thread for a run (`ThreadLaunchService.launch`).
#[derive(Debug, Clone)]
pub struct LaunchRequest {
    pub command_id: String,
    pub project_id: String,
    pub title: String,
    pub model_selection: Value,
    pub runtime_mode: Value,
    pub interaction_mode: Value,
    pub workspace_strategy: Value,
    pub message_id: String,
    pub scheduled_task_id: String,
    pub text: String,
    pub created_by: Value,
    pub creation_source: Value,
}

/// A run in the bound thread (`ThreadManagementService.sendToThread`, mode `queue`).
#[derive(Debug, Clone)]
pub struct SendRequest {
    pub project_id: String,
    pub command_id: String,
    pub thread_id: String,
    pub message_id: String,
    pub scheduled_task_id: String,
    pub text: String,
    pub created_by: Value,
    pub creation_source: Value,
    /// A `fresh_session` task: the run starts a new provider conversation (`freshContext`).
    pub fresh_context: bool,
}

/// Why a send failed.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum SendError {
    /// `ThreadManagementThreadNotFoundError`: no such thread in that project.
    #[error("Thread {thread_id} was not found in project {project_id}.")]
    ThreadNotFound {
        project_id: String,
        thread_id: String,
    },
    #[error("{0}")]
    Other(String),
}

/// What a run needs from the engine. [`EngineRunner`] serves it; tests script it.
pub trait TaskRunner: Send + Sync + std::fmt::Debug {
    /// Starts a thread with the run's message; returns its id.
    fn launch(&self, request: LaunchRequest) -> BoxFuture<'_, Result<String, String>>;
    fn send(&self, request: SendRequest) -> BoxFuture<'_, Result<(), SendError>>;
    fn thread_shell(&self, thread_id: String)
    -> BoxFuture<'_, Result<Option<ThreadShell>, String>>;
    /// Whether a queued run in the thread holds a message of this task.
    fn has_queued_occurrence(
        &self,
        task_id: String,
        thread_id: String,
    ) -> BoxFuture<'_, Result<bool, String>>;
    /// Waits for the run of `message_id` to end, at most [`RUN_OUTCOME_WAIT`]
    /// (`recordRunOutcome`).
    fn run_outcome(&self, thread_id: String, message_id: String) -> BoxFuture<'_, RunEnd>;
    /// `isScratchProject || isNonGitProject`: the project's folder is positively no Git
    /// repository. An unknown project, or a repository Git cannot read, is `false`.
    fn is_non_git_project(&self, project_id: String) -> BoxFuture<'_, bool>;
}

/// How the run of a dispatched message ended, as `recordRunOutcome` reads it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RunEnd {
    /// The run completed.
    Completed,
    /// The run ended without success and still holds the message: the error to record.
    Failed(String),
    /// No outcome to record: the wait ran out, the run is gone, or a steer took the message.
    Unknown,
}

/// What runs a task: the timer, a person, or an agent.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Trigger {
    Scheduled,
    Manual,
    Webhook,
}

/// A run a webhook delivery starts: its id names the run, and its prompt replaces the task's.
struct WebhookRun {
    delivery_id: String,
    prompt: String,
}

impl Trigger {
    fn as_str(self) -> &'static str {
        match self {
            Self::Scheduled => "scheduled",
            Self::Manual => "manual",
            Self::Webhook => "webhook",
        }
    }
}

/// The result of a run: the task as stored after it, and the thread it went to.
#[derive(Debug, Clone)]
pub struct RunOutcome {
    pub task: ScheduledTask,
    pub thread_id: Option<String>,
}

/// The settings a service starts with.
#[derive(Debug)]
pub struct Config {
    pub app: AppHandle,
    pub state_dir: PathBuf,
    pub clock: Arc<dyn Clock>,
    pub zone: TimeZone,
    pub runner: Arc<dyn TaskRunner>,
    pub secret_requests: Option<SecretRequests>,
    /// `false` leaves the timer parked: only `runNow` runs tasks. Tests use it as the T3
    /// server's tests park their scheduler.
    pub start_timer: bool,
}

/// The scheduled task service. Clones share one store and one timer.
#[derive(Clone, Debug)]
pub struct ScheduledTasks {
    inner: Arc<Inner>,
}

struct Inner {
    app: AppHandle,
    clock: Arc<dyn Clock>,
    zone: TimeZone,
    runner: Arc<dyn TaskRunner>,
    secret_requests: Option<SecretRequests>,
    /// The store: every task, in no order. Held across DB writes so writes land in order.
    tasks: Mutex<Vec<ScheduledTask>>,
    /// Tasks with a run between its start and its record (`activeRuns`).
    active: StdMutex<HashSet<String>>,
    /// One outcome follower per task, the newest run's.
    followers: StdMutex<HashMap<String, tokio::task::JoinHandle<()>>>,
    /// Retains shutdown for both the timer and outcome followers, including late subscribers.
    stopped: watch::Sender<bool>,
    /// Handle to the background timer task, if started.
    timer_handle: Mutex<Option<tokio::task::JoinHandle<()>>>,
    /// Bumped on every change; subscribers list again.
    changes: watch::Sender<u64>,
    /// Wakes the timer to plan again.
    wake: Notify,
    #[cfg(test)]
    timer_pass: watch::Sender<u64>,
    /// Holds the next store write until the test lets it go.
    #[cfg(test)]
    write_gate: StdMutex<Option<tests::WriteGate>>,
    /// Fails store writes in tests (simulating a read-only or full disk).
    #[cfg(test)]
    fail_writes: std::sync::atomic::AtomicBool,
    /// Test-only override for `stop()`'s drain deadline so abort-path tests run quickly.
    #[cfg(test)]
    stop_drain_timeout: StdMutex<Duration>,
    /// Webhook tokens and secrets, rate windows, queue counts and run permits.
    hooks: webhook::State,
}

impl std::fmt::Debug for Inner {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ScheduledTasks")
            .field("db_path", &self.app.db_path())
            .finish_non_exhaustive()
    }
}

/// The stored tasks and the credentials of their webhooks.
type Loaded = (Vec<ScheduledTask>, HashMap<String, webhook::Credentials>);

#[derive(Default)]
struct LegacyJsonLoaded {
    tasks: Vec<ScheduledTask>,
    credentials: HashMap<String, webhook::Credentials>,
    rejected_count: usize,
}

/// Loads a legacy `scheduled-tasks.json` file (including one written by `t3_carry`).
///
/// Rejects malformed top-level JSON, wrong-type `tasks` / `webhooks` fields, and tracks any
/// undecodable task, over-cap task, or malformed webhook credential in `rejected_count` so
/// `import_legacy_json` never marks import complete or deletes a partially-imported source file.
fn load_legacy_json(path: &Path) -> Result<LegacyJsonLoaded, String> {
    let text = match std::fs::read(path) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(LegacyJsonLoaded::default());
        }
        Err(error) => {
            return Err(format!("cannot read {}: {error}", path.display()));
        }
    };
    let mut credentials: HashMap<String, webhook::Credentials> = HashMap::new();
    let mut malformed_webhooks: HashSet<String> = HashSet::new();
    let mut rejected_count = 0usize;
    let rows = match serde_json::from_slice::<Value>(&text) {
        Ok(Value::Object(mut file)) => {
            match file.remove("webhooks") {
                Some(Value::Object(hooks)) => {
                    for (id, value) in hooks {
                        match serde_json::from_value::<webhook::Credentials>(value) {
                            Ok(stored) => {
                                credentials.insert(id, stored);
                            }
                            Err(error) => {
                                eprintln!(
                                    "scheduled tasks: skipped malformed legacy webhook credentials for {id}: {error}"
                                );
                                malformed_webhooks.insert(id);
                                rejected_count += 1;
                            }
                        }
                    }
                }
                None => {}
                Some(_) => {
                    return Err(format!(
                        "scheduled tasks: {} `webhooks` field is not a JSON object; leaving file in place and legacy import incomplete",
                        path.display()
                    ));
                }
            }
            match file.remove("tasks") {
                Some(Value::Array(rows)) => rows,
                None => Vec::new(),
                Some(_) => {
                    return Err(format!(
                        "scheduled tasks: {} `tasks` field is not a JSON array; leaving file in place and legacy import incomplete",
                        path.display()
                    ));
                }
            }
        }
        _ => {
            return Err(format!(
                "scheduled tasks: {} does not parse as a JSON object; leaving file in place and legacy import incomplete",
                path.display()
            ));
        }
    };
    let mut tasks = Vec::with_capacity(rows.len());
    for row in rows {
        match from_json::<ScheduledTask>(row) {
            Ok(task) if malformed_webhooks.contains(&task.id) => {
                eprintln!(
                    "scheduled tasks: deferred task {} until its malformed legacy webhook credentials are repaired",
                    task.id
                );
            }
            Ok(task) => tasks.push(task),
            Err(error) => {
                eprintln!("scheduled tasks: skipped an undecodable task: {error}");
                rejected_count += 1;
            }
        }
    }
    // Only webhook tasks keep credentials, and each shows its endpoint.
    credentials.retain(|id, _| {
        tasks
            .iter()
            .any(|t| &t.id == id && matches!(t.schedule, ScheduledTaskSchedule::Webhook(_)))
    });
    for task in &mut tasks {
        task.webhook = credentials
            .get(&task.id)
            .map(|c| webhook::endpoint(&task.id, c));
    }
    Ok(LegacyJsonLoaded {
        tasks,
        credentials,
        rejected_count,
    })
}

/// Writes `scheduled-tasks.json` in `state_dir` from a T3 server's tasks, once, before the
/// store opens. Each task is T3's `ScheduledTask` as its row decodes (`decodeRow`), with the
/// webhook token and secret of its row; a task that does not decode is skipped, as T3 skips
/// it. Returns how many tasks were written.
pub fn write_t3_import(
    state_dir: &Path,
    rows: Vec<(Value, Option<webhook::Credentials>)>,
) -> Result<usize, String> {
    let mut tasks = Vec::new();
    let mut hooks = serde_json::Map::new();
    for (row, credentials) in rows {
        let task = match from_json::<ScheduledTask>(row) {
            Ok(task) => task,
            Err(error) => {
                eprintln!("scheduled tasks: skipped a T3 task that does not decode: {error}");
                continue;
            }
        };
        if tasks.len() >= MAX_TASKS {
            eprintln!("scheduled tasks: over {MAX_TASKS}; dropped {}", task.id);
            continue;
        }
        if let Some(credentials) = credentials
            && matches!(task.schedule, ScheduledTaskSchedule::Webhook(_))
        {
            hooks.insert(
                task.id.to_string(),
                serde_json::to_value(credentials).map_err(|e| e.to_string())?,
            );
        }
        tasks.push(task);
    }
    let count = tasks.len();
    let body = json!({"version": 1, "tasks": tasks, "webhooks": hooks}).to_string();
    conn_support::fs::write_private(&state_dir.join(FILE_NAME), body.as_bytes())
        .map_err(|e| e.to_string())?;
    Ok(count)
}

fn enum_to_str<T: serde::Serialize>(value: &T) -> String {
    match to_json(value) {
        Value::String(text) => text,
        other => other.to_string(),
    }
}

async fn upsert_task_in_tx(
    tx: &mut laravel::db::AnyTransaction<'_>,
    task: &ScheduledTask,
    credentials: Option<&webhook::Credentials>,
) -> laravel::Result<()> {
    let task_id = task.id.clone();
    let title = task.title.clone();
    let prompt = task.prompt.clone();
    let enabled = task.enabled;
    let schedule_json = to_json(&task.schedule).to_string();
    let project_id = task.project_id.clone();
    let thread_id = task.thread_id.clone();
    let thread_mode = task.thread_mode.as_ref().map(enum_to_str);
    let workspace_strategy_json = to_json(&task.workspace_strategy).to_string();
    let model_selection_json = to_json(&task.model_selection).to_string();
    let runtime_mode = enum_to_str(&task.runtime_mode);
    let interaction_mode = enum_to_str(&task.interaction_mode);
    let created_by = enum_to_str(&task.created_by);
    let creation_source = enum_to_str(&task.creation_source);
    let created_at = task.created_at.clone();
    let updated_at = task.updated_at.clone();
    let next_run_at = task.next_run_at.clone();
    let last_run_at = task.last_run_at.clone();
    let last_run_status = enum_to_str(&task.last_run_status);
    let last_run_error = task.last_run_error.clone();
    let run_count = task.run_count;
    let webhook_token = credentials.map(|c| c.token.clone());
    let webhook_secret = credentials
        .and_then(|c| c.secret.as_deref())
        .map(laravel::crypt::encrypt_string)
        .transpose()?;

    laravel::db::query!(
        tx,
        "INSERT INTO scheduled_tasks (
           task_id, title, prompt, enabled, schedule_json, project_id, thread_id, thread_mode,
           workspace_strategy_json, model_selection_json, runtime_mode, interaction_mode,
           created_by, creation_source, created_at, updated_at, next_run_at, last_run_at,
           last_run_status, last_run_error, run_count, webhook_token, webhook_secret)
         VALUES (
           {task_id}, {title}, {prompt}, {enabled}, {schedule_json}, {project_id}, {thread_id}, {thread_mode},
           {workspace_strategy_json}, {model_selection_json}, {runtime_mode}, {interaction_mode},
           {created_by}, {creation_source}, {created_at}, {updated_at}, {next_run_at}, {last_run_at},
           {last_run_status}, {last_run_error}, {run_count}, {webhook_token}, {webhook_secret})
         ON CONFLICT (task_id) DO UPDATE SET
           title = excluded.title,
           prompt = excluded.prompt,
           enabled = excluded.enabled,
           schedule_json = excluded.schedule_json,
           project_id = excluded.project_id,
           thread_id = excluded.thread_id,
           thread_mode = excluded.thread_mode,
           workspace_strategy_json = excluded.workspace_strategy_json,
           model_selection_json = excluded.model_selection_json,
           runtime_mode = excluded.runtime_mode,
           interaction_mode = excluded.interaction_mode,
           created_by = excluded.created_by,
           creation_source = excluded.creation_source,
           created_at = excluded.created_at,
           updated_at = excluded.updated_at,
           next_run_at = excluded.next_run_at,
           last_run_at = excluded.last_run_at,
           last_run_status = excluded.last_run_status,
           last_run_error = excluded.last_run_error,
           run_count = excluded.run_count,
           webhook_token = excluded.webhook_token,
           webhook_secret = excluded.webhook_secret"
    )
    .insert()
    .await?;
    Ok(())
}

struct RawScheduledTaskRow {
    task_id: String,
    title: String,
    prompt: String,
    enabled: bool,
    schedule_json: String,
    project_id: String,
    thread_id: Option<String>,
    thread_mode: Option<String>,
    workspace_strategy_json: String,
    model_selection_json: String,
    runtime_mode: String,
    interaction_mode: String,
    created_by: String,
    creation_source: String,
    created_at_iso: String,
    updated_at_iso: String,
    next_run_at: Option<String>,
    last_run_at: Option<String>,
    last_run_status: String,
    last_run_error: Option<String>,
    run_count: i64,
    webhook_token: Option<String>,
    webhook_secret: Option<String>,
}

fn decode_record(
    record: RawScheduledTaskRow,
) -> Result<(ScheduledTask, Option<webhook::Credentials>), String> {
    let parse_json = |text: &str, field: &str| -> Result<Value, String> {
        serde_json::from_str(text).map_err(|e| format!("bad {field}: {e}"))
    };
    let schedule: ScheduledTaskSchedule = from_json(parse_json(&record.schedule_json, "schedule")?)
        .map_err(|e| format!("bad schedule: {e}"))?;
    let workspace_strategy: OrchestrationV2ThreadLaunchWorkspaceStrategy = from_json(parse_json(
        &record.workspace_strategy_json,
        "workspaceStrategy",
    )?)
    .map_err(|e| format!("bad workspaceStrategy: {e}"))?;
    let model_selection: ModelSelection =
        from_json(parse_json(&record.model_selection_json, "modelSelection")?)
            .map_err(|e| format!("bad modelSelection: {e}"))?;
    let thread_mode = record
        .thread_mode
        .map(|s| from_json(Value::String(s)).map_err(|e| format!("bad threadMode: {e}")))
        .transpose()?;
    let runtime_mode: RuntimeMode = from_json(Value::String(record.runtime_mode))
        .map_err(|e| format!("bad runtimeMode: {e}"))?;
    let interaction_mode: ProviderInteractionMode =
        from_json(Value::String(record.interaction_mode))
            .map_err(|e| format!("bad interactionMode: {e}"))?;
    let created_by: OrchestrationV2Actor =
        from_json(Value::String(record.created_by)).map_err(|e| format!("bad createdBy: {e}"))?;
    let creation_source: OrchestrationV2CreationSource =
        from_json(Value::String(record.creation_source))
            .map_err(|e| format!("bad creationSource: {e}"))?;
    let last_run_status: ScheduledTaskRunStatus = from_json(Value::String(record.last_run_status))
        .map_err(|e| format!("bad lastRunStatus: {e}"))?;

    let credentials = if matches!(schedule, ScheduledTaskSchedule::Webhook(_)) {
        record.webhook_token.map(|token| webhook::Credentials {
            token,
            secret: record.webhook_secret,
        })
    } else {
        None
    };
    let webhook = credentials
        .as_ref()
        .map(|c| webhook::endpoint(&record.task_id, c));

    let task = ScheduledTask {
        id: record.task_id,
        title: record.title,
        prompt: record.prompt,
        enabled: record.enabled,
        schedule,
        project_id: record.project_id,
        thread_id: record.thread_id,
        thread_mode,
        workspace_strategy,
        model_selection,
        runtime_mode,
        interaction_mode,
        created_by,
        creation_source,
        created_at: record.created_at_iso,
        updated_at: record.updated_at_iso,
        next_run_at: record.next_run_at,
        last_run_at: record.last_run_at,
        last_run_status,
        last_run_error: record.last_run_error,
        run_count: record.run_count,
        webhook,
        blocked_by_policy: None,
    };
    Ok((task, credentials))
}

async fn import_legacy_json(app: &AppHandle, state_dir: &Path, now_ms: i64) -> Result<(), String> {
    let (has_v2, has_v1) = app
        .scope(async || -> laravel::Result<(bool, bool)> {
            let v2 = LEGACY_IMPORT_SOURCE_V2;
            let v1 = LEGACY_IMPORT_SOURCE;
            let has_v2 = !laravel::db::query!(
                "SELECT source FROM legacy_imports WHERE source = {v2} LIMIT 1"
            )
            .select()
            .await?
            .is_empty();
            let has_v1 = !laravel::db::query!(
                "SELECT source FROM legacy_imports WHERE source = {v1} LIMIT 1"
            )
            .select()
            .await?
            .is_empty();
            Ok((has_v2, has_v1))
        })
        .await
        .map_err(|e| format!("{e:#}"))?;
    let legacy_path = state_dir.join(FILE_NAME);
    if has_v2 {
        retire_legacy_json_after_checkpoint(app, legacy_path).await;
        return Ok(());
    }
    if has_v1 {
        // Legacy #596 marker without verified v2 completion: never re-import (so intentional
        // deletions cannot resurrect) and never unlink the source file (so skipped tasks from
        // #596 are never destroyed).
        return Ok(());
    }

    let read_path = legacy_path.clone();
    let legacy = tokio::task::spawn_blocking(move || load_legacy_json(&read_path))
        .await
        .map_err(|e| e.to_string())??;

    let (can_retire, deferred_due_to_capacity) = app
        .scope(async || {
            laravel::db::transaction(async |tx| {
                // Acquire SQLite's RESERVED write lock before any decision-making reads.
                laravel::db::query!(
                    tx,
                    "DELETE FROM legacy_imports WHERE source = '__scheduled_tasks_write_lock__'"
                )
                .delete()
                .await?;
                let v2 = LEGACY_IMPORT_SOURCE_V2;
                let v1 = LEGACY_IMPORT_SOURCE;
                let already_v2 = !laravel::db::query!(
                    tx,
                    "SELECT source FROM legacy_imports WHERE source = {v2} LIMIT 1"
                )
                .select()
                .await?
                .is_empty();
                if already_v2 {
                    return Ok((true, 0usize));
                }
                let already_v1 = !laravel::db::query!(
                    tx,
                    "SELECT source FROM legacy_imports WHERE source = {v1} LIMIT 1"
                )
                .select()
                .await?
                .is_empty();
                if already_v1 {
                    return Ok((false, 0usize));
                }

                let count_rows =
                    laravel::db::query!(tx, "SELECT COUNT(*) AS count FROM scheduled_tasks")
                        .select()
                        .await?;
                let mut current_count = count_rows
                    .first()
                    .and_then(|row| row.try_get::<i64>("count").ok())
                    .and_then(|n| usize::try_from(n).ok())
                    .unwrap_or(usize::MAX);
                let mut deferred_due_to_capacity = 0usize;

                for task in &legacy.tasks {
                    let id = task.id.clone();
                    let task_marker = legacy_task_marker(&id);
                    let exists = !laravel::db::query!(
                        tx,
                        "SELECT 1 FROM scheduled_tasks WHERE task_id = {id} LIMIT 1"
                    )
                    .select()
                    .await?
                    .is_empty();
                    let previously_imported = !laravel::db::query!(
                        tx,
                        "SELECT 1 FROM legacy_imports WHERE source = {task_marker} LIMIT 1"
                    )
                    .select()
                    .await?
                    .is_empty();
                    if exists {
                        if !previously_imported {
                            laravel::db::query!(
                                tx,
                                "INSERT OR IGNORE INTO legacy_imports (source, imported_at_ms) VALUES ({task_marker}, {now_ms})"
                            )
                            .insert()
                            .await?;
                        }
                        continue;
                    }
                    if previously_imported {
                        continue;
                    }
                    if current_count >= MAX_TASKS {
                        eprintln!("scheduled tasks: over {MAX_TASKS}; deferred {}", task.id);
                        deferred_due_to_capacity += 1;
                        continue;
                    }
                    upsert_task_in_tx(tx, task, legacy.credentials.get(&task.id)).await?;
                    laravel::db::query!(
                        tx,
                        "INSERT OR IGNORE INTO legacy_imports (source, imported_at_ms) VALUES ({task_marker}, {now_ms})"
                    )
                    .insert()
                    .await?;
                    current_count += 1;
                }
                let complete = legacy.rejected_count == 0 && deferred_due_to_capacity == 0;
                if complete {
                    laravel::db::query!(
                        tx,
                        "INSERT OR IGNORE INTO legacy_imports (source, imported_at_ms) VALUES ({v1}, {now_ms})"
                    )
                    .insert()
                    .await?;
                    laravel::db::query!(
                        tx,
                        "INSERT OR IGNORE INTO legacy_imports (source, imported_at_ms) VALUES ({v2}, {now_ms})"
                    )
                    .insert()
                    .await?;
                }
                Ok((complete, deferred_due_to_capacity))
            })
            .await
        })
        .await
        .map_err(|e| format!("{e:#}"))?;

    if !can_retire {
        let skipped = legacy.rejected_count + deferred_due_to_capacity;
        if skipped > 0 {
            eprintln!(
                "scheduled tasks: {skipped} legacy entries failed validation or exceeded capacity; leaving {} in place and legacy import incomplete",
                legacy_path.display()
            );
        }
        return Ok(());
    }

    retire_legacy_json_after_checkpoint(app, legacy_path).await;
    Ok(())
}

async fn retire_legacy_json_after_checkpoint(app: &AppHandle, legacy_path: PathBuf) {
    let exists = tokio::task::spawn_blocking({
        let check = legacy_path.clone();
        move || check.try_exists().unwrap_or(false)
    })
    .await
    .unwrap_or(false);
    if !exists {
        return;
    }
    match app.durable_checkpoint().await {
        Ok(true) => {}
        Ok(false) => {
            eprintln!(
                "scheduled tasks: WAL checkpoint busy; retaining {} for retry on next boot",
                legacy_path.display()
            );
            return;
        }
        Err(error) => {
            eprintln!(
                "scheduled tasks: WAL checkpoint failed ({error}); retaining {} for retry on next boot",
                legacy_path.display()
            );
            return;
        }
    }
    let _ = tokio::task::spawn_blocking(move || match std::fs::remove_file(&legacy_path) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => eprintln!(
            "scheduled tasks: could not remove retired {}: {error}",
            legacy_path.display()
        ),
    })
    .await;
}

async fn load_from_db(app: &AppHandle) -> Result<Loaded, String> {
    app.scope(async || -> Result<Loaded, String> {
        let rows = laravel::db::query!(
            "SELECT task_id, title, prompt, enabled, schedule_json, project_id, thread_id,
                    thread_mode, workspace_strategy_json, model_selection_json, runtime_mode,
                    interaction_mode, created_by, creation_source, created_at, updated_at,
                    next_run_at, last_run_at, last_run_status, last_run_error, run_count,
                    webhook_token, webhook_secret
             FROM scheduled_tasks ORDER BY rowid ASC"
        )
        .select()
        .await
        .map_err(|error| format!("scheduled tasks: cannot load from app.sqlite: {error:#}"))?;

        let mut tasks = Vec::with_capacity(rows.len().min(MAX_TASKS));
        let mut credentials = HashMap::new();
        for row in rows {
            let task_id = match row.try_get::<String>("task_id") {
                Ok(id) => id,
                Err(error) => {
                    eprintln!("scheduled tasks: skipped unreadable task row: {error:#}");
                    continue;
                }
            };
            let webhook_secret_cipher = match row.try_get::<Option<String>>("webhook_secret") {
                Ok(value) => value,
                Err(error) => {
                    eprintln!(
                        "scheduled tasks: skipped unreadable task {task_id} (webhook_secret): {error:#}"
                    );
                    continue;
                }
            };
            let webhook_secret = match webhook_secret_cipher {
                Some(cipher) => match laravel::crypt::decrypt_string(&cipher) {
                    Ok(plain) => Some(plain),
                    Err(error)
                        if error
                            .chain()
                            .any(|cause| cause.is::<laravel::crypt::DecryptError>()) =>
                    {
                        eprintln!(
                            "scheduled tasks: skipped undecryptable task {task_id}: {error:#}"
                        );
                        continue;
                    }
                    Err(error) => {
                        return Err(format!(
                            "scheduled tasks: cannot decrypt task {task_id}: {error:#}"
                        ));
                    }
                },
                None => None,
            };
            let raw = match (|| -> laravel::Result<RawScheduledTaskRow> {
                Ok(RawScheduledTaskRow {
                    task_id: task_id.clone(),
                    title: row.try_get("title")?,
                    prompt: row.try_get("prompt")?,
                    enabled: row.try_get("enabled")?,
                    schedule_json: row.try_get("schedule_json")?,
                    project_id: row.try_get("project_id")?,
                    thread_id: row.try_get("thread_id")?,
                    thread_mode: row.try_get("thread_mode")?,
                    workspace_strategy_json: row.try_get("workspace_strategy_json")?,
                    model_selection_json: row.try_get("model_selection_json")?,
                    runtime_mode: row.try_get("runtime_mode")?,
                    interaction_mode: row.try_get("interaction_mode")?,
                    created_by: row.try_get("created_by")?,
                    creation_source: row.try_get("creation_source")?,
                    created_at_iso: row.try_get("created_at")?,
                    updated_at_iso: row.try_get("updated_at")?,
                    next_run_at: row.try_get("next_run_at")?,
                    last_run_at: row.try_get("last_run_at")?,
                    last_run_status: row.try_get("last_run_status")?,
                    last_run_error: row.try_get("last_run_error")?,
                    run_count: row.try_get("run_count")?,
                    webhook_token: row.try_get("webhook_token")?,
                    webhook_secret,
                })
            })() {
                Ok(raw) => raw,
                Err(error) => {
                    eprintln!("scheduled tasks: skipped unreadable task {task_id}: {error:#}");
                    continue;
                }
            };
            match decode_record(raw) {
                Ok((task, creds)) if tasks.len() < MAX_TASKS => {
                    if let Some(creds) = creds {
                        credentials.insert(task.id.clone(), creds);
                    }
                    tasks.push(task);
                }
                Ok((task, _)) => eprintln!("scheduled tasks: over {MAX_TASKS}; dropped {}", task.id),
                Err(error) => {
                    eprintln!("scheduled tasks: skipped undecodable task {task_id}: {error}")
                }
            }
        }
        Ok((tasks, credentials))
    })
    .await
}

impl ScheduledTasks {
    /// Opens the store and starts the timer on the current runtime. Runs left `running` by a
    /// stopped server are recorded as failed first (`Run was interrupted by a server restart.`).
    pub async fn start(config: Config) -> Result<Self, String> {
        let now_ms = config.clock.now_ms();
        if let Err(error) = import_legacy_json(&config.app, &config.state_dir, now_ms).await {
            eprintln!("scheduled tasks: legacy JSON import failed: {error}");
        }
        let mut hooks = webhook::State::default();
        if let Err(error) =
            webhook::store::import_legacy_sqlite(&config.app, &config.state_dir, now_ms).await
        {
            eprintln!("scheduled tasks: legacy webhook SQLite import failed: {error}");
            hooks.replay_import_failed = true;
        }
        let (tasks, credentials) = load_from_db(&config.app).await?;
        if let Ok(mut stored) = hooks.credentials.lock() {
            *stored = credentials;
        }
        let (changes, _) = watch::channel(0);
        let service = Self {
            inner: Arc::new(Inner {
                app: config.app,
                clock: config.clock,
                zone: config.zone,
                runner: config.runner,
                secret_requests: config.secret_requests,
                tasks: Mutex::new(tasks),
                active: StdMutex::new(HashSet::new()),
                followers: StdMutex::new(HashMap::new()),
                stopped: watch::channel(false).0,
                timer_handle: Mutex::new(None),
                changes,
                wake: Notify::new(),
                #[cfg(test)]
                timer_pass: watch::channel(0).0,
                #[cfg(test)]
                write_gate: StdMutex::new(None),
                #[cfg(test)]
                fail_writes: std::sync::atomic::AtomicBool::new(false),
                #[cfg(test)]
                stop_drain_timeout: StdMutex::new(Duration::from_secs(5)),
                hooks,
            }),
        };
        service.recover_interrupted_runs().await;
        if config.start_timer {
            let timer = service.clone();
            let handle = tokio::spawn(async move { timer.run_timer().await });
            *service.inner.timer_handle.lock().await = Some(handle);
        }
        Ok(service)
    }

    fn stop_drain_timeout(&self) -> Duration {
        #[cfg(test)]
        {
            *self
                .inner
                .stop_drain_timeout
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
        }
        #[cfg(not(test))]
        {
            Duration::from_secs(5)
        }
    }

    #[cfg(test)]
    pub(super) fn set_stop_drain_timeout(&self, timeout: Duration) {
        *self
            .inner
            .stop_drain_timeout
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = timeout;
    }

    /// Cancels the timer and outcome waits, rejects new webhook admissions, and drains in-flight
    /// webhook dispatches and completion writes within a bounded deadline before `engine` and
    /// `laravel_app` shut down.
    pub async fn stop(&self) {
        let drain_timeout = self.stop_drain_timeout();
        self.inner.stopped.send_replace(true);
        let deadline = tokio::time::Instant::now() + drain_timeout;
        if let Some(mut handle) = self.inner.timer_handle.lock().await.take()
            && tokio::time::timeout_at(deadline, &mut handle)
                .await
                .is_err()
        {
            handle.abort();
            let _ = handle.await;
        }
        // Block new webhook admissions and wait cleanly for every in-flight admission holding a
        // read guard (short local SQLite ops + any replay-key cleanup) to finish before draining
        // dispatches or letting the caller shut down `app.sqlite`.
        {
            let mut gate = self.inner.hooks.admission_gate.write().await;
            *gate = true;
        }
        let drain_deadline = tokio::time::Instant::now() + drain_timeout;
        {
            let mut dispatches = self.inner.hooks.dispatch_tasks.lock().await;
            let drain = async { while dispatches.join_next().await.is_some() {} };
            if tokio::time::timeout_at(drain_deadline, drain)
                .await
                .is_err()
            {
                dispatches.abort_all();
                while dispatches.join_next().await.is_some() {}
            }
            self.inner
                .hooks
                .dispatch_closed
                .store(true, std::sync::atomic::Ordering::Release);
        }
        // Settle any never-started webhook deliveries that were aborted before their own cleanup
        // completed so none are left stuck in `accepted` holding 7-day replay keys after stop().
        // Snapshots remaining IDs and removes each entry ONLY when its atomic DB settlement
        // succeeds.
        self.settle_pending_deliveries("Server is shutting down.")
            .await;
        loop {
            let pending: Vec<tokio::task::JoinHandle<()>> = {
                let mut followers = self
                    .inner
                    .followers
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                followers.drain().map(|(_, handle)| handle).collect()
            };
            if pending.is_empty() {
                break;
            }
            for mut handle in pending {
                if tokio::time::timeout_at(drain_deadline, &mut handle)
                    .await
                    .is_err()
                {
                    handle.abort();
                    let _ = handle.await;
                }
            }
        }
    }

    pub(super) fn is_stopped(&self) -> bool {
        *self.inner.stopped.borrow()
    }

    fn now(&self) -> i64 {
        self.inner.clock.now_ms()
    }

    /// The server's IANA zone, for the list result.
    fn time_zone(&self) -> Option<String> {
        self.inner.zone.iana_name().map(str::to_owned)
    }

    fn notify_changed(&self) {
        self.inner
            .changes
            .send_modify(|version| *version = version.wrapping_add(1));
        self.inner.wake.notify_one();
    }

    /// Sets or clears a task's webhook credentials in memory; returns what was there.
    fn set_credentials(
        &self,
        id: &str,
        credentials: Option<webhook::Credentials>,
    ) -> Option<webhook::Credentials> {
        let mut stored = self
            .inner
            .hooks
            .credentials
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        match credentials {
            Some(credentials) => stored.insert(id.to_owned(), credentials),
            None => stored.remove(id),
        }
    }

    fn get_credentials(&self, id: &str) -> Option<webhook::Credentials> {
        self.inner
            .hooks
            .credentials
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get(id)
            .cloned()
    }

    async fn before_write(&self) -> Result<(), String> {
        #[cfg(test)]
        {
            let gate = self
                .inner
                .write_gate
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .take();
            if let Some(gate) = gate {
                gate.hold().await;
            }
            if self
                .inner
                .fail_writes
                .load(std::sync::atomic::Ordering::Acquire)
            {
                return Err("simulated read-only store".to_owned());
            }
        }
        Ok(())
    }

    /// Persists one task row to `app.sqlite`. A failed write is logged with `log`.
    async fn persist_task(
        &self,
        task: &ScheduledTask,
        credentials: Option<&webhook::Credentials>,
        log: Option<&str>,
    ) -> Result<(), String> {
        if let Err(error) = self.before_write().await {
            if let Some(message) = log {
                eprintln!("scheduled tasks: {message} {error}");
            }
            return Err(error);
        }
        let task = task.clone();
        let credentials = credentials.cloned();
        self.inner
            .app
            .scope(async || {
                laravel::db::transaction(async |tx| {
                    upsert_task_in_tx(tx, &task, credentials.as_ref()).await
                })
                .await
            })
            .await
            .map_err(|error| {
                let text = format!("{error:#}");
                if let Some(message) = log {
                    eprintln!("scheduled tasks: {message} {text}");
                }
                text
            })
    }

    /// Persists one task row, mapping a failure to the task error T3 uses for that write.
    pub(super) async fn save_task(
        &self,
        task: &ScheduledTask,
        credentials: Option<&webhook::Credentials>,
        message: &str,
        task_id: Option<&str>,
    ) -> Result<(), TaskError> {
        self.persist_task(task, credentials, Some(message))
            .await
            .map_err(|_| TaskError::new(message, task_id))
    }

    async fn delete_rows(&self, ids: &[String], log: Option<&str>) -> Result<(), String> {
        if let Err(error) = self.before_write().await {
            if let Some(message) = log {
                eprintln!("scheduled tasks: {message} {error}");
            }
            return Err(error);
        }
        let ids = ids.to_vec();
        let now_ms = self.now();
        self.inner
            .app
            .scope(async || {
                laravel::db::transaction(async |tx| {
                    for id in ids {
                        let task_marker = legacy_task_marker(&id);
                        laravel::db::query!(tx, "DELETE FROM scheduled_tasks WHERE task_id = {id}")
                            .delete()
                            .await?;
                        // Record the per-task legacy import marker atomically with deletion so a
                        // task previously skipped due to malformed legacy webhook credentials can
                        // never be resurrected if `scheduled-tasks.json` is later repaired.
                        laravel::db::query!(
                            tx,
                            "INSERT OR IGNORE INTO legacy_imports (source, imported_at_ms) VALUES ({task_marker}, {now_ms})"
                        )
                        .insert()
                        .await?;
                    }
                    Ok(())
                })
                .await
            })
            .await
            .map_err(|error| {
                let text = format!("{error:#}");
                if let Some(message) = log {
                    eprintln!("scheduled tasks: {message} {text}");
                }
                text
            })
    }

    /// `list`: newest first by creation, then by id, so toggles and runs never reorder.
    pub async fn list(&self) -> ScheduledTaskListResult {
        let mut tasks = self.inner.tasks.lock().await.clone();
        tasks.sort_by(|a, b| b.created_at.cmp(&a.created_at).then(a.id.cmp(&b.id)));
        ScheduledTaskListResult {
            tasks: tasks.into_iter().map(Some).collect(),
            time_zone: self.time_zone(),
        }
    }

    /// `subscribeList`: the list now, then again after each change. A slow reader sees only
    /// the newest list, never a backlog.
    pub fn subscribe(&self) -> mpsc::Receiver<ScheduledTaskListResult> {
        let (tx, rx) = mpsc::channel(1);
        let service = self.clone();
        let mut changes = self.inner.changes.subscribe();
        tokio::spawn(async move {
            loop {
                changes.borrow_and_update();
                if tx.send(service.list().await).await.is_err() {
                    return;
                }
                tokio::select! {
                    changed = changes.changed() => if changed.is_err() { return },
                    () = tx.closed() => return,
                }
            }
        });
        rx
    }

    /// Changes stored rows directly, as T3's tests write SQL beside the service.
    #[cfg(test)]
    async fn edit_store(&self, edit: impl FnOnce(&mut Vec<ScheduledTask>)) {
        let mut tasks = self.inner.tasks.lock().await;
        edit(&mut tasks);
        let snapshot = tasks.clone();
        let creds = self
            .inner
            .hooks
            .credentials
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone();
        let _ = self
            .inner
            .app
            .scope(async || {
                laravel::db::transaction(async |tx| {
                    laravel::db::query!(tx, "DELETE FROM scheduled_tasks")
                        .delete()
                        .await?;
                    for task in &snapshot {
                        upsert_task_in_tx(tx, task, creds.get(&task.id)).await?;
                    }
                    Ok(())
                })
                .await
            })
            .await;
    }

    pub async fn find(&self, id: &str) -> Option<ScheduledTask> {
        self.inner
            .tasks
            .lock()
            .await
            .iter()
            .find(|t| t.id == id)
            .cloned()
    }

    async fn load_task(&self, id: &str) -> Result<ScheduledTask, TaskError> {
        self.find(id)
            .await
            .ok_or_else(|| TaskError::new("Schedule task not found.", Some(id)))
    }

    /// A folder that is not a Git repository, Scratch included, cannot hold a worktree: such
    /// a project's worktree strategy runs in the folder (`upsert`). Runs apply it too, so a
    /// task saved before the rule, or before its folder lost Git, still starts.
    async fn workspace_strategy(
        &self,
        project_id: &str,
        strategy: &OrchestrationV2ThreadLaunchWorkspaceStrategy,
    ) -> OrchestrationV2ThreadLaunchWorkspaceStrategy {
        use conn_contract::OrchestrationV2RunWorkspacePreparationRoot as Root;
        let worktree = matches!(
            strategy,
            OrchestrationV2ThreadLaunchWorkspaceStrategy::Worktree(_)
        );
        if worktree
            && self
                .inner
                .runner
                .is_non_git_project(project_id.to_owned())
                .await
        {
            OrchestrationV2ThreadLaunchWorkspaceStrategy::Root(Root {
                r#type: conn_contract::lit::Root,
                branch: None,
            })
        } else {
            strategy.clone()
        }
    }

    /// `upsert`: creates or edits a task. An edit that leaves the schedule and `enabled` as
    /// they were keeps the next run; a one-time run in the past is refused.
    pub async fn upsert(&self, input: UpsertInput) -> Result<ScheduledTask, Failure> {
        let title = input.title.trim();
        let prompt = input.prompt.trim();
        if title.is_empty() || prompt.is_empty() {
            return Err(Failure::Invalid(
                "Expected a non-blank string for title and prompt".into(),
            ));
        }
        // A webhook schedule decodes here too, so its input errors come before the
        // destination check and before its secretRef is spent.
        let decoded = match schedule::decode_upsert_schedule(&input.schedule)
            .map_err(|e| Failure::Invalid(e.0))?
        {
            Some(schedule) => Requested::Schedule(schedule),
            None => Requested::Webhook(webhook::decode(&input)?),
        };
        let workspace_strategy = self
            .workspace_strategy(&input.project_id, &input.workspace_strategy)
            .await;
        let now = self.now();
        let id = match (&input.id, &input.command_id) {
            (Some(id), _) => id.clone(),
            (None, Some(command)) => format!("scheduled-task:{command}"),
            (None, None) => format!("scheduled-task:{}", conn_support::uuid_v4()),
        };
        let mut tasks = self.inner.tasks.lock().await;
        let existing = tasks.iter().find(|t| t.id == id).cloned();
        if input.require_existing == Some(true) && existing.is_none() {
            return Err(TaskError::new("Schedule task not found.", Some(&id)).into());
        }
        if existing.is_none() && tasks.len() >= MAX_TASKS {
            return Err(TaskError::new(
                format!("This server keeps at most {MAX_TASKS} scheduled tasks. Delete one first."),
                Some(&id),
            )
            .into());
        }
        let thread_mode = resolve_thread_mode(&input, existing.as_ref());
        let kept_thread = input
            .thread_id
            .clone()
            .or_else(|| existing.as_ref().and_then(|t| t.thread_id.clone()));
        // A bound thread belongs to its project, so moving the task leaves it for a new one.
        let moved_off_thread = existing
            .as_ref()
            .is_some_and(|e| e.project_id != input.project_id && kept_thread == e.thread_id);
        let thread_id = if thread_mode == ScheduledTaskThreadMode::NewThread || moved_off_thread {
            None
        } else {
            kept_thread
        };
        // An unchanged destination is not checked again, so a task on an archived thread
        // stays editable. Checked before the webhook part spends a one-use secretRef.
        if let Some(thread) = &thread_id
            && Some(thread) != existing.as_ref().and_then(|e| e.thread_id.as_ref())
        {
            self.require_destination(thread, &input.project_id, &id)
                .await?;
        }
        // A webhook schedule keeps the stored token, and the stored secret unless a new one
        // comes (`upsert`, the `webhook` part).
        let (schedule, credentials, claim) = match decoded {
            Requested::Schedule(schedule) => (schedule, None, None),
            Requested::Webhook(webhook_input) => {
                let stored = self.get_credentials(&id);
                let save = webhook::prepare_save(
                    webhook_input,
                    &input,
                    &id,
                    existing.as_ref().map(|e| (e, stored.as_ref())),
                    self.inner.secret_requests.as_ref(),
                )
                .await?;
                (save.schedule, Some(save.credentials), save.claim)
            }
        };
        let schedule_unchanged = existing.as_ref().is_some_and(|e| {
            e.enabled == input.enabled && is_same_schedule(&e.schedule, &schedule)
        });
        let next = if schedule_unchanged {
            existing.as_ref().and_then(|e| e.next_run_at.clone())
        } else {
            let next = self.next_run(input.enabled, &schedule, now);
            if input.enabled && matches!(schedule, ScheduledTaskSchedule::Once(_)) && next.is_none()
            {
                return Err(TaskError::new(
                    "The run time has passed. Pick a time in the future.",
                    Some(&id),
                )
                .into());
            }
            next
        };
        let creation_source = input
            .creation_source
            .unwrap_or(OrchestrationV2CreationSource::Web);
        let task = ScheduledTask {
            id: id.clone(),
            title: title.to_owned(),
            prompt: prompt.to_owned(),
            enabled: input.enabled,
            schedule,
            project_id: input.project_id.clone(),
            thread_id,
            thread_mode: Some(thread_mode),
            workspace_strategy,
            model_selection: input.model_selection.clone(),
            runtime_mode: input.runtime_mode,
            interaction_mode: input.interaction_mode,
            created_by: existing
                .as_ref()
                .map(|e| e.created_by)
                .or(input.created_by)
                .unwrap_or(OrchestrationV2Actor::User),
            creation_source,
            created_at: existing
                .as_ref()
                .map_or_else(|| format_iso(now), |e| e.created_at.clone()),
            updated_at: format_iso(now),
            next_run_at: next,
            last_run_at: existing.as_ref().and_then(|e| e.last_run_at.clone()),
            last_run_status: existing
                .as_ref()
                .map_or(ScheduledTaskRunStatus::Never, |e| e.last_run_status),
            last_run_error: existing.as_ref().and_then(|e| e.last_run_error.clone()),
            run_count: existing.as_ref().map_or(0, |e| e.run_count),
            webhook: credentials.as_ref().map(|c| webhook::endpoint(&id, c)),
            blocked_by_policy: None,
        };
        let mut next_tasks = tasks.clone();
        match next_tasks.iter_mut().find(|t| t.id == id) {
            Some(slot) => *slot = task.clone(),
            None => next_tasks.push(task.clone()),
        }
        let previous = self.set_credentials(&id, credentials.clone());
        if let Err(error) = self
            .save_task(
                &task,
                credentials.as_ref(),
                "Could not save schedule task.",
                Some(&id),
            )
            .await
        {
            self.set_credentials(&id, previous);
            return Err(error.into());
        }
        *tasks = next_tasks;
        drop(tasks);
        // Spent only once the task holds the secret. A failed delete is logged and leaves the
        // reference usable.
        if let Some(claim) = claim {
            let _ = claim.spend().await;
        }
        self.notify_changed();
        Ok(task)
    }

    async fn require_destination(
        &self,
        thread_id: &str,
        project_id: &str,
        task_id: &str,
    ) -> Result<(), TaskError> {
        let shell = self
            .inner
            .runner
            .thread_shell(thread_id.to_owned())
            .await
            .map_err(|_| TaskError::new("Could not read the destination thread.", Some(task_id)))?;
        match shell {
            None => Err(TaskError::new(
                "That thread no longer exists.",
                Some(task_id),
            )),
            Some(shell) if shell.deleted => Err(TaskError::new(
                "That thread no longer exists.",
                Some(task_id),
            )),
            Some(shell) if shell.archived => Err(TaskError::new(
                "That thread is archived. Unarchive it or pick another destination.",
                Some(task_id),
            )),
            Some(shell) if shell.project_id != project_id => Err(TaskError::new(
                "That thread belongs to a different project.",
                Some(task_id),
            )),
            Some(_) => Ok(()),
        }
    }

    fn next_run(
        &self,
        enabled: bool,
        schedule: &ScheduledTaskSchedule,
        from: i64,
    ) -> Option<String> {
        if !enabled {
            return None;
        }
        next_run_at(schedule, from, &self.inner.zone).map(format_iso)
    }

    /// `nextRunAfterRun`: a one-time task counts from the run's start, so a manual run that
    /// began before its time does not use it up.
    fn next_run_after_run(
        &self,
        task: &ScheduledTask,
        started: Option<&str>,
        now: i64,
    ) -> Option<String> {
        let from = match (&task.schedule, started.and_then(parse_iso)) {
            (ScheduledTaskSchedule::Once(_), Some(started)) => started,
            _ => now,
        };
        self.next_run(task.enabled, &task.schedule, from)
    }

    /// `setEnabled`. Pausing clears the next run; resuming plans it from now.
    pub async fn set_enabled(&self, id: &str, enabled: bool) -> Result<ScheduledTask, TaskError> {
        let mut tasks = self.inner.tasks.lock().await;
        let Some(index) = tasks.iter().position(|t| t.id == id) else {
            return Err(TaskError::new("Schedule task not found.", Some(id)));
        };
        let mut next_tasks = tasks.clone();
        let Some(task) = next_tasks.get_mut(index) else {
            return Err(TaskError::new("Schedule task not found.", Some(id)));
        };
        if task.enabled == enabled {
            return Ok(task.clone());
        }
        let now = self.now();
        let next = self.next_run(enabled, &task.schedule, now);
        if enabled && matches!(task.schedule, ScheduledTaskSchedule::Once(_)) && next.is_none() {
            return Err(TaskError::new(
                "The run time has passed. Pick a time in the future.",
                Some(id),
            ));
        }
        task.enabled = enabled;
        task.next_run_at = next;
        task.updated_at = format_iso(now);
        let updated = task.clone();
        let creds = self.get_credentials(id);
        self.save_task(
            &updated,
            creds.as_ref(),
            "Could not update schedule task.",
            Some(id),
        )
        .await?;
        *tasks = next_tasks;
        drop(tasks);
        self.notify_changed();
        Ok(updated)
    }

    /// `delete`: answers with the id whether or not the task existed, as T3.
    pub async fn delete(&self, id: &str) -> Result<String, TaskError> {
        let mut tasks = self.inner.tasks.lock().await;
        let next_tasks: Vec<ScheduledTask> = tasks.iter().filter(|t| t.id != id).cloned().collect();
        self.delete_rows(&[id.to_owned()], Some("Could not delete schedule task."))
            .await
            .map_err(|_| TaskError::new("Could not delete schedule task.", Some(id)))?;
        *tasks = next_tasks;
        drop(tasks);
        self.forget(id);
        self.set_credentials(id, None);
        self.forget_webhooks(id).await;
        self.notify_changed();
        Ok(id.to_owned())
    }

    /// `deleteForThread`: removes the tasks still bound to a deleted thread.
    pub async fn delete_for_thread(&self, thread_id: &str) -> Result<(), TaskError> {
        let mut tasks = self.inner.tasks.lock().await;
        let (removed, kept): (Vec<_>, Vec<_>) = tasks
            .iter()
            .cloned()
            .partition(|t| t.thread_id.as_deref() == Some(thread_id));
        if removed.is_empty() {
            return Ok(());
        }
        let removed_ids: Vec<String> = removed.iter().map(|t| t.id.clone()).collect();
        self.delete_rows(
            &removed_ids,
            Some("Could not delete thread's schedule tasks."),
        )
        .await
        .map_err(|_| TaskError::new("Could not delete thread's schedule tasks.", None))?;
        *tasks = kept;
        drop(tasks);
        for task in &removed {
            self.forget(&task.id);
            self.set_credentials(&task.id, None);
            self.forget_webhooks(&task.id).await;
        }
        self.notify_changed();
        Ok(())
    }

    fn forget(&self, id: &str) {
        if let Ok(mut followers) = self.inner.followers.lock()
            && let Some(follower) = followers.remove(id)
        {
            follower.abort();
        }
    }

    /// `runNow`: runs the task at once, also while it is paused. Answers after the run's
    /// message went out, with the thread or `None` when the dispatch failed. The run belongs
    /// to the caller, as in the T3 server: when the caller stops waiting, the run stops and is
    /// recorded as failed ([`INTERRUPTED_RUN`]).
    pub async fn run_now(&self, id: &str) -> Result<RunOutcome, TaskError> {
        let task = self.load_task(id).await?;
        if matches!(task.schedule, ScheduledTaskSchedule::Webhook(_)) {
            return Err(TaskError::new(
                "Webhook tasks run when their URL receives a request.",
                Some(id),
            ));
        }
        self.run_task(task, Trigger::Manual, None).await
    }

    /// `releaseStuckRun`: a run that stopped before it recorded its end is recorded as failed,
    /// while its row is still marked running by that run.
    async fn release_stuck_run(&self, id: &str, started_iso: &str, message: &str) {
        let now = self.now();
        let mut tasks = self.inner.tasks.lock().await;
        let mut next_tasks = tasks.clone();
        let Some(slot) = next_tasks.iter_mut().find(|t| {
            t.id == id
                && t.last_run_status == ScheduledTaskRunStatus::Running
                && t.last_run_at.as_deref() == Some(started_iso)
        }) else {
            return;
        };
        let mut source = slot.clone();
        source.last_run_at = Some(started_iso.to_owned());
        slot.last_run_status = ScheduledTaskRunStatus::Failed;
        slot.last_run_error = Some(message.to_owned());
        slot.next_run_at = self.next_run_after_run(&source, Some(started_iso), now);
        slot.updated_at = format_iso(now);
        slot.run_count = slot.run_count.saturating_add(1);
        let updated = slot.clone();
        let creds = self.get_credentials(id);
        if self
            .persist_task(&updated, creds.as_ref(), None)
            .await
            .is_ok()
        {
            *tasks = next_tasks;
            drop(tasks);
            self.notify_changed();
        }
    }

    /// `runTask`.
    async fn run_task(
        &self,
        task: ScheduledTask,
        trigger: Trigger,
        webhook: Option<&WebhookRun>,
    ) -> Result<RunOutcome, TaskError> {
        let started = self.now();
        let Some(reservation) = Reservation::take(&self.inner, &task.id) else {
            return match trigger {
                Trigger::Manual | Trigger::Webhook => Err(TaskError::new(
                    "Schedule task is already running.",
                    Some(&task.id),
                )),
                Trigger::Scheduled => Ok(RunOutcome {
                    task,
                    thread_id: None,
                }),
            };
        };
        // Read again, so a task deleted, paused or moved since the timer read it cannot fire.
        let Some(active) = self.find(&task.id).await else {
            return match trigger {
                Trigger::Manual | Trigger::Webhook => {
                    Err(TaskError::new("Schedule task not found.", Some(&task.id)))
                }
                Trigger::Scheduled => Ok(RunOutcome {
                    task,
                    thread_id: None,
                }),
            };
        };
        if trigger == Trigger::Scheduled {
            let due = active.next_run_at.as_deref().and_then(parse_iso);
            if !active.enabled || due.is_none_or(|due| due > started) {
                return Ok(RunOutcome {
                    task: active,
                    thread_id: None,
                });
            }
            // A thread that stays busy would otherwise collect one copy of the prompt per
            // interval. A failed read falls through to the normal send.
            if !matches!(active.schedule, ScheduledTaskSchedule::Once(_))
                && let Some(thread) = &active.thread_id
                && self
                    .inner
                    .runner
                    .has_queued_occurrence(active.id.clone(), thread.clone())
                    .await
                    .unwrap_or(false)
            {
                self.reschedule_missed(&active, started, None).await;
                return Ok(RunOutcome {
                    task: active,
                    thread_id: None,
                });
            }
        }
        let started_iso = format_iso(started);
        self.mark_running(&active.id, &started_iso, trigger).await?;
        // From here a dropped run records its failure, as T3's `onError` does, and frees the
        // reservation only after that, as T3 does inside its bracket.
        let mut stuck = StuckRun {
            service: Some(self.clone()),
            id: active.id.clone(),
            started_iso: started_iso.clone(),
            reservation: Some(reservation),
        };
        let fire_key = match webhook {
            Some(run) => format!("{}:webhook:{}", active.id, run.delivery_id),
            None => format!("{}:{started}:{}", active.id, trigger.as_str()),
        };
        let prompt = webhook.map_or_else(|| active.prompt.clone(), |run| run.prompt.clone());
        let command_id = format!("scheduled-task:{fire_key}");
        let message_id = format!("scheduled-task-message:{fire_key}");
        let thread_mode = thread_mode_of(&active);
        let strategy = match &active.thread_id {
            None => Some(
                self.workspace_strategy(&active.project_id, &active.workspace_strategy)
                    .await,
            ),
            Some(_) => None,
        };
        // Keep deliveries tracked through preparation, but mark them started and untrack right
        // before handing off to the runner so shutdown never releases replay keys after the
        // runner may have accepted the dispatch.
        if let Some(run) = webhook {
            match webhook::store::mark_dispatched(&self.inner.app, &run.delivery_id).await {
                Ok(true) => {
                    self.inner.hooks.untrack_pending_delivery(&run.delivery_id);
                }
                Ok(false) => {
                    return Err(TaskError::new(
                        "Webhook delivery was already settled before dispatch.",
                        Some(&active.id),
                    ));
                }
                Err(error) => {
                    eprintln!(
                        "scheduled tasks: could not mark webhook delivery {} started: {error}",
                        run.delivery_id
                    );
                    return Err(TaskError::new(
                        "Could not mark webhook delivery as started.",
                        Some(&active.id),
                    ));
                }
            }
        }
        let dispatched = match (&active.thread_id, strategy) {
            (None, Some(strategy)) => {
                let launched = self
                    .inner
                    .runner
                    .launch(LaunchRequest {
                        command_id,
                        project_id: active.project_id.clone(),
                        title: active.title.clone(),
                        model_selection: to_json(&active.model_selection),
                        runtime_mode: to_json(&active.runtime_mode),
                        interaction_mode: to_json(&active.interaction_mode),
                        workspace_strategy: to_json(&strategy),
                        message_id: message_id.clone(),
                        scheduled_task_id: active.id.clone(),
                        text: prompt.clone(),
                        created_by: to_json(&active.created_by),
                        creation_source: to_json(&active.creation_source),
                    })
                    .await;
                if let Ok(thread) = &launched
                    && thread_mode != ScheduledTaskThreadMode::NewThread
                {
                    self.bind_thread(&active, thread).await;
                }
                launched
            }
            (Some(thread), _) => self
                .send_bound(&active, thread, &command_id, &message_id, &prompt)
                .await
                .map(|()| thread.clone())
                .map_err(|e| e.to_string()),
            (None, None) => unreachable!("strategy computed whenever thread_id is None"),
        };
        if let Some(run) = webhook
            && dispatched.is_err()
            && let Err(error) = webhook::store::settle_failed_delivery(
                &self.inner.app,
                &run.delivery_id,
                "The run failed to start.",
            )
            .await
        {
            eprintln!(
                "scheduled tasks: could not settle failed webhook delivery {}: {error}",
                run.delivery_id
            );
        }
        let completed = self.now();
        let (status, error, thread_id) = match dispatched {
            Ok(thread) => (ScheduledTaskRunStatus::Succeeded, None, Some(thread)),
            Err(error) => (ScheduledTaskRunStatus::Failed, Some(error), None),
        };
        let recorded = self
            .record_completion(&task, &started_iso, started, completed, status, error)
            .await;
        stuck.service = None;
        let (recorded, written) = recorded?;
        if written && let Some(thread) = &thread_id {
            self.follow_outcome(&active.id, &started_iso, thread, &message_id);
        }
        Ok(RunOutcome {
            task: recorded,
            thread_id,
        })
    }

    /// A bound run follows its thread when it moved to another project during the send; one
    /// move needs at most two retries. The same ids replay safely.
    async fn send_bound(
        &self,
        task: &ScheduledTask,
        thread_id: &str,
        command_id: &str,
        message_id: &str,
        prompt: &str,
    ) -> Result<(), SendError> {
        let mut project_id = task.project_id.clone();
        let mut retries = 2;
        loop {
            let sent = self
                .inner
                .runner
                .send(SendRequest {
                    project_id: project_id.clone(),
                    command_id: command_id.to_owned(),
                    thread_id: thread_id.to_owned(),
                    message_id: message_id.to_owned(),
                    scheduled_task_id: task.id.clone(),
                    text: prompt.to_owned(),
                    created_by: to_json(&task.created_by),
                    creation_source: to_json(&task.creation_source),
                    fresh_context: thread_mode_of(task) == ScheduledTaskThreadMode::FreshSession,
                })
                .await;
            match sent {
                Err(error @ SendError::ThreadNotFound { .. }) if retries > 0 => {
                    retries -= 1;
                    let shell = self
                        .inner
                        .runner
                        .thread_shell(thread_id.to_owned())
                        .await
                        .ok()
                        .flatten();
                    match shell {
                        Some(shell) if shell.project_id != project_id => {
                            project_id = shell.project_id
                        }
                        _ => return Err(error),
                    }
                }
                other => return other,
            }
        }
    }

    async fn mark_running(
        &self,
        id: &str,
        started_iso: &str,
        trigger: Trigger,
    ) -> Result<(), TaskError> {
        let mut tasks = self.inner.tasks.lock().await;
        let mut next_tasks = tasks.clone();
        let Some(task) = next_tasks.iter_mut().find(|t| t.id == id) else {
            return Err(TaskError::new("Schedule task not found.", Some(id)));
        };
        task.updated_at = started_iso.to_owned();
        task.last_run_at = Some(started_iso.to_owned());
        task.last_run_status = ScheduledTaskRunStatus::Running;
        task.last_run_error = None;
        let updated = task.clone();
        let creds = self.get_credentials(id);
        let message = "Could not mark schedule task as running.";
        // The timer logs a scheduled run's failure with its cause, once while it repeats.
        let log = (!matches!(trigger, Trigger::Scheduled)).then_some(message);
        if let Err(error) = self.persist_task(&updated, creds.as_ref(), log).await {
            return Err(match trigger {
                Trigger::Manual | Trigger::Webhook => TaskError::new(message, Some(id)),
                // The timer logs it with its cause, once while it repeats.
                Trigger::Scheduled => TaskError::new(format!("{message} {error}"), Some(id)),
            });
        }
        *tasks = next_tasks;
        drop(tasks);
        self.notify_changed();
        Ok(())
    }

    /// Records the end of a dispatch on the row this run marked running. A row deleted or
    /// recreated meanwhile is not this run's: the stored row is reported and left as it is.
    async fn record_completion(
        &self,
        task: &ScheduledTask,
        started_iso: &str,
        started: i64,
        completed: i64,
        status: ScheduledTaskRunStatus,
        error: Option<String>,
    ) -> Result<(ScheduledTask, bool), TaskError> {
        let mut tasks = self.inner.tasks.lock().await;
        let current = tasks.iter().find(|t| t.id == task.id).cloned();
        let source = current.clone().unwrap_or_else(|| task.clone());
        let from = if matches!(source.schedule, ScheduledTaskSchedule::Once(_)) {
            started
        } else {
            completed
        };
        let mut done = source.clone();
        done.updated_at = format_iso(completed);
        done.last_run_at = Some(started_iso.to_owned());
        done.next_run_at = self.next_run(source.enabled, &source.schedule, from);
        done.last_run_status = status;
        done.last_run_error = error;
        done.run_count = source.run_count.saturating_add(1);
        let Some(current) = current else {
            return Ok((done, false));
        };
        let ours = current.last_run_status == ScheduledTaskRunStatus::Running
            && current.last_run_at.as_deref() == Some(started_iso);
        if !ours {
            return Ok((current, false));
        }
        let mut next_tasks = tasks.clone();
        if let Some(slot) = next_tasks.iter_mut().find(|t| t.id == task.id) {
            slot.updated_at = done.updated_at.clone();
            slot.next_run_at = done.next_run_at.clone();
            slot.last_run_status = done.last_run_status;
            slot.last_run_error = done.last_run_error.clone();
            slot.run_count = done.run_count;
            done = slot.clone();
        }
        let creds = self.get_credentials(&task.id);
        if let Err(error) = self
            .save_task(
                &done,
                creds.as_ref(),
                "Could not record schedule task run.",
                Some(&task.id),
            )
            .await
        {
            // Keep the record in memory: the timer skips running rows, so this run must end.
            *tasks = next_tasks;
            drop(tasks);
            self.notify_changed();
            return Err(error);
        }
        *tasks = next_tasks;
        drop(tasks);
        self.notify_changed();
        Ok((done, true))
    }

    /// `bindThread`: a continuing task keeps the thread its first run launched. A thread
    /// deleted before the binding landed already ran its cleanup, so that cleanup runs here.
    async fn bind_thread(&self, task: &ScheduledTask, thread_id: &str) {
        {
            let mut tasks = self.inner.tasks.lock().await;
            let mut next_tasks = tasks.clone();
            let Some(slot) = next_tasks.iter_mut().find(|t| {
                t.id == task.id
                    && t.created_at == task.created_at
                    && t.project_id == task.project_id
                    && t.thread_id.is_none()
                    && thread_mode_of(t) != ScheduledTaskThreadMode::NewThread
            }) else {
                return;
            };
            slot.thread_id = Some(thread_id.to_owned());
            let bound = slot.clone();
            let creds = self.get_credentials(&task.id);
            if self
                .save_task(
                    &bound,
                    creds.as_ref(),
                    "Could not bind a scheduled task to its first thread.",
                    Some(&task.id),
                )
                .await
                .is_err()
            {
                return;
            }
            *tasks = next_tasks;
        }
        self.notify_changed();
        match self.inner.runner.thread_shell(thread_id.to_owned()).await {
            Ok(None) => {
                let _ = self.delete_for_thread(thread_id).await;
            }
            Ok(Some(shell)) if shell.deleted => {
                let _ = self.delete_for_thread(thread_id).await;
            }
            _ => {}
        }
    }

    /// `recordRunOutcome` (`ScheduledTaskService.ts:887`): the provider can still refuse a turn
    /// after its message was accepted, so the run is followed and a failure replaces the
    /// recorded success. A one-time task whose turn completed at or after its `runAt` is spent
    /// and removed; its thread stays.
    fn follow_outcome(&self, task_id: &str, started_iso: &str, thread_id: &str, message_id: &str) {
        if self.is_stopped() {
            return;
        }
        let service = self.clone();
        let (task_id, started_iso) = (task_id.to_owned(), started_iso.to_owned());
        let (thread_id, message_id) = (thread_id.to_owned(), message_id.to_owned());
        let key = task_id.clone();
        let mut stopped = self.inner.stopped.subscribe();
        let handle = tokio::spawn(async move {
            let outcome = tokio::select! {
                biased;
                _ = stopped.wait_for(|stopped| *stopped) => return,
                outcome = service.inner.runner.run_outcome(thread_id, message_id) => outcome,
            };
            // Cancel only the provider wait: once an outcome arrives, its DB write must drain.
            match outcome {
                RunEnd::Completed => service.remove_spent(&task_id, &started_iso).await,
                RunEnd::Failed(error) => {
                    service.record_failure(&task_id, &started_iso, error).await
                }
                RunEnd::Unknown => {}
            }
        });
        if let Ok(mut followers) = self.inner.followers.lock()
            && let Some(previous) = followers.insert(key, handle)
        {
            previous.abort();
        }
    }

    /// The failure of a run whose message was accepted replaces its recorded success.
    async fn record_failure(&self, task_id: &str, started_iso: &str, error: String) {
        let mut tasks = self.inner.tasks.lock().await;
        let mut next_tasks = tasks.clone();
        let Some(slot) = next_tasks.iter_mut().find(|t| {
            t.id == task_id
                && t.last_run_at.as_deref() == Some(started_iso)
                && t.last_run_status == ScheduledTaskRunStatus::Succeeded
        }) else {
            return;
        };
        slot.last_run_status = ScheduledTaskRunStatus::Failed;
        slot.last_run_error = Some(error);
        let updated = slot.clone();
        let creds = self.get_credentials(task_id);
        if self
            .persist_task(&updated, creds.as_ref(), None)
            .await
            .is_ok()
        {
            *tasks = next_tasks;
            drop(tasks);
            self.notify_changed();
        }
    }

    /// T3's `DELETE ... WHERE` in `recordRunOutcome`: only the row of this run, recorded as
    /// succeeded, with no next run, of a one-time schedule run at or after its `runAt`. An
    /// early run by hand keeps the task.
    async fn remove_spent(&self, task_id: &str, started_iso: &str) {
        let mut tasks = self.inner.tasks.lock().await;
        let spent = tasks.iter().any(|t| {
            t.id == task_id
                && t.last_run_at.as_deref() == Some(started_iso)
                && t.last_run_status == ScheduledTaskRunStatus::Succeeded
                && t.next_run_at.is_none()
                && matches!(&t.schedule, ScheduledTaskSchedule::Once(once)
                    if parse_iso(&once.run_at)
                        .zip(parse_iso(started_iso))
                        .is_some_and(|(run_at, ran)| ran >= run_at))
        });
        if !spent {
            return;
        }
        let next_tasks: Vec<ScheduledTask> =
            tasks.iter().filter(|t| t.id != task_id).cloned().collect();
        if self.delete_rows(&[task_id.to_owned()], None).await.is_err() {
            return;
        }
        *tasks = next_tasks;
        drop(tasks);
        // This runs as the task's follower: drop its entry without aborting itself.
        if let Ok(mut followers) = self.inner.followers.lock() {
            followers.remove(task_id);
        }
        self.set_credentials(task_id, None);
        self.notify_changed();
    }

    /// `rescheduleMissedRun`: moves a skipped run on, only when the row is still the one the
    /// timer read (a run or edit since then already moved it).
    async fn reschedule_missed(&self, seen: &ScheduledTask, now: i64, run_error: Option<&str>) {
        let next = self.next_run(seen.enabled, &seen.schedule, now);
        let mut tasks = self.inner.tasks.lock().await;
        let mut next_tasks = tasks.clone();
        let Some(slot) = next_tasks.iter_mut().find(|t| {
            t.id == seen.id
                && t.next_run_at == seen.next_run_at
                && t.last_run_at == seen.last_run_at
        }) else {
            return;
        };
        slot.next_run_at = next;
        slot.updated_at = format_iso(now);
        if let Some(error) = run_error {
            slot.last_run_status = ScheduledTaskRunStatus::Failed;
            slot.last_run_error = Some(error.to_owned());
        }
        let updated = slot.clone();
        let creds = self.get_credentials(&seen.id);
        if self
            .persist_task(&updated, creds.as_ref(), None)
            .await
            .is_ok()
        {
            *tasks = next_tasks;
            drop(tasks);
            self.notify_changed();
        }
    }

    /// Runs a stopped server left `running` are recorded as failed and planned again, and any
    /// unstarted webhook deliveries left pending by a crash/abort are settled so their replay
    /// keys do not stay stuck for 7 days.
    async fn recover_interrupted_runs(&self) {
        if let Err(error) = webhook::store::settle_all_unstarted_deliveries(
            &self.inner.app,
            "Server restarted before this delivery ran.",
        )
        .await
        {
            eprintln!("scheduled tasks: could not settle interrupted webhook deliveries: {error}");
        }
        let now = self.now();
        let mut tasks = self.inner.tasks.lock().await;
        if !tasks
            .iter()
            .any(|t| t.last_run_status == ScheduledTaskRunStatus::Running)
        {
            return;
        }
        let mut next_tasks = tasks.clone();
        let mut changed = Vec::new();
        for task in next_tasks
            .iter_mut()
            .filter(|t| t.last_run_status == ScheduledTaskRunStatus::Running)
        {
            task.next_run_at = self.next_run_after_run(task, task.last_run_at.as_deref(), now);
            task.last_run_status = ScheduledTaskRunStatus::Failed;
            task.last_run_error = Some("Run was interrupted by a server restart.".into());
            task.updated_at = format_iso(now);
            task.run_count = task.run_count.saturating_add(1);
            changed.push((task.clone(), self.get_credentials(&task.id)));
        }
        if let Err(error) = self
            .inner
            .app
            .scope(async || {
                laravel::db::transaction(async |tx| {
                    for (task, creds) in &changed {
                        upsert_task_in_tx(tx, task, creds.as_ref()).await?;
                    }
                    Ok(())
                })
                .await
            })
            .await
        {
            eprintln!("scheduled tasks: could not reset interrupted runs: {error:#}");
        }
        *tasks = next_tasks;
        drop(tasks);
        self.notify_changed();
    }

    /// The earliest next run of an enabled task that is not running.
    async fn next_due(&self) -> Option<i64> {
        self.inner
            .tasks
            .lock()
            .await
            .iter()
            .filter(|t| t.enabled && t.last_run_status != ScheduledTaskRunStatus::Running)
            .filter_map(|t| t.next_run_at.as_deref().and_then(parse_iso))
            .min()
    }

    /// `runDueTasks`: due tasks one after another, oldest due first. A fixed time more than
    /// ten minutes late was missed (the server was off) and moves to its next slot. Returns the
    /// pass's failures and whether a due row is still as it was read (it could not be saved).
    async fn run_due(&self) -> TimerPass {
        let now = self.now();
        let mut due: Vec<(i64, ScheduledTask)> = self
            .inner
            .tasks
            .lock()
            .await
            .iter()
            .filter(|t| t.enabled && t.last_run_status != ScheduledTaskRunStatus::Running)
            .filter_map(|t| {
                let at = t.next_run_at.as_deref().and_then(parse_iso)?;
                (at <= now).then(|| (at, t.clone()))
            })
            .collect();
        due.sort_by(|(a, x), (b, y)| a.cmp(b).then(x.id.cmp(&y.id)));
        let mut pass = TimerPass::default();
        for (at, task) in &due {
            if is_missed_fixed_time_run(&task.schedule, *at, now) {
                self.reschedule_missed(
                    task,
                    now,
                    Some("Missed a scheduled run because the server was not running at that time."),
                )
                .await;
            } else if let Err(error) = self.run_task(task.clone(), Trigger::Scheduled, None).await {
                pass.failures.push(error.message);
            }
        }
        let tasks = self.inner.tasks.lock().await;
        pass.stalled = due.iter().any(|(_, seen)| {
            tasks.iter().any(|t| {
                t.id == seen.id
                    && t.enabled
                    && t.last_run_status != ScheduledTaskRunStatus::Running
                    && t.next_run_at == seen.next_run_at
                    && t.last_run_at == seen.last_run_at
            })
        });
        pass
    }

    /// The timer: sleeps until the earliest next run or a change, then runs what is due. After
    /// a pass that left a due row where it was, it waits at least [`STALLED_RETRY`].
    async fn run_timer(&self) {
        let mut stopped = self.inner.stopped.subscribe();
        let mut log = TimerLog::default();
        loop {
            if *stopped.borrow() {
                break;
            }
            let pass = self.run_due().await;
            let lines = log.report(&pass);
            if !lines.is_empty() {
                let _ = tokio::task::spawn_blocking(move || {
                    for line in lines {
                        eprintln!("scheduled tasks: {line}");
                    }
                })
                .await;
            }
            let wait = self.next_due().await.map(|at| {
                let wait = Duration::from_millis(u64::try_from(at - self.now()).unwrap_or(0))
                    .min(MAX_SLEEP);
                if pass.stalled {
                    wait.max(STALLED_RETRY)
                } else {
                    wait
                }
            });
            #[cfg(test)]
            self.inner.timer_pass.send_modify(|pass| *pass += 1);
            tokio::select! {
                biased;
                _ = stopped.wait_for(|stopped| *stopped) => break,
                () = self.inner.wake.notified() => {},
                () = async {
                    match wait {
                        Some(wait) => tokio::time::sleep(wait).await,
                        None => std::future::pending().await,
                    }
                } => {},
            }
        }
    }
}

impl ScheduledTasksPort for ScheduledTasks {
    fn list(&self) -> BoxFuture<'_, ScheduledTaskListResult> {
        Box::pin(async move { ScheduledTasks::list(self).await })
    }

    fn find(&self, id: &str) -> BoxFuture<'_, Option<ScheduledTask>> {
        let id = id.to_owned();
        Box::pin(async move { ScheduledTasks::find(self, &id).await })
    }

    fn upsert(
        &self,
        input: Value,
    ) -> BoxFuture<'_, Result<ScheduledTask, ScheduledTaskUpsertError>> {
        Box::pin(async move {
            let decoded: UpsertInput = serde_json::from_value(input).map_err(|e| {
                ScheduledTaskUpsertError::Internal(format!("bad scheduled task input: {e}"))
            })?;
            ScheduledTasks::upsert(self, decoded)
                .await
                .map_err(|error| match error {
                    Failure::Task(err) => ScheduledTaskUpsertError::Task(err.message),
                    Failure::Invalid(msg) => ScheduledTaskUpsertError::Invalid(msg),
                })
        })
    }

    fn delete(&self, id: &str) -> BoxFuture<'_, Result<String, String>> {
        let id = id.to_owned();
        Box::pin(async move {
            ScheduledTasks::delete(self, &id)
                .await
                .map_err(|e| e.message)
        })
    }

    fn run_now(&self, id: &str) -> BoxFuture<'_, Result<ScheduledTaskRunOutcome, String>> {
        let id = id.to_owned();
        Box::pin(async move {
            ScheduledTasks::run_now(self, &id)
                .await
                .map(|outcome| ScheduledTaskRunOutcome {
                    task: outcome.task,
                    thread_id: outcome.thread_id,
                })
                .map_err(|e| e.message)
        })
    }
}

/// `scheduledTaskThreadMode`: tasks stored before thread modes continue a bound thread.
pub fn thread_mode_of(task: &ScheduledTask) -> ScheduledTaskThreadMode {
    task.thread_mode.unwrap_or(if task.thread_id.is_none() {
        ScheduledTaskThreadMode::NewThread
    } else {
        ScheduledTaskThreadMode::Continue
    })
}

/// `resolveThreadMode`: an edit keeps the stored mode; binding a thread to a new-thread task
/// continues it.
fn resolve_thread_mode(
    input: &UpsertInput,
    existing: Option<&ScheduledTask>,
) -> ScheduledTaskThreadMode {
    if let Some(mode) = input.thread_mode {
        return mode;
    }
    let stored = existing.map_or(ScheduledTaskThreadMode::NewThread, thread_mode_of);
    if stored == ScheduledTaskThreadMode::NewThread && input.thread_id.is_some() {
        ScheduledTaskThreadMode::Continue
    } else {
        stored
    }
}

/// What a run that stops without an end records: T3's text for an interrupt-only cause
/// (`Cause.squash`).
pub const INTERRUPTED_RUN: &str = "All fibers interrupted without error";

/// What one timer pass left behind.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
struct TimerPass {
    /// The failures of the pass's runs, in order.
    failures: Vec<String>,
    /// A due row is still as the pass read it.
    stalled: bool,
}

/// The timer's log: a failure is logged when the pass's failures change, not on every pass.
#[derive(Debug, Default)]
struct TimerLog {
    last: TimerPass,
}

impl TimerLog {
    /// The lines to log for this pass.
    fn report(&mut self, pass: &TimerPass) -> Vec<String> {
        let mut lines = Vec::new();
        if pass.failures != self.last.failures {
            lines.extend(
                pass.failures
                    .iter()
                    .map(|error| format!("a scheduled run failed: {error}")),
            );
        }
        if pass.stalled != self.last.stalled {
            lines.push(if pass.stalled {
                format!(
                    "a due task could not be moved on; trying again every {} s",
                    STALLED_RETRY.as_secs()
                )
            } else {
                "due tasks move on again".to_owned()
            });
        }
        self.last = pass.clone();
        lines
    }
}

/// Armed while a run is marked running and has not recorded its end. Dropped armed (the
/// caller of `runNow` stopped waiting), it records the run as failed.
struct StuckRun {
    service: Option<ScheduledTasks>,
    id: String,
    started_iso: String,
    /// The run's reservation: freed with this guard, or after the release when armed.
    reservation: Option<Reservation>,
}

impl Drop for StuckRun {
    fn drop(&mut self) {
        let Some(service) = self.service.take() else {
            return;
        };
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let (id, started_iso, reservation) = (
            std::mem::take(&mut self.id),
            std::mem::take(&mut self.started_iso),
            self.reservation.take(),
        );
        runtime.spawn(async move {
            service
                .release_stuck_run(&id, &started_iso, INTERRUPTED_RUN)
                .await;
            drop(reservation);
        });
    }
}

/// A task's place in `active` for the length of one run; released on drop, also when the
/// run's future is dropped.
struct Reservation {
    inner: Arc<Inner>,
    id: String,
}

impl Reservation {
    fn take(inner: &Arc<Inner>, id: &str) -> Option<Self> {
        let mut active = inner.active.lock().ok()?;
        active.insert(id.to_owned()).then(|| Self {
            inner: inner.clone(),
            id: id.to_owned(),
        })
    }
}

impl Drop for Reservation {
    fn drop(&mut self) {
        if let Ok(mut active) = self.inner.active.lock() {
            active.remove(&self.id);
        }
    }
}

#[cfg(test)]
mod mcp_integration;
#[cfg(test)]
mod tests;
