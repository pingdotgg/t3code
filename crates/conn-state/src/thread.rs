use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};

use conn_contract::{
    ChatAttachment, OrchestrationV2Actor as Actor, OrchestrationV2Checkpoint as Checkpoint,
    OrchestrationV2CheckpointStatus as CheckpointStatus,
    OrchestrationV2ConversationMessage as ConversationMessage,
    OrchestrationV2DomainEvent as DomainEvent, OrchestrationV2LinkRequestStatus as LinkStatus,
    OrchestrationV2PlanStepStatus as PlanStepStatus,
    OrchestrationV2ProviderThread as ProviderThread,
    OrchestrationV2ProviderThreadContextUsage as ProviderThreadContextUsage,
    OrchestrationV2ProviderTurn as ProviderTurn,
    OrchestrationV2ProviderTurnTokenUsage as ProviderTurnTokenUsage, OrchestrationV2Run as Run,
    OrchestrationV2RuntimeRequest as RuntimeRequest,
    OrchestrationV2RuntimeRequestResponseCapability as ResponseCapability,
    OrchestrationV2RuntimeRequestStatus as RuntimeRequestStatus,
    OrchestrationV2ThreadProjectionTurnItemsItem as ProjectionTurnItem,
    OrchestrationV2ThreadStreamItem as ThreadStreamItem, OrchestrationV2TurnItem as TurnItem,
    OrchestrationV2TurnItemApprovalRequest as ApprovalRequestItem,
    OrchestrationV2TurnItemApprovalRequestFullAccessOverride as FullAccessOverride,
    OrchestrationV2TurnItemAssistantMessage as AssistantMessageItem,
    OrchestrationV2TurnItemCommandExecution as CommandExecutionItem,
    OrchestrationV2TurnItemCompaction as CompactionItem,
    OrchestrationV2TurnItemDynamicTool as DynamicToolItem,
    OrchestrationV2TurnItemError as ErrorItem, OrchestrationV2TurnItemFileChange as FileChangeItem,
    OrchestrationV2TurnItemFileSearch as FileSearchItem, OrchestrationV2TurnItemFork as ForkItem,
    OrchestrationV2TurnItemHandoff as HandoffItem,
    OrchestrationV2TurnItemLinkRequest as LinkRequestItem,
    OrchestrationV2TurnItemNotification as NotificationItem,
    OrchestrationV2TurnItemProposedPlan as ProposedPlanItem,
    OrchestrationV2TurnItemReasoning as ReasoningItem,
    OrchestrationV2TurnItemRunInterruptRequest as RunInterruptRequestItem,
    OrchestrationV2TurnItemRunInterruptResult as RunInterruptResultItem,
    OrchestrationV2TurnItemSecretRequest as SecretRequestItem,
    OrchestrationV2TurnItemSubagent as SubagentItem,
    OrchestrationV2TurnItemSystemNotice as SystemNoticeItem,
    OrchestrationV2TurnItemSystemNoticeLevel as SystemNoticeLevel,
    OrchestrationV2TurnItemThreadCreated as ThreadCreatedItem,
    OrchestrationV2TurnItemTodoList as TodoListItem,
    OrchestrationV2TurnItemUserInputRequest as UserInputRequestItem,
    OrchestrationV2TurnItemUserMessage as UserMessageItem,
    OrchestrationV2TurnItemWebSearch as WebSearchItem,
    OrchestrationV2UserMessageInputIntent as UserMessageIntent, ProviderApprovalOption,
    ProviderRequestKind,
};

pub use conn_contract::{
    OrchestrationV2RunStatus as RunStatus,
    OrchestrationV2SecretRequestStatus as SecretRequestStatus,
    OrchestrationV2TurnItemStatus as TurnItemStatus,
};

use crate::agent_wakeups::{ScheduleCall, ScheduleLedger};
use crate::review_comment::{ReviewComment, review_comments_for_message};
use crate::timeline::{
    TurnCheckpointFile, UserInputAnswer, UserInputOption, UserInputQuestion,
    format_subagent_display_title, proposed_plan_title, subagent_detail_markdown,
};

const WORKSPACE_PREPARATION_INPUT: &str = "Preparing workspace";

/// Source of [`ThreadState::revision`] values, unique across every thread state in the process.
static NEXT_REVISION: AtomicU64 = AtomicU64::new(1);

fn next_revision() -> u64 {
    NEXT_REVISION.fetch_add(1, Ordering::Relaxed)
}

/// How loudly a [`TimelineEntry::Notice`] speaks. Decided from the contract's own severity, never
/// from the text.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum NoticeLevel {
    /// A plain information divider (compaction, handoff, fork).
    Info,
    /// A runtime or provider warning, such as an MCP server that failed to start. Web's
    /// `runtime.warning` row.
    Warning,
    /// A failure of the turn.
    Error,
}

impl NoticeLevel {
    /// True for [`NoticeLevel::Error`].
    #[must_use]
    pub const fn is_error(self) -> bool {
        matches!(self, Self::Error)
    }
}

/// Status of a tool call or work item row.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum ItemStatus {
    Running,
    Completed,
    Failed,
}

/// Attribution carried by a delivered agent message. A local sender's current title is in the
/// owning environment's shell; a linked sender supplies its own title on the wire.
#[derive(Clone, Debug, PartialEq, Eq, Hash, serde::Serialize, serde::Deserialize)]
pub enum AgentMessageSender {
    LocalThread(String),
    Linked {
        environment_id: String,
        thread_id: String,
        title: String,
    },
    /// A linked sender in a message cache row saved before the cache kept its thread.
    LinkedTitle(String),
}

/// One row in the chat timeline. A flattened, render-ready model of the thread's turn items.
#[derive(Clone, Debug, PartialEq)]
pub enum TimelineEntry {
    User {
        id: String,
        text: String,
        /// True when the message was dispatched by an agent or system rather than the human user
        /// (Conn renders these as a collapsible `"Agent <preview>"` row).
        created_by_agent: bool,
        sender: Option<AgentMessageSender>,
        /// ISO-8601 creation time (`startedAt`, else `updatedAt`) for the hover timestamp.
        created_at: Option<String>,
        attachments: Vec<ChatAttachment>,
        /// True for `steer` and `promoted_queued_to_steer` messages (Conn's `Steer` marker).
        is_steer: bool,
        /// Review comments sent with the message (`context.records`), in sent order.
        review_comments: Vec<ReviewComment>,
        run_id: Option<String>,
    },
    /// A server-backed queued user message waiting to run after the active turn (or while the
    /// queue is held).
    QueuedUser {
        id: String,
        run_id: String,
        message_id: String,
        text: String,
        attachments: Vec<ChatAttachment>,
        created_at: String,
        created_by_agent: bool,
    },
    /// Assistant Markdown. `streaming` is true while deltas still arrive.
    Assistant {
        id: String,
        markdown: String,
        streaming: bool,
        /// ISO-8601 `updatedAt` for the hover timestamp.
        created_at: Option<String>,
        run_id: Option<String>,
        status: ItemStatus,
    },
    Thinking {
        id: String,
        text: String,
        streaming: bool,
    },
    /// A tool call / work log row (command, file edit, search, MCP call, ...).
    Tool {
        id: String,
        /// Short kind label used to pick the icon (`command`, `file_change`, `web_search`, ...).
        kind: String,
        title: String,
        detail: Option<String>,
        status: ItemStatus,
        /// True when the server compacted the output away; expand fetches it on demand
        /// (`orchestration.getTurnItem`).
        output_omitted: bool,
    },
    /// An interactive document backed by a signed attachment from this tool item.
    EmbeddedDocument {
        id: String,
        source_thread_id: String,
        source_item_id: String,
        status: ItemStatus,
        title: String,
        detail: Option<String>,
        document: serde_json::Value,
        is_mcp: bool,
        input: serde_json::Value,
        output: serde_json::Value,
        output_omitted: bool,
    },
    /// The task a completed Orbit task-create tool call made (`orbit_task_create_row`): the
    /// task's list row, cut to the fields its card reads.
    OrbitTask {
        id: String,
        title: String,
        detail: Option<String>,
        task: serde_json::Value,
    },
    /// A pending approval the user must answer.
    Approval {
        id: String,
        title: String,
        detail: Option<String>,
    },
    /// A provider question (`user_input_request`): pending questions render Conn's interactive
    /// picker; answered ones render the answer history.
    UserInputRequest {
        id: String,
        request_id: String,
        title: Option<String>,
        questions: Vec<UserInputQuestion>,
        status: TurnItemStatus,
        /// True while the request still waits for an answer.
        pending: bool,
        answers: Vec<UserInputAnswer>,
        /// True for `responseMode: "message"` requests, which can be dismissed unanswered.
        dismissible: bool,
        created_at: Option<String>,
    },
    /// A secret request (`secret_request`), answered with `secrets.answerRequest` keyed by `id`.
    SecretRequest {
        id: String,
        label: String,
        reason: String,
        url: Option<String>,
        placeholder: Option<String>,
        /// True when the secret is delivered to the agent as a private file.
        file_delivery: bool,
        status: SecretRequestStatus,
        /// True while the request still waits for an answer.
        pending: bool,
        created_at: Option<String>,
    },
    /// A proposed plan (`proposed_plan`), rendered as Conn's `ProposedPlanCard`.
    ProposedPlan {
        id: String,
        run_id: Option<String>,
        /// The plan's first heading, else `"Proposed plan"`.
        title: String,
        markdown: String,
        streaming: bool,
        status: ItemStatus,
        created_at: Option<String>,
    },
    /// A delegated subagent (`subagent`), rendered as Conn's `SubagentTimelineLink`.
    Subagent {
        id: String,
        child_thread_id: Option<String>,
        title: String,
        /// Provider driver (`codex`, `claudeAgent`, ...).
        role: String,
        status: TurnItemStatus,
        /// One-line progress or result detail.
        summary: Option<String>,
        /// The environment and thread to open when this child ran on another machine.
        remote_child: Option<conn_contract::OrchestrationV2RemoteTaskChild>,
        created_at: Option<String>,
        started_at: Option<String>,
        completed_at: Option<String>,
    },
    /// An error, warning or notice row.
    Notice {
        id: String,
        text: String,
        level: NoticeLevel,
    },
    /// A system notice saying an MCP server needs sign-in (`system_notice` with `mcpSignIn`),
    /// answered with `provider.mcpSignIn.start` and `provider.mcpSignIn.complete`.
    McpSignIn {
        id: String,
        server: String,
        message: String,
        /// The provider session to sign in; without it the notice cannot offer sign-in.
        provider_thread_id: Option<String>,
        /// When the notice last changed, so a sign-in after it settles it.
        notice_at_ms: Option<i64>,
    },
    /// A background command that ended: the `notification` a provider's wake carries for one
    /// command (Claude's `task-notification` for a Bash `run_in_background` task).
    BackgroundCommand {
        id: String,
        /// The server's own summary, whole: `Command "npm test" failed (exit 2)`. The card's
        /// expand panel and the iOS bridge show it as it came.
        summary: String,
        /// The task's description, else its command, as the provider named it.
        label: Option<String>,
        outcome: BackgroundCommandOutcome,
        /// The command's exit code, when the provider reported one.
        exit_code: Option<i64>,
        /// The provider's own summary or output, shown on expand.
        detail: Option<String>,
    },
    /// Several pieces of background work that ended in one wake: the server joins them into one
    /// summary with one shared outcome (`Command "a", command "b" and command "c" failed`).
    BackgroundWork {
        id: String,
        /// The server's own summary, whole. The card's expand panel and the iOS bridge show it.
        summary: String,
        /// The shared outcome. The server says `failed` when any one failed, `were stopped` when
        /// any one was stopped and none failed, and `finished` only when all of them finished.
        outcome: BackgroundCommandOutcome,
        /// How many pieces of work ended.
        count: usize,
        /// The one kind they all share; `None` when kinds mix.
        kind: Option<BackgroundWorkKind>,
        /// Each piece of work in the server's order, duplicates kept. Empty when the server only
        /// counted them (`4 commands failed`).
        items: Vec<BackgroundWorkItem>,
        /// The provider's own summary or output, shown on expand.
        detail: Option<String>,
    },
}

/// The kind of one piece of background work in a notification.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum BackgroundWorkKind {
    Command,
    Monitor,
    Subagent,
    BackgroundTask,
}

impl BackgroundWorkKind {
    const ALL: [Self; 4] = [
        Self::Command,
        Self::Monitor,
        Self::Subagent,
        Self::BackgroundTask,
    ];

    /// The server's noun for one and for several (`Command`, `commands`).
    #[must_use]
    pub fn noun(self) -> (&'static str, &'static str) {
        match self {
            Self::Command => ("Command", "commands"),
            Self::Monitor => ("Monitor", "monitors"),
            Self::Subagent => ("Subagent", "subagents"),
            Self::BackgroundTask => ("Background task", "background tasks"),
        }
    }
}

/// One piece of work a `BackgroundWork` summary names.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BackgroundWorkItem {
    pub kind: BackgroundWorkKind,
    /// The first line of its description or command, as the server cut it.
    pub label: Option<String>,
    /// A command's exit code, when the provider reported one.
    pub exit_code: Option<i64>,
}

/// How a background command ended.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum BackgroundCommandOutcome {
    /// It ran to the end (exit 0, or no exit code reported).
    Finished,
    /// It failed, or exited with a non-zero code.
    Failed,
    /// Someone stopped it.
    Stopped,
}

impl TimelineEntry {
    /// Returns the stable contract item id for this timeline entry.
    #[must_use]
    pub fn id(&self) -> &str {
        match self {
            Self::User { id, .. }
            | Self::QueuedUser { id, .. }
            | Self::Assistant { id, .. }
            | Self::Thinking { id, .. }
            | Self::Tool { id, .. }
            | Self::EmbeddedDocument { id, .. }
            | Self::OrbitTask { id, .. }
            | Self::Approval { id, .. }
            | Self::UserInputRequest { id, .. }
            | Self::SecretRequest { id, .. }
            | Self::ProposedPlan { id, .. }
            | Self::Subagent { id, .. }
            | Self::Notice { id, .. }
            | Self::McpSignIn { id, .. }
            | Self::BackgroundCommand { id, .. }
            | Self::BackgroundWork { id, .. } => id,
        }
    }
}

/// Timing metadata captured for a timeline entry (`startedAt` / `completedAt` / `runId`).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct EntryTiming {
    pub run_id: Option<String>,
    pub started_at_ms: Option<i64>,
    pub completed_at_ms: Option<i64>,
}

/// Start and completion timestamps (Unix ms) for one orchestration run.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct RunTiming {
    pub started_at_ms: Option<i64>,
    pub completed_at_ms: Option<i64>,
}

/// Ready filesystem checkpoint summary for one turn run (`N changed files +A -D`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TurnCheckpointSummary {
    pub run_id: String,
    pub app_run_ordinal: Option<i64>,
    pub file_count: usize,
    pub additions: i64,
    pub deletions: i64,
    /// Changed files with per-file stats. May be a prefix of `file_count` when the server
    /// truncated the list.
    pub files: Vec<TurnCheckpointFile>,
}

/// Run metadata tracked to derive `working`, `active_run_id`, and queued message order.
#[derive(Clone, Debug, PartialEq, Eq)]
struct TrackedRun {
    id: String,
    ordinal: i64,
    user_message_id: String,
    status: RunStatus,
    queue_position: Option<i64>,
    queue_held: bool,
    requested_at: String,
}

/// Derived context window usage for the active provider thread, matching Conn's
/// `deriveLatestContextWindowSnapshot` (`packages/client-runtime/src/state/contextWindow.ts`).
#[derive(Clone, Debug, PartialEq)]
pub struct ThreadContextWindowSnapshot {
    pub used_tokens: f64,
    pub max_tokens: Option<f64>,
    pub total_processed_tokens: Option<f64>,
    pub cost: Option<(f64, String)>,
    pub compacts_automatically: bool,
    pub auto_compact_threshold: Option<f64>,
    pub updated_at: String,
}

#[derive(Clone, Debug, PartialEq)]
struct TrackedProviderThread {
    id: String,
    context_usage: Option<ProviderThreadContextUsage>,
    updated_at: String,
}

#[derive(Clone, Debug, PartialEq)]
struct TrackedProviderTurn {
    id: String,
    provider_thread_id: String,
    token_usage: Option<ProviderTurnTokenUsage>,
}

#[derive(Clone, Debug, PartialEq)]
struct TrackedCompaction {
    id: String,
    provider_thread_id: Option<String>,
    after_token_count: i64,
    before_token_count: Option<i64>,
    updated_at: String,
}

/// Conversation message body tracked for live queued-run presentation and edits.
#[derive(Clone, Debug, PartialEq)]
struct TrackedMessage {
    text: String,
    attachments: Vec<ChatAttachment>,
    created_at: String,
    created_by_agent: bool,
    is_automatic: bool,
    completion: Option<Vec<crate::thread_feed::DelegatedResult>>,
}

/// How the provider can take the answer to one pending runtime request (its
/// `responseCapability`).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct PendingRequest {
    /// The provider session still waits for this answer (`responseCapability.type == "live"`).
    /// A `not_resumable` request stays pending, but answering it reaches nobody.
    pub answerable: bool,
    /// A decline can carry the user's typed feedback (`responseCapability.supportsFeedback`).
    pub supports_feedback: bool,
}

impl PendingRequest {
    /// The request's response capability while it is `pending`; `None` once it is resolved,
    /// expired or cancelled.
    fn from_runtime_request(request: &RuntimeRequest) -> Option<Self> {
        if request.status != RuntimeRequestStatus::Pending {
            return None;
        }
        Some(match &request.response_capability {
            ResponseCapability::Live(live) => Self {
                answerable: true,
                supports_feedback: live.supports_feedback == Some(true),
            },
            _ => Self::default(),
        })
    }
}

/// A pending approval shown in the timeline, joined with its runtime request
/// (Conn's `ThreadPendingApproval`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PendingApproval {
    /// The [`TimelineEntry::Approval`] id.
    pub entry_id: String,
    /// Server request id for `runtime-request.respond`.
    pub request_id: String,
    /// See [`PendingRequest::answerable`].
    pub answerable: bool,
    /// See [`PendingRequest::supports_feedback`].
    pub supports_feedback: bool,
}

/// What an approval asks beyond its timeline title: the approval item's request kind, prompt,
/// reason, app, options and full-access override (Conn's `ThreadPendingApproval`, which the
/// approval panel above the composer shows).
#[derive(Clone, Debug, PartialEq)]
pub struct ApprovalDetails {
    pub request_kind: ProviderRequestKind,
    pub prompt: Option<String>,
    pub reason: Option<String>,
    /// Set when the run has full access but the agent still asks.
    pub full_access_override: Option<FullAccessOverride>,
    pub app_name: Option<String>,
    /// The provider's own choices; `None` means Conn's default three (allow once, allow for the
    /// session, decline).
    pub options: Option<Vec<ProviderApprovalOption>>,
}

impl ApprovalDetails {
    fn from_item(item: &ApprovalRequestItem) -> Self {
        Self {
            request_kind: item.request_kind,
            prompt: non_empty(item.prompt.clone()),
            reason: non_empty(item.reason.clone()),
            full_access_override: item.full_access_override,
            app_name: non_empty(item.app_name.clone()),
            options: item.options.clone(),
        }
    }
}

/// A pending approval of a child thread, as its parent's chat shows it (`ChildThreadApproval`).
#[derive(Clone, Debug, PartialEq)]
pub struct ChildApproval {
    /// The child thread; `runtime-request.respond` goes to it.
    pub thread_id: String,
    pub title: String,
    pub request_id: String,
    /// What the card shows as the command: the prompt, else the request kind
    /// (`approval.detail || approval.requestKind`).
    pub detail: String,
    pub details: ApprovalDetails,
    /// See [`PendingRequest::answerable`].
    pub answerable: bool,
}

/// The pending approvals of `children`, from each child's own thread state, in child order
/// (`childThreadApprovalsAtom`). A child whose thread has not synchronized yet adds none.
#[must_use]
pub fn child_approvals(
    children: &[crate::shell::ChildApprovalThread],
    threads: &HashMap<String, ThreadState>,
) -> Vec<ChildApproval> {
    child_approvals_with(children, |id| threads.get(id))
}

/// [`child_approvals`] for a client that keeps thread states elsewhere than one map.
#[must_use]
pub fn child_approvals_with<'a>(
    children: &[crate::shell::ChildApprovalThread],
    thread: impl Fn(&str) -> Option<&'a ThreadState>,
) -> Vec<ChildApproval> {
    let mut approvals = Vec::new();
    for child in children {
        let Some(thread) = thread(&child.id) else {
            continue;
        };
        for approval in thread.pending_approvals() {
            let Some(details) = thread.approval_details(&approval.entry_id) else {
                continue;
            };
            let detail = details
                .prompt
                .clone()
                .unwrap_or_else(|| request_kind_label(details.request_kind).to_owned());
            approvals.push(ChildApproval {
                thread_id: child.id.clone(),
                title: child.title.clone(),
                request_id: approval.request_id,
                detail,
                details: details.clone(),
                answerable: approval.answerable,
            });
        }
    }
    approvals
}

/// Where an assistant message or a question sits in its run (`assistantMessageIdsBeforeQuestion`).
#[derive(Clone, Debug, PartialEq, Eq)]
struct ItemPlace {
    run_id: Option<String>,
    provider_turn_id: Option<String>,
    ordinal: i64,
}

/// The model a subagent runs on, from the projection's `subagents` and `subagent.updated`.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct SubagentModel {
    /// Model slug (`model`, else the selection's model).
    pub model: Option<String>,
    /// Provider instance that runs the subagent.
    pub instance_id: Option<String>,
    /// Model options (`reasoningEffort`, ...) by option id, as strings.
    pub options: HashMap<String, String>,
}

impl SubagentModel {
    /// The model of a thread that runs on `instance_id` with `selection` (a thread shell's
    /// `modelSelection`), for rows that have no subagent record.
    #[must_use]
    pub fn from_selection(instance_id: &str, selection: &conn_contract::ModelSelection) -> Self {
        let options = selection
            .options
            .as_ref()
            .and_then(Option::as_ref)
            .map(model_option_strings)
            .unwrap_or_default();
        Self {
            model: selection
                .model
                .as_str()
                .map(str::to_owned)
                .and_then(|m| non_empty(Some(m))),
            instance_id: non_empty(Some(instance_id.to_owned())),
            options,
        }
    }

    fn from_subagent(subagent: &conn_contract::OrchestrationV2Subagent) -> Self {
        let selection = subagent.model_selection.as_ref();
        let model = non_empty(subagent.model.clone()).or_else(|| {
            selection
                .and_then(|s| s.model.as_str())
                .map(str::to_owned)
                .and_then(|m| non_empty(Some(m)))
        });
        let options = selection
            .and_then(|s| s.options.as_ref())
            .and_then(Option::as_ref)
            .map(model_option_strings)
            .unwrap_or_default();
        Self {
            model,
            instance_id: non_empty(Some(subagent.provider_instance_id.clone())),
            options,
        }
    }
}

/// A subagent of the thread, from the projection's `subagents` and `subagent.updated`: what the
/// agents capsule and sheet show, without its prompt or result bodies.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SubagentRecord {
    pub id: String,
    pub run_id: Option<String>,
    pub title: String,
    pub status: TurnItemStatus,
    pub provider_instance_id: String,
    pub child_thread_id: Option<String>,
    /// The environment and thread of a child that runs on another machine.
    pub remote_child: Option<(String, String)>,
    pub workflow: bool,
    pub started_at: Option<String>,
    pub updated_at: String,
    pub completed_at: Option<String>,
}

impl SubagentRecord {
    fn from_subagent(subagent: &conn_contract::OrchestrationV2Subagent) -> Self {
        Self {
            id: subagent.id.clone(),
            run_id: subagent.run_id.clone(),
            title: format_subagent_display_title(
                non_empty(subagent.title.clone())
                    .as_deref()
                    .unwrap_or("Subagent"),
            ),
            status: subagent.status,
            provider_instance_id: subagent.provider_instance_id.clone(),
            child_thread_id: non_empty(subagent.child_thread_id.clone()),
            remote_child: subagent
                .remote_child
                .as_ref()
                .map(|child| (child.environment_id.clone(), child.thread_id.clone())),
            workflow: subagent.workflow.is_some(),
            started_at: subagent.started_at.clone(),
            updated_at: subagent.updated_at.clone(),
            completed_at: subagent.completed_at.clone(),
        }
    }

    /// Pending, running or waiting (`isOrchestrationV2WorkActive`).
    #[must_use]
    pub fn live(&self) -> bool {
        matches!(
            self.status,
            TurnItemStatus::Pending | TurnItemStatus::Running | TurnItemStatus::Waiting
        )
    }

    /// Completed, failed, cancelled or interrupted (`isTerminalSubagentStatus`).
    #[must_use]
    pub fn settled(&self) -> bool {
        crate::timeline::subagent_settled(self.status)
    }

    fn order_key(&self) -> i64 {
        self.started_at
            .as_deref()
            .and_then(parse_iso8601_epoch_ms)
            .or_else(|| parse_iso8601_epoch_ms(&self.updated_at))
            .unwrap_or(0)
    }
}

/// The agents of the thread's latest turn (Conn's `deriveThreadTurnSubagents`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TurnAgents<'a> {
    pub run_id: Option<&'a str>,
    pub turn_active: bool,
    /// No later turn has run since these agents' turn.
    pub latest_turn: bool,
    /// In start order.
    pub agents: Vec<&'a SubagentRecord>,
    pub live_count: usize,
    pub settled_count: usize,
}

impl TurnAgents<'_> {
    /// Finished agents stay reachable until a later turn replaces them; workflows always stay
    /// (`resolveSubagentPillSegment`).
    #[must_use]
    pub fn shows_pill(&self) -> bool {
        self.turn_active
            || self.latest_turn
            || self.live_count > 0
            || self.agents.iter().any(|agent| agent.workflow)
    }
}

/// Reads `ModelSelection.options` (`[{"id", "value"}]`, or an object) into string values.
fn model_option_strings(options: &serde_json::Value) -> HashMap<String, String> {
    let text = |value: &serde_json::Value| match value {
        serde_json::Value::String(s) => Some(s.clone()),
        serde_json::Value::Bool(b) => Some(b.to_string()),
        serde_json::Value::Number(n) => Some(n.to_string()),
        _ => None,
    };
    match options {
        serde_json::Value::Array(items) => items
            .iter()
            .filter_map(|item| {
                let id = item.get("id")?.as_str()?.to_owned();
                Some((id, text(item.get("value")?)?))
            })
            .collect(),
        serde_json::Value::Object(map) => map
            .iter()
            .filter_map(|(id, value)| Some((id.clone(), text(value)?)))
            .collect(),
        _ => HashMap::new(),
    }
}

/// One thread's timeline from `orchestration.subscribeThread`.
#[derive(Clone, Debug, Default)]
pub struct ThreadState {
    pub thread_id: String,
    pub entries: Vec<TimelineEntry>,
    pub task_links: crate::ThreadTaskLinks,
    /// True while a turn runs (show the working row and the Stop button).
    pub working: bool,
    pub sequence: Option<i64>,
    pub synchronized: bool,
    /// True once the stream reported `thread.deleted` (T3 `threads.ts` keeps such a thread as
    /// `deleted` with no data), until a stream snapshot shows it again. Nothing of the thread is
    /// cached meanwhile; holders evict it.
    pub deleted: bool,
    /// Server request id of each approval entry, by entry id, for `runtime-request.respond`.
    pub approval_requests: HashMap<String, String>,
    /// Additional card content keyed by the original turn item id.
    pub feed_details: HashMap<String, crate::thread_feed::FeedDetail>,
    /// What each approval entry asks, by entry id.
    pub approval_details: HashMap<String, ApprovalDetails>,
    /// Runtime requests that are still `pending`, by server request id.
    pub pending_requests: HashMap<String, PendingRequest>,
    /// Per-entry run association and start/completion timestamps (Unix ms).
    pub entry_timings: HashMap<String, EntryTiming>,
    /// Per-run start/completion timestamps (Unix ms).
    pub run_timings: HashMap<String, RunTiming>,
    /// Ready filesystem checkpoints with changed files, keyed by `run_id`.
    pub turn_checkpoints: HashMap<String, TurnCheckpointSummary>,
    /// The model of each subagent, by subagent id.
    pub subagent_models: HashMap<String, SubagentModel>,
    /// The subagent id behind each `subagent` timeline entry, by entry id.
    pub subagent_of_entry: HashMap<String, String>,
    /// Every subagent of the thread, by subagent id, whether or not its turn item is loaded.
    pub subagents: HashMap<String, SubagentRecord>,
    /// What [`Self::agent_wakeups`] keeps of the agent's scheduling tool calls (`ScheduleWakeup`,
    /// `CronCreate`, `CronDelete`). A timeline row drops the call's input, so the calls are read
    /// as they arrive, and the ledger drops the ones that no longer matter.
    pub(crate) schedule_calls: ScheduleLedger,
    /// Changes whenever [`Self::apply`], [`Self::apply_projection`], or
    /// [`Self::prepend_history_page`] runs, and is unique across all thread states,
    /// so views can skip re-syncing a timeline that did not change.
    pub revision: u64,
    /// Opaque server cursor for fetching older history pages before `entries`.
    pub history_cursor: Option<String>,
    /// True when older history pages exist on the server before `entries`.
    pub has_more_history: bool,
    /// True while an on-demand earlier-history page request is in flight.
    pub loading_earlier: bool,
    active_provider_thread_id: Option<String>,
    /// The thread's own record: from the projection, then each thread-level event's payload
    /// (`thread.model-selection-updated`, `thread.metadata-updated`, `thread.provider-switched`,
    /// ...), so its model, provider, project and worktree stay current.
    thread: Option<Box<conn_contract::OrchestrationV2AppThread>>,
    provider_threads: HashMap<String, TrackedProviderThread>,
    provider_turns: Vec<TrackedProviderTurn>,
    compactions: Vec<TrackedCompaction>,
    runs: HashMap<String, TrackedRun>,
    messages: HashMap<String, TrackedMessage>,
    /// Where each assistant message and question sits in its run, by item id.
    places: HashMap<String, ItemPlace>,
    /// The server's timeline place of each of the thread's own rows, by entry id: a row that
    /// arrives late (a catch-up sends rows by when they last changed) still lands in order.
    ordinals: HashMap<String, i64>,
}

impl ThreadState {
    /// Creates an empty thread state for `thread_id`.
    #[must_use]
    pub fn new(thread_id: impl Into<String>) -> Self {
        Self {
            thread_id: thread_id.into(),
            revision: next_revision(),
            ..Self::default()
        }
    }

    /// The timeline's approvals whose runtime request is still pending, in timeline order
    /// (Conn's `derivePendingThreadRequests` approvals). An approval card whose request was
    /// already answered, expired or cancelled is left out.
    #[must_use]
    pub fn pending_approvals(&self) -> Vec<PendingApproval> {
        self.entries
            .iter()
            .filter_map(|entry| {
                let TimelineEntry::Approval { id, .. } = entry else {
                    return None;
                };
                let request_id = self.approval_requests.get(id)?;
                let pending = self.pending_requests.get(request_id)?;
                Some(PendingApproval {
                    entry_id: id.clone(),
                    request_id: request_id.clone(),
                    answerable: pending.answerable,
                    supports_feedback: pending.supports_feedback,
                })
            })
            .collect()
    }

    /// What approval entry `entry_id` asks: its request kind, prompt, reason, app, options and
    /// full-access override.
    #[must_use]
    pub fn approval_details(&self, entry_id: &str) -> Option<&ApprovalDetails> {
        self.approval_details.get(entry_id)
    }

    /// The thread's record once a projection arrived. Only model, provider, project and worktree
    /// are kept current by events; visit counts and pull-request links may be stale.
    #[must_use]
    pub fn thread(&self) -> Option<&conn_contract::OrchestrationV2AppThread> {
        self.thread.as_deref()
    }

    /// What the agent wrote just before it asked question `entry_id`: the markdown of the last
    /// assistant message of the same run and provider turn that comes before it, or `None` when
    /// that message has no text (Conn's `contextMessageIds.at(-1)`).
    #[must_use]
    pub fn question_context(&self, entry_id: &str) -> Option<&str> {
        let question = self.places.get(entry_id)?;
        question.run_id.as_ref()?;
        let (context_id, _) = self
            .places
            .iter()
            .filter(|(_, place)| {
                place.run_id == question.run_id
                    && place.ordinal < question.ordinal
                    && (place.provider_turn_id.is_none()
                        || question.provider_turn_id.is_none()
                        || place.provider_turn_id == question.provider_turn_id)
            })
            .filter(|(id, _)| {
                self.entries
                    .iter()
                    .any(|e| matches!(e, TimelineEntry::Assistant { id: a, .. } if a == *id))
            })
            .max_by_key(|(_, place)| place.ordinal)?;
        self.entries.iter().find_map(|entry| match entry {
            TimelineEntry::Assistant { id, markdown, .. } if id == context_id => {
                Some(markdown.as_str()).filter(|text| !text.trim().is_empty())
            }
            _ => None,
        })
    }

    /// When a group of work entries started: the earliest `started_at_ms` among them, else the
    /// owning run's start. A running group's clock counts from here.
    #[must_use]
    pub fn work_group_started_at_ms(&self, entry_ids: &[&str]) -> Option<i64> {
        let earliest = entry_ids
            .iter()
            .filter_map(|id| self.entry_timings.get(*id))
            .filter_map(|timing| timing.started_at_ms)
            .min();
        earliest.or_else(|| {
            entry_ids
                .iter()
                .filter_map(|id| self.entry_timings.get(*id))
                .find_map(|timing| timing.run_id.as_deref())
                .and_then(|run| self.run_timings.get(run))
                .and_then(|run| run.started_at_ms)
        })
    }

    /// Computes the elapsed duration in milliseconds for a contiguous group of work entries.
    ///
    /// Uses the earliest `started_at_ms` to latest `completed_at_ms` across `entry_ids`, falling
    /// back to the owning run's timestamps when all entries belong to one completed run.
    #[must_use]
    pub fn work_group_duration_ms(&self, entry_ids: &[&str]) -> Option<u64> {
        let mut min_start: Option<i64> = None;
        let mut max_end: Option<i64> = None;
        let mut single_run: Option<&str> = None;
        let mut multiple_runs = false;

        for id in entry_ids {
            if let Some(timing) = self.entry_timings.get(*id) {
                if let Some(start) = timing.started_at_ms {
                    min_start = Some(min_start.map_or(start, |cur| cur.min(start)));
                }
                if let Some(end) = timing.completed_at_ms {
                    max_end = Some(max_end.map_or(end, |cur| cur.max(end)));
                }
                if let Some(run_id) = timing.run_id.as_deref() {
                    match single_run {
                        None => single_run = Some(run_id),
                        Some(existing) if existing != run_id => multiple_runs = true,
                        Some(_) => {}
                    }
                }
            }
        }

        if let (Some(start), Some(end)) = (min_start, max_end)
            && end > start
        {
            return u64::try_from(end - start).ok();
        }
        if !multiple_runs
            && let Some(run_id) = single_run
            && let Some(run) = self.run_timings.get(run_id)
            && let (Some(start), Some(end)) = (run.started_at_ms, run.completed_at_ms)
            && end > start
        {
            return u64::try_from(end - start).ok();
        }
        None
    }

    /// Returns the `run_id` associated with `entry_id`, when known.
    #[must_use]
    pub fn entry_run_id(&self, entry_id: &str) -> Option<&str> {
        self.entry_timings
            .get(entry_id)
            .and_then(|t| t.run_id.as_deref())
    }

    /// Returns the ready changed-files checkpoint for `run_id`, when non-empty.
    #[must_use]
    pub fn checkpoint_for_run(&self, run_id: &str) -> Option<&TurnCheckpointSummary> {
        self.turn_checkpoints.get(run_id)
    }

    /// Returns the id of the latest active (`preparing`/`starting`/`running`/`waiting`) run,
    /// matching Conn's `resolveActiveThreadRun`. Used to decide whether `Send now` on a queued
    /// message dispatches `queued-message.promote-to-steer` or `queued-run.start`.
    #[must_use]
    pub fn active_run_id(&self) -> Option<&str> {
        self.runs
            .values()
            .filter(|run| is_run_active(run.status))
            .max_by_key(|run| run.ordinal)
            .map(|run| run.id.as_str())
    }

    /// When the running turn's work started (Unix ms, server clock): the active run's work start,
    /// else its request; while only a queued run waits to start, that run's. One value for the
    /// whole run, so a "Working for" clock never restarts between its tool batches.
    #[must_use]
    pub fn active_work_started_at_ms(&self) -> Option<i64> {
        let run = match self.active_run_id() {
            Some(id) => self.runs.get(id)?,
            None => self
                .runs
                .values()
                .filter(|run| is_tracked_run_working(run))
                .max_by_key(|run| run.ordinal)?,
        };
        self.run_timings
            .get(&run.id)
            .and_then(|timing| timing.started_at_ms)
            .or_else(|| parse_iso8601_epoch_ms(&run.requested_at))
    }

    /// The agents of the latest turn, plus any still live from an earlier one and every workflow
    /// (Conn's `deriveThreadTurnSubagents`). `None` when the thread has none.
    #[must_use]
    pub fn turn_agents(&self) -> Option<TurnAgents<'_>> {
        let rolled_back = |run_id: &str| {
            self.runs
                .get(run_id)
                .is_some_and(|run| run.status == RunStatus::RolledBack)
        };
        let mut eligible: Vec<&SubagentRecord> = self
            .subagents
            .values()
            .filter(|agent| agent.run_id.as_deref().is_none_or(|run| !rolled_back(run)))
            .collect();
        eligible.sort_by(|a, b| {
            a.order_key()
                .cmp(&b.order_key())
                .then_with(|| a.id.cmp(&b.id))
        });
        let first = *eligible.first()?;
        let active_run = self.active_run_id();
        let latest_updated = eligible.iter().fold(first, |latest, agent| {
            let at = parse_iso8601_epoch_ms(&agent.updated_at).unwrap_or(0);
            if at > parse_iso8601_epoch_ms(&latest.updated_at).unwrap_or(0) {
                agent
            } else {
                latest
            }
        });
        // Ordinal, not arrival: queued and never-started runs have not replaced anything yet.
        let latest_started_run = self
            .runs
            .values()
            .filter(|run| {
                run.status != RunStatus::RolledBack
                    && self
                        .run_timings
                        .get(&run.id)
                        .is_some_and(|timing| timing.started_at_ms.is_some())
            })
            .max_by_key(|run| run.ordinal)
            .map(|run| run.id.as_str());
        let latest_started_has_agents = latest_started_run
            .is_some_and(|run| eligible.iter().any(|a| a.run_id.as_deref() == Some(run)));
        let run_id = active_run.or(if latest_started_has_agents {
            latest_started_run
        } else {
            latest_updated.run_id.as_deref()
        });
        let agents: Vec<&SubagentRecord> = eligible
            .into_iter()
            .filter(|agent| agent.run_id.as_deref() == run_id || agent.live() || agent.workflow)
            .collect();
        if agents.is_empty() {
            return None;
        }
        Some(TurnAgents {
            run_id,
            turn_active: active_run.is_some(),
            latest_turn: run_id.is_none()
                || latest_started_run.is_none()
                || run_id == latest_started_run,
            live_count: agents.iter().filter(|agent| agent.live()).count(),
            settled_count: agents.iter().filter(|agent| agent.settled()).count(),
            agents,
        })
    }

    /// Returns the status of run `run_id`, when tracked.
    #[must_use]
    pub fn run_status(&self, run_id: &str) -> Option<RunStatus> {
        self.runs.get(run_id).map(|run| run.status)
    }

    /// Returns the id of the latest run by ordinal (Conn's `latestRun`).
    #[must_use]
    pub fn latest_run_id(&self) -> Option<&str> {
        self.runs
            .values()
            .max_by_key(|run| run.ordinal)
            .map(|run| run.id.as_str())
    }

    /// Derives the active provider thread's context window snapshot, matching Conn's
    /// `latestProviderTurnTokenUsage` + `deriveLatestContextWindowSnapshot`.
    #[must_use]
    pub fn context_window(&self) -> Option<ThreadContextWindowSnapshot> {
        let active_provider_thread = self
            .active_provider_thread_id
            .as_deref()
            .and_then(|id| self.provider_threads.get(id));

        // 1. Newest live `provider_turn.token_usage` on the active provider thread.
        let mut latest_turn_usage: Option<(&ProviderTurnTokenUsage, Option<i64>)> = None;
        for turn in &self.provider_turns {
            let Some(usage) = turn.token_usage.as_ref() else {
                continue;
            };
            if let Some(pt) = active_provider_thread
                && turn.provider_thread_id != pt.id
            {
                continue;
            }
            let ts = parse_iso8601_epoch_ms(&usage.updated_at);
            let is_newer = match latest_turn_usage {
                None => true,
                Some((_, prev_ts)) => match (ts, prev_ts) {
                    (Some(cur), Some(prev)) => cur >= prev,
                    (Some(_), None) => true,
                    (None, Some(_)) => false,
                    (None, None) => true,
                },
            };
            if is_newer {
                latest_turn_usage = Some((usage, ts));
            }
        }
        if let Some((usage, _)) = latest_turn_usage {
            return Some(ThreadContextWindowSnapshot {
                used_tokens: usage.used_tokens.max(0) as f64,
                max_tokens: usage.max_tokens.flatten().map(|v| v as f64),
                total_processed_tokens: None,
                cost: None,
                compacts_automatically: true,
                auto_compact_threshold: usage.auto_compact_threshold.map(|v| v as f64),
                updated_at: usage.updated_at.clone(),
            });
        }

        // 2. Active provider thread's persisted `context_usage`.
        if let Some(pt) = active_provider_thread
            && let Some(usage) = pt.context_usage.as_ref()
        {
            return Some(ThreadContextWindowSnapshot {
                used_tokens: usage.used_tokens.max(0) as f64,
                max_tokens: usage.max_tokens.map(|v| v as f64),
                total_processed_tokens: usage.total_processed_tokens.map(|v| v as f64),
                cost: usage.cost.as_ref().map(|c| (c.amount, c.currency.clone())),
                compacts_automatically: usage.compacts_automatically.unwrap_or(false),
                auto_compact_threshold: usage.auto_compact_threshold.map(|v| v as f64),
                updated_at: pt.updated_at.clone(),
            });
        }

        // 3. Fallback to the latest compaction turn item for the active provider thread.
        for compaction in self.compactions.iter().rev() {
            if let Some(pt) = active_provider_thread
                && let Some(cp_pt) = compaction.provider_thread_id.as_deref()
                && cp_pt != pt.id
            {
                continue;
            }
            return Some(ThreadContextWindowSnapshot {
                used_tokens: compaction.after_token_count as f64,
                max_tokens: None,
                total_processed_tokens: compaction.before_token_count.map(|v| v as f64),
                cost: None,
                compacts_automatically: true,
                auto_compact_threshold: None,
                updated_at: compaction.updated_at.clone(),
            });
        }

        None
    }

    fn record_provider_thread(&mut self, pt: &ProviderThread) -> bool {
        let next = TrackedProviderThread {
            id: pt.id.clone(),
            context_usage: pt.context_usage.clone().flatten(),
            updated_at: pt.updated_at.clone(),
        };
        let changed = self.provider_threads.get(&pt.id) != Some(&next);
        self.provider_threads.insert(pt.id.clone(), next);
        changed
    }

    fn record_provider_turn(&mut self, turn: &ProviderTurn) -> bool {
        let existing_idx = self.provider_turns.iter().position(|t| t.id == turn.id);
        let preserved_usage = turn
            .token_usage
            .clone()
            .or_else(|| existing_idx.and_then(|idx| self.provider_turns[idx].token_usage.clone()));
        let next = TrackedProviderTurn {
            id: turn.id.clone(),
            provider_thread_id: turn.provider_thread_id.clone(),
            token_usage: preserved_usage,
        };
        if let Some(idx) = existing_idx {
            if self.provider_turns[idx] == next {
                return false;
            }
            self.provider_turns[idx] = next;
        } else {
            self.provider_turns.push(next);
        }
        true
    }

    fn record_compaction(&mut self, item: &CompactionItem) -> bool {
        let Some(after) = item.after_token_count.filter(|&v| v >= 0) else {
            return false;
        };
        let next = TrackedCompaction {
            id: item.id.clone(),
            provider_thread_id: item.provider_thread_id.clone(),
            after_token_count: after,
            before_token_count: item.before_token_count.filter(|&v| v >= 0),
            updated_at: item
                .started_at
                .clone()
                .unwrap_or_else(|| item.updated_at.clone()),
        };
        if let Some(existing) = self.compactions.iter_mut().find(|c| c.id == next.id) {
            if *existing == next {
                return false;
            }
            *existing = next;
        } else {
            self.compactions.push(next);
        }
        true
    }

    /// Replaces this thread's timeline from a full [`conn_contract::OrchestrationV2ThreadProjection`]
    /// (from `subscribeThread` snapshots or `orchestration.launchThread` responses).
    pub fn apply_projection(
        &mut self,
        projection: conn_contract::OrchestrationV2ThreadProjection,
        sequence: Option<i64>,
    ) {
        self.apply_snapshot_projection(projection, sequence, None);
    }

    fn apply_snapshot_projection(
        &mut self,
        projection: conn_contract::OrchestrationV2ThreadProjection,
        sequence: Option<i64>,
        cursor: Option<String>,
    ) {
        self.task_links.begin_snapshot(cursor.as_deref());
        self.revision = next_revision();
        self.thread = Some(Box::new(projection.thread.clone()));
        self.thread_id = projection.thread.id;
        self.active_provider_thread_id = projection.thread.active_provider_thread_id;
        if let Some(seq) = sequence {
            self.advance_sequence(seq);
        }

        self.provider_threads.clear();
        for pt in &projection.provider_threads {
            self.record_provider_thread(pt);
        }
        self.provider_turns.clear();
        for turn in &projection.provider_turns {
            self.record_provider_turn(turn);
        }
        self.compactions.clear();

        self.runs.clear();
        self.run_timings.clear();
        for run in &projection.runs {
            self.record_run(run);
            self.record_run_timing(run);
        }
        self.working = self.runs.values().any(is_tracked_run_working);

        self.messages.clear();
        for message in &projection.messages {
            self.record_message(message);
        }

        self.turn_checkpoints.clear();
        self.places.clear();
        for checkpoint in &projection.checkpoints {
            self.record_checkpoint(checkpoint);
        }

        self.approval_requests.clear();
        self.approval_details.clear();
        self.feed_details.clear();
        self.schedule_calls.clear();
        self.pending_requests = projection
            .runtime_requests
            .iter()
            .filter_map(|request| {
                PendingRequest::from_runtime_request(request).map(|p| (request.id.clone(), p))
            })
            .collect();
        self.entry_timings.clear();

        // Index canonical message & subagent bodies so snapshots compacted with
        // `acceptDedupedBodies: true` (`textOmitted` / `promptOmitted` / `resultOmitted`)
        // restore their full text cleanly.
        let message_texts: HashMap<&str, &str> = projection
            .messages
            .iter()
            .map(|m| (m.id.as_str(), m.text.as_str()))
            .collect();
        let subagent_bodies: HashMap<&str, (&str, Option<&str>)> = projection
            .subagents
            .iter()
            .map(|s| (s.id.as_str(), (s.prompt.as_str(), s.result.as_deref())))
            .collect();

        let capacity = if !projection.visible_turn_items.is_empty() {
            projection.visible_turn_items.len()
        } else {
            projection.turn_items.len()
        };
        self.subagent_models = projection
            .subagents
            .iter()
            .map(|s| (s.id.clone(), SubagentModel::from_subagent(s)))
            .collect();
        self.subagents = projection
            .subagents
            .iter()
            .map(|s| (s.id.clone(), SubagentRecord::from_subagent(s)))
            .collect();
        self.subagent_of_entry.clear();
        self.ordinals.clear();
        let own_thread = self.thread_id.clone();
        let mut entries = Vec::with_capacity(capacity);
        let mut entry_index: HashMap<String, usize> = HashMap::with_capacity(capacity);
        let mut ingest = |mut item: ProjectionTurnItem, source: Option<(String, String)>| {
            hydrate_deduped_projection_item(&mut item, &message_texts, &subagent_bodies);
            if let Some((id, detail)) = projection_feed_detail(&item) {
                self.feed_details.insert(id, detail);
            }
            if let ProjectionTurnItem::DynamicTool(tool) = &item
                && let Some(call) = ScheduleCall::from_item(tool)
            {
                self.schedule_calls.observe(&tool.id, Some(call));
            }
            if let ProjectionTurnItem::Subagent(sub) = &item {
                self.subagent_of_entry
                    .insert(sub.id.clone(), sub.subagent_id.clone());
            }
            if let ProjectionTurnItem::Compaction(c) = &item {
                self.record_compaction(c);
            }
            if let ProjectionTurnItem::ApprovalRequest(i) = &item {
                self.approval_requests
                    .insert(i.id.clone(), i.request_id.clone());
                self.approval_details
                    .insert(i.id.clone(), ApprovalDetails::from_item(i));
            }
            if let Some((id, timing)) = extract_projection_timing(&item) {
                self.entry_timings.insert(id, timing);
            }
            if let Some((id, place)) = place_of_projection_item(&item) {
                self.places.insert(id, place);
            }
            let own = source
                .as_ref()
                .is_none_or(|(thread, _)| *thread == own_thread);
            let ordinal = own.then(|| projection_item_ordinal(&item)).flatten();
            if let Some(entry) = map_projection_turn_item(item, source) {
                if let Some(ordinal) = ordinal {
                    self.ordinals.insert(entry.id().to_owned(), ordinal);
                }
                if let Some(&idx) = entry_index.get(entry.id()) {
                    entries[idx] = entry;
                } else {
                    let idx = entries.len();
                    entry_index.insert(entry.id().to_owned(), idx);
                    entries.push(entry);
                }
            }
        };

        if !projection.visible_turn_items.is_empty() {
            let mut rows = projection.visible_turn_items;
            rows.sort_by_key(|row| row.position);
            for row in rows {
                ingest(row.item, Some((row.source_thread_id, row.source_item_id)));
            }
        } else {
            for turn_item in projection.turn_items {
                ingest(turn_item, None);
            }
        }
        for entry in &entries {
            self.task_links.observe_entry(entry);
        }
        self.entries = entries;
        self.history_cursor = cursor;
        self.has_more_history = false;
        self.loading_earlier = false;
        // The caller may still set `has_more_history`: keep the deletes an older page needs.
        self.schedule_calls.prune(&self.run_timings, true);
        self.reconcile_queued_runs(true);
    }

    /// Drops the scheduling calls that no longer matter (see [`ScheduleLedger`]).
    fn prune_schedule_calls(&mut self) {
        self.schedule_calls
            .prune(&self.run_timings, self.has_more_history);
    }

    /// Replaces this thread's timeline from an [`conn_contract::OrchestrationV2ThreadDetailSnapshot`],
    /// preserving any bounded-snapshot history pagination cursor and flag.
    pub fn apply_detail_snapshot(
        &mut self,
        snapshot: conn_contract::OrchestrationV2ThreadDetailSnapshot,
    ) {
        self.apply_snapshot_projection(
            snapshot.projection,
            Some(snapshot.snapshot_sequence),
            snapshot.history_cursor.flatten(),
        );
        self.has_more_history = snapshot.has_more_history.unwrap_or(false);
        self.loading_earlier = false;
        self.prune_schedule_calls();
    }

    /// Prepends one older history page returned by `GET /api/orchestration/threads/:id/history`
    /// ahead of existing timeline entries, deduplicating by entry ID and updating pagination
    /// metadata (`history_cursor`, `has_more_history`, `loading_earlier`).
    ///
    /// Returns the number of newly prepended [`TimelineEntry`] rows.
    pub fn prepend_history_page(
        &mut self,
        page: conn_contract::OrchestrationV2ThreadHistoryPage,
    ) -> usize {
        let existing_ids: HashSet<String> = self
            .entries
            .iter()
            .map(|entry| entry.id().to_owned())
            .collect();

        // The page's subagent records: a card far up the thread needs its model and status.
        for sub in page.subagents.iter().flatten() {
            self.subagent_models
                .entry(sub.id.clone())
                .or_insert_with(|| SubagentModel::from_subagent(sub));
            self.subagents
                .entry(sub.id.clone())
                .or_insert_with(|| SubagentRecord::from_subagent(sub));
        }
        let mut rows = page.items;
        rows.sort_by_key(|row| row.position);

        let mut prepended = Vec::with_capacity(rows.len());
        let mut prepended_index: HashMap<String, usize> = HashMap::with_capacity(rows.len());
        let mut older_calls: Vec<(String, ScheduleCall)> = Vec::new();

        for row in rows {
            let item = row.item;
            if let ProjectionTurnItem::Subagent(sub) = &item {
                self.subagent_of_entry
                    .entry(sub.id.clone())
                    .or_insert_with(|| sub.subagent_id.clone());
            }
            let feed_detail = projection_feed_detail(&item);
            let schedule_call = match &item {
                ProjectionTurnItem::DynamicTool(tool) => {
                    ScheduleCall::from_item(tool).map(|call| (tool.id.clone(), call))
                }
                _ => None,
            };
            let approval_pair = match &item {
                ProjectionTurnItem::ApprovalRequest(i) => Some((
                    i.id.clone(),
                    i.request_id.clone(),
                    ApprovalDetails::from_item(i),
                )),
                _ => None,
            };
            let timing = extract_projection_timing(&item);
            let place = place_of_projection_item(&item);
            let ordinal = (row.source_thread_id == self.thread_id)
                .then(|| projection_item_ordinal(&item))
                .flatten();

            let Some(entry) =
                map_projection_turn_item(item, Some((row.source_thread_id, row.source_item_id)))
            else {
                continue;
            };
            if let Some(ordinal) = ordinal {
                self.ordinals
                    .entry(entry.id().to_owned())
                    .or_insert(ordinal);
            }
            self.task_links.observe_entry(&entry);
            if existing_ids.contains(entry.id()) {
                continue;
            }
            if let Some((id, detail)) = feed_detail {
                self.feed_details.entry(id).or_insert(detail);
            }
            if let Some(call) = schedule_call {
                older_calls.push(call);
            }
            if let Some((id, request_id, details)) = approval_pair {
                self.approval_details.entry(id.clone()).or_insert(details);
                self.approval_requests.entry(id).or_insert(request_id);
            }
            if let Some((id, entry_timing)) = timing {
                self.entry_timings.entry(id).or_insert(entry_timing);
            }
            if let Some((id, place)) = place {
                self.places.entry(id).or_insert(place);
            }
            if let Some(&idx) = prepended_index.get(entry.id()) {
                prepended[idx] = entry;
            } else {
                let idx = prepended.len();
                prepended_index.insert(entry.id().to_owned(), idx);
                prepended.push(entry);
            }
        }

        self.schedule_calls.observe_older(older_calls);
        let prepended_count = prepended.len();
        if prepended_count > 0 {
            prepended.append(&mut self.entries);
            self.entries = prepended;
        }

        self.history_cursor = page.next_cursor;
        self.has_more_history = page.has_more_history;
        self.loading_earlier = false;
        self.prune_schedule_calls();
        self.revision = next_revision();
        prepended_count
    }

    /// Applies one `subscribeThread` stream item.
    ///
    /// Returns `true` when timeline entries, the `working` state or
    /// [`Self::pending_requests`] changed.
    pub fn apply(&mut self, item: ThreadStreamItem) -> bool {
        self.revision = next_revision();
        match item {
            ThreadStreamItem::Synchronized(_) => {
                self.synchronized = true;
                false
            }
            ThreadStreamItem::Snapshot(snapshot) => {
                // The stream's snapshot is the server's thread now, as when it was created again.
                self.deleted = false;
                self.apply_snapshot_projection(
                    snapshot.projection,
                    Some(snapshot.snapshot_sequence),
                    snapshot.history_cursor.flatten(),
                );
                self.has_more_history = snapshot.has_more_history.unwrap_or(false);
                self.loading_earlier = false;
                self.prune_schedule_calls();
                true
            }
            ThreadStreamItem::Event(event_item) => {
                self.advance_sequence(event_item.sequence);
                self.apply_domain_event(event_item.event)
            }
            ThreadStreamItem::Event2(event_item) => {
                self.advance_sequence(event_item.sequence);
                self.apply_fallback_event(&event_item.event.r#type, event_item.event.payload)
            }
        }
    }

    /// The thread was deleted: nothing of its cached projection stays to show or answer.
    fn clear_deleted(&mut self) -> bool {
        let changed = !self.deleted || !self.entries.is_empty() || self.working;
        *self = Self {
            thread_id: std::mem::take(&mut self.thread_id),
            sequence: self.sequence,
            synchronized: self.synchronized,
            revision: self.revision,
            deleted: true,
            ..Self::default()
        };
        changed
    }

    fn advance_sequence(&mut self, seq: i64) {
        self.sequence = Some(self.sequence.map_or(seq, |prev| prev.max(seq)));
    }

    /// Returns whether the run's timing changed.
    fn record_run_timing(&mut self, run: &Run) -> bool {
        let started = run
            .work_started_at
            .as_deref()
            .or(run.started_at.as_deref())
            .and_then(parse_iso8601_epoch_ms);
        let completed = run.completed_at.as_deref().and_then(parse_iso8601_epoch_ms);
        let timing = RunTiming {
            started_at_ms: started,
            completed_at_ms: completed,
        };
        self.run_timings.insert(run.id.clone(), timing) != Some(timing)
    }

    fn record_checkpoint(&mut self, cp: &Checkpoint) -> bool {
        if cp.status != CheckpointStatus::Ready {
            return false;
        }
        let Some(run_id) = cp.run_id.as_ref().filter(|s| !s.is_empty()) else {
            return false;
        };
        let (file_count, additions, deletions) = if let Some(totals) = &cp.files_total {
            (
                usize::try_from(totals.count.max(0)).unwrap_or(0),
                totals.additions,
                totals.deletions,
            )
        } else {
            let adds: i64 = cp.files.iter().map(|f| f.additions).sum();
            let dels: i64 = cp.files.iter().map(|f| f.deletions).sum();
            (cp.files.len(), adds, dels)
        };
        if file_count == 0 {
            return false;
        }
        let summary = TurnCheckpointSummary {
            run_id: run_id.clone(),
            app_run_ordinal: cp.app_run_ordinal,
            file_count,
            additions,
            deletions,
            files: cp
                .files
                .iter()
                .map(|f| TurnCheckpointFile {
                    path: f.path.clone(),
                    kind: f.kind.clone(),
                    additions: f.additions,
                    deletions: f.deletions,
                })
                .collect(),
        };
        let changed = self.turn_checkpoints.get(run_id) != Some(&summary);
        self.turn_checkpoints.insert(run_id.clone(), summary);
        changed
    }

    /// Returns whether the tracked run changed.
    fn record_run(&mut self, run: &Run) -> bool {
        let tracked = TrackedRun {
            id: run.id.clone(),
            ordinal: run.ordinal,
            user_message_id: run.user_message_id.clone(),
            status: run.status,
            queue_position: run.queue_position.flatten(),
            queue_held: run.queue_held == Some(true),
            requested_at: run.requested_at.clone(),
        };
        self.runs.insert(run.id.clone(), tracked.clone()) != Some(tracked)
    }

    pub fn delegated_results(&self, id: &str) -> Option<&[crate::thread_feed::DelegatedResult]> {
        use crate::thread_feed::FeedDetail;
        match self.feed_details.get(id)? {
            FeedDetail::Delegated(results) => Some(results),
            FeedDetail::DelegatedNotice { run, tasks } => {
                // Older servers replace the turn item with a receipt but keep the full wake in messages.
                let message = id
                    .strip_prefix("turn-item:")
                    .and_then(|key| self.messages.get(key))
                    .or_else(|| {
                        self.messages
                            .get(&self.runs.get(run.as_ref()?)?.user_message_id)
                    });
                Some(
                    message
                        .and_then(|m| m.completion.as_deref())
                        .filter(|results| results.iter().all(|result| tasks.contains(&result.task)))
                        .unwrap_or_default(),
                )
            }
            _ => None,
        }
    }

    fn record_message(&mut self, msg: &ConversationMessage) {
        let owned = msg.delegated_completion.is_some()
            || (msg.created_by == Actor::Agent
                && msg.creation_source == conn_contract::OrchestrationV2CreationSource::Server);
        let completion = owned
            .then(|| crate::thread_feed::completion_results(&msg.text))
            .flatten();
        let is_automatic = msg.delegated_completion.is_some()
            || msg.notification.is_some()
            || completion.is_some();
        self.messages.insert(
            msg.id.clone(),
            TrackedMessage {
                text: msg.text.clone(),
                attachments: msg.attachments.clone(),
                created_at: msg.created_at.clone(),
                created_by_agent: is_agent_origin(msg.created_by, msg.creation_source),
                is_automatic,
                completion,
            },
        );
    }

    /// Reconciles `TimelineEntry::QueuedUser` entries at the bottom of `self.entries` against
    /// tracked `runs` and `messages`, matching Conn's `deriveThreadQueueWorkflowState`.
    fn reconcile_queued_runs(&mut self, allow_placeholder: bool) -> bool {
        let mut queued_runs: Vec<&TrackedRun> = self
            .runs
            .values()
            .filter(|run| {
                run.status == RunStatus::Queued
                    && !self
                        .messages
                        .get(&run.user_message_id)
                        .is_some_and(|m| m.is_automatic)
            })
            .collect();
        queued_runs.sort_by_key(|run| (run.queue_position.unwrap_or(run.ordinal), run.ordinal));

        let mut existing_queued: Vec<TimelineEntry> = Vec::new();
        let mut non_queued: Vec<TimelineEntry> = Vec::with_capacity(self.entries.len());
        let mut saw_queued = false;
        let mut interleaved = false;
        for entry in std::mem::take(&mut self.entries) {
            if matches!(entry, TimelineEntry::QueuedUser { .. }) {
                saw_queued = true;
                existing_queued.push(entry);
            } else {
                if saw_queued {
                    interleaved = true;
                }
                non_queued.push(entry);
            }
        }

        let old_queued = existing_queued.clone();
        let mut next_queued: Vec<TimelineEntry> = Vec::with_capacity(queued_runs.len());
        let mut consumed = vec![false; existing_queued.len()];
        let mut seen_ids: std::collections::HashSet<String> = std::collections::HashSet::new();

        for run in &queued_runs {
            let existing_idx = existing_queued.iter().enumerate().find_map(|(idx, e)| {
                if consumed[idx] {
                    return None;
                }
                match e {
                    TimelineEntry::QueuedUser {
                        run_id, message_id, ..
                    } if run_id == &run.id || message_id == &run.user_message_id => Some(idx),
                    _ => None,
                }
            });

            if let Some(msg) = self.messages.get(&run.user_message_id) {
                let mut id = existing_idx
                    .map(|idx| existing_queued[idx].id().to_owned())
                    .unwrap_or_else(|| format!("turn-item:{}", run.user_message_id));
                if !seen_ids.insert(id.clone()) {
                    id = format!("turn-item:{}:{}", run.user_message_id, run.id);
                    seen_ids.insert(id.clone());
                }
                if let Some(idx) = existing_idx {
                    consumed[idx] = true;
                }
                next_queued.push(TimelineEntry::QueuedUser {
                    id,
                    run_id: run.id.clone(),
                    message_id: run.user_message_id.clone(),
                    text: msg.text.clone(),
                    attachments: msg.attachments.clone(),
                    created_at: msg.created_at.clone(),
                    created_by_agent: msg.created_by_agent,
                });
            } else if let Some(idx) = existing_idx {
                consumed[idx] = true;
                let mut entry = existing_queued[idx].clone();
                if let TimelineEntry::QueuedUser {
                    ref mut id,
                    ref run_id,
                    ref message_id,
                    ..
                } = entry
                    && !seen_ids.insert(id.clone())
                {
                    *id = format!("turn-item:{message_id}:{run_id}");
                    seen_ids.insert(id.clone());
                }
                next_queued.push(entry);
            } else if allow_placeholder {
                let mut id = format!("turn-item:{}", run.user_message_id);
                if !seen_ids.insert(id.clone()) {
                    id = format!("turn-item:{}:{}", run.user_message_id, run.id);
                    seen_ids.insert(id.clone());
                }
                next_queued.push(TimelineEntry::QueuedUser {
                    id,
                    run_id: run.id.clone(),
                    message_id: run.user_message_id.clone(),
                    text: "Queued message".to_owned(),
                    attachments: Vec::new(),
                    created_at: run.requested_at.clone(),
                    created_by_agent: false,
                });
            }
        }

        // Distinct runs can share a message, so only unidentified placeholders are stale
        // when a tracked non-queued run owns their message.
        for (idx, mut entry) in existing_queued.into_iter().enumerate() {
            if consumed[idx] {
                continue;
            }
            if let TimelineEntry::QueuedUser {
                ref mut id,
                ref run_id,
                ref message_id,
                ..
            } = entry
                && (run_id.is_empty() || !self.runs.contains_key(run_id))
                && (!run_id.is_empty()
                    || message_id.is_empty()
                    || !self
                        .runs
                        .values()
                        .any(|r| r.user_message_id == *message_id && r.status != RunStatus::Queued))
            {
                if !seen_ids.insert(id.clone()) {
                    *id = format!("{id}:standalone:{idx}");
                    seen_ids.insert(id.clone());
                }
                next_queued.push(entry);
            }
        }

        let non_queued_before = non_queued.len();
        if !seen_ids.is_empty() {
            non_queued.retain(|entry| {
                !(matches!(entry, TimelineEntry::User { .. }) && seen_ids.contains(entry.id()))
            });
        }
        let changed =
            interleaved || non_queued.len() != non_queued_before || next_queued != old_queued;
        non_queued.extend(next_queued);
        self.entries = non_queued;
        changed
    }

    /// Drops a stale queued run locally (for example, when the server rejects a queue action with
    /// `"is no longer queued"`).
    pub fn dismiss_queued_run(&mut self, run_id: &str) -> bool {
        let mut changed = false;
        if let Some(run) = self.runs.get_mut(run_id)
            && run.status == RunStatus::Queued
        {
            run.status = RunStatus::Cancelled;
            self.working = self.runs.values().any(is_tracked_run_working);
            changed = true;
        }
        let before = self.entries.len();
        self.entries.retain(|entry| {
            !matches!(entry, TimelineEntry::QueuedUser { run_id: rid, .. } if rid == run_id)
        });
        changed |= self.entries.len() != before;
        if changed {
            self.revision = next_revision();
        }
        changed
    }

    fn apply_domain_event(&mut self, event: DomainEvent) -> bool {
        match event {
            DomainEvent::RunCreated(ev) => {
                let run_changed = self.record_run(&ev.payload);
                let timing_changed = self.record_run_timing(&ev.payload);
                self.prune_schedule_calls();
                let next_working = self.runs.values().any(is_tracked_run_working);
                let working_changed = self.working != next_working;
                self.working = next_working;
                let queue_changed = self.reconcile_queued_runs(false);
                run_changed || timing_changed || working_changed || queue_changed
            }
            DomainEvent::RunUpdated(ev) => {
                let run_changed = self.record_run(&ev.payload);
                let timing_changed = self.record_run_timing(&ev.payload);
                self.prune_schedule_calls();
                let next_working = self.runs.values().any(is_tracked_run_working);
                let working_changed = self.working != next_working;
                self.working = next_working;
                let queue_changed = self.reconcile_queued_runs(false);
                run_changed || timing_changed || working_changed || queue_changed
            }
            DomainEvent::RuntimeRequestUpdated(ev) => {
                let request = ev.payload;
                match PendingRequest::from_runtime_request(&request) {
                    Some(pending) => {
                        self.pending_requests.insert(request.id, pending) != Some(pending)
                    }
                    None => self.pending_requests.remove(&request.id).is_some(),
                }
            }
            DomainEvent::MessageUpdated(ev) => {
                self.record_message(&ev.payload);
                self.reconcile_queued_runs(false) || ev.payload.delegated_completion.is_some()
            }
            DomainEvent::TurnItemUpdated(ev) => {
                let item_id = turn_item_id(&ev.payload).to_owned();
                let (item_run_id, item_message_id) = match &ev.payload {
                    TurnItem::UserMessage(i) => (i.run_id.clone(), Some(i.message_id.clone())),
                    _ => (None, None),
                };
                let detail = match &ev.payload {
                    TurnItem::Notification(item) => crate::thread_feed::notification_detail(item),
                    TurnItem::UserMessage(item) => crate::thread_feed::message_detail(item),
                    TurnItem::DynamicTool(item) => crate::thread_feed::tool_detail(item),
                    _ => None
                };
                let old = self.feed_details.remove(&item_id);
                let detail_changed = old != detail;
                if let Some(detail) = detail { self.feed_details.insert(item_id.clone(), detail); }
                let mut compaction_changed = false;
                if let TurnItem::Compaction(c) = &ev.payload {
                    compaction_changed = self.record_compaction(c);
                }
                if let TurnItem::ApprovalRequest(i) = &ev.payload {
                    self.approval_requests
                        .insert(i.id.clone(), i.request_id.clone());
                    self.approval_details
                        .insert(i.id.clone(), ApprovalDetails::from_item(i));
                }
                if let TurnItem::Subagent(i) = &ev.payload {
                    self.subagent_of_entry
                        .insert(i.id.clone(), i.subagent_id.clone());
                }
                if let TurnItem::DynamicTool(tool) = &ev.payload
                    && let Some(call) = ScheduleCall::from_item(tool)
                {
                    self.schedule_calls.observe(&tool.id, Some(call));
                    self.prune_schedule_calls();
                } else if matches!(&ev.payload, TurnItem::DynamicTool(_)) {
                    self.schedule_calls.forget(&item_id);
                }
                let timing = extract_turn_item_timing(&ev.payload);
                self.entry_timings.insert(item_id.clone(), timing);
                if let Some((id, place)) = place_of_turn_item(&ev.payload) {
                    self.places.insert(id, place);
                }
                let ordinal = turn_item_ordinal(&ev.payload);
                if let Some(entry) = map_turn_item(ev.payload) {
                    self.ordinals.insert(entry.id().to_owned(), ordinal);
                    self.task_links.observe_entry(&entry);
                    let mut changed = compaction_changed || detail_changed;
                    if matches!(entry, TimelineEntry::User { .. }) {
                        let before = self.entries.len();
                        self.entries.retain(|existing| match existing {
                            TimelineEntry::QueuedUser {
                                id,
                                run_id,
                                message_id,
                                ..
                            } => {
                                id != entry.id()
                                    && item_message_id
                                        .as_deref()
                                        .is_none_or(|mid| mid != message_id)
                                    && item_run_id
                                        .as_deref()
                                        .is_none_or(|rid| rid.is_empty() || rid != run_id)
                            }
                            _ => true,
                        });
                        changed |= self.entries.len() != before;
                    }
                    changed |= upsert_entry(&mut self.entries, entry, Some(ordinal), &self.ordinals);
                    changed
                } else {
                    self.schedule_calls.forget(&item_id);
                    remove_entry(&mut self.entries, &item_id) || compaction_changed
                }
            }
            DomainEvent::CheckpointCaptured(ev) => self.record_checkpoint(&ev.payload),
            DomainEvent::ProviderThreadUpdated(ev) => {
                if self.active_provider_thread_id.is_none()
                    || matches!(
                        ev.payload.status,
                        conn_contract::OrchestrationV2ProviderThreadStatus::Active
                    )
                {
                    self.active_provider_thread_id = Some(ev.payload.id.clone());
                }
                self.record_provider_thread(&ev.payload)
            }
            DomainEvent::ProviderTurnUpdated(ev) => self.record_provider_turn(&ev.payload),
            DomainEvent::SubagentUpdated(ev) => {
                let model = SubagentModel::from_subagent(&ev.payload);
                let record = SubagentRecord::from_subagent(&ev.payload);
                let model_changed = self.subagent_models.get(&ev.payload.id) != Some(&model);
                let record_changed = self.subagents.get(&ev.payload.id) != Some(&record);
                if model_changed {
                    self.subagent_models.insert(ev.payload.id.clone(), model);
                }
                if record_changed {
                    self.subagents.insert(ev.payload.id, record);
                }
                model_changed || record_changed
            }
            DomainEvent::ThreadArchived(ev)
                if ev.r#type
                    == conn_contract::OrchestrationV2DomainEventThreadArchivedType::ThreadDeleted =>
            {
                self.clear_deleted()
            }
            // The thread's own record changed (model, provider, title, ...): keep it current. The
            // timeline is unchanged.
            DomainEvent::ThreadArchived(ev) => {
                self.active_provider_thread_id.clone_from(&ev.payload.active_provider_thread_id);
                self.thread = Some(Box::new(ev.payload));
                false
            }
            // Projection metadata events that do not directly add or alter timeline entries.
            DomainEvent::ThreadCreated(_)
            | DomainEvent::ThreadPullRequestLinkUpdated(_)
            | DomainEvent::ThreadVisitRecorded(_)
            | DomainEvent::RunBackgroundWorkCancelled(_)
            | DomainEvent::RunAttemptCreated(_)
            | DomainEvent::RunAttemptUpdated(_)
            | DomainEvent::NodeUpdated(_)
            | DomainEvent::ProviderSessionAttached(_)
            | DomainEvent::ProviderSessionDetached(_)
            | DomainEvent::PlanUpdated(_)
            | DomainEvent::CheckpointScopeCreated(_)
            | DomainEvent::CheckpointRollbackRequested(_)
            | DomainEvent::ContextHandoffUpdated(_)
            | DomainEvent::ContextTransferCreated(_)
            | DomainEvent::ContextTransferUpdated(_) => false,
        }
    }

    /// Handles untyped/future `Event2` frames such as incremental text delta or completion
    /// events if a server emits them outside `OrchestrationV2DomainEvent`.
    fn apply_fallback_event(
        &mut self,
        event_type: &str,
        payload: Option<Option<serde_json::Value>>,
    ) -> bool {
        let Some(Some(serde_json::Value::Object(map))) = payload else {
            return false;
        };

        let id = map
            .get("id")
            .or_else(|| map.get("itemId"))
            .and_then(serde_json::Value::as_str);

        if event_type.ends_with(".delta") {
            let Some(item_id) = id else {
                return false;
            };
            let delta = map
                .get("delta")
                .or_else(|| map.get("text"))
                .and_then(serde_json::Value::as_str)
                .unwrap_or_default();
            if delta.is_empty() {
                return false;
            }
            if let Some(entry) = self.entries.iter_mut().find(|e| e.id() == item_id) {
                match entry {
                    TimelineEntry::Assistant {
                        markdown,
                        streaming,
                        ..
                    } => {
                        markdown.push_str(delta);
                        *streaming = true;
                        return true;
                    }
                    TimelineEntry::Thinking {
                        text, streaming, ..
                    } => {
                        text.push_str(delta);
                        *streaming = true;
                        return true;
                    }
                    _ => return false,
                }
            }
            let is_thinking = event_type.contains("reasoning") || event_type.contains("thinking");
            let new_entry = if is_thinking {
                TimelineEntry::Thinking {
                    id: item_id.to_owned(),
                    text: delta.to_owned(),
                    streaming: true,
                }
            } else {
                TimelineEntry::Assistant {
                    id: item_id.to_owned(),
                    markdown: delta.to_owned(),
                    streaming: true,
                    created_at: None,
                    run_id: None,
                    status: ItemStatus::Running,
                }
            };
            self.entries.push(new_entry);
            return true;
        }

        if event_type.ends_with(".completed")
            && let Some(item_id) = id
            && let Some(entry) = self.entries.iter_mut().find(|e| e.id() == item_id)
        {
            match entry {
                TimelineEntry::Assistant {
                    streaming, status, ..
                } if *streaming => {
                    *streaming = false;
                    *status = ItemStatus::Completed;
                    return true;
                }
                TimelineEntry::Thinking { streaming, .. } if *streaming => {
                    *streaming = false;
                    return true;
                }
                TimelineEntry::Tool { status, .. } if *status != ItemStatus::Completed => {
                    *status = ItemStatus::Completed;
                    return true;
                }
                _ => {}
            }
        }

        false
    }
}

fn hydrate_deduped_projection_item(
    item: &mut ProjectionTurnItem,
    message_texts: &HashMap<&str, &str>,
    subagent_bodies: &HashMap<&str, (&str, Option<&str>)>,
) {
    match item {
        ProjectionTurnItem::UserMessage(msg) => {
            if msg.text_omitted.is_some()
                && let Some(text) = message_texts.get(msg.message_id.as_str())
            {
                msg.text = (*text).to_owned();
                msg.text_omitted = None;
            }
        }
        ProjectionTurnItem::AssistantMessage(msg) => {
            if msg.text_omitted.is_some()
                && let Some(text) = message_texts.get(msg.message_id.as_str())
            {
                msg.text = (*text).to_owned();
                msg.text_omitted = None;
            }
        }
        ProjectionTurnItem::Subagent(sub) => {
            if let Some((prompt, result)) = subagent_bodies.get(sub.subagent_id.as_str()) {
                if sub.prompt_omitted.is_some() {
                    sub.prompt = (*prompt).to_owned();
                    sub.prompt_omitted = None;
                }
                if sub.result_omitted.is_some() {
                    sub.result = result.map(str::to_owned);
                    sub.result_omitted = None;
                }
            }
        }
        _ => {}
    }
}

fn is_run_active(status: RunStatus) -> bool {
    matches!(
        status,
        RunStatus::Preparing | RunStatus::Starting | RunStatus::Running | RunStatus::Waiting
    )
}

fn is_tracked_run_working(run: &TrackedRun) -> bool {
    is_run_active(run.status) || (run.status == RunStatus::Queued && !run.queue_held)
}

fn is_pending_item_status(status: TurnItemStatus) -> bool {
    matches!(
        status,
        TurnItemStatus::Idle
            | TurnItemStatus::Pending
            | TurnItemStatus::Running
            | TurnItemStatus::Waiting
    )
}

fn map_item_status(status: TurnItemStatus) -> ItemStatus {
    match status {
        TurnItemStatus::Idle
        | TurnItemStatus::Pending
        | TurnItemStatus::Running
        | TurnItemStatus::Waiting => ItemStatus::Running,
        TurnItemStatus::Completed => ItemStatus::Completed,
        TurnItemStatus::Failed | TurnItemStatus::Cancelled | TurnItemStatus::Interrupted => {
            ItemStatus::Failed
        }
    }
}

fn upsert_entry(
    entries: &mut Vec<TimelineEntry>,
    mut entry: TimelineEntry,
    ordinal: Option<i64>,
    ordinals: &HashMap<String, i64>,
) -> bool {
    if let TimelineEntry::QueuedUser {
        ref mut id,
        ref mut run_id,
        ref message_id,
        ..
    } = entry
    {
        let before = entries.len();
        entries.retain(|e| !(matches!(e, TimelineEntry::User { .. }) && e.id() == id));
        let removed = entries.len() != before;
        let match_rank = |e: &TimelineEntry| match e {
            TimelineEntry::QueuedUser {
                id: eid,
                run_id: er,
                message_id: em,
                ..
            } => {
                if !run_id.is_empty() && !er.is_empty() && er != run_id {
                    None
                } else if eid == id {
                    Some(0)
                } else if !run_id.is_empty() && er == run_id {
                    Some(1)
                } else if !message_id.is_empty() && em == message_id {
                    Some(2)
                } else {
                    None
                }
            }
            _ => None,
        };
        let matching_idx = entries
            .iter()
            .enumerate()
            .filter_map(|(idx, e)| match_rank(e).map(|rank| (idx, rank)))
            .min_by_key(|(_, rank)| *rank)
            .map(|(idx, _)| idx);
        if let Some(mut idx) = matching_idx {
            let matched_run_id = match &entries[idx] {
                TimelineEntry::QueuedUser { run_id, .. } => run_id.clone(),
                _ => unreachable!("only queued rows match"),
            };
            let target_run_id = if !run_id.is_empty() {
                run_id.as_str()
            } else {
                matched_run_id.as_str()
            };
            let mut changed = removed;
            for i in (0..entries.len()).rev() {
                let distinct_run = matches!(
                    &entries[i],
                    TimelineEntry::QueuedUser { run_id: er, .. }
                        if !er.is_empty() && er != target_run_id
                );
                if i != idx && !distinct_run && match_rank(&entries[i]).is_some() {
                    entries.remove(i);
                    if i < idx {
                        idx -= 1;
                    }
                    changed = true;
                }
            }
            if run_id.is_empty() {
                *run_id = matched_run_id;
            }
            // Server updates reuse the message's ID across distinct queued runs.
            if entries
                .iter()
                .enumerate()
                .any(|(i, e)| i != idx && e.id() == id)
            {
                *id = entries[idx].id().to_owned();
            }
            changed |= entries[idx] != entry;
            entries[idx] = entry;
            return changed;
        }
        if entries.iter().any(|e| e.id() == id) {
            *id = format!("{id}:{run_id}");
        }
        entries.push(entry);
        return true;
    }
    if let Some(existing) = entries.iter_mut().find(|e| e.id() == entry.id()) {
        if *existing == entry {
            return false;
        }
        *existing = entry;
        return true;
    }
    {
        // Before the queued rows, and before the first row the server places after it.
        let later = |e: &TimelineEntry| {
            ordinal.is_some_and(|ordinal| ordinals.get(e.id()).is_some_and(|o| *o > ordinal))
        };
        let insert_pos = entries
            .iter()
            .position(|e| matches!(e, TimelineEntry::QueuedUser { .. }) || later(e))
            .unwrap_or(entries.len());
        entries.insert(insert_pos, entry);
    }
    true
}

/// The server's timeline place of a streamed item.
fn turn_item_ordinal(item: &TurnItem) -> i64 {
    macro_rules! ordinal_of {
        ($($v:ident),*) => {
            match item { $(TurnItem::$v(i) => i.ordinal,)* }
        };
    }
    ordinal_of!(
        Notification,
        UserMessage,
        AssistantMessage,
        Reasoning,
        ProposedPlan,
        TodoList,
        UserInputRequest,
        FileChange,
        CommandExecution,
        FileSearch,
        WebSearch,
        ApprovalRequest,
        Checkpoint,
        RunInterruptRequest,
        RunInterruptResult,
        SystemNotice,
        Error,
        Compaction,
        Handoff,
        Fork,
        ThreadCreated,
        SecretRequest,
        LinkRequest,
        Subagent,
        DynamicTool
    )
}

/// [`turn_item_ordinal`] for a projection row; `None` for an unknown item type.
fn projection_item_ordinal(item: &ProjectionTurnItem) -> Option<i64> {
    macro_rules! ordinal_of {
        ($($v:ident),*) => {
            match item {
                $(ProjectionTurnItem::$v(i) => Some(i.ordinal),)*
                ProjectionTurnItem::Unknown(_) => None,
            }
        };
    }
    ordinal_of!(
        Notification,
        UserMessage,
        AssistantMessage,
        Reasoning,
        ProposedPlan,
        TodoList,
        UserInputRequest,
        FileChange,
        CommandExecution,
        FileSearch,
        WebSearch,
        ApprovalRequest,
        Checkpoint,
        RunInterruptRequest,
        RunInterruptResult,
        SystemNotice,
        Error,
        Compaction,
        Handoff,
        Fork,
        ThreadCreated,
        SecretRequest,
        LinkRequest,
        Subagent,
        DynamicTool
    )
}

fn remove_entry(entries: &mut Vec<TimelineEntry>, id: &str) -> bool {
    let before = entries.len();
    entries.retain(|e| e.id() != id);
    entries.len() != before
}

fn non_empty(value: Option<String>) -> Option<String> {
    value.filter(|s| !s.trim().is_empty())
}

fn turn_item_id(item: &TurnItem) -> &str {
    match item {
        TurnItem::Notification(i) => &i.id,
        TurnItem::UserMessage(i) => &i.id,
        TurnItem::AssistantMessage(i) => &i.id,
        TurnItem::Reasoning(i) => &i.id,
        TurnItem::ProposedPlan(i) => &i.id,
        TurnItem::TodoList(i) => &i.id,
        TurnItem::UserInputRequest(i) => &i.id,
        TurnItem::FileChange(i) => &i.id,
        TurnItem::CommandExecution(i) => &i.id,
        TurnItem::FileSearch(i) => &i.id,
        TurnItem::WebSearch(i) => &i.id,
        TurnItem::ApprovalRequest(i) => &i.id,
        TurnItem::Checkpoint(i) => &i.id,
        TurnItem::RunInterruptRequest(i) => &i.id,
        TurnItem::RunInterruptResult(i) => &i.id,
        TurnItem::SystemNotice(i) => &i.id,
        TurnItem::Error(i) => &i.id,
        TurnItem::Compaction(i) => &i.id,
        TurnItem::Handoff(i) => &i.id,
        TurnItem::Fork(i) => &i.id,
        TurnItem::ThreadCreated(i) => &i.id,
        TurnItem::SecretRequest(i) => &i.id,
        TurnItem::LinkRequest(i) => &i.id,
        TurnItem::Subagent(i) => &i.id,
        TurnItem::DynamicTool(i) => &i.id,
    }
}

/// Returns the expanded detail text for a turn item fetched on demand
/// (`orchestration.getTurnItem`) after its output was omitted from the thread snapshot.
#[must_use]
pub fn turn_item_detail(item: TurnItem) -> Option<String> {
    match map_turn_item(item)? {
        TimelineEntry::Tool { detail, .. } | TimelineEntry::EmbeddedDocument { detail, .. } => {
            detail
        }
        TimelineEntry::Thinking { text, .. } => non_empty(Some(text)),
        _ => None,
    }
}

fn projection_feed_detail(
    item: &ProjectionTurnItem,
) -> Option<(String, crate::thread_feed::FeedDetail)> {
    match item {
        ProjectionTurnItem::Notification(i) => {
            Some((i.id.clone(), crate::thread_feed::notification_detail(i)?))
        }
        ProjectionTurnItem::UserMessage(i) => {
            Some((i.id.clone(), crate::thread_feed::message_detail(i)?))
        }
        ProjectionTurnItem::DynamicTool(i) => {
            Some((i.id.clone(), crate::thread_feed::tool_detail(i)?))
        }
        _ => None,
    }
}

fn map_projection_turn_item(
    item: ProjectionTurnItem,
    source: Option<(String, String)>,
) -> Option<TimelineEntry> {
    match item {
        ProjectionTurnItem::Notification(i) => map_notification(i),
        ProjectionTurnItem::UserMessage(i) => map_user_message(i),
        ProjectionTurnItem::AssistantMessage(i) => map_assistant_message(i),
        ProjectionTurnItem::Reasoning(i) => map_reasoning(i),
        ProjectionTurnItem::ProposedPlan(i) => map_proposed_plan(i),
        ProjectionTurnItem::TodoList(i) => map_todo_list(i),
        ProjectionTurnItem::UserInputRequest(i) => map_user_input_request(i),
        ProjectionTurnItem::FileChange(i) => map_file_change(i),
        ProjectionTurnItem::CommandExecution(i) => map_command_execution(i),
        ProjectionTurnItem::FileSearch(i) => map_file_search(i),
        ProjectionTurnItem::WebSearch(i) => map_web_search(i),
        ProjectionTurnItem::ApprovalRequest(i) => map_approval_request(i),
        ProjectionTurnItem::Checkpoint(_) => None,
        ProjectionTurnItem::RunInterruptRequest(i) => map_run_interrupt_request(i),
        ProjectionTurnItem::RunInterruptResult(i) => map_run_interrupt_result(i),
        ProjectionTurnItem::SystemNotice(i) => map_system_notice(i),
        ProjectionTurnItem::Error(i) => map_error(i),
        ProjectionTurnItem::Compaction(i) => map_compaction(i),
        ProjectionTurnItem::Handoff(i) => map_handoff(i),
        ProjectionTurnItem::Fork(i) => map_fork(i),
        ProjectionTurnItem::ThreadCreated(i) => map_thread_created(i),
        ProjectionTurnItem::SecretRequest(i) => map_secret_request(i),
        ProjectionTurnItem::LinkRequest(i) => map_link_request(i),
        ProjectionTurnItem::Subagent(i) => map_subagent(i),
        ProjectionTurnItem::DynamicTool(i) => map_dynamic_tool(i, source),
        // Unknown items carry only a `type` discriminator and no user-visible text.
        ProjectionTurnItem::Unknown(_) => None,
    }
}

fn map_turn_item(item: TurnItem) -> Option<TimelineEntry> {
    match item {
        TurnItem::Notification(i) => map_notification(i),
        TurnItem::UserMessage(i) => map_user_message(i),
        TurnItem::AssistantMessage(i) => map_assistant_message(i),
        TurnItem::Reasoning(i) => map_reasoning(i),
        TurnItem::ProposedPlan(i) => map_proposed_plan(i),
        TurnItem::TodoList(i) => map_todo_list(i),
        TurnItem::UserInputRequest(i) => map_user_input_request(i),
        TurnItem::FileChange(i) => map_file_change(i),
        TurnItem::CommandExecution(i) => map_command_execution(i),
        TurnItem::FileSearch(i) => map_file_search(i),
        TurnItem::WebSearch(i) => map_web_search(i),
        TurnItem::ApprovalRequest(i) => map_approval_request(i),
        TurnItem::Checkpoint(_) => None,
        TurnItem::RunInterruptRequest(i) => map_run_interrupt_request(i),
        TurnItem::RunInterruptResult(i) => map_run_interrupt_result(i),
        TurnItem::SystemNotice(i) => map_system_notice(i),
        TurnItem::Error(i) => map_error(i),
        TurnItem::Compaction(i) => map_compaction(i),
        TurnItem::Handoff(i) => map_handoff(i),
        TurnItem::Fork(i) => map_fork(i),
        TurnItem::ThreadCreated(i) => map_thread_created(i),
        TurnItem::SecretRequest(i) => map_secret_request(i),
        TurnItem::LinkRequest(i) => map_link_request(i),
        TurnItem::Subagent(i) => map_subagent(i),
        TurnItem::DynamicTool(i) => map_dynamic_tool(i, None),
    }
}

/// Whether another agent sent a user message, so the timeline folds it to one `Agent` row: the
/// web's `agent` attribution (`resolveUserMessagePresentation`). A message the server wrote for the
/// agent, and a system message, read as the user's own. Scheduled-task messages fold with the
/// agent's: the native timeline has no automation row yet.
fn is_agent_origin(
    created_by: Actor,
    creation_source: conn_contract::OrchestrationV2CreationSource,
) -> bool {
    created_by == Actor::Agent
        && creation_source != conn_contract::OrchestrationV2CreationSource::Server
}

fn map_user_message(item: UserMessageItem) -> Option<TimelineEntry> {
    if item.input_intent == UserMessageIntent::QueuedTurn {
        match item.status {
            TurnItemStatus::Pending => {
                return Some(TimelineEntry::QueuedUser {
                    id: item.id,
                    run_id: item.run_id.unwrap_or_default(),
                    message_id: item.message_id,
                    text: item.text,
                    attachments: item.attachments,
                    created_at: item.started_at.unwrap_or(item.updated_at),
                    created_by_agent: is_agent_origin(item.created_by, item.creation_source),
                });
            }
            TurnItemStatus::Cancelled => return None,
            _ => {}
        }
    }
    let is_steer = matches!(
        item.input_intent,
        UserMessageIntent::Steer | UserMessageIntent::PromotedQueuedToSteer
    );
    let review_comments = review_comments_for_message(item.context.as_ref(), &item.text);
    Some(TimelineEntry::User {
        id: item.id,
        text: item.text,
        created_by_agent: is_agent_origin(item.created_by, item.creation_source),
        sender: match item.linked_sender {
            Some(sender) => Some(AgentMessageSender::Linked {
                environment_id: sender.environment_id,
                thread_id: sender.thread_id,
                title: sender.title,
            }),
            None => item.sender_thread_id.map(AgentMessageSender::LocalThread),
        },
        created_at: Some(item.started_at.unwrap_or(item.updated_at)),
        attachments: item.attachments,
        is_steer,
        review_comments,
        run_id: item.run_id,
    })
}

fn map_assistant_message(item: AssistantMessageItem) -> Option<TimelineEntry> {
    Some(TimelineEntry::Assistant {
        id: item.id,
        markdown: item.text,
        streaming: item.streaming,
        created_at: Some(item.updated_at),
        run_id: item.run_id,
        status: map_item_status(item.status),
    })
}

fn map_reasoning(item: ReasoningItem) -> Option<TimelineEntry> {
    Some(TimelineEntry::Thinking {
        id: item.id,
        text: item.text,
        streaming: item.streaming,
    })
}

fn map_proposed_plan(item: ProposedPlanItem) -> Option<TimelineEntry> {
    let title = proposed_plan_title(&item.markdown)
        .or_else(|| non_empty(item.title))
        .unwrap_or_else(|| "Proposed plan".to_owned());
    Some(TimelineEntry::ProposedPlan {
        id: item.id,
        run_id: item.run_id,
        title,
        markdown: item.markdown,
        streaming: item.streaming,
        status: map_item_status(item.status),
        created_at: Some(item.updated_at),
    })
}

fn map_command_execution(item: CommandExecutionItem) -> Option<TimelineEntry> {
    if item.input == WORKSPACE_PREPARATION_INPUT && item.deferred_work.is_none() {
        return None;
    }
    let has_title = non_empty(item.title.clone()).is_some();
    let title = non_empty(item.title).unwrap_or_else(|| {
        if item.input.trim().is_empty() {
            "Command".to_owned()
        } else {
            item.input.clone()
        }
    });
    let detail = non_empty(item.output)
        .or_else(|| (has_title && !item.input.trim().is_empty()).then_some(item.input));
    let status = if item.status == TurnItemStatus::Completed
        && (item.output_indicates_failure == Some(true)
            || item.exit_code.is_some_and(|code| code != 0))
    {
        ItemStatus::Failed
    } else {
        map_item_status(item.status)
    };
    Some(TimelineEntry::Tool {
        id: item.id,
        kind: "command".to_owned(),
        title,
        detail,
        status,
        output_omitted: item.output_omitted == Some(true),
    })
}

fn map_file_change(item: FileChangeItem) -> Option<TimelineEntry> {
    let title = non_empty(item.title).unwrap_or_else(|| {
        if let Some(changes) = &item.changes
            && changes.len() > 1
        {
            format!("Changed {} files", changes.len())
        } else {
            format!("Changed {}", item.file_name)
        }
    });
    let detail = non_empty(item.diff_str).or_else(|| non_empty(Some(item.file_name)));
    Some(TimelineEntry::Tool {
        id: item.id,
        kind: "file_change".to_owned(),
        title,
        detail,
        status: map_item_status(item.status),
        output_omitted: false,
    })
}

fn map_file_search(item: FileSearchItem) -> Option<TimelineEntry> {
    let title = non_empty(item.title).unwrap_or_else(|| "Searched files".to_owned());
    Some(TimelineEntry::Tool {
        id: item.id,
        kind: "file_search".to_owned(),
        title,
        detail: non_empty(item.pattern),
        status: map_item_status(item.status),
        output_omitted: false,
    })
}

fn map_web_search(item: WebSearchItem) -> Option<TimelineEntry> {
    let title = non_empty(item.title).unwrap_or_else(|| "Searched the web".to_owned());
    let detail = item
        .patterns
        .filter(|patterns| !patterns.is_empty())
        .map(|patterns| patterns.join(", "));
    Some(TimelineEntry::Tool {
        id: item.id,
        kind: "web_search".to_owned(),
        title,
        detail,
        status: map_item_status(item.status),
        output_omitted: false,
    })
}

fn map_dynamic_tool(
    item: DynamicToolItem,
    source: Option<(String, String)>,
) -> Option<TimelineEntry> {
    let document = item
        .tool_name
        .as_deref()
        .zip(item.output.as_ref().and_then(Option::as_ref))
        .and_then(|(name, output)| {
            use conn_contract::tool_output::{html_render_reference, mcp_app_reference};
            let html = (item.status == TurnItemStatus::Completed)
                .then(|| html_render_reference(name, output))
                .flatten();
            html.map(|doc| (doc, false))
                .or_else(|| mcp_app_reference(name, output).map(|doc| (doc, true)))
        });
    // The task card is gated on the tool's own name and a completed call, read before the title
    // takes the name's place.
    let orbit_task = crate::orbit_task::completed_task_row(&item);
    let title = non_empty(item.title)
        .or_else(|| non_empty(item.tool_name))
        .unwrap_or_else(|| "Tool call".to_owned());
    let output_omitted = item.output_omitted == Some(true);
    let detail = non_empty(
        item.output
            .as_ref()
            .and_then(Option::as_ref)
            .and_then(json_text),
    )
    .or_else(|| non_empty(item.viewed_image_path));
    if let Some(task) = orbit_task {
        return Some(TimelineEntry::OrbitTask {
            id: item.id,
            title,
            detail,
            task,
        });
    }
    if let Some((document, is_mcp)) = document {
        let (source_thread_id, source_item_id) =
            source.unwrap_or_else(|| (item.thread_id, item.id.clone()));
        return Some(TimelineEntry::EmbeddedDocument {
            source_thread_id,
            source_item_id,
            status: map_item_status(item.status),
            id: item.id,
            title,
            detail,
            document,
            is_mcp,
            input: item.input,
            output: item.output.flatten().unwrap_or_default(),
            output_omitted,
        });
    }
    Some(TimelineEntry::Tool {
        id: item.id,
        kind: "dynamic_tool".to_owned(),
        title,
        detail,
        status: map_item_status(item.status),
        output_omitted,
    })
}

fn map_subagent(item: SubagentItem) -> Option<TimelineEntry> {
    let title =
        format_subagent_display_title(non_empty(item.title).as_deref().unwrap_or("Subagent"));
    // The card renders the Markdown; clients that cannot flatten it with `plain_subagent_detail`.
    let summary = subagent_detail_markdown(
        item.status,
        item.progress.as_deref(),
        item.result.as_deref(),
    );
    Some(TimelineEntry::Subagent {
        id: item.id,
        child_thread_id: non_empty(item.child_thread_id),
        title,
        role: item.driver,
        status: item.status,
        summary,
        remote_child: item.remote_child,
        created_at: Some(item.updated_at),
        started_at: item.started_at,
        completed_at: item.completed_at,
    })
}

fn map_todo_list(item: TodoListItem) -> Option<TimelineEntry> {
    let done = item
        .steps
        .iter()
        .filter(|step| step.status == PlanStepStatus::Completed)
        .count();
    let current = item
        .steps
        .iter()
        .find(|step| step.status == PlanStepStatus::Running)
        .or_else(|| {
            item.steps
                .iter()
                .find(|step| step.status == PlanStepStatus::Pending)
        });
    let title = non_empty(item.title).unwrap_or_else(|| match current {
        Some(step) => format!("Tasks {done}/{} · {}", item.steps.len(), step.text),
        None => format!("Tasks {done}/{}", item.steps.len()),
    });
    Some(TimelineEntry::Tool {
        id: item.id,
        kind: "todo_list".to_owned(),
        title,
        detail: non_empty(item.explanation),
        status: map_item_status(item.status),
        output_omitted: false,
    })
}

fn map_approval_request(item: ApprovalRequestItem) -> Option<TimelineEntry> {
    let title = non_empty(item.title).unwrap_or_else(|| "Approval requested".to_owned());
    let detail = non_empty(item.prompt)
        .or_else(|| non_empty(item.reason))
        .or_else(|| Some(request_kind_label(item.request_kind).to_owned()));
    if is_pending_item_status(item.status) {
        Some(TimelineEntry::Approval {
            id: item.id,
            title,
            detail,
        })
    } else {
        Some(TimelineEntry::Tool {
            id: item.id,
            kind: "approval".to_owned(),
            title,
            detail,
            status: map_item_status(item.status),
            output_omitted: false,
        })
    }
}

fn map_user_input_request(item: UserInputRequestItem) -> Option<TimelineEntry> {
    let questions: Vec<UserInputQuestion> = item
        .questions
        .into_iter()
        .map(|q| UserInputQuestion {
            id: q.id,
            header: q.header,
            question: q.question,
            options: q
                .options
                .into_iter()
                .map(|o| UserInputOption {
                    label: o.label,
                    description: o.description,
                    value: o.value,
                    preview: o.preview,
                })
                .collect(),
            multi_select: q.multi_select == Some(true),
            allow_custom_answer: q.allow_custom_answer != Some(false),
            initial_answer: q.initial_answer,
        })
        .collect();
    let answers = item
        .question_answer
        .as_ref()
        .map(|payload| {
            let texts = payload.question_text_by_id.as_ref();
            let mut out: Vec<UserInputAnswer> = Vec::new();
            // Keep question order; append answers for ids the questions list lacks.
            for q in &questions {
                if let Some(value) = payload.answers.get(&q.id) {
                    out.push(UserInputAnswer {
                        question_id: q.id.clone(),
                        question: texts
                            .and_then(|t| t.get(&q.id).cloned())
                            .unwrap_or_else(|| q.question.clone()),
                        answer: answer_text(value),
                    });
                }
            }
            for (qid, value) in &payload.answers {
                if !questions.iter().any(|q| &q.id == qid) {
                    out.push(UserInputAnswer {
                        question_id: qid.clone(),
                        question: texts.and_then(|t| t.get(qid).cloned()).unwrap_or_default(),
                        answer: answer_text(value),
                    });
                }
            }
            out
        })
        .unwrap_or_default();
    let pending = is_pending_item_status(item.status) && item.question_answer.is_none();
    Some(TimelineEntry::UserInputRequest {
        id: item.id,
        request_id: item.request_id,
        title: non_empty(item.title),
        questions,
        status: item.status,
        pending,
        answers,
        dismissible: item.response_mode.is_some(),
        created_at: Some(item.started_at.unwrap_or(item.updated_at)),
    })
}

/// Renders one provider answer value (`string`, `string[]`, or other JSON) as display text.
fn answer_text(value: &serde_json::Value) -> String {
    match value {
        serde_json::Value::String(s) => s.clone(),
        serde_json::Value::Array(items) => {
            items.iter().map(answer_text).collect::<Vec<_>>().join(", ")
        }
        serde_json::Value::Null => String::new(),
        other => other.to_string(),
    }
}

/// Text of a dynamic tool's JSON output: strings as-is, `{ text }` / `{ content: [{text}] }`
/// unwrapped, other values pretty-printed.
fn json_text(value: &serde_json::Value) -> Option<String> {
    match value {
        serde_json::Value::Null => None,
        serde_json::Value::String(s) => Some(s.clone()),
        serde_json::Value::Object(map) => {
            if let Some(text) = map.get("text").and_then(serde_json::Value::as_str) {
                return Some(text.to_owned());
            }
            if let Some(serde_json::Value::Array(parts)) = map.get("content") {
                let joined: Vec<&str> = parts
                    .iter()
                    .filter_map(|p| p.get("text").and_then(serde_json::Value::as_str))
                    .collect();
                if !joined.is_empty() {
                    return Some(joined.join("\n"));
                }
            }
            serde_json::to_string_pretty(value).ok()
        }
        other => serde_json::to_string_pretty(other).ok(),
    }
}

fn map_secret_request(item: SecretRequestItem) -> Option<TimelineEntry> {
    let pending =
        item.secret_status == SecretRequestStatus::Pending && is_pending_item_status(item.status);
    Some(TimelineEntry::SecretRequest {
        id: item.id,
        label: item.label,
        reason: item.reason,
        url: non_empty(item.url),
        placeholder: non_empty(item.placeholder),
        file_delivery: item.delivery.is_some(),
        status: item.secret_status,
        pending,
        created_at: Some(item.started_at.unwrap_or(item.updated_at)),
    })
}

fn map_link_request(item: LinkRequestItem) -> Option<TimelineEntry> {
    let title = non_empty(item.title)
        .or_else(|| non_empty(item.label))
        .unwrap_or_else(|| "Link environment".to_owned());
    let detail = non_empty(Some(item.reason));
    // Peer linking is Orbit-owned (`docs/scope.md` #1): show a read-only row, never
    // Approve/Decline buttons that cannot link anything.
    let status = if item.link_status == LinkStatus::Pending && is_pending_item_status(item.status) {
        ItemStatus::Running
    } else {
        map_item_status(item.status)
    };
    Some(TimelineEntry::Tool {
        id: item.id,
        kind: "link_request".to_owned(),
        title,
        detail,
        status,
        output_omitted: false,
    })
}

fn map_error(item: ErrorItem) -> Option<TimelineEntry> {
    Some(TimelineEntry::Notice {
        id: item.id,
        text: item.failure.message,
        level: NoticeLevel::Error,
    })
}

/// Web's `session-logic` marks every system notice that is not explicitly `info` as a
/// `runtime.warning`, so a notice with no level (Codex's "MCP server … failed to start") is one too.
fn system_notice_level(level: Option<SystemNoticeLevel>) -> NoticeLevel {
    match level {
        Some(SystemNoticeLevel::Info) => NoticeLevel::Info,
        Some(SystemNoticeLevel::Warning | SystemNoticeLevel::Error) | None => NoticeLevel::Warning,
    }
}

fn map_system_notice(item: SystemNoticeItem) -> Option<TimelineEntry> {
    if let Some(sign_in) = item.mcp_sign_in {
        return Some(TimelineEntry::McpSignIn {
            notice_at_ms: parse_iso8601_epoch_ms(&item.updated_at),
            id: item.id,
            server: sign_in.server,
            message: item.message,
            provider_thread_id: item.provider_thread_id,
        });
    }
    Some(TimelineEntry::Notice {
        id: item.id,
        text: item.message,
        level: system_notice_level(item.level),
    })
}

/// The card for a notification about one background command; `None` for any other notification,
/// or a command notice that names several commands, which stays a plain notice.
fn background_command_entry(item: &NotificationItem) -> Option<TimelineEntry> {
    use conn_contract::OrchestrationV2NotificationSource as Source;
    use conn_contract::OrchestrationV2NotificationSourceMonitorPullRequestSectionOutcome as Outcome;

    if !matches!(
        item.source,
        Source::Command(_) | Source::BackgroundCommand(_)
    ) {
        return None;
    }
    let (label, exit_code) = parse_command_summary(&item.summary)?;
    let detail = item
        .detail
        .as_deref()
        .map(str::trim)
        .filter(|d| !d.is_empty() && *d != item.summary.trim())
        .map(str::to_owned);
    // The status is the server's `outcome`. Only the server's own `(exit N)` suffix, never the
    // provider's free-text detail, can turn a completed command into a failed one.
    let outcome = match item.outcome {
        Outcome::Completed if exit_code.is_some_and(|code| code != 0) => {
            BackgroundCommandOutcome::Failed
        }
        Outcome::Completed => BackgroundCommandOutcome::Finished,
        Outcome::Failed => BackgroundCommandOutcome::Failed,
        Outcome::Cancelled => BackgroundCommandOutcome::Stopped,
        Outcome::Updated | Outcome::Unknown => return None,
    };
    Some(TimelineEntry::BackgroundCommand {
        id: item.id.clone(),
        summary: item.summary.clone(),
        label,
        outcome,
        exit_code,
        detail,
    })
}

/// Reads the label and exit code out of the one-command summary the server writes
/// (`Command "<label>" finished`, `… failed (exit 2)`, `… was stopped`, or `Command finished` with
/// no label). `None` for a summary of several commands. The contract has no structured label yet.
fn parse_command_summary(summary: &str) -> Option<(Option<String>, Option<i64>)> {
    const VERBS: [&str; 4] = [" finished", " failed", " was stopped", " updated"];
    let mut rest = summary.trim();
    // The server writes the exit suffix after the verb: `Command "x" failed (exit 2)`.
    let mut exit_code = None;
    if let Some(open) = rest.rfind(" (exit ")
        && let Some(code) = rest[open + " (exit ".len()..].strip_suffix(')')
        && is_exit_code(code)
        && let Ok(code) = code.parse::<i64>()
    {
        exit_code = Some(code);
        rest = &rest[..open];
    }
    let head = VERBS.iter().find_map(|verb| rest.strip_suffix(verb))?;
    if head == "Command" {
        return Some((None, exit_code));
    }
    let label = head.strip_prefix("Command \"")?.strip_suffix('"')?;
    // Several commands join as `Command "a" (exit 0) and command "b"`, or with other kinds.
    if label.contains("\" (exit ") || reads_as_a_join(label) {
        return None;
    }
    let label = label.trim();
    Some(((!label.is_empty()).then(|| label.to_owned()), exit_code))
}

/// The server writes the code as plain decimal digits, with a `-` for a signal-style negative.
fn is_exit_code(code: &str) -> bool {
    let digits = code.strip_prefix('-').unwrap_or(code);
    !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit())
}

/// The card for a notification about several commands or monitors (or a mix); `None` for one
/// piece of work, for subagents only, or for a summary the server does not write.
fn background_work_entry(item: &NotificationItem) -> Option<TimelineEntry> {
    use BackgroundWorkKind as Kind;
    use conn_contract::OrchestrationV2NotificationSource as Source;
    use conn_contract::OrchestrationV2NotificationSourceMonitorPullRequestSectionOutcome as Outcome;

    let (verb, work) = parse_several_summary(&item.summary)?;
    let (count, items, kind) = match work {
        SeveralWork::Named(items) => {
            let first = items[0].kind;
            let same = items.iter().all(|i| i.kind == first);
            (items.len(), items, same.then_some(first))
        }
        SeveralWork::Counted(count, kind) => (count, Vec::new(), kind),
    };
    // The server's `source` names the shared kind, or `background_task` when kinds mix.
    let source_fits = match &item.source {
        Source::Command(_) | Source::BackgroundCommand(_) => kind == Some(Kind::Command),
        Source::Monitor(_) => kind == Some(Kind::Monitor),
        Source::BackgroundTask(_) | Source::BackgroundTask2(_) => {
            matches!(kind, None | Some(Kind::BackgroundTask))
        }
        _ => false,
    };
    if !source_fits {
        return None;
    }
    let any_bad_exit = items.iter().any(|i| i.exit_code.is_some_and(|c| c != 0));
    let outcome = match (item.outcome, verb) {
        (Outcome::Completed, "finished") if any_bad_exit => BackgroundCommandOutcome::Failed,
        (Outcome::Completed, "finished") => BackgroundCommandOutcome::Finished,
        (Outcome::Failed, "failed") => BackgroundCommandOutcome::Failed,
        (Outcome::Cancelled, "were stopped") => BackgroundCommandOutcome::Stopped,
        _ => return None,
    };
    let detail = item
        .detail
        .as_deref()
        .map(str::trim)
        .filter(|d| !d.is_empty() && *d != item.summary.trim())
        .map(str::to_owned);
    Some(TimelineEntry::BackgroundWork {
        id: item.id.clone(),
        summary: item.summary.clone(),
        outcome,
        count,
        kind,
        items,
        detail,
    })
}

/// What a summary of several pieces of work says about them.
#[derive(Debug, PartialEq)]
enum SeveralWork {
    /// `Command "a" and monitor "b" failed`: each one, in order.
    Named(Vec<BackgroundWorkItem>),
    /// `4 commands failed`: only how many, and their kind (`None` for `background tasks`).
    Counted(usize, Option<BackgroundWorkKind>),
}

/// Reads the server's summary of several pieces of work (`reportsSummary` in
/// `conn-provider-support/src/notification.rs`): two or three names joined by `, ` and ` and `,
/// or a count past three, then one shared verb. `None` unless exactly one reading fits, so a
/// label that itself looks like a join never splits wrongly.
fn parse_several_summary(summary: &str) -> Option<(&'static str, SeveralWork)> {
    const VERBS: [&str; 3] = ["failed", "were stopped", "finished"];
    let summary = summary.trim();
    let (head, verb) = VERBS.iter().find_map(|verb| {
        let head = summary.strip_suffix(verb)?.strip_suffix(' ')?;
        Some((head, *verb))
    })?;
    if let Some(counted) = parse_counted_work(head) {
        return Some((verb, counted));
    }
    let mut readings: Vec<Vec<BackgroundWorkItem>> = Vec::new();
    for (items, seps) in name_readings(head, true, 3) {
        // A label that itself reads as a join (`a", command "b`) is the wrong split.
        if items
            .iter()
            .filter_map(|i| i.label.as_deref())
            .any(|label| label.contains("\" (exit ") || reads_as_a_join(label))
        {
            continue;
        }
        // The server joins all but the last name with `, ` and the last with ` and `.
        let joined = seps
            .split_last()
            .is_some_and(|(last, rest)| *last == " and " && rest.iter().all(|sep| *sep == ", "));
        if (2..=3).contains(&items.len())
            && joined
            && items.iter().any(|i| i.label.is_some())
            && !readings.contains(&items)
        {
            readings.push(items);
        }
    }
    match <[_; 1]>::try_from(readings) {
        Ok([items]) => Some((verb, SeveralWork::Named(items))),
        Err(_) => None,
    }
}

/// True when `label` holds the server's join between two names: `", monitor "` or `" and command`.
fn reads_as_a_join(label: &str) -> bool {
    BackgroundWorkKind::ALL.into_iter().any(|kind| {
        let noun = kind.noun().0.to_lowercase();
        [", ", " and "].into_iter().any(|sep| {
            label.contains(&format!("\"{sep}{noun} \""))
                || label.ends_with(&format!("\"{sep}{noun}"))
                || label.contains(&format!("\"{sep}{noun}, "))
                || label.contains(&format!("\"{sep}{noun} and "))
        })
    })
}

/// `4 commands`, `5 background tasks`.
fn parse_counted_work(head: &str) -> Option<SeveralWork> {
    let (count, noun) = head.split_once(' ')?;
    if count.is_empty() || count.starts_with('0') || !count.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let count: usize = count.parse().ok()?;
    if count < 2 {
        return None;
    }
    let kind = match noun {
        "background tasks" => None,
        noun => Some(
            BackgroundWorkKind::ALL
                .into_iter()
                .find(|kind| kind.noun().1 == noun)?,
        ),
    };
    Some(SeveralWork::Counted(count, kind))
}

/// Every way `text` reads as a run of at most `left` names (`Command "x" (exit 2)`, `monitor`),
/// each with the separators between them.
fn name_readings(
    text: &str,
    first: bool,
    left: usize,
) -> Vec<(Vec<BackgroundWorkItem>, Vec<&'static str>)> {
    let mut readings = Vec::new();
    if left == 0 {
        return readings;
    }
    for kind in BackgroundWorkKind::ALL {
        let noun = kind.noun().0;
        let noun = if first {
            noun.to_owned()
        } else {
            noun.to_lowercase()
        };
        let Some(rest) = text.strip_prefix(noun.as_str()) else {
            continue;
        };
        // The name has no label, or a quoted one that may hold quotes of its own: try each
        // closing quote.
        let mut labelled: Vec<(Option<&str>, &str)> = vec![(None, rest)];
        if let Some(quoted) = rest.strip_prefix(" \"") {
            for (at, _) in quoted.match_indices('"') {
                let label = &quoted[..at];
                if !label.trim().is_empty() {
                    labelled.push((Some(label), &quoted[at + 1..]));
                }
            }
        }
        for (label, after) in labelled {
            let (exit_code, after) = match kind {
                BackgroundWorkKind::Command => strip_exit_suffix(after),
                _ => (None, after),
            };
            let item = BackgroundWorkItem {
                kind,
                label: label.map(str::to_owned),
                exit_code,
            };
            if after.is_empty() {
                readings.push((vec![item.clone()], Vec::new()));
            }
            for sep in [", ", " and "] {
                let Some(next) = after.strip_prefix(sep) else {
                    continue;
                };
                for (mut items, mut seps) in name_readings(next, false, left - 1) {
                    items.insert(0, item.clone());
                    seps.insert(0, sep);
                    readings.push((items, seps));
                }
            }
        }
    }
    readings
}

/// A leading ` (exit N)`, as the server writes it after a command's name.
fn strip_exit_suffix(text: &str) -> (Option<i64>, &str) {
    let Some(rest) = text.strip_prefix(" (exit ") else {
        return (None, text);
    };
    let Some((code, after)) = rest.split_once(')') else {
        return (None, text);
    };
    match code.parse::<i64>() {
        Ok(code_value) if is_exit_code(code) => (Some(code_value), after),
        _ => (None, text),
    }
}

fn map_notification(item: NotificationItem) -> Option<TimelineEntry> {
    if let Some(entry) = background_command_entry(&item) {
        return Some(entry);
    }
    if let Some(entry) = background_work_entry(&item) {
        return Some(entry);
    }
    Some(TimelineEntry::Notice {
        id: item.id,
        text: item.summary,
        level: NoticeLevel::Info,
    })
}

fn map_run_interrupt_request(item: RunInterruptRequestItem) -> Option<TimelineEntry> {
    Some(TimelineEntry::Notice {
        id: item.id,
        text: item.message,
        level: NoticeLevel::Info,
    })
}

fn map_run_interrupt_result(item: RunInterruptResultItem) -> Option<TimelineEntry> {
    Some(TimelineEntry::Notice {
        id: item.id,
        text: item.message,
        level: NoticeLevel::Info,
    })
}

fn map_compaction(item: CompactionItem) -> Option<TimelineEntry> {
    let text = non_empty(item.summary)
        .or_else(|| non_empty(item.title))
        .unwrap_or_else(|| "Context compacted".to_owned());
    Some(TimelineEntry::Notice {
        id: item.id,
        text,
        level: NoticeLevel::Info,
    })
}

fn map_handoff(item: HandoffItem) -> Option<TimelineEntry> {
    // The summary is the transcript sent to the provider. The divider shows endpoints only.
    let from = item
        .from_model_selections
        .as_deref()
        .unwrap_or_default()
        .iter()
        .filter_map(|selection| selection.model.as_str())
        .collect::<Vec<_>>()
        .join(", ");
    let from = if from.is_empty() {
        item.from_provider_instance_ids.join(", ")
    } else {
        from
    };
    let to = non_empty(item.to_model).unwrap_or(item.to_provider_instance_id);
    let text = if from.is_empty() {
        format!("Context handoff · {to}")
    } else {
        format!("Context handoff · {from} → {to}")
    };
    Some(TimelineEntry::Notice {
        id: item.id,
        text,
        level: if item.status == TurnItemStatus::Failed {
            NoticeLevel::Error
        } else {
            NoticeLevel::Info
        },
    })
}

fn map_fork(item: ForkItem) -> Option<TimelineEntry> {
    let text = non_empty(item.title).unwrap_or_else(|| "Forked thread".to_owned());
    Some(TimelineEntry::Notice {
        id: item.id,
        text,
        level: NoticeLevel::Info,
    })
}

fn map_thread_created(item: ThreadCreatedItem) -> Option<TimelineEntry> {
    let title = non_empty(item.title).unwrap_or_else(|| "Created thread".to_owned());
    Some(TimelineEntry::Tool {
        id: item.id,
        kind: "thread_created".to_owned(),
        title,
        detail: Some(item.target_thread_id),
        status: map_item_status(item.status),
        output_omitted: false,
    })
}

/// The request kind as the contract spells it (`command`, `file-change`, ...), which Conn shows
/// when an approval names no app.
pub fn request_kind_label(kind: ProviderRequestKind) -> &'static str {
    match kind {
        ProviderRequestKind::Command => "command",
        ProviderRequestKind::FileRead => "file-read",
        ProviderRequestKind::FileChange => "file-change",
        ProviderRequestKind::McpElicitation => "mcp-elicitation",
        ProviderRequestKind::Permission => "permission",
    }
}

fn build_timing(
    run_id: &Option<String>,
    started_at: &Option<String>,
    completed_at: &Option<String>,
    updated_at: &str,
) -> EntryTiming {
    let started_at_ms = started_at.as_deref().and_then(parse_iso8601_epoch_ms);
    let completed_at_ms = completed_at
        .as_deref()
        .and_then(parse_iso8601_epoch_ms)
        .or_else(|| parse_iso8601_epoch_ms(updated_at));
    EntryTiming {
        run_id: run_id.clone(),
        started_at_ms,
        completed_at_ms,
    }
}

fn extract_turn_item_timing(item: &TurnItem) -> EntryTiming {
    macro_rules! timing_of {
        ($i:expr) => {
            build_timing(&$i.run_id, &$i.started_at, &$i.completed_at, &$i.updated_at)
        };
    }
    match item {
        TurnItem::Notification(i) => timing_of!(i),
        TurnItem::UserMessage(i) => timing_of!(i),
        TurnItem::AssistantMessage(i) => timing_of!(i),
        TurnItem::Reasoning(i) => timing_of!(i),
        TurnItem::ProposedPlan(i) => timing_of!(i),
        TurnItem::TodoList(i) => timing_of!(i),
        TurnItem::UserInputRequest(i) => timing_of!(i),
        TurnItem::FileChange(i) => timing_of!(i),
        TurnItem::CommandExecution(i) => timing_of!(i),
        TurnItem::FileSearch(i) => timing_of!(i),
        TurnItem::WebSearch(i) => timing_of!(i),
        TurnItem::ApprovalRequest(i) => timing_of!(i),
        TurnItem::Checkpoint(i) => timing_of!(i),
        TurnItem::RunInterruptRequest(i) => timing_of!(i),
        TurnItem::RunInterruptResult(i) => timing_of!(i),
        TurnItem::SystemNotice(i) => timing_of!(i),
        TurnItem::Error(i) => timing_of!(i),
        TurnItem::Compaction(i) => timing_of!(i),
        TurnItem::Handoff(i) => timing_of!(i),
        TurnItem::Fork(i) => timing_of!(i),
        TurnItem::ThreadCreated(i) => timing_of!(i),
        TurnItem::SecretRequest(i) => timing_of!(i),
        TurnItem::LinkRequest(i) => timing_of!(i),
        TurnItem::Subagent(i) => timing_of!(i),
        TurnItem::DynamicTool(i) => timing_of!(i),
    }
}

/// The place of an assistant message or a question; other items have none.
fn place_of_projection_item(item: &ProjectionTurnItem) -> Option<(String, ItemPlace)> {
    macro_rules! place_of {
        ($i:expr) => {
            Some((
                $i.id.clone(),
                ItemPlace {
                    run_id: $i.run_id.clone(),
                    provider_turn_id: $i.provider_turn_id.clone(),
                    ordinal: $i.ordinal,
                },
            ))
        };
    }
    match item {
        ProjectionTurnItem::AssistantMessage(i) => place_of!(i),
        ProjectionTurnItem::UserInputRequest(i) => place_of!(i),
        _ => None,
    }
}

/// [`place_of_projection_item`] for a streamed item.
fn place_of_turn_item(item: &TurnItem) -> Option<(String, ItemPlace)> {
    macro_rules! place_of {
        ($i:expr) => {
            Some((
                $i.id.clone(),
                ItemPlace {
                    run_id: $i.run_id.clone(),
                    provider_turn_id: $i.provider_turn_id.clone(),
                    ordinal: $i.ordinal,
                },
            ))
        };
    }
    match item {
        TurnItem::AssistantMessage(i) => place_of!(i),
        TurnItem::UserInputRequest(i) => place_of!(i),
        _ => None,
    }
}

fn extract_projection_timing(item: &ProjectionTurnItem) -> Option<(String, EntryTiming)> {
    macro_rules! timing_of {
        ($i:expr) => {
            Some((
                $i.id.clone(),
                build_timing(&$i.run_id, &$i.started_at, &$i.completed_at, &$i.updated_at),
            ))
        };
    }
    match item {
        ProjectionTurnItem::Notification(i) => timing_of!(i),
        ProjectionTurnItem::UserMessage(i) => timing_of!(i),
        ProjectionTurnItem::AssistantMessage(i) => timing_of!(i),
        ProjectionTurnItem::Reasoning(i) => timing_of!(i),
        ProjectionTurnItem::ProposedPlan(i) => timing_of!(i),
        ProjectionTurnItem::TodoList(i) => timing_of!(i),
        ProjectionTurnItem::UserInputRequest(i) => timing_of!(i),
        ProjectionTurnItem::FileChange(i) => timing_of!(i),
        ProjectionTurnItem::CommandExecution(i) => timing_of!(i),
        ProjectionTurnItem::FileSearch(i) => timing_of!(i),
        ProjectionTurnItem::WebSearch(i) => timing_of!(i),
        ProjectionTurnItem::ApprovalRequest(i) => timing_of!(i),
        ProjectionTurnItem::Checkpoint(i) => timing_of!(i),
        ProjectionTurnItem::RunInterruptRequest(i) => timing_of!(i),
        ProjectionTurnItem::RunInterruptResult(i) => timing_of!(i),
        ProjectionTurnItem::SystemNotice(i) => timing_of!(i),
        ProjectionTurnItem::Error(i) => timing_of!(i),
        ProjectionTurnItem::Compaction(i) => timing_of!(i),
        ProjectionTurnItem::Handoff(i) => timing_of!(i),
        ProjectionTurnItem::Fork(i) => timing_of!(i),
        ProjectionTurnItem::ThreadCreated(i) => timing_of!(i),
        ProjectionTurnItem::SecretRequest(i) => timing_of!(i),
        ProjectionTurnItem::LinkRequest(i) => timing_of!(i),
        ProjectionTurnItem::Subagent(i) => timing_of!(i),
        ProjectionTurnItem::DynamicTool(i) => timing_of!(i),
        ProjectionTurnItem::Unknown(_) => None,
    }
}

/// Parses an RFC 3339 / ISO 8601 timestamp (e.g. `2026-11-21T10:15:30.250Z`) into Unix
/// milliseconds.
#[must_use]
pub fn parse_iso8601_epoch_ms(raw: &str) -> Option<i64> {
    let s = raw.trim();
    if s.len() < 19 {
        return None;
    }
    let bytes = s.as_bytes();
    if bytes.get(4) != Some(&b'-')
        || bytes.get(7) != Some(&b'-')
        || !matches!(bytes.get(10), Some(b'T' | b't' | b' '))
        || bytes.get(13) != Some(&b':')
        || bytes.get(16) != Some(&b':')
    {
        return None;
    }
    let year: i64 = s.get(0..4)?.parse().ok()?;
    let month: u32 = s.get(5..7)?.parse().ok()?;
    let day: u32 = s.get(8..10)?.parse().ok()?;
    let hour: i64 = s.get(11..13)?.parse().ok()?;
    let minute: i64 = s.get(14..16)?.parse().ok()?;
    let second: i64 = s.get(17..19)?.parse().ok()?;
    if !(1..=12).contains(&month)
        || !(1..=31).contains(&day)
        || !(0..=23).contains(&hour)
        || !(0..=59).contains(&minute)
        || !(0..=60).contains(&second)
    {
        return None;
    }

    let mut rest = &s[19..];
    let mut millis: i64 = 0;
    if let Some(after_dot) = rest.strip_prefix('.') {
        let digits_end = after_dot
            .find(|c: char| !c.is_ascii_digit())
            .unwrap_or(after_dot.len());
        let frac = &after_dot[..digits_end];
        if !frac.is_empty() {
            let mut scaled = 0i64;
            for (idx, b) in frac.bytes().take(3).enumerate() {
                let d = i64::from(b - b'0');
                let mult = match idx {
                    0 => 100,
                    1 => 10,
                    _ => 1,
                };
                scaled += d * mult;
            }
            millis = scaled;
        }
        rest = &after_dot[digits_end..];
    }

    let tz_offset_secs: i64 = if rest.is_empty() || rest == "Z" || rest == "z" {
        0
    } else {
        let sign = rest.bytes().next().filter(|&b| b == b'+' || b == b'-')?;
        let off = &rest[1..];
        let (hh_str, mm_str) = if let Some((h, m)) = off.split_once(':') {
            (h, m)
        } else if off.len() == 4 {
            (&off[0..2], &off[2..4])
        } else {
            return None;
        };
        let hh: i64 = hh_str.parse().ok()?;
        let mm: i64 = mm_str.parse().ok()?;
        let secs = hh * 3600 + mm * 60;
        if sign == b'+' { secs } else { -secs }
    };

    let days = days_from_civil(year, month, day);
    let secs = days * 86_400 + hour * 3600 + minute * 60 + second - tz_offset_secs;
    Some(secs * 1000 + millis)
}

pub(crate) fn days_from_civil(year: i64, month: u32, day: u32) -> i64 {
    let y = year - i64::from(month <= 2);
    let era = y.div_euclid(400);
    let yoe = y.rem_euclid(400);
    let m = i64::from(month);
    let doy = (153 * (m + if m > 2 { -3 } else { 9 }) + 2) / 5 + i64::from(day) - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

#[cfg(test)]
mod queued_user_tests {
    use super::*;
    use serde_json::{Value, json};

    const NOW: &str = "2026-12-01T12:00:00.000Z";

    fn event(kind: &str, payload: Value) -> DomainEvent {
        serde_json::from_value(json!({
            "id": "event", "threadId": "t", "occurredAt": NOW,
            "type": kind, "payload": payload,
        }))
        .unwrap_or_else(|error| panic!("invalid queued-event fixture: {error}"))
    }

    fn message(id: &str) -> DomainEvent {
        event(
            "message.updated",
            json!({
                "id": id, "threadId": "t", "role": "user", "text": id,
                "attachments": [], "streaming": false, "createdAt": NOW, "updatedAt": NOW,
                "createdBy": "user", "creationSource": "web",
            }),
        )
    }

    fn run(kind: &str, id: &str, message: &str, status: &str, position: i64) -> DomainEvent {
        event(
            kind,
            json!({
                "id": id, "threadId": "t", "ordinal": position, "queuePosition": position,
                "providerInstanceId": "codex", "modelSelection": {"instanceId": "codex", "model": "test"},
                "userMessageId": message, "status": status, "requestedAt": NOW,
            }),
        )
    }

    fn item(id: &str, run: &str, message: &str, intent: &str, status: &str) -> DomainEvent {
        event(
            "turn-item.updated",
            json!({
                "id": id, "threadId": "t", "runId": run, "ordinal": 1,
                "type": "user_message", "messageId": message, "inputIntent": intent,
                "text": message, "attachments": [], "status": status,
                "startedAt": NOW, "updatedAt": NOW, "createdBy": "user", "creationSource": "web",
            }),
        )
    }

    fn queued_rows(state: &ThreadState) -> Vec<(&str, &str, &str)> {
        state
            .entries
            .iter()
            .filter_map(|entry| match entry {
                TimelineEntry::QueuedUser {
                    id,
                    run_id,
                    message_id,
                    ..
                } => Some((id.as_str(), run_id.as_str(), message_id.as_str())),
                _ => None,
            })
            .collect()
    }

    #[test]
    fn pending_replays_preserve_distinct_runs_sharing_a_message() {
        let mut state = ThreadState::new("t");
        state.apply_domain_event(message("m"));
        state.apply_domain_event(run("run.created", "r1", "m", "queued", 1));
        state.apply_domain_event(run("run.created", "r2", "m", "queued", 2));
        let expected = vec![("turn-item:m", "r1", "m"), ("turn-item:m:r2", "r2", "m")];
        assert_eq!(
            queued_rows(&state),
            expected,
            "reconciliation keeps both runs"
        );
        for (id, run) in [
            ("turn-item:m:r2", "r2"),
            ("turn-item:m", "r2"),
            ("turn-item:m", "r1"),
        ] {
            for _ in 0..2 {
                let before = state.entries.clone();
                assert!(
                    !state.apply_domain_event(item(id, run, "m", "queued_turn", "pending")),
                    "replaying an unchanged pending row must be a no-op"
                );
                assert_eq!(
                    state.entries, before,
                    "neither run may be replaced or removed"
                );
                assert_eq!(
                    queued_rows(&state),
                    expected,
                    "queue identities and order must survive"
                );
            }
        }
    }

    #[test]
    fn pending_items_before_run_created_keep_distinct_row_ids() {
        let mut state = ThreadState::new("t");
        for run in ["r1", "r2"] {
            assert!(
                state.apply_domain_event(item("turn-item:m", run, "m", "queued_turn", "pending")),
                "each distinct run must insert a queued row"
            );
        }
        let expected = vec![("turn-item:m", "r1", "m"), ("turn-item:m:r2", "r2", "m")];
        assert_eq!(
            queued_rows(&state),
            expected,
            "server IDs must be disambiguated"
        );
        for run in ["r2", "r1"] {
            assert!(
                !state.apply_domain_event(item("turn-item:m", run, "m", "queued_turn", "pending")),
                "replaying a server ID must preserve the disambiguated row"
            );
            assert_eq!(
                queued_rows(&state),
                expected,
                "queue identities must survive"
            );
        }
    }

    #[test]
    fn pending_replay_without_run_id_preserves_known_runs() {
        let mut state = ThreadState::new("t");
        state.apply_domain_event(message("m"));
        state.apply_domain_event(run("run.created", "r1", "m", "queued", 1));
        state.apply_domain_event(run("run.created", "r2", "m", "queued", 2));
        let expected = vec![("turn-item:m", "r1", "m"), ("turn-item:m:r2", "r2", "m")];
        for id in ["turn-item:m", "turn-item:m:r2"] {
            for _ in 0..2 {
                let before = state.entries.clone();
                assert!(
                    !state.apply_domain_event(item(id, "", "m", "queued_turn", "pending")),
                    "a replay without a run ID must retain the matched run ID"
                );
                assert_eq!(state.entries, before, "neither known run may be removed");
                assert_eq!(
                    queued_rows(&state),
                    expected,
                    "queue identities must survive"
                );
            }
        }
    }

    #[test]
    fn pending_replay_prefers_exact_row_or_run_over_an_earlier_message_match() {
        for exact_id in ["turn-item:m", "older-row-for-run"] {
            for placeholder_first in [true, false] {
                let mut state = ThreadState::new("t");
                for (id, run, message) in [
                    ("placeholder", "", "m"),
                    ("other", "other-run", "other"),
                    (exact_id, "r", "m"),
                ] {
                    let DomainEvent::TurnItemUpdated(ev) =
                        item(id, run, message, "queued_turn", "pending")
                    else {
                        unreachable!("item creates a turn-item update");
                    };
                    state.entries.extend(map_turn_item(ev.payload));
                }
                if !placeholder_first {
                    state.entries.reverse();
                }
                assert!(
                    state.apply_domain_event(item(
                        "turn-item:m",
                        "r",
                        "m",
                        "queued_turn",
                        "pending"
                    )),
                    "the placeholder must be deduplicated"
                );
                let mut expected = vec![("other", "other-run", "other"), ("turn-item:m", "r", "m")];
                if !placeholder_first {
                    expected.reverse();
                }
                assert_eq!(
                    queued_rows(&state),
                    expected,
                    "keep the exact match's queue position"
                );
                assert!(
                    !state.apply_domain_event(item(
                        "turn-item:m",
                        "r",
                        "m",
                        "queued_turn",
                        "pending"
                    )),
                    "repeated pending updates are no-ops"
                );
            }
        }
    }

    #[test]
    fn empty_run_placeholder_replay_preserves_known_queued_runs_sharing_a_message() {
        let mut state = ThreadState::new("t");
        for (id, run, message) in [
            ("placeholder", "", "m"),
            ("turn-item:m", "r1", "m"),
            ("turn-item:m:r2", "r2", "m"),
        ] {
            let DomainEvent::TurnItemUpdated(ev) = item(id, run, message, "queued_turn", "pending")
            else {
                unreachable!("item creates a turn-item update");
            };
            state.entries.extend(map_turn_item(ev.payload));
        }
        assert!(
            !state.apply_domain_event(item("placeholder", "", "m", "queued_turn", "pending")),
            "replaying the empty-run placeholder must be a no-op"
        );
        assert_eq!(
            queued_rows(&state),
            vec![
                ("placeholder", "", "m"),
                ("turn-item:m", "r1", "m"),
                ("turn-item:m:r2", "r2", "m"),
            ],
            "known queued runs sharing the message must stay intact"
        );
    }

    #[test]
    fn declined_promotion_requeues_once_with_another_message_and_repeated_events() {
        let mut state = ThreadState::new("t");
        state.apply_domain_event(run("run.created", "active", "active-message", "running", 1));
        for (id, run_id, position) in [("m", "original", 2), ("other", "other-run", 3)] {
            state.apply_domain_event(message(id));
            state.apply_domain_event(run("run.created", run_id, id, "queued", position));
        }
        for event in [
            run("run.updated", "original", "m", "cancelled", 2),
            item(
                "turn-item:m",
                "active",
                "m",
                "promoted_queued_to_steer",
                "completed",
            ),
        ] {
            state.apply_domain_event(event.clone());
            assert!(
                !state.apply_domain_event(event),
                "repeated promotion events are no-ops"
            );
        }
        assert!(
            matches!(&state.entries[0], TimelineEntry::User { id, is_steer: true, .. } if id == "turn-item:m"),
            "the promoted message appears as a steer"
        );
        assert_eq!(
            queued_rows(&state),
            vec![("turn-item:other", "other-run", "other")],
            "promotion leaves the other message queued"
        );

        let requeued = [
            run("run.created", "fallback", "m", "queued", 2),
            message("m"),
            item("turn-item:m", "fallback", "m", "queued_turn", "pending"),
        ];
        for event in requeued.iter().cycle().take(requeued.len() * 2) {
            state.apply_domain_event(event.clone());
            assert!(
                !state.apply_domain_event(event.clone()),
                "repeated fallback events are no-ops"
            );
            assert_eq!(
                state.entries.len(),
                2,
                "fallback must leave no stale User or duplicate queued row"
            );
            assert_eq!(
                queued_rows(&state),
                vec![
                    ("turn-item:m", "fallback", "m"),
                    ("turn-item:other", "other-run", "other"),
                ],
                "the requeued message keeps its priority ahead of the other message"
            );
        }
    }
}

#[cfg(test)]
mod timing_tests {
    use super::*;

    #[test]
    fn parses_iso8601_milliseconds_and_offsets() {
        let base = parse_iso8601_epoch_ms("2026-11-21T10:00:00.000Z");
        let later = parse_iso8601_epoch_ms("2026-11-21T10:00:07.500Z");
        let offset = parse_iso8601_epoch_ms("2026-11-21T11:00:07.5Z+01:00");
        assert!(base.is_some(), "base timestamp should parse");
        assert_eq!(
            later.zip(base).map(|(a, b)| a - b),
            Some(7_500),
            "elapsed should be 7500ms"
        );
        assert_eq!(offset, None, "malformed trailing Z+offset should reject");
        let valid_offset = parse_iso8601_epoch_ms("2026-11-21T11:00:07.5+01:00");
        assert_eq!(valid_offset, later, "+01:00 offset should match UTC time");
    }

    #[test]
    fn computes_work_group_duration_from_entries_and_run_fallback() {
        let mut state = ThreadState::new("t1");
        state.entry_timings.insert(
            "e1".to_owned(),
            EntryTiming {
                run_id: Some("r1".to_owned()),
                started_at_ms: Some(1_000),
                completed_at_ms: Some(3_200),
            },
        );
        state.entry_timings.insert(
            "e2".to_owned(),
            EntryTiming {
                run_id: Some("r1".to_owned()),
                started_at_ms: Some(3_200),
                completed_at_ms: Some(8_500),
            },
        );
        assert_eq!(
            state.work_group_duration_ms(&["e1", "e2"]),
            Some(7_500),
            "duration spans earliest start to latest end"
        );
        assert_eq!(
            state.work_group_started_at_ms(&["e1", "e2"]),
            Some(1_000),
            "a running group's clock starts at its earliest step, not now minus the span"
        );

        // Fallback to run timing when entries lack started_at_ms.
        state.entry_timings.insert(
            "e3".to_owned(),
            EntryTiming {
                run_id: Some("r2".to_owned()),
                started_at_ms: None,
                completed_at_ms: None,
            },
        );
        state.run_timings.insert(
            "r2".to_owned(),
            RunTiming {
                started_at_ms: Some(10_000),
                completed_at_ms: Some(22_400),
            },
        );
        assert_eq!(
            state.work_group_duration_ms(&["e3"]),
            Some(12_400),
            "falls back to owning run elapsed duration"
        );
        assert_eq!(
            state.work_group_started_at_ms(&["e3"]),
            Some(10_000),
            "without step starts, the owning run's start"
        );
    }

    #[test]
    fn provider_switch_and_metadata_restore_the_selected_conversation() {
        let frames: Vec<serde_json::Value> =
            serde_json::from_str(include_str!("../tests/fixtures/thread_turn_stream.json"))
                .unwrap();
        let mut thread = frames[0]["projection"]["thread"].clone();
        let mut state = ThreadState::new(thread["id"].as_str().unwrap());
        for (kind, selected) in [
            ("thread.provider-switched", None),
            ("thread.metadata-updated", Some("selected")),
        ] {
            state.active_provider_thread_id = Some("retired".into());
            thread["activeProviderThreadId"] = serde_json::json!(selected);
            state.apply_domain_event(
                serde_json::from_value(serde_json::json!({
                    "id":"switch-event", "type":kind, "threadId":thread["id"],
                    "occurredAt":thread["updatedAt"], "payload":thread
                }))
                .unwrap(),
            );
            assert_eq!(state.active_provider_thread_id.as_deref(), selected);
        }
    }

    #[test]
    fn context_window_derives_from_turn_usage_thread_usage_and_compaction() {
        let mut state = ThreadState::new("t-ctx");
        assert_eq!(state.context_window(), None, "empty thread has no usage");

        // Active provider thread with persisted context_usage.
        state.active_provider_thread_id = Some("pt-active".to_owned());
        state.provider_threads.insert(
            "pt-active".to_owned(),
            TrackedProviderThread {
                id: "pt-active".to_owned(),
                context_usage: Some(ProviderThreadContextUsage {
                    used_tokens: 18_000,
                    total_processed_tokens: Some(45_000),
                    max_tokens: Some(200_000),
                    input_tokens: None,
                    cached_input_tokens: None,
                    output_tokens: None,
                    reasoning_output_tokens: None,
                    last_used_tokens: None,
                    last_input_tokens: None,
                    last_cached_input_tokens: None,
                    last_output_tokens: None,
                    last_reasoning_output_tokens: None,
                    tool_uses: None,
                    duration_ms: None,
                    compacts_automatically: Some(true),
                    auto_compact_threshold: Some(160_000),
                    cost: None,
                }),
                updated_at: "2026-11-22T12:00:00.000Z".to_owned(),
            },
        );
        // Retired provider thread's turn usage must be ignored.
        state.provider_turns.push(TrackedProviderTurn {
            id: "turn-retired".to_owned(),
            provider_thread_id: "pt-retired".to_owned(),
            token_usage: Some(ProviderTurnTokenUsage {
                used_tokens: 99_000,
                max_tokens: Some(Some(200_000)),
                input_tokens: None,
                cached_input_tokens: None,
                output_tokens: None,
                reasoning_output_tokens: None,
                prompt_cache_ttl_ms: None,
                auto_compact_threshold: None,
                prompt_cache_expires_at: None,
                updated_at: "2026-11-22T12:10:00.000Z".to_owned(),
            }),
        });
        let from_thread = state.context_window();
        assert_eq!(
            from_thread.as_ref().map(|s| (s.used_tokens, s.max_tokens)),
            Some((18_000.0, Some(200_000.0))),
            "falls back to active provider thread context_usage and ignores retired provider thread"
        );

        // Live turn usage on active provider thread takes precedence.
        state.provider_turns.push(TrackedProviderTurn {
            id: "turn-live".to_owned(),
            provider_thread_id: "pt-active".to_owned(),
            token_usage: Some(ProviderTurnTokenUsage {
                used_tokens: 42_500,
                max_tokens: Some(Some(200_000)),
                input_tokens: Some(40_000),
                cached_input_tokens: None,
                output_tokens: Some(2_500),
                reasoning_output_tokens: None,
                prompt_cache_ttl_ms: None,
                auto_compact_threshold: Some(150_000),
                prompt_cache_expires_at: None,
                updated_at: "2026-11-22T12:05:00.000Z".to_owned(),
            }),
        });
        let from_turn = state.context_window();
        assert_eq!(
            from_turn
                .as_ref()
                .map(|s| (s.used_tokens, s.max_tokens, s.auto_compact_threshold)),
            Some((42_500.0, Some(200_000.0), Some(150_000.0))),
            "live active provider turn token_usage overrides thread context_usage"
        );

        // Compaction fallback when neither turn nor thread carries usage.
        let mut compacted = ThreadState::new("t-compact");
        compacted.active_provider_thread_id = Some("pt-1".to_owned());
        compacted.provider_threads.insert(
            "pt-1".to_owned(),
            TrackedProviderThread {
                id: "pt-1".to_owned(),
                context_usage: None,
                updated_at: "2026-11-22T12:00:00.000Z".to_owned(),
            },
        );
        compacted.compactions.push(TrackedCompaction {
            id: "cmp-1".to_owned(),
            provider_thread_id: Some("pt-1".to_owned()),
            after_token_count: 12_000,
            before_token_count: Some(140_000),
            updated_at: "2026-11-22T12:02:00.000Z".to_owned(),
        });
        let from_compaction = compacted.context_window();
        assert_eq!(
            from_compaction
                .as_ref()
                .map(|s| (s.used_tokens, s.total_processed_tokens)),
            Some((12_000.0, Some(140_000.0))),
            "compaction after_token_count serves as fallback context window usage"
        );
    }

    #[test]
    fn question_context_is_the_last_assistant_message_before_it_in_its_run_and_turn() {
        let assistant = |id: &str, text: &str| TimelineEntry::Assistant {
            id: id.to_owned(),
            markdown: text.to_owned(),
            streaming: false,
            created_at: None,
            run_id: None,
            status: ItemStatus::Completed,
        };
        let place = |run: &str, turn: Option<&str>, ordinal: i64| ItemPlace {
            run_id: Some(run.to_owned()),
            provider_turn_id: turn.map(str::to_owned),
            ordinal,
        };
        let mut state = ThreadState::new("t");
        state.entries = vec![
            assistant("a-other-run", "from another run"),
            assistant("a-early", "early"),
            assistant("a-other-turn", "from another turn"),
            assistant("a-late", "  late  "),
            assistant("a-after", "after the question"),
            assistant("a-empty", "  "),
        ];
        for (id, p) in [
            ("a-other-run", place("r0", Some("turn-1"), 9)),
            ("a-early", place("r1", Some("turn-1"), 1)),
            ("a-other-turn", place("r1", Some("turn-0"), 4)),
            ("a-late", place("r1", None, 3)),
            ("a-after", place("r1", Some("turn-1"), 6)),
            ("a-empty", place("r2", Some("turn-1"), 1)),
            ("q", place("r1", Some("turn-1"), 5)),
            ("q-empty", place("r2", Some("turn-1"), 2)),
            (
                "q-no-run",
                ItemPlace {
                    run_id: None,
                    provider_turn_id: None,
                    ordinal: 9,
                },
            ),
        ] {
            state.places.insert(id.to_owned(), p);
        }
        // `a-late` (ordinal 3, turn unknown) beats `a-early`; `a-other-turn` is another turn.
        assert_eq!(state.question_context("q"), Some("  late  "));
        // The nearest message has no text: nothing, not an older message.
        assert_eq!(state.question_context("q-empty"), None);
        assert_eq!(state.question_context("q-no-run"), None);
        assert_eq!(state.question_context("missing"), None);
    }
}

#[cfg(test)]
mod subagent_model_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn model_options_read_from_an_array_or_an_object() {
        let expected = HashMap::from([
            ("reasoningEffort".to_owned(), "medium".to_owned()),
            ("fastMode".to_owned(), "true".to_owned()),
        ]);
        assert_eq!(
            model_option_strings(&json!([
                { "id": "reasoningEffort", "value": "medium" },
                { "id": "fastMode", "value": true },
                { "id": "ignored", "value": null }
            ])),
            expected
        );
        assert_eq!(
            model_option_strings(&json!({ "reasoningEffort": "medium", "fastMode": true })),
            expected
        );
        assert!(model_option_strings(&json!("medium")).is_empty());
    }
}

#[cfg(test)]
mod agent_origin_tests {
    use super::{Actor, is_agent_origin};
    use conn_contract::OrchestrationV2CreationSource as Source;

    /// Web folds a message to the `Agent` row for an agent's own messages only: a user's, a
    /// system message, and one the server wrote for the agent read as the user's.
    #[test]
    fn only_an_agents_own_messages_fold_to_the_agent_row() {
        for source in [Source::Mcp, Source::Provider, Source::Web, Source::Mobile] {
            assert!(is_agent_origin(Actor::Agent, source), "{source:?}");
        }
        assert!(!is_agent_origin(Actor::Agent, Source::Server));
        for source in [Source::Web, Source::Mobile, Source::Mcp, Source::Server] {
            assert!(!is_agent_origin(Actor::User, source), "{source:?}");
            assert!(!is_agent_origin(Actor::System, source), "{source:?}");
        }
    }
}

/// Whether a thread stream item can change which of the thread's subagents are at work: its
/// snapshot or a subagent update. A client that connects to the machines remote subagents run
/// on works out again which ones it needs on these.
#[must_use]
pub fn touches_subagents(item: &ThreadStreamItem) -> bool {
    match item {
        ThreadStreamItem::Snapshot(_) => true,
        ThreadStreamItem::Event(event) => matches!(event.event, DomainEvent::SubagentUpdated(_)),
        ThreadStreamItem::Event2(event) => event.event.r#type == "subagent.updated",
        ThreadStreamItem::Synchronized(_) => false,
    }
}
