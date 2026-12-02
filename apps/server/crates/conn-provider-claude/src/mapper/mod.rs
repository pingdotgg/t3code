//! Turns CLI messages into `ProviderEvent`s and CLI replies. Pure: no I/O, no async, time and
//! randomness come from [`Env`], so recorded sessions replay exactly.
//!
//! Event shapes follow `ClaudeAdapterV2.ts` (`publishAssistantArtifacts`,
//! `buildToolCallArtifacts`, `buildApprovalRequestArtifacts`, `emitContextUsage`,
//! `finalizeActiveTurn`). Known differences are listed in the crate README.

mod notices;
mod presentation;
mod roster;
mod subagents;
pub(crate) use subagents::transcript_answers;
pub use subagents::{MemberAnswers, MemberTranscript, TranscriptCursor};
mod wakes;
mod workflows;

use std::collections::{HashMap, HashSet, VecDeque};

use conn_contract::{AppThread, from_json};
use conn_provider::{
    ContinuationRequest, ProviderError, ProviderEvent, RuntimeRequestResponse, SteerStatus,
    ThreadDisposition, TurnInput, TurnStatus, TurnTerminal,
};

use notices::{LimitState, RetryState, TaskEntry};
use serde_json::{Map, Value, json};
pub use subagents::subagent_thread_id;
use subagents::{ParentCtx, Subagents};

use crate::DRIVER;
use crate::ids::{self, Env};
use crate::launch;
use crate::protocol::{
    AssistantMsg, Block, CanUseTool, ControlRequest, Delta, Elicitation, Inbound, ResultMsg,
    StreamEvent, SystemMsg, Usage, UserContent, UserDialog, UserMsg, control_error,
    control_success,
};

/// What the session must do after feeding the mapper.
#[expect(
    clippy::large_enum_variant,
    reason = "each value moves straight into the event channel, so boxing buys nothing"
)]
#[derive(Debug, Clone, PartialEq)]
pub enum Out {
    Event(ProviderEvent),
    /// One JSON line for the CLI's stdin.
    Write(String),
    /// A kind the mapper skipped; the session logs it.
    Skipped(String),
    /// A foreground Bash call started a task: tail its output file for live output
    /// (`tailClaudeTaskOutput`), as `command_output.delta` for the row `item_id`.
    TailOutput {
        tool_use_id: String,
        thread_id: String,
        item_id: String,
        session_id: String,
        task_id: String,
    },
    /// The call settled or the turn ended: read the file once more, then stop the tail.
    /// Comes before the row's final update, so the live output lands first.
    StopTail {
        tool_use_id: String,
    },
    /// A root that did not complete takes its run's live workflow with it: ask the SDK to
    /// stop it, without waiting for the answer.
    StopTask {
        task_id: String,
    },
    /// A workflow member settled: read its transcript off the runtime thread, then hand the
    /// answer back with [`Mapper::member_transcript`].
    ReadMemberTranscript(MemberTranscript),
}

/// Frames held for a continuation turn the engine has not started yet.
const WAKE_FRAME_CAP: usize = 512;
/// Steers in flight in one turn.
const STEER_CAP: usize = 64;
const RESUME_COMPACT_ANSWER: &str = "Compact and resume";
const RESUME_NEVER_ANSWER: &str = "Don't ask again";

pub struct Mapper<E: Env> {
    env: E,
    provider_session_id: String,
    turn: Option<Turn>,
    /// Keyed by runtime request id.
    pending: HashMap<String, Pending>,
    subagents: Subagents,
    process_generation: u64,
    /// The last turn's context, for subagents and continuations after it ended.
    last_ctx: Option<ParentCtx>,
    /// Root frames that arrived with no turn running (a background subagent woke Claude).
    wake: VecDeque<Inbound>,
    continuation_requested: bool,
    /// The last todo list per kind of source, so a new list supersedes it.
    latest_todo: Option<Value>,
    task_list: Option<Vec<TaskEntry>>,
    /// Context window sizes the CLI reported per model (`modelUsage[model].contextWindow`).
    context_windows: HashMap<String, u64>,
    /// Set by the session from its query policy; see [`Mapper::set_policy_asks`].
    policy_asks: Option<bool>,
    /// Plan mode with `approvalPolicy: "never"`: every forwarded tool request is denied.
    plan_without_approvals: bool,
    /// The CLI process's `modelUsage` at its last result (`context.modelLedger`): per model,
    /// input (with cache) and output tokens. Empty at a process start; `None` once it went
    /// backwards. At most [`LEDGER_MODELS`] models.
    ledger: Option<Vec<(String, Ledger)>>,
    /// The ledger growth of the result being handled (`resultLedgerUsage`).
    result_growth: Option<Ledger>,
    /// Background Bash calls and Monitors (`pendingBackgroundTasksByNativeThread`).
    roster: roster::Roster,
    /// The provider thread as last sent (`lastProviderThreadByNativeThread`).
    last_provider_thread: Option<Value>,
    /// What the next wake reports (`wakeReportsByNativeThread`) and its message text.
    wakes: wakes::Wakes,
    /// How this CLI process echoes a prompt (`promptEchoMode`).
    echo_mode: EchoMode,
    /// Claude's pending `ScheduleWakeup` (`scheduledWakeupsByNativeThread`).
    scheduled: wakes::Scheduled,
    /// The session began to close: a turn ended from now on ends by the close
    /// ([`conn_provider::TerminalCause::SessionClosed`]).
    closing: bool,
    /// The picker's models for the turn's catalog ([`Self::set_catalog`]).
    catalog: Vec<Value>,
    pub(crate) auto_compact_window: Option<u64>,
}

/// `ClaudeLiveQueryContext.promptEchoMode`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum EchoMode {
    Unknown,
    Acknowledged,
    Early,
    ResultOnly,
}

/// Root frames held before the prompt's echo, at most.
const HELD_ROOT_CAP: usize = 512;

/// Input and output tokens (`ClaudeLedgerUsage`).
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub(crate) struct Ledger {
    input: u64,
    output: u64,
}

pub(crate) type ModelLedger = Vec<(String, Ledger)>;

/// Claude Code restores a resumed session's model ledger from 2.1.280 onward; earlier releases
/// restart it at zero per process (`CLAUDE_RESUME_RESTORES_MODEL_LEDGER_VERSION`).
pub(crate) fn claude_resume_restores_model_ledger(version: Option<&str>) -> bool {
    version.is_some_and(|version| crate::status::compare_versions(version, "2.1.280").is_ge())
}

impl Ledger {
    /// `addClaudeLedgerUsage`: unknown when either side is.
    fn add(left: Option<Self>, right: Option<Self>) -> Option<Self> {
        Some(Self {
            input: left?.input + right?.input,
            output: left?.output + right?.output,
        })
    }
}

const LEDGER_MODELS: usize = 16;

/// `claudeModelLedger`: unknown when absent, empty, or an entry lacks its counts.
fn model_ledger(model_usage: Option<&Value>) -> Option<Vec<(String, Ledger)>> {
    let models = model_usage?.as_object()?;
    if models.is_empty() {
        return None;
    }
    models
        .iter()
        .take(LEDGER_MODELS)
        .map(|(model, entry)| {
            let count = |key: &str| {
                entry
                    .get(key)
                    .and_then(Value::as_f64)
                    .filter(|n| n.is_finite() && *n >= 0.0)
            };
            let round = |n: f64| n.round() as u64;
            let input = round(count("inputTokens")?);
            let output = round(count("outputTokens")?);
            let cache = count("cacheReadInputTokens").map_or(0, round)
                + count("cacheCreationInputTokens").map_or(0, round);
            Some((
                model.clone(),
                Ledger {
                    input: input + cache,
                    output,
                },
            ))
        })
        .collect()
}

/// `claudeLedgerDelta`: unknown without a baseline or when a counter goes backwards.
fn ledger_delta(
    previous: Option<&[(String, Ledger)]>,
    current: Option<&[(String, Ledger)]>,
) -> Option<Ledger> {
    let (previous, current) = (previous?, current?);
    let find = |list: &[(String, Ledger)], model: &str| {
        list.iter().find(|(m, _)| m == model).map(|(_, l)| *l)
    };
    for (model, before) in previous {
        let after = find(current, model)?;
        if after.input < before.input || after.output < before.output {
            return None;
        }
    }
    let mut growth = Ledger::default();
    for (model, after) in current {
        let before = find(previous, model).unwrap_or_default();
        growth.input += after.input - before.input;
        growth.output += after.output - before.output;
    }
    Some(growth)
}

impl<E: Env> std::fmt::Debug for Mapper<E> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Mapper")
            .field("provider_session_id", &self.provider_session_id)
            .finish_non_exhaustive()
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum StreamKind {
    Text,
    Thinking,
}

#[derive(Debug)]
struct StreamItem {
    kind: StreamKind,
    started_at: String,
    text: String,
    dirty: bool,
    done: bool,
}

#[derive(Debug, Clone)]
pub(crate) struct ToolCall {
    name: String,
    input: Value,
    ordinal: u32,
    started_at: String,
    presentation: presentation::Presentation,
}

#[derive(Debug, Clone)]
struct LastReply {
    item_id: String,
    text: String,
    started_at: String,
}

/// The last root thinking block (`reasoning.lastThinking`).
#[derive(Debug, Clone)]
struct LastThinking {
    message_id: String,
    item_id: String,
    text: String,
    follows_thinking: bool,
}

struct Turn {
    thread_id: String,
    run_id: String,
    run_ordinal: u32,
    turn_ordinal: u32,
    attempt_id: String,
    root_node_id: String,
    provider_thread: Value,
    native_title: Option<String>,
    held_result: Option<ResultMsg>,
    goal_checked: bool,
    provider_thread_id: String,
    provider_turn_id: String,
    native_turn_id: String,
    started_at: String,
    permission_mode: String,
    ordinals: HashMap<String, u32>,
    plan_ids: HashMap<String, String>,
    last_reply: Option<LastReply>,
    last_thinking: Option<LastThinking>,
    message_id: Option<String>,
    next_block: HashMap<(String, bool), u32>,
    snapshot_block: HashMap<(String, bool), u32>,
    stream_blocks: HashMap<u32, String>,
    streams: HashMap<String, StreamItem>,
    stream_order: Vec<String>,
    emitted: HashSet<String>,
    tools: HashMap<String, ToolCall>,
    /// Calls whose output file is tailed (`taskOutputTails`).
    tailing: Vec<String>,
    tool_order: Vec<String>,
    usage: Option<(String, Usage, u64)>,
    model: Option<String>,
    models: Vec<String>,
    cursor: Option<String>,
    interrupt_requested: bool,
    auth_failed: bool,
    app_thread: Value,
    instance_id: String,
    root_model: String,
    context: crate::catalog::ModelContext,
    auto_compact_window: Option<u64>,
    /// Steers written but not yet taken: prompt uuid → message id.
    pending_steers: Vec<(String, String)>,
    steered: bool,
    retry: Option<RetryState>,
    compaction: Option<Value>,
    limits: LimitState,
    /// Usage of segments a steer cut short.
    steered_usage: Option<Usage>,
    /// Ledger growth of the segments a steer cut short (`steeredLedgerUsage`).
    steered_ledger: Option<Ledger>,
    had_subagents: bool,
    /// A continuation turn the provider asked for (`isClaudeProviderContinuationTurn`).
    continuation: bool,
    /// The prompt written for this turn (`promptUuid`); none for a continuation.
    prompt_uuid: Option<String>,
    /// The CLI echoed the prompt: its frames are this turn's (`promptEcho: "confirmed"`).
    echo_confirmed: bool,
    gated_before_echo: u32,
    /// Root frames that came before the echo (`heldRootFrames`).
    held_root: Vec<Inbound>,
}

impl Turn {
    fn context_tokens(&self, reported: &HashMap<String, u64>) -> Option<u64> {
        self.context
            .catalog_window
            .or_else(|| reported.get(&self.context.api_model_id).copied())
    }

    fn set_compact_threshold(&self, usage: &mut Value, max_tokens: Option<u64>) {
        if let Some(window) = self
            .auto_compact_window
            .filter(|window| max_tokens.is_none_or(|max| *window < max))
        {
            usage["autoCompactThreshold"] = json!(window - 33_000);
        }
    }

    fn parent_ctx(&self) -> ParentCtx {
        ParentCtx {
            thread_id: self.thread_id.clone(),
            run_id: self.run_id.clone(),
            provider_thread_id: self.provider_thread_id.clone(),
            provider_turn_id: self.provider_turn_id.clone(),
            root_node_id: self.root_node_id.clone(),
            instance_id: self.instance_id.clone(),
            root_model: self.root_model.clone(),
            app_thread: self.app_thread.clone(),
        }
    }
}

enum PendingKind {
    Approval {
        tool_name: String,
        input: Value,
        tool_use_id: String,
        suggestions: Option<Value>,
    },
    Question {
        tool_use_id: String,
        input: Value,
    },
    Elicitation(Value),
    ResumeDialog {
        question: String,
    },
}

struct Pending {
    cli_request_id: String,
    kind: PendingKind,
    request: Value,
    node: Value,
    item: Value,
    thread_id: String,
}

impl<E: Env> Mapper<E> {
    pub fn new(env: E, provider_session_id: &str) -> Self {
        Self {
            env,
            provider_session_id: provider_session_id.to_string(),
            turn: None,
            pending: HashMap::new(),
            subagents: Subagents::default(),
            process_generation: 0,
            last_ctx: None,
            wake: VecDeque::new(),
            continuation_requested: false,
            latest_todo: None,
            task_list: None,
            context_windows: HashMap::new(),
            policy_asks: None,
            plan_without_approvals: false,
            ledger: Some(Vec::new()),
            result_growth: None,
            roster: roster::Roster::default(),
            last_provider_thread: None,
            wakes: wakes::Wakes::default(),
            echo_mode: EchoMode::Unknown,
            scheduled: wakes::Scheduled::default(),
            closing: false,
            catalog: Vec::new(),
            auto_compact_window: None,
        }
    }

    /// The turn's resolved catalog models (`modelCatalog`): subagent models resolve their
    /// aliases through it. Empty means the bundled catalog.
    pub fn set_catalog(&mut self, models: Vec<Value>) {
        self.catalog = models;
    }

    /// `resolveClaudeModelSlug` over the turn's catalog (`canonicalClaudeSubagentModel`).
    fn resolve_model(&self, value: &str) -> String {
        if self.catalog.is_empty() {
            crate::catalog::resolve_slug(value)
        } else {
            crate::catalog::resolve_slug_in(&self.catalog, value)
        }
    }

    /// The session began to close: the turns it ends from now on end by the close.
    pub fn begin_close(&mut self) {
        self.closing = true;
    }

    /// A new CLI process: its `modelUsage` starts from nothing (`modelLedger: new Map()`).
    pub fn new_process(&mut self, generation: u64) {
        self.new_process_with_ledger(generation, Some(Vec::new()));
    }

    /// A new CLI process with an explicit initial model ledger anchor (`Some(empty)` for a
    /// fresh session, `Some(saved)` for a resumed session with a known anchor, or `None` for
    /// a resumed session without a saved anchor).
    pub(crate) fn new_process_with_ledger(
        &mut self,
        generation: u64,
        initial_ledger: Option<ModelLedger>,
    ) {
        self.process_generation = generation;
        self.ledger = initial_ledger;
        self.echo_mode = EchoMode::Unknown;
        // Replacing the process cancels Claude's wakeup.
        self.scheduled.clear();
        // The SDK sends no first roster: a new process starts with none.
        self.roster.clear();
    }

    /// Older Claude Code releases (< 2.1.280) restart `modelUsage` at zero on resume.
    pub(crate) fn reset_ledger_for_legacy_resume(&mut self) {
        self.ledger = Some(Vec::new());
    }

    /// The current process's model ledger anchor, for persistence across idle releases.
    pub(crate) fn ledger(&self) -> Option<ModelLedger> {
        self.ledger.clone()
    }

    /// `requiresClaudeApproval` from the query policy. Unset, the live permission mode decides
    /// (only `auto` lets a forwarded request through).
    pub fn set_policy_asks(&mut self, asks: bool) {
        self.policy_asks = Some(asks);
    }

    /// Plan mode with approvals disabled (`interactionMode: plan`, `approvalPolicy: never`).
    pub fn set_plan_without_approvals(&mut self, value: bool) {
        self.plan_without_approvals = value;
    }

    /// Subagents still running, or Claude output waiting for a continuation turn.
    pub fn has_pending_background_work(&self) -> bool {
        // A wakeup can be up to an hour out, past the idle timeout, and dies with the process.
        self.subagents.any_running()
            || self.continuation_requested
            || !self.roster.is_empty()
            || self.scheduled.due.is_some()
    }

    /// Sizes of every collection that outlives a turn, for the memory checks.
    #[cfg(test)]
    pub fn held_sizes(&self) -> [usize; 8] {
        [
            self.wakes.len() + self.scheduled.len(),
            self.pending.len(),
            self.subagents.len(),
            self.wake.len(),
            self.turn.as_ref().map_or(0, |t| t.plan_ids.len()),
            self.context_windows.len(),
            self.task_list.as_ref().map_or(0, Vec::len),
            self.roster.sizes(),
        ]
    }

    pub fn env(&mut self) -> &mut E {
        &mut self.env
    }

    pub fn turn_active(&self) -> bool {
        self.turn.is_some()
    }

    pub fn active_turn_id(&self) -> Option<&str> {
        self.turn.as_ref().map(|t| t.provider_turn_id.as_str())
    }

    pub fn has_dirty_streams(&self) -> bool {
        self.turn
            .as_ref()
            .is_some_and(|t| t.streams.values().any(|s| s.dirty && !s.done))
    }

    /// Marks the running turn so its `result` reports `interrupted`.
    pub fn mark_interrupted(&mut self) {
        if let Some(turn) = &mut self.turn {
            turn.interrupt_requested = true;
        }
    }

    /// A steer was written into the running turn: `steer.updated` pending until Claude
    /// takes it.
    pub fn steer_sent(&mut self, prompt_uuid: &str, message_id: &str) -> Vec<Out> {
        let Some(turn) = &mut self.turn else {
            return Vec::new();
        };
        if turn.pending_steers.len() >= STEER_CAP {
            return Vec::new();
        }
        turn.pending_steers
            .push((prompt_uuid.to_string(), message_id.to_string()));
        turn.steered = true;
        vec![steer_event(turn, message_id, SteerStatus::Pending)]
    }

    /// A steer could not be written: it is dropped from the turn.
    pub fn steer_failed(&mut self, prompt_uuid: &str) -> Vec<Out> {
        let Some(turn) = &mut self.turn else {
            return Vec::new();
        };
        let Some(index) = turn
            .pending_steers
            .iter()
            .position(|(u, _)| u == prompt_uuid)
        else {
            return Vec::new();
        };
        turn.pending_steers.remove(index);
        Vec::new()
    }

    /// Stop with no turn running: the process and its background work are gone
    /// (`clearWakeStateForNativeThread`, `resetBackgroundTaskStateForNativeThreadProcess`).
    /// Running subagents end as cancelled; a thread that showed background work is sent idle
    /// with none.
    pub fn stop_background_work(&mut self) -> Vec<Out> {
        let mut out = Vec::new();
        self.end_running_subagents("cancelled", &mut out);
        let shown = self
            .last_provider_thread
            .as_ref()
            .and_then(|t| t["pendingBackgroundTasks"].as_array())
            .is_some_and(|tasks| !tasks.is_empty());
        let had = self.roster.clear() || shown;
        self.roster.forget_wakes();
        self.scheduled.clear();
        self.wakes.clear();
        self.wake.clear();
        self.continuation_requested = false;
        if had {
            self.emit_roster(&mut out);
        }
        out
    }

    /// The uuid of the prompt written for the running turn: frames before its echo may
    /// belong to a wake Claude runs first.
    pub fn set_prompt_uuid(&mut self, uuid: &str) {
        if let Some(turn) = &mut self.turn
            && !turn.continuation
        {
            turn.prompt_uuid = Some(uuid.to_string());
        }
    }

    pub fn set_permission_mode(&mut self, mode: &str) {
        if let Some(turn) = &mut self.turn {
            turn.permission_mode = mode.to_string();
        }
    }

    /// Opens a turn after its user message was written to the CLI.
    pub fn begin_turn(&mut self, input: &TurnInput, permission_mode: &str) -> Vec<Out> {
        self.wakes.start_user_turn();
        self.open_turn(input, permission_mode)
    }

    fn open_turn(&mut self, input: &TurnInput, permission_mode: &str) -> Vec<Out> {
        let now = self.env.now();
        // A user turn retires output held for a continuation that never started.
        self.wake.clear();
        self.continuation_requested = false;
        self.subagents.prune_settled();
        self.roster.release_notifications();
        let selection = conn_contract::to_json(&input.model_selection);
        let native_turn_id = format!("turn:{}", input.attempt_id.as_str());
        let mut provider_thread = conn_contract::to_json(&input.provider_thread);
        let provider_thread_id = str_of(&provider_thread, "id");
        let turn = Turn {
            thread_id: input.thread_id.as_str().into(),
            run_id: input.run_id.as_str().into(),
            run_ordinal: input.run_ordinal,
            turn_ordinal: input.provider_turn_ordinal,
            attempt_id: input.attempt_id.as_str().into(),
            root_node_id: input.root_node_id.as_str().into(),
            provider_thread: provider_thread.clone(),
            native_title: None,
            held_result: None,
            goal_checked: false,
            provider_thread_id,
            provider_turn_id: ids::provider_turn_id(DRIVER, &native_turn_id),
            native_turn_id,
            started_at: now.clone(),
            permission_mode: permission_mode.into(),
            ordinals: HashMap::new(),
            plan_ids: HashMap::new(),
            last_reply: None,
            last_thinking: None,
            message_id: None,
            next_block: HashMap::new(),
            snapshot_block: HashMap::new(),
            stream_blocks: HashMap::new(),
            streams: HashMap::new(),
            stream_order: Vec::new(),
            emitted: HashSet::new(),
            tools: HashMap::new(),
            tailing: Vec::new(),
            tool_order: Vec::new(),
            usage: None,
            model: None,
            models: Vec::new(),
            cursor: None,
            interrupt_requested: false,
            auth_failed: false,
            app_thread: conn_contract::to_json(&input.app_thread),
            instance_id: selection["instanceId"]
                .as_str()
                .unwrap_or(DRIVER)
                .to_string(),
            context: crate::catalog::model_context(&self.catalog, &selection),
            auto_compact_window: self.auto_compact_window,
            root_model: selection["model"].as_str().unwrap_or("").to_string(),
            pending_steers: Vec::new(),
            steered: false,
            retry: None,
            compaction: None,
            limits: LimitState::default(),
            steered_usage: None,
            steered_ledger: Some(Ledger::default()),
            had_subagents: false,
            continuation: false,
            prompt_uuid: None,
            echo_confirmed: false,
            gated_before_echo: 0,
            held_root: Vec::new(),
        };
        let mut out = Vec::new();
        emit(
            &mut out,
            |v| ProviderEvent::ProviderTurnUpdated {
                thread_id: None,
                provider_turn: v,
            },
            provider_turn(&turn, "running", None, false),
        );
        provider_thread["status"] = json!("active");
        provider_thread["providerSessionId"] = json!(self.provider_session_id);
        provider_thread["updatedAt"] = json!(now);
        self.last_provider_thread = Some(provider_thread.clone());
        emit(
            &mut out,
            |v| ProviderEvent::ProviderThreadUpdated { provider_thread: v },
            provider_thread,
        );
        self.last_ctx = Some(turn.parent_ctx());
        self.turn = Some(turn);
        out
    }

    /// Opens a continuation turn and replays the output held for it.
    pub fn begin_continuation(&mut self, input: &TurnInput, permission_mode: &str) -> Vec<Out> {
        let held: Vec<Inbound> = self.wake.drain(..).collect();
        self.continuation_requested = false;
        self.wakes.detail = None;
        // The continuation takes in the notifications it was asked for.
        self.roster.clear_tombstones();
        let mut out = self.open_turn(input, permission_mode);
        if let Some(turn) = &mut self.turn {
            turn.continuation = true;
        }
        for frame in held {
            out.extend(self.handle(frame));
        }
        out
    }

    pub fn handle(&mut self, mut message: Inbound) -> Vec<Out> {
        let mut out = Vec::new();
        if let Inbound::Result(result) = &mut message {
            self.measure_ledger(result);
        }
        self.track_scheduled_wakeup(&message);
        // Before routing: an idle Monitor reports its task before its call replays.
        self.roster.track_monitor_calls(&message);
        if self.turn.is_none() && (is_wake_frame(&message) || self.restarts_running_task(&message))
        {
            self.hold_wake(message, &mut out);
            return out;
        }
        if let Some(turn) = &mut self.turn {
            let pending = turn.pending_steers.len();
            accept_echoed_steers(turn, &message, &mut out);
            if turn.pending_steers.len() < pending
                && let Some(result) = turn.held_result.take()
            {
                if let Some(usage) = result.usage {
                    turn.steered_usage = Some(
                        turn.steered_usage
                            .take()
                            .map_or_else(|| usage.clone(), |sum| sum.plus(&usage)),
                    );
                }
                turn.steered_ledger = Ledger::add(
                    turn.steered_ledger,
                    result
                        .ledger_growth
                        .map(|(input, output)| Ledger { input, output }),
                );
            }
            if let Inbound::CommandLifecycle {
                command_uuid,
                state,
            } = &message
                && matches!(state.as_str(), "cancelled" | "discarded" | "refused")
            {
                turn.pending_steers.retain(|(uuid, _)| uuid != command_uuid);
                if turn.pending_steers.is_empty()
                    && let Some(held) = turn.held_result.take()
                {
                    self.on_result(held, &mut out);
                    return out;
                }
            }
        }
        let Some(message) = self.echo_gate(message, &mut out) else {
            return out;
        };
        match message {
            // Subagent text arrives as whole assistant frames; its stream is not shown.
            Inbound::StreamEvent(msg) if msg.parent_tool_use_id.is_some() => {}
            Inbound::StreamEvent(msg) => self.on_stream(msg.event, &mut out),
            Inbound::Assistant(msg) => match msg.parent_tool_use_id.clone() {
                Some(parent) => self.on_child_frame(Inbound::Assistant(msg), &parent, &mut out),
                None => self.on_assistant(msg, &mut out),
            },
            Inbound::User(msg) => match msg.parent_tool_use_id.clone() {
                Some(parent) if !msg.is_replay => {
                    self.on_child_frame(Inbound::User(msg), &parent, &mut out)
                }
                _ => self.on_user(msg, &mut out),
            },
            Inbound::System(msg) => self.on_system(msg, &mut out),
            Inbound::Result(msg) => self.on_result(msg, &mut out),
            Inbound::CommandLifecycle { .. } => {}
            Inbound::RateLimit(info) => self.on_rate_limit(&info, &mut out),
            Inbound::ControlRequest {
                request_id,
                request,
            } => self.on_control_request(request_id, request, &mut out),
            Inbound::ControlCancel { request_id } => self.on_cancel(&request_id, &mut out),
            // Answers to our own requests are routed by the session before the mapper.
            Inbound::ControlResponse { .. } | Inbound::Ignored(_) => {}
            Inbound::Other { kind, .. } => out.push(Out::Skipped(kind)),
        }
        out
    }

    /// Emits streaming updates for text and thinking that changed since the last flush.
    pub fn flush(&mut self) -> Vec<Out> {
        let mut out = Vec::new();
        let Some(turn) = &mut self.turn else {
            return out;
        };
        let now = self.env.now();
        for item_id in turn.stream_order.clone() {
            let Some(stream) = turn.streams.get_mut(&item_id) else {
                continue;
            };
            if !stream.dirty || stream.done || stream.text.is_empty() {
                continue;
            }
            stream.dirty = false;
            let (kind, text, started) =
                (stream.kind, stream.text.clone(), stream.started_at.clone());
            match kind {
                StreamKind::Text => {
                    turn.emitted.insert(item_id.clone());
                    assistant_artifacts(turn, &item_id, &text, "running", &started, &now, &mut out)
                }
                StreamKind::Thinking => {
                    reasoning_item(turn, &item_id, &text, false, &started, &now, &mut out)
                }
            }
        }
        out
    }

    fn on_stream(&mut self, event: StreamEvent, out: &mut Vec<Out>) {
        let now = self.env.now();
        let now_ms = self.env.now_ms();
        let Some(turn) = &mut self.turn else {
            return;
        };
        match event {
            StreamEvent::MessageStart { message } => {
                complete_retry(turn, &now, out);
                turn.message_id = Some(message.id.clone());
                turn.stream_blocks.clear();
                if let Some(usage) = message.usage {
                    turn.usage = Some((message.id, usage, now_ms));
                    let max = turn.context_tokens(&self.context_windows);
                    emit_usage(turn, max, &now, out);
                } else {
                    turn.usage = None;
                }
            }
            StreamEvent::MessageDelta { usage: Some(delta) } => {
                if let Some((_, usage, _)) = &mut turn.usage {
                    usage.input_tokens = delta.input_tokens.unwrap_or(usage.input_tokens);
                    usage.cache_creation_input_tokens = delta
                        .cache_creation_input_tokens
                        .or(usage.cache_creation_input_tokens);
                    usage.cache_read_input_tokens = delta
                        .cache_read_input_tokens
                        .or(usage.cache_read_input_tokens);
                    usage.output_tokens = delta.output_tokens.unwrap_or(usage.output_tokens);
                    if delta.iterations.is_some() {
                        usage.iterations = delta.iterations;
                    }
                    let max = turn.context_tokens(&self.context_windows);
                    emit_usage(turn, max, &now, out);
                }
            }
            StreamEvent::ContentBlockStart {
                index,
                content_block,
            } => {
                let Some(message_id) = turn.message_id.clone() else {
                    return;
                };
                let (kind, initial) = match content_block {
                    Block::Text { text } => (StreamKind::Text, text),
                    Block::Thinking { thinking } => (StreamKind::Thinking, thinking),
                    _ => return,
                };
                let thinking = kind == StreamKind::Thinking;
                if !thinking {
                    turn.last_reply = None;
                }
                let counter = turn
                    .next_block
                    .entry((message_id.clone(), thinking))
                    .or_insert(0);
                let item_id = format!(
                    "{message_id}:{}:{counter}",
                    if thinking { "thinking" } else { "text" }
                );
                *counter += 1;
                ordinal(turn, &item_id);
                turn.stream_blocks.insert(index, item_id.clone());
                turn.stream_order.push(item_id.clone());
                turn.streams.insert(
                    item_id,
                    StreamItem {
                        kind,
                        started_at: now,
                        dirty: !initial.is_empty(),
                        text: initial,
                        done: false,
                    },
                );
            }
            StreamEvent::ContentBlockDelta { index, delta } => {
                let piece = match delta {
                    Delta::TextDelta { text } => text,
                    Delta::ThinkingDelta { thinking } => thinking,
                    Delta::Other => return,
                };
                if let Some(stream) = turn
                    .stream_blocks
                    .get(&index)
                    .and_then(|id| turn.streams.get_mut(id))
                {
                    stream.text.push_str(&piece);
                    stream.dirty |= !piece.is_empty();
                }
            }
            StreamEvent::ContentBlockStop { index } => {
                if let Some(item_id) = turn.stream_blocks.remove(&index) {
                    complete_stream(turn, &item_id, None, "completed", &now, out);
                }
            }
            StreamEvent::MessageDelta { usage: None }
            | StreamEvent::MessageStop
            | StreamEvent::Other => {}
        }
    }

    fn on_assistant(&mut self, msg: AssistantMsg, out: &mut Vec<Out>) {
        let now = self.env.now();
        let now_ms = self.env.now_ms();
        let Some(turn) = &mut self.turn else {
            out.push(Out::Skipped("assistant (no active turn)".into()));
            return;
        };
        let message_id = msg.message.id.clone();
        complete_retry(turn, &now, out);
        turn.last_reply = None;
        let mut agent_launches = Vec::new();
        let mut todos = Vec::new();
        let model = msg.message.model.as_deref().unwrap_or("");
        for block in &msg.message.content {
            if !matches!(block, Block::Thinking { .. }) {
                // Claude 5.1+ writes a pre-tool progress line as a second thinking block.
                if let Some(update) = turn.last_thinking.take()
                    && matches!(block, Block::ToolUse { .. })
                    && !update.text.trim().is_empty()
                    && update.message_id == message_id
                    && update.follows_thinking
                    && writes_updates_as_thinking(model)
                    && turn.emitted.insert(update.item_id.clone())
                {
                    assistant_artifacts(
                        turn,
                        &update.item_id,
                        &update.text,
                        "completed",
                        &now,
                        &now,
                        out,
                    );
                }
            }
            match block {
                Block::Text { text } => {
                    let item_id = next_snapshot_item(turn, &message_id, false);
                    if let Some(stream_started) =
                        turn.streams.get(&item_id).map(|s| s.started_at.clone())
                    {
                        let final_text = (!text.is_empty()).then_some(text.as_str());
                        complete_stream(turn, &item_id, final_text, "completed", &now, out);
                        let reply_text = turn
                            .streams
                            .get(&item_id)
                            .map(|s| s.text.clone())
                            .unwrap_or_else(|| text.clone());
                        if !reply_text.trim().is_empty() {
                            turn.last_reply = Some(LastReply {
                                item_id,
                                text: reply_text,
                                started_at: stream_started,
                            });
                        }
                    } else if !text.is_empty() && turn.emitted.insert(item_id.clone()) {
                        assistant_artifacts(turn, &item_id, text, "completed", &now, &now, out);
                        turn.last_reply = Some(LastReply {
                            item_id,
                            text: text.clone(),
                            started_at: now.clone(),
                        });
                    }
                }
                Block::Thinking { thinking } => {
                    let item_id = next_snapshot_item(turn, &message_id, true);
                    let text = if turn.streams.contains_key(&item_id) {
                        let final_text = (!thinking.is_empty()).then_some(thinking.as_str());
                        complete_stream(turn, &item_id, final_text, "completed", &now, out);
                        turn.streams[&item_id].text.clone()
                    } else {
                        if !thinking.trim().is_empty() {
                            reasoning_item(turn, &item_id, thinking, true, &now, &now, out);
                        }
                        thinking.clone()
                    };
                    // Default display sends the first block empty; it still precedes an update.
                    let follows_thinking = turn
                        .last_thinking
                        .as_ref()
                        .is_some_and(|previous| previous.message_id == message_id);
                    turn.last_thinking = Some(LastThinking {
                        message_id: message_id.clone(),
                        item_id,
                        text,
                        follows_thinking,
                    });
                }
                Block::ToolUse { id, name, input } if name == "Agent" => {
                    agent_launches.push((id.clone(), input.clone()));
                }
                Block::ToolUse { id, name, input } => {
                    if name == "TodoWrite" {
                        todos.push((id.clone(), notices::todo_steps(input)));
                    }
                    start_tool(turn, id, name, input, msg.tool_use_meta.as_ref(), &now, out);
                }
                Block::ToolResult { .. } | Block::Other => {}
            }
        }
        if !model.is_empty() && model != "<synthetic>" {
            turn.model = Some(model.to_string());
            if !turn.models.iter().any(|m| m == model) {
                turn.models.push(model.to_string());
            }
        }
        turn.cursor = Some(msg.uuid.clone());
        if msg.error.as_deref() == Some("authentication_failed") {
            turn.auth_failed = true;
        }
        turn.limits.assistant = blocked_assistant_limit(&msg);
        if let Some(usage) = msg.message.usage.filter(|_| model != "<synthetic>") {
            let same = turn
                .usage
                .as_ref()
                .is_some_and(|(id, _, _)| *id == message_id);
            if !same {
                turn.usage = Some((message_id, usage, now_ms));
                let max = turn.context_tokens(&self.context_windows);
                emit_usage(turn, max, &now, out);
            }
        }
        for (id, input) in agent_launches {
            self.remember_agent_launch(&id, &input, None);
        }
        for (id, steps) in todos {
            self.emit_todo_list(&id, steps, out);
        }
    }

    fn on_user(&mut self, msg: UserMsg, out: &mut Vec<Out>) {
        let now = self.env.now();
        if msg.is_replay || self.turn.is_none() {
            return;
        }
        if let Some(feedback) = stop_hook_feedback(&msg)
            && let Some(turn) = self.turn.as_mut()
        {
            let current = &turn.provider_thread["goal"];
            let is_goal_feedback = current.is_object()
                && feedback.starts_with(&format!(
                    "[{}]: ",
                    current["objective"].as_str().unwrap_or("")
                ));
            if !is_goal_feedback {
                // Claude ended its native turn on this reply; the run continues only for the hook.
                if let Some(answer) = turn.last_reply.clone() {
                    assistant_artifacts_with_phase(
                        turn,
                        &answer.item_id,
                        &answer.text,
                        "completed",
                        &answer.started_at,
                        &now,
                        Some("final_answer"),
                        out,
                    );
                }
                let native_item_id = msg.uuid.clone().unwrap_or_else(|| {
                    format!(
                        "stop-hook:{}:{}",
                        turn.provider_turn_id,
                        turn.ordinals.len()
                    )
                });
                let mut item = notice_base(turn, &native_item_id, &now, "completed");
                if msg.uuid.is_none() {
                    item["nativeItemRef"]["strength"] = json!("weak");
                }
                item["type"] = json!("notification");
                item["title"] = json!("Stop hook asked Claude to continue");
                item["source"] = json!({"kind": "system"});
                item["outcome"] = json!("updated");
                item["summary"] = json!("Stop hook asked Claude to continue");
                item["detail"] = json!(feedback.trim());
                out.push(turn_item(item));
            }
        }
        let UserContent::Blocks(blocks) = &msg.message.content else {
            return;
        };
        let results: Vec<(String, Value, bool)> = blocks
            .iter()
            .filter_map(|b| match b {
                Block::ToolResult {
                    tool_use_id,
                    content,
                    is_error,
                } => Some((tool_use_id.clone(), content.clone(), *is_error)),
                _ => None,
            })
            .collect();
        if msg.parent_tool_use_id.is_none() && !results.is_empty() {
            self.roster.release_notifications();
        }
        let single = results.len() == 1;
        let mut task_updates = Vec::new();
        for (tool_use_id, content, is_error) in results {
            let structured = if single {
                msg.tool_use_result.as_ref()
            } else {
                None
            };
            if self.settle_agent_result(&tool_use_id, &content, is_error, structured, out) {
                continue;
            }
            let Some(turn) = self.turn.as_mut() else {
                return;
            };
            let Some(call) = turn.tools.remove(&tool_use_id) else {
                continue;
            };
            turn.tool_order.retain(|id| *id != tool_use_id);
            stop_tail(turn, &tool_use_id, out);
            let kind = msg
                .tool_result_meta
                .iter()
                .flatten()
                .find(|m| m.id == tool_use_id)
                .and_then(|m| m.non_execution_kind.clone());
            let status = match kind.as_deref() {
                Some("cancelled") => "cancelled",
                Some("interrupted") => "interrupted",
                _ if is_error => "failed",
                _ => "completed",
            };
            if kind.is_none()
                && !is_error
                && matches!(call.name.as_str(), "TaskCreate" | "TaskUpdate" | "TaskList")
            {
                let result = structured.cloned().unwrap_or_else(|| match &content {
                    Value::Array(parts) => json!(
                        parts
                            .iter()
                            .filter_map(|p| p.get("text").and_then(Value::as_str))
                            .collect::<Vec<_>>()
                            .join("\n")
                    ),
                    other => other.clone(),
                });
                task_updates.push((call.name.clone(), call.input.clone(), result));
            }
            let output = tool_output(&call.name, structured, &content);
            tool_artifacts(
                &turn.scope(),
                &tool_use_id,
                &call,
                status,
                output,
                kind.as_deref(),
                &now,
                out,
            );
        }
        for (tool, input, result) in task_updates {
            self.apply_task_tool(&tool, &input, &result, out);
        }
    }

    fn on_system(&mut self, msg: SystemMsg, out: &mut Vec<Out>) {
        match msg.subtype.as_str() {
            "task_started" => {
                if msg.task_type.as_deref() != Some("local_bash")
                    && let Some(task_id) = &msg.task_id
                {
                    if msg.spawn_depth.is_some_and(|d| d > 1.0) {
                        self.wakes.mark_nested(task_id);
                    } else if msg.is_backgrounded == Some(true) {
                        self.wakes.mark_backgrounded(task_id);
                    }
                }
                self.on_task_started(&msg, out);
                self.apply_roster(&msg, out);
                return;
            }
            "task_progress" => return self.on_task_progress(&msg, out),
            "task_notification" => {
                // Read the roster and the subagent before the notification settles them.
                let wakes_root = match &self.turn {
                    None => self.record_wake_notification(&msg),
                    Some(turn) => {
                        if !turn.continuation {
                            self.record_turn_notification(&msg);
                        }
                        false
                    }
                };
                if let Some(task_id) = &msg.task_id {
                    self.wakes.unmark_backgrounded(task_id);
                    if self.turn.is_none() {
                        // Its outcome supersedes a held restart: replaying it would reopen the task.
                        self.wake.retain(|held| !is_task_started(held, task_id));
                    }
                }
                self.on_task_notification(&msg, out);
                self.apply_roster(&msg, out);
                if wakes_root {
                    self.request_continuation(out);
                }
                return;
            }
            "background_tasks_changed" => {
                self.apply_roster(&msg, out);
                return;
            }
            _ => {}
        }
        let now = self.env.now();
        let Some(turn) = &mut self.turn else {
            return;
        };
        match msg.subtype.as_str() {
            "session_title_changed" => {
                turn.native_title = msg
                    .title
                    .map(|s| s.trim().to_owned())
                    .filter(|s| !s.is_empty());
            }
            "init" => {
                if let Some(id) = msg.session_id.filter(|id| !id.is_empty())
                    && turn.provider_thread["nativeThreadRef"]["nativeId"] != id
                {
                    turn.provider_thread["nativeThreadRef"] =
                        json!({"driver": DRIVER,"nativeId":id,"strength":"strong"});
                    turn.provider_thread["nativeConversationHeadRef"] = Value::Null;
                    turn.provider_thread["updatedAt"] = json!(now);
                    self.last_provider_thread = Some(turn.provider_thread.clone());
                    emit(
                        out,
                        |provider_thread| ProviderEvent::ProviderThreadUpdated { provider_thread },
                        turn.provider_thread.clone(),
                    );
                }
                if let Some(mode) = msg.permission_mode {
                    turn.permission_mode = mode;
                }
            }
            "status" if msg.status.as_ref().and_then(Value::as_str) == Some("compacting") => {
                if turn
                    .compaction
                    .as_ref()
                    .is_some_and(|c| c["status"] == "running")
                {
                    return;
                }
                let id = msg.uuid.unwrap_or_default();
                let mut item = notice_base(turn, &id, &now, "running");
                item["type"] = json!("compaction");
                item["driver"] = json!(DRIVER);
                item["title"] = json!("Compacting context");
                item["completedAt"] = Value::Null;
                turn.compaction = Some(item.clone());
                out.push(turn_item(item));
            }
            "status"
                if msg.compact_result.is_some()
                    || (msg.status.as_ref().is_none_or(Value::is_null)
                        && msg.permission_mode.is_none()) =>
            {
                let Some(mut item) = turn.compaction.take() else {
                    return;
                };
                let (status, title) = match msg.compact_result.as_deref() {
                    Some("success") => ("completed", "Context compacted"),
                    Some("failed") if !turn.interrupt_requested => {
                        ("failed", "Context compaction failed")
                    }
                    _ => ("interrupted", "Context compaction stopped"),
                };
                item["status"] = json!(status);
                item["title"] = json!(title);
                if status == "failed"
                    && let Some(error) = &msg.compact_error
                {
                    item["summary"] = json!(error);
                }
                item["completedAt"] = json!(now);
                item["updatedAt"] = json!(now);
                if status == "completed" {
                    turn.compaction = Some(item.clone());
                }
                out.push(turn_item(item));
            }
            "compact_boundary" => {
                let id = msg.uuid.unwrap_or_default();
                let meta = msg.compact_metadata.unwrap_or(Value::Null);
                // T3 takes the turn's compaction row whatever its status.
                let mut item = match turn.compaction.take() {
                    Some(existing) => existing,
                    None => {
                        let mut item = notice_base(turn, &id, &now, "completed");
                        item["type"] = json!("compaction");
                        item["driver"] = json!(DRIVER);
                        item
                    }
                };
                item["status"] = json!("completed");
                item["title"] = json!("Context compacted");
                if item["completedAt"].is_null() {
                    item["completedAt"] = json!(now);
                }
                item["updatedAt"] = json!(now);
                if let Some(pre) = meta.get("pre_tokens").filter(|v| v.is_number()) {
                    item["beforeTokenCount"] = pre.clone();
                }
                if let Some(post) = meta.get("post_tokens").and_then(Value::as_f64)
                    && post > 0.0
                {
                    let after = post.round() as u64;
                    item["afterTokenCount"] = json!(after);
                    let mut provider_turn = provider_turn(turn, "running", None, false);
                    let max_tokens = turn.context_tokens(&self.context_windows);
                    provider_turn["tokenUsage"] = json!({
                        "usedTokens": after,
                        "maxTokens": max_tokens,
                        "updatedAt": now,
                    });
                    turn.set_compact_threshold(&mut provider_turn["tokenUsage"], max_tokens);
                    emit(
                        out,
                        |v| ProviderEvent::ProviderTurnUpdated {
                            thread_id: Some(turn.thread_id.as_str().into()),
                            provider_turn: v,
                        },
                        provider_turn,
                    );
                }
                turn.usage = None;
                out.push(turn_item(item));
            }
            "informational" | "model_refusal_fallback" if msg.level.as_deref() != Some("info") => {
                let text = msg
                    .content
                    .as_ref()
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string();
                if text.starts_with("Stop says: ") || text.is_empty() {
                    return;
                }
                let id = msg.uuid.unwrap_or_default();
                let mut item = notice_base(turn, &id, &now, "completed");
                item["type"] = json!("system_notice");
                item["title"] = json!(text);
                item["message"] = json!(text);
                out.push(turn_item(item));
            }
            "api_retry" => {
                let retry = json!({
                    "attempt": msg.attempt.map_or(1, |a| (a.trunc() as i64).max(1)),
                    "maxAttempts": msg.max_retries.map_or(1, |a| (a.trunc() as i64).max(1)),
                    "retryDelayMs": msg.retry_delay_ms.map_or(0, |a| (a.trunc() as i64).max(0)),
                });
                let native = format!("terminal-failure:{}", turn.provider_turn_id);
                let ordinal = match &turn.retry {
                    Some(previous) => previous.ordinal,
                    None => ordinal(turn, &native),
                };
                let state = RetryState {
                    retry,
                    failure: notices::api_retry_failure(&msg),
                    started_at: turn
                        .retry
                        .as_ref()
                        .map_or(now.clone(), |r| r.started_at.clone()),
                    ordinal,
                };
                out.push(turn_item(notices::retry_item(
                    turn, &state, "running", &now,
                )));
                turn.retry = Some(state);
            }
            _ => {}
        }
    }

    /// Growth of the process ledger, measured once per result in arrival order, before a
    /// result waits for a wake or an echo (`resultLedgerUsage` in the query reader).
    fn measure_ledger(&mut self, msg: &mut ResultMsg) {
        if msg.ledger_measured {
            return;
        }
        msg.ledger_measured = true;
        let ledger = model_ledger(msg.model_usage.as_ref());
        let growth = ledger_delta(self.ledger.as_deref(), ledger.as_deref());
        // A ledger that went backwards cannot anchor the next turn's growth.
        self.ledger = if growth.is_none() && self.ledger.is_some() {
            None
        } else {
            ledger
        };
        msg.ledger_growth = growth.map(|g| (g.input, g.output));
    }

    fn on_result(&mut self, mut msg: ResultMsg, out: &mut Vec<Out>) {
        self.measure_ledger(&mut msg);
        let growth = msg
            .ledger_growth
            .map(|(input, output)| Ledger { input, output });
        self.result_growth = growth;
        // A result that reports a context window not seen before refreshes the usage row.
        let mut new_window = false;
        if let Some(Value::Object(models)) = &msg.model_usage {
            for (model, usage) in models {
                if let Some(window) = usage
                    .get("contextWindow")
                    .and_then(Value::as_f64)
                    .map(|n| n.round() as u64)
                    && window > 0
                {
                    new_window |=
                        self.context_windows.insert(model.clone(), window) != Some(window);
                }
            }
        }
        let now = self.env.now();
        let Some(turn) = &mut self.turn else {
            out.push(Out::Skipped("result (no active turn)".into()));
            return;
        };
        if new_window && turn.usage.is_some() {
            let max = turn.context_tokens(&self.context_windows);
            emit_usage(turn, max, &now, out);
        }
        let steer_abort = matches!(
            msg.terminal_reason.as_deref(),
            Some("aborted_streaming" | "aborted_tools")
        );
        if turn.steered && !turn.interrupt_requested && steer_abort {
            turn.last_reply = None;
            if let Some(usage) = &msg.usage {
                turn.steered_usage = Some(match turn.steered_usage.take() {
                    Some(sum) => sum.plus(usage),
                    None => usage.clone(),
                });
            }
            turn.steered_ledger = Ledger::add(turn.steered_ledger, growth);
            // A steer cut this segment short; the turn goes on with the steer.
            for item_id in turn.stream_order.clone() {
                complete_stream(turn, &item_id, None, "interrupted", &now, out);
            }
            return;
        }
        if msg.subtype == "success"
            && !msg.is_error
            && msg.local_command.as_ref().is_some_and(|v| v == "rename")
            && let Some(title) = turn.native_title.take()
        {
            turn.provider_thread["nativeMetadata"]["title"] = json!(title);
            if turn.app_thread["title"] != title {
                turn.app_thread["title"] = json!(title);
                emit(
                    out,
                    |app_thread| ProviderEvent::AppThreadCreated {
                        app_thread,
                        create_only: None,
                    },
                    turn.app_thread.clone(),
                );
            }
        }
        let auth_hint = turn.auth_failed.then_some(AUTH_FAILED_TEXT);
        let usage_limited = auth_hint.is_none()
            && (!turn.limits.rejected.is_empty() || turn.limits.assistant.is_some())
            && (msg.subtype != "success" || matches!(msg.api_error_status, None | Some(429)))
            && matches!(
                msg.terminal_reason.as_deref(),
                None | Some("api_error" | "blocking_limit")
            );
        let hint = if msg.api_error_status == Some(403) {
            msg.result.clone()
        } else {
            auth_hint.map(str::to_string).or_else(|| {
                usage_limited.then(|| {
                    "Claude usage limit reached. Send the message again once the limit resets."
                        .to_string()
                })
            })
        };
        let (status, failure) = if turn.interrupt_requested {
            (TurnStatus::Interrupted, None)
        } else {
            let status = notices::result_status(&msg, hint.as_deref());
            let failure = (status == TurnStatus::Failed).then(|| {
                let mut failure = notices::result_failure(&msg, hint.as_deref(), usage_limited)
                    .unwrap_or_else(|| notices::failure("provider_error", "", None, None));
                if failure["class"] == "usage_limit" {
                    failure["resetAt"] = usage_reset_at(&turn.limits);
                    if failure["resetAt"].is_null()
                        && msg.api_error_status == Some(429)
                        && let Some(seconds) =
                            msg.result.as_deref().and_then(router_cooldown_seconds)
                        && let Some(at) = conn_support::time::millis_from_iso(&now)
                            .and_then(|t| t.checked_add(seconds.checked_mul(1000)?))
                    {
                        failure["resetAt"] = json!(conn_support::time::iso_from_millis(at));
                    }
                }
                failure
            });
            (status, failure)
        };
        if status == TurnStatus::Completed
            && !turn.pending_steers.is_empty()
            && msg
                .user_message_uuids
                .as_ref()
                .is_some_and(|ids| !ids.is_empty())
        {
            turn.held_result = Some(msg);
            return;
        }
        self.finalize(status, failure, Some(&msg), out);
    }

    /// The CLI exited. Ends a running turn as failed (or interrupted when we stopped it).
    /// A turn opened before its query could not start (the SDK host, the options, the MCP
    /// servers): it fails with the start error. Nothing else of the session changes.
    /// The engine abandoned the start (a Stop before Claude took the turn): the turn opened
    /// for it ends `interrupted`, as a stopped turn does.
    pub fn abandon_start(&mut self) -> Vec<Out> {
        let mut out = Vec::new();
        if let Some(turn) = &mut self.turn {
            turn.interrupt_requested = true;
            self.finalize(TurnStatus::Interrupted, None, None, &mut out);
        }
        out
    }

    pub fn fail_start(&mut self, detail: &str) -> Vec<Out> {
        let mut out = Vec::new();
        if self.turn.is_some() {
            let failure = json!({
                "class": "provider_error",
                "message": detail,
                "code": "claude_start_failed",
                "retryable": true,
            });
            self.finalize(TurnStatus::Failed, Some(failure), None, &mut out);
        }
        out
    }

    pub(super) fn active_goal(&self) -> bool {
        self.turn
            .as_ref()
            .is_some_and(|turn| turn.provider_thread["goal"]["status"] == "active")
    }

    pub(super) fn observe_goal(&mut self, frame: &Value) -> Vec<Out> {
        let Some(turn) = &mut self.turn else {
            return vec![];
        };
        if !frame["parent_tool_use_id"].is_null() {
            return vec![];
        }
        let current = &turn.provider_thread["goal"];
        if frame["type"] == "assistant" && frame["message"]["model"] != "<synthetic>" {
            turn.goal_checked |= current["status"] == "active";
            return vec![];
        }
        let content = &frame["message"]["content"];
        let text = || {
            content.as_str().map(str::to_owned).unwrap_or_else(|| {
                content
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter(|p| p["type"] == "text")
                    .filter_map(|p| p["text"].as_str())
                    .collect()
            })
        };
        let next = match frame["type"].as_str() {
            Some("system")
                if frame["subtype"] == "informational"
                    && frame["content"].as_str().is_some_and(|s| {
                        s.starts_with("Goal cleared after an unrecoverable error (")
                    }) =>
            {
                Value::Null
            }
            Some("assistant") => {
                let text = text();
                let text = text.trim();
                if let Some(objective) = text
                    .strip_prefix("Goal set: ")
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    json!({"status":"active","objective":objective,"checks":0})
                } else if text.starts_with("Goal cleared: ") || text.starts_with("No goal set") {
                    Value::Null
                } else if let Some((objective, count)) = text
                    .strip_prefix("Goal active: ")
                    .and_then(|s| s.rsplit_once(" ("))
                {
                    let count = count.split_once(')').and_then(|(count, _)| {
                        if count == "not yet evaluated" {
                            Some(0)
                        } else {
                            count
                                .strip_suffix(" turns")
                                .or_else(|| count.strip_suffix(" turn"))
                                .and_then(|s| s.parse::<u64>().ok())
                        }
                    });
                    let Some(count) = count else { return vec![] };
                    let mut goal = if current["objective"] == objective {
                        current.clone()
                    } else {
                        json!({"objective":objective})
                    };
                    goal["status"] = json!("active");
                    goal["checks"] = json!(count);
                    goal
                } else {
                    return vec![];
                }
            }
            Some("user") if frame["isSynthetic"] == true && current.is_object() => {
                let text = text();
                let prefix = format!(
                    "Stop hook feedback:\n[{}]: ",
                    current["objective"].as_str().unwrap_or("")
                );
                let Some(check) = text.strip_prefix(&prefix) else {
                    return vec![];
                };
                let mut goal = current.clone();
                goal["lastCheck"] = json!(check.trim());
                goal["status"] = json!("active");
                goal["checks"] = json!(current["checks"].as_u64().unwrap_or(0).saturating_add(1));
                goal
            }
            _ => return vec![],
        };
        if *current == next {
            return vec![];
        }
        turn.provider_thread["goal"] = next;
        turn.provider_thread["updatedAt"] = json!(self.env.now());
        self.last_provider_thread = Some(turn.provider_thread.clone());
        let mut out = vec![];
        emit(
            &mut out,
            |provider_thread| ProviderEvent::ProviderThreadUpdated { provider_thread },
            turn.provider_thread.clone(),
        );
        out
    }

    pub(super) fn mcp_sign_in_notices(&mut self, names: &[&str]) -> Vec<Out> {
        let Some(turn) = &mut self.turn else {
            return vec![];
        };
        let now = self.env.now();
        names
            .iter()
            .map(|name| {
                let mut item = notice_base(turn, &format!("mcp-sign-in:{name}"), &now, "completed");
                item["type"] = json!("system_notice");
                item["title"] = json!(format!("MCP server {name} needs a sign-in"));
                item["message"] = json!(format!(
                    "The {name} MCP server needs a sign-in before Claude can use it."
                ));
                item["mcpSignIn"] = json!({"server":name});
                turn_item(item)
            })
            .collect()
    }

    pub(super) fn is_turn_prompt(&self, uuid: &Value) -> bool {
        uuid.as_str().is_some_and(|uuid| {
            self.turn
                .as_ref()
                .and_then(|turn| turn.prompt_uuid.as_deref())
                == Some(uuid)
        })
    }

    pub(super) fn retry_active(&self) -> bool {
        self.turn.as_ref().is_some_and(|turn| turn.retry.is_some())
    }

    pub(super) fn expire_request(&mut self) -> Vec<Out> {
        let mut out = Vec::new();
        let Some(turn) = &self.turn else { return out };
        let mut failure = turn.retry.as_ref().map(|r| r.failure.clone()).unwrap_or_else(|| json!({
            "class":"transport_error", "code":"claude_request_unanswered",
            "message":"Claude sent nothing for 10 minutes. The API or its gateway is not responding."
        }));
        failure["retryable"] = json!(false);
        self.finalize(TurnStatus::Failed, Some(failure), None, &mut out);
        out
    }

    pub fn on_exit(&mut self, expected: bool, detail: &str) -> Vec<Out> {
        let mut out = Vec::new();
        self.cancel_all_pending(&mut out);
        let stopped = expected || self.turn.as_ref().is_some_and(|t| t.interrupt_requested);
        out.extend(self.end_process_subagents(self.process_generation, stopped));
        self.wake.clear();
        self.continuation_requested = false;
        self.wakes.clear();
        // An exited process loses its wakeup.
        self.scheduled.clear();
        let Some(turn) = &self.turn else {
            return out;
        };
        if !turn.interrupt_requested
            && let Some(turn) = self.turn.as_mut()
        {
            // The process can no longer read these prompts. Leave the app messages pending.
            turn.pending_steers.clear();
        }
        if expected || self.turn.as_ref().is_some_and(|t| t.interrupt_requested) {
            self.finalize(TurnStatus::Interrupted, None, None, &mut out);
        } else {
            let failure = json!({
                "class": "transport_error",
                "message": detail,
                "code": "claude_process_exited",
                "retryable": true,
            });
            self.finalize(TurnStatus::Failed, Some(failure), None, &mut out);
        }
        out
    }

    fn finalize(
        &mut self,
        status: TurnStatus,
        failure: Option<Value>,
        result: Option<&ResultMsg>,
        out: &mut Vec<Out>,
    ) {
        // Requests the CLI never resolved end with their turn.
        self.cancel_all_pending(out);
        let now = self.env.now();
        let Some(mut turn) = self.turn.take() else {
            return;
        };
        let completed = status == TurnStatus::Completed;
        let status_text = turn_status_text(status);
        for item_id in turn.stream_order.clone() {
            let item_status = if completed {
                "completed"
            } else {
                "interrupted"
            };
            complete_stream(&mut turn, &item_id, None, item_status, &now, out);
        }
        let tool_status = if completed { "failed" } else { status_text };
        for id in std::mem::take(&mut turn.tailing) {
            out.push(Out::StopTail { tool_use_id: id });
        }
        for id in std::mem::take(&mut turn.tool_order) {
            if let Some(call) = turn.tools.remove(&id) {
                tool_artifacts(
                    &turn.scope(),
                    &id,
                    &call,
                    tool_status,
                    None,
                    None,
                    &now,
                    out,
                );
            }
        }
        for (_, message_id) in std::mem::take(&mut turn.pending_steers) {
            let steer = if completed {
                SteerStatus::Completed
            } else {
                SteerStatus::Cancelled
            };
            out.push(steer_event(&turn, &message_id, steer));
        }
        let mut retry = None;
        if let Some(state) = turn.retry.take() {
            if status == TurnStatus::Failed {
                retry = from_json(state.retry).ok();
            } else {
                out.push(turn_item(notices::retry_item(
                    &turn,
                    &state,
                    status_text,
                    &now,
                )));
            }
        }
        if let Some(compaction) = turn.compaction.take()
            && compaction["status"] == "running"
        {
            let mut item = compaction;
            item["status"] = json!("interrupted");
            item["title"] = json!("Context compaction stopped");
            item["completedAt"] = json!(now);
            item["updatedAt"] = json!(now);
            out.push(turn_item(item));
        }
        if !completed {
            let node_status = if status == TurnStatus::Failed {
                "failed"
            } else {
                "cancelled"
            };
            self.end_run_workflows(&turn.run_id, node_status, out);
        }
        let mut provider_turn = provider_turn(&turn, status_text, Some(&now), true);
        // A steer's cut-off segment counts towards the turn.
        let usage = match (
            turn.steered_usage.take(),
            result.and_then(|r| r.usage.clone()),
        ) {
            (Some(steered), Some(last)) => Some(steered.plus(&last)),
            (steered, last) => last.or(steered),
        };
        let ledger =
            result.and_then(|_| Ledger::add(turn.steered_ledger, self.result_growth.take()));
        provider_turn["turnTokenUsage"] = turn_token_usage(
            &turn.models,
            result,
            usage.as_ref(),
            completed,
            turn.had_subagents || self.subagents.any_running(),
            ledger,
        );
        emit(
            out,
            |v| ProviderEvent::ProviderTurnUpdated {
                thread_id: None,
                provider_turn: v,
            },
            provider_turn,
        );
        let mut thread = turn.provider_thread.clone();
        if completed
            && turn.goal_checked
            && thread["goal"]["status"] == "active"
            && !self.has_pending_background_work()
            && result.is_some_and(|r| {
                r.terminal_reason
                    .as_deref()
                    .is_none_or(|s| s == "completed")
            })
        {
            thread["goal"]["status"] = json!("complete");
        }
        thread["providerSessionId"] = json!(self.provider_session_id);
        if thread.get("firstRunOrdinal").is_none_or(Value::is_null) {
            thread["firstRunOrdinal"] = json!(turn.run_ordinal);
        }
        thread["lastRunOrdinal"] = json!(turn.run_ordinal);
        // A stopped or failed turn takes its background work with it.
        if !completed {
            self.roster.clear();
            self.roster.forget_wakes();
            // A Stop cancels Claude's wakeup; a failed turn on a live process leaves it.
            if status != TurnStatus::Failed {
                self.scheduled.clear();
            }
        }
        thread["pendingBackgroundTasks"] = self.roster.published(
            self.last_provider_thread.as_ref(),
            self.scheduled.due.is_some(),
        );
        // A turn that wrote to the transcript moved past a rollback's pinned head.
        if completed || turn.cursor.is_some() {
            thread["nativeConversationHeadRef"] = Value::Null;
        }
        thread["status"] = json!(if completed { "active" } else { "idle" });
        thread["updatedAt"] = json!(now);
        self.last_provider_thread = Some(thread.clone());
        emit(
            out,
            |v| ProviderEvent::ProviderThreadUpdated { provider_thread: v },
            thread,
        );
        out.push(event(ProviderEvent::TurnTerminal(TurnTerminal {
            provider_thread_id: turn.provider_thread_id.as_str().into(),
            provider_turn_id: turn.provider_turn_id.as_str().into(),
            run_ordinal: turn.run_ordinal,
            status,
            failure: failure.and_then(|f| from_json(f).ok()),
            retry,
            thread_disposition: ThreadDisposition::Reusable,
            child_turns_continue: false,
            cause: if self.closing {
                conn_provider::TerminalCause::SessionClosed
            } else {
                conn_provider::TerminalCause::Provider
            },
            reason: None,
        })));
    }

    // ---- Requests from the CLI ----

    fn on_control_request(&mut self, cli_id: String, request: ControlRequest, out: &mut Vec<Out>) {
        match request {
            ControlRequest::CanUseTool(req) => self.on_can_use_tool(cli_id, *req, out),
            // T3 registers no hooks without device tools; answer like an empty hook.
            ControlRequest::HookCallback { .. } => {
                out.push(Out::Write(control_success(&cli_id, json!({}))))
            }
            ControlRequest::Elicitation(req) => self.on_elicitation(cli_id, req, out),
            ControlRequest::UserDialog(req) => self.on_user_dialog(cli_id, req, out),
            ControlRequest::Other { subtype } => {
                out.push(Out::Write(control_error(
                    &cli_id,
                    &format!("Unsupported control request subtype: {subtype}"),
                )));
                out.push(Out::Skipped(format!("control_request/{subtype}")));
            }
        }
    }

    fn on_can_use_tool(&mut self, cli_id: String, req: CanUseTool, out: &mut Vec<Out>) {
        let now = self.env.now();
        let tool_use_id = req.tool_use_id.clone();
        let Some(turn) = &mut self.turn else {
            let deny = json!({
                "behavior": "deny",
                "message": "Claude V2 adapter has no active turn for this tool request.",
                "toolUseID": tool_use_id,
            });
            out.push(Out::Write(control_success(&cli_id, deny)));
            return;
        };
        if req.tool_name != "Agent"
            && req.tool_name != "AskUserQuestion"
            && !self.subagents.owns_tool(&tool_use_id)
        {
            start_tool(
                turn,
                &tool_use_id,
                &req.tool_name,
                &req.input,
                None,
                &now,
                out,
            );
        }
        if req.tool_name == "AskUserQuestion" {
            let questions = user_input_questions(&req.input);
            let thread_id = turn.thread_id.clone();
            let root = turn.root_node_id.clone();
            let artifacts = self.request_artifacts(
                &tool_use_id,
                &tool_use_id,
                "user_input",
                Some(root),
                RequestBody::Questions(questions),
                &now,
            );
            self.open_request(
                cli_id,
                PendingKind::Question {
                    tool_use_id,
                    input: req.input,
                },
                artifacts,
                thread_id,
                out,
            );
            return;
        }
        if req.tool_name == "ExitPlanMode" {
            if let Some(plan) = req
                .input
                .get("plan")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|p| !p.is_empty())
            {
                let plan = plan.to_string();
                self.proposed_plan(&tool_use_id, &plan, &now, out);
            }
            let deny = json!({
                "behavior": "deny",
                "message": "The client captured your proposed plan. Stop here and wait for the user's feedback or implementation request in a later turn.",
                "toolUseID": tool_use_id,
            });
            out.push(Out::Write(control_success(&cli_id, deny)));
            return;
        }
        if req.tool_name == "Bash"
            && turn.permission_mode == "bypassPermissions"
            && req.matched_ask_rule.is_none()
            && let Some(reason) = req.decision_reason.as_deref().filter(|r| removal_denial(r))
        {
            out.push(Out::Write(control_success(&cli_id, json!({"behavior":"deny","toolUseID":tool_use_id,
                "message":format!("Claude Code denied this removal. The command did not run. Warning: {reason}")}))));
            return;
        }
        if self.plan_without_approvals {
            let deny = json!({
                "behavior": "deny",
                "message": "This tool requires approval in Plan mode, but approvals are disabled for this thread.",
                "toolUseID": tool_use_id,
            });
            out.push(Out::Write(control_success(&cli_id, deny)));
            return;
        }
        let asks = self
            .policy_asks
            .unwrap_or_else(|| launch::asks_user_mode(&turn.permission_mode));
        if !asks && req.matched_ask_rule.is_none() {
            let allow =
                json!({"behavior": "allow", "updatedInput": req.input, "toolUseID": tool_use_id});
            out.push(Out::Write(control_success(&cli_id, allow)));
            return;
        }
        let command = req
            .input
            .get("command")
            .and_then(Value::as_str)
            .filter(|c| !c.trim().is_empty());
        let prompt = command
            .map(str::to_string)
            .or(req.title.clone())
            .or(req.description.clone())
            .or(req.decision_reason.clone())
            .unwrap_or_else(|| req.tool_name.clone());
        let kind = classify_tool(&req.tool_name).1;
        let thread_id = turn.thread_id.clone();
        let artifacts = self.request_artifacts(
            &tool_use_id,
            &tool_use_id,
            kind,
            None,
            RequestBody::Approval {
                prompt,
                options: None,
                app_name: None,
            },
            &now,
        );
        self.open_request(
            cli_id,
            PendingKind::Approval {
                tool_name: req.tool_name,
                input: req.input,
                tool_use_id,
                suggestions: req.permission_suggestions,
            },
            artifacts,
            thread_id,
            out,
        );
    }

    fn on_elicitation(&mut self, cli_id: String, req: Elicitation, out: &mut Vec<Out>) {
        let now = self.env.now();
        let Some(acceptance) = self
            .turn
            .as_ref()
            .and_then(|_| elicitation_acceptance(&req))
        else {
            out.push(Out::Write(control_success(
                &cli_id,
                json!({"action": "cancel"}),
            )));
            return;
        };
        let native_id = format!("mcp-elicitation:{cli_id}");
        let Some(thread_id) = self.turn.as_ref().map(|t| t.thread_id.clone()) else {
            return;
        };
        let options = json!([
            {"decision": "cancel", "label": "Cancel"},
            {"decision": "decline", "label": "Decline"},
            {"decision": "acceptForSession", "label": "Always allow this session"},
            {"decision": "accept", "label": "Approve"},
        ]);
        let app_name = req
            .display_name
            .clone()
            .or(req.title.clone())
            .unwrap_or(req.mcp_server_name.clone());
        let artifacts = self.request_artifacts(
            &native_id,
            &native_id,
            "mcp-elicitation",
            None,
            RequestBody::Approval {
                prompt: req.message,
                options: Some(options),
                app_name: Some(app_name),
            },
            &now,
        );
        self.open_request(
            cli_id,
            PendingKind::Elicitation(acceptance),
            artifacts,
            thread_id,
            out,
        );
    }

    fn on_user_dialog(&mut self, cli_id: String, req: UserDialog, out: &mut Vec<Out>) {
        let now = self.env.now();
        let Some(turn) = &self.turn else {
            out.push(Out::Write(control_success(
                &cli_id,
                json!({"behavior": "cancelled"}),
            )));
            return;
        };
        if req.dialog_kind != "resume_return" {
            out.push(Out::Write(control_success(
                &cli_id,
                json!({"behavior": "cancelled"}),
            )));
            return;
        }
        let minutes = req
            .payload
            .get("sessionAgeMinutes")
            .and_then(Value::as_f64)
            .unwrap_or(0.0)
            .max(0.0) as u64;
        let tokens = req
            .payload
            .get("estimatedTokens")
            .and_then(Value::as_f64)
            .unwrap_or(0.0)
            .max(0.0) as u64;
        // `formatClaudeResumeCompactionQuestion` lives in TS; this is a plain-language stand-in.
        let question = format!(
            "This session has been idle for {minutes} minutes and holds about {tokens} tokens. Compact it before resuming?"
        );
        let questions = json!([{
            "id": question,
            "header": "Resume session",
            "question": question,
            "options": [
                {"label": RESUME_COMPACT_ANSWER, "description": "Resume with a summary and use fewer tokens."},
                {"label": "Keep full history", "description": "Resume without changing the conversation."},
                {"label": RESUME_NEVER_ANSWER, "description": "Keep full history and skip future resume prompts."},
            ],
            "multiSelect": false,
        }]);
        let native_id = req.tool_use_id.unwrap_or(cli_id.clone());
        let root = turn.root_node_id.clone();
        let thread_id = turn.thread_id.clone();
        let artifacts = self.request_artifacts(
            &native_id,
            &native_id,
            "user_input",
            Some(root),
            RequestBody::Questions(questions),
            &now,
        );
        self.open_request(
            cli_id,
            PendingKind::ResumeDialog { question },
            artifacts,
            thread_id,
            out,
        );
    }

    fn on_cancel(&mut self, cli_id: &str, out: &mut Vec<Out>) {
        let Some(request_id) = self
            .pending
            .iter()
            .find(|(_, p)| p.cli_request_id == cli_id)
            .map(|(id, _)| id.clone())
        else {
            return;
        };
        let Some(pending) = self.pending.remove(&request_id) else {
            return;
        };
        self.emit_cancelled(&pending, out);
        // The SDK still answers a withdrawn request, as if the user cancelled it.
        out.push(Out::Write(control_success(
            cli_id,
            cancel_answer(&pending.kind),
        )));
    }

    fn cancel_all_pending(&mut self, out: &mut Vec<Out>) {
        let mut pending: Vec<_> = self.pending.drain().collect();
        pending.sort_by(|a, b| a.0.cmp(&b.0));
        for (_, p) in pending {
            self.emit_cancelled(&p, out);
        }
    }

    fn emit_cancelled(&mut self, pending: &Pending, out: &mut Vec<Out>) {
        let now = self.env.now();
        let mut request = pending.request.clone();
        request["status"] = json!("cancelled");
        request["resolvedAt"] = json!(now);
        emit(
            out,
            |v| ProviderEvent::RuntimeRequestUpdated {
                thread_id: Some(pending.thread_id.as_str().into()),
                runtime_request: v,
            },
            request,
        );
        let mut node = pending.node.clone();
        node["status"] = json!("cancelled");
        node["completedAt"] = json!(now);
        emit(out, |v| ProviderEvent::NodeUpdated { node: v }, node);
        let mut item = pending.item.clone();
        item["status"] = json!("cancelled");
        item["completedAt"] = json!(now);
        item["updatedAt"] = json!(now);
        out.push(turn_item(item));
    }

    /// Answers a runtime request the user resolved. Returns the CLI reply.
    pub fn respond(
        &mut self,
        response: &RuntimeRequestResponse,
    ) -> Result<Vec<Out>, ProviderError> {
        let request_id = response.request_id.as_str().to_string();
        let Some(pending) = self.pending.remove(&request_id) else {
            return Err(ProviderError::Protocol {
                detail: format!("No pending Claude runtime request {request_id}."),
            });
        };
        let decision = response
            .decision
            .as_ref()
            .map(conn_contract::to_json)
            .and_then(|v| v.as_str().map(str::to_string));
        let answers = response
            .answers
            .as_ref()
            .map(conn_contract::to_json)
            .unwrap_or_else(|| json!({}));
        let reply = match &pending.kind {
            PendingKind::Approval {
                tool_name,
                input,
                tool_use_id,
                suggestions,
            } => {
                let Some(decision) = decision else {
                    self.pending.insert(request_id.clone(), pending);
                    return Err(ProviderError::Protocol {
                        detail: format!(
                            "Claude request {request_id} requires an approval decision."
                        ),
                    });
                };
                permission_result(
                    tool_name,
                    &decision,
                    input,
                    tool_use_id,
                    suggestions.as_ref(),
                    response.feedback.as_deref(),
                )
            }
            PendingKind::Question { tool_use_id, input } => json!({
                "behavior": "allow",
                "updatedInput": {
                    "questions": input.get("questions").cloned().unwrap_or(Value::Null),
                    "answers": sdk_answers(&answers),
                },
                "toolUseID": tool_use_id,
            }),
            PendingKind::Elicitation(acceptance) => match decision.as_deref() {
                Some("accept" | "acceptForSession" | "acceptAlways") => acceptance.clone(),
                Some("cancel") => json!({"action": "cancel"}),
                _ => json!({"action": "decline"}),
            },
            PendingKind::ResumeDialog { question } => {
                let picked = sdk_answers(&answers)
                    .get(question)
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let result = match picked.as_str() {
                    RESUME_COMPACT_ANSWER => "compact",
                    RESUME_NEVER_ANSWER => "never",
                    _ => "continue",
                };
                json!({"behavior": "completed", "result": result})
            }
        };
        Ok(vec![Out::Write(control_success(
            &pending.cli_request_id,
            reply,
        ))])
    }

    fn open_request(
        &mut self,
        cli_request_id: String,
        kind: PendingKind,
        artifacts: Option<(Value, Value, Value)>,
        thread_id: String,
        out: &mut Vec<Out>,
    ) {
        let Some((node, request, item)) = artifacts else {
            out.push(Out::Write(control_error(
                &cli_request_id,
                "Claude asked with no turn running.",
            )));
            return;
        };
        emit(
            out,
            |v| ProviderEvent::NodeUpdated { node: v },
            node.clone(),
        );
        emit(
            out,
            |v| ProviderEvent::RuntimeRequestUpdated {
                thread_id: None,
                runtime_request: v,
            },
            request.clone(),
        );
        out.push(turn_item(item.clone()));
        let id = str_of(&request, "id");
        self.pending.insert(
            id,
            Pending {
                cli_request_id,
                kind,
                request,
                node,
                item,
                thread_id,
            },
        );
    }

    fn request_artifacts(
        &mut self,
        native_item_id: &str,
        native_request_id: &str,
        request_kind: &str,
        parent_node_id: Option<String>,
        body: RequestBody,
        now: &str,
    ) -> Option<(Value, Value, Value)> {
        let uuid = self.env.uuid();
        let turn = self.turn.as_mut()?;
        let request_id =
            ids::runtime_request_id(DRIVER, &turn.provider_turn_id, native_request_id, &uuid);
        let node_id = ids::approval_node(&request_id);
        let item_ordinal = ordinal(
            turn,
            &format!("{native_item_id}:approval:{native_request_id}"),
        );
        let native_ref =
            json!({"driver": DRIVER, "nativeId": native_request_id, "strength": "strong"});
        let questions = matches!(body, RequestBody::Questions(_));
        let node = json!({
            "id": node_id,
            "threadId": turn.thread_id,
            "runId": turn.run_id,
            "parentNodeId": parent_node_id.unwrap_or_else(|| ids::node_from_item(DRIVER, native_item_id)),
            "rootNodeId": turn.root_node_id,
            "kind": if questions { "user_input_request" } else { "approval_request" },
            "status": "waiting",
            "countsForRun": false,
            "providerThreadId": turn.provider_thread_id,
            "providerTurnId": turn.provider_turn_id,
            "nativeItemRef": native_ref,
            "runtimeRequestId": request_id,
            "checkpointScopeId": null,
            "startedAt": now,
            "completedAt": null,
        });
        let mut capability = json!({"type": "live", "providerSessionId": self.provider_session_id});
        if !questions && request_kind != "mcp-elicitation" {
            capability["supportsFeedback"] = json!(true);
        }
        let request = json!({
            "id": request_id,
            "nodeId": node_id,
            "providerTurnId": turn.provider_turn_id,
            "nativeRequestRef": native_ref,
            "kind": request_kind,
            "status": "pending",
            "responseCapability": capability,
            "createdAt": now,
            "resolvedAt": null,
        });
        let mut item = json!({
            "id": ids::approval_turn_item(&request_id),
            "threadId": turn.thread_id,
            "runId": turn.run_id,
            "nodeId": node_id,
            "providerThreadId": turn.provider_thread_id,
            "providerTurnId": turn.provider_turn_id,
            "nativeItemRef": native_ref,
            "parentItemId": null,
            "ordinal": item_ordinal,
            "status": "waiting",
            "title": null,
            "startedAt": now,
            "completedAt": null,
            "updatedAt": now,
        });
        match body {
            RequestBody::Questions(questions) => {
                item["type"] = json!("user_input_request");
                item["requestId"] = json!(request_id);
                item["questions"] = questions;
            }
            RequestBody::Approval {
                prompt,
                options,
                app_name,
            } => {
                item["type"] = json!("approval_request");
                item["requestId"] = json!(request_id);
                item["requestKind"] = json!(request_kind);
                item["prompt"] = json!(prompt);
                if let Some(app_name) = app_name {
                    item["appName"] = json!(app_name);
                }
                if let Some(options) = options {
                    item["options"] = options;
                }
            }
        }
        Some((node, request, item))
    }

    fn proposed_plan(&mut self, tool_use_id: &str, markdown: &str, now: &str, out: &mut Vec<Out>) {
        let uuid = self.env.uuid();
        let Some(turn) = self.turn.as_mut() else {
            return;
        };
        let native = format!("proposed_plan:{tool_use_id}");
        let plan_id = turn
            .plan_ids
            .entry(native.clone())
            .or_insert_with(|| ids::plan_id(&turn.thread_id, Some(&turn.run_id), DRIVER, &uuid))
            .clone();
        let node_id = ids::node_from_item(DRIVER, &native);
        let native_ref = json!({"driver": DRIVER, "nativeId": tool_use_id, "strength": "strong"});
        let item_ordinal = ordinal(turn, &native);
        let node = json!({
            "id": node_id, "threadId": turn.thread_id, "runId": turn.run_id,
            "parentNodeId": turn.root_node_id, "rootNodeId": turn.root_node_id,
            "kind": "plan", "status": "completed", "countsForRun": false,
            "providerThreadId": turn.provider_thread_id, "providerTurnId": turn.provider_turn_id,
            "nativeItemRef": native_ref, "runtimeRequestId": null, "checkpointScopeId": null,
            "startedAt": now, "completedAt": now,
        });
        let plan = json!({
            "id": plan_id, "threadId": turn.thread_id, "runId": turn.run_id, "nodeId": node_id,
            "kind": "proposed_plan", "status": "active", "markdown": markdown,
        });
        let item = json!({
            "id": ids::turn_item_from_item(DRIVER, &native), "threadId": turn.thread_id,
            "runId": turn.run_id, "nodeId": node_id,
            "providerThreadId": turn.provider_thread_id, "providerTurnId": turn.provider_turn_id,
            "nativeItemRef": native_ref, "parentItemId": null, "ordinal": item_ordinal,
            "status": "completed", "title": null, "startedAt": now, "completedAt": now,
            "updatedAt": now, "type": "proposed_plan", "planId": plan_id, "markdown": markdown,
            "streaming": false,
        });
        emit(out, |v| ProviderEvent::NodeUpdated { node: v }, node);
        emit(out, |v| ProviderEvent::PlanUpdated { plan: v }, plan);
        out.push(turn_item(item));
    }
}

enum RequestBody {
    Questions(Value),
    Approval {
        prompt: String,
        options: Option<Value>,
        app_name: Option<String>,
    },
}

fn event(event: ProviderEvent) -> Out {
    Out::Event(event)
}

fn turn_item(item: Value) -> Out {
    match from_json(item) {
        Ok(turn_item) => event(ProviderEvent::TurnItemUpdated { turn_item }),
        Err(error) => Out::Skipped(format!("invalid turn item: {error}")),
    }
}

/// Builds an event from a JSON row. Rows carry CLI values, so a row the contract rejects is
/// skipped and logged rather than allowed to stop the server.
fn emit<T: serde::de::DeserializeOwned>(
    out: &mut Vec<Out>,
    make: impl FnOnce(T) -> ProviderEvent,
    value: Value,
) {
    match from_json(value) {
        Ok(typed) => out.push(event(make(typed))),
        Err(error) => out.push(Out::Skipped(format!("invalid event row: {error}"))),
    }
}

fn str_of(value: &Value, key: &str) -> String {
    value
        .get(key)
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string()
}

fn turn_status_text(status: TurnStatus) -> &'static str {
    match status {
        TurnStatus::Completed => "completed",
        TurnStatus::Interrupted => "interrupted",
        TurnStatus::Cancelled => "cancelled",
        TurnStatus::Failed => "failed",
    }
}

/// `resolveItemOrdinal`: turn ordinal × 100 + first-seen order.
fn ordinal(turn: &mut Turn, native_item_id: &str) -> u32 {
    let next = turn.turn_ordinal * 100 + turn.ordinals.len() as u32 + 1;
    *turn
        .ordinals
        .entry(native_item_id.to_string())
        .or_insert(next)
}

/// `claudeWritesUpdatesAsThinking`: Claude 5.1 and later.
fn writes_updates_as_thinking(model: &str) -> bool {
    let mut rest = model;
    while let Some(at) = rest.find("claude-") {
        rest = &rest[at + "claude-".len()..];
        let family = rest.bytes().take_while(u8::is_ascii_lowercase).count();
        if family == 0 || rest.as_bytes().get(family) != Some(&b'-') {
            continue;
        }
        let digits = |s: &str| s.bytes().take_while(u8::is_ascii_digit).count();
        let tail = &rest[family + 1..];
        let major_len = digits(tail);
        if major_len == 0 {
            continue;
        }
        let Ok(major) = tail[..major_len].parse::<u32>() else {
            return false;
        };
        let after = &tail[major_len..];
        let minor = after
            .strip_prefix('-')
            .map(|m| (digits(m), m))
            .filter(|(len, _)| (1..=2).contains(len))
            .and_then(|(len, m)| m[..len].parse::<u32>().ok())
            .unwrap_or(0);
        return major > 5 || (major == 5 && minor >= 1);
    }
    false
}

fn next_snapshot_item(turn: &mut Turn, message_id: &str, thinking: bool) -> String {
    let counter = turn
        .snapshot_block
        .entry((message_id.to_string(), thinking))
        .or_insert(0);
    let id = format!(
        "{message_id}:{}:{counter}",
        if thinking { "thinking" } else { "text" }
    );
    *counter += 1;
    id
}

fn provider_turn(turn: &Turn, status: &str, completed_at: Option<&str>, settled: bool) -> Value {
    let native_id = if settled {
        turn.cursor.clone().unwrap_or(turn.native_turn_id.clone())
    } else {
        turn.native_turn_id.clone()
    };
    let mut value = json!({
        "id": turn.provider_turn_id,
        "providerThreadId": turn.provider_thread_id,
        "nodeId": turn.root_node_id,
        "runAttemptId": turn.attempt_id,
        "nativeTurnRef": {"driver": DRIVER, "nativeId": native_id, "strength": "weak"},
        "ordinal": turn.turn_ordinal,
        "status": status,
        "startedAt": turn.started_at,
        "completedAt": completed_at,
    });
    if let Some(model) = &turn.model {
        value["model"] = json!(model);
    }
    value
}

/// `emitContextUsage` → `provider_turn.updated` with `tokenUsage`.
fn emit_usage(turn: &Turn, max_tokens: Option<u64>, now: &str, out: &mut Vec<Out>) {
    let Some((_, usage, requested_ms)) = &turn.usage else {
        return;
    };
    let sample = usage
        .iterations
        .iter()
        .flatten()
        .rev()
        .find(|i| i.kind == "message")
        .map_or(usage, |i| &i.usage);
    let input = sample.input_total();
    if input == 0 {
        return;
    }
    let mut token_usage = json!({
        "usedTokens": input.saturating_add(sample.output_tokens),
        "maxTokens": max_tokens,
        "inputTokens": input,
        "cachedInputTokens": sample.cache_read_input_tokens.unwrap_or(0),
        "outputTokens": sample.output_tokens,
        "reasoningOutputTokens": 0,
    });
    turn.set_compact_threshold(&mut token_usage, max_tokens);
    let ttl = usage.cache_creation.as_ref().and_then(|c| {
        if c.ephemeral_1h_input_tokens > 0 {
            Some(3_600_000)
        } else if c.ephemeral_5m_input_tokens > 0 {
            Some(300_000)
        } else {
            None
        }
    });
    if let Some(ttl) = ttl {
        token_usage["promptCacheTtlMs"] = json!(ttl);
        token_usage["promptCacheExpiresAt"] = json!(ids::iso_from_ms(requested_ms + ttl));
    }
    token_usage["updatedAt"] = json!(now);
    let mut provider_turn = provider_turn(turn, "running", None, false);
    provider_turn["nativeTurnRef"]["strength"] = json!("strong");
    provider_turn["tokenUsage"] = token_usage;
    emit(
        out,
        |v| ProviderEvent::ProviderTurnUpdated {
            thread_id: Some(turn.thread_id.as_str().into()),
            provider_turn: v,
        },
        provider_turn,
    );
}

fn complete_stream(
    turn: &mut Turn,
    item_id: &str,
    final_text: Option<&str>,
    status: &str,
    now: &str,
    out: &mut Vec<Out>,
) {
    let Some(stream) = turn.streams.get_mut(item_id) else {
        return;
    };
    if stream.done {
        return;
    }
    stream.done = true;
    if let Some(text) = final_text {
        stream.text = text.to_string();
    }
    let (kind, text, started) = (stream.kind, stream.text.clone(), stream.started_at.clone());
    if text.trim().is_empty() {
        return;
    }
    match kind {
        StreamKind::Text => {
            turn.emitted.insert(item_id.to_string());
            assistant_artifacts(turn, item_id, &text, status, &started, now, out);
        }
        StreamKind::Thinking => reasoning_item(turn, item_id, &text, true, &started, now, out),
    }
}

/// `claudeStopHookFeedback`: what a blocking Stop hook told Claude when it continued the root turn.
fn stop_hook_feedback(msg: &UserMsg) -> Option<String> {
    if msg.parent_tool_use_id.is_some() || !msg.is_synthetic {
        return None;
    }
    let text = match &msg.message.content {
        UserContent::Text(s) => s.clone(),
        UserContent::Blocks(blocks) => blocks
            .iter()
            .filter_map(|b| match b {
                Block::Text { text } => Some(text.as_str()),
                _ => None,
            })
            .collect::<String>(),
    };
    text.strip_prefix("Stop hook feedback:\n")
        .map(str::to_owned)
}

/// `publishAssistantArtifacts`: node, message, turn item.
fn assistant_artifacts(
    turn: &mut Turn,
    item_id: &str,
    text: &str,
    status: &str,
    started_at: &str,
    now: &str,
    out: &mut Vec<Out>,
) {
    assistant_artifacts_with_phase(turn, item_id, text, status, started_at, now, None, out);
}

#[expect(
    clippy::too_many_arguments,
    reason = "fields of one assistant artifact emission"
)]
fn assistant_artifacts_with_phase(
    turn: &mut Turn,
    item_id: &str,
    text: &str,
    status: &str,
    started_at: &str,
    now: &str,
    phase: Option<&str>,
    out: &mut Vec<Out>,
) {
    let item_ordinal = ordinal(turn, item_id);
    let running = status == "running";
    let completed_at = if running { Value::Null } else { json!(now) };
    let node_id = ids::node_from_item(DRIVER, item_id);
    let message_id = ids::message_from_item(DRIVER, item_id);
    let native_ref = json!({"driver": DRIVER, "nativeId": item_id, "strength": "strong"});
    emit(
        out,
        |v| ProviderEvent::NodeUpdated { node: v },
        json!({
            "id": node_id, "threadId": turn.thread_id, "runId": turn.run_id,
            "parentNodeId": turn.root_node_id, "rootNodeId": turn.root_node_id,
            "kind": "assistant_message", "status": status, "countsForRun": false,
            "providerThreadId": turn.provider_thread_id, "providerTurnId": turn.provider_turn_id,
            "nativeItemRef": native_ref, "runtimeRequestId": null, "checkpointScopeId": null,
            "startedAt": started_at, "completedAt": completed_at,
        }),
    );
    emit(
        out,
        |v| ProviderEvent::MessageUpdated { message: v },
        json!({
            "createdBy": "agent", "creationSource": "provider", "id": message_id,
            "threadId": turn.thread_id, "runId": turn.run_id, "nodeId": node_id,
            "role": "assistant", "text": text, "attachments": [], "streaming": running,
            "createdAt": started_at, "updatedAt": now,
        }),
    );
    let mut item = json!({
        "id": ids::turn_item_from_item(DRIVER, item_id), "threadId": turn.thread_id,
        "runId": turn.run_id, "nodeId": node_id,
        "providerThreadId": turn.provider_thread_id, "providerTurnId": turn.provider_turn_id,
        "nativeItemRef": native_ref, "parentItemId": null, "ordinal": item_ordinal,
        "status": status, "title": null, "startedAt": started_at, "completedAt": completed_at,
        "updatedAt": now, "type": "assistant_message", "messageId": message_id,
        "text": text, "streaming": running,
    });
    if let Some(phase) = phase {
        item["phase"] = json!(phase);
    }
    out.push(turn_item(item));
}

fn reasoning_item(
    turn: &mut Turn,
    item_id: &str,
    text: &str,
    completed: bool,
    started_at: &str,
    now: &str,
    out: &mut Vec<Out>,
) {
    let item_ordinal = ordinal(turn, item_id);
    out.push(turn_item(json!({
        "id": ids::turn_item_from_item(DRIVER, item_id), "threadId": turn.thread_id,
        "runId": turn.run_id, "nodeId": turn.root_node_id,
        "providerThreadId": turn.provider_thread_id, "providerTurnId": turn.provider_turn_id,
        "nativeItemRef": {"driver": DRIVER, "nativeId": item_id, "strength": "strong"},
        "parentItemId": null, "ordinal": item_ordinal, "type": "reasoning", "title": "Thinking",
        "text": text, "streaming": !completed,
        "status": if completed { "completed" } else { "running" },
        "startedAt": started_at, "completedAt": if completed { json!(now) } else { Value::Null },
        "updatedAt": now,
    })));
}

fn notice_base(turn: &mut Turn, native_id: &str, now: &str, status: &str) -> Value {
    let item_ordinal = ordinal(turn, native_id);
    json!({
        "id": ids::turn_item_from_item(DRIVER, native_id), "threadId": turn.thread_id,
        "runId": turn.run_id, "nodeId": turn.root_node_id,
        "providerThreadId": turn.provider_thread_id, "providerTurnId": turn.provider_turn_id,
        "nativeItemRef": {"driver": DRIVER, "nativeId": native_id, "strength": "strong"},
        "parentItemId": null, "ordinal": item_ordinal, "status": status,
        "startedAt": now, "completedAt": now, "updatedAt": now,
    })
}

/// `CLAUDE_KNOWN_TOOL_CLASSIFICATIONS`: turn item type and approval request kind.
pub fn classify_tool(name: &str) -> (&'static str, &'static str) {
    let normalized: String = name
        .to_lowercase()
        .chars()
        .filter(|c| !matches!(c, ' ' | '_' | '-'))
        .collect();
    match normalized.as_str() {
        "bash" => ("command_execution", "command"),
        "edit" | "multiedit" | "notebookedit" | "write" => ("file_change", "file-change"),
        "glob" | "grep" | "ls" | "read" => ("dynamic_tool", "file-read"),
        "webfetch" | "websearch" => ("web_search", "command"),
        _ => ("dynamic_tool", "command"),
    }
}

/// Stops the tail of a settled call, if it has one.
fn stop_tail(turn: &mut Turn, tool_use_id: &str, out: &mut Vec<Out>) {
    if let Some(index) = turn.tailing.iter().position(|id| id == tool_use_id) {
        turn.tailing.remove(index);
        out.push(Out::StopTail {
            tool_use_id: tool_use_id.to_string(),
        });
    }
}

/// At most this many tailed calls per turn; Claude runs one foreground command at a time.
const TAIL_CAP: usize = 8;

impl<E: Env> Mapper<E> {
    /// `task_started` of a foreground `local_bash` task for a command row of this turn: tail
    /// its output file (T3 checks `is_backgrounded !== true`).
    pub(super) fn tail_bash_task(&mut self, msg: &SystemMsg, out: &mut Vec<Out>) {
        let (Some(task_id), Some(tool_use_id), Some(session_id)) =
            (&msg.task_id, &msg.tool_use_id, &msg.session_id)
        else {
            return;
        };
        let Some(turn) = self.turn.as_mut() else {
            return;
        };
        let is_command = turn
            .tools
            .get(tool_use_id)
            .is_some_and(|call| classify_tool(&call.name).0 == "command_execution");
        if msg.is_backgrounded == Some(true)
            || !is_command
            || turn.tailing.contains(tool_use_id)
            || turn.tailing.len() >= TAIL_CAP
        {
            return;
        }
        turn.tailing.push(tool_use_id.clone());
        out.push(Out::TailOutput {
            tool_use_id: tool_use_id.clone(),
            thread_id: turn.thread_id.clone(),
            item_id: ids::turn_item_from_item(DRIVER, tool_use_id),
            session_id: session_id.clone(),
            task_id: task_id.clone(),
        });
    }
}

fn start_tool(
    turn: &mut Turn,
    id: &str,
    name: &str,
    input: &Value,
    tool_use_meta: Option<&Value>,
    now: &str,
    out: &mut Vec<Out>,
) {
    if turn.tools.contains_key(id) || name == "Agent" {
        return;
    }
    let call = ToolCall {
        name: name.to_string(),
        input: input.clone(),
        ordinal: ordinal(turn, id),
        started_at: now.to_string(),
        presentation: presentation::for_tool_use(name, id, tool_use_meta),
    };
    turn.tools.insert(id.to_string(), call.clone());
    turn.tool_order.push(id.to_string());
    tool_artifacts(&turn.scope(), id, &call, "running", None, None, now, out);
}

/// Where a row lands: the root turn, or a subagent's child thread (no run, no provider ids).
#[derive(Clone, Debug)]
pub(crate) struct Scope {
    pub thread_id: String,
    pub run_id: Value,
    pub parent_node_id: String,
    pub provider_thread_id: Value,
    pub provider_turn_id: Value,
}

impl Turn {
    fn scope(&self) -> Scope {
        Scope {
            thread_id: self.thread_id.clone(),
            run_id: json!(self.run_id),
            parent_node_id: self.root_node_id.clone(),
            provider_thread_id: json!(self.provider_thread_id),
            provider_turn_id: json!(self.provider_turn_id),
        }
    }
}

/// `buildToolCallArtifacts`: the tool's node and turn item.
#[expect(clippy::too_many_arguments, reason = "the fields of one contract row")]
pub(crate) fn tool_artifacts(
    scope: &Scope,
    id: &str,
    call: &ToolCall,
    status: &str,
    output: Option<Value>,
    non_execution_kind: Option<&str>,
    now: &str,
    out: &mut Vec<Out>,
) {
    let completed_at = if status == "running" {
        Value::Null
    } else {
        json!(now)
    };
    let node_id = ids::node_from_item(DRIVER, id);
    let native_ref = json!({"driver": DRIVER, "nativeId": id, "strength": "strong"});
    emit(
        out,
        |v| ProviderEvent::NodeUpdated { node: v },
        json!({
            "id": node_id, "threadId": scope.thread_id, "runId": scope.run_id,
            "parentNodeId": scope.parent_node_id, "rootNodeId": scope.parent_node_id,
            "kind": "tool_call", "status": status, "countsForRun": false,
            "providerThreadId": scope.provider_thread_id, "providerTurnId": scope.provider_turn_id,
            "nativeItemRef": native_ref, "runtimeRequestId": null, "checkpointScopeId": null,
            "startedAt": call.started_at, "completedAt": completed_at,
        }),
    );
    let mut item = Map::new();
    if let Some(kind) = non_execution_kind {
        item.insert("toolNonExecutionKind".into(), json!(kind));
    }
    let base = json!({
        "id": ids::turn_item_from_item(DRIVER, id), "threadId": scope.thread_id, "runId": scope.run_id,
        "nodeId": node_id, "providerThreadId": scope.provider_thread_id,
        "providerTurnId": scope.provider_turn_id, "nativeItemRef": native_ref,
        "parentItemId": null, "ordinal": call.ordinal, "status": status,
        "title": presentation::title(&call.name, &call.input, &call.presentation),
        "startedAt": call.started_at, "completedAt": completed_at, "updatedAt": now,
    });
    item.extend(base.as_object().cloned().unwrap_or_default());
    let text_output = output.as_ref().map(|o| match o {
        Value::String(s) => s.clone(),
        other => other.to_string(),
    });
    match classify_tool(&call.name).0 {
        "command_execution" => {
            item.insert("type".into(), json!("command_execution"));
            let command = call
                .input
                .get("command")
                .or(call.input.get("cmd"))
                .and_then(Value::as_str)
                .map(str::to_string)
                .unwrap_or_else(|| format!("{}: {}", call.name, call.input));
            item.insert("input".into(), json!(command));
            if let Some(text) = text_output.filter(|t| !t.is_empty()) {
                item.insert("output".into(), json!(text));
            }
        }
        "file_change" => {
            item.insert("type".into(), json!("file_change"));
            let file = ["file_path", "notebook_path", "path"]
                .iter()
                .find_map(|k| call.input.get(*k).and_then(Value::as_str))
                .map(str::to_string)
                .unwrap_or_else(|| format!("{} result", call.name));
            item.insert("fileName".into(), json!(file));
            if let Some(text) = text_output.filter(|t| !t.is_empty()) {
                item.insert("diffStr".into(), json!(text));
            }
        }
        "web_search" => {
            item.insert("type".into(), json!("web_search"));
            presentation::web_search_fields(&call.name, &call.input, output.as_ref(), &mut item);
        }
        _ => {
            item.insert("type".into(), json!("dynamic_tool"));
            if let Some(icon) = &call.presentation.icon {
                item.insert("toolIcon".into(), icon.clone());
            }
            if let Some(source) = &call.presentation.source {
                item.insert("toolSource".into(), source.clone());
            }
            item.insert("toolName".into(), json!(call.name));
            item.insert("input".into(), call.input.clone());
            if let Some(output) = output {
                item.insert("output".into(), output);
            }
        }
    }
    out.push(turn_item(Value::Object(item)));
}

/// The tool's output for its row: the structured `tool_use_result` when it says something,
/// else the text of the `tool_result` block (`claudeCommandOutputText` and friends).
fn tool_output(tool_name: &str, structured: Option<&Value>, content: &Value) -> Option<Value> {
    let content_text = match content {
        Value::String(s) => Some(s.clone()),
        Value::Array(parts) => Some(
            parts
                .iter()
                .filter_map(|p| p.get("text").and_then(Value::as_str))
                .collect::<Vec<_>>()
                .join("\n"),
        ),
        Value::Null => None,
        other => Some(other.to_string()),
    };
    match structured {
        Some(Value::String(s)) if !s.is_empty() => Some(json!(s)),
        Some(value @ Value::Object(obj)) => {
            if classify_tool(tool_name).0 == "command_execution" {
                let field = |k: &str| {
                    obj.get(k)
                        .and_then(Value::as_str)
                        .filter(|s| !s.trim().is_empty())
                        .unwrap_or("")
                        .to_string()
                };
                let (stdout, stderr) = (field("stdout"), field("stderr"));
                let joined = if !stdout.is_empty() && !stderr.is_empty() && !stdout.ends_with('\n')
                {
                    format!("{stdout}\n{stderr}")
                } else {
                    format!("{stdout}{stderr}")
                };
                if !joined.is_empty() {
                    return Some(json!(joined));
                }
                content_text.map(Value::String)
            } else {
                Some(value.clone())
            }
        }
        _ => content_text.map(Value::String),
    }
}

/// `permissionResultFromDecision`.
fn permission_result(
    tool_name: &str,
    decision: &str,
    input: &Value,
    tool_use_id: &str,
    suggestions: Option<&Value>,
    feedback: Option<&str>,
) -> Value {
    if matches!(decision, "accept" | "acceptForSession" | "acceptAlways") {
        let session = decision != "accept";
        let mut result = json!({
            "behavior": "allow",
            "updatedInput": input,
            "toolUseID": tool_use_id,
            "decisionClassification": if session { "user_permanent" } else { "user_temporary" },
        });
        if session {
            let updates: Vec<Value> = suggestions
                .and_then(Value::as_array)
                .map(|list| {
                    list.iter()
                        .map(|s| {
                            let mut s = s.clone();
                            s["destination"] = json!("session");
                            s
                        })
                        .collect()
                })
                .unwrap_or_default();
            result["updatedPermissions"] = if updates.is_empty() {
                json!([{"type": "addRules", "rules": [{"toolName": tool_name}], "behavior": "allow", "destination": "session"}])
            } else {
                json!(updates)
            };
        }
        return result;
    }
    let cancel = decision == "cancel";
    let message = feedback
        .map(str::trim)
        .filter(|f| !f.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| {
            if cancel {
                "User cancelled tool execution.".into()
            } else {
                "User declined tool execution.".into()
            }
        });
    let mut result = json!({
        "behavior": "deny",
        "message": message,
        "toolUseID": tool_use_id,
        "decisionClassification": "user_reject",
    });
    if cancel {
        result["interrupt"] = json!(true);
    }
    result
}

fn cancel_answer(kind: &PendingKind) -> Value {
    match kind {
        PendingKind::Approval { tool_use_id, .. } | PendingKind::Question { tool_use_id, .. } => {
            json!({
                "behavior": "deny",
                "message": "User cancelled tool execution.",
                "toolUseID": tool_use_id,
                "decisionClassification": "user_reject",
                "interrupt": true,
            })
        }
        PendingKind::Elicitation(_) => json!({"action": "cancel"}),
        PendingKind::ResumeDialog { .. } => json!({"behavior": "cancelled"}),
    }
}

/// `claudeUserInputQuestions`.
fn user_input_questions(input: &Value) -> Value {
    let list = input
        .get("questions")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let questions: Vec<Value> = list
        .iter()
        .enumerate()
        .filter_map(|(index, q)| {
            let question = q.get("question")?.as_str()?.trim();
            if question.is_empty() {
                return None;
            }
            let header = q
                .get("header")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|h| !h.is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| format!("Question {}", index + 1));
            let options: Vec<Value> = q
                .get("options")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(|o| {
                    let label = o.get("label")?.as_str()?.trim();
                    if label.is_empty() {
                        return None;
                    }
                    let description = o
                        .get("description")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|d| !d.is_empty())
                        .unwrap_or(label);
                    let mut option = json!({"label": label, "description": description});
                    if let Some(preview) = o.get("preview").and_then(Value::as_str) {
                        option["preview"] = json!(preview);
                    }
                    Some(option)
                })
                .collect();
            Some(json!({
                "id": question, "header": header, "question": question, "options": options,
                "multiSelect": q.get("multiSelect") == Some(&json!(true)),
            }))
        })
        .collect();
    json!(questions)
}

/// `claudeSdkUserInputAnswers`: every answer becomes a string; lists join with ", ".
fn sdk_answers(answers: &Value) -> Map<String, Value> {
    answers
        .as_object()
        .into_iter()
        .flatten()
        .map(|(question, answer)| {
            let text = match answer {
                Value::Array(items) => items
                    .iter()
                    .filter_map(Value::as_str)
                    .collect::<Vec<_>>()
                    .join(", "),
                Value::String(s) => s.clone(),
                Value::Null => String::new(),
                other => other.to_string(),
            };
            (question.clone(), json!(text))
        })
        .collect()
}

/// `claudeMcpElicitationAcceptance`, reduced: only a form with no fields can be accepted
/// from the approval card; anything else is declined.
fn removal_denial(reason: &str) -> bool {
    let reason = reason.trim().to_ascii_lowercase();
    let words: Vec<_> = reason
        .split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
        .filter(|s| !s.is_empty())
        .collect();
    matches!(words.as_slice(), ["dangerous", "rm" | "rmdir", ..])
        || words.windows(2).any(|w| w == ["dangerous", "removal"])
        || matches!(
            reason.as_str(),
            "this shell -c script runs rm and could not be checked"
                | "a permission rule denies a command in this shell -c script"
        )
}

fn elicitation_acceptance(req: &Elicitation) -> Option<Value> {
    if req.mode.as_deref() == Some("url") {
        return None;
    }
    let schema = req.requested_schema.as_ref()?;
    let mut schema = schema.clone();
    if let Some(fields) = schema.get_mut("properties").and_then(Value::as_object_mut) {
        for field in fields.values_mut().filter_map(Value::as_object_mut) {
            field.remove("default");
        }
    }
    let response = conn_provider_support::elicitation::response(
        &json!({"mode":"form","requestedSchema":schema}),
        "accept",
    );
    (response["action"] == "accept" && response["content"].is_object()).then_some(response)
}

/// `normalizeClaudeTurnTokenUsage` (`provider/ClaudeTurnTokenUsage.ts`). `ledger` is the
/// process ledger's growth over the turn's results; what the result leaves out (subagents,
/// compaction) becomes `otherUsage`.
fn turn_token_usage(
    models: &[String],
    result: Option<&ResultMsg>,
    usage_total: Option<&Usage>,
    completed: bool,
    has_subagents: bool,
    ledger: Option<Ledger>,
) -> Value {
    let mut usage = json!({"usageScope": "main_agent", "hasSubagents": has_subagents});
    if !models.is_empty() {
        usage["models"] = json!(models);
    }
    if result
        .and_then(|r| r.local_command.as_ref())
        .and_then(Value::as_str)
        .is_some_and(|c| !c.is_empty())
    {
        usage["localCommand"] = json!(true);
    }
    let success = result.is_some_and(|r| r.subtype == "success");
    let Some(u) = usage_total.filter(|_| result.is_some()) else {
        usage["usageStatus"] = json!("unavailable");
        return usage;
    };
    if !success && u.input_total() + u.output_tokens == 0 {
        usage["usageStatus"] = json!("unavailable");
        return usage;
    }
    usage["cachedInputTokens"] = json!(u.cache_read_input_tokens.unwrap_or(0));
    usage["cacheCreationTokens"] = json!(u.cache_creation_input_tokens.unwrap_or(0));
    if let Some(thinking) = u
        .output_tokens_details
        .as_ref()
        .and_then(|d| d.thinking_tokens)
    {
        usage["reasoningTokens"] = json!(thinking.min(u.output_tokens));
    }
    usage["inputTokens"] = json!(u.input_total());
    usage["outputTokens"] = json!(u.output_tokens);
    if let Some(ledger) =
        ledger.filter(|l| l.input >= u.input_total() && l.output >= u.output_tokens)
    {
        usage["otherUsage"] = json!({
            "inputTokens": ledger.input - u.input_total(),
            "outputTokens": ledger.output - u.output_tokens,
        });
    }
    usage["usageStatus"] = json!(if completed && success {
        "complete"
    } else {
        "partial"
    });
    usage
}
const AUTH_FAILED_TEXT: &str = "Claude could not authenticate. For subscription login, run `claude auth login` on this environment's machine, then start a new thread. For API-key authentication, check this instance's configured credentials.";

/// The latest reset among the blocked windows, or null if any is unknown.
/// A CLIProxyAPI direct 429 may carry the reset only in the gateway message.
fn router_cooldown_seconds(message: &str) -> Option<i64> {
    let body =
        message.strip_prefix("API Error: Request rejected (429) · All credentials for model ")?;
    let (model, rest) = body.split_once(" are cooling down")?;
    if model.is_empty() || model.contains(char::is_whitespace) {
        return None;
    }
    let rest = if let Some(via) = rest.strip_prefix(" via provider ") {
        let (provider, rest) = via.split_once(' ')?;
        if provider.is_empty() {
            return None;
        }
        rest
    } else {
        rest.trim_start()
    };
    let duration = if let Some(first) = rest.strip_prefix("(reset after ") {
        first.split_once(')')?.0
    } else {
        rest.strip_prefix("(last error: ")?
            .rsplit_once(") (reset after ")?
            .1
            .strip_suffix(')')?
    };
    let mut rest = duration;
    let mut seconds = 0_i64;
    for (unit, multiplier) in [('h', 3600), ('m', 60), ('s', 1)] {
        let digits = rest.bytes().take_while(u8::is_ascii_digit).count();
        if digits > 0
            && let Some(next) = rest[digits..].strip_prefix(unit)
        {
            seconds = seconds.checked_add(
                rest[..digits]
                    .parse::<i64>()
                    .ok()?
                    .checked_mul(multiplier)?,
            )?;
            rest = next.trim_start();
        }
    }
    (rest.is_empty() && seconds > 0).then_some(seconds)
}

fn usage_reset_at(limits: &LimitState) -> Value {
    let mut resets: Vec<&Option<String>> = limits.rejected.iter().map(|(_, r)| r).collect();
    if let Some((kind, reset)) = &limits.assistant
        && !limits.rejected.iter().any(|(k, _)| k == kind)
    {
        resets.push(reset);
    }
    if resets.is_empty() || resets.iter().any(|r| r.is_none()) {
        return Value::Null;
    }
    json!(resets.iter().filter_map(|r| r.as_deref()).max())
}

fn steer_event(turn: &Turn, message_id: &str, status: SteerStatus) -> Out {
    event(ProviderEvent::SteerUpdated {
        thread_id: turn.thread_id.as_str().into(),
        run_id: turn.run_id.as_str().into(),
        message_id: message_id.into(),
        status,
    })
}

/// `markSteersAccepted`: a steer counts as taken once its command starts or a frame echoes it.
fn accept_echoed_steers(turn: &mut Turn, message: &Inbound, out: &mut Vec<Out>) {
    if turn.pending_steers.is_empty() {
        return;
    }
    let echoed: Vec<&str> = match message {
        Inbound::CommandLifecycle {
            command_uuid,
            state,
        } if state == "started" => vec![command_uuid.as_str()],
        Inbound::Assistant(m) => m
            .user_message_uuids
            .iter()
            .flatten()
            .map(String::as_str)
            .collect(),
        Inbound::Result(m) => m
            .user_message_uuids
            .iter()
            .flatten()
            .map(String::as_str)
            .collect(),
        _ => return,
    };
    for uuid in echoed {
        if let Some(index) = turn.pending_steers.iter().position(|(u, _)| u == uuid) {
            let (_, message_id) = turn.pending_steers.remove(index);
            out.push(steer_event(turn, &message_id, SteerStatus::Completed));
        }
    }
}

/// `completeProviderRetry`: a response arrived after a retry.
fn complete_retry(turn: &mut Turn, now: &str, out: &mut Vec<Out>) {
    if let Some(state) = turn.retry.take() {
        out.push(turn_item(notices::retry_item(
            turn,
            &state,
            "completed",
            now,
        )));
    }
}

/// `isClaudeBlockedAssistantRateLimit`.
fn blocked_assistant_limit(msg: &AssistantMsg) -> Option<(String, Option<String>)> {
    if msg.parent_tool_use_id.is_some() {
        return None;
    }
    let info = msg
        .api_error_params
        .as_ref()
        .and_then(|p| p.get("rate_limit_info"));
    if let Some(info) = info
        && info.get("status") == Some(&json!("rejected"))
        && !overage_allowed(info)
    {
        let kind = info
            .get("rateLimitType")
            .and_then(Value::as_str)
            .unwrap_or("unknown");
        return Some((kind.to_string(), notices::reset_at(info.get("resetsAt"))));
    }
    (msg.error.as_deref() == Some("rate_limit")).then(|| ("unknown".to_string(), None))
}

fn overage_allowed(info: &Value) -> bool {
    matches!(
        info.get("overageStatus").and_then(Value::as_str),
        Some("allowed" | "allowed_warning")
    ) || info.get("isUsingOverage") == Some(&json!(true))
        || info.get("overageInUse") == Some(&json!(true))
}

/// `claudeEchoedPromptUuids`.
fn echoed_uuids(message: &Inbound) -> Vec<&str> {
    let (many, one) = match message {
        Inbound::Assistant(m) => (&m.user_message_uuids, &m.user_message_uuid),
        Inbound::Result(m) => (&m.user_message_uuids, &m.user_message_uuid),
        Inbound::StreamEvent(m) => (&m.user_message_uuids, &m.user_message_uuid),
        Inbound::System(m) => (&None, &m.user_message_uuid),
        _ => return Vec::new(),
    };
    match many {
        Some(list) => list.iter().map(String::as_str).collect(),
        None => one.iter().map(String::as_str).collect(),
    }
}

/// `isClaudePromptEchoGatedFrame`.
fn is_echo_gated(message: &Inbound) -> bool {
    match message {
        Inbound::Assistant(m) => m.parent_tool_use_id.is_none(),
        Inbound::StreamEvent(m) => m.parent_tool_use_id.is_none(),
        Inbound::User(m) => m.parent_tool_use_id.is_none(),
        Inbound::Result(_) => true,
        _ => false,
    }
}

fn is_task_notification_result(result: &ResultMsg) -> bool {
    result
        .origin
        .as_ref()
        .and_then(|o| o.get("kind"))
        .and_then(Value::as_str)
        == Some("task-notification")
}

/// `isClaudeResultForOtherTurn`.
fn result_for_other_turn(
    result: &ResultMsg,
    prompt: &str,
    steers: &[(String, String)],
    mode: EchoMode,
) -> bool {
    let echoed: Vec<&str> = match &result.user_message_uuids {
        Some(list) => list.iter().map(String::as_str).collect(),
        None => result
            .user_message_uuid
            .iter()
            .map(String::as_str)
            .collect(),
    };
    if !echoed.is_empty() {
        return !echoed
            .iter()
            .any(|u| *u == prompt || steers.iter().any(|(s, _)| s == u));
    }
    mode != EchoMode::Unknown
        && result
            .origin
            .as_ref()
            .and_then(|o| o.get("kind"))
            .and_then(Value::as_str)
            .is_some_and(|kind| kind != "human")
}

/// Root frames that mean Claude is working with no turn open.
fn is_task_started(message: &Inbound, task_id: &str) -> bool {
    matches!(message, Inbound::System(m)
        if m.subtype == "task_started" && m.task_id.as_deref() == Some(task_id))
}

fn is_wake_frame(message: &Inbound) -> bool {
    match message {
        Inbound::Assistant(m) => m.parent_tool_use_id.is_none(),
        Inbound::User(m) => m.parent_tool_use_id.is_none() && !m.is_replay,
        Inbound::StreamEvent(m) => m.parent_tool_use_id.is_none(),
        Inbound::Result(_) => true,
        _ => false,
    }
}

impl<E: Env> Mapper<E> {
    /// Holds a frame for a continuation turn and asks the engine for one, once.
    fn hold_wake(&mut self, message: Inbound, out: &mut Vec<Out>) {
        let starts_work = matches!(message, Inbound::Assistant(_) | Inbound::StreamEvent(_));
        // A running task's restart is wake evidence: the continuation takes the task over.
        let restart = matches!(message, Inbound::System(_));
        let is_result = matches!(message, Inbound::Result(_));
        if !starts_work && !restart && self.wake.is_empty() {
            // Output that belongs to no work we saw start, such as the one `result` of an
            // unknown `--resume` id.
            if matches!(message, Inbound::Result(_)) {
                out.push(Out::Skipped("result (no active turn)".into()));
            }
            return;
        }
        if let Inbound::Result(r) = &message
            && r.num_turns == Some(0)
        {
            return;
        }
        if self.wake.len() >= WAKE_FRAME_CAP {
            self.wake.pop_front();
        }
        self.wake.push_back(message);
        if starts_work || is_result {
            self.request_continuation(out);
        }
    }

    /// `isKnownSubagentTaskStarted` for a task still running: Claude reports it again when a
    /// wake picks it up.
    fn restarts_running_task(&self, message: &Inbound) -> bool {
        let Inbound::System(m) = message else {
            return false;
        };
        m.subtype == "task_started"
            && m.task_id
                .as_deref()
                .is_some_and(|id| self.subagents.is_running(id))
    }

    /// `trackClaudeScheduledWakeup`, in arrival order.
    fn track_scheduled_wakeup(&mut self, message: &Inbound) {
        match message {
            Inbound::System(m) if m.subtype == "init" => {
                let now = self.env.now_ms();
                self.scheduled.turn_started(now, self.turn.is_none());
            }
            Inbound::Result(r) => self.scheduled.result(is_task_notification_result(r)),
            Inbound::Assistant(m) => {
                for block in &m.message.content {
                    if let Block::ToolUse { id, name, .. } = block
                        && name == "ScheduleWakeup"
                    {
                        self.scheduled.call(id);
                    }
                }
            }
            Inbound::User(m) => {
                let UserContent::Blocks(blocks) = &m.message.content else {
                    return;
                };
                let ids: Vec<&str> = blocks
                    .iter()
                    .filter_map(|b| match b {
                        Block::ToolResult { tool_use_id, .. } => Some(tool_use_id.as_str()),
                        _ => None,
                    })
                    .collect();
                self.scheduled.results(&ids, m.tool_use_result.as_ref());
            }
            _ => {}
        }
    }

    /// The prompt echo gate of `handleSdkMessage`: Claude may run a queued wake before the
    /// prompt just written. Root frames before the prompt's echo wait; when they end in a
    /// result for another turn they were that wake, and become a continuation. Returns the
    /// frame to handle now, if any.
    fn echo_gate(&mut self, message: Inbound, out: &mut Vec<Out>) -> Option<Inbound> {
        let Some(turn) = &mut self.turn else {
            return Some(message);
        };
        let Some(prompt) = turn.prompt_uuid.clone() else {
            return Some(message);
        };
        if turn.echo_confirmed {
            return Some(message);
        }
        if echoed_uuids(&message).contains(&prompt.as_str()) {
            if matches!(self.echo_mode, EchoMode::Unknown | EchoMode::Acknowledged) {
                self.echo_mode =
                    if !matches!(message, Inbound::Result(_)) && turn.gated_before_echo == 0 {
                        EchoMode::Early
                    } else {
                        EchoMode::ResultOnly
                    };
            }
            self.release_held_root(out);
            return Some(message);
        }
        if let Inbound::CommandLifecycle { command_uuid, .. } = &message
            && *command_uuid == prompt
        {
            if self.echo_mode == EchoMode::Unknown {
                self.echo_mode = EchoMode::Acknowledged;
            }
            return Some(message);
        }
        if !is_echo_gated(&message) {
            return Some(message);
        }
        turn.gated_before_echo += 1;
        if let Inbound::Result(result) = &message
            && result_for_other_turn(result, &prompt, &turn.pending_steers, self.echo_mode)
        {
            let held = std::mem::take(&mut turn.held_root);
            turn.gated_before_echo = 0;
            if result.num_turns == Some(0) {
                turn.held_root = held;
                return None;
            }
            if self.echo_mode == EchoMode::Early {
                // `claude-wake-turn-before-prompt`: the held frames were a wake.
                for frame in held.into_iter().chain(std::iter::once(message)) {
                    self.hold_wake(frame, out);
                }
                return None;
            }
            // Foreign output already streamed; its result settles nothing here.
            if is_task_notification_result(result) {
                self.wakes.clear();
            }
            return None;
        }
        if self.echo_mode != EchoMode::Early {
            return Some(message);
        }
        if !matches!(message, Inbound::Result(_)) {
            if turn.held_root.len() < HELD_ROOT_CAP {
                turn.held_root.push(message);
            }
            return None;
        }
        self.release_held_root(out);
        Some(message)
    }

    /// `releaseHeldRootFrames`: the echo came; the held frames are this turn's.
    fn release_held_root(&mut self, out: &mut Vec<Out>) {
        let Some(turn) = &mut self.turn else {
            return;
        };
        turn.echo_confirmed = true;
        for frame in std::mem::take(&mut turn.held_root) {
            out.extend(self.handle(frame));
        }
    }

    /// `offerWakeContinuation`: asks the engine for a continuation turn, once per wake, with
    /// the wake's notice and the last notification's summary as its text.
    fn request_continuation(&mut self, out: &mut Vec<Out>) {
        if self.continuation_requested {
            return;
        }
        let Some(ctx) = &self.last_ctx else {
            return;
        };
        self.continuation_requested = true;
        let mut reports = self.wakes.take();
        // A wake with no finished work while a Monitor runs is the Monitor's event.
        if reports.is_empty() && self.roster.has_monitor() {
            reports.push(wakes::Report {
                kind: wakes::Kind::Monitor,
                label: None,
                outcome: "updated",
                child_thread_id: None,
            });
        }
        out.push(event(ProviderEvent::ContinuationRequested(
            ContinuationRequest {
                thread_id: ctx.thread_id.as_str().into(),
                provider_thread_id: ctx.provider_thread_id.as_str().into(),
                detail: self.wakes.detail.clone(),
                notification: wakes::notification(&reports),
                delivery: None,
            },
        )));
    }

    /// A `task_notification` during a user turn: Claude reports it in a wake after the turn,
    /// so the wake names it (the active branch of `handleRoutedSdkMessage`).
    fn record_turn_notification(&mut self, msg: &SystemMsg) {
        let Some(task_id) = msg.task_id.as_deref() else {
            return;
        };
        let outcome = wakes::task_outcome(msg.status.as_ref().and_then(Value::as_str));
        if self.roster.is_known(task_id) {
            if let Some(task) = self.roster.wake_task(task_id) {
                self.roster.hold_notification(&task);
                self.wakes.record(
                    task_id,
                    wakes::Report {
                        kind: wakes::Kind::from_task_kind(task["kind"].as_str()),
                        label: task["description"].as_str().map(str::to_string),
                        outcome,
                        child_thread_id: task["childThreadId"].as_str().map(str::to_string),
                    },
                );
            }
        } else if self.wakes.is_backgrounded(task_id)
            && let Some((title, child)) = self.subagents.report(task_id)
        {
            self.wakes.record(
                task_id,
                wakes::Report {
                    kind: wakes::Kind::Subagent,
                    label: title,
                    outcome,
                    child_thread_id: Some(child),
                },
            );
        }
    }

    /// `bufferWakeMessage` for a `task_notification` with no turn running: records what the
    /// wake reports. Returns whether the notification wakes the root by itself (a background
    /// subagent of the root ended).
    fn record_wake_notification(&mut self, msg: &SystemMsg) -> bool {
        let Some(task_id) = msg.task_id.as_deref() else {
            return false;
        };
        let outcome = wakes::task_outcome(msg.status.as_ref().and_then(Value::as_str));
        let mut evidence = false;
        let mut wakes_root = false;
        if self.roster.consume_wake(task_id)
            && let Some(task) = self.roster.wake_task(task_id)
        {
            // `opaqueTaskWakeReport`.
            let kind = wakes::Kind::from_task_kind(task["kind"].as_str());
            self.wakes.record(
                task_id,
                wakes::Report {
                    kind,
                    label: task["description"].as_str().map(str::to_string),
                    outcome,
                    child_thread_id: task["childThreadId"].as_str().map(str::to_string),
                },
            );
            evidence = true;
        } else if self.wakes.is_nested(task_id) {
            evidence = true;
        } else if let Some((title, child)) = self.subagents.running_report(task_id) {
            self.wakes.record(
                task_id,
                wakes::Report {
                    kind: wakes::Kind::Subagent,
                    label: title,
                    outcome,
                    child_thread_id: Some(child),
                },
            );
            evidence = true;
            wakes_root = true;
        }
        if evidence && let Some(summary) = msg.summary.as_deref().filter(|s| !s.is_empty()) {
            self.wakes.detail = Some(summary.to_string());
        }
        wakes_root
    }

    fn on_rate_limit(&mut self, info: &Value, out: &mut Vec<Out>) {
        let now = self.env.now();
        let now_ms = self.env.now_ms();
        let Some(turn) = &mut self.turn else {
            return;
        };
        let status = info.get("status").and_then(Value::as_str).unwrap_or("");
        let overage = overage_allowed(info);
        let blocked = status == "rejected" && !overage;
        let kind = info
            .get("rateLimitType")
            .and_then(Value::as_str)
            .unwrap_or("unknown")
            .to_string();
        turn.limits.rejected.retain(|(k, _)| *k != kind);
        if !blocked {
            return;
        }
        let resets = info.get("resetsAt");
        turn.limits
            .rejected
            .push((kind.clone(), notices::reset_at(resets)));
        let resets_num = resets.and_then(Value::as_f64);
        let key = format!(
            "{kind}:{}",
            resets.map_or("unknown".to_string(), |r| r.to_string())
        );
        if !turn.limits.announced.insert(key.clone()) {
            return;
        }
        let text = notices::usage_limit_notice(&kind, resets_num, now_ms);
        let native = format!("usage-limit:{}:{key}", turn.provider_turn_id);
        let mut item = notice_base(turn, &native, &now, "completed");
        item["nativeItemRef"]["strength"] = json!("weak");
        item["type"] = json!("system_notice");
        item["title"] = json!(text);
        item["message"] = json!(text);
        out.push(turn_item(item));
    }

    /// `emitClaudePlanProjection` for a `todo_list`.
    fn emit_todo_list(&mut self, native_item_id: &str, steps: Vec<Value>, out: &mut Vec<Out>) {
        let now = self.env.now();
        let uuid = self.env.uuid();
        let Some(turn) = &mut self.turn else {
            return;
        };
        let projection = format!("todo_list:{native_item_id}");
        let plan_id = turn
            .plan_ids
            .entry(projection.clone())
            .or_insert_with(|| ids::plan_id(&turn.thread_id, Some(&turn.run_id), DRIVER, &uuid))
            .clone();
        if let Some(previous) = self.latest_todo.take()
            && previous["id"] != json!(plan_id)
        {
            let mut superseded = previous;
            superseded["status"] = json!("superseded");
            emit(out, |v| ProviderEvent::PlanUpdated { plan: v }, superseded);
        }
        let node_id = ids::node_from_item(DRIVER, &projection);
        let native_ref =
            json!({"driver": DRIVER, "nativeId": native_item_id, "strength": "strong"});
        let item_ordinal = ordinal(turn, &projection);
        let done = steps.iter().all(|s| s["status"] == "completed");
        let plan = json!({
            "id": plan_id, "threadId": turn.thread_id, "runId": turn.run_id, "nodeId": node_id,
            "kind": "todo_list", "status": if done { "completed" } else { "active" },
            "steps": steps,
        });
        emit(
            out,
            |v| ProviderEvent::NodeUpdated { node: v },
            json!({
                "id": node_id, "threadId": turn.thread_id, "runId": turn.run_id,
                "parentNodeId": turn.root_node_id, "rootNodeId": turn.root_node_id,
                "kind": "todo_list", "status": "completed", "countsForRun": false,
                "providerThreadId": turn.provider_thread_id,
                "providerTurnId": turn.provider_turn_id, "nativeItemRef": native_ref,
                "runtimeRequestId": null, "checkpointScopeId": null,
                "startedAt": now, "completedAt": now,
            }),
        );
        emit(
            out,
            |v| ProviderEvent::PlanUpdated { plan: v },
            plan.clone(),
        );
        out.push(turn_item(json!({
            "id": ids::turn_item_from_item(DRIVER, &projection), "threadId": turn.thread_id,
            "runId": turn.run_id, "nodeId": node_id,
            "providerThreadId": turn.provider_thread_id, "providerTurnId": turn.provider_turn_id,
            "nativeItemRef": native_ref, "parentItemId": null, "ordinal": item_ordinal,
            "status": "completed", "title": null, "startedAt": now, "completedAt": now,
            "updatedAt": now, "type": "todo_list", "planId": plan_id, "steps": plan["steps"],
        })));
        self.latest_todo = Some(plan);
    }

    /// `TaskCreate`, `TaskUpdate`, `TaskList` results update the session's task list. T3
    /// first reads the list Claude saved on disk; this mapper starts from the tools it saw.
    fn apply_task_tool(&mut self, tool: &str, input: &Value, result: &Value, out: &mut Vec<Out>) {
        let current = self.task_list.clone().unwrap_or_default();
        let Some(next) = notices::apply_task_tool(&current, tool, input, result) else {
            return;
        };
        let steps = next
            .iter()
            .map(|(id, text, status)| json!({"id": format!("task-{id}"), "text": text, "status": status}))
            .collect();
        self.task_list = Some(next);
        let Some(turn) = &self.turn else {
            return;
        };
        let native = format!("claude-tasks:{}", turn.provider_turn_id);
        self.emit_todo_list(&native, steps, out);
    }
}
