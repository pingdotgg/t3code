//! Drives providers: opens a session per thread, starts turns, and turns `ProviderEvent`s into
//! domain events.
//!
//! Streamed assistant text goes through T3's buffered delivery ([`crate::streaming`]): a
//! running assistant node is never stored, and a streaming message or turn item is stored only
//! at a Markdown boundary or after it was idle. What is stored stays in the log.

mod native_history;

use std::{
    sync::{Arc, Mutex, atomic::Ordering},
    time::Duration,
};

use conn_contract::{ProviderThread, ProviderTurnId, from_json, to_json};
use conn_provider::{
    EnsureThreadInput, InterruptInput, OpenSessionInput, ProviderEvent, ResumeThreadInput,
    RuntimePolicy, RuntimeRequestResponse, Session, SteerInput, SteerStatus, ThreadDisposition,
    TurnInput, TurnMessage, TurnStatus,
};
use serde_json::{Value, json};
use tokio::{
    sync::{mpsc, oneshot},
    time::{Instant, sleep_until},
};

use crate::commands::{Held, RunEnd, failure, finish_run_as, hold_queued, start_next_queued};
use crate::engine::Inner;
use crate::lock;
use crate::store::{Draft, Instance};
use crate::streaming::AssistantStreaming;

/// A thread whose provider session is open.
pub(crate) struct LiveThread {
    session: Arc<dyn Session>,
    /// Grok fixes the approval mode at process launch.
    grok_launch_mode: Option<conn_contract::RuntimeMode>,
    native_resume: bool,
    /// The provider instance the session belongs to. A run on another instance reopens.
    instance: String,
    state: Mutex<LiveState>,
    /// When the session last did anything; the idle reaper closes it after `idle_session`.
    /// Milliseconds by the engine's clock.
    last_used: Mutex<u64>,
    /// Ends the event pump. The pump holds this thread, whose session may hold the event
    /// sender, so a closed channel alone would never end it.
    closed: tokio::sync::Notify,
    /// Waiters for the pump to store the events already sent ([`Inner::events_stored`]).
    stored_waiters: Mutex<Vec<oneshot::Sender<()>>>,
    stored_wanted: tokio::sync::Notify,
    /// How the session's close ended, set before [`Self::closed`] is notified
    /// ([`Inner::close_session`]).
    release: Mutex<Option<conn_provider::Closed>>,
    /// Since when background work has kept this idle session open.
    held_since: Mutex<Option<u64>>,
    /// The provider session's id, for its provider threads.
    provider_session_id: String,
    /// The folder the session works in. Kept here: archiving deletes the session rows while a
    /// session a fresh run moved aside still runs (worktree cleanup must not remove it).
    pub(crate) cwd: Option<String>,
    /// `backgroundTasksEndWithProcess`: releasing the session clears its threads' rosters.
    background_tasks_end_with_process: bool,
    /// The agent tools this session got; revoked when its process ends
    /// ([`crate::EngineHost::session_closed`]), kept for the thread while a shared process runs.
    tools: Option<crate::AgentTools>,
    /// What the session last loaded for this thread (`providerThreadLoadKey` in T3's
    /// `ProviderSessionManager`): a turn start resumes the native thread when it differs.
    loaded_key: Mutex<Option<String>>,
}

/// At most this many closed sessions' tools are kept for a shared process; past it the
/// oldest-found entry is revoked. Far above the threads one container runs.
pub(crate) const MAX_KEPT_TOOLS: usize = 1024;

/// A closed session's agent tools, kept while the shared process that holds them runs.
pub(crate) struct KeptTools {
    /// The provider instance whose process holds them.
    pub(crate) instance: String,
    pub(crate) tools: crate::AgentTools,
}

#[derive(Default)]
struct LiveState {
    provider_thread: Option<ProviderThread>,
    active: Option<ActiveRun>,
    /// Provider turns whose work goes on after their terminal (`background_work.updated`).
    /// Bounded by [`MAX_BACKGROUND_TURNS`].
    background_turns: std::collections::HashSet<String>,
    /// Per-server identity and expiry for an MCP browser sign-in on this native session.
    mcp_sign_ins: std::collections::HashMap<String, (Arc<()>, u64)>,
    /// `responseStreamingMode` of the run's project, read at each turn start, as T3's
    /// `RunExecutionService` reads it per run.
    streaming_mode: crate::ResponseStreamingMode,
}

/// At most this many provider turns are tracked as having background work; a provider that
/// never clears them cannot grow the set without bound.
const MAX_BACKGROUND_TURNS: usize = 64;
/// How many waiting events the pump reads ahead for continuation requests: one channel's worth.
const LOOKAHEAD: usize = 256;

#[derive(Clone)]
struct ActiveRun {
    run_id: String,
    /// The run's ordinal, which its turn's terminal names.
    ordinal: u64,
    root_node_id: String,
    provider_turn_id: Option<ProviderTurnId>,
}

impl LiveThread {
    pub(crate) fn touch(&self, now: u64) {
        *lock(&self.last_used) = now;
    }

    /// Reserve the callback window while the session is still in the live registry.
    pub(crate) fn hold_mcp_sign_in(&self, server: &str, begin: bool, now: u64) -> (Arc<()>, bool) {
        let mut state = lock(&self.state);
        state.mcp_sign_ins.retain(|_, (_, until)| *until > now);
        if !begin && let Some((token, _)) = state.mcp_sign_ins.get(server) {
            return (token.clone(), true);
        }
        let token = Arc::new(());
        state.mcp_sign_ins.insert(
            server.to_owned(),
            (token.clone(), now.saturating_add(600_000)),
        );
        (token, false)
    }

    pub(crate) fn release_mcp_sign_in(&self, server: &str, token: &Arc<()>) {
        let mut state = lock(&self.state);
        if state
            .mcp_sign_ins
            .get(server)
            .is_some_and(|(current, _)| Arc::ptr_eq(current, token))
        {
            state.mcp_sign_ins.remove(server);
        }
    }

    pub(crate) fn session(&self) -> &Arc<dyn Session> {
        &self.session
    }

    pub(crate) fn instance(&self) -> &str {
        &self.instance
    }

    /// The provider thread the session's next turn continues (after a rollback or a fork).
    pub(crate) fn set_provider_thread(&self, thread: ProviderThread) {
        lock(&self.state).provider_thread = Some(thread);
    }

    /// Idle: no run and no provider event for `idle`, and no background work, which holds the
    /// session at most `max_hold` past that (T3's idle pin).
    pub(crate) fn idle_for(
        &self,
        now: u64,
        policy: crate::IdleTimeout,
        max_hold: Duration,
    ) -> bool {
        let Some(idle) = policy.duration(self.native_resume) else {
            return false;
        };
        let elapsed = |since: u64| Duration::from_millis(now.saturating_sub(since));
        let state = lock(&self.state);
        let has_sign_in = state.mcp_sign_ins.values().any(|(_, until)| *until > now);
        let active = state.active.is_some();
        drop(state);
        if active || has_sign_in || elapsed(*lock(&self.last_used)) < idle {
            return false;
        }
        let mut held = lock(&self.held_since);
        let reported = !lock(&self.state).background_turns.is_empty();
        if !reported && !self.session.has_pending_background_work() {
            *held = None;
            return true;
        }
        elapsed(*held.get_or_insert(now)) >= max_hold
    }

    /// Work goes on after the session's last turn (`sessionHasBackgroundWork`).
    pub(crate) fn has_background_work(&self) -> bool {
        !lock(&self.state).background_turns.is_empty() || self.session.has_pending_background_work()
    }

    fn active(&self) -> Option<ActiveRun> {
        lock(&self.state).active.clone()
    }
    fn take_active(&self) -> Option<ActiveRun> {
        lock(&self.state).active.take()
    }
}

/// A stored user message as every provider reads it: chips expanded into a context envelope,
/// citations expanded (`ProviderTurnStartService`, `ProviderTurnControlService.steer`).
fn provider_text(message: &Value) -> String {
    let records = message["context"]["records"]
        .as_array()
        .map_or(&[][..], Vec::as_slice);
    crate::composer_context::project_for_provider(
        message["text"].as_str().unwrap_or_default(),
        records,
    )
}

/// What a turn start needs from the store.
struct TurnContext {
    thread: Value,
    run: Value,
    message: Value,
    cwd: Option<String>,
    /// The thread's own worktree, when the turn runs in it.
    worktree: Option<crate::ThreadWorktree>,
    provider_thread: Option<Value>,
    /// The source to fork natively, on a fork's first turn.
    fork: Option<crate::fork::NativeFork>,
    /// The thread's delivered context handoffs, for what the native thread already holds.
    handoffs: Vec<Value>,
    /// The handoffs this run's turn delivers (`isPendingForRun`).
    ready: Vec<Value>,
    side_note: Option<Value>,
    /// The run starts a new provider conversation (`freshContext`).
    fresh: bool,
    recover_history: bool,
    /// The run goes back to the thread's own conversation past a scheduled fresh run's, so
    /// the session that holds the schedule's conversation is released first.
    leaves_side_conversation: bool,
}

enum StartError {
    /// The run ended before the provider took it (an interrupt or a delete).
    Abandoned,
    /// Shutdown cut off the start before the provider accepted the turn.
    ShuttingDown,
    Failed(String),
}

impl From<String> for StartError {
    fn from(message: String) -> Self {
        Self::Failed(message)
    }
}

fn status_name(status: TurnStatus) -> &'static str {
    match status {
        TurnStatus::Completed => "completed",
        TurnStatus::Interrupted => "interrupted",
        TurnStatus::Cancelled => "cancelled",
        TurnStatus::Failed => "failed",
    }
}

/// Rank external fork/merge history the way T3's `withRecoveryHandoff` does: old transfers
/// first, replacement history next, current-run transfers last.
fn insert_recovery_handoff(
    ready: &mut Vec<Value>,
    run_id: &str,
    handoff: Value,
    previous_provider_thread_id: Option<&str>,
) {
    ready.sort_by_key(|h| h["targetRunId"] == run_id);
    let before_current = ready
        .iter()
        .position(|h| h["targetRunId"] == run_id)
        .unwrap_or(ready.len());
    ready.insert(before_current, handoff);
    if let Some(previous_id) = previous_provider_thread_id {
        for h in ready {
            if h["toProviderThreadId"] == previous_id {
                h["toProviderThreadId"] =
                    json!(crate::merge_back::provisional_provider_thread(run_id));
            }
        }
    }
}

/// Builds the `"Recovered context"` handoff turn item (`ProviderTurnStartService.recoveryRecords`).
fn recovery_handoff_turn_item(
    tx: &crate::store::Tx<'_>,
    thread_id: &str,
    run: &Value,
    previous_provider: &Value,
    handoff: &Value,
    now: &str,
) -> crate::store::StoreResult<Value> {
    let run_id = run["id"].as_str().unwrap_or_default();
    let run_ordinal = run["ordinal"].as_u64().unwrap_or(1);
    let root_node_id = run["rootNodeId"].as_str().unwrap_or_default();
    let previous_selection = tx
        .entities(thread_id, "runs")?
        .into_iter()
        .filter(|candidate| {
            candidate["providerThreadId"] == previous_provider["id"]
                && candidate["ordinal"].as_u64().unwrap_or(0) < run_ordinal
                && !candidate["startedAt"].is_null()
        })
        .max_by_key(|candidate| candidate["ordinal"].as_u64().unwrap_or(0))
        .map(|candidate| candidate["modelSelection"].clone());
    let from_model_selections = match previous_selection {
        Some(selection) => json!([selection]),
        None => json!([]),
    };
    Ok(json!({
        "id": conn_support::ids::join_id("turn-item", &["run", run_id, "signal", "resume-fallback-handoff"]),
        "threadId": thread_id,
        "runId": run_id,
        "nodeId": root_node_id,
        "providerThreadId": previous_provider["id"],
        "providerTurnId": null,
        "nativeItemRef": null,
        "parentItemId": null,
        "ordinal": run_ordinal * 1_000_000,
        "status": "completed",
        "title": "Recovered context",
        "startedAt": now,
        "completedAt": now,
        "updatedAt": now,
        "type": "handoff",
        "contextHandoffId": handoff["id"],
        "fromProviderThreadIds": handoff["fromProviderThreadIds"],
        "toProviderThreadId": handoff["toProviderThreadId"],
        "fromProviderInstanceIds": [previous_provider["providerInstanceId"]],
        "toProviderInstanceId": run["providerInstanceId"],
        "fromModelSelections": from_model_selections,
        "toModel": run["modelSelection"]["model"],
        "strategy": handoff["strategy"],
        "summary": handoff["summaryText"],
    }))
}

impl Inner {
    fn provider_start_error(&self, err: conn_provider::ProviderError) -> StartError {
        if self.shutting_down() {
            StartError::ShuttingDown
        } else {
            StartError::Failed(err.to_string())
        }
    }

    /// Runs a `provider-turn.start` effect. Returns [`EffectSettlement::LeaveUnsettled`] when
    /// shutdown interrupted an unaccepted start so the next start's `reconcile_after_process_loss`
    /// cancels the row and treats the prompt as unaccepted.
    pub(crate) async fn start_turn(
        self: Arc<Self>,
        thread_id: String,
        run_id: String,
    ) -> crate::engine::EffectSettlement {
        let result = Box::pin(self.try_start_turn(&thread_id, &run_id)).await;
        #[cfg(test)]
        {
            let pause = lock(&self.worker_hooks).start_result_pause.take();
            if let Some((paused, release)) = pause {
                let _ = paused.send(());
                let _ = release.await;
            }
        }
        // One write decides, under the store lock, whether Stop got here first: a Stop that
        // commits later sees the start accepted and interrupts the provider turn instead.
        let accepted = result.is_ok();
        let (tid, rid) = (thread_id.clone(), run_id.clone());
        let abandoned = self
            .write(move |tx| {
                let abandoned = tx.start_abandoned(&rid, true);
                if accepted && !abandoned {
                    tx.accept_start(&tid, &rid)?;
                }
                Ok(abandoned)
            })
            .await
            .unwrap_or_else(|e| {
                eprintln!("conn-engine: could not record a turn start: {e}");
                false
            });
        if abandoned {
            self.after_abandoned_start(&thread_id, &run_id, accepted)
                .await;
            return crate::engine::EffectSettlement::Settle(Ok(()));
        }
        match result {
            Ok(()) | Err(StartError::Abandoned) => {}
            // Shutdown cut off a start before the provider accepted it: leave both the run and its
            // outbox row for restart recovery without failing the run or falsely settling acceptance.
            Err(StartError::ShuttingDown) => {
                return crate::engine::EffectSettlement::LeaveUnsettled;
            }
            Err(StartError::Failed(message)) => {
                if let Some(live) = self.live_thread(&thread_id) {
                    live.take_active();
                }
                self.end_run(
                    &thread_id,
                    &run_id,
                    "failed",
                    Some(failure("provider_error", &message, None)),
                    None,
                    RunEnd::Settled,
                )
                .await;
            }
        }
        crate::engine::EffectSettlement::Settle(Ok(()))
    }

    /// `AbandonStart`: Stop ended the run before the provider accepted its turn. The live
    /// session stops sending the run's events to it and gets `abandon_turn_start`, as T3's
    /// worker interrupts the running start; the start's own effect cleans up after it.
    pub(crate) async fn abandon_start(&self, thread_id: &str, run_id: &str) {
        let Some(live) = self.live_thread(thread_id) else {
            return;
        };
        {
            let mut state = lock(&live.state);
            if state.active.as_ref().is_some_and(|a| a.run_id == run_id) {
                state.active = None;
            }
        }
        live.session
            .abandon_turn_start(conn_provider::AbandonTurnStartInput {
                thread_id: thread_id.into(),
                run_id: run_id.into(),
            })
            .await;
    }

    /// The start of a run Stop ended returned. A turn the provider accepted anyway gets
    /// `interrupt_turn`, as T3 interrupts a provider turn that starts after Stop
    /// (`RunExecutionService`, `shouldStartProviderTurn`). The turn observer hears of the end
    /// when it heard of the start.
    async fn after_abandoned_start(
        self: &Arc<Self>,
        thread_id: &str,
        run_id: &str,
        accepted: bool,
    ) {
        if accepted {
            self.events_stored(thread_id).await;
        }
        let live = self.live_thread(thread_id);
        if let Some(live) = &live {
            let mut state = lock(&live.state);
            if state.active.as_ref().is_some_and(|a| a.run_id == run_id) {
                state.active = None;
            }
        }
        if accepted && let Some(live) = live {
            let (tid, rid) = (thread_id.to_owned(), run_id.to_owned());
            let reported = self
                .db(move |store| -> Result<Option<(Value, Value)>, String> {
                    let tx = store.tx()?;
                    let found = (|| {
                        let Some(run) = tx.entity(&tid, "runs", &rid)? else {
                            return Ok(None);
                        };
                        let turn = tx
                            .entities(&tid, "providerTurns")?
                            .into_iter()
                            .filter(|t| {
                                t["runAttemptId"] == run["activeAttemptId"]
                                    && t["status"] == "running"
                            })
                            .max_by_key(|t| t["ordinal"].as_u64().unwrap_or(0));
                        let Some(turn) = turn else { return Ok(None) };
                        let thread = tx
                            .entities(&tid, "providerThreads")?
                            .into_iter()
                            .find(|pt| pt["id"] == turn["providerThreadId"]);
                        Ok(thread.map(|pt| (pt, turn)))
                    })();
                    tx.rollback();
                    found
                })
                .await
                .ok()
                .flatten();
            if let Some((provider_thread, turn)) = reported
                && let (Ok(provider_thread), Ok(provider_turn_id)) =
                    (from_json(provider_thread), from_json(turn["id"].clone()))
                && let Err(e) = live
                    .session
                    .interrupt_turn(InterruptInput {
                        provider_thread,
                        provider_turn_id,
                    })
                    .await
            {
                eprintln!("conn-engine: could not interrupt a turn that started after Stop: {e}");
            }
        }
        if let Some(observer) = &self.observer {
            self.observe_end(observer.clone(), thread_id.to_owned(), run_id.to_owned())
                .await;
        }
    }

    /// Waits until the thread's event pump stored every event its session had sent when this
    /// was called. T3's adapters run ahead of its store, and a capture there completes the run
    /// after the events already sent (`claude_background_subagent_after_root`). It never
    /// waits for an event not sent yet.
    pub(crate) async fn events_stored(&self, thread_id: &str) {
        let Some(live) = self.live_thread(thread_id) else {
            return;
        };
        self.stored(&live).await;
    }

    /// Waits until `live`'s pump stored the events already sent.
    async fn stored(&self, live: &LiveThread) {
        let (done, stored) = oneshot::channel();
        lock(&live.stored_waiters).push(done);
        live.stored_wanted.notify_one();
        // A pump that ended drops the sender.
        let _ = stored.await;
    }

    pub(crate) fn live_thread(&self, thread_id: &str) -> Option<Arc<LiveThread>> {
        lock(&self.live).get(thread_id).cloned()
    }

    async fn end_run(
        self: &Arc<Self>,
        thread_id: &str,
        run_id: &str,
        status: &'static str,
        failure: Option<Value>,
        stop_reason: Option<String>,
        end: RunEnd,
    ) {
        let (thread, run) = (thread_id.to_owned(), run_id.to_owned());
        let (thread_id, run_id) = (thread_id.to_owned(), run_id.to_owned());
        // A usage limit writes no hold: starting checks the limited provider instead
        // (`usageLimitHoldsQueue`), so work on another provider can still start.
        let held_on_failure = failure.as_ref().is_some_and(|f| {
            !matches!(
                f["class"].as_str(),
                Some("validation_error" | "usage_limit")
            )
        });
        let checkpointing = self.checkpoints.is_some();
        let next = self
            .write(move |tx| {
                // A run with a checkpoint scope is captured first (`checkpoint.capture`): a
                // completed one waits, and what follows its end runs after the capture.
                let captured = checkpointing
                    && matches!(status, "completed" | "interrupted" | "cancelled")
                    && tx
                        .entity(&thread_id, "runs", &run_id)?
                        .and_then(|run| run["rootNodeId"].as_str().map(str::to_owned))
                        .map(|root| tx.entity(&thread_id, "nodes", &root))
                        .transpose()?
                        .flatten()
                        .is_some_and(|node| node["checkpointScopeId"].is_string());
                let persisted = if captured && status == "completed" {
                    "waiting"
                } else {
                    status
                };
                let ended = finish_run_as(
                    tx,
                    &thread_id,
                    &run_id,
                    status,
                    persisted,
                    failure,
                    stop_reason.as_deref(),
                    crate::commands::IdleWrite::TurnEnd,
                    end,
                )?;
                if ended
                    && status == "completed"
                    && let Some(reason) = &stop_reason
                {
                    crate::commands::write_provider_stop_reason(tx, &thread_id, &run_id, reason)?;
                }
                // A failure holds the queue, so queued messages do not hit the same wall. A
                // late end of a run that already ended (a start failing after Force stop)
                // holds nothing.
                // Only work that would run on the failed provider is held (`providerFailed`
                // compares the failed run's instance with the next run's).
                if held_on_failure
                    && ended
                    && crate::commands::next_runs_on_failed_provider(tx, &thread_id, &run_id)?
                {
                    hold_queued(tx, &thread_id, Held::ExceptBufferedWakes)?;
                }
                // `checkpoint.capture` waits in the thread's lane, as T3's effect: a rollback
                // admitted meanwhile runs after it and sees the run completed. The capture ends
                // the run's end.
                let effects = if captured {
                    vec![crate::commands::Effect::CaptureCheckpoint {
                        thread_id: thread_id.clone(),
                        run_id: run_id.clone(),
                    }]
                } else {
                    let mut effects = crate::families::on_run_end(tx, &thread_id, &run_id)?;
                    if status == "completed" {
                        crate::commands::release_unattended_holds(tx, &thread_id, &run_id)?;
                    }
                    effects.extend(start_next_queued(tx, &thread_id, None)?);
                    effects
                };
                tx.enqueue(None, &effects)?;
                Ok(captured)
            })
            .await;
        match next {
            Ok(captured) => {
                if captured {
                    return;
                }
            }
            Err(e) => eprintln!("conn-engine: could not end run: {e}"),
        }
        if let Some(observer) = &self.observer {
            self.observe_end(observer.clone(), thread, run).await;
        }
    }

    /// A terminal whose native thread cannot take another turn leaves the provider thread
    /// `error` (`finalProviderThreadStatus`).
    async fn mark_thread_broken(&self, thread_id: &str, run_id: &str) {
        let (tid, rid) = (thread_id.to_owned(), run_id.to_owned());
        let result = self
            .write(move |tx| match tx.entity(&tid, "runs", &rid)? {
                Some(run) => crate::commands::settle_provider_thread(
                    tx,
                    &tid,
                    &run,
                    "error",
                    crate::commands::IdleWrite::TurnEnd,
                ),
                None => Ok(()),
            })
            .await;
        if let Err(e) = result {
            eprintln!("conn-engine: could not mark a provider thread broken: {e}");
        }
    }

    /// Opens a provider session for the thread on `instance` and makes it the thread's live
    /// one. `None`: shutdown began, or another session for the thread won the race.
    pub(crate) async fn open_live(
        self: &Arc<Self>,
        thread_id: &str,
        instance: &str,
        session_id: &str,
        model_selection: &conn_contract::ModelSelection,
        runtime_policy: &RuntimePolicy,
        thread: &Value,
    ) -> Result<Option<Arc<LiveThread>>, String> {
        let subagent = thread["lineage"]["relationshipToParent"] == "subagent";
        // Only a run that names no instance may go to the one configured provider.
        let provider = self.providers.resolve(instance).ok_or_else(|| {
            format!("No provider instance `{instance}` is configured on this server.")
        })?;
        let instance_id = provider.instance_id().as_str().to_owned();
        let mut reused = false;
        let tools = self.host.as_ref().and_then(|host| {
            let session = crate::AgentSession {
                thread_id: thread_id.to_owned(),
                project_id: thread
                    .get("projectId")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                provider_instance_id: provider.instance_id().as_str().to_owned(),
                subagent,
            };
            // T3's `prepareMcpSession`: a credential the shared process still holds is reused
            // when it still fits the session; otherwise it is revoked and a new one issued.
            let kept = lock(&self.kept_tools).remove(thread_id);
            if let Some(kept) = kept {
                if kept.instance == instance_id && host.agent_tools_fit(&session, &kept.tools.key) {
                    reused = true;
                    return Some(kept.tools);
                }
                host.session_closed(&kept.tools.key);
            }
            host.agent_tools(session)
        });
        let opened = match provider
            .open_session(OpenSessionInput {
                thread_id: thread_id.into(),
                provider_session_id: session_id.into(),
                model_selection: model_selection.clone(),
                runtime_policy: runtime_policy.clone(),
                resume_from_session: None,
                mcp_servers: tools
                    .as_ref()
                    .map(|tools| tools.servers.clone())
                    .unwrap_or_default(),
                host: self.host.as_ref().and_then(|host| {
                    host.provider_host(crate::AgentSession {
                        thread_id: thread_id.to_owned(),
                        project_id: thread
                            .get("projectId")
                            .and_then(Value::as_str)
                            .map(str::to_owned),
                        provider_instance_id: provider.instance_id().as_str().to_owned(),
                        subagent,
                    })
                }),
            })
            .await
        {
            Ok(opened) => opened,
            Err(_) if self.shutting_down() => {
                self.unused_tools(thread_id, &instance_id, tools, reused);
                return Ok(None);
            }
            Err(e) => {
                self.unused_tools(thread_id, &instance_id, tools, reused);
                return Err(e.to_string());
            }
        };
        let session: Arc<dyn Session> = Arc::from(opened.session);
        if provider.driver() == "claudeAgent" && tools.is_some() {
            let inner = Arc::downgrade(self);
            let thread_id = thread_id.to_owned();
            session.set_goal_stop_check(Arc::new(move || {
                let inner = inner.clone();
                let tid = thread_id.clone();
                Box::pin(async move {
                    let Some(inner) = inner.upgrade() else {
                        return false;
                    };
                    inner
                        .db(move |store| -> Result<bool, String> {
                            let tx = store.tx()?;
                            crate::families::delegated_task_will_wake(&tx, &tid)
                        })
                        .await
                        .unwrap_or(false)
                })
            }));
        }
        let provider_session = to_json(&opened.provider_session);
        // `open_session` must not yield before the session is in
        // `live`: on the one runtime thread, nothing else can then open a session for
        // this thread or begin shutdown in between. Check again anyway, so a provider
        // that does yield never leaks a session or overwrites one.
        let raced = self.live_thread(thread_id);
        if raced.is_some() || self.shutting_down() {
            self.unused_tools(thread_id, &instance_id, tools, reused);
            session.close().await;
            match raced {
                Some(live) if !self.shutting_down() && live.instance == instance => Ok(Some(live)),
                _ => Ok(None),
            }
        } else {
            let live = Arc::new(LiveThread {
                session,
                grok_launch_mode: (provider.driver() == "grok")
                    .then_some(runtime_policy.runtime_mode),
                native_resume: provider_session["capabilities"]["turns"]["supportsNativeResume"]
                    == true,
                instance: instance.to_owned(),
                state: Mutex::new(LiveState::default()),
                last_used: Mutex::new(self.clock.now_millis()),
                closed: tokio::sync::Notify::new(),
                stored_waiters: Mutex::new(Vec::new()),
                stored_wanted: tokio::sync::Notify::new(),
                release: Mutex::new(None),
                held_since: Mutex::new(None),
                provider_session_id: provider_session["id"]
                    .as_str()
                    .unwrap_or_default()
                    .to_owned(),
                cwd: provider_session["cwd"].as_str().map(str::to_owned),
                background_tasks_end_with_process: opened.background_tasks_end_with_process,
                tools,
                loaded_key: Mutex::new(None),
            });
            lock(&self.live).insert(thread_id.to_owned(), live.clone());
            // The session's row, from `open_session` (T3: the runtime's
            // `providerSession`), before any of its events.
            let tid = thread_id.to_owned();
            self.write(move |tx| {
                tx.append(
                    Draft::new(&tid, "provider-session.updated", provider_session)
                        .payload_instance(),
                )
            })
            .await?;
            tokio::spawn(
                self.clone()
                    .pump(thread_id.to_owned(), live.clone(), opened.events),
            );
            Ok(Some(live))
        }
    }

    /// T3's `restoreMissingWorktree` then `ProviderWorkspaceMissingError`, under the lease the
    /// turn holds: a worktree folder that is gone, or that cleanup left only `node_modules` in,
    /// gets its branch back; a folder that is still no directory fails the turn, naming it,
    /// before a session starts in it.
    async fn ensure_worktree(&self, worktree: crate::ThreadWorktree) -> Result<(), StartError> {
        let path = std::path::PathBuf::from(&worktree.worktree_path);
        if conn_vcs::worktree::needs_checkout(&path).await
            && let Some(host) = &self.host
        {
            host.restore_worktree(worktree).await;
        }
        let folder = path.clone();
        if tokio::task::spawn_blocking(move || folder.is_dir())
            .await
            .unwrap_or(false)
        {
            return Ok(());
        }
        Err(StartError::Failed(format!(
            "This thread's workspace folder no longer exists or is not a directory: {}. \
             Restore the folder at this path before retrying.",
            path.display()
        )))
    }

    async fn try_start_turn(
        self: &Arc<Self>,
        thread_id: &str,
        run_id: &str,
    ) -> Result<(), StartError> {
        if self.shutting_down() {
            return Err(StartError::ShuttingDown);
        }
        let (tid, rid) = (thread_id.to_owned(), run_id.to_owned());
        let context = self
            .db(move |store| -> Result<Option<TurnContext>, String> {
                let tx = store.tx()?;
                let context = (|| {
                    let Some(thread) = tx.thread(&tid)? else {
                        return Ok(None);
                    };
                    let Some(run) = tx.entity(&tid, "runs", &rid)? else {
                        return Ok(None);
                    };
                    let message_id = run["userMessageId"].as_str().unwrap_or_default();
                    let message = tx
                        .entity(&tid, "messages", message_id)?
                        .unwrap_or(Value::Null);
                    let project = tx.project(thread["projectId"].as_str().unwrap_or_default())?;
                    let project_root = project
                        .as_ref()
                        .and_then(|p| p["workspaceRoot"].as_str())
                        .map(str::to_owned);
                    let worktree =
                        thread["worktreePath"]
                            .as_str()
                            .map(|path| crate::ThreadWorktree {
                                worktree_path: path.to_owned(),
                                branch: thread["branch"].as_str().map(str::to_owned),
                                project_root: project_root.clone(),
                            });
                    let cwd = worktree
                        .as_ref()
                        .map(|w| w.worktree_path.clone())
                        .or(project_root);
                    let instance = run["providerInstanceId"].as_str().unwrap_or_default();
                    let same_instance =
                        |pt: &Value| pt["providerInstanceId"].as_str() == Some(instance);
                    // Never resume a provider thread of another instance. Without an active one
                    // of this instance, take its newest root thread (`rootProviderThreadsForProvider`).
                    let fresh = run["freshContext"] == true;
                    let active = match thread["activeProviderThreadId"].as_str() {
                        Some(id) => tx
                            .entity(&tid, "providerThreads", id)?
                            .filter(|pt| same_instance(pt)),
                        None => None,
                    };
                    // A wake acts on the active session; a message continues the conversation,
                    // past a scheduled fresh run's side conversation (`dispatchProviderThread`).
                    let wake = message["notification"].is_object()
                        || crate::commands::is_delegated_completion(&message);
                    let active_id = thread["activeProviderThreadId"].clone();
                    let active = match active {
                        Some(pt) if !wake => {
                            Some(crate::fresh::conversation_thread(&tx, &tid, pt)?)
                        }
                        other => other,
                    };
                    let leaves_side_conversation =
                        !fresh && active.as_ref().is_some_and(|pt| pt["id"] != active_id);
                    let provider_thread = match active {
                        _ if fresh => None,
                        Some(pt) => Some(pt),
                        None => {
                            // A thread older than the last `/clear` holds cleared history.
                            let boundary = crate::fresh::boundary(
                                &tx.entities(&tid, "runs")?,
                                &tx.entities_where(&tid, "turnItems", "type", "user_message")?,
                            );
                            tx.entities_where(
                                &tid,
                                "providerThreads",
                                "providerInstanceId",
                                instance,
                            )?
                            .into_iter()
                            .filter(|pt| {
                                pt["ownerNodeId"].is_null()
                                    && pt["appThreadId"].as_str().is_none_or(|a| a == tid)
                                    && !crate::fresh::predates(pt, boundary)
                            })
                            .max_by_key(|pt| {
                                (
                                    pt["lastRunOrdinal"].as_u64().unwrap_or(0),
                                    pt["updatedAt"].as_str().unwrap_or_default().to_owned(),
                                )
                            })
                        }
                    };
                    let all_handoffs = tx.entities(&tid, "contextHandoffs")?;
                    let uncertain_for = |handoff: &Value, pt: &Value| {
                        handoff["toProviderThreadId"] == pt["id"]
                            && handoff["delivery"]["status"] == "pending"
                            && pt["nativeThreadRef"]["nativeId"].is_string()
                            && handoff["delivery"]["nativeThreadId"] == pt["nativeThreadRef"]["nativeId"]
                    };
                    let recover_history =
                        if let Some(pt) = provider_thread.as_ref().filter(|_| !fresh) {
                            let replace = pt["nativeMetadata"]["connRestoreKeptHistory"] == true
                                || all_handoffs.iter().any(|h| uncertain_for(h, pt));
                            if replace && crate::shell::has_native_background_work(&tx, &tid, pt)? {
                                return Err(
                                    "Stop the active background work before recovering the conversation.".into()
                                );
                            }
                            replace
                                || native_history::abandoned_native_session(&tx, &tid, pt)?
                                || native_history::rejected(&tx, &tid, &run, pt)?
                        } else {
                            false
                        };
                    let fork = match provider_thread {
                        Some(_) => None,
                        None if fresh => None,
                        None => crate::fork::native_fork_input(&tx, &tid)?,
                    };
                    let mut handoffs = all_handoffs.clone();
                    let mut ready = crate::merge_back::pending_for_run(
                        &all_handoffs, &tx.entities(&tid,"runs")?,
                        &tx.entities(&tid,"messages")?, &run
                    );
                    if recover_history && let Some(pt) = provider_thread.as_ref() {
                        for pending in all_handoffs.iter().filter(|h| uncertain_for(h, pt)) {
                            if !ready.iter().any(|h| h["id"] == pending["id"]) {
                                ready.push(pending.clone());
                            }
                        }
                    }
                    let side_note = if thread["lineage"]["sideChat"] == true
                        && !fresh
                        && !crate::merge_back::defers_inline(&message)
                    {
                        let runs = tx.entities(&tid, "runs")?;
                        let boundary = crate::fresh::boundary(
                            &runs,
                            &tx.entities_where(&tid, "turnItems", "type", "user_message")?,
                        );
                        all_handoffs
                            .iter()
                            .find(|h| {
                                h["strategy"] == "manual_context"
                                    && h["transferId"].is_string()
                                    && h["delivery"].is_null()
                                    && runs.iter().any(|r| {
                                        r["id"] == h["targetRunId"]
                                            && r["ordinal"].as_u64().is_some_and(|n| {
                                                n >= boundary
                                                    && n <= run["ordinal"].as_u64().unwrap_or(0)
                                            })
                                    })
                            })
                            .cloned()
                    } else {
                        None
                    };
                    handoffs.retain(|h| h.get("delivery").is_some_and(|d| !d.is_null()));
                    Ok(Some(TurnContext {
                        thread,
                        run,
                        message,
                        cwd,
                        worktree,
                        provider_thread,
                        fork,
                        handoffs,
                        ready,
                        side_note,
                        recover_history,
                        fresh,
                        leaves_side_conversation,
                    }))
                })();
                tx.rollback();
                context
            })
            .await?;
        let Some(mut context) = context else {
            return Err(StartError::Abandoned);
        };
        if let Some(cwd) = self.policy_override.as_ref().and_then(|p| p.cwd.clone()) {
            context.cwd = Some(cwd);
            context.worktree = None;
        }
        if context.run["status"] != "starting" {
            return Err(StartError::Abandoned);
        }
        // T3 starts a turn under the checkout's lease, which worktree cleanup removes it under:
        // a start waits out a removal, and cleanup's last read sees a started run.
        let lease = match (&self.checkpoints, &context.cwd) {
            (Some(locks), Some(cwd)) => Some(locks.workspace(cwd).await),
            _ => None,
        };
        if let Some(worktree) = context.worktree.take() {
            self.ensure_worktree(worktree).await?;
        }

        let model_selection: conn_contract::ModelSelection =
            from_json(context.run["modelSelection"].clone()).map_err(|e| e.to_string())?;
        let mut runtime_policy: RuntimePolicy = from_json(json!({
            "runtimeMode": context.thread["runtimeMode"],
            "interactionMode": context.thread["interactionMode"],
            "cwd": context.cwd,
        }))
        .map_err(|e| e.to_string())?;
        if let Some(policy) = &self.policy_override {
            policy.apply(&mut runtime_policy);
        }

        let instance = context.run["providerInstanceId"]
            .as_str()
            .unwrap_or_default()
            .to_owned();
        let mut replaced_native = context
            .provider_thread
            .as_ref()
            .filter(|_| context.recover_history)
            .and_then(native_thread_id);
        let mut recovery_turn_item: Option<Value> = None;
        if context.recover_history {
            let old_pt = context.provider_thread.clone();
            if self
                .live_thread(thread_id)
                .is_some_and(|live| live.has_background_work())
                || old_pt.as_ref().is_some_and(|pt| {
                    pt["pendingBackgroundTasks"]
                        .as_array()
                        .is_some_and(|tasks| !tasks.is_empty())
                })
            {
                return Err(StartError::Failed(
                    "Stop the active background work before recovering the conversation.".into(),
                ));
            }
            self.close_session(thread_id).await;
            let (tid, rid) = (thread_id.to_owned(), run_id.to_owned());
            let old_pt_for_item = old_pt.clone();
            let (handoff, turn_item) = self
                .write(move |tx| {
                    let thread = tx.thread(&tid)?.ok_or("Missing recovery thread")?;
                    let run = tx
                        .entity(&tid, "runs", &rid)?
                        .filter(crate::commands::is_active)
                        .ok_or("Recovery run ended")?;
                    let handoff =
                        crate::provider_handoff::prepare_recovered_history(tx, &thread, &run)?;
                    tx.append(
                        Draft::new(&tid, "context-handoff.updated", handoff.clone())
                            .run(Some(&rid)),
                    )?;
                    let now = tx.now().to_owned();
                    let item = old_pt_for_item
                        .as_ref()
                        .map(|pt| recovery_handoff_turn_item(tx, &tid, &run, pt, &handoff, &now))
                        .transpose()?;
                    Ok((handoff, item))
                })
                .await?;
            recovery_turn_item = turn_item;
            insert_recovery_handoff(
                &mut context.ready,
                run_id,
                handoff,
                old_pt.as_ref().and_then(|pt| pt["id"].as_str()),
            );
            context.provider_thread = None;
        }
        // A live session of another instance closes; the run opens one on its own instance.
        // A fresh run releases the session too: each holds one native conversation
        // (`sessionsReleasedByFreshContext`). One still running background work stays open
        // beside the new session, as closing it would end that work.
        if let Some(live) = self.live_thread(thread_id) {
            let changed_policy = live
                .grok_launch_mode
                .as_ref()
                .is_some_and(|mode| mode != &runtime_policy.runtime_mode);
            if changed_policy && !context.fresh && live.has_background_work() {
                return Err(
                    "Stop the active Grok background work before switching its permission mode."
                        .to_owned()
                        .into(),
                );
            }
            if context.fresh && live.has_background_work() {
                lock(&self.live).remove(thread_id);
                lock(&self.detached).push((thread_id.to_owned(), live));
            } else if changed_policy
                || live.instance != instance
                || context.fresh
                || context.leaves_side_conversation
            {
                self.close_session(thread_id).await;
            }
        }
        let mut live = match self.live_thread(thread_id) {
            Some(live) => live,
            // The run stays `starting`; the next server start picks it up (`restart.rs`).
            None if self.shutting_down() => return Err(StartError::ShuttingDown),
            None => {
                match self
                    .open_live(
                        thread_id,
                        &instance,
                        &format!("provider-session:{thread_id}:{run_id}"),
                        &model_selection,
                        &runtime_policy,
                        &context.thread,
                    )
                    .await?
                {
                    Some(live) => live,
                    None if self.shutting_down() => return Err(StartError::ShuttingDown),
                    None => return Err(StartError::Abandoned),
                }
            }
        };

        live.touch(self.clock.now_millis());
        let known = lock(&live.state).provider_thread.clone();
        let stored = match (known, context.provider_thread.take()) {
            (Some(known), _) => Some(known),
            (None, Some(stored)) => Some(from_json(stored).map_err(|e| e.to_string())?),
            (None, None) => None,
        };
        // T3's `ProviderTurnStartService` resumes a thread with a native id at every turn
        // start; its session manager skips the load when the session already loaded that
        // native thread with this selection and policy. A rollback's own resume does not
        // count, so a send after a rollback on a new process resumes again.
        let provider_thread = match stored {
            Some(stored) if stored.native_thread_ref.is_some() => {
                let key = thread_load_key(
                    live.session.as_ref(),
                    &stored,
                    &model_selection,
                    &runtime_policy,
                );
                if lock(&live.loaded_key).as_deref() == Some(key.as_str()) {
                    stored
                } else {
                    match live
                        .session
                        .resume_thread(ResumeThreadInput {
                            provider_thread: stored.clone(),
                            thread_id: Some(thread_id.into()),
                            model_selection: Some(model_selection.clone()),
                            runtime_policy: Some(runtime_policy.clone()),
                        })
                        .await
                    {
                        Ok(resumed) => {
                            *lock(&live.loaded_key) = Some(thread_load_key(
                                live.session.as_ref(),
                                &resumed,
                                &model_selection,
                                &runtime_policy,
                            ));
                            resumed
                        }
                        Err(err)
                            if !context.recover_history
                                && !self.shutting_down()
                                && native_history::native_session_load_failed(&err) =>
                        {
                            let old_json = to_json(&stored);
                            if self
                                .has_pending_background_work(thread_id, &live, &old_json)
                                .await?
                            {
                                return Err(StartError::Failed(
                                    "Stop the active background work before recovering the conversation."
                                        .into(),
                                ));
                            }
                            if !self
                                .mark_provider_thread_abandoned(
                                    thread_id, run_id, &old_json, "starting",
                                )
                                .await?
                            {
                                return Err(StartError::Abandoned);
                            }
                            self.close_session(thread_id).await;
                            let fresh_live = match self
                                .open_live(
                                    thread_id,
                                    &instance,
                                    &format!("provider-session:{thread_id}:{run_id}:recover"),
                                    &model_selection,
                                    &runtime_policy,
                                    &context.thread,
                                )
                                .await?
                            {
                                Some(fresh) => fresh,
                                None if self.shutting_down() => {
                                    return Err(StartError::ShuttingDown);
                                }
                                None => return Err(StartError::Abandoned),
                            };
                            let replacement = fresh_live
                                .session
                                .ensure_thread(EnsureThreadInput {
                                    thread_id: thread_id.into(),
                                    title: context.thread["title"].as_str().map(str::to_owned),
                                    model_selection: model_selection.clone(),
                                    runtime_policy: runtime_policy.clone(),
                                    existing_provider_thread: None,
                                })
                                .await
                                .map_err(|e| self.provider_start_error(e))?;
                            let (tid, rid) = (thread_id.to_owned(), run_id.to_owned());
                            let old_for_item = old_json.clone();
                            let (handoff, turn_item) = self
                                .write(move |tx| {
                                    let thread =
                                        tx.thread(&tid)?.ok_or("Missing recovery thread")?;
                                    let run = tx
                                        .entity(&tid, "runs", &rid)?
                                        .filter(|r| r["status"] == "starting")
                                        .ok_or("Recovery run ended")?;
                                    let handoff =
                                        crate::provider_handoff::prepare_recovered_history(
                                            tx, &thread, &run,
                                        )?;
                                    tx.append(
                                        Draft::new(
                                            &tid,
                                            "context-handoff.updated",
                                            handoff.clone(),
                                        )
                                        .run(Some(&rid)),
                                    )?;
                                    let now = tx.now().to_owned();
                                    let item = recovery_handoff_turn_item(
                                        tx,
                                        &tid,
                                        &run,
                                        &old_for_item,
                                        &handoff,
                                        &now,
                                    )?;
                                    Ok((handoff, item))
                                })
                                .await?;
                            recovery_turn_item = Some(turn_item);
                            insert_recovery_handoff(
                                &mut context.ready,
                                run_id,
                                handoff,
                                old_json["id"].as_str(),
                            );
                            context.recover_history = true;
                            replaced_native = native_thread_id(&old_json);
                            live = fresh_live;
                            *lock(&live.loaded_key) = Some(thread_load_key(
                                live.session.as_ref(),
                                &replacement,
                                &model_selection,
                                &runtime_policy,
                            ));
                            replacement
                        }
                        Err(err) => return Err(self.provider_start_error(err)),
                    }
                }
            }
            stored => {
                let thread = match stored {
                    Some(existing) => live
                        .session
                        .ensure_thread(EnsureThreadInput {
                            thread_id: thread_id.into(),
                            title: context.thread["title"].as_str().map(str::to_owned),
                            model_selection: model_selection.clone(),
                            runtime_policy: runtime_policy.clone(),
                            existing_provider_thread: Some(existing),
                        })
                        .await
                        .map_err(|e| self.provider_start_error(e))?,
                    // A fork's first turn: the provider forks the source's native thread.
                    None if context.fork.is_some() => {
                        let fork = context.fork.as_mut().map(|f| {
                            f.input.model_selection = Some(model_selection.clone());
                            f.input.runtime_policy = Some(runtime_policy.clone());
                            f.input.clone()
                        });
                        match fork {
                            Some(input) => match live.session.fork_thread(input).await {
                                Ok(thread) => thread,
                                Err(_) if self.shutting_down() => {
                                    return Err(StartError::ShuttingDown);
                                }
                                Err(_) => {
                                    let pending =
                                        context.fork.take().ok_or(StartError::Abandoned)?.transfer;
                                    let (tid, rid) = (thread_id.to_owned(), run_id.to_owned());
                                    let handoff = self
                                        .write(move |tx| {
                                            let thread = tx
                                                .thread(&tid)?
                                                .ok_or("Fork target disappeared")?;
                                            let run = tx
                                                .entity(&tid, "runs", &rid)?
                                                .filter(crate::commands::is_active)
                                                .ok_or("Fork run ended")?;
                                            let now = tx.now().to_owned();
                                            let place = crate::provider_handoff::Place {
                                                thread_id: &tid,
                                                run_id: &rid,
                                                root_node_id: run["rootNodeId"]
                                                    .as_str()
                                                    .unwrap_or_default(),
                                                ordinal: run["ordinal"].as_u64().unwrap_or(1),
                                                model_selection: &run["modelSelection"],
                                                created_by: &run["createdBy"],
                                                requires_full: true,
                                                queued: false,
                                                now: &now,
                                            };
                                            let switch = crate::provider_handoff::prepare_fork(
                                                tx, &thread, &place, &pending,
                                            )?;
                                            switch.append_records(tx, &tid, &rid, None)?;
                                            tx.append(
                                                Draft::new(
                                                    &tid,
                                                    "turn-item.updated",
                                                    switch.turn_item,
                                                )
                                                .run(Some(&rid)),
                                            )?;
                                            Ok(switch.handoff)
                                        })
                                        .await?;
                                    context.ready.push(handoff);
                                    live.session
                                        .ensure_thread(EnsureThreadInput {
                                            thread_id: thread_id.into(),
                                            title: context.thread["title"]
                                                .as_str()
                                                .map(str::to_owned),
                                            model_selection: model_selection.clone(),
                                            runtime_policy: runtime_policy.clone(),
                                            existing_provider_thread: None,
                                        })
                                        .await
                                        .map_err(|e| self.provider_start_error(e))?
                                }
                            },
                            None => return Err(StartError::Abandoned),
                        }
                    }
                    None => live
                        .session
                        .ensure_thread(EnsureThreadInput {
                            thread_id: thread_id.into(),
                            title: context.thread["title"].as_str().map(str::to_owned),
                            model_selection: model_selection.clone(),
                            runtime_policy: runtime_policy.clone(),
                            existing_provider_thread: None,
                        })
                        .await
                        .map_err(|e| self.provider_start_error(e))?,
                };
                *lock(&live.loaded_key) = Some(thread_load_key(
                    live.session.as_ref(),
                    &thread,
                    &model_selection,
                    &runtime_policy,
                ));
                thread
            }
        };
        let root = context.run["rootNodeId"]
            .as_str()
            .unwrap_or_default()
            .to_owned();
        let attempt_id = format!("{run_id}:attempt:1");
        let mut provider_thread_json = to_json(&provider_thread);
        if replaced_native.is_some() && native_thread_id(&provider_thread_json) == replaced_native {
            self.close_session(thread_id).await;
            return Err(StartError::Failed(
                "The provider returned the previous native thread during context recovery.".into(),
            ));
        }
        if provider_thread_json.is_object() {
            provider_thread_json["providerInstanceId"] = json!(instance);
            // `runningProviderThread` in T3's `ProviderTurnStartService`.
            let ordinal = context.run["ordinal"].clone();
            if provider_thread_json["firstRunOrdinal"].is_null() {
                provider_thread_json["firstRunOrdinal"] = ordinal.clone();
            }
            provider_thread_json["lastRunOrdinal"] = ordinal;
            // T3 marks it `active` here; the run's end marks it `idle` again
            // (`RunExecutionService`, `finalProviderThreadStatus`). `updatedAt` is the
            // write's time.
            provider_thread_json["status"] = json!("active");
        }
        if provider_thread_json
            .get("appThreadId")
            .is_none_or(Value::is_null)
        {
            provider_thread_json["appThreadId"] = json!(thread_id);
        }
        // The provider gets the running row and echoes it, as T3's `startTurn` input.
        let provider_thread: ProviderThread =
            from_json(provider_thread_json.clone()).unwrap_or(provider_thread);
        {
            let mut state = lock(&live.state);
            state.provider_thread = Some(provider_thread.clone());
            state.streaming_mode = self
                .host
                .as_ref()
                .map_or_else(crate::ResponseStreamingMode::default, |host| {
                    host.response_streaming_mode(context.thread["projectId"].as_str())
                });
            state.active = Some(ActiveRun {
                run_id: run_id.to_owned(),
                ordinal: context.run["ordinal"].as_u64().unwrap_or(1),
                root_node_id: root.clone(),
                provider_turn_id: None,
            });
        }
        let (tid, rid, aid, root_id) = (
            thread_id.to_owned(),
            run_id.to_owned(),
            attempt_id.clone(),
            root.clone(),
        );
        // Save the destination along with the replacement provider thread. A crash between
        // this transaction and delivery must leave the fork/merge source eligible for replay.
        let mut rebound = Vec::new();
        if context.recover_history {
            for handoff in &mut context.ready {
                if crate::merge_back::is_provisional(&handoff["toProviderThreadId"]) {
                    handoff["toProviderThreadId"] = provider_thread_json["id"].clone();
                    rebound.push(handoff.clone());
                }
            }
        }
        let fork_transfer = context.fork.as_ref().map(|f| f.transfer.clone());
        // The running row, for the handoff delivery after the write below takes its copy.
        let running_json = provider_thread_json.clone();
        let checkpoint_cwd = self
            .checkpoints
            .as_ref()
            .and(context.cwd.clone())
            .filter(|_| context.thread["lineage"]["sideChat"] != true);
        let started = self
            .write(move |tx| {
                let Some(mut run) = tx.entity(&tid, "runs", &rid)? else {
                    return Ok(None);
                };
                if run["status"] != "starting" {
                    return Ok(None);
                }
                let now = tx.now().to_owned();
                let pt_id = provider_thread_json["id"].clone();
                let activating = tx
                    .thread(&tid)?
                    .is_some_and(|thread| thread["activeProviderThreadId"] != pt_id);
                let draft = |event_type, payload| {
                    Draft::new(&tid, event_type, payload)
                        .run(Some(&rid))
                        .node(Some(&root_id))
                };
                for mut handoff in rebound {
                    handoff["updatedAt"] = json!(now);
                    tx.append(draft("context-handoff.updated", handoff))?;
                }
                if let Some(mut item) = recovery_turn_item {
                    item["providerThreadId"] = pt_id.clone();
                    item["toProviderThreadId"] = pt_id.clone();
                    tx.append(draft("turn-item.updated", item))?;
                }
                let mut stored_row = None;
                // `providerTurnOrdinal`: after every turn already on the provider thread, as a
                // goal run Codex continued holds more turns than runs.
                let turn_ordinal = match provider_thread_json["id"].as_str() {
                    Some(id) => tx
                        .entities_where(&tid, "providerTurns", "providerThreadId", id)?
                        .iter()
                        .filter_map(|turn| turn["ordinal"].as_u64())
                        .max()
                        .unwrap_or(0),
                    None => 0,
                } + 1;
                if let Some(id) = provider_thread_json["id"].as_str() {
                    let mut running = provider_thread_json.clone();
                    running["updatedAt"] = json!(now);
                    // The session's cached row predates goal updates the provider reported since.
                    if let Some(goal) = tx
                        .entity(&tid, "providerThreads", id)?
                        .and_then(|stored| stored.get("goal").cloned())
                    {
                        running["goal"] = goal;
                    }
                    tx.append(
                        Draft::new(&tid, "provider-thread.updated", running.clone())
                            .instance_of(&run),
                    )?;
                    stored_row = Some(running);
                }
                if let Some(transfer) = &fork_transfer {
                    tx.append(
                        Draft::new(
                            &tid,
                            "context-transfer.updated",
                            crate::fork::consumed(transfer, &provider_thread_json, &run, &now),
                        )
                        .instance_of(&run)
                        .run(Some(&rid)),
                    )?;
                }
                // The provider row also activates the pointer in the projection.
                // Preserve the normal turn-start metadata event for a newly selected thread.
                if activating && let Some(mut thread) = tx.thread(&tid)? {
                    thread["activeProviderThreadId"] = pt_id.clone();
                    tx.append(
                        Draft::new(&tid, "thread.metadata-updated", thread).payload_instance(),
                    )?;
                }
                let mut attempt = json!({
                    "id": aid,
                    "runId": rid,
                    "attemptOrdinal": 1,
                    "rootNodeId": root_id,
                    "providerInstanceId": run["providerInstanceId"],
                    "providerThreadId": pt_id,
                    "providerTurnId": null,
                    "reason": "initial",
                    "status": "running",
                    "startedAt": now,
                    "completedAt": null,
                });
                if provider_thread_json["driver"] == "codex"
                    && let Some(native) = native_thread_id(&provider_thread_json)
                {
                    attempt["nativeThreadId"] = json!(native);
                }
                tx.append(draft("run-attempt.created", attempt))?;
                run["status"] = json!("running");
                run["startedAt"] = json!(now);
                run["activeAttemptId"] = json!(aid);
                run["providerThreadId"] = pt_id.clone();
                tx.append(draft("run.updated", run.clone()))?;
                let mut scope = None;
                if let Some(mut node) = tx.entity(&tid, "nodes", &root_id)? {
                    if let Some(cwd) = &checkpoint_cwd {
                        scope = Some(crate::checkpoint::ensure_scope(
                            tx, &tid, &run, &mut node, &pt_id, cwd,
                        )?);
                    }
                    node["status"] = json!("running");
                    node["startedAt"] = json!(now);
                    node["providerThreadId"] = pt_id;
                    tx.append(draft("node.updated", node))?;
                }
                Ok(Some((scope, stored_row, turn_ordinal)))
            })
            .await?;
        let Some((scope, stored_row, turn_ordinal)) = started else {
            live.take_active();
            return Err(StartError::Abandoned);
        };
        // The turn, the live cache and the handoffs get the row just stored, goal included: a
        // provider shows a goal change only against the row its turn started with.
        let (provider_thread, running_json) = match stored_row {
            Some(row) => {
                let provider_thread = from_json(row.clone()).unwrap_or(provider_thread);
                lock(&live.state).provider_thread = Some(provider_thread.clone());
                (provider_thread, row)
            }
            None => (provider_thread, running_json),
        };
        // The baseline holds no change of this turn: the provider has not had the message.
        if let Some((scope_id, cwd)) = scope {
            self.capture_baseline(
                &scope_id,
                &cwd,
                context.run["ordinal"].as_u64().unwrap_or(1),
            )
            .await;
        }
        drop(lease);
        if let Some(observer) = &self.observer {
            observer
                .turn_started(crate::TurnPoint {
                    thread_id: thread_id.to_owned(),
                    run_id: run_id.to_owned(),
                    run_ordinal: context.run["ordinal"].as_u64().unwrap_or(1),
                    root_node_id: root.clone(),
                    cwd: context.cwd.clone(),
                })
                .await;
        }

        if self.shutting_down() {
            return Err(StartError::ShuttingDown);
        }
        let app_thread = from_json(context.thread.clone()).map_err(|e| e.to_string())?;
        let user_text = provider_text(&context.message);
        let delivery = self
            .deliver_handoffs(
                &live,
                &context.ready,
                &context.handoffs,
                &context.message,
                &provider_thread,
                &running_json,
                thread_id,
                run_id,
                &user_text,
            )
            .await?;
        let intro = delivery
            .as_ref()
            .map(|plan| plan.inline_text())
            .into_iter()
            .chain(
                context
                    .side_note
                    .as_ref()
                    .and_then(|note| note["summaryText"].as_str())
                    .map(str::to_owned),
            )
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join("\n\n");
        let text = crate::handoff::with_inline_context(&intro, &user_text);
        let input = TurnInput {
            // The provider decides from the turn ordinal, as before.
            native_thread_has_turns: None,
            restart_continuation_of_run_id: context.run["restartContinuationOfRunId"]
                .as_str()
                .map(Into::into),
            app_context: self
                .app_context(thread_id.to_owned())
                .await
                .unwrap_or_default(),
            app_thread,
            thread_id: thread_id.into(),
            run_id: run_id.into(),
            run_ordinal: context.run["ordinal"].as_u64().unwrap_or(1) as u32,
            provider_turn_ordinal: u32::try_from(turn_ordinal).unwrap_or(u32::MAX),
            attempt_id: attempt_id.as_str().into(),
            root_node_id: root.as_str().into(),
            provider_thread,
            message: TurnMessage {
                created_by: from_json(context.message["createdBy"].clone())
                    .unwrap_or(conn_contract::OrchestrationV2Actor::User),
                creation_source: from_json(context.message["creationSource"].clone())
                    .unwrap_or(conn_contract::OrchestrationV2CreationSource::Web),
                scheduled_task_id: context.message["scheduledTaskId"]
                    .as_str()
                    .map(str::to_owned),
                sender_thread_id: context.message["senderThreadId"]
                    .as_str()
                    .map(str::to_owned),
                message_id: context.run["userMessageId"]
                    .as_str()
                    .unwrap_or_default()
                    .into(),
                text,
                attachments: from_json(context.message["attachments"].clone()).unwrap_or_default(),
            },
            model_selection,
            runtime_policy,
        };
        // A Stop that ended the run meanwhile abandoned it; the provider never hears of it.
        let rid = run_id.to_owned();
        let abandoned = self
            .db(move |store| store.tx().map(|mut tx| tx.start_abandoned(&rid, false)))
            .await
            .unwrap_or(false);
        // A run the provider asked for (`continuation.requested`) is an agent message with
        // `creationSource: provider`; the provider shows the output it holds for it.
        let mut active_delivery = delivery;
        let mut active_running_json = running_json;
        let started = if abandoned {
            Err(StartError::Abandoned)
        } else if self.shutting_down() {
            Err(StartError::ShuttingDown)
        } else {
            match live.session.start_turn(input.clone()).await {
                Ok(()) => Ok(()),
                Err(err)
                    if !context.recover_history
                        && !self.shutting_down()
                        && native_history::native_session_load_failed(&err) =>
                {
                    // Restore pending handoff markers for the lost native session before recovering.
                    if let Some(plan) = active_delivery.take()
                        && let Err(error) = self
                            .persist_handoffs(thread_id, run_id, plan.handoffs)
                            .await
                    {
                        eprintln!(
                            "conn-engine: could not restore unsent context handoffs: {error}"
                        );
                    }
                    if self
                        .has_pending_background_work(thread_id, &live, &active_running_json)
                        .await
                        .unwrap_or(true)
                    {
                        Err(StartError::Failed(err.to_string()))
                    } else {
                        let lost_thread_json = active_running_json.clone();
                        self.recover_lost_native_session_on_start(
                            thread_id,
                            run_id,
                            &attempt_id,
                            &root,
                            &instance,
                            &mut context,
                            &lost_thread_json,
                            &user_text,
                            &input,
                            &mut active_delivery,
                            &mut active_running_json,
                        )
                        .await
                    }
                }
                Err(err) => Err(self.provider_start_error(err)),
            }
        };
        if started.is_ok()
            && let Some(native) = native_thread_id(&active_running_json)
            && let Some(mut note) = context.side_note
        {
            note["toProviderThreadId"] = active_running_json["id"].clone();
            note["delivery"] = json!({"nativeThreadId":native,"status":"inline","itemIds":[]});
            if let Err(error) = self.persist_handoffs(thread_id, run_id, vec![note]).await {
                eprintln!("conn-engine: could not record side chat context delivery: {error}");
            }
        }
        // Inline history went with the prompt, or the handoffs wait as they were.
        if let Some(plan) = active_delivery {
            let native = native_thread_id(&active_running_json);
            let records = if started.is_ok() {
                plan.recorded(native.as_deref(), "inline")
            } else {
                plan.handoffs.clone()
            };
            // After the provider took the prompt, a failed record must not stop the turn.
            if let Err(error) = self.persist_handoffs(thread_id, run_id, records).await {
                eprintln!("conn-engine: could not record a context handoff delivery: {error}");
            }
        }
        started
    }

    async fn has_pending_background_work(
        &self,
        thread_id: &str,
        live: &Arc<LiveThread>,
        provider_thread: &Value,
    ) -> Result<bool, StartError> {
        if live.has_background_work()
            || provider_thread["pendingBackgroundTasks"]
                .as_array()
                .is_some_and(|tasks| !tasks.is_empty())
        {
            return Ok(true);
        }
        let tid = thread_id.to_owned();
        let pt = provider_thread.clone();
        self.db(move |store| {
            let tx = store.tx()?;
            let pending = crate::shell::has_native_background_work(&tx, &tid, &pt);
            tx.rollback();
            pending
        })
        .await
        .map_err(StartError::Failed)
    }

    async fn mark_provider_thread_abandoned(
        &self,
        thread_id: &str,
        run_id: &str,
        provider_thread: &Value,
        expected_run_status: &str,
    ) -> Result<bool, StartError> {
        if provider_thread["status"] == "error" {
            return Ok(true);
        }
        let tid = thread_id.to_owned();
        let rid = run_id.to_owned();
        let mut pt = provider_thread.clone();
        let expected = expected_run_status.to_owned();
        self.write(move |tx| {
            let Some(run) = tx.entity(&tid, "runs", &rid)? else {
                return Ok(false);
            };
            if run["status"] != expected {
                return Ok(false);
            }
            let now = tx.now().to_owned();
            pt["status"] = json!("error");
            pt["updatedAt"] = json!(now);
            tx.append(Draft::new(&tid, "provider-thread.updated", pt).instance_of(&run))?;
            Ok(true)
        })
        .await
        .map_err(StartError::Failed)
    }

    /// The turn start (not resume) found the native session gone before any prompt was sent.
    /// Recover into a fresh native session with a context handoff within this running run.
    #[expect(
        clippy::too_many_arguments,
        reason = "turn-start recovery state passed from try_start_turn"
    )]
    async fn recover_lost_native_session_on_start(
        self: &Arc<Self>,
        thread_id: &str,
        run_id: &str,
        attempt_id: &str,
        root: &str,
        instance: &str,
        context: &mut TurnContext,
        lost_thread_json: &Value,
        user_text: &str,
        original_input: &TurnInput,
        active_delivery: &mut Option<crate::handoff::Delivery>,
        active_running_json: &mut Value,
    ) -> Result<(), StartError> {
        let old_native = native_thread_id(lost_thread_json);
        if !self
            .mark_provider_thread_abandoned(thread_id, run_id, lost_thread_json, "running")
            .await?
        {
            return Err(StartError::Abandoned);
        }
        // Detach the active run from the dead session before closing it so its release
        // pump does not fail the run we are recovering onto a fresh session.
        if let Some(old_live) = self.live_thread(thread_id) {
            old_live.take_active();
        }
        self.close_session(thread_id).await;
        let fresh_live = match self
            .open_live(
                thread_id,
                instance,
                &format!("provider-session:{thread_id}:{run_id}:recover"),
                &original_input.model_selection,
                &original_input.runtime_policy,
                &context.thread,
            )
            .await?
        {
            Some(live) => live,
            None if self.shutting_down() => return Err(StartError::ShuttingDown),
            None => return Err(StartError::Abandoned),
        };
        let replacement = fresh_live
            .session
            .ensure_thread(EnsureThreadInput {
                thread_id: thread_id.into(),
                title: context.thread["title"].as_str().map(str::to_owned),
                model_selection: original_input.model_selection.clone(),
                runtime_policy: original_input.runtime_policy.clone(),
                existing_provider_thread: None,
            })
            .await
            .map_err(|e| self.provider_start_error(e))?;
        let mut recovered_json = to_json(&replacement);
        let new_native = native_thread_id(&recovered_json);
        if new_native.is_none() || new_native == old_native {
            self.close_session(thread_id).await;
            return Err(StartError::Failed(
                "The provider returned the previous native thread during context recovery.".into(),
            ));
        }
        if recovered_json.is_object() {
            recovered_json["providerInstanceId"] = json!(instance);
            let ordinal = context.run["ordinal"].clone();
            if recovered_json["firstRunOrdinal"].is_null() {
                recovered_json["firstRunOrdinal"] = ordinal.clone();
            }
            recovered_json["lastRunOrdinal"] = ordinal;
            recovered_json["status"] = json!("active");
            recovered_json["contextUsage"] = Value::Null;
        }
        if recovered_json.get("appThreadId").is_none_or(Value::is_null) {
            recovered_json["appThreadId"] = json!(thread_id);
        }
        let (tid, rid, aid, root_id) = (
            thread_id.to_owned(),
            run_id.to_owned(),
            attempt_id.to_owned(),
            root.to_owned(),
        );
        let lost_for_item = lost_thread_json.clone();
        let recovered_for_write = recovered_json.clone();
        let committed = self
            .write(move |tx| {
                let Some(mut run) = tx.entity(&tid, "runs", &rid)? else {
                    return Ok(None);
                };
                if run["status"] != "running" {
                    return Ok(None);
                }
                let Some(thread) = tx.thread(&tid)? else {
                    return Ok(None);
                };
                let now = tx.now().to_owned();
                let mut handoff =
                    crate::provider_handoff::prepare_recovered_history(tx, &thread, &run)?;
                let pt_id = recovered_for_write["id"].clone();
                handoff["toProviderThreadId"] = pt_id.clone();
                let mut item =
                    recovery_handoff_turn_item(tx, &tid, &run, &lost_for_item, &handoff, &now)?;
                item["providerThreadId"] = pt_id.clone();
                item["toProviderThreadId"] = pt_id.clone();
                let draft = |event_type, payload| {
                    Draft::new(&tid, event_type, payload)
                        .run(Some(&rid))
                        .node(Some(&root_id))
                };
                tx.append(draft("context-handoff.updated", handoff.clone()))?;
                tx.append(draft("turn-item.updated", item))?;
                let mut running = recovered_for_write.clone();
                running["updatedAt"] = json!(now);
                tx.append(
                    Draft::new(&tid, "provider-thread.updated", running.clone()).instance_of(&run),
                )?;
                if thread["activeProviderThreadId"] != pt_id {
                    let mut updated_thread = thread;
                    updated_thread["activeProviderThreadId"] = pt_id.clone();
                    tx.append(
                        Draft::new(&tid, "thread.metadata-updated", updated_thread)
                            .payload_instance(),
                    )?;
                }
                if let Some(mut attempt) = tx.entity(&tid, "attempts", &aid)? {
                    attempt["providerThreadId"] = pt_id.clone();
                    if let Some(native) = native_thread_id(&running) {
                        attempt["nativeThreadId"] = json!(native);
                    }
                    tx.append(draft("run-attempt.updated", attempt))?;
                }
                run["providerThreadId"] = pt_id.clone();
                tx.append(draft("run.updated", run))?;
                if let Some(mut node) = tx.entity(&tid, "nodes", &root_id)? {
                    node["providerThreadId"] = pt_id.clone();
                    tx.append(draft("node.updated", node))?;
                }
                let turn_ordinal = match pt_id.as_str() {
                    Some(id) => tx
                        .entities_where(&tid, "providerTurns", "providerThreadId", id)?
                        .iter()
                        .filter_map(|turn| turn["ordinal"].as_u64())
                        .max()
                        .unwrap_or(0),
                    None => 0,
                } + 1;
                Ok(Some((handoff, running, turn_ordinal)))
            })
            .await?;
        let Some((handoff, stored_running, turn_ordinal)) = committed else {
            return Err(StartError::Abandoned);
        };
        let recovered_pt: ProviderThread = from_json(stored_running.clone()).unwrap_or(replacement);
        {
            let mut state = lock(&fresh_live.state);
            state.provider_thread = Some(recovered_pt.clone());
            state.streaming_mode = self
                .host
                .as_ref()
                .map_or_else(crate::ResponseStreamingMode::default, |host| {
                    host.response_streaming_mode(context.thread["projectId"].as_str())
                });
            state.active = Some(ActiveRun {
                run_id: run_id.to_owned(),
                ordinal: context.run["ordinal"].as_u64().unwrap_or(1),
                root_node_id: root.to_owned(),
                provider_turn_id: None,
            });
        }
        *lock(&fresh_live.loaded_key) = Some(thread_load_key(
            fresh_live.session.as_ref(),
            &recovered_pt,
            &original_input.model_selection,
            &original_input.runtime_policy,
        ));
        insert_recovery_handoff(
            &mut context.ready,
            run_id,
            handoff,
            lost_thread_json["id"].as_str(),
        );
        for h in &mut context.ready {
            if crate::merge_back::is_provisional(&h["toProviderThreadId"]) {
                h["toProviderThreadId"] = stored_running["id"].clone();
            }
        }
        if self.shutting_down() {
            return Err(StartError::ShuttingDown);
        }
        *active_delivery = self
            .deliver_handoffs(
                &fresh_live,
                &context.ready,
                &context.handoffs,
                &context.message,
                &recovered_pt,
                &stored_running,
                thread_id,
                run_id,
                user_text,
            )
            .await?;
        let intro = active_delivery
            .as_ref()
            .map(|plan| plan.inline_text())
            .into_iter()
            .chain(
                context
                    .side_note
                    .as_ref()
                    .and_then(|note| note["summaryText"].as_str())
                    .map(str::to_owned),
            )
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join("\n\n");
        let text = crate::handoff::with_inline_context(&intro, user_text);
        let mut recovered_input = original_input.clone();
        recovered_input.provider_thread = recovered_pt;
        recovered_input.provider_turn_ordinal = u32::try_from(turn_ordinal).unwrap_or(u32::MAX);
        recovered_input.message.text = text;
        *active_running_json = stored_running;
        let rid = run_id.to_owned();
        let abandoned = self
            .db(move |store| store.tx().map(|mut tx| tx.start_abandoned(&rid, false)))
            .await
            .unwrap_or(false);
        if abandoned {
            return Err(StartError::Abandoned);
        }
        if self.shutting_down() {
            return Err(StartError::ShuttingDown);
        }
        fresh_live
            .session
            .start_turn(recovered_input)
            .await
            .map_err(|e| self.provider_start_error(e))
    }

    /// `deliverContextHandoffs` for this run's ready handoffs: injected into the native
    /// thread when the provider can, else returned to go inline ahead of the user's text.
    #[expect(
        clippy::too_many_arguments,
        reason = "the turn start's parts a delivery reads, without a struct of its own"
    )]
    async fn deliver_handoffs(
        &self,
        live: &Arc<LiveThread>,
        ready: &[Value],
        handoffs: &[Value],
        message: &Value,
        provider_thread: &ProviderThread,
        provider_thread_json: &Value,
        thread_id: &str,
        run_id: &str,
        user_text: &str,
    ) -> Result<Option<crate::handoff::Delivery>, StartError> {
        let defer_inline = crate::merge_back::defers_inline(message);
        let injects = live.session.injects_history();
        if ready.is_empty() || (defer_inline && !injects) {
            return Ok(None);
        }
        // A handoff made before its run had a provider thread now names the run's.
        let ready: Vec<Value> = ready
            .iter()
            .cloned()
            .map(|mut h| {
                if crate::merge_back::is_provisional(&h["toProviderThreadId"]) {
                    h["toProviderThreadId"] = provider_thread_json["id"].clone();
                }
                h
            })
            .collect();
        let native = native_thread_id(provider_thread_json);
        let delivered: Vec<String> = handoffs
            .iter()
            .filter(|h| {
                h["toProviderThreadId"] == provider_thread_json["id"]
                    && native.is_some()
                    && h["delivery"]["nativeThreadId"].as_str() == native.as_deref()
                    && h["delivery"]["status"] != "pending"
            })
            .flat_map(|h| {
                h["delivery"]["itemIds"]
                    .as_array()
                    .cloned()
                    .unwrap_or_default()
            })
            .filter_map(|id| id.as_str().map(str::to_owned))
            .collect();
        let budget = crate::handoff::budget(
            crate::handoff::token_cap(
                std::env::var("T3CODE_CONTEXT_HANDOFF_TOKEN_CAP")
                    .ok()
                    .as_deref(),
            ),
            user_text,
            &message["attachments"],
            &provider_thread_json["contextUsage"],
            0,
            None,
        );
        let plan = crate::handoff::plan_delivery(
            &ready,
            native.as_deref(),
            provider_thread_json["appThreadId"].as_str(),
            budget,
            &delivered,
            injects,
        )
        .map_err(|e| StartError::Failed(e.message().to_owned()))?;
        let Some(plan) = plan else {
            return Ok(None);
        };
        // Before the provider hears of it; a record that cannot be written stops the turn.
        self.persist_handoffs(
            thread_id,
            run_id,
            plan.recorded(native.as_deref(), "pending"),
        )
        .await
        .map_err(|e| StartError::Failed(format!("Could not record the context handoff: {e}")))?;
        if injects && native.is_some() {
            let injected = live
                .session
                .inject_history(conn_provider::InjectHistoryInput {
                    provider_thread: provider_thread.clone(),
                    items: crate::handoff::response_items(&plan.messages, &plan.context),
                })
                .await
                .map_err(|e| self.provider_start_error(e))?;
            if injected {
                self.persist_handoffs(
                    thread_id,
                    run_id,
                    plan.recorded(native.as_deref(), "injected"),
                )
                .await
                .map_err(|e| {
                    StartError::Failed(format!("Could not record the context handoff: {e}"))
                })?;
                return Ok(None);
            }
        }
        if defer_inline {
            // Native injection declined. Undo our pending marker so this ready
            // handoff moves to the next ordinary prompt, even after a restart.
            self.persist_handoffs(thread_id, run_id, plan.handoffs)
                .await
                .map_err(|e| {
                    StartError::Failed(format!("Could not defer the context handoff: {e}"))
                })?;
            return Ok(None);
        }
        Ok(Some(plan))
    }

    /// Writes handoff records (`context-handoff.updated`).
    async fn persist_handoffs(
        &self,
        thread_id: &str,
        run_id: &str,
        handoffs: Vec<Value>,
    ) -> crate::store::StoreResult<()> {
        let (tid, rid) = (thread_id.to_owned(), run_id.to_owned());
        self.write(move |tx| {
            let now = tx.now().to_owned();
            for mut handoff in handoffs {
                handoff["updatedAt"] = json!(now);
                tx.append(Draft::new(&tid, "context-handoff.updated", handoff).run(Some(&rid)))?;
            }
            Ok(())
        })
        .await
    }

    /// Reads one session's events until it closes. Ends a run the session leaves open.
    async fn pump(
        self: Arc<Self>,
        thread_id: String,
        live: Arc<LiveThread>,
        mut events: mpsc::Receiver<ProviderEvent>,
    ) {
        let mut streaming = AssistantStreaming::new(lock(&live.state).streaming_mode);
        // Held turn items whose position is taken (T3's `reservedHeldTurnItemIds`).
        let mut reserved: Vec<(String, String)> = Vec::new();
        // Events read ahead of the one being stored, to find continuation requests among them.
        let mut ahead: std::collections::VecDeque<ProviderEvent> =
            std::collections::VecDeque::new();
        // Events taken so far, and who waits for the count to reach a mark.
        let mut taken: u64 = 0;
        let mut marks: Vec<(u64, oneshot::Sender<()>)> = Vec::new();
        // After a close: what the session already sent is still stored. Then a run it left
        // open detaches; the pump ends with a process that ended, and reads on while a shared
        // one (Codex's `app-server`) still reports the session's subagents.
        let mut closing: Option<conn_provider::Closed> = None;
        loop {
            // A held snapshot is stored once its message was idle long enough. The timer
            // only runs on a clock that moves by itself; on a `ManualClock` a snapshot comes
            // due when the clock is moved, as a sleep on T3's `TestClock`.
            let wake = streaming
                .next_idle_flush_at()
                .filter(|_| self.clock.timers_fire())
                .map(|at| {
                    let wait = at.saturating_sub(self.clock.now_millis());
                    (at, Instant::now() + Duration::from_millis(wait))
                });
            // Every event before the mark is stored: its waiter goes on.
            for (_, waiter) in marks.extract_if(.., |(mark, _)| *mark <= taken) {
                let _ = waiter.send(());
            }
            let next = match (ahead.pop_front(), wake, closing) {
                (Some(event), _, _) => Next::Event(Some(event)),
                (None, _, Some(closed)) => match events.try_recv() {
                    Ok(event) => Next::Event(Some(event)),
                    Err(_) if closed == conn_provider::Closed::RuntimeShared => Next::Drained,
                    Err(_) => Next::Event(None),
                },
                (None, wake, None) => {
                    let timer = async {
                        match wake {
                            Some((at, when)) => {
                                sleep_until(when).await;
                                at
                            }
                            None => std::future::pending().await,
                        }
                    };
                    tokio::select! {
                        event = events.recv() => Next::Event(event),
                        () = live.closed.notified() => Next::Closed,
                        () = live.stored_wanted.notified() => {
                            Next::Stored((ahead.len() + events.len()) as u64)
                        }
                        at = timer => Next::Flush(at),
                    }
                }
            };
            let event = match next {
                Next::Event(event) => event,
                Next::Closed => {
                    let closed = lock(&live.release).take();
                    closing = Some(closed.unwrap_or(conn_provider::Closed::RuntimeStopped));
                    continue;
                }
                // Everything the session sent before its close returned is stored.
                Next::Drained => {
                    closing = None;
                    if !self.shutting_down() {
                        self.end_detached_run(&thread_id, &live).await;
                    }
                    continue;
                }
                Next::Stored(waiting) => {
                    let new = std::mem::take(&mut *lock(&live.stored_waiters));
                    marks.extend(new.into_iter().map(|w| (taken + waiting, w)));
                    continue;
                }
                Next::Flush(at) => {
                    // The timer slept until `at`; the clock may read a little earlier.
                    let now = self.clock.now_millis().max(at);
                    self.commit(streaming.take_idle_flushes(now)).await;
                    continue;
                }
            };
            let Some(event) = event else { break };
            #[cfg(test)]
            self.test_pause("pump.event").await;
            let event = self.capture_app_event(&live, event).await;
            taken += 1;
            // T3's adapters offer a continuation to `ProviderContinuationRequests`, a queue apart
            // from their event stream, and `ProviderContinuationService` dispatches it at once:
            // ahead of the events the adapter sent before it that are not stored yet. Those
            // are the ones already in the channel.
            while ahead.len() < LOOKAHEAD
                && let Ok(next) = events.try_recv()
            {
                ahead.push_back(next);
            }
            if !self.shutting_down() {
                let mut kept = std::collections::VecDeque::with_capacity(ahead.len());
                for next in ahead.drain(..) {
                    match next {
                        ProviderEvent::ContinuationRequested(request) => {
                            self.request_continuation(
                                &thread_id,
                                request.detail,
                                request.notification,
                                request.delivery,
                            )
                            .await;
                        }
                        other => kept.push_back(other),
                    }
                }
                ahead = kept;
            }
            // Once shutdown began, nothing a closing session reports is stored: T3 writes
            // nothing after its runtime is interrupted, and the next start recovers the live
            // run (`restart.rs`). Stored, the close's turn end would end the run here.
            if self.shutting_down() {
                break;
            }
            let now = self.clock.now_millis();
            live.touch(now);
            // Snapshots that came due before this event go first, as T3's idle tick would.
            if streaming.next_idle_flush_at().is_some_and(|at| at <= now) {
                self.commit(streaming.take_idle_flushes(now)).await;
            }
            streaming.set_mode(lock(&live.state).streaming_mode);
            // Live command output goes to the hub, not the store.
            if let ProviderEvent::CommandOutputDelta {
                thread_id: output_thread,
                item_id,
                chunk,
            } = &event
            {
                self.command_output
                    .append(output_thread.as_str(), item_id.as_str(), chunk);
                if let Some(tap) = &self.output_tap {
                    tap(item_id.as_str(), chunk);
                }
                continue;
            }
            // Not persisted (`ProviderEventIngestor`); it holds the idle session while any
            // provider turn has work left (`RunExecutionService` pendingBackgroundProviderTurns).
            if let ProviderEvent::BackgroundWorkUpdated {
                provider_turn_id,
                pending,
            } = &event
            {
                let mut state = lock(&live.state);
                if *pending {
                    if state.background_turns.len() < MAX_BACKGROUND_TURNS {
                        state
                            .background_turns
                            .insert(provider_turn_id.as_str().to_owned());
                    }
                } else {
                    state.background_turns.remove(provider_turn_id.as_str());
                }
                continue;
            }
            let active = live.active();
            let run_id = active.as_ref().map(|a| a.run_id.clone());
            let native_command_exit = match &event {
                ProviderEvent::NativeCommandExit { evidence, .. } => Some(*evidence),
                _ => None,
            };
            let mut translated = translate(&thread_id, active.as_ref(), event);
            // T3's `ProviderEventIngestor` names the session's instance on every event it
            // stores.
            if let Translated::Event(draft)
            | Translated::ProviderTurn(_, draft)
            | Translated::Subagent(draft, _) = &mut translated
            {
                draft.provider_instance = Instance::Given(live.instance.clone());
            }
            // A session belongs to one instance, so its provider threads do too. The engine sets
            // it, as `Orchestrator.ts` builds provider threads from the run's instance.
            if let Translated::Event(draft) = &mut translated
                && draft.event_type == "provider-thread.updated"
                && draft.payload.is_object()
            {
                draft.payload["providerInstanceId"] = json!(live.instance);
                // A broken thread loads again at the next turn start (T3 forgets its load).
                if draft.payload["status"] == "error" {
                    *lock(&live.loaded_key) = None;
                }
            }
            let ended_command = match &translated {
                Translated::Event(draft)
                    if draft.event_type == "turn-item.updated"
                        && draft.payload["type"] == "command_execution"
                        && !matches!(
                            draft.payload["status"].as_str(),
                            Some("running" | "pending" | "waiting")
                        ) =>
                {
                    draft.payload["id"]
                        .as_str()
                        .map(|id| (draft.thread_id.clone(), id.to_owned()))
                }
                _ => None,
            };
            // A finished push can start new checks on the thread's watched pull requests
            // (`PullRequestSyncReactor.reopenWatchedChecks`).
            let pushed = match &translated {
                Translated::Event(draft)
                    if draft.event_type == "turn-item.updated"
                        && draft.payload["type"] == "command_execution"
                        && !matches!(
                            draft.payload["status"].as_str(),
                            Some("running" | "pending" | "waiting" | "idle")
                        )
                        && draft.payload["input"]
                            .as_str()
                            .is_some_and(crate::push::is_push_command) =>
                {
                    draft.payload["id"].as_str().map(|item| {
                        json!({
                            "type": "thread.pull-request-watch.checks-reopen",
                            // Stable per command: a repeated settlement clears an answer once.
                            "commandId": format!("server:pr-push-checks:{}:{item}", draft.thread_id),
                            "threadId": draft.thread_id,
                        })
                    })
                }
                _ => None,
            };
            if matches!(translated, Translated::Terminal { .. }) {
                self.command_output.finish_thread(&thread_id);
            }
            match translated {
                Translated::Ignore => {}
                Translated::ProviderTurn(id, draft) => {
                    if let Some(active) = lock(&live.state).active.as_mut() {
                        active.provider_turn_id = Some(id);
                    }
                    let running = draft.payload["status"] == "running";
                    self.commit(vec![draft]).await;
                    if running && let Some(run_id) = &run_id {
                        self.deliver_deferred_steers(&thread_id, run_id).await;
                    }
                }
                Translated::Event(draft)
                    if draft.event_type == "turn-item.updated"
                        && draft.thread_id == thread_id
                        && matches!(
                            draft.payload["type"].as_str(),
                            Some("command_execution" | "dynamic_tool" | "subagent")
                        )
                        && run_id
                            .as_deref()
                            .zip(draft.payload["runId"].as_str())
                            .is_some_and(|(active, owner)| active != owner) =>
                {
                    // A wake may poll an earlier run's command again after its last output.
                    // A native exit can also correct that command's earlier sparse completion.
                    let provider_thread = lock(&live.state)
                        .provider_thread
                        .as_ref()
                        .map(|thread| thread.id.as_str().to_owned());
                    if !self
                        .commit_inherited_background_item(
                            draft,
                            provider_thread,
                            native_command_exit,
                        )
                        .await
                    {
                        continue;
                    }
                }
                Translated::Event(draft) => {
                    let held_item = (draft.event_type == "turn-item.updated"
                        && draft.payload["streaming"] == true)
                        .then(|| {
                            (
                                draft.thread_id.clone(),
                                draft.payload["id"].as_str().unwrap_or_default().to_owned(),
                            )
                        });
                    match streaming.filter(draft, self.clock.now_millis()) {
                        Some(draft) => self.commit(vec![draft]).await,
                        // Held text writes nothing, so its item would take a position only
                        // when written, behind every item that began after it.
                        None => {
                            if let Some(key) = held_item
                                && !key.1.is_empty()
                                && !reserved.contains(&key)
                            {
                                self.reserve_position(&key.0, &key.1).await;
                                if reserved.len() >= crate::streaming::MAX_TRACKS {
                                    reserved.remove(0);
                                }
                                reserved.push(key);
                            }
                        }
                    }
                }
                Translated::CreateThread(thread, create_only) => {
                    self.create_provider_thread(thread, &live.instance, create_only)
                        .await;
                }
                Translated::Subagent(draft, subagent) => {
                    self.commit(vec![draft]).await;
                    self.sync_subagent_thread_model(subagent, &live.instance)
                        .await;
                }
                Translated::Steer { message_id, status } => {
                    self.steer_updated(&thread_id, message_id, status).await;
                }
                Translated::Continuation(detail, notification, delivery) => {
                    self.request_continuation(&thread_id, detail, notification, delivery)
                        .await;
                }
                Translated::Terminal {
                    status,
                    failure,
                    broken,
                    reason,
                    end,
                } => {
                    // The root run's messages are closed; none of its text is flushed later.
                    streaming.forget_thread(&thread_id);
                    reserved.retain(|(tid, _)| *tid != thread_id);
                    if let Some(run_id) = run_id {
                        live.take_active();
                        self.end_run(&thread_id, &run_id, status, failure, reason, end)
                            .await;
                        if broken {
                            self.mark_thread_broken(&thread_id, &run_id).await;
                        }
                    }
                }
            }
            if let Some((owner, item)) = ended_command {
                self.command_output.finish(&owner, &item);
            }
            if let Some(command) = pushed
                && let Err(e) = self.dispatch_value(command).await
            {
                eprintln!("conn-engine: could not reopen watched checks after a push: {e}");
            }
        }
        // A session that ended on its own (its process exited), still the thread's current
        // one or one a fresh run moved aside: its native subagents died with it. A closed or
        // replaced session is handled by `release`, which knows whether the process ended.
        let owned = lock(&self.live)
            .get(&thread_id)
            .is_some_and(|current| Arc::ptr_eq(current, &live))
            || lock(&self.detached)
                .iter()
                .any(|(_, detached)| Arc::ptr_eq(detached, &live));
        if owned && live.background_tasks_end_with_process && !self.shutting_down() {
            // Before the run ends, so its end does not fail their open items.
            self.end_released_subagents(&thread_id, &live.provider_session_id, self.now_ms())
                .await;
        }
        if !self.shutting_down() {
            self.end_detached_run(&thread_id, &live).await;
        }
        let removed = {
            let mut map = lock(&self.live);
            map.get(&thread_id)
                .is_some_and(|current| Arc::ptr_eq(current, &live))
                && map.remove(&thread_id).is_some()
        };
        // During shutdown `close_all_sessions` owns the detached ones and closes them.
        let mut left_detached = false;
        if !self.shutting_down() {
            let mut detached = lock(&self.detached);
            let before = detached.len();
            detached.retain(|(_, entry)| !Arc::ptr_eq(entry, &live));
            left_detached = detached.len() < before;
        }
        // Either way its folder may be free now.
        if (removed || left_detached) && !self.shutting_down() {
            self.session_released();
        }
    }

    /// A session left `live` or `detached`: its folder no longer holds a worktree (T3's cleanup
    /// wakes on `provider-session.updated` stopped).
    fn session_released(&self) {
        if let Some(host) = &self.host {
            host.session_released();
        }
    }

    /// `app_thread.created`: the child thread a subagent's rows are written to. Created once;
    /// a provider that announces it again changes nothing.
    async fn create_provider_thread(&self, thread: Value, instance: &str, create_only: bool) {
        let instance = instance.to_owned();
        let Some(id) = thread["id"].as_str().map(str::to_owned) else {
            return;
        };
        let result = self
            .write(move |tx| {
                if let Some(mut existing) = tx.thread(&id)? {
                    if !create_only
                        && thread["titleRenamed"] == true
                        && thread["title"].is_string()
                        && existing["title"] != thread["title"]
                    {
                        existing["title"] = thread["title"].clone();
                        existing["titleRenamed"] = true.into();
                        existing["updatedAt"] = tx.now().into();
                        tx.append(
                            Draft::new(&id, "thread.metadata-updated", existing)
                                .provider_instance(Some(&instance)),
                        )?;
                    }
                } else {
                    tx.append(
                        Draft::new(&id, "thread.created", thread)
                            .provider_instance(Some(&instance)),
                    )?;
                }
                Ok(())
            })
            .await;
        if let Err(e) = result {
            eprintln!("conn-engine: could not create a provider thread: {e}");
        }
    }

    /// `syncSubagentThreadModel` (`ProviderEventIngestor`): a provider reveals a native
    /// subagent's model late, and its child thread takes it.
    async fn sync_subagent_thread_model(&self, subagent: Value, instance: &str) {
        let instance = instance.to_owned();
        if subagent["origin"] != "provider_native" {
            return;
        }
        let Some(child) = subagent["childThreadId"].as_str().map(str::to_owned) else {
            return;
        };
        let model = subagent["model"].as_str().map(str::to_owned);
        let selection = subagent
            .get("modelSelection")
            .filter(|s| s.is_object())
            .cloned();
        if model.is_none() && selection.is_none() {
            return;
        }
        let result = self
            .write(move |tx| {
                let Some(mut thread) = tx.thread(&child)? else {
                    return Ok(());
                };
                let current = thread["modelSelection"].clone();
                let reported = match (selection, model) {
                    (Some(selection), _) => selection,
                    (None, Some(model)) if current["model"] != model.as_str() => {
                        json!({"instanceId": current["instanceId"], "model": model})
                    }
                    _ => current.clone(),
                };
                if reported == current {
                    return Ok(());
                }
                thread["modelSelection"] = reported;
                thread["updatedAt"] = json!(tx.now());
                tx.append(
                    Draft::new(&child, "thread.model-selection-updated", thread)
                        .provider_instance(Some(&instance)),
                )?;
                Ok(())
            })
            .await;
        if let Err(e) = result {
            eprintln!("conn-engine: could not update a subagent thread's model: {e}");
        }
    }

    /// `steer.updated`: the steered message's turn item takes the provider's status, as
    /// `ProviderEventIngestor` does; only a pending or completed item changes.
    async fn steer_updated(&self, thread_id: &str, message_id: String, status: &'static str) {
        let tid = thread_id.to_owned();
        let result = self
            .write(move |tx| {
                let item_id = format!("turn-item:{message_id}");
                let Some(mut item) = tx.entity(&tid, "turnItems", &item_id)? else {
                    return Ok(());
                };
                if item["type"] != "user_message"
                    || item["status"] == status
                    || !(item["status"] == "pending" || item["status"] == "completed")
                {
                    return Ok(());
                }
                let now = tx.now().to_owned();
                item["status"] = json!(status);
                item["completedAt"] = if status == "pending" {
                    Value::Null
                } else {
                    json!(now)
                };
                item["updatedAt"] = json!(now);
                let run = item["runId"].as_str().map(str::to_owned);
                let node = item["nodeId"].as_str().map(str::to_owned);
                tx.append(
                    Draft::new(&tid, "turn-item.updated", item)
                        .run(run.as_deref())
                        .node(node.as_deref()),
                )?;
                Ok(())
            })
            .await;
        if let Err(e) = result {
            eprintln!("conn-engine: could not record a steer: {e}");
        }
    }

    /// `continuation.requested`: a queued agent message whose run starts the provider's
    /// continuation turn (`ProviderContinuationService`), so it runs after any active run.
    async fn request_continuation(
        self: &Arc<Self>,
        thread_id: &str,
        detail: Option<String>,
        notification: Option<Value>,
        delivery: Option<String>,
    ) {
        // Only buffered wakes come from the provider; a wake whose text is the whole message
        // (`delivery: "message_text"`, Codex) is the server's.
        let creation_source = if delivery.as_deref() == Some("message_text") {
            "server"
        } else {
            "provider"
        };
        let message_id = format!(
            "message:provider-continuation:{}",
            crate::time::unique_suffix()
        );
        let command = json!({
            "type": "message.dispatch",
            "commandId": format!("provider-continuation:{message_id}"),
            "threadId": thread_id,
            "messageId": message_id,
            "text": detail.unwrap_or_else(|| "Background task completed.".to_owned()),
            // The provider's notice, else `ProviderContinuationService`'s default.
            "notification": notification.unwrap_or_else(|| json!({
                "source": {"kind": "background_task"},
                "outcome": "updated",
                "summary": "Background activity updated",
            })),
            "attachments": [],
            "dispatchMode": {"type": "queue_after_active"},
            "createdBy": "agent",
            "creationSource": creation_source,
        });
        if let Err(e) = self.dispatch_value(command).await {
            eprintln!("conn-engine: could not start a continuation turn: {e}");
        }
    }

    /// Takes the next position for a held turn item (T3's `TurnItemPositionStore.allocate`).
    async fn reserve_position(&self, thread_id: &str, item_id: &str) {
        let (tid, iid) = (thread_id.to_owned(), item_id.to_owned());
        if let Err(e) = self
            .write(move |tx| tx.reserve_turn_item_position(&tid, &iid))
            .await
        {
            eprintln!("conn-engine: could not reserve a turn item position: {e}");
        }
    }

    /// Route inherited work to its original run. A structured native command exit can
    /// correct a sparse terminal update from that same turn and tool call.
    async fn commit_inherited_background_item(
        self: &Arc<Self>,
        mut draft: Draft,
        provider_thread: Option<String>,
        native_command_exit: Option<conn_provider::NativeCommandEvidence>,
    ) -> bool {
        let Some(provider_thread) = provider_thread else {
            return false;
        };
        let result = self
            .write(move |tx| {
                let item = &draft.payload;
                let (Some(id), Some(run_id), Some(native_thread)) = (
                    item["id"].as_str(),
                    item["runId"].as_str(),
                    item["providerThreadId"].as_str(),
                ) else {
                    return Ok(false);
                };
                let Some(previous) = tx.entity(&draft.thread_id, "turnItems", id)? else {
                    return Ok(false);
                };
                if previous["runId"] != item["runId"]
                    || previous["type"] != item["type"]
                    || previous["providerThreadId"] != item["providerThreadId"]
                {
                    return Ok(false);
                }
                let open = matches!(
                    previous["status"].as_str(),
                    Some("pending" | "running" | "waiting")
                );
                if let Some(evidence) = native_command_exit {
                    if !is_grok_command_correction(&previous, item, evidence, open) {
                        return Ok(false);
                    }
                } else if !open {
                    return Ok(false);
                }
                if native_thread != provider_thread {
                    // A native subagent item lives on the parent timeline but identifies the
                    // child's provider thread. Its spawning run identifies the parent session.
                    if item["type"] != "subagent"
                        || !item["childThreadId"].is_string()
                        || previous["childThreadId"] != item["childThreadId"]
                        || !tx
                            .entity(&draft.thread_id, "runs", run_id)?
                            .is_some_and(|owner| {
                                owner["providerThreadId"].as_str() == Some(provider_thread.as_str())
                            })
                    {
                        return Ok(false);
                    }
                }
                draft.run_id = Some(run_id.to_owned());
                if let Some(evidence) = native_command_exit {
                    if let Some(code) = evidence.exit_code.or_else(|| previous["exitCode"].as_i64())
                    {
                        draft.payload["exitCode"] = json!(code);
                    }
                    let old = previous["output"].as_str().unwrap_or_default();
                    let new = draft.payload["output"].as_str().unwrap_or_default();
                    if evidence.output == conn_provider::NativeCommandOutput::Absent
                        || new.is_empty()
                        || (previous["status"] == draft.payload["status"] && old.starts_with(new))
                    {
                        if let Some(old) = previous.get("output") {
                            draft.payload["output"] = old.clone();
                        } else if let Some(row) = draft.payload.as_object_mut() {
                            row.remove("output");
                        }
                    }
                }
                tx.append(draft)?;
                Ok(true)
            })
            .await;
        match result {
            Ok(stored) => stored,
            Err(error) => {
                eprintln!("conn-engine: could not record an inherited turn item: {error}");
                false
            }
        }
    }

    async fn commit(self: &Arc<Self>, drafts: Vec<Draft>) {
        if drafts.is_empty() {
            return;
        }
        let written = self
            .write(move |tx| {
                let mut settled = Vec::new();
                let mut effects = Vec::new();
                for draft in drafts {
                    if crate::families::settles_child_work(tx, &draft)?
                        && !settled.contains(&draft.thread_id)
                    {
                        settled.push(draft.thread_id.clone());
                    }
                    let request = match draft.event_type {
                        "runtime-request.updated" => draft.payload["id"].as_str(),
                        "turn-item.updated" if draft.payload["type"] == "user_input_request" => {
                            draft.payload["requestId"].as_str()
                        }
                        _ => None,
                    }
                    .map(|id| (draft.thread_id.clone(), id.to_owned()));
                    tx.append(draft)?;
                    if let Some((thread_id, id)) = request {
                        effects.extend(crate::families::on_child_request(tx, &thread_id, &id)?);
                    }
                }
                // `Orchestrator.ts:16085`: work a child's task waited on ended with no run update,
                // so its end is where the task can settle.
                for thread_id in settled {
                    effects.extend(crate::families::finalize_tasks(tx, &thread_id)?);
                }
                tx.enqueue(None, &effects)
            })
            .await;
        if let Err(e) = written {
            eprintln!("conn-engine: could not record provider events: {e}");
        }
    }

    pub(crate) async fn interrupt(self: Arc<Self>, thread_id: String, run_id: String) {
        let live = self.live_thread(&thread_id);
        let target = live.as_ref().and_then(|live| {
            let state = lock(&live.state);
            let active = state.active.as_ref().filter(|a| a.run_id == run_id)?;
            Some((
                state.provider_thread.clone()?,
                active.provider_turn_id.clone()?,
            ))
        });
        if let (Some(live), Some((provider_thread, provider_turn_id))) = (&live, target) {
            let interrupted = live
                .session
                .interrupt_turn(InterruptInput {
                    provider_thread,
                    provider_turn_id,
                })
                .await;
            match interrupted {
                // The provider reports the end with a terminal event.
                Ok(()) => return,
                // The agent may still run: settling here would end a run that is not over.
                // The Stop shows as unresponsive and the user decides with Force stop
                // (`EffectWorker.ts`, `thread.interrupt.unresponsive`).
                Err(conn_provider::ProviderError::InterruptTimeout { .. }) => {
                    let (tid, rid) = (thread_id.clone(), run_id.clone());
                    if let Err(e) = self
                        .write(move |tx| crate::commands::mark_stop_unresponsive(tx, &tid, &rid))
                        .await
                    {
                        eprintln!("conn-engine: could not mark a Stop unresponsive: {e}");
                    }
                    return;
                }
                Err(_) => {}
            }
        }
        // No provider turn to stop: end the run here, and drop a session that may still run it.
        if let Some(live) = live
            && live.active().is_some_and(|a| a.run_id == run_id)
        {
            live.take_active();
            self.close_session(&thread_id).await;
        }
        self.end_run(
            &thread_id,
            &run_id,
            "interrupted",
            None,
            None,
            RunEnd::Settled,
        )
        .await;
    }

    /// Stop with no active run (`ProviderTurnControlService.interrupt` on a settled turn):
    /// the live session gets the run's provider thread and its latest provider turn, and ends
    /// the background work it holds. With no live session nothing runs anymore.
    pub(crate) async fn stop_background_work(self: Arc<Self>, thread_id: String, run_id: String) {
        let Some(live) = self.live_thread(&thread_id) else {
            return;
        };
        if live.active().is_some() {
            return;
        }
        let (tid, rid) = (thread_id.clone(), run_id);
        let target = self
            .db(move |store| -> Result<Option<(Value, Value)>, String> {
                let tx = store.tx()?;
                let Some(run) = tx.entity(&tid, "runs", &rid)? else {
                    tx.rollback();
                    return Ok(None);
                };
                let provider_thread_id = run["providerThreadId"].clone();
                let provider_thread = tx
                    .entities(&tid, "providerThreads")?
                    .into_iter()
                    .find(|pt| pt["id"] == provider_thread_id);
                let turn = tx
                    .entities(&tid, "providerTurns")?
                    .into_iter()
                    .filter(|t| t["providerThreadId"] == provider_thread_id)
                    .max_by_key(|t| t["ordinal"].as_u64().unwrap_or(0));
                tx.rollback();
                Ok(provider_thread.zip(turn))
            })
            .await
            .ok()
            .flatten();
        let Some((provider_thread, turn)) = target else {
            return;
        };
        let (Ok(provider_thread), Ok(provider_turn_id)) =
            (from_json(provider_thread), from_json(turn["id"].clone()))
        else {
            return;
        };
        if let Err(e) = live
            .session
            .stop_background_work(InterruptInput {
                provider_thread,
                provider_turn_id,
            })
            .await
        {
            eprintln!("conn-engine: the provider did not stop its background work: {e}");
        }
    }

    /// `ProviderTurnControlService.applyModelSelection`: only a running provider turn on the
    /// live session gets the selection. A provider that cannot apply it live keeps it for the
    /// next turn, which carries the thread's selection anyway.
    pub(crate) async fn apply_model_selection(&self, thread_id: &str, selection: Value) {
        let Some(live) = self.live_thread(thread_id) else {
            return;
        };
        let provider_thread = {
            let state = lock(&live.state);
            let running = state
                .active
                .as_ref()
                .is_some_and(|a| a.provider_turn_id.is_some());
            match (&state.provider_thread, running) {
                (Some(thread), true) => thread.clone(),
                _ => return,
            }
        };
        let selection: conn_contract::ModelSelection = match from_json(selection) {
            Ok(selection) => selection,
            Err(e) => {
                eprintln!("conn-engine: a model selection does not decode: {e}");
                return;
            }
        };
        match live
            .session
            .apply_model_selection(provider_thread, selection)
            .await
        {
            Ok(()) | Err(conn_provider::ProviderError::Unsupported { .. }) => {}
            Err(e) => eprintln!("conn-engine: the provider did not take the model change: {e}"),
        }
    }

    /// Turns the messages that waited for this run's provider turn into steers, in queue order.
    async fn deliver_deferred_steers(self: &Arc<Self>, thread_id: &str, run_id: &str) {
        let (tid, rid) = (thread_id.to_owned(), run_id.to_owned());
        let waiting = self
            .db(move |store| -> Result<Vec<String>, String> {
                let tx = store.tx()?;
                let runs = crate::commands::queued_runs(&tx, &tid);
                tx.rollback();
                Ok(runs?
                    .into_iter()
                    .filter(|r| r["steerWhenReadyRunId"] == rid.as_str())
                    .filter_map(|r| r["id"].as_str().map(str::to_owned))
                    .collect())
            })
            .await
            .unwrap_or_default();
        for queued in waiting {
            let command = json!({
                "type": "queued-message.promote-to-steer",
                "commandId": format!("steer-when-ready:{queued}"),
                "threadId": thread_id,
                "queuedRunId": queued,
                "targetRunId": run_id,
            });
            if let Err(e) = self.dispatch_value(command).await {
                eprintln!("conn-engine: a waiting steer stays queued: {e}");
            }
        }
    }

    /// Delivers a steer to the running provider turn. When the provider declines or the turn
    /// already ended, the message goes to the queue instead (`EffectWorker.ts` follow-up).
    pub(crate) async fn steer(
        self: Arc<Self>,
        effect_id: i64,
        thread_id: String,
        run_id: String,
        message_id: String,
        command_id: Option<String>,
        model_selection: Option<Value>,
    ) -> Result<(), String> {
        let (attempt_id, fallback_command_id) =
            match command_id.as_deref().filter(|id| !id.is_empty()) {
                Some(cid) => (
                    cid.to_owned(),
                    format!("command:steer-follow-up:{message_id}:cmd:{cid}"),
                ),
                None => {
                    let aid = format!("effect:{effect_id}");
                    let fcid = format!("command:steer-follow-up:{message_id}:{aid}");
                    (aid, fcid)
                }
            };
        #[cfg(test)]
        let inject_read_fault = {
            let mut hooks = lock(&self.worker_hooks);
            std::mem::take(&mut hooks.steer_read_fault)
        };
        let (tid, mid) = (thread_id.clone(), message_id.clone());
        let message = self
            .db(move |store| -> Result<Option<Value>, String> {
                #[cfg(test)]
                if inject_read_fault {
                    return Err("store: injected steer message read fault".into());
                }
                let tx = store.tx()?;
                let message = tx.entity(&tid, "messages", &mid);
                tx.rollback();
                message
            })
            .await
            .map_err(|e| {
                let detail = format!(
                    "could not read steer message (thread_id={thread_id}, run_id={run_id}, message_id={message_id}, attempt_id={attempt_id}): {e}"
                );
                eprintln!("conn-engine: {detail}");
                detail
            })?;
        let Some(message) = message else {
            let detail = format!(
                "steer message does not exist (thread_id={thread_id}, run_id={run_id}, message_id={message_id}, attempt_id={attempt_id})"
            );
            eprintln!("conn-engine: {detail}");
            return Err(detail);
        };
        let live = self.live_thread(&thread_id);
        let target = live.as_ref().and_then(|live| {
            let state = lock(&live.state);
            let active = state.active.as_ref().filter(|a| a.run_id == run_id)?;
            Some((
                state.provider_thread.clone()?,
                active.provider_turn_id.clone()?,
            ))
        });
        let delivered = match (live, target) {
            (Some(live), Some((provider_thread, provider_turn_id))) => {
                match live
                    .session
                    .steer_turn(SteerInput {
                        thread_id: thread_id.as_str().into(),
                        run_id: run_id.as_str().into(),
                        provider_thread,
                        provider_turn_id,
                        message: TurnMessage {
                            created_by: from_json(message["createdBy"].clone())
                                .unwrap_or(conn_contract::OrchestrationV2Actor::User),
                            creation_source: from_json(message["creationSource"].clone())
                                .unwrap_or(conn_contract::OrchestrationV2CreationSource::Web),
                            scheduled_task_id: message["scheduledTaskId"]
                                .as_str()
                                .map(str::to_owned),
                            sender_thread_id: message["senderThreadId"].as_str().map(str::to_owned),
                            message_id: message_id.as_str().into(),
                            text: provider_text(&message),
                            attachments: from_json(message["attachments"].clone())
                                .unwrap_or_default(),
                        },
                        model_selection: model_selection
                            .as_ref()
                            .and_then(|s| from_json(s.clone()).ok()),
                        app_context: self
                            .app_context(thread_id.clone())
                            .await
                            .unwrap_or_default(),
                    })
                    .await
                {
                    Ok(()) => true,
                    Err(error) => {
                        eprintln!(
                            "conn-engine: steer_turn failed (thread_id={thread_id}, run_id={run_id}, message_id={message_id}, attempt_id={attempt_id}): {error}"
                        );
                        false
                    }
                }
            }
            _ => false,
        };
        if delivered {
            return Ok(());
        }
        let mut command = json!({
            "type": "message.dispatch",
            "commandId": fallback_command_id,
            "threadId": thread_id,
            "messageId": message_id,
            "text": message["text"],
            "attachments": message["attachments"],
            "dispatchMode": {"type": "queue_after_active"},
            "steerFollowUpOfRunId": run_id,
            "createdBy": message["createdBy"],
            "creationSource": message["creationSource"],
        });
        if let Some(selection) = model_selection {
            command["modelSelection"] = selection;
        }
        // The same message id overwrites the stored message: keep who sent it and why
        // (`EffectWorker.ts:385`).
        for field in [
            "context",
            "notification",
            "delegatedCompletion",
            "scheduledTaskId",
            "senderThreadId",
            "linkedSender",
        ] {
            if message[field].is_object() || message[field].is_string() {
                command[field] = message[field].clone();
            }
        }
        self.dispatch_value(command).await.map_err(|e| {
            let detail = format!(
                "could not queue a declined steer (thread_id={thread_id}, run_id={run_id}, message_id={message_id}, attempt_id={attempt_id}, fallback_command_id={fallback_command_id}): {e}"
            );
            eprintln!("conn-engine: {detail}");
            detail
        })?;
        Ok(())
    }

    /// `forceStopThread`: ends the provider process without waiting for it, then ends the
    /// active run as interrupted. Used when Stop was ignored.
    pub(crate) async fn force_stop(
        self: &Arc<Self>,
        input: Value,
    ) -> Result<Value, crate::EngineError<Value>> {
        let thread_id = input["threadId"].as_str().unwrap_or_default().to_owned();
        let wanted = input["runId"].as_str().map(str::to_owned);
        let tid = thread_id.clone();
        let (run, accepted) = self
            .db(move |store| -> Result<(Option<Value>, bool), String> {
                let tx = store.tx()?;
                let run = crate::commands::active_run(&tx, &tid)?;
                let accepted = run
                    .as_ref()
                    .and_then(|r| r["id"].as_str())
                    .is_some_and(|id| tx.start_accepted(id));
                tx.rollback();
                Ok((run, accepted))
            })
            .await
            .map_err(crate::EngineError::Internal)?;
        let error = |reason: Option<&str>| {
            let mut e =
                json!({"_tag": "OrchestrationV2ForceStopThreadError", "threadId": thread_id});
            if let Some(reason) = reason {
                e["reason"] = json!(reason);
            }
            crate::EngineError::Rejected(e)
        };
        let run_id = run
            .as_ref()
            .and_then(|r| r["id"].as_str())
            .map(str::to_owned);
        if let (Some(wanted), Some(active)) = (&wanted, &run_id)
            && wanted != active
        {
            return Err(error(Some("superseded")));
        }
        // Before the provider accepted the turn, T3 dispatches `run.interrupt` with the Force
        // stop reason, which ends the run "before provider start" and abandons the start; then
        // the session is released.
        if let Some(run_id) = &run_id
            && !accepted
            && run.as_ref().is_some_and(|r| {
                matches!(
                    r["status"].as_str(),
                    Some("preparing" | "starting" | "running")
                )
            })
        {
            let command = json!({
                "type": "run.interrupt",
                "commandId": format!("server:force-stop:{run_id}:{}", self.clock.now_millis()),
                "threadId": thread_id,
                "runId": run_id,
                "reason": crate::commands::FORCE_STOP_REASON,
            });
            if let Err(e) = self.dispatch_value(command).await {
                eprintln!("conn-engine: Force stop could not end the run: {e}");
            }
            self.close_thread_sessions(&thread_id).await;
            return Ok(json!({"outcome": "killed", "sharedWithThreadIds": []}));
        }
        if let Some(live) = self.live_thread(&thread_id) {
            live.take_active();
        }
        self.close_thread_sessions(&thread_id).await;
        if let Some(run_id) = run_id {
            // The Stop result says Force stop ended it.
            let (tid, run) = (thread_id.clone(), run.clone().unwrap_or_default());
            if let Err(e) = self
                .write(move |tx| {
                    crate::commands::write_interrupt_result(
                        tx,
                        &tid,
                        &run,
                        Some(crate::commands::FORCE_STOP_REASON),
                        None,
                    )
                })
                .await
            {
                eprintln!("conn-engine: could not record the Force stop: {e}");
            }
            self.end_run(
                &thread_id,
                &run_id,
                "interrupted",
                None,
                None,
                RunEnd::Settled,
            )
            .await;
        }
        Ok(json!({"outcome": "killed", "sharedWithThreadIds": []}))
    }

    pub(crate) async fn respond(self: Arc<Self>, thread_id: String, request: Value) {
        let response = (|| -> Result<RuntimeRequestResponse, String> {
            Ok(RuntimeRequestResponse {
                request_id: from_json(request["requestId"].clone()).map_err(|e| e.to_string())?,
                decision: match &request["decision"] {
                    Value::Null => None,
                    decision => Some(from_json(decision.clone()).map_err(|e| e.to_string())?),
                },
                feedback: request["feedback"].as_str().map(str::to_owned),
                answers: match &request["answers"] {
                    Value::Null => None,
                    answers => Some(from_json(answers.clone()).map_err(|e| e.to_string())?),
                },
            })
        })();
        let delivered = match (self.live_thread(&thread_id), response) {
            (Some(live), Ok(response)) => live
                .session
                .respond_to_runtime_request(response)
                .await
                .is_ok(),
            _ => false,
        };
        if !delivered {
            let request_id = request["requestId"].as_str().unwrap_or_default().to_owned();
            let _ = self
                .write(move |tx| {
                    if let Some(mut row) = tx.entity(&thread_id, "runtimeRequests", &request_id)? {
                        row["status"] = json!("expired");
                        tx.append(Draft::new(&thread_id, "runtime-request.updated", row))?;
                        let effects =
                            crate::families::on_child_request(tx, &thread_id, &request_id)?;
                        tx.enqueue(None, &effects)?;
                    }
                    Ok(())
                })
                .await;
        }
    }

    /// Tells the observer a run ended, when it started (an attempt exists) and is now final.
    pub(crate) async fn observe_end(
        &self,
        observer: Arc<dyn crate::TurnObserver>,
        thread_id: String,
        run_id: String,
    ) {
        let (tid, rid) = (thread_id.clone(), run_id.clone());
        let read = self
            .db(
                move |store| -> Result<Option<(Value, Option<String>)>, String> {
                    let tx = store.tx()?;
                    let found = (|| {
                        let Some(run) = tx.entity(&tid, "runs", &rid)? else {
                            return Ok(None);
                        };
                        let thread = tx.thread(&tid)?;
                        let project = match &thread {
                            Some(t) => tx.project(t["projectId"].as_str().unwrap_or_default())?,
                            None => None,
                        };
                        let cwd = thread
                            .as_ref()
                            .and_then(|t| t["worktreePath"].as_str())
                            .or_else(|| project.as_ref().and_then(|p| p["workspaceRoot"].as_str()))
                            .map(str::to_owned);
                        Ok(Some((run, cwd)))
                    })();
                    tx.rollback();
                    found
                },
            )
            .await;
        let Ok(Some((run, cwd))) = read else { return };
        if run["activeAttemptId"].is_null() || crate::commands::is_live(&run) {
            return;
        }
        let point = crate::TurnPoint {
            thread_id,
            run_id,
            run_ordinal: run["ordinal"].as_u64().unwrap_or(1),
            root_node_id: run["rootNodeId"].as_str().unwrap_or_default().to_owned(),
            cwd,
        };
        let status = run["status"].as_str().unwrap_or("failed").to_owned();
        tokio::spawn(async move { observer.turn_ended(point, status).await });
    }

    /// Closes provider sessions idle for `idle`, so an idle thread does not keep a provider
    /// process. The next turn opens a session and resumes the stored provider thread.
    pub(crate) async fn reap_idle(self: &Arc<Self>, idle: crate::IdleTimeout) {
        let idle_threads: Vec<_> = lock(&self.live)
            .iter()
            .filter(|(_, live)| live.idle_for(self.clock.now_millis(), idle, self.idle_max_hold))
            .map(|(id, live)| (id.clone(), Arc::downgrade(live)))
            .collect();
        for (thread_id, observed) in idle_threads {
            let live = {
                let mut sessions = lock(&self.live);
                if sessions.get(&thread_id).is_some_and(|live| {
                    observed.ptr_eq(&Arc::downgrade(live))
                        && live.idle_for(self.clock.now_millis(), idle, self.idle_max_hold)
                }) {
                    sessions.remove(&thread_id)
                } else {
                    None
                }
            };
            if let Some(live) = live {
                self.command_output.finish_thread(&thread_id);
                self.release(&thread_id, live, self.now_ms()).await;
            }
        }
        let idle_detached: Vec<(String, Arc<LiveThread>)> = lock(&self.detached)
            .extract_if(.., |(_, live)| {
                live.idle_for(self.clock.now_millis(), idle, self.idle_max_hold)
            })
            .collect();
        for (thread_id, live) in idle_detached {
            let released_at = self.now_ms();
            self.release(&thread_id, live, released_at).await;
        }
    }

    fn revoke_tools(&self, key: Option<&str>) {
        if let (Some(host), Some(key)) = (&self.host, key) {
            host.session_closed(key);
        }
    }

    /// Tools a session that did not open got: a reused credential goes back to the kept
    /// ones (T3 revokes only a credential it issued for the failed open); a new one is revoked.
    fn unused_tools(
        &self,
        thread_id: &str,
        instance: &str,
        tools: Option<crate::AgentTools>,
        reused: bool,
    ) {
        match tools {
            Some(tools) if reused && !self.shutting_down() => {
                self.keep_tools(thread_id, instance, tools);
            }
            tools => self.revoke_tools(tools.as_ref().map(|t| t.key.as_str())),
        }
    }

    /// Keeps a closed session's tools for the thread's next session while the shared
    /// process that holds them runs.
    fn keep_tools(&self, thread_id: &str, instance: &str, tools: crate::AgentTools) {
        let kept = KeptTools {
            instance: instance.to_owned(),
            tools,
        };
        let (replaced, evicted) = {
            let mut map = lock(&self.kept_tools);
            let replaced = map.insert(thread_id.to_owned(), kept);
            let evicted = if map.len() > MAX_KEPT_TOOLS {
                let other = map.keys().find(|k| k.as_str() != thread_id).cloned();
                other.and_then(|k| map.remove(&k))
            } else {
                None
            };
            (replaced, evicted)
        };
        for old in replaced.into_iter().chain(evicted) {
            self.revoke_tools(Some(&old.tools.key));
        }
    }

    /// Revokes the kept tools that `matches` (thread, instance) selects.
    pub(crate) fn drop_kept_tools(&self, matches: impl Fn(&str, &str) -> bool) {
        let dropped: Vec<KeptTools> = {
            let mut map = lock(&self.kept_tools);
            let keys: Vec<String> = map
                .iter()
                .filter(|(thread, kept)| matches(thread, &kept.instance))
                .map(|(thread, _)| thread.clone())
                .collect();
            keys.iter().filter_map(|k| map.remove(k)).collect()
        };
        for kept in dropped {
            self.revoke_tools(Some(&kept.tools.key));
        }
    }

    /// Closes every provider session, side by side, ending its process and what the process
    /// started. The server calls this before it exits. No session opens after it began.
    pub(crate) async fn close_all_sessions(&self) {
        self.shutting_down.store(true, Ordering::SeqCst);
        let mut closing: Vec<(String, Arc<LiveThread>)> = lock(&self.live).drain().collect();
        closing.append(&mut lock(&self.detached));
        let mut closes = Vec::with_capacity(closing.len());
        self.drop_kept_tools(|_, _| true);
        for (thread_id, live) in closing {
            self.command_output.finish_thread(&thread_id);
            self.revoke_tools(live.tools.as_ref().map(|t| t.key.as_str()));
            closes.push(tokio::spawn(async move {
                live.session.close().await;
                live.closed.notify_one();
            }));
        }
        for close in closes {
            let _ = close.await;
        }
    }

    fn shutting_down(&self) -> bool {
        self.shutting_down.load(Ordering::SeqCst)
    }

    /// Ends the thread's provider session; a workspace handoff closes it this way too. As in
    /// T3 (`releaseEntry` in `ProviderSessionManager.ts`), the agent tools it got are revoked
    /// once its process has ended, with those kept for other threads on that process. While a
    /// shared process (Codex's `app-server`) still runs, its MCP client may still use them,
    /// so they are kept for the thread's next session.
    pub(crate) async fn close_session(self: &Arc<Self>, thread_id: &str) {
        let live = lock(&self.live).remove(thread_id);
        if let Some(live) = live {
            let released_at = self.now_ms();
            self.command_output.finish_thread(thread_id);
            self.release(thread_id, live, released_at).await;
        }
    }

    /// Force stop and deletion: the thread's session and every one a fresh run moved aside.
    pub(crate) async fn close_thread_sessions(self: &Arc<Self>, thread_id: &str) {
        self.close_session(thread_id).await;
        let detached: Vec<(String, Arc<LiveThread>)> = lock(&self.detached)
            .extract_if(.., |(id, _)| id == thread_id)
            .collect();
        for (thread_id, live) in detached {
            let released_at = self.now_ms();
            self.release(&thread_id, live, released_at).await;
        }
    }

    /// Closes one session: its tools, its row, the native subagents of a process that ended
    /// with it and, where they end with it, its rosters.
    async fn release(&self, thread_id: &str, live: Arc<LiveThread>, released_at: i64) {
        // The pump stores what the session sent in order. A turn the close itself ends
        // says so (`TerminalCause::SessionClosed`), so it detaches the run instead of
        // ending it as a Stop; a Stop the provider confirmed before keeps its status.
        let closed = live.session.close().await;
        let instance = self
            .providers
            .resolve(&live.instance)
            .map(|p| p.instance_id().as_str().to_owned())
            .unwrap_or_else(|| live.instance.clone());
        match (closed, live.tools.clone()) {
            (conn_provider::Closed::RuntimeShared, Some(tools)) if !self.shutting_down() => {
                self.keep_tools(thread_id, &instance, tools);
            }
            (closed, tools) => {
                self.revoke_tools(tools.as_ref().map(|t| t.key.as_str()));
                if closed == conn_provider::Closed::RuntimeStopped {
                    self.drop_kept_tools(|_, kept| kept == instance);
                }
            }
        }
        // Only a process that ended takes its native subagents along; a shared one
        // (Codex's `app-server`) may still run them.
        if live.background_tasks_end_with_process
            && closed == conn_provider::Closed::RuntimeStopped
            && !self.shutting_down()
        {
            self.end_released_subagents(thread_id, &live.provider_session_id, released_at)
                .await;
        }
        // The pump stores what the session sent before the close returned, then detaches a
        // run it left open. A process that outlives the session (Codex's shared
        // `app-server`) still reports the subagents it runs for it, as T3's adapter keeps
        // their turn contexts: the pump then reads on until the session drops its events.
        // `notify_one` keeps a permit, so a pump not yet waiting still sees it.
        *lock(&live.release) = Some(if self.shutting_down() {
            conn_provider::Closed::RuntimeStopped
        } else {
            closed
        });
        live.closed.notify_one();
        if !self.shutting_down() {
            self.record_release(thread_id, &live.provider_session_id)
                .await;
            self.session_released();
        }
        if live.background_tasks_end_with_process && !self.shutting_down() {
            self.clear_released_rosters(thread_id, &live.provider_session_id)
                .await;
        }
    }

    /// A run its session left open fails: the session ended during the turn.
    async fn end_detached_run(self: &Arc<Self>, thread_id: &str, live: &LiveThread) {
        if let Some(active) = live.take_active() {
            self.end_run(
                thread_id,
                &active.run_id,
                "failed",
                Some(session_ended()),
                None,
                RunEnd::Detached,
            )
            .await;
        }
    }

    /// `writeReleasedSessionEvents` and `writeReleasedRuntimeRequestEvents` in T3's
    /// `ProviderSessionManager.ts`: the session's row says `stopped`, and the requests it
    /// alone could answer (`responseCapability.type: live`) are `expired`.
    async fn record_release(&self, thread_id: &str, provider_session_id: &str) {
        let (tid, sid) = (thread_id.to_owned(), provider_session_id.to_owned());
        let written = self
            .write(move |tx| {
                let now = tx.now().to_owned();
                if let Some(mut session) = tx.entity(&tid, "providerSessions", &sid)?
                    && !matches!(session["status"].as_str(), Some("stopped" | "error"))
                {
                    session["status"] = json!("stopped");
                    if session.get("extensionStatuses").is_some() {
                        session["extensionStatuses"] = json!([]);
                    }
                    session["updatedAt"] = json!(now);
                    session["lastError"] = Value::Null;
                    tx.append(
                        Draft::new(&tid, "provider-session.updated", session).payload_instance(),
                    )?;
                }
                let mut effects = vec![];
                for mut request in tx.entities(&tid, "runtimeRequests")? {
                    let live = request["responseCapability"]["type"] == "live"
                        && request["responseCapability"]["providerSessionId"] == sid.as_str();
                    if request["status"] == "pending" && live {
                        request["status"] = json!("expired");
                        let id = request["id"].as_str().unwrap_or_default().to_owned();
                        tx.append(Draft::new(&tid, "runtime-request.updated", request))?;
                        effects.extend(crate::families::on_child_request(tx, &tid, &id)?);
                    }
                }
                tx.enqueue(None, &effects)?;
                Ok(())
            })
            .await;
        if let Err(e) = written {
            eprintln!("conn-engine: could not record a released session: {e}");
        }
    }

    /// `readReleasedProviderThreads`: the session's background tasks ended with its process,
    /// so its provider threads' rosters (`pendingBackgroundTasks`) are cleared.
    fn now_ms(&self) -> i64 {
        i64::try_from(self.clock.now_millis()).unwrap_or(i64::MAX)
    }

    /// `writeReleasedSubagentEvents`: the released session's open native subagents end
    /// interrupted.
    async fn end_released_subagents(&self, thread_id: &str, provider_session_id: &str, at: i64) {
        let (tid, sid) = (thread_id.to_owned(), provider_session_id.to_owned());
        let result = self
            .write(move |tx| {
                crate::families::end_orphaned_native_subagents(
                    tx,
                    &tid,
                    "interrupted",
                    Some(&crate::families::ReleasedSession {
                        provider_session_id: &sid,
                        released_at: at,
                    }),
                )
            })
            .await;
        if let Err(e) = result {
            eprintln!("conn-engine: could not end orphaned subagents: {e}");
        }
    }

    async fn clear_released_rosters(&self, thread_id: &str, provider_session_id: &str) {
        let (tid, sid) = (thread_id.to_owned(), provider_session_id.to_owned());
        let cleared = self
            .write(move |tx| {
                for mut thread in tx.entities(&tid, "providerThreads")? {
                    let held = thread["pendingBackgroundTasks"]
                        .as_array()
                        .is_some_and(|tasks| !tasks.is_empty());
                    if thread["providerSessionId"] == sid.as_str() && held {
                        thread["pendingBackgroundTasks"] = json!([]);
                        tx.append(
                            Draft::new(&tid, "provider-thread.updated", thread).payload_instance(),
                        )?;
                    }
                }
                Ok(())
            })
            .await;
        if let Err(e) = cleared {
            eprintln!("conn-engine: could not clear released background tasks: {e}");
        }
    }
}

/// What the pump's wait ended with.
#[expect(
    clippy::large_enum_variant,
    reason = "one short-lived value per pump step; boxing would allocate for every event"
)]
enum Next {
    /// An event, or `None` once the session's events ended.
    Event(Option<ProviderEvent>),
    /// The session closed: what was received is still stored.
    Closed,
    /// A waiter wants the events already sent stored; this many are waiting.
    Stored(u64),
    /// A held snapshot came due at this time.
    Flush(u64),
    /// After a close on a shared process: every event the session sent before it is stored.
    Drained,
}

fn session_ended() -> Value {
    failure(
        "provider_error",
        "The provider session ended during the turn.",
        None,
    )
}

enum Translated {
    Ignore,
    Event(Draft),
    ProviderTurn(ProviderTurnId, Draft),
    /// The run's turn ended.
    Terminal {
        status: &'static str,
        failure: Option<Value>,
        /// The native thread cannot take another turn.
        broken: bool,
        /// The provider's stop reason.
        reason: Option<String>,
        /// `Detached` when the run's native children keep working without it.
        end: RunEnd,
    },
    /// A provider-made thread (a subagent's child): created once, never overwritten.
    CreateThread(Value, bool),
    /// A steer was taken or dropped: the user message's turn item follows.
    Steer {
        message_id: String,
        status: &'static str,
    },
    /// The provider has output with no turn running and asks for one.
    Continuation(Option<String>, Option<Value>, Option<String>),
    /// `subagent.updated`, then the child thread follows the subagent's model.
    Subagent(Draft, Value),
}

/// `providerThreadLoadKey`: the native thread, the provider's load part of the selection,
/// and the runtime policy.
fn thread_load_key(
    session: &dyn Session,
    thread: &ProviderThread,
    selection: &conn_contract::ModelSelection,
    policy: &RuntimePolicy,
) -> String {
    let native = thread.native_thread_ref.as_ref().map_or_else(
        || to_json(&thread.id),
        |native| {
            let native = to_json(native);
            json!(format!(
                "{}:{}",
                native["driver"].as_str().unwrap_or_default(),
                native["nativeId"].as_str().unwrap_or_default()
            ))
        },
    );
    json!({
        "providerThread": native,
        "modelSelection": to_json(&session.thread_load_model_selection(selection)),
        "runtimePolicy": to_json(policy),
    })
    .to_string()
}

fn is_grok_command_correction(
    previous: &Value,
    item: &Value,
    evidence: conn_provider::NativeCommandEvidence,
    open: bool,
) -> bool {
    use conn_provider::NativeCommandOutput;
    if item["type"] != "command_execution"
        || previous["monitor"] == true
        || item["monitor"] == true
        || item["nativeItemRef"]["driver"] != "grok"
        || item["nativeItemRef"]["nativeId"]
            .as_str()
            .is_none_or(str::is_empty)
        || previous["nativeItemRef"] != item["nativeItemRef"]
        || item["providerTurnId"].as_str().is_none_or(str::is_empty)
        || previous["providerTurnId"] != item["providerTurnId"]
    {
        return false;
    }
    let prior_status = previous["status"].as_str();
    let status = item["status"].as_str();
    let prior_exit = previous["exitCode"].as_i64();
    let new_exit = evidence.exit_code;
    if !matches!(status, Some("completed" | "failed"))
        || (!open && !matches!(prior_status, Some("completed" | "failed")))
        || (prior_status == Some("failed") && status != prior_status)
        || new_exit.is_some_and(|code| (code == 0) != (status == Some("completed")))
        || new_exit
            .zip(prior_exit)
            .is_some_and(|(new, old)| new != old)
        || (!open && new_exit.is_none() && status != prior_status)
    {
        return false;
    }
    let old = previous["output"].as_str().unwrap_or_default();
    let new = item["output"].as_str().unwrap_or_default();
    let richer = !new.is_empty()
        && match evidence.output {
            NativeCommandOutput::Absent => false,
            NativeCommandOutput::Initial => new != old && !old.starts_with(new),
            NativeCommandOutput::Extended => new.len() > old.len() && new.starts_with(old),
        };
    (open && (evidence.output != NativeCommandOutput::Absent || new_exit.is_some()))
        || (new_exit.is_some() && prior_exit.is_none())
        || richer
}

/// Maps one provider event to a domain event. Adding an event kind is one arm here.
fn translate(thread_id: &str, active: Option<&ActiveRun>, event: ProviderEvent) -> Translated {
    let run_id = active.map(|a| a.run_id.as_str());
    let root = active.map(|a| a.root_node_id.as_str());
    // Provider rows name their thread and run; fill them in when a provider leaves them out.
    // A row of another thread (a subagent's child thread) goes to that thread, without the
    // parent's run.
    let scoped = |event_type: &'static str, mut payload: Value| {
        let node = payload["nodeId"].as_str().map(str::to_owned);
        if let Some(child) = payload["threadId"].as_str().filter(|t| *t != thread_id) {
            let child = child.to_owned();
            let run = payload["runId"].as_str().map(str::to_owned);
            return Draft::new(&child, event_type, payload)
                .run(run.as_deref())
                .node(node.as_deref());
        }
        if payload.is_object() {
            if payload["threadId"].is_null() {
                payload["threadId"] = json!(thread_id);
            }
            if payload.get("runId").is_none_or(Value::is_null) && run_id.is_some() {
                payload["runId"] = json!(run_id);
            }
        }
        Draft::new(thread_id, event_type, payload)
            .run(run_id)
            .node(node.as_deref().or(root))
    };
    match event {
        ProviderEvent::ProviderSessionUpdated { provider_session } => {
            Translated::Event(Draft::new(
                thread_id,
                "provider-session.updated",
                to_json(&provider_session),
            ))
        }
        // T3's `ProviderEventIngestor`: a provider thread goes to its app thread (a subagent's
        // child thread has its own).
        ProviderEvent::ProviderThreadUpdated { provider_thread } => {
            let payload = to_json(&provider_thread);
            let target = payload["appThreadId"]
                .as_str()
                .unwrap_or(thread_id)
                .to_owned();
            Translated::Event(Draft::new(&target, "provider-thread.updated", payload))
        }
        // A provider turn of another thread (a subagent's turn on its child thread) goes to
        // that thread, under its own node, outside the run.
        ProviderEvent::ProviderTurnUpdated {
            thread_id: Some(other),
            provider_turn,
        } if other.as_str() != thread_id => {
            let payload = to_json(&provider_turn);
            let node = payload["nodeId"].as_str().map(str::to_owned);
            Translated::Event(
                Draft::new(other.as_str(), "provider-turn.updated", payload).node(node.as_deref()),
            )
        }
        ProviderEvent::ProviderTurnUpdated { provider_turn, .. } => {
            let payload = to_json(&provider_turn);
            let id = from_json(payload["id"].clone());
            let draft = Draft::new(thread_id, "provider-turn.updated", payload)
                .run(run_id)
                .node(root);
            match id {
                Ok(id) => Translated::ProviderTurn(id, draft),
                Err(_) => Translated::Event(draft),
            }
        }
        // A child's lifecycle can outlast its spawning turn. Its row identifies the
        // owning run and node even while another run consumes the event stream.
        ProviderEvent::NodeUpdated { node } => Translated::Event(
            Draft::new(&node.thread_id, "node.updated", to_json(&node))
                .run(node.run_id.as_deref().or(run_id))
                .node(Some(&node.id)),
        ),
        ProviderEvent::SubagentUpdated { subagent } => {
            let payload = to_json(&subagent);
            let draft = Draft::new(&subagent.thread_id, "subagent.updated", payload.clone())
                .run(subagent.run_id.as_deref().or(run_id))
                .node(Some(&subagent.id));
            Translated::Subagent(draft, payload)
        }
        ProviderEvent::MessageUpdated { message } => {
            Translated::Event(scoped("message.updated", to_json(&message)))
        }
        ProviderEvent::TurnItemUpdated { turn_item }
        | ProviderEvent::NativeCommandExit { turn_item, .. }
        | ProviderEvent::McpAppCapture { turn_item, .. } => {
            Translated::Event(scoped("turn-item.updated", to_json(&turn_item)))
        }
        ProviderEvent::RuntimeRequestUpdated {
            thread_id: Some(other),
            runtime_request,
        } if other.as_str() != thread_id => {
            let payload = to_json(&runtime_request);
            let node = payload["nodeId"].as_str().map(str::to_owned);
            Translated::Event(
                Draft::new(other.as_str(), "runtime-request.updated", payload)
                    .node(node.as_deref()),
            )
        }
        ProviderEvent::RuntimeRequestUpdated {
            runtime_request, ..
        } => Translated::Event(
            Draft::new(
                thread_id,
                "runtime-request.updated",
                to_json(&runtime_request),
            )
            .run(run_id)
            .node(root),
        ),
        ProviderEvent::PlanUpdated { plan } => {
            Translated::Event(scoped("plan.updated", to_json(&plan)))
        }
        // The pump sends live command output to the hub before it translates.
        ProviderEvent::CommandOutputDelta { .. } => Translated::Ignore,
        // An earlier run's terminal that comes late (an abandoned start's) ends that turn only:
        // T3 routes a terminal to the run whose turn it ends, never to the next one.
        ProviderEvent::TurnTerminal(terminal)
            if active.is_some_and(|a| a.ordinal != u64::from(terminal.run_ordinal)) =>
        {
            Translated::Ignore
        }
        ProviderEvent::TurnTerminal(terminal) => {
            let status = status_name(terminal.status);
            let failure = match (&terminal.status, terminal.failure) {
                (TurnStatus::Failed, Some(f)) => Some(to_json(&f)),
                (TurnStatus::Failed, None) => {
                    Some(failure("provider_error", "The provider turn failed.", None))
                }
                _ => None,
            };
            let broken = terminal.thread_disposition == ThreadDisposition::Broken;
            // The session's close ended the turn: the run detaches, as when its session ends
            // during the turn. Only the provider's own end confirms a Stop.
            if terminal.cause == conn_provider::TerminalCause::SessionClosed
                && terminal.status != TurnStatus::Completed
            {
                return Translated::Terminal {
                    status: "failed",
                    failure: Some(session_ended()),
                    broken,
                    reason: None,
                    end: RunEnd::Detached,
                };
            }
            Translated::Terminal {
                status,
                failure,
                broken,
                reason: terminal.reason,
                // A failed root whose native children keep working settles without them
                // (`childTurnsContinue`).
                end: if terminal.status == TurnStatus::Failed && terminal.child_turns_continue {
                    RunEnd::Detached
                } else {
                    RunEnd::Settled
                },
            }
        }
        ProviderEvent::AppThreadCreated {
            app_thread,
            create_only,
        } => Translated::CreateThread(to_json(&app_thread), create_only.unwrap_or(false)),
        ProviderEvent::SteerUpdated {
            message_id, status, ..
        } => Translated::Steer {
            message_id: message_id.as_str().to_owned(),
            status: match status {
                SteerStatus::Pending => "pending",
                SteerStatus::Completed => "completed",
                SteerStatus::Cancelled => "cancelled",
            },
        },
        ProviderEvent::ContinuationRequested(request) => {
            Translated::Continuation(request.detail, request.notification, request.delivery)
        }
        // Handled before translation.
        ProviderEvent::BackgroundWorkUpdated { .. } => Translated::Ignore,
    }
}

/// The native thread id of a provider thread row.
fn native_thread_id(provider_thread: &Value) -> Option<String> {
    provider_thread["nativeThreadRef"]["nativeId"]
        .as_str()
        .map(str::to_owned)
}
