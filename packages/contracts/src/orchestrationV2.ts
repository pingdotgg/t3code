import { OrchestrationMessageContext } from "./composerContext.ts";
import { withRecordIdTable } from "./orchestrationV2IdTable.ts";
import { withCompactShellWire } from "./orchestrationV2ShellWire.ts";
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
  ThreadGroupId,
  ThreadGroupName,
  ScheduledTaskId,
  ThreadId,
  NonBlankString,
  TrimmedNonEmptyString,
  TurnItemId,
} from "./baseSchemas.ts";
import { AuthMcpClientAccess } from "./auth.ts";
import { AssetImageDimensions } from "./assets.ts";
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
import { PROJECT_TRACKED_FOLDERS_MAX, ProjectIconOverride } from "./project.ts";
import {
  TurnTokenUsage,
  ToolActivitySurface,
  ToolActivityIcon,
  ToolActivitySource,
} from "./providerRuntime.ts";
import { ThreadTokenUsageSnapshot } from "./providerRuntime.ts";

export const OrchestrationV2Actor = Schema.Literals(["user", "agent", "system"]);
export type OrchestrationV2Actor = typeof OrchestrationV2Actor.Type;

export const OrchestrationV2CreationSource = Schema.Literals([
  "web",
  "mobile",
  "mcp",
  "provider",
  "server",
]);
export type OrchestrationV2CreationSource = typeof OrchestrationV2CreationSource.Type;

export const OrchestrationV2ThreadHistoryOrigin = Schema.Literals(["native", "v1_import"]);
export type OrchestrationV2ThreadHistoryOrigin = typeof OrchestrationV2ThreadHistoryOrigin.Type;

const OrchestrationV2CreationFields = {
  createdBy: OrchestrationV2Actor,
  creationSource: OrchestrationV2CreationSource,
} as const;

/**
 * The linked environment whose agent started this work here: its MCP session, label and paired
 * access. Set at creation and carried by derived work. Only `adopted` changes, once, when a user
 * here takes over a thread that was moved here.
 */
export const OrchestrationV2LinkOrigin = Schema.Struct({
  sessionId: TrimmedNonEmptyString,
  label: Schema.String,
  access: Schema.optional(AuthMcpClientAccess),
  adopted: Schema.optional(Schema.Literal(true)),
});
export type OrchestrationV2LinkOrigin = typeof OrchestrationV2LinkOrigin.Type;

/**
 * Work from a link paired below full access may change only work from the same link; a
 * full-access link's agents already run as this environment's user. An origin without a
 * recorded access stays fenced, and a moved thread its user here adopted is not.
 */
export const linkOriginIsFenced = (origin: OrchestrationV2LinkOrigin) =>
  origin.access !== "full-access" && origin.adopted !== true;

/** Whether a thread arrived here through a move from a linked environment. */
export const isMovedThreadId = (threadId: string) => threadId.startsWith("thread:import:");

/**
 * The thread in a linked environment that delegated this one, when it did:
 * this thread is that parent's subagent, run here instead of there.
 */
export const OrchestrationV2DelegatedFrom = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  title: Schema.String,
  /** Set when a captain there took over a thread that was the user's. Names that one takeover. */
  claimId: Schema.optional(TrimmedNonEmptyString),
});
export type OrchestrationV2DelegatedFrom = typeof OrchestrationV2DelegatedFrom.Type;

/**
 * The thread in a linked environment whose agent sent this message here, and its title
 * then, for a client that cannot reach that environment. `senderThreadId` names only a
 * thread in this environment.
 */
export const OrchestrationV2LinkedSender = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  title: Schema.String,
  /** This environment's name when the message arrived, so its agent knows which machine it is on. */
  receiverLabel: Schema.optional(Schema.String),
});
export type OrchestrationV2LinkedSender = typeof OrchestrationV2LinkedSender.Type;

/**
 * A thread that something came from or is about. `environmentId` is absent for a thread in this
 * environment. `title` is its title then, for a client that cannot read the thread itself.
 */
export const OrchestrationV2ThreadReference = Schema.Struct({
  threadId: ThreadId,
  environmentId: Schema.optional(EnvironmentId),
  title: Schema.optional(Schema.String),
});
export type OrchestrationV2ThreadReference = typeof OrchestrationV2ThreadReference.Type;

/** The thread in a linked environment that moved here and continues as this one. */
export const OrchestrationV2MovedFrom = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
});
export type OrchestrationV2MovedFrom = typeof OrchestrationV2MovedFrom.Type;

/**
 * The workflow run a thread is an agent step of, with the step's name. `environmentId` is where
 * the run lives, which is another environment for a step that runs through a link.
 */
export const OrchestrationV2WorkflowOrigin = Schema.Struct({
  environmentId: EnvironmentId,
  runId: TrimmedNonEmptyString,
  workflow: TrimmedNonEmptyString,
  step: TrimmedNonEmptyString,
});
export type OrchestrationV2WorkflowOrigin = typeof OrchestrationV2WorkflowOrigin.Type;

/** The git work a move sent with its import, so a retry confirms that import as sent. */
const OrchestrationV2ThreadHandoffBundle = Schema.Struct({
  attachmentId: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
  branch: Schema.NullOr(GitRefName),
  tip: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
  snapshot: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
});

/**
 * A thread moving to a linked environment. `pending` waits for the thread's turn to end;
 * `departing` takes no new runs; `departed` continues there as `threadId` and only reads here.
 */
export const OrchestrationV2ThreadHandoff = Schema.Union([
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
    sentBundle: Schema.optionalKey(OrchestrationV2ThreadHandoffBundle),
    sentScratch: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(256))),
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
export type OrchestrationV2ThreadHandoff = typeof OrchestrationV2ThreadHandoff.Type;

export const OrchestrationV2NativeRefStrength = Schema.Literals(["strong", "weak", "none"]);
export type OrchestrationV2NativeRefStrength = typeof OrchestrationV2NativeRefStrength.Type;

export const OrchestrationV2ProviderRef = Schema.Struct({
  driver: ProviderDriverKind,
  nativeId: Schema.NullOr(TrimmedNonEmptyString),
  strength: OrchestrationV2NativeRefStrength,
  fingerprint: Schema.optional(TrimmedNonEmptyString),
  ordinal: Schema.optional(NonNegativeInt),
});
export type OrchestrationV2ProviderRef = typeof OrchestrationV2ProviderRef.Type;

export const OrchestrationV2AppThreadLineage = Schema.Struct({
  parentThreadId: Schema.NullOr(ThreadId),
  relationshipToParent: Schema.NullOr(Schema.Literals(["fork", "subagent"])),
  rootThreadId: ThreadId,
  sideChat: Schema.optional(Schema.Boolean),
  /** On a regular fork of a side chat, the thread that supplied the side chat's context. */
  sideChatContextThreadId: Schema.optional(ThreadId),
  /** An agent step of a workflow run, which the thread's `workflowRun` names. */
  workflowStep: Schema.optional(Schema.Boolean),
  /** A subagent delegated into a project chosen for it, where it stays when its parent moves. */
  ownProject: Schema.optional(Schema.Boolean),
});
export type OrchestrationV2AppThreadLineage = typeof OrchestrationV2AppThreadLineage.Type;

export const sideChatContextThreadId = (lineage: OrchestrationV2AppThreadLineage) =>
  lineage.sideChat === true ? lineage.parentThreadId : (lineage.sideChatContextThreadId ?? null);

/**
 * Subagents and side chats live inside their parent's view, and a workflow run's agent steps
 * inside the run's, never in thread lists.
 */
export const isListedThreadLineage = (lineage: OrchestrationV2AppThreadLineage): boolean =>
  lineage.relationshipToParent !== "subagent" &&
  lineage.sideChat !== true &&
  lineage.workflowStep !== true;

export const OrchestrationV2ContextTransferType = Schema.Literals([
  "fork",
  "provider_handoff",
  "merge_back",
  "subagent_spawn",
  "subagent_result",
]);
export type OrchestrationV2ContextTransferType = typeof OrchestrationV2ContextTransferType.Type;

export const OrchestrationV2ContextSourcePoint = Schema.Struct({
  threadId: ThreadId,
  runId: Schema.optional(RunId),
  checkpointId: Schema.optional(CheckpointId),
  turnItemId: Schema.optional(TurnItemId),
  providerThreadRef: Schema.optional(OrchestrationV2ProviderRef),
  providerTurnRef: Schema.optional(OrchestrationV2ProviderRef),
});
export type OrchestrationV2ContextSourcePoint = typeof OrchestrationV2ContextSourcePoint.Type;

export const OrchestrationV2ThreadForkSourcePoint = Schema.Union([
  Schema.Struct({ type: Schema.Literal("latest_stable") }),
  Schema.Struct({ type: Schema.Literal("run"), runId: RunId }),
  Schema.Struct({ type: Schema.Literal("checkpoint"), checkpointId: CheckpointId }),
]);
export type OrchestrationV2ThreadForkSourcePoint = typeof OrchestrationV2ThreadForkSourcePoint.Type;

export const OrchestrationV2ContextTransferResolution = Schema.Union([
  Schema.Struct({
    strategy: Schema.Literal("native_fork"),
    providerThreadRef: OrchestrationV2ProviderRef,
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
export type OrchestrationV2ContextTransferResolution =
  typeof OrchestrationV2ContextTransferResolution.Type;

export const OrchestrationV2ProviderTurnTokenUsage = Schema.Struct({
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
export type OrchestrationV2ProviderTurnTokenUsage =
  typeof OrchestrationV2ProviderTurnTokenUsage.Type;

export const OrchestrationV2ContextTransfer = Schema.Struct({
  id: ContextTransferId,
  type: OrchestrationV2ContextTransferType,
  sourceThreadId: ThreadId,
  targetThreadId: ThreadId,
  sourcePoint: OrchestrationV2ContextSourcePoint,
  basePoint: Schema.NullOr(OrchestrationV2ContextSourcePoint),
  sourceProviderInstanceId: Schema.NullOr(ProviderInstanceId),
  sourceTokenUsage: Schema.optional(OrchestrationV2ProviderTurnTokenUsage),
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
  resolution: Schema.NullOr(OrchestrationV2ContextTransferResolution),
  createdBy: OrchestrationV2Actor,
  error: Schema.NullOr(Schema.String),
  createdAt: Schema.DateTimeUtc,
  updatedAt: Schema.DateTimeUtc,
  consumedAt: Schema.NullOr(Schema.DateTimeUtc),
});
export type OrchestrationV2ContextTransfer = typeof OrchestrationV2ContextTransfer.Type;

export const OrchestrationV2SessionCapabilities = Schema.Struct({
  supportsMultipleProviderThreadsPerSession: Schema.Boolean,
  supportsModelSwitchInSession: Schema.Boolean,
  supportsProviderSwitchingViaHandoff: Schema.Boolean,
  supportsRuntimeModeSwitchInSession: Schema.Boolean,
  pendingRequestsSurviveRestart: Schema.Boolean,
});
export type OrchestrationV2SessionCapabilities = typeof OrchestrationV2SessionCapabilities.Type;

export const OrchestrationV2ThreadCapabilities = Schema.Struct({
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
export type OrchestrationV2ThreadCapabilities = typeof OrchestrationV2ThreadCapabilities.Type;

export const OrchestrationV2TurnCapabilities = Schema.Struct({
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
export type OrchestrationV2TurnCapabilities = typeof OrchestrationV2TurnCapabilities.Type;

export const OrchestrationV2StreamingCapabilities = Schema.Struct({
  streamsAssistantText: Schema.Boolean,
  streamsReasoning: Schema.Boolean,
  streamsToolOutput: Schema.Boolean,
  streamsPlanText: Schema.Boolean,
  emitsMessageCompleted: Schema.Boolean,
});
export type OrchestrationV2StreamingCapabilities = typeof OrchestrationV2StreamingCapabilities.Type;

export const OrchestrationV2ToolCapabilities = Schema.Struct({
  exposesToolItemIds: Schema.Boolean,
  emitsToolStarted: Schema.Boolean,
  emitsToolCompleted: Schema.Boolean,
  emitsToolOutput: Schema.Boolean,
  supportsMcpTools: Schema.Boolean,
  supportsDynamicToolCallbacks: Schema.Boolean,
  /** The agent can mark background work it resumes from, so the thread holds as waiting. */
  supportsBackgroundWait: Schema.optional(Schema.Boolean),
});
export type OrchestrationV2ToolCapabilities = typeof OrchestrationV2ToolCapabilities.Type;

export const OrchestrationV2ApprovalCapabilities = Schema.Struct({
  supportsCommandApproval: Schema.Boolean,
  supportsFileReadApproval: Schema.Boolean,
  supportsFileChangeApproval: Schema.Boolean,
  supportsApplyPatchApproval: Schema.Boolean,
  approvalsHaveNativeRequestIds: Schema.Boolean,
  approvalCallbacksAreLiveOnly: Schema.Boolean,
  approvalsCanOriginateFromSubagents: Schema.Boolean,
});
export type OrchestrationV2ApprovalCapabilities = typeof OrchestrationV2ApprovalCapabilities.Type;

export const OrchestrationV2PlanningCapabilities = Schema.Struct({
  emitsPlanUpdated: Schema.Boolean,
  emitsTodoList: Schema.Boolean,
  emitsProposedPlan: Schema.Boolean,
  supportsStructuredQuestions: Schema.Boolean,
  planDeltasHaveItemIds: Schema.Boolean,
});
export type OrchestrationV2PlanningCapabilities = typeof OrchestrationV2PlanningCapabilities.Type;

export const OrchestrationV2SubagentCapabilities = Schema.Struct({
  supportsSubagents: Schema.Boolean,
  exposesSubagentThreadIds: Schema.Boolean,
  emitsSubagentLifecycle: Schema.Boolean,
  canWaitForSubagents: Schema.Boolean,
  canCloseSubagents: Schema.Boolean,
  canForkSubagentThread: Schema.Boolean,
});
export type OrchestrationV2SubagentCapabilities = typeof OrchestrationV2SubagentCapabilities.Type;

export const OrchestrationV2ContextCapabilities = Schema.Struct({
  acceptsSystemContext: Schema.Boolean,
  acceptsDeveloperContext: Schema.Boolean,
  acceptsSyntheticUserContext: Schema.Boolean,
  canGenerateSummaries: Schema.Boolean,
  canConsumeHandoffSummaries: Schema.Boolean,
  supportsDeltaHandoff: Schema.Boolean,
  supportsFullThreadHandoff: Schema.Boolean,
  maxRecommendedHandoffChars: Schema.NullOr(PositiveInt),
});
export type OrchestrationV2ContextCapabilities = typeof OrchestrationV2ContextCapabilities.Type;

export const OrchestrationV2CheckpointCapabilities = Schema.Struct({
  appCanCheckpointFilesystem: Schema.Boolean,
  supportsNestedCheckpointScopes: Schema.Boolean,
  providerCanRollbackConversation: Schema.Boolean,
  providerRollbackReturnsSnapshot: Schema.Boolean,
  providerCanReadConversationSnapshot: Schema.Boolean,
});
export type OrchestrationV2CheckpointCapabilities =
  typeof OrchestrationV2CheckpointCapabilities.Type;

export const OrchestrationV2RuntimePolicyCapabilities = Schema.Struct({
  enforcement: Schema.Literals(["native", "client-boundary"]),
});
export type OrchestrationV2RuntimePolicyCapabilities =
  typeof OrchestrationV2RuntimePolicyCapabilities.Type;

export const OrchestrationV2IdentityCapabilities = Schema.Struct({
  nativeThreadIds: OrchestrationV2NativeRefStrength,
  nativeTurnIds: OrchestrationV2NativeRefStrength,
  nativeItemIds: OrchestrationV2NativeRefStrength,
  nativeRequestIds: OrchestrationV2NativeRefStrength,
});
export type OrchestrationV2IdentityCapabilities = typeof OrchestrationV2IdentityCapabilities.Type;

export const OrchestrationV2ProviderCapabilities = Schema.Struct({
  sessions: OrchestrationV2SessionCapabilities,
  threads: OrchestrationV2ThreadCapabilities,
  turns: OrchestrationV2TurnCapabilities,
  streaming: OrchestrationV2StreamingCapabilities,
  tools: OrchestrationV2ToolCapabilities,
  approvals: OrchestrationV2ApprovalCapabilities,
  planning: OrchestrationV2PlanningCapabilities,
  subagents: OrchestrationV2SubagentCapabilities,
  context: OrchestrationV2ContextCapabilities,
  checkpointing: OrchestrationV2CheckpointCapabilities,
  identity: OrchestrationV2IdentityCapabilities,
  // Replay defaults old events to the weaker client-boundary guarantee.
  runtimePolicy: OrchestrationV2RuntimePolicyCapabilities.pipe(
    Schema.withDecodingDefault(Effect.succeed({ enforcement: "client-boundary" as const })),
  ),
});
export type OrchestrationV2ProviderCapabilities = typeof OrchestrationV2ProviderCapabilities.Type;

export const OrchestrationV2LimitRecovery = Schema.Struct({
  requestId: Schema.optional(CommandId),
  runId: RunId,
  resetAt: IsoDateTime,
  autoResume: Schema.Boolean,
  // A per-thread choice survives settling the parent. Request IDs rotate across retries.
  explicitResume: Schema.optional(Schema.Boolean),
  snooze: Schema.optional(Schema.Boolean),
  /** Automatic resumes of this run that a server crash cut before the provider accepted them. */
  crashedResumes: Schema.optional(NonNegativeInt),
});
export type OrchestrationV2LimitRecovery = typeof OrchestrationV2LimitRecovery.Type;

export const OrchestrationV2LimitRecoveryUpdate = Schema.Struct({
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
export type OrchestrationV2LimitRecoveryUpdate = typeof OrchestrationV2LimitRecoveryUpdate.Type;

/**
 * `openedAt` is the latest open time for recency sorting.
 * `score` is an open count that halves every two weeks, as of `scoredAt ?? openedAt`.
 * `picks` stores lowercase palette queries, newest first.
 * Times are epoch milliseconds for ranking arithmetic.
 */
export const OrchestrationV2ThreadOpens = Schema.Struct({
  openedAt: Schema.Finite,
  scoredAt: Schema.optional(Schema.Finite),
  score: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  picks: Schema.Array(
    Schema.Struct({ query: Schema.String.check(Schema.isMaxLength(32)), at: Schema.Finite }),
  ).check(Schema.isMaxLength(3)),
});
export type OrchestrationV2ThreadOpens = typeof OrchestrationV2ThreadOpens.Type;

// Open stats only rank search results, so a value this build cannot read (an
// older or newer shape) becomes null instead of failing the whole thread.
const LenientThreadOpens = Schema.NullOr(OrchestrationV2ThreadOpens).pipe(
  Schema.catchDecoding(() => Effect.succeedSome(null)),
);

const OrchestrationV2LastTitleRegeneration = Schema.Struct({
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

export { ThreadGroupId, ThreadGroupName };

export const ThreadGroupRef = Schema.Struct({
  id: ThreadGroupId,
  name: ThreadGroupName,
  icon: Schema.optional(ProjectIconOverride),
});
export type ThreadGroupRef = typeof ThreadGroupRef.Type;

// A group is joined across environments by id. A name alone can collide on unrelated machines.
// Optional `parents` stores the ancestor chain from top-level root down to immediate parent,
// supporting unlimited nesting without a separate groups table.
export const ThreadGroup = Schema.Struct({
  id: ThreadGroupId,
  name: ThreadGroupName,
  icon: Schema.optional(ProjectIconOverride),
  parents: Schema.optional(Schema.Array(ThreadGroupRef)),
});
export type ThreadGroup = typeof ThreadGroup.Type;

const iconKey = (icon: ProjectIconOverride | undefined) =>
  icon === undefined
    ? ""
    : icon.kind === "emoji"
      ? `emoji:${icon.emoji}`
      : `${icon.kind}:${icon.kind === "lucide" ? icon.name : icon.text}:${icon.color}`;

const sameThreadGroupRef = (
  a: ThreadGroupRef | null | undefined,
  b: ThreadGroupRef | null | undefined,
) => a?.id === b?.id && a?.name === b?.name && iconKey(a?.icon) === iconKey(b?.icon);

export const sameThreadGroup = (
  a: ThreadGroup | null | undefined,
  b: ThreadGroup | null | undefined,
) => {
  if (!sameThreadGroupRef(a, b)) return false;
  const aParents = a?.parents ?? [];
  const bParents = b?.parents ?? [];
  if (aParents.length !== bParents.length) return false;
  for (let i = 0; i < aParents.length; i += 1) {
    if (!sameThreadGroupRef(aParents[i], bParents[i])) return false;
  }
  return true;
};

/** Identity equality used by optimistic concurrency: checks ids, names, and ancestor ids/names while ignoring icons. */
export const sameThreadGroupIdentity = (
  a: ThreadGroup | null | undefined,
  b: ThreadGroup | null | undefined,
) => {
  if (a?.id !== b?.id || a?.name !== b?.name) return false;
  const aParents = a?.parents ?? [];
  const bParents = b?.parents ?? [];
  if (aParents.length !== bParents.length) return false;
  for (let i = 0; i < aParents.length; i += 1) {
    if (aParents[i]?.id !== bParents[i]?.id || aParents[i]?.name !== bParents[i]?.name) {
      return false;
    }
  }
  return true;
};

export const threadGroupRefOf = (group: ThreadGroupRef): ThreadGroupRef => ({
  id: group.id,
  name: group.name,
  ...(group.icon !== undefined ? { icon: group.icon } : {}),
});

/** Ordered path from top-level root group down to `group` itself. */
export const threadGroupPath = (group: ThreadGroup): readonly ThreadGroupRef[] => [
  ...(group.parents ?? []),
  threadGroupRefOf(group),
];

export const threadGroupParentId = (group: ThreadGroup | null | undefined): string | null =>
  group?.parents?.at(-1)?.id ?? null;

export const threadGroupContainsId = (
  group: ThreadGroup | null | undefined,
  groupId: string,
): boolean => {
  if (!group) return false;
  if (group.id === groupId) return true;
  return group.parents?.some((parent) => parent.id === groupId) ?? false;
};

/** True when `group.id` appears in its own `parents` or any ancestor id repeats. */
export const threadGroupHasCycle = (group: ThreadGroup): boolean => {
  const parents = group.parents;
  if (!parents || parents.length === 0) return false;
  const seen = new Set<string>([group.id]);
  for (const parent of parents) {
    if (seen.has(parent.id)) return true;
    seen.add(parent.id);
  }
  return false;
};

/** Strips empty `parents: []` so top-level groups stay wire-identical to flat groups. */
export const normalizeThreadGroup = (group: ThreadGroup): ThreadGroup => ({
  id: group.id,
  name: group.name,
  ...(group.icon !== undefined ? { icon: group.icon } : {}),
  ...(group.parents && group.parents.length > 0
    ? { parents: group.parents.map(threadGroupRefOf) }
    : {}),
});

/**
 * Serializes a thread group with an explicit `parents` array (`[]` for top-level groups) so the
 * server distinguishes ancestry-aware clients from legacy flat clients that omit `parents`.
 */
export const withExplicitThreadGroupParents = (group: ThreadGroup): ThreadGroup => {
  const normalized = normalizeThreadGroup(group);
  return {
    ...normalized,
    parents: normalized.parents ?? [],
  };
};

/**
 * Labs "T3 Captains": this thread delegates its work and speaks to the user only through
 * `message_user`. Clients hide what it writes and does from `promotedAt` on.
 */
export const ThreadCaptain = Schema.Struct({
  promotedAt: IsoDateTime,
  /** Where its work stands, in its own words, for its card in the thread lists. */
  status: Schema.optional(TrimmedNonEmptyString),
});
export type ThreadCaptain = typeof ThreadCaptain.Type;

/** When a captain took a thread over, and the lineage it goes back to. */
export const ThreadTakenOver = Schema.Struct({
  at: IsoDateTime,
  lineage: OrchestrationV2AppThreadLineage,
});
export type ThreadTakenOver = typeof ThreadTakenOver.Type;

/** A thread in a linked environment that this captain took over. It stays and runs there. */
export const OrchestrationV2LinkedThreadClaim = Schema.Struct({
  claimId: TrimmedNonEmptyString,
  environmentId: EnvironmentId,
  threadId: ThreadId,
  label: Schema.String,
  title: TrimmedNonEmptyString,
  modelSelection: ModelSelection,
});
export type OrchestrationV2LinkedThreadClaim = typeof OrchestrationV2LinkedThreadClaim.Type;

export const OrchestrationV2AppThread = Schema.Struct({
  ...OrchestrationV2CreationFields,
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
  /** Indexed by canonical PR key, independent of links since a branch alone can settle a thread. */
  settleOnMerge: Schema.optional(Schema.Record(Schema.String, Schema.Boolean)),
  branchPullRequest: Schema.optional(Schema.NullOr(ThreadLinkedPullRequest)),
  /** Issues linked to this thread; optional so pre-linking servers still decode. */
  issues: Schema.optional(Schema.Array(ThreadIssueLink)),
  activeProviderThreadId: Schema.NullOr(ProviderThreadId),
  historyOrigin: Schema.optional(OrchestrationV2ThreadHistoryOrigin),
  linkOrigin: Schema.optional(OrchestrationV2LinkOrigin),
  delegatedFrom: Schema.optional(OrchestrationV2DelegatedFrom),
  /** The thread whose agent launched this one as a thread of its own. Not on shells. */
  launchedFrom: Schema.optional(OrchestrationV2ThreadReference),
  workflowRun: Schema.optional(OrchestrationV2WorkflowOrigin),
  handoff: Schema.optional(OrchestrationV2ThreadHandoff),
  movedFrom: Schema.optional(OrchestrationV2MovedFrom),
  /** Local branches from a previous move. The original child threads stay on the source. */
  movedSubagentBranches: Schema.optional(Schema.Array(GitRefName)),
  lineage: OrchestrationV2AppThreadLineage,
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
  limitRecovery: Schema.optional(Schema.NullOr(OrchestrationV2LimitRecovery)),
  guestShare: Schema.optional(Schema.NullOr(ThreadGuestShare)),
  pinnedAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtc)),
  autoSettleDisabledAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtc)),
  pinOrderKey: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  activeOrderKey: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  activeOrderAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtc)),
  /** Absent on threads written before tags existed; read as empty. */
  tags: Schema.optional(StoredThreadTags),
  group: Schema.optional(Schema.NullOr(ThreadGroup)),
  captain: Schema.optional(Schema.NullOr(ThreadCaptain)),
  /** When this thread, or the one it was forked from, stopped being a captain. Its agent hears so once. */
  captainEndedAt: Schema.optional(Schema.NullOr(IsoDateTime)),
  /** Set while a captain runs a thread it did not start. Not on shells. */
  takenOver: Schema.optional(Schema.NullOr(ThreadTakenOver)),
  /** A captain's threads in linked environments that it did not start. Not on shells. */
  linkedThreads: Schema.optional(Schema.Array(OrchestrationV2LinkedThreadClaim)),
  /** MCP servers and skills this thread switches on or off. Absent: tools follow settings. */
  toolOverrides: Schema.optional(ThreadToolOverrides),
  /** When the last result before the latest quiet scheduled runs came in. Read only while `latestRunQuiet`. */
  lastResultAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtc)),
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
  lastTitleRegeneration: Schema.optional(Schema.NullOr(OrchestrationV2LastTitleRegeneration)),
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
export type OrchestrationV2AppThread = typeof OrchestrationV2AppThread.Type;

/** A visit changes read state only, so its event leaves the rest of the thread out. */
export const OrchestrationV2ThreadVisit = Schema.Struct({
  lastVisitedAt: OrchestrationV2AppThread.fields.lastVisitedAt,
  opens: OrchestrationV2AppThread.fields.opens,
});
export type OrchestrationV2ThreadVisit = typeof OrchestrationV2ThreadVisit.Type;

export function applyOrchestrationV2ThreadVisit<Thread extends OrchestrationV2AppThread>(
  thread: Thread,
  visit: OrchestrationV2ThreadVisit,
): Thread {
  return {
    ...thread,
    lastVisitedAt: visit.lastVisitedAt,
    ...(visit.opens === undefined ? {} : { opens: visit.opens }),
  };
}

/** A thread another agent drives: a local subagent or a task delegated from a linked environment. */
export const isDelegatedAppThread = (
  thread: Pick<OrchestrationV2AppThread, "lineage" | "delegatedFrom">,
): boolean =>
  // MCP-launched threads store `delegatedFrom: null` at runtime, so check both absent shapes.
  thread.lineage.relationshipToParent === "subagent" || thread.delegatedFrom != null;

/** Provider-native children cannot receive messages; T3 delegate_task children can. */
export function isProviderNativeSubagentThread(thread: {
  readonly lineage: Pick<OrchestrationV2AppThreadLineage, "relationshipToParent">;
  readonly creationSource: OrchestrationV2AppThread["creationSource"];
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

/** The notice of a turn whose start or end was over the checkpoint size limit. Clients show it translated. */
export const CHECKPOINT_TOO_LARGE_NOTICE =
  "Checkpoint skipped: over 256 MB of new data in a project folder. Its changes in this turn can't be shown as a diff, and a rewind may not restore it. To save checkpoints again, add large build or cache folders to .gitignore.";

interface CompactionMessageFields {
  readonly role: string;
  readonly text: string;
  readonly attachments?: ReadonlyArray<unknown> | undefined;
  readonly createdBy?: OrchestrationV2Actor | undefined;
  readonly creationSource?: OrchestrationV2CreationSource | undefined;
  readonly idleCompaction?: OrchestrationV2IdleCompaction | undefined;
}

/** A command the provider runs itself, so no agent reads or answers it. */
export function isNativeMaintenanceCommand(message: {
  readonly text: string;
  readonly attachments: ReadonlyArray<unknown>;
}): boolean {
  return (
    message.attachments.length === 0 &&
    ["/compact", "/logout"].includes(message.text.trim().toLowerCase())
  );
}

/** Whether a captain owes this message an answer: the user wrote it now, and to the agent. */
export function awaitsCaptainReply(message: {
  readonly text: string;
  readonly attachments: ReadonlyArray<unknown>;
  readonly createdBy: OrchestrationV2Actor;
  readonly scheduledTaskId?: ScheduledTaskId | undefined;
}): boolean {
  return (
    message.createdBy === "user" &&
    message.scheduledTaskId === undefined &&
    !isNativeMaintenanceCommand(message)
  );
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
    readonly createdBy: OrchestrationV2Actor;
    readonly creationSource: OrchestrationV2CreationSource;
    readonly scheduledTaskId?: ScheduledTaskId | undefined;
    readonly senderThreadId?: ThreadId | undefined;
    readonly linkedSender?: OrchestrationV2LinkedSender | undefined;
  },
  text: string,
): string {
  const agent = message.createdBy === "agent";
  const note =
    agent && message.linkedSender !== undefined
      ? `[T3 Code: the agent in T3 thread ${JSON.stringify(message.linkedSender.threadId)} on another environment ${JSON.stringify(message.linkedSender.environmentId)} sent this message, not the user. You are running on ${message.linkedSender.receiverLabel === undefined ? "the machine it was sent to" : JSON.stringify(message.linkedSender.receiverLabel)}, not on that environment.]`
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

export type OrchestrationV2GoalCommand =
  | { readonly type: "show" }
  | { readonly type: "clear" }
  | { readonly type: "pause" }
  | { readonly type: "resume" }
  | { readonly type: "set"; readonly objective: string };

/**
 * Reads a `/goal` control message. Messages with attachments are ordinary prompts.
 * Pass `driver` to also read that provider's own spellings.
 */
export function parseGoalCommand(
  message: {
    readonly text: string;
    readonly attachments?: ReadonlyArray<unknown> | undefined;
  },
  driver?: string,
): OrchestrationV2GoalCommand | null {
  if ((message.attachments?.length ?? 0) > 0) return null;
  const match = /^\/goal(?:\s+([\s\S]*))?$/u.exec(message.text.trim());
  if (match === null) return null;
  const argument = (match[1] ?? "").trim();
  // Grok Build documents `/goal status` as another way to show the goal.
  if (driver === "cursor" && argument.toLowerCase() === "status") return { type: "show" };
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
): OrchestrationV2IdleCompaction | undefined {
  if (!isCompactionCommandMessage(message)) return undefined;
  if (message.idleCompaction !== undefined) return message.idleCompaction;
  // Servers before `idleCompaction` marked their own as agent-created.
  return message.createdBy === "agent" && message.creationSource === "server"
    ? "beforeCacheExpires"
    : undefined;
}

export const OrchestrationV2RunStatus = Schema.Literals([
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
export type OrchestrationV2RunStatus = typeof OrchestrationV2RunStatus.Type;

/** A run in any of these, held in the queue or not, makes the server refuse a user-started move. */
export const ORCHESTRATION_V2_HANDOFF_BLOCKING_RUN_STATUSES = [
  "preparing",
  "queued",
  "starting",
  "running",
  "waiting",
] as const satisfies ReadonlyArray<OrchestrationV2RunStatus>;

export const OrchestrationV2DelegatedCompletionTaskDeliveryState = Schema.Literals([
  "pending",
  "claimed",
  "acknowledged",
  "delivered",
  "disposed",
]);
export type OrchestrationV2DelegatedCompletionTaskDeliveryState =
  typeof OrchestrationV2DelegatedCompletionTaskDeliveryState.Type;

export const OrchestrationV2DelegatedCompletionTaskDelivery = Schema.Struct({
  state: OrchestrationV2DelegatedCompletionTaskDeliveryState,
  observedByRunId: Schema.NullOr(RunId),
  /** Another task is delivering this answer. This task can take over if that wake is cancelled. */
  sharedRemoteResult: Schema.optional(Schema.Literal(true)),
});
export type OrchestrationV2DelegatedCompletionTaskDelivery =
  typeof OrchestrationV2DelegatedCompletionTaskDelivery.Type;

export const OrchestrationV2DelegatedCompletionDelivery = Schema.Struct({
  generation: PositiveInt,
  messageId: MessageId,
  taskIds: Schema.Array(NodeId),
});
export type OrchestrationV2DelegatedCompletionDelivery =
  typeof OrchestrationV2DelegatedCompletionDelivery.Type;

export const OrchestrationV2DelegatedCompletionCohort = Schema.Struct({
  disposition: Schema.Literals(["open", "stopped", "disposed"]),
  /** Reopened for a follow-up after a Stop; the tasks that Stop interrupted still need the Stop note. */
  reopenedAfterStop: Schema.optionalKey(Schema.Literal(true)),
  nextGeneration: PositiveInt,
  delivery: Schema.NullOr(OrchestrationV2DelegatedCompletionDelivery),
});
export type OrchestrationV2DelegatedCompletionCohort =
  typeof OrchestrationV2DelegatedCompletionCohort.Type;

export const OrchestrationV2RestartCancelledBackgroundWork = Schema.Struct({
  kind: Schema.Literals(["subagent", "shell", "monitor", "task"]),
  label: TrimmedNonEmptyString,
  id: Schema.optional(TrimmedNonEmptyString),
  /** The agent was waiting on this work, so its restart note wakes the agent even for a shell. */
  awaited: Schema.optional(Schema.Literal(true)),
  /** The run that started this work, which can be earlier than the run this note is recorded on. */
  runId: Schema.optional(RunId),
});
export type OrchestrationV2RestartCancelledBackgroundWork =
  typeof OrchestrationV2RestartCancelledBackgroundWork.Type;

export const OrchestrationV2RunBackgroundWorkCancelled = Schema.Struct({
  runId: RunId,
  restartCancelledBackgroundWork: Schema.Array(OrchestrationV2RestartCancelledBackgroundWork),
});
export type OrchestrationV2RunBackgroundWorkCancelled =
  typeof OrchestrationV2RunBackgroundWorkCancelled.Type;

const WorktreeLaunchStrategy = Schema.Struct({
  type: Schema.Literal("worktree"),
  baseRef: GitRefName,
  branch: Schema.optional(GitRefName),
  startFromOrigin: Schema.optional(Schema.Boolean),
  repositories: Schema.optional(
    Schema.Array(Schema.Struct({ path: NonBlankString }))
      .check(Schema.isMaxLength(PROJECT_TRACKED_FOLDERS_MAX))
      .annotate({
        description: "Tracked Git folders to give a worktree. Default: all, or none above 8.",
      }),
  ),
  /** `repositories` were picked for an agent that could not name them: a discovered one that fails is skipped. */
  discoveredOptional: Schema.optional(Schema.Boolean),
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
export const OrchestrationV2ThreadLaunchWorkspaceStrategy = Schema.Union([
  ...ExistingWorkspaceLaunchStrategies,
  WorktreeLaunchStrategy,
]);
export type OrchestrationV2ThreadLaunchWorkspaceStrategy =
  typeof OrchestrationV2ThreadLaunchWorkspaceStrategy.Type;

export const ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE = "workspace_preparation_failed";
export const SKILL_REQUIRES_NEW_TURN_CODE = "skill_requires_new_turn";
/** On a failed run or a rejected command: background work blocks it until the user presses Stop. */
export const ORCHESTRATION_V2_BACKGROUND_WORK_RUNNING_CODE = "background_work_running";

/** What a run returned as data: a value the server accepted against the run's `outputSchema`. */
export const OrchestrationV2RunOutput = Schema.Struct({
  value: Schema.Json,
  // A string, not a DateTime: the run's JSON form only converts its own top-level dates.
  submittedAt: IsoDateTime,
});
export type OrchestrationV2RunOutput = typeof OrchestrationV2RunOutput.Type;

export const OrchestrationV2Run = Schema.Struct({
  id: RunId,
  threadId: ThreadId,
  ordinal: PositiveInt,
  providerInstanceId: ProviderInstanceId,
  modelSelection: ModelSelection,
  providerThreadId: Schema.NullOr(ProviderThreadId),
  userMessageId: MessageId,
  rootNodeId: Schema.NullOr(NodeId),
  activeAttemptId: Schema.NullOr(RunAttemptId),
  status: OrchestrationV2RunStatus,
  queuePosition: Schema.optional(Schema.NullOr(PositiveInt)),
  queueHeld: Schema.optional(Schema.Boolean),
  /** The sender asked for a separate turn; it holds back later auto sends only once it has waited a while. */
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
    Schema.Array(OrchestrationV2RestartCancelledBackgroundWork),
  ),
  /** A restart cut this continuation after its agent had acted, so the agent knows the lost work it was told of. */
  restartNoteRead: Schema.optional(Schema.Literal(true)),
  sourcePlanRef: Schema.optional(
    Schema.Struct({
      threadId: ThreadId,
      planId: PlanId,
    }),
  ),
  delegatedCompletion: Schema.optional(OrchestrationV2DelegatedCompletionCohort),
  workspacePreparation: Schema.optional(OrchestrationV2ThreadLaunchWorkspaceStrategy),
  /** Starts a new provider conversation; earlier runs stay visible but never reach the provider. */
  freshContext: Schema.optional(Schema.Boolean),
  /** The JSON Schema of the result this run was asked to return as data. */
  outputSchema: Schema.optional(Schema.Record(Schema.String, Schema.Json)),
  /**
   * Its own field, written by its own event: lifecycle writers hold a copy of the run from when
   * the turn started, and their updates must not put an unanswered run back.
   */
  output: Schema.optional(OrchestrationV2RunOutput),
  /** The run ended on tool calls the provider blocked without asking the user. */
  permissionDenied: Schema.optional(Schema.Literal(true)),
});
export type OrchestrationV2Run = typeof OrchestrationV2Run.Type;

export const OrchestrationV2RunOutputSubmitted = Schema.Struct({
  runId: RunId,
  output: OrchestrationV2RunOutput,
});
export type OrchestrationV2RunOutputSubmitted = typeof OrchestrationV2RunOutputSubmitted.Type;

export function orchestrationV2RunWorkStartedAt(
  run: Pick<OrchestrationV2Run, "workStartedAt" | "startedAt" | "requestedAt">,
): OrchestrationV2Run["requestedAt"] {
  return run.workStartedAt ?? run.startedAt ?? run.requestedAt;
}

export const OrchestrationV2RunAttempt = Schema.Struct({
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
export type OrchestrationV2RunAttempt = typeof OrchestrationV2RunAttempt.Type;

export const OrchestrationV2ExecutionNode = Schema.Struct({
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
  nativeItemRef: Schema.NullOr(OrchestrationV2ProviderRef),
  runtimeRequestId: Schema.NullOr(RuntimeRequestId),
  checkpointScopeId: Schema.NullOr(CheckpointScopeId),
  startedAt: Schema.NullOr(Schema.DateTimeUtc),
  completedAt: Schema.NullOr(Schema.DateTimeUtc),
});
export type OrchestrationV2ExecutionNode = typeof OrchestrationV2ExecutionNode.Type;

/** Append-only: phases discovered at runtime join when they start. */
export const OrchestrationV2WorkflowPhase = Schema.Struct({
  index: NonNegativeInt,
  title: TrimmedNonEmptyString,
});
export type OrchestrationV2WorkflowPhase = typeof OrchestrationV2WorkflowPhase.Type;

/** Nested timestamps use epoch milliseconds; only top-level DateTimeUtc fields are remapped for JSON. */
export const OrchestrationV2WorkflowAgent = Schema.Struct({
  index: NonNegativeInt,
  label: TrimmedNonEmptyString,
  agentId: Schema.optional(TrimmedNonEmptyString),
  childThreadId: Schema.optional(ThreadId),
  state: Schema.Literals(["queued", "running", "completed", "failed"]),
  /** With `failed`: the run's stop ended this member. A flag, not a state, so clients that predate it still decode the member. */
  stopped: Schema.optional(Schema.Boolean),
  /** A resumed run reused the answer this member recorded in an earlier run; it did not run again. */
  cached: Schema.optional(Schema.Boolean),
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
export type OrchestrationV2WorkflowAgent = typeof OrchestrationV2WorkflowAgent.Type;

export const OrchestrationV2WorkflowRunHandles = Schema.Struct({
  runId: Schema.optional(TrimmedNonEmptyString),
  transcriptDir: Schema.optional(TrimmedNonEmptyString),
  scriptPath: Schema.optional(TrimmedNonEmptyString),
});
export type OrchestrationV2WorkflowRunHandles = typeof OrchestrationV2WorkflowRunHandles.Type;

export const OrchestrationV2SubagentWorkflow = Schema.Struct({
  name: Schema.optional(TrimmedNonEmptyString),
  runHandles: Schema.optional(OrchestrationV2WorkflowRunHandles),
  phases: Schema.Array(OrchestrationV2WorkflowPhase),
  agents: Schema.Array(OrchestrationV2WorkflowAgent),
  totalTokens: Schema.optional(NonNegativeInt),
  toolCalls: Schema.optional(NonNegativeInt),
  durationMs: Schema.optional(NonNegativeInt),
});
export type OrchestrationV2SubagentWorkflow = typeof OrchestrationV2SubagentWorkflow.Type;

/**
 * Wire-only, for clients that opted in with `acceptDedupedBodies` or `dedupeBodies=1`: the field
 * was blanked because an earlier record on the same response or stream holds the same value.
 * Restore with `@t3tools/shared/orchestrationV2DedupedBodies`; never store or forward a marked
 * value. Clients restore only these fields, so blanking another field needs a new opt-in.
 */
const DedupedBodyMarker = Schema.optionalKey(Schema.Literal(true));

/**
 * Where an app-owned task runs when it runs in a linked environment instead
 * of in a child thread here: that environment and the ordinary thread it runs
 * as there. Such a task has no `childThreadId`.
 */
export const OrchestrationV2RemoteTaskChild = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  label: Schema.String,
  /** The title it launched with there; absent on tasks recorded before it was kept. */
  title: Schema.optional(Schema.String),
  /** The run there that carries the task; absent on tasks recorded before it was kept. */
  runId: Schema.optional(RunId),
  /** The takeover this task belongs to. Once the captain no longer holds it, the task is inert. */
  claimId: Schema.optional(TrimmedNonEmptyString),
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
export type OrchestrationV2RemoteTaskChild = typeof OrchestrationV2RemoteTaskChild.Type;

export const OrchestrationV2Subagent = Schema.Struct({
  id: NodeId,
  threadId: ThreadId,
  runId: Schema.NullOr(RunId),
  parentNodeId: NodeId,
  origin: Schema.Literals(["provider_native", "app_owned"]),
  createdBy: OrchestrationV2Actor,
  driver: ProviderDriverKind,
  providerInstanceId: ProviderInstanceId,
  providerThreadId: Schema.NullOr(ProviderThreadId),
  childThreadId: Schema.NullOr(ThreadId),
  remoteChild: Schema.optional(OrchestrationV2RemoteTaskChild),
  /** The remote run that answered this task, even if other sends joined that run. */
  remoteResultRunId: Schema.optional(RunId),
  nativeTaskRef: Schema.NullOr(OrchestrationV2ProviderRef),
  prompt: Schema.String,
  title: Schema.NullOr(Schema.String),
  model: Schema.NullOr(Schema.String),
  modelSelection: Schema.optional(ModelSelection),
  executedModel: Schema.optional(Schema.String),
  completionWake: Schema.optional(Schema.Literals(["always", "settled_only"])),
  completionDelivery: Schema.optional(OrchestrationV2DelegatedCompletionTaskDelivery),
  // The run whose unfinished task was cancelled, committed with its Stop.
  cancelledRunId: Schema.optional(RunId),
  /** Questions a linked task left open when its run ended. Their answers start new work. */
  openQuestionRequestIds: Schema.optional(Schema.Array(RuntimeRequestId)),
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
  /**
   * An `idle` provider-native child that is still alive and waits to be woken, such as an
   * Antigravity swarm worker on `swarm_wait`. It stays `idle` so it holds neither its run nor its
   * thread open; clients show it as waiting.
   */
  parked: Schema.optional(Schema.Literal(true)),
  progress: Schema.optional(Schema.String),
  workflow: Schema.optional(OrchestrationV2SubagentWorkflow),
  result: Schema.NullOr(Schema.String),
  startedAt: Schema.NullOr(Schema.DateTimeUtc),
  completedAt: Schema.NullOr(Schema.DateTimeUtc),
  updatedAt: Schema.DateTimeUtc,
  /** Omitted or preview-compacted on the wire by body deduplication or `compactItemBodies` (non-failed settled records); a matching `subagent` turn item can fetch full detail via `getTurnItem`. */
  promptOmitted: DedupedBodyMarker,
  resultOmitted: DedupedBodyMarker,
});
export type OrchestrationV2Subagent = typeof OrchestrationV2Subagent.Type;

/** The status to show for a subagent: a parked child reads as waiting, not as finished. */
export function orchestrationV2SubagentDisplayStatus(
  subagent: Pick<OrchestrationV2Subagent, "status" | "parked">,
): OrchestrationV2Subagent["status"] {
  return subagent.status === "idle" && subagent.parked === true ? "waiting" : subagent.status;
}

const NATIVE_SUBAGENT_STOP_DRIVERS: ReadonlySet<string> = new Set(["claudeAgent", "githubCopilot"]);

/** Whether the agent that started this subagent can stop it alone, leaving its own turn running. */
export const canStopNativeSubagent = (
  subagent: Pick<OrchestrationV2Subagent, "origin" | "driver" | "runId" | "nativeTaskRef">,
) =>
  subagent.origin === "provider_native" &&
  NATIVE_SUBAGENT_STOP_DRIVERS.has(subagent.driver) &&
  subagent.runId !== null &&
  subagent.nativeTaskRef?.strength === "strong" &&
  subagent.nativeTaskRef.nativeId !== null;

export function isOrchestrationV2WorkActive(
  status: OrchestrationV2ExecutionNode["status"],
): boolean {
  return status === "pending" || status === "running" || status === "waiting";
}

export const OrchestrationV2CheckpointScope = Schema.Struct({
  id: CheckpointScopeId,
  threadId: ThreadId,
  runId: Schema.NullOr(RunId),
  nodeId: NodeId,
  parentScopeId: Schema.NullOr(CheckpointScopeId),
  providerThreadId: Schema.NullOr(ProviderThreadId),
  kind: Schema.Literals(["root_run", "subagent", "tool", "provider_thread", "manual"]),
  ordinalWithinParent: NonNegativeInt,
  advancesAppRunCount: Schema.Boolean,
  cwd: NonBlankString,
  /** Repository scopes: the folder's display name. */
  label: Schema.optionalKey(TrimmedNonEmptyString),
  /**
   * Set on a repository scope: one tracked Git folder the thread reaches, a child of the root
   * scope, holding the tracked path (it stays the same when `cwd` moves). Such a scope uses kind
   * `manual`, because clients already released reject a kind they do not know.
   */
  repositoryPath: Schema.optionalKey(NonBlankString),
  createdAt: Schema.DateTimeUtc,
});
export type OrchestrationV2CheckpointScope = typeof OrchestrationV2CheckpointScope.Type;

export const OrchestrationV2ProviderSession = Schema.Struct({
  id: ProviderSessionId,
  driver: ProviderDriverKind,
  providerInstanceId: ProviderInstanceId,
  status: Schema.Literals(["starting", "ready", "running", "waiting", "stopped", "error"]),
  cwd: TrimmedNonEmptyString,
  model: Schema.NullOr(TrimmedNonEmptyString),
  capabilities: OrchestrationV2ProviderCapabilities,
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
export type OrchestrationV2ProviderSession = typeof OrchestrationV2ProviderSession.Type;

export const OrchestrationV2ProviderSessionDetached = Schema.Struct({
  providerSessionId: ProviderSessionId,
  detachedAt: Schema.DateTimeUtc,
  reason: Schema.optional(Schema.String),
});
export type OrchestrationV2ProviderSessionDetached =
  typeof OrchestrationV2ProviderSessionDetached.Type;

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

export const OrchestrationV2PendingBackgroundTask = kindUnionWithFallback(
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
  ({ taskId, runId, description, parentTaskId }) => ({
    taskId,
    ...(runId === undefined ? {} : { runId }),
    ...(description === undefined ? {} : { description }),
    ...(parentTaskId === undefined ? {} : { parentTaskId }),
    kind: "background_task",
  }),
);
export type OrchestrationV2PendingBackgroundTask = typeof OrchestrationV2PendingBackgroundTask.Type;

export const OrchestrationV2ProviderThreadNativeMetadata = Schema.Struct({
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
  /** Digests of the T3 instructions already in this native conversation's history. */
  deliveredInstructions: Schema.optional(
    Schema.Struct({
      nativeThreadId: TrimmedNonEmptyString,
      instructions: Schema.optional(Schema.String),
      runtimeInstructions: Schema.optional(Schema.String),
    }),
  ),
});
export type OrchestrationV2ProviderThreadNativeMetadata =
  typeof OrchestrationV2ProviderThreadNativeMetadata.Type;

export const OrchestrationV2ProviderGoalStatus = Schema.Literals([
  "active",
  "paused",
  "blocked",
  "usage_limited",
  "budget_limited",
  "complete",
]);
export type OrchestrationV2ProviderGoalStatus = typeof OrchestrationV2ProviderGoalStatus.Type;

export const OrchestrationV2ProviderGoal = Schema.Struct({
  objective: TrimmedNonEmptyString,
  status: OrchestrationV2ProviderGoalStatus,
  /** Tells a watch this goal started from an older one; absent when the provider does not say. */
  startedAt: Schema.optional(IsoDateTime),
  resumeOnWake: Schema.optional(Schema.Literal(true)),
  tokensUsed: Schema.optional(NonNegativeInt),
  tokenBudget: Schema.optional(Schema.NullOr(NonNegativeInt)),
  timeUsedSeconds: Schema.optional(NonNegativeInt),
  checks: Schema.optional(NonNegativeInt),
  lastCheck: Schema.optional(Schema.String),
});
export type OrchestrationV2ProviderGoal = typeof OrchestrationV2ProviderGoal.Type;

export const OrchestrationV2ProviderThread = Schema.Struct({
  id: ProviderThreadId,
  driver: ProviderDriverKind,
  providerInstanceId: ProviderInstanceId,
  providerSessionId: Schema.NullOr(ProviderSessionId),
  appThreadId: Schema.NullOr(ThreadId),
  ownerNodeId: Schema.NullOr(NodeId),
  nativeThreadRef: Schema.NullOr(OrchestrationV2ProviderRef),
  nativeConversationHeadRef: Schema.NullOr(OrchestrationV2ProviderRef),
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
  pendingBackgroundTasks: Schema.optional(Schema.Array(OrchestrationV2PendingBackgroundTask)).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  /**
   * The last rollback left this work running, and no turn has started since. Without it, a
   * rollback's leftover roster is dead.
   */
  rollbackKeptBackgroundWork: Schema.optionalKey(Schema.Literal(true)),
  contextUsage: Schema.optional(Schema.NullOr(ThreadTokenUsageSnapshot)).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  nativeMetadata: Schema.optional(Schema.NullOr(OrchestrationV2ProviderThreadNativeMetadata)).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  goal: Schema.optional(Schema.NullOr(OrchestrationV2ProviderGoal)).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  createdAt: Schema.DateTimeUtc,
  updatedAt: Schema.DateTimeUtc,
});
export type OrchestrationV2ProviderThread = typeof OrchestrationV2ProviderThread.Type;

export const OrchestrationV2HistoricalMessage = Schema.Struct({
  role: Schema.Literals(["user", "assistant"]),
  text: Schema.String,
  runStatus: Schema.optional(Schema.String),
  usageLimitResume: Schema.optional(Schema.Boolean),
  /** An agent or scheduled task supplied this user-role prompt. */
  automatedPrompt: Schema.optional(Schema.Boolean),
  /** Set when the text is a compaction command: false when it was sent with attachments. */
  compactionCommand: Schema.optional(Schema.Boolean),
  /** What the user attached to the message, kept apart from `text` so it can be left out alone. */
  attachedComments: Schema.optional(Schema.String),
  attachedExcerpts: Schema.optional(Schema.String),
  threadId: ThreadId,
  runId: Schema.NullOr(RunId),
  itemId: TurnItemId,
  providerThreadId: Schema.NullOr(ProviderThreadId),
  status: Schema.String,
  kind: Schema.String,
});
export type OrchestrationV2HistoricalMessage = typeof OrchestrationV2HistoricalMessage.Type;

export const OrchestrationV2ContextHandoff = Schema.Struct({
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
      messages: Schema.Array(OrchestrationV2HistoricalMessage),
      coverage: Schema.String,
      omittedItems: NonNegativeInt,
      omittedItemIds: Schema.optional(Schema.Array(TurnItemId)),
      /**
       * Tool items too old to fit, counted in `omittedItems` but not listed by ID: every item of
       * the run through this ordinal is covered. A restarted run can gain later ones.
       */
      omittedRuns: Schema.optional(
        Schema.Array(Schema.Struct({ runId: RunId, throughOrdinal: Schema.Number })),
      ),
    }),
  ),
  delivery: Schema.optional(
    Schema.Struct({
      nativeThreadId: Schema.String,
      status: Schema.Literals(["pending", "injected", "inline"]),
      runId: Schema.optional(RunId),
      itemIds: Schema.Array(TurnItemId),
      /** Items delivery dropped on top of `history.omittedItemIds`; older records repeat those here. */
      omittedItemIds: Schema.optional(Schema.Array(TurnItemId)),
    }),
  ),
  /** Set only on stored events: `summaryText` and `history` are left out and the projection keeps its own. */
  bodyOmitted: Schema.optional(Schema.Literal(true)),
  detailInTurnItem: Schema.optional(Schema.Literal(true)),
  createdByProviderInstanceId: Schema.NullOr(ProviderInstanceId),
  createdAt: Schema.DateTimeUtc,
  updatedAt: Schema.DateTimeUtc,
});
export type OrchestrationV2ContextHandoff = typeof OrchestrationV2ContextHandoff.Type;

export const OrchestrationV2ProviderTurn = Schema.Struct({
  id: ProviderTurnId,
  providerThreadId: ProviderThreadId,
  nodeId: NodeId,
  runAttemptId: Schema.NullOr(RunAttemptId),
  nativeTurnRef: Schema.NullOr(OrchestrationV2ProviderRef),
  /** The native session that held this turn, when a provider can move a thread between sessions. */
  nativeThreadRef: Schema.optional(OrchestrationV2ProviderRef),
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
  tokenUsage: Schema.optional(OrchestrationV2ProviderTurnTokenUsage),
  turnTokenUsage: Schema.optional(TurnTokenUsage),
  /** The model the provider reported running this turn's root agent, which can differ from the requested one. */
  model: Schema.optional(TrimmedNonEmptyString),
  /** True when the provider dropped this turn's request before persisting it to native history. */
  promptDropped: Schema.optional(Schema.Literal(true)),
  /** True when the provider ran a command in place of the prompt, so pending history and files are still owed. */
  contextDeferred: Schema.optional(Schema.Literal(true)),
});
export type OrchestrationV2ProviderTurn = typeof OrchestrationV2ProviderTurn.Type;

export function isDeliveredProviderTurn(
  turn: Pick<OrchestrationV2ProviderTurn, "promptDropped">,
): boolean {
  return turn.promptDropped !== true;
}

/** Codex goals can span multiple native turns within one attempt. */
export function latestProviderTurnForAttempt<
  Turn extends Pick<OrchestrationV2ProviderTurn, "runAttemptId" | "ordinal">,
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
    OrchestrationV2ProviderThread,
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

export const OrchestrationV2RuntimeRequest = Schema.Struct({
  id: RuntimeRequestId,
  nodeId: NodeId,
  providerTurnId: Schema.NullOr(ProviderTurnId),
  nativeRequestRef: Schema.NullOr(OrchestrationV2ProviderRef),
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
export type OrchestrationV2RuntimeRequest = typeof OrchestrationV2RuntimeRequest.Type;

/** Live questions a running provider turn waits on. A message steered into that turn never reaches them. */
export function liveQuestionRequestIds(projection: {
  readonly runtimeRequests: ReadonlyArray<OrchestrationV2RuntimeRequest>;
  readonly providerTurns: ReadonlyArray<Pick<OrchestrationV2ProviderTurn, "id" | "status">>;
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
const CommandNotificationSource = Schema.Struct({
  kind: Schema.Literal("command"),
  commandCount: Schema.optional(PositiveInt),
});
const OrchestrationV2NotificationOutcome = Schema.Literals([
  "completed",
  "failed",
  "cancelled",
  "updated",
  "unknown",
]);
/** One pull request's part of a wake, which stands alone once the others are outdated. */
const PullRequestWakeSection = Schema.Struct({
  text: Schema.String,
  outcome: OrchestrationV2NotificationOutcome,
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
export const OrchestrationV2NotificationSource = kindUnionWithFallback(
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
    Schema.Struct({
      ...CommandNotificationSource.fields,
      kind: Schema.Literal("background_command").transform("command"),
    }),
    SubagentNotificationSource,
    CommandNotificationSource,
    Schema.Struct({
      kind: Schema.Literal("monitor"),
      pullRequest: Schema.optional(MonitorPullRequestStamp),
      /** A snapshot of failing checks can replace an earlier queued one for this head. */
      failureBatch: Schema.optional(Schema.Literal(true)),
      /** Only for an approval-only notice. Keep the bounded list so later scans can extend it while queued. */
      approvalBatch: Schema.optional(
        Schema.Struct({
          total: PositiveInt,
          lines: Schema.Array(Schema.String),
        }),
      ),
      /** The other pull requests one wake covers; outdated ones leave it before it starts. */
      otherPullRequests: Schema.optional(Schema.Array(MonitorPullRequestStamp)),
    }),
    Schema.Struct({ kind: Schema.Literal("background_task") }),
    Schema.Struct({
      kind: Schema.Literal("system"),
      launchedThreadId: Schema.optional(ThreadId),
    }),
  ],
  (kind) => Schema.Struct({ kind }),
  () => ({ kind: "background_task" }),
);
export type OrchestrationV2NotificationSource = typeof OrchestrationV2NotificationSource.Type;

export const OrchestrationV2Notification = Schema.Struct({
  source: OrchestrationV2NotificationSource,
  sourceRunId: Schema.optional(RunId),
  outcome: OrchestrationV2NotificationOutcome,
  summary: TrimmedNonEmptyString,
  detail: Schema.optional(Schema.String),
  /** The threads it is about, when `source` does not name one child thread here. */
  threads: Schema.optional(Schema.Array(OrchestrationV2ThreadReference)),
});
export type OrchestrationV2Notification = typeof OrchestrationV2Notification.Type;

/** Why T3 Code compacted a thread on its own, on the `/compact` it sent. */
export const OrchestrationV2IdleCompaction = Schema.Literals(["beforeCacheExpires", "onReturn"]);
export type OrchestrationV2IdleCompaction = typeof OrchestrationV2IdleCompaction.Type;

/**
 * The pixel sizes of local images an assistant message embeds, keyed by the normalized markdown
 * destination, read once the message finished. Clients size image placeholders from them before
 * each file's asset URL arrives, so the timeline does not jump as images resolve.
 */
export const OrchestrationV2MessageMediaSizes = Schema.Record(Schema.String, AssetImageDimensions);
export type OrchestrationV2MessageMediaSizes = typeof OrchestrationV2MessageMediaSizes.Type;

export const OrchestrationV2ConversationMessage = Schema.Struct({
  notification: Schema.optional(OrchestrationV2Notification),
  ...OrchestrationV2CreationFields,
  scheduledTaskId: Schema.optional(ScheduledTaskId),
  /** A message that named no model; it runs on the thread's selection at start. */
  followsThreadSelection: Schema.optional(Schema.Literal(true)),
  senderThreadId: Schema.optional(ThreadId),
  linkedSender: Schema.optional(OrchestrationV2LinkedSender),
  idleCompaction: Schema.optional(OrchestrationV2IdleCompaction),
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
  mediaSizes: Schema.optional(OrchestrationV2MessageMediaSizes),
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
  /** The fresh scheduled session whose question this message answers, which it continues. */
  askingProviderThreadId: Schema.optional(ProviderThreadId),
});
export type OrchestrationV2ConversationMessage = typeof OrchestrationV2ConversationMessage.Type;

export const OrchestrationV2PlanStep = Schema.Struct({
  id: TrimmedNonEmptyString,
  text: TrimmedNonEmptyString,
  status: Schema.Literals(["pending", "running", "completed"]),
  durationAnchorAt: Schema.optional(IsoDateTime),
  durationMs: Schema.optional(NonNegativeInt),
});
export type OrchestrationV2PlanStep = typeof OrchestrationV2PlanStep.Type;

export const OrchestrationV2UserInputQuestion = Schema.Struct({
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
  maxSelections: Schema.optional(PositiveInt),
  allowCustomAnswer: Schema.optional(Schema.Boolean),
  initialAnswer: Schema.optional(Schema.String),
  required: Schema.optional(Schema.Boolean),
});
export type OrchestrationV2UserInputQuestion = typeof OrchestrationV2UserInputQuestion.Type;

const OrchestrationV2PlanArtifactBaseFields = {
  id: PlanId,
  threadId: ThreadId,
  runId: Schema.NullOr(RunId),
  nodeId: NodeId,
  status: Schema.Literals(["draft", "active", "completed", "superseded"]),
  detailInTurnItem: Schema.optional(Schema.Literal(true)),
} as const;

export const OrchestrationV2PlanArtifact = Schema.Union([
  Schema.Struct({
    ...OrchestrationV2PlanArtifactBaseFields,
    kind: Schema.Literal("proposed_plan"),
    markdown: Schema.String,
  }),
  Schema.Struct({
    ...OrchestrationV2PlanArtifactBaseFields,
    kind: Schema.Literal("todo_list"),
    steps: Schema.Array(OrchestrationV2PlanStep),
    explanation: Schema.optional(Schema.String),
    /** The run that sent the latest update; a later turn can update a list another run wrote. */
    reportedByRunId: Schema.optional(RunId),
  }),
]);
export type OrchestrationV2PlanArtifact = typeof OrchestrationV2PlanArtifact.Type;

export const OrchestrationV2CheckpointFileSummary = Schema.Struct({
  // Exact, as git reports it: file names may start or end with whitespace.
  path: Schema.NonEmptyString,
  kind: TrimmedNonEmptyString,
  additions: NonNegativeInt,
  deletions: NonNegativeInt,
});
export type OrchestrationV2CheckpointFileSummary = typeof OrchestrationV2CheckpointFileSummary.Type;

/** Sent only when the wire carries a prefix of `files`; the totals cover the full list. */
export const OrchestrationV2CheckpointFileTotals = Schema.Struct({
  count: NonNegativeInt,
  additions: NonNegativeInt,
  deletions: NonNegativeInt,
});
export type OrchestrationV2CheckpointFileTotals = typeof OrchestrationV2CheckpointFileTotals.Type;

export const OrchestrationV2Checkpoint = Schema.Struct({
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
  files: Schema.Array(OrchestrationV2CheckpointFileSummary),
  filesTotal: Schema.optionalKey(OrchestrationV2CheckpointFileTotals),
  capturedAt: Schema.DateTimeUtc,
});
export type OrchestrationV2Checkpoint = typeof OrchestrationV2Checkpoint.Type;

/** A baseline materialized by a later run has no snapshot attributable to the kept run. */
export function isIntermediateCheckpointBaseline(
  checkpoint: Pick<OrchestrationV2Checkpoint, "appRunOrdinal" | "ordinalWithinScope" | "runId">,
): boolean {
  return (
    checkpoint.appRunOrdinal === null &&
    checkpoint.runId === null &&
    checkpoint.ordinalWithinScope > 0
  );
}

export function findProviderHandoffAtRewindBoundary(
  providerThread: OrchestrationV2ProviderThread,
  predecessor: OrchestrationV2Run | undefined,
  handoffs: ReadonlyArray<OrchestrationV2ContextHandoff>,
): OrchestrationV2ContextHandoff | undefined {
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
  Checkpoint extends Pick<OrchestrationV2Checkpoint, "ordinalWithinScope" | "runId" | "status">,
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

export const OrchestrationV2CheckpointRollbackRequest = Schema.Struct({
  scopeId: CheckpointScopeId,
  checkpointId: CheckpointId,
  requestedAt: Schema.DateTimeUtc,
});
export type OrchestrationV2CheckpointRollbackRequest =
  typeof OrchestrationV2CheckpointRollbackRequest.Type;

export class OrchestrationV2CheckpointUnavailableError extends Schema.TaggedError<OrchestrationV2CheckpointUnavailableError>()(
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

export const OrchestrationV2TurnItemStatus = Schema.Literals([
  "idle",
  "pending",
  "running",
  "waiting",
  "completed",
  "failed",
  "cancelled",
  "interrupted",
]);

export type OrchestrationV2TurnItemStatus = typeof OrchestrationV2TurnItemStatus.Type;

export const OrchestrationV2FileOperation = Schema.Literals(["create", "edit", "delete", "move"]);

export const OrchestrationV2FileChangeDetail = Schema.Struct({
  operation: TrimmedNonEmptyString,
  path: TrimmedNonEmptyString,
  oldPath: Schema.optional(TrimmedNonEmptyString),
  fileType: Schema.optional(TrimmedNonEmptyString),
  mimeType: Schema.optional(TrimmedNonEmptyString),
});
export type OrchestrationV2FileChangeDetail = typeof OrchestrationV2FileChangeDetail.Type;

export const OrchestrationV2ProviderFailureClass = Schema.Literals([
  "usage_limit",
  "provider_error",
  "transport_error",
  "permission_error",
  "validation_error",
  "unknown",
]);
export type OrchestrationV2ProviderFailureClass = typeof OrchestrationV2ProviderFailureClass.Type;

const OrchestrationV2ProviderFailureMessage = TrimmedNonEmptyString.check(
  Schema.isMaxLength(4_096),
);
const OrchestrationV2ProviderFailureCode = TrimmedNonEmptyString.check(Schema.isMaxLength(128));

export const GoogleAccountVerificationUrl = TrimmedNonEmptyString.check(
  Schema.isMaxLength(4_096),
  Schema.isPattern(
    /^https:\/\/accounts\.google\.com\/(?:v3\/)?signin\/continue\?[^\s\p{Cc}\\#]+$/u,
  ),
);

/** Producers must redact credentials from diagnostic text before construction. */
export const OrchestrationV2ProviderFailure = Schema.Struct({
  class: OrchestrationV2ProviderFailureClass,
  message: OrchestrationV2ProviderFailureMessage,
  code: Schema.NullOr(OrchestrationV2ProviderFailureCode),
  retryable: Schema.NullOr(Schema.Boolean),
  resetAt: Schema.optional(Schema.NullOr(IsoDateTime)),
  verificationUrl: Schema.optionalKey(GoogleAccountVerificationUrl),
});
export type OrchestrationV2ProviderFailure = typeof OrchestrationV2ProviderFailure.Type;

export const OrchestrationV2ProviderRetry = Schema.Struct({
  attempt: PositiveInt,
  maxAttempts: Schema.NullOr(PositiveInt),
  retryDelayMs: Schema.NullOr(NonNegativeInt),
});
export type OrchestrationV2ProviderRetry = typeof OrchestrationV2ProviderRetry.Type;

export const OrchestrationV2UserMessageInputIntent = Schema.Literals([
  "turn_start",
  "queued_turn",
  "steer",
  "promoted_queued_to_steer",
]);
export type OrchestrationV2UserMessageInputIntent =
  typeof OrchestrationV2UserMessageInputIntent.Type;

/** Notices without a level predate it and are warnings. */
const OrchestrationV2SystemNoticeLevel = Schema.Literals(["info", "warning", "error"]);

/** A notice about an MCP server that a sign-in from the thread would fix. */
const OrchestrationV2McpSignIn = Schema.Struct({
  server: Schema.String,
  /** An agent just added the server at the user's request, so this finishes that setup. */
  requested: Schema.optionalKey(Schema.Literal(true)),
});

/** A same-harness model or effort change that took effect with this message. */
export const OrchestrationV2ModelSwitch = Schema.Struct({
  from: ModelSelection,
  to: ModelSelection,
});
export type OrchestrationV2ModelSwitch = typeof OrchestrationV2ModelSwitch.Type;

const AssistantMessagePhase = Schema.Literals(["commentary", "partial_answer", "final_answer"]);

/**
 * `toolNonExecutionKind` of a tool that Stop caught while it still waited for approval, so it
 * never ran. Claude's own kinds do not say that: it also reports "user-rejected" for a tool
 * stopped while running.
 */
export const TOOL_STOPPED_AWAITING_APPROVAL = "awaiting-approval";

const OrchestrationV2TurnItemBaseFields = {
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
  nativeItemRef: Schema.NullOr(OrchestrationV2ProviderRef),
  parentItemId: Schema.NullOr(TurnItemId),
  ordinal: NonNegativeInt,
  status: OrchestrationV2TurnItemStatus,
  title: Schema.NullOr(Schema.String),
} as const;

export const OrchestrationV2FileSearchResult = Schema.Struct({
  fileName: Schema.NonEmptyString,
  line: Schema.optional(PositiveInt),
  column: Schema.optional(PositiveInt),
  preview: Schema.optional(Schema.String),
});
export type OrchestrationV2FileSearchResult = typeof OrchestrationV2FileSearchResult.Type;

export const OrchestrationV2WebSearchResult = Schema.Struct({
  title: Schema.optional(Schema.String),
  url: Schema.optional(TrimmedNonEmptyString),
  snippet: Schema.optional(Schema.String),
});
export type OrchestrationV2WebSearchResult = typeof OrchestrationV2WebSearchResult.Type;

export const OrchestrationV2SecretRequestStatus = Schema.Literals([
  "pending",
  "saved",
  "declined",
  "cancelled",
]);
export type OrchestrationV2SecretRequestStatus = typeof OrchestrationV2SecretRequestStatus.Type;

/** `file`: the value goes to an owner-only file the agent's shell commands can read. */
export const OrchestrationV2SecretRequestDelivery = Schema.Literal("file");

/**
 * One input of a multi-value card. `secret: false` shows what the user types, such as an email.
 * `optional: true` may be left empty; the answer then omits it.
 */
export const OrchestrationV2SecretRequestField = Schema.Struct({
  name: TrimmedNonEmptyString,
  label: TrimmedNonEmptyString,
  placeholder: Schema.optional(Schema.String),
  secret: Schema.optional(Schema.Boolean),
  optional: Schema.optional(Schema.Boolean),
});
export type OrchestrationV2SecretRequestField = typeof OrchestrationV2SecretRequestField.Type;

const OrchestrationV2SecretRequestFields = {
  type: Schema.Literal("secret_request"),
  label: TrimmedNonEmptyString,
  reason: Schema.String,
  url: Schema.optional(Schema.String),
  placeholder: Schema.optional(Schema.String),
  delivery: Schema.optional(OrchestrationV2SecretRequestDelivery),
  fields: Schema.optional(Schema.Array(OrchestrationV2SecretRequestField)),
  secretStatus: OrchestrationV2SecretRequestStatus,
} as const;

export const OrchestrationV2LinkRequestStatus = Schema.Literals([
  "pending",
  "linked",
  "declined",
  "cancelled",
  "failed",
]);
export type OrchestrationV2LinkRequestStatus = typeof OrchestrationV2LinkRequestStatus.Type;

/**
 * An agent asked the user to link another environment. The user picks the
 * access; the pairing code never passes through orchestration, so the item
 * carries only what was asked and how it ended.
 */
const OrchestrationV2LinkRequestFields = {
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
  linkStatus: OrchestrationV2LinkRequestStatus,
  linkedEnvironmentId: Schema.optional(EnvironmentId),
  linkedLabel: Schema.optional(Schema.String),
  linkedAccess: Schema.optional(AuthMcpClientAccess),
  failure: Schema.optional(Schema.String),
} as const;

export const OrchestrationV2HandoffRequestStatus = Schema.Literals([
  "pending",
  "accepted",
  "declined",
  "cancelled",
]);
export type OrchestrationV2HandoffRequestStatus = typeof OrchestrationV2HandoffRequestStatus.Type;

/**
 * An agent asked the user to move its thread to a linked environment. The user picks the
 * machine; `environmentId` is only the agent's suggestion. How the move itself goes is the
 * thread's `handoff`.
 */
const OrchestrationV2HandoffRequestFields = {
  type: Schema.Literal("handoff_request"),
  environmentId: Schema.optional(EnvironmentId),
  label: Schema.optional(Schema.String),
  /** The project the agent named there, which holds only for the machine it suggested. */
  projectId: Schema.optional(ProjectId),
  continuationPrompt: Schema.optional(Schema.String),
  handoffStatus: OrchestrationV2HandoffRequestStatus,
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
const OrchestrationV2FeedbackRequestFields = {
  type: Schema.Literal("feedback_request"),
  preview: AgentFeedbackPreview,
  /** The preview's trace with message text, sent instead if the user includes the conversation. */
  conversationTrace: Schema.optionalKey(AgentFeedbackTrace),
  feedbackStatus: AgentFeedbackRequestStatus,
} as const;

/** Stored tool starts can lack `input`: a provider may leave the arguments out of its first frame. */
export const OrchestrationV2DynamicToolInput = Schema.Unknown.pipe(
  Schema.withDecodingDefault(Effect.succeed({})),
);

// Cached previews need the same omission markers as live items to fetch the full body.
function turnItemSchema<T extends Schema.DateTimeUtc | Schema.DateTimeUtcFromString>(timestamp: T) {
  const base = {
    ...OrchestrationV2TurnItemBaseFields,
    startedAt: Schema.NullOr(timestamp),
    completedAt: Schema.NullOr(timestamp),
    updatedAt: timestamp,
  };
  return Schema.Union([
    Schema.Struct({
      ...base,
      type: Schema.Literal("notification"),
      ...OrchestrationV2Notification.fields,
      detailTruncated: Schema.optional(Schema.Boolean),
    }),
    Schema.Struct({
      ...base,
      ...OrchestrationV2CreationFields,
      type: Schema.Literal("user_message"),
      messageId: MessageId,
      scheduledTaskId: Schema.optional(ScheduledTaskId),
      senderThreadId: Schema.optional(ThreadId),
      linkedSender: Schema.optional(OrchestrationV2LinkedSender),
      idleCompaction: Schema.optional(OrchestrationV2IdleCompaction),
      workflowScript: OrchestrationV2ConversationMessage.fields.workflowScript,
      freshContext: OrchestrationV2Run.fields.freshContext,
      inputIntent: OrchestrationV2UserMessageInputIntent,
      text: Schema.String,
      /** Same as the text of message `messageId`. */
      textOmitted: DedupedBodyMarker,
      context: Schema.optional(OrchestrationMessageContext),
      attachments: Schema.Array(ChatAttachment),
      modelSwitch: Schema.optional(OrchestrationV2ModelSwitch),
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
      mediaSizes: OrchestrationV2ConversationMessage.fields.mediaSizes,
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
      steps: Schema.Array(OrchestrationV2PlanStep),
      explanation: Schema.optional(Schema.String),
    }),
    Schema.Struct({
      ...base,
      type: Schema.Literal("user_input_request"),
      requestId: RuntimeRequestId,
      questions: Schema.Array(OrchestrationV2UserInputQuestion),
      questionAnswer: Schema.optional(UserInputAttachmentAnswerPayload),
      /** The thread whose agent answered, when a person did not. */
      answeredBy: Schema.optional(OrchestrationV2ThreadReference),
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
      /** Explicit single-file operation from tools without a per-file changes list. */
      operation: Schema.optional(OrchestrationV2FileOperation),
      changes: Schema.optional(Schema.Array(OrchestrationV2FileChangeDetail)),
    }),
    Schema.Struct({
      ...base,
      type: Schema.Literal("command_execution"),
      input: Schema.String,
      /** The provider returned a preview. Null when the saved path is unavailable. */
      savedOutputPath: Schema.optional(Schema.NullOr(Schema.String)),
      description: Schema.optional(Schema.String),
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
      results: Schema.optional(Schema.Array(OrchestrationV2FileSearchResult)),
    }),
    Schema.Struct({
      ...base,
      type: Schema.Literal("web_search"),
      patterns: Schema.optional(Schema.Array(Schema.String)),
      results: Schema.optional(Schema.Array(OrchestrationV2WebSearchResult)),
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
      files: Schema.Array(OrchestrationV2CheckpointFileSummary),
      filesTotal: Schema.optionalKey(OrchestrationV2CheckpointFileTotals),
      /** Omitted on the wire by body deduplication or `compactItemBodies`; restore from checkpoint `checkpointId` or fetch via `getTurnItem`. */
      filesOmitted: DedupedBodyMarker,
    }),
    Schema.Struct({
      ...base,
      type: Schema.Literal("run_interrupt_request"),
      message: Schema.String,
      /** The thread whose agent asked for the stop, when a person did not. */
      stoppedBy: Schema.optional(OrchestrationV2ThreadReference),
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
      level: Schema.optional(OrchestrationV2SystemNoticeLevel),
      mcpSignIn: Schema.optional(OrchestrationV2McpSignIn),
      /** On a captain's marker: the thread it took over, or gave back when `taken` is false. */
      captainThread: Schema.optional(
        Schema.Struct({
          threadId: ThreadId,
          /** Set for a thread in a linked environment. */
          environmentId: Schema.optional(EnvironmentId),
          title: TrimmedNonEmptyString,
          taken: Schema.Boolean,
          /** The captain's agent knows: it did this itself, or a message told it. */
          told: Schema.Boolean,
          /** The marker is no move: it holds what the user wrote straight to the thread. */
          said: Schema.optional(Schema.String),
        }),
      ),
    }),
    Schema.Struct({
      ...base,
      type: Schema.Literal("error"),
      failure: OrchestrationV2ProviderFailure,
      retry: Schema.optional(OrchestrationV2ProviderRetry),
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
      ...OrchestrationV2SecretRequestFields,
    }),
    Schema.Struct({
      ...base,
      ...OrchestrationV2LinkRequestFields,
    }),
    Schema.Struct({
      ...base,
      ...OrchestrationV2FeedbackRequestFields,
    }),
    Schema.Struct({
      ...base,
      ...OrchestrationV2HandoffRequestFields,
    }),
    Schema.Struct({
      ...base,
      type: Schema.Literal("subagent"),
      subagentId: NodeId,
      origin: Schema.Literals(["provider_native", "app_owned"]),
      driver: ProviderDriverKind,
      providerInstanceId: ProviderInstanceId,
      childThreadId: Schema.NullOr(ThreadId),
      remoteChild: Schema.optional(OrchestrationV2RemoteTaskChild),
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
      /** Read when the tool finished, so clients reserve the image's space before it loads. */
      viewedImageDimensions: Schema.optional(AssetImageDimensions),
      input: OrchestrationV2DynamicToolInput,
      output: Schema.optional(Schema.Unknown),
      /** Set on the wire when output was withheld; fetch it with getTurnItem. */
      outputOmitted: Schema.optional(Schema.Boolean),
      /** The result was deleted from history. Fetching the item does not return it. */
      outputExpired: Schema.optional(Schema.Literal(true)),
    }),
  ]);
}

export const OrchestrationV2TurnItem = turnItemSchema(Schema.DateTimeUtc);
export type OrchestrationV2TurnItem = typeof OrchestrationV2TurnItem.Type;

const isUnknownTurnItem = hasUnknownUnionTag(OrchestrationV2TurnItem.members, "type");

// Dropping unknown rows validates every decoded row a second time. Lists of only known rows, nearly
// all of them, pass the first member; the rest are retried through the compatible codec.
const knownRowsFirst = <Row extends Schema.Top, Compatible extends Schema.Top>(
  row: Row,
  compatible: Compatible,
) => Schema.Union([Schema.Array(row), compatible]);

const turnItemArray = <Members extends ReadonlyArray<Schema.Top & { readonly fields: object }>>(
  union: Schema.Union<Members>,
) => knownRowsFirst(union, ForwardCompatibleUnionArray(union.members, "type"));

const projectedTurnItemArray = <Row extends Schema.Top, Item extends Schema.Top>(
  row: Row,
  rowWithUnknownItem: Item,
) =>
  knownRowsFirst(
    row,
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
    ),
  );

export const OrchestrationV2ProjectedTurnItem = Schema.Struct({
  position: NonNegativeInt,
  visibility: Schema.Literals(["local", "inherited", "synthetic"]),
  sourceThreadId: ThreadId,
  sourceItemId: TurnItemId,
  item: OrchestrationV2TurnItem,
});
export type OrchestrationV2ProjectedTurnItem = typeof OrchestrationV2ProjectedTurnItem.Type;

const OrchestrationV2EventBase = Schema.Struct({
  id: EventId,
  threadId: ThreadId,
  runId: Schema.optional(RunId),
  nodeId: Schema.optional(NodeId),
  driver: Schema.optional(ProviderDriverKind),
  providerInstanceId: Schema.optional(ProviderInstanceId),
  rawEventId: Schema.optional(RawEventId),
  // Ends runtime state no work is driving (restart recovery, Stop on something stale): the
  // records change, the thread's activity time and active provider thread do not.
  cleanup: Schema.optional(Schema.Literal(true)),
  occurredAt: Schema.DateTimeUtc,
});

export const OrchestrationV2DomainEvent = Schema.Union([
  Schema.Struct({
    ...OrchestrationV2EventBase.fields,
    type: Schema.Literal("thread.created"),
    payload: OrchestrationV2AppThread,
  }),
  Schema.Struct({
    ...OrchestrationV2EventBase.fields,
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
    payload: OrchestrationV2AppThread,
  }),
  Schema.Struct({
    ...OrchestrationV2EventBase.fields,
    type: Schema.Literal("thread.pull-request-link-updated"),
    payload: ThreadPullRequestLink,
  }),
  Schema.Struct({
    ...OrchestrationV2EventBase.fields,
    type: Schema.Literal("thread.visit-recorded"),
    payload: OrchestrationV2ThreadVisit,
  }),
  Schema.Struct({
    ...OrchestrationV2EventBase.fields,
    type: Schema.Literal("run.created"),
    payload: OrchestrationV2Run,
  }),
  Schema.Struct({
    ...OrchestrationV2EventBase.fields,
    type: Schema.Literal("run.updated"),
    payload: OrchestrationV2Run,
  }),
  Schema.Struct({
    ...OrchestrationV2EventBase.fields,
    type: Schema.Literal("run.background-work-cancelled"),
    payload: OrchestrationV2RunBackgroundWorkCancelled,
  }),
  Schema.Struct({
    ...OrchestrationV2EventBase.fields,
    type: Schema.Literal("run.output-submitted"),
    payload: OrchestrationV2RunOutputSubmitted,
  }),
  Schema.Struct({
    ...OrchestrationV2EventBase.fields,
    type: Schema.Literal("run-attempt.created"),
    payload: OrchestrationV2RunAttempt,
  }),
  Schema.Struct({
    ...OrchestrationV2EventBase.fields,
    type: Schema.Literal("run-attempt.updated"),
    payload: OrchestrationV2RunAttempt,
  }),
  Schema.Struct({
    ...OrchestrationV2EventBase.fields,
    type: Schema.Literal("node.updated"),
    payload: OrchestrationV2ExecutionNode,
  }),
  Schema.Struct({
    ...OrchestrationV2EventBase.fields,
    type: Schema.Literal("subagent.updated"),
    payload: OrchestrationV2Subagent,
  }),
  Schema.Struct({
    ...OrchestrationV2EventBase.fields,
    type: Schema.Literals(["provider-session.attached", "provider-session.updated"]),
    payload: OrchestrationV2ProviderSession,
  }),
  Schema.Struct({
    ...OrchestrationV2EventBase.fields,
    type: Schema.Literal("provider-session.detached"),
    payload: OrchestrationV2ProviderSessionDetached,
  }),
  Schema.Struct({
    ...OrchestrationV2EventBase.fields,
    type: Schema.Literal("provider-thread.updated"),
    payload: OrchestrationV2ProviderThread,
  }),
  Schema.Struct({
    ...OrchestrationV2EventBase.fields,
    type: Schema.Literal("provider-turn.updated"),
    payload: OrchestrationV2ProviderTurn,
  }),
  Schema.Struct({
    ...OrchestrationV2EventBase.fields,
    type: Schema.Literal("runtime-request.updated"),
    payload: OrchestrationV2RuntimeRequest,
  }),
  Schema.Struct({
    ...OrchestrationV2EventBase.fields,
    type: Schema.Literal("message.updated"),
    payload: OrchestrationV2ConversationMessage,
  }),
  Schema.Struct({
    ...OrchestrationV2EventBase.fields,
    type: Schema.Literal("turn-item.updated"),
    payload: OrchestrationV2TurnItem,
  }),
  Schema.Struct({
    ...OrchestrationV2EventBase.fields,
    type: Schema.Literal("plan.updated"),
    payload: OrchestrationV2PlanArtifact,
  }),
  Schema.Struct({
    ...OrchestrationV2EventBase.fields,
    type: Schema.Literal("checkpoint-scope.created"),
    payload: OrchestrationV2CheckpointScope,
  }),
  Schema.Struct({
    ...OrchestrationV2EventBase.fields,
    type: Schema.Literal("checkpoint.captured"),
    payload: OrchestrationV2Checkpoint,
  }),
  Schema.Struct({
    ...OrchestrationV2EventBase.fields,
    type: Schema.Literal("checkpoint.rollback-requested"),
    payload: OrchestrationV2CheckpointRollbackRequest,
  }),
  Schema.Struct({
    ...OrchestrationV2EventBase.fields,
    type: Schema.Literal("context-handoff.updated"),
    payload: OrchestrationV2ContextHandoff,
  }),
  Schema.Struct({
    ...OrchestrationV2EventBase.fields,
    type: Schema.Literal("context-transfer.created"),
    payload: OrchestrationV2ContextTransfer,
  }),
  Schema.Struct({
    ...OrchestrationV2EventBase.fields,
    type: Schema.Literal("context-transfer.updated"),
    payload: OrchestrationV2ContextTransfer,
  }),
]);
export type OrchestrationV2DomainEvent = typeof OrchestrationV2DomainEvent.Type;

export const OrchestrationV2ThreadProjection = Schema.Struct({
  thread: OrchestrationV2AppThread,
  runs: Schema.Array(OrchestrationV2Run),
  attempts: Schema.Array(OrchestrationV2RunAttempt),
  nodes: Schema.Array(OrchestrationV2ExecutionNode),
  subagents: Schema.Array(OrchestrationV2Subagent),
  providerSessions: Schema.Array(OrchestrationV2ProviderSession),
  providerThreads: Schema.Array(OrchestrationV2ProviderThread),
  providerTurns: Schema.Array(OrchestrationV2ProviderTurn),
  runtimeRequests: Schema.Array(OrchestrationV2RuntimeRequest),
  messages: Schema.Array(OrchestrationV2ConversationMessage),
  plans: Schema.Array(OrchestrationV2PlanArtifact),
  turnItems: turnItemArray(OrchestrationV2TurnItem),
  checkpointScopes: Schema.Array(OrchestrationV2CheckpointScope),
  checkpoints: Schema.Array(OrchestrationV2Checkpoint),
  contextHandoffs: Schema.Array(OrchestrationV2ContextHandoff),
  contextTransfers: Schema.Array(OrchestrationV2ContextTransfer),
  visibleTurnItems: projectedTurnItemArray(
    OrchestrationV2ProjectedTurnItem,
    OrchestrationV2ProjectedTurnItem.mapFields((fields) => ({
      ...fields,
      item: ForwardCompatibleUnion(OrchestrationV2TurnItem.members, "type"),
    })),
  ),
  updatedAt: Schema.DateTimeUtc,
});
export type OrchestrationV2ThreadProjection = typeof OrchestrationV2ThreadProjection.Type;

export const OrchestrationV2ThreadTranscript = Schema.Struct({
  threadId: ThreadId,
  title: Schema.String,
  updatedAt: Schema.DateTimeUtc,
  items: Schema.Array(OrchestrationV2ProjectedTurnItem),
});
export type OrchestrationV2ThreadTranscript = typeof OrchestrationV2ThreadTranscript.Type;

export const OrchestrationV2ShellThreadStatus = Schema.Union([
  Schema.Literal("idle"),
  OrchestrationV2RunStatus,
]);
export type OrchestrationV2ShellThreadStatus = typeof OrchestrationV2ShellThreadStatus.Type;

export const OrchestrationV2PendingRuntimeRequestSummary = Schema.Struct({
  id: RuntimeRequestId,
  kind: OrchestrationV2RuntimeRequest.fields.kind,
  createdAt: Schema.DateTimeUtc,
  /** False for async questions the run keeps working past. Absent from older servers. */
  blocking: Schema.optional(Schema.Boolean),
  /** Secret and link cards: only the user can answer them, never a coordinating agent. */
  userOnly: Schema.optional(Schema.Boolean),
});
export type OrchestrationV2PendingRuntimeRequestSummary =
  typeof OrchestrationV2PendingRuntimeRequestSummary.Type;

export const OrchestrationV2LatestVisibleMessageSummary = Schema.Struct({
  id: MessageId,
  role: OrchestrationV2ConversationMessage.fields.role,
  text: Schema.String,
  updatedAt: Schema.DateTimeUtc,
});
export type OrchestrationV2LatestVisibleMessageSummary =
  typeof OrchestrationV2LatestVisibleMessageSummary.Type;

export const OrchestrationV2ThreadShell = Schema.Struct({
  ...OrchestrationV2CreationFields,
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
  lineage: OrchestrationV2AppThreadLineage,
  forkedFrom: Schema.NullOr(OrchestrationV2AppThread.fields.forkedFrom),
  activeProviderThreadId: Schema.NullOr(ProviderThreadId),
  historyOrigin: Schema.optional(OrchestrationV2ThreadHistoryOrigin),
  linkOrigin: Schema.optional(OrchestrationV2LinkOrigin),
  delegatedFrom: Schema.optional(OrchestrationV2DelegatedFrom),
  workflowRun: Schema.optional(OrchestrationV2WorkflowOrigin),
  handoff: Schema.optional(OrchestrationV2ThreadHandoff),
  movedFrom: Schema.optional(OrchestrationV2MovedFrom),
  latestRunId: Schema.NullOr(RunId),
  latestRunRequestedAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtc)),
  latestRunStartedAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtc)),
  latestRunCompletedAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtc)),
  latestRunStopRequested: Schema.optional(Schema.Boolean),
  /** The latest run answers a background-work progress wake, like a Monitor line, not a terminal one. Absent from older servers. */
  latestRunBackgroundWake: Schema.optional(Schema.Boolean),
  /** The latest run is a completed scheduled task run with no reply. Absent from older servers. */
  latestRunQuiet: Schema.optional(Schema.Boolean),
  /** The latest run ended on tool calls the provider blocked itself. Absent from older servers. */
  latestRunPermissionDenied: Schema.optional(Schema.Boolean),
  activeRunId: Schema.NullOr(RunId),
  activityRunStartedAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtc)),
  activityRunStatus: Schema.optional(
    Schema.NullOr(Schema.Literals(["preparing", "starting", "running", "waiting"])),
  ),
  blockedOnThreadWait: Schema.optional(Schema.Boolean),
  /** Set only while some run blocks a user-started move, a queued one held after Stop included. */
  handoffBlocked: Schema.optional(Schema.Literal(true)),
  status: OrchestrationV2ShellThreadStatus,
  lastError: Schema.optional(Schema.NullOr(Schema.String)),
  lastErrorClass: Schema.optional(Schema.NullOr(OrchestrationV2ProviderFailureClass)),
  lastErrorCode: Schema.optional(Schema.NullOr(Schema.String)),
  usageLimitResetAt: Schema.optional(Schema.NullOr(IsoDateTime)),
  pendingRuntimeRequest: Schema.NullOr(OrchestrationV2PendingRuntimeRequestSummary),
  /** Guest messages waiting for the owner to send or dismiss. Absent from older servers. */
  pendingGuestMessageCount: Schema.optional(NonNegativeInt),
  latestVisibleMessage: Schema.NullOr(OrchestrationV2LatestVisibleMessageSummary),
  latestUserMessageAt: Schema.NullOr(Schema.DateTimeUtc),
  /** Excludes wakes and agent messages that advance latestUserMessageAt through the user role. */
  latestUserAuthoredMessageAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtc)),
  hasActionableProposedPlan: Schema.Boolean,
  pendingBackgroundTasks: Schema.optional(Schema.Array(OrchestrationV2PendingBackgroundTask)).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  /** Active subagents currently running on this thread, including during an active run. Absent when 0 with no pending subagent tasks, or from older servers. */
  runningSubagentCount: Schema.optional(NonNegativeInt),
  providerInstanceHistory: Schema.optional(Schema.Array(ProviderInstanceId)).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  goal: Schema.optional(Schema.NullOr(OrchestrationV2ProviderGoal)),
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
  limitRecovery: Schema.optional(Schema.NullOr(OrchestrationV2LimitRecovery)),
  pinnedAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtc)),
  autoSettleDisabledAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtc)),
  pinOrderKey: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  activeOrderKey: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  activeOrderAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtc)),
  /** Absent on threads written before tags existed; read as empty. */
  tags: Schema.optional(StoredThreadTags),
  group: Schema.optional(Schema.NullOr(ThreadGroup)),
  captain: Schema.optional(Schema.NullOr(ThreadCaptain)),
  /** MCP servers and skills this thread switches on or off. Absent: tools follow settings. */
  toolOverrides: Schema.optional(ThreadToolOverrides),
  /** The result a quiet latest run leaves unread. Absent from older servers. */
  lastResultAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtc)),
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
  lastTitleRegeneration: Schema.optional(Schema.NullOr(OrchestrationV2LastTitleRegeneration)),
  deletedAt: Schema.NullOr(Schema.DateTimeUtc),
});
export type OrchestrationV2ThreadShell = typeof OrchestrationV2ThreadShell.Type;

/** The completion that mark-unread rewinds the visit to just before. */
export const latestResultCompletedAt = (
  shell: Pick<
    OrchestrationV2ThreadShell,
    "latestRunQuiet" | "lastResultAt" | "latestRunCompletedAt"
  >,
) => (shell.latestRunQuiet === true ? shell.lastResultAt : shell.latestRunCompletedAt) ?? null;

export const OrchestrationV2ThreadShellPatch = Schema.Struct({
  createdBy: Schema.optionalKey(OrchestrationV2ThreadShell.fields.createdBy),
  creationSource: Schema.optionalKey(OrchestrationV2ThreadShell.fields.creationSource),
  projectId: Schema.optionalKey(OrchestrationV2ThreadShell.fields.projectId),
  title: Schema.optionalKey(OrchestrationV2ThreadShell.fields.title),
  providerInstanceId: Schema.optionalKey(OrchestrationV2ThreadShell.fields.providerInstanceId),
  modelSelection: Schema.optionalKey(OrchestrationV2ThreadShell.fields.modelSelection),
  runtimeMode: Schema.optionalKey(OrchestrationV2ThreadShell.fields.runtimeMode),
  interactionMode: Schema.optionalKey(OrchestrationV2ThreadShell.fields.interactionMode),
  branch: Schema.optionalKey(OrchestrationV2ThreadShell.fields.branch),
  worktreePath: Schema.optionalKey(OrchestrationV2ThreadShell.fields.worktreePath),
  linkedPullRequest: OrchestrationV2ThreadShell.fields.linkedPullRequest,
  pullRequests: OrchestrationV2ThreadShell.fields.pullRequests,
  branchPullRequest: OrchestrationV2ThreadShell.fields.branchPullRequest,
  issues: OrchestrationV2ThreadShell.fields.issues,
  lineage: Schema.optionalKey(OrchestrationV2ThreadShell.fields.lineage),
  forkedFrom: Schema.optionalKey(OrchestrationV2ThreadShell.fields.forkedFrom),
  activeProviderThreadId: Schema.optionalKey(
    OrchestrationV2ThreadShell.fields.activeProviderThreadId,
  ),
  historyOrigin: OrchestrationV2ThreadShell.fields.historyOrigin,
  linkOrigin: OrchestrationV2ThreadShell.fields.linkOrigin,
  delegatedFrom: OrchestrationV2ThreadShell.fields.delegatedFrom,
  workflowRun: OrchestrationV2ThreadShell.fields.workflowRun,
  handoff: OrchestrationV2ThreadShell.fields.handoff,
  movedFrom: OrchestrationV2ThreadShell.fields.movedFrom,
  latestRunId: Schema.optionalKey(OrchestrationV2ThreadShell.fields.latestRunId),
  latestRunRequestedAt: OrchestrationV2ThreadShell.fields.latestRunRequestedAt,
  latestRunStartedAt: OrchestrationV2ThreadShell.fields.latestRunStartedAt,
  latestRunCompletedAt: OrchestrationV2ThreadShell.fields.latestRunCompletedAt,
  latestRunStopRequested: OrchestrationV2ThreadShell.fields.latestRunStopRequested,
  latestRunBackgroundWake: OrchestrationV2ThreadShell.fields.latestRunBackgroundWake,
  latestRunQuiet: OrchestrationV2ThreadShell.fields.latestRunQuiet,
  latestRunPermissionDenied: OrchestrationV2ThreadShell.fields.latestRunPermissionDenied,
  activeRunId: Schema.optionalKey(OrchestrationV2ThreadShell.fields.activeRunId),
  activityRunStartedAt: OrchestrationV2ThreadShell.fields.activityRunStartedAt,
  activityRunStatus: OrchestrationV2ThreadShell.fields.activityRunStatus,
  blockedOnThreadWait: OrchestrationV2ThreadShell.fields.blockedOnThreadWait,
  handoffBlocked: OrchestrationV2ThreadShell.fields.handoffBlocked,
  status: Schema.optionalKey(OrchestrationV2ThreadShell.fields.status),
  lastError: OrchestrationV2ThreadShell.fields.lastError,
  lastErrorClass: OrchestrationV2ThreadShell.fields.lastErrorClass,
  lastErrorCode: OrchestrationV2ThreadShell.fields.lastErrorCode,
  usageLimitResetAt: OrchestrationV2ThreadShell.fields.usageLimitResetAt,
  pendingRuntimeRequest: Schema.optionalKey(
    OrchestrationV2ThreadShell.fields.pendingRuntimeRequest,
  ),
  pendingGuestMessageCount: OrchestrationV2ThreadShell.fields.pendingGuestMessageCount,
  latestVisibleMessage: Schema.optionalKey(OrchestrationV2ThreadShell.fields.latestVisibleMessage),
  latestUserMessageAt: Schema.optionalKey(OrchestrationV2ThreadShell.fields.latestUserMessageAt),
  latestUserAuthoredMessageAt: OrchestrationV2ThreadShell.fields.latestUserAuthoredMessageAt,
  hasActionableProposedPlan: Schema.optionalKey(
    OrchestrationV2ThreadShell.fields.hasActionableProposedPlan,
  ),
  pendingBackgroundTasks: Schema.optionalKey(Schema.Array(OrchestrationV2PendingBackgroundTask)),
  runningSubagentCount: OrchestrationV2ThreadShell.fields.runningSubagentCount,
  providerInstanceHistory: Schema.optionalKey(Schema.Array(ProviderInstanceId)),
  goal: OrchestrationV2ThreadShell.fields.goal,
  itemCount: Schema.optionalKey(OrchestrationV2ThreadShell.fields.itemCount),
  visibleItemCount: Schema.optionalKey(OrchestrationV2ThreadShell.fields.visibleItemCount),
  createdAt: Schema.optionalKey(OrchestrationV2ThreadShell.fields.createdAt),
  updatedAt: Schema.optionalKey(OrchestrationV2ThreadShell.fields.updatedAt),
  archivedAt: Schema.optionalKey(OrchestrationV2ThreadShell.fields.archivedAt),
  settledOverride: Schema.optionalKey(OrchestrationV2ThreadShell.fields.settledOverride),
  settledAt: Schema.optionalKey(OrchestrationV2ThreadShell.fields.settledAt),
  unsettledAt: OrchestrationV2ThreadShell.fields.unsettledAt,
  snoozedUntil: OrchestrationV2ThreadShell.fields.snoozedUntil,
  snoozedAt: OrchestrationV2ThreadShell.fields.snoozedAt,
  limitRecovery: OrchestrationV2ThreadShell.fields.limitRecovery,
  pinnedAt: OrchestrationV2ThreadShell.fields.pinnedAt,
  autoSettleDisabledAt: OrchestrationV2ThreadShell.fields.autoSettleDisabledAt,
  pinOrderKey: OrchestrationV2ThreadShell.fields.pinOrderKey,
  activeOrderKey: OrchestrationV2ThreadShell.fields.activeOrderKey,
  activeOrderAt: OrchestrationV2ThreadShell.fields.activeOrderAt,
  tags: OrchestrationV2ThreadShell.fields.tags,
  group: OrchestrationV2ThreadShell.fields.group,
  captain: OrchestrationV2ThreadShell.fields.captain,
  toolOverrides: OrchestrationV2ThreadShell.fields.toolOverrides,
  lastResultAt: OrchestrationV2ThreadShell.fields.lastResultAt,
  lastVisitedAt: OrchestrationV2ThreadShell.fields.lastVisitedAt,
  opens: OrchestrationV2ThreadShell.fields.opens,
  titleRegeneration: OrchestrationV2ThreadShell.fields.titleRegeneration,
  lastTitleRegeneration: OrchestrationV2ThreadShell.fields.lastTitleRegeneration,
  deletedAt: Schema.optionalKey(OrchestrationV2ThreadShell.fields.deletedAt),
} satisfies Record<Exclude<keyof typeof OrchestrationV2ThreadShell.fields, "id">, unknown>);
export type OrchestrationV2ThreadShellPatch = typeof OrchestrationV2ThreadShellPatch.Type;

const LIVE_SHELL_STATUSES: ReadonlySet<OrchestrationV2ShellThreadStatus> = new Set([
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
    OrchestrationV2ThreadShell,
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

type OlderSettledCandidate = Pick<
  OrchestrationV2ThreadShell,
  "lineage" | "delegatedFrom" | "settledOverride" | "settledAt"
>;

const settledBefore = (thread: OlderSettledCandidate, beforeMs: number): boolean =>
  isListedThreadLineage(thread.lineage) &&
  thread.settledOverride === "settled" &&
  thread.settledAt !== null &&
  DateTime.toEpochMillis(thread.settledAt) < beforeMs;

/**
 * A settled top-level thread settled before `beforeMs`. Shells that omit older settled threads
 * count every such thread, so the server and clients share this one rule. A task delegated from a
 * linked environment never is: only the client knows whether it lists it under its parent.
 */
export function isOlderSettledThreadShell(
  thread: OlderSettledCandidate,
  beforeMs: number,
): boolean {
  return thread.delegatedFrom == null && settledBefore(thread, beforeMs);
}

/**
 * A task delegated from a linked environment, settled before `beforeMs`. Shells with
 * `omitOlderDelegatedTasks` leave these out and count them apart, in `delegatedCounts`.
 */
export function isOlderSettledDelegatedShell(
  thread: OlderSettledCandidate,
  beforeMs: number,
): boolean {
  return thread.delegatedFrom != null && settledBefore(thread, beforeMs);
}

export const OrchestrationV2OlderSettledCount = Schema.Struct({
  projectId: ProjectId,
  count: NonNegativeInt,
});
export type OrchestrationV2OlderSettledCount = typeof OrchestrationV2OlderSettledCount.Type;

/**
 * Snapshots that leave out older settled threads (`omitOlderSettled`) name the cut and count, per
 * project, every thread `isOlderSettledThreadShell` matches, sent or not. `asOfSequence` is the
 * snapshot's own sequence: the counts are exact until a later change.
 */
export const OrchestrationV2OlderSettledThreads = Schema.Struct({
  before: IsoDateTime,
  asOfSequence: NonNegativeInt,
  counts: Schema.Array(OrchestrationV2OlderSettledCount),
  /**
   * Every task `isOlderSettledDelegatedShell` matches, sent or not, by the environment that
   * delegated it. Present only when the snapshot trims such tasks and has some, so the server
   * also takes `delegatedFromEnvironmentIds`.
   */
  delegatedCounts: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({ environmentId: EnvironmentId, ...OrchestrationV2OlderSettledCount.fields }),
    ),
  ),
});
export type OrchestrationV2OlderSettledThreads = typeof OrchestrationV2OlderSettledThreads.Type;

export const OrchestrationV2ThreadShellSnapshot = Schema.Struct({
  schemaVersion: PositiveInt,
  snapshotSequence: NonNegativeInt,
  threads: Schema.Array(OrchestrationV2ThreadShell),
  archivedThreads: Schema.Array(OrchestrationV2ThreadShell),
});
export type OrchestrationV2ThreadShellSnapshot = typeof OrchestrationV2ThreadShellSnapshot.Type;

/**
 * Names the server run whose event log a cursor was read from. A database restored from a backup
 * reuses sequence numbers, so a cursor resumes only with the id it came with. Older servers omit it, and so does a
 * `synchronized` marker when the client sent the current one.
 */
const EventLogId = Schema.optionalKey(Schema.String);

export const OrchestrationV2ShellSnapshot = Schema.Struct({
  ...OrchestrationV2ThreadShellSnapshot.fields,
  eventLogId: EventLogId,
  projects: Schema.Array(OrchestrationProjectShell),
  olderSettled: Schema.optionalKey(OrchestrationV2OlderSettledThreads),
});
export type OrchestrationV2ShellSnapshot = typeof OrchestrationV2ShellSnapshot.Type;

/**
 * Server-side only: set it on a response for a client that opted in, and the
 * `withRecordIdTable` / `withCompactShellWire` codecs emit the compact wire form.
 */
const IdTableMarker = Schema.optionalKey(Schema.Literal(true));
const CompactShellMarker = Schema.optionalKey(Schema.Literal(true));

/** The HTTP shell snapshot. `projectIdentities` names its repository identities; see `knownProjectIdentities`. */
export const OrchestrationV2ShellHttpSnapshot = withCompactShellWire(
  Schema.Struct({
    ...OrchestrationV2ShellSnapshot.fields,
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
export type OrchestrationV2ShellHttpSnapshot = typeof OrchestrationV2ShellHttpSnapshot.Type;

/**
 * The HTTP shell route's answer to `resumeFrom` when the socket can replay from that cursor:
 * the client keeps its rows and subscribes from the cursor.
 */
export const OrchestrationV2ShellResumable = Schema.Struct({
  resumable: Schema.Literal(true),
});
export type OrchestrationV2ShellResumable = typeof OrchestrationV2ShellResumable.Type;

export const OrchestrationV2ShellStreamItemBase = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("synchronized"),
    /** Verified replay high-water sequence caught up through before live events. */
    throughSequence: Schema.optionalKey(NonNegativeInt),
    eventLogId: EventLogId,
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
    snapshot: OrchestrationV2ShellSnapshot,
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
    thread: OrchestrationV2ThreadShell,
    compactShell: CompactShellMarker,
  }),
  Schema.Struct({
    kind: Schema.Literal("thread.patched"),
    sequence: NonNegativeInt,
    location: Schema.Literals(["active", "archive"]),
    threadId: ThreadId,
    patch: OrchestrationV2ThreadShellPatch,
  }),
  Schema.Struct({
    kind: Schema.Literal("thread.removed"),
    sequence: NonNegativeInt,
    location: Schema.Literals(["active", "archive"]),
    threadId: ThreadId,
    /** Absent for an archived thread, and from servers that do not tell the two apart. */
    deleted: Schema.optionalKey(Schema.Literal(true)),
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

export const OrchestrationV2ShellStreamItem = withCompactShellStreamItemWire(
  OrchestrationV2ShellStreamItemBase,
);
export type OrchestrationV2ShellStreamItem = typeof OrchestrationV2ShellStreamItem.Type;

export const OrchestrationV2StoredEvent = Schema.Struct({
  sequence: NonNegativeInt,
  commandId: Schema.NullOr(CommandId),
  event: OrchestrationV2DomainEvent,
});
export type OrchestrationV2StoredEvent = typeof OrchestrationV2StoredEvent.Type;

export const OrchestrationV2AppThreadJson = OrchestrationV2AppThread.mapFields((fields) => ({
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
  lastResultAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtcFromString)),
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
      OrchestrationV2LastTitleRegeneration.mapFields((fields) => ({
        ...fields,
        completedAt: Schema.DateTimeUtcFromString,
      })),
    ),
  ),
  deletedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
}));
export type OrchestrationV2AppThreadJson = typeof OrchestrationV2AppThreadJson.Type;

export const OrchestrationV2ThreadVisitJson = Schema.Struct({
  lastVisitedAt: OrchestrationV2AppThreadJson.fields.lastVisitedAt,
  opens: OrchestrationV2AppThreadJson.fields.opens,
});

export const OrchestrationV2RunJson = OrchestrationV2Run.mapFields((fields) => ({
  ...fields,
  requestedAt: Schema.DateTimeUtcFromString,
  startedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  completedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  workStartedAt: Schema.optional(Schema.DateTimeUtcFromString),
}));
export type OrchestrationV2RunJson = typeof OrchestrationV2RunJson.Type;

export const OrchestrationV2RunAttemptJson = OrchestrationV2RunAttempt.mapFields((fields) => ({
  ...fields,
  startedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  completedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
}));
export type OrchestrationV2RunAttemptJson = typeof OrchestrationV2RunAttemptJson.Type;

export const OrchestrationV2ExecutionNodeJson = OrchestrationV2ExecutionNode.mapFields(
  (fields) => ({
    ...fields,
    startedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
    completedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  }),
);
export type OrchestrationV2ExecutionNodeJson = typeof OrchestrationV2ExecutionNodeJson.Type;

export const OrchestrationV2SubagentJson = OrchestrationV2Subagent.mapFields((fields) => ({
  ...fields,
  startedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  completedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  updatedAt: Schema.DateTimeUtcFromString,
}));
export type OrchestrationV2SubagentJson = typeof OrchestrationV2SubagentJson.Type;

export const OrchestrationV2CheckpointScopeJson = OrchestrationV2CheckpointScope.mapFields(
  (fields) => ({
    ...fields,
    createdAt: Schema.DateTimeUtcFromString,
  }),
);
export type OrchestrationV2CheckpointScopeJson = typeof OrchestrationV2CheckpointScopeJson.Type;

export const OrchestrationV2ProviderSessionJson = OrchestrationV2ProviderSession.mapFields(
  (fields) => ({
    ...fields,
    createdAt: Schema.DateTimeUtcFromString,
    updatedAt: Schema.DateTimeUtcFromString,
  }),
);
export type OrchestrationV2ProviderSessionJson = typeof OrchestrationV2ProviderSessionJson.Type;

export const OrchestrationV2ProviderSessionDetachedJson =
  OrchestrationV2ProviderSessionDetached.mapFields((fields) => ({
    ...fields,
    detachedAt: Schema.DateTimeUtcFromString,
  }));
export type OrchestrationV2ProviderSessionDetachedJson =
  typeof OrchestrationV2ProviderSessionDetachedJson.Type;

export const OrchestrationV2ProviderThreadJson = OrchestrationV2ProviderThread.mapFields(
  (fields) => ({
    ...fields,
    createdAt: Schema.DateTimeUtcFromString,
    updatedAt: Schema.DateTimeUtcFromString,
  }),
);
export type OrchestrationV2ProviderThreadJson = typeof OrchestrationV2ProviderThreadJson.Type;

export const OrchestrationV2ContextHandoffJson = OrchestrationV2ContextHandoff.mapFields(
  (fields) => ({
    ...fields,
    createdAt: Schema.DateTimeUtcFromString,
    updatedAt: Schema.DateTimeUtcFromString,
  }),
);
export type OrchestrationV2ContextHandoffJson = typeof OrchestrationV2ContextHandoffJson.Type;

export const OrchestrationV2ContextTransferJson = OrchestrationV2ContextTransfer.mapFields(
  (fields) => ({
    ...fields,
    createdAt: Schema.DateTimeUtcFromString,
    updatedAt: Schema.DateTimeUtcFromString,
    consumedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  }),
);
export type OrchestrationV2ContextTransferJson = typeof OrchestrationV2ContextTransferJson.Type;

export const OrchestrationV2ProviderTurnJson = OrchestrationV2ProviderTurn.mapFields((fields) => ({
  ...fields,
  startedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  completedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
}));
export type OrchestrationV2ProviderTurnJson = typeof OrchestrationV2ProviderTurnJson.Type;

export const OrchestrationV2RuntimeRequestJson = OrchestrationV2RuntimeRequest.mapFields(
  (fields) => ({
    ...fields,
    createdAt: Schema.DateTimeUtcFromString,
    resolvedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  }),
);
export type OrchestrationV2RuntimeRequestJson = typeof OrchestrationV2RuntimeRequestJson.Type;

export const OrchestrationV2ConversationMessageJson = OrchestrationV2ConversationMessage.mapFields(
  (fields) => ({
    ...fields,
    createdAt: Schema.DateTimeUtcFromString,
    updatedAt: Schema.DateTimeUtcFromString,
  }),
);
export type OrchestrationV2ConversationMessageJson =
  typeof OrchestrationV2ConversationMessageJson.Type;

export const OrchestrationV2CheckpointJson = OrchestrationV2Checkpoint.mapFields((fields) => ({
  ...fields,
  capturedAt: Schema.DateTimeUtcFromString,
}));
export type OrchestrationV2CheckpointJson = typeof OrchestrationV2CheckpointJson.Type;

export const OrchestrationV2CheckpointRollbackRequestJson =
  OrchestrationV2CheckpointRollbackRequest.mapFields((fields) => ({
    ...fields,
    requestedAt: Schema.DateTimeUtcFromString,
  }));

export const OrchestrationV2TurnItemJson = turnItemSchema(Schema.DateTimeUtcFromString);
export type OrchestrationV2TurnItemJson = typeof OrchestrationV2TurnItemJson.Type;

export const OrchestrationV2ProjectedTurnItemJson = OrchestrationV2ProjectedTurnItem.mapFields(
  (fields) => ({
    ...fields,
    item: OrchestrationV2TurnItemJson,
  }),
);
export type OrchestrationV2ProjectedTurnItemJson = typeof OrchestrationV2ProjectedTurnItemJson.Type;

export const OrchestrationV2ThreadProjectionJson = OrchestrationV2ThreadProjection.mapFields(
  (fields) => ({
    ...fields,
    thread: OrchestrationV2AppThreadJson,
    runs: Schema.Array(OrchestrationV2RunJson),
    attempts: Schema.Array(OrchestrationV2RunAttemptJson),
    nodes: Schema.Array(OrchestrationV2ExecutionNodeJson),
    subagents: Schema.Array(OrchestrationV2SubagentJson),
    providerSessions: Schema.Array(OrchestrationV2ProviderSessionJson),
    providerThreads: Schema.Array(OrchestrationV2ProviderThreadJson),
    providerTurns: Schema.Array(OrchestrationV2ProviderTurnJson),
    runtimeRequests: Schema.Array(OrchestrationV2RuntimeRequestJson),
    messages: Schema.Array(OrchestrationV2ConversationMessageJson),
    plans: Schema.Array(OrchestrationV2PlanArtifact),
    turnItems: turnItemArray(OrchestrationV2TurnItemJson),
    checkpointScopes: Schema.Array(OrchestrationV2CheckpointScopeJson),
    checkpoints: Schema.Array(OrchestrationV2CheckpointJson),
    contextHandoffs: Schema.Array(OrchestrationV2ContextHandoffJson),
    contextTransfers: Schema.Array(OrchestrationV2ContextTransferJson),
    visibleTurnItems: projectedTurnItemArray(
      OrchestrationV2ProjectedTurnItemJson,
      OrchestrationV2ProjectedTurnItemJson.mapFields((fields) => ({
        ...fields,
        item: ForwardCompatibleUnion(OrchestrationV2TurnItemJson.members, "type"),
      })),
    ),
    updatedAt: Schema.DateTimeUtcFromString,
  }),
);
export type OrchestrationV2ThreadProjectionJson = typeof OrchestrationV2ThreadProjectionJson.Type;

export const OrchestrationV2PendingRuntimeRequestSummaryJson =
  OrchestrationV2PendingRuntimeRequestSummary.mapFields((fields) => ({
    ...fields,
    createdAt: Schema.DateTimeUtcFromString,
  }));
export type OrchestrationV2PendingRuntimeRequestSummaryJson =
  typeof OrchestrationV2PendingRuntimeRequestSummaryJson.Type;

export const OrchestrationV2LatestVisibleMessageSummaryJson =
  OrchestrationV2LatestVisibleMessageSummary.mapFields((fields) => ({
    ...fields,
    updatedAt: Schema.DateTimeUtcFromString,
  }));
export type OrchestrationV2LatestVisibleMessageSummaryJson =
  typeof OrchestrationV2LatestVisibleMessageSummaryJson.Type;

export const OrchestrationV2ThreadShellJson = OrchestrationV2ThreadShell.mapFields((fields) => ({
  ...fields,
  latestRunRequestedAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtcFromString)),
  latestRunStartedAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtcFromString)),
  latestRunCompletedAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtcFromString)),
  activityRunStartedAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtcFromString)),
  pendingRuntimeRequest: Schema.NullOr(OrchestrationV2PendingRuntimeRequestSummaryJson),
  latestVisibleMessage: Schema.NullOr(OrchestrationV2LatestVisibleMessageSummaryJson),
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
  lastResultAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtcFromString)),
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
      OrchestrationV2LastTitleRegeneration.mapFields((fields) => ({
        ...fields,
        completedAt: Schema.DateTimeUtcFromString,
      })),
    ),
  ),
  deletedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
}));
export type OrchestrationV2ThreadShellJson = typeof OrchestrationV2ThreadShellJson.Type;

export const OrchestrationV2ShellSnapshotJson = OrchestrationV2ShellSnapshot.mapFields(
  (fields) => ({
    ...fields,
    threads: Schema.Array(OrchestrationV2ThreadShellJson),
    archivedThreads: Schema.Array(OrchestrationV2ThreadShellJson),
  }),
);
export type OrchestrationV2ShellSnapshotJson = typeof OrchestrationV2ShellSnapshotJson.Type;

const OrchestrationV2JsonEventBaseFields = {
  ...OrchestrationV2EventBase.fields,
  occurredAt: Schema.DateTimeUtcFromString,
} as const;

export const OrchestrationV2DomainEventJson = Schema.Union([
  Schema.Struct({
    ...OrchestrationV2JsonEventBaseFields,
    type: Schema.Literal("thread.created"),
    payload: OrchestrationV2AppThreadJson,
  }),
  Schema.Struct({
    ...OrchestrationV2JsonEventBaseFields,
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
    payload: OrchestrationV2AppThreadJson,
  }),
  Schema.Struct({
    ...OrchestrationV2JsonEventBaseFields,
    type: Schema.Literal("thread.pull-request-link-updated"),
    payload: ThreadPullRequestLink,
  }),
  Schema.Struct({
    ...OrchestrationV2JsonEventBaseFields,
    type: Schema.Literal("thread.visit-recorded"),
    payload: OrchestrationV2ThreadVisitJson,
  }),
  Schema.Struct({
    ...OrchestrationV2JsonEventBaseFields,
    type: Schema.Literal("run.created"),
    payload: OrchestrationV2RunJson,
  }),
  Schema.Struct({
    ...OrchestrationV2JsonEventBaseFields,
    type: Schema.Literal("run.updated"),
    payload: OrchestrationV2RunJson,
  }),
  Schema.Struct({
    ...OrchestrationV2JsonEventBaseFields,
    type: Schema.Literal("run.background-work-cancelled"),
    payload: OrchestrationV2RunBackgroundWorkCancelled,
  }),
  Schema.Struct({
    ...OrchestrationV2JsonEventBaseFields,
    type: Schema.Literal("run.output-submitted"),
    payload: OrchestrationV2RunOutputSubmitted,
  }),
  Schema.Struct({
    ...OrchestrationV2JsonEventBaseFields,
    type: Schema.Literal("run-attempt.created"),
    payload: OrchestrationV2RunAttemptJson,
  }),
  Schema.Struct({
    ...OrchestrationV2JsonEventBaseFields,
    type: Schema.Literal("run-attempt.updated"),
    payload: OrchestrationV2RunAttemptJson,
  }),
  Schema.Struct({
    ...OrchestrationV2JsonEventBaseFields,
    type: Schema.Literal("node.updated"),
    payload: OrchestrationV2ExecutionNodeJson,
  }),
  Schema.Struct({
    ...OrchestrationV2JsonEventBaseFields,
    type: Schema.Literal("subagent.updated"),
    payload: OrchestrationV2SubagentJson,
  }),
  Schema.Struct({
    ...OrchestrationV2JsonEventBaseFields,
    type: Schema.Literals(["provider-session.attached", "provider-session.updated"]),
    payload: OrchestrationV2ProviderSessionJson,
  }),
  Schema.Struct({
    ...OrchestrationV2JsonEventBaseFields,
    type: Schema.Literal("provider-session.detached"),
    payload: OrchestrationV2ProviderSessionDetachedJson,
  }),
  Schema.Struct({
    ...OrchestrationV2JsonEventBaseFields,
    type: Schema.Literal("provider-thread.updated"),
    payload: OrchestrationV2ProviderThreadJson,
  }),
  Schema.Struct({
    ...OrchestrationV2JsonEventBaseFields,
    type: Schema.Literal("provider-turn.updated"),
    payload: OrchestrationV2ProviderTurnJson,
  }),
  Schema.Struct({
    ...OrchestrationV2JsonEventBaseFields,
    type: Schema.Literal("runtime-request.updated"),
    payload: OrchestrationV2RuntimeRequestJson,
  }),
  Schema.Struct({
    ...OrchestrationV2JsonEventBaseFields,
    type: Schema.Literal("message.updated"),
    payload: OrchestrationV2ConversationMessageJson,
  }),
  Schema.Struct({
    ...OrchestrationV2JsonEventBaseFields,
    type: Schema.Literal("turn-item.updated"),
    payload: OrchestrationV2TurnItemJson,
  }),
  Schema.Struct({
    ...OrchestrationV2JsonEventBaseFields,
    type: Schema.Literal("plan.updated"),
    payload: OrchestrationV2PlanArtifact,
  }),
  Schema.Struct({
    ...OrchestrationV2JsonEventBaseFields,
    type: Schema.Literal("checkpoint-scope.created"),
    payload: OrchestrationV2CheckpointScopeJson,
  }),
  Schema.Struct({
    ...OrchestrationV2JsonEventBaseFields,
    type: Schema.Literal("checkpoint.captured"),
    payload: OrchestrationV2CheckpointJson,
  }),
  Schema.Struct({
    ...OrchestrationV2JsonEventBaseFields,
    type: Schema.Literal("checkpoint.rollback-requested"),
    payload: OrchestrationV2CheckpointRollbackRequestJson,
  }),
  Schema.Struct({
    ...OrchestrationV2JsonEventBaseFields,
    type: Schema.Literal("context-handoff.updated"),
    payload: OrchestrationV2ContextHandoffJson,
  }),
  Schema.Struct({
    ...OrchestrationV2JsonEventBaseFields,
    type: Schema.Literal("context-transfer.created"),
    payload: OrchestrationV2ContextTransferJson,
  }),
  Schema.Struct({
    ...OrchestrationV2JsonEventBaseFields,
    type: Schema.Literal("context-transfer.updated"),
    payload: OrchestrationV2ContextTransferJson,
  }),
]);
export type OrchestrationV2DomainEventJson = typeof OrchestrationV2DomainEventJson.Type;

export const OrchestrationV2Command = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("thread.stop"),
    commandId: CommandId,
    threadId: ThreadId,
    reason: Schema.optional(Schema.String),
    stoppedBy: Schema.optional(OrchestrationV2ThreadReference),
    /**
     * False when the caller stops the thread's delegated tasks itself, as the server's tree walks
     * do under their caller's dispatch limit. Otherwise Stop also stops every task under the thread.
     */
    stopDelegatedTasks: Schema.optional(Schema.Boolean),
    /** Refuses the Stop once this thread no longer runs the one to stop. */
    expectedParentThreadId: Schema.optional(ThreadId),
  }),
  Schema.Struct({
    type: Schema.Literal("thread.create"),
    ...OrchestrationV2CreationFields,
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
    reviewPullRequest: Schema.optional(
      Schema.Struct({
        ...ThreadPullRequestKey.fields,
        url: TrimmedNonEmptyString,
      }),
    ),
    /** The group the new thread starts in. Ignored while Thread groups is off. */
    group: Schema.optional(ThreadGroup),
    /** Starts the thread as a captain. Refused while T3 Captains is off. */
    captain: Schema.optional(Schema.Boolean),
    /** Only the server sets this; a client's thread.create never carries one. */
    linkOrigin: Schema.optional(OrchestrationV2LinkOrigin),
    /** Only the server sets this, with `linkOrigin`, for a linked environment's delegated task. */
    delegatedFrom: Schema.optional(OrchestrationV2DelegatedFrom),
    /** Only the server sets this, for a thread another thread's agent launched. */
    launchedFrom: Schema.optional(OrchestrationV2ThreadReference),
    /** Only the server sets this, for a thread that is a workflow run's agent step. */
    workflowRun: Schema.optional(OrchestrationV2WorkflowOrigin),
    importedNativeThread: Schema.optional(
      Schema.Struct({
        ref: Schema.Struct({
          driver: ProviderDriverKind,
          nativeId: TrimmedNonEmptyString,
          strength: Schema.Literal("strong"),
        }),
        metadata: Schema.optional(OrchestrationV2ProviderThreadNativeMetadata),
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
        linkedSender: Schema.optional(OrchestrationV2LinkedSender),
        outputSchema: Schema.optional(Schema.Record(Schema.String, Schema.Json)),
        workspaceStrategy: Schema.optional(OrchestrationV2ThreadLaunchWorkspaceStrategy),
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
    /** The link the owner saw. A newer one on the thread stays open. */
    shareId: Schema.optional(GuestShareId),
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
  /** Rejects changes since snapshotAt to preserve user actions. */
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
    /**
     * Makes the thread a captain or an ordinary thread again. Starts no turn: the next message
     * opens a session for the role and tells the agent about it.
     */
    type: Schema.Literal("thread.captain.set"),
    commandId: CommandId,
    threadId: ThreadId,
    captain: Schema.Boolean,
  }),
  Schema.Struct({
    /**
     * Hands the thread to a captain, or with null takes it back from the one that runs it. The
     * thread goes on with what it does, and the captain hears about it with its next message.
     */
    type: Schema.Literal("thread.captain.assign"),
    commandId: CommandId,
    threadId: ThreadId,
    captainThreadId: Schema.NullOr(ThreadId),
    /** The captain the caller saw. Taking the thread back from another one is refused. */
    expectedCaptainThreadId: Schema.optional(ThreadId),
    /** The captain's own agent does this, so it needs no telling. */
    byCaptain: Schema.optional(Schema.Boolean),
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
    /** Resume this run's task in the same commit as the workspace change. */
    continuation: Schema.optional(Schema.Struct({ messageId: MessageId, resumeRunId: RunId })),
    /** Reject unless no message or run has landed on this thread. */
    expectedEmpty: Schema.optional(Schema.Boolean),
    limitRecovery: Schema.optional(Schema.NullOr(OrchestrationV2LimitRecoveryUpdate)),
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
    /** The caller could not tell the agent the checks status at the start, so a pass is news. */
    checksUnknown: Schema.optional(Schema.Boolean),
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
    notification: Schema.optional(OrchestrationV2Notification),
    /** Sends this pending guest message; the server uses the guest's text, not `text`. */
    guestMessageId: Schema.optional(GuestMessageId),
    ...OrchestrationV2CreationFields,
    scheduledTaskId: Schema.optional(ScheduledTaskId),
    senderThreadId: Schema.optional(ThreadId),
    linkedSender: Schema.optional(OrchestrationV2LinkedSender),
    idleCompaction: Schema.optional(OrchestrationV2IdleCompaction),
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
        workspaceStrategy: Schema.optional(OrchestrationV2ThreadLaunchWorkspaceStrategy),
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
    failure: OrchestrationV2ProviderFailure,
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
    stoppedBy: Schema.optional(OrchestrationV2ThreadReference),
    holdQueue: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({
    type: Schema.Literal("queued-message.promote-to-steer"),
    commandId: CommandId,
    threadId: ThreadId,
    queuedRunId: RunId,
    targetRunId: RunId,
    /** Consent to interrupt only this attempt to start the queued skill. */
    restartForSkillAttemptId: Schema.optional(RunAttemptId),
    /** A scheduled task's own promotion: refused unless it steers the turn as is. */
    unattended: Schema.optional(Schema.Boolean),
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
    /** Refuses once this thread no longer runs the one the message waits in. */
    expectedParentThreadId: Schema.optional(ThreadId),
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
    /** Applies only when a message-mode answer starts a turn on an idle thread. */
    modelSelection: Schema.optional(ModelSelection),
    attachmentsByQuestionId: Schema.optional(UserInputAttachments),
    /** Who answered, stamped by the server. Absent when the responder is unknown. */
    createdBy: Schema.optional(OrchestrationV2Actor),
    creationSource: Schema.optional(OrchestrationV2CreationSource),
    answeredBy: Schema.optional(OrchestrationV2ThreadReference),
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
    ...OrchestrationV2CreationFields,
    commandId: CommandId,
    sourceThreadId: ThreadId,
    targetThreadId: ThreadId,
    sourcePoint: OrchestrationV2ThreadForkSourcePoint,
    title: Schema.optional(TrimmedNonEmptyString),
    sideChat: Schema.optional(Schema.Boolean),
    createdAt: Schema.optional(Schema.DateTimeUtc),
  }),
  Schema.Struct({
    type: Schema.Literal("thread.merge_back"),
    ...OrchestrationV2CreationFields,
    commandId: CommandId,
    sourceThreadId: ThreadId,
    targetThreadId: ThreadId,
    sourcePoint: OrchestrationV2ThreadForkSourcePoint,
    createdAt: Schema.optional(Schema.DateTimeUtc),
  }),
  Schema.Struct({
    type: Schema.Literal("delegated_task.request"),
    ...OrchestrationV2CreationFields,
    commandId: CommandId,
    parentThreadId: ThreadId,
    /** Set when the task runs in another project than its parent. */
    projectId: Schema.optional(ProjectId),
    parentRunId: RunId,
    parentNodeId: NodeId,
    task: TrimmedNonEmptyString,
    title: Schema.optional(TrimmedNonEmptyString),
    modelSelection: ModelSelection,
    runtimeMode: RuntimeMode,
    interactionMode: ProviderInteractionMode,
    workspaceStrategy: Schema.optional(OrchestrationV2ThreadLaunchWorkspaceStrategy),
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
export type OrchestrationV2Command = typeof OrchestrationV2Command.Type;

// Excluded from dispatchCommand so only the server can send these.
const OrchestrationV2InternalCommand = Schema.Union([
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
    /** Set by ThreadWorkspaceService after verifying the side chat's folder is missing. */
    recoverToScratch: Schema.optional(Schema.Literal(true)),
  }),
  /** Moves a thread to a project rooted at the folder it already works in, so its cwd never changes. */
  Schema.Struct({
    type: Schema.Literal("thread.project.adopt-folder"),
    commandId: CommandId,
    threadId: ThreadId,
    projectId: ProjectId,
  }),
  Schema.Struct({
    type: Schema.Literal("thread.pull-request.merge-settlement"),
    commandId: CommandId,
    threadId: ThreadId,
    pullRequests: Schema.Array(ThreadPullRequestKey),
    /** Null: no choice. It drops a `true` left by a canceled auto-merge and keeps a `false`. */
    settleThread: Schema.NullOr(Schema.Boolean),
  }),
  /**
   * After a push, the thread's watches forget whether their checks were running, since the push
   * can start new ones. Applied to the watches as they are then, so no earlier read overwrites them.
   */
  Schema.Struct({
    type: Schema.Literal("thread.pull-request-watch.checks-reopen"),
    commandId: CommandId,
    threadId: ThreadId,
    /** A push may change the head. A CI rerun keeps it. */
    afterPush: Schema.optional(Schema.Literal(true)),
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
    /** A second push can replace the first while checks are still unanswered. */
    pushedAtBefore: Schema.optional(IsoDateTime),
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
          pushedAtBefore: Schema.optional(IsoDateTime),
          endedWatch: Schema.optional(ThreadPullRequestWatch),
          includesRemarks: Schema.optional(Schema.Boolean),
        }),
      ),
    ),
    wake: Schema.optional(
      Schema.Struct({
        messageId: MessageId,
        text: Schema.String,
        notification: OrchestrationV2Notification,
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
   * Turns a thread that claims a parent in `environmentId` into a thread of its own, launched
   * from there. Changes nothing unless the claim still names that parent.
   */
  Schema.Struct({
    type: Schema.Literal("thread.delegated-from.release"),
    commandId: CommandId,
    threadId: ThreadId,
    environmentId: EnvironmentId,
    parentThreadId: ThreadId,
    /** `environmentId` is this environment's own, which the orchestrator does not know. */
    sameEnvironment: Schema.optional(Schema.Boolean),
  }),
  /** Hands this thread to a captain in a linked environment, or with null releases that takeover. */
  Schema.Struct({
    type: Schema.Literal("thread.captain-claim.set"),
    commandId: CommandId,
    threadId: ThreadId,
    claimId: TrimmedNonEmptyString,
    captain: Schema.NullOr(
      Schema.Struct({ environmentId: EnvironmentId, threadId: ThreadId, title: Schema.String }),
    ),
  }),
  /** The captain's half: records a thread it took over in a linked environment, or its loss. */
  Schema.Struct({
    type: Schema.Literal("thread.linked-thread.set"),
    commandId: CommandId,
    threadId: ThreadId,
    /** The captain's own agent does this, so it needs no telling. */
    byCaptain: Schema.optional(Schema.Boolean),
    change: Schema.Union([
      Schema.Struct({
        type: Schema.Literal("add"),
        linked: OrchestrationV2LinkedThreadClaim,
        /** What the thread does now, which reports to the captain. */
        runs: Schema.Array(Schema.Struct({ runId: RunId, queued: Schema.Boolean })),
      }),
      Schema.Struct({ type: Schema.Literal("remove"), claimId: TrimmedNonEmptyString }),
    ]),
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
    handoff: Schema.NullOr(OrchestrationV2ThreadHandoff),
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
    remoteChild: OrchestrationV2RemoteTaskChild,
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
    remoteResultRunId: Schema.optional(RunId),
    openQuestionRequestIds: OrchestrationV2Subagent.fields.openQuestionRequestIds,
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
    /** Set when only the turn was interrupted: its delegated tasks still work, unlike after Stop. */
    keepDelegatedTasks: Schema.optional(Schema.Literal(true)),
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
    delivery: Schema.optional(OrchestrationV2SecretRequestDelivery),
    fields: Schema.optional(Schema.Array(OrchestrationV2SecretRequestField)),
    secretStatus: OrchestrationV2SecretRequestStatus,
  }),
  /** A captain's question for its user, who answers with a message while its agent goes on. */
  Schema.Struct({
    type: Schema.Literal("captain_question.record"),
    commandId: CommandId,
    threadId: ThreadId,
    runId: RunId,
    question: TrimmedNonEmptyString,
    choices: Schema.Array(TrimmedNonEmptyString),
  }),
  /** Where a captain says its work stands. Null once the run ended without it saying so. */
  Schema.Struct({
    type: Schema.Literal("captain_status.record"),
    commandId: CommandId,
    threadId: ThreadId,
    runId: RunId,
    status: Schema.NullOr(TrimmedNonEmptyString),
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
    handoffStatus: OrchestrationV2HandoffRequestStatus,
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
    linkStatus: OrchestrationV2LinkRequestStatus,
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
        notification: OrchestrationV2Notification,
      }),
    ),
  }),
]);
export type OrchestrationV2InternalCommand = typeof OrchestrationV2InternalCommand.Type;

export type OrchestrationV2ServerCommand = OrchestrationV2Command | OrchestrationV2InternalCommand;

export const ORCHESTRATION_V2_WS_METHODS = {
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

export const OrchestrationV2SubscribeCommandOutputInput = Schema.Struct({
  threadId: ThreadId,
  itemId: TurnItemId,
});
export type OrchestrationV2SubscribeCommandOutputInput =
  typeof OrchestrationV2SubscribeCommandOutputInput.Type;

/** Unpersisted stream for expanded rows: replace resets the bounded tail, append extends it, and running:false ends it.
 * Feed both through @t3tools/shared/terminalOutput appendTerminalOutput: an escape or a line redraw can span frames. */
export const OrchestrationV2CommandOutputFrame = Schema.Struct({
  kind: Schema.Literals(["replace", "append"]),
  text: Schema.String,
  /** The provider returned a preview. Null when the saved path is unavailable. */
  savedOutputPath: Schema.optional(Schema.NullOr(Schema.String)),
  /** Earlier output was dropped to keep the tail bounded. */
  truncated: Schema.Boolean,
  running: Schema.Boolean,
});
export type OrchestrationV2CommandOutputFrame = typeof OrchestrationV2CommandOutputFrame.Type;

export class OrchestrationV2CommandOutputError extends Schema.TaggedError<OrchestrationV2CommandOutputError>()(
  "OrchestrationV2CommandOutputError",
  {
    threadId: ThreadId,
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export const OrchestrationV2SubscribePromptSuggestionInput = Schema.Struct({
  threadId: ThreadId,
});

/** Unpersisted predicted next prompt for the run that produced it; null when there is none. */
export const OrchestrationV2PromptSuggestion = Schema.NullOr(
  Schema.Struct({ runId: RunId, text: Schema.String }),
);
export type OrchestrationV2PromptSuggestion = typeof OrchestrationV2PromptSuggestion.Type;

export const OrchestrationV2GetArchivedShellSnapshotInput = Schema.Struct({
  compactShell: Schema.optionalKey(Schema.Boolean),
  compactIds: Schema.optionalKey(Schema.Boolean),
});
export type OrchestrationV2GetArchivedShellSnapshotInput =
  typeof OrchestrationV2GetArchivedShellSnapshotInput.Type;

export const OrchestrationV2ArchivedShellSnapshot = withCompactShellWire(
  Schema.Struct({
    schemaVersion: PositiveInt,
    snapshotSequence: NonNegativeInt,
    projects: Schema.Array(OrchestrationProjectShell),
    threads: Schema.Array(OrchestrationV2ThreadShell),
    compactShell: CompactShellMarker,
    idTable: IdTableMarker,
  }),
  () => ({
    kind: "snapshot",
    key: null,
    emptyArrays: ["projects", "threads"],
  }),
);
export type OrchestrationV2ArchivedShellSnapshot = typeof OrchestrationV2ArchivedShellSnapshot.Type;

export const OrchestrationV2ThreadLaunchInput = Schema.Struct({
  commandId: CommandId,
  creationSource: Schema.optional(OrchestrationV2CreationSource),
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
  /** Starts a new thread as a captain. Refused while T3 Captains is off. */
  captain: Schema.optional(Schema.Boolean),
  initialMessage: Schema.optional(
    Schema.Struct({
      messageId: Schema.optional(MessageId),
      text: Schema.String,
      context: Schema.optional(OrchestrationMessageContext),
      attachments: Schema.Array(ChatAttachment),
    }),
  ),
});
export type OrchestrationV2ThreadLaunchInput = typeof OrchestrationV2ThreadLaunchInput.Type;

export const OrchestrationV2ThreadLaunchResult = Schema.Struct({
  threadId: ThreadId,
  projection: OrchestrationV2ThreadProjection,
  resumed: Schema.Boolean,
  /** The initial message's commit sequence. Older servers omit it. */
  sequence: Schema.optionalKey(NonNegativeInt),
});
export type OrchestrationV2ThreadLaunchResult = typeof OrchestrationV2ThreadLaunchResult.Type;

export const OrchestrationV2DispatchCommandResult = Schema.Struct({
  sequence: NonNegativeInt,
});
export type OrchestrationV2DispatchCommandResult = typeof OrchestrationV2DispatchCommandResult.Type;

const OrchestrationV2ProjectionRecordField = Schema.Literals([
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

export const OrchestrationV2GetThreadProjectionInput = Schema.Struct({
  threadId: ThreadId,
  acceptPrunedOffWindowMessages: Schema.optionalKey(Schema.Boolean),
  /** Optional record slices to load alongside `thread`; omitted loads the bounded snapshot. */
  fields: Schema.optionalKey(Schema.Array(OrchestrationV2ProjectionRecordField)),
  /** Narrow `"subagents"` to one subagent when `fields` includes it. */
  subagentId: Schema.optionalKey(NodeId),
  /** Omit checkpoint file arrays when callers only resolve checkpoint IDs and ordinals. */
  omitCheckpointFiles: Schema.optionalKey(Schema.Boolean),
});
export type OrchestrationV2GetThreadProjectionInput =
  typeof OrchestrationV2GetThreadProjectionInput.Type;

export const OrchestrationV2SubscribeShellInput = Schema.Struct({
  afterSequence: Schema.optionalKey(NonNegativeInt),
  eventLogId: EventLogId,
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
  /**
   * With `omitOlderSettled`, snapshots also leave out delegated tasks settled before the same cut
   * and count them in `olderSettled.delegatedCounts`. Older servers ignore it.
   */
  omitOlderDelegatedTasks: Schema.optionalKey(Schema.Boolean),
  /** Encodes shell rows without default/derived fields on snapshots and thread/project updates. */
  compactShell: Schema.optionalKey(Schema.Boolean),
  /** Interns repeated shell IDs, paths, and model identifiers in snapshot responses. */
  compactIds: Schema.optionalKey(Schema.Boolean),
  /** Accepts `cursor` sequence heartbeats and sparse `thread.patched` deltas on the stream. */
  acceptShellDeltas: Schema.optionalKey(Schema.Boolean),
});
export type OrchestrationV2SubscribeShellInput = typeof OrchestrationV2SubscribeShellInput.Type;

export const OrchestrationV2GetThreadFamilyInput = Schema.Struct({
  threadId: ThreadId,
  compactShell: Schema.optionalKey(Schema.Boolean),
  compactIds: Schema.optionalKey(Schema.Boolean),
});
export type OrchestrationV2GetThreadFamilyInput = typeof OrchestrationV2GetThreadFamilyInput.Type;

/**
 * The active threads that share the requested thread's `lineage.rootThreadId`: the root, its
 * forks, and their whole subagent trees, in any run state. An unknown thread has an empty family;
 * a deleted one still names its root.
 */
export const OrchestrationV2ThreadFamily = withCompactShellWire(
  Schema.Struct({
    snapshotSequence: NonNegativeInt,
    threads: Schema.Array(OrchestrationV2ThreadShell),
    compactShell: CompactShellMarker,
    idTable: IdTableMarker,
  }),
  () => ({
    kind: "snapshot",
    key: null,
    emptyArrays: ["threads"],
  }),
);
export type OrchestrationV2ThreadFamily = typeof OrchestrationV2ThreadFamily.Type;

export const OrchestrationV2GetThreadTitlesInput = Schema.Struct({
  threadIds: Schema.Array(ThreadId),
});

/** Titles of the requested threads that exist, archived ones included. Deleted and unknown ids are absent. */
export const OrchestrationV2ThreadTitles = Schema.Record(ThreadId, Schema.String);

export const OrchestrationV2ThreadLinkMetadata = Schema.Struct({
  title: Schema.String,
  projectId: Schema.NullOr(ProjectId),
});
export type OrchestrationV2ThreadLinkMetadata = typeof OrchestrationV2ThreadLinkMetadata.Type;

export const OrchestrationV2GetWorktreeThreadIdsInput = Schema.Struct({
  worktreePath: TrimmedNonEmptyString,
});
export type OrchestrationV2GetWorktreeThreadIdsInput =
  typeof OrchestrationV2GetWorktreeThreadIdsInput.Type;

/**
 * The client's thread search, limited to `projectIds` when given (older servers ignore it). With
 * `olderSettledBefore`, the result also carries the rows of the best matching threads settled
 * before it, which shells that omit older settled threads leave out. Send that and the other extra
 * keys only to servers that advertise `shellOlderSettled`.
 */
export const OrchestrationV2SearchThreadsInput = Schema.Struct({
  ...OrchestrationSearchThreadsInput.fields,
  olderSettledBefore: Schema.optionalKey(IsoDateTime),
  projectIds: Schema.optionalKey(Schema.Array(ProjectId)),
  /** The client's name for this environment, which its own ranking also matches. */
  environmentLabel: Schema.optionalKey(Schema.String),
  /** Skips message search, for pickers that match titles only. */
  titlesOnly: Schema.optionalKey(Schema.Boolean),
});
export type OrchestrationV2SearchThreadsInput = typeof OrchestrationV2SearchThreadsInput.Type;

export const OrchestrationV2SearchThreadsResult = Schema.Struct({
  ...OrchestrationSearchThreadsResult.fields,
  snapshotSequence: Schema.optionalKey(NonNegativeInt),
  threads: Schema.optionalKey(Schema.Array(OrchestrationV2ThreadShell)),
});
export type OrchestrationV2SearchThreadsResult = typeof OrchestrationV2SearchThreadsResult.Type;

/** Where a page of older settled threads starts: below this settle time, then after this id. */
export const OrchestrationV2OlderSettledCursor = Schema.Struct({
  settledAt: IsoDateTime,
  threadId: Schema.optionalKey(ThreadId),
});
export type OrchestrationV2OlderSettledCursor = typeof OrchestrationV2OlderSettledCursor.Type;

export const OrchestrationV2GetOlderSettledThreadsInput = Schema.Struct({
  before: OrchestrationV2OlderSettledCursor,
  /** Every project when absent. */
  projectIds: Schema.optionalKey(Schema.Array(ProjectId)),
  /**
   * Also lists and counts tasks these environments delegated here. Send only after a snapshot
   * with `olderSettled.delegatedCounts`.
   */
  delegatedFromEnvironmentIds: Schema.optionalKey(Schema.Array(EnvironmentId)),
  /** 0 reads only the counts. */
  limit: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 50 })),
  compactShell: Schema.optionalKey(Schema.Boolean),
  compactIds: Schema.optionalKey(Schema.Boolean),
});
export type OrchestrationV2GetOlderSettledThreadsInput =
  typeof OrchestrationV2GetOlderSettledThreadsInput.Type;

/**
 * Older settled threads below the cursor, newest settle first (`settledAt` desc, then id asc). A
 * `limit: 0` read fills `counts` instead: the older settled threads below the cursor per project,
 * as `OrchestrationV2OlderSettledThreads.counts` count them. A cursor without an id is strict.
 */
export const OrchestrationV2OlderSettledThreadsPage = withCompactShellWire(
  Schema.Struct({
    snapshotSequence: NonNegativeInt,
    threads: Schema.Array(OrchestrationV2ThreadShell),
    counts: Schema.Array(OrchestrationV2OlderSettledCount),
    compactShell: CompactShellMarker,
    idTable: IdTableMarker,
  }),
  () => ({
    kind: "snapshot",
    key: null,
    emptyArrays: ["threads", "counts"],
  }),
);
export type OrchestrationV2OlderSettledThreadsPage =
  typeof OrchestrationV2OlderSettledThreadsPage.Type;

/** Active and archived threads on a worktree path or in a folder inside it, including subagent children a shell may leave out. */
export const OrchestrationV2WorktreeThreadIds = Schema.Struct({
  threadIds: Schema.Array(ThreadId),
});
export type OrchestrationV2WorktreeThreadIds = typeof OrchestrationV2WorktreeThreadIds.Type;

export const OrchestrationV2SubscribeThreadInput = Schema.Struct({
  threadId: ThreadId,
  afterSequence: Schema.optionalKey(NonNegativeInt),
  eventLogId: EventLogId,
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
  /** The client draws history gaps, so a bounded snapshot may carry `historyGapCursor`. */
  acceptHistoryGap: Schema.optionalKey(Schema.Boolean),
  /** The client keeps the thread warm with nobody reading it, so its progress may be saved less often. */
  background: Schema.optionalKey(Schema.Boolean),
});
export type OrchestrationV2SubscribeThreadInput = typeof OrchestrationV2SubscribeThreadInput.Type;

export const OrchestrationV2ThreadDetailSnapshot = Schema.Struct({
  snapshotSequence: NonNegativeInt,
  eventLogId: EventLogId,
  projection: OrchestrationV2ThreadProjection,
  /** With hasMoreHistory/cursor, this projection is a bounded window, not a complete timeline. */
  historyCursor: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString)),
  hasMoreHistory: Schema.optionalKey(Schema.Boolean),
  latestLocalTurnOrdinal: Schema.optionalKey(Schema.NullOr(NonNegativeInt)),
  /**
   * Set only for clients that accept a history gap: the newest turn is too long to load whole,
   * so the window holds its prompt, then the turn's latest rows. This cursor loads the rows
   * between them, newest first; `historyCursor` loads the rows before the prompt.
   */
  historyGapCursor: Schema.optionalKey(TrimmedNonEmptyString),
});
export type OrchestrationV2ThreadDetailSnapshot = typeof OrchestrationV2ThreadDetailSnapshot.Type;

/** Keep historyCursor opaque; resume events with afterSequence = snapshotSequence. */
export const OrchestrationV2ThreadBoundedSnapshot = withRecordIdTable(
  Schema.Struct({
    snapshotSequence: NonNegativeInt,
    eventLogId: EventLogId,
    projection: OrchestrationV2ThreadProjection,
    historyCursor: Schema.NullOr(TrimmedNonEmptyString),
    hasMoreHistory: Schema.Boolean,
    latestLocalTurnOrdinal: Schema.NullOr(NonNegativeInt),
    historyGapCursor: Schema.optionalKey(TrimmedNonEmptyString),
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
export type OrchestrationV2ThreadBoundedSnapshot = typeof OrchestrationV2ThreadBoundedSnapshot.Type;

export const OrchestrationV2ThreadHistoryPage = withRecordIdTable(
  Schema.Struct({
    snapshotSequence: NonNegativeInt,
    items: projectedTurnItemArray(
      OrchestrationV2ProjectedTurnItem,
      OrchestrationV2ProjectedTurnItem.mapFields((fields) => ({
        ...fields,
        item: ForwardCompatibleUnion(OrchestrationV2TurnItem.members, "type"),
      })),
    ),
    nextCursor: Schema.NullOr(TrimmedNonEmptyString),
    hasMoreHistory: Schema.Boolean,
    /** Records of the page's subagent items, which a bounded snapshot can omit. */
    subagents: Schema.optionalKey(Schema.Array(OrchestrationV2Subagent)),
    /** Records of the page's message items, which a bounded snapshot can omit. */
    messages: Schema.optionalKey(Schema.Array(OrchestrationV2ConversationMessage)),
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
export type OrchestrationV2ThreadHistoryPage = typeof OrchestrationV2ThreadHistoryPage.Type;

const knownDomainEventTypes: ReadonlySet<string> = new Set(
  OrchestrationV2DomainEvent.members.flatMap((member) => {
    const type = member.fields.type;
    return "literals" in type ? type.literals : [type.literal];
  }),
);

export function isKnownOrchestrationV2EventType(type: string): boolean {
  return knownDomainEventTypes.has(type);
}

// Skip unknown event or turn-item types while advancing the resume cursor.
const OrchestrationV2UnknownThreadStreamEvent = Schema.Struct({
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

const OrchestrationV2ThreadTextDelta = Schema.Union([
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
export type OrchestrationV2ThreadTextDelta = typeof OrchestrationV2ThreadTextDelta.Type;

export const OrchestrationV2ThreadStreamItem = withRecordIdTable(
  Schema.Union([
    Schema.Struct({
      kind: Schema.Literal("synchronized"),
      eventLogId: EventLogId,
    }),
    Schema.Struct({
      kind: Schema.Literal("snapshot"),
      snapshotSequence: NonNegativeInt,
      projection: OrchestrationV2ThreadProjection,
      historyCursor: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString)),
      hasMoreHistory: Schema.optionalKey(Schema.Boolean),
      latestLocalTurnOrdinal: Schema.optionalKey(Schema.NullOr(NonNegativeInt)),
      historyGapCursor: Schema.optionalKey(TrimmedNonEmptyString),
      turnItemsOmitLocalVisible: Schema.optionalKey(Schema.Literal(true)),
      /** For linked thread views that opt in to reusing an unchanged snapshot. */
      snapshotHash: Schema.optionalKey(Schema.String),
      idTable: IdTableMarker,
    }),
    Schema.Struct({
      kind: Schema.Literal("event"),
      sequence: NonNegativeInt,
      event: OrchestrationV2DomainEvent,
    }),
    ...OrchestrationV2ThreadTextDelta.members,
    OrchestrationV2UnknownThreadStreamEvent,
  ]),
  (item) => (item.kind === "snapshot" ? "projection" : undefined),
);
export type OrchestrationV2ThreadStreamItem = typeof OrchestrationV2ThreadStreamItem.Type;

export class OrchestrationV2DispatchCommandError extends Schema.TaggedError<OrchestrationV2DispatchCommandError>()(
  "OrchestrationV2DispatchCommandError",
  {
    commandId: CommandId,
    commandType: Schema.String,
    message: Schema.String,
    detail: Schema.optional(Schema.String),
    /** Absent from older servers. */
    code: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export class OrchestrationV2GetThreadProjectionError extends Schema.TaggedError<OrchestrationV2GetThreadProjectionError>()(
  "OrchestrationV2GetThreadProjectionError",
  {
    threadId: ThreadId,
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export class OrchestrationV2GetShellSnapshotError extends Schema.TaggedError<OrchestrationV2GetShellSnapshotError>()(
  "OrchestrationV2GetShellSnapshotError",
  {
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export class OrchestrationV2ThreadLaunchError extends Schema.TaggedError<OrchestrationV2ThreadLaunchError>()(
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

export const OrchestrationV2StopWorkflowInput = Schema.Struct({
  threadId: ThreadId,
  subagentId: NodeId,
});
export type OrchestrationV2StopWorkflowInput = typeof OrchestrationV2StopWorkflowInput.Type;

export class OrchestrationV2StopWorkflowError extends Schema.TaggedError<OrchestrationV2StopWorkflowError>()(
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

export const OrchestrationV2ForceStopThreadInput = Schema.Struct({
  threadId: ThreadId,
  /** The run the user saw ignore Stop; Force stop refuses once a newer run has started. */
  runId: Schema.optionalKey(RunId),
});
export type OrchestrationV2ForceStopThreadInput = typeof OrchestrationV2ForceStopThreadInput.Type;

export const OrchestrationV2ForceStopThreadResult = Schema.Struct({
  /**
   * `killed`: its own agent processes were killed. `released`: its provider session was torn
   * down (killing the agent's process group) or handed to its newer run. `releasing`: teardown
   * continues on the server. `shared`: the agent process also works for `sharedWithThreadIds`,
   * so only this thread's turn was ended.
   */
  outcome: Schema.Literals(["killed", "released", "releasing", "shared"]),
  sharedWithThreadIds: Schema.Array(ThreadId),
});
export type OrchestrationV2ForceStopThreadResult = typeof OrchestrationV2ForceStopThreadResult.Type;

export class OrchestrationV2ForceStopThreadError extends Schema.TaggedError<OrchestrationV2ForceStopThreadError>()(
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

export const OrchestrationV2GetWorkflowScriptInput = Schema.Struct({
  threadId: ThreadId,
  scriptPath: TrimmedNonEmptyString,
});
export type OrchestrationV2GetWorkflowScriptInput =
  typeof OrchestrationV2GetWorkflowScriptInput.Type;

export const OrchestrationV2GetWorkflowScriptResult = Schema.Struct({
  scriptPath: TrimmedNonEmptyString,
  contents: Schema.String,
  truncated: Schema.Boolean,
});
export type OrchestrationV2GetWorkflowScriptResult =
  typeof OrchestrationV2GetWorkflowScriptResult.Type;

/** Names a provider-native subagent's child thread. */
export const OrchestrationV2GetNativeChildWorkInput = Schema.Struct({
  threadId: ThreadId,
});
export type OrchestrationV2GetNativeChildWorkInput =
  typeof OrchestrationV2GetNativeChildWorkInput.Type;

export const OrchestrationV2NativeChildStep = Schema.Struct({
  index: NonNegativeInt,
  type: Schema.String,
  status: Schema.NullOr(Schema.String),
  text: Schema.NullOr(Schema.String),
  toolCalls: Schema.Array(Schema.Struct({ name: Schema.String, input: Schema.String })),
});
export type OrchestrationV2NativeChildStep = typeof OrchestrationV2NativeChildStep.Type;

/** Read-only: native children cannot take messages. */
export const OrchestrationV2NativeChildWork = Schema.Struct({
  conversationId: TrimmedNonEmptyString,
  role: Schema.String,
  prompt: Schema.String,
  /** Null when the provider has no readable transcript for this child. */
  steps: Schema.NullOr(Schema.Array(OrchestrationV2NativeChildStep)),
  /** Earlier steps were left out to keep the read bounded. */
  truncated: Schema.Boolean,
});
export type OrchestrationV2NativeChildWork = typeof OrchestrationV2NativeChildWork.Type;

/** Empty when the provider's records do not prove which children the subagent launched. */
export const OrchestrationV2GetNativeChildWorkResult = Schema.Struct({
  children: Schema.Array(OrchestrationV2NativeChildWork),
});
export type OrchestrationV2GetNativeChildWorkResult =
  typeof OrchestrationV2GetNativeChildWorkResult.Type;

export class OrchestrationV2GetNativeChildWorkError extends Schema.TaggedError<OrchestrationV2GetNativeChildWorkError>()(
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

export const OrchestrationV2GetTurnItemInput = Schema.Struct({
  threadId: ThreadId,
  itemId: TurnItemId,
  revision: Schema.optional(Schema.String),
});
export type OrchestrationV2GetTurnItemInput = typeof OrchestrationV2GetTurnItemInput.Type;

export const OrchestrationV2GetTurnItemResult = Schema.Struct({
  item: Schema.NullOr(OrchestrationV2TurnItem),
});
export type OrchestrationV2GetTurnItemResult = typeof OrchestrationV2GetTurnItemResult.Type;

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

export const OrchestrationV2SearchThreadInput = Schema.Struct({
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
  /** The client's translation of an answered card's "None selected" label; English when omitted. */
  noneSelectedLabel: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
  /** Enables sent-message results only for clients that render and locate those rows. */
  findSentMessages: Schema.optionalKey(Schema.Boolean),
  /** Skips the work a captain's chat hides. Clients leave it out while they show that work. */
  skipCaptainWork: Schema.optionalKey(Schema.Boolean),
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
export type OrchestrationV2SearchThreadInput = typeof OrchestrationV2SearchThreadInput.Type;

export const OrchestrationV2ThreadFindMatch = Schema.Struct({
  entryId: TrimmedNonEmptyString,
  runId: Schema.NullOr(RunId),
  occurrence: NonNegativeInt,
});
export const OrchestrationV2SearchThreadResult = Schema.Struct({
  complete: Schema.optionalKey(Schema.Boolean),
  snapshotSequence: NonNegativeInt,
  totalMatches: NonNegativeInt,
  activeIndex: NonNegativeInt,
  match: Schema.NullOr(OrchestrationV2ThreadFindMatch),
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
export type OrchestrationV2SearchThreadResult = typeof OrchestrationV2SearchThreadResult.Type;

export class OrchestrationV2SearchThreadError extends Schema.TaggedError<OrchestrationV2SearchThreadError>()(
  "OrchestrationV2SearchThreadError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not search this thread. Please retry.";
  }
}

export const OrchestrationV2RpcSchemas = {
  searchThread: {
    input: OrchestrationV2SearchThreadInput,
    output: OrchestrationV2SearchThreadResult,
  },
  dispatchCommand: {
    input: OrchestrationV2Command,
    output: OrchestrationV2DispatchCommandResult,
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
    input: OrchestrationV2GetArchivedShellSnapshotInput,
    output: OrchestrationV2ArchivedShellSnapshot,
  },
  getThreadFamily: {
    input: OrchestrationV2GetThreadFamilyInput,
    output: OrchestrationV2ThreadFamily,
  },
  getThreadTitles: {
    input: OrchestrationV2GetThreadTitlesInput,
    output: OrchestrationV2ThreadTitles,
  },
  getThreadLinkMetadata: {
    input: OrchestrationV2GetThreadTitlesInput,
    output: Schema.Record(ThreadId, OrchestrationV2ThreadLinkMetadata),
  },
  getWorktreeThreadIds: {
    input: OrchestrationV2GetWorktreeThreadIdsInput,
    output: OrchestrationV2WorktreeThreadIds,
  },
  getOlderSettledThreads: {
    input: OrchestrationV2GetOlderSettledThreadsInput,
    output: OrchestrationV2OlderSettledThreadsPage,
  },
  getThreadProjection: {
    input: OrchestrationV2GetThreadProjectionInput,
    output: OrchestrationV2ThreadProjection,
  },
  stopWorkflow: {
    input: OrchestrationV2StopWorkflowInput,
    output: Schema.Void,
  },
  forceStopThread: {
    input: OrchestrationV2ForceStopThreadInput,
    output: OrchestrationV2ForceStopThreadResult,
  },
  getWorkflowScript: {
    input: OrchestrationV2GetWorkflowScriptInput,
    output: OrchestrationV2GetWorkflowScriptResult,
  },
  getNativeChildWork: {
    input: OrchestrationV2GetNativeChildWorkInput,
    output: OrchestrationV2GetNativeChildWorkResult,
  },
  getTurnItem: {
    input: OrchestrationV2GetTurnItemInput,
    output: OrchestrationV2GetTurnItemResult,
  },
  launchThread: {
    input: OrchestrationV2ThreadLaunchInput,
    output: OrchestrationV2ThreadLaunchResult,
  },
  subscribeShell: {
    input: OrchestrationV2SubscribeShellInput,
    output: OrchestrationV2ShellStreamItem,
  },
  subscribeThread: {
    input: OrchestrationV2SubscribeThreadInput,
    output: OrchestrationV2ThreadStreamItem,
  },
  subscribeCommandOutput: {
    input: OrchestrationV2SubscribeCommandOutputInput,
    output: OrchestrationV2CommandOutputFrame,
  },
  subscribePromptSuggestion: {
    input: OrchestrationV2SubscribePromptSuggestionInput,
    output: OrchestrationV2PromptSuggestion,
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
