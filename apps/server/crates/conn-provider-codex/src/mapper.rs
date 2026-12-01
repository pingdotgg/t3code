//! App-server notifications and requests → `ProviderEvent`s and JSON-RPC replies. Pure: no
//! I/O, no async; time and randomness come from [`Env`], so recordings replay exactly.
//!
//! Shapes follow `CodexAdapterV2.ts` (`registerRootTurn`, the `item/*` handlers, the
//! `build*Artifacts` helpers, the text coalescers, `finalizeCodexTurn`). One mapper serves one
//! session; turns are keyed by native turn id. Known differences are in the README.

use std::collections::{HashMap, HashSet, VecDeque};

/// How many ended turn ids the mapper remembers, so a late frame of an ended turn is not
/// taken for a new one.
const ENDED_TURNS_KEPT: usize = 64;
/// Completed turns kept while their background commands run (`settledTurns`); past this the
/// oldest is forgotten, and its commands' late ends show nothing.
const SETTLED_TURNS_KEPT: usize = 16;
/// `BACKGROUND_COMMAND_DETAIL_COMMAND_MAX_LENGTH` and `…_OUTPUT_TAIL_MAX_LENGTH`, in UTF-16
/// code units as JavaScript counts.
const WAKE_COMMAND_MAX_UNITS: usize = 200;
const WAKE_OUTPUT_TAIL_MAX_UNITS: usize = 1_000;

use conn_contract::{from_json, to_json};
use conn_provider::{
    ContinuationRequest, ProviderError, ProviderEvent, RuntimeRequestResponse, TurnInput,
};
use conn_provider_support::ids::{self, Env, iso_from_ms};
use conn_provider_support::notification::{self, Work, WorkKind};
use conn_provider_support::redact;
use serde_json::{Map, Value, json};

use crate::protocol::{Inbound, reply, reply_error};

mod goals;
mod subagents;

mod rate_limits;
mod retries;
pub use goals::{
    GoalCommand, describe as describe_goal, objective_too_long, parse_command, provider_goal,
};
use subagents::{Selection, Sub};

/// Native turns that ended other than completed, remembered so a late child of one is
/// stopped (`terminalizedNonCompletedNativeTurns`).
const STOPPED_TURNS_KEPT: usize = 64;
/// Turns whose processes a settling Stop still has to terminate. A Stop takes them as soon as
/// it settles, so only Stops that never settle (their session closed) leave entries behind.
const STOP_PROCESS_TURNS_KEPT: usize = 16;

pub const DRIVER: &str = "codex";

/// What the session must do after feeding the mapper.
#[expect(
    clippy::large_enum_variant,
    reason = "moved straight into a channel; boxing adds an allocation"
)]
#[derive(Debug, Clone, PartialEq)]
pub enum Out {
    Event(ProviderEvent),
    /// One JSON line for the app-server's stdin.
    Write(String),
    /// Something the mapper skipped; the session logs each kind once.
    Skipped(String),
    /// Read a child thread's model (`thread/read`, else `thread/resume`) and hand the answer
    /// to [`Mapper::child_metadata`].
    ChildMetadata(String),
    /// A child of a stopped turn started a turn: stop it (`turn/interrupt`).
    InterruptChild {
        thread: String,
        turn: String,
    },
    /// A turn whose start Stop abandoned reached Codex anyway: stop it (`turn/interrupt`).
    InterruptAbandoned {
        thread: String,
        turn: String,
    },
    /// A completed goal turn holds its run: after the grace, hand
    /// [`Mapper::goal_grace_ended`] the hold back.
    GoalHeld {
        thread: String,
        seq: u64,
    },
    /// Pause the goal Codex did not continue, then hand [`Mapper::goal_paused`] the answer.
    PauseGoal {
        thread: String,
    },
    /// Codex started a goal turn no run owns: pause the goal and stop the turn.
    StopOrphanGoalTurn {
        thread: String,
        turn: String,
    },
}

/// A `turn/start` that Stop abandoned after it was written ([`Mapper::abandon_turn_start`]).
/// Its turn, once Codex names it, gets `turn/interrupt`, and none of its frames become events.
#[derive(Debug, Clone, PartialEq)]
struct AbandonedStart {
    /// Tells this abandon from a later one ([`Mapper::abandoned_start_settled`]).
    id: u64,
    native_thread_id: String,
    /// Set once the answer or a `turn/started` names the turn.
    native_turn_id: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum BufKind {
    Agent,
    Reasoning,
    Plan,
}

#[derive(Debug)]
struct Buf {
    kind: BufKind,
    turn: String,
    item: String,
    text: String,
    dirty: bool,
}

#[derive(Debug, Clone)]
struct ReasoningPart {
    key: String,
    turn: String,
    native_item: String,
    stream: &'static str,
    index: usize,
}

#[derive(Debug, Clone)]
struct RunningCommand {
    id: String,
    command: String,
    output: Option<String>,
    process_id: Option<String>,
}

/// One registered turn (`ActiveCodexTurnContext`): a root turn the engine started, or a
/// subagent's turn on its child thread (`subagent` set; no run and no attempt).
struct Turn {
    prompt_pending: bool,
    prompt_dropped: bool,
    thread_id: String,
    run_id: Option<String>,
    run_ordinal: u32,
    turn_ordinal: u32,
    attempt_id: Option<String>,
    root_node_id: String,
    /// `providerNodeStartedAt`: when a child turn's root node started.
    node_started_at: Option<String>,
    /// `projectionAppThread`, the parent of any subagent this turn spawns.
    app_thread: Value,
    /// `input.modelSelection`: a child turn keeps its root's.
    model_selection: Value,
    runtime_mode: String,
    has_policy_override: bool,
    /// The child native thread when this is a subagent's turn (a key of `subagents`).
    subagent: Option<String>,
    provider_thread_id: String,
    provider_session_id: Value,
    native_thread_id: String,
    native_turn_id: String,
    provider_turn_id: String,
    started_at: String,
    positions: HashMap<String, (u32, String)>,
    file_change_kinds: HashMap<String, Value>,
    message_phases: HashMap<String, String>,
    /// `asyncMessageIds`: agent messages Codex sent mid-turn, apart from the answer.
    async_message_ids: HashSet<String>,
    /// `autoReviewDenials`: Auto-review's reason by the command it denied; the declined
    /// item arrives after it.
    auto_review_denials: HashMap<String, String>,
    final_answer_ids: Vec<String>,
    completed_final_texts: HashSet<String>,
    running_commands: Vec<RunningCommand>,
    running_tools: Vec<Value>,
    running_compactions: Vec<String>,
    latest_failure: Option<(String, Option<String>, Value)>,
    recovered_retries: u32,
    /// Earlier provider turns of the same run that Codex continued with this one (a goal's
    /// turns, `continuedRuns`): Stop may name any of them.
    continues: Vec<String>,
    /// Why a hook stopped the turn (`hookStopReason`); Codex still reports it completed.
    hook_stop_reason: Option<String>,
}

impl Turn {
    /// `resolveItemPosition`: ordinals are `turnOrdinal * 100 + n`, first seen first.
    fn position(&mut self, item: &str, started_at: String) -> (u32, String) {
        if let Some(p) = self.positions.get(item) {
            return p.clone();
        }
        let p = (
            self.turn_ordinal * 100 + self.positions.len() as u32 + 1,
            started_at,
        );
        self.positions.insert(item.to_owned(), p.clone());
        p
    }
}

struct UsageAcc {
    input: u64,
    cached: u64,
    cache_creation: Option<u64>,
    output: u64,
    reasoning: u64,
    observed: bool,
    has_subagents: bool,
}

#[derive(Default)]
struct UsageState {
    baseline: Option<[Option<u64>; 5]>,
    active_turn: Option<String>,
    acc: HashMap<String, UsageAcc>,
}

/// The parts of a turn input the mapper keeps until the native turn id is known.
#[derive(Clone)]
struct PendingTurn {
    has_prompt: bool,
    thread_id: String,
    run_id: String,
    run_ordinal: u32,
    turn_ordinal: u32,
    attempt_id: String,
    app_thread: Value,
    model_selection: Value,
    root_node_id: String,
    provider_thread_id: String,
    provider_session_id: Value,
    runtime_mode: String,
    has_policy_override: bool,
}

enum PendingKind {
    /// Modern approvals: `{"decision": ...}`. `allowance` is the kind remembered for the session.
    Decision {
        allowance: Option<&'static str>,
    },
    /// `execCommandApproval` / `applyPatchApproval`: the legacy review decisions.
    Legacy {
        allowance: &'static str,
    },
    Permissions {
        permissions: Value,
    },
    /// `mcpServer/elicitation/request`: the reply is built from the request
    /// (`toMcpElicitationResponse`).
    Elicitation {
        params: Value,
    },
    UserInput {
        /// (the id the client sees, Codex's own id), in question order. The client sees the
        /// trimmed id, or `question-<n>` for an empty one (`nativeQuestionIds` in T3).
        question_ids: Vec<(String, String)>,
    },
}

struct Pending {
    native_id: Value,
    native_thread_id: String,
    kind: PendingKind,
}

pub struct Mapper<E: Env> {
    env: E,
    turns: HashMap<String, Turn>,
    /// Native thread id → the turn input whose `turn/start` is in flight.
    pending_turns: HashMap<String, PendingTurn>,
    requests: HashMap<String, Pending>,
    /// Plan item key → (native turn, plan id); pruned when the turn ends.
    plan_ids: HashMap<String, (String, String)>,
    bufs: Vec<Buf>,
    reasoning_parts: Vec<ReasoningPart>,
    /// Native thread → the model selection Codex last reported (`subagentSelections`).
    selections: HashMap<String, Selection>,
    /// Child native thread → its subagent; at most `subagents::MAX_SUBAGENTS`.
    subagents: HashMap<String, Sub>,
    subagent_seq: u64,
    /// Child native thread → turns that started before the child was known.
    pending_child_turns: HashMap<String, Vec<(String, String)>>,
    /// At most [`STOPPED_TURNS_KEPT`], newest last.
    stopped: VecDeque<String>,
    rerouted_turn_models: HashMap<String, String>,
    rerouted_threads: HashSet<String>,
    usage: HashMap<String, UsageState>,
    /// Native thread id → (runtime mode, kinds accepted for the session).
    allowances: HashMap<String, (String, HashSet<&'static str>)>,
    mcp_failures: HashMap<String, Vec<(String, String, bool)>>,
    interrupting: HashSet<String>,
    ended_unfinished: HashSet<String>,
    /// The latest ended turns, newest last; at most [`ENDED_TURNS_KEPT`].
    ended: VecDeque<String>,
    /// The session has one native thread, so one abandoned start at a time: the next start
    /// waits for it to settle ([`Mapper::abandoned_start_open`]).
    abandoned: Option<AbandonedStart>,
    abandoned_seq: u64,
    /// Completed turns whose background commands still run (`settledTurns`), oldest first; at
    /// most [`SETTLED_TURNS_KEPT`].
    settled: VecDeque<Settled>,
    /// Interrupted root turns' terminals that wait for their running descendants
    /// (`deferredRootTerminals`), by the root's lineage roots (provider turn ids), oldest
    /// first. Each entry has a running child turn, so the mapper's bounded turns bound it; the
    /// process's exit empties it.
    deferred_terminals: VecDeque<(Vec<String>, Value)>,
    /// The session began to close: a root turn ending from now on ends by the close
    /// (`TerminalCause::SessionClosed`).
    closing: bool,
    /// Background processes of turns a Stop was settling when they ended, by native turn, oldest
    /// first; at most [`STOP_PROCESS_TURNS_KEPT`]. The Stop terminates them (T3 reads
    /// `runningCommandItemsByTurn` when it settles the lineage).
    stop_processes: VecDeque<(String, Vec<String>)>,
    goals: goals::Goals,
    // Timed from the first unanswered retry. Repeated notices only update its failure evidence.
    retries: HashMap<String, retries::Retry>,
    pub(crate) limit_reset: Option<String>,
    limited_item: Option<Value>,
    pub(crate) time_zone: Option<String>,
}

/// A completed turn kept for its running commands, and the commands whose end already asked
/// for a wake (`offeredContinuationItemsByTurn`).
struct Settled {
    turn: Turn,
    offered: Vec<String>,
    // Keep the native context for a completion that races a terminal list response.
    unknown_outcome: HashSet<String>,
}

impl<E: Env> std::fmt::Debug for Mapper<E> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Mapper").finish_non_exhaustive()
    }
}

fn ref_strong(native: &str) -> Value {
    json!({"driver": DRIVER, "nativeId": native, "strength": "strong"})
}

fn trimmed(value: &Value) -> Option<String> {
    value
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

/// Codex timestamps are seconds; `null` means now.
fn codex_time(env: &mut impl Env, seconds: &Value) -> String {
    match seconds.as_f64() {
        Some(s) => iso_from_ms((s * 1000.0) as u64),
        None => env.now(),
    }
}

fn ms_time(env: &mut impl Env, ms: &Value) -> String {
    match ms.as_u64() {
        Some(ms) => iso_from_ms(ms),
        None => env.now(),
    }
}

/// `codexItemStatus`: (node status, turn item status, completed).
fn item_status(status: &Value) -> (&'static str, &'static str, bool) {
    match status.as_str() {
        Some("completed") => ("completed", "completed", true),
        Some("failed") => ("failed", "failed", true),
        Some("declined") => ("cancelled", "cancelled", true),
        _ => ("running", "running", false),
    }
}

/// Decodes one event row into its contract type. Each variant decodes its own payload type,
/// the same instantiations the engine and the Claude crate use, so the internally tagged
/// `ProviderEvent` decoder (large in the binary) is never instantiated.
fn push_event(out: &mut Vec<Out>, mut value: Value) {
    fn take<T: serde::de::DeserializeOwned>(
        value: &mut Value,
        key: &str,
    ) -> Result<T, serde_json::Error> {
        from_json(value.get_mut(key).map(Value::take).unwrap_or(Value::Null))
    }
    let kind = value["type"].as_str().unwrap_or_default().to_owned();
    let event = match kind.as_str() {
        "provider_turn.updated" => take(&mut value, "threadId").and_then(|thread_id| {
            Ok(ProviderEvent::ProviderTurnUpdated {
                thread_id,
                provider_turn: take(&mut value, "providerTurn")?,
            })
        }),
        "node.updated" => take(&mut value, "node").map(|node| ProviderEvent::NodeUpdated { node }),
        "message.updated" => {
            take(&mut value, "message").map(|message| ProviderEvent::MessageUpdated { message })
        }
        "turn_item.updated" => take(&mut value, "turnItem")
            .map(|turn_item| ProviderEvent::TurnItemUpdated { turn_item }),
        "plan.updated" => take(&mut value, "plan").map(|plan| ProviderEvent::PlanUpdated { plan }),
        "runtime_request.updated" => take(&mut value, "threadId").and_then(|thread_id| {
            Ok(ProviderEvent::RuntimeRequestUpdated {
                thread_id,
                runtime_request: take(&mut value, "runtimeRequest")?,
            })
        }),
        "command_output.delta" => take(&mut value, "threadId").and_then(|thread_id| {
            Ok(ProviderEvent::CommandOutputDelta {
                thread_id,
                item_id: take(&mut value, "itemId")?,
                chunk: take(&mut value, "chunk")?,
            })
        }),
        "turn.terminal" => from_json(value).map(ProviderEvent::TurnTerminal),
        "subagent.updated" => {
            take(&mut value, "subagent").map(|subagent| ProviderEvent::SubagentUpdated { subagent })
        }
        "provider_thread.updated" => take(&mut value, "providerThread")
            .map(|provider_thread| ProviderEvent::ProviderThreadUpdated { provider_thread }),
        "app_thread.created" => {
            take(&mut value, "appThread").map(|app_thread| ProviderEvent::AppThreadCreated {
                app_thread,
                create_only: None,
            })
        }
        _ => {
            out.push(Out::Skipped(format!("event {kind}")));
            return;
        }
    };
    match event {
        Ok(event) => out.push(Out::Event(event)),
        Err(e) => out.push(Out::Skipped(format!(
            "event {kind} does not fit the contract: {e}"
        ))),
    }
}

impl<E: Env> Mapper<E> {
    pub fn new(env: E) -> Self {
        Self {
            env,
            turns: HashMap::new(),
            pending_turns: HashMap::new(),
            requests: HashMap::new(),
            plan_ids: HashMap::new(),
            bufs: Vec::new(),
            reasoning_parts: Vec::new(),
            selections: HashMap::new(),
            subagents: HashMap::new(),
            subagent_seq: 0,
            pending_child_turns: HashMap::new(),
            stopped: VecDeque::new(),
            rerouted_turn_models: HashMap::new(),
            rerouted_threads: HashSet::new(),
            usage: HashMap::new(),
            allowances: HashMap::new(),
            mcp_failures: HashMap::new(),
            interrupting: HashSet::new(),
            ended_unfinished: HashSet::new(),
            ended: VecDeque::new(),
            abandoned: None,
            abandoned_seq: 0,
            settled: VecDeque::new(),
            deferred_terminals: VecDeque::new(),
            closing: false,
            stop_processes: VecDeque::new(),
            goals: goals::Goals::default(),
            retries: Default::default(),
            limit_reset: None,
            limited_item: None,
            time_zone: None,
        }
    }

    /// Sizes of every collection the mapper keeps, for the boundedness test.
    #[cfg(test)]
    pub(crate) fn state_sizes(&self) -> Vec<(&'static str, usize)> {
        vec![
            ("turns", self.turns.len()),
            ("pending_turns", self.pending_turns.len()),
            ("requests", self.requests.len()),
            ("plan_ids", self.plan_ids.len()),
            ("bufs", self.bufs.len()),
            ("reasoning_parts", self.reasoning_parts.len()),
            ("selections", self.selections.len()),
            ("subagents", self.subagents.len()),
            ("pending_child_turns", self.pending_child_turns.len()),
            ("stopped", self.stopped.len()),
            ("rerouted_turn_models", self.rerouted_turn_models.len()),
            ("rerouted_threads", self.rerouted_threads.len()),
            ("usage", self.usage.len()),
            (
                "usage_turns",
                self.usage.values().map(|u| u.acc.len()).sum::<usize>(),
            ),
            ("allowances", self.allowances.len()),
            ("mcp_failures", self.mcp_failures.len()),
            ("interrupting", self.interrupting.len()),
            ("ended_unfinished", self.ended_unfinished.len()),
            ("ended", self.ended.len()),
            ("abandoned", usize::from(self.abandoned.is_some())),
            ("settled", self.settled.len()),
            ("deferred_terminals", self.deferred_terminals.len()),
            ("stop_processes", self.stop_processes.len()),
            ("goals", self.goals.sizes().iter().sum()),
        ]
    }

    // ---- turn lifecycle -------------------------------------------------------------------

    /// Called before `turn/start` goes out: a `turn/started` that beats the response registers
    /// the turn from this input.
    pub fn begin_turn(&mut self, native_thread_id: &str, input: &TurnInput) {
        self.limited_item = None;
        let thread = to_json(&input.provider_thread);
        self.remember_root_thread(native_thread_id, thread.clone(), false);
        self.pending_turns.insert(
            native_thread_id.to_owned(),
            PendingTurn {
                has_prompt: false,
                thread_id: input.thread_id.as_str().to_owned(),
                run_id: input.run_id.as_str().to_owned(),
                run_ordinal: input.run_ordinal,
                turn_ordinal: input.provider_turn_ordinal,
                attempt_id: input.attempt_id.as_str().to_owned(),
                app_thread: to_json(&input.app_thread),
                model_selection: to_json(&input.model_selection),
                root_node_id: input.root_node_id.as_str().to_owned(),
                provider_thread_id: thread["id"].as_str().unwrap_or_default().to_owned(),
                provider_session_id: thread["providerSessionId"].clone(),
                runtime_mode: to_json(&input.runtime_policy.runtime_mode)
                    .as_str()
                    .unwrap_or("full-access")
                    .to_owned(),
                has_policy_override: input
                    .runtime_policy
                    .approval_policy
                    .as_ref()
                    .is_some_and(|v| !v.is_null())
                    || input
                        .runtime_policy
                        .sandbox_policy
                        .as_ref()
                        .is_some_and(|v| !v.is_null()),
            },
        );
    }

    pub(crate) fn mark_prompt_sent(&mut self, native: &str) {
        if let Some(pending) = self.pending_turns.get_mut(native) {
            pending.has_prompt = true;
        }
    }

    /// `turn/start` failed: forget the pending input.
    pub fn abandon_turn(&mut self, native_thread_id: &str) {
        self.pending_turns.remove(native_thread_id);
    }

    /// Stop abandoned a start whose `turn/start` was already written: forget the pending
    /// input, and take the next unknown turn on this thread for the abandoned one. Returns
    /// the id the session passes to [`Self::abandoned_start_answered`] and
    /// [`Self::abandoned_start_settled`]. When a `turn/started` already registered the turn,
    /// that turn is running as the run's own turn and the engine stops it; nothing is kept.
    pub fn abandon_turn_start(&mut self, native_thread_id: &str) -> Option<u64> {
        self.pending_turns.remove(native_thread_id)?;
        self.abandoned_seq = self.abandoned_seq.wrapping_add(1);
        self.abandoned = Some(AbandonedStart {
            id: self.abandoned_seq,
            native_thread_id: native_thread_id.to_owned(),
            native_turn_id: None,
        });
        Some(self.abandoned_seq)
    }

    /// The answer to an abandoned `turn/start` named its turn. Stops the turn unless a
    /// `turn/started` did already or it ended. Also after the session closed or the next
    /// start stopped waiting: the turn still runs on in Codex.
    pub fn abandoned_start_answered(
        &mut self,
        id: u64,
        native_thread_id: &str,
        native_turn_id: &str,
    ) -> Vec<Out> {
        let mut out = Vec::new();
        if self.turns.contains_key(native_turn_id) || self.ended.iter().any(|t| t == native_turn_id)
        {
            return out;
        }
        if let Some(abandoned) = self.abandoned.as_mut().filter(|a| a.id == id) {
            abandoned.native_turn_id = Some(native_turn_id.to_owned());
        }
        self.stop_abandoned_turn(native_thread_id, native_turn_id, &mut out);
        out
    }

    /// The abandoned `turn/start` got no turn (an error, no answer in time, the process
    /// stopped): nothing reached Codex that a later frame could name, unless a
    /// `turn/started` named it already.
    pub fn abandoned_start_settled(&mut self, id: u64) {
        if self
            .abandoned
            .as_ref()
            .is_some_and(|a| a.id == id && a.native_turn_id.is_none())
        {
            self.abandoned = None;
        }
    }

    /// Whether an abandoned start has not settled: its answer has not come, or its turn has
    /// not ended. The next start on the thread waits for it.
    pub fn abandoned_start_open(&self) -> bool {
        self.abandoned.is_some()
    }

    /// The next start stopped waiting for the abandoned one. Its turn id, when known, stays
    /// among the ended turns, so its late frames are still dropped.
    pub fn forget_abandoned_start(&mut self) {
        self.abandoned = None;
    }

    fn stop_abandoned_turn(
        &mut self,
        native_thread_id: &str,
        native_turn_id: &str,
        out: &mut Vec<Out>,
    ) {
        self.ended.push_back(native_turn_id.to_owned());
        while self.ended.len() > ENDED_TURNS_KEPT {
            self.ended.pop_front();
        }
        out.push(Out::InterruptAbandoned {
            thread: native_thread_id.to_owned(),
            turn: native_turn_id.to_owned(),
        });
    }

    /// A frame of the abandoned start's turn: never an event. The first frame that names an
    /// unknown turn on its thread, while no other start is pending there, names that turn
    /// and stops it. Its `turn/completed` settles the abandoned start.
    fn abandoned_frame(&mut self, inbound: &Inbound, out: &mut Vec<Out>) -> bool {
        let (method, params) = match inbound {
            Inbound::Notification { method, params } | Inbound::Request { method, params, .. } => {
                (method.as_str(), params)
            }
            Inbound::Response { .. } | Inbound::Invalid(_) => return false,
        };
        let Some(abandoned) = &self.abandoned else {
            return false;
        };
        if params["threadId"].as_str() != Some(abandoned.native_thread_id.as_str()) {
            return false;
        }
        let Some(turn) = params["turnId"]
            .as_str()
            .or_else(|| params["turn"]["id"].as_str())
        else {
            return false;
        };
        match &abandoned.native_turn_id {
            Some(known) if known == turn => {}
            Some(_) => return false,
            None => {
                // Thread-level frames name the previous turn (token usage after a resume).
                let unknown = !method.starts_with("thread/")
                    && !self.turns.contains_key(turn)
                    && !self.ended.iter().any(|t| t == turn)
                    && !self.pending_turns.contains_key(&abandoned.native_thread_id);
                if !unknown {
                    return false;
                }
                let thread = abandoned.native_thread_id.clone();
                if let Some(abandoned) = self.abandoned.as_mut() {
                    abandoned.native_turn_id = Some(turn.to_owned());
                }
                self.stop_abandoned_turn(&thread, turn, out);
            }
        }
        if method == "turn/completed" {
            self.abandoned = None;
        }
        true
    }

    /// The `turn/start` result. Registers the turn unless `turn/started` already did.
    pub fn turn_start_result(&mut self, native_thread_id: &str, result: &Value) -> Vec<Out> {
        let mut out = Vec::new();
        let turn = &result["turn"];
        if let (Some(native_turn), Some(pending)) = (
            turn["id"].as_str(),
            self.pending_turns.remove(native_thread_id),
        ) {
            let started_at = codex_time(&mut self.env, &turn["startedAt"]);
            self.register(native_thread_id, native_turn, pending, started_at, &mut out);
        }
        out
    }

    fn register(
        &mut self,
        native_thread_id: &str,
        native_turn_id: &str,
        p: PendingTurn,
        started_at: String,
        out: &mut Vec<Out>,
    ) {
        if self.turns.contains_key(native_turn_id) {
            return;
        }
        self.end_allowances_on_mode_change(native_thread_id, &p.runtime_mode);
        self.begin_usage(native_thread_id, native_turn_id);
        let turn = self.turn_from(native_thread_id, native_turn_id, p, started_at);
        push_event(
            out,
            json!({
                "type": "provider_turn.updated",
                "threadId": turn.thread_id,
                "providerTurn": provider_turn_json(&turn, "running", None),
            }),
        );
        self.turns.insert(native_turn_id.to_owned(), turn);
        self.emit_mcp_failures(native_turn_id, out);
    }

    /// A root turn of the run `p` describes.
    fn turn_from(
        &self,
        native_thread_id: &str,
        native_turn_id: &str,
        p: PendingTurn,
        started_at: String,
    ) -> Turn {
        let provider_turn_id = ids::provider_turn_id(DRIVER, native_turn_id);
        Turn {
            prompt_pending: p.has_prompt,
            prompt_dropped: false,
            thread_id: p.thread_id,
            run_id: Some(p.run_id),
            run_ordinal: p.run_ordinal,
            turn_ordinal: p.turn_ordinal,
            attempt_id: Some(p.attempt_id),
            root_node_id: p.root_node_id,
            node_started_at: None,
            app_thread: p.app_thread,
            model_selection: p.model_selection,
            runtime_mode: p.runtime_mode,
            has_policy_override: p.has_policy_override,
            subagent: None,
            provider_thread_id: p.provider_thread_id,
            provider_session_id: p.provider_session_id,
            native_thread_id: native_thread_id.to_owned(),
            native_turn_id: native_turn_id.to_owned(),
            provider_turn_id,
            started_at,
            positions: HashMap::new(),
            file_change_kinds: HashMap::new(),
            message_phases: HashMap::new(),
            async_message_ids: HashSet::new(),
            auto_review_denials: HashMap::new(),
            final_answer_ids: Vec::new(),
            completed_final_texts: HashSet::new(),
            running_commands: Vec::new(),
            running_tools: Vec::new(),
            running_compactions: Vec::new(),
            latest_failure: None,
            recovered_retries: 0,
            continues: Vec::new(),
            hook_stop_reason: None,
        }
    }

    /// `endSessionApprovalsOnModeChange`.
    fn end_allowances_on_mode_change(&mut self, native_thread_id: &str, runtime_mode: &str) {
        let allowance = self
            .allowances
            .entry(native_thread_id.to_owned())
            .or_insert_with(|| (runtime_mode.to_owned(), HashSet::new()));
        if allowance.0 != runtime_mode {
            *allowance = (runtime_mode.to_owned(), HashSet::new());
        }
    }

    /// `beginTurnTokenUsage`.
    fn begin_usage(&mut self, native_thread_id: &str, native_turn_id: &str) {
        let usage = self.usage.entry(native_thread_id.to_owned()).or_default();
        if usage.active_turn.as_deref() != Some(native_turn_id) {
            usage.acc.clear();
            usage.active_turn = Some(native_turn_id.to_owned());
            usage
                .acc
                .insert(native_turn_id.to_owned(), UsageAcc::default());
        }
    }

    /// Whether a `turn/started` already registered the run's turn while its `turn/start`
    /// waits for the answer.
    pub fn run_registered(&self, run_id: &str) -> bool {
        self.run_native_turn(run_id).is_some()
    }

    /// The running root turn of `run_id`, if Codex started one.
    pub fn run_native_turn(&self, run_id: &str) -> Option<String> {
        self.turns
            .values()
            .find(|t| t.subagent.is_none() && t.run_id.as_deref() == Some(run_id))
            .map(|t| t.native_turn_id.clone())
    }

    /// Whether a root turn on this native thread is running or starting.
    pub fn thread_busy(&self, native_thread_id: &str) -> bool {
        self.pending_turns.contains_key(native_thread_id)
            || self
                .turns
                .values()
                .any(|t| t.native_thread_id == native_thread_id)
    }

    /// The native turn behind a provider turn id, if it is running.
    /// A goal run's later turn answers for its earlier ones.
    pub fn native_turn(&self, provider_turn_id: &str) -> Option<String> {
        self.turns
            .values()
            .find(|t| {
                t.provider_turn_id == provider_turn_id
                    || t.continues.iter().any(|c| c == provider_turn_id)
            })
            .map(|t| t.native_turn_id.clone())
    }

    pub fn mark_interrupting(&mut self, native_turn_id: &str) {
        self.interrupting.insert(native_turn_id.to_owned());
    }

    pub fn is_active(&self, native_turn_id: &str) -> bool {
        self.turns.contains_key(native_turn_id)
    }

    /// Background terminal processes the turn started, for `thread/backgroundTerminals/terminate`.
    pub fn running_processes(&self, native_turn_id: &str) -> Vec<String> {
        self.turns
            .get(native_turn_id)
            .map(|t| {
                t.running_commands
                    .iter()
                    .filter_map(|c| c.process_id.clone())
                    .collect()
            })
            .unwrap_or_default()
    }

    /// The session began to close: the root turns that end from now on end by the close.
    pub fn begin_close(&mut self) {
        self.closing = true;
    }

    /// The background processes a Stop of `native_turn` still has to terminate: those of the
    /// turn while it runs, and those it had when it ended during the Stop.
    pub fn take_stop_processes(&mut self, native_turn: &str) -> Vec<String> {
        let mut processes = self.running_processes(native_turn);
        if let Some(at) = self
            .stop_processes
            .iter()
            .position(|(t, _)| t == native_turn)
            && let Some((_, ended)) = self.stop_processes.remove(at)
        {
            processes.extend(ended);
        }
        processes
    }

    /// The session closed. `shared`: the app-server keeps running for other sessions, so
    /// this session's subagents may still run there. Their child turns stay open and end with
    /// their own `turn/completed` or the process's exit; only the root turns end now. Otherwise
    /// the process ended with the session, and every open turn ends.
    pub fn on_close(&mut self, shared: bool) -> Vec<Out> {
        if !shared {
            return self.on_exit(true, "The session closed.");
        }
        self.pending_turns.clear();
        self.abandoned = None;
        self.settled.clear();
        let mut out = Vec::new();
        // A run held between goal turns settles: its last turn did complete.
        self.settle_goal_holds(&mut out);
        let roots: Vec<String> = self
            .turns
            .iter()
            .filter(|(_, turn)| turn.subagent.is_none())
            .map(|(native, _)| native.clone())
            .collect();
        self.requests.retain(|_, request| {
            self.turns.values().any(|turn| {
                turn.subagent.is_some() && turn.native_thread_id == request.native_thread_id
            })
        });
        for native in roots {
            let now = self.env.now();
            self.finalize(&native, "interrupted", now, None, None, &mut out);
        }
        out
    }

    /// The native threads of subagents still open: a running child turn, or a subagent Codex
    /// announced and has not settled (its first `turn/started` may come later). After a shared
    /// close they keep their route until they end.
    pub fn open_child_threads(&self) -> Vec<String> {
        let mut threads: Vec<String> = self
            .turns
            .values()
            .filter(|turn| turn.subagent.is_some())
            .map(|turn| turn.native_thread_id.clone())
            .chain(self.unsettled_children().cloned())
            .collect();
        threads.sort();
        threads.dedup();
        threads
    }

    /// Background terminals that completed turns in the lineage of `roots` (provider turn ids)
    /// left running (`settledTurns` in a Stop's lineage), as (native thread, process id).
    pub fn settled_processes(&self, roots: &[String]) -> Vec<(String, String)> {
        self.settled
            .iter()
            .filter(|s| {
                roots.contains(&s.turn.provider_turn_id) || self.descends_from(&s.turn, roots)
            })
            .flat_map(|s| {
                s.turn.running_commands.iter().filter_map(|c| {
                    let process = c.process_id.clone()?;
                    Some((s.turn.native_thread_id.clone(), process))
                })
            })
            .collect()
    }

    /// The app-server is gone: every open turn ends. `expected` (a close) ends them as
    /// interrupted, a crash as failed.
    /// The running subagent turns: (native thread, native turn).
    pub fn open_turns(&self) -> Vec<(String, String)> {
        self.turns
            .values()
            .map(|turn| (turn.native_thread_id.clone(), turn.native_turn_id.clone()))
            .collect()
    }

    pub fn open_child_turns(&self) -> Vec<(String, String)> {
        self.turns
            .values()
            .filter(|turn| turn.subagent.is_some())
            .map(|turn| (turn.native_thread_id.clone(), turn.native_turn_id.clone()))
            .collect()
    }

    pub fn on_exit(&mut self, expected: bool, detail: &str) -> Vec<Out> {
        let mut out = Vec::new();
        self.pending_turns.clear();
        self.requests.clear();
        // A process that exited runs no turn; after a close the answer may still come (a
        // shared process), and [`Self::abandoned_start_answered`] stops it then.
        self.abandoned = None;
        self.settled.clear();
        self.settle_goal_holds(&mut out);
        let open: Vec<String> = self.turns.keys().cloned().collect();
        for native in open {
            let now = self.env.now();
            if expected {
                self.finalize(&native, "interrupted", now, None, None, &mut out);
            } else {
                if let Some(turn) = self.turns.get_mut(&native) {
                    turn.latest_failure = Some((
                        detail.to_owned(),
                        Some("codex_process_exited".into()),
                        failure_json(
                            "transport_error",
                            detail,
                            Some("codex_process_exited"),
                            None,
                        ),
                    ));
                }
                self.finalize(&native, "failed", now, Some(detail), None, &mut out);
            }
        }
        // No subagent outlives the process: an announced child whose first turn never came
        // ends too, then the roots that waited for them.
        let status = if expected { "interrupted" } else { "failed" };
        let announced: Vec<String> = self.unsettled_children().cloned().collect();
        for child in announced {
            out.extend(self.end_idle_child(&child, status));
        }
        for (_, terminal) in std::mem::take(&mut self.deferred_terminals) {
            push_event(&mut out, terminal);
        }
        out
    }

    // ---- inbound --------------------------------------------------------------------------

    pub fn handle(&mut self, inbound: Inbound) -> Vec<Out> {
        let mut out = Vec::new();
        if self.abandoned_frame(&inbound, &mut out) {
            return out;
        }
        match inbound {
            Inbound::Notification { method, params } => {
                // Thread-level frames do not adopt: a resumed thread reports the previous
                // turn's token usage before the new turn starts, and that turn id must not
                // bind the new turn (found by the conformance check, `provider_thread_resume`).
                if method != "turn/started" && !method.starts_with("thread/") {
                    self.adopt_pending(&params, &mut out);
                }
                self.notification(&method, &params, &mut out)
            }
            Inbound::Request { id, method, params } => {
                self.adopt_pending(&params, &mut out);
                self.server_request(id, &method, &params, &mut out)
            }
            Inbound::Response { .. } => {}
            Inbound::Invalid(detail) => out.push(Out::Skipped(format!("invalid frame: {detail}"))),
        }
        out
    }

    /// The `turn/start` answer reaches the session on another task, so a frame for the new
    /// turn can arrive first. A frame naming an unknown turn on a thread whose start is in
    /// flight registers that turn, as `turn/started` does (TS waits for the context instead).
    fn adopt_pending(&mut self, p: &Value, out: &mut Vec<Out>) {
        let native_turn = p["turnId"].as_str().or_else(|| p["turn"]["id"].as_str());
        let (Some(native_turn), Some(thread)) = (native_turn, p["threadId"].as_str()) else {
            return;
        };
        // A late frame of an ended turn (the interrupted command's `item/completed` after
        // the next `turn/start` went out) must not become the new turn.
        if self.turns.contains_key(native_turn) || self.ended.iter().any(|t| t == native_turn) {
            return;
        }
        if let Some(pending) = self.pending_turns.remove(thread) {
            let started_at = self.env.now();
            self.register(thread, native_turn, pending, started_at, out);
        }
    }

    fn notification(&mut self, method: &str, p: &Value, out: &mut Vec<Out>) {
        let turn_id = p["turnId"].as_str().unwrap_or_default();
        if matches!(
            method,
            "item/started"
                | "item/completed"
                | "item/agentMessage/delta"
                | "item/reasoning/textDelta"
                | "item/reasoning/summaryTextDelta"
                | "item/plan/delta"
                | "turn/plan/updated"
        ) && let Some(retry) = self.retries.remove(turn_id)
        {
            retry.end("completed", &self.env.now(), None, out);
            if let Some(turn) = self.turns.get_mut(turn_id) {
                turn.recovered_retries += 1;
            }
        }
        match method {
            "turn/started" => {
                let native_turn = p["turn"]["id"].as_str().unwrap_or_default();
                let thread = p["threadId"].as_str().unwrap_or_default();
                if self.turns.contains_key(native_turn) {
                    return;
                }
                let started_at = codex_time(&mut self.env, &p["turn"]["startedAt"]);
                match self.pending_turns.remove(thread) {
                    Some(pending) => self.register(thread, native_turn, pending, started_at, out),
                    None => {
                        if !self.goal_turn_started(thread, native_turn, started_at.clone(), out) {
                            self.child_turn_seen(thread, native_turn, started_at, out);
                        }
                    }
                }
            }
            "turn/completed" => self.turn_completed(p, out),
            "item/started" => self.item_started(turn_id, p, out),
            "item/completed" => self.item_completed(turn_id, p, out),
            "item/agentMessage/delta" => {
                if self.turns.contains_key(turn_id) {
                    self.append(BufKind::Agent, turn_id, p["itemId"].as_str(), &p["delta"]);
                }
            }
            "item/reasoning/summaryTextDelta" => {
                self.append_reasoning(turn_id, p, "summary", &p["summaryIndex"])
            }
            "item/reasoning/textDelta" => {
                self.append_reasoning(turn_id, p, "content", &p["contentIndex"])
            }
            "item/plan/delta" => {
                if self.turns.contains_key(turn_id) {
                    self.append(BufKind::Plan, turn_id, p["itemId"].as_str(), &p["delta"]);
                }
            }
            "item/commandExecution/outputDelta" => {
                // Background commands stream after their turn settled.
                let turn = self.turns.get(turn_id).or_else(|| {
                    self.settled
                        .iter()
                        .find(|s| s.turn.native_turn_id == turn_id)
                        .map(|s| &s.turn)
                });
                if let Some(turn) = turn {
                    let item = p["itemId"].as_str().unwrap_or_default();
                    push_event(
                        out,
                        json!({
                            "type": "command_output.delta",
                            "threadId": turn.thread_id,
                            "itemId": ids::turn_item_from_item(DRIVER, item),
                            "chunk": p["delta"],
                        }),
                    );
                }
            }
            "turn/plan/updated" => self.todo_list(turn_id, p, out),
            "item/autoApprovalReview/completed" => self.auto_review_completed(turn_id, p),
            "thread/tokenUsage/updated" => self.token_usage(turn_id, p, out),
            "thread/settings/updated" => {
                let thread = p["threadId"].as_str().unwrap_or_default().to_owned();
                self.rerouted_threads.remove(&thread);
                let settings = &p["threadSettings"];
                self.update_selection(
                    &thread,
                    &settings["model"],
                    settings.get("effort"),
                    settings.get("serviceTier"),
                    out,
                );
            }
            "model/rerouted" => {
                let thread = p["threadId"].as_str().unwrap_or_default().to_owned();
                if let Some(model) = trimmed(&p["toModel"]) {
                    self.rerouted_turn_models.insert(turn_id.to_owned(), model);
                }
                self.rerouted_threads.insert(thread.clone());
                self.update_selection(&thread, &p["toModel"], None, None, out);
            }
            "mcpServer/startupStatus/updated" => self.mcp_status(p, out),
            // Codex settled the request itself (its turn ended): forget it, so no late answer
            // goes out. TS drops the waiting handler the same way (`releaseResolvedRequest`).
            "serverRequest/resolved" => {
                let thread = p["threadId"].as_str().unwrap_or_default();
                let id = &p["requestId"];
                self.requests
                    .retain(|_, r| !(r.native_id == *id && r.native_thread_id == thread));
            }
            "error" => self.error(turn_id, p, out),
            "thread/goal/updated" | "thread/goal/cleared" => {
                self.goal_notification(method, p, out);
            }
            "thread/closed" => self.thread_closed(p, out),
            "thread/started"
            | "thread/status/changed"
            | "account/updated"
            | "account/rateLimits/updated"
            | "remoteControl/status/changed"
            | "configWarning"
            | "warning"
            | "deprecationNotice"
            | "item/reasoning/summaryPartAdded"
            | "thread/name/updated"
            | "thread/readState/changed"
            | "skills/changed"
            | "hook/started" => {}
            "hook/completed" => self.hook_completed(p),
            other => out.push(Out::Skipped(format!("notification {other}"))),
        }
    }

    fn append(&mut self, kind: BufKind, turn: &str, item: Option<&str>, delta: &Value) {
        let (Some(item), Some(delta)) = (item, delta.as_str()) else {
            return;
        };
        if delta.is_empty() {
            return;
        }
        match self
            .bufs
            .iter_mut()
            .find(|b| b.kind == kind && b.turn == turn && b.item == item)
        {
            Some(buf) => {
                buf.text.push_str(delta);
                buf.dirty = true;
            }
            None => self.bufs.push(Buf {
                kind,
                turn: turn.to_owned(),
                item: item.to_owned(),
                text: delta.to_owned(),
                dirty: true,
            }),
        }
    }

    fn reasoning_key(
        &mut self,
        turn: &str,
        item: &str,
        stream: &'static str,
        index: usize,
    ) -> String {
        let key = json!([turn, item, stream, index]).to_string();
        if !self.reasoning_parts.iter().any(|p| p.key == key) {
            self.reasoning_parts.push(ReasoningPart {
                key: key.clone(),
                turn: turn.to_owned(),
                native_item: item.to_owned(),
                stream,
                index,
            });
        }
        key
    }

    fn append_reasoning(&mut self, turn_id: &str, p: &Value, stream: &'static str, index: &Value) {
        let delta = p["delta"].as_str().unwrap_or_default();
        if !self.turns.contains_key(turn_id) || delta.is_empty() {
            return;
        }
        let item = p["itemId"].as_str().unwrap_or_default();
        let key = self.reasoning_key(turn_id, item, stream, index.as_u64().unwrap_or(0) as usize);
        let now = self.env.now();
        if let Some(turn) = self.turns.get_mut(turn_id) {
            turn.position(&key, now);
        }
        self.append(BufKind::Reasoning, turn_id, Some(&key), &p["delta"]);
    }

    /// Emits a streaming update for every buffer with new text. `plans` also flushes plan
    /// text, which the TS adapter coalesces over 400 ms instead of 50 ms.
    pub fn flush(&mut self, plans: bool) -> Vec<Out> {
        let mut out = Vec::new();
        let dirty: Vec<(BufKind, String, String, String)> = self
            .bufs
            .iter_mut()
            .filter(|b| b.dirty && (plans || b.kind != BufKind::Plan))
            .map(|b| {
                b.dirty = false;
                (b.kind, b.turn.clone(), b.item.clone(), b.text.clone())
            })
            .collect();
        for (kind, turn, item, text) in dirty {
            self.emit_text(kind, &turn, &item, &text, false, &mut out);
        }
        out
    }

    pub fn has_dirty(&self, plans: bool) -> bool {
        self.bufs
            .iter()
            .any(|b| b.dirty && (plans || b.kind != BufKind::Plan))
    }

    /// The coalescer's `complete`: the final text wins over buffered text.
    fn complete_text(
        &mut self,
        kind: BufKind,
        turn: &str,
        item: &str,
        final_text: Option<&str>,
        emit_empty: bool,
        out: &mut Vec<Out>,
    ) -> String {
        let pos = self
            .bufs
            .iter()
            .position(|b| b.kind == kind && b.turn == turn && b.item == item);
        let buffered = pos.map(|i| self.bufs.remove(i).text);
        let text = final_text
            .map(str::to_owned)
            .or(buffered)
            .unwrap_or_default();
        if emit_empty || !text.is_empty() {
            self.emit_text(kind, turn, item, &text, true, out);
        }
        text
    }

    /// The coalescer's `flushTurn`: what is left for a turn goes out completed.
    fn flush_turn(&mut self, turn: &str, out: &mut Vec<Out>) {
        for kind in [BufKind::Agent, BufKind::Reasoning, BufKind::Plan] {
            let mut left = Vec::new();
            self.bufs.retain(|b| {
                let take = b.kind == kind && b.turn == turn;
                if take {
                    left.push((b.item.clone(), b.text.clone()));
                }
                !take
            });
            for (item, text) in left {
                self.emit_text(kind, turn, &item, &text, true, out);
            }
        }
    }

    fn emit_text(
        &mut self,
        kind: BufKind,
        turn_id: &str,
        item: &str,
        text: &str,
        completed: bool,
        out: &mut Vec<Out>,
    ) {
        match kind {
            BufKind::Agent => self.emit_agent(turn_id, item, text, completed, out),
            BufKind::Reasoning => self.emit_reasoning(turn_id, item, text, completed, out),
            BufKind::Plan => self.emit_plan(turn_id, item, text, completed, out),
        }
    }

    fn emit_agent(
        &mut self,
        turn_id: &str,
        item: &str,
        text: &str,
        completed: bool,
        out: &mut Vec<Out>,
    ) {
        let Some(turn) = self.turns.get_mut(turn_id) else {
            return;
        };
        let final_answer = turn.final_answer_ids.iter().any(|i| i == item);
        if final_answer {
            let first = turn.final_answer_ids.first().map(String::as_str);
            let completed_texts = &turn.completed_final_texts;
            let duplicate = completed
                && !completed_texts.is_empty()
                && (text.is_empty() || completed_texts.contains(text));
            let deferred = !completed && (!completed_texts.is_empty() || first != Some(item));
            if duplicate || deferred {
                return;
            }
        }
        let (node, message, turn_item) =
            agent_artifacts(&mut self.env, turn, item, text, completed);
        push_event(out, json!({"type": "node.updated", "node": node}));
        if completed {
            push_event(out, json!({"type": "message.updated", "message": message}));
        }
        push_event(
            out,
            json!({"type": "turn_item.updated", "turnItem": turn_item}),
        );
        if final_answer && completed {
            turn.completed_final_texts.insert(text.to_owned());
        }
    }

    fn emit_reasoning(
        &mut self,
        turn_id: &str,
        key: &str,
        text: &str,
        completed: bool,
        out: &mut Vec<Out>,
    ) {
        let Some(part) = self.reasoning_parts.iter().find(|p| p.key == key).cloned() else {
            return;
        };
        let interrupted = self.ended_unfinished.contains(turn_id);
        let Some(turn) = self.turns.get_mut(turn_id) else {
            return;
        };
        let (mut node, _, mut item) = agent_artifacts(&mut self.env, turn, key, text, completed);
        let native = ref_strong(&part.native_item);
        node["kind"] = json!("reasoning");
        node["nativeItemRef"] = native.clone();
        item["type"] = json!("reasoning");
        item["nativeItemRef"] = native;
        if let Some(object) = item.as_object_mut() {
            object.remove("messageId");
        }
        if interrupted {
            node["status"] = json!("interrupted");
            item["status"] = json!("interrupted");
        }
        push_event(out, json!({"type": "node.updated", "node": node}));
        push_event(out, json!({"type": "turn_item.updated", "turnItem": item}));
    }

    fn emit_plan(
        &mut self,
        turn_id: &str,
        item: &str,
        text: &str,
        completed: bool,
        out: &mut Vec<Out>,
    ) {
        let interrupted = self.ended_unfinished.contains(turn_id);
        let completed = completed && !interrupted;
        let plan_id = self.plan_id(turn_id, item);
        let Some(turn) = self.turns.get_mut(turn_id) else {
            return;
        };
        let now = self.env.now();
        let completed_at = completed.then(|| now.clone());
        let (ordinal, started_at) = turn.position(item, now.clone());
        let node_id = ids::node_from_item(DRIVER, item);
        let status = if completed { "completed" } else { "running" };
        let mut node = node_json(
            turn,
            &node_id,
            "plan",
            status,
            item,
            &started_at,
            completed_at.as_deref(),
        );
        node["runtimeRequestId"] = Value::Null;
        push_event(out, json!({"type": "node.updated", "node": node}));
        push_event(
            out,
            json!({"type": "plan.updated", "plan": {
                "id": plan_id, "threadId": turn.thread_id, "runId": turn.run_id,
                "nodeId": node_id, "kind": "proposed_plan", "status": "active", "markdown": text,
            }}),
        );
        let mut turn_item = item_json(
            turn,
            item,
            &node_id,
            ordinal,
            status,
            &started_at,
            completed_at.as_deref(),
            &now,
        );
        extend(
            &mut turn_item,
            json!({
                "type": "proposed_plan", "planId": plan_id, "markdown": text, "streaming": !completed,
            }),
        );
        push_event(
            out,
            json!({"type": "turn_item.updated", "turnItem": turn_item}),
        );
    }

    fn plan_id(&mut self, turn_id: &str, key: &str) -> String {
        if let Some((_, id)) = self.plan_ids.get(key) {
            return id.clone();
        }
        let Some(turn) = self.turns.get(turn_id) else {
            return String::new();
        };
        let id = ids::plan_id(
            &turn.thread_id,
            turn.run_id.as_deref(),
            DRIVER,
            &self.env.uuid(),
        );
        self.plan_ids
            .insert(key.to_owned(), (turn_id.to_owned(), id.clone()));
        id
    }

    fn item_started(&mut self, turn_id: &str, p: &Value, out: &mut Vec<Out>) {
        let item = &p["item"];
        let id = item["id"].as_str().unwrap_or_default().to_owned();
        let kind = item["type"].as_str().unwrap_or_default();
        let started = ms_time(&mut self.env, &p["startedAtMs"]);
        let Some(turn) = self.turns.get_mut(turn_id) else {
            return;
        };
        match kind {
            "contextCompaction" => {
                turn.running_compactions.push(id.clone());
                let started_ms = started;
                emit_compaction(turn, &id, "running", &started_ms, out);
                return;
            }
            "userMessage" => {
                turn.prompt_pending = false;
                self.child_message(turn_id, item, Some(started), out);
                return;
            }
            "subAgentActivity" => {
                self.subagent_item_started(turn_id, item, out);
                return;
            }
            _ => {}
        }
        if kind != "reasoning" {
            turn.position(&id, started);
        }
        match kind {
            "fileChange" => {
                let kinds: Map<String, Value> = item["changes"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|c| Some((c["path"].as_str()?.to_owned(), c["kind"].clone())))
                    .collect();
                turn.file_change_kinds.insert(id, Value::Object(kinds));
            }
            "agentMessage" => {
                let phase = item["phase"].as_str();
                if let Some(phase) = phase {
                    turn.message_phases.insert(id.clone(), phase.to_owned());
                }
                if item["delivery"] == "async" {
                    turn.async_message_ids.insert(id.clone());
                }
                if phase.is_none_or(|p| p == "final_answer") && !turn.final_answer_ids.contains(&id)
                {
                    turn.final_answer_ids.push(id);
                }
            }
            "commandExecution" => {
                if !item_status(&item["status"]).2 {
                    turn.running_commands.retain(|c| c.id != id);
                    turn.running_commands.push(RunningCommand {
                        id: id.clone(),
                        command: item["command"].as_str().unwrap_or_default().to_owned(),
                        output: item["aggregatedOutput"].as_str().map(str::to_owned),
                        process_id: item["processId"].as_str().map(str::to_owned),
                    });
                }
                command_artifacts(&mut self.env, turn, item, out);
                self.report_progress(turn_id, item["command"].as_str(), out);
            }
            "mcpToolCall" | "dynamicToolCall" => {
                if !item_status(&item["status"]).2 {
                    turn.running_tools.retain(|t| t["id"] != item["id"]);
                    turn.running_tools.push(item.clone());
                }
                let (node, turn_item) = tool_rows(&mut self.env, turn, item, None);
                let line = turn_item["toolName"].as_str().map(str::to_owned);
                push_event(out, json!({"type": "node.updated", "node": node}));
                push_event(
                    out,
                    json!({"type": "turn_item.updated", "turnItem": turn_item}),
                );
                self.report_progress(turn_id, line.as_deref(), out);
            }
            "webSearch" => web_search_artifacts(&mut self.env, turn, item, false, out),
            // A collab call only takes its place among the turn's items when it starts.
            "reasoning" | "plan" | "collabAgentToolCall" => {}
            other => out.push(Out::Skipped(format!("item {other}"))),
        }
    }

    fn item_completed(&mut self, turn_id: &str, p: &Value, out: &mut Vec<Out>) {
        let item = &p["item"];
        let id = item["id"].as_str().unwrap_or_default().to_owned();
        let kind = item["type"].as_str().unwrap_or_default();
        if kind == "userMessage"
            && let Some(turn) = self.turns.get_mut(turn_id)
        {
            turn.prompt_pending = false;
        }
        if kind == "subAgentActivity" || kind == "collabAgentToolCall" {
            self.subagent_item_completed(turn_id, item, out);
            return;
        }
        if !self.turns.contains_key(turn_id) {
            if kind == "commandExecution" {
                self.settled_command_completed(turn_id, item, out);
            }
            return;
        }
        match kind {
            "reasoning" => {
                for stream in ["summary", "content"] {
                    for (index, _) in item[stream].as_array().into_iter().flatten().enumerate() {
                        self.reasoning_key(turn_id, &id, stream, index);
                    }
                }
                let parts: Vec<ReasoningPart> = self
                    .reasoning_parts
                    .iter()
                    .filter(|p| p.turn == turn_id && p.native_item == id)
                    .cloned()
                    .collect();
                for part in parts {
                    let final_text = item[part.stream][part.index]
                        .as_str()
                        .filter(|s| !s.is_empty());
                    self.complete_text(
                        BufKind::Reasoning,
                        turn_id,
                        &part.key,
                        final_text,
                        false,
                        out,
                    );
                    self.reasoning_parts.retain(|p| p.key != part.key);
                }
            }
            "agentMessage" => {
                if item["delivery"] == "async"
                    && let Some(qs) = item["questions"].as_array().filter(|q| !q.is_empty())
                {
                    let Some(turn) = self.turns.get_mut(turn_id) else {
                        return;
                    };
                    let questions: Vec<_> = qs
                        .iter()
                        .enumerate()
                        .map(|(i, q)| {
                            let options: Vec<_> = q["options"]
                                .as_array()
                                .into_iter()
                                .flatten()
                                .map(|label| json!({"label":label}))
                                .collect();
                            json!({"id":i.to_string(),"question":q["title"],"options":options})
                        })
                        .collect();
                    let native = format!("async:{id}");
                    let request_id = ids::runtime_request_id(
                        DRIVER,
                        &turn.provider_turn_id,
                        &native,
                        &self.env.uuid(),
                    );
                    let (node, mut item, mut request) = user_input_artifacts(
                        turn,
                        &id,
                        &native,
                        &request_id,
                        &json!(questions),
                        &Value::Null,
                        &self.env.now(),
                    );
                    item["responseMode"] = json!("message");
                    request["responseCapability"] = json!({"type":"message"});
                    turn.final_answer_ids.retain(|key| key != &id);
                    self.bufs
                        .retain(|buf| !(buf.turn == turn_id && buf.item == id));
                    push_event(out, json!({"type":"node.updated","node":node}));
                    push_event(out, json!({"type":"turn_item.updated","turnItem":item}));
                    push_event(
                        out,
                        json!({"type":"runtime_request.updated","threadId":turn.thread_id,"runtimeRequest":request}),
                    );
                    return;
                }

                let phase = item["phase"].as_str();
                let final_answer = phase.is_none_or(|p| p == "final_answer");
                if let Some(turn) = self.turns.get_mut(turn_id) {
                    if let Some(phase) = phase {
                        turn.message_phases.insert(id.clone(), phase.to_owned());
                    }
                    if item["delivery"] == "async" {
                        turn.async_message_ids.insert(id.clone());
                    }
                    if final_answer && !turn.final_answer_ids.contains(&id) {
                        turn.final_answer_ids.push(id.clone());
                    }
                }
                let text = item["text"].as_str().unwrap_or_default().to_owned();
                let emitted = self.turns.get(turn_id).is_some_and(|t| {
                    !final_answer
                        || t.completed_final_texts.is_empty()
                        || (!text.is_empty() && !t.completed_final_texts.contains(&text))
                });
                self.complete_text(BufKind::Agent, turn_id, &id, Some(&text), true, out);
                if let Some(turn) = self.turns.get_mut(turn_id) {
                    turn.final_answer_ids.retain(|i| *i != id);
                }
                if emitted && final_answer {
                    self.child_result(turn_id, &text, out);
                }
            }
            "plan" => {
                let text = item["text"].as_str().filter(|t| !t.is_empty());
                self.complete_text(BufKind::Plan, turn_id, &id, text, true, out);
            }
            _ => {
                let completed = ms_time(&mut self.env, &p["completedAtMs"]);
                let Some(turn) = self.turns.get_mut(turn_id) else {
                    return;
                };
                match kind {
                    "contextCompaction" => {
                        turn.running_compactions.retain(|c| *c != id);
                        emit_compaction(turn, &id, "completed", &completed, out);
                    }
                    "commandExecution" => {
                        turn.running_commands.retain(|c| c.id != id);
                        command_artifacts(&mut self.env, turn, item, out);
                    }
                    "mcpToolCall" | "dynamicToolCall" => {
                        turn.running_tools.retain(|t| t["id"] != item["id"]);
                        let start = out.len();
                        tool_artifacts(&mut self.env, turn, item, None, out);
                        let uri = item
                            .pointer("/mcpAppUi/resourceUri")
                            .or_else(|| item.get("mcpAppResourceUri"))
                            .or_else(|| item.pointer("/appContext/resourceUri"))
                            .and_then(Value::as_str);
                        if kind == "mcpToolCall"
                            && item.get("result").is_some_and(|v| !v.is_null())
                            && item.get("error").is_none_or(Value::is_null)
                            && let Some(uri) = uri.filter(|uri| uri.starts_with("ui://"))
                        {
                            for output in out.iter_mut().skip(start) {
                                if let Out::Event(ProviderEvent::TurnItemUpdated { turn_item }) =
                                    output
                                {
                                    *output = Out::Event(ProviderEvent::McpAppCapture {
                                        turn_item: turn_item.clone(),
                                        source: conn_provider::mcp_apps::Source {
                                            server: item
                                                .get("server")
                                                .and_then(Value::as_str)
                                                .unwrap_or_default()
                                                .into(),
                                            tool: item
                                                .get("tool")
                                                .and_then(Value::as_str)
                                                .unwrap_or_default()
                                                .into(),
                                            resource_uri: uri.into(),
                                        },
                                    });
                                }
                            }
                        }
                    }
                    "fileChange" => {
                        turn.file_change_kinds.remove(&id);
                        file_change_artifacts(&mut self.env, turn, item, out);
                    }
                    "webSearch" => web_search_artifacts(&mut self.env, turn, item, true, out),
                    "imageView" => {
                        let path = item["path"].clone();
                        let tool = json!({
                            "type": "dynamicToolCall", "id": id, "tool": "view_image",
                            "arguments": {"path": path}, "status": "completed",
                        });
                        tool_artifacts(&mut self.env, turn, &tool, Some(path), out);
                    }
                    "userMessage" => self.child_message(turn_id, item, None, out),
                    other => out.push(Out::Skipped(format!("item {other}"))),
                }
            }
        }
    }

    fn todo_list(&mut self, turn_id: &str, p: &Value, out: &mut Vec<Out>) {
        if !self.turns.contains_key(turn_id) {
            return;
        }
        let native_item = format!("turn-plan:{turn_id}");
        let plan_id = self.plan_id(turn_id, &native_item);
        let steps: Vec<Value> = p["plan"]
            .as_array()
            .into_iter()
            .flatten()
            .enumerate()
            .map(|(i, step)| {
                let text = trimmed(&step["step"]).unwrap_or_else(|| format!("Step {}", i + 1));
                let status = match step["status"].as_str() {
                    Some("completed") => "completed",
                    Some("inProgress") => "running",
                    _ => "pending",
                };
                json!({"id": format!("step-{}", i + 1), "text": text, "status": status})
            })
            .collect();
        let explanation = trimmed(&p["explanation"]);
        let Some(turn) = self.turns.get_mut(turn_id) else {
            return;
        };
        let now = self.env.now();
        let (ordinal, started_at) = turn.position(&native_item, now.clone());
        let node_id = ids::node_from_item(DRIVER, &native_item);
        // Each update is a complete snapshot and nothing later completes it (T3 #22617).
        let node = node_json(
            turn,
            &node_id,
            "todo_list",
            "completed",
            &native_item,
            &started_at,
            Some(&now),
        );
        let mut plan = json!({
            "id": plan_id, "threadId": turn.thread_id, "runId": turn.run_id, "nodeId": node_id,
            "kind": "todo_list", "status": "active", "steps": steps,
        });
        let mut turn_item = item_json(
            turn,
            &native_item,
            &node_id,
            ordinal,
            "completed",
            &started_at,
            Some(&now),
            &now,
        );
        extend(
            &mut turn_item,
            json!({"type": "todo_list", "planId": plan_id, "steps": steps}),
        );
        if let Some(explanation) = explanation {
            plan["explanation"] = json!(explanation);
            turn_item["explanation"] = json!(explanation);
        }
        push_event(out, json!({"type": "node.updated", "node": node}));
        push_event(out, json!({"type": "plan.updated", "plan": plan}));
        push_event(
            out,
            json!({"type": "turn_item.updated", "turnItem": turn_item}),
        );
    }

    /// After a rollback the thread's usage totals start over (`turnTokenUsageByThread`).
    pub fn forget_usage(&mut self, native_thread_id: &str) {
        self.usage.remove(native_thread_id);
    }

    fn token_usage(&mut self, turn_id: &str, p: &Value, out: &mut Vec<Out>) {
        let thread = p["threadId"].as_str().unwrap_or_default();
        let usage = &p["tokenUsage"];
        accumulate_usage(
            self.usage.entry(thread.to_owned()).or_default(),
            turn_id,
            usage,
        );
        let now = self.env.now();
        let Some(turn) = self.turns.get(turn_id) else {
            return;
        };
        let last = &usage["last"];
        let n = |v: &Value| v.as_i64().unwrap_or(0).max(0);
        let mut provider_turn = provider_turn_json(turn, "running", None);
        provider_turn["tokenUsage"] = json!({
            "usedTokens": n(&last["totalTokens"]),
            "maxTokens": usage["modelContextWindow"],
            "inputTokens": n(&last["inputTokens"]),
            "cachedInputTokens": n(&last["cachedInputTokens"]),
            "outputTokens": n(&last["outputTokens"]),
            "reasoningOutputTokens": n(&last["reasoningOutputTokens"]),
            "updatedAt": now,
        });
        push_event(
            out,
            json!({"type": "provider_turn.updated", "threadId": turn.thread_id, "providerTurn": provider_turn}),
        );
    }

    fn mcp_status(&mut self, p: &Value, out: &mut Vec<Out>) {
        let Some(thread) = p["threadId"].as_str() else {
            return;
        };
        let name = p["name"].as_str().unwrap_or_default().to_owned();
        let failures = self.mcp_failures.entry(thread.to_owned()).or_default();
        failures.retain(|(n, _, _)| *n != name);
        if p["status"] != "failed" {
            if failures.is_empty() {
                self.mcp_failures.remove(thread);
            }
            return;
        }
        let message =
            trimmed(&p["error"]).unwrap_or_else(|| format!("MCP server {name} failed to start."));
        let sign_in =
            p["failureReason"] == "reauthenticationRequired" || message.contains("mcp login");
        failures.push((name, message, sign_in));
        let active = self
            .turns
            .values()
            .find(|t| t.native_thread_id == thread)
            .map(|t| t.native_turn_id.clone());
        if let Some(native) = active {
            self.emit_mcp_failures(&native, out);
        }
    }

    fn emit_mcp_failures(&mut self, native_turn: &str, out: &mut Vec<Out>) {
        let Some(turn) = self.turns.get_mut(native_turn) else {
            return;
        };
        let Some(failures) = self.mcp_failures.remove(&turn.native_thread_id) else {
            return;
        };
        for (name, message, sign_in) in failures {
            let item = format!("mcp-startup-failed:{}:{name}", turn.provider_turn_id);
            let now = self.env.now();
            let (ordinal, started_at) = turn.position(&item, now);
            let mut turn_item = item_json(
                turn,
                &item,
                &turn.root_node_id.clone(),
                ordinal,
                "completed",
                &started_at,
                Some(&started_at),
                &started_at,
            );
            turn_item["nativeItemRef"]["strength"] = json!("weak");
            extend(
                &mut turn_item,
                json!({
                    "type": "system_notice", "title": format!("MCP server {name} failed to start"),
                    "message": message,
                }),
            );
            if sign_in {
                turn_item["mcpSignIn"] = json!({"server":name});
            }
            push_event(
                out,
                json!({"type": "turn_item.updated", "turnItem": turn_item}),
            );
        }
    }

    pub fn forget_account(&mut self) {
        self.limit_reset = None;
        self.limited_item = None;
    }

    pub fn update_reset(&mut self, reset: Option<String>) -> Vec<Out> {
        self.limit_reset = reset.clone();
        let mut out = Vec::new();
        if let Some(reset) = reset
            && let Some(mut item) = self.limited_item.take()
        {
            item["failure"]["resetAt"] = json!(reset);
            item["updatedAt"] = json!(self.env.now());
            push_event(
                &mut out,
                json!({"type":"turn_item.updated","turnItem":item}),
            );
        }
        out
    }

    pub fn retry_deadline(&self) -> Option<tokio::time::Instant> {
        self.retries.values().map(|retry| retry.deadline).min()
    }

    pub fn expire_retries(&mut self, now: tokio::time::Instant) -> Vec<Out> {
        let expired: Vec<_> = self
            .retries
            .iter()
            .filter(|(_, retry)| retry.deadline <= now)
            .map(|(id, _)| id.clone())
            .collect();
        let mut out = Vec::new();
        for id in expired {
            let Some(error) = self.retries.get(&id).map(|retry| retry.error.clone()) else {
                continue;
            };
            let Some(turn) = self.turns.get_mut(&id) else {
                continue;
            };
            let info = &error["codexErrorInfo"];
            let code = error_info_code(info);
            let message = error["message"]
                .as_str()
                .unwrap_or("Codex stopped making progress during a retry.");
            turn.latest_failure = Some((
                message.to_owned(),
                code,
                retries::retry_failure(&error, false),
            ));
            let thread = turn.native_thread_id.clone();
            let at = self.env.now();
            self.finalize(
                &id,
                "failed",
                at,
                Some(message),
                Some(info.clone()),
                &mut out,
            );
            out.push(Out::InterruptAbandoned { thread, turn: id });
        }
        out
    }

    pub fn overloaded(&self, native: &str, run: &str, code: &Value) -> bool {
        !self.closing
            && !self.interrupting.contains(native)
            && self.turns.get(native).is_some_and(|turn| {
                turn.subagent.is_none()
                    && turn.run_id.as_deref() == Some(run)
                    && error_info_code(code)
                        .or_else(|| turn.latest_failure.as_ref().and_then(|(_, c, _)| c.clone()))
                        .as_deref()
                        == Some("serverOverloaded")
            })
    }

    pub fn hand_over_capacity(
        &mut self,
        old: &str,
        completion: &Value,
        thread: &str,
        input: &TurnInput,
        result: &Value,
    ) -> Vec<Out> {
        let mut earlier = self
            .turns
            .get(old)
            .map(|t| t.continues.clone())
            .unwrap_or_default();
        earlier.push(ids::provider_turn_id(DRIVER, old));
        let mut out = Vec::new();
        self.turn_completed(completion, &mut out);
        out.retain(|o| !matches!(o, Out::Event(ProviderEvent::TurnTerminal(_))));
        self.begin_turn(thread, input);
        out.extend(self.turn_start_result(thread, result));
        if let Some(next) = result["turn"]["id"]
            .as_str()
            .and_then(|id| self.turns.get_mut(id))
        {
            next.continues = earlier;
        }
        out
    }

    pub fn capacity_failed(&mut self, completion: &Value) -> Vec<Out> {
        let mut out = Vec::new();
        self.turn_completed(completion, &mut out);
        out
    }

    pub fn may_have_usage_limit(&self, native: &str, info: &Value) -> bool {
        usage_limit(error_info_code(info).as_deref(), info)
            || self
                .turns
                .get(native)
                .and_then(|t| t.latest_failure.as_ref())
                .is_some_and(|(_, _, f)| f["class"] == "usage_limit")
    }

    fn error(&mut self, turn_id: &str, p: &Value, out: &mut Vec<Out>) {
        let Some(turn) = self.turns.get_mut(turn_id) else {
            return;
        };
        if p["willRetry"] == true {
            let at = self.env.now();
            self.retries
                .entry(turn_id.to_owned())
                .or_insert_with(|| retries::Retry::new(turn, &at))
                .notice(&p["error"], &at, out);
            return;
        }
        let error = &p["error"];
        let code = error_info_code(&error["codexErrorInfo"]);
        let message = error["message"].as_str().unwrap_or_default().to_owned();
        let shown = trimmed(&error["additionalDetails"]).unwrap_or_else(|| message.clone());
        let class = if usage_limit(code.as_deref(), &error["codexErrorInfo"]) {
            "usage_limit"
        } else {
            "provider_error"
        };
        turn.latest_failure = Some((
            message,
            code.clone(),
            failure_json(class, &shown, code.as_deref(), None),
        ));
    }

    /// `hook/completed` that stopped a turn: its stop entries become the turn's reason, on
    /// the turn and thread it names (T3's `hook/completed` handler).
    fn hook_completed(&mut self, p: &Value) {
        let run = &p["run"];
        if run["status"] != "stopped" {
            return;
        }
        let (Some(turn_id), Some(thread)) = (p["turnId"].as_str(), p["threadId"].as_str()) else {
            return;
        };
        let Some(turn) = self.turns.get_mut(turn_id) else {
            return;
        };
        if turn.native_thread_id != thread {
            return;
        }
        let reason = run["entries"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|entry| entry["kind"] == "stop")
            .filter_map(|entry| entry["text"].as_str().map(conn_support::text::js_trim))
            .filter(|text| !text.is_empty())
            .collect::<Vec<_>>()
            .join("\n");
        if reason.is_empty() {
            return;
        }
        let source = run["source"]
            .as_str()
            .map(|s| format!(" ({s})"))
            .unwrap_or_default();
        let event = run["eventName"].as_str().unwrap_or_default();
        turn.hook_stop_reason = Some(format!("{event} hook{source}: {reason}"));
    }

    fn turn_completed(&mut self, p: &Value, out: &mut Vec<Out>) {
        let native = p["turn"]["id"].as_str().unwrap_or_default().to_owned();
        if !self.turns.contains_key(&native) {
            return;
        }
        let mut status = match p["turn"]["status"].as_str() {
            Some("interrupted") => "interrupted",
            Some("failed") => "failed",
            Some("completed") => "completed",
            _ => "running",
        };
        if status == "interrupted"
            && let Some(turn) = self.turns.get_mut(&native)
        {
            turn.prompt_dropped = turn.prompt_pending
                && !p["turn"]["items"]
                    .as_array()
                    .is_some_and(|items| items.iter().any(|item| item["type"] == "userMessage"));
        }
        if status == "completed" && self.interrupting.contains(&native) {
            status = "interrupted";
        }
        let completed_at = codex_time(&mut self.env, &p["turn"]["completedAt"]);
        let error = &p["turn"]["error"];
        let message = error["message"].as_str();
        let info = (!error["codexErrorInfo"].is_null()).then(|| error["codexErrorInfo"].clone());
        self.finalize(&native, status, completed_at, message, info, out);
        self.interrupting.remove(&native);
    }

    /// `finalizeCodexTurn` for a root turn.
    fn finalize(
        &mut self,
        native: &str,
        status: &str,
        completed_at: String,
        failure_message: Option<&str>,
        failure_info: Option<Value>,
        out: &mut Vec<Out>,
    ) {
        if !self.turns.contains_key(native) {
            return;
        }
        if status != "completed" {
            self.ended_unfinished.insert(native.to_owned());
            if !self.stopped(native) {
                self.stopped.push_back(native.to_owned());
                while self.stopped.len() > STOPPED_TURNS_KEPT {
                    self.stopped.pop_front();
                }
            }
        }
        self.flush_turn(native, out);
        self.reasoning_parts.retain(|p| p.turn != native);
        let terminal_status = match status {
            "completed" | "interrupted" | "failed" | "cancelled" => status,
            _ => "failed",
        };
        let model = self.reported_model(native);
        let Some(mut turn) = self.turns.remove(native) else {
            return;
        };
        // A Stop settling this turn still terminates the processes it leaves running.
        if self.interrupting.contains(native) {
            let processes: Vec<String> = turn
                .running_commands
                .iter()
                .filter_map(|c| c.process_id.clone())
                .collect();
            if !processes.is_empty() {
                if self.stop_processes.len() >= STOP_PROCESS_TURNS_KEPT {
                    self.stop_processes.pop_front();
                }
                self.stop_processes
                    .push_back((native.to_owned(), processes));
            }
        }
        for id in std::mem::take(&mut turn.running_compactions) {
            emit_compaction(&mut turn, &id, terminal_status, &completed_at, out);
        }
        let usage = complete_usage(
            self.usage.entry(turn.native_thread_id.clone()).or_default(),
            native,
            status == "completed",
            model.as_deref(),
        );
        let mut provider_turn = provider_turn_json(&turn, status, Some(&completed_at));
        if turn.prompt_dropped {
            provider_turn["promptDropped"] = json!(true);
        }
        provider_turn["turnTokenUsage"] = usage;
        if let Some(model) = &model {
            provider_turn["model"] = json!(model);
        }
        let completed_row = json!({"type": "provider_turn.updated", "threadId": turn.thread_id, "providerTurn": provider_turn});
        // `holdsForGoal`: a goal keeps the run open for the turn Codex continues with; the
        // completed row and the terminal wait for it.
        let holds_for_goal = turn.subagent.is_none()
            && status == "completed"
            && self.goal_drives(&turn.native_thread_id);
        if !holds_for_goal {
            push_event(out, completed_row.clone());
        }
        if let Some(child) = turn.subagent.clone() {
            self.finish_child(&turn, &child, status, &completed_at, out);
        }
        if status == "interrupted" || status == "failed" {
            for command in std::mem::take(&mut turn.running_commands) {
                terminal_command(&mut turn, &command, status, &completed_at, out);
            }
        }
        let tool_status = if status == "interrupted" || status == "failed" {
            status
        } else {
            "cancelled"
        };
        let include_persistent = tool_status != "cancelled";
        for tool in std::mem::take(&mut turn.running_tools) {
            if !include_persistent && tool["arguments"]["persistent"] == true {
                continue;
            }
            let mut tool = tool.clone();
            tool["status"] = json!("completed");
            let (mut node, mut turn_item) = tool_rows(&mut self.env, &mut turn, &tool, None);
            node["status"] = json!(tool_status);
            node["completedAt"] = json!(completed_at);
            turn_item["status"] = json!(tool_status);
            turn_item["completedAt"] = json!(completed_at);
            turn_item["updatedAt"] = json!(completed_at);
            push_event(out, json!({"type": "node.updated", "node": node}));
            push_event(
                out,
                json!({"type": "turn_item.updated", "turnItem": turn_item}),
            );
        }
        let mut failure = (terminal_status == "failed").then(|| {
            let code = failure_info.as_ref().and_then(error_info_code);
            let class = if usage_limit(
                code.as_deref(),
                failure_info.as_ref().unwrap_or(&Value::Null),
            ) {
                "usage_limit"
            } else {
                "provider_error"
            };
            match &turn.latest_failure {
                Some((native_message, native_code, failure))
                    if failure_message.is_none_or(|m| m == native_message)
                        && (code.is_none() || code == *native_code) =>
                {
                    failure.clone()
                }
                _ => failure_json(class, failure_message.unwrap_or(""), code.as_deref(), None),
            }
        });
        if let Some(failure) = &mut failure
            && failure["class"] == "usage_limit"
        {
            let shared = failure["code"]
                .as_str()
                .is_some_and(|c| c.starts_with("subscription_sharing_"));
            if !shared
                && let Some(reset) = self.limit_reset.clone().or_else(|| {
                    rate_limits::message_reset(
                        failure["message"].as_str()?,
                        &completed_at,
                        self.time_zone.as_deref(),
                    )
                })
            {
                failure["resetAt"] = json!(reset);
            }
            let key = format!("terminal-failure:{}", turn.provider_turn_id);
            let (ordinal, _) = turn.position(&key, completed_at.clone());
            let mut item = item_json(
                &turn,
                &key,
                &turn.root_node_id,
                ordinal,
                "failed",
                &completed_at,
                Some(&completed_at),
                &completed_at,
            );
            extend(
                &mut item,
                json!({"type":"error","title":"Usage limit reached","nativeItemRef":null,"failure":failure}),
            );
            if let Some(run) = &turn.run_id {
                // The engine writes this row when it settles the run. A later account
                // update changes that same error so its queue can resume exactly once.
                if !shared && failure["resetAt"].is_null() {
                    item["id"] = json!(format!("turn-item:{run}:error"));
                    self.limited_item = Some(item);
                }
            } else {
                push_event(out, json!({"type":"turn_item.updated","turnItem":item}));
            }
        }
        if let Some(retry) = self.retries.remove(native) {
            retry.end(terminal_status, &completed_at, failure.as_ref(), out);
        }
        // The turn is gone: drop what was kept for it.
        self.ended_unfinished.remove(native);
        self.interrupting.remove(native);
        self.rerouted_turn_models.remove(native);
        self.plan_ids.retain(|_, (turn_id, _)| turn_id != native);
        self.ended.push_back(native.to_owned());
        while self.ended.len() > ENDED_TURNS_KEPT {
            self.ended.pop_front();
        }
        // A child's turn ends on its own thread; only a root turn ends the engine's run.
        if turn.subagent.is_none() {
            let mut terminal = json!({
                "type": "turn.terminal",
                "providerThreadId": turn.provider_thread_id,
                "providerTurnId": turn.provider_turn_id,
                "runOrdinal": turn.run_ordinal,
                "status": terminal_status,
                "failure": failure,
                "threadDisposition": "reusable",
            });
            if self.closing {
                terminal["cause"] = json!("sessionClosed");
            }
            // T3's failed terminal carries no reason.
            if terminal_status != "failed"
                && let Some(reason) = &turn.hook_stop_reason
            {
                terminal["reason"] = json!(reason);
            }
            // `emitOrDeferRootTerminal`: a failed root leaves its running descendants working
            // and settles without them; an interrupted one waits for them, as Stop ends the
            // whole lineage.
            let mut roots = vec![turn.provider_turn_id.clone()];
            roots.extend(turn.continues.iter().cloned());
            let descendants = !self.lineage(&roots).is_empty();
            if descendants && terminal_status == "failed" {
                terminal["childTurnsContinue"] = json!(true);
                push_event(out, terminal);
            } else if descendants && terminal_status != "completed" {
                self.deferred_terminals.push_back((roots, terminal));
            } else if holds_for_goal {
                self.hold_goal(&turn, completed_row, terminal, out);
            } else {
                push_event(out, terminal);
            }
        } else {
            self.flush_ready_terminals(out);
        }
        // `retainSettledContext`: a completed turn stays while its background commands run, so
        // their output and end still show, and a root turn's ending command wakes the agent.
        if status == "completed" && !turn.running_commands.is_empty() {
            if self.settled.len() >= SETTLED_TURNS_KEPT {
                self.settled.pop_front();
            }
            self.settled.push_back(Settled {
                turn,
                offered: Vec::new(),
                unknown_outcome: Default::default(),
            });
        }
    }

    /// `flushReadyRootTerminals`: deferred root terminals whose descendants all ended.
    fn flush_ready_terminals(&mut self, out: &mut Vec<Out>) {
        let mut waiting = VecDeque::with_capacity(self.deferred_terminals.len());
        for (roots, terminal) in std::mem::take(&mut self.deferred_terminals) {
            if self.lineage(&roots).is_empty() {
                push_event(out, terminal);
            } else {
                waiting.push_back((roots, terminal));
            }
        }
        self.deferred_terminals = waiting;
    }

    /// A command of a settled turn ended (`item/completed` with `settled`): its rows, and for
    /// a root turn the continuation (`codexBackgroundCommandDetail`), once per command, unless
    /// the turn is being stopped. The turn is forgotten once no command runs.
    fn auto_review_completed(&mut self, turn_id: &str, p: &Value) {
        let (Some(target), Some(rationale)) = (
            p["targetItemId"].as_str(),
            trimmed(&p["review"]["rationale"]),
        ) else {
            return;
        };
        if p["review"]["status"] != "denied" || target.is_empty() {
            return;
        }
        let turn = match self.turns.get_mut(turn_id) {
            Some(turn) => turn,
            None => match self
                .settled
                .iter_mut()
                .find(|s| s.turn.native_turn_id == turn_id)
            {
                Some(settled) => &mut settled.turn,
                None => return,
            },
        };
        turn.auto_review_denials.insert(
            target.to_owned(),
            format!("Auto-review denied this command: {rationale}"),
        );
    }

    fn settled_command_completed(&mut self, turn_id: &str, item: &Value, out: &mut Vec<Out>) {
        let Some(at) = self
            .settled
            .iter()
            .position(|s| s.turn.native_turn_id == turn_id)
        else {
            return;
        };
        let interrupting = self.interrupting.contains(turn_id);
        let id = item["id"].as_str().unwrap_or_default().to_owned();
        let Some(settled) = self.settled.get_mut(at) else {
            return;
        };
        settled.unknown_outcome.remove(&id);
        settled.turn.running_commands.retain(|c| c.id != id);
        command_artifacts(&mut self.env, &mut settled.turn, item, out);
        if settled.turn.subagent.is_none() && !interrupting && !settled.offered.contains(&id) {
            settled.offered.push(id);
            let command = item["command"].as_str().unwrap_or_default();
            let exit_code = item["exitCode"].as_i64();
            let outcome = match (exit_code, item["exitCode"].is_null()) {
                (Some(0), _) => "completed",
                (_, true) => "unknown",
                _ => "failed",
            };
            let mut notice = notification::background_work_notification(&[Work {
                kind: WorkKind::Command,
                label: Some(command.to_owned()),
                outcome,
                child_thread_id: None,
                exit_code,
            }])
            .unwrap_or(Value::Null);
            notice["detail"] = json!(command);
            let turn = &settled.turn;
            out.push(Out::Event(ProviderEvent::ContinuationRequested(
                ContinuationRequest {
                    thread_id: turn.thread_id.as_str().into(),
                    provider_thread_id: turn.provider_thread_id.as_str().into(),
                    detail: Some(background_command_detail(item)),
                    notification: Some(notice),
                    delivery: Some("message_text".into()),
                },
            )));
        }
        if settled.turn.running_commands.is_empty() && settled.unknown_outcome.is_empty() {
            self.settled.remove(at);
        }
    }

    pub fn needs_terminal_list(&self, turn: &str) -> bool {
        self.settled
            .iter()
            .any(|s| s.turn.native_turn_id == turn && !s.turn.running_commands.is_empty())
    }

    pub fn reconcile_terminals(&mut self, native_turn: &str, live: &HashSet<String>) -> Vec<Out> {
        let claimed: HashSet<_> = self
            .turns
            .values()
            .chain(self.settled.iter().map(|s| &s.turn))
            .flat_map(|t| &t.running_commands)
            .filter_map(|c| c.process_id.clone())
            .collect();
        let unclaimed = live.iter().any(|id| !claimed.contains(id));
        let mut out = Vec::new();
        let now = self.env.now();
        if let Some(s) = self
            .settled
            .iter_mut()
            .find(|s| s.turn.native_turn_id == native_turn)
        {
            for cmd in std::mem::take(&mut s.turn.running_commands) {
                if cmd
                    .process_id
                    .as_ref()
                    .map_or(unclaimed, |id| live.contains(id))
                {
                    s.turn.running_commands.push(cmd);
                } else {
                    s.unknown_outcome.insert(cmd.id.clone());
                    terminal_command(&mut s.turn, &cmd, "cancelled", &now, &mut out);
                }
            }
        }
        out
    }

    pub fn idle_targets(&self, root: &str) -> Vec<(String, String, String, Option<String>)> {
        let roots: Vec<_> = self
            .settled
            .iter()
            .filter(|s| s.turn.native_thread_id == root)
            .map(|s| s.turn.provider_turn_id.clone())
            .collect();
        self.settled
            .iter()
            .filter(|s| s.turn.native_thread_id == root || self.descends_from(&s.turn, &roots))
            .flat_map(|s| {
                s.turn.running_commands.iter().map(|c| {
                    (
                        s.turn.native_thread_id.clone(),
                        s.turn.native_turn_id.clone(),
                        c.id.clone(),
                        c.process_id.clone(),
                    )
                })
            })
            .collect()
    }

    pub fn stopped_command(&mut self, native: &str, id: &str) -> Vec<Out> {
        let mut out = Vec::new();
        let now = self.env.now();
        if let Some(s) = self
            .settled
            .iter_mut()
            .find(|s| s.turn.native_turn_id == native)
            && let Some(pos) = s.turn.running_commands.iter().position(|c| c.id == id)
        {
            let cmd = s.turn.running_commands.remove(pos);
            terminal_command(&mut s.turn, &cmd, "interrupted", &now, &mut out);
        }
        self.settled
            .retain(|s| !s.turn.running_commands.is_empty() || !s.unknown_outcome.is_empty());
        out
    }

    /// `thread/closed`: a settled turn's commands on that thread end as interrupted.
    fn thread_closed(&mut self, p: &Value, out: &mut Vec<Out>) {
        let Some(thread) = p["threadId"].as_str() else {
            return;
        };
        let now = self.env.now();
        let mut kept = VecDeque::new();
        for mut settled in std::mem::take(&mut self.settled) {
            if settled.turn.native_thread_id != thread {
                kept.push_back(settled);
                continue;
            }
            for command in std::mem::take(&mut settled.turn.running_commands) {
                terminal_command(&mut settled.turn, &command, "interrupted", &now, out);
            }
        }
        self.settled = kept;
    }

    /// `reportedTurnModel`: a reroute names one turn; after one, the thread model is unknown
    /// until new settings arrive.
    fn reported_model(&mut self, native_turn: &str) -> Option<String> {
        if let Some(model) = self.rerouted_turn_models.remove(native_turn) {
            return Some(model);
        }
        let thread = &self.turns.get(native_turn)?.native_thread_id;
        if self.rerouted_threads.contains(thread) {
            return None;
        }
        self.selections.get(thread).map(|s| s.model.clone())
    }

    // ---- server requests ------------------------------------------------------------------

    fn server_request(&mut self, id: Value, method: &str, p: &Value, out: &mut Vec<Out>) {
        let turn_id = p["turnId"].as_str().unwrap_or_default();
        let thread_id = p["threadId"]
            .as_str()
            .or_else(|| p["conversationId"].as_str())
            .unwrap_or_default()
            .to_owned();
        // Legacy approvals and an elicitation without a turn id find the thread's active turn.
        let by_thread = method == "execCommandApproval"
            || method == "applyPatchApproval"
            || (method == "mcpServer/elicitation/request" && p["turnId"].as_str().is_none());
        let native_turn = if by_thread {
            self.turns
                .values()
                .find(|t| t.native_thread_id == thread_id)
                .map(|t| t.native_turn_id.clone())
        } else {
            self.turns.contains_key(turn_id).then(|| turn_id.to_owned())
        };
        let known = matches!(
            method,
            "item/commandExecution/requestApproval"
                | "item/fileChange/requestApproval"
                | "item/permissions/requestApproval"
                | "item/tool/requestUserInput"
                | "execCommandApproval"
                | "applyPatchApproval"
                | "mcpServer/elicitation/request"
        );
        // T3 cancels at once an elicitation an approval cannot answer (a URL, or a form with
        // required fields it cannot fill), and one with no active turn. In full access it
        // accepts the rest without asking.
        if method == "mcpServer/elicitation/request" {
            let acceptance = crate::elicitation::response(p, "accept");
            let turn = native_turn.as_deref().and_then(|t| self.turns.get(t));
            if acceptance["action"] != "accept" || turn.is_none() {
                out.push(Out::Write(reply(&id, json!({"action": "cancel"}))));
                out.push(Out::Skipped(
                    "an MCP elicitation an approval cannot answer".into(),
                ));
                return;
            }
            if turn.is_some_and(|t| t.runtime_mode == "full-access") {
                out.push(Out::Write(reply(&id, acceptance)));
                return;
            }
        }
        if !known {
            out.push(Out::Write(reply_error(
                &id,
                -32601,
                &format!("Conn Server does not handle {method}"),
            )));
            out.push(Out::Skipped(format!("request {method}")));
            return;
        }
        let Some(native_turn) = native_turn else {
            out.push(Out::Write(reply_error(
                &id,
                -32603,
                &format!("No active Codex turn for {method}"),
            )));
            return;
        };
        let allowed = |kind| {
            self.allowances
                .get(&thread_id)
                .is_some_and(|(_, kinds)| kinds.contains(kind))
        };
        let mut shown = None;
        let (request_kind, item_id, native_request, prompt, kind) = match method {
            "mcpServer/elicitation/request" => {
                let native = if p["mode"] == "url" {
                    p["elicitationId"].as_str().unwrap_or_default().to_owned()
                } else {
                    format!(
                        "mcp-elicitation:{}",
                        p["serverName"].as_str().unwrap_or_default()
                    )
                };
                shown = Some(crate::elicitation::describe(p));
                (
                    "mcp-elicitation",
                    native.clone(),
                    native,
                    p["message"].as_str().map(str::to_owned),
                    PendingKind::Elicitation { params: p.clone() },
                )
            }
            "item/commandExecution/requestApproval" => {
                // T3's Full access policy is granular, under which Codex still asks before
                // commands it deems dangerous. Managed-network asks enforce the user's allowlist,
                // so they still ask.
                if self
                    .turns
                    .get(&native_turn)
                    .is_some_and(|t| t.runtime_mode == "full-access" && !t.has_policy_override)
                    && p["networkApprovalContext"].is_null()
                    && p["proposedNetworkPolicyAmendments"]
                        .as_array()
                        .is_none_or(Vec::is_empty)
                {
                    out.push(Out::Write(reply(&id, json!({"decision": "accept"}))));
                    return;
                }
                if allowed("command") {
                    out.push(Out::Write(reply(
                        &id,
                        json!({"decision": "acceptForSession"}),
                    )));
                    return;
                }
                let item = p["itemId"].as_str().unwrap_or_default().to_owned();
                let native = p["approvalId"].as_str().unwrap_or(&item).to_owned();
                let prompt = p["reason"]
                    .as_str()
                    .or(p["command"].as_str())
                    .map(str::to_owned);
                (
                    "command",
                    item,
                    native,
                    prompt,
                    PendingKind::Decision {
                        allowance: Some("command"),
                    },
                )
            }
            "item/fileChange/requestApproval" => {
                if allowed("file-change") {
                    out.push(Out::Write(reply(
                        &id,
                        json!({"decision": "acceptForSession"}),
                    )));
                    return;
                }
                let item = p["itemId"].as_str().unwrap_or_default().to_owned();
                let kinds = self
                    .turns
                    .get(&native_turn)
                    .and_then(|t| t.file_change_kinds.get(&item))
                    .cloned()
                    .unwrap_or(Value::Null);
                let prompt = file_change_prompt(&p["reason"], &p["grantRoot"], &kinds);
                (
                    "file-change",
                    item.clone(),
                    item,
                    prompt,
                    PendingKind::Decision {
                        allowance: Some("file-change"),
                    },
                )
            }
            "item/permissions/requestApproval" => {
                let item = p["itemId"].as_str().unwrap_or_default().to_owned();
                let kind = permissions_kind(&p["permissions"]);
                let prompt = p["reason"].as_str().map(str::to_owned);
                (
                    kind,
                    item.clone(),
                    item,
                    prompt,
                    PendingKind::Permissions {
                        permissions: p["permissions"].clone(),
                    },
                )
            }
            "execCommandApproval" => {
                if allowed("command") {
                    out.push(Out::Write(reply(
                        &id,
                        json!({"decision": "approved_for_session"}),
                    )));
                    return;
                }
                let item = p["callId"].as_str().unwrap_or_default().to_owned();
                let native = p["approvalId"].as_str().unwrap_or(&item).to_owned();
                let command: Vec<&str> = p["command"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                    .collect();
                let prompt = p["reason"]
                    .as_str()
                    .map(str::to_owned)
                    .unwrap_or_else(|| command.join(" "));
                (
                    "command",
                    item,
                    native,
                    Some(prompt),
                    PendingKind::Legacy {
                        allowance: "command",
                    },
                )
            }
            "applyPatchApproval" => {
                if allowed("file-change") {
                    out.push(Out::Write(reply(
                        &id,
                        json!({"decision": "approved_for_session"}),
                    )));
                    return;
                }
                let item = p["callId"].as_str().unwrap_or_default().to_owned();
                let prompt = file_change_prompt(&p["reason"], &p["grantRoot"], &p["fileChanges"]);
                (
                    "file-change",
                    item.clone(),
                    item,
                    prompt,
                    PendingKind::Legacy {
                        allowance: "file-change",
                    },
                )
            }
            _ => {
                let item = p["itemId"].as_str().unwrap_or_default().to_owned();
                let ids = p["questions"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .enumerate()
                    .filter_map(|(i, q)| {
                        let native = q["id"].as_str()?;
                        let shown =
                            trimmed(&q["id"]).unwrap_or_else(|| format!("question-{}", i + 1));
                        Some((shown, native.to_owned()))
                    })
                    .collect();
                (
                    "user_input",
                    item.clone(),
                    item,
                    None,
                    PendingKind::UserInput { question_ids: ids },
                )
            }
        };
        // An approval a child raises shows on its root turn (`approvalOwnerCodexTurn`); a
        // question stays on the child's own turn.
        let (owner, subagent_node) = if request_kind == "user_input" {
            (native_turn.clone(), None)
        } else {
            self.approval_owner(&native_turn)
        };
        let owner = if self.turns.contains_key(&owner) {
            owner
        } else {
            native_turn
        };
        let Some(turn) = self.turns.get_mut(&owner) else {
            return;
        };
        let uuid = self.env.uuid();
        let request_id =
            ids::runtime_request_id(DRIVER, &turn.provider_turn_id, &native_request, &uuid);
        let now = self.env.now();
        let session = turn.provider_session_id.clone();
        let (node, item, request) = if request_kind == "user_input" {
            user_input_artifacts(
                turn,
                &item_id,
                &native_request,
                &request_id,
                &p["questions"],
                &session,
                &now,
            )
        } else {
            let (mut node, mut item, request) = approval_artifacts(
                turn,
                &item_id,
                &native_request,
                &request_id,
                request_kind,
                prompt.as_deref(),
                &session,
                &now,
            );
            if let Some(parent) = subagent_node {
                node["parentNodeId"] = json!(parent);
            }
            if let Some((app_name, options)) = shown {
                item["appName"] = json!(app_name);
                item["options"] = Value::Array(options);
            }
            (node, item, request)
        };
        push_event(out, json!({"type": "node.updated", "node": node}));
        push_event(out, json!({"type": "turn_item.updated", "turnItem": item}));
        push_event(
            out,
            json!({"type": "runtime_request.updated", "threadId": turn.thread_id, "runtimeRequest": request}),
        );
        self.requests.insert(
            request_id,
            Pending {
                native_id: id,
                native_thread_id: thread_id,
                kind,
            },
        );
    }

    /// The user's answer to a pending request, as the reply line for the app-server.
    pub fn respond(&mut self, input: &RuntimeRequestResponse) -> Result<Vec<Out>, ProviderError> {
        let request_id = input.request_id.as_str();
        let Some(pending) = self.requests.get(request_id) else {
            return Err(ProviderError::Failed {
                operation: "respond_to_runtime_request",
                detail: format!("No pending Codex runtime request {request_id}."),
            });
        };
        let decision = input
            .decision
            .as_ref()
            .and_then(|d| to_json(d).as_str().map(str::to_owned));
        let missing = |what: &str| ProviderError::Failed {
            operation: "respond_to_runtime_request",
            detail: format!("Codex request {request_id} requires {what}."),
        };
        let mut remember = None;
        let result = match &pending.kind {
            PendingKind::UserInput { question_ids } => {
                let answers = input.answers.as_ref().ok_or_else(|| missing("answers"))?;
                let answers = to_json(answers);
                let mut map = Map::new();
                for (id, value) in answers.as_object().into_iter().flatten() {
                    // The last question with that shown id wins, as in T3's `new Map(...)`.
                    let native = question_ids
                        .iter()
                        .rev()
                        .find(|(shown, _)| shown == id)
                        .map(|(_, native)| native);
                    if let Some(native) = native {
                        map.insert(native.clone(), json!({ "answers": answer_strings(value) }));
                    }
                }
                json!({ "answers": map })
            }
            PendingKind::Decision { allowance } => {
                let decision = decision.ok_or_else(|| missing("an approval decision"))?;
                if matches!(decision.as_str(), "acceptForSession" | "acceptAlways") {
                    remember = *allowance;
                }
                let decision = if decision == "acceptAlways" {
                    "acceptForSession".to_owned()
                } else {
                    decision
                };
                json!({ "decision": decision })
            }
            PendingKind::Legacy { allowance } => {
                let decision = decision.ok_or_else(|| missing("an approval decision"))?;
                if matches!(decision.as_str(), "acceptForSession" | "acceptAlways") {
                    remember = Some(*allowance);
                }
                let legacy = match decision.as_str() {
                    "accept" => json!("approved"),
                    "acceptForSession" | "acceptAlways" => json!("approved_for_session"),
                    "cancel" => json!("abort"),
                    _ => json!({"denied": {"rejection": "User declined the request."}}),
                };
                json!({ "decision": legacy })
            }
            PendingKind::Elicitation { params } => {
                let decision = decision.ok_or_else(|| missing("an approval decision"))?;
                crate::elicitation::response(params, &decision)
            }
            PendingKind::Permissions { permissions } => {
                let decision = decision.ok_or_else(|| missing("an approval decision"))?;
                match decision.as_str() {
                    "accept" => json!({"permissions": permissions, "scope": "turn"}),
                    "acceptForSession" => json!({"permissions": permissions, "scope": "session"}),
                    _ => json!({"permissions": {}, "scope": "turn"}),
                }
            }
        };
        let Some(pending) = self.requests.remove(request_id) else {
            return Ok(Vec::new());
        };
        if let Some(kind) = remember {
            self.allowances
                .entry(pending.native_thread_id.clone())
                .or_insert_with(|| ("".into(), HashSet::new()))
                .1
                .insert(kind);
        }
        Ok(vec![Out::Write(reply(&pending.native_id, result))])
    }
}

// ---- artifact builders ----------------------------------------------------------------------

fn extend(target: &mut Value, extra: Value) {
    if let (Some(target), Value::Object(extra)) = (target.as_object_mut(), extra) {
        target.extend(extra);
    }
}

fn provider_turn_json(turn: &Turn, status: &str, completed_at: Option<&str>) -> Value {
    json!({
        "id": turn.provider_turn_id,
        "providerThreadId": turn.provider_thread_id,
        "nodeId": turn.root_node_id,
        "runAttemptId": turn.attempt_id,
        "nativeTurnRef": ref_strong(&turn.native_turn_id),
        "ordinal": turn.turn_ordinal,
        "status": status,
        "startedAt": turn.started_at,
        "completedAt": completed_at,
    })
}

fn node_json(
    turn: &Turn,
    node_id: &str,
    kind: &str,
    status: &str,
    native_item: &str,
    started_at: &str,
    completed_at: Option<&str>,
) -> Value {
    json!({
        "id": node_id,
        "threadId": turn.thread_id,
        "runId": turn.run_id,
        "parentNodeId": turn.root_node_id,
        "rootNodeId": turn.root_node_id,
        "kind": kind,
        "status": status,
        "countsForRun": false,
        "providerThreadId": turn.provider_thread_id,
        "providerTurnId": turn.provider_turn_id,
        "nativeItemRef": ref_strong(native_item),
        "runtimeRequestId": null,
        "checkpointScopeId": null,
        "startedAt": started_at,
        "completedAt": completed_at,
    })
}

#[expect(
    clippy::too_many_arguments,
    reason = "one item row from the turn and every field of the native item"
)]
fn item_json(
    turn: &Turn,
    native_item: &str,
    node_id: &str,
    ordinal: u32,
    status: &str,
    started_at: &str,
    completed_at: Option<&str>,
    updated_at: &str,
) -> Value {
    json!({
        "id": ids::turn_item_from_item(DRIVER, native_item),
        "threadId": turn.thread_id,
        "runId": turn.run_id,
        "nodeId": node_id,
        "providerThreadId": turn.provider_thread_id,
        "providerTurnId": turn.provider_turn_id,
        "nativeItemRef": ref_strong(native_item),
        "parentItemId": null,
        "ordinal": ordinal,
        "status": status,
        "title": null,
        "startedAt": started_at,
        "completedAt": completed_at,
        "updatedAt": updated_at,
    })
}

/// `buildAgentMessageArtifacts`: node, message and turn item.
fn agent_artifacts(
    env: &mut impl Env,
    turn: &mut Turn,
    item: &str,
    text: &str,
    completed: bool,
) -> (Value, Value, Value) {
    let now = env.now();
    let completed_at = completed.then(|| now.clone());
    let (ordinal, started_at) = turn.position(item, now.clone());
    let node_id = ids::node_from_item(DRIVER, item);
    let message_id = ids::message_from_item(DRIVER, item);
    let status = if completed { "completed" } else { "running" };
    let node = node_json(
        turn,
        &node_id,
        "assistant_message",
        status,
        item,
        &started_at,
        completed_at.as_deref(),
    );
    let message = json!({
        "createdBy": "agent", "creationSource": "provider", "id": message_id,
        "threadId": turn.thread_id, "runId": turn.run_id, "nodeId": node_id,
        "role": "assistant", "text": text, "attachments": [], "streaming": !completed,
        "createdAt": started_at, "updatedAt": now,
    });
    let mut turn_item = item_json(
        turn,
        item,
        &node_id,
        ordinal,
        status,
        &started_at,
        completed_at.as_deref(),
        &now,
    );
    turn_item["type"] = json!("assistant_message");
    if let Some(phase) = turn.message_phases.get(item) {
        turn_item["phase"] = json!(phase);
    }
    if turn.async_message_ids.contains(item) {
        turn_item["delivery"] = json!("async");
    }
    extend(
        &mut turn_item,
        json!({"messageId": message_id, "text": text, "streaming": !completed}),
    );
    (node, message, turn_item)
}

fn emit_compaction(turn: &mut Turn, item: &str, status: &str, at: &str, out: &mut Vec<Out>) {
    let (ordinal, started_at) = turn.position(item, at.to_owned());
    let title = match status {
        "running" => "Compacting context",
        "completed" => "Context compacted",
        "failed" => "Context compaction failed",
        _ => "Context compaction stopped",
    };
    let completed_at = (status != "running").then_some(at);
    let mut turn_item = item_json(
        turn,
        item,
        &turn.root_node_id.clone(),
        ordinal,
        status,
        &started_at,
        completed_at,
        at,
    );
    extend(
        &mut turn_item,
        json!({"type": "compaction", "driver": DRIVER, "title": title}),
    );
    push_event(
        out,
        json!({"type": "turn_item.updated", "turnItem": turn_item}),
    );
}

/// `buildCommandExecutionArtifacts`: a root turn's command promises a wake when it ends after
/// the turn (`completionWake: "always"`).
fn command_artifacts(env: &mut impl Env, turn: &mut Turn, item: &Value, out: &mut Vec<Out>) {
    let id = item["id"].as_str().unwrap_or_default();
    let now = env.now();
    let (node_status, item_status, completed) = item_status(&item["status"]);
    let completed_at = completed.then(|| now.clone());
    let (ordinal, started_at) = turn.position(id, now.clone());
    let node_id = ids::node_from_item(DRIVER, id);
    let node = node_json(
        turn,
        &node_id,
        "tool_call",
        node_status,
        id,
        &started_at,
        completed_at.as_deref(),
    );
    let mut turn_item = item_json(
        turn,
        id,
        &node_id,
        ordinal,
        item_status,
        &started_at,
        completed_at.as_deref(),
        &now,
    );
    let declined = item["status"] == "declined";
    let denial = declined
        .then(|| turn.auto_review_denials.remove(id))
        .flatten();
    if declined {
        turn_item["toolNonExecutionKind"] = json!("declined");
    }
    extend(
        &mut turn_item,
        json!({"type": "command_execution", "input": item["command"]}),
    );
    match denial {
        Some(denial) if item["aggregatedOutput"].as_str().is_none_or(str::is_empty) => {
            turn_item["output"] = json!(denial);
        }
        _ if item["aggregatedOutput"].is_string() => {
            turn_item["output"] = item["aggregatedOutput"].clone();
        }
        _ => {}
    }
    if item["exitCode"].is_number() {
        turn_item["exitCode"] = item["exitCode"].clone();
    }
    if turn.subagent.is_none() {
        turn_item["completionWake"] = json!("always");
    }
    push_event(out, json!({"type": "node.updated", "node": node}));
    push_event(
        out,
        json!({"type": "turn_item.updated", "turnItem": turn_item}),
    );
}

/// `codexBackgroundCommandDetail`: the wake's text for a background command, cut in UTF-16
/// units as JavaScript cuts it, never through a surrogate pair.
fn background_command_detail(item: &Value) -> String {
    let command: Vec<u16> = item["command"]
        .as_str()
        .unwrap_or_default()
        .encode_utf16()
        .collect();
    let command = if command.len() > WAKE_COMMAND_MAX_UNITS {
        let mut end = WAKE_COMMAND_MAX_UNITS;
        if command
            .get(end - 1)
            .is_some_and(|u| (0xd800..=0xdbff).contains(u))
        {
            end -= 1;
        }
        format!(
            "{}...",
            String::from_utf16_lossy(command.get(..end).unwrap_or_default())
        )
    } else {
        String::from_utf16_lossy(&command)
    };
    let exit = match &item["exitCode"] {
        Value::Number(code) => format!(" (exit {code})"),
        _ => String::new(),
    };
    let output: Vec<u16> = item["aggregatedOutput"]
        .as_str()
        .unwrap_or_default()
        .trim_end()
        .encode_utf16()
        .collect();
    let tail = match output.len().checked_sub(WAKE_OUTPUT_TAIL_MAX_UNITS) {
        Some(start) if start > 0 => {
            let start = if output
                .get(start)
                .is_some_and(|u| (0xdc00..=0xdfff).contains(u))
            {
                start + 1
            } else {
                start
            };
            format!(
                "...{}",
                String::from_utf16_lossy(output.get(start..).unwrap_or_default())
            )
        }
        _ => String::from_utf16_lossy(&output),
    };
    let header = format!("Background command completed{exit}: {command}");
    if tail.is_empty() {
        header
    } else {
        format!("{header}\n\nOutput tail:\n{tail}")
    }
}

fn terminal_command(
    turn: &mut Turn,
    command: &RunningCommand,
    status: &str,
    at: &str,
    out: &mut Vec<Out>,
) {
    let (ordinal, started_at) = turn.position(&command.id, at.to_owned());
    let node_id = ids::node_from_item(DRIVER, &command.id);
    let node = node_json(
        turn,
        &node_id,
        "tool_call",
        status,
        &command.id,
        &started_at,
        Some(at),
    );
    let mut turn_item = item_json(
        turn,
        &command.id,
        &node_id,
        ordinal,
        status,
        &started_at,
        Some(at),
        at,
    );
    extend(
        &mut turn_item,
        json!({"type": "command_execution", "input": command.command}),
    );
    if let Some(output) = &command.output {
        turn_item["output"] = json!(output);
    }
    push_event(out, json!({"type": "node.updated", "node": node}));
    push_event(
        out,
        json!({"type": "turn_item.updated", "turnItem": turn_item}),
    );
}

/// `buildDynamicToolArtifacts` with a plain projection: tool name, input, output. TS also adds
/// MCP presentation (titles, icons, surfaces) and app references.
fn tool_artifacts(
    env: &mut impl Env,
    turn: &mut Turn,
    item: &Value,
    viewed_image: Option<Value>,
    out: &mut Vec<Out>,
) {
    let (node, turn_item) = tool_rows(env, turn, item, viewed_image);
    push_event(out, json!({"type": "node.updated", "node": node}));
    push_event(
        out,
        json!({"type": "turn_item.updated", "turnItem": turn_item}),
    );
}

/// The node and turn item of a dynamic or MCP tool call.
fn tool_rows(
    env: &mut impl Env,
    turn: &mut Turn,
    item: &Value,
    viewed_image: Option<Value>,
) -> (Value, Value) {
    let id = item["id"].as_str().unwrap_or_default();
    let now = env.now();
    let (node_status, item_status, completed) = item_status(&item["status"]);
    let completed_at = completed.then(|| now.clone());
    let (ordinal, started_at) = turn.position(id, now.clone());
    let node_id = ids::node_from_item(DRIVER, id);
    let tool_name = if item["type"] == "mcpToolCall" {
        format!(
            "{}.{}",
            item["server"].as_str().unwrap_or_default(),
            item["tool"].as_str().unwrap_or_default()
        )
    } else {
        [
            trimmed(&item["namespace"]),
            item["tool"].as_str().map(str::to_owned),
        ]
        .into_iter()
        .flatten()
        .collect::<Vec<_>>()
        .join(".")
    };
    let output = if item["type"] == "mcpToolCall" {
        match (&item["result"], item["error"]["message"].as_str()) {
            (Value::Null, None) => None,
            (result, None) => Some(
                json!({"content": result["content"], "structuredContent": result["structuredContent"]}),
            ),
            (Value::Null, Some(error)) => Some(json!({ "error": error })),
            (result, Some(error)) => Some(json!({"error": error, "result": result})),
        }
    } else if item["contentItems"].is_array() {
        Some(item["contentItems"].clone())
    } else if item["success"] == false {
        Some(json!({"success": false}))
    } else {
        None
    };
    let node = node_json(
        turn,
        &node_id,
        "tool_call",
        node_status,
        id,
        &started_at,
        completed_at.as_deref(),
    );
    let mut turn_item = item_json(
        turn,
        id,
        &node_id,
        ordinal,
        item_status,
        &started_at,
        completed_at.as_deref(),
        &now,
    );
    extend(
        &mut turn_item,
        json!({"type": "dynamic_tool", "toolName": tool_name, "input": item["arguments"]}),
    );
    if let Some(output) = output {
        turn_item["output"] = output;
    }
    if let Some(path) = viewed_image {
        turn_item["viewedImagePath"] = path;
    }
    (node, turn_item)
}

// Codex supplies raw file contents for additions/deletions and several patch forms for updates.
fn file_patches(changes: &[Value]) -> String {
    let mut result = String::new();
    for change in changes {
        let path = change["path"].as_str().unwrap_or_default();
        let kind = change["kind"]["type"].as_str().unwrap_or_default();
        let destination = change["kind"]["move_path"]
            .as_str()
            .filter(|s| !s.is_empty() && kind == "update")
            .unwrap_or(path);
        let before = json!(format!("a/{path}")).to_string();
        let after = json!(format!("b/{destination}")).to_string();
        let diff = change["diff"].as_str().unwrap_or_default();
        if kind != "update" || !diff.starts_with("diff --git ") {
            result.push_str(&format!("diff --git {before} {after}\n"));
            if kind != "update" || !diff.starts_with("--- ") {
                let before = if kind == "add" { "/dev/null" } else { &before };
                let after = if kind == "delete" {
                    "/dev/null"
                } else {
                    &after
                };
                result.push_str(&format!("--- {before}\n+++ {after}\n"));
            }
        }
        if kind == "update" {
            result.push_str(diff);
        } else {
            let lines: Vec<_> = diff
                .strip_suffix('\n')
                .unwrap_or(diff)
                .split('\n')
                .collect();
            let range = format!("1,{}", lines.len());
            let (old, new, prefix) = if kind == "add" {
                ("0,0", range.as_str(), '+')
            } else {
                (range.as_str(), "0,0", '-')
            };
            result.push_str(&format!("@@ -{old} +{new} @@\n"));
            for line in lines {
                result.push(prefix);
                result.push_str(line);
                result.push('\n');
            }
            if !diff.ends_with('\n') {
                result.push_str("\\ No newline at end of file\n");
            }
        }
        if !result.ends_with('\n') {
            result.push('\n');
        }
    }
    result
}

fn file_change_artifacts(env: &mut impl Env, turn: &mut Turn, item: &Value, out: &mut Vec<Out>) {
    let files = item["changes"].as_array().map_or(&[][..], Vec::as_slice);
    let Some((first, others)) = files.split_first() else {
        return;
    };
    let id = item["id"].as_str().unwrap_or_default();
    let now = env.now();
    let (node_status, item_status, completed) = item_status(&item["status"]);
    let completed_at = completed.then(|| now.clone());
    let (ordinal, started_at) = turn.position(id, now.clone());
    let node_id = ids::node_from_item(DRIVER, id);
    let changes: Vec<Value> = item["changes"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|c| {
            let op = &c["kind"]["type"];
            match c["kind"]["move_path"].as_str().filter(|_| op == "update") {
                Some(to) => json!({"operation": op, "path": to, "oldPath": c["path"]}),
                None => json!({"operation": op, "path": c["path"]}),
            }
        })
        .collect();
    let node = node_json(
        turn,
        &node_id,
        "tool_call",
        node_status,
        id,
        &started_at,
        completed_at.as_deref(),
    );
    let mut turn_item = item_json(
        turn,
        id,
        &node_id,
        ordinal,
        item_status,
        &started_at,
        completed_at.as_deref(),
        &now,
    );
    if item["status"] == "declined" {
        turn_item["toolNonExecutionKind"] = json!("declined");
    }
    extend(
        &mut turn_item,
        json!({
            "type": "file_change", "fileName": first["path"], "diffStr": if others.is_empty() { first["diff"].clone() } else { json!(file_patches(files)) }, "changes": changes,
        }),
    );
    push_event(out, json!({"type": "node.updated", "node": node}));
    push_event(
        out,
        json!({"type": "turn_item.updated", "turnItem": turn_item}),
    );
}

fn web_search_artifacts(
    env: &mut impl Env,
    turn: &mut Turn,
    item: &Value,
    completed: bool,
    out: &mut Vec<Out>,
) {
    let id = item["id"].as_str().unwrap_or_default();
    let now = env.now();
    let completed_at = completed.then(|| now.clone());
    let (ordinal, started_at) = turn.position(id, now.clone());
    let node_id = ids::node_from_item(DRIVER, id);
    let status = if completed { "completed" } else { "running" };
    let action = &item["action"];
    let mut candidates: Vec<&Value> = Vec::new();
    match action["type"].as_str() {
        Some("search") => {
            candidates.extend(action["queries"].as_array().into_iter().flatten());
            candidates.extend([&action["query"], &item["query"]]);
        }
        Some("openPage") => candidates.extend([&action["url"], &item["query"]]),
        Some("findInPage") => {
            candidates.extend([&action["pattern"], &action["url"], &item["query"]])
        }
        _ => candidates.push(&item["query"]),
    }
    // Codex derives the item's `query` from its action, so it often repeats an action value.
    let mut patterns: Vec<String> = Vec::new();
    for pattern in candidates.into_iter().filter_map(trimmed) {
        if !patterns.contains(&pattern) {
            patterns.push(pattern);
        }
    }
    let node = node_json(
        turn,
        &node_id,
        "tool_call",
        status,
        id,
        &started_at,
        completed_at.as_deref(),
    );
    let mut turn_item = item_json(
        turn,
        id,
        &node_id,
        ordinal,
        status,
        &started_at,
        completed_at.as_deref(),
        &now,
    );
    turn_item["type"] = json!("web_search");
    if !patterns.is_empty() {
        turn_item["patterns"] = json!(patterns);
    }
    push_event(out, json!({"type": "node.updated", "node": node}));
    push_event(
        out,
        json!({"type": "turn_item.updated", "turnItem": turn_item}),
    );
}

#[expect(
    clippy::too_many_arguments,
    reason = "one approval row from the turn and every field of the request"
)]
fn approval_artifacts(
    turn: &mut Turn,
    item_id: &str,
    native_request: &str,
    request_id: &str,
    kind: &str,
    prompt: Option<&str>,
    session: &Value,
    now: &str,
) -> (Value, Value, Value) {
    let (ordinal, _) = turn.position(
        &format!("{item_id}:approval:{native_request}"),
        now.to_owned(),
    );
    let node_id = ids::approval_node(request_id);
    let node = json!({
        "id": node_id, "threadId": turn.thread_id, "runId": turn.run_id,
        "parentNodeId": ids::node_from_item(DRIVER, item_id), "rootNodeId": turn.root_node_id,
        "kind": "approval_request", "status": "waiting", "countsForRun": false,
        "providerThreadId": turn.provider_thread_id, "providerTurnId": turn.provider_turn_id,
        "nativeItemRef": ref_strong(item_id), "runtimeRequestId": request_id,
        "checkpointScopeId": null, "startedAt": now, "completedAt": null,
    });
    let request = runtime_request_json(
        turn,
        request_id,
        &node_id,
        native_request,
        kind,
        json!({"type": "live", "providerSessionId": session}),
        now,
    );
    let mut turn_item = json!({
        "id": ids::approval_turn_item(request_id), "threadId": turn.thread_id, "runId": turn.run_id,
        "nodeId": node_id, "providerThreadId": turn.provider_thread_id,
        "providerTurnId": turn.provider_turn_id, "nativeItemRef": ref_strong(item_id),
        "parentItemId": null, "ordinal": ordinal, "status": "waiting", "title": null,
        "startedAt": now, "completedAt": null, "updatedAt": now, "type": "approval_request",
        "requestId": request_id, "requestKind": kind,
    });
    if let Some(prompt) = prompt {
        turn_item["prompt"] = json!(prompt);
    }
    (node, turn_item, request)
}

fn runtime_request_json(
    turn: &Turn,
    request_id: &str,
    node_id: &str,
    native_request: &str,
    kind: &str,
    capability: Value,
    now: &str,
) -> Value {
    json!({
        "id": request_id, "nodeId": node_id, "providerTurnId": turn.provider_turn_id,
        "nativeRequestRef": ref_strong(native_request), "kind": kind, "status": "pending",
        "responseCapability": capability, "createdAt": now, "resolvedAt": null,
    })
}

fn user_input_artifacts(
    turn: &mut Turn,
    item_id: &str,
    native_request: &str,
    request_id: &str,
    questions: &Value,
    session: &Value,
    now: &str,
) -> (Value, Value, Value) {
    let text = |v: &Value, fallback: String| trimmed(v).unwrap_or(fallback);
    let questions: Vec<Value> = questions
        .as_array()
        .into_iter()
        .flatten()
        .enumerate()
        .map(|(i, q)| {
            let options: Vec<Value> = q["options"]
                .as_array()
                .into_iter()
                .flatten()
                .enumerate()
                .map(|(j, o)| {
                    let label = text(&o["label"], format!("Option {}", j + 1));
                    let description = trimmed(&o["description"])
                        .or_else(|| o["label"].as_str().map(str::to_owned))
                        .unwrap_or_default();
                    json!({"label": label, "description": description})
                })
                .collect();
            json!({
                "id": text(&q["id"], format!("question-{}", i + 1)),
                "header": text(&q["header"], "Question".into()),
                "question": text(&q["question"], "Choose an answer.".into()),
                "options": options,
            })
        })
        .collect();
    let (ordinal, _) = turn.position(item_id, now.to_owned());
    let node_id = ids::node_from_item(DRIVER, item_id);
    let mut node = node_json(
        turn,
        &node_id,
        "user_input_request",
        "waiting",
        item_id,
        now,
        None,
    );
    node["runtimeRequestId"] = json!(request_id);
    let request = runtime_request_json(
        turn,
        request_id,
        &node_id,
        native_request,
        "user_input",
        json!({"type": "live", "providerSessionId": session}),
        now,
    );
    let mut turn_item = item_json(turn, item_id, &node_id, ordinal, "waiting", now, None, now);
    extend(
        &mut turn_item,
        json!({"type": "user_input_request", "requestId": request_id, "questions": questions}),
    );
    (node, turn_item, request)
}

/// `codexFileChangeApprovalPrompt`: the reason, else the changed paths, else the grant root.
fn file_change_prompt(reason: &Value, grant_root: &Value, kinds: &Value) -> Option<String> {
    if let Some(reason) = trimmed(reason) {
        return Some(reason);
    }
    let mut entries: Vec<(&String, &Value)> = kinds.as_object().into_iter().flatten().collect();
    entries.sort_by(|a, b| a.0.cmp(b.0));
    if !entries.is_empty() {
        let described: Vec<String> = entries
            .iter()
            .take(20)
            .map(|(path, change)| {
                let kind = change["type"].as_str().unwrap_or_default();
                match change["move_path"].as_str().filter(|_| kind == "update") {
                    Some(to) => format!("{kind} {path} -> {to}"),
                    None => format!("{kind} {path}"),
                }
            })
            .collect();
        let more = entries.len() - described.len();
        let text = described.join("\n");
        return Some(if more > 0 {
            format!("{text}\n+{more} more")
        } else {
            text
        });
    }
    trimmed(grant_root)
}

/// `providerRequestKindFromPermissions`.
fn permissions_kind(permissions: &Value) -> &'static str {
    let fs = &permissions["fileSystem"];
    let requests = |access: &str| {
        fs[access].as_array().is_some_and(|a| !a.is_empty())
            || fs["entries"]
                .as_array()
                .is_some_and(|e| e.iter().any(|x| x["access"] == access))
    };
    if requests("write") {
        "file-change"
    } else if requests("read") {
        "file-read"
    } else {
        "command"
    }
}

fn answer_strings(value: &Value) -> Vec<String> {
    match value {
        Value::Array(items) => items
            .iter()
            .map(|i| {
                i.as_str()
                    .map(str::to_owned)
                    .unwrap_or_else(|| i.to_string())
            })
            .collect(),
        Value::String(s) => vec![s.clone()],
        Value::Null => vec![],
        other => vec![other.to_string()],
    }
}

fn error_info_code(info: &Value) -> Option<String> {
    match info {
        Value::String(s) => Some(s.clone()),
        Value::Object(map) => map.keys().next().cloned(),
        _ => None,
    }
}

fn usage_limit(code: Option<&str>, info: &Value) -> bool {
    matches!(code, Some("usageLimitExceeded" | "rateLimitExceeded"))
        || info["responseTooManyFailedAttempts"]["httpStatusCode"] == 429
}

/// `makeProviderFailure`: message and code with secrets removed and the length capped.
fn failure_json(class: &str, message: &str, code: Option<&str>, retryable: Option<bool>) -> Value {
    let structured: Option<Value> = serde_json::from_str(message).ok();
    let native_code = structured
        .as_ref()
        .and_then(|v| v.get("error").unwrap_or(v)["code"].as_str())
        .or(Some(message));
    let managed = [native_code, code].into_iter().flatten().find(|c| {
        matches!(
            *c,
            "invalid_encrypted_content"
                | "subscription_sharing_usage_limit_exceeded"
                | "subscription_sharing_workplace_individual_usage_limit_exceeded"
        )
    });
    let (class, message, code) = match managed {
        Some("invalid_encrypted_content") => (
            "provider_error",
            "Codex could not verify the encrypted conversation history.",
            managed,
        ),
        Some(_) => (
            "usage_limit",
            "This account reached its ChatGPT sharing allowance.",
            managed,
        ),
        None if message.contains("has reached their Subscription Sharing usage limit") => (
            "usage_limit",
            "This account reached its ChatGPT sharing allowance.",
            Some("subscription_sharing_usage_limit_exceeded"),
        ),
        None => (class, message, code),
    };
    let message = redact::bounded(message, redact::MAX_MESSAGE_LENGTH);
    let message = if message.is_empty() {
        "Provider turn failed.".to_owned()
    } else {
        message
    };
    let code = code
        .map(|c| redact::bounded(c, redact::MAX_CODE_LENGTH))
        .filter(|c| !c.is_empty());
    json!({"class": class, "message": message, "code": code, "retryable": retryable})
}

// ---- token usage (`CodexTurnTokenUsage.ts`) --------------------------------------------------

/// `[input, cached, cacheWrite, output, reasoning]` from a usage breakdown.
fn breakdown(v: &Value) -> [Option<u64>; 5] {
    [
        v["inputTokens"].as_u64(),
        v["cachedInputTokens"].as_u64(),
        v["cacheWriteInputTokens"].as_u64(),
        v["outputTokens"].as_u64(),
        v["reasoningOutputTokens"].as_u64(),
    ]
}

fn accumulate_usage(state: &mut UsageState, turn_id: &str, usage: &Value) {
    let current = breakdown(&usage["total"]);
    if state.active_turn.as_deref() != Some(turn_id) {
        state.baseline = Some(current);
        return;
    }
    let last = breakdown(&usage["last"]);
    let g = |a: [Option<u64>; 5], i: usize| a[i].unwrap_or(0);
    let delta: [Option<u64>; 5] = match state.baseline {
        Some(prev) if [0, 1, 3, 4].iter().all(|&i| g(current, i) >= g(prev, i)) => {
            let cache = match (current[2], prev[2]) {
                (Some(c), Some(p)) if c >= p => Some(c - p),
                _ => None,
            };
            [
                Some(g(current, 0) - g(prev, 0)),
                Some(g(current, 1) - g(prev, 1)),
                cache,
                Some(g(current, 3) - g(prev, 3)),
                Some(g(current, 4) - g(prev, 4)),
            ]
        }
        _ => last,
    };
    state.baseline = Some(current);
    let acc = state.acc.entry(turn_id.to_owned()).or_default();
    if [0, 1, 3, 4].iter().any(|&i| g(delta, i) > 0) {
        acc.observed = true;
    }
    acc.input += g(delta, 0);
    acc.cached += g(delta, 1);
    acc.output += g(delta, 3);
    acc.reasoning += g(delta, 4);
    acc.cache_creation = match (delta[2], acc.cache_creation) {
        (None, _) => None,
        (Some(d), Some(c)) => Some(c + d),
        (Some(_), None) => None,
    };
}

fn complete_usage(
    state: &mut UsageState,
    turn_id: &str,
    completed: bool,
    model: Option<&str>,
) -> Value {
    let acc = state.acc.remove(turn_id);
    let has_subagents = acc.as_ref().is_some_and(|a| a.has_subagents);
    if state.active_turn.as_deref() == Some(turn_id) {
        state.active_turn = None;
    }
    let mut out = match acc.filter(|a| a.observed) {
        None => {
            json!({"usageStatus": "unavailable", "usageScope": "main_agent", "hasSubagents": has_subagents})
        }
        Some(a) => {
            let mut v = json!({
                "usageStatus": if completed { "complete" } else { "partial" },
                "usageScope": "main_agent",
                "inputTokens": a.input,
                "cachedInputTokens": a.cached.min(a.input),
                "outputTokens": a.output,
                "reasoningTokens": a.reasoning.min(a.output),
                "hasSubagents": a.has_subagents,
            });
            if let Some(c) = a.cache_creation {
                v["cacheCreationTokens"] = json!(c.min(a.input));
            }
            v
        }
    };
    if let Some(model) = model {
        out["models"] = json!([model]);
    }
    out
}

impl Default for UsageAcc {
    fn default() -> Self {
        Self {
            input: 0,
            cached: 0,
            cache_creation: Some(0),
            output: 0,
            reasoning: 0,
            observed: false,
            has_subagents: false,
        }
    }
}
