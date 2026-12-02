//! Cases from `apps/server/src/scheduledTasks/ScheduledTaskService.test.ts`,
//! `.schedule.test.ts` and `.interval.test.ts`, on a paused tokio clock. Each test names the
//! T3 case it ports. Webhook cases are in `webhook/tests.rs`; managed policy is not
//! built.

use std::{
    path::PathBuf,
    sync::{Arc, Mutex as StdMutex},
    time::Duration,
};

use conn_contract::{ScheduledTask, ScheduledTaskRunStatus, ScheduledTaskThreadMode, to_json};
use conn_engine::BoxFuture;
use jiff::tz::TimeZone;
use serde_json::{Value, json};
use tokio::sync::{Notify, oneshot};

use super::{
    Config, Failure, LaunchRequest, RunEnd, ScheduledTasks, SendError, SendRequest, TaskRunner,
    ThreadShell, UpsertInput,
    schedule::{format_iso, parse_iso},
};
use crate::{
    laravel_app::AppHandle,
    services::{clock::TestClock, secrets::SecretRequests},
};

type Launch =
    Box<dyn Fn(LaunchRequest) -> BoxFuture<'static, Result<String, String>> + Send + Sync>;
type SendFn = Box<dyn Fn(SendRequest) -> BoxFuture<'static, Result<(), SendError>> + Send + Sync>;
type Shell = Box<dyn Fn(String) -> Option<ThreadShell> + Send + Sync>;
type Queued = Box<dyn Fn(String, String) -> bool + Send + Sync>;
type Outcome = Box<dyn Fn(String, String) -> BoxFuture<'static, RunEnd> + Send + Sync>;
type NonGit = Box<dyn Fn(String) -> BoxFuture<'static, bool> + Send + Sync>;

/// `Layer.mock(ThreadLaunchService)` and `Layer.mock(ThreadManagementService)`: each part
/// answers as the test scripts it; an unscripted call fails as an unimplemented mock does.
pub(super) struct Fake {
    pub(super) launch: Launch,
    pub(super) send: SendFn,
    pub(super) shell: Shell,
    pub(super) queued: Queued,
    pub(super) outcome: Outcome,
    pub(super) non_git: NonGit,
}

impl std::fmt::Debug for Fake {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Fake")
    }
}

impl Default for Fake {
    fn default() -> Self {
        Self {
            launch: Box::new(|_| Box::pin(async { Err("synthetic dispatch failure".to_owned()) })),
            send: Box::new(|_| Box::pin(async { Err(SendError::Other("not scripted".into())) })),
            shell: Box::new(|_| None),
            queued: Box::new(|_, _| false),
            outcome: Box::new(|_, _| Box::pin(async { RunEnd::Unknown })),
            non_git: Box::new(|_| Box::pin(async { false })),
        }
    }
}

impl TaskRunner for Fake {
    fn launch(&self, request: LaunchRequest) -> BoxFuture<'_, Result<String, String>> {
        (self.launch)(request)
    }
    fn send(&self, request: SendRequest) -> BoxFuture<'_, Result<(), SendError>> {
        (self.send)(request)
    }
    fn thread_shell(
        &self,
        thread_id: String,
    ) -> BoxFuture<'_, Result<Option<ThreadShell>, String>> {
        let shell = (self.shell)(thread_id);
        Box::pin(async move { Ok(shell) })
    }
    fn has_queued_occurrence(
        &self,
        task: String,
        thread: String,
    ) -> BoxFuture<'_, Result<bool, String>> {
        let queued = (self.queued)(task, thread);
        Box::pin(async move { Ok(queued) })
    }
    fn run_outcome(&self, thread: String, message: String) -> BoxFuture<'_, RunEnd> {
        (self.outcome)(thread, message)
    }
    fn is_non_git_project(&self, project: String) -> BoxFuture<'_, bool> {
        (self.non_git)(project)
    }
}

pub(super) fn shell(project: &str) -> Option<ThreadShell> {
    Some(ThreadShell {
        project_id: project.to_owned(),
        deleted: false,
        archived: false,
    })
}

pub(super) struct Env {
    pub(super) dir: PathBuf,
    pub(super) clock: TestClock,
    app: tokio::sync::OnceCell<AppHandle>,
}

impl Env {
    pub(super) fn new(name: &str, now: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "conn-scheduled-{name}-{}-{}",
            std::process::id(),
            conn_support::uuid_v4()
        ));
        Self {
            dir,
            clock: TestClock::new(ms(now)),
            app: tokio::sync::OnceCell::new(),
        }
    }

    pub(super) async fn app(&self) -> AppHandle {
        self.app
            .get_or_init(|| async {
                AppHandle::boot_for_paused_test(&self.dir)
                    .await
                    .expect("boot app.sqlite")
            })
            .await
            .clone()
    }

    pub(super) async fn start(&self, fake: Fake, zone: &str, timer: bool) -> ScheduledTasks {
        self.start_with_secrets(fake, zone, timer, None).await
    }

    pub(super) async fn start_with_secrets(
        &self,
        fake: Fake,
        zone: &str,
        timer: bool,
        secret_requests: Option<SecretRequests>,
    ) -> ScheduledTasks {
        let app = self.app().await;
        ScheduledTasks::start(Config {
            app,
            state_dir: self.dir.clone(),
            clock: Arc::new(self.clock.clone()),
            zone: TimeZone::get(zone).expect("zone"),
            runner: Arc::new(fake),
            secret_requests,
            start_timer: timer,
        })
        .await
        .expect("start scheduled tasks")
    }
}

impl Drop for Env {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

pub(super) fn ms(text: &str) -> i64 {
    parse_iso(text).expect("time")
}

pub(super) fn input(extra: Value) -> UpsertInput {
    let mut base = json!({
        "title": "Interval review",
        "prompt": "Review the open pull requests.",
        "enabled": true,
        "schedule": {"type": "interval", "everyMs": 60_000},
        "projectId": "project-interval-duration",
        "workspaceStrategy": {"type": "root"},
        "modelSelection": {"instanceId": "codex", "model": "gpt-5.4"},
        "runtimeMode": "full-access",
        "interactionMode": "default",
    });
    if let (Some(base), Value::Object(extra)) = (base.as_object_mut(), extra) {
        base.extend(extra);
    }
    serde_json::from_value(base).expect("upsert input")
}

pub(super) async fn upsert(service: &ScheduledTasks, extra: Value) -> ScheduledTask {
    service.upsert(input(extra)).await.expect("saved")
}

pub(super) async fn failure(service: &ScheduledTasks, extra: Value) -> String {
    match service.upsert(input(extra)).await {
        Err(Failure::Task(error)) => error.message,
        other => panic!("expected a task error, got {other:?}"),
    }
}

pub(super) async fn tasks(service: &ScheduledTasks) -> Vec<ScheduledTask> {
    service.list().await.tasks.into_iter().flatten().collect()
}

fn next(task: &ScheduledTask) -> Option<&str> {
    task.next_run_at.as_deref()
}

/// `persists elapsed interval $zone from $from`.
#[tokio::test(start_paused = true)]
async fn intervals_persist_elapsed_time_through_pause_resume_and_a_failed_run() {
    for (zone, from, every, expected) in [
        (
            "America/New_York",
            "2026-03-08T06:30:00.000Z",
            7_200_000,
            "2026-03-08T08:30:00.000Z",
        ),
        (
            "America/New_York",
            "2026-11-01T05:30:00.000Z",
            7_200_000,
            "2026-11-01T07:30:00.000Z",
        ),
        (
            "America/New_York",
            "2026-11-01T06:30:00.000Z",
            60_000,
            "2026-11-01T06:31:00.000Z",
        ),
        (
            "UTC",
            "2026-11-01T06:30:00.000Z",
            60_000,
            "2026-11-01T06:31:00.000Z",
        ),
        (
            "Asia/Tokyo",
            "2026-03-08T06:30:00.000Z",
            7_200_000,
            "2026-03-08T08:30:00.000Z",
        ),
    ] {
        let env = Env::new("interval", from);
        let service = env.start(Fake::default(), zone, false).await;
        let created = upsert(
            &service,
            json!({"commandId": "interval-duration", "schedule": {"type": "interval", "everyMs": every}}),
        )
        .await;
        assert_eq!(next(&created), Some(expected), "{zone} created");
        assert_eq!(
            tasks(&service).await[0].next_run_at.as_deref(),
            Some(expected),
            "listed"
        );
        let paused = service
            .set_enabled(&created.id, false)
            .await
            .expect("pause");
        assert_eq!(next(&paused), None, "paused");
        let resumed = service
            .set_enabled(&created.id, true)
            .await
            .expect("resume");
        assert_eq!(next(&resumed), Some(expected), "resumed");
        let ran = service.run_now(&created.id).await.expect("ran");
        assert_eq!(
            ran.task.last_run_status,
            ScheduledTaskRunStatus::Failed,
            "dispatch failed"
        );
        assert_eq!(ran.thread_id, None, "no thread");
        assert_eq!(ran.task.run_count, 1, "counted");
        assert_eq!(next(&ran.task), Some(expected), "rescheduled from now");
        assert_eq!(
            ran.task.last_run_error.as_deref(),
            Some("synthetic dispatch failure"),
            "error kept"
        );
    }
}

/// `keeps fixed-time schedules on the local calendar from $from`.
#[tokio::test(start_paused = true)]
async fn fixed_times_stay_on_the_local_calendar() {
    for (from, expected) in [
        ("2026-03-07T23:30:00.000Z", "2026-03-08T13:00:00.000Z"),
        ("2026-10-31T23:30:00.000Z", "2026-11-01T14:00:00.000Z"),
    ] {
        let env = Env::new("fixed", from);
        let service = env.start(Fake::default(), "America/New_York", false).await;
        let created = upsert(
            &service,
            json!({"commandId": "fixed", "schedule": {"type": "fixed_time", "timeOfDay": "09:00"}}),
        )
        .await;
        assert_eq!(next(&created), Some(expected), "from {from}");
        assert_eq!(
            service.list().await.time_zone.as_deref(),
            Some("America/New_York"),
            "zone"
        );
    }
}

/// `runs a one-time schedule once and rejects past times`. Each launch takes two minutes, so a
/// manual run can start before the run time and end after it.
#[tokio::test(start_paused = true)]
async fn a_one_time_schedule_runs_once_and_refuses_past_times() {
    let env = Env::new("once", "2026-11-01T07:59:00.000Z");
    let fake = Fake {
        launch: Box::new(|_| {
            Box::pin(async {
                tokio::time::sleep(Duration::from_secs(120)).await;
                Err("synthetic".to_owned())
            })
        }),
        ..Fake::default()
    };
    let service = env.start(fake, "UTC", false).await;
    let once = json!({"commandId": "once", "schedule": {"type": "once", "runAt": "2026-11-01T03:00:00-05:00"}});
    let created = upsert(&service, once.clone()).await;
    assert_eq!(
        to_json(&created.schedule),
        json!({"type": "once", "runAt": "2026-11-01T08:00:00.000Z"}),
        "stored as UTC"
    );
    assert_eq!(next(&created), Some("2026-11-01T08:00:00.000Z"));
    let early = service.run_now(&created.id).await.expect("early run");
    assert_eq!(
        next(&early.task),
        Some("2026-11-01T08:00:00.000Z"),
        "an early run keeps it"
    );
    let due = service.run_now(&created.id).await.expect("due run");
    assert_eq!(next(&due.task), None, "used up");
    assert_eq!(tasks(&service).await[0].next_run_at, None, "listed");
    service
        .set_enabled(&created.id, false)
        .await
        .expect("pause");
    let resumed = service
        .set_enabled(&created.id, true)
        .await
        .expect_err("past");
    assert_eq!(
        resumed.message,
        "The run time has passed. Pick a time in the future."
    );
    let mut late = once;
    late["commandId"] = Value::Null;
    late["title"] = json!("Late");
    if let Some(map) = late.as_object_mut() {
        map.remove("commandId");
    }
    assert_eq!(
        failure(&service, late).await,
        "The run time has passed. Pick a time in the future."
    );
}

/// `keeps a one-time run after a restart interrupts an earlier manual run`.
#[tokio::test(start_paused = true)]
async fn a_restart_keeps_a_one_time_run_an_interrupted_manual_run_did_not_use() {
    let env = Env::new("restart-once", "2026-11-01T07:59:00.000Z");
    let service = env.start(Fake::default(), "UTC", false).await;
    let created = upsert(
        &service,
        json!({"commandId": "once-race", "schedule": {"type": "once", "runAt": "2026-11-01T08:00:00Z"}}),
    )
    .await;
    service
        .edit_store(|tasks| {
            for task in tasks {
                task.last_run_status = ScheduledTaskRunStatus::Running;
                task.last_run_at = Some("2026-11-01T07:59:00.000Z".into());
            }
        })
        .await;
    env.clock.set(ms("2026-11-01T08:05:00.000Z"));
    let restarted = env.start(Fake::default(), "UTC", false).await;
    let listed = tasks(&restarted).await;
    assert_eq!(listed[0].id, created.id);
    assert_eq!(listed[0].last_run_status, ScheduledTaskRunStatus::Failed);
    assert_eq!(
        listed[0].last_run_error.as_deref(),
        Some("Run was interrupted by a server restart.")
    );
    assert_eq!(next(&listed[0]), Some("2026-11-01T08:00:00.000Z"));
    assert_eq!(listed[0].run_count, 1, "the interrupted run counts");
}

/// `reports the stored task when the row was replaced during the run`.
#[tokio::test(start_paused = true)]
async fn a_run_reports_the_stored_task_when_its_row_was_replaced() {
    let env = Env::new("replaced", "2026-11-01T07:00:00.000Z");
    let handle: Arc<StdMutex<Option<ScheduledTasks>>> = Arc::default();
    let inner = handle.clone();
    let fake = Fake {
        launch: Box::new(move |_| {
            let service = inner.lock().expect("lock").clone();
            Box::pin(async move {
                if let Some(service) = service {
                    service
                        .edit_store(|tasks| {
                            for task in tasks {
                                task.last_run_status = ScheduledTaskRunStatus::Never;
                                task.last_run_at = None;
                                task.run_count = 0;
                            }
                        })
                        .await;
                }
                Err("synthetic dispatch failure".to_owned())
            })
        }),
        ..Fake::default()
    };
    let service = env.start(fake, "UTC", false).await;
    *handle.lock().expect("lock") = Some(service.clone());
    let created = upsert(
        &service,
        json!({"commandId": "once-race", "schedule": {"type": "once", "runAt": "2026-11-01T08:00:00Z"}}),
    )
    .await;
    let ran = service.run_now(&created.id).await.expect("ran");
    assert_eq!(ran.task.run_count, 0, "the replacement's count");
    assert_eq!(ran.task.last_run_status, ScheduledTaskRunStatus::Never);
}

/// `rejects a stale form save after deletion while preserving explicit-id creates`.
#[tokio::test(start_paused = true)]
async fn a_stale_form_save_after_deletion_is_refused() {
    let env = Env::new("stale", "2026-07-01T09:00:00.000Z");
    let service = env.start(Fake::default(), "UTC", false).await;
    let base = json!({"id": "scheduled-task:edit-after-delete", "title": "Review"});
    let created = upsert(&service, base.clone()).await;
    let edit = json!({"id": "scheduled-task:edit-after-delete", "requireExisting": true, "title": "Edited"});
    assert_eq!(upsert(&service, edit.clone()).await.title, "Edited");
    service.delete(&created.id).await.expect("deleted");
    assert_eq!(failure(&service, edit).await, "Schedule task not found.");
    assert!(tasks(&service).await.is_empty(), "nothing listed");
    assert_eq!(
        upsert(&service, base).await.id,
        created.id,
        "an explicit id creates again"
    );
}

/// `preserves a due run when a save only pads the scheduled hour`.
#[tokio::test(start_paused = true)]
async fn a_padded_hour_keeps_a_due_run() {
    let due = "2026-07-01T13:00:00.000Z"; // 09:00 in New York
    let env = Env::new("padded", "2026-07-01T12:59:59.000Z");
    let service = env.start(Fake::default(), "America/New_York", false).await;
    let created = upsert(
        &service,
        json!({"commandId": "schedule-time-format", "creationSource": "mcp",
               "schedule": {"type": "fixed_time", "timeOfDay": "9:00"}}),
    )
    .await;
    assert_eq!(next(&created), Some(due));
    env.clock.set(ms("2026-07-01T13:00:01.000Z"));
    let update = json!({"id": created.id, "commandId": "schedule-time-format",
                        "schedule": {"type": "fixed_time", "timeOfDay": "09:00"}});
    assert_eq!(
        next(&upsert(&service, update.clone()).await),
        Some(due),
        "kept"
    );
    assert_eq!(
        tasks(&service).await[0].next_run_at.as_deref(),
        Some(due),
        "listed"
    );
    let mut moved = update;
    moved["schedule"]["timeOfDay"] = json!("09:30");
    assert_eq!(
        next(&upsert(&service, moved).await),
        Some("2026-07-01T13:30:00.000Z"),
        "a real change plans again"
    );
}

/// `keeps the task list order when a toggle or edit rewrites updated_at`.
#[tokio::test(start_paused = true)]
async fn toggles_and_edits_keep_the_list_order() {
    let env = Env::new("order", "2026-07-01T09:00:00.000Z");
    let service = env.start(Fake::default(), "UTC", false).await;
    let ids = || async {
        tasks(&service)
            .await
            .into_iter()
            .map(|t| t.id)
            .collect::<Vec<_>>()
    };
    let older = upsert(
        &service,
        json!({"id": "scheduled-task:older", "title": "older"}),
    )
    .await;
    tokio::time::advance(Duration::from_secs(1)).await;
    upsert(
        &service,
        json!({"id": "scheduled-task:newer", "title": "newer"}),
    )
    .await;
    let order = vec![
        "scheduled-task:newer".to_owned(),
        "scheduled-task:older".to_owned(),
    ];
    assert_eq!(ids().await, order);
    tokio::time::advance(Duration::from_secs(1)).await;
    let toggled = service.set_enabled(&older.id, false).await.expect("toggle");
    assert!(toggled.updated_at > older.updated_at, "updated_at moved");
    assert_eq!(ids().await, order, "after a toggle");
    tokio::time::advance(Duration::from_secs(1)).await;
    upsert(
        &service,
        json!({"id": older.id, "requireExisting": true, "title": "Edited", "enabled": false}),
    )
    .await;
    assert_eq!(ids().await, order, "after an edit");
}

/// The thread of `keeps one queued occurrence...`: runs that never start.
#[derive(Default)]
struct BusyThread {
    /// (run id, status, message id, scheduled task id)
    runs: Vec<(String, String, String, String)>,
}

impl BusyThread {
    fn queued_of(&self, task: &str) -> usize {
        self.runs
            .iter()
            .filter(|(_, status, _, of)| status == "queued" && of == task)
            .count()
    }
}

/// `keeps one queued occurrence of a recurring task while its bound thread is busy`.
#[tokio::test(start_paused = true)]
async fn a_busy_bound_thread_holds_one_queued_occurrence() {
    let env = Env::new("busy", "2026-07-01T09:00:00.000Z");
    let thread: Arc<StdMutex<BusyThread>> = Arc::default();
    let (sends, queued) = (thread.clone(), thread.clone());
    let fake = Fake {
        send: Box::new(move |request| {
            if let Ok(mut thread) = sends.lock() {
                let run = format!("run:{}", request.message_id);
                thread.runs.push((
                    run,
                    "queued".into(),
                    request.message_id,
                    request.scheduled_task_id,
                ));
            }
            Box::pin(async { Ok(()) })
        }),
        queued: Box::new(move |task, _| queued.lock().is_ok_and(|t| t.queued_of(&task) > 0)),
        shell: Box::new(|_| shell("project-busy-thread")),
        ..Fake::default()
    };
    let service = env.start(fake, "UTC", false).await;
    let bound = |id: &str, title: &str, schedule: Value| {
        json!({"id": id, "title": title, "prompt": title, "schedule": schedule,
               "projectId": "project-busy-thread", "threadId": "thread:busy"})
    };
    let task = upsert(
        &service,
        bound(
            "scheduled-task:busy-thread",
            "Check progress",
            json!({"type": "interval", "everyMs": 60_000}),
        ),
    )
    .await;
    for _ in 0..3 {
        tokio::time::advance(Duration::from_secs(61)).await;
        service.run_due().await;
    }
    let count = |id: String| {
        let thread = thread.clone();
        move || thread.lock().map_or(0, |t| t.queued_of(&id))
    };
    let occurrences = count(task.id.clone());
    assert_eq!(occurrences(), 1, "one held copy");
    let listed = tasks(&service).await;
    assert!(
        listed[0].next_run_at.as_deref().and_then(parse_iso) > Some(ms("2026-07-01T09:03:03.000Z")),
        "skipped intervals still move on"
    );
    service.run_now(&task.id).await.expect("run now");
    assert_eq!(occurrences(), 2, "Run now is an explicit request");
    if let Ok(mut t) = thread.lock() {
        for run in &mut t.runs {
            run.1 = "running".into();
        }
    }
    tokio::time::advance(Duration::from_secs(61)).await;
    service.run_due().await;
    assert_eq!(occurrences(), 1, "the next interval sends again");
    let once = upsert(
        &service,
        bound(
            "scheduled-task:busy-thread-once",
            "Check once",
            json!({"type": "once", "runAt": "2026-07-01T09:05:00.000Z"}),
        ),
    )
    .await;
    service.run_now(&once.id).await.expect("run now");
    tokio::time::advance(Duration::from_secs(61)).await;
    service.run_due().await;
    assert_eq!(
        count(once.id)(),
        2,
        "a one-time run still sends behind a queued Run now"
    );
}

/// `idle polls still wake for tasks saved later, recorded due times, and beside far-future
/// tasks`: here the timer sleeps until the earliest run and wakes on a save.
#[tokio::test(start_paused = true)]
async fn the_timer_wakes_for_a_task_saved_later_beside_a_far_future_one() {
    let env = Env::new("idle", "2026-07-01T09:00:00.000Z");
    let (tx, rx) = oneshot::channel::<String>();
    let tx = StdMutex::new(Some(tx));
    let fake = Fake {
        launch: Box::new(move |request| {
            if let Some(tx) = tx.lock().ok().and_then(|mut t| t.take()) {
                let _ = tx.send(request.title);
            }
            Box::pin(async { Ok("thread-idle-poll".to_owned()) })
        }),
        ..Fake::default()
    };
    let service = env.start(fake, "UTC", true).await;
    tokio::time::sleep(Duration::from_secs(6)).await;
    upsert(
        &service,
        json!({"title": "Far future", "projectId": "project-idle-poll",
               "schedule": {"type": "interval", "everyMs": 3e14 as i64}}),
    )
    .await;
    let created = upsert(
        &service,
        json!({"title": "Idle poll", "projectId": "project-idle-poll"}),
    )
    .await;
    let started = tokio::time::Instant::now();
    assert_eq!(rx.await.expect("launched"), created.title);
    assert_eq!(
        started.elapsed(),
        Duration::from_secs(60),
        "at its due time, not before"
    );
}

/// `a fixed-time slot missed while the server was off shows on the task`.
#[tokio::test(start_paused = true)]
async fn a_fixed_time_missed_while_off_shows_on_the_task() {
    let env = Env::new("missed", "2026-07-01T12:00:00.000Z"); // 08:00 in New York
    let launches = Arc::new(StdMutex::new(0));
    let fake = |launches: Arc<StdMutex<i32>>| Fake {
        launch: Box::new(move |_| {
            if let Ok(mut n) = launches.lock() {
                *n += 1;
            }
            Box::pin(async { Ok("thread-missed-slot".to_owned()) })
        }),
        ..Fake::default()
    };
    let first = env
        .start(fake(launches.clone()), "America/New_York", false)
        .await;
    let task = upsert(
        &first,
        json!({"title": "Morning bookkeeping", "prompt": "Update yesterday's notes.",
               "projectId": "project-missed-slot", "schedule": {"type": "fixed_time", "timeOfDay": "09:00"}}),
    )
    .await;
    first.run_now(&task.id).await.expect("manual run");
    // The server is off across the 09:00 slot and comes back at 09:30.
    env.clock.set(ms("2026-07-01T13:30:00.000Z"));
    let second = env
        .start(fake(launches.clone()), "America/New_York", true)
        .await;
    tokio::time::sleep(Duration::from_secs(6)).await;
    let listed = tasks(&second).await;
    assert_eq!(listed[0].id, task.id);
    assert_eq!(
        *launches.lock().expect("lock"),
        1,
        "the missed slot did not run"
    );
    assert_eq!(
        next(&listed[0]),
        Some("2026-07-02T13:00:00.000Z"),
        "the next day's slot"
    );
    assert_eq!(listed[0].last_run_status, ScheduledTaskRunStatus::Failed);
    assert_eq!(
        listed[0].last_run_error.as_deref(),
        Some("Missed a scheduled run because the server was not running at that time.")
    );
}

/// `a run made while the scheduler was busy is not overwritten by its stale missed slot`.
#[tokio::test(start_paused = true)]
async fn a_manual_run_during_a_busy_pass_is_not_overwritten_by_a_stale_missed_slot() {
    let env = Env::new("stale-slot", "2026-07-01T10:00:00.000Z"); // 06:00 in New York
    let slow_started = Arc::new(Notify::new());
    let release = Arc::new(Notify::new());
    let last = Arc::new(Notify::new());
    let fake = |slow_started: Arc<Notify>, release: Arc<Notify>, last: Arc<Notify>| Fake {
        launch: Box::new(move |request| {
            let (slow_started, release, last) =
                (slow_started.clone(), release.clone(), last.clone());
            Box::pin(async move {
                match request.title.as_str() {
                    "Slow" => {
                        slow_started.notify_one();
                        release.notified().await;
                    }
                    "Last" => last.notify_one(),
                    _ => {}
                }
                Ok(format!("thread-{}", request.title))
            })
        }),
        ..Fake::default()
    };
    let first = env
        .start(
            fake(slow_started.clone(), release.clone(), last.clone()),
            "America/New_York",
            false,
        )
        .await;
    let save = |title: &str, schedule: Value| json!({"title": title, "prompt": "Update the notes.", "projectId": "project-stale-slot", "schedule": schedule});
    upsert(
        &first,
        save("Slow", json!({"type": "interval", "everyMs": 3_600_000})),
    )
    .await;
    let morning = upsert(
        &first,
        save(
            "Morning",
            json!({"type": "fixed_time", "timeOfDay": "08:00"}),
        ),
    )
    .await;
    upsert(
        &first,
        save("Last", json!({"type": "interval", "everyMs": 9_000_000})),
    )
    .await;
    // Due at 07:00, 08:00 and 08:30; the server is off until 09:30.
    env.clock.set(ms("2026-07-01T13:30:00.000Z"));
    let second = env
        .start(
            fake(slow_started.clone(), release.clone(), last.clone()),
            "America/New_York",
            true,
        )
        .await;
    slow_started.notified().await;
    second.run_now(&morning.id).await.expect("manual run");
    release.notify_one();
    last.notified().await;
    let morning = tasks(&second)
        .await
        .into_iter()
        .find(|t| t.id == morning.id)
        .expect("morning");
    assert_eq!(morning.last_run_status, ScheduledTaskRunStatus::Succeeded);
    assert_eq!(morning.last_run_error, None);
    assert_eq!(
        next(&morning),
        Some("2026-07-02T12:00:00.000Z"),
        "tomorrow 08:00"
    );
}

/// `releases interrupted runs on startup and still executes due tasks`: corrupt rows cannot
/// be stored here, so the cases are the running rows, a huge interval and a bad due time.
#[tokio::test(start_paused = true)]
async fn startup_releases_interrupted_runs_and_runs_due_tasks() {
    let now = "2026-09-09T12:00:00.000Z";
    let env = Env::new("startup", now);
    let row = |id: &str, next: &str, status: &str, every: i64| {
        json!({
            "id": id, "title": id, "prompt": "p", "enabled": true,
            "schedule": {"type": "interval", "everyMs": every},
            "projectId": "project", "threadId": null, "threadMode": "new_thread",
            "workspaceStrategy": {"type": "root"},
            "modelSelection": {"instanceId": "codex", "model": "gpt-5.4"},
            "runtimeMode": "full-access", "interactionMode": "default",
            "createdBy": "user", "creationSource": "web",
            "createdAt": now, "updatedAt": now, "nextRunAt": next, "lastRunAt": null,
            "lastRunStatus": status, "lastRunError": null, "runCount": 0,
        })
    };
    let huge = 9_000_000_000_000_000_i64;
    let rows = vec![
        row("stuck-valid", now, "running", 60_000),
        row("stuck-huge", now, "running", huge),
        row("due-bad-date", "", "never", 60_000),
        row("due-healthy", now, "never", 60_000),
        row("due-huge", now, "never", huge),
        row("due-second", now, "never", 60_000),
    ];
    std::fs::create_dir_all(&env.dir).expect("dir");
    std::fs::write(
        env.dir.join("scheduled-tasks.json"),
        json!({"version": 1, "tasks": rows}).to_string(),
    )
    .expect("seed");
    env.clock.set(ms(now) + 1_000);
    let launches = Arc::new(StdMutex::new(0));
    let counted = launches.clone();
    let fake = Fake {
        launch: Box::new(move |_| {
            if let Ok(mut n) = counted.lock() {
                *n += 1;
            }
            Box::pin(async { Err("test launch failure".to_owned()) })
        }),
        ..Fake::default()
    };
    let service = env.start(fake, "UTC", true).await;
    tokio::time::sleep(Duration::from_secs(1)).await;
    let by_id =
        |id: &str, all: &[ScheduledTask]| all.iter().find(|t| t.id == id).cloned().expect(id);
    let all = tasks(&service).await;
    for id in ["stuck-valid", "stuck-huge"] {
        let task = by_id(id, &all);
        assert_eq!(task.last_run_status, ScheduledTaskRunStatus::Failed, "{id}");
        assert_eq!(
            task.last_run_error.as_deref(),
            Some("Run was interrupted by a server restart."),
            "{id}"
        );
        assert_eq!(task.run_count, 1, "{id}");
    }
    assert!(
        by_id("stuck-valid", &all).next_run_at.is_some(),
        "planned again"
    );
    assert_eq!(by_id("stuck-huge", &all).next_run_at, None, "no next run");
    for id in ["due-healthy", "due-huge", "due-second"] {
        let task = by_id(id, &all);
        assert_eq!(task.last_run_status, ScheduledTaskRunStatus::Failed, "{id}");
        assert!(
            task.last_run_error
                .as_deref()
                .is_some_and(|e| e.contains("test launch failure")),
            "{id}"
        );
        assert_eq!(task.run_count, 1, "{id}");
    }
    assert_eq!(by_id("due-huge", &all).next_run_at, None);
    let bad = by_id("due-bad-date", &all);
    assert_eq!(
        (bad.last_run_status, bad.run_count),
        (ScheduledTaskRunStatus::Never, 0),
        "skipped"
    );
    assert_eq!(*launches.lock().expect("lock"), 3, "three due runs");
}

/// `thread cleanup notifies subscribers and a finishing run cannot recreate the task`.
#[tokio::test(start_paused = true)]
async fn thread_cleanup_during_a_run_removes_the_task_for_good() {
    let env = Env::new("cleanup", "2026-07-01T09:00:00.000Z");
    let started = Arc::new(Notify::new());
    let release = Arc::new(Notify::new());
    let (s, r) = (started.clone(), release.clone());
    let fake = Fake {
        send: Box::new(move |_| {
            let (s, r) = (s.clone(), r.clone());
            Box::pin(async move {
                s.notify_one();
                r.notified().await;
                Err(SendError::Other("test dispatch failure".into()))
            })
        }),
        shell: Box::new(|_| shell("project:test")),
        ..Fake::default()
    };
    let service = env.start(fake, "UTC", false).await;
    let task = upsert(
        &service,
        json!({"id": "task:deleted-during-run", "projectId": "project:test", "threadId": "thread:deleted-during-run"}),
    )
    .await;
    let mut updates = service.subscribe();
    assert_eq!(updates.recv().await.expect("first").tasks.len(), 1);
    let runner = service.clone();
    let id = task.id.clone();
    let run = tokio::spawn(async move { runner.run_now(&id).await });
    started.notified().await;
    let refused = service.run_now(&task.id).await.expect_err("busy");
    assert_eq!(refused.message, "Schedule task is already running.");
    service
        .delete_for_thread("thread:deleted-during-run")
        .await
        .expect("cleanup");
    loop {
        let list = updates.recv().await.expect("update");
        if list.tasks.is_empty() {
            break;
        }
    }
    release.notify_one();
    let _ = run.await.expect("joined");
    assert!(tasks(&service).await.is_empty(), "not recreated");
}

/// `a run that ends $status after its message was accepted records it`.
#[tokio::test(start_paused = true)]
async fn a_run_that_fails_after_its_message_was_accepted_records_it() {
    let env = Env::new("outcome", "2026-07-01T09:00:00.000Z");
    let ended = Arc::new(Notify::new());
    let e = ended.clone();
    let fake = Fake {
        send: Box::new(|_| Box::pin(async { Ok(()) })),
        shell: Box::new(|_| shell("project:test")),
        outcome: Box::new(move |_, _| {
            let e = e.clone();
            Box::pin(async move {
                e.notified().await;
                RunEnd::Failed("Weekly usage limit reached".to_owned())
            })
        }),
        ..Fake::default()
    };
    let service = env.start(fake, "UTC", false).await;
    let task = upsert(
        &service,
        json!({"id": "task:quota", "projectId": "project:test", "threadId": "thread:quota"}),
    )
    .await;
    let ran = service.run_now(&task.id).await.expect("ran");
    assert_eq!(
        ran.task.last_run_status,
        ScheduledTaskRunStatus::Succeeded,
        "dispatched"
    );
    let mut updates = service.subscribe();
    ended.notify_one();
    loop {
        let list = updates.recv().await.expect("update");
        let current = list
            .tasks
            .into_iter()
            .flatten()
            .find(|t| t.id == task.id)
            .expect("task");
        if current.last_run_status == ScheduledTaskRunStatus::Failed {
            assert_eq!(
                current.last_run_error.as_deref(),
                Some("Weekly usage limit reached")
            );
            assert_eq!(current.run_count, 1);
            break;
        }
    }
}

/// A fake whose bound sends succeed and whose run ends as `end` once `ended` is notified;
/// `read` is notified after the outcome was read.
fn ending_run(end: RunEnd, ended: Arc<Notify>, read: Arc<Notify>) -> Fake {
    Fake {
        send: Box::new(|_| Box::pin(async { Ok(()) })),
        shell: Box::new(|_| shell("project:test")),
        outcome: Box::new(move |_, _| {
            let (end, ended, read) = (end.clone(), ended.clone(), read.clone());
            Box::pin(async move {
                ended.notified().await;
                read.notify_one();
                end
            })
        }),
        ..Fake::default()
    }
}

/// `a one-time task is removed once its turn completes` (`ScheduledTaskService.test.ts:512`);
/// the store keeps it removed after a restart.
#[tokio::test(start_paused = true)]
async fn a_one_time_task_is_removed_once_its_turn_completes() {
    let env = Env::new("once-spent", "2026-11-01T07:00:00.000Z");
    let (ended, read) = (Arc::new(Notify::new()), Arc::new(Notify::new()));
    let service = env
        .start(
            ending_run(RunEnd::Completed, ended.clone(), read.clone()),
            "UTC",
            false,
        )
        .await;
    let task = upsert(
        &service,
        json!({"id": "task:once", "projectId": "project:test", "threadId": "thread:once",
               "schedule": {"type": "once", "runAt": "2026-11-01T07:01:00.000Z"}}),
    )
    .await;
    env.clock.set(ms("2026-11-01T07:02:00.000Z"));
    let ran = service.run_now(&task.id).await.expect("ran");
    // The dispatch alone keeps it: the turn can still fail.
    assert_eq!(ran.task.last_run_status, ScheduledTaskRunStatus::Succeeded);
    assert_eq!(next(&ran.task), None);
    assert_eq!(tasks(&service).await.len(), 1, "kept until the turn ends");
    let mut updates = service.subscribe();
    ended.notify_one();
    // The paused clock runs on when nothing is left to do, so a task that stays fails here.
    tokio::time::timeout(Duration::from_secs(60), async {
        loop {
            let list = updates.recv().await.expect("update");
            if list.tasks.iter().flatten().all(|t| t.id != task.id) {
                break;
            }
        }
    })
    .await
    .expect("the spent task is removed");
    drop(read);
    drop(service);
    let reopened = env.start(Fake::default(), "UTC", false).await;
    assert!(tasks(&reopened).await.is_empty(), "removed from the store");
}

/// `a paused one-time task run by hand before its time is kept`
/// (`ScheduledTaskService.test.ts:583`), and a due run whose turn fails is kept with its error.
#[tokio::test(start_paused = true)]
async fn a_one_time_task_run_early_or_failed_is_kept() {
    let env = Env::new("once-kept", "2026-11-01T07:00:00.000Z");
    let (ended, read) = (Arc::new(Notify::new()), Arc::new(Notify::new()));
    let service = env
        .start(
            ending_run(RunEnd::Completed, ended.clone(), read.clone()),
            "UTC",
            false,
        )
        .await;
    let task = upsert(
        &service,
        json!({"id": "task:paused-once", "projectId": "project:test", "threadId": "thread:once",
               "schedule": {"type": "once", "runAt": "2026-11-01T08:00:00.000Z"}}),
    )
    .await;
    service.set_enabled(&task.id, false).await.expect("pause");
    service.run_now(&task.id).await.expect("ran");
    ended.notify_one();
    read.notified().await;
    tokio::time::advance(Duration::from_secs(1)).await;
    let kept = service
        .find(&task.id)
        .await
        .expect("an early run keeps the task");
    assert_eq!(kept.run_count, 1);
    drop(service);

    // An edit while the due run is out moves the task on: its completion keeps the new time.
    let env = Env::new("once-edited", "2026-11-01T07:00:00.000Z");
    let (ended, read) = (Arc::new(Notify::new()), Arc::new(Notify::new()));
    let service = env
        .start(
            ending_run(RunEnd::Completed, ended.clone(), read.clone()),
            "UTC",
            false,
        )
        .await;
    let edit = json!({"id": "task:edited-once", "projectId": "project:test",
                      "threadId": "thread:once",
                      "schedule": {"type": "once", "runAt": "2026-11-01T07:01:00.000Z"}});
    let task = upsert(&service, edit.clone()).await;
    env.clock.set(ms("2026-11-01T07:02:00.000Z"));
    service.run_now(&task.id).await.expect("ran");
    let mut later = edit;
    later["schedule"]["runAt"] = json!("2026-11-02T07:00:00.000Z");
    upsert(&service, later).await;
    ended.notify_one();
    read.notified().await;
    tokio::time::advance(Duration::from_secs(1)).await;
    let kept = service
        .find(&task.id)
        .await
        .expect("an edited task is kept");
    assert_eq!(next(&kept), Some("2026-11-02T07:00:00.000Z"));
    drop(service);

    let env = Env::new("once-failed", "2026-11-01T07:00:00.000Z");
    let (ended, read) = (Arc::new(Notify::new()), Arc::new(Notify::new()));
    let service = env
        .start(
            ending_run(
                RunEnd::Failed("The run failed.".into()),
                ended.clone(),
                read.clone(),
            ),
            "UTC",
            false,
        )
        .await;
    let task = upsert(
        &service,
        json!({"id": "task:failed-once", "projectId": "project:test", "threadId": "thread:once",
               "schedule": {"type": "once", "runAt": "2026-11-01T07:01:00.000Z"}}),
    )
    .await;
    env.clock.set(ms("2026-11-01T07:02:00.000Z"));
    service.run_now(&task.id).await.expect("ran");
    let mut updates = service.subscribe();
    ended.notify_one();
    let kept = loop {
        let list = updates.recv().await.expect("update");
        let current = list.tasks.into_iter().flatten().find(|t| t.id == task.id);
        let current = current.expect("a failed run keeps the task");
        if current.last_run_status == ScheduledTaskRunStatus::Failed {
            break current;
        }
    };
    assert_eq!(kept.last_run_error.as_deref(), Some("The run failed."));
    drop(read);
}

/// `a bound run follows its thread when promotion moves it mid-send`.
#[tokio::test(start_paused = true)]
async fn a_bound_run_follows_its_thread_to_another_project() {
    let env = Env::new("follow", "2026-07-01T09:00:00.000Z");
    let sends: Arc<StdMutex<Vec<(String, String)>>> = Arc::default();
    let shells = Arc::new(StdMutex::new(vec![
        "project:promoted",
        "project:scratch",
        "project:promoted",
    ]));
    let recorded = sends.clone();
    let fake = Fake {
        send: Box::new(move |request| {
            let attempts = recorded.lock().map_or(0, |mut all| {
                all.push((request.project_id.clone(), request.command_id.clone()));
                all.len()
            });
            Box::pin(async move {
                if attempts < 3 {
                    Err(SendError::ThreadNotFound {
                        project_id: request.project_id,
                        thread_id: request.thread_id,
                    })
                } else {
                    Ok(())
                }
            })
        }),
        shell: Box::new(move |_| {
            let project = shells
                .lock()
                .ok()
                .and_then(|mut all| (!all.is_empty()).then(|| all.remove(0)));
            shell(project.unwrap_or("project:promoted"))
        }),
        ..Fake::default()
    };
    let service = env.start(fake, "UTC", false).await;
    let task = upsert(
        &service,
        json!({"id": "task:promoted-during-run", "projectId": "project:promoted",
               "threadId": "thread:promoted-during-run"}),
    )
    .await;
    let ran = service.run_now(&task.id).await.expect("ran");
    assert_eq!(ran.thread_id.as_deref(), Some("thread:promoted-during-run"));
    let attempts = sends.lock().expect("lock").clone();
    let projects: Vec<&str> = attempts.iter().map(|(p, _)| p.as_str()).collect();
    assert_eq!(
        projects,
        ["project:promoted", "project:scratch", "project:promoted"]
    );
    assert!(
        attempts.iter().all(|(_, c)| *c == attempts[0].1),
        "one command id"
    );
}

/// `a first run whose thread was deleted before it bound removes the task`.
#[tokio::test(start_paused = true)]
async fn a_first_run_whose_thread_was_deleted_before_binding_removes_the_task() {
    let env = Env::new("deleted-bind", "2026-07-01T09:00:00.000Z");
    let fake = Fake {
        launch: Box::new(|_| Box::pin(async { Ok("thread:deleted".to_owned()) })),
        shell: Box::new(|_| {
            Some(ThreadShell {
                project_id: "project:test".into(),
                deleted: true,
                archived: false,
            })
        }),
        ..Fake::default()
    };
    let service = env.start(fake, "UTC", false).await;
    let task = upsert(
        &service,
        json!({"id": "task:thread-deleted-mid-launch", "projectId": "project:test", "threadMode": "continue"}),
    )
    .await;
    service.run_now(&task.id).await.expect("ran");
    assert!(tasks(&service).await.is_empty(), "removed");
}

/// `a first run never binds its thread to a task $change`.
#[tokio::test(start_paused = true)]
async fn a_first_run_never_binds_to_a_recreated_or_moved_task() {
    for change in ["recreated", "moved"] {
        let env = Env::new("rebind", "2026-07-01T09:00:00.000Z");
        let launching = Arc::new(Notify::new());
        let proceed = Arc::new(Notify::new());
        let (l, p) = (launching.clone(), proceed.clone());
        let fake = Fake {
            launch: Box::new(move |_| {
                let (l, p) = (l.clone(), p.clone());
                Box::pin(async move {
                    l.notify_one();
                    p.notified().await;
                    Ok("thread:old-generation".to_owned())
                })
            }),
            ..Fake::default()
        };
        let service = env.start(fake, "UTC", false).await;
        let base = json!({"id": "task:recreated-mid-launch", "projectId": "project:test", "threadMode": "continue"});
        upsert(&service, base.clone()).await;
        let runner = service.clone();
        let run = tokio::spawn(async move { runner.run_now("task:recreated-mid-launch").await });
        launching.notified().await;
        if change == "recreated" {
            service
                .delete("task:recreated-mid-launch")
                .await
                .expect("deleted");
            tokio::time::advance(Duration::from_secs(1)).await;
            upsert(&service, base).await;
        } else {
            let mut moved = base;
            moved["projectId"] = json!("project:moved");
            upsert(&service, moved).await;
        }
        proceed.notify_one();
        let _ = run.await.expect("joined");
        let replacement = tasks(&service).await.into_iter().next().expect("task");
        assert_eq!(replacement.thread_id, None, "{change}");
    }
}

/// `checks a task's destination thread only when the destination changes`.
#[tokio::test(start_paused = true)]
async fn the_destination_thread_is_checked_only_when_it_changes() {
    let env = Env::new("destination", "2026-07-01T09:00:00.000Z");
    let archived = Arc::new(StdMutex::new(false));
    let flag = archived.clone();
    let fake = Fake {
        shell: Box::new(move |thread| {
            let make = |project: &str, deleted, archived| {
                Some(ThreadShell {
                    project_id: project.into(),
                    deleted,
                    archived,
                })
            };
            match thread.as_str() {
                "thread:destination" => make("project:test", false, *flag.lock().expect("lock")),
                "thread:archived" => make("project:test", false, true),
                "thread:deleted" => make("project:test", true, false),
                "thread:other-project" => make("project:other", false, false),
                _ => None,
            }
        }),
        ..Fake::default()
    };
    let app = env.app().await;
    let answered = crate::services::secrets::tests::answered_reference(
        app,
        &env.dir,
        "project:test",
        "s3cret",
    )
    .await;
    let (secrets, reference) = (answered.service.clone(), answered.reference.clone());
    let service = env
        .start_with_secrets(fake, "UTC", false, Some(secrets.clone()))
        .await;
    let save = |thread: &str| json!({"id": "task:destination", "projectId": "project:test", "threadId": thread});
    let signed = |thread: &str, id: &str| {
        json!({"id": id, "projectId": "project:test", "threadId": thread,
               "schedule": {"type": "webhook", "signature": {"header": "x-signature", "encoding": "hex", "prefix": "", "secretRef": reference}}})
    };
    let unspent = async || {
        secrets
            .saved_ref("thread", "item")
            .await
            .expect("read")
            .is_some()
    };
    for (thread, message) in [
        ("thread:missing", "That thread no longer exists."),
        ("thread:deleted", "That thread no longer exists."),
        (
            "thread:archived",
            "That thread is archived. Unarchive it or pick another destination.",
        ),
        (
            "thread:other-project",
            "That thread belongs to a different project.",
        ),
    ] {
        assert_eq!(failure(&service, save(thread)).await, message, "{thread}");
        // A rejected save must not burn a one-shot secret.
        assert_eq!(
            failure(&service, signed(thread, "task:destination")).await,
            message,
            "{thread} with a secretRef"
        );
        assert!(unspent().await, "{thread} left the reference usable");
    }
    // A malformed signature encoding is refused as input before the destination is read.
    let mut malformed = signed("thread:missing", "task:destination");
    malformed["schedule"]["signature"]["encoding"] = json!("rot13");
    assert!(
        matches!(
            service.upsert(input(malformed)).await,
            Err(Failure::Invalid(message)) if message.starts_with("Invalid schedule")
        ),
        "the encoding error comes first"
    );
    assert!(
        unspent().await,
        "a malformed save left the reference usable"
    );
    // A blank secretRef is refused as input too (T3's `SecretRef` is trimmed and non-blank).
    let mut blank = signed("thread:missing", "task:destination");
    blank["schedule"]["signature"]["secretRef"] = json!(" ");
    assert!(
        matches!(
            service.upsert(input(blank)).await,
            Err(Failure::Invalid(message)) if message.starts_with("Invalid schedule")
        ),
        "a blank secretRef is invalid input"
    );
    // A task write that fails puts the spent reference back.
    set_fail_writes(&service, true);
    let unwritten = failure(&service, signed("thread:destination", "task:signed")).await;
    set_fail_writes(&service, false);
    assert_eq!(unwritten, "Could not save schedule task.");
    assert!(unspent().await, "a failed write left the reference usable");
    assert!(tasks(&service).await.is_empty());
    // The retry with a valid destination spends it once.
    let retried = upsert(&service, signed("thread:destination", "task:signed")).await;
    assert_eq!(retried.thread_id.as_deref(), Some("thread:destination"));
    assert!(retried.webhook.as_ref().is_some_and(|w| w.has_secret));
    assert!(!unspent().await, "spent by the save");
    assert_eq!(
        failure(&service, signed("thread:destination", "task:third-use")).await,
        "That secretRef was already used or does not exist. Ask the user again with request_secret."
    );
    upsert(&service, save("thread:destination")).await;
    *archived.lock().expect("lock") = true;
    assert_eq!(
        upsert(&service, save("thread:destination"))
            .await
            .thread_id
            .as_deref(),
        Some("thread:destination"),
        "a thread archived later stays editable"
    );
    // So does the signed task bound to it, which keeps its stored secret.
    let mut edited = save("thread:destination");
    edited["id"] = json!("task:signed");
    edited["schedule"] = json!({"type": "webhook", "signature": {"header": "x-signature", "encoding": "hex", "prefix": ""}});
    let edited = upsert(&service, edited).await;
    assert_eq!(edited.thread_id.as_deref(), Some("thread:destination"));
    assert!(edited.webhook.as_ref().is_some_and(|w| w.has_secret));
    let ids: Vec<String> = tasks(&service).await.into_iter().map(|t| t.id).collect();
    assert_eq!(ids, ["task:destination", "task:signed"]);
}

/// Holds a store write until the test releases it.
#[derive(Debug)]
pub(super) struct WriteGate {
    reached: oneshot::Sender<()>,
    release: oneshot::Receiver<()>,
}

impl WriteGate {
    pub(super) async fn hold(self) {
        let _ = self.reached.send(());
        let _ = self.release.await;
    }
}

/// Pauses the service's next store write: the first receiver fires when the write is
/// reached, and the sender lets it go on.
fn pause_next_write(service: &ScheduledTasks) -> (oneshot::Receiver<()>, oneshot::Sender<()>) {
    let (reached, at_write) = oneshot::channel();
    let (go, release) = oneshot::channel();
    *service.inner.write_gate.lock().expect("lock") = Some(WriteGate { reached, release });
    (at_write, go)
}

fn set_fail_writes(service: &ScheduledTasks, fail: bool) {
    service
        .inner
        .fail_writes
        .store(fail, std::sync::atomic::Ordering::Release);
}

/// A service whose store can resolve `thread:destination`, and a one-use reference to
/// `s3cret` in `project:test`.
async fn signed_service(
    name: &str,
) -> (
    Env,
    ScheduledTasks,
    crate::services::secrets::tests::Answered,
) {
    let env = Env::new(name, "2026-07-01T09:00:00.000Z");
    let fake = Fake {
        shell: Box::new(|thread| {
            (thread == "thread:destination").then(|| ThreadShell {
                project_id: "project:test".into(),
                deleted: false,
                archived: false,
            })
        }),
        ..Fake::default()
    };
    let app = env.app().await;
    let answered = crate::services::secrets::tests::answered_reference(
        app,
        &env.dir,
        "project:test",
        "s3cret",
    )
    .await;
    let service = env
        .start_with_secrets(fake, "UTC", false, Some(answered.service.clone()))
        .await;
    (env, service, answered)
}

fn signed_save(reference: &str, id: &str) -> UpsertInput {
    input(
        json!({"id": id, "projectId": "project:test", "threadId": "thread:destination",
        "schedule": {"type": "webhook", "signature": {"header": "x-signature", "encoding": "hex", "prefix": "", "secretRef": reference}}}),
    )
}

/// The reference is usable until a save's task write lands: the retry binds the secret and
/// spends the reference, once.
async fn retry_spends_it_once(
    service: &ScheduledTasks,
    answered: &crate::services::secrets::tests::Answered,
) {
    let unspent = async || {
        answered
            .service
            .saved_ref("thread", "item")
            .await
            .expect("read")
            .is_some()
    };
    assert!(unspent().await, "the reference stays usable");
    let task = service
        .upsert(signed_save(&answered.reference, "task:signed"))
        .await
        .expect("the retry saves");
    assert!(task.webhook.as_ref().is_some_and(|w| w.has_secret));
    assert_eq!(
        service
            .get_credentials(&task.id)
            .and_then(|c| c.secret)
            .as_deref(),
        Some("s3cret"),
        "the retry bound the saved value"
    );
    assert!(!unspent().await, "spent by the retry");
    assert_eq!(
        service
            .upsert(signed_save(&answered.reference, "task:third-use"))
            .await
            .map_err(|e| e.to_string()),
        Err(
            "That secretRef was already used or does not exist. Ask the user again with request_secret."
                .to_owned()
        )
    );
}

/// A second answer and a consume of the same reference wait while a save holds it. The
/// save's write fails, so the reference still holds the value the save read: the racing
/// consume gets it once, and it never comes back.
#[tokio::test(start_paused = true)]
async fn a_second_answer_and_a_consume_wait_for_a_save_of_the_same_reference() {
    let (_env, service, answered) = signed_service("claim-race").await;
    let answered = Arc::new(answered);
    let reference = answered.reference.clone();
    let (at_write, go) = pause_next_write(&service);
    let saving = tokio::spawn({
        let service = service.clone();
        let save = signed_save(&reference, "task:signed");
        async move { service.upsert(save).await }
    });
    at_write.await.expect("the save reached its write");
    set_fail_writes(&service, true);
    let mut again = tokio::spawn({
        let answered = answered.clone();
        async move { answered.answer_again("second").await }
    });
    let mut consumer = tokio::spawn({
        let (secrets, reference) = (answered.service.clone(), reference.clone());
        async move { secrets.consume(&reference, "project:test").await }
    });
    let waits = Duration::from_secs(60);
    assert!(
        tokio::time::timeout(waits, &mut again).await.is_err(),
        "a second answer waits for the save"
    );
    assert!(
        tokio::time::timeout(waits, &mut consumer).await.is_err(),
        "a consume waits for the save"
    );
    go.send(()).expect("release");
    let saved = saving.await.expect("join");
    set_fail_writes(&service, false);
    assert_eq!(
        saved.map_err(|e| e.to_string()),
        Err("Could not save schedule task.".to_owned())
    );
    again.await.expect("join").expect("answered");
    assert_eq!(
        consumer.await.expect("join").map_err(|e| e.0),
        Ok("s3cret".to_owned()),
        "the consume got the value the failed save left"
    );
    let drained = answered
        .service
        .consume(&reference, "project:test")
        .await
        .map_err(|e| e.0);
    assert_ne!(
        drained,
        Ok("s3cret".to_owned()),
        "a spent value never comes back"
    );
}

/// A caller that drops the save while its task write is pending (a WebSocket disconnect)
/// leaves the reference usable.
#[tokio::test(start_paused = true)]
async fn a_save_dropped_during_its_write_leaves_the_reference_usable() {
    let (_env, service, answered) = signed_service("claim-dropped").await;
    let (at_write, _go) = pause_next_write(&service);
    let saving = tokio::spawn({
        let service = service.clone();
        let save = signed_save(&answered.reference, "task:signed");
        async move { service.upsert(save).await }
    });
    at_write.await.expect("the save reached its write");
    saving.abort();
    assert!(saving.await.is_err_and(|e| e.is_cancelled()));
    assert!(tasks(&service).await.is_empty());
    retry_spends_it_once(&service, &answered).await;
}

/// A task write that fails while the secret store cannot be written either (a full disk)
/// leaves the reference usable, and the retry spends it once.
#[tokio::test(start_paused = true)]
async fn a_failed_write_with_a_read_only_store_leaves_the_reference_usable() {
    let (_env, service, answered) = signed_service("claim-read-only").await;
    let (at_write, go) = pause_next_write(&service);
    let saving = tokio::spawn({
        let service = service.clone();
        let save = signed_save(&answered.reference, "task:signed");
        async move { service.upsert(save).await }
    });
    at_write.await.expect("the save reached its write");
    set_fail_writes(&service, true);
    go.send(()).expect("release");
    let saved = saving.await.expect("join");
    set_fail_writes(&service, false);
    assert_eq!(
        saved.map_err(|e| e.to_string()),
        Err("Could not save schedule task.".to_owned())
    );
    assert!(tasks(&service).await.is_empty());
    retry_spends_it_once(&service, &answered).await;
}

/// `a run interrupted right after it reserves the task does not block the next run`, and
/// the T3 server's `onError`: a caller that stops waiting stops the run, which is recorded as
/// failed with T3's interrupt text, and the task is free for the next run.
#[tokio::test(start_paused = true)]
async fn a_caller_that_stops_waiting_stops_the_run_and_records_a_failure() {
    let env = Env::new("interrupted", "2026-07-01T09:00:00.000Z");
    let launches = Arc::new(StdMutex::new(0));
    let finished = Arc::new(StdMutex::new(0));
    let (counted, done) = (launches.clone(), finished.clone());
    let fake = Fake {
        launch: Box::new(move |_| {
            if let Ok(mut n) = counted.lock() {
                *n += 1;
            }
            let done = done.clone();
            Box::pin(async move {
                tokio::time::sleep(Duration::from_secs(1)).await;
                if let Ok(mut n) = done.lock() {
                    *n += 1;
                }
                Ok("thread:launched".to_owned())
            })
        }),
        ..Fake::default()
    };
    let service = env.start(fake, "UTC", false).await;
    let task = upsert(
        &service,
        json!({"id": "task:interrupted-reservation", "projectId": "project:test"}),
    )
    .await;
    let runner = service.clone();
    let id = task.id.clone();
    let first = tokio::spawn(async move { runner.run_now(&id).await });
    while *launches.lock().expect("lock") == 0 {
        tokio::task::yield_now().await;
    }
    first.abort();
    assert!(first.await.expect_err("aborted").is_cancelled());
    tokio::time::sleep(Duration::from_secs(2)).await;
    assert_eq!(
        *finished.lock().expect("lock"),
        0,
        "the launch stopped with its caller"
    );
    let listed = tasks(&service).await;
    assert_eq!(listed[0].last_run_status, ScheduledTaskRunStatus::Failed);
    assert_eq!(
        listed[0].last_run_error.as_deref(),
        Some(super::INTERRUPTED_RUN)
    );
    assert_eq!(listed[0].run_count, 1);
    assert!(listed[0].next_run_at.is_some(), "planned again");
    let second = service.run_now(&task.id).await.expect("second run");
    assert_eq!(second.thread_id.as_deref(), Some("thread:launched"));
    assert_eq!(*launches.lock().expect("lock"), 2);
    assert_eq!(
        tasks(&service).await[0].last_run_status,
        ScheduledTaskRunStatus::Succeeded
    );
}

/// `a fresh-session task launches one thread, then starts each later run fresh in it`.
#[tokio::test(start_paused = true)]
async fn a_fresh_session_task_launches_one_thread_then_starts_each_later_run_fresh_in_it() {
    let env = Env::new("fresh-session", "2026-07-01T09:00:00.000Z");
    let launches = Arc::new(StdMutex::new(0));
    let sends: Arc<StdMutex<Vec<(String, bool)>>> = Arc::default();
    let (counted, sent) = (launches.clone(), sends.clone());
    let fake = Fake {
        launch: Box::new(move |_| {
            if let Ok(mut n) = counted.lock() {
                *n += 1;
            }
            Box::pin(async { Ok("thread:fresh-session-task".to_owned()) })
        }),
        send: Box::new(move |request| {
            if let Ok(mut all) = sent.lock() {
                all.push((request.thread_id.clone(), request.fresh_context));
            }
            Box::pin(async { Ok(()) })
        }),
        shell: Box::new(|_| {
            Some(ThreadShell {
                project_id: "project:test".into(),
                deleted: false,
                archived: false,
            })
        }),
        ..Fake::default()
    };
    let service = env.start(fake, "UTC", false).await;
    let base = json!({"id": "task:fresh-session", "title": "Triage",
        "prompt": "Triage new issues", "projectId": "project:test"});
    let with = |extra: Value| {
        let mut all = base.clone();
        if let (Some(all), Some(extra)) = (all.as_object_mut(), extra.as_object()) {
            all.extend(extra.clone());
        }
        all
    };
    upsert(&service, with(json!({"threadMode": "fresh_session"}))).await;
    let first = service
        .run_now("task:fresh-session")
        .await
        .expect("first run");
    assert_eq!(
        first.thread_id.as_deref(),
        Some("thread:fresh-session-task")
    );
    // A form opened before the first run saves no thread; the binding stays.
    let task = upsert(
        &service,
        with(json!({"threadId": null, "threadMode": "fresh_session"})),
    )
    .await;
    assert_eq!(task.thread_id.as_deref(), Some("thread:fresh-session-task"));
    assert_eq!(
        task.thread_mode,
        Some(ScheduledTaskThreadMode::FreshSession)
    );
    // A client that predates thread modes sends neither; both stay.
    let legacy = upsert(&service, with(json!({"threadId": null}))).await;
    assert_eq!(
        legacy.thread_id.as_deref(),
        Some("thread:fresh-session-task")
    );
    assert_eq!(
        legacy.thread_mode,
        Some(ScheduledTaskThreadMode::FreshSession)
    );
    service
        .run_now("task:fresh-session")
        .await
        .expect("second run");
    assert_eq!(*launches.lock().expect("lock"), 1);
    assert_eq!(
        *sends.lock().expect("lock"),
        [("thread:fresh-session-task".to_owned(), true)]
    );
    // Its thread stays in the old project, so moving the task leaves it for a new one.
    let moved = upsert(
        &service,
        with(json!({"projectId": "project:moved", "threadId": "thread:fresh-session-task"})),
    )
    .await;
    assert_eq!(moved.thread_id, None);
    assert_eq!(
        moved.thread_mode,
        Some(ScheduledTaskThreadMode::FreshSession)
    );
    let unbound = upsert(&service, with(json!({"threadMode": "new_thread"}))).await;
    assert_eq!(unbound.thread_id, None);
}

/// Schedules the contract refuses are defects, as Effect answers a payload that does not
/// decode.
#[tokio::test(start_paused = true)]
async fn invalid_schedules_are_refused() {
    let env = Env::new("refused", "2026-07-01T09:00:00.000Z");
    let service = env.start(Fake::default(), "UTC", false).await;
    assert!(matches!(
        service
            .upsert(input(
                json!({"schedule": {"type": "interval", "everyMs": 1000}})
            ))
            .await,
        Err(Failure::Invalid(_))
    ));
    assert!(matches!(
        service.upsert(input(json!({"title": "   "}))).await,
        Err(Failure::Invalid(_))
    ));
}

/// The store survives a restart, and a run's ids follow T3's command and message id form.
#[tokio::test(start_paused = true)]
async fn the_store_survives_a_restart_and_runs_use_t3_ids() {
    let env = Env::new("ids", "2026-07-01T09:00:00.000Z");
    let seen: Arc<StdMutex<Vec<LaunchRequest>>> = Arc::default();
    let record = seen.clone();
    let fake = Fake {
        launch: Box::new(move |request| {
            if let Ok(mut all) = record.lock() {
                all.push(request);
            }
            Box::pin(async { Ok("thread:new".to_owned()) })
        }),
        ..Fake::default()
    };
    let service = env.start(fake, "UTC", false).await;
    let task = upsert(
        &service,
        json!({"id": "scheduled-task:ids", "createdBy": "agent", "creationSource": "mcp"}),
    )
    .await;
    let ran = service.run_now(&task.id).await.expect("ran");
    assert_eq!(ran.task.thread_id, None, "a new-thread task stays unbound");
    let request = seen
        .lock()
        .expect("lock")
        .first()
        .cloned()
        .expect("launched");
    let started = ms("2026-07-01T09:00:00.000Z");
    assert_eq!(
        request.command_id,
        format!("scheduled-task:scheduled-task:ids:{started}:manual")
    );
    assert_eq!(
        request.message_id,
        format!("scheduled-task-message:scheduled-task:ids:{started}:manual")
    );
    assert_eq!(request.scheduled_task_id, "scheduled-task:ids");
    assert_eq!(
        (request.created_by, request.creation_source),
        (json!("agent"), json!("mcp"))
    );
    let restarted = env.start(Fake::default(), "UTC", false).await;
    let listed = tasks(&restarted).await;
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].run_count, 1);
    assert_eq!(
        listed[0].last_run_at.as_deref(),
        Some(format_iso(started).as_str())
    );
    let stored_count: i64 = env
        .app()
        .await
        .scope(async || -> laravel::Result<i64> {
            let rows = laravel::db::query!("SELECT COUNT(*) AS count FROM scheduled_tasks")
                .select()
                .await?;
            rows[0].try_get("count")
        })
        .await
        .expect("count rows");
    assert_eq!(stored_count, 1);
}

/// Finding 3: a due bound task whose thread holds a queued copy, while the store cannot be
/// written. `reschedule_missed` cannot save, so the row stays due; the timer then waits
/// `STALLED_RETRY` (T3's poll interval) instead of looping with a zero wait.
#[tokio::test(start_paused = true)]
async fn the_timer_waits_when_a_due_task_cannot_be_saved() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    let env = Env::new("stalled-timer", "2026-07-01T09:00:00.000Z");
    let calls = Arc::new(AtomicUsize::new(0));
    let counted = calls.clone();
    let fake = Fake {
        queued: Box::new(move |_, _| {
            counted.fetch_add(1, Ordering::SeqCst);
            true
        }),
        shell: Box::new(|_| shell("project-spin")),
        ..Fake::default()
    };
    let service = env.start(fake, "UTC", true).await;
    upsert(
        &service,
        json!({"id": "task:spin", "projectId": "project-spin", "threadId": "thread:spin"}),
    )
    .await;
    set_fail_writes(&service, true);
    clock_jumps::ready(&service).await;
    clock_jumps::advance(&service, Duration::from_secs(61)).await;
    let at_once = calls.load(Ordering::SeqCst);
    for _ in 0..12 {
        clock_jumps::advance(&service, Duration::from_secs(5)).await;
    }
    let after_a_minute = calls.load(Ordering::SeqCst);
    set_fail_writes(&service, false);
    assert_eq!(at_once, 1, "one pass while no time passes");
    assert!(
        (12..=14).contains(&after_a_minute),
        "one pass every 5 s: {after_a_minute}"
    );
    drop(service);
}

/// Finding 3: a scheduled run whose row cannot be marked running leaves the pass stalled and
/// reports the cause; the timer's log says so once, not on every pass.
#[tokio::test(start_paused = true)]
async fn a_failed_scheduled_save_is_logged_once_per_state() {
    let env = Env::new("stalled-log", "2026-07-01T09:00:00.000Z");
    let service = env.start(Fake::default(), "UTC", false).await;
    upsert(
        &service,
        json!({"id": "task:log", "projectId": "project:test", "threadId": null,
               "threadMode": "new_thread"}),
    )
    .await;
    set_fail_writes(&service, true);
    tokio::time::advance(Duration::from_secs(61)).await;
    let mut log = super::TimerLog::default();
    let first = service.run_due().await;
    let second = service.run_due().await;
    set_fail_writes(&service, false);
    assert!(first.stalled, "the row is still due");
    assert_eq!(first, second);
    let [failure] = first.failures.as_slice() else {
        panic!("one failure: {first:?}");
    };
    assert!(
        failure.starts_with("Could not mark schedule task as running. "),
        "{failure}"
    );
    assert_eq!(log.report(&first).len(), 2, "the failure and the stall");
    assert!(log.report(&second).is_empty(), "nothing new");
    let third = service.run_due().await;
    assert!(
        !third.stalled,
        "the row moves once the store can be written"
    );
    assert_eq!(log.report(&third), ["due tasks move on again"]);
    drop(service);
}

/// Finding 4: `runNow` 1 is interrupted while its launch waits, and `runNow` 2 arrives in
/// the same read of the socket. The session aborts call 1 and spawns call 2 before either is
/// polled, as `session.rs` does for `Interrupt` then `Request`. As in T3, run 1's reservation
/// holds until its release has recorded it, so run 2 is refused as already running; a run
/// after that records its own end.
#[tokio::test(start_paused = true)]
async fn an_interrupted_run_now_is_released_before_the_next_run() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    let env = Env::new("run-now-race", "2026-07-01T09:00:00.000Z");
    let launches = Arc::new(AtomicUsize::new(0));
    let counted = launches.clone();
    let fake = Fake {
        launch: Box::new(move |_| {
            let n = counted.fetch_add(1, Ordering::SeqCst);
            Box::pin(async move {
                if n == 0 {
                    std::future::pending::<()>().await;
                }
                Ok("thread:next".to_owned())
            })
        }),
        ..Fake::default()
    };
    let service = env.start(fake, "UTC", false).await;
    let task = upsert(
        &service,
        json!({"id": "task:race", "projectId": "project:test", "threadId": null,
               "threadMode": "new_thread"}),
    )
    .await;
    let first = {
        let service = service.clone();
        let id = task.id.clone();
        tokio::spawn(async move { service.run_now(&id).await })
    };
    while launches.load(Ordering::SeqCst) == 0 {
        tokio::task::yield_now().await;
    }
    first.abort();
    let second = {
        let service = service.clone();
        let id = task.id.clone();
        tokio::spawn(async move { service.run_now(&id).await })
    };
    let refused = second
        .await
        .expect("join")
        .expect_err("run 1 still holds the task");
    assert_eq!(refused.message, "Schedule task is already running.");
    for _ in 0..50 {
        tokio::task::yield_now().await;
    }
    let row = tasks(&service).await.into_iter().next().expect("row");
    assert_eq!(row.last_run_status, ScheduledTaskRunStatus::Failed);
    assert_eq!(row.last_run_error.as_deref(), Some(super::INTERRUPTED_RUN));
    assert_eq!(row.run_count, 1);

    tokio::time::sleep(Duration::from_millis(10)).await;
    let third = service.run_now(&task.id).await.expect("run 3");
    assert_eq!(third.thread_id.as_deref(), Some("thread:next"));
    let row = tasks(&service).await.into_iter().next().expect("row");
    assert_eq!(
        (
            row.last_run_status,
            row.last_run_error.as_deref(),
            row.run_count
        ),
        (ScheduledTaskRunStatus::Succeeded, None, 2)
    );
}

/// Finding 4: a release for an earlier run leaves a row a later run marked running.
#[tokio::test(start_paused = true)]
async fn a_release_only_ends_its_own_run() {
    let env = Env::new("release-own-run", "2026-07-01T09:00:00.000Z");
    let service = env.start(Fake::default(), "UTC", false).await;
    let task = upsert(
        &service,
        json!({"id": "task:own", "projectId": "project:test", "threadId": null,
               "threadMode": "new_thread"}),
    )
    .await;
    let later = format_iso(ms("2026-07-01T09:00:05.000Z"));
    service
        .mark_running(&task.id, &later, super::Trigger::Manual)
        .await
        .expect("mark");
    service
        .release_stuck_run(&task.id, "2026-07-01T09:00:00.000Z", super::INTERRUPTED_RUN)
        .await;
    let row = tasks(&service).await.into_iter().next().expect("row");
    assert_eq!(row.last_run_status, ScheduledTaskRunStatus::Running);
    assert_eq!(row.run_count, 0);
    service
        .release_stuck_run(&task.id, &later, super::INTERRUPTED_RUN)
        .await;
    let row = tasks(&service).await.into_iter().next().expect("row");
    assert_eq!(row.last_run_status, ScheduledTaskRunStatus::Failed);
}

/// Orbit freezes a container. On wake the wall clock has jumped, and the monotonic clock has
/// either run on (Linux's cgroup freezer: `CLOCK_MONOTONIC` keeps counting) or stood still
/// (a sleeping Mac, a checkpoint restore). These tests act out both.
mod clock_jumps {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use super::*;
    use crate::services::clock::Clock;

    const MIN: u64 = 60;
    const JUMPS: [u64; 3] = [10 * MIN, 2 * 60 * MIN, 3 * 24 * 60 * MIN];

    /// Counts launch attempts; each fails, so the run is recorded and planned again.
    fn counting(launches: &Arc<AtomicUsize>) -> Fake {
        let launches = launches.clone();
        Fake {
            launch: Box::new(move |_| {
                launches.fetch_add(1, Ordering::SeqCst);
                Box::pin(async { Err("synthetic dispatch failure".to_owned()) })
            }),
            ..Fake::default()
        }
    }

    pub(super) async fn advance(service: &ScheduledTasks, duration: Duration) {
        let mut passes = service.inner.timer_pass.subscribe();
        tokio::time::advance(duration).await;
        passes.changed().await.expect("timer pass");
    }

    pub(super) async fn ready(service: &ScheduledTasks) {
        let mut passes = service.inner.timer_pass.subscribe();
        service.inner.wake.notify_one();
        passes.changed().await.expect("timer ready");
    }

    /// The monotonic clock ran on: the timer wakes at once and an overdue interval runs once,
    /// then counts its next run from the wake, as T3's `runDueTasks` with `nextRunAfterRun`.
    /// No burst for the intervals the freeze skipped.
    #[tokio::test(start_paused = true)]
    async fn an_overdue_interval_runs_once_after_a_freeze() {
        let env = Env::new("jump-interval", "2026-07-01T09:00:00.000Z");
        let launches = Arc::new(AtomicUsize::new(0));
        let service = env.start(counting(&launches), "UTC", true).await;
        let task = upsert(
            &service,
            json!({"schedule": {"type": "interval", "everyMs": 5 * 60_000}}),
        )
        .await;
        ready(&service).await;
        let mut expected = 0;
        for jump in JUMPS {
            let woke = env.clock.now_ms() + i64::try_from(jump * 1000).unwrap();
            advance(&service, Duration::from_secs(jump)).await;
            expected += 1;
            assert_eq!(
                launches.load(Ordering::SeqCst),
                expected,
                "+{jump}s: one run"
            );
            let listed = service.find(&task.id).await.expect("task");
            let next = listed
                .next_run_at
                .as_deref()
                .and_then(parse_iso)
                .expect("next");
            assert!(
                (woke + 5 * 60_000..=env.clock.now_ms() + 5 * 60_000).contains(&next),
                "+{jump}s: planned from the wake"
            );
        }
    }

    /// The monotonic clock ran on. A fixed time 5 minutes late at the wake runs; one days
    /// late is recorded missed once, not once per skipped day, and moves to the next slot
    /// after the wake (`isMissedFixedTimeRun`, `Schedule.ts`).
    #[tokio::test(start_paused = true)]
    async fn a_fixed_time_after_a_freeze_runs_within_ten_minutes_else_is_missed_once() {
        let env = Env::new("jump-fixed", "2026-07-01T08:55:00.000Z");
        let launches = Arc::new(AtomicUsize::new(0));
        let service = env.start(counting(&launches), "UTC", true).await;
        let task = upsert(
            &service,
            json!({"schedule": {"type": "fixed_time", "timeOfDay": "09:00"}}),
        )
        .await;
        ready(&service).await;

        advance(&service, Duration::from_secs(10 * MIN)).await; // 09:05
        assert_eq!(launches.load(Ordering::SeqCst), 1, "5 minutes late runs");

        advance(&service, Duration::from_secs(2 * 60 * MIN)).await; // 11:05
        assert_eq!(launches.load(Ordering::SeqCst), 1, "nothing due");

        advance(&service, Duration::from_secs(3 * 24 * 60 * MIN)).await; // 07-04 11:05
        assert_eq!(launches.load(Ordering::SeqCst), 1, "missed, not run");
        let listed = service.find(&task.id).await.expect("task");
        assert_eq!(
            listed.next_run_at.as_deref(),
            Some("2026-07-05T09:00:00.000Z")
        );
        assert_eq!(
            listed.last_run_error.as_deref(),
            Some("Missed a scheduled run because the server was not running at that time.")
        );
        assert_eq!(
            listed.run_count, 1,
            "the missed days are not counted as runs"
        );
    }

    /// The monotonic clock stood still. The timer wakes when its monotonic sleep ends, at
    /// most 10 minutes (`MAX_SLEEP`) after the thaw, and then runs once; no burst. This is a
    /// difference from T3, which polls every 5 seconds (`Scheduler.ts`): here the run is up
    /// to 10 minutes late, and a fixed time due shortly before the wake can be recorded
    /// missed where T3 runs it (below).
    #[tokio::test(start_paused = true)]
    async fn with_a_still_monotonic_clock_the_timer_wakes_within_ten_minutes() {
        for jump in JUMPS {
            let env = Env::new("jump-still", "2026-07-01T09:00:00.000Z");
            let launches = Arc::new(AtomicUsize::new(0));
            let service = env.start(counting(&launches), "UTC", true).await;
            upsert(
                &service,
                json!({"schedule": {"type": "interval", "everyMs": 10 * 60_000}}),
            )
            .await;
            ready(&service).await;
            // Frozen one minute into the 10-minute sleep; the wall clock jumps past the run.
            tokio::time::advance(Duration::from_secs(MIN)).await;
            env.clock
                .set(env.clock.now_ms() + i64::try_from(jump * 1000).expect("ms"));
            assert_eq!(launches.load(Ordering::SeqCst), 0, "+{jump}s: still asleep");
            advance(&service, Duration::from_secs(9 * MIN)).await;
            assert_eq!(launches.load(Ordering::SeqCst), 1, "+{jump}s: one run");
        }

        // A daily 09:00 task. The timer sleeps 10 minutes from 08:00; the container freezes
        // at 08:01 and wakes at 09:05. T3 runs the slot at 09:05 (5 minutes late); here the
        // timer wakes at 09:14 and records it missed.
        let env = Env::new("jump-still-fixed", "2026-07-01T08:00:00.000Z");
        let launches = Arc::new(AtomicUsize::new(0));
        let service = env.start(counting(&launches), "UTC", true).await;
        let task = upsert(
            &service,
            json!({"schedule": {"type": "fixed_time", "timeOfDay": "09:00"}}),
        )
        .await;
        ready(&service).await;
        tokio::time::advance(Duration::from_secs(MIN)).await;
        env.clock.set(ms("2026-07-01T09:05:00.000Z"));
        advance(&service, Duration::from_secs(9 * MIN)).await;
        assert_eq!(
            launches.load(Ordering::SeqCst),
            0,
            "recorded missed, not run"
        );
        let listed = service.find(&task.id).await.expect("task");
        assert_eq!(
            listed.next_run_at.as_deref(),
            Some("2026-07-02T09:00:00.000Z")
        );
    }
}

/// `upsert`: "A folder that is not a Git repository, Scratch included, cannot hold a
/// worktree." A run applies the same rule to a task saved while its folder had Git.
#[tokio::test(start_paused = true)]
async fn a_worktree_task_in_a_folder_without_git_runs_in_the_folder() {
    use std::sync::atomic::{AtomicBool, Ordering};

    let env = Env::new("non-git", "2026-11-01T07:59:00.000Z");
    let non_git = Arc::new(AtomicBool::new(false));
    let launched = Arc::new(StdMutex::new(Vec::new()));
    let fake = Fake {
        launch: Box::new({
            let launched = launched.clone();
            move |request| {
                launched
                    .lock()
                    .unwrap()
                    .push(request.workspace_strategy["type"].clone());
                Box::pin(async { Ok("thread:run".to_owned()) })
            }
        }),
        non_git: Box::new({
            let non_git = non_git.clone();
            move |project| {
                assert_eq!(project, "project-interval-duration");
                let non_git = non_git.load(Ordering::SeqCst);
                Box::pin(async move { non_git })
            }
        }),
        ..Fake::default()
    };
    let service = env.start(fake, "UTC", false).await;
    let worktree = json!({"type": "worktree", "baseRef": "main"});
    let saved =
        |id: &str| json!({"commandId": id, "workspaceStrategy": worktree, "enabled": false});
    let in_git = upsert(&service, saved("in-git")).await;
    assert_eq!(to_json(&in_git.workspace_strategy)["type"], "worktree");

    non_git.store(true, Ordering::SeqCst);
    let plain = upsert(&service, saved("plain")).await;
    assert_eq!(to_json(&plain.workspace_strategy), json!({"type": "root"}));
    for task in [&plain, &in_git] {
        let run = service.run_now(&task.id).await.expect("run");
        assert_eq!(
            run.task.last_run_status,
            ScheduledTaskRunStatus::Succeeded,
            "{}",
            task.id
        );
        assert_eq!(run.thread_id.as_deref(), Some("thread:run"));
    }
    assert_eq!(*launched.lock().unwrap(), [json!("root"), json!("root")]);
    let stored = tasks(&service).await;
    let kept = stored.iter().find(|t| t.id == in_git.id).unwrap();
    assert_eq!(
        to_json(&kept.workspace_strategy)["type"],
        "worktree",
        "a run does not rewrite the saved task"
    );
}

/// `isNonGitProject` reads the folder Git sees. Git resolves a symlinked project folder to its
/// physical path, so the `.git` walk must too: a link inside a checkout to a plain folder runs
/// in the folder, and a link from outside into an unreadable repository keeps its worktree.
#[cfg(unix)]
#[tokio::test]
async fn a_symlinked_project_saves_and_runs_the_strategy_of_the_folder_git_sees() {
    use std::os::unix::fs::{PermissionsExt, symlink};

    let env = Env::new("symlinked-root", "2026-11-01T07:59:00.000Z");
    let fs = env.dir.join("fs");
    for dir in ["checkout", "plain", "locked/sub", "outside"] {
        std::fs::create_dir_all(fs.join(dir)).unwrap();
    }
    let fs = std::fs::canonicalize(fs).unwrap();
    for repo in ["checkout", "locked"] {
        let init = std::process::Command::new("git")
            .args(["init", "-q"])
            .current_dir(fs.join(repo))
            .status()
            .unwrap();
        assert!(init.success(), "git init {repo}");
    }
    let into_plain = fs.join("checkout/link");
    symlink(fs.join("plain"), &into_plain).unwrap();
    let into_locked = fs.join("outside/link");
    symlink(fs.join("locked/sub"), &into_locked).unwrap();
    let locked_git = fs.join("locked/.git");
    std::fs::set_permissions(&locked_git, std::fs::Permissions::from_mode(0o000)).unwrap();

    let launched = Arc::new(StdMutex::new(Vec::new()));
    let fake = Fake {
        launch: Box::new({
            let launched = launched.clone();
            move |request| {
                launched
                    .lock()
                    .unwrap()
                    .push(request.workspace_strategy["type"].clone());
                Box::pin(async { Ok("thread:run".to_owned()) })
            }
        }),
        non_git: Box::new(move |project| {
            let root = PathBuf::from(project);
            Box::pin(async move { conn_vcs::repo::is_plain_folder(&root).await })
        }),
        ..Fake::default()
    };
    let service = env.start(fake, "UTC", false).await;
    let mut saved = Vec::new();
    for (id, root) in [("into-plain", &into_plain), ("into-locked", &into_locked)] {
        let task = upsert(
            &service,
            json!({
                "commandId": id,
                "projectId": root.to_string_lossy(),
                "workspaceStrategy": {"type": "worktree", "baseRef": "main"},
                "enabled": false,
            }),
        )
        .await;
        service.run_now(&task.id).await.expect("run");
        saved.push(to_json(&task.workspace_strategy)["type"].clone());
    }
    std::fs::set_permissions(&locked_git, std::fs::Permissions::from_mode(0o755)).unwrap();

    assert_eq!(
        saved,
        [json!("root"), json!("worktree")],
        "saved: the plain folder behind the link runs in place; the repository keeps its worktree"
    );
    assert_eq!(
        *launched.lock().unwrap(),
        [json!("root"), json!("worktree")],
        "run"
    );
}

/// Legacy `scheduled-tasks.json` (including T3 carry-over via `write_t3_import`) imports once
/// into `app.sqlite` with `webhook_secret` encrypted at rest, and deleted tasks never resurrect
/// on restart even while the legacy file remains on disk.
#[tokio::test(start_paused = true)]
async fn legacy_json_imports_once_encrypts_secrets_and_never_resurrects_deletes() {
    let env = Env::new("legacy-json-import", "2026-07-01T09:00:00.000Z");
    std::fs::create_dir_all(&env.dir).expect("dir");
    let carried = json!({
        "id": "scheduled-task:carried-hook",
        "title": "Carried hook",
        "prompt": "Handle {{body.event}}",
        "enabled": true,
        "schedule": {
            "type": "webhook",
            "signature": {"header": "x-sig", "encoding": "hex", "prefix": "sha256="}
        },
        "projectId": "project:carried",
        "threadId": null,
        "threadMode": "new_thread",
        "workspaceStrategy": {"type": "root"},
        "modelSelection": {"instanceId": "claudeAgent", "model": "claude-haiku-4-5"},
        "runtimeMode": "full-access",
        "interactionMode": "default",
        "createdBy": "user",
        "creationSource": "web",
        "createdAt": "2026-07-01T08:00:00.000Z",
        "updatedAt": "2026-07-01T08:00:00.000Z",
        "nextRunAt": null,
        "lastRunAt": null,
        "lastRunStatus": "never",
        "lastRunError": null,
        "runCount": 0,
    });
    let count = super::write_t3_import(
        &env.dir,
        vec![(
            carried,
            Some(super::webhook::Credentials {
                token: "legacy-token-123".into(),
                secret: Some("legacy-signing-secret".into()),
            }),
        )],
    )
    .expect("write_t3_import");
    assert_eq!(count, 1);

    let service = env.start(Fake::default(), "UTC", false).await;
    let listed = tasks(&service).await;
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].id, "scheduled-task:carried-hook");
    assert!(listed[0].webhook.as_ref().is_some_and(|w| w.has_secret));

    // Secret must be encrypted at rest in `app.sqlite`.
    let ciphertext: Option<String> = env
        .app()
        .await
        .scope(async || -> laravel::Result<Option<String>> {
            let rows = laravel::db::query!(
                "SELECT webhook_secret FROM scheduled_tasks WHERE task_id = 'scheduled-task:carried-hook'"
            )
            .select()
            .await?;
            rows[0].try_get("webhook_secret")
        })
        .await
        .expect("query ciphertext");
    assert!(
        ciphertext
            .as_deref()
            .is_some_and(|c| !c.contains("legacy-signing-secret")),
        "imported secret must be encrypted at rest"
    );

    // Deleting the task and restarting must NOT resurrect it, and the plaintext legacy file
    // must already have been retired after verified import.
    assert!(
        !env.dir.join("scheduled-tasks.json").exists(),
        "plaintext scheduled-tasks.json must be retired after verified import"
    );
    service
        .delete("scheduled-task:carried-hook")
        .await
        .expect("delete");
    let restarted = env.start(Fake::default(), "UTC", false).await;
    assert!(
        tasks(&restarted).await.is_empty(),
        "deleted task must not resurrect from legacy JSON on restart"
    );
}

#[tokio::test]
async fn key_rotation_with_app_previous_keys_loads_signed_webhook_and_timer() {
    use laravel::crypt::{Cipher, Encrypter};

    let dir = std::env::temp_dir().join(format!(
        "conn-scheduled-key-rotation-{}",
        conn_support::uuid_v4()
    ));
    std::fs::create_dir_all(&dir).expect("create dir");
    let clock = TestClock::new(1_740_000_000_000);
    let key_v1 = Encrypter::generate_key(Cipher::Aes256Cbc);
    let key_v2 = Encrypter::generate_key(Cipher::Aes256Cbc);

    // 1. Seed both a signed webhook (encrypted secret) and an ordinary timer under key_v1.
    let hook_task = json!({
        "id": "scheduled-task:rot-hook",
        "title": "Rotated Hook",
        "prompt": "Webhook payload",
        "enabled": true,
        "schedule": {
            "type": "webhook",
            "signature": {
                "type": "hmac_sha256",
                "header": "x-sig",
                "encoding": "hex",
                "prefix": "sha256="
            }
        },
        "projectId": "p1",
        "threadId": null,
        "workspaceStrategy": { "type": "root" },
        "modelSelection": { "instanceId": "claudeAgent", "model": "claude-haiku-5-5" },
        "runtimeMode": "auto",
        "interactionMode": "default",
        "createdAt": "2026-04-01T00:00:00.000Z",
        "updatedAt": "2026-04-01T00:00:00.000Z",
        "nextRunAt": null,
        "lastRunAt": null,
        "lastRunStatus": "never",
        "lastRunError": null,
        "runCount": 0,
        "createdBy": "user",
        "creationSource": "web",
    });
    let timer_task = json!({
        "id": "scheduled-task:rot-timer",
        "title": "Rotated Timer",
        "prompt": "Timer prompt",
        "enabled": true,
        "schedule": { "type": "interval", "everyMs": 60_000 },
        "projectId": "p1",
        "threadId": null,
        "workspaceStrategy": { "type": "root" },
        "modelSelection": { "instanceId": "claudeAgent", "model": "claude-haiku-5-5" },
        "runtimeMode": "auto",
        "interactionMode": "default",
        "createdAt": "2026-04-01T00:00:00.000Z",
        "updatedAt": "2026-04-01T00:00:00.000Z",
        "nextRunAt": "2026-04-01T00:01:00.000Z",
        "lastRunAt": null,
        "lastRunStatus": "never",
        "lastRunError": null,
        "runCount": 0,
        "createdBy": "user",
        "creationSource": "web",
    });
    super::write_t3_import(
        &dir,
        vec![
            (
                hook_task,
                Some(super::webhook::Credentials {
                    token: "rot-token-123".into(),
                    secret: Some("rot-signing-secret".into()),
                }),
            ),
            (timer_task, None),
        ],
    )
    .expect("seed legacy json");

    let app_v1 = AppHandle::boot_with_keys(&dir, Some(key_v1.clone()), None, None)
        .await
        .expect("boot v1");
    let service_v1 = ScheduledTasks::start(Config {
        app: app_v1.clone(),
        state_dir: dir.clone(),
        clock: Arc::new(clock.clone()),
        zone: TimeZone::UTC,
        runner: Arc::new(Fake::default()),
        secret_requests: None,
        start_timer: false,
    })
    .await
    .expect("start v1");
    assert_eq!(tasks(&service_v1).await.len(), 2);
    service_v1.stop().await;
    app_v1.shutdown().await;

    // 2. Restarting with key_v2 WITHOUT APP_PREVIOUS_KEYS must skip the undecryptable webhook
    //    row (per-row decryption resilience) while still booting the healthy timer task.
    let app_bad = AppHandle::boot_with_keys(&dir, Some(key_v2.clone()), None, None)
        .await
        .expect("boot bad");
    let service_bad = ScheduledTasks::start(Config {
        app: app_bad.clone(),
        state_dir: dir.clone(),
        clock: Arc::new(clock.clone()),
        zone: TimeZone::UTC,
        runner: Arc::new(Fake::default()),
        secret_requests: None,
        start_timer: false,
    })
    .await
    .expect("per-row decryption resilience must allow startup with healthy rows");
    let bad_tasks = tasks(&service_bad).await;
    assert_eq!(
        bad_tasks.len(),
        1,
        "healthy timer task must still load when webhook row cannot be decrypted"
    );
    assert_eq!(bad_tasks[0].id, "scheduled-task:rot-timer");
    service_bad.stop().await;
    app_bad.shutdown().await;

    // 3. Restarting with key_v2 + APP_PREVIOUS_KEYS=key_v1 loads and runs both cleanly.
    let app_v2 = AppHandle::boot_with_keys(&dir, Some(key_v2), Some(key_v1), None)
        .await
        .expect("boot v2 with previous keys");
    let fake_v2 = Fake {
        launch: Box::new(|_| Box::pin(async { Ok("t-rot".into()) })),
        ..Fake::default()
    };
    let service_v2 = ScheduledTasks::start(Config {
        app: app_v2.clone(),
        state_dir: dir.clone(),
        clock: Arc::new(clock.clone()),
        zone: TimeZone::UTC,
        runner: Arc::new(fake_v2),
        secret_requests: None,
        start_timer: false,
    })
    .await
    .expect("start v2 with APP_PREVIOUS_KEYS");

    let loaded = tasks(&service_v2).await;
    assert_eq!(loaded.len(), 2, "both webhook and timer must load");

    // Run the ordinary timer.
    service_v2
        .run_now("scheduled-task:rot-timer")
        .await
        .expect("run timer");
    // Trigger the signed webhook using the original secret decrypted via APP_PREVIOUS_KEYS.
    let body = br#"{"event":"ping"}"#.to_vec();
    let sig = conn_support::hex::hex(&conn_support::hmac::hmac_sha256(
        b"rot-signing-secret",
        &body,
    ));
    let outcome = service_v2
        .trigger_webhook(super::webhook::Delivery {
            hook_id: "scheduled-task:rot-hook".into(),
            token: "rot-token-123".into(),
            method: "POST".into(),
            query: String::new(),
            headers: vec![("x-sig".into(), format!("sha256={sig}"))],
            body,
        })
        .await
        .expect("trigger signed webhook");
    assert!(
        matches!(outcome, super::webhook::TriggerResult::Accepted { .. }),
        "signed webhook must verify and accept after key rotation, got {outcome:?}"
    );

    service_v2.stop().await;
    app_v2.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn stop_cancels_an_inflight_outcome_wait() {
    let env = Env::new("stop-wait", "2026-07-01T09:00:00.000Z");
    let entered = Arc::new(Notify::new());
    let waiting = entered.clone();
    let fake = Fake {
        launch: Box::new(|_| Box::pin(async { Ok("t-wait".into()) })),
        outcome: Box::new(move |_, _| {
            let waiting = waiting.clone();
            Box::pin(async move {
                waiting.notify_one();
                std::future::pending().await
            })
        }),
        ..Fake::default()
    };
    let service = env.start(fake, "UTC", true).await;
    let task = upsert(&service, json!({})).await;
    service.run_now(&task.id).await.expect("run now");
    entered.notified().await;
    tokio::time::timeout(Duration::from_secs(1), service.stop())
        .await
        .expect("stop must cancel an outcome wait without waiting for the provider");
    assert!(
        service
            .inner
            .followers
            .lock()
            .expect("followers")
            .is_empty(),
        "stop must drain every follower handle"
    );

    // A follower first polled after shutdown must observe the retained stop signal too.
    service.follow_outcome("late", "", "t-wait", "message");
    tokio::time::timeout(Duration::from_secs(1), service.stop())
        .await
        .expect("a late follower must also stop");
    env.app().await.shutdown().await;
}

#[tokio::test]
async fn stop_returns_with_no_enabled_tasks() {
    for wait_for_timer in [false, true] {
        let env = Env::new("stop-idle", "2026-07-01T09:00:00.000Z");
        let service = env.start(Fake::default(), "UTC", true).await;
        if wait_for_timer {
            upsert(&service, json!({"enabled": false})).await;
            clock_jumps::ready(&service).await;
        }
        assert_eq!(service.next_due().await, None);
        tokio::time::timeout(Duration::from_secs(1), service.stop())
            .await
            .expect("stop must wake an idle timer, including before its first poll");
        env.app().await.shutdown().await;
    }
}

#[tokio::test]
async fn stop_drains_inflight_follower_completion_write_before_shutdown() {
    let dir = std::env::temp_dir().join(format!(
        "conn-scheduled-stop-drain-{}",
        conn_support::uuid_v4()
    ));
    std::fs::create_dir_all(&dir).expect("create dir");
    let clock = TestClock::new(1_740_000_000_000);
    let app = AppHandle::boot_with_options(&dir, None, None)
        .await
        .expect("boot app");

    let (tx, rx) = tokio::sync::oneshot::channel();
    let rx = Arc::new(tokio::sync::Mutex::new(Some(rx)));
    let fake = Fake {
        launch: Box::new(|_| Box::pin(async { Ok("t-drain".into()) })),
        outcome: Box::new(move |_, _| {
            let rx = Arc::clone(&rx);
            Box::pin(async move {
                let receiver = rx.lock().await.take();
                match receiver {
                    Some(rx) => rx.await.unwrap_or(RunEnd::Unknown),
                    None => RunEnd::Unknown,
                }
            })
        }),
        ..Fake::default()
    };

    let service = ScheduledTasks::start(Config {
        app: app.clone(),
        state_dir: dir.clone(),
        clock: Arc::new(clock.clone()),
        zone: TimeZone::UTC,
        runner: Arc::new(fake),
        secret_requests: None,
        start_timer: true,
    })
    .await
    .expect("start service");

    // Run a one-shot task early; its follower awaits the scripted provider outcome.
    let created = service
        .upsert(
            conn_contract::from_json(json!({
                "title": "Drain Once",
                "prompt": "Run once",
                "enabled": true,
                "schedule": { "type": "once", "runAt": "2026-04-01T00:05:00.000Z" },
                "projectId": "p1",
                "workspaceStrategy": { "type": "root" },
                "modelSelection": { "instanceId": "claudeAgent", "model": "claude-haiku-5-5" },
                "runtimeMode": "auto",
                "interactionMode": "default",
            }))
            .expect("once input"),
        )
        .await
        .expect("upsert once");
    service.run_now(&created.id).await.expect("run_now");

    // Once the outcome arrives, shutdown must let the completion write finish.
    let (at_write, release_write) = pause_next_write(&service);
    tx.send(RunEnd::Failed("follower-drain-marker".into()))
        .expect("deliver outcome");
    at_write.await.expect("completion write reached");
    let stop = service.stop();
    tokio::pin!(stop);
    tokio::select! {
        biased;
        () = &mut stop => panic!("stop must drain an already-started completion write"),
        () = tokio::task::yield_now() => {}
    }
    release_write.send(()).expect("release completion write");
    stop.await;

    // Shutdown pool immediately after stop() returns; the follower's failure write must already be committed.
    app.shutdown().await;

    let reopened = AppHandle::boot_with_options(&dir, None, None)
        .await
        .expect("reopen app");
    let restarted = ScheduledTasks::start(Config {
        app: reopened.clone(),
        state_dir: dir.clone(),
        clock: Arc::new(clock),
        zone: TimeZone::UTC,
        runner: Arc::new(Fake::default()),
        secret_requests: None,
        start_timer: false,
    })
    .await
    .expect("restart");
    let persisted = tasks(&restarted).await;
    assert_eq!(persisted.len(), 1);
    assert_eq!(
        persisted[0].last_run_status,
        ScheduledTaskRunStatus::Failed,
        "drained follower completion write must have persisted before pool shutdown"
    );
    assert_eq!(
        persisted[0].last_run_error.as_deref(),
        Some("follower-drain-marker")
    );
    restarted.stop().await;
    reopened.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn stop_returns_promptly_when_outcome_follower_waits_indefinitely_and_drains_inflight_webhook()
 {
    let env = Env::new("stop-prompt-and-drain-webhook", "2026-04-01T00:00:00.000Z");
    let (launch_entered_tx, launch_entered_rx) = tokio::sync::oneshot::channel::<()>();
    let (launch_release_tx, launch_release_rx) = tokio::sync::oneshot::channel::<()>();
    let launch_entered = Arc::new(std::sync::Mutex::new(Some(launch_entered_tx)));
    let launch_release = Arc::new(std::sync::Mutex::new(Some(launch_release_rx)));
    let fake = Fake {
        launch: Box::new(move |req| {
            let is_hook = req.title.contains("Hook");
            let entered = if is_hook {
                launch_entered.lock().unwrap().take()
            } else {
                None
            };
            let release = if is_hook {
                launch_release.lock().unwrap().take()
            } else {
                None
            };
            Box::pin(async move {
                if let Some(tx) = entered {
                    let _ = tx.send(());
                }
                if let Some(rx) = release {
                    let _ = rx.await;
                }
                Ok(if is_hook {
                    "t-hook".into()
                } else {
                    "t-manual".into()
                })
            })
        }),
        outcome: Box::new(|_, _| Box::pin(std::future::pending())),
        ..Fake::default()
    };
    let service = env.start(fake, "UTC", false).await;

    // 1. Start a manual turn whose outcome follower waits forever (simulating a live turn).
    let manual = service
        .upsert(
            conn_contract::from_json(json!({
                "title": "Active Turn",
                "prompt": "Run",
                "enabled": true,
                "schedule": { "type": "interval", "everyMs": 3_600_000 },
                "projectId": "p1",
                "workspaceStrategy": { "type": "root" },
                "modelSelection": { "instanceId": "claudeAgent", "model": "claude-haiku-5-5" },
                "runtimeMode": "auto",
                "interactionMode": "default",
            }))
            .expect("manual input"),
        )
        .await
        .expect("upsert manual");
    service.run_now(&manual.id).await.expect("run_now");

    // 2. Also start a webhook delivery that is actively in flight.
    let hook = service
        .upsert(
            conn_contract::from_json(json!({
                "title": "Inflight Hook",
                "prompt": "Hook {{body.msg}}",
                "enabled": true,
                "schedule": { "type": "webhook" },
                "projectId": "p1",
                "workspaceStrategy": { "type": "root" },
                "modelSelection": { "instanceId": "claudeAgent", "model": "claude-haiku-5-5" },
                "runtimeMode": "auto",
                "interactionMode": "default",
            }))
            .expect("hook input"),
        )
        .await
        .expect("upsert hook");
    let token = hook
        .webhook
        .as_ref()
        .expect("webhook endpoint")
        .path
        .rsplit('/')
        .next()
        .expect("token")
        .to_owned();
    let res = service
        .trigger_webhook(super::webhook::Delivery {
            hook_id: hook.id.clone(),
            token: token.clone(),
            method: "POST".into(),
            query: String::new(),
            headers: Vec::new(),
            body: br#"{"msg":"hi"}"#.to_vec(),
        })
        .await
        .expect("trigger webhook");
    assert!(matches!(
        res,
        super::webhook::TriggerResult::Accepted {
            outcome: "accepted",
            ..
        }
    ));
    launch_entered_rx
        .await
        .expect("webhook dispatch entered launch");

    // 3. Call stop() while both the forever-waiting follower and the webhook dispatch are active.
    let started = std::time::Instant::now();
    let stop_service = service.clone();
    let stop_handle = tokio::spawn(async move {
        stop_service.stop().await;
    });
    tokio::time::sleep(Duration::from_millis(30)).await;
    // New webhook admission must be rejected cleanly while shutting down.
    let rejected = service
        .trigger_webhook(super::webhook::Delivery {
            hook_id: hook.id.clone(),
            token,
            method: "POST".into(),
            query: String::new(),
            headers: Vec::new(),
            body: br#"{"msg":"late"}"#.to_vec(),
        })
        .await;
    assert!(rejected.is_err(), "webhooks must be rejected once stopping");
    assert!(
        !stop_handle.is_finished(),
        "stop() must drain in-flight webhook dispatch before returning"
    );
    let _ = launch_release_tx.send(());
    stop_handle.await.expect("stop completes");
    assert!(
        started.elapsed() < Duration::from_secs(1),
        "stop() must cancel live outcome followers promptly instead of hanging"
    );
}

#[tokio::test]
async fn corrupt_webhook_secret_row_is_skipped_without_crashing_startup() {
    let env = Env::new("corrupt-webhook-secret", "2026-04-01T00:00:00.000Z");
    let service = env.start(Fake::default(), "UTC", false).await;
    let healthy = service
        .upsert(
            conn_contract::from_json(json!({
                "title": "Healthy Timer",
                "prompt": "Run",
                "enabled": true,
                "schedule": { "type": "interval", "everyMs": 900_000 },
                "projectId": "p1",
                "workspaceStrategy": { "type": "root" },
                "modelSelection": { "instanceId": "claudeAgent", "model": "claude-haiku-5-5" },
                "runtimeMode": "auto",
                "interactionMode": "default",
            }))
            .expect("healthy input"),
        )
        .await
        .expect("upsert healthy");
    let bad = service
        .upsert(
            conn_contract::from_json(json!({
                "title": "Corrupt Hook",
                "prompt": "Hook",
                "enabled": true,
                "schedule": {
                    "type": "webhook",
                    "signature": {
                        "scheme": "hmac-sha256",
                        "header": "x-sig",
                        "encoding": "hex",
                        "prefix": "sha256=",
                        "secret": "good-secret"
                    }
                },
                "projectId": "p1",
                "workspaceStrategy": { "type": "root" },
                "modelSelection": { "instanceId": "claudeAgent", "model": "claude-haiku-5-5" },
                "runtimeMode": "auto",
                "interactionMode": "default",
            }))
            .expect("bad input"),
        )
        .await
        .expect("upsert bad");
    service.stop().await;

    // Corrupt the ciphertext directly in SQLite.
    let bad_id = bad.id.clone();
    env.app()
        .await
        .scope(async || {
            laravel::db::query!(
                "UPDATE scheduled_tasks SET webhook_secret = 'not-valid-ciphertext' WHERE task_id = {bad_id}"
            )
            .update()
            .await
        })
        .await
        .expect("corrupt ciphertext");

    let restarted = env.start(Fake::default(), "UTC", false).await;
    let loaded = tasks(&restarted).await;
    assert_eq!(loaded.len(), 1, "only the healthy task should load");
    assert_eq!(loaded[0].id, healthy.id);
    restarted.stop().await;
}

#[tokio::test]
async fn corrupt_legacy_scheduled_tasks_json_stays_in_place_and_imports_after_repair() {
    let env = Env::new("corrupt-legacy-json", "2026-04-01T00:00:00.000Z");
    std::fs::create_dir_all(&env.dir).expect("create dir");
    let legacy_path = env.dir.join("scheduled-tasks.json");
    std::fs::write(&legacy_path, "{ not valid json").expect("write corrupt legacy json");

    let first = env.start(Fake::default(), "UTC", false).await;
    assert!(tasks(&first).await.is_empty());
    assert!(
        legacy_path.exists(),
        "corrupt scheduled-tasks.json must stay in place for repair"
    );
    first.stop().await;

    // Repair the file and restart: legacy import must run now and retire the plaintext file.
    let valid_json = json!({
        "version": 1,
        "tasks": [{
            "id": "scheduled-task:repaired",
            "title": "Repaired",
            "prompt": "Run repaired",
            "enabled": true,
            "schedule": { "type": "interval", "everyMs": 1_800_000 },
            "projectId": "p1",
            "workspaceStrategy": { "type": "root" },
            "modelSelection": { "instanceId": "claudeAgent", "model": "claude-haiku-5-5" },
            "runtimeMode": "auto",
            "interactionMode": "default",
            "runCount": 0,
            "lastRunStatus": "never",
            "createdBy": "user",
            "creationSource": "web",
            "createdAt": "2026-04-01T00:00:00.000Z",
            "updatedAt": "2026-04-01T00:00:00.000Z",
        }]
    });
    std::fs::write(&legacy_path, valid_json.to_string()).expect("write repaired legacy json");

    let second = env.start(Fake::default(), "UTC", false).await;
    let loaded = tasks(&second).await;
    assert_eq!(loaded.len(), 1, "repaired task must import on restart");
    assert_eq!(loaded[0].id, "scheduled-task:repaired");
    assert!(
        !legacy_path.exists(),
        "plaintext scheduled-tasks.json must be retired after successful import"
    );
    second.stop().await;
}

#[tokio::test]
async fn partial_legacy_scheduled_tasks_json_retains_file_withholds_marker_and_never_resurrects_deletes()
 {
    let env = Env::new("partial-legacy-json", "2026-04-01T00:00:00.000Z");
    std::fs::create_dir_all(&env.dir).expect("create dir");
    let legacy_path = env.dir.join("scheduled-tasks.json");
    let good_task = json!({
        "id": "scheduled-task:good",
        "title": "Healthy Task",
        "prompt": "Run healthy",
        "enabled": true,
        "schedule": { "type": "interval", "everyMs": 1_800_000 },
        "projectId": "p1",
        "workspaceStrategy": { "type": "root" },
        "modelSelection": { "instanceId": "claudeAgent", "model": "claude-haiku-5-5" },
        "runtimeMode": "auto",
        "interactionMode": "default",
        "runCount": 0,
        "lastRunStatus": "never",
        "createdBy": "user",
        "creationSource": "web",
        "createdAt": "2026-04-01T00:00:00.000Z",
        "updatedAt": "2026-04-01T00:00:00.000Z",
    });
    let partial_json = json!({
        "version": 1,
        "tasks": [
            good_task.clone(),
            { "id": "scheduled-task:broken", "title": "Missing required fields" }
        ]
    });
    std::fs::write(&legacy_path, partial_json.to_string()).expect("write partial json");

    let first = env.start(Fake::default(), "UTC", false).await;
    let loaded_first = tasks(&first).await;
    assert_eq!(loaded_first.len(), 1, "healthy task should import");
    assert_eq!(loaded_first[0].id, "scheduled-task:good");
    assert!(
        legacy_path.exists(),
        "scheduled-tasks.json MUST NOT be deleted on partial import"
    );
    let marker_exists = env
        .app()
        .await
        .scope(async || {
            let rows = laravel::db::query!(
                "SELECT source FROM legacy_imports WHERE source = 'scheduled_tasks'"
            )
            .select()
            .await?;
            Ok::<bool, laravel::Error>(!rows.is_empty())
        })
        .await
        .expect("check legacy_imports");
    assert!(
        !marker_exists,
        "completion marker MUST NOT be set when any task was undecodable"
    );

    // Delete the imported healthy task before repairing the broken sibling.
    first
        .delete("scheduled-task:good")
        .await
        .expect("delete good task");
    first.stop().await;

    // Repair the broken task and restart.
    let repaired_json = json!({
        "version": 1,
        "tasks": [
            good_task,
            {
                "id": "scheduled-task:broken",
                "title": "Repaired Sibling",
                "prompt": "Run sibling",
                "enabled": true,
                "schedule": { "type": "interval", "everyMs": 1_800_000 },
                "projectId": "p1",
                "workspaceStrategy": { "type": "root" },
                "modelSelection": { "instanceId": "claudeAgent", "model": "claude-haiku-5-5" },
                "runtimeMode": "auto",
                "interactionMode": "default",
                "runCount": 0,
                "lastRunStatus": "never",
                "createdBy": "user",
                "creationSource": "web",
                "createdAt": "2026-04-01T00:00:00.000Z",
                "updatedAt": "2026-04-01T00:00:00.000Z",
            }
        ]
    });
    std::fs::write(&legacy_path, repaired_json.to_string()).expect("write repaired json");

    let second = env.start(Fake::default(), "UTC", false).await;
    let loaded_second = tasks(&second).await;
    assert_eq!(
        loaded_second.len(),
        1,
        "only the repaired sibling should be present; deleted healthy task must not resurrect"
    );
    assert_eq!(loaded_second[0].id, "scheduled-task:broken");
    assert!(
        !legacy_path.exists(),
        "scheduled-tasks.json must retire once all entries import cleanly"
    );
    second.stop().await;
}

#[tokio::test]
async fn wrong_type_tasks_field_and_malformed_webhook_credentials_retain_legacy_json() {
    // 1. Wrong-type `tasks` field (object instead of array).
    let env1 = Env::new("wrong-type-tasks", "2026-04-01T00:00:00.000Z");
    std::fs::create_dir_all(&env1.dir).expect("create dir");
    let path1 = env1.dir.join("scheduled-tasks.json");
    std::fs::write(
        &path1,
        json!({"version": 1, "tasks": {"not": "an-array"}}).to_string(),
    )
    .expect("write wrong-type tasks");

    let svc1 = env1.start(Fake::default(), "UTC", false).await;
    assert!(tasks(&svc1).await.is_empty());
    assert!(
        path1.exists(),
        "wrong-type `tasks` field must NOT delete scheduled-tasks.json"
    );
    let marker1 = env1
        .app()
        .await
        .scope(async || {
            let rows = laravel::db::query!(
                "SELECT source FROM legacy_imports WHERE source = 'scheduled_tasks'"
            )
            .select()
            .await?;
            Ok::<bool, laravel::Error>(!rows.is_empty())
        })
        .await
        .expect("check marker");
    assert!(
        !marker1,
        "wrong-type `tasks` field must NOT set legacy_imports marker"
    );
    svc1.stop().await;

    // 2. Malformed webhook credential entry.
    let env2 = Env::new("malformed-webhook-cred", "2026-04-01T00:00:00.000Z");
    std::fs::create_dir_all(&env2.dir).expect("create dir");
    let path2 = env2.dir.join("scheduled-tasks.json");
    let hook_task = json!({
        "id": "scheduled-task:bad-cred-hook",
        "title": "Hook With Bad Cred",
        "prompt": "Hook {{body.msg}}",
        "enabled": true,
        "schedule": { "type": "webhook" },
        "projectId": "p1",
        "workspaceStrategy": { "type": "root" },
        "modelSelection": { "instanceId": "claudeAgent", "model": "claude-haiku-5-5" },
        "runtimeMode": "auto",
        "interactionMode": "default",
        "runCount": 0,
        "lastRunStatus": "never",
        "createdBy": "user",
        "creationSource": "web",
        "createdAt": "2026-04-01T00:00:00.000Z",
        "updatedAt": "2026-04-01T00:00:00.000Z",
    });
    std::fs::write(
        &path2,
        json!({
            "version": 1,
            "tasks": [hook_task.clone()],
            "webhooks": {
                "scheduled-task:bad-cred-hook": { "token": 12345 }
            }
        })
        .to_string(),
    )
    .expect("write malformed webhook cred");

    let svc2 = env2.start(Fake::default(), "UTC", false).await;
    assert!(
        tasks(&svc2).await.is_empty(),
        "webhook task with malformed credentials must be deferred until repaired"
    );
    assert!(
        path2.exists(),
        "malformed webhook credentials must NOT delete scheduled-tasks.json"
    );
    let marker2 = env2
        .app()
        .await
        .scope(async || {
            let rows = laravel::db::query!(
                "SELECT source FROM legacy_imports WHERE source = 'scheduled_tasks'"
            )
            .select()
            .await?;
            Ok::<bool, laravel::Error>(!rows.is_empty())
        })
        .await
        .expect("check marker");
    assert!(
        !marker2,
        "malformed webhook credentials must NOT set legacy_imports marker"
    );
    svc2.stop().await;

    // Repair webhook credentials and restart: webhook task imports WITH its token and retires file.
    std::fs::write(
        &path2,
        json!({
            "version": 1,
            "tasks": [hook_task],
            "webhooks": {
                "scheduled-task:bad-cred-hook": { "token": "repaired-token-xyz" }
            }
        })
        .to_string(),
    )
    .expect("repair webhook cred");

    let svc2_repaired = env2.start(Fake::default(), "UTC", false).await;
    let loaded = tasks(&svc2_repaired).await;
    assert_eq!(loaded.len(), 1);
    assert!(
        loaded[0]
            .webhook
            .as_ref()
            .is_some_and(|w| w.path.ends_with("/repaired-token-xyz")),
        "repaired webhook credentials must be imported on restart"
    );
    assert!(
        !path2.exists(),
        "scheduled-tasks.json must retire once webhook credentials are repaired"
    );
    svc2_repaired.stop().await;
}

#[tokio::test]
async fn stop_waits_for_webhook_admission_between_stopped_check_and_joinset_spawn() {
    let env = Env::new("webhook-admission-race", "2026-04-01T00:00:00.000Z");
    let launched = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let launched_clone = Arc::clone(&launched);
    let fake = Fake {
        launch: Box::new(move |_| {
            launched_clone.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            Box::pin(async { Ok("t-admitted".into()) })
        }),
        outcome: Box::new(|_, _| Box::pin(std::future::pending())),
        ..Fake::default()
    };
    let service = env.start(fake, "UTC", false).await;
    let hook = service
        .upsert(
            conn_contract::from_json(json!({
                "title": "Admission Race Hook",
                "prompt": "Hook {{body.id}}",
                "enabled": true,
                "schedule": {
                    "type": "webhook",
                    "dedupe": { "replayKey": "{{body.id}}" }
                },
                "projectId": "p1",
                "workspaceStrategy": { "type": "root" },
                "modelSelection": { "instanceId": "claudeAgent", "model": "claude-haiku-5-5" },
                "runtimeMode": "auto",
                "interactionMode": "default",
            }))
            .expect("hook input"),
        )
        .await
        .expect("upsert hook");
    let token = hook
        .webhook
        .as_ref()
        .expect("webhook endpoint")
        .path
        .rsplit('/')
        .next()
        .expect("token")
        .to_owned();

    // Pause admission right after replay-claim + "accepted" log and BEFORE JoinSet::spawn.
    let (reached_tx, reached_rx) = tokio::sync::oneshot::channel();
    let (release_tx, release_rx) = tokio::sync::oneshot::channel();
    *service.inner.hooks.admission_pause.lock().unwrap() = Some(WriteGate {
        reached: reached_tx,
        release: release_rx,
    });

    let trigger_svc = service.clone();
    let hook_id = hook.id.clone();
    let trigger_tok = token.clone();
    let admission_task = tokio::spawn(async move {
        trigger_svc
            .trigger_webhook(super::webhook::Delivery {
                hook_id,
                token: trigger_tok,
                method: "POST".into(),
                query: String::new(),
                headers: Vec::new(),
                body: br#"{"id":"ev-1"}"#.to_vec(),
            })
            .await
    });

    reached_rx
        .await
        .expect("webhook admission reached pre-spawn gate");

    // Start stop() while the admission is paused between is_stopped() and JoinSet::spawn().
    let stop_svc = service.clone();
    let stop_task = tokio::spawn(async move {
        stop_svc.stop().await;
    });
    tokio::time::sleep(Duration::from_millis(40)).await;
    assert!(
        !stop_task.is_finished(),
        "stop() MUST NOT finish draining JoinSet while an admission is between is_stopped and spawn"
    );

    // A second webhook arriving after stop() starts must be rejected once stop() takes the gate.
    let late_svc = service.clone();
    let late_hook_id = hook.id.clone();
    let late_task = tokio::spawn(async move {
        late_svc
            .trigger_webhook(super::webhook::Delivery {
                hook_id: late_hook_id,
                token,
                method: "POST".into(),
                query: String::new(),
                headers: Vec::new(),
                body: br#"{"id":"ev-2"}"#.to_vec(),
            })
            .await
    });

    // Release the paused admission: it spawns into JoinSet, then stop() drains it completely!
    release_tx.send(()).expect("release admission");
    let admitted = admission_task
        .await
        .expect("admission join")
        .expect("first admission succeeds");
    assert!(matches!(
        admitted,
        super::webhook::TriggerResult::Accepted {
            outcome: "accepted",
            ..
        }
    ));
    tokio::time::timeout(Duration::from_secs(2), stop_task)
        .await
        .expect("stop completes promptly after admission spawns")
        .expect("stop join");
    let late_res = late_task.await.expect("late join");
    assert!(
        late_res.is_err(),
        "webhook arriving after stop() began must be rejected, got {late_res:?}"
    );
    assert_eq!(
        launched.load(std::sync::atomic::Ordering::SeqCst),
        1,
        "stop() must have drained the admitted dispatch task before returning"
    );
    env.app().await.shutdown().await;
}

#[tokio::test]
async fn load_from_db_propagates_store_errors_instead_of_treating_them_as_skipped_rows() {
    let env = Env::new("load-from-db-store-err", "2026-04-01T00:00:00.000Z");
    let app = env.app().await;
    app.shutdown().await;

    let err = super::load_from_db(&app)
        .await
        .expect_err("closed DB pool must propagate Err rather than returning empty list");
    assert!(
        err.contains("cannot load from app.sqlite"),
        "unexpected error: {err}"
    );
}

#[tokio::test]
async fn upgrading_from_596_scheduled_tasks_marker_retains_legacy_file_untouched() {
    let env = Env::new("upgrade-596-marker-retain", "2026-04-01T00:00:00.000Z");
    let app = env.app().await;
    let legacy_path = env.dir.join("scheduled-tasks.json");
    let skipped_task = json!({
        "id": "scheduled-task:skipped-in-596",
        "title": "Skipped In 596",
        "prompt": "Keep me safe on disk",
        "enabled": true,
        "schedule": { "type": "interval", "everyMs": 1_800_000 },
        "projectId": "p1",
        "workspaceStrategy": { "type": "root" },
        "modelSelection": { "instanceId": "claudeAgent", "model": "claude-haiku-5-5" },
        "runtimeMode": "auto",
        "interactionMode": "default",
        "runCount": 0,
        "lastRunStatus": "never",
        "createdBy": "user",
        "creationSource": "web",
        "createdAt": "2026-04-01T00:00:00.000Z",
        "updatedAt": "2026-04-01T00:00:00.000Z",
    });
    std::fs::write(
        &legacy_path,
        json!({ "version": 1, "tasks": [skipped_task], "webhooks": {} }).to_string(),
    )
    .expect("write legacy scheduled-tasks.json");

    // Simulate #596 having written the unversioned `scheduled_tasks` marker without v2.
    app.scope(async || {
        laravel::db::query!(
            "INSERT INTO legacy_imports (source, imported_at_ms) VALUES ('scheduled_tasks', 1)"
        )
        .insert()
        .await
    })
    .await
    .expect("seed #596 scheduled_tasks marker");

    let svc = env.start(Fake::default(), "UTC", false).await;
    assert!(
        tasks(&svc).await.is_empty(),
        "pre-existing #596 marker must not re-import tasks (preserving user deletions)"
    );
    assert!(
        legacy_path.exists(),
        "pre-existing #596 unversioned marker MUST NOT delete scheduled-tasks.json on upgrade"
    );
    svc.stop().await;
    app.shutdown().await;
}

#[tokio::test]
async fn legacy_import_rejects_null_webhooks_field() {
    let env = Env::new("null-webhooks-rejected", "2026-04-01T00:00:00.000Z");
    std::fs::create_dir_all(&env.dir).expect("create dir");
    let legacy_path = env.dir.join("scheduled-tasks.json");
    let hook_task = json!({
        "id": "scheduled-task:null-hooks",
        "title": "Hook With Null Webhooks",
        "prompt": "Hook {{body.msg}}",
        "enabled": true,
        "schedule": { "type": "webhook" },
        "projectId": "p1",
        "workspaceStrategy": { "type": "root" },
        "modelSelection": { "instanceId": "claudeAgent", "model": "claude-haiku-5-5" },
        "runtimeMode": "auto",
        "interactionMode": "default",
        "runCount": 0,
        "lastRunStatus": "never",
        "createdBy": "user",
        "creationSource": "web",
        "createdAt": "2026-04-01T00:00:00.000Z",
        "updatedAt": "2026-04-01T00:00:00.000Z",
    });
    std::fs::write(
        &legacy_path,
        json!({
            "version": 1,
            "tasks": [hook_task],
            "webhooks": null
        })
        .to_string(),
    )
    .expect("write webhooks: null json");

    let svc = env.start(Fake::default(), "UTC", false).await;
    assert!(
        tasks(&svc).await.is_empty(),
        "webhooks: null must reject import rather than dropping webhook credentials"
    );
    assert!(
        legacy_path.exists(),
        "webhooks: null must retain scheduled-tasks.json"
    );
    let any_marker = env
        .app()
        .await
        .scope(async || {
            let rows = laravel::db::query!(
                "SELECT source FROM legacy_imports WHERE source IN ('scheduled_tasks', 'scheduled_tasks_v2')"
            )
            .select()
            .await?;
            Ok::<bool, laravel::Error>(!rows.is_empty())
        })
        .await
        .expect("check markers");
    assert!(
        !any_marker,
        "webhooks: null must NOT record completion markers"
    );
    svc.stop().await;
}

#[tokio::test]
async fn legacy_import_501_tasks_imports_501st_after_deletion_and_repairs_existing_markers() {
    let env = Env::new(
        "capacity-501-and-existing-marker",
        "2026-04-01T00:00:00.000Z",
    );
    let app = env.app().await;

    let make_task = |id: &str| {
        json!({
            "id": id,
            "title": format!("Task {id}"),
            "prompt": "Run check",
            "enabled": true,
            "schedule": { "type": "interval", "everyMs": 1_800_000 },
            "projectId": "p1",
            "workspaceStrategy": { "type": "root" },
            "modelSelection": { "instanceId": "claudeAgent", "model": "claude-haiku-5-5" },
            "runtimeMode": "auto",
            "interactionMode": "default",
            "runCount": 0,
            "lastRunStatus": "never",
            "createdBy": "user",
            "creationSource": "web",
            "createdAt": "2026-04-01T00:00:00.000Z",
            "updatedAt": "2026-04-01T00:00:00.000Z",
        })
    };

    // Pre-insert `scheduled-task:pre-existing` directly into SQLite WITHOUT a per-task marker.
    let pre_existing: ScheduledTask =
        conn_contract::from_json(make_task("scheduled-task:pre-existing")).expect("task");
    app.scope(async || {
        laravel::db::transaction(async |tx| super::upsert_task_in_tx(tx, &pre_existing, None).await)
            .await
    })
    .await
    .expect("seed pre-existing task");

    // Write 501 tasks into scheduled-tasks.json: `pre-existing` plus 500 `bulk-*` tasks.
    let mut legacy_tasks = Vec::with_capacity(super::MAX_TASKS + 1);
    legacy_tasks.push(make_task("scheduled-task:pre-existing"));
    for i in 0..super::MAX_TASKS {
        legacy_tasks.push(make_task(&format!("scheduled-task:bulk-{i}")));
    }
    let legacy_path = env.dir.join("scheduled-tasks.json");
    std::fs::write(
        &legacy_path,
        json!({ "version": 1, "tasks": legacy_tasks, "webhooks": {} }).to_string(),
    )
    .expect("write 501 legacy tasks");

    // Boot 1: 499 of the `bulk-*` tasks import (filling DB to MAX_TASKS=500), `bulk-499` is
    // deferred, and `pre-existing` gets its missing per-task marker repaired!
    let svc1 = env.start(Fake::default(), "UTC", false).await;
    let loaded1 = tasks(&svc1).await;
    assert_eq!(loaded1.len(), super::MAX_TASKS);
    assert!(
        loaded1
            .iter()
            .any(|t| t.id == "scheduled-task:pre-existing"),
        "pre-existing task must stay present"
    );
    assert!(
        !loaded1.iter().any(|t| t.id == "scheduled-task:bulk-499"),
        "501st task must wait until DB capacity opens"
    );
    assert!(
        legacy_path.exists(),
        "scheduled-tasks.json must be retained while 501st task is deferred"
    );

    // Delete BOTH the already-present task (`pre-existing`) and one imported task (`bulk-0`).
    svc1.delete("scheduled-task:pre-existing")
        .await
        .expect("delete pre-existing");
    svc1.delete("scheduled-task:bulk-0")
        .await
        .expect("delete bulk-0");
    svc1.stop().await;

    // Boot 2: neither deleted task resurrects (including `pre-existing`!), `bulk-499` imports,
    // and scheduled-tasks.json cleanly retires.
    let svc2 = env.start(Fake::default(), "UTC", false).await;
    let loaded2 = tasks(&svc2).await;
    assert_eq!(loaded2.len(), super::MAX_TASKS - 1);
    assert!(
        loaded2.iter().any(|t| t.id == "scheduled-task:bulk-499"),
        "501st task must import once capacity opens after deletion"
    );
    assert!(
        !loaded2
            .iter()
            .any(|t| t.id == "scheduled-task:pre-existing"),
        "deleted already-present task must NOT resurrect during partial import retry"
    );
    assert!(
        !loaded2.iter().any(|t| t.id == "scheduled-task:bulk-0"),
        "deleted imported task must NOT resurrect"
    );
    assert!(
        !legacy_path.exists(),
        "scheduled-tasks.json must retire once all 501 tasks are accounted for"
    );
    svc2.stop().await;
    app.shutdown().await;
}

#[tokio::test]
async fn stop_waits_for_canceled_admission_to_release_replay_key_before_returning() {
    let env = Env::new("stop-releases-replay-key", "2026-04-01T00:00:00.000Z");
    let fake = Fake {
        launch: Box::new(|_| Box::pin(async { Err("Server is shutting down.".into()) })),
        outcome: Box::new(|_, _| Box::pin(std::future::pending())),
        ..Fake::default()
    };
    let service = env.start(fake, "UTC", false).await;
    let hook = service
        .upsert(
            conn_contract::from_json(json!({
                "title": "Cancel Cleanup Hook",
                "prompt": "Hook {{body.id}}",
                "enabled": true,
                "schedule": {
                    "type": "webhook",
                    "dedupe": { "replayKey": "{{body.id}}" }
                },
                "projectId": "p1",
                "workspaceStrategy": { "type": "root" },
                "modelSelection": { "instanceId": "claudeAgent", "model": "claude-haiku-5-5" },
                "runtimeMode": "auto",
                "interactionMode": "default",
            }))
            .expect("hook input"),
        )
        .await
        .expect("upsert hook");
    let token = hook
        .webhook
        .as_ref()
        .expect("webhook endpoint")
        .path
        .rsplit('/')
        .next()
        .expect("token")
        .to_owned();

    // Pause admission AFTER claiming the replay key and logging "accepted", BEFORE spawn.
    let (reached_tx, reached_rx) = tokio::sync::oneshot::channel();
    let (release_tx, release_rx) = tokio::sync::oneshot::channel();
    *service.inner.hooks.admission_pause.lock().unwrap() = Some(WriteGate {
        reached: reached_tx,
        release: release_rx,
    });

    let trigger_svc = service.clone();
    let hook_id = hook.id.clone();
    let trigger_tok = token.clone();
    let admission_task = tokio::spawn(async move {
        trigger_svc
            .trigger_webhook(super::webhook::Delivery {
                hook_id,
                token: trigger_tok,
                method: "POST".into(),
                query: String::new(),
                headers: vec![("content-type".into(), "application/json".into())],
                body: br#"{"id":"ev-cancel-1"}"#.to_vec(),
            })
            .await
    });

    reached_rx.await.expect("admission reached pre-spawn gate");

    let app = env.app().await;
    let now = service.now();
    let expected_replay_key = conn_support::hex::hex(&conn_support::hmac::sha256(b"ev-cancel-1"));
    assert!(
        super::webhook::store::has_replay_key(&app, &hook.id, &expected_replay_key, now)
            .await
            .expect("check replay key before stop"),
        "replay key should be held while admission is paused"
    );

    // Begin stop() while admission owns the replay key: stop() must wait for the admission and
    // its failed/canceled dispatch cleanup before returning.
    let stop_svc = service.clone();
    let stop_task = tokio::spawn(async move {
        stop_svc.stop().await;
    });
    tokio::time::sleep(Duration::from_millis(40)).await;
    assert!(
        !stop_task.is_finished(),
        "stop() must NOT return while admission still owns replay key"
    );

    release_tx.send(()).expect("release admission");
    let _ = admission_task.await.expect("admission join");
    tokio::time::timeout(Duration::from_secs(2), stop_task)
        .await
        .expect("stop finishes cleanly")
        .expect("stop join");

    // Immediately after stop() returns (before app.shutdown()), the replay key MUST already be
    // released and the delivery marked `dispatch_failed`.
    assert!(
        !super::webhook::store::has_replay_key(&app, &hook.id, &expected_replay_key, now)
            .await
            .expect("check replay key after stop"),
        "canceled admission MUST finish releasing its replay key before stop() returns"
    );
    let deliveries = super::webhook::store::list(&app, &hook.id)
        .await
        .expect("list deliveries");
    assert_eq!(deliveries.len(), 1);
    assert_eq!(deliveries[0].outcome, "dispatch_failed");

    app.shutdown().await;
}

#[tokio::test]
async fn deleted_existing_task_not_resurrected_after_malformed_legacy_webhook_repaired() {
    let env = Env::new(
        "delete-malformed-legacy-no-resurrect",
        "2026-04-01T00:00:00.000Z",
    );
    let app = env.app().await;

    let task_id = "scheduled-task:malformed-existing";
    let task_json = json!({
        "id": task_id,
        "title": "Existing Webhook Task",
        "prompt": "Handle {{body.msg}}",
        "enabled": true,
        "schedule": { "type": "webhook" },
        "projectId": "p1",
        "workspaceStrategy": { "type": "root" },
        "modelSelection": { "instanceId": "claudeAgent", "model": "claude-haiku-5-5" },
        "runtimeMode": "auto",
        "interactionMode": "default",
        "runCount": 0,
        "lastRunStatus": "never",
        "createdBy": "user",
        "creationSource": "web",
        "createdAt": "2026-04-01T00:00:00.000Z",
        "updatedAt": "2026-04-01T00:00:00.000Z",
    });

    // 1. Pre-insert the task directly in SQLite WITHOUT any `legacy_imports` per-task marker.
    let existing: ScheduledTask = conn_contract::from_json(task_json.clone()).expect("task");
    let creds = super::webhook::Credentials {
        token: "live-token-abc".to_owned(),
        secret: None,
    };
    app.scope(async || {
        laravel::db::transaction(async |tx| {
            super::upsert_task_in_tx(tx, &existing, Some(&creds)).await
        })
        .await
    })
    .await
    .expect("seed existing sqlite task");

    // 2. Write `scheduled-tasks.json` containing the same task with MALFORMED webhook credentials
    //    so `load_legacy_json` skips it before existing-row marker repair.
    let legacy_path = env.dir.join("scheduled-tasks.json");
    std::fs::write(
        &legacy_path,
        json!({
            "version": 1,
            "tasks": [task_json],
            "webhooks": {
                task_id: { "token": 12345 }
            }
        })
        .to_string(),
    )
    .expect("write malformed legacy json");

    // 3. Boot 1 loads the existing SQLite task while leaving legacy import incomplete.
    let svc1 = env.start(Fake::default(), "UTC", false).await;
    assert_eq!(tasks(&svc1).await.len(), 1);
    assert!(legacy_path.exists(), "malformed legacy file must stay");

    // 4. User deletes the task: deletion MUST atomically write `scheduled_tasks:task:<id>`.
    svc1.delete(task_id).await.expect("delete existing task");
    assert!(tasks(&svc1).await.is_empty());
    svc1.stop().await;

    // 5. Repair the malformed webhook credentials in `scheduled-tasks.json`.
    std::fs::write(
        &legacy_path,
        json!({
            "version": 1,
            "tasks": [task_json],
            "webhooks": {
                task_id: { "token": "repaired-token-xyz" }
            }
        })
        .to_string(),
    )
    .expect("repair legacy json");

    // 6. Boot 2 MUST NOT resurrect the deleted task and must retire the repaired legacy file.
    let svc2 = env.start(Fake::default(), "UTC", false).await;
    assert!(
        tasks(&svc2).await.is_empty(),
        "deleted task MUST NOT resurrect after repairing malformed legacy webhook credentials"
    );
    assert!(
        !legacy_path.exists(),
        "repaired scheduled-tasks.json should retire once every entry is accounted for"
    );
    svc2.stop().await;
    app.shutdown().await;
}

#[tokio::test]
async fn stop_cancels_queued_webhook_delivery_promptly_marks_failed_and_releases_replay_key() {
    let env = Env::new("stop-cancels-queued-webhook", "2026-04-01T00:00:00.000Z");
    let launched = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let launched_clone = Arc::clone(&launched);
    let fake = Fake {
        launch: Box::new(move |_| {
            launched_clone.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            Box::pin(async { Ok("thread-1".into()) })
        }),
        outcome: Box::new(|_, _| Box::pin(std::future::pending())),
        ..Fake::default()
    };
    let service = env.start(fake, "UTC", false).await;
    let hook = service
        .upsert(
            conn_contract::from_json(json!({
                "title": "Queued Permit Hook",
                "prompt": "Hook {{body.id}}",
                "enabled": true,
                "schedule": {
                    "type": "webhook",
                    "dedupe": { "replayKey": "{{body.id}}" }
                },
                "projectId": "p1",
                "workspaceStrategy": { "type": "root" },
                "modelSelection": { "instanceId": "claudeAgent", "model": "claude-haiku-5-5" },
                "runtimeMode": "auto",
                "interactionMode": "default",
            }))
            .expect("hook input"),
        )
        .await
        .expect("upsert hook");
    let token = hook
        .webhook
        .as_ref()
        .expect("webhook endpoint")
        .path
        .rsplit('/')
        .next()
        .expect("token")
        .to_owned();

    // Fill the per-task concurrency permit so the next accepted webhook delivery queues waiting
    // on `permit.acquire_owned()`.
    let held_permit = service
        .inner
        .hooks
        .permit(&hook.id)
        .acquire_owned()
        .await
        .expect("acquire per-task permit");

    let admitted = service
        .trigger_webhook(super::webhook::Delivery {
            hook_id: hook.id.clone(),
            token,
            method: "POST".into(),
            query: String::new(),
            headers: vec![("content-type".into(), "application/json".into())],
            body: br#"{"id":"ev-queued-shutdown"}"#.to_vec(),
        })
        .await
        .expect("trigger queued webhook");
    let delivery_id = match admitted {
        super::webhook::TriggerResult::Accepted {
            delivery_id,
            outcome: "accepted",
        } => delivery_id,
        other => panic!("expected accepted webhook delivery, got {other:?}"),
    };

    // Give the spawned dispatch task a turn to park on `permit.acquire_owned()`.
    tokio::time::sleep(Duration::from_millis(30)).await;
    let app = env.app().await;
    let now = service.now();
    let expected_replay_key =
        conn_support::hex::hex(&conn_support::hmac::sha256(b"ev-queued-shutdown"));
    assert!(
        super::webhook::store::has_replay_key(&app, &hook.id, &expected_replay_key, now)
            .await
            .expect("check replay key before stop"),
        "queued delivery should hold its replay key before shutdown"
    );

    // Call stop() while the per-task permit is STILL held: stop() must wake the queued delivery,
    // settle it cleanly, and return promptly (<1s) instead of waiting 5s to abort!
    let started = std::time::Instant::now();
    service.stop().await;
    let elapsed = started.elapsed();
    assert!(
        elapsed < Duration::from_secs(1),
        "stop() must cancel queued webhook deliveries promptly (<1s), took {elapsed:?}"
    );
    drop(held_permit);

    assert_eq!(
        launched.load(std::sync::atomic::Ordering::SeqCst),
        0,
        "queued delivery cancelled by shutdown must not launch"
    );
    let delivery = super::webhook::store::get(&app, &hook.id, &delivery_id)
        .await
        .expect("load queued delivery")
        .expect("delivery row exists");
    assert_eq!(
        delivery.outcome, "dispatch_failed",
        "queued delivery must NOT remain stuck in `accepted` after shutdown"
    );
    assert!(
        !super::webhook::store::has_replay_key(&app, &hook.id, &expected_replay_key, now)
            .await
            .expect("check replay key after stop"),
        "queued delivery's 7-day replay key MUST be released on shutdown"
    );
    app.shutdown().await;
}

#[tokio::test]
async fn stop_drains_started_delivery_while_cancelling_second_queued_delivery() {
    let env = Env::new("stop-two-queued-webhooks", "2026-04-01T00:00:00.000Z");
    let launched = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let (launch_entered_tx, launch_entered_rx) = tokio::sync::oneshot::channel::<()>();
    let (launch_release_tx, launch_release_rx) = tokio::sync::oneshot::channel::<()>();
    let launch_entered = Arc::new(StdMutex::new(Some(launch_entered_tx)));
    let launch_release = Arc::new(tokio::sync::Mutex::new(Some(launch_release_rx)));
    let launched_clone = Arc::clone(&launched);
    let fake = Fake {
        launch: Box::new(move |_| {
            launched_clone.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            let entered = launch_entered.lock().unwrap().take();
            let release = Arc::clone(&launch_release);
            Box::pin(async move {
                if let Some(tx) = entered {
                    let _ = tx.send(());
                }
                if let Some(rx) = release.lock().await.take() {
                    let _ = rx.await;
                }
                Ok("thread-first".into())
            })
        }),
        outcome: Box::new(|_, _| Box::pin(std::future::pending())),
        ..Fake::default()
    };
    let service = env.start(fake, "UTC", false).await;
    let hook = service
        .upsert(
            conn_contract::from_json(json!({
                "title": "Two Deliveries Hook",
                "prompt": "Hook {{body.id}}",
                "enabled": true,
                "schedule": {
                    "type": "webhook",
                    "dedupe": { "replayKey": "{{body.id}}" }
                },
                "projectId": "p1",
                "workspaceStrategy": { "type": "root" },
                "modelSelection": { "instanceId": "claudeAgent", "model": "claude-haiku-5-5" },
                "runtimeMode": "auto",
                "interactionMode": "default",
            }))
            .expect("hook input"),
        )
        .await
        .expect("upsert hook");
    let token = hook
        .webhook
        .as_ref()
        .expect("webhook endpoint")
        .path
        .rsplit('/')
        .next()
        .expect("token")
        .to_owned();

    // 1. Trigger first delivery and wait until it holds the per-task permit inside `launch`.
    let first = service
        .trigger_webhook(super::webhook::Delivery {
            hook_id: hook.id.clone(),
            token: token.clone(),
            method: "POST".into(),
            query: String::new(),
            headers: vec![("content-type".into(), "application/json".into())],
            body: br#"{"id":"ev-first"}"#.to_vec(),
        })
        .await
        .expect("trigger first");
    let first_id = match first {
        super::webhook::TriggerResult::Accepted {
            delivery_id,
            outcome: "accepted",
        } => delivery_id,
        other => panic!("expected first accepted, got {other:?}"),
    };
    launch_entered_rx.await.expect("first delivery in launch");

    // 2. Queue second accepted delivery behind the held permit.
    let second = service
        .trigger_webhook(super::webhook::Delivery {
            hook_id: hook.id.clone(),
            token,
            method: "POST".into(),
            query: String::new(),
            headers: vec![("content-type".into(), "application/json".into())],
            body: br#"{"id":"ev-second"}"#.to_vec(),
        })
        .await
        .expect("trigger second");
    let second_id = match second {
        super::webhook::TriggerResult::Accepted {
            delivery_id,
            outcome: "accepted",
        } => delivery_id,
        other => panic!("expected second accepted, got {other:?}"),
    };
    tokio::time::sleep(Duration::from_millis(30)).await;

    // 3. Begin stop(), wait briefly for the second queued delivery to cancel, then finish first.
    let stop_started = std::time::Instant::now();
    let stop_svc = service.clone();
    let stop_task = tokio::spawn(async move {
        stop_svc.stop().await;
    });
    tokio::time::sleep(Duration::from_millis(50)).await;
    launch_release_tx.send(()).expect("finish first launch");
    stop_task.await.expect("stop join");
    assert!(
        stop_started.elapsed() < Duration::from_secs(1),
        "stop() must finish promptly once in-flight delivery completes"
    );

    let app = env.app().await;
    let now = service.now();
    let key_first = conn_support::hex::hex(&conn_support::hmac::sha256(b"ev-first"));
    let key_second = conn_support::hex::hex(&conn_support::hmac::sha256(b"ev-second"));
    assert_eq!(launched.load(std::sync::atomic::Ordering::SeqCst), 1);
    assert_eq!(
        super::webhook::store::get(&app, &hook.id, &first_id)
            .await
            .expect("get first")
            .expect("first exists")
            .outcome,
        "accepted"
    );
    assert!(
        super::webhook::store::has_replay_key(&app, &hook.id, &key_first, now)
            .await
            .expect("first key"),
        "started first delivery keeps its replay key"
    );
    assert_eq!(
        super::webhook::store::get(&app, &hook.id, &second_id)
            .await
            .expect("get second")
            .expect("second exists")
            .outcome,
        "dispatch_failed",
        "queued second delivery must be marked dispatch_failed on shutdown"
    );
    assert!(
        !super::webhook::store::has_replay_key(&app, &hook.id, &key_second, now)
            .await
            .expect("second key"),
        "queued second delivery must release its replay key on shutdown"
    );
    app.shutdown().await;
}

#[tokio::test]
async fn stop_abort_after_permit_during_pre_dispatch_settles_delivery_and_releases_replay_key() {
    // Sub-case A: abort during pre-dispatch workspace lookup (`is_non_git_project`) AFTER permit
    // acquisition and `mark_running`, BEFORE runner `launch`.
    {
        let env = Env::new("stop-abort-pre-dispatch-ws", "2026-04-01T00:00:00.000Z");
        let launched = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let launched_clone = Arc::clone(&launched);
        let (ws_entered_tx, ws_entered_rx) = tokio::sync::oneshot::channel::<()>();
        let ws_entered = Arc::new(StdMutex::new(Some(ws_entered_tx)));
        let fake = Fake {
            launch: Box::new(move |_| {
                launched_clone.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                Box::pin(async { Ok("thread-should-not-launch".into()) })
            }),
            non_git: Box::new(move |_| {
                let entered = ws_entered.lock().unwrap().take();
                Box::pin(async move {
                    if let Some(tx) = entered {
                        let _ = tx.send(());
                    }
                    std::future::pending::<bool>().await
                })
            }),
            outcome: Box::new(|_, _| Box::pin(std::future::pending())),
            ..Fake::default()
        };
        let service = env.start(fake, "UTC", false).await;
        service.set_stop_drain_timeout(Duration::from_millis(80));
        // Create hook with `worktree` strategy; upsert calls `workspace_strategy` first, so
        // install a quick `root` task, then switch to `worktree` directly via `edit_store` so the
        // first `non_git` call happens inside `run_task` after permit acquisition.
        let hook = service
            .upsert(
                conn_contract::from_json(json!({
                    "title": "Pre-Dispatch WS Hook",
                    "prompt": "Hook {{body.id}}",
                    "enabled": true,
                    "schedule": {
                        "type": "webhook",
                        "dedupe": { "replayKey": "{{body.id}}" }
                    },
                    "projectId": "p1",
                    "workspaceStrategy": { "type": "root" },
                    "modelSelection": { "instanceId": "claudeAgent", "model": "claude-haiku-5-5" },
                    "runtimeMode": "auto",
                    "interactionMode": "default",
                }))
                .expect("hook input"),
            )
            .await
            .expect("upsert hook");
        service
            .edit_store(|tasks| {
                for task in tasks.iter_mut() {
                    if task.id == hook.id {
                        task.workspace_strategy = conn_contract::from_json(json!({
                            "type": "worktree",
                            "baseRef": "main"
                        }))
                        .expect("worktree strategy");
                    }
                }
            })
            .await;
        let token = hook
            .webhook
            .as_ref()
            .expect("webhook endpoint")
            .path
            .rsplit('/')
            .next()
            .expect("token")
            .to_owned();

        let admitted = service
            .trigger_webhook(super::webhook::Delivery {
                hook_id: hook.id.clone(),
                token,
                method: "POST".into(),
                query: String::new(),
                headers: vec![("content-type".into(), "application/json".into())],
                body: br#"{"id":"ev-pre-dispatch-ws"}"#.to_vec(),
            })
            .await
            .expect("trigger webhook");
        let delivery_id = match admitted {
            super::webhook::TriggerResult::Accepted {
                delivery_id,
                outcome: "accepted",
            } => delivery_id,
            other => panic!("expected accepted, got {other:?}"),
        };

        ws_entered_rx
            .await
            .expect("dispatch entered workspace_strategy after acquiring permit");
        assert!(
            service
                .inner
                .hooks
                .snapshot_pending_deliveries()
                .contains(&delivery_id),
            "delivery_id MUST remain tracked in pending_deliveries during pre-dispatch workspace lookup"
        );

        service.stop().await;

        let app = env.app().await;
        let now = service.now();
        let replay_key = conn_support::hex::hex(&conn_support::hmac::sha256(b"ev-pre-dispatch-ws"));
        assert_eq!(launched.load(std::sync::atomic::Ordering::SeqCst), 0);
        assert!(
            service.inner.hooks.snapshot_pending_deliveries().is_empty(),
            "settled delivery_id must be removed from pending_deliveries"
        );
        let row = super::webhook::store::get(&app, &hook.id, &delivery_id)
            .await
            .expect("load delivery")
            .expect("delivery exists");
        assert_eq!(
            row.outcome, "dispatch_failed",
            "aborted pre-dispatch delivery MUST be settled to dispatch_failed before stop() returns"
        );
        assert!(
            !super::webhook::store::has_replay_key(&app, &hook.id, &replay_key, now)
                .await
                .expect("check replay key"),
            "aborted pre-dispatch delivery MUST release its replay key before stop() returns"
        );
        app.shutdown().await;
    }

    // Sub-case B: abort during `mark_running` DB write AFTER permit acquisition.
    {
        let env = Env::new("stop-abort-pre-dispatch-db", "2026-04-01T00:00:00.000Z");
        let launched = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let launched_clone = Arc::clone(&launched);
        let fake = Fake {
            launch: Box::new(move |_| {
                launched_clone.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                Box::pin(async { Ok("thread-should-not-launch".into()) })
            }),
            outcome: Box::new(|_, _| Box::pin(std::future::pending())),
            ..Fake::default()
        };
        let service = env.start(fake, "UTC", false).await;
        service.set_stop_drain_timeout(Duration::from_millis(80));
        let hook = service
            .upsert(
                conn_contract::from_json(json!({
                    "title": "Pre-Dispatch DB Hook",
                    "prompt": "Hook {{body.id}}",
                    "enabled": true,
                    "schedule": {
                        "type": "webhook",
                        "dedupe": { "replayKey": "{{body.id}}" }
                    },
                    "projectId": "p1",
                    "workspaceStrategy": { "type": "root" },
                    "modelSelection": { "instanceId": "claudeAgent", "model": "claude-haiku-5-5" },
                    "runtimeMode": "auto",
                    "interactionMode": "default",
                }))
                .expect("hook input"),
            )
            .await
            .expect("upsert hook");
        let token = hook
            .webhook
            .as_ref()
            .expect("webhook endpoint")
            .path
            .rsplit('/')
            .next()
            .expect("token")
            .to_owned();

        // Pause the `mark_running` persist write right after permit acquisition.
        let (write_entered_tx, write_entered_rx) = tokio::sync::oneshot::channel();
        let (_write_release_tx, write_release_rx) = tokio::sync::oneshot::channel();
        *service.inner.write_gate.lock().unwrap() = Some(WriteGate {
            reached: write_entered_tx,
            release: write_release_rx,
        });

        let admitted = service
            .trigger_webhook(super::webhook::Delivery {
                hook_id: hook.id.clone(),
                token,
                method: "POST".into(),
                query: String::new(),
                headers: vec![("content-type".into(), "application/json".into())],
                body: br#"{"id":"ev-pre-dispatch-db"}"#.to_vec(),
            })
            .await
            .expect("trigger webhook");
        let delivery_id = match admitted {
            super::webhook::TriggerResult::Accepted {
                delivery_id,
                outcome: "accepted",
            } => delivery_id,
            other => panic!("expected accepted, got {other:?}"),
        };

        write_entered_rx
            .await
            .expect("dispatch entered mark_running DB write after acquiring permit");
        assert!(
            service
                .inner
                .hooks
                .snapshot_pending_deliveries()
                .contains(&delivery_id),
            "delivery_id MUST remain tracked in pending_deliveries during mark_running DB write"
        );

        service.stop().await;

        let app = env.app().await;
        let now = service.now();
        let replay_key = conn_support::hex::hex(&conn_support::hmac::sha256(b"ev-pre-dispatch-db"));
        assert_eq!(launched.load(std::sync::atomic::Ordering::SeqCst), 0);
        assert!(service.inner.hooks.snapshot_pending_deliveries().is_empty());
        let row = super::webhook::store::get(&app, &hook.id, &delivery_id)
            .await
            .expect("load delivery")
            .expect("delivery exists");
        assert_eq!(row.outcome, "dispatch_failed");
        assert!(
            !super::webhook::store::has_replay_key(&app, &hook.id, &replay_key, now)
                .await
                .expect("check replay key"),
            "aborted mark_running delivery MUST release its replay key before stop() returns"
        );
        app.shutdown().await;
    }
}

#[tokio::test]
async fn failed_atomic_settlement_retains_pending_delivery_until_retry_succeeds() {
    let env = Env::new("failed-settle-retains-pending", "2026-04-01T00:00:00.000Z");
    let service = env.start(Fake::default(), "UTC", false).await;
    let hook = service
        .upsert(
            conn_contract::from_json(json!({
                "title": "Failed Settle Retry Hook",
                "prompt": "Hook {{body.id}}",
                "enabled": true,
                "schedule": {
                    "type": "webhook",
                    "dedupe": { "replayKey": "{{body.id}}" }
                },
                "projectId": "p1",
                "workspaceStrategy": { "type": "root" },
                "modelSelection": { "instanceId": "claudeAgent", "model": "claude-haiku-5-5" },
                "runtimeMode": "auto",
                "interactionMode": "default",
            }))
            .expect("hook input"),
        )
        .await
        .expect("upsert hook");
    let token = hook
        .webhook
        .as_ref()
        .expect("webhook endpoint")
        .path
        .rsplit('/')
        .next()
        .expect("token")
        .to_owned();

    // Hold the per-task permit so the delivery stays queued in `pending_deliveries`.
    let held_permit = service
        .inner
        .hooks
        .permit(&hook.id)
        .acquire_owned()
        .await
        .expect("acquire permit");

    let admitted = service
        .trigger_webhook(super::webhook::Delivery {
            hook_id: hook.id.clone(),
            token,
            method: "POST".into(),
            query: String::new(),
            headers: vec![("content-type".into(), "application/json".into())],
            body: br#"{"id":"ev-settle-retry"}"#.to_vec(),
        })
        .await
        .expect("trigger webhook");
    let delivery_id = match admitted {
        super::webhook::TriggerResult::Accepted {
            delivery_id,
            outcome: "accepted",
        } => delivery_id,
        other => panic!("expected accepted, got {other:?}"),
    };
    tokio::time::sleep(Duration::from_millis(30)).await;

    let app = env.app().await;
    let now = service.now();
    let replay_key = conn_support::hex::hex(&conn_support::hmac::sha256(b"ev-settle-retry"));

    // Inject a SQLite trigger that forces every settlement UPDATE to fail.
    app.scope(async || {
        laravel::db::query!(
            "CREATE TRIGGER fail_webhook_delivery_settle \
             BEFORE UPDATE ON scheduled_task_webhook_deliveries \
             BEGIN SELECT RAISE(ABORT, 'simulated settlement write failure'); END"
        )
        .statement()
        .await
    })
    .await
    .expect("create fail trigger");

    service.stop().await;
    drop(held_permit);

    // Because atomic settlement failed, `delivery_id` MUST remain in `pending_deliveries`,
    // the row MUST remain `'accepted'`, and its replay key MUST remain intact (rolled back).
    assert_eq!(
        service.inner.hooks.snapshot_pending_deliveries(),
        vec![delivery_id.clone()],
        "failed atomic settlement MUST NOT drop delivery_id from pending_deliveries"
    );
    let after_fail = super::webhook::store::get(&app, &hook.id, &delivery_id)
        .await
        .expect("get after fail")
        .expect("row exists");
    assert_eq!(after_fail.outcome, "accepted");
    assert!(
        super::webhook::store::has_replay_key(&app, &hook.id, &replay_key, now)
            .await
            .expect("check replay key after failed settle"),
        "failed atomic settlement must roll back and NOT delete replay key independently"
    );

    // Clear the failure trigger and retry settlement: now it MUST succeed and untrack the ID.
    app.scope(async || {
        laravel::db::query!("DROP TRIGGER fail_webhook_delivery_settle")
            .statement()
            .await
    })
    .await
    .expect("drop fail trigger");

    service
        .settle_pending_deliveries("Server is shutting down.")
        .await;

    assert!(
        service.inner.hooks.snapshot_pending_deliveries().is_empty(),
        "successful retry MUST remove delivery_id from pending_deliveries"
    );
    let after_retry = super::webhook::store::get(&app, &hook.id, &delivery_id)
        .await
        .expect("get after retry")
        .expect("row exists");
    assert_eq!(after_retry.outcome, "dispatch_failed");
    assert!(
        !super::webhook::store::has_replay_key(&app, &hook.id, &replay_key, now)
            .await
            .expect("check replay key after retry"),
        "successful retry MUST atomically release the replay key"
    );
    app.shutdown().await;
}

#[tokio::test]
async fn startup_recovery_settles_pending_webhook_deliveries_and_preserves_started_ones() {
    let env = Env::new("startup-settles-pending-hooks", "2026-04-01T00:00:00.000Z");
    let app = env.app().await;
    let now = ms("2026-04-01T00:00:00.000Z");
    let claim_lock = tokio::sync::Mutex::new(());

    let make_row = |delivery_id: &str| super::webhook::store::DeliveryRow {
        delivery_id: delivery_id.to_owned(),
        task_id: "scheduled-task:recover-hook".to_owned(),
        received_at: "2026-04-01T00:00:00.000Z".to_owned(),
        method: "POST".to_owned(),
        query: String::new(),
        headers_json: "{}".to_owned(),
        body: "{}".to_owned(),
        body_bytes: 2,
        body_truncated: false,
        outcome: "accepted".to_owned(),
        signature_verified: false,
        missing_fields_json: "[]".to_owned(),
        rendered_prompt: Some("prompt".to_owned()),
        error: None,
    };

    // Seed one unstarted pending delivery (`del-pending`) and one already-started delivery
    // (`del-started`), each holding a 7-day replay key.
    super::webhook::store::record(&app, &make_row("del-pending"))
        .await
        .expect("record pending");
    super::webhook::store::claim_replay_key(
        &app,
        &claim_lock,
        "scheduled-task:recover-hook",
        "key-pending",
        "del-pending",
        now,
    )
    .await
    .expect("claim pending key");

    super::webhook::store::record(&app, &make_row("del-started"))
        .await
        .expect("record started");
    super::webhook::store::claim_replay_key(
        &app,
        &claim_lock,
        "scheduled-task:recover-hook",
        "key-started",
        "del-started",
        now,
    )
    .await
    .expect("claim started key");
    assert!(
        super::webhook::store::mark_dispatched(&app, "del-started")
            .await
            .expect("mark dispatched"),
        "del-started should transition to started"
    );

    // Direct `settle_unstarted_delivery` MUST NOT touch `del-started` or its replay key.
    assert!(
        !super::webhook::store::settle_unstarted_delivery(&app, "del-started", "shutdown")
            .await
            .expect("settle started returns Ok(false)"),
        "already-started delivery must NOT be settled"
    );
    assert!(
        super::webhook::store::has_replay_key(
            &app,
            "scheduled-task:recover-hook",
            "key-started",
            now
        )
        .await
        .expect("started key still held"),
        "already-started delivery MUST keep its replay key"
    );

    // Booting a fresh `ScheduledTasks` runs `recover_interrupted_runs`, settling `del-pending`
    // while leaving `del-started` and its replay key completely untouched.
    let service = env.start(Fake::default(), "UTC", false).await;

    let pending_after =
        super::webhook::store::get(&app, "scheduled-task:recover-hook", "del-pending")
            .await
            .expect("get pending")
            .expect("pending row exists");
    assert_eq!(pending_after.outcome, "dispatch_failed");
    assert!(
        !super::webhook::store::has_replay_key(
            &app,
            "scheduled-task:recover-hook",
            "key-pending",
            now
        )
        .await
        .expect("check pending key"),
        "startup recovery MUST release leftover unstarted delivery replay keys"
    );

    let started_after =
        super::webhook::store::get(&app, "scheduled-task:recover-hook", "del-started")
            .await
            .expect("get started")
            .expect("started row exists");
    assert_eq!(started_after.outcome, "accepted");
    assert!(
        super::webhook::store::has_replay_key(
            &app,
            "scheduled-task:recover-hook",
            "key-started",
            now
        )
        .await
        .expect("check started key"),
        "startup recovery MUST preserve already-started deliveries and their replay keys"
    );

    service.stop().await;
    app.shutdown().await;
}

#[tokio::test]
async fn startup_recovery_settles_pending_delivery_after_signature_rejection_flood() {
    let env = Env::new("startup-pending-flood", "2026-04-01T00:00:00.000Z");
    let app = env.app().await;
    let now = ms("2026-04-01T00:00:00.000Z");
    let claim_lock = tokio::sync::Mutex::new(());
    let task_id = "scheduled-task:flood-hook";

    let make_row =
        |delivery_id: &str, outcome: &str, received_at: &str| super::webhook::store::DeliveryRow {
            delivery_id: delivery_id.to_owned(),
            task_id: task_id.to_owned(),
            received_at: received_at.to_owned(),
            method: "POST".to_owned(),
            query: String::new(),
            headers_json: "{}".to_owned(),
            body: "{}".to_owned(),
            body_bytes: 2,
            body_truncated: false,
            outcome: outcome.to_owned(),
            signature_verified: outcome == "accepted",
            missing_fields_json: "[]".to_owned(),
            rendered_prompt: (outcome == "accepted").then(|| "prompt".to_owned()),
            error: None,
        };

    // 1. Atomically claim the replay key and record the queued `'pending'` delivery.
    let pending = make_row("del-queued-1", "accepted", "2026-04-01T00:00:00.000Z");
    assert!(
        super::webhook::store::claim_and_record_pending_delivery(
            &app,
            &claim_lock,
            "rk-flood-1",
            now,
            &pending,
        )
        .await
        .expect("atomic claim and pending record")
    );

    // 2. Flood the same task with 55 newer signature rejections (> 50-row main retention cap).
    for i in 1..=55 {
        let rej = make_row(
            &format!("del-rej-{i:02}"),
            "rejected_signature",
            &format!("2026-04-01T00:00:{i:02}.000Z"),
        );
        super::webhook::store::record(&app, &rej)
            .await
            .expect("record signature rejection");
    }

    // The queued `'pending'` delivery MUST survive the 55-rejection flood.
    let before_restart = super::webhook::store::get(&app, task_id, "del-queued-1")
        .await
        .expect("get pending before restart")
        .expect("queued pending delivery must not be pruned by retention");
    assert_eq!(before_restart.outcome, "accepted");
    assert!(
        super::webhook::store::has_replay_key(&app, task_id, "rk-flood-1", now)
            .await
            .expect("replay key held before restart")
    );

    // 3. Boot a fresh `ScheduledTasks` (`recover_interrupted_runs`): settles the surviving pending
    //    delivery to `dispatch_failed`, deletes its replay key, and prunes back to 50 rows.
    let service = env.start(Fake::default(), "UTC", false).await;
    assert!(
        !super::webhook::store::has_replay_key(&app, task_id, "rk-flood-1", now)
            .await
            .expect("replay key released on startup"),
        "startup recovery MUST delete replay key of queued delivery that survived signature flood"
    );
    assert_eq!(
        super::webhook::store::list(&app, task_id)
            .await
            .expect("list after startup")
            .len(),
        usize::try_from(super::webhook::store::MAIN_RETENTION).expect("retention"),
        "settled delivery becomes eligible for normal 50-row retention pruning"
    );

    service.stop().await;
    app.shutdown().await;
}
