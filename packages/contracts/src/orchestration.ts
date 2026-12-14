import { OrchestrationMessageContext } from "./composerContext.ts";
import { withRecordIdTable } from "./orchestrationIdTable.ts";
import { withCompactShellWire } from "./orchestrationShellWire.ts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaAST from "effect/SchemaAST";
import * as SchemaGetter from "effect/SchemaGetter";
import * as SchemaTransformation from "effect/SchemaTransformation";

import {
  AgentFeedbackPreview,
  AgentFeedbackRequestStatus,
  AgentFeedbackTrace,
} from "./agentFeedback.ts";
import {
  GitRefName,
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  CommandId,
  ContextHandoffId,
  ContextTransferId,
  EventId,
  GuestMessageId,
  GuestShareId,
  IsoDateTime,
  MessageId,
  EnvironmentId,
  NodeId,
  ForwardCompatibleUnion,
  ForwardCompatibleUnionArray,
  hasUnknownUnionTag,
  isUnknownUnionMember,
  NonNegativeInt,
  PlanId,
  PositiveInt,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RawEventId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ScheduledTaskId,
  ThreadId,
  NonBlankString,
  TrimmedNonEmptyString,
  TurnItemId,
} from "./baseSchemas.ts";
import { AuthMcpClientAccess } from "./auth.ts";
import { ChatAttachment } from "./chatAttachment.ts";
import { ThreadGuestShare } from "./guestShare.ts";
import { StoredThreadTags, ThreadTag } from "./threadTags.ts";
import { ThreadTitleRegenerationOutcome } from "./threadTitle.ts";
import { ThreadToolOverrides } from "./agentTools.ts";
import {
  OrchestrationSearchThreadsInput,
  OrchestrationSearchThreadsResult,
} from "./threadSearch.ts";
import {
  OrchestrationGetFullThreadDiffInput,
  OrchestrationGetFullThreadDiffResult,
  OrchestrationGetTurnDiffInput,
  OrchestrationGetTurnDiffResult,
} from "./checkpointDiff.ts";
import { ModelSelection } from "./modelSelection.ts";
import { ThreadIssueKey, ThreadIssueLink, ThreadIssueLinkSource } from "./issue.ts";
import {
  ThreadLinkedPullRequest,
  ThreadPullRequestLink,
  ThreadPullRequestKey,
  ThreadPullRequestLinkSource,
  ThreadPullRequestSnapshot,
  ThreadPullRequestStack,
  ThreadPullRequestWatch,
  PullRequestWatchUntil,
} from "./threadPullRequest.ts";
import {
  ProviderApprovalDecision,
  ProviderApprovalFullAccessOverride,
  ProviderApprovalPushHooks,
  ProviderApprovalOption,
  ProviderInteractionMode,
  ProviderRequestKind,
  ProviderUserInputAnswers,
  UserInputAttachments,
  UserInputAttachmentAnswerPayload,
  RuntimeMode,
} from "./providerPolicy.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";
import { OrchestrationProjectShell } from "./orchestrationProject.ts";
import { PROJECT_TRACKED_FOLDERS_MAX } from "./project.ts";
import {
  TurnTokenUsage,
  ToolActivitySurface,
  ToolActivityIcon,
  ToolActivitySource,
} from "./providerRuntime.ts";
import { ThreadTokenUsageSnapshot } from "./providerRuntime.ts";

export const OrchestrationActor = Schema.Literals(["user", "agent", "system"]);
export type OrchestrationActor = typeof OrchestrationActor.Type;

export const OrchestrationCreationSource = Schema.Literals([
  "web",
  "mobile",
  "mcp",
  "provider",
  "server",
]);
export type OrchestrationCreationSource = typeof OrchestrationCreationSource.Type;

export const OrchestrationThreadHistoryOrigin = Schema.Literals(["native", "v1_import"]);
export type OrchestrationThreadHistoryOrigin = typeof OrchestrationThreadHistoryOrigin.Type;

const OrchestrationCreationFields = {
  createdBy: OrchestrationActor,
  creationSource: OrchestrationCreationSource,
} as const;

/**
 * The linked environment whose agent started this work here: its MCP session, label and paired
 * access. Set at creation and carried by derived work. Only `adopted` changes, once, when a user
 * here takes over a thread that was moved here.
 */
export const OrchestrationLinkOrigin = Schema.Struct({
  sessionId: TrimmedNonEmptyString,
  label: Schema.String,
  access: Schema.optional(AuthMcpClientAccess),
  adopted: Schema.optional(Schema.Literal(true)),
});
export type OrchestrationLinkOrigin = typeof OrchestrationLinkOrigin.Type;

/**
 * Work from a link paired below full access may change only work from the same link; a
 * full-access link's agents already run as this environment's user. An origin without a
 * recorded access stays fenced, and a moved thread its user here adopted is not.
 */
export const linkOriginIsFenced = (origin: OrchestrationLinkOrigin) =>
  origin.access !== "full-access" && origin.adopted !== true;

/** Whether a thread arrived here through a move from a linked environment. */
export const isMovedThreadId = (threadId: string) => threadId.startsWith("thread:import:");

/**
 * The thread in a linked environment that delegated this one, when it did:
 * this thread is that parent's subagent, run here instead of there.
 */
export const OrchestrationDelegatedFrom = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  title: Schema.String,
});
export type OrchestrationDelegatedFrom = typeof OrchestrationDelegatedFrom.Type;

/**
 * The thread in a linked environment whose agent sent this message here, and its title
 * then, for a client that cannot reach that environment. `senderThreadId` names only a
 * thread in this environment.
 */
export const OrchestrationLinkedSender = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  title: Schema.String,
});
export type OrchestrationLinkedSender = typeof OrchestrationLinkedSender.Type;

/**
 * The workflow run a thread is an agent step of, with the step's name. `environmentId` is where
 * the run lives, which is another environment for a step that runs through a link.
 */
export const OrchestrationWorkflowOrigin = Schema.Struct({
  environmentId: EnvironmentId,
  runId: TrimmedNonEmptyString,
  workflow: TrimmedNonEmptyString,
  step: TrimmedNonEmptyString,
});
export type OrchestrationWorkflowOrigin = typeof OrchestrationWorkflowOrigin.Type;

/** The git work a move sent with its import, so a retry confirms that import as sent. */
const OrchestrationThreadHandoffBundle = Schema.Struct({
  attachmentId: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
  branch: Schema.NullOr(GitRefName),
  tip: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
  snapshot: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
});

/**
 * A thread moving to a linked environment. `pending` waits for the thread's turn to end;
 * `departing` takes no new runs; `departed` continues there as `threadId` and only reads here.
 */
export const OrchestrationThreadHandoff = Schema.Union([
  Schema.Struct({
    state: Schema.Literal("pending"),
    handoffId: TrimmedNonEmptyString,
    environmentId: EnvironmentId,
    label: Schema.String,
    projectId: Schema.optional(ProjectId),
    continuationPrompt: Schema.optional(Schema.String),
    /** When the user accepted, as ISO text; a message after it keeps the thread here. */
    acceptedAt: Schema.optional(Schema.String),
  }),
  Schema.Struct({
    state: Schema.Literal("departing"),
    handoffId: TrimmedNonEmptyString,
    environmentId: EnvironmentId,
    label: Schema.String,
    projectId: Schema.optional(ProjectId),
    continuationPrompt: Schema.optional(Schema.String),
    confirmingImport: Schema.optionalKey(Schema.Literal(true)),
    sentBundle: Schema.optionalKey(OrchestrationThreadHandoffBundle),
  }),
  Schema.Struct({
    state: Schema.Literal("departed"),
    handoffId: TrimmedNonEmptyString,
    environmentId: EnvironmentId,
    label: Schema.String,
    threadId: ThreadId,
  }),
  Schema.Struct({
    state: Schema.Literal("failed"),
    handoffId: TrimmedNonEmptyString,
    environmentId: EnvironmentId,
    label: Schema.String,
    lastError: Schema.String,
  }),
]);
export type OrchestrationThreadHandoff = typeof OrchestrationThreadHandoff.Type;

export const OrchestrationNativeRefStrength = Schema.Literals(["strong", "weak", "none"]);
export type OrchestrationNativeRefStrength = typeof OrchestrationNativeRefStrength.Type;

export const OrchestrationProviderRef = Schema.Struct({
  driver: ProviderDriverKind,
  nativeId: Schema.NullOr(TrimmedNonEmptyString),
  strength: OrchestrationNativeRefStrength,
  fingerprint: Schema.optional(TrimmedNonEmptyString),
  ordinal: Schema.optional(NonNegativeInt),
});
export type OrchestrationProviderRef = typeof OrchestrationProviderRef.Type;

export const OrchestrationAppThreadLineage = Schema.Struct({
  parentThreadId: Schema.NullOr(ThreadId),
  relationshipToParent: Schema.NullOr(Schema.Literals(["fork", "subagent"])),
  rootThreadId: ThreadId,
  sideChat: Schema.optional(Schema.Boolean),
  /** An agent step of a workflow run, which the thread's `workflowRun` names. */
  workflowStep: Schema.optional(Schema.Boolean),
});
export type OrchestrationAppThreadLineage = typeof OrchestrationAppThreadLineage.Type;

/**
 * Subagents and side chats live inside their parent's view, and a workflow run's agent steps
 * inside the run's, never in thread lists.
 */
export const isListedThreadLineage = (lineage: OrchestrationAppThreadLineage): boolean =>
  lineage.relationshipToParent !== "subagent" &&
  lineage.sideChat !== true &&
  lineage.workflowStep !== true;

export const OrchestrationContextTransferType = Schema.Literals([
  "fork",
  "provider_handoff",
  "merge_back",
  "subagent_spawn",
  "subagent_result",
]);
export type OrchestrationContextTransferType = typeof OrchestrationContextTransferType.Type;

export const OrchestrationContextSourcePoint = Schema.Struct({
  threadId: ThreadId,
  runId: Schema.optional(RunId),
  checkpointId: Schema.optional(CheckpointId),
  turnItemId: Schema.optional(TurnItemId),
  providerThreadRef: Schema.optional(OrchestrationProviderRef),
  providerTurnRef: Schema.optional(OrchestrationProviderRef),
});
export type OrchestrationContextSourcePoint = typeof OrchestrationContextSourcePoint.Type;

export const OrchestrationThreadForkSourcePoint = Schema.Union([
  Schema.Struct({ type: Schema.Literal("latest_stable") }),
  Schema.Struct({ type: Schema.Literal("run"), runId: RunId }),
  Schema.Struct({ type: Schema.Literal("checkpoint"), checkpointId: CheckpointId }),
]);
export type OrchestrationThreadForkSourcePoint = typeof OrchestrationThreadForkSourcePoint.Type;

export const OrchestrationContextTransferResolution = Schema.Union([
  Schema.Struct({
    strategy: Schema.Literal("native_fork"),
    providerThreadRef: OrchestrationProviderRef,
  }),
  Schema.Struct({
    strategy: Schema.Literal("portable_context"),
    contextHandoffId: ContextHandoffId,
  }),
  Schema.Struct({
    strategy: Schema.Literal("delta_context"),
    contextHandoffId: ContextHandoffId,
  }),
  Schema.Struct({
    strategy: Schema.Literal("fork_delta_context"),
    contextHandoffId: ContextHandoffId,
  }),
  Schema.Struct({
    strategy: Schema.Literal("checkpoint_context"),
    contextHandoffId: ContextHandoffId,
  }),
]);
export type OrchestrationContextTransferResolution =
  typeof OrchestrationContextTransferResolution.Type;

export const OrchestrationProviderTurnTokenUsage = Schema.Struct({
  usedTokens: NonNegativeInt,
  maxTokens: Schema.optional(Schema.NullOr(NonNegativeInt)),
  inputTokens: Schema.optional(NonNegativeInt),
  cachedInputTokens: Schema.optional(NonNegativeInt),
  outputTokens: Schema.optional(NonNegativeInt),
  reasoningOutputTokens: Schema.optional(NonNegativeInt),
  promptCacheTtlMs: Schema.optional(PositiveInt),
  autoCompactThreshold: Schema.optional(PositiveInt),
  promptCacheExpiresAt: Schema.optional(Schema.String),
  updatedAt: Schema.String,
});
export type OrchestrationProviderTurnTokenUsage = typeof OrchestrationProviderTurnTokenUsage.Type;

export const OrchestrationContextTransfer = Schema.Struct({
  id: ContextTransferId,
  type: OrchestrationContextTransferType,
  sourceThreadId: ThreadId,
  targetThreadId: ThreadId,
  sourcePoint: OrchestrationContextSourcePoint,
  basePoint: Schema.NullOr(OrchestrationContextSourcePoint),
  sourceProviderInstanceId: Schema.NullOr(ProviderInstanceId),
  sourceTokenUsage: Schema.optional(OrchestrationProviderTurnTokenUsage),
  targetProviderInstanceId: Schema.NullOr(ProviderInstanceId),
  targetRunId: Schema.NullOr(RunId),
  status: Schema.Literals([
    "pending",
    "resolved_native",
    "resolved_portable",
    "failed",
    "consumed",
    "superseded",
  ]),
  resolution: Schema.NullOr(OrchestrationContextTransferResolution),
  createdBy: OrchestrationActor,
  error: Schema.NullOr(Schema.String),
  createdAt: Schema.DateTimeUtc,
  updatedAt: Schema.DateTimeUtc,
  consumedAt: Schema.NullOr(Schema.DateTimeUtc),
});
export type OrchestrationContextTransfer = typeof OrchestrationContextTransfer.Type;

export const OrchestrationSessionCapabilities = Schema.Struct({
  supportsMultipleProviderThreadsPerSession: Schema.Boolean,
  supportsModelSwitchInSession: Schema.Boolean,
  supportsProviderSwitchingViaHandoff: Schema.Boolean,
  supportsRuntimeModeSwitchInSession: Schema.Boolean,
  pendingRequestsSurviveRestart: Schema.Boolean,
});
export type OrchestrationSessionCapabilities = typeof OrchestrationSessionCapabilities.Type;

export const OrchestrationThreadCapabilities = Schema.Struct({
  canCreateEmptyThread: Schema.Boolean,
  canReadThreadSnapshot: Schema.Boolean,
  canRollbackThread: Schema.Boolean,
  canForkThread: Schema.Boolean,
  canForkFromTurn: Schema.Boolean,
  // Fork from a completed turn while a later turn in the source is still running.
  canForkWhileSourceRunning: Schema.optional(Schema.Boolean),
  canForkFromSubagentThread: Schema.Boolean,
  exposesNativeThreadId: Schema.Boolean,
});
export type OrchestrationThreadCapabilities = typeof OrchestrationThreadCapabilities.Type;

export const OrchestrationTurnCapabilities = Schema.Struct({
  supportsNativeGoals: Schema.optional(Schema.Boolean),
  exposesNativeTurnId: Schema.Boolean,
  emitsTurnStarted: Schema.Boolean,
  emitsTurnCompleted: Schema.Boolean,
  supportsInterrupt: Schema.Boolean,
  // Continues an interrupted turn without a new message; absent on sessions recorded before it existed.
  supportsNativeResume: Schema.optional(Schema.Boolean),
  supportsActiveSteering: Schema.Boolean,
  // Some native steering mechanisms cancel pending tools before consuming the message.
  activeSteeringInterruptsTools: Schema.optional(Schema.Boolean),
  // Some take text only, so a steer with attachments restarts the turn instead.
  activeSteeringAcceptsAttachments: Schema.optional(Schema.Boolean),
  // Only where a steer leaves a running automatic compaction intact; otherwise clients queue.
  activeSteeringDuringCompaction: Schema.optional(Schema.Boolean),
  supportsSteeringByInterruptRestart: Schema.Boolean,
  supportsQueuedMessages: Schema.Boolean,
  terminalStatusQuality: Schema.Literals(["strong", "weak", "none"]),
});
export type OrchestrationTurnCapabilities = typeof OrchestrationTurnCapabilities.Type;

export const OrchestrationStreamingCapabilities = Schema.Struct({
  streamsAssistantText: Schema.Boolean,
  streamsReasoning: Schema.Boolean,
  streamsToolOutput: Schema.Boolean,
  streamsPlanText: Schema.Boolean,
  emitsMessageCompleted: Schema.Boolean,
});
export type OrchestrationStreamingCapabilities = typeof OrchestrationStreamingCapabilities.Type;

export const OrchestrationToolCapabilities = Schema.Struct({
  exposesToolItemIds: Schema.Boolean,
  emitsToolStarted: Schema.Boolean,
  emitsToolCompleted: Schema.Boolean,
  emitsToolOutput: Schema.Boolean,
  supportsMcpTools: Schema.Boolean,
  supportsDynamicToolCallbacks: Schema.Boolean,
  /** The agent can mark background work it resumes from, so the thread holds as waiting. */
  supportsBackgroundWait: Schema.optional(Schema.Boolean),
});
export type OrchestrationToolCapabilities = typeof OrchestrationToolCapabilities.Type;

export const OrchestrationApprovalCapabilities = Schema.Struct({
  supportsCommandApproval: Schema.Boolean,
  supportsFileReadApproval: Schema.Boolean,
  supportsFileChangeApproval: Schema.Boolean,
  supportsApplyPatchApproval: Schema.Boolean,
  approvalsHaveNativeRequestIds: Schema.Boolean,
  approvalCallbacksAreLiveOnly: Schema.Boolean,
  approvalsCanOriginateFromSubagents: Schema.Boolean,
});
export type OrchestrationApprovalCapabilities = typeof OrchestrationApprovalCapabilities.Type;

export const OrchestrationPlanningCapabilities = Schema.Struct({
  emitsPlanUpdated: Schema.Boolean,
  emitsTodoList: Schema.Boolean,
  emitsProposedPlan: Schema.Boolean,
  supportsStructuredQuestions: Schema.Boolean,
  planDeltasHaveItemIds: Schema.Boolean,
});
export type OrchestrationPlanningCapabilities = typeof OrchestrationPlanningCapabilities.Type;

export const OrchestrationSubagentCapabilities = Schema.Struct({
  supportsSubagents: Schema.Boolean,
  exposesSubagentThreadIds: Schema.Boolean,
  emitsSubagentLifecycle: Schema.Boolean,
  canWaitForSubagents: Schema.Boolean,
  canCloseSubagents: Schema.Boolean,
  canForkSubagentThread: Schema.Boolean,
});
export type OrchestrationSubagentCapabilities = typeof OrchestrationSubagentCapabilities.Type;

export const OrchestrationContextCapabilities = Schema.Struct({
  acceptsSystemContext: Schema.Boolean,
  acceptsDeveloperContext: Schema.Boolean,
  acceptsSyntheticUserContext: Schema.Boolean,
  canGenerateSummaries: Schema.Boolean,
  canConsumeHandoffSummaries: Schema.Boolean,
  supportsDeltaHandoff: Schema.Boolean,
  supportsFullThreadHandoff: Schema.Boolean,
  maxRecommendedHandoffChars: Schema.NullOr(PositiveInt),
});
export type OrchestrationContextCapabilities = typeof OrchestrationContextCapabilities.Type;

export const OrchestrationCheckpointCapabilities = Schema.Struct({
  appCanCheckpointFilesystem: Schema.Boolean,
  supportsNestedCheckpointScopes: Schema.Boolean,
  providerCanRollbackConversation: Schema.Boolean,
  providerRollbackReturnsSnapshot: Schema.Boolean,
  providerCanReadConversationSnapshot: Schema.Boolean,
});
export type OrchestrationCheckpointCapabilities = typeof OrchestrationCheckpointCapabilities.Type;

export const OrchestrationRuntimePolicyCapabilities = Schema.Struct({
  enforcement: Schema.Literals(["native", "client-boundary"]),
});
export type OrchestrationRuntimePolicyCapabilities =
  typeof OrchestrationRuntimePolicyCapabilities.Type;

export const OrchestrationIdentityCapabilities = Schema.Struct({
  nativeThreadIds: OrchestrationNativeRefStrength,
  nativeTurnIds: OrchestrationNativeRefStrength,
  nativeItemIds: OrchestrationNativeRefStrength,
  nativeRequestIds: OrchestrationNativeRefStrength,
});
export type OrchestrationIdentityCapabilities = typeof OrchestrationIdentityCapabilities.Type;

export const OrchestrationProviderCapabilities = Schema.Struct({
  sessions: OrchestrationSessionCapabilities,
  threads: OrchestrationThreadCapabilities,
  turns: OrchestrationTurnCapabilities,
  streaming: OrchestrationStreamingCapabilities,
  tools: OrchestrationToolCapabilities,
  approvals: OrchestrationApprovalCapabilities,
  planning: OrchestrationPlanningCapabilities,
  subagents: OrchestrationSubagentCapabilities,
  context: OrchestrationContextCapabilities,
  checkpointing: OrchestrationCheckpointCapabilities,
  identity: OrchestrationIdentityCapabilities,
  // Replay defaults old events to the weaker client-boundary guarantee.
  runtimePolicy: OrchestrationRuntimePolicyCapabilities.pipe(
    Schema.withDecodingDefault(Effect.succeed({ enforcement: "client-boundary" as const })),
  ),
});
export type OrchestrationProviderCapabilities = typeof OrchestrationProviderCapabilities.Type;

export const OrchestrationLimitRecovery = Schema.Struct({
  requestId: Schema.optional(CommandId),
  runId: RunId,
  resetAt: IsoDateTime,
  autoResume: Schema.Boolean,
  snooze: Schema.optional(Schema.Boolean),
});
export type OrchestrationLimitRecovery = typeof OrchestrationLimitRecovery.Type;

export const OrchestrationLimitRecoveryUpdate = Schema.Struct({
  runId: RunId,
  resetAt: IsoDateTime,
  autoResume: Schema.optional(Schema.Boolean),
  snooze: Schema.optional(Schema.Boolean),
}).check(
  Schema.makeFilter(
    (update) =>
      update.autoResume !== undefined ||
      update.snooze !== undefined ||
      "A recovery update must include autoResume or snooze.",
  ),
);
export type OrchestrationLimitRecoveryUpdate = typeof OrchestrationLimitRecoveryUpdate.Type;

/**
 * `openedAt` is the latest open time for recency sorting.
 * `score` is an open count that halves every two weeks, as of `scoredAt ?? openedAt`.
 * `picks` stores lowercase palette queries, newest first.
 * Times are epoch milliseconds for ranking arithmetic.
 */
export const OrchestrationThreadOpens = Schema.Struct({
  openedAt: Schema.Finite,
  scoredAt: Schema.optional(Schema.Finite),
  score: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  picks: Schema.Array(
    Schema.Struct({ query: Schema.String.check(Schema.isMaxLength(32)), at: Schema.Finite }),
  ).check(Schema.isMaxLength(3)),
});
export type OrchestrationThreadOpens = typeof OrchestrationThreadOpens.Type;

// Open stats only rank search results, so a value this build cannot read (an
// older or newer shape) becomes null instead of failing the whole thread.
const LenientThreadOpens = Schema.NullOr(OrchestrationThreadOpens).pipe(
  Schema.catchDecoding(() => Effect.succeedSome(null)),
);

const OrchestrationLastTitleRegeneration = Schema.Struct({
  ...ThreadTitleRegenerationOutcome.fields,
  requestId: CommandId,
  completedAt: Schema.DateTimeUtc,
});

export const WORKSPACE_MISSING_ERROR_CODE = "t3_workspace_missing";

const MISSING_WORKSPACE_MESSAGE_PREFIX =
  "This thread's workspace folder no longer exists or is not a directory: ";
const LEGACY_MISSING_WORKSPACE_MESSAGE_SUFFIX =
  ". Restore the folder at this path before retrying.";

export const missingWorkspaceMessage = (cwd: string) => MISSING_WORKSPACE_MESSAGE_PREFIX + cwd;

export function missingWorkspacePath(message: string | null | undefined): string | undefined {
  if (!message?.startsWith(MISSING_WORKSPACE_MESSAGE_PREFIX)) return undefined;
  const cwd = message.slice(MISSING_WORKSPACE_MESSAGE_PREFIX.length);
  return cwd.endsWith(LEGACY_MISSING_WORKSPACE_MESSAGE_SUFFIX)
    ? cwd.slice(0, -LEGACY_MISSING_WORKSPACE_MESSAGE_SUFFIX.length)
    : cwd;
}

// A group is joined across environments by id. A name alone can collide on unrelated machines.
export const ThreadGroup = Schema.Struct({
  id: TrimmedNonEmptyString.check(Schema.isMaxLength(64), Schema.isPattern(/^[a-zA-Z0-9_-]+$/)),
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(80), Schema.isPattern(/^[^\p{Cc}]+$/u)),
});
export type ThreadGroup = typeof ThreadGroup.Type;

export const OrchestrationAppThread = Schema.Struct({
  ...OrchestrationCreationFields,
  id: ThreadId,
  projectId: ProjectId,
  title: TrimmedNonEmptyString,
  providerInstanceId: ProviderInstanceId,
  modelSelection: ModelSelection,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  branch: Schema.NullOr(GitRefName),
  worktreePath: Schema.NullOr(NonBlankString),
  linkedPullRequest: Schema.optional(Schema.NullOr(ThreadLinkedPullRequest)),
  pullRequests: Schema.optional(Schema.Array(ThreadPullRequestLink)),
  branchPullRequest: Schema.optional(Schema.NullOr(ThreadLinkedPullRequest)),
  /** Issues linked to this thread; optional so pre-linking servers still decode. */
  issues: Schema.optional(Schema.Array(ThreadIssueLink)),
  activeProviderThreadId: Schema.NullOr(ProviderThreadId),
  historyOrigin: Schema.optional(OrchestrationThreadHistoryOrigin),
  linkOrigin: Schema.optional(OrchestrationLinkOrigin),
  delegatedFrom: Schema.optional(OrchestrationDelegatedFrom),
  workflowRun: Schema.optional(OrchestrationWorkflowOrigin),
  handoff: Schema.optional(OrchestrationThreadHandoff),
  /** Local branches from a previous move. The original child threads stay on the source. */
  movedSubagentBranches: Schema.optional(Schema.Array(GitRefName)),
  lineage: OrchestrationAppThreadLineage,
  forkedFrom: Schema.NullOr(
    Schema.Union([
      Schema.Struct({ type: Schema.Literal("run"), threadId: ThreadId, runId: RunId }),
      Schema.Struct({ type: Schema.Literal("node"), nodeId: NodeId }),
      Schema.Struct({
        type: Schema.Literal("provider_thread"),
        providerThreadId: ProviderThreadId,
        providerTurnId: Schema.optional(ProviderTurnId),
      }),
    ]),
  ),
  createdAt: Schema.DateTimeUtc,
  updatedAt: Schema.DateTimeUtc,
  archivedAt: Schema.NullOr(Schema.DateTimeUtc),
  settledOverride: Schema.NullOr(Schema.Literals(["settled", "active"])).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  settledAt: Schema.NullOr(Schema.DateTimeUtc).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  unsettledAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtc)),
  snoozedUntil: Schema.optional(Schema.NullOr(Schema.DateTimeUtc)),
  snoozedAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtc)),
  lastSnoozeWakeAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtc)),
  limitRecovery: Schema.optional(Schema.NullOr(OrchestrationLimitRecovery)),
  guestShare: Schema.optional(Schema.NullOr(ThreadGuestShare)),
  pinnedAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtc)),
  autoSettleDisabledAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtc)),
  pinOrderKey: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  activeOrderKey: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  activeOrderAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtc)),
  /** Absent on threads written before tags existed; read as empty. */
  tags: Schema.optional(StoredThreadTags),
  group: Schema.optional(Schema.NullOr(ThreadGroup)),
  /** MCP servers and skills this thread switches on or off. Absent: tools follow settings. */
  toolOverrides: Schema.optional(ThreadToolOverrides),
  lastVisitedAt: Schema.NullOr(Schema.DateTimeUtc).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  opens: Schema.optional(LenientThreadOpens),
  titleRegeneration: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        requestId: CommandId,
        startedAt: Schema.DateTimeUtc,
      }),
    ),
  ),
  lastTitleRegeneration: Schema.optional(Schema.NullOr(OrchestrationLastTitleRegeneration)),
  /** Set by a rename or a naming launch until a generated title replaces it; absent reads false. */
  titleRenamed: Schema.optional(Schema.Boolean),
  rollbackRequestId: Schema.optional(CommandId),
  rollbackFailure: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        requestId: CommandId,
        message: TrimmedNonEmptyString,
      }),
    ),
  ),
  /** Repositories a completed rewind left as they were: none had a snapshot to go back to. */
  rollbackUnrestored: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        requestId: CommandId,
        repositories: Schema.Array(TrimmedNonEmptyString),
      }),
    ),
  ),
  deletedAt: Schema.NullOr(Schema.DateTimeUtc),
});
export type OrchestrationAppThread = typeof OrchestrationAppThread.Type;

/** A visit changes read state only, so its event leaves the rest of the thread out. */
export const OrchestrationThreadVisit = Schema.Struct({
  lastVisitedAt: OrchestrationAppThread.fields.lastVisitedAt,
  opens: OrchestrationAppThread.fields.opens,
});
export type OrchestrationThreadVisit = typeof OrchestrationThreadVisit.Type;

export function applyOrchestrationThreadVisit<Thread extends OrchestrationAppThread>(
  thread: Thread,
  visit: OrchestrationThreadVisit,
): Thread {
  return {
    ...thread,
    lastVisitedAt: visit.lastVisitedAt,
    ...(visit.opens === undefined ? {} : { opens: visit.opens }),
  };
}

/** A thread another agent drives: a local subagent or a task delegated from a linked environment. */
export const isDelegatedAppThread = (
  thread: Pick<OrchestrationAppThread, "lineage" | "delegatedFrom">,
): boolean =>
  // MCP-launched threads store `delegatedFrom: null` at runtime, so check both absent shapes.
  thread.lineage.relationshipToParent === "subagent" || thread.delegatedFrom != null;

/** Provider-native children cannot receive messages; T3 delegate_task children can. */
export function isProviderNativeSubagentThread(thread: {
  readonly lineage: Pick<OrchestrationAppThreadLineage, "relationshipToParent">;
  readonly creationSource: OrchestrationAppThread["creationSource"];
}): boolean {
  return thread.lineage.relationshipToParent === "subagent" && thread.creationSource === "provider";
}

export const IDLE_COMPACTION_TEXT = "/compact";

/**
 * Clients send Stop without a reason; server callers acting for an agent always set one, so a
 * missing reason means a person stopped the run. Clients show these defaults translated.
 */
export const RUN_STOPPED_BY_USER_REASON = "Stopped by user";
export const RUN_STOPPED_BY_PROVIDER_REASON = "Stopped by the provider";

interface CompactionMessageFields {
  readonly role: string;
  readonly text: string;
  readonly attachments?: ReadonlyArray<unknown> | undefined;
  readonly createdBy?: OrchestrationActor | undefined;
  readonly creationSource?: OrchestrationCreationSource | undefined;
  readonly idleCompaction?: OrchestrationIdleCompaction | undefined;
}

/** A prompt that only asks the provider to compact, so its turn is the compaction itself. */
export function isCompactionCommandMessage(message: CompactionMessageFields): boolean {
  return (
    message.role === "user" &&
    message.text.trim().toLowerCase() === IDLE_COMPACTION_TEXT &&
    (message.attachments?.length ?? 0) === 0
  );
}

const LEADING_COMMAND = /^\s*(?:\/|\p{Sc}[a-zA-Z0-9:_-]*[a-zA-Z])/u;

/**
 * Who sent a message, in a line the model reads before its text, or the text unchanged when a
 * person typed it. Providers parse slash commands and skill mentions such as `$deploy` from the
 * start of a prompt, so those stay as sent.
 */
export function withMessageSenderNote(
  message: {
    readonly createdBy: OrchestrationActor;
    readonly creationSource: OrchestrationCreationSource;
    readonly scheduledTaskId?: ScheduledTaskId | undefined;
    readonly senderThreadId?: ThreadId | undefined;
    readonly linkedSender?: OrchestrationLinkedSender | undefined;
  },
  text: string,
): string {
  const agent = message.createdBy === "agent";
  const note =
    agent && message.linkedSender !== undefined
      ? `[T3 Code: the agent in T3 thread ${JSON.stringify(message.linkedSender.threadId)} on linked environment ${JSON.stringify(message.linkedSender.environmentId)} sent this message, not the user.]`
      : agent && message.senderThreadId !== undefined
        ? `[T3 Code: the agent in T3 thread ${JSON.stringify(message.senderThreadId)} sent this message, not the user.]`
        : message.scheduledTaskId !== undefined
          ? `[T3 Code: scheduled task ${JSON.stringify(message.scheduledTaskId)} sent this prompt, not the user typing in this chat.]`
          : agent && message.creationSource === "mcp"
            ? "[T3 Code: this message came through T3 Code's tools, not from the user typing in this chat.]"
            : undefined;
  if (note === undefined || LEADING_COMMAND.test(text)) return text;
  return text === "" ? note : `${note}\n\n${text}`;
}

export type OrchestrationGoalCommand =
  | { readonly type: "show" }
  | { readonly type: "clear" }
  | { readonly type: "pause" }
  | { readonly type: "resume" }
  | { readonly type: "set"; readonly objective: string };

/** Reads a `/goal` control message. Messages with attachments are ordinary prompts. */
export function parseGoalCommand(message: {
  readonly text: string;
  readonly attachments?: ReadonlyArray<unknown> | undefined;
}): OrchestrationGoalCommand | null {
  if ((message.attachments?.length ?? 0) > 0) return null;
  const match = /^\/goal(?:\s+([\s\S]*))?$/u.exec(message.text.trim());
  if (match === null) return null;
  const argument = (match[1] ?? "").trim();
  switch (argument.toLowerCase()) {
    case "":
    case "edit":
      return { type: "show" };
    case "clear":
      return { type: "clear" };
    case "pause":
      return { type: "pause" };
    case "resume":
      return { type: "resume" };
    default:
      return { type: "set", objective: argument };
  }
}

/** Why T3 Code sent this `/compact` on its own, or undefined for one someone asked for. */
export function idleCompactionOf(
  message: CompactionMessageFields,
): OrchestrationIdleCompaction | undefined {
  if (!isCompactionCommandMessage(message)) return undefined;
  if (message.idleCompaction !== undefined) return message.idleCompaction;
  // Servers before `idleCompaction` marked their own as agent-created.
  return message.createdBy === "agent" && message.creationSource === "server"
    ? "beforeCacheExpires"
    : undefined;
}

export const OrchestrationRunStatus = Schema.Literals([
  "preparing",
  "queued",
  "starting",
  "running",
  "waiting",
  "completed",
  "interrupted",
  "failed",
  "cancelled",
  "rolled_back",
]);
export type OrchestrationRunStatus = typeof OrchestrationRunStatus.Type;

export const OrchestrationDelegatedCompletionTaskDeliveryState = Schema.Literals([
  "pending",
  "claimed",
  "acknowledged",
  "delivered",
  "disposed",
]);
export type OrchestrationDelegatedCompletionTaskDeliveryState =
  typeof OrchestrationDelegatedCompletionTaskDeliveryState.Type;

export const OrchestrationDelegatedCompletionTaskDelivery = Schema.Struct({
  state: OrchestrationDelegatedCompletionTaskDeliveryState,
  observedByRunId: Schema.NullOr(RunId),
});
export type OrchestrationDelegatedCompletionTaskDelivery =
  typeof OrchestrationDelegatedCompletionTaskDelivery.Type;

export const OrchestrationDelegatedCompletionDelivery = Schema.Struct({
  generation: PositiveInt,
  messageId: MessageId,
  taskIds: Schema.Array(NodeId),
});
export type OrchestrationDelegatedCompletionDelivery =
  typeof OrchestrationDelegatedCompletionDelivery.Type;

export const OrchestrationDelegatedCompletionCohort = Schema.Struct({
  disposition: Schema.Literals(["open", "stopped", "disposed"]),
  /** Reopened for a follow-up after a Stop; the tasks that Stop interrupted still need the Stop note. */
  reopenedAfterStop: Schema.optionalKey(Schema.Literal(true)),
  nextGeneration: PositiveInt,
  delivery: Schema.NullOr(OrchestrationDelegatedCompletionDelivery),
});
export type OrchestrationDelegatedCompletionCohort =
  typeof OrchestrationDelegatedCompletionCohort.Type;

export const OrchestrationRestartCancelledBackgroundWork = Schema.Struct({
  kind: Schema.Literals(["subagent", "shell", "monitor", "task"]),
  label: TrimmedNonEmptyString,
  id: Schema.optional(TrimmedNonEmptyString),
  /** The agent was waiting on this work, so its restart note wakes the agent even for a shell. */
  awaited: Schema.optional(Schema.Literal(true)),
});
export type OrchestrationRestartCancelledBackgroundWork =
  typeof OrchestrationRestartCancelledBackgroundWork.Type;

export const OrchestrationRunBackgroundWorkCancelled = Schema.Struct({
  runId: RunId,
  restartCancelledBackgroundWork: Schema.Array(OrchestrationRestartCancelledBackgroundWork),
});
export type OrchestrationRunBackgroundWorkCancelled =
  typeof OrchestrationRunBackgroundWorkCancelled.Type;

const WorktreeLaunchStrategy = Schema.Struct({
  type: Schema.Literal("worktree"),
  baseRef: GitRefName,
  branch: Schema.optional(GitRefName),
  startFromOrigin: Schema.optional(Schema.Boolean),
  repositories: Schema.optional(
    Schema.Array(Schema.Struct({ path: TrimmedNonEmptyString }))
      .check(Schema.isMaxLength(PROJECT_TRACKED_FOLDERS_MAX))
      .annotate({
        description: "Tracked Git folders to give a worktree. Default: all, or none above 8.",
      }),
  ),
});

const ExistingWorkspaceLaunchStrategies = [
  Schema.Struct({
    type: Schema.Literal("root"),
    branch: Schema.optional(GitRefName),
  }),
  Schema.Struct({
    type: Schema.Literal("existing_worktree"),
    worktreePath: TrimmedNonEmptyString,
    branch: Schema.optional(GitRefName),
  }),
] as const;
export const OrchestrationThreadLaunchWorkspaceStrategy = Schema.Union([
  ...ExistingWorkspaceLaunchStrategies,
  WorktreeLaunchStrategy,
]);
export type OrchestrationThreadLaunchWorkspaceStrategy =
  typeof OrchestrationThreadLaunchWorkspaceStrategy.Type;

export const ORCHESTRATION_WORKSPACE_PREPARATION_FAILURE_CODE = "workspace_preparation_failed";

/** What a run returned as data: a value the server accepted against the run's `outputSchema`. */
export const OrchestrationRunOutput = Schema.Struct({
  value: Schema.Json,
  // A string, not a DateTime: the run's JSON form only converts its own top-level dates.
  submittedAt: IsoDateTime,
});
export type OrchestrationRunOutput = typeof OrchestrationRunOutput.Type;

export const OrchestrationRun = Schema.Struct({
  id: RunId,
  threadId: ThreadId,
  ordinal: PositiveInt,
  providerInstanceId: ProviderInstanceId,
  modelSelection: ModelSelection,
  providerThreadId: Schema.NullOr(ProviderThreadId),
  userMessageId: MessageId,
  rootNodeId: Schema.NullOr(NodeId),
  activeAttemptId: Schema.NullOr(RunAttemptId),
  status: OrchestrationRunStatus,
  queuePosition: Schema.optional(Schema.NullOr(PositiveInt)),
  queueHeld: Schema.optional(Schema.Boolean),
  /** The sender asked for a separate turn; it is not an ordering barrier for a later auto send. */
  explicitQueue: Schema.optional(Schema.Literal(true)),
  steerWhenReadyRunId: Schema.optional(RunId),
  requestedAt: Schema.DateTimeUtc,
  startedAt: Schema.NullOr(Schema.DateTimeUtc),
  completedAt: Schema.NullOr(Schema.DateTimeUtc),
  checkpointId: Schema.NullOr(CheckpointId),
  contextHandoffId: Schema.NullOr(ContextHandoffId),
  restartContinuationOfRunId: Schema.optional(RunId),
  manualContinuationOfRunId: Schema.optional(RunId),
  usageLimitContinuationOfRunId: Schema.optional(RunId),
  delegatedTaskId: Schema.optional(NodeId),
  workStartedAt: Schema.optional(Schema.DateTimeUtc),
  restartCancelledBackgroundWork: Schema.optional(
    Schema.Array(OrchestrationRestartCancelledBackgroundWork),
  ),
  sourcePlanRef: Schema.optional(
    Schema.Struct({
      threadId: ThreadId,
      planId: PlanId,
    }),
  ),
  delegatedCompletion: Schema.optional(OrchestrationDelegatedCompletionCohort),
  workspacePreparation: Schema.optional(OrchestrationThreadLaunchWorkspaceStrategy),
  /** Starts a new provider conversation; earlier runs stay visible but never reach the provider. */
  freshContext: Schema.optional(Schema.Boolean),
  /** The JSON Schema of the result this run was asked to return as data. */
  outputSchema: Schema.optional(Schema.Record(Schema.String, Schema.Json)),
  /**
   * Its own field, written by its own event: lifecycle writers hold a copy of the run from when
   * the turn started, and their updates must not put an unanswered run back.
   */
  output: Schema.optional(OrchestrationRunOutput),
});
export type OrchestrationRun = typeof OrchestrationRun.Type;

export const OrchestrationRunOutputSubmitted = Schema.Struct({
  runId: RunId,
  output: OrchestrationRunOutput,
});
export type OrchestrationRunOutputSubmitted = typeof OrchestrationRunOutputSubmitted.Type;

export function orchestrationRunWorkStartedAt(
  run: Pick<OrchestrationRun, "workStartedAt" | "startedAt" | "requestedAt">,
): OrchestrationRun["requestedAt"] {
  return run.workStartedAt ?? run.startedAt ?? run.requestedAt;
}

export const OrchestrationRunAttempt = Schema.Struct({
  id: RunAttemptId,
  // Provider-thread rows can be reused after recovery; retain the native input destination.
  nativeThreadId: Schema.optional(Schema.String),
  runId: RunId,
  attemptOrdinal: PositiveInt,
  rootNodeId: NodeId,
  providerInstanceId: ProviderInstanceId,
  providerThreadId: ProviderThreadId,
  providerTurnId: Schema.NullOr(ProviderTurnId),
  reason: Schema.Literals(["initial", "steering_restart", "retry", "provider_recovery"]),
  status: Schema.Literals([
    "pending",
    "running",
    "completed",
    "interrupted",
    "failed",
    "cancelled",
    "superseded",
  ]),
  startedAt: Schema.NullOr(Schema.DateTimeUtc),
  completedAt: Schema.NullOr(Schema.DateTimeUtc),
  /** The thread's modes when this attempt's turn started. A later change reaches only the next turn. */
  startedModes: Schema.optional(
    Schema.Struct({ runtimeMode: RuntimeMode, interactionMode: ProviderInteractionMode }),
  ),
});
export type OrchestrationRunAttempt = typeof OrchestrationRunAttempt.Type;

export const OrchestrationExecutionNode = Schema.Struct({
  id: NodeId,
  threadId: ThreadId,
  runId: Schema.NullOr(RunId),
  parentNodeId: Schema.NullOr(NodeId),
  rootNodeId: NodeId,
  kind: Schema.Literals([
    "root_turn",
    "assistant_message",
    "reasoning",
    "plan",
    "todo_list",
    "tool_call",
    "approval_request",
    "user_input_request",
    "subagent",
    "hook",
    "system",
  ]),
  status: Schema.Literals([
    "idle",
    "pending",
    "running",
    "waiting",
    "completed",
    "interrupted",
    "failed",
    "cancelled",
    "rolled_back",
  ]),
  countsForRun: Schema.Boolean,
  providerThreadId: Schema.NullOr(ProviderThreadId),
  providerTurnId: Schema.NullOr(ProviderTurnId),
  nativeItemRef: Schema.NullOr(OrchestrationProviderRef),
  runtimeRequestId: Schema.NullOr(RuntimeRequestId),
  checkpointScopeId: Schema.NullOr(CheckpointScopeId),
  startedAt: Schema.NullOr(Schema.DateTimeUtc),
  completedAt: Schema.NullOr(Schema.DateTimeUtc),
});
export type OrchestrationExecutionNode = typeof OrchestrationExecutionNode.Type;

/** Append-only: phases discovered at runtime join when they start. */
export const OrchestrationWorkflowPhase = Schema.Struct({
  index: NonNegativeInt,
  title: TrimmedNonEmptyString,
});
export type OrchestrationWorkflowPhase = typeof OrchestrationWorkflowPhase.Type;

/** Nested timestamps use epoch milliseconds; only top-level DateTimeUtc fields are remapped for JSON. */
export const OrchestrationWorkflowAgent = Schema.Struct({
  index: NonNegativeInt,
  label: TrimmedNonEmptyString,
  agentId: Schema.optional(TrimmedNonEmptyString),
  childThreadId: Schema.optional(ThreadId),
  state: Schema.Literals(["queued", "running", "completed", "failed"]),
  phaseIndex: Schema.optional(NonNegativeInt),
  phaseTitle: Schema.optional(TrimmedNonEmptyString),
  model: Schema.optional(TrimmedNonEmptyString),
  effort: Schema.optional(TrimmedNonEmptyString),
  speed: Schema.optional(TrimmedNonEmptyString),
  attempt: Schema.optional(NonNegativeInt),
  totalTokens: Schema.optional(NonNegativeInt),
  toolCalls: Schema.optional(NonNegativeInt),
  durationMs: Schema.optional(NonNegativeInt),
  queuedAt: Schema.optional(NonNegativeInt),
  startedAt: Schema.optional(NonNegativeInt),
  completedAt: Schema.optional(NonNegativeInt),
  prompt: Schema.optional(Schema.NonEmptyString),
  result: Schema.optional(Schema.NonEmptyString),
});
export type OrchestrationWorkflowAgent = typeof OrchestrationWorkflowAgent.Type;

export const OrchestrationWorkflowRunHandles = Schema.Struct({
  runId: Schema.optional(TrimmedNonEmptyString),
  transcriptDir: Schema.optional(TrimmedNonEmptyString),
  scriptPath: Schema.optional(TrimmedNonEmptyString),
});
export type OrchestrationWorkflowRunHandles = typeof OrchestrationWorkflowRunHandles.Type;

export const OrchestrationSubagentWorkflow = Schema.Struct({
  name: Schema.optional(TrimmedNonEmptyString),
  runHandles: Schema.optional(OrchestrationWorkflowRunHandles),
  phases: Schema.Array(OrchestrationWorkflowPhase),
  agents: Schema.Array(OrchestrationWorkflowAgent),
  totalTokens: Schema.optional(NonNegativeInt),
  toolCalls: Schema.optional(NonNegativeInt),
  durationMs: Schema.optional(NonNegativeInt),
});
export type OrchestrationSubagentWorkflow = typeof OrchestrationSubagentWorkflow.Type;

/**
 * Wire-only, for clients that opted in with `acceptDedupedBodies` or `dedupeBodies=1`: the field
 * was blanked because an earlier record on the same response or stream holds the same value.
 * Restore with `@t3tools/shared/orchestrationDedupedBodies`; never store or forward a marked
 * value. Clients restore only these fields, so blanking another field needs a new opt-in.
 */
const DedupedBodyMarker = Schema.optionalKey(Schema.Literal(true));

/**
 * Where an app-owned task runs when it runs in a linked environment instead
 * of in a child thread here: that environment and the ordinary thread it runs
 * as there. Such a task has no `childThreadId`.
 */
export const OrchestrationRemoteTaskChild = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  label: Schema.String,
  /** The title it launched with there; absent on tasks recorded before it was kept. */
  title: Schema.optional(Schema.String),
  /** The run there that carries the task; absent on tasks recorded before it was kept. */
  runId: Schema.optional(RunId),
  /**
   * Nothing is left to stop there: a stop reached it, was refused for good, or the thread
   * or link is gone. A run ending there by itself sets it too, unless the task here was
   * cancelled or stopped and still owes a stop, which its follower keeps sending across
   * restarts. `false`: a Stop here owes one to a task that already had its result.
   */
  stoppedThere: Schema.optional(Schema.Boolean),
  /**
   * Stops asked for here once the task had its result. The count names the
   * one owed, so each reaches the thread there once however often it is sent.
   */
  stopCount: Schema.optional(NonNegativeInt),
});
export type OrchestrationRemoteTaskChild = typeof OrchestrationRemoteTaskChild.Type;

export const OrchestrationSubagent = Schema.Struct({
  id: NodeId,
  threadId: ThreadId,
  runId: Schema.NullOr(RunId),
  parentNodeId: NodeId,
  origin: Schema.Literals(["provider_native", "app_owned"]),
  createdBy: OrchestrationActor,
  driver: ProviderDriverKind,
  providerInstanceId: ProviderInstanceId,
  providerThreadId: Schema.NullOr(ProviderThreadId),
  childThreadId: Schema.NullOr(ThreadId),
  remoteChild: Schema.optional(OrchestrationRemoteTaskChild),
  nativeTaskRef: Schema.NullOr(OrchestrationProviderRef),
  prompt: Schema.String,
  title: Schema.NullOr(Schema.String),
  model: Schema.NullOr(Schema.String),
  modelSelection: Schema.optional(ModelSelection),
  executedModel: Schema.optional(Schema.String),
  completionWake: Schema.optional(Schema.Literals(["always", "settled_only"])),
  completionDelivery: Schema.optional(OrchestrationDelegatedCompletionTaskDelivery),
  // The run whose unfinished task was cancelled, committed with its Stop.
  cancelledRunId: Schema.optional(RunId),
  status: Schema.Literals([
    "idle",
    "pending",
    "running",
    "waiting",
    "completed",
    "failed",
    "cancelled",
    "interrupted",
  ]),
  progress: Schema.optional(Schema.String),
  workflow: Schema.optional(OrchestrationSubagentWorkflow),
  result: Schema.NullOr(Schema.String),
  startedAt: Schema.NullOr(Schema.DateTimeUtc),
  completedAt: Schema.NullOr(Schema.DateTimeUtc),
  updatedAt: Schema.DateTimeUtc,
  /** Omitted or preview-compacted on the wire by body deduplication or `compactItemBodies` (non-failed settled records); a matching `subagent` turn item can fetch full detail via `getTurnItem`. */
  promptOmitted: DedupedBodyMarker,
  resultOmitted: DedupedBodyMarker,
});
export type OrchestrationSubagent = typeof OrchestrationSubagent.Type;

export function isOrchestrationWorkActive(status: OrchestrationExecutionNode["status"]): boolean {
  return status === "pending" || status === "running" || status === "waiting";
}

export const OrchestrationCheckpointScope = Schema.Struct({
  id: CheckpointScopeId,
  threadId: ThreadId,
  runId: Schema.NullOr(RunId),
  nodeId: NodeId,
  parentScopeId: Schema.NullOr(CheckpointScopeId),
  providerThreadId: Schema.NullOr(ProviderThreadId),
  kind: Schema.Literals(["root_run", "subagent", "tool", "provider_thread", "manual"]),
  ordinalWithinParent: NonNegativeInt,
  advancesAppRunCount: Schema.Boolean,
  cwd: TrimmedNonEmptyString,
  /** Repository scopes: the folder's display name. */
  label: Schema.optionalKey(TrimmedNonEmptyString),
  /**
   * Set on a repository scope: one tracked Git folder the thread reaches, a child of the root
   * scope, holding the tracked path (it stays the same when `cwd` moves). Such a scope uses kind
   * `manual`, because clients already released reject a kind they do not know.
   */
  repositoryPath: Schema.optionalKey(TrimmedNonEmptyString),
  createdAt: Schema.DateTimeUtc,
});
export type OrchestrationCheckpointScope = typeof OrchestrationCheckpointScope.Type;

export const OrchestrationProviderSession = Schema.Struct({
  id: ProviderSessionId,
  driver: ProviderDriverKind,
  providerInstanceId: ProviderInstanceId,
  status: Schema.Literals(["starting", "ready", "running", "waiting", "stopped", "error"]),
  cwd: TrimmedNonEmptyString,
  model: Schema.NullOr(TrimmedNonEmptyString),
  capabilities: OrchestrationProviderCapabilities,
  extensionStatuses: Schema.optional(
    Schema.Array(
      Schema.Struct({
        key: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
        text: TrimmedNonEmptyString.check(Schema.isMaxLength(4096)),
      }),
    ).check(Schema.isMaxLength(32)),
  ).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  /**
   * The slow step a provider is in while it starts a turn, such as `plugins`. A string, because
   * clients already released reject a literal they do not know; they show the ones they do.
   */
  startupPhase: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(64))),
  /** Set by a session that serves several threads: the one thread whose start the phase describes. */
  startupPhaseThreadId: Schema.optionalKey(ThreadId),
  createdAt: Schema.DateTimeUtc,
  updatedAt: Schema.DateTimeUtc,
  lastError: Schema.NullOr(Schema.String),
});
export type OrchestrationProviderSession = typeof OrchestrationProviderSession.Type;

export const OrchestrationProviderSessionDetached = Schema.Struct({
  providerSessionId: ProviderSessionId,
  detachedAt: Schema.DateTimeUtc,
  reason: Schema.optional(Schema.String),
});
export type OrchestrationProviderSessionDetached = typeof OrchestrationProviderSessionDetached.Type;

function encodedKind(member: Schema.Top): string {
  const encoded = SchemaAST.toEncoded(member.ast);
  const kind = SchemaAST.isObjects(encoded)
    ? encoded.propertySignatures.find((property) => property.name === "kind")?.type
    : undefined;
  if (kind !== undefined && SchemaAST.isLiteral(kind) && typeof kind.literal === "string") {
    return kind.literal;
  }
  throw new Error("Each member of a kind union needs a literal string `kind`.");
}

function kindUnionWithFallback<
  const Members extends ReadonlyArray<Schema.Top & { readonly Encoded: { readonly kind: string } }>,
  Unknown extends Schema.Top,
>(
  members: Members,
  unknown: (kind: Schema.optional<Schema.String>) => Unknown,
  fallback: (value: Unknown["Type"]) => Schema.Union<Members>["Encoded"],
) {
  const knownKinds: ReadonlySet<string> = new Set(members.map(encodedKind));
  const unknownKind = unknown(
    Schema.optional(
      Schema.String.check(
        Schema.makeFilter(
          (kind: string) => !knownKinds.has(kind) || "A known kind must decode in full.",
        ),
      ),
    ),
  ).pipe(
    Schema.decodeTo(Schema.Union(members), {
      decode: SchemaGetter.transform(fallback),
      encode: SchemaGetter.forbidden(() => "Unknown kinds are decode-only."),
    }),
  );
  return Schema.Union([...members, unknownKind]);
}

const PendingBackgroundTaskFields = {
  command: Schema.optional(Schema.String),
  itemId: Schema.optional(TurnItemId),
  sourceThreadId: Schema.optional(ThreadId),
  taskId: TrimmedNonEmptyString,
  description: Schema.optional(TrimmedNonEmptyString),
  /** The subagent task that started this work and waits on it. */
  parentTaskId: Schema.optional(TrimmedNonEmptyString),
  /** Native id of the turn item that started this work, when it is not `taskId`. */
  nativeItemId: Schema.optional(TrimmedNonEmptyString),
  /** The run that was executing when the work first appeared, stamped by the projection. */
  runId: Schema.optional(RunId),
  /**
   * The agent declared it resumes when this work ends, so the thread holds like it does for a
   * subagent. Only the agent knows whether a command is a wait or a dev server it left running.
   */
  awaited: Schema.optional(Schema.Literal(true)),
  /**
   * Awaited work that ends only after a person acts outside the thread, such as opening a
   * sign-in link. The thread asks for input instead of showing Working; the wake stays automatic.
   */
  needsUserAction: Schema.optional(Schema.Literal(true)),
  /** When `needsUserAction` was last turned on, stamped by the projection. */
  needsUserActionAt: Schema.optional(IsoDateTime),
};

export const OrchestrationPendingBackgroundTask = kindUnionWithFallback(
  [
    Schema.Struct({
      ...PendingBackgroundTaskFields,
      kind: Schema.Literal("subagent"),
      /** The owning provider thread's instance, populated in derived pending work. */
      providerInstanceId: Schema.optional(ProviderInstanceId),
      childThreadId: Schema.optional(ThreadId),
    }),
    Schema.Struct({ ...PendingBackgroundTaskFields, kind: Schema.Literal("command") }),
    Schema.Struct({ ...PendingBackgroundTaskFields, kind: Schema.Literal("monitor") }),
    Schema.Struct({ ...PendingBackgroundTaskFields, kind: Schema.Literal("background_task") }),
  ],
  (kind) => Schema.Struct({ ...PendingBackgroundTaskFields, kind }),
  ({ taskId, description, parentTaskId }) => ({
    taskId,
    ...(description === undefined ? {} : { description }),
    ...(parentTaskId === undefined ? {} : { parentTaskId }),
    kind: "background_task",
  }),
);
export type OrchestrationPendingBackgroundTask = typeof OrchestrationPendingBackgroundTask.Type;

export const OrchestrationProviderThreadNativeMetadata = Schema.Struct({
  cursorStoreCwd: Schema.optional(TrimmedNonEmptyString),
  modelSelection: Schema.optional(ModelSelection),
  title: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  updatedAt: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  itemIdentityVersion: Schema.optional(Schema.Literal(2)),
  forkHeadMessageId: Schema.optional(TrimmedNonEmptyString),
  claudeAttachmentBudget: Schema.optional(
    Schema.Struct({ bytesUsed: NonNegativeInt, pagesUsed: NonNegativeInt }),
  ),
  /** MCP app notes already in the Claude session's history: note key to a digest of its text. */
  claudeDeliveredAppContext: Schema.optional(Schema.Record(Schema.String, Schema.String)),
});
export type OrchestrationProviderThreadNativeMetadata =
  typeof OrchestrationProviderThreadNativeMetadata.Type;

export const OrchestrationProviderGoalStatus = Schema.Literals([
  "active",
  "paused",
  "blocked",
  "usage_limited",
  "budget_limited",
  "complete",
]);
export type OrchestrationProviderGoalStatus = typeof OrchestrationProviderGoalStatus.Type;

export const OrchestrationProviderGoal = Schema.Struct({
  objective: TrimmedNonEmptyString,
  status: OrchestrationProviderGoalStatus,
  resumeOnWake: Schema.optional(Schema.Literal(true)),
  tokensUsed: Schema.optional(NonNegativeInt),
  tokenBudget: Schema.optional(Schema.NullOr(NonNegativeInt)),
  timeUsedSeconds: Schema.optional(NonNegativeInt),
  checks: Schema.optional(NonNegativeInt),
  lastCheck: Schema.optional(Schema.String),
});
export type OrchestrationProviderGoal = typeof OrchestrationProviderGoal.Type;

export const OrchestrationProviderThread = Schema.Struct({
  id: ProviderThreadId,
  driver: ProviderDriverKind,
  providerInstanceId: ProviderInstanceId,
  providerSessionId: Schema.NullOr(ProviderSessionId),
  appThreadId: Schema.NullOr(ThreadId),
  ownerNodeId: Schema.NullOr(NodeId),
  nativeThreadRef: Schema.NullOr(OrchestrationProviderRef),
  nativeConversationHeadRef: Schema.NullOr(OrchestrationProviderRef),
  status: Schema.Literals(["not_loaded", "idle", "active", "archived", "closed", "error"]),
  firstRunOrdinal: Schema.NullOr(PositiveInt),
  lastRunOrdinal: Schema.NullOr(PositiveInt),
  handoffIds: Schema.Array(ContextHandoffId),
  forkedFrom: Schema.NullOr(
    Schema.Struct({
      providerThreadId: ProviderThreadId,
      providerTurnId: Schema.optional(ProviderTurnId),
      checkpointId: Schema.optional(CheckpointId),
    }),
  ),
  pendingBackgroundTasks: Schema.optional(Schema.Array(OrchestrationPendingBackgroundTask)).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  contextUsage: Schema.optional(Schema.NullOr(ThreadTokenUsageSnapshot)).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  nativeMetadata: Schema.optional(Schema.NullOr(OrchestrationProviderThreadNativeMetadata)).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  goal: Schema.optional(Schema.NullOr(OrchestrationProviderGoal)).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  createdAt: Schema.DateTimeUtc,
  updatedAt: Schema.DateTimeUtc,
});
export type OrchestrationProviderThread = typeof OrchestrationProviderThread.Type;

export const OrchestrationHistoricalMessage = Schema.Struct({
  role: Schema.Literals(["user", "assistant"]),
  text: Schema.String,
  runStatus: Schema.optional(Schema.String),
  threadId: ThreadId,
  runId: Schema.NullOr(RunId),
  itemId: TurnItemId,
  providerThreadId: Schema.NullOr(ProviderThreadId),
  status: Schema.String,
  kind: Schema.String,
});
export type OrchestrationHistoricalMessage = typeof OrchestrationHistoricalMessage.Type;

export const OrchestrationContextHandoff = Schema.Struct({
  id: ContextHandoffId,
  transferId: Schema.optional(Schema.NullOr(ContextTransferId)),
  threadId: ThreadId,
  targetRunId: RunId,
  fromProviderThreadIds: Schema.Array(ProviderThreadId),
  toProviderThreadId: ProviderThreadId,
  coveredRunOrdinals: Schema.Struct({
    from: PositiveInt,
    to: PositiveInt,
  }),
  strategy: Schema.Literals([
    "delta_since_target_last_seen",
    "fork_delta_summary",
    "full_thread_summary",
    "checkpoint_summary",
    "manual_context",
  ]),
  status: Schema.Literals(["pending", "ready", "failed", "superseded"]),
  summaryMessageId: Schema.NullOr(MessageId),
  summaryText: Schema.String,
  history: Schema.optional(
    Schema.Struct({
      messages: Schema.Array(OrchestrationHistoricalMessage),
      coverage: Schema.String,
      omittedItems: NonNegativeInt,
      omittedItemIds: Schema.optional(Schema.Array(TurnItemId)),
    }),
  ),
  delivery: Schema.optional(
    Schema.Struct({
      nativeThreadId: Schema.String,
      status: Schema.Literals(["pending", "injected", "inline"]),
      runId: Schema.optional(RunId),
      itemIds: Schema.Array(TurnItemId),
      omittedItemIds: Schema.optional(Schema.Array(TurnItemId)),
    }),
  ),
  detailInTurnItem: Schema.optional(Schema.Literal(true)),
  createdByProviderInstanceId: Schema.NullOr(ProviderInstanceId),
  createdAt: Schema.DateTimeUtc,
  updatedAt: Schema.DateTimeUtc,
});
export type OrchestrationContextHandoff = typeof OrchestrationContextHandoff.Type;

export const OrchestrationProviderTurn = Schema.Struct({
  id: ProviderTurnId,
  providerThreadId: ProviderThreadId,
  nodeId: NodeId,
  runAttemptId: Schema.NullOr(RunAttemptId),
  nativeTurnRef: Schema.NullOr(OrchestrationProviderRef),
  /** The native session that held this turn, when a provider can move a thread between sessions. */
  nativeThreadRef: Schema.optional(OrchestrationProviderRef),
  ordinal: PositiveInt,
  status: Schema.Literals([
    "pending",
    "running",
    "completed",
    "interrupted",
    "failed",
    "cancelled",
  ]),
  startedAt: Schema.NullOr(Schema.DateTimeUtc),
  completedAt: Schema.NullOr(Schema.DateTimeUtc),
  tokenUsage: Schema.optional(OrchestrationProviderTurnTokenUsage),
  turnTokenUsage: Schema.optional(TurnTokenUsage),
  /** The model the provider reported running this turn's root agent, which can differ from the requested one. */
  model: Schema.optional(TrimmedNonEmptyString),
  /** True when the provider dropped this turn's request before persisting it to native history. */
  promptDropped: Schema.optional(Schema.Literal(true)),
});
export type OrchestrationProviderTurn = typeof OrchestrationProviderTurn.Type;

export function isDeliveredProviderTurn(
  turn: Pick<OrchestrationProviderTurn, "promptDropped">,
): boolean {
  return turn.promptDropped !== true;
}

/** Codex goals can span multiple native turns within one attempt. */
export function latestProviderTurnForAttempt<
  Turn extends Pick<OrchestrationProviderTurn, "runAttemptId" | "ordinal">,
>(
  providerTurns: ReadonlyArray<Turn>,
  attemptId: RunAttemptId | null | undefined,
): Turn | undefined {
  let latest: Turn | undefined;
  for (const turn of providerTurns) {
    if (attemptId == null || turn.runAttemptId !== attemptId) continue;
    if (latest === undefined || turn.ordinal > latest.ordinal) latest = turn;
  }
  return latest;
}

/** A queued provider thread reserves a seat for the next run; it does not own the thread yet. */
export function isQueuedProviderThreadPlaceholder(
  providerThread: Pick<
    OrchestrationProviderThread,
    "status" | "firstRunOrdinal" | "nativeThreadRef" | "providerSessionId"
  >,
): boolean {
  return (
    providerThread.status === "not_loaded" &&
    providerThread.firstRunOrdinal === null &&
    providerThread.nativeThreadRef === null &&
    providerThread.providerSessionId === null
  );
}

export const OrchestrationRuntimeRequest = Schema.Struct({
  id: RuntimeRequestId,
  nodeId: NodeId,
  providerTurnId: Schema.NullOr(ProviderTurnId),
  nativeRequestRef: Schema.NullOr(OrchestrationProviderRef),
  kind: Schema.Union([
    ProviderRequestKind,
    Schema.Literals(["dynamic_tool_call", "user_input", "auth_refresh"]),
  ]),
  status: Schema.Literals(["pending", "resolved", "expired", "cancelled"]),
  responseCapability: Schema.Union([
    Schema.Struct({
      type: Schema.Literal("live"),
      providerSessionId: ProviderSessionId,
      supportsFeedback: Schema.optional(Schema.Boolean),
    }),
    Schema.Struct({ type: Schema.Literal("message") }),
    Schema.Struct({ type: Schema.Literal("not_resumable"), reason: Schema.String }),
  ]),
  createdAt: Schema.DateTimeUtc,
  resolvedAt: Schema.NullOr(Schema.DateTimeUtc),
  decision: Schema.optional(ProviderApprovalDecision),
  feedback: Schema.optional(Schema.String),
  answers: Schema.optional(ProviderUserInputAnswers),
});
export type OrchestrationRuntimeRequest = typeof OrchestrationRuntimeRequest.Type;

/** Live questions a running provider turn waits on. A message steered into that turn never reaches them. */
export function liveQuestionRequestIds(projection: {
  readonly runtimeRequests: ReadonlyArray<OrchestrationRuntimeRequest>;
  readonly providerTurns: ReadonlyArray<Pick<OrchestrationProviderTurn, "id" | "status">>;
}): Array<RuntimeRequestId> {
  const running = new Set(
    projection.providerTurns.flatMap((turn) => (turn.status === "running" ? [turn.id] : [])),
  );
  return projection.runtimeRequests.flatMap((request) =>
    request.status === "pending" &&
    request.kind === "user_input" &&
    request.responseCapability.type === "live" &&
    request.providerTurnId !== null &&
    running.has(request.providerTurnId)
      ? [request.id]
      : [],
  );
}

const SubagentNotificationSource = Schema.Struct({
  kind: Schema.Literal("subagent"),
  childThreadId: Schema.optional(ThreadId),
});
const CommandNotificationSource = Schema.Struct({ kind: Schema.Literal("command") });
const OrchestrationNotificationOutcome = Schema.Literals([
  "completed",
  "failed",
  "cancelled",
  "updated",
  "unknown",
]);
/** One pull request's part of a wake, which stands alone once the others are outdated. */
const PullRequestWakeSection = Schema.Struct({
  text: Schema.String,
  outcome: OrchestrationNotificationOutcome,
  summary: TrimmedNonEmptyString,
});
const MonitorPullRequestStamp = Schema.Struct({
  ...ThreadPullRequestKey.fields,
  watchStartedAt: IsoDateTime,
  /** Null when the wake is not about one head, so a newer push does not outdate it. */
  headSha: Schema.NullOr(TrimmedNonEmptyString),
  watchEnded: Schema.optional(Schema.Boolean),
  /** Set on a wake covering several pull requests. */
  section: Schema.optional(PullRequestWakeSection),
});

/** Encode legacy background_command/background_task shapes first so older clients accept command/subagent sources. */
export const OrchestrationNotificationSource = kindUnionWithFallback(
  [
    Schema.Struct({
      kind: Schema.Literal("delegated_task"),
      taskIds: Schema.Array(NodeId),
      childThreadId: Schema.optional(ThreadId),
    }),
    Schema.Struct({
      kind: Schema.Literal("background_task"),
      work: Schema.Literal("subagent"),
      childThreadId: Schema.optional(ThreadId),
    }).pipe(
      Schema.decodeTo(Schema.toType(SubagentNotificationSource), {
        decode: SchemaGetter.transform(({ childThreadId }) =>
          childThreadId === undefined
            ? { kind: "subagent" as const }
            : { kind: "subagent" as const, childThreadId },
        ),
        encode: SchemaGetter.transform(({ childThreadId }) => ({
          kind: "background_task" as const,
          work: "subagent" as const,
          ...(childThreadId === undefined ? {} : { childThreadId }),
        })),
      }),
    ),
    Schema.Struct({ kind: Schema.Literal("background_command").transform("command") }),
    SubagentNotificationSource,
    CommandNotificationSource,
    Schema.Struct({
      kind: Schema.Literal("monitor"),
      pullRequest: Schema.optional(MonitorPullRequestStamp),
      /** The other pull requests one wake covers; outdated ones leave it before it starts. */
      otherPullRequests: Schema.optional(Schema.Array(MonitorPullRequestStamp)),
    }),
    Schema.Struct({ kind: Schema.Literal("background_task") }),
    Schema.Struct({ kind: Schema.Literal("system") }),
  ],
  (kind) => Schema.Struct({ kind }),
  () => ({ kind: "background_task" }),
);
export type OrchestrationNotificationSource = typeof OrchestrationNotificationSource.Type;

export const OrchestrationNotification = Schema.Struct({
  source: OrchestrationNotificationSource,
  sourceRunId: Schema.optional(RunId),
  outcome: OrchestrationNotificationOutcome,
  summary: TrimmedNonEmptyString,
  detail: Schema.optional(Schema.String),
});
export type OrchestrationNotification = typeof OrchestrationNotification.Type;

/** Why T3 Code compacted a thread on its own, on the `/compact` it sent. */
export const OrchestrationIdleCompaction = Schema.Literals(["beforeCacheExpires", "onReturn"]);
export type OrchestrationIdleCompaction = typeof OrchestrationIdleCompaction.Type;

export const OrchestrationConversationMessage = Schema.Struct({
  notification: Schema.optional(OrchestrationNotification),
  ...OrchestrationCreationFields,
  scheduledTaskId: Schema.optional(ScheduledTaskId),
  /** A message that named no model; it runs on the thread's selection at start. */
  followsThreadSelection: Schema.optional(Schema.Literal(true)),
  senderThreadId: Schema.optional(ThreadId),
  linkedSender: Schema.optional(OrchestrationLinkedSender),
  idleCompaction: Schema.optional(OrchestrationIdleCompaction),
  /**
   * The message is the script a provider-native workflow run executes, not prose. Clients show
   * the workflow's opening instead and keep the script behind a disclosure.
   */
  workflowScript: Schema.optional(Schema.Boolean),
  id: MessageId,
  threadId: ThreadId,
  runId: Schema.NullOr(RunId),
  nodeId: Schema.NullOr(NodeId),
  role: Schema.Literals(["user", "assistant", "system"]),
  text: Schema.String,
  context: Schema.optional(OrchestrationMessageContext),
  attachments: Schema.Array(ChatAttachment),
  streaming: Schema.Boolean,
  createdAt: Schema.DateTimeUtc,
  updatedAt: Schema.DateTimeUtc,
  delegatedCompletion: Schema.optional(
    Schema.Struct({
      parentRunId: RunId,
      generation: PositiveInt,
      taskIds: Schema.Array(NodeId),
    }),
  ),
});
export type OrchestrationConversationMessage = typeof OrchestrationConversationMessage.Type;

export const OrchestrationPlanStep = Schema.Struct({
  id: TrimmedNonEmptyString,
  text: TrimmedNonEmptyString,
  status: Schema.Literals(["pending", "running", "completed"]),
  durationAnchorAt: Schema.optional(IsoDateTime),
  durationMs: Schema.optional(NonNegativeInt),
});
export type OrchestrationPlanStep = typeof OrchestrationPlanStep.Type;

export const OrchestrationUserInputQuestion = Schema.Struct({
  id: TrimmedNonEmptyString,
  header: TrimmedNonEmptyString,
  question: TrimmedNonEmptyString,
  options: Schema.Array(
    Schema.Struct({
      label: TrimmedNonEmptyString,
      description: TrimmedNonEmptyString,
      value: Schema.optional(Schema.String),
      preview: Schema.optional(Schema.String),
    }),
  ),
  multiSelect: Schema.optional(Schema.Boolean),
  /** The fewest options a non-empty multi-select answer may check. */
  minSelections: Schema.optional(PositiveInt),
  allowCustomAnswer: Schema.optional(Schema.Boolean),
  initialAnswer: Schema.optional(Schema.String),
  required: Schema.optional(Schema.Boolean),
});
export type OrchestrationUserInputQuestion = typeof OrchestrationUserInputQuestion.Type;

const OrchestrationPlanArtifactBaseFields = {
  id: PlanId,
  threadId: ThreadId,
  runId: Schema.NullOr(RunId),
  nodeId: NodeId,
  status: Schema.Literals(["draft", "active", "completed", "superseded"]),
  detailInTurnItem: Schema.optional(Schema.Literal(true)),
} as const;

export const OrchestrationPlanArtifact = Schema.Union([
  Schema.Struct({
    ...OrchestrationPlanArtifactBaseFields,
    kind: Schema.Literal("proposed_plan"),
    markdown: Schema.String,
  }),
  Schema.Struct({
    ...OrchestrationPlanArtifactBaseFields,
    kind: Schema.Literal("todo_list"),
    steps: Schema.Array(OrchestrationPlanStep),
    explanation: Schema.optional(Schema.String),
    /** The run that sent the latest update; a later turn can update a list another run wrote. */
    reportedByRunId: Schema.optional(RunId),
  }),
]);
export type OrchestrationPlanArtifact = typeof OrchestrationPlanArtifact.Type;

export const OrchestrationCheckpointFileSummary = Schema.Struct({
  // Exact, as git reports it: file names may start or end with whitespace.
  path: Schema.NonEmptyString,
  kind: TrimmedNonEmptyString,
  additions: NonNegativeInt,
  deletions: NonNegativeInt,
});
export type OrchestrationCheckpointFileSummary = typeof OrchestrationCheckpointFileSummary.Type;

/** Sent only when the wire carries a prefix of `files`; the totals cover the full list. */
export const OrchestrationCheckpointFileTotals = Schema.Struct({
  count: NonNegativeInt,
  additions: NonNegativeInt,
  deletions: NonNegativeInt,
});
export type OrchestrationCheckpointFileTotals = typeof OrchestrationCheckpointFileTotals.Type;

export const OrchestrationCheckpoint = Schema.Struct({
  id: CheckpointId,
  threadId: ThreadId,
  scopeId: CheckpointScopeId,
  runId: Schema.NullOr(RunId),
  nodeId: NodeId,
  parentCheckpointId: Schema.NullOr(CheckpointId),
  ordinalWithinScope: NonNegativeInt,
  appRunOrdinal: Schema.NullOr(PositiveInt),
  ref: CheckpointRef,
  conversationOnly: Schema.optional(Schema.Literal(true)),
  status: Schema.Literals(["ready", "missing", "error", "stale"]),
  files: Schema.Array(OrchestrationCheckpointFileSummary),
  filesTotal: Schema.optionalKey(OrchestrationCheckpointFileTotals),
  capturedAt: Schema.DateTimeUtc,
});
export type OrchestrationCheckpoint = typeof OrchestrationCheckpoint.Type;

/** A baseline materialized by a later run has no snapshot attributable to the kept run. */
export function isIntermediateCheckpointBaseline(
  checkpoint: Pick<OrchestrationCheckpoint, "appRunOrdinal" | "ordinalWithinScope" | "runId">,
): boolean {
  return (
    checkpoint.appRunOrdinal === null &&
    checkpoint.runId === null &&
    checkpoint.ordinalWithinScope > 0
  );
}

export function findProviderHandoffAtRewindBoundary(
  providerThread: OrchestrationProviderThread,
  predecessor: OrchestrationRun | undefined,
  handoffs: ReadonlyArray<OrchestrationContextHandoff>,
): OrchestrationContextHandoff | undefined {
  if (
    predecessor?.status !== "failed" ||
    predecessor.checkpointId !== null ||
    predecessor.providerThreadId === null ||
    predecessor.providerThreadId === providerThread.id ||
    providerThread.firstRunOrdinal !== predecessor.ordinal + 1
  )
    return undefined;
  const sourceId = predecessor.providerThreadId;
  return handoffs.find(
    (handoff) =>
      handoff.toProviderThreadId === providerThread.id &&
      handoff.fromProviderThreadIds.includes(sourceId) &&
      handoff.coveredRunOrdinals.to === predecessor.ordinal &&
      handoff.strategy === "full_thread_summary" &&
      handoff.status === "ready",
  );
}

/**
 * The checkpoint a file rewind to run `targetOrdinal` restores a tracked repository to, given that
 * repository scope's checkpoints. Its records are sparse: the first snapshot at or after the
 * target is the target's own, or the baseline taken before the first later run that changed the
 * repository. Null when no later run changed it, or when that state was never snapshotted.
 */
export function repositoryRewindCheckpoint<
  Checkpoint extends Pick<OrchestrationCheckpoint, "ordinalWithinScope" | "runId" | "status">,
>(checkpoints: ReadonlyArray<Checkpoint>, targetOrdinal: number): Checkpoint | null {
  let first: Checkpoint | undefined;
  for (const checkpoint of checkpoints) {
    if (checkpoint.status !== "ready" || checkpoint.ordinalWithinScope < targetOrdinal) continue;
    if (first === undefined || checkpoint.ordinalWithinScope < first.ordinalWithinScope)
      first = checkpoint;
  }
  if (first === undefined) return null;
  // A later run's own checkpoint holds that run's changes, not the state before them.
  if (first.ordinalWithinScope !== targetOrdinal && first.runId !== null) return null;
  // A run whose snapshot failed in between may have changed the repository unrecorded.
  const end = first.ordinalWithinScope;
  const unrecorded = checkpoints.some(
    (checkpoint) =>
      checkpoint.runId !== null &&
      (checkpoint.status === "error" || checkpoint.status === "missing") &&
      checkpoint.ordinalWithinScope > targetOrdinal &&
      checkpoint.ordinalWithinScope < end,
  );
  return unrecorded ? null : first;
}

export const OrchestrationCheckpointRollbackRequest = Schema.Struct({
  scopeId: CheckpointScopeId,
  checkpointId: CheckpointId,
  requestedAt: Schema.DateTimeUtc,
});
export type OrchestrationCheckpointRollbackRequest =
  typeof OrchestrationCheckpointRollbackRequest.Type;

export class OrchestrationCheckpointUnavailableError extends Schema.TaggedError<OrchestrationCheckpointUnavailableError>()(
  "OrchestrationV2CheckpointUnavailableError",
  {
    threadId: ThreadId,
    target: Schema.String,
  },
) {
  override get message(): string {
    return `Rollback target ${this.target} is unavailable for thread ${this.threadId}.`;
  }
}

export const OrchestrationTurnItemStatus = Schema.Literals([
  "idle",
  "pending",
  "running",
  "waiting",
  "completed",
  "failed",
  "cancelled",
  "interrupted",
]);

export type OrchestrationTurnItemStatus = typeof OrchestrationTurnItemStatus.Type;

export const OrchestrationFileChangeDetail = Schema.Struct({
  operation: TrimmedNonEmptyString,
  path: TrimmedNonEmptyString,
  oldPath: Schema.optional(TrimmedNonEmptyString),
  fileType: Schema.optional(TrimmedNonEmptyString),
  mimeType: Schema.optional(TrimmedNonEmptyString),
});
export type OrchestrationFileChangeDetail = typeof OrchestrationFileChangeDetail.Type;

export const OrchestrationProviderFailureClass = Schema.Literals([
  "usage_limit",
  "provider_error",
  "transport_error",
  "permission_error",
  "validation_error",
  "unknown",
]);
export type OrchestrationProviderFailureClass = typeof OrchestrationProviderFailureClass.Type;

const OrchestrationProviderFailureMessage = TrimmedNonEmptyString.check(Schema.isMaxLength(4_096));
const OrchestrationProviderFailureCode = TrimmedNonEmptyString.check(Schema.isMaxLength(128));

export const GoogleAccountVerificationUrl = TrimmedNonEmptyString.check(
  Schema.isMaxLength(4_096),
  Schema.isPattern(
    /^https:\/\/accounts\.google\.com\/(?:v3\/)?signin\/continue\?[^\s\p{Cc}\\#]+$/u,
  ),
);

/** Producers must redact credentials from diagnostic text before construction. */
export const OrchestrationProviderFailure = Schema.Struct({
  class: OrchestrationProviderFailureClass,
  message: OrchestrationProviderFailureMessage,
  code: Schema.NullOr(OrchestrationProviderFailureCode),
  retryable: Schema.NullOr(Schema.Boolean),
  resetAt: Schema.optional(Schema.NullOr(IsoDateTime)),
  verificationUrl: Schema.optionalKey(GoogleAccountVerificationUrl),
});
export type OrchestrationProviderFailure = typeof OrchestrationProviderFailure.Type;

export const OrchestrationProviderRetry = Schema.Struct({
  attempt: PositiveInt,
  maxAttempts: Schema.NullOr(PositiveInt),
  retryDelayMs: Schema.NullOr(NonNegativeInt),
});
export type OrchestrationProviderRetry = typeof OrchestrationProviderRetry.Type;

export const OrchestrationUserMessageInputIntent = Schema.Literals([
  "turn_start",
  "queued_turn",
  "steer",
  "promoted_queued_to_steer",
]);
export type OrchestrationUserMessageInputIntent = typeof OrchestrationUserMessageInputIntent.Type;

/** Notices without a level predate it and are warnings. */
const OrchestrationSystemNoticeLevel = Schema.Literals(["info", "warning", "error"]);

/** A notice about an MCP server that a sign-in from the thread would fix. */
const OrchestrationMcpSignIn = Schema.Struct({
  server: Schema.String,
  /** An agent just added the server at the user's request, so this finishes that setup. */
  requested: Schema.optionalKey(Schema.Literal(true)),
});

/** A same-harness model or effort change that took effect with this message. */
export const OrchestrationModelSwitch = Schema.Struct({
  from: ModelSelection,
  to: ModelSelection,
});
export type OrchestrationModelSwitch = typeof OrchestrationModelSwitch.Type;

const AssistantMessagePhase = Schema.Literals(["commentary", "partial_answer", "final_answer"]);

const OrchestrationTurnItemBaseFields = {
  /** Wire-only cursor for collapsed work; persisted items keep their complete history. */
  deferredWork: Schema.optionalKey(
    Schema.Struct({
      cursor: TrimmedNonEmptyString,
      itemCount: PositiveInt,
      lastOrdinal: NonNegativeInt,
      /**
       * Present when the deferred range omits assistant messages or subagents (checkpoint-only
       * folds may omit a non-work row without setting it). The cursor independently encodes the
       * expansion mode (`dt`) used when loading the deferred range.
       */
      deferredTurn: Schema.optionalKey(Schema.Literal(true)),
    }),
  ),
  toolNonExecutionKind: Schema.optional(Schema.String),
  toolSurface: Schema.optional(ToolActivitySurface),
  toolIcon: Schema.optional(ToolActivityIcon),
  toolSource: Schema.optional(ToolActivitySource),
  id: TurnItemId,
  threadId: ThreadId,
  runId: Schema.NullOr(RunId),
  nodeId: Schema.NullOr(NodeId),
  providerThreadId: Schema.NullOr(ProviderThreadId),
  providerTurnId: Schema.NullOr(ProviderTurnId),
  nativeItemRef: Schema.NullOr(OrchestrationProviderRef),
  parentItemId: Schema.NullOr(TurnItemId),
  ordinal: NonNegativeInt,
  status: OrchestrationTurnItemStatus,
  title: Schema.NullOr(Schema.String),
} as const;

export const OrchestrationFileSearchResult = Schema.Struct({
  fileName: Schema.NonEmptyString,
  line: Schema.optional(PositiveInt),
  column: Schema.optional(PositiveInt),
  preview: Schema.optional(Schema.String),
});
export type OrchestrationFileSearchResult = typeof OrchestrationFileSearchResult.Type;

export const OrchestrationWebSearchResult = Schema.Struct({
  title: Schema.optional(Schema.String),
  url: Schema.optional(TrimmedNonEmptyString),
  snippet: Schema.optional(Schema.String),
});
export type OrchestrationWebSearchResult = typeof OrchestrationWebSearchResult.Type;

export const OrchestrationSecretRequestStatus = Schema.Literals([
  "pending",
  "saved",
  "declined",
  "cancelled",
]);
export type OrchestrationSecretRequestStatus = typeof OrchestrationSecretRequestStatus.Type;

/** `file`: the value goes to an owner-only file the agent's shell commands can read. */
export const OrchestrationSecretRequestDelivery = Schema.Literal("file");

/** One input of a multi-value card. `secret: false` shows what the user types, such as an email. */
export const OrchestrationSecretRequestField = Schema.Struct({
  name: TrimmedNonEmptyString,
  label: TrimmedNonEmptyString,
  placeholder: Schema.optional(Schema.String),
  secret: Schema.optional(Schema.Boolean),
});
export type OrchestrationSecretRequestField = typeof OrchestrationSecretRequestField.Type;

const OrchestrationSecretRequestFields = {
  type: Schema.Literal("secret_request"),
  label: TrimmedNonEmptyString,
  reason: Schema.String,
  url: Schema.optional(Schema.String),
  placeholder: Schema.optional(Schema.String),
  delivery: Schema.optional(OrchestrationSecretRequestDelivery),
  fields: Schema.optional(Schema.Array(OrchestrationSecretRequestField)),
  secretStatus: OrchestrationSecretRequestStatus,
} as const;

export const OrchestrationLinkRequestStatus = Schema.Literals([
  "pending",
  "linked",
  "declined",
  "cancelled",
  "failed",
]);
export type OrchestrationLinkRequestStatus = typeof OrchestrationLinkRequestStatus.Type;

/**
 * An agent asked the user to link another environment. The user picks the
 * access; the pairing code never passes through orchestration, so the item
 * carries only what was asked and how it ended.
 */
const OrchestrationLinkRequestFields = {
  type: Schema.Literal("link_request"),
  /** The address the agent named, if it named one. */
  url: Schema.optional(TrimmedNonEmptyString),
  reason: Schema.String,
  /**
   * The environment the agent named. Without it or `url` the user picks the
   * machine in the card. Beside a `url`, this and `label` are what answered
   * there on an older server: unauthenticated, so clients ignore both.
   */
  environmentId: Schema.optional(EnvironmentId),
  label: Schema.optional(Schema.String),
  /** A phrase from the user's words, such as "vps", that preselects a machine. */
  hint: Schema.optional(Schema.String),
  /** The access the agent suggested; the user's choice is final. */
  requestedAccess: Schema.optional(AuthMcpClientAccess),
  linkStatus: OrchestrationLinkRequestStatus,
  linkedEnvironmentId: Schema.optional(EnvironmentId),
  linkedLabel: Schema.optional(Schema.String),
  linkedAccess: Schema.optional(AuthMcpClientAccess),
  failure: Schema.optional(Schema.String),
} as const;

export const OrchestrationHandoffRequestStatus = Schema.Literals([
  "pending",
  "accepted",
  "declined",
  "cancelled",
]);
export type OrchestrationHandoffRequestStatus = typeof OrchestrationHandoffRequestStatus.Type;

/**
 * An agent asked the user to move its thread to a linked environment. The user picks the
 * machine; `environmentId` is only the agent's suggestion. How the move itself goes is the
 * thread's `handoff`.
 */
const OrchestrationHandoffRequestFields = {
  type: Schema.Literal("handoff_request"),
  environmentId: Schema.optional(EnvironmentId),
  label: Schema.optional(Schema.String),
  /** The project the agent named there, which holds only for the machine it suggested. */
  projectId: Schema.optional(ProjectId),
  continuationPrompt: Schema.optional(Schema.String),
  handoffStatus: OrchestrationHandoffRequestStatus,
  acceptedEnvironmentId: Schema.optional(EnvironmentId),
  acceptedLabel: Schema.optional(Schema.String),
  /** The move accepting started, so its failure reaches this card. */
  acceptedHandoffId: Schema.optional(TrimmedNonEmptyString),
  /**
   * Why the accepted move failed. The status stays `accepted`, the user's answer: a new
   * status value would be rejected by clients that predate it.
   */
  failure: Schema.optional(Schema.String),
} as const;

/**
 * A report the user asked the agent to send to the T3 team, shown for approval. Send stores and
 * sends exactly `preview`, with `conversationTrace` as its trace if the user included the
 * conversation. Once answered, the card keeps only what was sent.
 */
const OrchestrationFeedbackRequestFields = {
  type: Schema.Literal("feedback_request"),
  preview: AgentFeedbackPreview,
  /** The preview's trace with message text, sent instead if the user includes the conversation. */
  conversationTrace: Schema.optionalKey(AgentFeedbackTrace),
  feedbackStatus: AgentFeedbackRequestStatus,
} as const;

// Cached previews need the same omission markers as live items to fetch the full body.
function turnItemSchema<T extends Schema.DateTimeUtc | Schema.DateTimeUtcFromString>(timestamp: T) {
  const base = {
    ...OrchestrationTurnItemBaseFields,
    startedAt: Schema.NullOr(timestamp),
    completedAt: Schema.NullOr(timestamp),
    updatedAt: timestamp,
  };
  return Schema.Union([
    Schema.Struct({
      ...base,
      type: Schema.Literal("notification"),
      ...OrchestrationNotification.fields,
      detailTruncated: Schema.optional(Schema.Boolean),
    }),
    Schema.Struct({
      ...base,
      ...OrchestrationCreationFields,
      type: Schema.Literal("user_message"),
      messageId: MessageId,
      scheduledTaskId: Schema.optional(ScheduledTaskId),
      senderThreadId: Schema.optional(ThreadId),
      linkedSender: Schema.optional(OrchestrationLinkedSender),
      idleCompaction: Schema.optional(OrchestrationIdleCompaction),
      workflowScript: OrchestrationConversationMessage.fields.workflowScript,
      freshContext: OrchestrationRun.fields.freshContext,
      inputIntent: OrchestrationUserMessageInputIntent,
      text: Schema.String,
      /** Same as the text of message `messageId`. */
      textOmitted: DedupedBodyMarker,
      context: Schema.optional(OrchestrationMessageContext),
      attachments: Schema.Array(ChatAttachment),
      modelSwitch: Schema.optional(OrchestrationModelSwitch),
    }),
    Schema.Struct({
      ...base,
      type: Schema.Literal("assistant_message"),
      phase: Schema.optional(AssistantMessagePhase),
      /** The provider sent this mid-turn, apart from the turn's answer. */
      delivery: Schema.optional(Schema.Literal("async")),
      messageId: MessageId,
      text: Schema.String,
      textOmitted: DedupedBodyMarker,
      attachments: Schema.optional(Schema.Array(ChatAttachment)),
      streaming: Schema.Boolean,
    }),
    Schema.Struct({
      ...base,
      type: Schema.Literal("reasoning"),
      text: Schema.String,
      /** Set on the wire when settled reasoning was clipped to a preview; fetch full text via `getTurnItem`. */
      textOmitted: DedupedBodyMarker,
      streaming: Schema.Boolean,
    }),
    Schema.Struct({
      ...base,
      type: Schema.Literal("proposed_plan"),
      planId: PlanId,
      markdown: Schema.String,
      streaming: Schema.Boolean,
    }),
    Schema.Struct({
      ...base,
      type: Schema.Literal("todo_list"),
      planId: PlanId,
      steps: Schema.Array(OrchestrationPlanStep),
      explanation: Schema.optional(Schema.String),
    }),
    Schema.Struct({
      ...base,
      type: Schema.Literal("user_input_request"),
      requestId: RuntimeRequestId,
      questions: Schema.Array(OrchestrationUserInputQuestion),
      questionAnswer: Schema.optional(UserInputAttachmentAnswerPayload),
      responseMode: Schema.optional(Schema.Literal("message")),
    }),
    Schema.Struct({
      ...base,
      type: Schema.Literal("file_change"),
      fileName: TrimmedNonEmptyString,
      additions: Schema.optional(NonNegativeInt),
      deletions: Schema.optional(NonNegativeInt),
      diffStr: Schema.optional(Schema.String),
      oldStr: Schema.optional(Schema.String),
      newStr: Schema.optional(Schema.String),
      changes: Schema.optional(Schema.Array(OrchestrationFileChangeDetail)),
    }),
    Schema.Struct({
      ...base,
      type: Schema.Literal("command_execution"),
      input: Schema.String,
      output: Schema.optional(Schema.String),
      /** Set on the wire when output was withheld; fetch it with getTurnItem. */
      outputOmitted: Schema.optional(Schema.Boolean),
      outputIndicatesFailure: Schema.optional(Schema.Boolean),
      exitCode: Schema.optional(Schema.Int),
      /** Set when the command is a monitor, so background work lists it as a monitor. */
      monitor: Schema.optional(Schema.Boolean),
      /** The provider wakes the agent when this command finishes after its turn. */
      completionWake: Schema.optional(Schema.Literal("always")),
    }),
    Schema.Struct({
      ...base,
      type: Schema.Literal("file_search"),
      pattern: Schema.optional(Schema.String),
      results: Schema.optional(Schema.Array(OrchestrationFileSearchResult)),
    }),
    Schema.Struct({
      ...base,
      type: Schema.Literal("web_search"),
      patterns: Schema.optional(Schema.Array(Schema.String)),
      results: Schema.optional(Schema.Array(OrchestrationWebSearchResult)),
    }),
    Schema.Struct({
      ...base,
      type: Schema.Literal("approval_request"),
      requestId: RuntimeRequestId,
      requestKind: ProviderRequestKind,
      prompt: Schema.optional(Schema.String),
      reason: Schema.optional(Schema.String),
      fullAccessOverride: Schema.optional(ProviderApprovalFullAccessOverride),
      appName: Schema.optional(Schema.String),
      pushHooks: Schema.optional(ProviderApprovalPushHooks),
      options: Schema.optional(Schema.Array(ProviderApprovalOption)),
    }),
    Schema.Struct({
      ...base,
      type: Schema.Literal("checkpoint"),
      checkpointId: CheckpointId,
      scopeId: CheckpointScopeId,
      files: Schema.Array(OrchestrationCheckpointFileSummary),
      filesTotal: Schema.optionalKey(OrchestrationCheckpointFileTotals),
      /** Omitted on the wire by body deduplication or `compactItemBodies`; restore from checkpoint `checkpointId` or fetch via `getTurnItem`. */
      filesOmitted: DedupedBodyMarker,
    }),
    Schema.Struct({
      ...base,
      type: Schema.Literal("run_interrupt_request"),
      message: Schema.String,
      /** Set when the provider did not confirm the stop in time; clients then offer Force stop. */
      unresponsiveAt: Schema.optionalKey(timestamp),
    }),
    Schema.Struct({
      ...base,
      type: Schema.Literal("run_interrupt_result"),
      message: Schema.String,
    }),
    Schema.Struct({
      ...base,
      type: Schema.Literal("system_notice"),
      message: Schema.String,
      level: Schema.optional(OrchestrationSystemNoticeLevel),
      mcpSignIn: Schema.optional(OrchestrationMcpSignIn),
    }),
    Schema.Struct({
      ...base,
      type: Schema.Literal("error"),
      failure: OrchestrationProviderFailure,
      retry: Schema.optional(OrchestrationProviderRetry),
    }),
    Schema.Struct({
      ...base,
      type: Schema.Literal("compaction"),
      driver: Schema.NullOr(ProviderDriverKind),
      summary: Schema.optional(Schema.String),
      beforeTokenCount: Schema.optional(NonNegativeInt),
      afterTokenCount: Schema.optional(NonNegativeInt),
    }),
    Schema.Struct({
      ...base,
      type: Schema.Literal("handoff"),
      contextHandoffId: ContextHandoffId,
      fromProviderThreadIds: Schema.Array(ProviderThreadId),
      toProviderThreadId: ProviderThreadId,
      fromProviderInstanceIds: Schema.Array(ProviderInstanceId),
      toProviderInstanceId: ProviderInstanceId,
      fromModelSelections: Schema.optional(Schema.Array(ModelSelection)),
      toModel: Schema.optional(Schema.String),
      strategy: Schema.Literals([
        "delta_since_target_last_seen",
        "fork_delta_summary",
        "full_thread_summary",
        "checkpoint_summary",
        "manual_context",
      ]),
      summary: Schema.optional(Schema.String),
    }),
    Schema.Struct({
      ...base,
      type: Schema.Literal("fork"),
      source: Schema.Union([
        Schema.Struct({ type: Schema.Literal("run"), threadId: ThreadId, runId: RunId }),
        Schema.Struct({ type: Schema.Literal("node"), nodeId: NodeId }),
        Schema.Struct({
          type: Schema.Literal("provider_thread"),
          providerThreadId: ProviderThreadId,
          providerTurnId: Schema.optional(ProviderTurnId),
        }),
      ]),
      targetThreadId: ThreadId,
      providerThreadId: Schema.optional(ProviderThreadId),
    }),
    Schema.Struct({
      ...base,
      type: Schema.Literal("thread_created"),
      targetThreadId: ThreadId,
      targetRunId: Schema.NullOr(RunId),
      targetProviderInstanceId: ProviderInstanceId,
      targetModel: TrimmedNonEmptyString,
    }),
    Schema.Struct({
      ...base,
      ...OrchestrationSecretRequestFields,
    }),
    Schema.Struct({
      ...base,
      ...OrchestrationLinkRequestFields,
    }),
    Schema.Struct({
      ...base,
      ...OrchestrationFeedbackRequestFields,
    }),
    Schema.Struct({
      ...base,
      ...OrchestrationHandoffRequestFields,
    }),
    Schema.Struct({
      ...base,
      type: Schema.Literal("subagent"),
      subagentId: NodeId,
      origin: Schema.Literals(["provider_native", "app_owned"]),
      driver: ProviderDriverKind,
      providerInstanceId: ProviderInstanceId,
      childThreadId: Schema.NullOr(ThreadId),
      remoteChild: Schema.optional(OrchestrationRemoteTaskChild),
      prompt: Schema.String,
      progress: Schema.optional(Schema.String),
      result: Schema.NullOr(Schema.String),
      /** Omitted on the wire by body deduplication or `compactItemBodies`; restore from subagent `subagentId` or fetch via `getTurnItem`. */
      promptOmitted: DedupedBodyMarker,
      resultOmitted: DedupedBodyMarker,
    }),
    Schema.Struct({
      ...base,
      type: Schema.Literal("dynamic_tool"),
      toolName: Schema.NullOr(TrimmedNonEmptyString),
      viewedImagePath: Schema.optional(TrimmedNonEmptyString),
      input: Schema.Unknown,
      output: Schema.optional(Schema.Unknown),
      /** Set on the wire when output was withheld; fetch it with getTurnItem. */
      outputOmitted: Schema.optional(Schema.Boolean),
    }),
  ]);
}

export const OrchestrationTurnItem = turnItemSchema(Schema.DateTimeUtc);
export type OrchestrationTurnItem = typeof OrchestrationTurnItem.Type;

const isUnknownTurnItem = hasUnknownUnionTag(OrchestrationTurnItem.members, "type");

const turnItemArray = <Members extends ReadonlyArray<Schema.Top & { readonly fields: object }>>(
  union: Schema.Union<Members>,
) => ForwardCompatibleUnionArray(union.members, "type");

const projectedTurnItemArray = <Row extends Schema.Top, Item extends Schema.Top>(
  row: Row,
  rowWithUnknownItem: Item,
) =>
  Schema.Array(rowWithUnknownItem).pipe(
    Schema.decodeTo(
      Schema.Array(Schema.toType(row)),
      SchemaTransformation.transform<ReadonlyArray<Row["Type"]>, ReadonlyArray<Item["Type"]>>({
        decode: (rows) =>
          rows.filter(
            (projected) => !isUnknownUnionMember((projected as { readonly item: unknown }).item),
          ) as ReadonlyArray<Row["Type"]>,
        encode: (rows) => rows,
      }),
    ),
  );

export const OrchestrationProjectedTurnItem = Schema.Struct({
  position: NonNegativeInt,
  visibility: Schema.Literals(["local", "inherited", "synthetic"]),
  sourceThreadId: ThreadId,
  sourceItemId: TurnItemId,
  item: OrchestrationTurnItem,
});
export type OrchestrationProjectedTurnItem = typeof OrchestrationProjectedTurnItem.Type;

const OrchestrationEventBase = Schema.Struct({
  id: EventId,
  threadId: ThreadId,
  runId: Schema.optional(RunId),
  nodeId: Schema.optional(NodeId),
  driver: Schema.optional(ProviderDriverKind),
  providerInstanceId: Schema.optional(ProviderInstanceId),
  rawEventId: Schema.optional(RawEventId),
  // Ends runtime state no work is driving (restart recovery, Stop on something stale): the
  // records change, the thread's activity time does not.
  cleanup: Schema.optional(Schema.Literal(true)),
  occurredAt: Schema.DateTimeUtc,
});

export const OrchestrationDomainEvent = Schema.Union([
  Schema.Struct({
    ...OrchestrationEventBase.fields,
    type: Schema.Literal("thread.created"),
    payload: OrchestrationAppThread,
  }),
  Schema.Struct({
    ...OrchestrationEventBase.fields,
    type: Schema.Literals([
      "thread.archived",
      "thread.unarchived",
      "thread.deleted",
      "thread.settled",
      "thread.unsettled",
      "thread.snoozed",
      "thread.unsnoozed",
      "thread.pinned",
      "thread.auto-settle-set",
      "thread.unpinned",
      "thread.pin-reordered",
      "thread.active-reordered",
      "thread.tags-updated",
      "thread.tool-overrides-updated",
      "thread.visited",
      "thread.marked-unread",
      "thread.metadata-updated",
      "thread.pull-request-synced",
      "thread.issue-synced",
      "thread.runtime-mode-updated",
      "thread.interaction-mode-updated",
      "thread.model-selection-updated",
      "thread.provider-switched",
      "thread.guest-share-updated",
    ]),
    payload: OrchestrationAppThread,
  }),
  Schema.Struct({
    ...OrchestrationEventBase.fields,
    type: Schema.Literal("thread.pull-request-link-updated"),
    payload: ThreadPullRequestLink,
  }),
  Schema.Struct({
    ...OrchestrationEventBase.fields,
    type: Schema.Literal("thread.visit-recorded"),
    payload: OrchestrationThreadVisit,
  }),
  Schema.Struct({
    ...OrchestrationEventBase.fields,
    type: Schema.Literal("run.created"),
    payload: OrchestrationRun,
  }),
  Schema.Struct({
    ...OrchestrationEventBase.fields,
    type: Schema.Literal("run.updated"),
    payload: OrchestrationRun,
  }),
  Schema.Struct({
    ...OrchestrationEventBase.fields,
    type: Schema.Literal("run.background-work-cancelled"),
    payload: OrchestrationRunBackgroundWorkCancelled,
  }),
  Schema.Struct({
    ...OrchestrationEventBase.fields,
    type: Schema.Literal("run.output-submitted"),
    payload: OrchestrationRunOutputSubmitted,
  }),
  Schema.Struct({
    ...OrchestrationEventBase.fields,
    type: Schema.Literal("run-attempt.created"),
    payload: OrchestrationRunAttempt,
  }),
  Schema.Struct({
    ...OrchestrationEventBase.fields,
    type: Schema.Literal("run-attempt.updated"),
    payload: OrchestrationRunAttempt,
  }),
  Schema.Struct({
    ...OrchestrationEventBase.fields,
    type: Schema.Literal("node.updated"),
    payload: OrchestrationExecutionNode,
  }),
  Schema.Struct({
    ...OrchestrationEventBase.fields,
    type: Schema.Literal("subagent.updated"),
    payload: OrchestrationSubagent,
  }),
  Schema.Struct({
    ...OrchestrationEventBase.fields,
    type: Schema.Literals(["provider-session.attached", "provider-session.updated"]),
    payload: OrchestrationProviderSession,
  }),
  Schema.Struct({
    ...OrchestrationEventBase.fields,
    type: Schema.Literal("provider-session.detached"),
    payload: OrchestrationProviderSessionDetached,
  }),
  Schema.Struct({
    ...OrchestrationEventBase.fields,
    type: Schema.Literal("provider-thread.updated"),
    payload: OrchestrationProviderThread,
  }),
  Schema.Struct({
    ...OrchestrationEventBase.fields,
    type: Schema.Literal("provider-turn.updated"),
    payload: OrchestrationProviderTurn,
  }),
  Schema.Struct({
    ...OrchestrationEventBase.fields,
    type: Schema.Literal("runtime-request.updated"),
    payload: OrchestrationRuntimeRequest,
  }),
  Schema.Struct({
    ...OrchestrationEventBase.fields,
    type: Schema.Literal("message.updated"),
    payload: OrchestrationConversationMessage,
  }),
  Schema.Struct({
    ...OrchestrationEventBase.fields,
    type: Schema.Literal("turn-item.updated"),
    payload: OrchestrationTurnItem,
  }),
  Schema.Struct({
    ...OrchestrationEventBase.fields,
    type: Schema.Literal("plan.updated"),
    payload: OrchestrationPlanArtifact,
  }),
  Schema.Struct({
    ...OrchestrationEventBase.fields,
    type: Schema.Literal("checkpoint-scope.created"),
    payload: OrchestrationCheckpointScope,
  }),
  Schema.Struct({
    ...OrchestrationEventBase.fields,
    type: Schema.Literal("checkpoint.captured"),
    payload: OrchestrationCheckpoint,
  }),
  Schema.Struct({
    ...OrchestrationEventBase.fields,
    type: Schema.Literal("checkpoint.rollback-requested"),
    payload: OrchestrationCheckpointRollbackRequest,
  }),
  Schema.Struct({
    ...OrchestrationEventBase.fields,
    type: Schema.Literal("context-handoff.updated"),
    payload: OrchestrationContextHandoff,
  }),
  Schema.Struct({
    ...OrchestrationEventBase.fields,
    type: Schema.Literal("context-transfer.created"),
    payload: OrchestrationContextTransfer,
  }),
  Schema.Struct({
    ...OrchestrationEventBase.fields,
    type: Schema.Literal("context-transfer.updated"),
    payload: OrchestrationContextTransfer,
  }),
]);
export type OrchestrationDomainEvent = typeof OrchestrationDomainEvent.Type;

export const OrchestrationThreadProjection = Schema.Struct({
  thread: OrchestrationAppThread,
  runs: Schema.Array(OrchestrationRun),
  attempts: Schema.Array(OrchestrationRunAttempt),
  nodes: Schema.Array(OrchestrationExecutionNode),
  subagents: Schema.Array(OrchestrationSubagent),
  providerSessions: Schema.Array(OrchestrationProviderSession),
  providerThreads: Schema.Array(OrchestrationProviderThread),
  providerTurns: Schema.Array(OrchestrationProviderTurn),
  runtimeRequests: Schema.Array(OrchestrationRuntimeRequest),
  messages: Schema.Array(OrchestrationConversationMessage),
  plans: Schema.Array(OrchestrationPlanArtifact),
  turnItems: turnItemArray(OrchestrationTurnItem),
  checkpointScopes: Schema.Array(OrchestrationCheckpointScope),
  checkpoints: Schema.Array(OrchestrationCheckpoint),
  contextHandoffs: Schema.Array(OrchestrationContextHandoff),
  contextTransfers: Schema.Array(OrchestrationContextTransfer),
  visibleTurnItems: projectedTurnItemArray(
    OrchestrationProjectedTurnItem,
    OrchestrationProjectedTurnItem.mapFields((fields) => ({
      ...fields,
      item: ForwardCompatibleUnion(OrchestrationTurnItem.members, "type"),
    })),
  ),
  updatedAt: Schema.DateTimeUtc,
});
export type OrchestrationThreadProjection = typeof OrchestrationThreadProjection.Type;

export const OrchestrationThreadTranscript = Schema.Struct({
  threadId: ThreadId,
  title: Schema.String,
  updatedAt: Schema.DateTimeUtc,
  items: Schema.Array(OrchestrationProjectedTurnItem),
});
export type OrchestrationThreadTranscript = typeof OrchestrationThreadTranscript.Type;

export const OrchestrationShellThreadStatus = Schema.Union([
  Schema.Literal("idle"),
  OrchestrationRunStatus,
]);
export type OrchestrationShellThreadStatus = typeof OrchestrationShellThreadStatus.Type;

export const OrchestrationPendingRuntimeRequestSummary = Schema.Struct({
  id: RuntimeRequestId,
  kind: OrchestrationRuntimeRequest.fields.kind,
  createdAt: Schema.DateTimeUtc,
  /** False for async questions the run keeps working past. Absent from older servers. */
  blocking: Schema.optional(Schema.Boolean),
  /** Secret and link cards: only the user can answer them, never a coordinating agent. */
  userOnly: Schema.optional(Schema.Boolean),
});
export type OrchestrationPendingRuntimeRequestSummary =
  typeof OrchestrationPendingRuntimeRequestSummary.Type;

export const OrchestrationLatestVisibleMessageSummary = Schema.Struct({
  id: MessageId,
  role: OrchestrationConversationMessage.fields.role,
  text: Schema.String,
  updatedAt: Schema.DateTimeUtc,
});
export type OrchestrationLatestVisibleMessageSummary =
  typeof OrchestrationLatestVisibleMessageSummary.Type;

export const OrchestrationThreadShell = Schema.Struct({
  ...OrchestrationCreationFields,
  id: ThreadId,
  projectId: ProjectId,
  title: Schema.String,
  providerInstanceId: ProviderInstanceId,
  modelSelection: ModelSelection,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  branch: Schema.NullOr(GitRefName),
  worktreePath: Schema.NullOr(NonBlankString),
  linkedPullRequest: Schema.optional(Schema.NullOr(ThreadLinkedPullRequest)),
  pullRequests: Schema.optional(Schema.Array(ThreadPullRequestLink)),
  branchPullRequest: Schema.optional(Schema.NullOr(ThreadLinkedPullRequest)),
  /** Issues linked to this thread; optional so pre-linking servers still decode. */
  issues: Schema.optional(Schema.Array(ThreadIssueLink)),
  lineage: OrchestrationAppThreadLineage,
  forkedFrom: Schema.NullOr(OrchestrationAppThread.fields.forkedFrom),
  activeProviderThreadId: Schema.NullOr(ProviderThreadId),
  historyOrigin: Schema.optional(OrchestrationThreadHistoryOrigin),
  linkOrigin: Schema.optional(OrchestrationLinkOrigin),
  delegatedFrom: Schema.optional(OrchestrationDelegatedFrom),
  workflowRun: Schema.optional(OrchestrationWorkflowOrigin),
  handoff: Schema.optional(OrchestrationThreadHandoff),
  latestRunId: Schema.NullOr(RunId),
  latestRunRequestedAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtc)),
  latestRunStartedAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtc)),
  latestRunCompletedAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtc)),
  latestRunStopRequested: Schema.optional(Schema.Boolean),
  /** The latest run answers a background-work progress wake, like a Monitor line, not a terminal one. Absent from older servers. */
  latestRunBackgroundWake: Schema.optional(Schema.Boolean),
  /** The latest run is a completed scheduled task run with no reply. Absent from older servers. */
  latestRunQuiet: Schema.optional(Schema.Boolean),
  activeRunId: Schema.NullOr(RunId),
  activityRunStartedAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtc)),
  activityRunStatus: Schema.optional(
    Schema.NullOr(Schema.Literals(["preparing", "starting", "running", "waiting"])),
  ),
  blockedOnThreadWait: Schema.optional(Schema.Boolean),
  status: OrchestrationShellThreadStatus,
  lastError: Schema.optional(Schema.NullOr(Schema.String)),
  lastErrorClass: Schema.optional(Schema.NullOr(OrchestrationProviderFailureClass)),
  lastErrorCode: Schema.optional(Schema.NullOr(Schema.String)),
  usageLimitResetAt: Schema.optional(Schema.NullOr(IsoDateTime)),
  pendingRuntimeRequest: Schema.NullOr(OrchestrationPendingRuntimeRequestSummary),
  /** Guest messages waiting for the owner to send or dismiss. Absent from older servers. */
  pendingGuestMessageCount: Schema.optional(NonNegativeInt),
  latestVisibleMessage: Schema.NullOr(OrchestrationLatestVisibleMessageSummary),
  latestUserMessageAt: Schema.NullOr(Schema.DateTimeUtc),
  /** Excludes wakes and agent messages that advance latestUserMessageAt through the user role. */
  latestUserAuthoredMessageAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtc)),
  hasActionableProposedPlan: Schema.Boolean,
  pendingBackgroundTasks: Schema.optional(Schema.Array(OrchestrationPendingBackgroundTask)).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  /** Active subagents currently running on this thread, including during an active run. Absent when 0 with no pending subagent tasks, or from older servers. */
  runningSubagentCount: Schema.optional(NonNegativeInt),
  providerInstanceHistory: Schema.optional(Schema.Array(ProviderInstanceId)).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  goal: Schema.optional(Schema.NullOr(OrchestrationProviderGoal)),
  itemCount: NonNegativeInt,
  visibleItemCount: NonNegativeInt,
  createdAt: Schema.DateTimeUtc,
  updatedAt: Schema.DateTimeUtc,
  archivedAt: Schema.NullOr(Schema.DateTimeUtc),
  settledOverride: Schema.NullOr(Schema.Literals(["settled", "active"])),
  settledAt: Schema.NullOr(Schema.DateTimeUtc),
  unsettledAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtc)),
  snoozedUntil: Schema.optional(Schema.NullOr(Schema.DateTimeUtc)),
  snoozedAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtc)),
  limitRecovery: Schema.optional(Schema.NullOr(OrchestrationLimitRecovery)),
  pinnedAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtc)),
  autoSettleDisabledAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtc)),
  pinOrderKey: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  activeOrderKey: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  activeOrderAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtc)),
  /** Absent on threads written before tags existed; read as empty. */
  tags: Schema.optional(StoredThreadTags),
  group: Schema.optional(Schema.NullOr(ThreadGroup)),
  /** MCP servers and skills this thread switches on or off. Absent: tools follow settings. */
  toolOverrides: Schema.optional(ThreadToolOverrides),
  lastVisitedAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtc)),
  opens: Schema.optional(LenientThreadOpens),
  titleRegeneration: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        requestId: CommandId,
        startedAt: Schema.DateTimeUtc,
      }),
    ),
  ),
  lastTitleRegeneration: Schema.optional(Schema.NullOr(OrchestrationLastTitleRegeneration)),
  deletedAt: Schema.NullOr(Schema.DateTimeUtc),
});
export type OrchestrationThreadShell = typeof OrchestrationThreadShell.Type;

export const OrchestrationThreadShellPatch = Schema.Struct({
  createdBy: Schema.optionalKey(OrchestrationThreadShell.fields.createdBy),
  creationSource: Schema.optionalKey(OrchestrationThreadShell.fields.creationSource),
  projectId: Schema.optionalKey(OrchestrationThreadShell.fields.projectId),
  title: Schema.optionalKey(OrchestrationThreadShell.fields.title),
  providerInstanceId: Schema.optionalKey(OrchestrationThreadShell.fields.providerInstanceId),
  modelSelection: Schema.optionalKey(OrchestrationThreadShell.fields.modelSelection),
  runtimeMode: Schema.optionalKey(OrchestrationThreadShell.fields.runtimeMode),
  interactionMode: Schema.optionalKey(OrchestrationThreadShell.fields.interactionMode),
  branch: Schema.optionalKey(OrchestrationThreadShell.fields.branch),
  worktreePath: Schema.optionalKey(OrchestrationThreadShell.fields.worktreePath),
  linkedPullRequest: OrchestrationThreadShell.fields.linkedPullRequest,
  pullRequests: OrchestrationThreadShell.fields.pullRequests,
  branchPullRequest: OrchestrationThreadShell.fields.branchPullRequest,
  issues: OrchestrationThreadShell.fields.issues,
  lineage: Schema.optionalKey(OrchestrationThreadShell.fields.lineage),
  forkedFrom: Schema.optionalKey(OrchestrationThreadShell.fields.forkedFrom),
  activeProviderThreadId: Schema.optionalKey(
    OrchestrationThreadShell.fields.activeProviderThreadId,
  ),
  historyOrigin: OrchestrationThreadShell.fields.historyOrigin,
  linkOrigin: OrchestrationThreadShell.fields.linkOrigin,
  delegatedFrom: OrchestrationThreadShell.fields.delegatedFrom,
  workflowRun: OrchestrationThreadShell.fields.workflowRun,
  handoff: OrchestrationThreadShell.fields.handoff,
  latestRunId: Schema.optionalKey(OrchestrationThreadShell.fields.latestRunId),
  latestRunRequestedAt: OrchestrationThreadShell.fields.latestRunRequestedAt,
  latestRunStartedAt: OrchestrationThreadShell.fields.latestRunStartedAt,
  latestRunCompletedAt: OrchestrationThreadShell.fields.latestRunCompletedAt,
  latestRunStopRequested: OrchestrationThreadShell.fields.latestRunStopRequested,
  latestRunBackgroundWake: OrchestrationThreadShell.fields.latestRunBackgroundWake,
  latestRunQuiet: OrchestrationThreadShell.fields.latestRunQuiet,
  activeRunId: Schema.optionalKey(OrchestrationThreadShell.fields.activeRunId),
  activityRunStartedAt: OrchestrationThreadShell.fields.activityRunStartedAt,
  activityRunStatus: OrchestrationThreadShell.fields.activityRunStatus,
  blockedOnThreadWait: OrchestrationThreadShell.fields.blockedOnThreadWait,
  status: Schema.optionalKey(OrchestrationThreadShell.fields.status),
  lastError: OrchestrationThreadShell.fields.lastError,
  lastErrorClass: OrchestrationThreadShell.fields.lastErrorClass,
  lastErrorCode: OrchestrationThreadShell.fields.lastErrorCode,
  usageLimitResetAt: OrchestrationThreadShell.fields.usageLimitResetAt,
  pendingRuntimeRequest: Schema.optionalKey(OrchestrationThreadShell.fields.pendingRuntimeRequest),
  pendingGuestMessageCount: OrchestrationThreadShell.fields.pendingGuestMessageCount,
  latestVisibleMessage: Schema.optionalKey(OrchestrationThreadShell.fields.latestVisibleMessage),
  latestUserMessageAt: Schema.optionalKey(OrchestrationThreadShell.fields.latestUserMessageAt),
  latestUserAuthoredMessageAt: OrchestrationThreadShell.fields.latestUserAuthoredMessageAt,
  hasActionableProposedPlan: Schema.optionalKey(
    OrchestrationThreadShell.fields.hasActionableProposedPlan,
  ),
  pendingBackgroundTasks: Schema.optionalKey(Schema.Array(OrchestrationPendingBackgroundTask)),
  runningSubagentCount: OrchestrationThreadShell.fields.runningSubagentCount,
  providerInstanceHistory: Schema.optionalKey(Schema.Array(ProviderInstanceId)),
  goal: OrchestrationThreadShell.fields.goal,
  itemCount: Schema.optionalKey(OrchestrationThreadShell.fields.itemCount),
  visibleItemCount: Schema.optionalKey(OrchestrationThreadShell.fields.visibleItemCount),
  createdAt: Schema.optionalKey(OrchestrationThreadShell.fields.createdAt),
  updatedAt: Schema.optionalKey(OrchestrationThreadShell.fields.updatedAt),
  archivedAt: Schema.optionalKey(OrchestrationThreadShell.fields.archivedAt),
  settledOverride: Schema.optionalKey(OrchestrationThreadShell.fields.settledOverride),
  settledAt: Schema.optionalKey(OrchestrationThreadShell.fields.settledAt),
  unsettledAt: OrchestrationThreadShell.fields.unsettledAt,
  snoozedUntil: OrchestrationThreadShell.fields.snoozedUntil,
  snoozedAt: OrchestrationThreadShell.fields.snoozedAt,
  limitRecovery: OrchestrationThreadShell.fields.limitRecovery,
  pinnedAt: OrchestrationThreadShell.fields.pinnedAt,
  autoSettleDisabledAt: OrchestrationThreadShell.fields.autoSettleDisabledAt,
  pinOrderKey: OrchestrationThreadShell.fields.pinOrderKey,
  activeOrderKey: OrchestrationThreadShell.fields.activeOrderKey,
  activeOrderAt: OrchestrationThreadShell.fields.activeOrderAt,
  tags: OrchestrationThreadShell.fields.tags,
  group: OrchestrationThreadShell.fields.group,
  toolOverrides: OrchestrationThreadShell.fields.toolOverrides,
  lastVisitedAt: OrchestrationThreadShell.fields.lastVisitedAt,
  opens: OrchestrationThreadShell.fields.opens,
  titleRegeneration: OrchestrationThreadShell.fields.titleRegeneration,
  lastTitleRegeneration: OrchestrationThreadShell.fields.lastTitleRegeneration,
  deletedAt: Schema.optionalKey(OrchestrationThreadShell.fields.deletedAt),
} satisfies Record<Exclude<keyof typeof OrchestrationThreadShell.fields, "id">, unknown>);
export type OrchestrationThreadShellPatch = typeof OrchestrationThreadShellPatch.Type;

const LIVE_SHELL_STATUSES: ReadonlySet<OrchestrationShellThreadStatus> = new Set([
  "queued",
  "preparing",
  "starting",
  "running",
  "waiting",
]);

/**
 * A subagent child that can still need the user or hold its parent. Shells that omit idle children
 * keep these, so every reader of live child rows (pending requests, working parents, background
 * work) still finds them.
 */
export function isLiveSubagentShell(
  thread: Pick<
    OrchestrationThreadShell,
    "activityRunStatus" | "status" | "pendingRuntimeRequest" | "pendingBackgroundTasks"
  >,
): boolean {
  return (
    (thread.activityRunStatus ?? null) !== null ||
    LIVE_SHELL_STATUSES.has(thread.status) ||
    thread.pendingRuntimeRequest !== null ||
    (thread.pendingBackgroundTasks?.length ?? 0) > 0
  );
}

/**
 * A settled top-level thread settled before `beforeMs`. Shells that omit older settled threads
 * count every such thread, so the server and clients share this one rule. A task delegated from a
 * linked environment never is: only the client knows whether it lists it under its parent.
 */
export function isOlderSettledThreadShell(
  thread: Pick<
    OrchestrationThreadShell,
    "lineage" | "delegatedFrom" | "settledOverride" | "settledAt"
  >,
  beforeMs: number,
): boolean {
  return (
    isListedThreadLineage(thread.lineage) &&
    thread.delegatedFrom == null &&
    thread.settledOverride === "settled" &&
    thread.settledAt !== null &&
    DateTime.toEpochMillis(thread.settledAt) < beforeMs
  );
}

export const OrchestrationOlderSettledCount = Schema.Struct({
  projectId: ProjectId,
  count: NonNegativeInt,
});
export type OrchestrationOlderSettledCount = typeof OrchestrationOlderSettledCount.Type;

/**
 * Snapshots that leave out older settled threads (`omitOlderSettled`) name the cut and count, per
 * project, every thread `isOlderSettledThreadShell` matches, sent or not. `asOfSequence` is the
 * snapshot's own sequence: the counts are exact until a later change.
 */
export const OrchestrationOlderSettledThreads = Schema.Struct({
  before: IsoDateTime,
  asOfSequence: NonNegativeInt,
  counts: Schema.Array(OrchestrationOlderSettledCount),
});
export type OrchestrationOlderSettledThreads = typeof OrchestrationOlderSettledThreads.Type;

export const OrchestrationThreadShellSnapshot = Schema.Struct({
  schemaVersion: PositiveInt,
  snapshotSequence: NonNegativeInt,
  threads: Schema.Array(OrchestrationThreadShell),
  archivedThreads: Schema.Array(OrchestrationThreadShell),
});
export type OrchestrationThreadShellSnapshot = typeof OrchestrationThreadShellSnapshot.Type;

export const OrchestrationShellSnapshot = Schema.Struct({
  ...OrchestrationThreadShellSnapshot.fields,
  projects: Schema.Array(OrchestrationProjectShell),
  olderSettled: Schema.optionalKey(OrchestrationOlderSettledThreads),
});
export type OrchestrationShellSnapshot = typeof OrchestrationShellSnapshot.Type;

/**
 * Server-side only: set it on a response for a client that opted in, and the
 * `withRecordIdTable` / `withCompactShellWire` codecs emit the compact wire form.
 */
const IdTableMarker = Schema.optionalKey(Schema.Literal(true));
const CompactShellMarker = Schema.optionalKey(Schema.Literal(true));

/** The HTTP shell snapshot. `projectIdentities` names its repository identities; see `knownProjectIdentities`. */
export const OrchestrationShellHttpSnapshot = withCompactShellWire(
  Schema.Struct({
    ...OrchestrationShellSnapshot.fields,
    projectIdentities: Schema.optionalKey(Schema.String),
    compactShell: CompactShellMarker,
    idTable: IdTableMarker,
  }),
  () => ({
    kind: "snapshot",
    key: null,
    emptyArrays: ["projects", "threads", "archivedThreads"],
  }),
);
export type OrchestrationShellHttpSnapshot = typeof OrchestrationShellHttpSnapshot.Type;

/**
 * The HTTP shell route's answer to `resumeFrom` when the socket can replay from that cursor:
 * the client keeps its rows and subscribes from the cursor.
 */
export const OrchestrationShellResumable = Schema.Struct({
  resumable: Schema.Literal(true),
});
export type OrchestrationShellResumable = typeof OrchestrationShellResumable.Type;

export const OrchestrationShellStreamItemBase = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("synchronized"),
    /** Verified replay high-water sequence caught up through before live events. */
    throughSequence: Schema.optionalKey(NonNegativeInt),
  }),
  /**
   * The only item of a resume the server cannot replay when the client asked for
   * `httpSnapshotFallback`: load the HTTP snapshot and subscribe again from its cursor.
   */
  Schema.Struct({
    kind: Schema.Literal("snapshot-required"),
  }),
  Schema.Struct({
    kind: Schema.Literal("cursor"),
    sequence: NonNegativeInt,
  }),
  Schema.Struct({
    kind: Schema.Literal("snapshot"),
    snapshot: OrchestrationShellSnapshot,
    resolvedRepositoryIdentityRoots: Schema.optionalKey(Schema.Array(Schema.String)),
    compactShell: CompactShellMarker,
    idTable: IdTableMarker,
  }),
  Schema.Struct({
    kind: Schema.Literal("project.updated"),
    sequence: NonNegativeInt,
    project: OrchestrationProjectShell,
    compactShell: CompactShellMarker,
  }),
  Schema.Struct({
    kind: Schema.Literal("project.removed"),
    sequence: NonNegativeInt,
    projectId: ProjectId,
  }),
  Schema.Struct({
    kind: Schema.Literal("thread.updated"),
    sequence: NonNegativeInt,
    location: Schema.Literals(["active", "archive"]),
    thread: OrchestrationThreadShell,
    compactShell: CompactShellMarker,
  }),
  Schema.Struct({
    kind: Schema.Literal("thread.patched"),
    sequence: NonNegativeInt,
    location: Schema.Literals(["active", "archive"]),
    threadId: ThreadId,
    patch: OrchestrationThreadShellPatch,
  }),
  Schema.Struct({
    kind: Schema.Literal("thread.removed"),
    sequence: NonNegativeInt,
    location: Schema.Literals(["active", "archive"]),
    threadId: ThreadId,
  }),
]);

export const withCompactShellStreamItemWire = <S extends Schema.Top>(schema: S) =>
  withCompactShellWire(schema, (item) => {
    switch (item.kind) {
      case "snapshot":
        return {
          kind: "snapshot",
          key: "snapshot",
          emptyArrays: ["projects", "threads", "archivedThreads"],
        };
      case "thread.updated":
        return { kind: "thread", key: "thread" };
      case "project.updated":
        return { kind: "project", key: "project" };
      default:
        return undefined;
    }
  });

export const OrchestrationShellStreamItem = withCompactShellStreamItemWire(
  OrchestrationShellStreamItemBase,
);
export type OrchestrationShellStreamItem = typeof OrchestrationShellStreamItem.Type;

export const OrchestrationStoredEvent = Schema.Struct({
  sequence: NonNegativeInt,
  commandId: Schema.NullOr(CommandId),
  event: OrchestrationDomainEvent,
});
export type OrchestrationStoredEvent = typeof OrchestrationStoredEvent.Type;

export const OrchestrationAppThreadJson = OrchestrationAppThread.mapFields((fields) => ({
  ...fields,
  createdAt: Schema.DateTimeUtcFromString,
  updatedAt: Schema.DateTimeUtcFromString,
  archivedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  settledAt: Schema.NullOr(Schema.DateTimeUtcFromString).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  unsettledAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtcFromString)),
  snoozedUntil: Schema.optional(Schema.NullOr(Schema.DateTimeUtcFromString)),
  snoozedAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtcFromString)),
  lastSnoozeWakeAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtcFromString)),
  pinnedAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtcFromString)),
  autoSettleDisabledAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtcFromString)),
  activeOrderAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtcFromString)),
  lastVisitedAt: Schema.NullOr(Schema.DateTimeUtcFromString).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  titleRegeneration: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        requestId: CommandId,
        startedAt: Schema.DateTimeUtcFromString,
      }),
    ),
  ),
  lastTitleRegeneration: Schema.optional(
    Schema.NullOr(
      OrchestrationLastTitleRegeneration.mapFields((fields) => ({
        ...fields,
        completedAt: Schema.DateTimeUtcFromString,
      })),
    ),
  ),
  deletedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
}));
export type OrchestrationAppThreadJson = typeof OrchestrationAppThreadJson.Type;

export const OrchestrationThreadVisitJson = Schema.Struct({
  lastVisitedAt: OrchestrationAppThreadJson.fields.lastVisitedAt,
  opens: OrchestrationAppThreadJson.fields.opens,
});

export const OrchestrationRunJson = OrchestrationRun.mapFields((fields) => ({
  ...fields,
  requestedAt: Schema.DateTimeUtcFromString,
  startedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  completedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  workStartedAt: Schema.optional(Schema.DateTimeUtcFromString),
}));
export type OrchestrationRunJson = typeof OrchestrationRunJson.Type;

export const OrchestrationRunAttemptJson = OrchestrationRunAttempt.mapFields((fields) => ({
  ...fields,
  startedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  completedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
}));
export type OrchestrationRunAttemptJson = typeof OrchestrationRunAttemptJson.Type;

export const OrchestrationExecutionNodeJson = OrchestrationExecutionNode.mapFields((fields) => ({
  ...fields,
  startedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  completedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
}));
export type OrchestrationExecutionNodeJson = typeof OrchestrationExecutionNodeJson.Type;

export const OrchestrationSubagentJson = OrchestrationSubagent.mapFields((fields) => ({
  ...fields,
  startedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  completedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  updatedAt: Schema.DateTimeUtcFromString,
}));
export type OrchestrationSubagentJson = typeof OrchestrationSubagentJson.Type;

export const OrchestrationCheckpointScopeJson = OrchestrationCheckpointScope.mapFields(
  (fields) => ({
    ...fields,
    createdAt: Schema.DateTimeUtcFromString,
  }),
);
export type OrchestrationCheckpointScopeJson = typeof OrchestrationCheckpointScopeJson.Type;

export const OrchestrationProviderSessionJson = OrchestrationProviderSession.mapFields(
  (fields) => ({
    ...fields,
    createdAt: Schema.DateTimeUtcFromString,
    updatedAt: Schema.DateTimeUtcFromString,
  }),
);
export type OrchestrationProviderSessionJson = typeof OrchestrationProviderSessionJson.Type;

export const OrchestrationProviderSessionDetachedJson =
  OrchestrationProviderSessionDetached.mapFields((fields) => ({
    ...fields,
    detachedAt: Schema.DateTimeUtcFromString,
  }));
export type OrchestrationProviderSessionDetachedJson =
  typeof OrchestrationProviderSessionDetachedJson.Type;

export const OrchestrationProviderThreadJson = OrchestrationProviderThread.mapFields((fields) => ({
  ...fields,
  createdAt: Schema.DateTimeUtcFromString,
  updatedAt: Schema.DateTimeUtcFromString,
}));
export type OrchestrationProviderThreadJson = typeof OrchestrationProviderThreadJson.Type;

export const OrchestrationContextHandoffJson = OrchestrationContextHandoff.mapFields((fields) => ({
  ...fields,
  createdAt: Schema.DateTimeUtcFromString,
  updatedAt: Schema.DateTimeUtcFromString,
}));
export type OrchestrationContextHandoffJson = typeof OrchestrationContextHandoffJson.Type;

export const OrchestrationContextTransferJson = OrchestrationContextTransfer.mapFields(
  (fields) => ({
    ...fields,
    createdAt: Schema.DateTimeUtcFromString,
    updatedAt: Schema.DateTimeUtcFromString,
    consumedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  }),
);
export type OrchestrationContextTransferJson = typeof OrchestrationContextTransferJson.Type;

export const OrchestrationProviderTurnJson = OrchestrationProviderTurn.mapFields((fields) => ({
  ...fields,
  startedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  completedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
}));
export type OrchestrationProviderTurnJson = typeof OrchestrationProviderTurnJson.Type;

export const OrchestrationRuntimeRequestJson = OrchestrationRuntimeRequest.mapFields((fields) => ({
  ...fields,
  createdAt: Schema.DateTimeUtcFromString,
  resolvedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
}));
export type OrchestrationRuntimeRequestJson = typeof OrchestrationRuntimeRequestJson.Type;

export const OrchestrationConversationMessageJson = OrchestrationConversationMessage.mapFields(
  (fields) => ({
    ...fields,
    createdAt: Schema.DateTimeUtcFromString,
    updatedAt: Schema.DateTimeUtcFromString,
  }),
);
export type OrchestrationConversationMessageJson = typeof OrchestrationConversationMessageJson.Type;

export const OrchestrationCheckpointJson = OrchestrationCheckpoint.mapFields((fields) => ({
  ...fields,
  capturedAt: Schema.DateTimeUtcFromString,
}));
export type OrchestrationCheckpointJson = typeof OrchestrationCheckpointJson.Type;

export const OrchestrationCheckpointRollbackRequestJson =
  OrchestrationCheckpointRollbackRequest.mapFields((fields) => ({
    ...fields,
    requestedAt: Schema.DateTimeUtcFromString,
  }));

export const OrchestrationTurnItemJson = turnItemSchema(Schema.DateTimeUtcFromString);
export type OrchestrationTurnItemJson = typeof OrchestrationTurnItemJson.Type;

export const OrchestrationProjectedTurnItemJson = OrchestrationProjectedTurnItem.mapFields(
  (fields) => ({
    ...fields,
    item: OrchestrationTurnItemJson,
  }),
);
export type OrchestrationProjectedTurnItemJson = typeof OrchestrationProjectedTurnItemJson.Type;

export const OrchestrationThreadProjectionJson = OrchestrationThreadProjection.mapFields(
  (fields) => ({
    ...fields,
    thread: OrchestrationAppThreadJson,
    runs: Schema.Array(OrchestrationRunJson),
    attempts: Schema.Array(OrchestrationRunAttemptJson),
    nodes: Schema.Array(OrchestrationExecutionNodeJson),
    subagents: Schema.Array(OrchestrationSubagentJson),
    providerSessions: Schema.Array(OrchestrationProviderSessionJson),
    providerThreads: Schema.Array(OrchestrationProviderThreadJson),
    providerTurns: Schema.Array(OrchestrationProviderTurnJson),
    runtimeRequests: Schema.Array(OrchestrationRuntimeRequestJson),
    messages: Schema.Array(OrchestrationConversationMessageJson),
    plans: Schema.Array(OrchestrationPlanArtifact),
    turnItems: turnItemArray(OrchestrationTurnItemJson),
    checkpointScopes: Schema.Array(OrchestrationCheckpointScopeJson),
    checkpoints: Schema.Array(OrchestrationCheckpointJson),
    contextHandoffs: Schema.Array(OrchestrationContextHandoffJson),
    contextTransfers: Schema.Array(OrchestrationContextTransferJson),
    visibleTurnItems: projectedTurnItemArray(
      OrchestrationProjectedTurnItemJson,
      OrchestrationProjectedTurnItemJson.mapFields((fields) => ({
        ...fields,
        item: ForwardCompatibleUnion(OrchestrationTurnItemJson.members, "type"),
      })),
    ),
    updatedAt: Schema.DateTimeUtcFromString,
  }),
);
export type OrchestrationThreadProjectionJson = typeof OrchestrationThreadProjectionJson.Type;

export const OrchestrationPendingRuntimeRequestSummaryJson =
  OrchestrationPendingRuntimeRequestSummary.mapFields((fields) => ({
    ...fields,
    createdAt: Schema.DateTimeUtcFromString,
  }));
export type OrchestrationPendingRuntimeRequestSummaryJson =
  typeof OrchestrationPendingRuntimeRequestSummaryJson.Type;

export const OrchestrationLatestVisibleMessageSummaryJson =
  OrchestrationLatestVisibleMessageSummary.mapFields((fields) => ({
    ...fields,
    updatedAt: Schema.DateTimeUtcFromString,
  }));
export type OrchestrationLatestVisibleMessageSummaryJson =
  typeof OrchestrationLatestVisibleMessageSummaryJson.Type;

export const OrchestrationThreadShellJson = OrchestrationThreadShell.mapFields((fields) => ({
  ...fields,
  latestRunRequestedAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtcFromString)),
  latestRunStartedAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtcFromString)),
  latestRunCompletedAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtcFromString)),
  activityRunStartedAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtcFromString)),
  pendingRuntimeRequest: Schema.NullOr(OrchestrationPendingRuntimeRequestSummaryJson),
  latestVisibleMessage: Schema.NullOr(OrchestrationLatestVisibleMessageSummaryJson),
  latestUserMessageAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  latestUserAuthoredMessageAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtcFromString)),
  createdAt: Schema.DateTimeUtcFromString,
  updatedAt: Schema.DateTimeUtcFromString,
  archivedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  settledAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  unsettledAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtcFromString)),
  snoozedUntil: Schema.optional(Schema.NullOr(Schema.DateTimeUtcFromString)),
  snoozedAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtcFromString)),
  pinnedAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtcFromString)),
  autoSettleDisabledAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtcFromString)),
  activeOrderAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtcFromString)),
  lastVisitedAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtcFromString)),
  titleRegeneration: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        requestId: CommandId,
        startedAt: Schema.DateTimeUtcFromString,
      }),
    ),
  ),
  lastTitleRegeneration: Schema.optional(
    Schema.NullOr(
      OrchestrationLastTitleRegeneration.mapFields((fields) => ({
        ...fields,
        completedAt: Schema.DateTimeUtcFromString,
      })),
    ),
  ),
  deletedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
}));
export type OrchestrationThreadShellJson = typeof OrchestrationThreadShellJson.Type;

export const OrchestrationShellSnapshotJson = OrchestrationShellSnapshot.mapFields((fields) => ({
  ...fields,
  threads: Schema.Array(OrchestrationThreadShellJson),
  archivedThreads: Schema.Array(OrchestrationThreadShellJson),
}));
export type OrchestrationShellSnapshotJson = typeof OrchestrationShellSnapshotJson.Type;

const OrchestrationJsonEventBaseFields = {
  ...OrchestrationEventBase.fields,
  occurredAt: Schema.DateTimeUtcFromString,
} as const;

export const OrchestrationDomainEventJson = Schema.Union([
  Schema.Struct({
    ...OrchestrationJsonEventBaseFields,
    type: Schema.Literal("thread.created"),
    payload: OrchestrationAppThreadJson,
  }),
  Schema.Struct({
    ...OrchestrationJsonEventBaseFields,
    type: Schema.Literals([
      "thread.archived",
      "thread.unarchived",
      "thread.deleted",
      "thread.settled",
      "thread.unsettled",
      "thread.snoozed",
      "thread.unsnoozed",
      "thread.pinned",
      "thread.auto-settle-set",
      "thread.unpinned",
      "thread.pin-reordered",
      "thread.active-reordered",
      "thread.tags-updated",
      "thread.tool-overrides-updated",
      "thread.visited",
      "thread.marked-unread",
      "thread.pull-request-synced",
      "thread.issue-synced",
      "thread.metadata-updated",
      "thread.runtime-mode-updated",
      "thread.interaction-mode-updated",
      "thread.model-selection-updated",
      "thread.provider-switched",
      "thread.guest-share-updated",
    ]),
    payload: OrchestrationAppThreadJson,
  }),
  Schema.Struct({
    ...OrchestrationJsonEventBaseFields,
    type: Schema.Literal("thread.pull-request-link-updated"),
    payload: ThreadPullRequestLink,
  }),
  Schema.Struct({
    ...OrchestrationJsonEventBaseFields,
    type: Schema.Literal("thread.visit-recorded"),
    payload: OrchestrationThreadVisitJson,
  }),
  Schema.Struct({
    ...OrchestrationJsonEventBaseFields,
    type: Schema.Literal("run.created"),
    payload: OrchestrationRunJson,
  }),
  Schema.Struct({
    ...OrchestrationJsonEventBaseFields,
    type: Schema.Literal("run.updated"),
    payload: OrchestrationRunJson,
  }),
  Schema.Struct({
    ...OrchestrationJsonEventBaseFields,
    type: Schema.Literal("run.background-work-cancelled"),
    payload: OrchestrationRunBackgroundWorkCancelled,
  }),
  Schema.Struct({
    ...OrchestrationJsonEventBaseFields,
    type: Schema.Literal("run.output-submitted"),
    payload: OrchestrationRunOutputSubmitted,
  }),
  Schema.Struct({
    ...OrchestrationJsonEventBaseFields,
    type: Schema.Literal("run-attempt.created"),
    payload: OrchestrationRunAttemptJson,
  }),
  Schema.Struct({
    ...OrchestrationJsonEventBaseFields,
    type: Schema.Literal("run-attempt.updated"),
    payload: OrchestrationRunAttemptJson,
  }),
  Schema.Struct({
    ...OrchestrationJsonEventBaseFields,
    type: Schema.Literal("node.updated"),
    payload: OrchestrationExecutionNodeJson,
  }),
  Schema.Struct({
    ...OrchestrationJsonEventBaseFields,
    type: Schema.Literal("subagent.updated"),
    payload: OrchestrationSubagentJson,
  }),
  Schema.Struct({
    ...OrchestrationJsonEventBaseFields,
    type: Schema.Literals(["provider-session.attached", "provider-session.updated"]),
    payload: OrchestrationProviderSessionJson,
  }),
  Schema.Struct({
    ...OrchestrationJsonEventBaseFields,
    type: Schema.Literal("provider-session.detached"),
    payload: OrchestrationProviderSessionDetachedJson,
  }),
  Schema.Struct({
    ...OrchestrationJsonEventBaseFields,
    type: Schema.Literal("provider-thread.updated"),
    payload: OrchestrationProviderThreadJson,
  }),
  Schema.Struct({
    ...OrchestrationJsonEventBaseFields,
    type: Schema.Literal("provider-turn.updated"),
    payload: OrchestrationProviderTurnJson,
  }),
  Schema.Struct({
    ...OrchestrationJsonEventBaseFields,
    type: Schema.Literal("runtime-request.updated"),
    payload: OrchestrationRuntimeRequestJson,
  }),
  Schema.Struct({
    ...OrchestrationJsonEventBaseFields,
    type: Schema.Literal("message.updated"),
    payload: OrchestrationConversationMessageJson,
  }),
  Schema.Struct({
    ...OrchestrationJsonEventBaseFields,
    type: Schema.Literal("turn-item.updated"),
    payload: OrchestrationTurnItemJson,
  }),
  Schema.Struct({
    ...OrchestrationJsonEventBaseFields,
    type: Schema.Literal("plan.updated"),
    payload: OrchestrationPlanArtifact,
  }),
  Schema.Struct({
    ...OrchestrationJsonEventBaseFields,
    type: Schema.Literal("checkpoint-scope.created"),
    payload: OrchestrationCheckpointScopeJson,
  }),
  Schema.Struct({
    ...OrchestrationJsonEventBaseFields,
    type: Schema.Literal("checkpoint.captured"),
    payload: OrchestrationCheckpointJson,
  }),
  Schema.Struct({
    ...OrchestrationJsonEventBaseFields,
    type: Schema.Literal("checkpoint.rollback-requested"),
    payload: OrchestrationCheckpointRollbackRequestJson,
  }),
  Schema.Struct({
    ...OrchestrationJsonEventBaseFields,
    type: Schema.Literal("context-handoff.updated"),
    payload: OrchestrationContextHandoffJson,
  }),
  Schema.Struct({
    ...OrchestrationJsonEventBaseFields,
    type: Schema.Literal("context-transfer.created"),
    payload: OrchestrationContextTransferJson,
  }),
  Schema.Struct({
    ...OrchestrationJsonEventBaseFields,
    type: Schema.Literal("context-transfer.updated"),
    payload: OrchestrationContextTransferJson,
  }),
]);
export type OrchestrationDomainEventJson = typeof OrchestrationDomainEventJson.Type;

export const OrchestrationCommand = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("thread.stop"),
    commandId: CommandId,
    threadId: ThreadId,
    reason: Schema.optional(Schema.String),
    /**
     * False when the caller stops the thread's delegated tasks itself, as the server's tree walks
     * do under their caller's dispatch limit. Otherwise Stop also stops every task under the thread.
     */
    stopDelegatedTasks: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({
    type: Schema.Literal("thread.create"),
    ...OrchestrationCreationFields,
    commandId: CommandId,
    threadId: ThreadId,
    projectId: ProjectId,
    title: TrimmedNonEmptyString,
    titleRenamed: Schema.optional(Schema.Boolean),
    modelSelection: ModelSelection,
    runtimeMode: RuntimeMode,
    interactionMode: ProviderInteractionMode,
    branch: Schema.NullOr(GitRefName),
    worktreePath: Schema.NullOr(TrimmedNonEmptyString),
    toolOverrides: Schema.optional(ThreadToolOverrides),
    /** The group the new thread starts in. Ignored while Thread groups is off. */
    group: Schema.optional(ThreadGroup),
    /** Only the server sets this; a client's thread.create never carries one. */
    linkOrigin: Schema.optional(OrchestrationLinkOrigin),
    /** Only the server sets this, with `linkOrigin`, for a linked environment's delegated task. */
    delegatedFrom: Schema.optional(OrchestrationDelegatedFrom),
    /** Only the server sets this, for a thread that is a workflow run's agent step. */
    workflowRun: Schema.optional(OrchestrationWorkflowOrigin),
    importedNativeThread: Schema.optional(
      Schema.Struct({
        ref: Schema.Struct({
          driver: ProviderDriverKind,
          nativeId: TrimmedNonEmptyString,
          strength: Schema.Literal("strong"),
        }),
        metadata: Schema.optional(OrchestrationProviderThreadNativeMetadata),
      }),
    ),
    /**
     * Only the server sets this. The thread and its first run commit together, so no client sees
     * the thread idle before its run exists. The run waits for `workspaceStrategy` when given one.
     */
    initialMessage: Schema.optional(
      Schema.Struct({
        messageId: MessageId,
        text: Schema.String,
        attachments: Schema.Array(ChatAttachment),
        context: Schema.optional(OrchestrationMessageContext),
        titleSeed: Schema.optional(TrimmedNonEmptyString),
        scheduledTaskId: Schema.optional(ScheduledTaskId),
        senderThreadId: Schema.optional(ThreadId),
        outputSchema: Schema.optional(Schema.Record(Schema.String, Schema.Json)),
        workspaceStrategy: Schema.optional(OrchestrationThreadLaunchWorkspaceStrategy),
      }),
    ),
  }),
  Schema.Struct({
    type: Schema.Literal("thread.archive"),
    commandId: CommandId,
    threadId: ThreadId,
  }),
  Schema.Struct({
    type: Schema.Literal("thread.guest-share.close"),
    commandId: CommandId,
    threadId: ThreadId,
  }),
  Schema.Struct({
    type: Schema.Literal("thread.guest-message.dismiss"),
    commandId: CommandId,
    threadId: ThreadId,
    guestMessageId: GuestMessageId,
  }),
  Schema.Struct({
    type: Schema.Literal("thread.unarchive"),
    commandId: CommandId,
    threadId: ThreadId,
  }),
  Schema.Struct({
    type: Schema.Literal("thread.delete"),
    commandId: CommandId,
    threadId: ThreadId,
    /** Delete only a thread with no runs and no messages; otherwise succeed without a change. */
    onlyIfUnused: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({
    type: Schema.Literal("thread.settle"),
    commandId: CommandId,
    threadId: ThreadId,
    expectedLatestRunId: Schema.optional(RunId),
    settledAt: Schema.optional(Schema.DateTimeUtc),
  }),
  /** Rejects changes since snapshotAt or any explicit settled override to preserve user actions. */
  Schema.Struct({
    type: Schema.Literal("thread.auto-settle"),
    commandId: CommandId,
    threadId: ThreadId,
    snapshotAt: Schema.DateTimeUtc,
    settledAt: Schema.optional(Schema.DateTimeUtc),
  }),
  Schema.Struct({
    type: Schema.Literal("thread.unsettle"),
    commandId: CommandId,
    threadId: ThreadId,
    reason: Schema.Literal("user"),
    // Undo of a settle restores the Active anchor it cleared instead of moving the thread to the top.
    restoreUnsettledAt: Schema.optional(Schema.NullOr(IsoDateTime)),
  }),
  Schema.Struct({
    type: Schema.Literal("thread.snooze"),
    commandId: CommandId,
    threadId: ThreadId,
    snoozedUntil: IsoDateTime,
  }),
  Schema.Struct({
    type: Schema.Literal("thread.unsnooze"),
    commandId: CommandId,
    threadId: ThreadId,
    reason: Schema.Literal("user"),
  }),
  Schema.Struct({
    type: Schema.Literal("thread.auto-settle.set"),
    commandId: CommandId,
    threadId: ThreadId,
    enabled: Schema.Boolean,
  }),
  Schema.Struct({
    type: Schema.Literal("thread.pin"),
    commandId: CommandId,
    threadId: ThreadId,
    orderKey: Schema.optional(TrimmedNonEmptyString),
  }),
  Schema.Struct({
    type: Schema.Literal("thread.unpin"),
    commandId: CommandId,
    threadId: ThreadId,
  }),
  Schema.Struct({
    type: Schema.Literal("thread.tag.set"),
    commandId: CommandId,
    threadId: ThreadId,
    tag: ThreadTag,
    tagged: Schema.Boolean,
  }),
  Schema.Struct({
    /** Joins a group (object) or leaves it (null). Rejected when the thread is not in `expectedGroup`. */
    type: Schema.Literal("thread.group.set"),
    commandId: CommandId,
    threadId: ThreadId,
    group: Schema.NullOr(ThreadGroup),
    expectedGroup: Schema.optional(Schema.NullOr(ThreadGroup)),
  }),
  Schema.Struct({
    /** Replaces the thread's tool switches; the next turn starts a session with them. */
    type: Schema.Literal("thread.tool-overrides.set"),
    commandId: CommandId,
    threadId: ThreadId,
    toolOverrides: ThreadToolOverrides,
  }),
  Schema.Struct({
    type: Schema.Literal("thread.pin.reorder"),
    commandId: CommandId,
    threadId: ThreadId,
    orderKey: TrimmedNonEmptyString,
  }),
  Schema.Struct({
    type: Schema.Literal("thread.active.reorder"),
    commandId: CommandId,
    threadId: ThreadId,
    orderKey: TrimmedNonEmptyString,
  }),
  Schema.Struct({
    type: Schema.Literal("thread.visit"),
    commandId: CommandId,
    threadId: ThreadId,
    visitedAt: IsoDateTime,
    // The user opened the thread, as opposed to new activity on an open one.
    // Older servers ignore both fields and only move the read watermark.
    opened: Schema.optional(Schema.Boolean),
    searchQuery: Schema.optional(Schema.String.check(Schema.isMaxLength(200))),
  }),
  Schema.Struct({
    type: Schema.Literal("thread.mark-unread"),
    commandId: CommandId,
    threadId: ThreadId,
  }),
  Schema.Struct({
    type: Schema.Literal("thread.metadata.update"),
    commandId: CommandId,
    threadId: ThreadId,
    title: Schema.optional(TrimmedNonEmptyString),
    regenerateTitle: Schema.optional(Schema.Boolean),
    branch: Schema.optional(Schema.NullOr(GitRefName)),
    worktreePath: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
    expectedWorktreePath: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
    expectedBranch: Schema.optional(Schema.NullOr(GitRefName)),
    /** A message queued in the same commit, so a workspace change cannot settle the thread first. */
    continuation: Schema.optional(Schema.Struct({ messageId: MessageId, text: Schema.String })),
    /** Reject unless no message or run has landed on this thread. */
    expectedEmpty: Schema.optional(Schema.Boolean),
    limitRecovery: Schema.optional(Schema.NullOr(OrchestrationLimitRecoveryUpdate)),
    /** Link (object) or unlink (null) a pull request; absent leaves it unchanged. */
    linkedPullRequest: Schema.optional(Schema.NullOr(ThreadLinkedPullRequest)),
  }),
  Schema.Struct({
    type: Schema.Literal("thread.pull-request.link"),
    commandId: CommandId,
    threadId: ThreadId,
    ...ThreadPullRequestKey.fields,
    url: TrimmedNonEmptyString,
    source: ThreadPullRequestLinkSource,
    repositoryWebUrl: Schema.optional(TrimmedNonEmptyString),
  }),
  Schema.Struct({
    type: Schema.Literal("thread.pull-request.unlink"),
    commandId: CommandId,
    threadId: ThreadId,
    ...ThreadPullRequestKey.fields,
  }),
  Schema.Struct({
    type: Schema.Literal("thread.pull-request-link.sync"),
    commandId: CommandId,
    threadId: ThreadId,
    ...ThreadPullRequestKey.fields,
    /** The host's own address for the pull request, when it differs from the link's. */
    url: Schema.optional(TrimmedNonEmptyString),
    snapshot: ThreadPullRequestSnapshot,
    stack: Schema.NullOr(ThreadPullRequestStack),
  }),
  Schema.Struct({
    type: Schema.Literal("thread.issue.link"),
    commandId: CommandId,
    threadId: ThreadId,
    ...ThreadIssueKey.fields,
    projectId: ProjectId,
    url: TrimmedNonEmptyString,
    displayKey: TrimmedNonEmptyString,
    title: TrimmedNonEmptyString,
    source: ThreadIssueLinkSource,
  }),
  Schema.Struct({
    type: Schema.Literal("thread.issue.unlink"),
    commandId: CommandId,
    threadId: ThreadId,
    ...ThreadIssueKey.fields,
  }),
  Schema.Struct({
    type: Schema.Literal("thread.pull-request.watch"),
    commandId: CommandId,
    threadId: ThreadId,
    ...ThreadPullRequestKey.fields,
    watching: Schema.Boolean,
    /** With `watching`, sets how long the watch holds its thread; absent keeps the current one. */
    until: Schema.optional(PullRequestWatchUntil),
    /** Whether CI was pending with no failure yet when the watch started, so any failure is news. */
    checksPending: Schema.optional(Schema.Boolean),
    /**
     * With `watching`, the start time of the link's last ended watch (null: none) when the caller
     * looked. A stopped link whose last ended watch differs was stopped since, and stays stopped.
     */
    expectedEndedWatch: Schema.optional(Schema.NullOr(IsoDateTime)),
    link: Schema.optional(
      Schema.Struct({
        url: TrimmedNonEmptyString,
        source: ThreadPullRequestLinkSource,
        repositoryWebUrl: Schema.optional(TrimmedNonEmptyString),
      }),
    ),
  }),
  Schema.Struct({
    type: Schema.Literal("thread.pull-request.sync"),
    commandId: CommandId,
    threadId: ThreadId,
    projectId: ProjectId,
    snapshotSequence: NonNegativeInt,
    expected: Schema.Struct({
      workspaceRoot: TrimmedNonEmptyString,
      branch: Schema.NullOr(GitRefName),
      worktreePath: Schema.NullOr(TrimmedNonEmptyString),
      linkedPullRequest: Schema.NullOr(ThreadLinkedPullRequest),
      branchPullRequest: Schema.NullOr(ThreadLinkedPullRequest),
    }),
    branchPullRequest: Schema.NullOr(ThreadLinkedPullRequest),
    linkedPullRequest: Schema.optional(ThreadLinkedPullRequest),
  }),
  Schema.Struct({
    type: Schema.Literal("thread.title.regeneration.complete"),
    commandId: CommandId,
    threadId: ThreadId,
    requestId: CommandId,
    title: Schema.optional(TrimmedNonEmptyString),
    outcome: Schema.optional(ThreadTitleRegenerationOutcome),
  }),
  Schema.Struct({
    type: Schema.Literal("thread.runtime-mode.set"),
    commandId: CommandId,
    threadId: ThreadId,
    runtimeMode: RuntimeMode,
  }),
  Schema.Struct({
    type: Schema.Literal("thread.interaction-mode.set"),
    commandId: CommandId,
    threadId: ThreadId,
    interactionMode: ProviderInteractionMode,
  }),
  Schema.Struct({
    type: Schema.Literal("thread.model-selection.set"),
    commandId: CommandId,
    threadId: ThreadId,
    modelSelection: ModelSelection,
  }),
  Schema.Struct({
    type: Schema.Literal("provider-session.detach"),
    commandId: CommandId,
    threadId: ThreadId,
    providerSessionId: ProviderSessionId,
    reason: Schema.optional(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("message.dispatch"),
    notification: Schema.optional(OrchestrationNotification),
    /** Sends this pending guest message; the server uses the guest's text, not `text`. */
    guestMessageId: Schema.optional(GuestMessageId),
    ...OrchestrationCreationFields,
    scheduledTaskId: Schema.optional(ScheduledTaskId),
    senderThreadId: Schema.optional(ThreadId),
    linkedSender: Schema.optional(OrchestrationLinkedSender),
    idleCompaction: Schema.optional(OrchestrationIdleCompaction),
    /** Start a new provider session without the thread's earlier context. Never steers. */
    freshContext: Schema.optional(Schema.Boolean),
    /** Asks the run for a result as data matching this JSON Schema. Never steers. */
    outputSchema: Schema.optional(Schema.Record(Schema.String, Schema.Json)),
    commandId: CommandId,
    threadId: ThreadId,
    messageId: MessageId,
    text: Schema.String,
    context: Schema.optional(OrchestrationMessageContext),
    attachments: Schema.Array(ChatAttachment),
    titleSeed: Schema.optional(TrimmedNonEmptyString),
    modelSelection: Schema.optional(ModelSelection),
    sourcePlanRef: Schema.optional(Schema.Struct({ threadId: ThreadId, planId: PlanId })),
    restartContinuationOfRunId: Schema.optional(RunId),
    usageLimitContinuationOfRunId: Schema.optional(RunId),
    manualContinuationOfRunId: Schema.optional(RunId),
    steerFollowUpOfRunId: Schema.optional(RunId),
    steerFollowUpAfterRunOrdinal: Schema.optional(NonNegativeInt),
    usageLimitRecoveryRequestId: Schema.optional(CommandId),
    deliveryIntent: Schema.optional(Schema.Literals(["auto", "steer", "restart"])),
    explicitQueue: Schema.optional(Schema.Literal(true)),
    delegatedCompletion: Schema.optional(
      Schema.Struct({
        parentRunId: RunId,
        generation: PositiveInt,
        taskIds: Schema.Array(NodeId),
      }),
    ),
    dispatchMode: Schema.Union([
      Schema.Struct({
        type: Schema.Literal("defer_start"),
        workspaceStrategy: Schema.optional(OrchestrationThreadLaunchWorkspaceStrategy),
      }),
      Schema.Struct({ type: Schema.Literal("steer_active"), targetRunId: RunId }),
      Schema.Struct({ type: Schema.Literal("restart_active"), targetRunId: RunId }),
      Schema.Struct({ type: Schema.Literal("queue_after_active") }),
      Schema.Struct({ type: Schema.Literal("start_immediately") }),
    ]),
  }),
  Schema.Struct({
    type: Schema.Literal("prepared-run.release"),
    commandId: CommandId,
    threadId: ThreadId,
    runId: RunId,
  }),
  Schema.Struct({
    type: Schema.Literal("notification.delivery.accept"),
    commandId: CommandId,
    threadId: ThreadId,
    messageId: MessageId,
  }),
  Schema.Struct({
    type: Schema.Literal("prepared-run.progress"),
    commandId: CommandId,
    threadId: ThreadId,
    runId: RunId,
    phase: Schema.Literals(["worktree", "setup"]),
  }),
  Schema.Struct({
    type: Schema.Literal("prepared-run.fail"),
    commandId: CommandId,
    threadId: ThreadId,
    runId: RunId,
    failure: OrchestrationProviderFailure,
  }),
  Schema.Struct({
    type: Schema.Literal("prepared-run.retry"),
    commandId: CommandId,
    threadId: ThreadId,
    runId: RunId,
  }),
  Schema.Struct({
    type: Schema.Literal("subagent.stop"),
    commandId: CommandId,
    threadId: ThreadId,
    runId: RunId,
    subagentId: NodeId,
  }),
  Schema.Struct({
    type: Schema.Literal("run.interrupt"),
    commandId: CommandId,
    threadId: ThreadId,
    runId: RunId,
    reason: Schema.optional(Schema.String),
    holdQueue: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({
    type: Schema.Literal("queued-message.promote-to-steer"),
    commandId: CommandId,
    threadId: ThreadId,
    queuedRunId: RunId,
    targetRunId: RunId,
  }),
  Schema.Struct({
    type: Schema.Literal("queue.resume"),
    commandId: CommandId,
    threadId: ThreadId,
  }),
  Schema.Struct({
    type: Schema.Literal("queued-run.start"),
    commandId: CommandId,
    threadId: ThreadId,
    runId: RunId,
  }),
  Schema.Struct({
    type: Schema.Literal("queued-run.reorder"),
    commandId: CommandId,
    threadId: ThreadId,
    runId: RunId,
    beforeRunId: Schema.NullOr(RunId),
  }),
  Schema.Struct({
    type: Schema.Literal("queued-run.cancel"),
    commandId: CommandId,
    threadId: ThreadId,
    runId: RunId,
  }),
  Schema.Struct({
    type: Schema.Literal("queued-run.edit"),
    modelSelection: Schema.optional(ModelSelection),
    context: Schema.optional(OrchestrationMessageContext),
    commandId: CommandId,
    threadId: ThreadId,
    runId: RunId,
    text: Schema.String,
    // Replaces all attachments; absent preserves them for older clients editing text.
    attachments: Schema.optional(Schema.Array(ChatAttachment)),
  }),
  Schema.Struct({
    type: Schema.Literal("runtime-request.respond"),
    commandId: CommandId,
    threadId: ThreadId,
    requestId: RuntimeRequestId,
    decision: Schema.optional(ProviderApprovalDecision),
    feedback: Schema.optional(Schema.String),
    answers: Schema.optional(ProviderUserInputAnswers),
    attachmentsByQuestionId: Schema.optional(UserInputAttachments),
    /** Who answered, stamped by the server. Absent when the responder is unknown. */
    createdBy: Schema.optional(OrchestrationActor),
    creationSource: Schema.optional(OrchestrationCreationSource),
  }),
  Schema.Struct({
    type: Schema.Literal("thread.user-input.dismiss"),
    commandId: CommandId,
    threadId: ThreadId,
    requestId: RuntimeRequestId,
  }),
  Schema.Struct({
    type: Schema.Literal("checkpoint.rollback"),
    restoreFiles: Schema.optional(Schema.Boolean),
    commandId: CommandId,
    threadId: ThreadId,
    scopeId: CheckpointScopeId,
    checkpointId: CheckpointId,
  }),
  Schema.Struct({
    type: Schema.Literal("thread.fork"),
    ...OrchestrationCreationFields,
    commandId: CommandId,
    sourceThreadId: ThreadId,
    targetThreadId: ThreadId,
    sourcePoint: OrchestrationThreadForkSourcePoint,
    title: Schema.optional(TrimmedNonEmptyString),
    sideChat: Schema.optional(Schema.Boolean),
    createdAt: Schema.optional(Schema.DateTimeUtc),
  }),
  Schema.Struct({
    type: Schema.Literal("thread.merge_back"),
    ...OrchestrationCreationFields,
    commandId: CommandId,
    sourceThreadId: ThreadId,
    targetThreadId: ThreadId,
    sourcePoint: OrchestrationThreadForkSourcePoint,
    createdAt: Schema.optional(Schema.DateTimeUtc),
  }),
  Schema.Struct({
    type: Schema.Literal("delegated_task.request"),
    ...OrchestrationCreationFields,
    commandId: CommandId,
    parentThreadId: ThreadId,
    parentRunId: RunId,
    parentNodeId: NodeId,
    task: TrimmedNonEmptyString,
    title: Schema.optional(TrimmedNonEmptyString),
    modelSelection: ModelSelection,
    runtimeMode: RuntimeMode,
    interactionMode: ProviderInteractionMode,
    workspaceStrategy: Schema.optional(OrchestrationThreadLaunchWorkspaceStrategy),
    // Defaults to settled_only; fire-and-forget wakes require always.
    completionWake: Schema.optional(Schema.Literals(["always", "settled_only"])),
    createdAt: Schema.optional(Schema.DateTimeUtc),
  }),
  Schema.Struct({
    type: Schema.Literal("delegated_task.wake-policy"),
    commandId: CommandId,
    parentThreadId: ThreadId,
    taskId: NodeId,
    completionWake: Schema.Literals(["always", "settled_only"]),
  }),
  Schema.Struct({
    type: Schema.Literal("delegated_task.completion-delivery.acknowledge"),
    commandId: CommandId,
    parentThreadId: ThreadId,
    taskId: NodeId,
    observedByRunId: Schema.NullOr(RunId),
  }),
  Schema.Struct({
    type: Schema.Literal("delegated_task.completion-delivery.dispose"),
    commandId: CommandId,
    parentThreadId: ThreadId,
    taskId: NodeId,
  }),
  Schema.Struct({
    type: Schema.Literal("thread.created.record"),
    commandId: CommandId,
    parentThreadId: ThreadId,
    parentRunId: RunId,
    parentNodeId: NodeId,
    targetThreadId: ThreadId,
    targetRunId: Schema.NullOr(RunId),
  }),

  Schema.Struct({
    type: Schema.Literal("provider.switch"),
    commandId: CommandId,
    threadId: ThreadId,
    modelSelection: ModelSelection,
  }),
]);
export type OrchestrationCommand = typeof OrchestrationCommand.Type;

// Excluded from dispatchCommand so only the server can send these.
const OrchestrationInternalCommand = Schema.Union([
  // The server issues this after checking the value against the run's declared schema.
  Schema.Struct({
    type: Schema.Literal("run.output.submit"),
    commandId: CommandId,
    threadId: ThreadId,
    runId: RunId,
    value: Schema.Json,
  }),
  // Guest share commands the server issues after checking T3 Connect and the guest token.
  Schema.Struct({
    type: Schema.Literal("thread.guest-share.open"),
    commandId: CommandId,
    threadId: ThreadId,
    shareId: GuestShareId,
    host: TrimmedNonEmptyString,
    expiresAt: IsoDateTime,
  }),
  Schema.Struct({
    type: Schema.Literal("thread.guest-share.redeem"),
    commandId: CommandId,
    threadId: ThreadId,
    shareId: GuestShareId,
    guestName: TrimmedNonEmptyString,
  }),
  Schema.Struct({
    type: Schema.Literal("thread.guest-message.submit"),
    commandId: CommandId,
    threadId: ThreadId,
    shareId: GuestShareId,
    guestMessageId: GuestMessageId,
    text: Schema.String,
    attachments: Schema.optional(Schema.Array(ChatAttachment)),
  }),
  Schema.Struct({
    type: Schema.Literal("thread.workspace.move"),
    commandId: CommandId,
    threadId: ThreadId,
    projectId: ProjectId,
    worktreePath: Schema.NullOr(TrimmedNonEmptyString),
    expectedProjectId: ProjectId,
    expectedWorktreePath: Schema.NullOr(TrimmedNonEmptyString),
  }),
  /** Moves a thread to a project rooted at the folder it already works in, so its cwd never changes. */
  Schema.Struct({
    type: Schema.Literal("thread.project.adopt-folder"),
    commandId: CommandId,
    threadId: ThreadId,
    projectId: ProjectId,
  }),
  /**
   * After a push, the thread's watches forget whether their checks were running, since the push
   * can start new ones. Applied to the watches as they are then, so no earlier read overwrites them.
   */
  Schema.Struct({
    type: Schema.Literal("thread.pull-request-watch.checks-reopen"),
    commandId: CommandId,
    threadId: ThreadId,
  }),
  Schema.Struct({
    type: Schema.Literal("thread.pull-request-watch.sync"),
    commandId: CommandId,
    threadId: ThreadId,
    ...ThreadPullRequestKey.fields,
    startedAt: IsoDateTime,
    watch: Schema.NullOr(ThreadPullRequestWatch),
    /**
     * The watch's `checksPending` when this read started. A push that clears it during the read
     * makes the read's answer describe the old head, so the cleared answer stays.
     */
    checksPendingBefore: Schema.optional(Schema.Boolean),
    /** With `watch: null`, the state the ended watch keeps instead of its last saved one. */
    endedWatch: Schema.optional(ThreadPullRequestWatch),
    /** More watches of this thread recorded together, which `wake` also reports on. */
    others: Schema.optional(
      Schema.Array(
        Schema.Struct({
          ...ThreadPullRequestKey.fields,
          startedAt: IsoDateTime,
          watch: Schema.NullOr(ThreadPullRequestWatch),
          checksPendingBefore: Schema.optional(Schema.Boolean),
          endedWatch: Schema.optional(ThreadPullRequestWatch),
          includesRemarks: Schema.optional(Schema.Boolean),
        }),
      ),
    ),
    wake: Schema.optional(
      Schema.Struct({
        messageId: MessageId,
        text: Schema.String,
        notification: OrchestrationNotification,
        /** Comments stay worth reading after a push, so the wake outlives a newer head. */
        includesRemarks: Schema.optional(Schema.Boolean),
        /** With `others`, each pull request's own part, in the same order. */
        sections: Schema.optional(Schema.Array(PullRequestWakeSection)),
      }),
    ),
  }),
  /**
   * Lifts the fence from a thread that was moved here over a link below full access. Internal:
   * only a user of this environment may, and no MCP caller can send it.
   */
  Schema.Struct({
    type: Schema.Literal("thread.link-origin.adopt"),
    commandId: CommandId,
    threadId: ThreadId,
  }),
  /**
   * Sets where a thread is in a move to a linked environment, or clears it
   * (`handoff: null`). Moving to `pending` or `departing` requires none in
   * progress, and `departing` requires no live or queued run, so a turn and
   * a move never overlap. `expected` is the state this transition is from.
   */
  Schema.Struct({
    type: Schema.Literal("thread.handoff.update"),
    commandId: CommandId,
    threadId: ThreadId,
    expected: Schema.NullOr(Schema.Literals(["pending", "departing", "departed", "failed"])),
    handoff: Schema.NullOr(OrchestrationThreadHandoff),
    acceptRequestId: Schema.optional(TurnItemId),
  }),
  /**
   * Records a delegated task that runs in a linked environment: the task, its
   * node and its turn item on the parent, as `delegated_task.request` does,
   * without a child thread here. `remoteChild` is the thread already launched
   * there. The ids derive from `commandId`, so a retry records nothing new.
   */
  Schema.Struct({
    type: Schema.Literal("delegated_task.remote.request"),
    commandId: CommandId,
    parentThreadId: ThreadId,
    parentRunId: RunId,
    parentNodeId: NodeId,
    task: TrimmedNonEmptyString,
    title: Schema.optional(TrimmedNonEmptyString),
    driver: ProviderDriverKind,
    modelSelection: ModelSelection,
    remoteChild: OrchestrationRemoteTaskChild,
    completionWake: Schema.optional(Schema.Literals(["always", "settled_only"])),
    /** Its run there is queued: the task is pending until `delegated_task.remote.start`. */
    queued: Schema.optional(Schema.Boolean),
  }),
  /** The queued run there of a pending remote task started: the task runs. */
  Schema.Struct({
    type: Schema.Literal("delegated_task.remote.start"),
    commandId: CommandId,
    parentThreadId: ThreadId,
    taskId: NodeId,
  }),
  /**
   * Completes a delegated task that ran in a linked environment, with what its
   * thread there ended as. The parent wakes exactly as for a child here. A
   * task that already has a result keeps it; `stoppedThere` is still recorded,
   * and without it (a Stop or cancel here) the task owes a stop there instead.
   */
  Schema.Struct({
    type: Schema.Literal("delegated_task.remote.complete"),
    commandId: CommandId,
    parentThreadId: ThreadId,
    taskId: NodeId,
    status: Schema.Literals(["completed", "failed", "cancelled", "interrupted"]),
    result: Schema.String,
    executedModel: Schema.optional(Schema.String),
    /**
     * `ran-out`: the run there ended by itself; `stopped`: a stop from here reached it. Either
     * sets `remoteChild.stoppedThere` on a task this report completes. On a task already
     * cancelled or stopped here only `stopped` does, since a run that ended by itself leaves
     * the stop owed for whatever follows it.
     */
    stoppedThere: Schema.optional(Schema.Literals(["ran-out", "stopped"])),
    /** The stop generation this report acknowledges; absent for the original unnumbered stop. */
    stopCount: Schema.optional(NonNegativeInt),
  }),
  /**
   * Owes a stop to the thread there of a remote task that already has its result, as Stop on
   * a parent stops a finished child here. The task keeps its status, result and completion
   * delivery; its follower sends the stop and reports it with `delegated_task.remote.complete`.
   */
  Schema.Struct({
    type: Schema.Literal("delegated_task.remote.stop"),
    commandId: CommandId,
    parentThreadId: ThreadId,
    taskId: NodeId,
  }),
  Schema.Struct({
    type: Schema.Literal("checkpoint.rollback.fail"),
    commandId: CommandId,
    threadId: ThreadId,
    requestId: CommandId,
    message: TrimmedNonEmptyString,
  }),
  /** Delivering the answer to request `requestId` failed on its last attempt. */
  Schema.Struct({
    type: Schema.Literal("runtime-request.delivery.fail"),
    commandId: CommandId,
    threadId: ThreadId,
    requestId: RuntimeRequestId,
  }),
  /** The provider did not confirm a Stop of this turn in time. */
  Schema.Struct({
    type: Schema.Literal("thread.interrupt.unresponsive"),
    commandId: CommandId,
    threadId: ThreadId,
    providerThreadId: ProviderThreadId,
    providerTurnId: ProviderTurnId,
  }),
  Schema.Struct({
    type: Schema.Literal("thread.background-work.settle"),
    commandId: CommandId,
    threadId: ThreadId,
    providerThreadId: ProviderThreadId,
    providerTurnId: ProviderTurnId,
    /** Replaces the Stop's own reason on the result, as Force stop does. */
    reason: Schema.optional(Schema.String),
    subagent: Schema.optional(
      Schema.Struct({
        id: NodeId,
        stoppedAt: Schema.DateTimeUtc,
        outcome: Schema.Struct({
          status: Schema.Literals(["completed", "failed", "cancelled"]),
          completedAt: Schema.DateTimeUtc,
          result: Schema.NullOr(Schema.String),
        }),
      }),
    ),
  }),
  /**
   * Internal so no client can mark a request saved without the value being
   * stored.
   */
  Schema.Struct({
    type: Schema.Literal("secret_request.record"),
    commandId: CommandId,
    threadId: ThreadId,
    runId: RunId,
    nodeId: NodeId,
    turnItemId: TurnItemId,
    label: TrimmedNonEmptyString,
    reason: Schema.String,
    url: Schema.optional(Schema.String),
    placeholder: Schema.optional(Schema.String),
    delivery: Schema.optional(OrchestrationSecretRequestDelivery),
    fields: Schema.optional(Schema.Array(OrchestrationSecretRequestField)),
    secretStatus: OrchestrationSecretRequestStatus,
  }),
  /** Internal so no client can mark a report sent without it being stored and sent. */
  Schema.Struct({
    type: Schema.Literal("feedback_request.record"),
    commandId: CommandId,
    threadId: ThreadId,
    runId: RunId,
    nodeId: NodeId,
    turnItemId: TurnItemId,
    preview: AgentFeedbackPreview,
    conversationTrace: Schema.optionalKey(AgentFeedbackTrace),
    feedbackStatus: AgentFeedbackRequestStatus,
  }),
  /** Internal so no client can mark a move accepted without the move starting. */
  Schema.Struct({
    type: Schema.Literal("handoff_request.record"),
    commandId: CommandId,
    threadId: ThreadId,
    runId: RunId,
    nodeId: NodeId,
    turnItemId: TurnItemId,
    environmentId: Schema.optional(EnvironmentId),
    label: Schema.optional(Schema.String),
    projectId: Schema.optional(ProjectId),
    continuationPrompt: Schema.optional(Schema.String),
    handoffStatus: OrchestrationHandoffRequestStatus,
    acceptedEnvironmentId: Schema.optional(EnvironmentId),
    acceptedLabel: Schema.optional(Schema.String),
  }),
  /**
   * Records or updates a link an agent asked the user to make. Internal so no
   * client can mark a request linked without the link being made.
   */
  Schema.Struct({
    type: Schema.Literal("link_request.record"),
    commandId: CommandId,
    threadId: ThreadId,
    runId: RunId,
    nodeId: NodeId,
    turnItemId: TurnItemId,
    url: Schema.optional(TrimmedNonEmptyString),
    reason: Schema.String,
    environmentId: Schema.optional(EnvironmentId),
    label: Schema.optional(Schema.String),
    hint: Schema.optional(Schema.String),
    requestedAccess: Schema.optional(AuthMcpClientAccess),
    linkStatus: OrchestrationLinkRequestStatus,
    linkedEnvironmentId: Schema.optional(EnvironmentId),
    linkedLabel: Schema.optional(Schema.String),
    linkedAccess: Schema.optional(AuthMcpClientAccess),
    failure: Schema.optional(Schema.String),
    /**
     * Cards still being answered when this one linked. Their own answers end
     * them, so the link leaves them open; never stored on a card.
     */
    answeringTurnItemIds: Schema.optional(Schema.Array(TurnItemId)),
    /** Tells the agent how the card ended, in the same commit that closes it. */
    wake: Schema.optional(
      Schema.Struct({
        messageId: MessageId,
        text: Schema.String,
        notification: OrchestrationNotification,
      }),
    ),
  }),
]);
export type OrchestrationInternalCommand = typeof OrchestrationInternalCommand.Type;

export type OrchestrationServerCommand = OrchestrationCommand | OrchestrationInternalCommand;

export const ORCHESTRATION_WS_METHODS = {
  dispatchCommand: "orchestration.dispatchCommand",
  getTurnDiff: "orchestration.getTurnDiff",
  getFullThreadDiff: "orchestration.getFullThreadDiff",
  searchThreads: "orchestration.searchThreads",
  searchThread: "orchestration.searchThread",
  searchThreadStream: "orchestration.searchThreadStream",
  getArchivedShellSnapshot: "orchestration.getArchivedShellSnapshot",
  getThreadFamily: "orchestration.getThreadFamily",
  getThreadTitles: "orchestration.getThreadTitles",
  getThreadLinkMetadata: "orchestration.getThreadLinkMetadata",
  getWorktreeThreadIds: "orchestration.getWorktreeThreadIds",
  getOlderSettledThreads: "orchestration.getOlderSettledThreads",
  getThreadProjection: "orchestration.getThreadProjection",
  getWorkflowScript: "orchestration.getWorkflowScript",
  getNativeChildWork: "orchestration.getNativeChildWork",
  stopWorkflow: "orchestration.stopWorkflow",
  forceStopThread: "orchestration.forceStopThread",
  getTurnItem: "orchestration.getTurnItem",
  launchThread: "orchestration.launchThread",
  subscribeShell: "orchestration.subscribeShell",
  subscribeThread: "orchestration.subscribeThread",
  subscribeCommandOutput: "orchestration.subscribeCommandOutput",
  subscribePromptSuggestion: "orchestration.subscribePromptSuggestion",
} as const;

export const OrchestrationSubscribeCommandOutputInput = Schema.Struct({
  threadId: ThreadId,
  itemId: TurnItemId,
});
export type OrchestrationSubscribeCommandOutputInput =
  typeof OrchestrationSubscribeCommandOutputInput.Type;

/** Unpersisted stream for expanded rows: replace resets the bounded tail, append extends it, and running:false ends it.
 * Feed both through @t3tools/shared/terminalOutput appendTerminalOutput to preserve cursor and style escapes. */
export const OrchestrationCommandOutputFrame = Schema.Struct({
  kind: Schema.Literals(["replace", "append"]),
  text: Schema.String,
  /** Earlier output was dropped to keep the tail bounded. */
  truncated: Schema.Boolean,
  running: Schema.Boolean,
});
export type OrchestrationCommandOutputFrame = typeof OrchestrationCommandOutputFrame.Type;

export class OrchestrationCommandOutputError extends Schema.TaggedError<OrchestrationCommandOutputError>()(
  "OrchestrationV2CommandOutputError",
  {
    threadId: ThreadId,
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export const OrchestrationSubscribePromptSuggestionInput = Schema.Struct({
  threadId: ThreadId,
});

/** Unpersisted predicted next prompt for the run that produced it; null when there is none. */
export const OrchestrationPromptSuggestion = Schema.NullOr(
  Schema.Struct({ runId: RunId, text: Schema.String }),
);
export type OrchestrationPromptSuggestion = typeof OrchestrationPromptSuggestion.Type;

export const OrchestrationGetArchivedShellSnapshotInput = Schema.Struct({
  compactShell: Schema.optionalKey(Schema.Boolean),
  compactIds: Schema.optionalKey(Schema.Boolean),
});
export type OrchestrationGetArchivedShellSnapshotInput =
  typeof OrchestrationGetArchivedShellSnapshotInput.Type;

export const OrchestrationArchivedShellSnapshot = withCompactShellWire(
  Schema.Struct({
    schemaVersion: PositiveInt,
    snapshotSequence: NonNegativeInt,
    projects: Schema.Array(OrchestrationProjectShell),
    threads: Schema.Array(OrchestrationThreadShell),
    compactShell: CompactShellMarker,
    idTable: IdTableMarker,
  }),
  () => ({
    kind: "snapshot",
    key: null,
    emptyArrays: ["projects", "threads"],
  }),
);
export type OrchestrationArchivedShellSnapshot = typeof OrchestrationArchivedShellSnapshot.Type;

export const OrchestrationThreadLaunchInput = Schema.Struct({
  commandId: CommandId,
  creationSource: Schema.optional(OrchestrationCreationSource),
  threadId: Schema.optional(ThreadId),
  reuseExistingThread: Schema.optional(Schema.Boolean),
  projectId: ProjectId,
  title: TrimmedNonEmptyString,
  generateTitle: Schema.optional(Schema.Boolean),
  modelSelection: ModelSelection,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  workspaceStrategy: Schema.Union([
    ...ExistingWorkspaceLaunchStrategies,
    WorktreeLaunchStrategy.mapFields((fields) => ({
      ...fields,
      baseRef: Schema.optionalKey(GitRefName),
      plainProjectBaseRef: Schema.optionalKey(GitRefName),
    })),
  ]),
  /** The group a new thread starts in. Ignored for an existing thread or while Thread groups is off. */
  group: Schema.optional(ThreadGroup),
  initialMessage: Schema.optional(
    Schema.Struct({
      messageId: Schema.optional(MessageId),
      text: Schema.String,
      context: Schema.optional(OrchestrationMessageContext),
      attachments: Schema.Array(ChatAttachment),
    }),
  ),
});
export type OrchestrationThreadLaunchInput = typeof OrchestrationThreadLaunchInput.Type;

export const OrchestrationThreadLaunchResult = Schema.Struct({
  threadId: ThreadId,
  projection: OrchestrationThreadProjection,
  resumed: Schema.Boolean,
  /** The initial message's commit sequence. Older servers omit it. */
  sequence: Schema.optionalKey(NonNegativeInt),
});
export type OrchestrationThreadLaunchResult = typeof OrchestrationThreadLaunchResult.Type;

export const OrchestrationDispatchCommandResult = Schema.Struct({
  sequence: NonNegativeInt,
});
export type OrchestrationDispatchCommandResult = typeof OrchestrationDispatchCommandResult.Type;

const OrchestrationProjectionRecordField = Schema.Literals([
  "runs",
  "attempts",
  "nodes",
  "subagents",
  "providerSessions",
  "providerThreads",
  "providerTurns",
  "runtimeRequests",
  "messages",
  "plans",
  "turnItems",
  "checkpointScopes",
  "checkpoints",
  "contextHandoffs",
  "contextTransfers",
]);

export const OrchestrationGetThreadProjectionInput = Schema.Struct({
  threadId: ThreadId,
  acceptPrunedOffWindowMessages: Schema.optionalKey(Schema.Boolean),
  /** Optional record slices to load alongside `thread`; omitted loads the bounded snapshot. */
  fields: Schema.optionalKey(Schema.Array(OrchestrationProjectionRecordField)),
  /** Narrow `"subagents"` to one subagent when `fields` includes it. */
  subagentId: Schema.optionalKey(NodeId),
  /** Omit checkpoint file arrays when callers only resolve checkpoint IDs and ordinals. */
  omitCheckpointFiles: Schema.optionalKey(Schema.Boolean),
});
export type OrchestrationGetThreadProjectionInput =
  typeof OrchestrationGetThreadProjectionInput.Type;

export const OrchestrationSubscribeShellInput = Schema.Struct({
  afterSequence: Schema.optionalKey(NonNegativeInt),
  /**
   * With `afterSequence`, a gap the server cannot replay answers `snapshot-required` instead of
   * a socket snapshot, which clients without transport compression download over gzip HTTP.
   */
  httpSnapshotFallback: Schema.optionalKey(Schema.Literal(true)),
  /**
   * The `projectIdentities` of the HTTP snapshot whose cursor is `afterSequence`, when the client
   * changed nothing since. A resume that still has the same identities does not resend them.
   */
  knownProjectIdentities: Schema.optionalKey(Schema.String),
  requestCompletionMarker: Schema.optionalKey(Schema.Boolean),
  /**
   * Snapshots leave out idle subagent children; read them with `getThreadFamily`. Send only to
   * servers that advertise `shellThreadFamilies`.
   */
  omitIdleSubagents: Schema.optionalKey(Schema.Boolean),
  /**
   * Snapshots leave out older settled threads and count them in `olderSettled`; read them with
   * `getOlderSettledThreads`. Send only to servers that advertise `shellOlderSettled`.
   */
  omitOlderSettled: Schema.optionalKey(Schema.Boolean),
  /** Encodes shell rows without default/derived fields on snapshots and thread/project updates. */
  compactShell: Schema.optionalKey(Schema.Boolean),
  /** Interns repeated shell IDs, paths, and model identifiers in snapshot responses. */
  compactIds: Schema.optionalKey(Schema.Boolean),
  /** Accepts `cursor` sequence heartbeats and sparse `thread.patched` deltas on the stream. */
  acceptShellDeltas: Schema.optionalKey(Schema.Boolean),
});
export type OrchestrationSubscribeShellInput = typeof OrchestrationSubscribeShellInput.Type;

export const OrchestrationGetThreadFamilyInput = Schema.Struct({
  threadId: ThreadId,
  compactShell: Schema.optionalKey(Schema.Boolean),
  compactIds: Schema.optionalKey(Schema.Boolean),
});
export type OrchestrationGetThreadFamilyInput = typeof OrchestrationGetThreadFamilyInput.Type;

/**
 * The active threads that share the requested thread's `lineage.rootThreadId`: the root, its
 * forks, and their whole subagent trees, in any run state. An unknown thread has an empty family;
 * a deleted one still names its root.
 */
export const OrchestrationThreadFamily = withCompactShellWire(
  Schema.Struct({
    snapshotSequence: NonNegativeInt,
    threads: Schema.Array(OrchestrationThreadShell),
    compactShell: CompactShellMarker,
    idTable: IdTableMarker,
  }),
  () => ({
    kind: "snapshot",
    key: null,
    emptyArrays: ["threads"],
  }),
);
export type OrchestrationThreadFamily = typeof OrchestrationThreadFamily.Type;

export const OrchestrationGetThreadTitlesInput = Schema.Struct({
  threadIds: Schema.Array(ThreadId),
});

/** Titles of the requested threads that exist, archived ones included. Deleted and unknown ids are absent. */
export const OrchestrationThreadTitles = Schema.Record(ThreadId, Schema.String);

export const OrchestrationThreadLinkMetadata = Schema.Struct({
  title: Schema.String,
  projectId: Schema.NullOr(ProjectId),
});
export type OrchestrationThreadLinkMetadata = typeof OrchestrationThreadLinkMetadata.Type;

export const OrchestrationGetWorktreeThreadIdsInput = Schema.Struct({
  worktreePath: TrimmedNonEmptyString,
});
export type OrchestrationGetWorktreeThreadIdsInput =
  typeof OrchestrationGetWorktreeThreadIdsInput.Type;

/**
 * The client's thread search, limited to `projectIds` when given (older servers ignore it). With
 * `olderSettledBefore`, the result also carries the rows of the best matching threads settled
 * before it, which shells that omit older settled threads leave out. Send that and the other extra
 * keys only to servers that advertise `shellOlderSettled`.
 */
export const OrchestrationSearchThreadsRpcInput = Schema.Struct({
  ...OrchestrationSearchThreadsInput.fields,
  olderSettledBefore: Schema.optionalKey(IsoDateTime),
  projectIds: Schema.optionalKey(Schema.Array(ProjectId)),
  /** The client's name for this environment, which its own ranking also matches. */
  environmentLabel: Schema.optionalKey(Schema.String),
  /** Skips message search, for pickers that match titles only. */
  titlesOnly: Schema.optionalKey(Schema.Boolean),
});
export type OrchestrationSearchThreadsRpcInput = typeof OrchestrationSearchThreadsRpcInput.Type;

export const OrchestrationSearchThreadsRpcResult = Schema.Struct({
  ...OrchestrationSearchThreadsResult.fields,
  snapshotSequence: Schema.optionalKey(NonNegativeInt),
  threads: Schema.optionalKey(Schema.Array(OrchestrationThreadShell)),
});
export type OrchestrationSearchThreadsRpcResult = typeof OrchestrationSearchThreadsRpcResult.Type;

/** Where a page of older settled threads starts: below this settle time, then after this id. */
export const OrchestrationOlderSettledCursor = Schema.Struct({
  settledAt: IsoDateTime,
  threadId: Schema.optionalKey(ThreadId),
});
export type OrchestrationOlderSettledCursor = typeof OrchestrationOlderSettledCursor.Type;

export const OrchestrationGetOlderSettledThreadsInput = Schema.Struct({
  before: OrchestrationOlderSettledCursor,
  /** Every project when absent. */
  projectIds: Schema.optionalKey(Schema.Array(ProjectId)),
  /** 0 reads only the counts. */
  limit: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 50 })),
  compactShell: Schema.optionalKey(Schema.Boolean),
  compactIds: Schema.optionalKey(Schema.Boolean),
});
export type OrchestrationGetOlderSettledThreadsInput =
  typeof OrchestrationGetOlderSettledThreadsInput.Type;

/**
 * Older settled threads below the cursor, newest settle first (`settledAt` desc, then id asc). A
 * `limit: 0` read fills `counts` instead: the older settled threads below the cursor per project,
 * as `OrchestrationOlderSettledThreads.counts` count them. A cursor without an id is strict.
 */
export const OrchestrationOlderSettledThreadsPage = withCompactShellWire(
  Schema.Struct({
    snapshotSequence: NonNegativeInt,
    threads: Schema.Array(OrchestrationThreadShell),
    counts: Schema.Array(OrchestrationOlderSettledCount),
    compactShell: CompactShellMarker,
    idTable: IdTableMarker,
  }),
  () => ({
    kind: "snapshot",
    key: null,
    emptyArrays: ["threads", "counts"],
  }),
);
export type OrchestrationOlderSettledThreadsPage = typeof OrchestrationOlderSettledThreadsPage.Type;

/** Active and archived threads on a worktree path or in a folder inside it, including subagent children a shell may leave out. */
export const OrchestrationWorktreeThreadIds = Schema.Struct({
  threadIds: Schema.Array(ThreadId),
});
export type OrchestrationWorktreeThreadIds = typeof OrchestrationWorktreeThreadIds.Type;

export const OrchestrationSubscribeThreadInput = Schema.Struct({
  threadId: ThreadId,
  afterSequence: Schema.optionalKey(NonNegativeInt),
  requestCompletionMarker: Schema.optionalKey(Schema.Boolean),
  acceptBoundedSnapshot: Schema.optionalKey(Schema.Boolean),
  acceptDeferredWork: Schema.optionalKey(Schema.Boolean),
  acceptDeferredTurns: Schema.optionalKey(Schema.Boolean),
  acceptCompactTurnItems: Schema.optionalKey(Schema.Boolean),
  /** The client restores `*Omitted` bodies from records it already holds. */
  acceptDedupedBodies: Schema.optionalKey(Schema.Boolean),
  acceptCompactIds: Schema.optionalKey(Schema.Boolean),
  /** The client applies incremental text-delta items for streaming text, reasoning, and plans. */
  acceptTextDeltas: Schema.optionalKey(Schema.Boolean),
  /** The client accepts preview-only collapsed reasoning, settled subagent, and checkpoint turn items and fetches full bodies via `getTurnItem`. */
  acceptCompactItemBodies: Schema.optionalKey(Schema.Boolean),
  /** The client accepts bounded snapshots that omit off-window completed assistant messages. */
  acceptPrunedOffWindowMessages: Schema.optionalKey(Schema.Boolean),
});
export type OrchestrationSubscribeThreadInput = typeof OrchestrationSubscribeThreadInput.Type;

export const OrchestrationThreadDetailSnapshot = Schema.Struct({
  snapshotSequence: NonNegativeInt,
  projection: OrchestrationThreadProjection,
  /** With hasMoreHistory/cursor, this projection is a bounded window, not a complete timeline. */
  historyCursor: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString)),
  hasMoreHistory: Schema.optionalKey(Schema.Boolean),
  latestLocalTurnOrdinal: Schema.optionalKey(Schema.NullOr(NonNegativeInt)),
});
export type OrchestrationThreadDetailSnapshot = typeof OrchestrationThreadDetailSnapshot.Type;

/** Keep historyCursor opaque; resume events with afterSequence = snapshotSequence. */
export const OrchestrationThreadBoundedSnapshot = withRecordIdTable(
  Schema.Struct({
    snapshotSequence: NonNegativeInt,
    projection: OrchestrationThreadProjection,
    historyCursor: Schema.NullOr(TrimmedNonEmptyString),
    hasMoreHistory: Schema.Boolean,
    latestLocalTurnOrdinal: Schema.NullOr(NonNegativeInt),
    /**
     * Set only for clients that opted in: `projection.turnItems` omits the items
     * of local visible rows, which lead the full list. Clients must restore them
     * with `boundedSnapshotProjection` before using the projection.
     */
    turnItemsOmitLocalVisible: Schema.optionalKey(Schema.Literal(true)),
    idTable: IdTableMarker,
  }),
  () => "projection",
);
export type OrchestrationThreadBoundedSnapshot = typeof OrchestrationThreadBoundedSnapshot.Type;

export const OrchestrationThreadHistoryPage = withRecordIdTable(
  Schema.Struct({
    snapshotSequence: NonNegativeInt,
    items: projectedTurnItemArray(
      OrchestrationProjectedTurnItem,
      OrchestrationProjectedTurnItem.mapFields((fields) => ({
        ...fields,
        item: ForwardCompatibleUnion(OrchestrationTurnItem.members, "type"),
      })),
    ),
    nextCursor: Schema.NullOr(TrimmedNonEmptyString),
    hasMoreHistory: Schema.Boolean,
    /** Records of the page's subagent items, which a bounded snapshot can omit. */
    subagents: Schema.optionalKey(Schema.Array(OrchestrationSubagent)),
    /** Records of the page's message items, which a bounded snapshot can omit. */
    messages: Schema.optionalKey(Schema.Array(OrchestrationConversationMessage)),
    /** Present when a `view=work` page honored a deferred-turn (`dt`) cursor. */
    deferredTurn: Schema.optionalKey(Schema.Literal(true)),
    /** The page ends before the request's cursor: rows between them are not in it. */
    detached: Schema.optionalKey(Schema.Literal(true)),
    /** True when the page lacks a human user turn and an earlier human user message (or human user turn, if the page already includes a human steer) exists before `nextCursor`. */
    hasEarlierUserMessage: Schema.optionalKey(Schema.Literal(true)),
    idTable: IdTableMarker,
  }),
  () => null,
);
export type OrchestrationThreadHistoryPage = typeof OrchestrationThreadHistoryPage.Type;

const knownDomainEventTypes: ReadonlySet<string> = new Set(
  OrchestrationDomainEvent.members.flatMap((member) => {
    const type = member.fields.type;
    return "literals" in type ? type.literals : [type.literal];
  }),
);

export function isKnownOrchestrationEventType(type: string): boolean {
  return knownDomainEventTypes.has(type);
}

// Skip unknown event or turn-item types while advancing the resume cursor.
const OrchestrationUnknownThreadStreamEvent = Schema.Struct({
  kind: Schema.Literal("event"),
  sequence: NonNegativeInt,
  event: Schema.Struct({
    type: Schema.String,
    payload: Schema.optional(Schema.Unknown),
  }).check(
    Schema.makeFilter(
      (event) =>
        !knownDomainEventTypes.has(event.type) ||
        (event.type === "turn-item.updated" && isUnknownTurnItem(event.payload)) ||
        "A known event type must decode in full.",
    ),
  ),
}).pipe(
  Schema.decodeTo(
    Schema.Struct({
      kind: Schema.Literal("unknown-event"),
      sequence: NonNegativeInt,
      eventType: Schema.String,
    }),
    {
      decode: SchemaGetter.transform((item) => ({
        kind: "unknown-event" as const,
        sequence: item.sequence,
        eventType: item.event.type,
      })),
      encode: SchemaGetter.forbidden(() => "Servers never send unknown thread events."),
    },
  ),
);

const OrchestrationThreadTextDelta = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("text-delta"),
    sequence: NonNegativeInt,
    target: Schema.Literal("message"),
    id: MessageId,
    mirrorItemId: Schema.optionalKey(TurnItemId),
    offset: NonNegativeInt,
    chunk: Schema.String,
    occurredAt: Schema.DateTimeUtc,
    updatedAt: Schema.optionalKey(Schema.DateTimeUtc),
    mirrorUpdatedAt: Schema.optionalKey(Schema.DateTimeUtc),
    done: Schema.optionalKey(Schema.Literal(true)),
  }),
  Schema.Struct({
    kind: Schema.Literal("text-delta"),
    sequence: NonNegativeInt,
    target: Schema.Literal("turn-item"),
    id: TurnItemId,
    offset: NonNegativeInt,
    chunk: Schema.String,
    occurredAt: Schema.DateTimeUtc,
    updatedAt: Schema.optionalKey(Schema.DateTimeUtc),
    done: Schema.optionalKey(Schema.Literal(true)),
  }),
  Schema.Struct({
    kind: Schema.Literal("text-delta"),
    sequence: NonNegativeInt,
    target: Schema.Literal("plan"),
    id: PlanId,
    mirrorItemId: Schema.optionalKey(TurnItemId),
    offset: NonNegativeInt,
    chunk: Schema.String,
    occurredAt: Schema.DateTimeUtc,
    mirrorUpdatedAt: Schema.optionalKey(Schema.DateTimeUtc),
  }),
]);
export type OrchestrationThreadTextDelta = typeof OrchestrationThreadTextDelta.Type;

export const OrchestrationThreadStreamItem = withRecordIdTable(
  Schema.Union([
    Schema.Struct({
      kind: Schema.Literal("synchronized"),
    }),
    Schema.Struct({
      kind: Schema.Literal("snapshot"),
      snapshotSequence: NonNegativeInt,
      projection: OrchestrationThreadProjection,
      historyCursor: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString)),
      hasMoreHistory: Schema.optionalKey(Schema.Boolean),
      latestLocalTurnOrdinal: Schema.optionalKey(Schema.NullOr(NonNegativeInt)),
      turnItemsOmitLocalVisible: Schema.optionalKey(Schema.Literal(true)),
      idTable: IdTableMarker,
    }),
    Schema.Struct({
      kind: Schema.Literal("event"),
      sequence: NonNegativeInt,
      event: OrchestrationDomainEvent,
    }),
    ...OrchestrationThreadTextDelta.members,
    OrchestrationUnknownThreadStreamEvent,
  ]),
  (item) => (item.kind === "snapshot" ? "projection" : undefined),
);
export type OrchestrationThreadStreamItem = typeof OrchestrationThreadStreamItem.Type;

export class OrchestrationDispatchRpcError extends Schema.TaggedError<OrchestrationDispatchRpcError>()(
  "OrchestrationV2DispatchCommandError",
  {
    commandId: CommandId,
    commandType: Schema.String,
    message: Schema.String,
    detail: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export class OrchestrationGetThreadProjectionError extends Schema.TaggedError<OrchestrationGetThreadProjectionError>()(
  "OrchestrationV2GetThreadProjectionError",
  {
    threadId: ThreadId,
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export class OrchestrationGetShellSnapshotError extends Schema.TaggedError<OrchestrationGetShellSnapshotError>()(
  "OrchestrationV2GetShellSnapshotError",
  {
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export class OrchestrationThreadLaunchError extends Schema.TaggedError<OrchestrationThreadLaunchError>()(
  "OrchestrationV2ThreadLaunchError",
  {
    commandId: CommandId,
    projectId: ProjectId,
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
    // Nothing was created: the requested thread id belongs to another thread, so retry with a new one.
    threadIdTaken: Schema.optional(Schema.Literal(true)),
  },
) {}

export const OrchestrationStopWorkflowInput = Schema.Struct({
  threadId: ThreadId,
  subagentId: NodeId,
});
export type OrchestrationStopWorkflowInput = typeof OrchestrationStopWorkflowInput.Type;

export class OrchestrationStopWorkflowError extends Schema.TaggedError<OrchestrationStopWorkflowError>()(
  "OrchestrationV2StopWorkflowError",
  {
    threadId: ThreadId,
    subagentId: NodeId,
    reason: Schema.Literals(["not-running", "unsupported", "unavailable", "stop-failed"]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "not-running":
        return "This workflow is no longer running.";
      case "unsupported":
        return "This provider cannot stop a workflow.";
      case "unavailable":
        return "This workflow has no live provider task.";
      case "stop-failed":
        return "Failed to stop the workflow.";
    }
  }
}

export const OrchestrationForceStopThreadInput = Schema.Struct({
  threadId: ThreadId,
  /** The run the user saw ignore Stop; Force stop refuses once a newer run has started. */
  runId: Schema.optionalKey(RunId),
});
export type OrchestrationForceStopThreadInput = typeof OrchestrationForceStopThreadInput.Type;

export const OrchestrationForceStopThreadResult = Schema.Struct({
  /**
   * `killed`: its own agent processes were killed. `released`: its provider session was torn
   * down (killing the agent's process group) or handed to its newer run. `releasing`: teardown
   * continues on the server. `shared`: the agent process also works for `sharedWithThreadIds`,
   * so only this thread's turn was ended.
   */
  outcome: Schema.Literals(["killed", "released", "releasing", "shared"]),
  sharedWithThreadIds: Schema.Array(ThreadId),
});
export type OrchestrationForceStopThreadResult = typeof OrchestrationForceStopThreadResult.Type;

export class OrchestrationForceStopThreadError extends Schema.TaggedError<OrchestrationForceStopThreadError>()(
  "OrchestrationV2ForceStopThreadError",
  {
    threadId: ThreadId,
    /** `superseded`: a newer run started since the user asked; nothing was stopped. */
    reason: Schema.optional(Schema.Literal("superseded")),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.reason === "superseded"
      ? "A new turn started, so nothing was force stopped."
      : "Failed to force stop the agent.";
  }
}

export const OrchestrationGetWorkflowScriptInput = Schema.Struct({
  threadId: ThreadId,
  scriptPath: TrimmedNonEmptyString,
});
export type OrchestrationGetWorkflowScriptInput = typeof OrchestrationGetWorkflowScriptInput.Type;

export const OrchestrationGetWorkflowScriptResult = Schema.Struct({
  scriptPath: TrimmedNonEmptyString,
  contents: Schema.String,
  truncated: Schema.Boolean,
});
export type OrchestrationGetWorkflowScriptResult = typeof OrchestrationGetWorkflowScriptResult.Type;

/** Names a provider-native subagent's child thread. */
export const OrchestrationGetNativeChildWorkInput = Schema.Struct({
  threadId: ThreadId,
});
export type OrchestrationGetNativeChildWorkInput = typeof OrchestrationGetNativeChildWorkInput.Type;

export const OrchestrationNativeChildStep = Schema.Struct({
  index: NonNegativeInt,
  type: Schema.String,
  status: Schema.NullOr(Schema.String),
  text: Schema.NullOr(Schema.String),
  toolCalls: Schema.Array(Schema.Struct({ name: Schema.String, input: Schema.String })),
});
export type OrchestrationNativeChildStep = typeof OrchestrationNativeChildStep.Type;

/** Read-only: native children cannot take messages. */
export const OrchestrationNativeChildWork = Schema.Struct({
  conversationId: TrimmedNonEmptyString,
  role: Schema.String,
  prompt: Schema.String,
  /** Null when the provider has no readable transcript for this child. */
  steps: Schema.NullOr(Schema.Array(OrchestrationNativeChildStep)),
  /** Earlier steps were left out to keep the read bounded. */
  truncated: Schema.Boolean,
});
export type OrchestrationNativeChildWork = typeof OrchestrationNativeChildWork.Type;

/** Empty when the provider's records do not prove which children the subagent launched. */
export const OrchestrationGetNativeChildWorkResult = Schema.Struct({
  children: Schema.Array(OrchestrationNativeChildWork),
});
export type OrchestrationGetNativeChildWorkResult =
  typeof OrchestrationGetNativeChildWorkResult.Type;

export class OrchestrationGetNativeChildWorkError extends Schema.TaggedError<OrchestrationGetNativeChildWorkError>()(
  "OrchestrationV2GetNativeChildWorkError",
  {
    threadId: ThreadId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return "Failed to read the subagent's work.";
  }
}

const WORKFLOW_FILE_ERROR_MESSAGES = {
  "invalid-path": "Workflow files must be absolute paths with the expected extension.",
  "root-unavailable": "Workflow file root unavailable.",
  "not-found": "Workflow file not found.",
  "outside-root": "Path is outside the workflow files root.",
  "wrong-extension": "Resolved file has the wrong extension.",
  "not-regular-file": "Workflow file is not a regular file.",
  "changed-during-read": "Workflow file changed between resolution and open.",
  "read-failed": "Workflow file read failed.",
} as const;

export class OrchestrationWorkflowFileError extends Schema.TaggedError<OrchestrationWorkflowFileError>()(
  "OrchestrationWorkflowFileError",
  {
    reason: Schema.Literals([
      "invalid-path",
      "root-unavailable",
      "not-found",
      "outside-root",
      "wrong-extension",
      "not-regular-file",
      "changed-during-read",
      "read-failed",
    ]),
    path: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return WORKFLOW_FILE_ERROR_MESSAGES[this.reason];
  }
}

export const OrchestrationGetTurnItemInput = Schema.Struct({
  threadId: ThreadId,
  itemId: TurnItemId,
  revision: Schema.optional(Schema.String),
});
export type OrchestrationGetTurnItemInput = typeof OrchestrationGetTurnItemInput.Type;

export const OrchestrationGetTurnItemResult = Schema.Struct({
  item: Schema.NullOr(OrchestrationTurnItem),
});
export type OrchestrationGetTurnItemResult = typeof OrchestrationGetTurnItemResult.Type;

const WORKFLOW_SCRIPT_ERROR_MESSAGES = {
  "invalid-path": "Workflow scripts must be absolute .js paths.",
  "root-unavailable": "Script root unavailable.",
  "not-found": "Script not found.",
  "outside-root": "Script path is outside the workflow scripts root.",
  "not-js": "Resolved script is not a .js file.",
  "not-regular-file": "Script is not a regular file.",
  "changed-during-read": "Script changed between resolution and open.",
  "read-failed": "Script read failed.",
} as const;

export class OrchestrationGetWorkflowScriptError extends Schema.TaggedError<OrchestrationGetWorkflowScriptError>()(
  "OrchestrationGetWorkflowScriptError",
  {
    reason: Schema.Literals([
      "invalid-path",
      "root-unavailable",
      "not-found",
      "outside-root",
      "not-js",
      "not-regular-file",
      "changed-during-read",
      "read-failed",
    ]),
    scriptPath: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return WORKFLOW_SCRIPT_ERROR_MESSAGES[this.reason];
  }
}

export const OrchestrationSearchThreadInput = Schema.Struct({
  threadId: ThreadId,
  theme: Schema.optionalKey(Schema.Literals(["dark", "light"])),
  /** Provider whose catalog supplies skill labels when `skills` is omitted; defaults to the thread's provider. */
  providerInstanceId: Schema.optionalKey(ProviderInstanceId),
  skills: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        name: Schema.String.check(Schema.isMaxLength(200)),
        displayName: Schema.optional(Schema.String.check(Schema.isMaxLength(200))),
      }),
    ).check(Schema.isMaxLength(1_000)),
  ),
  query: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  index: Schema.optionalKey(NonNegativeInt),
  offset: Schema.optionalKey(Schema.Int),
  start: Schema.optionalKey(
    Schema.Struct({
      entryId: TrimmedNonEmptyString,
      occurrence: NonNegativeInt,
      /**
       * The text around the hit to start at, as a message search snippet shows
       * it. Find starts at the entry's hit that reads most like it instead of
       * at `occurrence`, which older servers still use.
       */
      near: Schema.optionalKey(
        Schema.Struct({
          before: Schema.String.check(Schema.isMaxLength(256)),
          after: Schema.String.check(Schema.isMaxLength(256)),
        }),
      ),
    }),
  ),
});
export type OrchestrationSearchThreadInput = typeof OrchestrationSearchThreadInput.Type;

export const OrchestrationThreadFindMatch = Schema.Struct({
  entryId: TrimmedNonEmptyString,
  runId: Schema.NullOr(RunId),
  occurrence: NonNegativeInt,
});
export const OrchestrationSearchThreadResult = Schema.Struct({
  complete: Schema.optionalKey(Schema.Boolean),
  snapshotSequence: NonNegativeInt,
  totalMatches: NonNegativeInt,
  activeIndex: NonNegativeInt,
  match: Schema.NullOr(OrchestrationThreadFindMatch),
  navigation: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        entryId: TrimmedNonEmptyString,
        runId: Schema.NullOr(RunId),
        startIndex: NonNegativeInt,
        count: NonNegativeInt,
      }),
    ).check(Schema.isMaxLength(17)),
  ),
});
export type OrchestrationSearchThreadResult = typeof OrchestrationSearchThreadResult.Type;

export class OrchestrationSearchThreadError extends Schema.TaggedError<OrchestrationSearchThreadError>()(
  "OrchestrationV2SearchThreadError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not search this thread. Please retry.";
  }
}

export const OrchestrationRpcSchemas = {
  searchThread: {
    input: OrchestrationSearchThreadInput,
    output: OrchestrationSearchThreadResult,
  },
  dispatchCommand: {
    input: OrchestrationCommand,
    output: OrchestrationDispatchCommandResult,
  },
  getTurnDiff: {
    input: OrchestrationGetTurnDiffInput,
    output: OrchestrationGetTurnDiffResult,
  },
  getFullThreadDiff: {
    input: OrchestrationGetFullThreadDiffInput,
    output: OrchestrationGetFullThreadDiffResult,
  },
  getArchivedShellSnapshot: {
    input: OrchestrationGetArchivedShellSnapshotInput,
    output: OrchestrationArchivedShellSnapshot,
  },
  getThreadFamily: {
    input: OrchestrationGetThreadFamilyInput,
    output: OrchestrationThreadFamily,
  },
  getThreadTitles: {
    input: OrchestrationGetThreadTitlesInput,
    output: OrchestrationThreadTitles,
  },
  getThreadLinkMetadata: {
    input: OrchestrationGetThreadTitlesInput,
    output: Schema.Record(ThreadId, OrchestrationThreadLinkMetadata),
  },
  getWorktreeThreadIds: {
    input: OrchestrationGetWorktreeThreadIdsInput,
    output: OrchestrationWorktreeThreadIds,
  },
  getOlderSettledThreads: {
    input: OrchestrationGetOlderSettledThreadsInput,
    output: OrchestrationOlderSettledThreadsPage,
  },
  getThreadProjection: {
    input: OrchestrationGetThreadProjectionInput,
    output: OrchestrationThreadProjection,
  },
  stopWorkflow: {
    input: OrchestrationStopWorkflowInput,
    output: Schema.Void,
  },
  forceStopThread: {
    input: OrchestrationForceStopThreadInput,
    output: OrchestrationForceStopThreadResult,
  },
  getWorkflowScript: {
    input: OrchestrationGetWorkflowScriptInput,
    output: OrchestrationGetWorkflowScriptResult,
  },
  getNativeChildWork: {
    input: OrchestrationGetNativeChildWorkInput,
    output: OrchestrationGetNativeChildWorkResult,
  },
  getTurnItem: {
    input: OrchestrationGetTurnItemInput,
    output: OrchestrationGetTurnItemResult,
  },
  launchThread: {
    input: OrchestrationThreadLaunchInput,
    output: OrchestrationThreadLaunchResult,
  },
  subscribeShell: {
    input: OrchestrationSubscribeShellInput,
    output: OrchestrationShellStreamItem,
  },
  subscribeThread: {
    input: OrchestrationSubscribeThreadInput,
    output: OrchestrationThreadStreamItem,
  },
  subscribeCommandOutput: {
    input: OrchestrationSubscribeCommandOutputInput,
    output: OrchestrationCommandOutputFrame,
  },
  subscribePromptSuggestion: {
    input: OrchestrationSubscribePromptSuggestionInput,
    output: OrchestrationPromptSuggestion,
  },
} as const;

export const ProviderReplayEntry = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("expect_outbound"),
    label: Schema.optional(TrimmedNonEmptyString),
    frame: Schema.Unknown,
  }),
  Schema.Struct({
    type: Schema.Literal("emit_inbound"),
    label: Schema.optional(TrimmedNonEmptyString),
    frame: Schema.Unknown,
    afterMs: Schema.optional(NonNegativeInt),
  }),
  Schema.Struct({
    type: Schema.Literal("runtime_exit"),
    status: Schema.Literals(["success", "error", "cancelled"]),
    error: Schema.optional(Schema.Unknown),
  }),
]);
export type ProviderReplayEntry = typeof ProviderReplayEntry.Type;

export const ProviderReplayTranscript = Schema.Struct({
  provider: TrimmedNonEmptyString,
  protocol: TrimmedNonEmptyString,
  version: TrimmedNonEmptyString,
  scenario: TrimmedNonEmptyString,
  metadata: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  entries: Schema.Array(ProviderReplayEntry),
});
export type ProviderReplayTranscript = typeof ProviderReplayTranscript.Type;

export const ProviderReplayTranscriptHeader = Schema.Struct({
  type: Schema.Literal("transcript_start"),
  provider: TrimmedNonEmptyString,
  protocol: TrimmedNonEmptyString,
  version: TrimmedNonEmptyString,
  scenario: TrimmedNonEmptyString,
  metadata: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
});
export type ProviderReplayTranscriptHeader = typeof ProviderReplayTranscriptHeader.Type;

export const ProviderReplayNdjsonRecord = Schema.Union([
  ProviderReplayTranscriptHeader,
  ProviderReplayEntry,
]);
export type ProviderReplayNdjsonRecord = typeof ProviderReplayNdjsonRecord.Type;
