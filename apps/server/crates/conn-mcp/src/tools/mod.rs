//! The tool handlers and what they share: the caller's limits, engine reads, stable ids.
//! Behaviour follows `apps/server/src/mcp/OrchestratorMcpService.ts` and the toolkit handlers;
//! `README.md` lists where it differs.

use std::sync::Arc;

use conn_support::{
    ids::encode_component as encode,
    modes::{interaction_rank, runtime_rank},
};

use conn_contract::{Command, ThreadId, from_json};
use conn_engine::EngineError;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};

use crate::{Caller, ClientCaller, McpConfig, McpService};

mod annotations;
pub(crate) mod attachments;
mod background;
mod create_threads;
mod devices;
mod html;
mod issues;
mod manage;
mod message;
mod panels;
mod preview;
pub(crate) mod preview_run;
mod projects;
mod pull_request_forge;
mod pull_requests;
mod scheduled;
mod script_completion;
mod secrets;
pub(crate) mod tasks;
mod test_logins;
mod themes;
mod threads;
pub(crate) use threads::{resolve_interaction_mode, resolve_runtime_mode};
mod workflows;
pub(crate) mod worktree;

pub(crate) type Args = Map<String, Value>;

#[derive(Debug, thiserror::Error)]
pub(crate) enum ToolError {
    /// `OrchestratorMcpFailure`: a tool result with `isError: true`.
    #[error("{code}: {message}")]
    Failure { code: &'static str, message: String },
    #[error("{code}: {message}")]
    Worktree { code: &'static str, message: String },
    /// Arguments the schema allows but the call cannot use: JSON-RPC -32602, as TS decoding.
    #[error("invalid params: {0}")]
    InvalidParams(String),
    /// A failure Effect's `McpServer` renders as its plain message (`declaredFailureResult`:
    /// a declared `Error` with a message), as the annotation toolkit's failures are.
    #[error("{0}")]
    Message(String),
    #[error("{message}")]
    Preview { tag: &'static str, message: String },
    /// A failed image tool (`imageToolFailure`): the text, and the tag in `structuredContent`.
    #[error("{message}")]
    Image {
        tag: &'static str,
        operation: &'static str,
        message: String,
    },
}

pub(crate) type ToolResult = Result<Value, ToolError>;

fn trim_non_blank(args: &mut Args, keys: &[&str]) -> Result<(), ToolError> {
    for &key in keys {
        if let Some(Value::String(value)) = args.get_mut(key) {
            *value = value.trim().to_owned();
            if value.is_empty() {
                return Err(ToolError::InvalidParams(format!(
                    "Expected a non-blank string\n  at [\"{key}\"]"
                )));
            }
        }
    }
    Ok(())
}

pub(crate) fn fail(code: &'static str, message: impl Into<String>) -> ToolError {
    ToolError::Failure {
        code,
        message: message.into(),
    }
}

/// Every name in `tools.implemented` has an arm here; a test checks both ways.
#[cfg(test)]
pub(crate) const HANDLED: &[&str] = &[
    "tool_search",
    "conn_workflow_stop",
    "html_render",
    "html_preview",
    "device_list",
    "device_open",
    "device_screenshot",
    "device_close",
    "preview_snapshot",
    "preview_act",
    "preview_run",
    "preview_wait_for",
    "preview_recording_start",
    "preview_recording_stop",
    "preview_open",
    "preview_status",
    "preview_navigate",
    "preview_resize",
    "preview_set_appearance",
    "preview_evaluate",
    "preview_dialog",
    "preview_cdp_endpoint",
    "conn_preview_close",
    "conn_preview_list",
    "mcp_call",
    "mcp_connect",
    "create_threads",
    "conn_attachment_prepare_upload",
    "conn_attachment_discard",
    "conn_thread_send_attachments",
    "conn_worktree_handoff",
    "conn_worktree_list",
    "conn_worktree_status",
    "files_definition",
    "files_selection",
    "files_reveal",
    "panel_open",
    "panel_list_tools",
    "panel_call_tool",
    "panel_set_route",
    "request_secret",
    "save_test_login",
    "request_credentials",
    "fill_credential",
    "conn_theme_read",
    "conn_theme_set",
    "database_query",
    "conn_background_wait",
    "link_pull_request",
    "link_pull_requests",
    "unlink_pull_request",
    "unlink_pull_requests",
    "list_thread_pull_requests",
    "watch_pull_request",
    "unwatch_pull_request",
    "read_pull_request_guide",
    "write_pull_request_guides",
    "pull_request_read",
    "pull_request_list",
    "pull_request_create",
    "pull_request_update",
    "pull_request_respond",
    "pull_request_review",
    "pull_request_merge",
    "ci_logs",
    "ci_rerun",
    "list_issues",
    "read_issue",
    "create_issue",
    "comment_on_issue",
    "set_issue_state",
    "link_issue",
    "unlink_issue",
    "list_thread_issues",
    "annotations_list",
    "annotations_claim",
    "annotations_complete",
    "annotations_release",
    "schedule_task",
    "list_scheduled_tasks",
    "delete_scheduled_task",
    "run_scheduled_task_now",
    "conn_queue",
    "conn_thread_configure",
    "conn_thread_organize",
    "conn_thread_transfer",
    "send_to_user",
    "orchestrator_capabilities",
    "delegate_task",
    "attach_subagent",
    "task_status",
    "task_cancel",
    "conn_thread_list",
    "conn_thread_read",
    "conn_thread_update",
    "conn_thread_send",
    "conn_thread_wait",
    "conn_thread_interrupt",
    "conn_thread_search",
    "conn_pending_request",
    "conn_thread_launch",
    "conn_project_list",
    "conn_project_read",
    "conn_project_create",
    "conn_project_update",
    "conn_project_delete",
    "conn_project_clone",
    "conn_environment_read",
    "conn_environment_links",
    "conn_environment_link",
    "conn_environment_unlink",
    "conn_environment_preferences_update",
];

pub(crate) async fn call(
    service: &Arc<McpService>,
    caller: &Caller,
    name: &str,
    mut args: Args,
    origin: Option<&str>,
) -> ToolResult {
    let cx = Cx {
        service,
        caller,
        origin,
    };
    // A native bearer session's scopes hold here and there alike: checked before the call
    // goes local or to a linked environment.
    if let Some(scope) = crate::peers::native_scope(name) {
        cx.require_scope(scope)?;
    }
    // A remote `delegate_task` names its parent through a link's own client. Otherwise an
    // agent's launch is top-level, unless it names its own thread here as the parent.
    if name == "conn_thread_launch"
        && !matches!(caller, Caller::Client(ClientCaller { linked: true, .. }))
        && !names_own_thread_here(service, caller, &args)
    {
        args.remove("delegatedFrom");
    }
    // A tool that takes a linked environment runs there when `environmentId` names another
    // one; its handler here never sees the field. Other tools name an environment for their
    // own reasons (the one to link or forget).
    if crate::peers::takes_linked_environment(name) {
        let target = match args.remove("environmentId") {
            Some(Value::String(id)) if id != service.config.environment_id => Some(id),
            _ => None,
        };
        if let Some(target) = target {
            // There the thread's parent is here, so only this side can make a follow-up a task.
            if name == "conn_thread_send" {
                let request = args.clone();
                let sent = cx.forward(name, args, target.clone()).await?;
                return crate::remote_tasks::follow_up(&cx, &target, &request, sent).await;
            }
            return cx.forward(name, args, target).await;
        }
    }
    // The peer's own answer goes back as it is; only a call here gets the hint below.
    match call_in(&cx, name, args).await {
        // `threadNotFound`: with links on, a thread id may belong to a linked environment. A
        // peer link's caller, or a fenced one, may not use this environment's links.
        Err(ToolError::Failure {
            code: "thread_not_found",
            message,
        }) if !message.starts_with("The calling")
            && service.links_enabled()
            && !matches!(caller, Caller::Client(ClientCaller { linked: true, .. }))
            && matches!(cx.fencing_link().await, Ok(None)) =>
        {
            Err(fail(
                "thread_not_found",
                format!("{message}{}", crate::peers::THREAD_IDS_HINT),
            ))
        }
        other => other,
    }
}

/// Whether an agent's `conn_thread_launch` stays here and names the calling thread here as its
/// `delegatedFrom`. A launch forwarded to a linked environment never does: there only
/// `delegate_task` names a parent, so this side tracks the task.
fn names_own_thread_here(service: &McpService, caller: &Caller, args: &Args) -> bool {
    let Caller::Thread(thread) = caller else {
        return false;
    };
    let here = service.config.environment_id.as_str();
    let stays_here = args
        .get("environmentId")
        .is_none_or(|id| id.is_null() || id == here);
    let from = args.get("delegatedFrom");
    stays_here
        && from.and_then(|f| f.get("environmentId")) == Some(&Value::from(here))
        && from.and_then(|f| f.get("threadId")) == Some(&Value::from(thread.thread_id.as_str()))
        && from
            .and_then(|f| f.get("title"))
            .is_some_and(Value::is_string)
}

async fn call_in(cx: &Cx<'_>, name: &str, args: Args) -> ToolResult {
    let service = cx.service;
    // Fenced work never changes this environment's scheduled tasks (`McpToolAccess.writes`,
    // `startsThreads` refused).
    let fenced = match name {
        "schedule_task" if !args.contains_key("scheduledTaskId") => {
            Some("schedule tasks in this environment")
        }
        "schedule_task" | "delete_scheduled_task" => {
            Some("change this environment's scheduled tasks")
        }
        "run_scheduled_task_now" => Some("change projects or environment settings"),
        _ => None,
    };
    if let Some(what) = fenced
        && cx.fencing_link().await?.is_some()
    {
        cx.writing_caller().await?;
        cx.assert_not_linked(what).await?;
    }
    match name {
        "conn_workflow_stop" => workflows::stop(cx, &args).await,
        "tool_search" => {
            let caller = cx.require_thread("tool_search")?;
            Ok(
                serde_json::json!({"tools":crate::lock(&service.exposure).search(&caller.provider_session_id, args.get("query").and_then(Value::as_str).unwrap_or_default())}),
            )
        }
        "html_render" => html::render(cx, &args).await,
        "html_preview" => html::preview(cx, &args).await,
        "preview_open"
        | "preview_status"
        | "preview_navigate"
        | "preview_resize"
        | "preview_set_appearance"
        | "preview_evaluate"
        | "preview_dialog"
        | "preview_cdp_endpoint"
        | "conn_preview_close"
        | "conn_preview_list" => preview::call(cx, name, &args).await,
        "preview_snapshot"
        | "preview_act"
        | "preview_wait_for"
        | "preview_recording_start"
        | "preview_recording_stop" => preview::call(cx, name, &args).await,
        "preview_run" => preview_run::run(cx, &args).await,
        "device_list" | "device_open" | "device_screenshot" | "device_close" => {
            devices::call(cx, name, &args).await
        }
        "create_threads" => create_threads::create(cx, &args).await,
        "conn_attachment_prepare_upload" => attachments::prepare(cx, &args).await,
        "conn_attachment_discard" => attachments::discard(cx, &args).await,
        "conn_thread_send_attachments" => attachments::send(cx, &args).await,
        "conn_worktree_handoff" => worktree::handoff(cx, &args).await,
        "conn_worktree_list" => worktree::list(cx, &args).await,
        "conn_worktree_status" => worktree::status(cx).await,
        "orchestrator_capabilities" => projects::capabilities(cx, &args).await,
        "conn_project_list" => projects::list(cx, &args).await,
        "conn_project_read" => projects::read(cx, &args).await,
        "conn_project_create" => projects::create(cx, &args).await,
        "conn_project_update" => projects::update(cx, &args).await,
        "conn_project_delete" => projects::delete(cx, &args).await,
        "conn_project_clone" => projects::clone(cx, &args).await,
        "conn_environment_read" => Ok(projects::environment(cx)),
        "conn_environment_links" => crate::peers::links(cx).await,
        "conn_environment_link" => crate::peers::link(cx, &args).await,
        "conn_environment_unlink" => crate::peers::unlink(cx, &args).await,
        "conn_environment_preferences_update" => crate::peers::preferences_update(cx, &args).await,
        "conn_thread_list" => threads::list(cx, &args).await,
        "conn_thread_read" => threads::read(cx, &args).await,
        "conn_thread_search" => threads::search(cx, &args).await,
        "conn_thread_launch" => threads::launch(cx, &args).await,
        "conn_thread_send" => threads::send(cx, &args).await,
        "conn_thread_wait" => threads::wait(cx, &args).await,
        "conn_thread_interrupt" => threads::interrupt(cx, &args).await,
        "conn_thread_update" => threads::update(cx, &args).await,
        "conn_pending_request" => threads::pending_request(cx, &args).await,
        "conn_queue" => manage::queue(cx, &args).await,
        "conn_thread_configure" => manage::configure(cx, &args).await,
        "conn_thread_organize" => manage::organize(cx, &args).await,
        "conn_thread_transfer" => manage::transfer(cx, &args).await,
        "mcp_call" | "mcp_connect" => panels::invoke(cx, name, &args).await,
        "files_definition" => panels::definition(cx, &args).await,
        "files_selection" | "files_reveal" => panels::files(cx, name, &args).await,
        "panel_open" => panels::open(cx, &args).await,
        "panel_list_tools" => panels::list_tools(cx, &args).await,
        "panel_call_tool" => panels::call_tool(cx, &args).await,
        "panel_set_route" => panels::set_route(cx, &args).await,
        "request_secret" => secrets::request(cx, &args).await,
        "save_test_login" => test_logins::save(cx, &args).await,
        "request_credentials" => test_logins::request(cx, &args).await,
        "fill_credential" => test_logins::fill(cx, &args).await,
        "conn_theme_read" => themes::read(cx, &args).await,
        "conn_theme_set" => themes::set(cx, &args).await,
        "database_query" => panels::database_query(cx, &args).await,
        "send_to_user" => message::send_to_user(cx, &args).await,
        "conn_background_wait" => background::wait(cx, &args).await,
        "delegate_task" => tasks::delegate(cx, &args).await,
        "attach_subagent" => tasks::attach(cx, &args).await,
        "task_status" => tasks::status(cx, &args).await,
        "task_cancel" => tasks::cancel(cx, &args).await,
        "schedule_task" => scheduled::schedule(cx, &args).await,
        "annotations_list" => annotations::list(cx, &args).await,
        "annotations_claim" => annotations::claim(cx, &args).await,
        "annotations_complete" => annotations::complete(cx, &args).await,
        "annotations_release" => annotations::release(cx, &args).await,
        "list_scheduled_tasks" => scheduled::list(cx, &args).await,
        "delete_scheduled_task" => scheduled::delete(cx, &args).await,
        "run_scheduled_task_now" => scheduled::run_now(cx, &args).await,
        "list_issues" => issues::list(cx, &args).await,
        "read_issue" => issues::read(cx, &args).await,
        "create_issue" => issues::create(cx, &args).await,
        "comment_on_issue" => issues::comment(cx, &args).await,
        "set_issue_state" => issues::set_state(cx, &args).await,
        "link_issue" => issues::link(cx, &args).await,
        "unlink_issue" => issues::unlink(cx, &args).await,
        "list_thread_issues" => issues::list_thread(cx, &args).await,
        "link_pull_request" => pull_requests::link(cx, &args).await,
        "link_pull_requests" => pull_requests::link_many(cx, &args).await,
        "unlink_pull_request" => pull_requests::unlink(cx, &args).await,
        "unlink_pull_requests" => pull_requests::unlink_many(cx, &args).await,
        "list_thread_pull_requests" => pull_requests::list_thread(cx, &args).await,
        "watch_pull_request" => pull_requests::set_watching(cx, &args, true).await,
        "unwatch_pull_request" => pull_requests::set_watching(cx, &args, false).await,
        "read_pull_request_guide" => pull_requests::read_guide(cx, &args).await,
        "write_pull_request_guides" => pull_requests::write_guides(cx, &args).await,
        "pull_request_read" => pull_request_forge::read(cx, &args).await,
        "pull_request_list" => pull_request_forge::list(cx, &args).await,
        "pull_request_create" => pull_request_forge::create(cx, &args).await,
        "pull_request_update" => pull_request_forge::update(cx, &args).await,
        "pull_request_respond" => pull_request_forge::respond(cx, &args).await,
        "pull_request_review" => pull_request_forge::review(cx, &args).await,
        "pull_request_merge" => pull_request_forge::merge(cx, &args).await,
        "ci_logs" => pull_request_forge::ci_logs(cx, &args).await,
        "ci_rerun" => pull_request_forge::ci_rerun(cx, &args).await,
        other => Err(fail(
            "capability_denied",
            format!("conn-server does not serve `{other}` yet."),
        )),
    }
}

/// One call's context.
pub(crate) struct Cx<'a> {
    pub(crate) service: &'a Arc<McpService>,
    pub(crate) caller: &'a Caller,
    pub(crate) origin: Option<&'a str>,
}

/// The broadest modes the caller may start or drive threads in.
pub(crate) struct Limits {
    pub runtime_mode: String,
    pub interaction_mode: String,
}

impl Cx<'_> {
    pub(crate) fn config(&self) -> &McpConfig {
        &self.service.config
    }

    fn engine(&self) -> &dyn conn_engine::Engine {
        self.service.config.engine.as_ref()
    }

    fn caller_thread_id(&self) -> Option<&str> {
        match self.caller {
            Caller::Thread(thread) => Some(&thread.thread_id),
            Caller::Client(_) => None,
        }
    }

    fn link(&self, thread_id: &str, title: &str) -> String {
        crate::links::thread_link(self.config(), self.caller, thread_id, title)
    }

    /// TS refuses writes from a client approved read-only before anything else runs.
    fn require_write(&self) -> Result<(), ToolError> {
        match self.caller {
            Caller::Client(client) if client.max_runtime_mode.is_none() => Err(fail(
                "capability_denied",
                "This tool changes the environment, and this MCP client was approved for read-only access.",
            )),
            _ => Ok(()),
        }
    }

    /// Tools that act as the calling thread.
    pub(crate) fn require_thread(
        &self,
        operation: &str,
    ) -> Result<&crate::ThreadCaller, ToolError> {
        match self.caller {
            Caller::Thread(thread) => Ok(thread),
            Caller::Client(_) => Err(fail(
                "thread_credential_required",
                format!(
                    "{operation} acts as the calling Conn thread, so it needs an agent running inside Conn. This MCP client signed in from outside a thread."
                ),
            )),
        }
    }

    fn require_preview(&self) -> Result<(), ToolError> {
        let caller = self.require_thread("This tool")?;
        if caller.preview {
            return Ok(());
        }
        Err(ToolError::Message(
            include_str!("../preview-unavailable.txt").to_owned(),
        ))
    }

    pub(crate) async fn projection(&self, thread_id: &str) -> ToolResult {
        match self
            .engine()
            .get_thread_projection(ThreadId::from(thread_id))
            .await
        {
            Ok(projection) if projection["thread"]["deletedAt"].is_null() => Ok(projection),
            Ok(_) | Err(EngineError::Rejected(_)) => Err(fail(
                "thread_not_found",
                format!("Thread {thread_id} is no longer available."),
            )),
            Err(EngineError::Internal(message)) => Err(internal(message)),
        }
    }

    /// The caller's own thread, for thread callers.
    async fn caller_projection(&self) -> Result<Option<Value>, ToolError> {
        match self.caller_thread_id() {
            Some(id) => self.projection(id).await.map(Some),
            None => Ok(None),
        }
    }

    pub(crate) async fn shell(&self) -> ToolResult {
        self.engine()
            .shell_snapshot()
            .await
            .map_err(|error| match error {
                EngineError::Rejected(_) => internal("The shell snapshot was refused."),
                EngineError::Internal(message) => internal(message),
            })
    }

    pub(crate) async fn limits(&self) -> Result<Limits, ToolError> {
        match self.caller {
            Caller::Thread(_) => {
                let own = self.caller_projection().await?.unwrap_or(Value::Null);
                let thread = &own["thread"];
                Ok(Limits {
                    runtime_mode: thread["runtimeMode"]
                        .as_str()
                        .unwrap_or("approval-required")
                        .to_owned(),
                    interaction_mode: thread["interactionMode"]
                        .as_str()
                        .unwrap_or("default")
                        .to_owned(),
                })
            }
            // `clientModeCeiling`: what it was approved with, narrowed by `T3-Mode-Limit`.
            Caller::Client(client) => {
                let approved = client.max_runtime_mode.unwrap_or("approval-required");
                let (runtime, interaction) = match client.narrowed {
                    Some((runtime, interaction)) => (
                        if runtime_rank(runtime) < runtime_rank(approved) {
                            runtime
                        } else {
                            approved
                        },
                        if interaction_rank(interaction) < interaction_rank("default") {
                            interaction
                        } else {
                            "default"
                        },
                    ),
                    None => (approved, "default"),
                };
                Ok(Limits {
                    runtime_mode: runtime.to_owned(),
                    interaction_mode: interaction.to_owned(),
                })
            }
        }
    }

    /// TS `writingCaller`: refuses a read-only client, then a thread caller that no longer
    /// owns a live run (`loadCaller`, `assertLiveCaller`). Returns the caller's limits.
    pub(crate) async fn writing_caller(&self) -> Result<Limits, ToolError> {
        self.require_write()?;
        let Caller::Thread(caller) = self.caller else {
            return self.limits().await;
        };
        let own = match self.projection(&caller.thread_id).await {
            Ok(projection) => projection,
            Err(ToolError::Failure {
                code: "thread_not_found",
                ..
            }) => {
                return Err(fail(
                    "thread_not_found",
                    "The calling thread was not found.",
                ));
            }
            Err(other) => return Err(other),
        };
        // The shell row holds the pending background work (`isLiveCallerShell` reads the
        // shell); it is needed only when no run is active.
        let shell_row = if has_active_run(&own) {
            None
        } else {
            self.shell().await.ok().and_then(|shell| {
                shell["threads"]
                    .as_array()?
                    .iter()
                    .find(|row| row["id"] == caller.thread_id.as_str())
                    .cloned()
            })
        };
        if !is_live_caller(&own, shell_row.as_ref(), &caller.provider_instance_id) {
            return Err(fail(
                "parent_not_active",
                "The calling provider no longer owns an active thread run.",
            ));
        }
        let thread = &own["thread"];
        Ok(Limits {
            runtime_mode: thread["runtimeMode"]
                .as_str()
                .unwrap_or("approval-required")
                .to_owned(),
            interaction_mode: thread["interactionMode"]
                .as_str()
                .unwrap_or("default")
                .to_owned(),
        })
    }

    /// TS `writesThreads`: the writing caller's checks, then each named thread other than the
    /// caller's own may not run in broader modes than the caller. A thread that does not
    /// exist is left to the handler, which reports it.
    async fn writes_threads(&self, targets: &[Option<&str>]) -> Result<Limits, ToolError> {
        let limits = self.writing_caller().await?;
        for target in targets.iter().flatten() {
            if Some(*target) == self.caller_thread_id() {
                continue;
            }
            match self.projection(target).await {
                Ok(projection) => {
                    self.within_limits(&limits, &projection["thread"])?;
                    self.assert_same_link(&projection["thread"]).await?;
                }
                Err(ToolError::Failure {
                    code: "thread_not_found",
                    ..
                }) => {}
                Err(other) => return Err(other),
            }
        }
        Ok(limits)
    }

    /// A target thread may not run with broader modes than the caller's.
    fn within_limits(&self, limits: &Limits, thread: &Value) -> Result<(), ToolError> {
        let runtime = thread["runtimeMode"]
            .as_str()
            .unwrap_or("approval-required");
        if runtime_rank(runtime) > runtime_rank(&limits.runtime_mode) {
            return Err(fail(
                "runtime_mode_escalation_denied",
                format!(
                    "Child runtime mode {runtime} is broader than parent mode {}.",
                    limits.runtime_mode
                ),
            ));
        }
        let interaction = thread["interactionMode"].as_str().unwrap_or("default");
        if interaction_rank(interaction) > interaction_rank(&limits.interaction_mode) {
            return Err(fail(
                "interaction_mode_escalation_denied",
                format!(
                    "Child interaction mode {interaction} is broader than parent mode {}.",
                    limits.interaction_mode
                ),
            ));
        }
        Ok(())
    }

    /// Dispatches one contract command; returns the sequence of its last event.
    pub(crate) async fn dispatch(&self, command: Value) -> Result<u64, ToolError> {
        dispatch_to(self.engine(), command).await
    }
    /// `clientRequestId`, or a fresh key: retries with the same id replay the first call.
    fn request_key(args: &Args) -> String {
        args.get("clientRequestId")
            .and_then(Value::as_str)
            .map_or_else(conn_support::uuid_v4, str::to_owned)
    }

    /// TS `stableCommandId`: `command:mcp:<namespace>:<operation>:<key>`, each part encoded.
    pub(crate) fn stable_id(&self, prefix: &str, operation: &str, key: &str) -> String {
        format!(
            "{prefix}:mcp:{}:{}:{}",
            encode(&self.caller.namespace()),
            encode(operation),
            encode(key)
        )
    }

    /// A fixed-length id from the caller and a key (TS `launchCommandId`).
    fn hashed_id(&self, prefix: &str, key: &str) -> String {
        let pair = json!([self.caller.namespace(), key]).to_string();
        let digest = Sha256::digest(pair.as_bytes());
        let hex = conn_support::hex::hex(&digest);
        format!("{prefix}{hex}")
    }
}

/// [`Cx::dispatch`] on an engine handle, for work that outlives the call (a delegate's dispatch).
pub(crate) async fn dispatch_to(
    engine: &dyn conn_engine::Engine,
    command: Value,
) -> Result<u64, ToolError> {
    let command: Command = from_json(command).map_err(|e| internal(format!("bad command: {e}")))?;
    match engine.dispatch(command).await {
        Ok(result) => Ok(conn_contract::to_json(&result)["sequence"]
            .as_u64()
            .unwrap_or(0)),
        Err(EngineError::Rejected(error)) => {
            let error = conn_contract::to_json(&error);
            // TS `OrchestratorMcpService` maps `ThreadManagementThreadArchivedError` so.
            let code = if error["cause"]["_tag"] == conn_engine::THREAD_ARCHIVED_ERROR {
                "thread_not_sendable"
            } else {
                "orchestration_error"
            };
            Err(fail(
                code,
                error["message"]
                    .as_str()
                    .unwrap_or("The command was refused.")
                    .to_owned(),
            ))
        }
        Err(EngineError::Internal(message)) => Err(internal(message)),
    }
}

/// Run statuses that make a run the thread's `activeRunId` (the engine's shell rule).
const ACTIVE_RUN_STATUSES: [&str; 4] = ["preparing", "starting", "running", "waiting"];

/// The thread shell's `activeRunId`, from a projection: the latest run that started (queued
/// runs and runs cancelled before they started do not count), if it is still active.
pub(crate) fn has_active_run(projection: &Value) -> bool {
    let Some(runs) = projection["runs"].as_array() else {
        return false;
    };
    runs.iter()
        .filter(|run| {
            let status = run["status"].as_str().unwrap_or_default();
            let never_started = status == "cancelled"
                && run["startedAt"].is_null()
                && run["activeAttemptId"].is_null();
            status != "queued" && !never_started
        })
        .max_by_key(|run| run["ordinal"].as_u64().unwrap_or(0))
        .is_some_and(|run| ACTIVE_RUN_STATUSES.contains(&run["status"].as_str().unwrap_or("")))
}

/// TS `isLiveCallerShell`: an unarchived thread on the caller's provider instance with an
/// active run, or with a background subagent of that instance still pending (background
/// subagents keep their credential until the provider exits).
fn is_live_caller(
    projection: &Value,
    shell_row: Option<&Value>,
    provider_instance_id: &str,
) -> bool {
    let thread = &projection["thread"];
    let background = shell_row
        .and_then(|row| row["pendingBackgroundTasks"].as_array())
        .is_some_and(|tasks| {
            tasks.iter().any(|task| {
                task["kind"] == "subagent" && task["providerInstanceId"] == provider_instance_id
            })
        });
    thread["archivedAt"].is_null()
        && thread["providerInstanceId"] == provider_instance_id
        && (has_active_run(projection) || background)
}

fn internal(message: impl std::fmt::Display) -> ToolError {
    eprintln!("mcp: {message}");
    fail(
        "orchestration_error",
        "Conn could not complete this request.",
    )
}

fn str_arg<'a>(args: &'a Args, key: &str) -> Option<&'a str> {
    args.get(key).and_then(Value::as_str)
}

fn u64_arg(args: &Args, key: &str) -> Option<u64> {
    args.get(key).and_then(Value::as_u64)
}

fn bool_arg(args: &Args, key: &str) -> Option<bool> {
    args.get(key).and_then(Value::as_bool)
}

#[cfg(test)]
mod live_caller_tests {
    use super::is_live_caller;
    use serde_json::json;

    /// `isLiveCallerShell`: with no active run, a background subagent of the caller's instance
    /// in the shell row keeps the caller live; another instance's does not.
    #[test]
    fn a_background_subagent_in_the_shell_keeps_the_caller_live() {
        let projection = json!({
            "thread": {"archivedAt": null, "providerInstanceId": "claudeAgent"},
            "runs": [{"id": "r1", "status": "completed"}],
        });
        let shell = |instance: &str| {
            json!({"pendingBackgroundTasks": [
                {"taskId": "a1", "kind": "subagent", "providerInstanceId": instance},
            ]})
        };
        assert!(!is_live_caller(&projection, None, "claudeAgent"));
        assert!(is_live_caller(
            &projection,
            Some(&shell("claudeAgent")),
            "claudeAgent"
        ));
        assert!(!is_live_caller(
            &projection,
            Some(&shell("codex")),
            "claudeAgent"
        ));
    }
}
