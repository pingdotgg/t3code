//! Store-integration tests exercising the real Laravel-backed `ScheduledTasks` +
//! `SecretRequests` alongside `SqliteEngine` (`FakeProvider`) and `conn_mcp::McpService`.

use std::{path::PathBuf, sync::Arc};

use axum::http::{HeaderMap, HeaderValue, Method, StatusCode};
use conn_contract::{ScheduledTaskRunStatus, from_json, to_json};
use conn_engine::{Engine, EngineConfig, ProjectConfig, SqliteEngine, fake::FakeProvider};
use conn_mcp::{
    Caller, ClientCaller, Features, McpConfig, McpService, ScheduledTasksPort, SecretsPort,
    ThreadCredentialRequest,
};
use serde_json::{Value, json};

use crate::{
    laravel_app::AppHandle,
    services::{
        clock::{SystemClock, TestClock},
        scheduled::{
            Config, EngineRunner, ScheduledTasks,
            webhook::{Delivery, TriggerResult},
        },
        secrets::SecretRequests,
    },
};

const ROOT: &str = "/tmp/conn-server-mcp-integration-project";

fn project_id() -> String {
    SqliteEngine::project_id_for(ROOT)
}

fn default_listing() -> Vec<Value> {
    vec![json!({
        "instanceId": "claudeAgent", "driver": "claudeAgent", "displayName": "Claude",
        "enabled": true, "installed": true, "status": "ready",
        "models": [{"slug": "claude-haiku-5-5", "name": "Claude Haiku 5.5"}],
    })]
}

struct Rig {
    dir: PathBuf,
    app: AppHandle,
    engine: Arc<SqliteEngine>,
    service: Arc<McpService>,
    secrets: SecretRequests,
    tasks: ScheduledTasks,
}

impl Drop for Rig {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

async fn boot_rig(name: &str, provider: Arc<dyn conn_provider::Provider>) -> Rig {
    let dir = std::env::temp_dir().join(format!(
        "conn-server-mcp-{name}-{}-{}",
        std::process::id(),
        conn_support::uuid_v4()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let dir = dir.canonicalize().unwrap();
    let app = AppHandle::boot_with_options(&dir, None, None)
        .await
        .unwrap();
    let mut config = EngineConfig::new(dir.join("engine.sqlite"));
    config.projects = vec![ProjectConfig {
        title: "Project".into(),
        workspace_root: ROOT.into(),
    }];
    config.providers = vec![provider];
    let engine = Arc::new(SqliteEngine::open(config).unwrap());
    let secrets = SecretRequests::new(app.clone(), &dir, engine.clone(), Arc::new(SystemClock));
    let tasks = ScheduledTasks::start(Config {
        app: app.clone(),
        state_dir: dir.clone(),
        clock: Arc::new(SystemClock),
        zone: jiff::tz::TimeZone::UTC,
        runner: Arc::new(EngineRunner::new(engine.clone())),
        secret_requests: Some(secrets.clone()),
        start_timer: false,
    })
    .await
    .expect("start scheduled tasks");
    let listed = default_listing();
    let service = McpService::new(McpConfig {
        listen_address: "0.0.0.0:4711".parse().unwrap(),
        refresh_provider: None,
        files: None,
        worktrees: None,
        peers: None,
        settings: None,
        pull_requests: None,
        clone_repository: None,
        features: Features {
            scheduled_tasks: Some(Arc::new(tasks.clone()) as Arc<dyn ScheduledTasksPort>),
            secrets: Some(Arc::new(secrets.clone()) as Arc<dyn SecretsPort>),
            ..Features::default()
        },
        engine: engine.clone(),
        environment_id: "env-test".into(),
        label: "Test".into(),
        server_version: "0.0.0".into(),
        platform: json!({"os": "linux", "arch": "x64"}),
        providers: Arc::new(move || listed.clone()),
    });
    Rig {
        dir,
        app,
        engine,
        service,
        secrets,
        tasks,
    }
}

fn client(write: bool) -> Caller {
    Caller::Client(ClientCaller {
        session_id: if write { "swamp" } else { "reader" }.into(),
        max_runtime_mode: write.then_some("full-access"),
        ..ClientCaller::default()
    })
}

fn agent_of(service: &Arc<McpService>, thread_id: &str) -> Caller {
    let entry = service.issue_thread_credential(ThreadCredentialRequest {
        thread_id: thread_id.to_owned(),
        provider_instance_id: "claudeAgent".into(),
        subagent: false,
        preview: true,
        device: false,
    });
    let token = entry.authorization.strip_prefix("Bearer ").unwrap();
    Caller::Thread(service.resolve_thread_token(token).unwrap())
}

struct Client<'a> {
    service: &'a Arc<McpService>,
    caller: Caller,
    session: Option<String>,
    next_id: u64,
}

impl<'a> Client<'a> {
    async fn open(service: &'a Arc<McpService>, caller: Caller) -> Self {
        let mut c = Self {
            service,
            caller,
            session: None,
            next_id: 1,
        };
        let (status, _, session) = c
            .raw(
                json!({"jsonrpc": "2.0", "id": 0, "method": "initialize", "params": {
                    "protocolVersion": "2025-06-18", "capabilities": {},
                    "clientInfo": {"name": "test", "version": "0"}
                }}),
            )
            .await;
        assert_eq!(status, StatusCode::OK);
        c.session = Some(session.unwrap());
        c
    }

    async fn raw(&self, body: Value) -> (StatusCode, Option<Value>, Option<String>) {
        let mut map = HeaderMap::new();
        map.insert("content-type", HeaderValue::from_static("application/json"));
        map.insert(
            "accept",
            HeaderValue::from_static("application/json, text/event-stream"),
        );
        if let Some(session) = &self.session {
            map.insert("mcp-session-id", HeaderValue::from_str(session).unwrap());
        }
        let reply = self
            .service
            .handle(
                self.caller.clone(),
                &Method::POST,
                &map,
                body.to_string().as_bytes(),
            )
            .await;
        let session = reply
            .headers
            .iter()
            .find(|(n, _)| *n == "mcp-session-id")
            .map(|(_, v)| v.clone());
        (
            reply.status,
            reply.body.map(|b| serde_json::from_str(&b).unwrap()),
            session,
        )
    }

    async fn request(&mut self, method: &str, params: Value) -> Value {
        self.next_id += 1;
        let (status, body, _) = self
            .raw(json!({"jsonrpc": "2.0", "id": self.next_id, "method": method, "params": params}))
            .await;
        assert_eq!(status, StatusCode::OK);
        body.unwrap()
    }

    async fn ok(&mut self, tool: &str, args: Value) -> Value {
        let reply = self
            .request("tools/call", json!({"name": tool, "arguments": args}))
            .await;
        assert_eq!(reply["result"]["isError"], false, "{tool}: {reply}");
        reply["result"]["structuredContent"].clone()
    }

    async fn failure(&mut self, tool: &str, args: Value) -> (String, String) {
        let reply = self
            .request("tools/call", json!({"name": tool, "arguments": args}))
            .await;
        assert_eq!(reply["result"]["isError"], true, "{tool}: {reply}");
        let failure: Value =
            serde_json::from_str(reply["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
        (
            failure["code"].as_str().unwrap().to_owned(),
            failure["message"].as_str().unwrap().to_owned(),
        )
    }
}

async fn launch_thread(
    c: &mut Client<'_>,
    title: &str,
    message: &str,
    runtime_mode: &str,
    interaction_mode: &str,
) -> String {
    c.ok(
        "conn_thread_launch",
        json!({
            "projectId": project_id(),
            "title": title,
            "message": message,
            "modelSelection": {"instanceId": "claudeAgent", "model": "claude-haiku-5-5"},
            "runtimeMode": runtime_mode,
            "interactionMode": interaction_mode,
            "workspaceStrategy": {"type": "root"},
        }),
    )
    .await["threadId"]
        .as_str()
        .unwrap()
        .to_owned()
}

async fn dispatch(engine: &Arc<SqliteEngine>, command: Value) {
    engine.dispatch(from_json(command).unwrap()).await.unwrap();
}

async fn projection_of(engine: &Arc<SqliteEngine>, thread: &str) -> Value {
    engine.get_thread_projection(thread.into()).await.unwrap()
}

async fn await_secret_card(engine: &Arc<SqliteEngine>, thread: &str, label: &str) -> Value {
    let mut changes = engine
        .subscribe_thread(from_json(json!({"threadId": thread})).unwrap())
        .await
        .unwrap();
    loop {
        let projection = projection_of(engine, thread).await;
        if let Some(card) = projection["turnItems"]
            .as_array()
            .unwrap()
            .iter()
            .find(|i| i["type"] == "secret_request" && i["label"] == label)
        {
            return card.clone();
        }
        assert!(
            changes.recv().await.is_some(),
            "thread stream ended before card"
        );
    }
}

fn ask_secret(
    service: &Arc<McpService>,
    thread: &str,
    args: Value,
) -> tokio::task::JoinHandle<Value> {
    let service = service.clone();
    let caller = agent_of(&service, thread);
    tokio::spawn(async move {
        Client::open(&service, caller)
            .await
            .ok("request_secret", args)
            .await
    })
}

/// T3 `sendToThread` refuses an archived thread (`ThreadManagementService.ts:872`), so a
/// bound schedule records the failure and sends nothing, from Run now and from the timer.
#[tokio::test(flavor = "current_thread")]
async fn a_bound_schedule_never_sends_to_an_archived_thread() {
    let fake = FakeProvider::new("claudeAgent");
    let sessions = fake.sessions.clone();
    let rig = boot_rig("schedule-archived", Arc::new(fake)).await;
    let mut operator = Client::open(&rig.service, client(true)).await;
    let thread = launch_thread(&mut operator, "Destination", "baseline", "auto", "default").await;
    operator
        .ok(
            "conn_thread_wait",
            json!({"threadId": thread, "timeoutMs": 5000}),
        )
        .await;
    let clock = TestClock::new(1_800_000_000_000);
    let service = ScheduledTasks::start(Config {
        app: rig.app.clone(),
        state_dir: rig.dir.clone(),
        clock: Arc::new(clock.clone()),
        zone: jiff::tz::TimeZone::UTC,
        runner: Arc::new(EngineRunner::new(rig.engine.clone())),
        secret_requests: None,
        start_timer: true,
    })
    .await
    .expect("start scheduled tasks");
    let task = |id: &str, thread: Option<&str>| {
        let every = if id == "timed" { 60_000 } else { 86_400_000 };
        serde_json::from_value(json!({
            "id": id, "title": id, "prompt": id, "enabled": true,
            "schedule": {"type": "interval", "everyMs": every}, "projectId": project_id(),
            "threadId": thread, "workspaceStrategy": {"type": "root"},
            "modelSelection": {"instanceId": "claudeAgent", "model": "claude-haiku-5-5"},
            "runtimeMode": "auto", "interactionMode": "default",
        }))
        .unwrap()
    };
    for id in ["manual", "timed"] {
        service.upsert(task(id, Some(&thread))).await.unwrap();
    }
    dispatch(
        &rig.engine,
        json!({"type": "thread.archive", "commandId": "archive-destination", "threadId": thread}),
    )
    .await;
    let refusal = format!("Thread {thread} is archived and cannot receive messages.");
    let started = sessions.load(std::sync::atomic::Ordering::SeqCst);
    let runs = |p: &Value| p["runs"].as_array().map_or(0, Vec::len);
    let runs_before = runs(&projection_of(&rig.engine, &thread).await);
    let (code, message) = operator
        .failure(
            "conn_thread_send",
            json!({"threadId": thread, "message": "late", "mode": "queue"}),
        )
        .await;
    assert_eq!(
        (code.as_str(), message.as_str()),
        ("thread_not_sendable", refusal.as_str())
    );

    let manual = service.run_now("manual").await.unwrap();
    assert_eq!(manual.thread_id, None);
    assert_eq!(manual.task.last_run_status, ScheduledTaskRunStatus::Failed);
    assert_eq!(
        manual.task.last_run_error.as_deref(),
        Some(refusal.as_str())
    );

    // The timer: the task is due, and a change wakes the timer's pass.
    let mut updates = service.subscribe();
    clock.set(1_800_000_061_000);
    service.upsert(task("wake", None)).await.unwrap();
    let timed = loop {
        let list = updates.recv().await.unwrap();
        if let Some(timed) = list
            .tasks
            .into_iter()
            .flatten()
            .find(|t| t.id == "timed" && t.last_run_status == ScheduledTaskRunStatus::Failed)
        {
            break timed;
        }
    };
    assert_eq!(timed.last_run_error.as_deref(), Some(refusal.as_str()));
    let projection = projection_of(&rig.engine, &thread).await;
    let sent: Vec<&Value> = projection["messages"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|m| m["scheduledTaskId"].is_string())
        .collect();
    assert!(sent.is_empty(), "{sent:?}");
    assert_eq!(runs(&projection), runs_before, "no new turn");
    assert_eq!(
        sessions.load(std::sync::atomic::Ordering::SeqCst),
        started,
        "no provider start"
    );

    // Restored, the destination takes the next occurrence.
    dispatch(
        &rig.engine,
        json!({"type": "thread.unarchive", "commandId": "unarchive-destination", "threadId": thread}),
    )
    .await;
    let manual = service.run_now("manual").await.unwrap();
    assert_eq!(
        manual.task.last_run_status,
        ScheduledTaskRunStatus::Succeeded
    );
    assert_eq!(manual.thread_id.as_deref(), Some(thread.as_str()));
    let done = operator
        .ok(
            "conn_thread_wait",
            json!({"threadId": thread, "timeoutMs": 5000}),
        )
        .await;
    assert_eq!(done["status"], "completed");
    let projection = projection_of(&rig.engine, &thread).await;
    assert!(
        projection["messages"]
            .as_array()
            .unwrap()
            .iter()
            .any(|m| m["text"] == "echo: manual")
    );
    rig.engine.shutdown().await;
    rig.app.shutdown().await;
}

/// Archives `thread` just before a `message.dispatch` reaches the engine: the archive lands
/// after the caller's read and before its dispatch.
struct ArchiveBeforeDispatch {
    inner: Arc<dyn Engine>,
    thread: String,
}

impl Engine for ArchiveBeforeDispatch {
    fn dispatch(
        &self,
        command: conn_contract::Command,
    ) -> conn_engine::BoxFuture<
        '_,
        Result<
            conn_contract::DispatchCommandResult,
            conn_engine::EngineError<conn_contract::DispatchCommandError>,
        >,
    > {
        Box::pin(async move {
            if to_json(&command)["type"] == "message.dispatch" {
                let archive = json!({"type": "thread.archive", "commandId": "archive-in-between",
                                     "threadId": self.thread});
                self.inner
                    .dispatch(from_json(archive).unwrap())
                    .await
                    .unwrap();
            }
            self.inner.dispatch(command).await
        })
    }

    fn get_thread_projection(
        &self,
        thread_id: conn_contract::ThreadId,
    ) -> conn_engine::BoxFuture<
        '_,
        Result<Value, conn_engine::EngineError<conn_contract::GetThreadProjectionError>>,
    > {
        self.inner.get_thread_projection(thread_id)
    }

    fn subscribe_shell(
        &self,
        input: conn_contract::SubscribeShellInput,
    ) -> conn_engine::BoxFuture<
        '_,
        Result<
            conn_engine::Subscription<
                conn_contract::ShellStreamItem,
                conn_contract::GetShellSnapshotError,
            >,
            conn_engine::EngineError<conn_contract::GetShellSnapshotError>,
        >,
    > {
        self.inner.subscribe_shell(input)
    }

    fn subscribe_thread(
        &self,
        input: conn_contract::SubscribeThreadInput,
    ) -> conn_engine::BoxFuture<
        '_,
        Result<
            conn_engine::Subscription<
                conn_contract::ThreadStreamItem,
                conn_contract::GetThreadProjectionError,
            >,
            conn_engine::EngineError<conn_contract::GetThreadProjectionError>,
        >,
    > {
        self.inner.subscribe_thread(input)
    }
}

/// The archive guard holds inside the engine's admission: an archive that lands between the
/// timer's read of the destination and its dispatch still sends nothing.
#[tokio::test(flavor = "current_thread")]
async fn an_archive_between_the_timers_read_and_dispatch_still_sends_nothing() {
    let fake = FakeProvider::new("claudeAgent");
    let sessions = fake.sessions.clone();
    let rig = boot_rig("schedule-archive-race", Arc::new(fake)).await;
    let mut operator = Client::open(&rig.service, client(true)).await;
    let thread = launch_thread(&mut operator, "Destination", "baseline", "auto", "default").await;
    operator
        .ok(
            "conn_thread_wait",
            json!({"threadId": thread, "timeoutMs": 5000}),
        )
        .await;
    let racing = Arc::new(ArchiveBeforeDispatch {
        inner: rig.engine.clone(),
        thread: thread.clone(),
    });
    let clock = TestClock::new(1_800_000_000_000);
    let service = ScheduledTasks::start(Config {
        app: rig.app.clone(),
        state_dir: rig.dir.clone(),
        clock: Arc::new(clock.clone()),
        zone: jiff::tz::TimeZone::UTC,
        runner: Arc::new(EngineRunner::new(racing)),
        secret_requests: None,
        start_timer: true,
    })
    .await
    .expect("start scheduled tasks");
    let task = |id: &str, thread: Option<&str>| {
        serde_json::from_value(json!({
            "id": id, "title": id, "prompt": id, "enabled": true,
            "schedule": {"type": "interval", "everyMs": if thread.is_some() { 60_000 } else { 86_400_000 }},
            "projectId": project_id(), "threadId": thread, "workspaceStrategy": {"type": "root"},
            "modelSelection": {"instanceId": "claudeAgent", "model": "claude-haiku-5-5"},
            "runtimeMode": "auto", "interactionMode": "default",
        }))
        .unwrap()
    };
    service.upsert(task("timed", Some(&thread))).await.unwrap();
    let before = projection_of(&rig.engine, &thread).await;
    let started = sessions.load(std::sync::atomic::Ordering::SeqCst);
    let mut updates = service.subscribe();
    clock.set(1_800_000_061_000);
    service.upsert(task("wake", None)).await.unwrap();
    let timed = loop {
        let list = updates.recv().await.unwrap();
        if let Some(timed) = list
            .tasks
            .into_iter()
            .flatten()
            .find(|t| t.id == "timed" && t.last_run_status == ScheduledTaskRunStatus::Failed)
        {
            break timed;
        }
    };
    let error = timed.last_run_error.unwrap_or_default();
    assert!(
        error.contains("is archived and cannot receive messages"),
        "{error}"
    );
    let after = projection_of(&rig.engine, &thread).await;
    assert!(
        !after["thread"]["archivedAt"].is_null(),
        "the archive landed"
    );
    let count = |p: &Value, kind: &str| p[kind].as_array().map_or(0, Vec::len);
    assert_eq!(
        count(&after, "messages"),
        count(&before, "messages"),
        "no message"
    );
    assert_eq!(count(&after, "runs"), count(&before, "runs"), "no run");
    assert_eq!(
        sessions.load(std::sync::atomic::Ordering::SeqCst),
        started,
        "no session"
    );
    rig.engine.shutdown().await;
    rig.app.shutdown().await;
}

#[tokio::test(flavor = "current_thread")]
async fn saved_secret_refs_sign_webhooks_with_project_scope_one_use_and_safe_replays() {
    let rig = boot_rig("secret-webhook", Arc::new(FakeProvider::new("claudeAgent"))).await;
    let mut swamp = Client::open(&rig.service, client(true)).await;
    let thread = launch_thread(&mut swamp, "Signing", "hang", "full-access", "default").await;
    let ask = ask_secret(
        &rig.service,
        &thread,
        json!({"label":"Signing key","reason":"Test webhook","clientRequestId":"sign-key"}),
    );
    let card = await_secret_card(&rig.engine, &thread, "Signing key").await;
    rig.secrets
        .answer(
            from_json(json!({
                "threadId": thread,
                "turnItemId": card["id"],
                "answer": {"type": "save", "secret": "test-sign-key"}
            }))
            .unwrap(),
        )
        .await
        .unwrap();
    let saved = ask.await.unwrap();
    let signature = json!({
        "header": "x-signature",
        "encoding": "hex",
        "prefix": "sha256=",
        "secretRef": saved["secretRef"],
        "secret": "must-not-replace-the-ref"
    });
    let wrong = rig
        .tasks
        .upsert(
            from_json(json!({
                "title": "Wrong project",
                "prompt": "Hello",
                "enabled": true,
                "projectId": "other-project",
                "schedule": {"type": "webhook", "signature": signature},
                "workspaceStrategy": {"type": "root"},
                "modelSelection": {"instanceId": "claudeAgent", "model": "claude-haiku-5-5"},
                "runtimeMode": "full-access",
                "interactionMode": "default"
            }))
            .unwrap(),
        )
        .await
        .unwrap_err();
    assert!(
        wrong.to_string().contains("already used or does not exist"),
        "{wrong}"
    );
    let mut agent = Client::open(&rig.service, agent_of(&rig.service, &thread)).await;
    let args = json!({
        "title": "Signed webhook",
        "prompt": "Hello",
        "clientRequestId": "signed-webhook",
        "schedule": {"type": "webhook", "signature": signature}
    });
    let task = agent.ok("schedule_task", args.clone()).await;
    assert_eq!(
        agent.ok("schedule_task", args).await["scheduledTaskId"],
        task["scheduledTaskId"]
    );
    let (code, message) = agent
        .failure(
            "schedule_task",
            json!({
                "prompt": "Hello",
                "clientRequestId": "another-webhook",
                "schedule": {"type": "webhook", "signature": signature}
            }),
        )
        .await;
    assert_eq!(code, "orchestration_error");
    assert!(
        message.contains("already used or does not exist"),
        "{message}"
    );
    let task = rig
        .tasks
        .find(task["scheduledTaskId"].as_str().unwrap())
        .await
        .unwrap();
    let token = task
        .webhook
        .as_ref()
        .unwrap()
        .path
        .rsplit('/')
        .next()
        .unwrap();
    let body = b"{}";
    let signed = format!(
        "sha256={}",
        conn_support::hex::hex(&conn_support::hmac::hmac_sha256(b"test-sign-key", body))
    );
    let result = rig
        .tasks
        .trigger_webhook(Delivery {
            hook_id: task.id.clone(),
            token: token.to_owned(),
            method: "POST".into(),
            query: String::new(),
            headers: vec![("x-signature".into(), signed)],
            body: body.to_vec(),
        })
        .await
        .unwrap();
    assert!(
        matches!(result, TriggerResult::Accepted { .. }),
        "{result:?}"
    );
    assert!(
        !serde_json::to_string(&rig.tasks.list().await)
            .unwrap()
            .contains("test-sign-key")
    );

    // Reopening `app.sqlite` on disk preserves project-scoped one-use `secretRef` consumption
    // and lets exactly one concurrent consumer win.
    let ask_reopen = ask_secret(
        &rig.service,
        &thread,
        json!({"label": "Reopen key", "reason": "Disk reopen", "clientRequestId": "reopen-key"}),
    );
    let card_reopen = await_secret_card(&rig.engine, &thread, "Reopen key").await;
    rig.secrets
        .answer(
            from_json(json!({
                "threadId": thread,
                "turnItemId": card_reopen["id"],
                "answer": {"type": "save", "secret": "test-answer"}
            }))
            .unwrap(),
        )
        .await
        .unwrap();
    let saved_reopen = ask_reopen.await.unwrap();
    let reference = saved_reopen["secretRef"].as_str().unwrap();

    let reopened_app = AppHandle::boot_with_options(&rig.dir, None, None)
        .await
        .unwrap();
    let reopened = SecretRequests::new(
        reopened_app.clone(),
        &rig.dir,
        rig.engine.clone(),
        Arc::new(SystemClock),
    );
    assert_eq!(
        reopened
            .consume(reference, "other-project")
            .await
            .unwrap_err()
            .0,
        "ref_unavailable"
    );
    let project = project_id();
    let (first, second) = tokio::join!(
        reopened.consume(reference, &project),
        reopened.consume(reference, &project)
    );
    assert_eq!(
        usize::from(first.is_ok()) + usize::from(second.is_ok()),
        1,
        "one consumer wins"
    );
    assert_eq!(first.or(second).unwrap(), "test-answer");

    reopened_app.shutdown().await;
    rig.engine.shutdown().await;
    rig.app.shutdown().await;
}
