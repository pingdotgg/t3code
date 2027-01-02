import * as ProgressBuffer from "./ProgressBuffer.ts";
import type { ProjectThreadAwarenessV2Input } from "@t3tools/shared/agentAwareness";
import {
  type PlanId,
  GuestMessageId,
  GuestShareId,
  type ProviderSessionId,
  type ProviderThreadId,
  type ProviderTurnId,
  type RunAttemptId,
  RunId,
  MessageId,
  RuntimeRequestId,
  CheckpointScopeId,
  CheckpointId,
  EnvironmentId,
  ThreadId,
  TurnItemId,
  NodeId,
  ProjectId,
} from "@t3tools/contracts/baseSchemas";
import { type GuestShareListResult, pendingGuestMessageCount } from "@t3tools/contracts/guestShare";
import {
  isIntermediateCheckpointBaseline,
  isOrchestrationV2WorkActive,
  findProviderHandoffAtRewindBoundary,
  applyOrchestrationV2ThreadVisit,
  IDLE_COMPACTION_TEXT,
  idleCompactionOf,
  isProviderNativeSubagentThread,
  isQueuedProviderThreadPlaceholder,
  OrchestrationV2AppThreadJson as OrchestrationV2AppThreadJsonSchema,
  OrchestrationV2DelegatedCompletionTaskDeliveryState as OrchestrationV2DelegatedCompletionTaskDeliveryStateSchema,
  OrchestrationV2Subagent as OrchestrationV2SubagentSchema,
  OrchestrationV2RemoteTaskChild,
  OrchestrationV2CheckpointJson as OrchestrationV2CheckpointJsonSchema,
  OrchestrationV2CheckpointScopeJson as OrchestrationV2CheckpointScopeJsonSchema,
  OrchestrationV2ContextHandoffJson as OrchestrationV2ContextHandoffJsonSchema,
  OrchestrationV2ContextTransferJson as OrchestrationV2ContextTransferJsonSchema,
  OrchestrationV2ConversationMessageJson as OrchestrationV2ConversationMessageJsonSchema,
  OrchestrationV2ExecutionNodeJson as OrchestrationV2ExecutionNodeJsonSchema,
  OrchestrationV2PlanArtifact as OrchestrationV2PlanArtifactSchema,
  OrchestrationV2ProviderSessionJson as OrchestrationV2ProviderSessionJsonSchema,
  OrchestrationV2ProviderThreadJson as OrchestrationV2ProviderThreadJsonSchema,
  OrchestrationV2ProviderTurnJson as OrchestrationV2ProviderTurnJsonSchema,
  OrchestrationV2RunAttemptJson as OrchestrationV2RunAttemptJsonSchema,
  OrchestrationV2RunJson as OrchestrationV2RunJsonSchema,
  OrchestrationV2RuntimeRequestJson as OrchestrationV2RuntimeRequestJsonSchema,
  OrchestrationV2SubagentJson as OrchestrationV2SubagentJsonSchema,
  OrchestrationV2TurnItemJson as OrchestrationV2TurnItemJsonSchema,
  ORCHESTRATION_V2_HANDOFF_BLOCKING_RUN_STATUSES,
  orchestrationV2RunWorkStartedAt,
  type OrchestrationV2ThreadLinkMetadata,
  type OrchestrationV2SearchThreadInput,
  type OrchestrationV2SearchThreadResult,
  type OrchestrationV2ThreadHistoryPage,
  type OrchestrationV2AppThread,
  type OrchestrationV2Checkpoint,
  type OrchestrationV2CheckpointScope,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2PlanArtifact,
  type OrchestrationV2PendingBackgroundTask,
  type OrchestrationV2PendingRuntimeRequestSummary,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ContextHandoff,
  type OrchestrationV2ContextTransfer,
  type OrchestrationV2DelegatedCompletionTaskDeliveryState,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2OlderSettledCount,
  type OrchestrationV2OlderSettledCursor,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2ThreadForkSourcePoint,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadShellSnapshot,
  type OrchestrationV2ShellThreadStatus,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ProviderRequestKind } from "@t3tools/contracts/providerPolicy";
import { applyThreadPullRequestLinkUpdate } from "../sourceControl/threadPullRequests.ts";
import { projectTurnItemForWire } from "./WireProjection.ts";
import * as Digest from "effect/crypto/Digest";
import * as Stream from "effect/Stream";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { HANDOFF_COMMAND_OUTPUT_CHARS } from "@t3tools/provider-core/server/handoffBudget";
import { makeThreadFind } from "./ThreadFind.ts";
import { isSlashCommandMessage } from "./ContextHandoffDelivery.ts";
import { unsentManualContinuationSource } from "@t3tools/shared/orchestrationV2ManualContinuation";
import { truncatedCommandNotificationPrefix } from "@t3tools/shared/toolActivity";
import {
  latestRootProviderFailure,
  latestUnheldRun,
  refusedContinuationRetryAt,
  runRanAfter,
  threadErrorSummary,
  usageLimitRunPresentedAsLatest,
} from "@t3tools/shared/orchestrationV2ThreadError";
import { threadPullRequestsOf } from "../sourceControl/threadPullRequests.ts";
import {
  anchorsModelSwitch,
  isModelSwitchCandidate,
  isShownUserMessageItem,
} from "./modelSwitch.ts";
import {
  createOrchestrationV2TurnItemVisibility,
  withPreviousProviderTurnUsage,
} from "@t3tools/shared/orchestrationV2Timeline";
import {
  deriveBlockedOnThreadWait,
  derivePendingBackgroundWork,
  deriveRunningSubagentCount,
  deriveWorkflowAgentCounts,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";

import { MCP_APP_OUTPUT_KEY } from "@t3tools/shared/mcpApp";
import { resolveT3McpToolId } from "@t3tools/shared/t3McpToolPresentation";
import {
  CAPTAIN_ROLE_ITEM_PREFIX,
  MESSAGE_USER_TOOL_NAME,
  homeWidgetIdFromToolItem,
  htmlRenderFromToolItem,
  sentMessageFromToolItem,
} from "@t3tools/shared/toolOutput";
import { normalizeProjectPathForComparison } from "@t3tools/shared/path";
import { TURN_FOLD_CLASSIFICATION_TEXT_MAX_CHARS } from "@t3tools/shared/turnFoldReplies";
import { threadHtmlRenderAttachmentIds } from "../attachmentStore.ts";
import { DELEGATED_TASK_MESSAGE_CONDITION } from "./delegatedTaskMessage.ts";
import {
  DEFERRED_COMMAND_MESSAGE_CONDITION,
  JAVASCRIPT_TRIM_WHITESPACE,
} from "./deferredCommandMessage.ts";
import { cjkSearchPairs, readableSearchText } from "./messageSearchIndex.ts";
import { PULL_REQUEST_WATCH_CANDIDATE_CONDITION } from "./pullRequestWatch.ts";
import {
  OPEN_REMOTE_DELEGATED_TASK,
  REMOTE_DELEGATED_TASK_CONDITION,
} from "./remoteDelegatedTask.ts";
import {
  isFoldableTurnItemCandidate,
  isFoldableWorkItem,
  isThreadHistoryHumanUserMessage,
  isThreadHistoryUserTurn,
  isConversationHistoryItem,
  OLDER_THREAD_HISTORY_PAGE_POLICY,
  normalizeDeferredWorkMode,
  planDeferredWorkGroups,
  type DeferredWorkGroup,
  THREAD_HISTORY_DETACH_MIN_ROWS,
  THREAD_HISTORY_DETACHED_LEAD_ROWS,
  THREAD_HISTORY_DETACHED_LEAD_TURNS,
  THREAD_HISTORY_DETACHED_PAGE_POLICY,
  THREAD_HISTORY_DETACHED_TRAILING_ROWS,
  THREAD_HISTORY_MAX_RAW_TURNS,
  missingInterruptRequests,
  DEFERRED_WORK_ITEM_TYPES,
  STEP_NODE_ITEM_TYPES,
  isStepNodeItem,
  decodeThreadHistoryCursor,
  deferWorkHistoryRows,
  findCursorEndIndex,
  selectDeferredWorkPage,
  selectTurnFoldCandidateRuns,
  encodeThreadHistoryCursor,
  olderHistoryPagePolicy,
  projectedRowEncodedBytes,
  selectHistoryPageFromCursor,
  selectRecentTimelineWindow,
  THREAD_HISTORY_PAGE_POLICY,
  THREAD_HISTORY_INLINE_WORK_ITEM_LIMIT,
  THREAD_HISTORY_MAX_FOLDED_RUN_ITEMS,
  THREAD_HISTORY_DETACHED_PROMPT_MAX_BYTES,
  THREAD_HISTORY_TURN_SNAPSHOT_ROW_LIMIT,
  type DeferredWorkMode,
  type DetachedPrompt,
  type SelectTimelinePageResult,
  type ThreadHistoryPagePolicy,
  type ThreadHistoryPrefix,
  type TurnFoldCandidateRun,
} from "./threadHistoryPaging.ts";
import { resumingMessageCondition } from "./resumingMessage.ts";
import { routineSpan } from "@t3tools/shared/observability";

export class ProjectionStoreApplyEventError extends Schema.TaggedError<ProjectionStoreApplyEventError>()(
  "ProjectionStoreApplyEventError",
  {
    eventType: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to apply orchestration projection event ${this.eventType}.`;
  }
}

export class ProjectionStoreSetupError extends Schema.TaggedError<ProjectionStoreSetupError>()(
  "ProjectionStoreSetupError",
  {
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return "Failed to initialize orchestration projection store.";
  }
}

export class ProjectionStoreThreadNotFoundError extends Schema.TaggedError<ProjectionStoreThreadNotFoundError>()(
  "ProjectionStoreThreadNotFoundError",
  {
    threadId: ThreadId,
  },
) {
  override get message(): string {
    return `No orchestration projection exists for thread ${this.threadId}.`;
  }
}

export class ProjectionStoreReadError extends Schema.TaggedError<ProjectionStoreReadError>()(
  "ProjectionStoreReadError",
  {
    threadId: ThreadId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to read orchestration projection for thread ${this.threadId}.`;
  }
}

export const ProjectionStoreV2Error = Schema.Union([
  ProjectionStoreSetupError,
  ProjectionStoreApplyEventError,
  ProjectionStoreThreadNotFoundError,
  ProjectionStoreReadError,
]);
export type ProjectionStoreV2Error = typeof ProjectionStoreV2Error.Type;

export type ProjectionRecoveryKind =
  | "queued-runs"
  | "runtime"
  | "restart-continuations"
  | "subagent-results"
  | "delegated-completions"
  | "unread-steers";

export type ProjectionLimitRecoveryCandidate = Pick<
  OrchestrationV2ThreadShell,
  | "id"
  | "providerInstanceId"
  | "status"
  | "lastErrorClass"
  | "latestRunId"
  | "usageLimitResetAt"
  | "archivedAt"
  | "settledOverride"
  | "pendingRuntimeRequest"
  | "latestRunRequestedAt"
  | "latestRunCompletedAt"
  | "updatedAt"
  | "limitRecovery"
  | "snoozedUntil"
  | "lineage"
> & {
  /**
   * Set when the latest run is a continuation refused with no later reset, or sent early and
   * refused with its source's reset. One that reports another reset worked and met a new limit.
   */
  readonly refusedContinuationOfRunId?: RunId;
};

// Providers report the same reset a second or so apart.
export const SAME_RESET_MS = 60_000;

export type LimitRecoveryRow = ProjectionLimitRecoveryCandidate & {
  readonly latestRunModel: string;
  /** The latest run is a refused continuation that reported no later reset. */
  readonly refusedWithoutReset?: true;
};

export type ProjectionThreadPullRequests = Pick<
  OrchestrationV2AppThread,
  "id" | "projectId" | "lineage" | "settledOverride" | "settledAt" | "pullRequests" | "handoff"
>;

export type ProjectionSettlementCandidate = Pick<
  OrchestrationV2ThreadShell,
  | "id"
  | "projectId"
  | "branch"
  | "worktreePath"
  | "lineage"
  | "pullRequests"
  | "linkedPullRequest"
  | "branchPullRequest"
  | "createdAt"
  | "updatedAt"
  | "archivedAt"
  | "settledOverride"
  | "pinnedAt"
  | "autoSettleDisabledAt"
  | "snoozedUntil"
  | "snoozedAt"
  | "latestRunId"
  | "latestRunRequestedAt"
  | "latestRunStartedAt"
  | "latestRunCompletedAt"
  | "latestRunQuiet"
  | "latestUserMessageAt"
  | "status"
  | "activityRunStartedAt"
  | "activityRunStatus"
  | "pendingRuntimeRequest"
  | "pendingBackgroundTasks"
  | "pendingGuestMessageCount"
> &
  Pick<OrchestrationV2AppThread, "lastSnoozeWakeAt" | "settleOnMerge" | "captain" | "takenOver"> & {
    /** Latest user or MCP agent message; automatic server and provider wakes are excluded. */
    readonly latestResumingMessageAt: DateTime.Utc | null;
    /** The displayed run ended on blocked tool calls, and the thread was not opened since. */
    readonly hasUnseenPermissionDenial?: boolean;
  };

const epochMillis = (value: DateTime.Utc | null | undefined) =>
  value == null ? null : DateTime.toEpochMillis(value);

/** Match client effectiveSnoozed so agents and sidebar agree. */
export function isSnoozed(
  thread: Pick<
    ProjectionSettlementCandidate,
    | "snoozedUntil"
    | "snoozedAt"
    | "latestRunCompletedAt"
    | "status"
    | "pendingRuntimeRequest"
    | "pendingBackgroundTasks"
    | "pendingGuestMessageCount"
  >,
  nowMs: number,
): boolean {
  const snoozedUntilMs = epochMillis(thread.snoozedUntil);
  if (snoozedUntilMs === null || snoozedUntilMs <= nowMs) return false;
  // Same as the client: a waiting guest message wakes the thread, and the snooze stays stored.
  if ((thread.pendingGuestMessageCount ?? 0) > 0) return false;
  const snoozedAtMs = epochMillis(thread.snoozedAt);
  if (
    thread.pendingRuntimeRequest !== null &&
    (thread.pendingRuntimeRequest.kind !== "user_input" ||
      snoozedAtMs === null ||
      DateTime.toEpochMillis(thread.pendingRuntimeRequest.createdAt) > snoozedAtMs)
  ) {
    return false;
  }
  // A missing or unreadable mark time wakes the thread, so the wait never stays hidden.
  if (
    (thread.pendingBackgroundTasks ?? []).some(
      (task) =>
        task.needsUserAction === true &&
        (snoozedAtMs === null ||
          task.needsUserActionAt === undefined ||
          !(Date.parse(task.needsUserActionAt) <= snoozedAtMs)),
    )
  ) {
    return false;
  }
  const completedAtMs = epochMillis(thread.latestRunCompletedAt);
  const wokeOnError =
    thread.status === "failed" &&
    (snoozedAtMs === null || (completedAtMs !== null && completedAtMs > snoozedAtMs));
  return !wokeOnError;
}

const ProjectionCheckpointContext = Schema.Struct({
  runs: Schema.Array(
    OrchestrationV2RunJsonSchema.mapFields(({ id, ordinal, status }) => ({ id, ordinal, status })),
  ),
  checkpointScopes: Schema.Array(
    OrchestrationV2CheckpointScopeJsonSchema.mapFields(({ id, runId, kind, cwd }) => ({
      id,
      runId,
      kind,
      cwd,
      // SQLite reads an absent JSON key as null.
      label: Schema.optionalKey(Schema.NullOr(Schema.String)),
      repositoryPath: Schema.optionalKey(Schema.NullOr(Schema.String)),
    })),
  ),
  checkpoints: Schema.Array(
    OrchestrationV2CheckpointJsonSchema.mapFields(
      ({ scopeId, runId, ordinalWithinScope, appRunOrdinal, status, ref }) => ({
        scopeId,
        runId,
        ordinalWithinScope,
        appRunOrdinal,
        status,
        ref,
      }),
    ),
  ),
});
export type ProjectionCheckpointContext = typeof ProjectionCheckpointContext.Type;
const decodeCheckpointContext = Schema.decodeUnknownEffect(ProjectionCheckpointContext);

const ProjectionCheckpointRefreshScope = Schema.Struct({
  id: CheckpointScopeId,
  cwd: Schema.String,
  matched: Schema.NullOr(Schema.Number),
});
const decodeCheckpointRefreshRows = Schema.decodeUnknownEffect(
  Schema.Array(ProjectionCheckpointRefreshScope),
);
const RestoreIsolationThreadRow = Schema.Struct({
  thread_id: ThreadId,
  project_id: ProjectId,
  worktree_path: Schema.NullOr(Schema.String),
  parent_thread_id: Schema.NullOr(ThreadId),
  relationship_to_parent: Schema.NullOr(Schema.Literals(["fork", "subagent"])),
});
const decodeRestoreIsolationThreadRows = Schema.decodeUnknownEffect(
  Schema.Array(RestoreIsolationThreadRow),
);
export interface RestoreIsolationThread {
  readonly id: ThreadId;
  readonly projectId: ProjectId;
  readonly worktreePath: string | null;
  readonly lineage: Pick<
    OrchestrationV2ThreadShell["lineage"],
    "parentThreadId" | "relationshipToParent"
  >;
}

export interface ProjectionCheckpointRefresh {
  readonly scopes: ReadonlyArray<{
    readonly id: CheckpointScopeId;
    readonly cwd: string;
    readonly hasCheckpointForRun: boolean;
  }>;
}

const ProjectionRoutableSubagentSchema = OrchestrationV2SubagentJsonSchema.mapFields(
  ({ childThreadId, providerThreadId }) => ({
    childThreadId,
    providerThreadId,
  }),
);
export type ProjectionRoutableSubagent = typeof ProjectionRoutableSubagentSchema.Type;
const decodeRoutableSubagents = Schema.decodeUnknownEffect(
  Schema.Array(ProjectionRoutableSubagentSchema),
);

export interface ProjectionInheritedBackgroundTurnItem {
  readonly id: TurnItemId;
  readonly runId: RunId;
  readonly nodeId: NodeId | null;
}

/** `unread` marks history that cannot fit in a handoff, so its payload was never read. */
export type HandoffHistoryItem =
  | OrchestrationV2TurnItem
  | {
      readonly id: TurnItemId;
      readonly runId: RunId | null;
      readonly ordinal: number;
      readonly unread: true;
    };

export type ProviderSwitchHistoryItem =
  | HandoffHistoryItem
  | { readonly id: TurnItemId; readonly skipped: true };

const HANDOFF_HISTORY_ITEM_TYPES = [
  "user_message",
  "assistant_message",
  "command_execution",
  "dynamic_tool",
  "web_search",
  "error",
  "run_interrupt_result",
  "file_change",
  "proposed_plan",
] as const satisfies ReadonlyArray<OrchestrationV2TurnItem["type"]>;

const HANDOFF_HISTORY_ITEM_TYPES_LIST = `(${HANDOFF_HISTORY_ITEM_TYPES.map((type) => `'${type}'`).join(",")})`;

const HANDOFF_TOOL_ITEM_TYPES: ReadonlySet<string> = new Set([
  "command_execution",
  "dynamic_tool",
  "web_search",
  "file_change",
] satisfies ReadonlyArray<(typeof HANDOFF_HISTORY_ITEM_TYPES)[number]>);

// A handoff holds at most 64 KB and a message's IDs and labels alone cost over 250 bytes, so the
// newest rows of one type can fill it. An older row could at best use leftover bytes, and reading
// them all loads gigabytes in a long thread.
const HANDOFF_TOOL_ITEMS_READ = 256;

/** The tool rows of `rows` (oldest first) that are too old to fit in a handoff. */
function toolRowsPastHandoff<Row extends { readonly type: string }>(
  rows: ReadonlyArray<Row>,
): ReadonlySet<Row> {
  const past = new Set<Row>();
  const read = new Map<string, number>();
  for (let index = rows.length - 1; index >= 0; index--) {
    const row = rows[index]!;
    if (!HANDOFF_TOOL_ITEM_TYPES.has(row.type)) continue;
    const count = read.get(row.type) ?? 0;
    if (count >= HANDOFF_TOOL_ITEMS_READ) past.add(row);
    else read.set(row.type, count + 1);
  }
  return past;
}

// Whole inputs of a long thread can exceed the heap before the handoff budget picks any.
const HANDOFF_COMMAND_INPUT_CHARS = 2_000;

// V8 slices retain the whole source string until selection finishes; a copy does not.
const copyText = (text: string) => Buffer.from(text, "utf16le").toString("utf16le");

const limitCommandInput = (text: string) =>
  text.length <= HANDOFF_COMMAND_INPUT_CHARS
    ? text
    : copyText(
        `${text.slice(0, HANDOFF_COMMAND_INPUT_CHARS).replace(/[\uD800-\uDBFF]$/u, "")}\n[truncated]`,
      );

// Fork visibility and coverage still need item identities, including items with no historical message.
function compactHandoffItem(item: OrchestrationV2TurnItem): OrchestrationV2TurnItem {
  switch (item.type) {
    case "command_execution": {
      // Keep one extra unit so limitCommandOutput still detects truncation.
      const keep = HANDOFF_COMMAND_OUTPUT_CHARS + 1;
      const { input, output, title } = item;
      return {
        ...item,
        input: limitCommandInput(input),
        // Some agents title a command with its whole text.
        title: title === null ? null : limitCommandInput(title),
        ...(output !== undefined && output.length > keep
          ? { output: copyText(output.slice(-keep)) }
          : {}),
      };
    }
    case "file_change": {
      const { diffStr: _diff, oldStr: _old, newStr: _new, ...paths } = item;
      return paths;
    }
    case "dynamic_tool": {
      const { output: _output, ...tool } = item;
      // A sent message is the agent's own words, all that a captain's user sees of it.
      const sentMessage = sentMessageFromToolItem(item);
      return {
        ...tool,
        input: null,
        ...(sentMessage === undefined ? {} : { output: { sentMessage } }),
      };
    }
    case "web_search":
      return item.results === undefined
        ? item
        : { ...item, results: item.results.map(({ url }) => (url === undefined ? {} : { url })) };
    case "reasoning":
      return { ...item, text: "" };
    case "subagent": {
      const { progress: _progress, ...task } = item;
      return { ...task, prompt: "", result: null };
    }
    default:
      return item;
  }
}

export interface ProjectionCheckpointCaptureContext {
  readonly run: OrchestrationV2Run | undefined;
  readonly rootNode: OrchestrationV2ExecutionNode | undefined;
  readonly scope: OrchestrationV2CheckpointScope | undefined;
  readonly providerThread: OrchestrationV2ProviderThread | undefined;
  /**
   * Ordinals a runless baseline must not overwrite: ready snapshots, and missing checkpoints pinning
   * a run. Without file snapshots that run link is what rewind uses. Stale rows are rebaselined.
   */
  readonly preservedCheckpointOrdinals: ReadonlyArray<number>;
  /** Side chats share their parent's worktree and never snapshot it. */
  readonly sideChat: boolean;
  /** What resolves the tracked folders the thread reaches. */
  readonly thread: Pick<OrchestrationV2AppThread, "projectId" | "worktreePath"> | undefined;
  /** Every repository scope the thread has recorded so far. */
  readonly repositoryScopes: ReadonlyArray<OrchestrationV2CheckpointScope>;
  /** Repository scopes whose baseline for this run a runless baseline must not overwrite. */
  readonly repositoryScopesWithBaseline: ReadonlyArray<CheckpointScopeId>;
}

const RollbackTargetAttempts = Schema.Array(
  OrchestrationV2RunAttemptJsonSchema.mapFields(({ id, providerTurnId }) => ({
    id,
    providerTurnId,
  })),
);
const decodeRollbackTargetAttempts = Schema.decodeUnknownEffect(RollbackTargetAttempts);

export interface ProjectionCheckpointRollbackContext {
  readonly rewindHandoff?: OrchestrationV2ThreadProjection["contextHandoffs"][number] | undefined;
  readonly discardedInlineHandoffs?: ReadonlyArray<
    OrchestrationV2ThreadProjection["contextHandoffs"][number]
  >;
  readonly thread: OrchestrationV2AppThread;
  readonly providerThread: OrchestrationV2ProviderThread | undefined;
  readonly providerSession: OrchestrationV2ThreadProjection["providerSessions"][number] | undefined;
  readonly checkpoint: OrchestrationV2Checkpoint | undefined;
  readonly scope: OrchestrationV2CheckpointScope | undefined;
  readonly targetAttempt: (typeof RollbackTargetAttempts.Type)[number] | undefined;
  readonly providerTurns: ReadonlyArray<OrchestrationV2ProviderTurn>;
  readonly rolledBackAttemptIds: ReadonlyArray<RunAttemptId>;
  readonly runsToRollback: ReadonlyArray<OrchestrationV2Run>;
  readonly rootNodes: ReadonlyArray<OrchestrationV2ExecutionNode>;
  /** Task lists and proposed plans of the runs being rolled back that are not yet superseded. */
  readonly discardedPlans?: ReadonlyArray<OrchestrationV2PlanArtifact>;
  /** Ready checkpoints of the target scope and of repository scopes that the rollback discards. */
  readonly staleCheckpoints: ReadonlyArray<OrchestrationV2Checkpoint>;
  readonly hasActiveRun?: boolean;
}

export interface ProjectionProviderControlContext {
  readonly providerThread: OrchestrationV2ThreadProjection["providerThreads"][number] | undefined;
  readonly providerTurn: OrchestrationV2ProviderTurn | undefined;
  readonly attempt: OrchestrationV2ThreadProjection["attempts"][number] | undefined;
  readonly message: OrchestrationV2ConversationMessage | undefined;
  readonly run: OrchestrationV2Run | undefined;
}

export interface ProjectionProviderControlTarget {
  readonly providerThreadId: ProviderThreadId;
  readonly providerTurnId: ProviderTurnId;
  readonly attemptId?: RunAttemptId;
  readonly messageId?: MessageId;
}

export type ProjectionRuntimeRecoveryState = Pick<
  OrchestrationV2ThreadProjection,
  | "thread"
  | "runs"
  | "attempts"
  | "nodes"
  | "subagents"
  | "providerSessions"
  | "providerThreads"
  | "providerTurns"
  | "runtimeRequests"
  | "messages"
  | "turnItems"
>;

export type ProjectionPendingNativeRequests = Pick<
  OrchestrationV2ThreadProjection,
  "runtimeRequests" | "nodes" | "turnItems"
>;

export type ProjectionThreadProviderContext = Pick<
  OrchestrationV2ThreadProjection,
  "thread" | "providerSessions" | "providerThreads"
>;
export interface ProjectionRuntimeResponseContext {
  readonly request: OrchestrationV2ThreadProjection["runtimeRequests"][number] | undefined;
  readonly node: OrchestrationV2ThreadProjection["nodes"][number] | undefined;
  readonly item: OrchestrationV2ThreadProjection["turnItems"][number] | undefined;
  readonly session: OrchestrationV2ThreadProjection["providerSessions"][number] | undefined;
}

const PROMPT_NARROWING_BLOCKING_FILTERS = [
  "runIds",
  "throughRunId",
  "runForMessageId",
  "scheduledRunMessageId",
  "runStatuses",
  "latestRunLimit",
  "latestStartedRunOnly",
  "restartContinuationsOnly",
  "forkSource",
  "delegatedDeliveriesOnly",
  "mailboxDelivery",
  "turnItemRunId",
  "turnItemRunIds",
  "turnItemNodeIds",
  "turnItemId",
  "turnItemRequestIds",
  "turnItemStatuses",
  "firstUserMessageItemForMessageId",
] as const satisfies ReadonlyArray<keyof ProjectionRecordFilter>;

export interface ProjectionRecordFilter {
  readonly providerThreadIds?: ReadonlyArray<ProviderThreadId>;
  /** Only provider threads visible to this thread with pending background tasks. */
  readonly providerThreadsWithPendingBackgroundTasksOnly?: true;
  /** Only provider threads visible to this thread that belong to this session. */
  readonly providerThreadSessionId?: ProviderSessionId;
  readonly providerTurnIds?: ReadonlyArray<ProviderTurnId>;
  /** A null attempt selects runless provider turns. */
  readonly providerTurnAttemptId?: RunAttemptId | null;
  readonly providerTurnAttemptIds?: ReadonlyArray<RunAttemptId>;
  readonly attemptIds?: ReadonlyArray<RunAttemptId>;
  /** Limits loaded attempts to superseded attempts, through their partial index. */
  readonly supersededAttemptsOnly?: boolean;
  readonly checkpointIds?: ReadonlyArray<CheckpointId>;
  readonly messageRoles?: ReadonlyArray<OrchestrationV2ConversationMessage["role"]>;
  /** Only messages, of any role, that carry this attachment. */
  readonly messageAttachmentId?: string;
  readonly recentMessageLimit?: number;
  readonly monitorNotificationsOnly?: boolean;
  /** User messages that are monitor notifications or delegated-completion wakes, through their partial index. */
  readonly delegatedTaskMessagesOnly?: true;
  readonly delegatedDeliveriesOnly?: true;
  readonly mailboxDelivery?: { readonly messageId: MessageId; readonly parentRunId: RunId };
  readonly fullHandoffOmittingItemId?: TurnItemId;
  readonly turnItemId?: TurnItemId;
  readonly turnItemRunId?: RunId;
  readonly messageIds?: ReadonlyArray<MessageId>;
  readonly messageRunIds?: ReadonlyArray<RunId>;
  readonly turnItemRunIds?: ReadonlyArray<RunId | null>;
  readonly turnItemNodeIds?: ReadonlyArray<NodeId>;
  readonly runIds?: ReadonlyArray<RunId>;
  /** Limits loaded runs to this thread's runs at or before `throughRunId`'s ordinal. */
  readonly throughRunId?: RunId;
  /** Stop keeps the live queue, latest runs, and older runs with work it still owns. */
  readonly stopRunIds?: ReadonlyArray<RunId>;
  /** For each run in `runIds`, follows its earliest restart continuation at each hop. */
  readonly includeRestartContinuations?: true;
  /** Only runs that continue another run after a restart, through their partial index. */
  readonly restartContinuationsOnly?: true;
  /** Keeps only the run referenced by this message's current `run_id`. */
  readonly runForMessageId?: MessageId;
  /** Keeps only the earliest `user_message` turn item for this message, in ordinal then ID order. */
  readonly firstUserMessageItemForMessageId?: MessageId;
  /** Keeps only the earliest run started by this scheduled task message. */
  readonly scheduledRunMessageId?: MessageId;
  /** Reads through a status index and sorts the matches, so keep it to statuses few runs hold. */
  readonly runStatuses?: ReadonlyArray<OrchestrationV2Run["status"]>;
  /** Keeps the thread's highest-ordinal run even when `runStatuses` excludes it. */
  readonly includeLatestRun?: true;
  /** The thread's N highest-ordinal runs, plus any run `runStatuses` matches. Ignores `includeLatestRun`. */
  readonly latestRunLimit?: number;
  /** Keeps the run `latestExecutedRun` picks even when `runStatuses` excludes it. Ignores `includeLatestRun`. */
  readonly includeLatestExecutedRun?: true;
  /** `includeLatestExecutedRun` passes over the idle compactions the shell hides. */
  readonly latestExecutedRunSkipsIdleCompactions?: true;
  /** Only the highest-ordinal run that started. */
  readonly latestStartedRunOnly?: true;
  /**
   * Only the run a fork starts from, with its provider thread, provider session, active attempt and
   * latest provider turn. `includeLatestExecutedRun` keeps that run too.
   */
  readonly forkSource?: {
    readonly point: OrchestrationV2ThreadForkSourcePoint;
    /**
     * Also the later runs with their attempts, and the provider thread's turns from the one before
     * the source turn on, without rolled-back ones. An adapter may fork from that earlier turn.
     * A source turn without a native ref also gets the turns back to the last one that has one.
     */
    readonly withLaterWork?: true;
    /** The turns `withLaterWork` reads, without the ones after the source turn. */
    readonly withEarlierTurn?: true;
  };
  readonly providerTurnThreadIds?: ReadonlyArray<ProviderThreadId>;
  readonly runningProviderTurnsOnly?: true;
  /** Keeps the highest-ordinal turn of the selected provider thread. */
  readonly latestProviderTurnOnly?: true;
  /** Only the provider turn whose token usage was updated last. */
  readonly latestProviderTurnUsageOnly?: true;
  readonly runtimeRequestStatuses?: ReadonlyArray<OrchestrationV2RuntimeRequest["status"]>;
  readonly contextTransferStatuses?: ReadonlyArray<OrchestrationV2ContextTransfer["status"]>;
  readonly subagentIds?: ReadonlyArray<NodeId>;
  readonly subagentRunIds?: ReadonlyArray<RunId>;
  readonly subagentStatuses?: ReadonlyArray<OrchestrationV2Subagent["status"]>;
  readonly subagentChildThreadIds?: ReadonlyArray<ThreadId>;
  readonly subagentRemoteResult?: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly shared?: true;
  };
  readonly nodeIds?: ReadonlyArray<NodeId>;
  readonly nodeRunId?: RunId;
  readonly turnItemRequestIds?: ReadonlyArray<RuntimeRequestId>;
  readonly turnItemTypes?: ReadonlyArray<OrchestrationV2TurnItem["type"]>;
  readonly turnItemStatuses?: ReadonlyArray<OrchestrationV2TurnItem["status"]>;
  /** Keep app-owned tasks, live nodes, attempts of queued or preparing runs and workspace preparation commands. */
  readonly archiveWorkOnly?: true;
  readonly omitSettledLeafNodes?: boolean;
  /**
   * Skips ended subagents whose completion was acknowledged, delivered or disposed, or that the
   * agent started itself, unless their run is active or `except` names them.
   */
  readonly omitSettledSubagents?: true | { readonly except: ReadonlyArray<NodeId> };
  /**
   * Also skips the provider thread of each subagent that `omitSettledSubagents: true` skips, and
   * with `omitSettledLeafNodes` its node. A provider thread that shares a provider session with
   * the thread stays.
   */
  readonly omitSettledSubagentRecords?: boolean;
  /**
   * Narrows attempts, nodes, messages, provider turns and prompts to live, queued, latest,
   * latest-executed, named and `keepMessageId` runs. Failed errors stay whole.
   * `turnItemTypes` does not apply unless another run/item filter is present or `runs` is omitted.
   */
  readonly recentCommandRuns?: {
    readonly keepRunIds: ReadonlyArray<RunId>;
    /** Keeps the run that already holds this message, for a message that is sent again. */
    readonly keepMessageId?: MessageId;
    /** Same-provider planning can omit completed runs superseded by a visible prompt. */
    readonly omitOlderCompletedRuns?: true | "dispatch";
  };
}

// A fork inherits its source's history before it has messages of its own,
// unless a portable handoff's budget left none of that history to deliver.
const inheritsForkConversation = ({
  thread,
  contextTransfers,
  contextHandoffs,
}: Pick<OrchestrationV2ThreadProjection, "thread" | "contextTransfers" | "contextHandoffs">) => {
  if (thread.forkedFrom?.type !== "run") return false;
  const resolution = contextTransfers.find(
    (transfer) => transfer.type === "fork" && transfer.targetThreadId === thread.id,
  )?.resolution;
  return (
    resolution?.strategy !== "portable_context" ||
    contextHandoffs.some(
      (handoff) =>
        handoff.id === resolution.contextHandoffId && (handoff.history?.messages.length ?? 0) > 0,
    )
  );
};

export type ProjectionRecordField = Exclude<
  keyof OrchestrationV2ThreadProjection,
  "thread" | "updatedAt" | "visibleTurnItems"
>;
export type ProjectionRecords<K extends ProjectionRecordField> = Pick<
  OrchestrationV2ThreadProjection,
  "thread" | K
>;

/**
 * A page holds the oldest matches after `afterPosition`, or with `beforePosition`,
 * the newest matches before it. `itemId` ignores both bounds.
 */
export interface ProjectionTimelinePageOptions {
  readonly afterPosition?: number;
  readonly beforePosition?: number;
  readonly itemId?: TurnItemId;
  readonly attachmentId?: string;
  readonly view?: "messages" | "activity" | "captain";
  readonly limit: number;
}
export interface ProjectionTimelinePage {
  readonly items: ReadonlyArray<OrchestrationV2ProjectedTurnItem>;
  readonly totalItems: number;
  /** Matches exist after the page. */
  readonly hasMore: boolean;
  /** Matches exist before the page. */
  readonly hasEarlier: boolean;
}

export interface ShellSnapshotOptions {
  readonly location?: "active" | "archive";
  readonly projectId?: ProjectId;
  readonly unsettledOnly?: boolean;
  /** Includes queued and silent runs. Check activityRunStatus on the resulting shells. */
  readonly activityCandidatesOnly?: boolean;
  /**
   * Only the threads sharing this thread's `lineage.rootThreadId`: the root, its forks, and their
   * subagent trees. The thread may be deleted: forks keep a deleted source's root.
   */
  readonly familyOf?: ThreadId;
  readonly worktreePath?: string;
  readonly threadIds?: ReadonlyArray<ThreadId>;
  readonly groupId?: string;
}

/** What a shell subscriber's trims read from an active thread, without building its shell. */
export interface ActiveShellIndexEntry extends Pick<
  OrchestrationV2ThreadShell,
  | "id"
  | "projectId"
  | "lineage"
  | "delegatedFrom"
  | "settledOverride"
  | "settledAt"
  | "pinnedAt"
  | "pinOrderKey"
  | "snoozedUntil"
> {
  /** False only when no run, request, work item, or watch can make the shell live. */
  readonly mayBeLive: boolean;
  /** Whether it delegated a task to a linked environment, whose clients nest that task under it. */
  readonly hasRemoteTasks: boolean;
}

/** What thread listings filter and order an active thread by, without building its shell. */
export type ActiveThreadListEntry = Pick<
  OrchestrationV2ThreadShell,
  | "id"
  | "projectId"
  | "title"
  | "lineage"
  | "delegatedFrom"
  | "settledOverride"
  | "settledAt"
  | "snoozedUntil"
  | "updatedAt"
> & {
  /** The shell's status when no live work can change it. Absent when only the shell can tell. */
  readonly knownStatus?: OrchestrationV2ShellThreadStatus;
};

export interface ActiveThreadPageQuery {
  readonly projectId: ProjectId | null;
  /** Lists archived threads instead. */
  readonly archived?: boolean;
  readonly cursor: number;
  readonly limit: number;
  readonly excludeLocalSubagents?: boolean;
}

export interface ActiveThreadPage {
  readonly threads: ReadonlyArray<{ readonly id: ThreadId }>;
  readonly total: number;
}

export interface OlderSettledThreadsQuery {
  readonly before: OrchestrationV2OlderSettledCursor;
  readonly projectIds?: ReadonlyArray<ProjectId> | undefined;
  /** Also the tasks these environments delegated here. */
  readonly delegatedFromEnvironmentIds?: ReadonlyArray<EnvironmentId> | undefined;
  readonly limit: number;
}

export interface OlderSettledThreadsListing {
  readonly threadIds: ReadonlyArray<ThreadId>;
  /** Only for `limit: 0`. */
  readonly counts: ReadonlyArray<OrchestrationV2OlderSettledCount>;
}

export interface ProjectionStoreV2Shape {
  readonly searchThreadStream: (
    input: OrchestrationV2SearchThreadInput,
  ) => Stream.Stream<OrchestrationV2SearchThreadResult, ProjectionStoreV2Error>;
  readonly searchThread: (
    input: OrchestrationV2SearchThreadInput,
  ) => Effect.Effect<OrchestrationV2SearchThreadResult, ProjectionStoreV2Error>;
  /** Files thread deletion may remove; `includeShownByLiveFork` adds ones a live fork shows. */
  readonly getThreadAttachmentIds: (
    threadId: ThreadId,
    options?: { readonly includeShownByLiveFork?: boolean },
  ) => Effect.Effect<ReadonlyArray<string>, ProjectionStoreV2Error>;
  /** Deletion keeps a thread's history through the last run a live fork shows. */
  readonly isRunShownByLiveFork: (
    threadId: ThreadId,
    runId: RunId,
  ) => Effect.Effect<boolean, ProjectionStoreV2Error>;
  readonly getThreadHistoryPage: (
    threadId: ThreadId,
    cursor: string,
    throughEntryId?: string,
    conversationOnly?: boolean,
    workMode?: "deferred" | "deferred-turns" | "work" | "detached" | "detached-turns",
  ) => Effect.Effect<OrchestrationV2ThreadHistoryPage, ProjectionStoreV2Error>;
  readonly getTimelinePage: (
    threadId: ThreadId,
    options: ProjectionTimelinePageOptions,
  ) => Effect.Effect<ProjectionTimelinePage, ProjectionStoreV2Error>;
  readonly getMessageCount: (threadId: ThreadId) => Effect.Effect<number, ProjectionStoreV2Error>;
  readonly hasMessages: (threadId: ThreadId) => Effect.Effect<boolean, ProjectionStoreV2Error>;
  /** Bytes of tool output a transcript export is sure to hold, or 0 when it can fit in `limit`. */
  readonly getTranscriptByteFloor: (
    threadId: ThreadId,
    limit: number,
  ) => Effect.Effect<number, ProjectionStoreV2Error>;
  readonly getRunCount: (threadId: ThreadId) => Effect.Effect<number, ProjectionStoreV2Error>;
  /** Child threads of the thread's app-owned tasks, in task order, without decoding the tasks. */
  readonly listAppOwnedChildThreadIds: (
    threadId: ThreadId,
  ) => Effect.Effect<ReadonlyArray<ThreadId>, ProjectionStoreV2Error>;
  /** The app-owned child threads that Stop can skip: no work of their own and no subagents. */
  readonly listIdleAppOwnedChildThreadIds: (
    threadId: ThreadId,
  ) => Effect.Effect<ReadonlyArray<ThreadId>, ProjectionStoreV2Error>;
  /** The thread that delegated this app-owned task. */
  readonly findAppOwnedTaskThreadId: (
    taskId: NodeId,
  ) => Effect.Effect<ThreadId | null, ProjectionStoreV2Error>;
  /** Undeleted subagents and side chats in the thread's root family, archived or not, with their parent. */
  readonly listLiveNestedThreads: (threadId: ThreadId) => Effect.Effect<
    ReadonlyArray<{
      readonly threadId: ThreadId;
      readonly parentThreadId: ThreadId;
      readonly projectId: ProjectId;
      readonly sideChat: boolean;
    }>,
    ProjectionStoreV2Error
  >;
  readonly hasPendingDelegatedCompletion: (
    childThreadId: ThreadId,
  ) => Effect.Effect<boolean, ProjectionStoreV2Error>;
  readonly getNextTurnItemOrdinal: (
    threadId: ThreadId,
  ) => Effect.Effect<number, ProjectionStoreV2Error>;
  readonly getTurnItem: (input: {
    readonly threadId: ThreadId;
    readonly itemId: TurnItemId;
  }) => Effect.Effect<OrchestrationV2TurnItem | null, ProjectionStoreV2Error>;
  readonly getMessagesById: (
    threadId: ThreadId,
    messageIds: ReadonlyArray<MessageId>,
  ) => Effect.Effect<
    ReadonlyMap<MessageId, OrchestrationV2ConversationMessage>,
    ProjectionStoreV2Error
  >;
  /** Which of these messages are provider wake-ups, without reading their bodies. */
  readonly getProviderWakeUpIds: (
    threadId: ThreadId,
    messageIds: ReadonlyArray<MessageId>,
  ) => Effect.Effect<ReadonlySet<MessageId>, ProjectionStoreV2Error>;
  readonly getThreadRecords: <K extends ProjectionRecordField>(
    threadId: ThreadId,
    fields: ReadonlyArray<K>,
    filter?: ProjectionRecordFilter,
  ) => Effect.Effect<ProjectionRecords<K>, ProjectionStoreV2Error>;

  readonly getForkSourceRunIds: (
    threadId: ThreadId,
  ) => Effect.Effect<ReadonlyArray<RunId>, ProjectionStoreV2Error>;

  readonly apply: (
    event: OrchestrationV2DomainEvent,
  ) => Effect.Effect<void, ProjectionStoreV2Error>;
  readonly prepareProgress: (
    event: OrchestrationV2DomainEvent,
    payloadJson: string,
    sequence: number,
  ) => Effect.Effect<ReadonlyArray<Statement.Statement<unknown>>, ProjectionStoreV2Error>;
  readonly saveProgress: (
    events: ReadonlyArray<OrchestrationV2StoredEvent>,
  ) => Effect.Effect<void, ProjectionStoreV2Error>;
  /** `trailingWrites` run last, in the same round trip. */
  readonly applyStoredEvents: (
    events: ReadonlyArray<OrchestrationV2StoredEvent>,
    trailingWrites?: ReadonlyArray<Statement.Statement<unknown>>,
  ) => Effect.Effect<void, ProjectionStoreV2Error>;
  readonly getPullRequestSnapshot: (options: {
    readonly threadId?: ThreadId;
    readonly settled?:
      | "none"
      | { readonly recent: number }
      | { readonly threadIds: ReadonlyArray<ThreadId> };
    readonly excludeSubagents?: boolean;
  }) => Effect.Effect<
    {
      readonly snapshotSequence: number;
      readonly threads: ReadonlyArray<typeof PullRequestThread.Type>;
    },
    ProjectionStoreV2Error
  >;
  /** Whether a thread other than this one and its subagents ran in the project folder since then. */
  readonly hasOtherProjectFolderRun: (input: {
    readonly threadId: ThreadId;
    readonly projectId: ProjectId;
    readonly workspaceRoot: string;
    readonly since: DateTime.Utc;
  }) => Effect.Effect<boolean, ProjectionStoreV2Error>;
  readonly getAgentAwarenessSnapshot: (
    threadId?: ThreadId,
    options?: {
      /** Limits catch-up scans to active listed threads that may be live or completed after this UTC ISO cutoff, plus live subagent children. */
      readonly completedAfter?: string;
    },
  ) => Effect.Effect<
    { readonly threads: ReadonlyArray<AgentAwarenessThread> },
    ProjectionStoreV2Error
  >;
  readonly getShellSnapshot: (
    options?: ShellSnapshotOptions,
  ) => Effect.Effect<OrchestrationV2ThreadShellSnapshot, ProjectionStoreV2Error>;
  readonly getPendingHandoffSnapshot: () => Effect.Effect<
    { readonly threadIds: ReadonlyArray<ThreadId>; readonly snapshotSequence: number },
    ProjectionStoreV2Error
  >;
  readonly getPendingGuestSnapshot: () => Effect.Effect<
    {
      readonly pending: Map<ThreadId, Map<GuestMessageId, GuestShareId>>;
      readonly snapshotSequence: number;
    },
    ProjectionStoreV2Error
  >;
  readonly listActiveSubagentThreadIds: () => Effect.Effect<
    ReadonlyArray<ThreadId>,
    ProjectionStoreV2Error
  >;
  /** Threads that are not deleted, archived ones included. */
  readonly countThreads: () => Effect.Effect<number, ProjectionStoreV2Error>;
  readonly findWelcomeThreadId: (
    projectId: ProjectId,
  ) => Effect.Effect<ThreadId | null, ProjectionStoreV2Error>;
  /** Every active thread, in shell order. */
  readonly listActiveShellIndex: () => Effect.Effect<
    ReadonlyArray<ActiveShellIndexEntry>,
    ProjectionStoreV2Error
  >;
  /**
   * Active threads, optionally limited to one project or to candidates for a live status.
   * `archived` lists archived threads instead. `statuses` reads `knownStatus` and leaves out
   * threads known to have another status.
   */
  readonly listActiveThreads: (
    projectId?: ProjectId,
    liveCandidatesOnly?: boolean,
    threadId?: ThreadId,
    archived?: boolean,
    statuses?: ReadonlyArray<OrchestrationV2ShellThreadStatus>,
  ) => Effect.Effect<ReadonlyArray<ActiveThreadListEntry>, ProjectionStoreV2Error>;
  readonly listActiveThreadPage: (
    query: ActiveThreadPageQuery,
  ) => Effect.Effect<ActiveThreadPage, ProjectionStoreV2Error>;
  /** Older settled thread ids below a cursor, newest settle first, and per-project counts. */
  readonly listOlderSettledThreads: (
    query: OlderSettledThreadsQuery,
  ) => Effect.Effect<OlderSettledThreadsListing, ProjectionStoreV2Error>;
  /**
   * Callers that combine the shell with other reads run this inside their own
   * transaction and the returned decode after it commits, so the shared
   * connection is not held while thousands of rows are converted.
   */
  readonly readShellSnapshot: (
    options?: ShellSnapshotOptions,
  ) => Effect.Effect<
    Effect.Effect<OrchestrationV2ThreadShellSnapshot, ProjectionStoreV2Error>,
    ProjectionStoreV2Error
  >;
  readonly getThreadShell: (
    threadId: ThreadId,
  ) => Effect.Effect<OrchestrationV2ThreadShell | null, ProjectionStoreV2Error>;
  readonly hasProviderThread: (
    threadId: ThreadId,
    providerThreadId: ProviderThreadId,
  ) => Effect.Effect<boolean, ProjectionStoreV2Error>;
  /** The thread whose current guest share has this id. Scans thread rows; only redeem uses it. */
  readonly findGuestShareThreadId: (
    shareId: GuestShareId,
  ) => Effect.Effect<ThreadId | null, ProjectionStoreV2Error>;
  /** Threads whose guest link has not expired, newest link first. */
  readonly listGuestShares: () => Effect.Effect<
    GuestShareListResult["shares"],
    ProjectionStoreV2Error
  >;
  readonly getThread: (
    threadId: ThreadId,
  ) => Effect.Effect<OrchestrationV2AppThread, ProjectionStoreV2Error>;
  /** Like getThread, but a missing thread is null, so an expected miss is not an error span. */
  readonly findThread: (
    threadId: ThreadId,
  ) => Effect.Effect<OrchestrationV2AppThread | null, ProjectionStoreV2Error>;
  readonly getLimitRecoveryCandidates: (options: {
    readonly threadId?: ThreadId;
    readonly includePendingResumes?: boolean;
    readonly activeLimitsOnly?: boolean;
    readonly now: DateTime.Utc;
    readonly autoResume: boolean;
    readonly snooze: boolean;
  }) => Effect.Effect<ReadonlyArray<LimitRecoveryRow>, ProjectionStoreV2Error>;
  /** Epoch ms of the next armed reset or snooze end after `now`, when a waiting thread becomes a candidate. */
  readonly getLimitRecoveryWakeAt: (
    now: DateTime.Utc,
  ) => Effect.Effect<number | null, ProjectionStoreV2Error>;
  readonly getSettlementCandidates: (
    threadId?: ThreadId,
  ) => Effect.Effect<ReadonlyArray<ProjectionSettlementCandidate>, ProjectionStoreV2Error>;
  readonly getThreadsWithPullRequests: (
    threadId?: ThreadId,
    options?: { readonly includeArchived?: boolean; readonly watchCandidatesOnly?: boolean },
  ) => Effect.Effect<ReadonlyArray<ProjectionThreadPullRequests>, ProjectionStoreV2Error>;
  /** Titles of the given threads that exist, archived ones included. */
  readonly getThreadLinkMetadata: (
    threadIds: ReadonlyArray<ThreadId>,
  ) => Effect.Effect<Record<ThreadId, OrchestrationV2ThreadLinkMetadata>, ProjectionStoreV2Error>;
  readonly getThreadTitles: (
    threadIds: ReadonlyArray<ThreadId>,
  ) => Effect.Effect<Record<ThreadId, string>, ProjectionStoreV2Error>;
  /**
   * The worktree's threads, and open threads whose damaged row does not say which worktree they
   * use. Any of those may use any worktree of the project. A thread whose project is unknown too
   * counts for every project. They are not looked up when `isUsed` already holds for the worktree.
   */
  readonly getWorktreeUse: (
    projectId: ProjectId,
    worktreePath: string,
    isUsed: (worktree: OrchestrationV2ThreadShellSnapshot) => boolean,
  ) => Effect.Effect<
    {
      readonly worktree: OrchestrationV2ThreadShellSnapshot;
      readonly unknownThreadIds: ReadonlyArray<ThreadId>;
    },
    ProjectionStoreV2Error
  >;
  readonly getThreadWorktreePaths: (options?: {
    readonly includeArchived?: boolean;
  }) => Effect.Effect<
    ReadonlyArray<{ readonly threadId: ThreadId; readonly worktreePath: string }>,
    ProjectionStoreV2Error
  >;
  /**
   * Delegated tasks in a linked environment with work left for this one: no
   * result yet, or cancelled or stopped here without that stop reaching there,
   * including a Stop after the task had its result.
   */
  readonly getOpenRemoteDelegatedTasks: Effect.Effect<
    ReadonlyArray<{ readonly parentThreadId: ThreadId; readonly taskId: NodeId }>,
    ProjectionStoreV2Error
  >;
  /** Undeleted threads, archived ones included, whose `delegatedFrom` names this environment. */
  readonly listThreadsDelegatedFrom: (
    environmentId: EnvironmentId,
  ) => Effect.Effect<ReadonlyArray<OrchestrationV2AppThread>, ProjectionStoreV2Error>;
  /**
   * Which of `childThreadIds` a task of this parent runs in. Null when that cannot be told: the
   * parent is missing or deleted, or one of its task rows cannot be read.
   */
  readonly findRecordedRemoteChildren: (
    parentThreadId: ThreadId,
    childThreadIds: ReadonlyArray<ThreadId>,
  ) => Effect.Effect<ReadonlySet<ThreadId> | null, ProjectionStoreV2Error>;
  /** Whether the one-time recovery of false delegation claims finished for this environment. */
  readonly hasRecoveredDelegationClaims: (
    environmentId: EnvironmentId,
  ) => Effect.Effect<boolean, ProjectionStoreV2Error>;
  readonly markDelegationClaimsRecovered: (
    environmentId: EnvironmentId,
  ) => Effect.Effect<void, ProjectionStoreV2Error>;
  readonly getTurnStartContext: (
    threadId: ThreadId,
    runId: RunId,
  ) => Effect.Effect<
    Pick<
      OrchestrationV2ThreadProjection,
      | "thread"
      | "runs"
      | "attempts"
      | "nodes"
      | "providerSessions"
      | "providerThreads"
      | "providerTurns"
      | "messages"
      | "checkpointScopes"
      | "contextHandoffs"
      | "contextTransfers"
      | "turnItems"
    > & {
      readonly omittedCompletedRuns: boolean;
      readonly hasConversation: boolean;
      readonly routableSubagents: ReadonlyArray<ProjectionRoutableSubagent>;
    },
    ProjectionStoreV2Error
  >;
  /** Handoff candidates with command text shortened. Full inputs and outputs stay in the timeline. */
  readonly getTurnStartHistory: (
    threadId: ThreadId,
    runIds?: ReadonlyArray<RunId>,
  ) => Effect.Effect<ReadonlyArray<OrchestrationV2TurnItem>, ProjectionStoreV2Error>;
  /**
   * A thread's visible items as the full projection shows them, with payloads only for handoff
   * history rows (compacted as for a turn start). Builds a pull request's thread digest.
   * `unreadItems` counts the tool rows left out of `history` because they are too old to fit.
   */
  readonly getPullRequestThreadContext: (threadId: ThreadId) => Effect.Effect<
    {
      readonly thread: OrchestrationV2ThreadProjection["thread"];
      readonly runs: OrchestrationV2ThreadProjection["runs"];
      readonly visibleItems: ReadonlyArray<Pick<OrchestrationV2TurnItem, "threadId" | "runId">>;
      readonly history: ReadonlyArray<OrchestrationV2TurnItem>;
      readonly unreadItems: number;
    },
    ProjectionStoreV2Error
  >;
  /** Includes non-message rows for fork visibility, summaries and coverage. */
  readonly getHandoffItems: (
    threadId: ThreadId,
    runIds?: ReadonlyArray<RunId | null>,
  ) => Effect.Effect<ReadonlyArray<OrchestrationV2TurnItem>, ProjectionStoreV2Error>;
  /** `getHandoffItems` with tool rows too old to fit in a handoff left unread. */
  readonly getBoundedHandoffItems: (
    threadId: ThreadId,
    runIds?: ReadonlyArray<RunId | null>,
  ) => Effect.Effect<ReadonlyArray<HandoffHistoryItem>, ProjectionStoreV2Error>;
  /**
   * Native occupancy counts full outputs, even when the next handoff only sends their tails.
   * Stops reading once the sum reaches `limit`.
   */
  readonly sumTurnStartHistory: (
    threadId: ThreadId,
    cost: (item: OrchestrationV2TurnItem) => number,
    limit?: number,
  ) => Effect.Effect<number, ProjectionStoreV2Error>;
  readonly getNodeErrorItems: (
    threadId: ThreadId,
    runId: RunId,
    nodeId: NodeId | null,
  ) => Effect.Effect<
    ReadonlyArray<Extract<OrchestrationV2TurnItem, { readonly type: "error" }>>,
    ProjectionStoreV2Error
  >;
  /** `null` selects imported rows. */
  readonly getProviderSwitchHistory: (
    threadId: ThreadId,
    runIds?: ReadonlyArray<RunId | null>,
  ) => Effect.Effect<ReadonlyArray<ProviderSwitchHistoryItem>, ProjectionStoreV2Error>;
  /** One page of a thread's items in `runIds`, newest first; `null` selects imported rows. */
  readonly getTurnItemTail: (
    threadId: ThreadId,
    input: {
      readonly runIds: ReadonlyArray<RunId | null>;
      readonly types: ReadonlyArray<OrchestrationV2TurnItem["type"]>;
      readonly limit: number;
      readonly before?: Pick<OrchestrationV2TurnItem, "ordinal" | "id"> | undefined;
    },
  ) => Effect.Effect<ReadonlyArray<OrchestrationV2TurnItem>, ProjectionStoreV2Error>;
  readonly getInheritedBackgroundTurnItems: (input: {
    readonly threadId: ThreadId;
    readonly currentProviderThreadId: ProviderThreadId;
    readonly currentRunOrdinal: number;
  }) => Effect.Effect<ReadonlyArray<ProjectionInheritedBackgroundTurnItem>, ProjectionStoreV2Error>;
  readonly getThreadProjection: (
    threadId: ThreadId,
  ) => Effect.Effect<OrchestrationV2ThreadProjection, ProjectionStoreV2Error>;
  readonly getRuntimeRecoveryProjection: (
    threadId: ThreadId,
  ) => Effect.Effect<ProjectionRuntimeRecoveryState, ProjectionStoreV2Error>;
  readonly getPendingNativeRequests: (
    threadId: ThreadId,
    providerTurnId: ProviderTurnId,
    retained: ReadonlyArray<RuntimeRequestId>,
  ) => Effect.Effect<ProjectionPendingNativeRequests, ProjectionStoreV2Error>;
  readonly getPlan: (
    threadId: ThreadId,
    planId: PlanId,
  ) => Effect.Effect<OrchestrationV2PlanArtifact | undefined, ProjectionStoreV2Error>;
  readonly hasUnpairedRunInterruptRequest: (
    threadId: ThreadId,
    requestId: TurnItemId,
    resultId: TurnItemId,
  ) => Effect.Effect<boolean, ProjectionStoreV2Error>;
  /** Whether Stop reached the run. Reads one index entry, however long the thread is. */
  readonly hasRunInterruptRequest: (
    threadId: ThreadId,
    runId: RunId,
  ) => Effect.Effect<boolean, ProjectionStoreV2Error>;
  /** One run and node with the run's provider thread, active attempt and provider turn, read together. */
  readonly getRunProviderRecords: (
    threadId: ThreadId,
    runId: RunId,
    nodeId: NodeId,
  ) => Effect.Effect<
    ProjectionRecords<"runs" | "nodes" | "providerThreads" | "providerTurns" | "attempts">,
    ProjectionStoreV2Error
  >;
  /** `getRunProviderRecords` and the thread's cards of one type, read together. */
  readonly getRunCardRecords: (
    threadId: ThreadId,
    runId: RunId,
    nodeId: NodeId,
    cardType: "secret_request" | "link_request" | "handoff_request",
  ) => Effect.Effect<
    ProjectionRecords<
      "runs" | "nodes" | "providerThreads" | "providerTurns" | "attempts" | "turnItems"
    >,
    ProjectionStoreV2Error
  >;
  readonly isNodeStored: (
    node: OrchestrationV2ExecutionNode,
  ) => Effect.Effect<boolean, ProjectionStoreV2Error>;
  readonly getRuntimeRequest: (
    threadId: ThreadId,
    requestId: RuntimeRequestId,
  ) => Effect.Effect<
    OrchestrationV2ThreadProjection["runtimeRequests"][number] | undefined,
    ProjectionStoreV2Error
  >;
  readonly getProviderControlContext: (
    threadId: ThreadId,
    target: ProjectionProviderControlTarget,
  ) => Effect.Effect<ProjectionProviderControlContext, ProjectionStoreV2Error>;
  readonly getRunningTurnContext: (
    threadId: ThreadId,
  ) => Effect.Effect<
    Pick<ProjectionProviderControlContext, "run" | "providerThread" | "providerTurn">,
    ProjectionStoreV2Error
  >;
  readonly getThreadProviderContext: (
    threadId: ThreadId,
    targetInstanceId?: ProviderInstanceId,
  ) => Effect.Effect<ProjectionThreadProviderContext, ProjectionStoreV2Error>;
  /** Folders of each thread's unstopped sessions that serve one provider thread. */
  readonly getLiveSessionCwds: () => Effect.Effect<
    ReadonlyMap<ThreadId, ReadonlyArray<{ readonly cwd: string }>>,
    ProjectionStoreV2Error
  >;
  readonly getRuntimeResponseContext: (
    threadId: ThreadId,
    requestId: RuntimeRequestId,
  ) => Effect.Effect<ProjectionRuntimeResponseContext, ProjectionStoreV2Error>;
  readonly getCheckpointContext: (
    threadId: ThreadId,
  ) => Effect.Effect<ProjectionCheckpointContext, ProjectionStoreV2Error>;
  /** Every thread's checkpoint scope folders, unordered, read at once for restore checks. */
  readonly getCheckpointScopeCwds: () => Effect.Effect<
    ReadonlyMap<ThreadId, ReadonlyArray<{ readonly cwd: string }>>,
    ProjectionStoreV2Error
  >;
  /**
   * Every nondeleted thread for restore checks, active first in shell order, plus full shells
   * of the other threads whose stored worktree path equals `worktreePath` exactly.
   */
  readonly getRestoreIsolationThreads: (
    threadId: ThreadId,
    worktreePath: string,
  ) => Effect.Effect<
    {
      readonly threads: ReadonlyArray<RestoreIsolationThread>;
      readonly peers: ReadonlyArray<OrchestrationV2ThreadShell>;
    },
    ProjectionStoreV2Error
  >;
  readonly getCheckpointRefresh: (
    threadId: ThreadId,
    runId: RunId,
  ) => Effect.Effect<ProjectionCheckpointRefresh, ProjectionStoreV2Error>;
  readonly getCheckpointCaptureContext: (
    threadId: ThreadId,
    target: { readonly runId: RunId; readonly scopeId: CheckpointScopeId },
    options?: { readonly preservedCheckpoints: "baselines" },
  ) => Effect.Effect<ProjectionCheckpointCaptureContext, ProjectionStoreV2Error>;
  readonly getCheckpointRollbackContext: (
    threadId: ThreadId,
    target: {
      readonly providerThreadId: ProviderThreadId;
      readonly checkpointId: CheckpointId;
      readonly scopeId: CheckpointScopeId;
    },
  ) => Effect.Effect<ProjectionCheckpointRollbackContext, ProjectionStoreV2Error>;
  readonly getRunMessage: (
    threadId: ThreadId,
    runId: RunId,
  ) => Effect.Effect<OrchestrationV2ConversationMessage | undefined, ProjectionStoreV2Error>;
  readonly getRun: (
    threadId: ThreadId,
    runId: RunId,
  ) => Effect.Effect<OrchestrationV2Run | undefined, ProjectionStoreV2Error>;
  /**
   * One snapshot: the `windowSize` runs that ended last, unfinished runs, the latest execution
   * for providers with unheld queued work, the runs of `taskIds` and their wakes. Every run after
   * `runsFloor` is in `runs`.
   */
  readonly getDelegatedChildControls: (
    threadId: ThreadId,
    input: { readonly taskIds: ReadonlyArray<NodeId>; readonly windowSize: number },
  ) => Effect.Effect<
    ProjectionRecords<"runs" | "messages" | "subagents" | "providerThreads" | "turnItems"> & {
      readonly runsFloor: OrchestrationV2Run | undefined;
    },
    ProjectionStoreV2Error
  >;
  readonly hasRunForDelegatedTask: (
    threadId: ThreadId,
    taskId: NodeId,
  ) => Effect.Effect<boolean, ProjectionStoreV2Error>;
  readonly canStartQueuedRun: (
    threadId: ThreadId,
  ) => Effect.Effect<boolean, ProjectionStoreV2Error>;
  readonly getHeldQueuedRuns: (
    threadId: ThreadId,
  ) => Effect.Effect<ReadonlyArray<OrchestrationV2Run>, ProjectionStoreV2Error>;
  readonly getRecoveryThreadIds: (
    kind: ProjectionRecoveryKind,
    projects?: {
      readonly include?: ReadonlyArray<string>;
      readonly exclude?: ReadonlyArray<string>;
    },
  ) => Effect.Effect<ReadonlyArray<ThreadId>, ProjectionStoreV2Error>;
  /**
   * Ends the provider turns, threads and sessions deleted threads left open. Deleting a thread
   * purges its events and recovery skips it, so nothing else can. Only for startup, when no
   * provider process is running.
   */
  readonly endDeletedThreadProviderWork: Effect.Effect<void, ProjectionStoreV2Error>;
  readonly getUnreadableThreadIds: () => Effect.Effect<
    ReadonlyArray<ThreadId>,
    ProjectionStoreV2Error
  >;
  readonly getThreadSnapshot: (threadId: ThreadId) => Effect.Effect<
    {
      readonly schemaVersion: number;
      readonly snapshotSequence: number;
      readonly projection: OrchestrationV2ThreadProjection;
    },
    ProjectionStoreV2Error
  >;
  /** Context handoffs come without `history` and `delivery`; no window reader uses them. */
  readonly getThreadSnapshotWindow: (
    threadId: ThreadId,
    options: {
      readonly rowLimit: number;
      readonly userTurnLimit?: number | undefined;
      readonly deferWork?: boolean | DeferredWorkMode | undefined;
      readonly pruneOffWindowMessages?: boolean | undefined;
      readonly anchorItemId?: TurnItemId | undefined;
      readonly anchorThreadId?: ThreadId | undefined;
      readonly requiredRunId?: RunId | undefined;
      /** Look up the prompt of a turn too long for the window; see `detachedPrompt`. */
      readonly detachPrompt?: boolean | undefined;
    },
  ) => Effect.Effect<
    {
      readonly schemaVersion: number;
      readonly snapshotSequence: number;
      readonly projection: OrchestrationV2ThreadProjection;
      /**
       * The newest user turn's prompt when the window holds only rows after it. Set only
       * with `detachPrompt`, on a thread of its own rows.
       */
      readonly detachedPrompt?: DetachedPrompt | undefined;
    },
    ProjectionStoreV2Error
  >;
}

type ProjectionWindow = Omit<
  Parameters<ProjectionStoreV2Shape["getThreadSnapshotWindow"]>[1],
  "anchorThreadId"
> & {
  readonly suppressLocal?: boolean | undefined;
  readonly forkRunIdsJson?: string | undefined;
  readonly historyAnchor?: { readonly threadId: ThreadId; readonly itemId: TurnItemId } | undefined;
};

export class ProjectionStoreV2 extends Context.Service<ProjectionStoreV2, ProjectionStoreV2Shape>()(
  "t3/orchestration-v2/ProjectionStore/ProjectionStoreV2",
) {}

export const ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION = 2;

function upsertById<T extends { readonly id: string }>(items: ReadonlyArray<T>, next: T): Array<T> {
  const index = items.findIndex((item) => item.id === next.id);
  if (index === -1) {
    return [...items, next];
  }

  const updated = [...items];
  updated[index] = next;
  return updated;
}

/** Projecting these events first reads a stored row, so their statements depend on earlier writes. */
export const projectionReadsStoredRow = (event: OrchestrationV2DomainEvent) =>
  event.type === "thread.pull-request-link-updated" ||
  event.type === "thread.visit-recorded" ||
  (event.type === "run-attempt.updated" && event.payload.status === "superseded") ||
  (event.type === "provider-thread.updated" &&
    pendingBackgroundTasksNeedStamps(event.payload.pendingBackgroundTasks ?? [])) ||
  (event.type === "provider-turn.updated" && event.payload.tokenUsage === undefined);

/** The projection stamps what adapters leave out of the tasks it stores. */
const pendingBackgroundTasksNeedStamps = (
  tasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>,
) =>
  tasks.some(
    (task) =>
      task.runId === undefined ||
      (task.needsUserAction === true && task.needsUserActionAt === undefined),
  );

/**
 * Adapters resend whole rosters without runs, so a task keeps the run it first appeared under.
 * A wait that needs the user keeps the time it was marked, so a snooze outlasts later runs.
 */
function attributePendingBackgroundTasks(
  next: OrchestrationV2ProviderThread,
  previous: Pick<OrchestrationV2ProviderThread, "pendingBackgroundTasks"> | undefined,
  event: Pick<OrchestrationV2DomainEvent, "runId" | "occurredAt">,
): OrchestrationV2ProviderThread {
  const tasks = next.pendingBackgroundTasks ?? [];
  if (!pendingBackgroundTasksNeedStamps(tasks)) return next;
  const known = new Map(
    (previous?.pendingBackgroundTasks ?? []).map((task) => [task.taskId, task]),
  );
  return {
    ...next,
    pendingBackgroundTasks: tasks.map((task) => {
      const prior = known.get(task.taskId);
      const owner = task.runId ?? (prior === undefined ? event.runId : prior.runId);
      const markedAt =
        task.needsUserAction !== true
          ? undefined
          : (task.needsUserActionAt ??
            (prior?.needsUserAction === true ? prior.needsUserActionAt : undefined) ??
            DateTime.formatIso(event.occurredAt));
      return {
        ...task,
        ...(owner === undefined ? {} : { runId: owner }),
        ...(markedAt === undefined ? {} : { needsUserActionAt: markedAt }),
      };
    }),
  };
}

function preserveRunRecordedFields(
  current: OrchestrationV2Run | undefined,
  next: OrchestrationV2Run,
): OrchestrationV2Run {
  if (current === undefined) return next;
  return {
    ...next,
    ...(next.delegatedCompletion === undefined && current.delegatedCompletion !== undefined
      ? { delegatedCompletion: current.delegatedCompletion }
      : {}),
    ...(next.restartCancelledBackgroundWork === undefined &&
    current.restartCancelledBackgroundWork !== undefined
      ? { restartCancelledBackgroundWork: current.restartCancelledBackgroundWork }
      : {}),
    ...(current.restartNoteRead === true ? { restartNoteRead: true as const } : {}),
    ...(next.explicitQueue === undefined && current.explicitQueue !== undefined
      ? { explicitQueue: current.explicitQueue }
      : {}),
    // A captain can take over a thread mid-run, after a lifecycle write read the run.
    ...(next.delegatedTaskId === undefined && current.delegatedTaskId !== undefined
      ? { delegatedTaskId: current.delegatedTaskId }
      : {}),
    // Only a submission sets the output; a lifecycle write carries it as it was when read.
    ...(current.output !== undefined ? { output: current.output } : {}),
  };
}

function preserveCompletionDelivery(
  current: OrchestrationV2Subagent | undefined,
  next: OrchestrationV2Subagent,
): OrchestrationV2Subagent {
  if (next.completionDelivery !== undefined || current?.completionDelivery === undefined) {
    return next;
  }
  return { ...next, completionDelivery: current.completionDelivery };
}

function withStoredHandoffBody(
  current: OrchestrationV2ContextHandoff | undefined,
  next: OrchestrationV2ContextHandoff,
): OrchestrationV2ContextHandoff {
  const { bodyOmitted, ...record } = next;
  if (bodyOmitted !== true || current === undefined) return record;
  return {
    ...record,
    summaryText: current.summaryText,
    ...(current.history === undefined ? {} : { history: current.history }),
  };
}

export function emptyProjection<
  Init extends Pick<
    Extract<OrchestrationV2DomainEvent, { readonly type: "thread.created" }>,
    "payload" | "occurredAt"
  >,
>(event: Init): OrchestrationV2ThreadProjection {
  return {
    thread: event.payload,
    runs: [],
    attempts: [],
    nodes: [],
    subagents: [],
    providerSessions: [],
    providerThreads: [],
    providerTurns: [],
    runtimeRequests: [],
    messages: [],
    plans: [],
    turnItems: [],
    checkpointScopes: [],
    checkpoints: [],
    contextHandoffs: [],
    contextTransfers: [],
    visibleTurnItems: [],
    updatedAt: event.occurredAt,
  };
}

export function applyToProjection(
  projection: OrchestrationV2ThreadProjection,
  event: OrchestrationV2DomainEvent,
): OrchestrationV2ThreadProjection {
  const base =
    event.cleanup === true
      ? projection
      : {
          ...projection,
          thread: {
            ...projection.thread,
            updatedAt: event.occurredAt,
          },
          updatedAt: event.occurredAt,
        };

  switch (event.type) {
    case "thread.pull-request-link-updated":
      return {
        ...projection,
        thread: applyThreadPullRequestLinkUpdate(projection.thread, event.payload),
      };
    case "thread.created":
    case "thread.archived":
    case "thread.unarchived":
    case "thread.deleted":
    case "thread.settled":
    case "thread.unsettled":
    case "thread.snoozed":
    case "thread.unsnoozed":
    case "thread.auto-settle-set":
    case "thread.pinned":
    case "thread.unpinned":
    case "thread.pin-reordered":
    case "thread.metadata-updated":
    case "thread.runtime-mode-updated":
    case "thread.interaction-mode-updated":
    case "thread.model-selection-updated":
    case "thread.provider-switched":
    case "thread.guest-share-updated":
      return {
        ...base,
        thread: event.payload,
      };
    // Reordering and PR refreshes preserve the orchestrator's activity timestamp.
    case "thread.active-reordered":
    case "thread.tags-updated":
    case "thread.tool-overrides-updated":
    case "thread.pull-request-synced":
    case "thread.issue-synced":
      return {
        ...base,
        thread: event.payload,
        updatedAt: event.payload.updatedAt,
      };
    case "thread.visited":
    case "thread.marked-unread":
      return {
        ...projection,
        thread: event.payload,
      };
    case "thread.visit-recorded":
      return {
        ...projection,
        thread: applyOrchestrationV2ThreadVisit(projection.thread, event.payload),
      };
    case "run.created":
    case "run.updated":
      return withLocalVisibleTurnItems({
        ...base,
        runs: upsertById(
          base.runs,
          preserveRunRecordedFields(
            base.runs.find((run) => run.id === event.payload.id),
            event.payload,
          ),
        ),
      });
    case "run.background-work-cancelled":
      return {
        ...base,
        runs: base.runs.map((run) =>
          run.id === event.payload.runId
            ? {
                ...run,
                restartCancelledBackgroundWork: event.payload.restartCancelledBackgroundWork,
              }
            : run,
        ),
      };
    case "run.output-submitted":
      return {
        ...base,
        runs: base.runs.map((run) =>
          run.id === event.payload.runId ? { ...run, output: event.payload.output } : run,
        ),
      };
    case "run-attempt.created":
    case "run-attempt.updated":
      return withLocalVisibleTurnItems({
        ...base,
        attempts: upsertById(base.attempts, event.payload),
      });
    case "node.updated":
      return {
        ...base,
        nodes: upsertById(base.nodes, event.payload),
      };
    case "subagent.updated":
      return {
        ...base,
        subagents: upsertById(
          base.subagents,
          preserveCompletionDelivery(
            base.subagents.find((task) => task.id === event.payload.id),
            event.payload,
          ),
        ),
      };
    // A session is a provider process; opening or stopping one is not work on the thread.
    case "provider-session.attached":
    case "provider-session.updated":
      return {
        ...projection,
        providerSessions: upsertById(projection.providerSessions, event.payload),
      };
    case "provider-session.detached":
      return {
        ...projection,
        providerSessions: projection.providerSessions.filter(
          (session) => session.id !== event.payload.providerSessionId,
        ),
      };
    case "provider-thread.updated":
      return {
        ...base,
        thread:
          event.cleanup !== true &&
          event.payload.appThreadId === base.thread.id &&
          !isQueuedProviderThreadPlaceholder(event.payload)
            ? {
                ...base.thread,
                activeProviderThreadId: event.payload.id,
              }
            : base.thread,
        providerThreads: upsertById(
          base.providerThreads,
          attributePendingBackgroundTasks(
            event.payload,
            base.providerThreads.find((thread) => thread.id === event.payload.id),
            event,
          ),
        ),
      };
    case "provider-turn.updated":
      return {
        ...base,
        providerTurns: upsertById(
          base.providerTurns,
          withPreviousProviderTurnUsage(base.providerTurns, event.payload),
        ),
      };
    case "runtime-request.updated":
      return {
        ...base,
        runtimeRequests: upsertById(base.runtimeRequests, event.payload),
      };
    case "message.updated":
      return {
        ...base,
        messages: upsertById(base.messages, event.payload),
      };
    case "turn-item.updated":
      return withLocalVisibleTurnItems({
        ...base,
        turnItems: upsertById(base.turnItems, event.payload),
      });
    case "plan.updated":
      return {
        ...base,
        plans: upsertById(base.plans, event.payload),
      };
    case "checkpoint-scope.created":
      return {
        ...base,
        checkpointScopes: upsertById(base.checkpointScopes, event.payload),
      };
    case "checkpoint.captured":
      return {
        ...base,
        checkpoints: upsertById(base.checkpoints, event.payload),
      };
    case "checkpoint.rollback-requested":
      return base;
    case "context-handoff.updated":
      return {
        ...base,
        contextHandoffs: upsertById(
          base.contextHandoffs,
          withStoredHandoffBody(
            base.contextHandoffs.find((handoff) => handoff.id === event.payload.id),
            event.payload,
          ),
        ),
      };
    case "context-transfer.created":
    case "context-transfer.updated":
      return {
        ...base,
        contextTransfers: upsertById(base.contextTransfers, event.payload),
      };
  }
}

type PayloadRow = {
  readonly payload_json: string;
};

type ThreadPayloadRow = PayloadRow & {
  readonly updated_at: string;
};

type ShellPendingTurnItemRow = PayloadRow & {
  readonly thread_id: string;
  readonly owning_provider_instance_id: string | null;
  readonly owed_delivery: number;
  readonly live_workflow_agents: number | null;
};

type ShellPendingTurnItem = OrchestrationV2TurnItem & {
  readonly owningProviderInstanceId?: ProviderInstanceId;
  readonly owedDelivery?: boolean;
  readonly liveWorkflowAgents?: number;
};

export type AgentAwarenessThread = ProjectThreadAwarenessV2Input["thread"] &
  Pick<
    OrchestrationV2ThreadShell,
    | "projectId"
    | "creationSource"
    | "latestRunCompletedAt"
    | "lastVisitedAt"
    | "archivedAt"
    | "snoozedUntil"
    | "snoozedAt"
    | "pendingGuestMessageCount"
    | "activeRunId"
    | "latestRunId"
    | "hasActionableProposedPlan"
    | "runningSubagentCount"
    | "captain"
  >;

type ShellThreadRow = {
  readonly last_sequence: number;
  readonly thread_id: string;
  readonly payload_json: string;
  readonly updated_at: string;
  readonly inherits_history: number;
  readonly worktree_path: string | null;
  readonly latest_run_id: string | null;
  readonly latest_run_status: string | null;
  readonly latest_run_requested_at: string | null;
  readonly latest_run_started_at: string | null;
  readonly latest_run_completed_at: string | null;
  readonly latest_run_stop_requested: number;
  readonly latest_run_background_wake: number;
  readonly latest_run_quiet_tools_json: string | null;
  readonly latest_run_permission_denied: number;
  readonly active_run_id: string | null;
  readonly active_run_status: string | null;
  readonly handoff_blocked: number;
  readonly activity_run_status: string | null;
  readonly activity_run_started_at: string | null;
  readonly runless_work_status: string | null;
  readonly runless_work_started_at: string | null;
  readonly last_error: string | null;
  readonly terminal_failure_payload_json: string | null;
  readonly blocking_run_id: string | null;
  readonly blocking_run_requested_at: string | null;
  readonly blocking_run_started_at: string | null;
  readonly blocking_run_completed_at: string | null;
  readonly blocking_run_stop_requested: number;
  readonly blocking_run_background_wake: number;
  readonly blocking_failure_payload_json: string | null;
  readonly pending_request_payload_json: string | null;
  readonly pending_secret_request_payload_json: string | null;
  readonly pending_link_request_payload_json: string | null;
  readonly latest_user_message_at: string | null;
  readonly latest_user_authored_message_at: string | null;
  readonly has_actionable_proposed_plan: number;
};

type ShellForkRow = {
  readonly thread_id: string;
  readonly created_at: string;
  readonly fork_run_ids_json: string | null;
  readonly source_thread_id: string;
  readonly source_ordinal: number | null;
  readonly runless_item_count: number;
};

type ShellForkRunRow = {
  readonly thread_id: string;
  readonly run_id: string;
  readonly ordinal: number;
  readonly rolled_back_at: string | null;
  readonly item_count: number;
};

type SettlementThreadRow = Pick<
  ShellThreadRow,
  | "thread_id"
  | "payload_json"
  | "updated_at"
  | "latest_run_id"
  | "latest_run_status"
  | "latest_run_requested_at"
  | "latest_run_started_at"
  | "latest_run_completed_at"
  | "latest_run_quiet_tools_json"
  | "latest_user_message_at"
> & {
  readonly unseen_permission_denial: number | null;
  readonly latest_resuming_message_at: string | null;
};

type ShellItemCountRow = {
  readonly thread_id: string;
  readonly item_count: number;
};

const encodeTimelineSources = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        threadId: Schema.String,
        id: Schema.NullOr(Schema.String),
        rowid: Schema.optional(Schema.Number),
      }),
    ),
  ),
);
const TimelineKey = Schema.Struct({ ordinal: Schema.Number, turn_item_id: Schema.String });
const encodeTimelineIntervals = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Array(Schema.Struct({ from: Schema.optional(TimelineKey), to: TimelineKey })),
  ),
);
const shellIndexLineage = (row: {
  readonly relationship_to_parent: string | null;
  readonly parent_thread_id: string | null;
  readonly root_thread_id: string;
  readonly side_chat: number | null;
  readonly workflow_step: number | null;
}): OrchestrationV2ThreadShell["lineage"] => ({
  parentThreadId: row.parent_thread_id === null ? null : ThreadId.make(row.parent_thread_id),
  relationshipToParent:
    row.relationship_to_parent === "fork" || row.relationship_to_parent === "subagent"
      ? row.relationship_to_parent
      : null,
  rootThreadId: ThreadId.make(row.root_thread_id),
  ...(row.side_chat === null ? {} : { sideChat: row.side_chat === 1 }),
  ...(row.workflow_step === null ? {} : { workflowStep: row.workflow_step === 1 }),
});

const encodeIdList = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));
const encodeRowIdList = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.Number)));
// Bucket sizes must match the `>> 10` / `>> 26` trigger shifts in 161_TimelineHistoryReadIndexes.ts.
const ORDINAL_FINE_BUCKET_SIZE = 1024;
const ORDINAL_FINE_BUCKETS_PER_COARSE = 65_536;

// Must match orchestration_v2_projection_provider_turns_usage_idx (165_ProviderTurnUsageIndex.ts).
// An index rejects julianday('now'), so that value sorts as NULL.
const PROVIDER_TURN_USAGE_UPDATED_AT = `(CASE
  WHEN lower(json_extract(payload_json, '$.tokenUsage.updatedAt')) = 'now' THEN NULL
  ELSE julianday(json_extract(payload_json, '$.tokenUsage.updatedAt'))
END)`;

// Empty filters still scan SQLite rows; short-circuit them, including turnItemTypes: [].
const matchesNothing = (...filters: ReadonlyArray<ReadonlyArray<unknown> | undefined>) =>
  filters.some((values) => values?.length === 0);

const encodeThreadPayload = Schema.encodeEffect(
  Schema.fromJsonString(OrchestrationV2AppThreadJsonSchema),
);
const encodeThreadUpdatedAt = Schema.encodeEffect(
  OrchestrationV2AppThreadJsonSchema.fields.updatedAt,
);
const encodeRunPayload = Schema.encodeEffect(Schema.fromJsonString(OrchestrationV2RunJsonSchema));
const encodeRestartCancelledBackgroundWork = Schema.encodeEffect(
  Schema.fromJsonString(OrchestrationV2RunJsonSchema.fields.restartCancelledBackgroundWork),
);
const encodeRunOutput = Schema.encodeEffect(
  Schema.fromJsonString(OrchestrationV2RunJsonSchema.fields.output),
);
const encodeRunAttemptPayload = Schema.encodeEffect(
  Schema.fromJsonString(OrchestrationV2RunAttemptJsonSchema),
);
const encodeNodePayload = Schema.encodeEffect(
  Schema.fromJsonString(OrchestrationV2ExecutionNodeJsonSchema),
);
export const encodeSubagentPayload = Schema.encodeEffect(
  Schema.fromJsonString(OrchestrationV2SubagentJsonSchema),
);
const encodeProviderSessionPayload = Schema.encodeEffect(
  Schema.fromJsonString(OrchestrationV2ProviderSessionJsonSchema),
);
export const encodeProviderThreadPayload = Schema.encodeEffect(
  Schema.fromJsonString(OrchestrationV2ProviderThreadJsonSchema),
);
const encodeProviderTurnPayload = Schema.encodeEffect(
  Schema.fromJsonString(OrchestrationV2ProviderTurnJsonSchema),
);
const encodeRuntimeRequestPayload = Schema.encodeEffect(
  Schema.fromJsonString(OrchestrationV2RuntimeRequestJsonSchema),
);
const encodeMessagePayload = Schema.encodeEffect(
  Schema.fromJsonString(OrchestrationV2ConversationMessageJsonSchema),
);
const encodePlanPayload = Schema.encodeEffect(
  Schema.fromJsonString(OrchestrationV2PlanArtifactSchema),
);
export const encodeTurnItemPayload = Schema.encodeEffect(
  Schema.fromJsonString(OrchestrationV2TurnItemJsonSchema),
);
// The codec every *Json payload schema uses for timestamps, so index columns match payload_json.
const encodePayloadTimestamp = Schema.encodeEffect(Schema.DateTimeUtcFromString);
const encodeCheckpointScopePayload = Schema.encodeEffect(
  Schema.fromJsonString(OrchestrationV2CheckpointScopeJsonSchema),
);
const encodeCheckpointPayload = Schema.encodeEffect(
  Schema.fromJsonString(OrchestrationV2CheckpointJsonSchema),
);
const encodeContextHandoffPayload = Schema.encodeEffect(
  Schema.fromJsonString(OrchestrationV2ContextHandoffJsonSchema),
);
const encodeContextTransferPayload = Schema.encodeEffect(
  Schema.fromJsonString(OrchestrationV2ContextTransferJsonSchema),
);

const PullRequestThread = OrchestrationV2AppThreadJsonSchema.mapFields(
  ({
    id,
    projectId,
    lineage,
    createdAt,
    updatedAt,
    branch,
    worktreePath,
    archivedAt,
    settledOverride,
    settledAt,
    linkedPullRequest,
    branchPullRequest,
    pullRequests,
  }) => ({
    id,
    projectId,
    lineage,
    createdAt,
    updatedAt,
    branch,
    worktreePath,
    archivedAt,
    settledOverride,
    settledAt,
    linkedPullRequest,
    branchPullRequest,
    pullRequests,
  }),
);
const decodePullRequestThread = Schema.decodeUnknownEffect(
  Schema.fromJsonString(PullRequestThread),
);

const decodeSubagentThreadIds = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(ThreadId)),
);

const SweepThread = OrchestrationV2AppThreadJsonSchema.mapFields((fields) => ({
  ...PullRequestThread.fields,
  handoff: fields.handoff,
  activeProviderThreadId: fields.activeProviderThreadId,
  delegatedFrom: fields.delegatedFrom,
  captain: fields.captain,
  takenOver: fields.takenOver,
  guestShare: fields.guestShare,
  pinnedAt: fields.pinnedAt,
  autoSettleDisabledAt: fields.autoSettleDisabledAt,
  snoozedUntil: fields.snoozedUntil,
  snoozedAt: fields.snoozedAt,
  lastSnoozeWakeAt: fields.lastSnoozeWakeAt,
  settleOnMerge: fields.settleOnMerge,
}));
const decodeSweepThread = Schema.decodeUnknownEffect(Schema.fromJsonString(SweepThread));

const LimitRecoveryThread = OrchestrationV2AppThreadJsonSchema.mapFields(
  ({
    id,
    lineage,
    providerInstanceId,
    updatedAt,
    archivedAt,
    settledOverride,
    limitRecovery,
    snoozedUntil,
  }) => ({
    id,
    lineage,
    providerInstanceId,
    updatedAt,
    archivedAt,
    settledOverride,
    limitRecovery,
    snoozedUntil,
  }),
);
const decodeLimitRecoveryThread = Schema.decodeUnknownEffect(
  Schema.fromJsonString(LimitRecoveryThread),
);

// Sweeps hold all matching rows. Drop unused fields before the SQLite worker
// copies them to the server, using only keys from the stored schema.
const unusedThreadPaths = (used: object) =>
  Object.keys(OrchestrationV2AppThreadJsonSchema.fields)
    .filter((key) => !Object.hasOwn(used, key))
    .map((key) => `'$.${key}'`)
    .join(", ");

const forkRunIdsJson = Schema.fromJsonString(Schema.Array(RunId));
const decodeForkRunIds = Schema.decodeUnknownEffect(forkRunIdsJson);
const encodeForkRunIds = Schema.encodeEffect(forkRunIdsJson);

const decodeThreadPayload = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2AppThreadJsonSchema),
);

const overlayThreadUpdatedAt = <T extends { readonly updatedAt: DateTime.Utc }>(
  thread: T,
  updatedAtColumn: string,
): T => {
  const updatedAt = Option.getOrElse(DateTime.make(updatedAtColumn), () => thread.updatedAt);
  return DateTime.toEpochMillis(thread.updatedAt) === DateTime.toEpochMillis(updatedAt)
    ? thread
    : { ...thread, updatedAt };
};

const decodeThreadRow = (row: ThreadPayloadRow) =>
  decodeThreadPayload(row.payload_json).pipe(
    Effect.map((thread) => overlayThreadUpdatedAt(thread, row.updated_at)),
  );

const decodePullRequestThreadRow = (row: ThreadPayloadRow) =>
  decodePullRequestThread(row.payload_json).pipe(
    Effect.map((thread) => overlayThreadUpdatedAt(thread, row.updated_at)),
  );
const decodeLimitRecoveryThreadRow = (row: ThreadPayloadRow) =>
  decodeLimitRecoveryThread(row.payload_json).pipe(
    Effect.map((thread) => overlayThreadUpdatedAt(thread, row.updated_at)),
  );
const decodeRunPayload = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2RunJsonSchema),
);
const decodeRunAttemptPayload = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2RunAttemptJsonSchema),
);
const decodeNodePayload = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2ExecutionNodeJsonSchema),
);
const decodeRemoteTaskChild = Schema.decodeUnknownOption(
  Schema.fromJsonString(OrchestrationV2RemoteTaskChild),
);
const delegationRecoveryMark = (environmentId: EnvironmentId) =>
  `delegation-recovery:${environmentId}`;
const decodeSubagentPayload = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2SubagentJsonSchema),
);
const decodeProviderSessionPayload = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2ProviderSessionJsonSchema),
);
export const decodeProviderThreadPayload = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2ProviderThreadJsonSchema),
);
const decodeProviderTurnPayload = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2ProviderTurnJsonSchema),
);
const decodeRuntimeRequestPayload = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2RuntimeRequestJsonSchema),
);
const decodeMessagePayload = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2ConversationMessageJsonSchema),
);
const decodePlanJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2PlanArtifactSchema),
);
const decodeTurnItemPayload = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2TurnItemJsonSchema),
);
const decodeTurnItemPayloadSync = Schema.decodeUnknownSync(
  Schema.fromJsonString(OrchestrationV2TurnItemJsonSchema),
);
const decodeCheckpointScopePayload = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2CheckpointScopeJsonSchema),
);
const decodeCheckpointPayload = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2CheckpointJsonSchema),
);
const decodeContextHandoffPayload = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2ContextHandoffJsonSchema),
);
const decodeContextTransferPayload = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2ContextTransferJsonSchema),
);

const isProjectionStoreThreadNotFoundError = Schema.is(ProjectionStoreThreadNotFoundError);
const isProjectionStoreReadError = Schema.is(ProjectionStoreReadError);

function parseEncodedPayload(json: string): Record<string, unknown> {
  return JSON.parse(json) as Record<string, unknown>;
}

function stringField(payload: Record<string, unknown>, field: string): string {
  const value = payload[field];
  return typeof value === "string" ? value : String(value);
}

function nullableStringField(payload: Record<string, unknown>, field: string): string | null {
  const value = payload[field];
  if (value === null || value === undefined) {
    return null;
  }
  return typeof value === "string" ? value : String(value);
}

function booleanInt(value: boolean): 0 | 1 {
  return value ? 1 : 0;
}

const decodeRows =
  <A, E>(decode: (json: string) => Effect.Effect<A, E>, threadId: ThreadId) =>
  (rows: ReadonlyArray<PayloadRow>): Effect.Effect<Array<A>, ProjectionStoreReadError> =>
    Effect.forEach(rows, (row) => decode(row.payload_json)).pipe(
      Effect.mapError(
        (cause) =>
          new ProjectionStoreReadError({
            threadId,
            cause,
          }),
      ),
    );

function messageIdForTurnItem(item: OrchestrationV2TurnItem): string | null {
  switch (item.type) {
    case "user_message":
    case "assistant_message":
      return item.messageId;
    default:
      return null;
  }
}

function sortMessagesByTurnItemOrder(
  messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
  turnItems: ReadonlyArray<OrchestrationV2TurnItem>,
  messageOrdinals = new Map<string, number>(),
): Array<OrchestrationV2ConversationMessage> {
  for (const turnItem of turnItems) {
    const messageId = messageIdForTurnItem(turnItem);
    if (messageId === null) {
      continue;
    }
    const existing = messageOrdinals.get(messageId);
    if (existing === undefined || turnItem.ordinal < existing) {
      messageOrdinals.set(messageId, turnItem.ordinal);
    }
  }

  return messages.toSorted((left, right) => {
    const leftOrdinal = messageOrdinals.get(left.id) ?? Number.MAX_SAFE_INTEGER;
    const rightOrdinal = messageOrdinals.get(right.id) ?? Number.MAX_SAFE_INTEGER;
    if (leftOrdinal !== rightOrdinal) {
      return leftOrdinal - rightOrdinal;
    }

    const leftCreatedAt = DateTime.toEpochMillis(left.createdAt);
    const rightCreatedAt = DateTime.toEpochMillis(right.createdAt);
    if (leftCreatedAt !== rightCreatedAt) {
      return leftCreatedAt - rightCreatedAt;
    }

    return left.id.localeCompare(right.id);
  });
}

function activeLocalTurnItems(
  projection: OrchestrationV2ThreadProjection,
): Array<OrchestrationV2ProjectedTurnItem> {
  const isVisible = createOrchestrationV2TurnItemVisibility({
    runs: projection.runs,
    attempts: projection.attempts,
    items: projection.turnItems,
  });
  return projection.turnItems.filter(isVisible).map((item, position) => ({
    position,
    visibility: "local" as const,
    sourceThreadId: item.threadId,
    sourceItemId: item.id,
    item,
  }));
}

function localVisibleTurnItems(
  projection: OrchestrationV2ThreadProjection,
): Array<OrchestrationV2ProjectedTurnItem> {
  return activeLocalTurnItems(projection);
}

function inheritedVisibleTurnItemsFromLocalItems(
  items: ReadonlyArray<OrchestrationV2TurnItem>,
): Array<Omit<OrchestrationV2ProjectedTurnItem, "position">> {
  return items.map((item) => ({
    visibility: "inherited" as const,
    sourceThreadId: item.threadId,
    sourceItemId: item.id,
    item,
  }));
}

function withLocalVisibleTurnItems(
  projection: OrchestrationV2ThreadProjection,
): OrchestrationV2ThreadProjection {
  return {
    ...projection,
    visibleTurnItems: localVisibleTurnItems(projection),
  };
}

function renumberVisibleTurnItems(
  rows: ReadonlyArray<Omit<OrchestrationV2ProjectedTurnItem, "position">>,
  offset = 0,
): Array<OrchestrationV2ProjectedTurnItem> {
  return rows.map((row, position) => ({ ...row, position: position + offset }));
}

function makeForkMarkerTurnItem(input: {
  readonly targetProjection: Pick<OrchestrationV2ThreadProjection, "thread">;
  readonly sourceThreadId: ThreadId;
  readonly sourceRunId: NonNullable<OrchestrationV2TurnItem["runId"]>;
}): Extract<OrchestrationV2TurnItem, { type: "fork" }> {
  const createdAt = input.targetProjection.thread.createdAt;
  return {
    id: TurnItemId.make(`turn-item:fork:${input.targetProjection.thread.id}`),
    threadId: input.targetProjection.thread.id,
    runId: null,
    nodeId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 0,
    status: "completed",
    title: "Forked from conversation",
    startedAt: null,
    completedAt: createdAt,
    updatedAt: createdAt,
    type: "fork",
    source: { type: "run", threadId: input.sourceThreadId, runId: input.sourceRunId },
    targetThreadId: input.targetProjection.thread.id,
  };
}

function isTurnItemAtOrBeforeRun(input: {
  readonly historyOrigin: OrchestrationV2ThreadProjection["thread"]["historyOrigin"];
  readonly itemRunId: OrchestrationV2TurnItem["runId"];
  readonly runOrdinalById: ReadonlyMap<NonNullable<OrchestrationV2TurnItem["runId"]>, number>;
  readonly sourceRunOrdinal: number;
}): boolean {
  if (input.itemRunId === null) {
    return input.historyOrigin === "v1_import";
  }
  const ordinal = input.runOrdinalById.get(input.itemRunId);
  return ordinal !== undefined && ordinal <= input.sourceRunOrdinal;
}

// Run ordinals enforce the fork cutoff; this keeps later rollbacks from hiding
// inherited history while retaining cancellation evidence for undelivered input.
function createInheritedTurnItemVisibility(
  source: Parameters<typeof createOrchestrationV2TurnItemVisibility>[0],
) {
  const cancelledRunIds = new Set(
    source.attempts
      .filter((attempt) => attempt.status === "cancelled")
      .map((attempt) => attempt.runId),
  );
  return createOrchestrationV2TurnItemVisibility({
    ...source,
    runs: source.runs.flatMap((run) =>
      run.status !== "rolled_back"
        ? [run]
        : cancelledRunIds.has(run.id)
          ? [{ ...run, status: "cancelled" as const }]
          : [],
    ),
  });
}

// Rollback stamps completedAt; a fork made after the rewind never received that run.
function runRolledBackAt(run: Pick<OrchestrationV2Run, "status" | "completedAt">) {
  return run.status === "rolled_back" ? run.completedAt : null;
}

function isRolledBackBeforeFork(
  rolledBackAt: DateTime.Utc | null,
  forkCreatedAt: DateTime.Utc,
): boolean {
  return rolledBackAt !== null && DateTime.isLessThan(rolledBackAt, forkCreatedAt);
}

export function forkInheritedRunOrdinals(
  runs: ReadonlyArray<OrchestrationV2Run>,
  forkCreatedAt: DateTime.Utc,
): Map<RunId, number> {
  return new Map(
    runs
      .filter((run) => !isRolledBackBeforeFork(runRolledBackAt(run), forkCreatedAt))
      .map((run) => [run.id, run.ordinal]),
  );
}

function forkMemberRunOrdinals(
  runs: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "ordinal">>,
  inheritedRunIds: ReadonlyArray<RunId>,
): Map<RunId, number> {
  const membership = new Set(inheritedRunIds);
  return new Map(runs.filter((run) => membership.has(run.id)).map((run) => [run.id, run.ordinal]));
}

function visibleTurnItemsThroughRun(input: {
  readonly sourceProjection: OrchestrationV2ThreadProjection;
  readonly sourceRunId: NonNullable<OrchestrationV2TurnItem["runId"]>;
  readonly inheritedRunIds: ReadonlyArray<RunId>;
}): Array<Omit<OrchestrationV2ProjectedTurnItem, "position">> {
  const sourceRun = input.sourceProjection.runs.find((run) => run.id === input.sourceRunId);
  if (sourceRun === undefined) {
    return [];
  }

  const runOrdinalById = forkMemberRunOrdinals(input.sourceProjection.runs, input.inheritedRunIds);
  const isVisible = createInheritedTurnItemVisibility({
    runs: input.sourceProjection.runs,
    attempts: input.sourceProjection.attempts,
    items: input.sourceProjection.turnItems,
  });
  const inheritedPrefix = input.sourceProjection.visibleTurnItems
    .filter(
      (row) => row.item.threadId !== input.sourceProjection.thread.id || row.item.type === "fork",
    )
    .map((row) => ({
      visibility: "inherited" as const,
      sourceThreadId: row.sourceThreadId,
      sourceItemId: row.sourceItemId,
      item: row.item,
    }));
  const localPrefix = inheritedVisibleTurnItemsFromLocalItems(
    input.sourceProjection.turnItems.filter(
      (item) =>
        isVisible(item) &&
        isTurnItemAtOrBeforeRun({
          historyOrigin: input.sourceProjection.thread.historyOrigin,
          itemRunId: item.runId,
          runOrdinalById,
          sourceRunOrdinal: sourceRun.ordinal,
        }),
    ),
  );

  return [...inheritedPrefix, ...localPrefix];
}

// Side chats show only their own rows; the fork transfer carries the parent's context to the model.
function inheritedRunFork(thread: Pick<OrchestrationV2AppThread, "forkedFrom" | "lineage">) {
  return thread.forkedFrom?.type === "run" && thread.lineage.sideChat !== true
    ? thread.forkedFrom
    : null;
}

function buildVisibleTurnItems(input: {
  readonly projection: OrchestrationV2ThreadProjection;
  readonly sourceProjection: OrchestrationV2ThreadProjection | null;
  readonly inheritedRowCount?: number;
  readonly inheritedRunIds?: ReadonlyArray<RunId>;
}): Array<OrchestrationV2ProjectedTurnItem> {
  const forkedFrom = inheritedRunFork(input.projection.thread);
  if (
    forkedFrom === null ||
    (input.sourceProjection === null && input.inheritedRowCount === undefined)
  ) {
    return localVisibleTurnItems(input.projection);
  }

  const inherited =
    input.sourceProjection === null
      ? []
      : visibleTurnItemsThroughRun({
          sourceProjection: input.sourceProjection,
          sourceRunId: forkedFrom.runId,
          inheritedRunIds: input.inheritedRunIds ?? [],
        });
  const markerItem = makeForkMarkerTurnItem({
    targetProjection: input.projection,
    sourceThreadId: forkedFrom.threadId,
    sourceRunId: forkedFrom.runId,
  });
  const local = activeLocalTurnItems(input.projection).map((row) => ({
    visibility: "local" as const,
    sourceThreadId: row.sourceThreadId,
    sourceItemId: row.sourceItemId,
    item: row.item,
  }));

  return renumberVisibleTurnItems(
    [
      ...inherited,
      {
        visibility: "synthetic",
        sourceThreadId: forkedFrom.threadId,
        sourceItemId: markerItem.id,
        item: markerItem,
      },
      ...local,
    ],
    input.inheritedRowCount ?? 0,
  );
}

function pendingRuntimeRequestSummary(
  request: OrchestrationV2ThreadProjection["runtimeRequests"][number] | null,
): OrchestrationV2PendingRuntimeRequestSummary | null {
  if (request === null) return null;
  return {
    id: request.id,
    kind: request.kind,
    createdAt: request.createdAt,
    blocking: request.responseCapability.type !== "message",
  };
}

function secretRequestAsPendingInput(
  item: OrchestrationV2TurnItem | null,
): OrchestrationV2PendingRuntimeRequestSummary | null {
  if ((item?.type !== "secret_request" && item?.type !== "link_request") || item.nodeId === null)
    return null;
  return {
    id: RuntimeRequestId.make(item.id),
    kind: "user_input",
    createdAt: item.startedAt ?? item.updatedAt,
    blocking: true,
    userOnly: true,
  };
}

/**
 * A secret card is answered while its agent waits in the run. A link card's
 * agent asked without waiting, so the card waits on the user after its run,
 * until the user writes in the thread again or a later run completes, either of
 * which moves past it. The shell SQL checks the later run in its link queries.
 */
const waitsOnUser = (
  item: OrchestrationV2TurnItem,
  liveRunIds: ReadonlySet<RunId>,
  latestUserAuthoredMessageAt: DateTime.Utc | null,
  latestCompletedRunRequestedAt: DateTime.Utc | null,
) =>
  (item.type === "link_request" &&
    linkCardStillAsks(item, latestUserAuthoredMessageAt) &&
    linkCardStillAsks(item, latestCompletedRunRequestedAt)) ||
  (item.type === "secret_request" && item.runId !== null && liveRunIds.has(item.runId));

const linkCardStillAsks = (item: OrchestrationV2TurnItem, movedOnAt: DateTime.Utc | null) =>
  movedOnAt === null || !DateTime.isGreaterThan(movedOnAt, item.startedAt ?? item.updatedAt);

/**
 * A provider-native subagent thread never gets runs; its work is a runless root turn whose status
 * follows the subagent, so the shell presents that turn as its activity.
 */
const runlessWorkActivityStatus = (
  status: string | null,
): NonNullable<OrchestrationV2ThreadShell["activityRunStatus"]> | null =>
  status === "pending" ? "starting" : status === "running" || status === "waiting" ? status : null;

export function threadShellFromProjection(
  projection: OrchestrationV2ThreadProjection,
): OrchestrationV2ThreadShell {
  const providerSession =
    projection.providerSessions
      .filter((session) => session.providerInstanceId === projection.thread.providerInstanceId)
      .toSorted(
        (left, right) =>
          DateTime.toEpochMillis(right.updatedAt) - DateTime.toEpochMillis(left.updatedAt),
      )[0] ?? null;
  // T3 Code's own idle compactions stay out of the shell unless they fail, so thread lists,
  // notifications and the relay keep presenting the user's last turn.
  const runs = projection.runs.filter((run) => !isSilentRunForShell(run, projection));
  const latestRun =
    usageLimitRunPresentedAsLatest(
      runs,
      projection.turnItems,
      providerSession?.lastError ?? null,
    ) ?? latestUnheldRun(runs);
  const activeRun =
    runs
      .filter(isInterruptibleRunForShell)
      .toSorted((left, right) => right.ordinal - left.ordinal)[0] ?? null;
  const activityRun =
    runs.filter(isActivityRunForShell).toSorted((left, right) => right.ordinal - left.ordinal)[0] ??
    null;
  const liveRunIds = new Set(runs.filter(isActivityRunForShell).map((run) => run.id));
  const runlessWork =
    activityRun === null && isProviderNativeSubagentThread(projection.thread)
      ? (projection.nodes.findLast((node) => node.kind === "root_turn" && node.runId === null) ??
        null)
      : null;
  const runlessWorkStatus = runlessWorkActivityStatus(runlessWork?.status ?? null);
  let pendingRuntimeRequest = pendingRuntimeRequestSummary(
    projection.runtimeRequests
      .filter((request) => request.status === "pending")
      .toSorted(
        (left, right) =>
          Number(left.kind === "user_input") - Number(right.kind === "user_input") ||
          DateTime.toEpochMillis(right.createdAt) - DateTime.toEpochMillis(left.createdAt),
      )[0] ?? null,
  );

  const userMessages = projection.messages
    .filter((message) => message.role === "user" && idleCompactionOf(message) === undefined)
    .toSorted(
      (left, right) =>
        DateTime.toEpochMillis(right.updatedAt) - DateTime.toEpochMillis(left.updatedAt),
    );
  const latestUserAuthoredMessageAt =
    userMessages.find(
      (message) => message.createdBy === "user" && message.scheduledTaskId === undefined,
    )?.updatedAt ?? null;
  const latestCompletedRunRequestedAt =
    runs
      .filter((run) => run.status === "completed")
      .toSorted(
        (left, right) =>
          DateTime.toEpochMillis(right.requestedAt) - DateTime.toEpochMillis(left.requestedAt),
      )[0]?.requestedAt ?? null;
  if (pendingRuntimeRequest === null || pendingRuntimeRequest.kind === "user_input") {
    const waitingCard = secretRequestAsPendingInput(
      projection.turnItems
        .filter(
          (item) =>
            item.status === "waiting" &&
            waitsOnUser(
              item,
              liveRunIds,
              latestUserAuthoredMessageAt,
              latestCompletedRunRequestedAt,
            ),
        )
        .toSorted(
          (left, right) =>
            DateTime.toEpochMillis(right.updatedAt) - DateTime.toEpochMillis(left.updatedAt),
        )[0] ?? null,
    );
    if (
      waitingCard !== null &&
      (pendingRuntimeRequest === null ||
        DateTime.toEpochMillis(waitingCard.createdAt) >=
          DateTime.toEpochMillis(pendingRuntimeRequest.createdAt))
    ) {
      pendingRuntimeRequest = waitingCard;
    }
  }
  const latestUserMessage = userMessages[0] ?? null;
  const pendingBackgroundTasks = derivePendingBackgroundWork({
    latestRun,
    providerThreads: projection.providerThreads,
    turnItems: projection.turnItems,
    activeProviderThreadId: projection.thread.activeProviderThreadId,
    runs,
    pullRequests: projection.thread.pullRequests,
  });
  const runningSubagentCount = deriveRunningSubagentCount({
    latestRun,
    providerThreads: projection.providerThreads,
    turnItems: projection.turnItems,
    activeProviderThreadId: projection.thread.activeProviderThreadId,
    runs,
    workflowAgents: deriveWorkflowAgentCounts(projection.subagents),
  });
  return {
    createdBy: projection.thread.createdBy,
    creationSource: projection.thread.creationSource,
    id: projection.thread.id,
    projectId: projection.thread.projectId,
    title: projection.thread.title,
    providerInstanceId: projection.thread.providerInstanceId,
    modelSelection: projection.thread.modelSelection,
    runtimeMode: projection.thread.runtimeMode,
    interactionMode: projection.thread.interactionMode,
    branch: projection.thread.branch,
    worktreePath: projection.thread.worktreePath,
    pullRequests: threadPullRequestsOf(projection.thread),
    ...(projection.thread.linkedPullRequest === undefined
      ? {}
      : { linkedPullRequest: projection.thread.linkedPullRequest }),
    ...(projection.thread.branchPullRequest === undefined
      ? {}
      : { branchPullRequest: projection.thread.branchPullRequest }),
    ...(projection.thread.issues === undefined ? {} : { issues: projection.thread.issues }),
    ...(projection.thread.activeOrderKey === undefined
      ? {}
      : { activeOrderKey: projection.thread.activeOrderKey }),
    ...(projection.thread.activeOrderKey == null
      ? {}
      : { activeOrderAt: projection.thread.activeOrderAt ?? null }),
    lineage: projection.thread.lineage,
    forkedFrom: projection.thread.forkedFrom,
    activeProviderThreadId: projection.thread.activeProviderThreadId,
    ...(projection.thread.historyOrigin === undefined
      ? {}
      : { historyOrigin: projection.thread.historyOrigin }),
    ...(projection.thread.linkOrigin === undefined
      ? {}
      : { linkOrigin: projection.thread.linkOrigin }),
    ...(projection.thread.delegatedFrom === undefined
      ? {}
      : { delegatedFrom: projection.thread.delegatedFrom }),
    ...(projection.thread.workflowRun === undefined
      ? {}
      : { workflowRun: projection.thread.workflowRun }),
    ...(projection.thread.handoff === undefined ? {} : { handoff: projection.thread.handoff }),
    ...(projection.thread.movedFrom === undefined
      ? {}
      : { movedFrom: projection.thread.movedFrom }),
    latestRunId: latestRun?.id ?? null,
    latestRunRequestedAt: latestRun?.requestedAt ?? null,
    latestRunStartedAt: latestRun?.startedAt ?? null,
    latestRunCompletedAt: latestRun?.completedAt ?? null,
    latestRunStopRequested:
      latestRun != null &&
      projection.turnItems.some(
        (item) =>
          item.runId === latestRun.id &&
          item.type === "run_interrupt_request" &&
          item.status !== "cancelled",
      ),
    latestRunBackgroundWake:
      latestRun != null && isBackgroundWakeRunForShell(latestRun, projection),
    latestRunQuiet: latestRun != null && isQuietRunForShell(latestRun, projection),
    latestRunPermissionDenied:
      latestRun?.status === "completed" && latestRun.permissionDenied === true,
    activeRunId: activeRun?.id ?? null,
    blockedOnThreadWait: deriveBlockedOnThreadWait({ activeRun, turnItems: projection.turnItems }),
    // Every run, silent and held ones too, as ThreadHandoff.start checks them.
    ...(projection.runs.some((run) =>
      ORCHESTRATION_V2_HANDOFF_BLOCKING_RUN_STATUSES.some((status) => status === run.status),
    )
      ? { handoffBlocked: true as const }
      : {}),
    activityRunStatus: activityRun?.status ?? runlessWorkStatus,
    activityRunStartedAt:
      activityRun !== null
        ? orchestrationV2RunWorkStartedAt(activityRun)
        : runlessWorkStatus === null
          ? null
          : (runlessWork?.startedAt ?? null),
    status: latestRun?.status ?? "idle",
    ...threadErrorSummary(
      latestRootProviderFailure(latestRun, projection.turnItems),
      providerSession?.lastError ?? null,
    ),
    pendingRuntimeRequest,
    pendingGuestMessageCount: pendingGuestMessageCount(projection.thread.guestShare),
    // Thread detail owns message bodies. Keeping them out of shell rows makes
    // initial hydration and streaming updates independent of transcript size.
    latestVisibleMessage: null,
    latestUserMessageAt: latestUserMessage?.updatedAt ?? null,
    latestUserAuthoredMessageAt,
    hasActionableProposedPlan: projection.plans.some(
      (plan) => plan.kind === "proposed_plan" && plan.status === "active",
    ),
    pendingBackgroundTasks: [...pendingBackgroundTasks],
    ...(runningSubagentCount > 0 || pendingBackgroundTasks.some((task) => task.kind === "subagent")
      ? { runningSubagentCount }
      : {}),
    providerInstanceHistory: providerInstanceHistoryForShell({
      threadId: projection.thread.id,
      providerThreads: projection.providerThreads,
    }),
    goal: activeProviderGoalForShell(
      projection.providerThreads,
      projection.thread.activeProviderThreadId,
    ),
    itemCount: activeLocalTurnItems(projection).length,
    visibleItemCount: projection.visibleTurnItems.length,
    createdAt: projection.thread.createdAt,
    updatedAt: projection.thread.updatedAt,
    archivedAt: projection.thread.archivedAt,
    settledOverride: projection.thread.settledOverride,
    settledAt: projection.thread.settledAt,
    unsettledAt: projection.thread.unsettledAt ?? null,
    snoozedUntil: projection.thread.snoozedUntil ?? null,
    snoozedAt: projection.thread.snoozedAt ?? null,
    pinnedAt: projection.thread.pinnedAt ?? null,

    autoSettleDisabledAt: projection.thread.autoSettleDisabledAt ?? null,
    pinOrderKey: projection.thread.pinOrderKey ?? null,
    ...(projection.thread.group ? { group: projection.thread.group } : {}),
    ...(projection.thread.captain ? { captain: projection.thread.captain } : {}),
    ...(projection.thread.tags?.length ? { tags: projection.thread.tags } : {}),
    ...(projection.thread.toolOverrides === undefined
      ? {}
      : { toolOverrides: projection.thread.toolOverrides }),
    lastResultAt: projection.thread.lastResultAt ?? null,
    lastVisitedAt: projection.thread.lastVisitedAt,
    opens: projection.thread.opens ?? null,
    titleRegeneration: projection.thread.titleRegeneration ?? null,
    lastTitleRegeneration: projection.thread.lastTitleRegeneration ?? null,
    limitRecovery: projection.thread.limitRecovery ?? null,
    deletedAt: projection.thread.deletedAt,
  };
}

function providerInstanceHistoryForShell(input: {
  readonly threadId: ThreadId;
  readonly providerThreads: ReadonlyArray<
    OrchestrationV2ThreadProjection["providerThreads"][number]
  >;
}): ReadonlyArray<ProviderInstanceId> {
  const history: Array<ProviderInstanceId> = [];
  for (const providerThread of input.providerThreads
    .filter((thread) => thread.appThreadId === input.threadId && thread.ownerNodeId === null)
    .toSorted(
      (left, right) =>
        DateTime.toEpochMillis(left.createdAt) - DateTime.toEpochMillis(right.createdAt) ||
        left.id.localeCompare(right.id),
    )) {
    if (!history.includes(providerThread.providerInstanceId)) {
      history.push(providerThread.providerInstanceId);
    }
  }
  return history;
}

function activeProviderGoalForShell(
  providerThreads: ReadonlyArray<OrchestrationV2ThreadProjection["providerThreads"][number]>,
  activeProviderThreadId: OrchestrationV2ThreadProjection["thread"]["activeProviderThreadId"],
): OrchestrationV2ThreadShell["goal"] {
  return providerThreads.find((thread) => thread.id === activeProviderThreadId)?.goal ?? null;
}

export function isSilentRunForShell(
  run: OrchestrationV2ThreadProjection["runs"][number],
  projection: Pick<OrchestrationV2ThreadProjection, "messages" | "turnItems">,
): boolean {
  return (
    run.status !== "failed" &&
    projection.messages.some(
      (message) => message.id === run.userMessageId && idleCompactionOf(message) !== undefined,
    ) &&
    !projection.turnItems.some(
      (item) => item.runId === run.id && item.type === "compaction" && item.status === "failed",
    )
  );
}

const BACKGROUND_WAKE_SOURCE_KINDS = new Set(["background_task", "command", "monitor"]);

function isBackgroundWakeRunForShell(
  run: OrchestrationV2ThreadProjection["runs"][number],
  projection: Pick<OrchestrationV2ThreadProjection, "messages">,
): boolean {
  const message = projection.messages.find((candidate) => candidate.id === run.userMessageId);
  return (
    message?.delegatedCompletion === undefined &&
    // Only progress wakes; a terminal one ("Command … finished") is the work reporting its end.
    message?.notification?.outcome === "updated" &&
    BACKGROUND_WAKE_SOURCE_KINDS.has(message.notification.source.kind) &&
    // A follow-up the user steered into the wake makes the run theirs.
    !projection.messages.some(
      (candidate) => candidate.runId === run.id && candidate.createdBy === "user",
    )
  );
}

/**
 * A scheduled task run that completed and said nothing: no text, attachment, steer, output,
 * sent message or rendered page. A captain's own text is hidden, so only a sent message counts.
 */
export function isQuietRunForShell(
  run: OrchestrationV2ThreadProjection["runs"][number],
  projection: Pick<OrchestrationV2ThreadProjection, "thread" | "messages" | "turnItems">,
): boolean {
  const showedSomething = projection.turnItems.some(
    (item) =>
      item.runId === run.id &&
      item.type === "dynamic_tool" &&
      item.status === "completed" &&
      isToolReply(item),
  );
  if (projection.thread.captain != null) return run.status === "completed" && !showedSomething;
  return (
    !showedSomething &&
    run.status === "completed" &&
    run.output === undefined &&
    projection.messages.some(
      (message) => message.id === run.userMessageId && message.scheduledTaskId !== undefined,
    ) &&
    !projection.messages.some(
      (message) =>
        message.runId === run.id &&
        message.id !== run.userMessageId &&
        (message.text.trim() !== "" || message.attachments.length > 0),
    )
  );
}

/** A tool call that showed the user a message or page, which counts as the run's reply. */
function isToolReply(item: { readonly toolName: string | null; readonly output?: unknown }) {
  return sentMessageFromToolItem(item) !== undefined || htmlRenderFromToolItem(item) !== undefined;
}

const decodeCaptainCall = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Tuple([Schema.NullOr(Schema.String), Schema.Unknown])),
);
const decodeQuietRunTools = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Array(Schema.Struct({ toolName: Schema.NullOr(Schema.String), output: Schema.Unknown })),
  ),
);

/** Finishes the SQL quiet check: a candidate run stays quiet unless a tool replied. */
const quietRunFromToolsJson = (json: string | null) =>
  json === null
    ? Effect.succeed(false)
    : json === "[]"
      ? Effect.succeed(true)
      : decodeQuietRunTools(json).pipe(
          Effect.map((tools) => !tools.some(isToolReply)),
          Effect.orElseSucceed(() => false),
        );

function isInterruptibleRunForShell(run: OrchestrationV2ThreadProjection["runs"][number]): boolean {
  return run.status === "preparing" || run.status === "starting" || run.status === "running";
}

type ShellActivityRunStatus = "preparing" | "running" | "starting" | "waiting";

function isActivityRunForShell(
  run: OrchestrationV2ThreadProjection["runs"][number],
): run is OrchestrationV2ThreadProjection["runs"][number] & {
  readonly status: ShellActivityRunStatus;
} {
  return isInterruptibleRunForShell(run) || run.status === "waiting";
}

type ShellThreadState = {
  readonly thread: OrchestrationV2ThreadProjection["thread"];
  readonly latestRunId: RunId | null;
  readonly latestRunStatus: OrchestrationV2ShellThreadStatus;
  readonly latestRunRequestedAt: DateTime.Utc | null;
  readonly latestRunStartedAt: DateTime.Utc | null;
  readonly latestRunCompletedAt: DateTime.Utc | null;
  readonly latestRunStopRequested: boolean;
  readonly latestRunBackgroundWake: boolean;
  readonly latestRunQuiet: boolean;
  readonly latestRunPermissionDenied: boolean;
  readonly activeRunId: RunId | null;
  readonly blockedOnThreadWait: boolean;
  readonly handoffBlocked: boolean;
  readonly activityRunStatus: ShellActivityRunStatus | null;
  readonly activityRunStartedAt: DateTime.Utc | null;
  readonly lastError: string | null;
  readonly lastErrorClass: OrchestrationV2ThreadShell["lastErrorClass"];
  readonly lastErrorCode: OrchestrationV2ThreadShell["lastErrorCode"];
  readonly usageLimitResetAt: OrchestrationV2ThreadShell["usageLimitResetAt"];
  readonly pendingRuntimeRequest: OrchestrationV2PendingRuntimeRequestSummary | null;
  readonly latestUserMessageAt: DateTime.Utc | null;
  readonly latestUserAuthoredMessageAt: DateTime.Utc | null;
  readonly hasActionableProposedPlan: boolean;
  readonly pendingBackgroundTasks: OrchestrationV2ThreadShell["pendingBackgroundTasks"];
  readonly runningSubagentCount: number;
  readonly providerInstanceHistory: OrchestrationV2ThreadShell["providerInstanceHistory"];
  readonly goal: OrchestrationV2ThreadShell["goal"];
  readonly itemCount: number;
  readonly updatedAt: OrchestrationV2ThreadProjection["updatedAt"];
};

function shellStatusFromStoredRunStatus(status: string | null): OrchestrationV2ShellThreadStatus {
  switch (status) {
    case null:
      return "idle";
    case "preparing":
    case "queued":
    case "starting":
    case "running":
    case "waiting":
    case "completed":
    case "interrupted":
    case "failed":
    case "cancelled":
    case "rolled_back":
      return status;
    default:
      return "failed";
  }
}

function shellFromState(input: {
  readonly state: ShellThreadState;
  readonly visibleItemCount: number;
}): OrchestrationV2ThreadShell {
  return {
    createdBy: input.state.thread.createdBy,
    creationSource: input.state.thread.creationSource,
    id: input.state.thread.id,
    projectId: input.state.thread.projectId,
    title: input.state.thread.title,
    providerInstanceId: input.state.thread.providerInstanceId,
    modelSelection: input.state.thread.modelSelection,
    runtimeMode: input.state.thread.runtimeMode,
    interactionMode: input.state.thread.interactionMode,
    branch: input.state.thread.branch,
    worktreePath: input.state.thread.worktreePath,
    pullRequests: threadPullRequestsOf(input.state.thread),
    ...(input.state.thread.linkedPullRequest === undefined
      ? {}
      : { linkedPullRequest: input.state.thread.linkedPullRequest }),
    ...(input.state.thread.branchPullRequest === undefined
      ? {}
      : { branchPullRequest: input.state.thread.branchPullRequest }),
    ...(input.state.thread.issues === undefined ? {} : { issues: input.state.thread.issues }),
    ...(input.state.thread.activeOrderKey === undefined
      ? {}
      : { activeOrderKey: input.state.thread.activeOrderKey }),
    ...(input.state.thread.activeOrderKey == null
      ? {}
      : { activeOrderAt: input.state.thread.activeOrderAt ?? null }),
    lineage: input.state.thread.lineage,
    forkedFrom: input.state.thread.forkedFrom,
    activeProviderThreadId: input.state.thread.activeProviderThreadId,
    ...(input.state.thread.historyOrigin === undefined
      ? {}
      : { historyOrigin: input.state.thread.historyOrigin }),
    ...(input.state.thread.linkOrigin === undefined
      ? {}
      : { linkOrigin: input.state.thread.linkOrigin }),
    ...(input.state.thread.delegatedFrom === undefined
      ? {}
      : { delegatedFrom: input.state.thread.delegatedFrom }),
    ...(input.state.thread.workflowRun === undefined
      ? {}
      : { workflowRun: input.state.thread.workflowRun }),
    ...(input.state.thread.handoff === undefined ? {} : { handoff: input.state.thread.handoff }),
    ...(input.state.thread.movedFrom === undefined
      ? {}
      : { movedFrom: input.state.thread.movedFrom }),
    latestRunId: input.state.latestRunId,
    latestRunRequestedAt: input.state.latestRunRequestedAt,
    latestRunStartedAt: input.state.latestRunStartedAt,
    latestRunCompletedAt: input.state.latestRunCompletedAt,
    latestRunStopRequested: input.state.latestRunStopRequested,
    latestRunBackgroundWake: input.state.latestRunBackgroundWake,
    latestRunQuiet: input.state.latestRunQuiet,
    latestRunPermissionDenied: input.state.latestRunPermissionDenied,
    activeRunId: input.state.activeRunId,
    blockedOnThreadWait: input.state.blockedOnThreadWait,
    ...(input.state.handoffBlocked ? { handoffBlocked: true as const } : {}),
    activityRunStatus: input.state.activityRunStatus,
    activityRunStartedAt: input.state.activityRunStartedAt,
    status: input.state.latestRunStatus,
    lastError: input.state.lastError,
    lastErrorClass: input.state.lastErrorClass,
    lastErrorCode: input.state.lastErrorCode,
    usageLimitResetAt: input.state.usageLimitResetAt,
    pendingRuntimeRequest: input.state.pendingRuntimeRequest,
    pendingGuestMessageCount: pendingGuestMessageCount(input.state.thread.guestShare),
    latestVisibleMessage: null,
    latestUserMessageAt: input.state.latestUserMessageAt,
    latestUserAuthoredMessageAt: input.state.latestUserAuthoredMessageAt,
    hasActionableProposedPlan: input.state.hasActionableProposedPlan,
    pendingBackgroundTasks: input.state.pendingBackgroundTasks,
    ...(input.state.runningSubagentCount > 0 ||
    (input.state.pendingBackgroundTasks?.some((task) => task.kind === "subagent") ?? false)
      ? { runningSubagentCount: input.state.runningSubagentCount }
      : {}),
    providerInstanceHistory: input.state.providerInstanceHistory,
    goal: input.state.goal,
    itemCount: input.state.itemCount,
    visibleItemCount: input.visibleItemCount,
    createdAt: input.state.thread.createdAt,
    updatedAt: input.state.updatedAt,
    archivedAt: input.state.thread.archivedAt,
    settledOverride: input.state.thread.settledOverride,
    settledAt: input.state.thread.settledAt,
    unsettledAt: input.state.thread.unsettledAt ?? null,
    snoozedUntil: input.state.thread.snoozedUntil ?? null,
    snoozedAt: input.state.thread.snoozedAt ?? null,
    pinnedAt: input.state.thread.pinnedAt ?? null,

    autoSettleDisabledAt: input.state.thread.autoSettleDisabledAt ?? null,
    pinOrderKey: input.state.thread.pinOrderKey ?? null,
    ...(input.state.thread.group ? { group: input.state.thread.group } : {}),
    ...(input.state.thread.captain ? { captain: input.state.thread.captain } : {}),
    ...(input.state.thread.tags?.length ? { tags: input.state.thread.tags } : {}),
    ...(input.state.thread.toolOverrides === undefined
      ? {}
      : { toolOverrides: input.state.thread.toolOverrides }),
    lastResultAt: input.state.thread.lastResultAt ?? null,
    lastVisitedAt: input.state.thread.lastVisitedAt,
    opens: input.state.thread.opens ?? null,
    titleRegeneration: input.state.thread.titleRegeneration ?? null,
    lastTitleRegeneration: input.state.thread.lastTitleRegeneration ?? null,
    limitRecovery: input.state.thread.limitRecovery ?? null,
    deletedAt: input.state.thread.deletedAt,
  };
}

// Dynamic tool output the client renders inline (HTML, MCP apps, viewed images, delegated
// tasks, messages sent to the user, Home Screen widgets), so its work group never defers. Mirrors the LIKE backfill
// in migration 095, where a tool name counts anywhere after the first toolName. Searching from
// that first one once avoids rescanning the payload for every nested toolName.
const INLINE_WORK_OUTPUT = new RegExp(
  `htmlRender|${MCP_APP_OUTPUT_KEY}|"viewedImagePath"|sentMessage`,
  "i",
);
const TOOL_NAME_PREFIX = /"toolName":"/i;
const INLINE_TOOL_NAME = /(?:delegate.task|send.to.user|t3.widget.set)"/is;

const isInlineWorkOutput = (payloadJson: string) => {
  if (INLINE_WORK_OUTPUT.test(payloadJson)) return true;
  const toolName = TOOL_NAME_PREFIX.exec(payloadJson);
  return (
    toolName !== null &&
    INLINE_TOOL_NAME.test(payloadJson.slice(toolName.index + toolName[0].length))
  );
};

/** Past this many runs, reading one item type across the thread can cost less than their items. */
const MAX_RUN_INDEX_RUNS = 4;

const ENDED_SUBAGENT_STATUSES: ReadonlyArray<OrchestrationV2Subagent["status"]> = [
  "completed",
  "failed",
  "cancelled",
  "interrupted",
];
const OPEN_SUBAGENT_STATUSES = OrchestrationV2SubagentSchema.fields.status.literals.filter(
  (status) => !ENDED_SUBAGENT_STATUSES.includes(status),
);
const SETTLED_DELIVERY_STATES: ReadonlyArray<OrchestrationV2DelegatedCompletionTaskDeliveryState> =
  ["acknowledged", "delivered", "disposed"];
const OWED_DELIVERY_STATES =
  OrchestrationV2DelegatedCompletionTaskDeliveryStateSchema.literals.filter(
    (state) => !SETTLED_DELIVERY_STATES.includes(state),
  );

type ProjectionStoreServices = SqlClient.SqlClient | Digest.Digest;

/**
 * Restores step nodes omitted at commit or removed by StepRetention. Clients follow a
 * step's node to its attempt. A step without a run has no attempt, so its node stays gone.
 */
const withStepNodes = (
  nodes: ReadonlyArray<OrchestrationV2ExecutionNode>,
  items: ReadonlyArray<OrchestrationV2TurnItem>,
  attempts: ReadonlyArray<
    Pick<OrchestrationV2RunAttempt, "runId" | "rootNodeId" | "attemptOrdinal">
  >,
): ReadonlyArray<OrchestrationV2ExecutionNode> => {
  const known = new Set(nodes.map((node) => node.id));
  const latest = new Map<RunId, (typeof attempts)[number]>();
  for (const attempt of attempts) {
    const other = latest.get(attempt.runId);
    if (other === undefined || other.attemptOrdinal < attempt.attemptOrdinal)
      latest.set(attempt.runId, attempt);
  }
  const rebuilt = items.flatMap((item): ReadonlyArray<OrchestrationV2ExecutionNode> => {
    const rootNodeId = item.runId === null ? undefined : latest.get(item.runId)?.rootNodeId;
    if (
      item.nodeId === null ||
      rootNodeId === undefined ||
      known.has(item.nodeId) ||
      !isStepNodeItem(item)
    )
      return [];
    known.add(item.nodeId);
    return [
      {
        id: item.nodeId,
        threadId: item.threadId,
        runId: item.runId,
        parentNodeId: rootNodeId,
        rootNodeId,
        kind:
          item.type === "assistant_message" || item.type === "reasoning" ? item.type : "tool_call",
        status: item.status,
        countsForRun: false,
        providerThreadId: item.providerThreadId ?? null,
        providerTurnId: item.providerTurnId,
        nativeItemRef: item.nativeItemRef,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt: item.startedAt,
        completedAt: item.completedAt,
      },
    ];
  });
  return rebuilt.length === 0 ? nodes : [...nodes, ...rebuilt];
};

export const layer: Layer.Layer<ProjectionStoreV2, never, ProjectionStoreServices> = Layer.effect(
  ProjectionStoreV2,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const digests = yield* Digest.Digest;

    // SQLite uses the partial conversation index of migration 082 only for this exact predicate.
    const CONVERSATION_INDEX_EXCLUDED_TYPES = sql.literal(
      `(${DEFERRED_WORK_ITEM_TYPES.map((type) => `'${type}'`).join(", ")})`,
    );

    // Other node indexes also start with thread_id. Without this hint SQLite reads a thread's live
    // nodes through one of them and fetches every node of the thread to check its status. The
    // query must filter on the same status list as the index of migration 060.
    const LIVE_NODES_INDEX = sql.literal("INDEXED BY orchestration_v2_projection_nodes_live_idx");
    // An item's attempt has the same root as its node, or is the item's own node. A step whose
    // node is gone (see StepRetention) belongs to its run's last attempt.
    // Two lookups, because one that prefers the matching attempt has to sort instead of using the index.
    const itemAttemptId = sql`COALESCE((
      SELECT attempt_id FROM orchestration_v2_projection_run_attempts
      WHERE run_id = item.run_id AND root_node_id = COALESCE(node.root_node_id, item.node_id)
      ORDER BY attempt_ordinal DESC LIMIT 1
    ), CASE
      WHEN node.node_id IS NULL AND item.node_id IS NOT NULL
        AND item.type IN ${sql.in(STEP_NODE_ITEM_TYPES)}
      THEN (
        SELECT attempt_id FROM orchestration_v2_projection_run_attempts
        WHERE run_id = item.run_id ORDER BY attempt_ordinal DESC LIMIT 1
      ) END)`;

    // Every task except the settled ones: ended, with the completion acknowledged, delivered or
    // disposed, outside an active run. The agent delivers its own subagents' results, so those
    // have no delivery state and settle when they end. Each branch seeks the tasks it keeps; a NOT
    // over the thread checks every settled task instead. A task's run is always of its own thread.
    const endedInActiveRun = (threadId: ThreadId, delivery: Statement.Fragment) => sql`
      SELECT task.rowid
      FROM orchestration_v2_projection_runs AS run
        INDEXED BY orchestration_v2_projection_runs_recovery_idx
      CROSS JOIN orchestration_v2_projection_subagents AS task
        INDEXED BY orchestration_v2_projection_subagents_settled_idx
        ON task.run_id = run.run_id
      WHERE run.thread_id = ${threadId}
        AND run.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
        AND task.thread_id = ${threadId} AND ${sql.in("task.status", ENDED_SUBAGENT_STATUSES)}
        AND ${delivery}
    `;
    const unsettledSubagentRowids = (threadId: ThreadId) => sql`
      SELECT rowid FROM orchestration_v2_projection_subagents
        INDEXED BY orchestration_v2_projection_subagents_settled_idx
      WHERE thread_id = ${threadId} AND ${sql.in("status", OPEN_SUBAGENT_STATUSES)}
      UNION ALL
      SELECT rowid FROM orchestration_v2_projection_subagents
        INDEXED BY orchestration_v2_projection_subagents_settled_idx
      WHERE thread_id = ${threadId} AND ${sql.in("status", ENDED_SUBAGENT_STATUSES)}
        AND completion_delivery_state IS NULL AND origin = 'app_owned'
      UNION ALL
      SELECT rowid FROM orchestration_v2_projection_subagents
        INDEXED BY orchestration_v2_projection_subagents_settled_idx
      WHERE thread_id = ${threadId} AND ${sql.in("status", ENDED_SUBAGENT_STATUSES)}
        AND ${sql.in("completion_delivery_state", OWED_DELIVERY_STATES)}
      UNION ALL
      ${endedInActiveRun(threadId, sql`task.completion_delivery_state IS NULL`)}
      UNION ALL
      ${endedInActiveRun(threadId, sql`${sql.in("task.completion_delivery_state", SETTLED_DELIVERY_STATES)}`)}
    `;

    // A todo list is never closed when its run ends, so a long thread holds an active one per
    // old run. Counting those as live work drags each run's nodes and subagents into every window.
    const todoListOfSettledRun = (row: Statement.Fragment) => sql`(
      ${row}.kind = 'todo_list' AND ${row}.run_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM orchestration_v2_projection_runs AS todo_run
          INDEXED BY orchestration_v2_projection_runs_run_status_idx
        WHERE todo_run.run_id = ${row}.run_id
          AND todo_run.status IN ('queued','preparing','starting','running','waiting')
      ))`;

    const providerThreadHasPendingBackgroundTasks = sql`CASE WHEN json_valid(payload_json)
      THEN json_array_length(payload_json, '$.pendingBackgroundTasks') > 0
      ELSE 0 END`;

    // Start from the owned provider threads; a thread can have a large settled node history.
    // OpenCode's owners are subagents, whose small index answers instead of the nodes.
    const nodesOwningProviderThreads = (threadId: ThreadId) => sql`
      SELECT owned.owner_node_id
      FROM orchestration_v2_projection_provider_threads AS owned
        INDEXED BY orchestration_v2_projection_provider_threads_owner_idx
      WHERE owned.owner_node_id IS NOT NULL AND ${threadId} = COALESCE(
        (
          SELECT owner_task.thread_id FROM orchestration_v2_projection_subagents AS owner_task
            INDEXED BY orchestration_v2_projection_subagents_id_thread_idx
          WHERE owner_task.subagent_id = owned.owner_node_id
        ),
        (
          SELECT owner.thread_id FROM orchestration_v2_projection_nodes AS owner
          WHERE owner.node_id = owned.owner_node_id
        )
      )
    `;

    const keepRecordedRunField = (payload: Statement.Fragment, path: string) => sql`
      CASE
        WHEN json_type(excluded.payload_json, ${path}) IS NULL
          AND json_type(orchestration_v2_projection_runs.payload_json, ${path}) IS NOT NULL
        THEN json_set(
          ${payload},
          ${path},
          orchestration_v2_projection_runs.payload_json -> ${path}
        )
        ELSE ${payload}
      END
    `;
    // Only a submission sets the output; a lifecycle write carries it as it was when read.
    const keepRecordedRunOutput = (payload: Statement.Fragment) => sql`
      CASE
        WHEN json_type(orchestration_v2_projection_runs.payload_json, '$.output') IS NOT NULL
        THEN json_set(
          ${payload},
          '$.output',
          json_extract(orchestration_v2_projection_runs.payload_json, '$.output')
        )
        ELSE ${payload}
      END
    `;

    // Shared SQL predicates for turn-fold metadata so bounded snapshots and paged history agree.
    const assistantHasAttachmentsSql = (itemAlias: Statement.Fragment) => sql`
      CASE WHEN ${itemAlias}.type = 'assistant_message' AND (
        (json_type(${itemAlias}.payload_json, '$.attachments') = 'array'
          AND json_array_length(${itemAlias}.payload_json, '$.attachments') > 0)
        OR EXISTS (
          SELECT 1 FROM orchestration_v2_projection_messages AS msg
          WHERE msg.message_id = json_extract(${itemAlias}.payload_json, '$.messageId')
            AND msg.thread_id = ${itemAlias}.thread_id
            AND json_type(msg.payload_json, '$.attachments') = 'array'
            AND json_array_length(msg.payload_json, '$.attachments') > 0
        )
      ) THEN 1 ELSE 0 END
    `;

    const isWorkflowSubagentSql = (itemAlias: Statement.Fragment) => sql`
      CASE WHEN ${itemAlias}.type = 'subagent' AND EXISTS (
        SELECT 1 FROM orchestration_v2_projection_subagents AS sub
        WHERE sub.subagent_id = json_extract(${itemAlias}.payload_json, '$.subagentId')
          AND sub.thread_id = ${itemAlias}.thread_id
          AND json_extract(sub.payload_json, '$.workflow') IS NOT NULL
      ) THEN 1 ELSE 0 END
    `;

    const readLatestStartedRunId = (threadId: ThreadId) =>
      sql<{ readonly run_id: string }>`
        SELECT run_id FROM orchestration_v2_projection_runs
        WHERE thread_id = ${threadId}
          AND status <> 'rolled_back'
          AND json_extract(payload_json, '$.startedAt') IS NOT NULL
        ORDER BY ordinal DESC LIMIT 1
      `.pipe(Effect.map((rows) => rows[0]?.run_id ?? null));

    const TURN_FOLD_LONG_TEXT_SENTINEL = "x".repeat(TURN_FOLD_CLASSIFICATION_TEXT_MAX_CHARS);
    const boundAssistantFoldTextSql = (rawExpr: Statement.Fragment) => sql`
      CASE
        WHEN ${rawExpr} IS NULL THEN NULL
        WHEN ${rawExpr} = '' THEN ''
        WHEN length(${rawExpr}) <= ${TURN_FOLD_CLASSIFICATION_TEXT_MAX_CHARS} THEN ${rawExpr}
        WHEN trim(${rawExpr}, ${JAVASCRIPT_TRIM_WHITESPACE}) = '' THEN ' '
        WHEN length(trim(${rawExpr}, ${JAVASCRIPT_TRIM_WHITESPACE})) <= ${TURN_FOLD_CLASSIFICATION_TEXT_MAX_CHARS}
          THEN trim(${rawExpr}, ${JAVASCRIPT_TRIM_WHITESPACE})
        ELSE ${TURN_FOLD_LONG_TEXT_SENTINEL}
      END
    `;

    type AssistantMessagePhase = Extract<
      OrchestrationV2TurnItem,
      { readonly type: "assistant_message" }
    >["phase"];

    const assistantPhase = (value: string | null): AssistantMessagePhase | undefined =>
      value === "commentary" || value === "partial_answer" || value === "final_answer"
        ? value
        : undefined;

    type TurnFoldWorkDetails = {
      readonly toolName: string | null;
      readonly isWorkspacePreparation: boolean;
    };

    const turnFoldWorkDetails = (
      type: OrchestrationV2TurnItem["type"],
      id: string,
      workDetailsById: ReadonlyMap<string, TurnFoldWorkDetails>,
    ) => {
      if (type !== "dynamic_tool" && type !== "command_execution") return undefined;
      const details = workDetailsById.get(id);
      if (details === undefined) return { workDetailsUnread: true };
      return {
        ...(details.toolName === null ? {} : { toolName: details.toolName }),
        ...(details.isWorkspacePreparation ? { isWorkspacePreparation: true } : {}),
      };
    };

    const loadTurnFoldWorkDetails = Effect.fnUntraced(function* (
      threadId: ThreadId,
      unreadItemIds: ReadonlySet<string>,
      workDetailsById: Map<string, TurnFoldWorkDetails>,
    ) {
      const detailRows = yield* sql<{
        readonly turn_item_id: string;
        readonly tool_name: string | null;
        readonly is_workspace_preparation: number | null;
      }>`
        SELECT item.turn_item_id,
          CASE WHEN item.type = 'dynamic_tool' AND json_valid(item.payload_json) THEN json_extract(item.payload_json, '$.toolName') END AS tool_name,
          CASE WHEN item.type = 'command_execution' AND json_valid(item.payload_json) THEN json_extract(item.payload_json, '$.input') = 'Preparing workspace' END AS is_workspace_preparation
        FROM json_each(${encodeIdList([...unreadItemIds])}) AS wanted
        -- By key only: through a thread index this reads every payload of the thread.
        CROSS JOIN orchestration_v2_projection_turn_items AS item
          ON item.turn_item_id = wanted.value AND +item.thread_id = ${threadId}
      `;
      for (const id of unreadItemIds) {
        workDetailsById.set(id, { toolName: null, isWorkspacePreparation: false });
      }
      for (const row of detailRows) {
        workDetailsById.set(row.turn_item_id, {
          toolName: row.tool_name,
          isWorkspacePreparation: row.is_workspace_preparation === 1,
        });
      }
    });

    type TurnFoldItemMeta = {
      readonly text?: string;
      readonly phase?: AssistantMessagePhase;
      readonly delivery?: "async";
      readonly streaming?: boolean;
      readonly hasAttachments?: boolean;
      readonly hasQuestionAnswer?: boolean;
      readonly isWorkflowSubagent?: boolean;
    };

    type TimelineIndexItem = Pick<
      OrchestrationV2TurnItem,
      "id" | "threadId" | "runId" | "nodeId" | "parentItemId" | "type" | "status" | "ordinal"
    > & {
      readonly inputIntent?: Extract<
        OrchestrationV2TurnItem,
        { type: "user_message" }
      >["inputIntent"];
      readonly createdBy?: "user" | "agent" | "system";
      readonly messageId?: MessageId;
      readonly runStatus?: string | undefined;
      readonly attemptId?: string | null;
      readonly attemptStatus?: string | null;
      readonly persistentOutput?: boolean;
      readonly deferredWork?: OrchestrationV2TurnItem["deferredWork"];
      /** Where the window read found the row, so later reads skip its key. Never sent. */
      readonly rowid?: number;
    };
    // A row the window read already found is fetched by rowid: its text key costs an index seek
    // per row, a disk read each on a cold page. A rowid that no longer holds the row falls back.
    const timelineItemRow = (wanted: Statement.Fragment) => sql`COALESCE(
      (SELECT found.rowid FROM orchestration_v2_projection_turn_items AS found
        WHERE found.rowid = json_extract(${wanted}.value, '$.rowid')
          AND found.turn_item_id = json_extract(${wanted}.value, '$.id')),
      (SELECT keyed.rowid FROM orchestration_v2_projection_turn_items AS keyed
        WHERE keyed.turn_item_id = json_extract(${wanted}.value, '$.id'))
    )`;
    type TimelineIndexRow = {
      readonly sourceThreadId: ThreadId;
      readonly sourceItemId: TurnItemId;
      readonly visibility: OrchestrationV2ProjectedTurnItem["visibility"];
      readonly item: TimelineIndexItem;
      readonly synthetic?: OrchestrationV2TurnItem;
    };
    type TimelineIndexRun = Pick<OrchestrationV2Run, "id" | "status" | "ordinal"> & {
      /** Read only for cancelled and rolled-back runs, whose visibility depends on it. */
      readonly startedAt: string | null;
    };
    type TimelineIndexAttempt = Pick<
      OrchestrationV2RunAttempt,
      "id" | "runId" | "rootNodeId" | "attemptOrdinal" | "status"
    >;
    type TimelineIndex = {
      readonly records: Pick<OrchestrationV2ThreadProjection, "thread"> & {
        readonly runs: ReadonlyArray<TimelineIndexRun>;
        readonly attempts: ReadonlyArray<TimelineIndexAttempt>;
      };
      /** The thread and every fork source the index read. */
      readonly threadIds: ReadonlyArray<ThreadId>;
      readonly local: ReadonlyArray<TimelineIndexRow>;
      readonly visible: ReadonlyArray<TimelineIndexRow>;
    };
    // Least recently used first; a few cover clients scrolling side by side without pinning every thread.
    const TIMELINE_INDEX_CACHE_LIMIT = 8;
    const timelineIndexes = new Map<
      string,
      { readonly version: string; readonly index: TimelineIndex }
    >();

    // A read must see every preceding event, including any writes still queued for this worker.
    const readProjectionRow = Effect.fnUntraced(function* <Row extends PayloadRow>(
      writes: Array<Statement.Statement<unknown>>,
      query: Statement.Statement<Row>,
    ) {
      if (writes.length === 0) return yield* query;
      const results = yield* sql.batch([...writes.splice(0), query]);
      return results[results.length - 1] as ReadonlyArray<Row>;
    });

    // A control can request a node without loading its item or attempt. Seek only the
    // requested IDs, or the small active set when inspecting a whole run.
    // Build only the node fields in SQLite so a restart never pulls tool output into memory.
    const missingStepRows = (
      threadId: ThreadId,
      filter: Pick<ProjectionRecordFilter, "nodeIds" | "nodeRunId">,
      includeFinished = false,
    ) => sql`
        SELECT item.node_id, item.thread_id, item.run_id, attempt.root_node_id,
          CASE WHEN item.type IN ('assistant_message', 'reasoning')
            THEN item.type ELSE 'tool_call' END AS kind, item.status,
          json_extract(item.payload_json, '$.startedAt') AS started_at,
          json_extract(item.payload_json, '$.completedAt') AS completed_at,
          item.provider_thread_id, item.provider_turn_id,
          item.payload_json -> '$.nativeItemRef' AS native_item_ref
        FROM orchestration_v2_projection_turn_items item
          ${
            filter.nodeIds !== undefined
              ? sql`INDEXED BY orchestration_v2_projection_turn_items_node_ordinal_idx`
              : includeFinished
                ? sql`INDEXED BY orchestration_v2_projection_turn_items_fold_run_idx`
                : sql`INDEXED BY orchestration_v2_projection_turn_items_active_ordinal_idx`
          }
        CROSS JOIN orchestration_v2_projection_run_attempts attempt
          ON attempt.run_id = item.run_id AND attempt.attempt_ordinal = 1
        WHERE item.thread_id = ${threadId}
          ${
            filter.nodeIds !== undefined
              ? sql`AND item.node_id IN (SELECT value FROM json_each(${encodeIdList(filter.nodeIds)}))`
              : includeFinished
                ? sql`AND item.inline_work_output >= 0`
                : sql`AND item.status IN ('pending','running','waiting')`
          }
          ${filter.nodeRunId === undefined ? sql`` : sql`AND item.run_id = ${filter.nodeRunId}`}
          AND item.node_id IS NOT NULL AND item.type IN ${sql.in(STEP_NODE_ITEM_TYPES)}
          AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_nodes WHERE node_id = item.node_id)
          AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_run_attempts
            WHERE run_id = item.run_id AND attempt_ordinal > 1)
      `;
    const stepPayload = sql`json_object(
        'id', node_id, 'threadId', thread_id, 'runId', run_id,
        'parentNodeId', root_node_id, 'rootNodeId', root_node_id, 'kind', kind, 'status', status,
        'countsForRun', json('false'), 'providerThreadId', provider_thread_id,
        'providerTurnId', provider_turn_id, 'nativeItemRef', json(native_item_ref),
        'runtimeRequestId', NULL, 'checkpointScopeId', NULL,
        'startedAt', started_at, 'completedAt', completed_at
      )`;
    const missingSteps = (
      threadId: ThreadId,
      filter: Pick<ProjectionRecordFilter, "nodeIds" | "nodeRunId">,
    ) =>
      sql<PayloadRow>`
      SELECT ${stepPayload} AS payload_json FROM (${missingStepRows(threadId, filter)})
    `.pipe(Effect.flatMap(decodeRows(decodeNodePayload, threadId)));

    // A complete progress mutation inserts the event immediately before its
    // projection. Reuse that validated payload, including the allocated ordinal.
    const insertedPayload = sql`(SELECT payload_json FROM orchestration_events WHERE sequence = last_insert_rowid())`;
    // Both statements bind the row. Cap the extra copy below the worker's large-binding
    // threshold. Reusing the inserted event costs no extra JSON binding at any size.
    const canRepeatPayload = (payload: string | Statement.Fragment) =>
      typeof payload !== "string" || payload.length <= 32 * 1024;
    // Only a hint for choosing the narrower SET list. Concurrent or rolled-back writes can
    // make it stale, so the conflict guard still checks the stored row.
    let lastItemId: TurnItemId | undefined;
    let lastItemStatus: OrchestrationV2TurnItem["status"] | undefined;
    const apply: (
      event: OrchestrationV2DomainEvent,
      pending?: Array<Statement.Statement<unknown>>,
      sequence?: number,
      encoded?: string,
      buffered?: boolean,
    ) => Effect.Effect<void, ProjectionStoreV2Error> =
      /* This helper runs for individual orchestration events; the enclosing operation owns the span. */
      Effect.fnUntraced(
        function* (event, pending, sequence, encoded, buffered = false) {
          const writes = pending ?? [];
          for (const [key, cached] of timelineIndexes) {
            if (cached.index.threadIds.includes(event.threadId)) timelineIndexes.delete(key);
          }
          switch (event.type) {
            case "thread.pull-request-link-updated": {
              if (writes.length > 0) yield* sql.batch(writes.splice(0));
              const thread = yield* getThread(event.threadId);
              yield* apply(
                {
                  ...event,
                  type: "thread.pull-request-synced",
                  payload: applyThreadPullRequestLinkUpdate(thread, event.payload),
                },
                writes,
              );
              break;
            }
            case "thread.visit-recorded": {
              if (writes.length > 0) yield* sql.batch(writes.splice(0));
              const thread = yield* getThread(event.threadId);
              yield* apply(
                {
                  ...event,
                  type: "thread.visited",
                  payload: applyOrchestrationV2ThreadVisit(thread, event.payload),
                },
                writes,
              );
              break;
            }
            case "thread.created":
            case "thread.archived":
            case "thread.unarchived":
            case "thread.deleted":
            case "thread.settled":
            case "thread.unsettled":
            case "thread.snoozed":
            case "thread.unsnoozed":
            case "thread.auto-settle-set":
            case "thread.pinned":
            case "thread.unpinned":
            case "thread.pin-reordered":
            case "thread.active-reordered":
            case "thread.tags-updated":
            case "thread.tool-overrides-updated":
            case "thread.visited":
            case "thread.marked-unread":
            case "thread.metadata-updated":
            case "thread.pull-request-synced":
            case "thread.issue-synced":
            case "thread.runtime-mode-updated":
            case "thread.interaction-mode-updated":
            case "thread.model-selection-updated":
            case "thread.provider-switched":
            case "thread.guest-share-updated": {
              const payloadJson = yield* encodeThreadPayload(event.payload);
              const payload = parseEncodedPayload(payloadJson);
              const settledAt = nullableStringField(payload, "settledAt");
              if (
                event.type === "thread.settled" &&
                event.payload.settledOverride === "settled" &&
                event.payload.worktreePath !== null &&
                settledAt !== null
              ) {
                // Queued with the settlement so a stop before its event is handled still runs the
                // settle script on restart. A re-emitted settlement keeps its settledAt and is skipped.
                writes.push(sql`
                  INSERT INTO pending_settle_scripts (thread_id, settled_at)
                  SELECT ${event.threadId}, ${settledAt}
                  WHERE NOT EXISTS (
                    SELECT 1 FROM orchestration_v2_projection_threads
                    WHERE thread_id = ${event.threadId}
                      AND json_extract(payload_json, '$.settledAt') = ${settledAt}
                  )
                  ON CONFLICT (thread_id) DO UPDATE SET settled_at = excluded.settled_at
                `);
              }
              if (event.type === "thread.metadata-updated") {
                // A queued settle script tears down the worktree it was settled in. Dropped with
                // the move, so neither a restart nor a held retry runs it in the new folder.
                writes.push(sql`
                  DELETE FROM pending_settle_scripts
                  WHERE thread_id = ${event.threadId}
                    AND EXISTS (
                      SELECT 1 FROM orchestration_v2_projection_threads
                      WHERE thread_id = ${event.threadId}
                        AND json_extract(payload_json, '$.worktreePath') IS NOT ${event.payload.worktreePath}
                    )
                `);
              }
              writes.push(sql`
              INSERT INTO orchestration_v2_projection_threads (
                thread_id,
                project_id,
                title,
                default_provider,
                provider_instance_id,
                runtime_mode,
                interaction_mode,
                active_provider_thread_id,
                created_at,
                updated_at,
                archived_at,
                deleted_at,
                payload_json
              )
              VALUES (
                ${event.payload.id},
                ${event.payload.projectId},
                ${event.payload.title},
                ${event.payload.providerInstanceId},
                ${event.payload.providerInstanceId},
                ${event.payload.runtimeMode},
                ${event.payload.interactionMode},
                ${event.payload.activeProviderThreadId},
                ${stringField(payload, "createdAt")},
                ${stringField(payload, "updatedAt")},
                ${nullableStringField(payload, "archivedAt")},
                ${nullableStringField(payload, "deletedAt")},
                ${payloadJson}
              )
              ON CONFLICT(thread_id)
              DO UPDATE SET
                project_id = excluded.project_id,
                title = excluded.title,
                default_provider = excluded.default_provider,
                provider_instance_id = excluded.provider_instance_id,
                runtime_mode = excluded.runtime_mode,
                interaction_mode = excluded.interaction_mode,
                active_provider_thread_id = excluded.active_provider_thread_id,
                created_at = excluded.created_at,
                updated_at = excluded.updated_at,
                archived_at = excluded.archived_at,
                deleted_at = excluded.deleted_at,
                payload_json = excluded.payload_json
            `);
              // EventSink applies committed events serially; retries retain the original membership.
              if (event.type === "thread.created" && event.payload.forkedFrom?.type === "run") {
                const fork = event.payload.forkedFrom;
                writes.push(sql`
                  UPDATE orchestration_v2_projection_threads
                  SET fork_run_ids_json = (
                    SELECT json_group_array(run_id)
                    FROM orchestration_v2_projection_runs
                    WHERE thread_id = ${fork.threadId}
                      AND ordinal <= (
                        SELECT ordinal FROM orchestration_v2_projection_runs
                        WHERE thread_id = ${fork.threadId} AND run_id = ${fork.runId}
                      )
                      AND status <> 'rolled_back'
                  )
                  WHERE thread_id = ${event.threadId} AND fork_run_ids_json IS NULL
                `);
              }
              break;
            }
            case "run.created":
            case "run.updated": {
              const payloadJson = yield* encodeRunPayload(event.payload);
              const payload = parseEncodedPayload(payloadJson);
              writes.push(sql`
              INSERT INTO orchestration_v2_projection_runs (
                run_id,
                thread_id,
                ordinal,
                provider,
                provider_instance_id,
                provider_thread_id,
                status,
                requested_at,
                completed_at,
                payload_json
              )
              VALUES (
                ${event.payload.id},
                ${event.payload.threadId},
                ${event.payload.ordinal},
                ${event.payload.providerInstanceId},
                ${event.payload.providerInstanceId},
                ${event.payload.providerThreadId},
                ${event.payload.status},
                ${stringField(payload, "requestedAt")},
                ${nullableStringField(payload, "completedAt")},
                ${payloadJson}
              )
              ON CONFLICT(run_id)
              DO UPDATE SET
                thread_id = excluded.thread_id,
                ordinal = excluded.ordinal,
                provider = excluded.provider,
                provider_instance_id = excluded.provider_instance_id,
                provider_thread_id = excluded.provider_thread_id,
                status = excluded.status,
                requested_at = excluded.requested_at,
                completed_at = excluded.completed_at,
                payload_json = ${keepRecordedRunOutput(
                  keepRecordedRunField(
                    keepRecordedRunField(
                      keepRecordedRunField(
                        keepRecordedRunField(
                          keepRecordedRunField(sql`excluded.payload_json`, "$.delegatedCompletion"),
                          "$.restartCancelledBackgroundWork",
                        ),
                        "$.restartNoteRead",
                      ),
                      "$.explicitQueue",
                    ),
                    "$.delegatedTaskId",
                  ),
                )}
            `);
              break;
            }
            case "run.background-work-cancelled": {
              // Only this field changes, so a concurrent lifecycle write is never regressed.
              const workJson = yield* encodeRestartCancelledBackgroundWork(
                event.payload.restartCancelledBackgroundWork,
              );
              writes.push(sql`
              UPDATE orchestration_v2_projection_runs
              SET payload_json = json_set(
                payload_json,
                '$.restartCancelledBackgroundWork',
                json(${workJson})
              )
              WHERE run_id = ${event.payload.runId} AND thread_id = ${event.threadId}
            `);
              break;
            }
            case "run.output-submitted": {
              // Only this field changes, so a concurrent lifecycle write is never regressed.
              const outputJson = yield* encodeRunOutput(event.payload.output);
              writes.push(sql`
              UPDATE orchestration_v2_projection_runs
              SET payload_json = json_set(payload_json, '$.output', json(${outputJson}))
              WHERE run_id = ${event.payload.runId} AND thread_id = ${event.threadId}
            `);
              break;
            }
            case "run-attempt.created":
            case "run-attempt.updated": {
              // A missing step belongs to the latest attempt. Pin its old root before a restart.
              if (event.payload.status === "superseded" && event.payload.attemptOrdinal === 1) {
                writes.push(sql`INSERT OR IGNORE INTO orchestration_v2_projection_nodes
                  (node_id, thread_id, run_id, parent_node_id, root_node_id, kind, status, started_at, completed_at, payload_json)
                  SELECT node_id, thread_id, run_id, root_node_id, root_node_id, kind, status,
                    started_at, completed_at, ${stepPayload}
                  FROM (${missingStepRows(event.threadId, { nodeRunId: event.payload.runId }, true)})`);
              }
              const payloadJson = yield* encodeRunAttemptPayload(event.payload);
              writes.push(sql`
              INSERT INTO orchestration_v2_projection_run_attempts (
                attempt_id,
                thread_id,
                run_id,
                attempt_ordinal,
                root_node_id,
                provider,
                provider_instance_id,
                provider_thread_id,
                provider_turn_id,
                status,
                payload_json
              )
              VALUES (
                ${event.payload.id},
                ${event.threadId},
                ${event.payload.runId},
                ${event.payload.attemptOrdinal},
                ${event.payload.rootNodeId},
                ${event.payload.providerInstanceId},
                ${event.payload.providerInstanceId},
                ${event.payload.providerThreadId},
                ${event.payload.providerTurnId},
                ${event.payload.status},
                ${payloadJson}
              )
              ON CONFLICT(attempt_id)
              DO UPDATE SET
                thread_id = excluded.thread_id,
                run_id = excluded.run_id,
                attempt_ordinal = excluded.attempt_ordinal,
                root_node_id = excluded.root_node_id,
                provider = excluded.provider,
                provider_instance_id = excluded.provider_instance_id,
                provider_thread_id = excluded.provider_thread_id,
                provider_turn_id = excluded.provider_turn_id,
                status = excluded.status,
                payload_json = excluded.payload_json
            `);
              break;
            }
            case "node.updated": {
              const payloadJson = encoded ?? (yield* encodeNodePayload(event.payload));
              const payload = parseEncodedPayload(payloadJson);
              const startedAt = nullableStringField(payload, "startedAt");
              const completedAt = nullableStringField(payload, "completedAt");
              const insert = sql`
              INSERT INTO orchestration_v2_projection_nodes (
                node_id,
                thread_id,
                run_id,
                parent_node_id,
                root_node_id,
                kind,
                status,
                started_at,
                completed_at,
                payload_json
              )
              SELECT
                ${event.payload.id},
                ${event.payload.threadId},
                ${event.payload.runId},
                ${event.payload.parentNodeId},
                ${event.payload.rootNodeId},
                ${event.payload.kind},
                ${event.payload.status},
                ${startedAt},
                ${completedAt},
                ${payloadJson}
            `;
              // Items are saved first. Keep an existing node, and omit only an exact step
              // that the first attempt can reconstruct from its matching item.
              const node = event.payload;
              const storeNode =
                buffered &&
                node.parentNodeId === node.rootNodeId &&
                !node.countsForRun &&
                node.runtimeRequestId === null &&
                node.checkpointScopeId === null
                  ? sql`EXISTS (SELECT 1 FROM orchestration_v2_projection_nodes WHERE node_id = ${node.id})
                  OR NOT EXISTS (
                    SELECT 1 FROM orchestration_v2_projection_turn_items item
                    JOIN orchestration_v2_projection_run_attempts attempt ON attempt.run_id = item.run_id
                    WHERE item.node_id = ${node.id} AND item.thread_id = ${node.threadId}
                      AND item.run_id = ${node.runId} AND item.type IN ${sql.in(STEP_NODE_ITEM_TYPES)}
                      AND CASE WHEN item.type IN ('assistant_message', 'reasoning')
                        THEN item.type ELSE 'tool_call' END = ${node.kind}
                      AND item.status = ${node.status} AND attempt.root_node_id = ${node.rootNodeId}
                      AND item.provider_thread_id IS ${node.providerThreadId}
                      AND item.provider_turn_id IS ${node.providerTurnId}
                      AND item.payload_json -> '$.nativeItemRef' IS (${payloadJson} -> '$.nativeItemRef')
                      AND json_extract(item.payload_json, '$.startedAt') IS ${startedAt}
                      AND json_extract(item.payload_json, '$.completedAt') IS ${completedAt}
                      AND attempt.attempt_ordinal = 1 AND attempt.status <> 'superseded'
                      AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_run_attempts
                        WHERE run_id = item.run_id AND attempt_ordinal > 1)
                  )`
                  : sql`1`;
              // Node readers use the provider IDs in payload_json. Clear older writers' copies on update.
              writes.push(
                sql`${insert}
                WHERE ${storeNode}
                ON CONFLICT(node_id) DO UPDATE SET
                  status = excluded.status,
                  provider_thread_id = NULL,
                  provider_turn_id = NULL,
                  started_at = excluded.started_at,
                  completed_at = excluded.completed_at,
                  payload_json = excluded.payload_json
                WHERE thread_id IS excluded.thread_id
                  AND run_id IS excluded.run_id
                  AND parent_node_id IS excluded.parent_node_id
                  AND root_node_id IS excluded.root_node_id
                  AND kind IS excluded.kind
                `,
                sql`${insert}
                WHERE changes() = 0 AND (${storeNode}) AND NOT EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_nodes
                  WHERE node_id = ${event.payload.id} AND payload_json = ${payloadJson}
                )
                ON CONFLICT(node_id) DO UPDATE SET
                  thread_id = excluded.thread_id,
                  run_id = excluded.run_id,
                  parent_node_id = excluded.parent_node_id,
                  root_node_id = excluded.root_node_id,
                  kind = excluded.kind,
                  status = excluded.status,
                  provider_thread_id = NULL,
                  provider_turn_id = NULL,
                  started_at = excluded.started_at,
                  completed_at = excluded.completed_at,
                  payload_json = excluded.payload_json
                `,
              );
              break;
            }
            case "subagent.updated": {
              const payloadJson = yield* encodeSubagentPayload(event.payload);
              const payload = parseEncodedPayload(payloadJson);
              writes.push(sql`
              INSERT INTO orchestration_v2_projection_subagents (
                subagent_id,
                thread_id,
                run_id,
                parent_node_id,
                provider,
                driver,
                provider_instance_id,
                provider_thread_id,
                child_thread_id,
                origin,
                status,
                started_at,
                completed_at,
                updated_at,
                completion_delivery_state,
                payload_json
              )
              VALUES (
                ${event.payload.id},
                ${event.payload.threadId},
                ${event.payload.runId},
                ${event.payload.parentNodeId},
                ${event.payload.providerInstanceId},
                ${event.payload.driver},
                ${event.payload.providerInstanceId},
                ${event.payload.providerThreadId},
                ${event.payload.childThreadId},
                ${event.payload.origin},
                ${event.payload.status},
                ${nullableStringField(payload, "startedAt")},
                ${nullableStringField(payload, "completedAt")},
                ${stringField(payload, "updatedAt")},
                ${event.payload.completionDelivery?.state ?? null},
                ${payloadJson}
              )
              ON CONFLICT(subagent_id)
              DO UPDATE SET
                thread_id = excluded.thread_id,
                run_id = excluded.run_id,
                parent_node_id = excluded.parent_node_id,
                provider = excluded.provider,
                driver = excluded.driver,
                provider_instance_id = excluded.provider_instance_id,
                provider_thread_id = excluded.provider_thread_id,
                child_thread_id = excluded.child_thread_id,
                origin = excluded.origin,
                status = excluded.status,
                started_at = excluded.started_at,
                completed_at = excluded.completed_at,
                updated_at = excluded.updated_at,
                completion_delivery_state = COALESCE(
                  excluded.completion_delivery_state,
                  orchestration_v2_projection_subagents.completion_delivery_state
                ),
                payload_json = CASE
                  WHEN json_type(excluded.payload_json, '$.completionDelivery') IS NULL
                    AND json_type(orchestration_v2_projection_subagents.payload_json, '$.completionDelivery') IS NOT NULL
                  THEN json_set(
                    excluded.payload_json,
                    '$.completionDelivery',
                    json_extract(
                      orchestration_v2_projection_subagents.payload_json,
                      '$.completionDelivery'
                    )
                  )
                  ELSE excluded.payload_json
                END
            `);
              break;
            }
            case "provider-session.attached":
            case "provider-session.updated": {
              const payloadJson = yield* encodeProviderSessionPayload(event.payload);
              const payload = parseEncodedPayload(payloadJson);
              writes.push(sql`
              INSERT INTO orchestration_v2_projection_provider_sessions (
                provider_session_id,
                thread_id,
                provider,
                driver,
                provider_instance_id,
                status,
                updated_at,
                payload_json
              )
              VALUES (
                ${event.payload.id},
                ${event.threadId},
                ${event.payload.providerInstanceId},
                ${event.payload.driver},
                ${event.payload.providerInstanceId},
                ${event.payload.status},
                ${stringField(payload, "updatedAt")},
                ${payloadJson}
              )
              ON CONFLICT(provider_session_id)
              DO UPDATE SET
                thread_id = excluded.thread_id,
                provider = excluded.provider,
                driver = excluded.driver,
                provider_instance_id = excluded.provider_instance_id,
                status = excluded.status,
                updated_at = excluded.updated_at,
                payload_json = excluded.payload_json
            `);
              if (event.type === "provider-session.attached") {
                writes.push(sql`
                INSERT OR IGNORE INTO orchestration_v2_projection_provider_session_bindings (
                  provider_session_id,
                  thread_id
                )
                VALUES (${event.payload.id}, ${event.threadId})
              `);
              }
              break;
            }
            case "provider-session.detached": {
              writes.push(sql`
              DELETE FROM orchestration_v2_projection_provider_session_bindings
              WHERE provider_session_id = ${event.payload.providerSessionId}
                AND thread_id = ${event.threadId}
            `);
              break;
            }
            case "provider-thread.updated": {
              const existingRows = pendingBackgroundTasksNeedStamps(
                event.payload.pendingBackgroundTasks ?? [],
              )
                ? yield* readProjectionRow(
                    writes,
                    sql<PayloadRow>`
                    SELECT payload_json
                    FROM orchestration_v2_projection_provider_threads
                    WHERE provider_thread_id = ${event.payload.id}
                    LIMIT 1
                  `,
                  )
                : [];
              const existing = existingRows[0];
              const payloadJson = yield* encodeProviderThreadPayload(
                attributePendingBackgroundTasks(
                  event.payload,
                  existing === undefined
                    ? undefined
                    : yield* decodeProviderThreadPayload(existing.payload_json),
                  event,
                ),
              );
              const payload = parseEncodedPayload(payloadJson);
              writes.push(sql`
              INSERT INTO orchestration_v2_projection_provider_threads (
                provider_thread_id,
                thread_id,
                owner_node_id,
                provider,
                driver,
                provider_instance_id,
                provider_session_id,
                status,
                first_run_ordinal,
                last_run_ordinal,
                updated_at,
                payload_json
              )
              VALUES (
                ${event.payload.id},
                ${event.payload.appThreadId},
                ${event.payload.ownerNodeId},
                ${event.payload.providerInstanceId},
                ${event.payload.driver},
                ${event.payload.providerInstanceId},
                ${event.payload.providerSessionId},
                ${event.payload.status},
                ${event.payload.firstRunOrdinal},
                ${event.payload.lastRunOrdinal},
                ${stringField(payload, "updatedAt")},
                ${payloadJson}
              )
              ON CONFLICT(provider_thread_id)
              DO UPDATE SET
                thread_id = excluded.thread_id,
                owner_node_id = excluded.owner_node_id,
                provider = excluded.provider,
                driver = excluded.driver,
                provider_instance_id = excluded.provider_instance_id,
                provider_session_id = excluded.provider_session_id,
                status = excluded.status,
                first_run_ordinal = excluded.first_run_ordinal,
                last_run_ordinal = excluded.last_run_ordinal,
                updated_at = excluded.updated_at,
                payload_json = excluded.payload_json
            `);
              if (
                event.cleanup !== true &&
                event.payload.appThreadId !== null &&
                !isQueuedProviderThreadPlaceholder(event.payload)
              ) {
                const updatedAt = yield* encodeThreadUpdatedAt(event.payload.updatedAt);
                writes.push(sql`
                  UPDATE orchestration_v2_projection_threads
                  SET
                    active_provider_thread_id = ${event.payload.id},
                    updated_at = ${updatedAt},
                    payload_json = json_set(
                      payload_json,
                      '$.activeProviderThreadId', ${event.payload.id},
                      '$.updatedAt', ${updatedAt}
                    )
                  WHERE thread_id = ${event.payload.appThreadId}
                `);
              }
              break;
            }
            case "provider-turn.updated": {
              const existingRows =
                event.payload.tokenUsage === undefined
                  ? yield* readProjectionRow(
                      writes,
                      sql<PayloadRow>`
                    SELECT payload_json
                    FROM orchestration_v2_projection_provider_turns
                    WHERE provider_turn_id = ${event.payload.id}
                    LIMIT 1
                  `,
                    )
                  : [];
              const existing = existingRows[0];
              const providerTurn =
                existing === undefined
                  ? event.payload
                  : withPreviousProviderTurnUsage(
                      [yield* decodeProviderTurnPayload(existing.payload_json)],
                      event.payload,
                    );
              const payloadJson = encoded ?? (yield* encodeProviderTurnPayload(providerTurn));
              if (buffered) {
                // Only counters and a weak native reference can change on this path.
                writes.push(sql`UPDATE orchestration_v2_projection_provider_turns
                  SET payload_json = ${payloadJson} WHERE provider_turn_id = ${providerTurn.id}`);
                break;
              }
              const payload = parseEncodedPayload(payloadJson);
              const insert = sql`
              INSERT INTO orchestration_v2_projection_provider_turns (
                provider_turn_id,
                thread_id,
                provider_thread_id,
                node_id,
                run_attempt_id,
                ordinal,
                status,
                started_at,
                completed_at,
                payload_json
              )
              SELECT
                ${event.payload.id},
                ${event.threadId},
                ${providerTurn.providerThreadId},
                ${providerTurn.nodeId},
                ${providerTurn.runAttemptId},
                ${providerTurn.ordinal},
                ${providerTurn.status},
                ${nullableStringField(payload, "startedAt")},
                ${nullableStringField(payload, "completedAt")},
                ${encoded === undefined ? payloadJson : insertedPayload}
              `;
              // SQLite rewrites indexes named in SET even if those columns didn't change.
              const usageOnly =
                providerTurn.status === "running" && providerTurn.tokenUsage !== undefined;
              if (usageOnly)
                writes.push(sql`${insert}
                WHERE true
                ON CONFLICT(provider_turn_id) DO UPDATE SET payload_json = excluded.payload_json
                WHERE thread_id IS excluded.thread_id
                  AND provider_thread_id IS excluded.provider_thread_id
                  AND node_id IS excluded.node_id
                  AND run_attempt_id IS excluded.run_attempt_id
                  AND ordinal IS excluded.ordinal AND status IS excluded.status
                  AND started_at IS excluded.started_at AND completed_at IS excluded.completed_at`);
              writes.push(sql`${insert}
              ${usageOnly ? sql`WHERE changes() = 0` : sql``}
              ON CONFLICT(provider_turn_id)
              DO UPDATE SET
                thread_id = excluded.thread_id,
                provider_thread_id = excluded.provider_thread_id,
                node_id = excluded.node_id,
                run_attempt_id = excluded.run_attempt_id,
                ordinal = excluded.ordinal,
                status = excluded.status,
                started_at = excluded.started_at,
                completed_at = excluded.completed_at,
                payload_json = excluded.payload_json
            `);
              break;
            }
            case "runtime-request.updated": {
              const payloadJson = yield* encodeRuntimeRequestPayload(event.payload);
              const payload = parseEncodedPayload(payloadJson);
              writes.push(sql`
              INSERT INTO orchestration_v2_projection_runtime_requests (
                runtime_request_id,
                thread_id,
                node_id,
                provider_turn_id,
                kind,
                status,
                created_at,
                resolved_at,
                payload_json
              )
              VALUES (
                ${event.payload.id},
                ${event.threadId},
                ${event.payload.nodeId},
                ${event.payload.providerTurnId},
                ${event.payload.kind},
                ${event.payload.status},
                ${stringField(payload, "createdAt")},
                ${nullableStringField(payload, "resolvedAt")},
                ${payloadJson}
              )
              ON CONFLICT(runtime_request_id)
              DO UPDATE SET
                thread_id = excluded.thread_id,
                node_id = excluded.node_id,
                provider_turn_id = excluded.provider_turn_id,
                kind = excluded.kind,
                status = excluded.status,
                created_at = excluded.created_at,
                resolved_at = excluded.resolved_at,
                payload_json = excluded.payload_json
            `);
              break;
            }
            case "message.updated": {
              const payloadJson = encoded ?? (yield* encodeMessagePayload(event.payload));
              const createdAt = yield* encodePayloadTimestamp(event.payload.createdAt);
              const updatedAt = yield* encodePayloadTimestamp(event.payload.updatedAt);
              const payload = encoded === undefined ? payloadJson : insertedPayload;
              const searchText = event.payload.streaming
                ? null
                : readableSearchText(event.payload.text);
              const insert = sql`
              INSERT INTO orchestration_v2_projection_messages (
                message_id,
                thread_id,
                run_id,
                node_id,
                role,
                streaming,
                created_at,
                updated_at,
                payload_json,
                search_text,
                cjk_bigrams
              )
            `;
              const row = sql`
                ${event.payload.id},
                ${event.payload.threadId},
                ${event.payload.runId},
                ${event.payload.nodeId},
                ${event.payload.role},
                ${booleanInt(event.payload.streaming)},
                ${createdAt},
                ${updatedAt},
                ${payload},
                ${searchText},
                ${event.payload.streaming ? null : cjkSearchPairs(searchText ?? event.payload.text)}
            `;
              const full = sql`
              ON CONFLICT(message_id)
              DO UPDATE SET
                thread_id = excluded.thread_id,
                run_id = excluded.run_id,
                node_id = excluded.node_id,
                role = excluded.role,
                streaming = excluded.streaming,
                created_at = excluded.created_at,
                updated_at = excluded.updated_at,
                payload_json = excluded.payload_json,
                search_text = excluded.search_text,
                cjk_bigrams = excluded.cjk_bigrams
            `;
              if (event.payload.streaming && canRepeatPayload(payload)) {
                // Naming unchanged keys in SET can rewrite their indexes. Keep the fallback
                // adjacent so changes() is zero only when the conflict guard rejected the row.
                writes.push(
                  sql`${insert} VALUES (${row})
                  ON CONFLICT(message_id) DO UPDATE SET
                    updated_at = excluded.updated_at,
                    payload_json = excluded.payload_json
                  WHERE thread_id IS excluded.thread_id
                    AND run_id IS excluded.run_id
                    AND node_id IS excluded.node_id
                    AND role IS excluded.role
                    AND streaming IS excluded.streaming
                    AND created_at IS excluded.created_at
                    AND search_text IS excluded.search_text
                    AND cjk_bigrams IS excluded.cjk_bigrams
                  `,
                  sql`${insert} SELECT ${row} WHERE changes() = 0 ${full}`,
                );
              } else {
                writes.push(sql`${insert} VALUES (${row}) ${full}`);
              }
              break;
            }
            case "plan.updated": {
              const payloadJson = encoded ?? (yield* encodePlanPayload(event.payload));
              writes.push(sql`
              INSERT INTO orchestration_v2_projection_plans (
                plan_id,
                thread_id,
                run_id,
                node_id,
                kind,
                status,
                payload_json
              )
              VALUES (
                ${event.payload.id},
                ${event.payload.threadId},
                ${event.payload.runId},
                ${event.payload.nodeId},
                ${event.payload.kind},
                ${event.payload.status},
                ${encoded === undefined ? payloadJson : insertedPayload}
              )
              ON CONFLICT(plan_id)
              DO UPDATE SET
                thread_id = excluded.thread_id,
                run_id = excluded.run_id,
                node_id = excluded.node_id,
                kind = excluded.kind,
                status = excluded.status,
                payload_json = excluded.payload_json
            `);
              break;
            }
            case "turn-item.updated": {
              const payloadJson = encoded ?? (yield* encodeTurnItemPayload(event.payload));
              const updatedAt = yield* encodePayloadTimestamp(event.payload.updatedAt);
              // The log may refer to a previous prompt. The projection needs its full text.
              const payload =
                encoded === undefined || event.payload.type === "subagent"
                  ? payloadJson
                  : insertedPayload;
              const insert = sql`
              INSERT INTO orchestration_v2_projection_turn_items (
                turn_item_id,
                thread_id,
                run_id,
                node_id,
                provider_thread_id,
                provider_turn_id,
                parent_item_id,
                ordinal,
                type,
                status,
                updated_at,
                payload_json,
                inline_work_output
              )
            `;
              const row = sql`
                ${event.payload.id},
                ${event.payload.threadId},
                ${event.payload.runId},
                ${event.payload.nodeId},
                ${event.payload.providerThreadId},
                ${event.payload.providerTurnId},
                ${event.payload.parentItemId},
                ${event.payload.ordinal},
                ${event.payload.type},
                ${event.payload.status},
                ${updatedAt},
                ${payload},
                ${
                  event.payload.type === "dynamic_tool" &&
                  // Code Mode widgets are `execute` items, which only the output names.
                  (isInlineWorkOutput(payloadJson) ||
                    homeWidgetIdFromToolItem(event.payload) !== undefined)
                    ? 1
                    : 0
                }
            `;
              const full = sql`
              ON CONFLICT(turn_item_id)
              DO UPDATE SET
                thread_id = excluded.thread_id,
                run_id = excluded.run_id,
                node_id = excluded.node_id,
                provider_thread_id = excluded.provider_thread_id,
                provider_turn_id = excluded.provider_turn_id,
                parent_item_id = excluded.parent_item_id,
                ordinal = excluded.ordinal,
                type = excluded.type,
                status = excluded.status,
                updated_at = excluded.updated_at,
                payload_json = excluded.payload_json,
                inline_work_output = excluded.inline_work_output
            `;
              if (canRepeatPayload(event.payload.type === "subagent" ? payloadJson : payload)) {
                // Consecutive tool updates can alternate between running and pending. Write the
                // new status directly so the fallback doesn't rewrite unchanged identity indexes.
                const keepStatus =
                  isOrchestrationV2WorkActive(event.payload.status) &&
                  (lastItemId !== event.payload.id || lastItemStatus === event.payload.status);
                lastItemId = event.payload.id;
                lastItemStatus = event.payload.status;
                // As for messages, changes() must see the guarded upsert immediately before it.
                writes.push(
                  sql`${insert} VALUES (${row})
                  ON CONFLICT(turn_item_id) DO UPDATE SET
                    ${
                      keepStatus
                        ? sql``
                        : sql`status = excluded.status,
                    inline_work_output = excluded.inline_work_output,`
                    }
                    updated_at = excluded.updated_at,
                    payload_json = excluded.payload_json
                  WHERE thread_id IS excluded.thread_id
                    AND run_id IS excluded.run_id
                    AND node_id IS excluded.node_id
                    AND provider_thread_id IS excluded.provider_thread_id
                    AND provider_turn_id IS excluded.provider_turn_id
                    AND parent_item_id IS excluded.parent_item_id
                    AND ordinal IS excluded.ordinal
                    AND type IS excluded.type
                    ${
                      keepStatus
                        ? sql`AND status IS excluded.status
                    AND inline_work_output IS excluded.inline_work_output`
                        : sql``
                    }
                  `,
                  sql`${insert} SELECT ${row} WHERE changes() = 0 ${full}`,
                );
              } else {
                writes.push(sql`${insert} VALUES (${row}) ${full}`);
              }
              break;
            }
            case "checkpoint-scope.created": {
              const payloadJson = yield* encodeCheckpointScopePayload(event.payload);
              const payload = parseEncodedPayload(payloadJson);
              writes.push(sql`
              INSERT INTO orchestration_v2_projection_checkpoint_scopes (
                scope_id,
                thread_id,
                run_id,
                node_id,
                provider_thread_id,
                kind,
                ordinal_within_parent,
                advances_app_run_count,
                created_at,
                payload_json
              )
              VALUES (
                ${event.payload.id},
                ${event.payload.threadId},
                ${event.payload.runId},
                ${event.payload.nodeId},
                ${event.payload.providerThreadId},
                ${event.payload.kind},
                ${event.payload.ordinalWithinParent},
                ${booleanInt(event.payload.advancesAppRunCount)},
                ${stringField(payload, "createdAt")},
                ${payloadJson}
              )
              ON CONFLICT(scope_id)
              DO UPDATE SET
                thread_id = excluded.thread_id,
                run_id = excluded.run_id,
                node_id = excluded.node_id,
                provider_thread_id = excluded.provider_thread_id,
                kind = excluded.kind,
                ordinal_within_parent = excluded.ordinal_within_parent,
                advances_app_run_count = excluded.advances_app_run_count,
                created_at = excluded.created_at,
                payload_json = excluded.payload_json
            `);
              break;
            }
            case "checkpoint.captured": {
              const payloadJson = yield* encodeCheckpointPayload(event.payload);
              const payload = parseEncodedPayload(payloadJson);
              writes.push(sql`
              INSERT INTO orchestration_v2_projection_checkpoints (
                checkpoint_id,
                thread_id,
                scope_id,
                run_id,
                node_id,
                ordinal_within_scope,
                app_run_ordinal,
                status,
                captured_at,
                payload_json
              )
              VALUES (
                ${event.payload.id},
                ${event.payload.threadId},
                ${event.payload.scopeId},
                ${event.payload.runId},
                ${event.payload.nodeId},
                ${event.payload.ordinalWithinScope},
                ${event.payload.appRunOrdinal},
                ${event.payload.status},
                ${stringField(payload, "capturedAt")},
                ${payloadJson}
              )
              ON CONFLICT(checkpoint_id)
              DO UPDATE SET
                thread_id = excluded.thread_id,
                scope_id = excluded.scope_id,
                run_id = excluded.run_id,
                node_id = excluded.node_id,
                ordinal_within_scope = excluded.ordinal_within_scope,
                app_run_ordinal = excluded.app_run_ordinal,
                status = excluded.status,
                captured_at = excluded.captured_at,
                payload_json = excluded.payload_json
            `);
              break;
            }
            case "checkpoint.rollback-requested":
              break;
            case "context-handoff.updated": {
              const { bodyOmitted, ...record } = event.payload;
              const payloadJson = yield* encodeContextHandoffPayload(record);
              const payload = parseEncodedPayload(payloadJson);
              if (bodyOmitted === true) {
                const withSummary = sql`json_set(${payloadJson}, '$.summaryText', payload_json -> '$.summaryText')`;
                writes.push(sql`
                UPDATE orchestration_v2_projection_context_handoffs
                SET target_run_id = ${record.targetRunId},
                  to_provider_thread_id = ${record.toProviderThreadId},
                  strategy = ${record.strategy},
                  status = ${record.status},
                  updated_at = ${stringField(payload, "updatedAt")},
                  payload_json = CASE
                    WHEN json_type(payload_json, '$.history') IS NULL THEN ${withSummary}
                    ELSE json_set(${withSummary}, '$.history', payload_json -> '$.history')
                  END
                WHERE context_handoff_id = ${record.id} AND thread_id = ${record.threadId}
              `);
                break;
              }
              writes.push(sql`
              INSERT INTO orchestration_v2_projection_context_handoffs (
                context_handoff_id,
                thread_id,
                target_run_id,
                to_provider_thread_id,
                strategy,
                status,
                updated_at,
                payload_json
              )
              VALUES (
                ${event.payload.id},
                ${event.payload.threadId},
                ${event.payload.targetRunId},
                ${event.payload.toProviderThreadId},
                ${event.payload.strategy},
                ${event.payload.status},
                ${stringField(payload, "updatedAt")},
                ${payloadJson}
              )
              ON CONFLICT(context_handoff_id)
              DO UPDATE SET
                thread_id = excluded.thread_id,
                target_run_id = excluded.target_run_id,
                to_provider_thread_id = excluded.to_provider_thread_id,
                strategy = excluded.strategy,
                status = excluded.status,
                updated_at = excluded.updated_at,
                payload_json = excluded.payload_json
            `);
              break;
            }
            case "context-transfer.created":
            case "context-transfer.updated": {
              const payloadJson = yield* encodeContextTransferPayload(event.payload);
              const payload = parseEncodedPayload(payloadJson);
              writes.push(sql`
              INSERT INTO orchestration_v2_projection_context_transfers (
                context_transfer_id,
                source_thread_id,
                target_thread_id,
                target_run_id,
                type,
                status,
                updated_at,
                payload_json
              )
              VALUES (
                ${event.payload.id},
                ${event.payload.sourceThreadId},
                ${event.payload.targetThreadId},
                ${event.payload.targetRunId},
                ${event.payload.type},
                ${event.payload.status},
                ${stringField(payload, "updatedAt")},
                ${payloadJson}
              )
              ON CONFLICT(context_transfer_id)
              DO UPDATE SET
                source_thread_id = excluded.source_thread_id,
                target_thread_id = excluded.target_thread_id,
                target_run_id = excluded.target_run_id,
                type = excluded.type,
                status = excluded.status,
                updated_at = excluded.updated_at,
                payload_json = excluded.payload_json
            `);
              break;
            }
          }

          if (
            !buffered &&
            event.cleanup !== true &&
            event.type !== "thread.created" &&
            event.type !== "thread.archived" &&
            event.type !== "thread.unarchived" &&
            event.type !== "thread.deleted" &&
            event.type !== "thread.settled" &&
            event.type !== "thread.unsettled" &&
            event.type !== "thread.snoozed" &&
            event.type !== "thread.unsnoozed" &&
            event.type !== "thread.auto-settle-set" &&
            event.type !== "thread.pinned" &&
            event.type !== "thread.unpinned" &&
            event.type !== "thread.pin-reordered" &&
            event.type !== "thread.active-reordered" &&
            event.type !== "thread.tags-updated" &&
            event.type !== "thread.tool-overrides-updated" &&
            event.type !== "thread.visited" &&
            event.type !== "thread.visit-recorded" &&
            event.type !== "thread.marked-unread" &&
            event.type !== "thread.metadata-updated" &&
            event.type !== "thread.pull-request-synced" &&
            event.type !== "thread.issue-synced" &&
            event.type !== "thread.pull-request-link-updated" &&
            event.type !== "thread.runtime-mode-updated" &&
            event.type !== "thread.interaction-mode-updated" &&
            event.type !== "thread.model-selection-updated" &&
            event.type !== "thread.provider-switched" &&
            event.type !== "thread.guest-share-updated" &&
            event.type !== "provider-session.attached" &&
            event.type !== "provider-session.updated" &&
            event.type !== "provider-session.detached"
          ) {
            const updatedAt = yield* encodeThreadUpdatedAt(event.occurredAt);
            writes.push(sql`UPDATE orchestration_v2_projection_threads SET updated_at = ${updatedAt}
              ${sequence === undefined ? sql`` : sql`, last_sequence = ${sequence}`} WHERE thread_id = ${event.threadId}`);
          } else if (!buffered && sequence !== undefined) {
            writes.push(sql`UPDATE orchestration_v2_projection_threads SET last_sequence = ${sequence}
              WHERE thread_id = ${event.threadId}`);
          }
          if (pending === undefined || writes.length >= 64) yield* sql.batch(writes.splice(0));
        },
        (effect, event) =>
          effect.pipe(
            Effect.mapError(
              (cause) =>
                new ProjectionStoreApplyEventError({
                  eventType: event.type,
                  cause,
                }),
            ),
          ),
      );

    // The enclosing write traces the projection and its sequence update in the same transaction.
    const applyStoredEvents: ProjectionStoreV2Shape["applyStoredEvents"] = Effect.fnUntraced(
      function* (events, trailingWrites = []) {
        const writes: Array<Statement.Statement<unknown>> = [];
        for (const stored of events) yield* apply(stored.event, writes, stored.sequence);
        writes.push(...trailingWrites);
        if (writes.length === 0) return;
        yield* sql.batch(writes).pipe(
          Effect.mapError(
            (cause) =>
              new ProjectionStoreApplyEventError({
                eventType: [
                  ...events.map(({ event }) => event.type),
                  ...(trailingWrites.length > 0 ? ["trailing outbox/receipt writes"] : []),
                ].join(", "),
                cause,
              }),
          ),
        );
      },
    );

    const oversizedRuns = (threadIds: Statement.Fragment) => sql`
      SELECT run_key FROM orchestration_v2_projection_turn_item_counts
      WHERE thread_id IN (${threadIds}) AND run_key <> ''
        AND item_count > ${THREAD_HISTORY_MAX_FOLDED_RUN_ITEMS}`;
    const readOversizedRunIds = (threadIds: ReadonlyArray<ThreadId>) =>
      sql<{ readonly run_key: string }>`${oversizedRuns(
        sql`SELECT value FROM json_each(${encodeIdList(threadIds)})`,
      )}`.pipe(Effect.map((rows) => new Set(rows.map((row) => row.run_key))));

    // Share selection so counting discarded ancestry preserves payload-read positions.
    const retainedWindowRows = Effect.fn("ProjectionStore.retainedWindowRows")(function* (
      threadId: ThreadId,
      window: ProjectionWindow,
    ) {
      const deferWorkMode = normalizeDeferredWorkMode(window.deferWork);
      const deferWorkEnabled = deferWorkMode !== undefined;
      const deferTurnEnabled = deferWorkMode === "turn";
      const foldableSize = (runId: Statement.Fragment) =>
        sql`${runId} NOT IN (${oversizedRuns(sql`${threadId}`)})`;
      const runCanFold = (runId: Statement.Fragment) => sql`(
        (EXISTS (
          SELECT 1 FROM orchestration_v2_projection_runs
          WHERE run_id = ${runId} AND status = 'completed'
        ) OR EXISTS (
          SELECT 1 FROM orchestration_v2_projection_run_attempts
          WHERE run_id = ${runId} AND status = 'superseded'
        )) AND ${foldableSize(runId)}
      )`;
      const shortRun = (runId: Statement.Fragment) => sql`EXISTS (
        SELECT 1 FROM orchestration_v2_projection_turn_item_counts AS counts
        WHERE counts.thread_id = ${threadId} AND counts.run_key = ${runId}
          AND counts.item_count <= ${THREAD_HISTORY_INLINE_WORK_ITEM_LIMIT}
      )`;
      const eligibleItems = (
        index = sql``,
        indexPredicate = sql`item.inline_work_output >= 0`,
      ) => sql`
                  SELECT item.rowid AS item_rowid, item.payload_json, item.ordinal, item.turn_item_id,
                    item.run_id, item.node_id, item.type, item.status, item.inline_work_output,
                    run.status AS run_status,
                    attempt.attempt_id, attempt.status AS attempt_status
                  FROM orchestration_v2_projection_turn_items AS item ${index}
                  LEFT JOIN orchestration_v2_projection_runs AS run
                    ON run.run_id = item.run_id
                  LEFT JOIN orchestration_v2_projection_nodes AS node
                    ON ${deferWorkEnabled ? 1 : 0} = 1 AND node.node_id = item.node_id
                  LEFT JOIN orchestration_v2_projection_run_attempts AS attempt
                    ON ${deferWorkEnabled ? 1 : 0} = 1 AND attempt.attempt_id = (${itemAttemptId})
                  WHERE item.thread_id = ${threadId}
                    AND ${indexPredicate}
                    AND item.ordinal <= COALESCE(
                      (
                        SELECT ordinal
                        FROM orchestration_v2_projection_turn_items
                        WHERE thread_id = ${threadId}
                          AND turn_item_id = ${window.anchorItemId ?? null}
                        LIMIT 1
                      ),
                      9223372036854775807
                    )
                    -- The fork cutoff below filters rewound runs; undelivered queued input stays hidden.
                    AND (
                      ${window.requiredRunId ?? null} IS NOT NULL
                      OR run.status IS NULL
                      OR run.status <> 'rolled_back'
                    )
                    AND NOT (
                      item.type = 'user_message'
                      AND (
                        COALESCE(run.status IN ('queued', 'cancelled'), 0)
                        OR (
                          run.status = 'rolled_back'
                          AND EXISTS (
                            SELECT 1
                            FROM orchestration_v2_projection_run_attempts AS attempt
                            WHERE attempt.run_id = run.run_id
                              AND attempt.status = 'cancelled'
                          )
                        )
                      )
                      -- Read the intent through a second cursor. Naming item.payload_json in this
                      -- filter stops the window index of migration 139 from covering a scan.
                      AND (
                        SELECT json_extract(input.payload_json, '$.inputIntent')
                        FROM orchestration_v2_projection_turn_items AS input
                        WHERE input.rowid = item.rowid
                      ) = 'queued_turn'
                      AND (run.status = 'queued' OR json_extract(run.payload_json, '$.startedAt') IS NULL)
                    )
                    AND (
                      ${window.requiredRunId ?? null} IS NULL
                      OR (
                        item.run_id IS NULL
                        AND EXISTS (
                          SELECT 1
                          FROM orchestration_v2_projection_threads AS source_thread
                          WHERE source_thread.thread_id = item.thread_id
                            AND json_extract(source_thread.payload_json, '$.historyOrigin') = 'v1_import'
                        )
                      )
                      OR (
                        run.ordinal <= (
                          SELECT required_run.ordinal
                          FROM orchestration_v2_projection_runs AS required_run
                          WHERE required_run.thread_id = item.thread_id
                            AND required_run.run_id = ${window.requiredRunId ?? null}
                          LIMIT 1
                        )
                        AND run.run_id IN (SELECT value FROM json_each(${window.forkRunIdsJson ?? "[]"}))
                      )
                    )
                    AND NOT (
                      item.type = 'run_interrupt_result'
                      AND EXISTS (
                        SELECT 1
                        FROM orchestration_v2_projection_run_attempts AS attempt
                        WHERE attempt.run_id = item.run_id
                          AND attempt.root_node_id = item.node_id
                          AND attempt.status = 'superseded'
                      )
                      AND NOT EXISTS (
                        SELECT 1
                        FROM orchestration_v2_projection_turn_items AS request
                        WHERE request.thread_id = item.thread_id
                          AND request.run_id = item.run_id
                          AND request.type = 'run_interrupt_request' AND request.status <> 'cancelled'
                      )
                    )`;
      // eligible_scan is eligible read from migration 139's window index, which holds every column
      // a scan by ordinal reads. Through the 055 index each row scanned costs a table read.
      const eligible = sql`WITH eligible AS NOT MATERIALIZED (${eligibleItems()}),
        eligible_scan AS NOT MATERIALIZED (${eligibleItems(
          sql`INDEXED BY orchestration_v2_projection_turn_items_window_ordinal_idx`,
          sql`item.inline_work_output >= 0`,
        )})`;
      // Resolve anchors separately: repeated CTE expansion exceeds SQLite's subquery limit.
      const anchors = yield* sql<{
        readonly ordinal: number;
        readonly latest: number | null;
        readonly run_count: number;
        readonly can_fold: number;
        readonly live_run_id: string | null;
        readonly item_count: number;
      }>`
                ${eligible}, run_starts AS (
                  -- A wake (PR watch, task completion) starts its run with a
                  -- notification instead of a user message. Read the first
                  -- input of each run, newest run first, and add the
                  -- notifications to the user-message turn starts. A run
                  -- without an eligible first input (queued, rolled back) is
                  -- skipped, so it cannot hide older turns. CROSS JOIN keeps
                  -- the runs as the outer loop, and each probe reads only the
                  -- first rows of a run.
                  SELECT start.ordinal, start.type
                  FROM orchestration_v2_projection_runs AS recent_run
                  CROSS JOIN eligible AS start ON start.item_rowid = (
                    SELECT first_input.rowid
                    FROM orchestration_v2_projection_turn_items AS first_input
                    WHERE first_input.inline_work_output >= 0 AND first_input.run_id = recent_run.run_id
                      AND first_input.type IN ('user_message', 'notification')
                    ORDER BY first_input.ordinal
                    LIMIT 1
                  )
                  WHERE recent_run.thread_id = ${threadId}
                    AND recent_run.ordinal <= COALESCE(
                      (
                        SELECT anchor_run.ordinal
                        FROM orchestration_v2_projection_turn_items AS anchor_item
                        JOIN orchestration_v2_projection_runs AS anchor_run
                          ON anchor_run.run_id = anchor_item.run_id
                        WHERE anchor_item.thread_id = ${threadId}
                          AND anchor_item.turn_item_id = ${window.anchorItemId ?? null}
                        LIMIT 1
                      ),
                      9223372036854775807
                    )
                    AND ${window.userTurnLimit ?? null} IS NOT NULL
                  ORDER BY recent_run.ordinal DESC
                  LIMIT ${THREAD_HISTORY_MAX_RAW_TURNS + 2}
                ), turn_anchors AS (
                  SELECT ordinal, payload_json
                  FROM (
                    SELECT ordinal, payload_json
                    FROM eligible
                    WHERE type = 'user_message'
                      AND json_extract(payload_json, '$.inputIntent') IN ('turn_start', 'queued_turn')
                      AND ${window.userTurnLimit ?? null} IS NOT NULL
                    ORDER BY ordinal DESC
                    LIMIT ${THREAD_HISTORY_MAX_RAW_TURNS + 2}
                  )
                  UNION ALL
                  SELECT ordinal, NULL FROM run_starts WHERE type = 'notification'
                  ORDER BY ordinal DESC
                  LIMIT ${THREAD_HISTORY_MAX_RAW_TURNS + 2}
                ), user_anchors AS (
                  SELECT ordinal
                  FROM turn_anchors
                  WHERE json_extract(payload_json, '$.createdBy') = 'user'
                  ORDER BY ordinal DESC
                  LIMIT ${(window.userTurnLimit ?? 0) + 2}
                ), boundary AS (
                  SELECT CASE
                    WHEN COUNT(*) >= ${(window.userTurnLimit ?? 0) + 2} THEN MIN(ordinal)
                    WHEN (SELECT COUNT(*) FROM turn_anchors) >= ${THREAD_HISTORY_MAX_RAW_TURNS + 2}
                      THEN (SELECT MIN(ordinal) FROM turn_anchors)
                    ELSE 0
                  END AS ordinal
                  FROM user_anchors
                ), run_sizes AS (
                  SELECT run_key, item_count FROM orchestration_v2_projection_turn_item_counts
                  WHERE thread_id = ${threadId} AND EXISTS (SELECT 1 FROM user_anchors)
                  LIMIT ${deferWorkEnabled ? THREAD_HISTORY_PAGE_POLICY.maxTurnItems + 1 : 0}
                ), totals AS (
                  SELECT COUNT(*) AS run_count, COALESCE(SUM(item_count), 0) AS item_count FROM run_sizes
                )
                SELECT ordinal, (SELECT MAX(ordinal) FROM user_anchors) AS latest, run_count, item_count,
                  -- Each fold fits in one run. If we hit the count limit, a large run may be unseen.
                  CASE WHEN run_count > ${THREAD_HISTORY_PAGE_POLICY.maxTurnItems} THEN 1 ELSE EXISTS (
                    SELECT 1 FROM run_sizes WHERE run_key <> ''
                      AND item_count > ${THREAD_HISTORY_INLINE_WORK_ITEM_LIMIT}
                      AND ${runCanFold(sql`run_sizes.run_key`)}
                  ) END AS can_fold,
                  CASE WHEN item_count > ${THREAD_HISTORY_PAGE_POLICY.maxTurnItems} THEN (
                    -- The oldest live run is the one at work; queued runs follow it.
                    SELECT live.run_id FROM orchestration_v2_projection_runs AS live
                    WHERE live.thread_id = ${threadId}
                      AND live.status IN ('queued','preparing','starting','running','waiting')
                      AND ${window.requiredRunId ?? null} IS NULL
                      AND NOT EXISTS (
                        SELECT 1 FROM orchestration_v2_projection_run_attempts
                        WHERE run_id = live.run_id AND status = 'superseded'
                      )
                    ORDER BY +live.ordinal ASC LIMIT 1
                  ) END AS live_run_id
                FROM boundary CROSS JOIN totals
              `;
      const boundary = anchors[0]!;
      const canFold = boundary.can_fold === 1;
      // Probe each run only when run_sizes saw them all. Otherwise seek by ordinal
      // so the cost of a small page stays independent of the number of old runs.
      const boundedRuns = canFold && boundary.run_count <= THREAD_HISTORY_PAGE_POLICY.maxTurnItems;
      // Without the hint, SQLite can scan the entire thread tail once per run.
      const itemsByRun = eligibleItems(
        sql`INDEXED BY orchestration_v2_projection_turn_items_fold_run_idx`,
      );
      const runHasItemsSince = (start: Statement.Fragment) => sql`EXISTS (
        SELECT 1 FROM (${itemsByRun}) AS item
        WHERE item.run_id = counts.run_key AND item.ordinal >= ${start}
      )`;
      const runsSince = (start: Statement.Fragment) => sql`
        -- Unary plus keeps DISTINCT off the (thread_id, run_id) index.
        SELECT DISTINCT +run_id AS run_id FROM eligible_scan
        WHERE ordinal >= ${start} AND +run_id IS NOT NULL
      `;
      // Once enough rows are guaranteed to survive folding, only the segments reaching
      // that tail need to be read. Keep each such segment whole, including its start.
      const tailRows = Math.max(window.rowLimit, THREAD_HISTORY_TURN_SNAPSHOT_ROW_LIMIT);
      const tailWorkStart = sql<{
        readonly ordinal: number | null;
        readonly long_turn: number;
      }>`
                ${eligible}, visible_tail AS (
                  SELECT ordinal FROM (
                    SELECT ordinal FROM (${eligibleItems(
                      sql`INDEXED BY orchestration_v2_projection_turn_items_conversation_idx`,
                      sql`item.type NOT IN ${CONVERSATION_INDEX_EXCLUDED_TYPES}`,
                    )}) AS eligible
                    WHERE ordinal >= ${boundary.ordinal}
                      ${
                        deferTurnEnabled
                          ? sql`AND NOT (
                            run_id IS NOT NULL
                            AND run_status = 'completed'
                            AND COALESCE(attempt_status, '') <> 'superseded'
                            AND type IN ('assistant_message', 'subagent', 'checkpoint')
                            AND EXISTS (
                              SELECT 1 FROM orchestration_v2_projection_turn_items AS work_anchor
                                -- A thread-wide lookup would rescan older runs for each row.
                                INDEXED BY orchestration_v2_projection_turn_items_fold_run_idx
                              WHERE work_anchor.inline_work_output >= 0 AND work_anchor.thread_id = ${threadId}
                                AND work_anchor.run_id = eligible.run_id
                                AND work_anchor.status = 'completed'
                                AND work_anchor.inline_work_output = 0
                                AND work_anchor.type IN ${sql.in(DEFERRED_WORK_ITEM_TYPES)}
                                AND work_anchor.ordinal < eligible.ordinal
                            )
                          )`
                          : sql``
                      }
                    ORDER BY ordinal DESC
                    LIMIT ${tailRows}
                  )
                  UNION
                  SELECT ordinal FROM (
                    SELECT live_item.ordinal
                    FROM orchestration_v2_projection_turn_items AS live_item
                    -- The unary plus keeps this on the run index, whose ordinal order ends
                    -- the walk at the limit.
                    WHERE live_item.inline_work_output >= 0 AND live_item.run_id = ${boundary.live_run_id}
                      AND +live_item.thread_id = ${threadId}
                      AND live_item.ordinal >= ${boundary.ordinal}
                      AND live_item.ordinal <= COALESCE(
                        (
                          SELECT ordinal FROM orchestration_v2_projection_turn_items
                          WHERE thread_id = ${threadId}
                            AND turn_item_id = ${window.anchorItemId ?? null}
                          LIMIT 1
                        ),
                        9223372036854775807
                      )
                    ORDER BY live_item.ordinal DESC
                    LIMIT ${tailRows}
                  )
                  ORDER BY ordinal DESC
                  LIMIT ${tailRows}
                ), turn AS (
                  SELECT (
                    SELECT COUNT(*) FROM visible_tail WHERE ordinal >= ${boundary.latest}
                  ) > ${THREAD_HISTORY_PAGE_POLICY.maxTurnItems} AS long_turn
                ), conversation_tail AS (
                  SELECT visible_tail.ordinal FROM visible_tail
                  ORDER BY visible_tail.ordinal DESC
                  LIMIT 1 OFFSET (
                    SELECT MAX(CASE WHEN long_turn THEN ${window.rowLimit} ELSE ${tailRows} END, 1) - 1
                    FROM turn
                  )
                ), nonfolding_tail AS (
                  -- A large folded run can hide a page of short runs behind thousands of work
                  -- items. Stop at the first full page or the bound we already have.
                  SELECT ordinal FROM eligible_scan
                  WHERE ordinal >= COALESCE((SELECT ordinal FROM conversation_tail), ${boundary.ordinal})
                    AND (run_id IS NULL OR ${
                      boundedRuns
                        ? sql`run_id NOT IN (
                            SELECT run_key FROM orchestration_v2_projection_turn_item_counts AS counts
                            WHERE counts.thread_id = ${threadId} AND counts.run_key <> ''
                              AND counts.item_count > ${THREAD_HISTORY_INLINE_WORK_ITEM_LIMIT}
                              AND ${runCanFold(sql`counts.run_key`)}
                          )`
                        : sql`${shortRun(sql`eligible_scan.run_id`)}
                            OR NOT ${runCanFold(sql`eligible_scan.run_id`)}`
                    })
                  ORDER BY ordinal DESC
                  LIMIT CASE WHEN (SELECT long_turn FROM turn) THEN 0 ELSE ${canFold && boundary.run_count > 1 ? 1 : 0} END
                  OFFSET ${tailRows - 1}
                ), tail AS (
                  SELECT MAX(ordinal) AS ordinal FROM (
                    SELECT ordinal FROM conversation_tail
                    UNION ALL
                    SELECT ordinal FROM nonfolding_tail
                  )
                ), tail_runs AS (
                  ${
                    boundedRuns
                      ? sql`SELECT counts.run_key AS run_id
                          FROM orchestration_v2_projection_turn_item_counts AS counts
                          WHERE counts.thread_id = ${threadId} AND counts.run_key <> ''
                            AND ${runHasItemsSince(sql`(SELECT ordinal FROM tail)`)}`
                      : runsSince(sql`(SELECT ordinal FROM tail)`)
                  }
                )
                SELECT MIN(MIN(CASE
                  -- A late reply in a short run cannot extend a page already filled by nonfolding rows.
                  WHEN tail.ordinal = (SELECT ordinal FROM nonfolding_tail)
                    AND ${shortRun(sql`tail_runs.run_id`)} THEN tail.ordinal
                  WHEN NOT ${runCanFold(sql`tail_runs.run_id`)} THEN tail.ordinal
                  ELSE COALESCE(
                    (
                      SELECT start.ordinal FROM eligible AS start
                      WHERE start.run_id = tail_runs.run_id AND start.type = 'user_message'
                        AND start.ordinal <= tail.ordinal
                      ORDER BY start.ordinal DESC LIMIT 1
                    ),
                    (
                      SELECT MIN(first.ordinal) FROM orchestration_v2_projection_turn_items AS first
                      WHERE first.inline_work_output >= 0 AND first.thread_id = ${threadId} AND first.run_id = tail_runs.run_id
                    ),
                    tail.ordinal
                  )
                END, tail.ordinal)) AS ordinal, (SELECT long_turn FROM turn) AS long_turn
                FROM tail LEFT JOIN tail_runs
              `;
      // Without folds or a live run, visible_tail is a subset of window_items. The final
      // query already counts the latest turn and limits rows in descending order.
      const tail =
        boundary.item_count > THREAD_HISTORY_PAGE_POLICY.maxTurnItems &&
        (canFold || boundary.live_run_id !== null) &&
        Number.isSafeInteger(window.rowLimit) &&
        window.rowLimit >= 0
          ? (yield* tailWorkStart)[0]
          : undefined;
      const longTurn = tail?.long_turn === 1;
      const workStart = Math.max(boundary.ordinal, tail?.ordinal ?? 0);
      const turnOmittedItemIds: string[] = [];
      const turnDeferredWorkByAnchorId = new Map<
        string,
        NonNullable<OrchestrationV2TurnItem["deferredWork"]>
      >();
      const planTurns = deferTurnEnabled && canFold && !longTurn && window.rowLimit !== 0;
      let needsWorkFold = canFold;
      if (planTurns) {
        const candidateRuns = yield* sql<{ readonly run_id: string; readonly completed: number }>`
          ${eligible}, candidate_runs AS (
            SELECT counts.run_key AS run_id
            FROM orchestration_v2_projection_turn_item_counts AS counts
            WHERE counts.thread_id = ${threadId} AND counts.run_key <> ''
              AND counts.item_count > ${THREAD_HISTORY_INLINE_WORK_ITEM_LIMIT}
              AND counts.item_count <= ${THREAD_HISTORY_MAX_FOLDED_RUN_ITEMS}
              AND ${
                boundedRuns
                  ? runHasItemsSince(sql`${workStart}`)
                  : sql`counts.run_key IN (${runsSince(sql`${workStart}`)})`
              }
          )
          SELECT candidate.run_id, run.status IS 'completed' AS completed
          FROM candidate_runs AS candidate
          LEFT JOIN orchestration_v2_projection_runs AS run ON run.run_id = candidate.run_id
          WHERE (run.status = 'completed' OR EXISTS (
              SELECT 1 FROM orchestration_v2_projection_run_attempts
              WHERE run_id = candidate.run_id AND status = 'superseded'
            ))
            AND EXISTS (
              SELECT 1 FROM orchestration_v2_projection_turn_items AS anchor
                -- The type index scans other runs again for each candidate.
                INDEXED BY orchestration_v2_projection_turn_items_fold_run_idx
              WHERE anchor.inline_work_output >= 0 AND anchor.thread_id = ${threadId}
                AND anchor.run_id = candidate.run_id
                AND anchor.status = 'completed'
                AND anchor.inline_work_output = 0
                AND anchor.type IN ${sql.in(DEFERRED_WORK_ITEM_TYPES)}
            )
        `;
        // Only superseded attempts in unfinished runs still need SQL grouping.
        const completedRunIds = candidateRuns
          .filter((row) => row.completed === 1)
          .map((row) => row.run_id);
        needsWorkFold = completedRunIds.length !== candidateRuns.length;
        if (completedRunIds.length > 0) {
          const [latestStartedRunId, anchorCutoffRows, runMetaRows] = yield* Effect.all(
            [
              readLatestStartedRunId(threadId),
              window.anchorItemId === undefined
                ? Effect.succeed([] as ReadonlyArray<{ readonly ordinal: number }>)
                : sql<{ readonly ordinal: number }>`
                  SELECT ordinal FROM orchestration_v2_projection_turn_items
                  WHERE thread_id = ${threadId}
                    AND turn_item_id = ${window.anchorItemId}
                  LIMIT 1
                `,
              // Classify against full-run metadata (no anchor cutoff) so anchored snapshots
              // and fold expansions agree on which replies are retained vs deferred.
              sql<{
                readonly turn_item_id: string;
                readonly run_id: string;
                readonly parent_item_id: string | null;
                readonly type: OrchestrationV2TurnItem["type"];
                readonly status: OrchestrationV2TurnItem["status"];
                readonly ordinal: number;
                readonly persistent_output: number;
                readonly attempt_id: string | null;
                readonly attempt_status: string | null;
                readonly input_intent: NonNullable<TimelineIndexItem["inputIntent"]> | null;
                readonly assistant_text: string | null;
                readonly assistant_phase: string | null;
                readonly assistant_delivery: string | null;
                readonly assistant_streaming: number | null;
                readonly assistant_has_attachments: number;
                readonly is_workflow_subagent: number;
                readonly has_question_answer: number;
              }>`
              SELECT
                base.turn_item_id, base.run_id, base.parent_item_id, base.type, base.status,
                base.ordinal, base.persistent_output, base.attempt_id, base.attempt_status,
                base.input_intent,
                ${boundAssistantFoldTextSql(sql`base.assistant_raw_text`)} AS assistant_text,
                base.assistant_phase, base.assistant_delivery, base.assistant_streaming,
                base.assistant_has_attachments, base.is_workflow_subagent,
                base.has_question_answer
              FROM (
                SELECT item.turn_item_id, item.run_id, item.parent_item_id, item.type, item.status,
                  item.ordinal, item.inline_work_output AS persistent_output,
                  attempt.attempt_id, attempt.status AS attempt_status,
                  CASE WHEN item.type = 'user_message' THEN json_extract(item.payload_json, '$.inputIntent') END AS input_intent,
                  CASE WHEN item.type = 'assistant_message' THEN json_extract(item.payload_json, '$.text') END AS assistant_raw_text,
                  CASE WHEN item.type = 'assistant_message' THEN json_extract(item.payload_json, '$.phase') END AS assistant_phase,
                  CASE WHEN item.type = 'assistant_message' THEN json_extract(item.payload_json, '$.delivery') END AS assistant_delivery,
                  CASE WHEN item.type = 'assistant_message' THEN json_extract(item.payload_json, '$.streaming') END AS assistant_streaming,
                  ${assistantHasAttachmentsSql(sql`item`)} AS assistant_has_attachments,
                  ${isWorkflowSubagentSql(sql`item`)} AS is_workflow_subagent,
                  -- Work rows come from the fold index alone, so their tool output stays on disk.
                  -- Planning reads tool details only for the few rows it asks for below.
                  CASE WHEN item.type = 'user_input_request' AND json_type(item.payload_json, '$.questionAnswer') IS NOT NULL THEN 1 ELSE 0 END AS has_question_answer
                FROM json_each(${encodeIdList(completedRunIds)}) AS wanted
                CROSS JOIN orchestration_v2_projection_turn_items AS item
                  INDEXED BY orchestration_v2_projection_turn_items_fold_run_idx
                  ON item.run_id = wanted.value AND +item.thread_id = ${threadId}
                    AND item.inline_work_output >= 0
                LEFT JOIN orchestration_v2_projection_nodes AS node
                  -- Through the primary key, each item would read its node's row for one column.
                  INDEXED BY orchestration_v2_projection_nodes_root_idx
                  ON node.node_id = item.node_id AND node.root_node_id IS NOT NULL
                LEFT JOIN orchestration_v2_projection_run_attempts AS attempt
                  ON attempt.attempt_id = (${itemAttemptId})
                WHERE NOT (
                  item.type = 'run_interrupt_result'
                  AND attempt.status = 'superseded'
                  AND NOT EXISTS (
                    SELECT 1 FROM orchestration_v2_projection_turn_items AS request
                    WHERE request.thread_id = item.thread_id
                      AND request.run_id = item.run_id
                      AND request.type = 'run_interrupt_request'
                      AND request.status <> 'cancelled'
                  )
                )
              ) AS base
              ORDER BY base.ordinal ASC, base.turn_item_id ASC
            `,
            ],
            { concurrency: "unbounded" },
          );
          const anchorCutoffOrdinal = anchorCutoffRows[0]?.ordinal;
          const runMetaByRunId = new Map<string, Array<(typeof runMetaRows)[number]>>();
          for (const row of runMetaRows) {
            const list = runMetaByRunId.get(row.run_id);
            if (list) list.push(row);
            else runMetaByRunId.set(row.run_id, [row]);
          }
          // Tool names and workspace preparation live in the payload with the tool output. The
          // fold rules consult them for few rows (before a steer, an answer, or a short last
          // reply), so plan with them unread and read only the rows the rules ask for.
          const workDetailsById = new Map<string, TurnFoldWorkDetails>();
          const toPlanRows = (
            runId: string,
            metaRows: ReadonlyArray<(typeof runMetaRows)[number]>,
          ) =>
            metaRows.map((row, position) => {
              const phase = assistantPhase(row.assistant_phase);
              return {
                position,
                visibility: "local" as const,
                sourceThreadId: threadId,
                sourceItemId: TurnItemId.make(row.turn_item_id),
                item: {
                  id: row.turn_item_id,
                  type: row.type,
                  runId,
                  status: row.status,
                  parentItemId: row.parent_item_id,
                  ordinal: row.ordinal,
                  runStatus: "completed",
                  attemptId: row.attempt_id,
                  attemptStatus: row.attempt_status,
                  persistentOutput: row.persistent_output === 1,
                  ...(row.input_intent === null ? {} : { inputIntent: row.input_intent }),
                  ...(row.assistant_text === null ? {} : { text: row.assistant_text }),
                  ...(phase === undefined ? {} : { phase }),
                  ...(row.assistant_delivery === "async" ? { delivery: "async" as const } : {}),
                  ...(row.assistant_streaming === null
                    ? {}
                    : { streaming: row.assistant_streaming === 1 }),
                  ...(row.assistant_has_attachments === 1 ? { hasAttachments: true } : {}),
                  ...(row.is_workflow_subagent === 1 ? { isWorkflowSubagent: true } : {}),
                  ...(row.has_question_answer === 1 ? { hasQuestionAnswer: true } : {}),
                  ...turnFoldWorkDetails(row.type, row.turn_item_id, workDetailsById),
                },
              };
            });
          const plannedByRunId = new Map<
            string,
            ReadonlyArray<DeferredWorkGroup<ReturnType<typeof toPlanRows>[number]>>
          >();
          let runsToPlan = [...runMetaByRunId.keys()];
          while (runsToPlan.length > 0) {
            const unreadItemIds = new Set<string>();
            const replan = new Set<string>();
            for (const runId of runsToPlan) {
              plannedByRunId.set(
                runId,
                planDeferredWorkGroups(toPlanRows(runId, runMetaByRunId.get(runId)!), {
                  mode: "turn",
                  latestStartedRunId,
                  onUnreadWorkRow: (row) => {
                    unreadItemIds.add(row.sourceItemId);
                    replan.add(runId);
                  },
                }),
              );
            }
            if (unreadItemIds.size > 0) {
              yield* loadTurnFoldWorkDetails(threadId, unreadItemIds, workDetailsById);
            }
            runsToPlan = [...replan];
          }
          for (const planned of plannedByRunId.values()) {
            for (const group of planned) {
              const visibleRows =
                anchorCutoffOrdinal === undefined
                  ? group.rows
                  : group.rows.filter((row) => row.item.ordinal <= anchorCutoffOrdinal);
              if (
                visibleRows.length <= THREAD_HISTORY_INLINE_WORK_ITEM_LIMIT ||
                visibleRows[0] !== group.anchor
              ) {
                continue;
              }
              const anchor = visibleRows[0]!;
              const last = visibleRows.at(-1)!;
              for (const deferredRow of visibleRows.slice(1)) {
                turnOmittedItemIds.push(deferredRow.sourceItemId);
              }
              const groupDeferredTurn = visibleRows.some(
                (row) =>
                  row.item.type === "assistant_message" ||
                  row.item.type === "subagent" ||
                  row.item.type === "checkpoint",
              );
              const groupDeferredSubagents = visibleRows
                .slice(1)
                .some((row) => row.item.type === "subagent");
              const groupHasDeferredTurnContent = visibleRows
                .slice(1)
                .some(
                  (row) => row.item.type === "assistant_message" || row.item.type === "subagent",
                );
              turnDeferredWorkByAnchorId.set(String(anchor.sourceItemId), {
                cursor: encodeThreadHistoryCursor({
                  snapshotSequence: 0,
                  sourceThreadId: threadId,
                  sourceItemId: last.sourceItemId,
                  position: last.item.ordinal,
                  inclusive: true,
                  ...(groupDeferredTurn
                    ? { deferredTurn: true, deferredSubagents: groupDeferredSubagents }
                    : {}),
                }),
                itemCount: visibleRows.length,
                lastOrdinal: last.item.ordinal,
                ...(groupHasDeferredTurnContent ? { deferredTurn: true as const } : {}),
              });
            }
          }
        }
      }
      const foldableWork = planTurns
        ? sql`(run_status IS NOT 'completed' AND attempt_status = 'superseded' AND ${foldableSize(sql`run_id`)})`
        : sql`((run_status = 'completed' OR attempt_status = 'superseded') AND ${foldableSize(sql`run_id`)})`;
      const keepItem =
        turnOmittedItemIds.length === 0
          ? sql`1`
          : sql`turn_item_id NOT IN (SELECT value FROM json_each(${encodeIdList(turnOmittedItemIds)}))`;
      const windowRows = !needsWorkFold
        ? sql`
                ${eligible}, deferred_work(run_id, first_ordinal, last_ordinal, item_count) AS (
                  SELECT NULL, NULL, NULL, NULL WHERE 0
                ), window_items AS NOT MATERIALIZED (
                  SELECT item_rowid, ordinal, turn_item_id, run_id, type
                  FROM eligible_scan
                  WHERE ${keepItem}
                )`
        : sql`
                ${eligible}, blocked_runs AS MATERIALIZED (
                  SELECT DISTINCT run_id FROM orchestration_v2_projection_turn_items
                    INDEXED BY orchestration_v2_projection_turn_items_fold_run_idx
                  WHERE inline_work_output >= 0 AND thread_id = ${threadId} AND run_id IS NOT NULL
                    -- Only a run that can fold asks whether it is blocked. A live run cannot,
                    -- and this check would read every row it ever wrote.
                    AND run_id IN (
                      SELECT run_id FROM eligible_scan
                      WHERE ordinal >= ${workStart} AND run_id IS NOT NULL
                        AND ${foldableWork}
                    )
                    AND ((type IN ('run_interrupt_request', 'run_interrupt_result') AND status <> 'cancelled')
                      OR (type = 'error' AND status = 'failed' AND parent_item_id IS NULL))
                ), work_segments AS (
                  SELECT item_rowid, ordinal, turn_item_id, run_id, type, attempt_id,
                    MAX(CASE WHEN type = 'user_message' THEN ordinal ELSE 0 END)
                      OVER (PARTITION BY run_id ORDER BY ordinal) AS segment,
                    CASE WHEN status = 'completed' AND ${foldableWork}
                      AND type IN ${sql.in(DEFERRED_WORK_ITEM_TYPES)}
                      AND inline_work_output = 0
                      AND run_id NOT IN (SELECT run_id FROM blocked_runs)
                      THEN 1 ELSE 0 END AS can_defer
                  FROM eligible_scan AS item
                  WHERE ordinal >= ${workStart} AND ${keepItem}
                ), deferred_work AS (
                  SELECT run_id, segment, attempt_id, MIN(ordinal) AS first_ordinal,
                    MAX(ordinal) AS last_ordinal, COUNT(*) AS item_count
                  FROM work_segments WHERE can_defer = 1
                  GROUP BY run_id, segment, attempt_id HAVING COUNT(*) > ${THREAD_HISTORY_INLINE_WORK_ITEM_LIMIT}
                ), window_items AS NOT MATERIALIZED (
                  SELECT item.item_rowid, item.ordinal, item.turn_item_id, item.run_id, item.type
                  FROM work_segments item LEFT JOIN deferred_work deferred
                    ON deferred.run_id = item.run_id AND deferred.segment = item.segment
                    AND deferred.attempt_id IS item.attempt_id
                  WHERE (item.can_defer = 0 OR deferred.run_id IS NULL OR item.ordinal = deferred.first_ordinal)
                )`;
      const query = sql`
                ${windowRows}, latest_user_turn AS (
                  -- Mirrors selectOlderTimelinePage: whole turns while the
                  -- newest user turn fits the turn row budget, otherwise the
                  -- window pages from inside that turn with the row limit.
                  SELECT COUNT(*) AS row_count
                  FROM (
                    SELECT 1
                    FROM window_items
                    WHERE ordinal >= ${boundary.latest}
                    LIMIT ${THREAD_HISTORY_PAGE_POLICY.maxTurnItems + 1}
                  )
                ), selected AS (
                  -- Choose and sort rows by ID, then fetch payloads in that
                  -- order. A turn window can hold megabytes of tool output, and
                  -- carrying it through the union and sort cost about a second.
                  SELECT item_rowid, ordinal, turn_item_id, run_id, type
                  FROM window_items
                  WHERE ordinal >= ${workStart}
                  ORDER BY ordinal DESC, turn_item_id DESC
                  -- Every LIMIT here and in latest_user_turn must stay <= tailRows, or rows below workStart go missing.
                  LIMIT CASE
                    WHEN ${window.rowLimit} = 0 THEN 0
                    WHEN ${longTurn ? 1 : 0} = 1 THEN ${window.rowLimit}
                    WHEN (SELECT row_count FROM latest_user_turn)
                      BETWEEN 1 AND ${THREAD_HISTORY_PAGE_POLICY.maxTurnItems}
                      THEN ${THREAD_HISTORY_TURN_SNAPSHOT_ROW_LIMIT}
                    ELSE ${window.rowLimit}
                  END
                ), retained AS MATERIALIZED (
                  SELECT item_rowid, ordinal, turn_item_id FROM selected
                  UNION
                  SELECT request.rowid AS item_rowid, request.ordinal, request.turn_item_id
                  FROM orchestration_v2_projection_turn_items AS request
                  WHERE request.inline_work_output >= 0 AND request.run_id IN (
                      SELECT run_id FROM selected
                      WHERE type = 'run_interrupt_result' AND run_id IS NOT NULL
                    )
                    AND request.type = 'run_interrupt_request' AND request.status <> 'cancelled'
                  UNION
                  SELECT latest.item_rowid, latest.ordinal, latest.turn_item_id
                  FROM (
                    SELECT rowid AS item_rowid, ordinal, turn_item_id
                    FROM orchestration_v2_projection_turn_items
                    WHERE thread_id = ${threadId} AND inline_work_output >= 0
                      AND ${window.anchorItemId ?? null} IS NULL
                      AND ${window.requiredRunId ?? null} IS NULL
                    ORDER BY ordinal DESC, turn_item_id DESC
                    LIMIT 1
                  ) AS latest
                  ORDER BY ordinal ASC, turn_item_id ASC
                )
              `;
      return { query, turnDeferredWorkByAnchorId };
    });

    const turnItemPredicates = (
      threadId: ThreadId,
      filter: ProjectionRecordFilter | undefined,
      typeColumn = "type",
    ) =>
      sql`
        ${
          filter?.archiveWorkOnly
            ? sql`AND (type <> 'command_execution' OR run_id IN (
                SELECT run_id FROM orchestration_v2_projection_runs
                WHERE thread_id = ${threadId} AND status = 'preparing'
              ))`
            : sql``
        }
        ${filter?.turnItemId === undefined ? sql`` : sql`AND turn_item_id = ${filter.turnItemId}`}
        ${filter?.turnItemRequestIds === undefined ? sql`` : sql`AND json_extract(payload_json, '$.requestId') IN (SELECT value FROM json_each(${encodeIdList(filter.turnItemRequestIds)}))`}
        ${filter?.turnItemTypes === undefined ? sql`` : sql`AND ${sql.literal(typeColumn)} IN (SELECT value FROM json_each(${encodeIdList(filter.turnItemTypes)}))`}
        ${filter?.turnItemStatuses === undefined ? sql`` : sql`AND status IN (SELECT value FROM json_each(${encodeIdList(filter.turnItemStatuses)}))`}
        ${filter?.turnItemRunId === undefined ? sql`` : sql`AND run_id = ${filter.turnItemRunId}`}
        ${filter?.turnItemNodeIds === undefined ? sql`` : sql`AND node_id IN (SELECT value FROM json_each(${encodeIdList(filter.turnItemNodeIds)}))`}
        ${filter?.turnItemRunIds === undefined ? sql`` : turnItemRunIdsMatch(threadId, filter.turnItemRunIds)}
      `;

    // Both covering indexes require inline_work_output >= 0 (migration 139). Seek by
    // thread for runless items, since the run index groups all imported threads together.
    // For a few runs, the unary + keeps SQLite on the run index. It rates the type index as good,
    // and that one visits every item of the type in the thread.
    const turnItemWhere = (threadId: ThreadId, filter: ProjectionRecordFilter | undefined) => {
      const runIds = filter?.turnItemRunIds;
      const fewRuns =
        runIds !== undefined && runIds.length <= MAX_RUN_INDEX_RUNS && !runIds.includes(null);
      if (
        fewRuns &&
        filter?.turnItemTypes?.length === 1 &&
        filter.turnItemTypes[0] === "run_interrupt_request"
      ) {
        // The literal matches the partial index, so checking Stop skips even a single run's tools.
        const { turnItemTypes: _, ...rest } = filter;
        return sql`
          INDEXED BY orchestration_v2_projection_turn_items_stop_request_idx
          WHERE thread_id = ${threadId} AND type = 'run_interrupt_request'
            ${turnItemPredicates(threadId, rest)}
        `;
      }
      // Type and status filters already have a narrower covering index.
      const byRun = filter?.turnItemRunId !== undefined || fewRuns;
      const byOrdinal =
        !filter?.turnItemTypes && !filter?.turnItemStatuses && !filter?.turnItemNodeIds;
      return sql`
        ${byRun ? sql`INDEXED BY orchestration_v2_projection_turn_items_fold_run_idx` : sql``}
        WHERE ${threadColumn(filter?.turnItemNodeIds)} = ${threadId}
          ${byRun || byOrdinal ? sql`AND inline_work_output >= 0` : sql``}
          ${turnItemPredicates(threadId, filter, fewRuns ? "+type" : "type")}
      `;
    };

    // SQLite seeks no OR of `run_id IN (...)` and `run_id IS NULL` on the run index and walks the
    // whole thread instead, so a mixed list seeks each part on its own.
    const turnItemRunIdsMatch = (threadId: ThreadId, runIds: ReadonlyArray<RunId | null>) => {
      const ids = runIds.filter((id): id is RunId => id !== null);
      const inRuns = sql`run_id IN (SELECT value FROM json_each(${encodeIdList(ids)}))`;
      if (!runIds.includes(null)) return sql`AND ${inRuns}`;
      if (ids.length === 0) return sql`AND +run_id IS NULL`;
      return sql`AND rowid IN (
        SELECT rowid FROM orchestration_v2_projection_turn_items
        INDEXED BY orchestration_v2_projection_turn_items_fold_run_idx WHERE thread_id = ${threadId} AND inline_work_output >= 0 AND ${inRuns}
        UNION ALL
        SELECT rowid FROM orchestration_v2_projection_turn_items
        INDEXED BY orchestration_v2_projection_turn_items_window_ordinal_idx WHERE thread_id = ${threadId} AND inline_work_output >= 0 AND run_id IS NULL
      )`;
    };

    /** For a query pinned to a covering index; `turnItemRunIdsMatch` would add a second one. */
    const runIdsMatchOnIndex = (runIds: ReadonlyArray<RunId | null>) => {
      const ids = runIds.filter((id) => id !== null);
      const inRuns = sql`run_id IN (SELECT value FROM json_each(${encodeIdList(ids)}))`;
      return ids.length < runIds.length ? sql`(run_id IS NULL OR ${inRuns})` : inRuns;
    };

    /** The unary + keeps SQLite on the ordinal index, which stops at the first match. */
    const forkSourceRunId = (threadId: ThreadId, point: OrchestrationV2ThreadForkSourcePoint) => {
      switch (point.type) {
        case "run":
          return sql`SELECT run_id FROM orchestration_v2_projection_runs
            WHERE run_id = ${point.runId} AND +thread_id = ${threadId}`;
        case "checkpoint":
          return sql`SELECT run_id FROM orchestration_v2_projection_checkpoints
            WHERE checkpoint_id = ${point.checkpointId} AND +thread_id = ${threadId}`;
        case "latest_stable":
          return sql`SELECT run_id FROM orchestration_v2_projection_runs
            WHERE thread_id = ${threadId} AND +status = 'completed'
              AND json_extract(payload_json, '$.checkpointId') IS NOT NULL
            ORDER BY ordinal DESC LIMIT 1`;
      }
    };

    // An id filter reads by primary key. `+` keeps SQLite off the thread index, which walks
    // every row of the thread to find the few ids.
    const threadColumn = (ids: ReadonlyArray<unknown> | undefined, column = "thread_id") =>
      sql.literal(ids === undefined ? column : `+${column}`);

    const runIdsMatch = (
      threadId: ThreadId,
      ids: ReadonlyArray<RunId>,
      includeContinuations?: true,
    ) => {
      const knownIds = sql`SELECT value FROM json_each(${encodeIdList(ids)})`;
      if (includeContinuations !== true) return sql`AND run_id IN (${knownIds})`;
      // Full run reads are in ordinal order, so the first continuation wins if a run has two.
      // The unary + removes the CTE column's TEXT affinity so SQLite seeks both index keys.
      return sql`AND run_id IN (
        WITH RECURSIVE run_chain(run_id) AS (
          SELECT run_id FROM orchestration_v2_projection_runs
          WHERE +thread_id = ${threadId} AND run_id IN (${knownIds})
          UNION
          SELECT (
            SELECT continuation.run_id
            FROM orchestration_v2_projection_runs AS continuation
              INDEXED BY orchestration_v2_projection_runs_restart_continuation_idx
            WHERE continuation.thread_id = ${threadId} AND json_valid(continuation.payload_json)
              AND json_extract(continuation.payload_json, '$.restartContinuationOfRunId') = +run_chain.run_id
            ORDER BY continuation.ordinal ASC LIMIT 1
          ) FROM run_chain WHERE run_chain.run_id IS NOT NULL
        )
        SELECT run_id FROM run_chain WHERE run_id IS NOT NULL
      )`;
    };

    /**
     * The runs whose records a dispatch or queued start reads. Index seeks only, so it stays
     * bounded on long threads whether or not they were ever compacted.
     */
    const recentCommandRunIds = Effect.fn("ProjectionStore.recentCommandRunIds")(function* (
      threadId: ThreadId,
      keep: NonNullable<ProjectionRecordFilter["recentCommandRuns"]>,
      forStop = false,
    ) {
      const recent = yield* sql<{ readonly run_id: RunId }>`
        SELECT run_id
        FROM orchestration_v2_projection_runs
          INDEXED BY orchestration_v2_projection_runs_recovery_idx
        WHERE thread_id = ${threadId}
          AND status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
        UNION
        SELECT run_id
        FROM orchestration_v2_projection_runs
          INDEXED BY orchestration_v2_projection_runs_last_executed_idx
        WHERE thread_id = ${threadId}
          AND (completed_at IS NULL) = 1
          AND status <> 'queued'
          AND NOT (status = 'cancelled' AND json_extract(payload_json, '$.startedAt') IS NULL)
        UNION
        SELECT run_id FROM (
          SELECT run_id
          FROM orchestration_v2_projection_runs
          WHERE thread_id = ${threadId} ${forStop ? sql`AND status <> 'queued'` : sql``}
          ORDER BY ordinal DESC
          LIMIT 1
        )
        UNION
        SELECT run_id FROM (
          SELECT run_id
          FROM orchestration_v2_projection_runs
          WHERE thread_id = ${threadId}
            AND status <> 'queued'
            AND NOT (status = 'cancelled' AND json_extract(payload_json, '$.startedAt') IS NULL)
          ORDER BY completed_at IS NULL DESC, completed_at DESC, ordinal DESC, run_id DESC
          LIMIT 1
        )
        ${
          keep.keepMessageId === undefined
            ? sql``
            : sql`
        UNION
        SELECT message.run_id
        FROM orchestration_v2_projection_messages AS message
        WHERE message.message_id = ${keep.keepMessageId}
          AND message.thread_id = ${threadId} AND message.run_id IS NOT NULL`
        }
        ${
          forStop
            ? sql`
        UNION
        SELECT run_id
        FROM orchestration_v2_projection_runs
        WHERE thread_id = ${threadId}
          AND CASE WHEN json_valid(payload_json)
            THEN json_type(payload_json, '$.delegatedCompletion.delivery') = 'object'
            ELSE 0 END
        UNION
        SELECT substr(effect_id, length('effect:restart-continuation:') + 1)
        FROM orchestration_v2_effect_outbox
        WHERE thread_id = ${threadId}
          AND status IN ('pending', 'running')
          AND effect_type = 'provider-runtime.continue'
          AND effect_id GLOB 'effect:restart-continuation:*'`
            : sql``
        }
      `;
      return [...new Set([...recent.map((row) => row.run_id), ...keep.keepRunIds])];
    });

    // The fold index holds each row's type. Reject tool output before fetching its payload page.
    // The inline flag is always nonnegative; its predicate makes migration 139's index eligible.
    const readCommandPrompts = (threadId: ThreadId, runIds: ReadonlyArray<string>) =>
      sql<PayloadRow>`
        SELECT payload_json
        FROM orchestration_v2_projection_turn_items
          INDEXED BY orchestration_v2_projection_turn_items_fold_run_idx
        WHERE thread_id = ${threadId} AND type = 'user_message' AND inline_work_output >= 0
          AND run_id IN (SELECT value FROM json_each(${encodeIdList(runIds)}))
      `.pipe(Effect.flatMap(decodeRows(decodeTurnItemPayload, threadId)));

    // Must match migration 168. Even a completed run can carry work owed to the next prompt.
    const turnStartExceptions = sql`(status <> 'completed' OR (json_valid(payload_json) AND (
      json_extract(payload_json, '$.freshContext') = 1
      OR json_extract(payload_json, '$.restartCancelledBackgroundWork') IS NOT NULL
      OR json_extract(payload_json, '$.delegatedCompletion.disposition') = 'stopped'
      OR json_extract(payload_json, '$.delegatedCompletion.reopenedAfterStop') = 1
    )))`;

    // Completion, ordinal and wall-clock start order can all differ for held queues.
    const dispatchRunIds = Effect.fn("ProjectionStore.dispatchRunIds")(function* (
      threadId: ThreadId,
      recent: ReadonlyArray<RunId>,
    ) {
      const rows = yield* sql<{ run_id: RunId }>`
        SELECT run_id FROM orchestration_v2_projection_runs
          INDEXED BY orchestration_v2_projection_runs_turn_start_idx
        WHERE thread_id = ${threadId} AND ${turnStartExceptions}
        UNION
        SELECT run_id FROM orchestration_v2_projection_runs WHERE thread_id = ${threadId} AND ordinal = 1
        UNION
        SELECT run_id FROM (
          SELECT run_id FROM orchestration_v2_projection_runs
            INDEXED BY orchestration_v2_projection_runs_thread_ordinal_idx
          WHERE thread_id = ${threadId} AND status = 'completed'
          ORDER BY ordinal DESC LIMIT 1
        )
        UNION
        SELECT run_id FROM (
          SELECT run_id FROM orchestration_v2_projection_runs
            INDEXED BY orchestration_v2_projection_runs_started_idx
          WHERE thread_id = ${threadId} AND status = 'completed' AND json_valid(payload_json)
          ORDER BY json_extract(payload_json, '$.startedAt') DESC, ordinal DESC LIMIT 1
        )
        UNION
        SELECT run_id FROM (
          SELECT run_id FROM orchestration_v2_projection_runs
            INDEXED BY orchestration_v2_projection_runs_model_anchor_idx
          WHERE thread_id = ${threadId} AND status = 'completed' AND model_anchor = 1
          ORDER BY completed_at IS NULL DESC, completed_at DESC, ordinal DESC LIMIT 1
        )
        UNION
        SELECT json_extract(payload_json, '$.delegatedCompletion.parentRunId')
        FROM orchestration_v2_projection_messages INDEXED BY orchestration_v2_projection_messages_run_idx
        WHERE thread_id = ${threadId} AND run_id IN (SELECT value FROM json_each(${encodeIdList(recent)}))
          AND role = 'user' AND json_extract(payload_json, '$.delegatedCompletion.parentRunId') IS NOT NULL
      `;
      return [...recent, ...rows.map((row) => row.run_id)];
    });

    const completedCommandRunFloor = Effect.fn("ProjectionStore.completedCommandRunFloor")(
      function* (threadId: ThreadId) {
        const [floor] = yield* sql<{
          readonly run_id: RunId;
          readonly user_message_id: MessageId;
          readonly keep_from_ordinal: number;
          readonly completed_at: string;
          readonly started_at: string;
        }>`
          WITH latest AS (
            SELECT run_id, ordinal, completed_at, provider_instance_id,
              json_extract(payload_json, '$.userMessageId') AS user_message_id,
              json_extract(payload_json, '$.startedAt') AS started_at
            FROM orchestration_v2_projection_runs
              INDEXED BY orchestration_v2_projection_runs_thread_ordinal_idx
            WHERE thread_id = ${threadId} AND status = 'completed'
            ORDER BY ordinal DESC
            LIMIT 1
          )
          -- A queued run needs every later run to detect whether it was overtaken.
          SELECT run_id, user_message_id, completed_at, started_at,
            MIN(ordinal, COALESCE((
              SELECT MIN(ordinal) FROM orchestration_v2_projection_runs
                INDEXED BY orchestration_v2_projection_runs_thread_status_idx
              WHERE thread_id = ${threadId} AND status = 'queued'
            ), ordinal)) AS keep_from_ordinal
          FROM latest
          WHERE completed_at IS NOT NULL AND started_at IS NOT NULL
            AND provider_instance_id = (
              SELECT json_extract(payload_json, '$.modelSelection.instanceId')
              FROM orchestration_v2_projection_threads
              WHERE thread_id = ${threadId}
            )
            -- A send can resolve to a steer or restart when there is an active run.
            AND NOT EXISTS (
              SELECT 1 FROM orchestration_v2_projection_runs
              WHERE thread_id = ${threadId} AND status IN ('preparing', 'starting', 'running', 'waiting')
            )
            -- Every run used this instance when the first and last in index order did; NULL sorts first.
            AND provider_instance_id = (
              SELECT run.provider_instance_id FROM orchestration_v2_projection_runs AS run
                INDEXED BY orchestration_v2_projection_runs_thread_instance_idx
              WHERE run.thread_id = ${threadId}
              ORDER BY run.provider_instance_id LIMIT 1
            )
            AND provider_instance_id = (
              SELECT run.provider_instance_id FROM orchestration_v2_projection_runs AS run
                INDEXED BY orchestration_v2_projection_runs_thread_instance_idx
              WHERE run.thread_id = ${threadId}
              ORDER BY run.provider_instance_id DESC LIMIT 1
            )
            AND NOT EXISTS (
              SELECT 1 FROM orchestration_v2_projection_provider_threads AS provider_thread
              WHERE provider_thread.thread_id = ${threadId}
                AND provider_thread.owner_node_id IS NULL
                AND provider_thread.provider_instance_id IS NOT latest.provider_instance_id
            )
            AND NOT EXISTS (
              SELECT 1 FROM orchestration_v2_projection_runs AS queued
              LEFT JOIN orchestration_v2_projection_messages AS message
                ON message.message_id = json_extract(queued.payload_json, '$.userMessageId')
              WHERE queued.thread_id = ${threadId} AND queued.status = 'queued'
                AND (
                  json_extract(queued.payload_json, '$.modelSelection.instanceId') IS NOT latest.provider_instance_id OR
                  json_extract(message.payload_json, '$.delegatedCompletion') IS NOT NULL OR
                  json_extract(message.payload_json, '$.notification') IS NOT NULL
                )
            )
        `;
        if (floor === undefined) return undefined;
        const prompts = yield* readCommandPrompts(threadId, [floor.run_id]);
        return prompts.some(
          (item) =>
            item.type === "user_message" &&
            item.messageId === floor.user_message_id &&
            isShownUserMessageItem(item),
        )
          ? floor
          : undefined;
      },
    );

    // One index seek per reason to keep a run: as a single OR these read every run of the thread.
    const runIdsFromFloor = (
      threadId: ThreadId,
      floor: {
        readonly keep_from_ordinal: number;
        readonly completed_at: string;
        readonly started_at: string;
      },
    ) => sql`
      SELECT run_id FROM orchestration_v2_projection_runs
        INDEXED BY orchestration_v2_projection_runs_turn_start_idx
      WHERE thread_id = ${threadId} AND ${turnStartExceptions}
        AND (status <> 'completed' OR json_extract(payload_json, '$.freshContext') IS 1)
      UNION
      SELECT run_id FROM orchestration_v2_projection_runs
        INDEXED BY orchestration_v2_projection_runs_thread_ordinal_idx
      WHERE thread_id = ${threadId} AND ordinal = 1
      UNION
      SELECT run_id FROM orchestration_v2_projection_runs
        INDEXED BY orchestration_v2_projection_runs_thread_ordinal_idx
      WHERE thread_id = ${threadId} AND ordinal >= ${floor.keep_from_ordinal}
      UNION
      SELECT run_id FROM orchestration_v2_projection_runs
        INDEXED BY orchestration_v2_projection_runs_last_executed_idx
      WHERE thread_id = ${threadId} AND (completed_at IS NULL) = 1
        AND status <> 'queued'
        AND NOT (status = 'cancelled' AND json_extract(payload_json, '$.startedAt') IS NULL)
      UNION
      SELECT run_id FROM orchestration_v2_projection_runs
        INDEXED BY orchestration_v2_projection_runs_last_executed_idx
      WHERE thread_id = ${threadId} AND (completed_at IS NULL) = 0
        AND completed_at > ${floor.completed_at}
        AND status <> 'queued'
        AND NOT (status = 'cancelled' AND json_extract(payload_json, '$.startedAt') IS NULL)
      UNION
      SELECT run_id FROM orchestration_v2_projection_runs
        INDEXED BY orchestration_v2_projection_runs_started_idx
      WHERE thread_id = ${threadId} AND status = 'completed' AND json_valid(payload_json)
        AND json_extract(payload_json, '$.startedAt') > ${floor.started_at}`;

    /**
     * What a command reads of prompts and errors: the failed errors of every run, and the prompts
     * of the recent runs, of fresh-context runs and the first run, and of the newest runs back to the one
     * `modelSwitchSince` measures from. That one can be older than the recent runs.
     */
    const commandTurnItems = Effect.fn("ProjectionStore.commandTurnItems")(function* (
      threadId: ThreadId,
      runs: ReadonlyArray<OrchestrationV2Run>,
      recentRunIds: ReadonlyArray<RunId>,
    ) {
      const errors = yield* sql<PayloadRow>`
        SELECT payload_json
        FROM orchestration_v2_projection_turn_items
          INDEXED BY orchestration_v2_projection_turn_items_failed_error_idx
        WHERE thread_id = ${threadId} AND type = 'error' AND status = 'failed'
      `.pipe(Effect.flatMap(decodeRows(decodeTurnItemPayload, threadId)));
      const read = new Set<string>(recentRunIds);
      for (const run of runs) if (run.freshContext === true || run.ordinal === 1) read.add(run.id);
      const readPromotedPrompts = (candidates: ReadonlyArray<OrchestrationV2Run>) => {
        const messageIds = candidates.flatMap((run) =>
          run.status === "cancelled" && run.startedAt === null ? [run.userMessageId] : [],
        );
        return messageIds.length === 0
          ? Effect.succeed([])
          : sql<PayloadRow>`
              SELECT payload_json
              FROM orchestration_v2_projection_turn_items
                INDEXED BY orchestration_v2_projection_turn_items_message_ordinal_idx
              WHERE thread_id = ${threadId}
                AND type IN ('user_message', 'assistant_message')
                AND json_valid(payload_json)
                AND json_extract(payload_json, '$.messageId') IN (SELECT value FROM json_each(${encodeIdList(messageIds)}))
                AND type = 'user_message'
            `.pipe(Effect.flatMap(decodeRows(decodeTurnItemPayload, threadId)));
      };
      const prompts = yield* readCommandPrompts(threadId, [...read]);
      const seenPromptIds = new Set<string>(prompts.map((item) => item.id));
      const appendPrompts = (items: ReadonlyArray<OrchestrationV2TurnItem>) => {
        for (const item of items) {
          if (seenPromptIds.has(item.id)) continue;
          seenPromptIds.add(item.id);
          prompts.push(item);
        }
      };
      appendPrompts(yield* readPromotedPrompts(runs.filter((run) => read.has(run.id))));
      const shownMessageIds = new Set<string>();
      const showPrompts = (items: ReadonlyArray<OrchestrationV2TurnItem>) => {
        for (const item of items) {
          if (item.type === "user_message" && isShownUserMessageItem(item)) {
            shownMessageIds.add(item.messageId);
          }
        }
      };
      showPrompts(prompts);
      const newestFirst = runs
        .filter(isModelSwitchCandidate)
        .toSorted((left, right) => (runRanAfter(left, right) ? -1 : 1));
      // The batches double, so a thread with no such run takes few queries.
      for (let start = 0, size = 1; start < newestFirst.length; start += size, size *= 2) {
        const batch = newestFirst.slice(start, start + size);
        const unread = batch.filter((run) => !read.has(run.id));
        if (unread.length > 0) {
          for (const run of unread) read.add(run.id);
          const more = [
            ...(yield* readCommandPrompts(
              threadId,
              unread.map((run) => run.id),
            )),
            ...(yield* readPromotedPrompts(unread)),
          ];
          showPrompts(more);
          appendPrompts(more);
        }
        if (batch.some((run) => anchorsModelSwitch(run, shownMessageIds))) break;
      }
      return [...errors, ...prompts].toSorted(
        (left, right) =>
          left.ordinal - right.ordinal || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0),
      );
    });

    const readCanonicalProjection = Effect.fn("ProjectionStore.readCanonicalProjection")(
      function* (
        threadId: ThreadId,
        window?: ProjectionWindow,
        fields?: ReadonlyArray<ProjectionRecordField>,
        filter?: ProjectionRecordFilter,
        ancestorRunIds?: ReadonlyArray<RunId>,
      ) {
        const threadRows = yield* sql<
          ThreadPayloadRow & { readonly fork_source_run_id?: RunId | null }
        >`
          SELECT payload_json, updated_at${
            filter?.forkSource === undefined
              ? sql``
              : sql`, (${forkSourceRunId(threadId, filter.forkSource.point)}) AS fork_source_run_id`
          }
          FROM orchestration_v2_projection_threads
          WHERE thread_id = ${threadId}
          LIMIT 1
        `;
        const threadRow = threadRows[0];
        if (!threadRow) {
          return yield* new ProjectionStoreThreadNotFoundError({ threadId });
        }
        const recentRuns =
          window === undefined && filter?.recentCommandRuns !== undefined
            ? yield* recentCommandRunIds(threadId, filter.recentCommandRuns)
            : null;
        const recentRunIds = recentRuns === null ? null : encodeIdList(recentRuns);
        const delivery = filter?.mailboxDelivery;
        const deliveryRun = sql`SELECT run_id FROM orchestration_v2_projection_messages
          WHERE message_id = ${delivery?.messageId ?? null} AND +thread_id = ${threadId}`;
        const selectedRunIds =
          recentRuns !== null && filter?.recentCommandRuns?.omitOlderCompletedRuns === "dispatch"
            ? yield* dispatchRunIds(threadId, recentRuns)
            : delivery !== undefined
              ? [
                  delivery.parentRunId,
                  ...(yield* sql<{ run_id: RunId }>`${deliveryRun} AND run_id IS NOT NULL`).map(
                    (row) => row.run_id,
                  ),
                ]
              : window === undefined && filter?.stopRunIds !== undefined
                ? yield* recentCommandRunIds(threadId, { keepRunIds: filter.stopRunIds }, true)
                : filter?.runIds;
        const readsWholeHistory =
          (fields === undefined || fields.includes("runs")) &&
          PROMPT_NARROWING_BLOCKING_FILTERS.every((key) => filter?.[key] === undefined);
        const promptRuns = readsWholeHistory ? recentRuns : null;
        const completedRunFloor =
          promptRuns !== null && filter?.recentCommandRuns?.omitOlderCompletedRuns === true
            ? yield* completedCommandRunFloor(threadId)
            : undefined;
        const latestExecutedRunId = sql`SELECT run_id FROM (
            SELECT run_id FROM orchestration_v2_projection_runs executed
            WHERE thread_id = ${threadId}
              AND status <> 'queued'
              AND NOT (
                status = 'cancelled'
                AND json_extract(payload_json, '$.startedAt') IS NULL
              )
              ${
                filter?.latestExecutedRunSkipsIdleCompactions === true
                  ? sql`AND NOT ${isSilentShellRun("executed")}`
                  : sql``
              }
            -- latestExecutedRun: the run that ended last (runRanAfter).
            ORDER BY completed_at IS NULL DESC, completed_at DESC, ordinal DESC,
              run_id DESC
            LIMIT 1
          )`;
        const forkSource = filter?.forkSource;
        const sourceRunId = threadRow.fork_source_run_id ?? null;
        const sourceRun = (column: string) =>
          sql`(SELECT ${sql.literal(column)} FROM orchestration_v2_projection_runs
            WHERE run_id = ${sourceRunId})`;
        const sourceAttemptId = sourceRun("json_extract(payload_json, '$.activeAttemptId')");
        // A steered run's attempt can point at a provider turn that another attempt started.
        const sourceTurn = (column: string) =>
          sql`(SELECT ${sql.literal(column)} FROM orchestration_v2_projection_provider_turns
            WHERE provider_turn_id = COALESCE(
              (SELECT provider_turn_id FROM orchestration_v2_projection_provider_turns
                WHERE run_attempt_id = ${sourceAttemptId} ORDER BY ordinal DESC LIMIT 1),
              (SELECT provider_turn_id FROM orchestration_v2_projection_run_attempts
                WHERE attempt_id = ${sourceAttemptId})))`;
        const turnNotRolledBack = sql`NOT EXISTS (
            SELECT 1 FROM orchestration_v2_projection_run_attempts AS attempt
            CROSS JOIN orchestration_v2_projection_runs AS run ON run.run_id = attempt.run_id
            WHERE attempt.attempt_id = turn.run_attempt_id AND run.status = 'rolled_back')`;
        const inRecentRuns = (column: string) =>
          recentRunIds === null
            ? sql``
            : sql`AND ${sql.literal(column)} IN (SELECT value FROM json_each(${recentRunIds}))`;
        // Without the hint SQLite reads every row of the thread to find the recent runs' rows.
        const recentRunIndex = (index: string) =>
          recentRunIds === null
            ? sql``
            : sql`INDEXED BY ${sql.literal(`orchestration_v2_projection_${index}`)}`;

        type WindowPayloadRow = PayloadRow & {
          readonly work_last_id?: string | null;
          readonly work_last_ordinal?: number | null;
          readonly work_item_count?: number | null;
        };
        // A newer completion must keep an older active list from resurfacing after paging.
        const [windowPlan, [latestTodoList]] =
          window === undefined
            ? [undefined, []]
            : yield* Effect.all(
                [
                  (fields !== undefined && !fields.includes("turnItems")) || promptRuns !== null
                    ? Effect.undefined
                    : retainedWindowRows(threadId, window),
                  fields !== undefined &&
                  !fields.some(
                    (field) => field === "plans" || field === "runs" || field === "providerThreads",
                  )
                    ? Effect.succeed([])
                    : sql<{
                        readonly plan_id: string;
                        readonly run_id: string;
                        readonly provider_thread_id: string | null;
                        readonly last_plan_id: string;
                      }>`
                        WITH latest_owner AS MATERIALIZED (
                          SELECT plan.plan_id, owner.run_id, owner.provider_thread_id
                          FROM orchestration_v2_projection_plans AS plan
                          INNER JOIN orchestration_v2_projection_runs AS owner
                            ON owner.thread_id = plan.thread_id AND owner.run_id = plan.run_id
                          WHERE plan.thread_id = ${threadId}
                            AND plan.kind = 'todo_list' AND plan.status <> 'superseded'
                          ORDER BY owner.ordinal DESC, plan.plan_id DESC
                          LIMIT 1
                        )
                        SELECT COALESCE(CASE WHEN EXISTS (
                          SELECT 1 FROM orchestration_v2_projection_plans
                          WHERE thread_id = ${threadId} AND run_id = owner.run_id
                            AND kind = 'todo_list' AND status <> 'superseded'
                            AND plan_id <> owner.plan_id
                        ) THEN (
                          -- Plan UUIDs cannot order replacements within a run.
                          SELECT plan.plan_id
                          FROM orchestration_v2_projection_turn_items AS item
                          CROSS JOIN orchestration_v2_projection_plans AS plan
                            ON plan.plan_id = json_extract(item.payload_json, '$.planId')
                          WHERE item.run_id = owner.run_id AND item.thread_id = ${threadId}
                            AND item.type = 'todo_list'
                            AND plan.run_id = owner.run_id AND plan.thread_id = ${threadId}
                            AND plan.kind = 'todo_list' AND plan.status <> 'superseded'
                          ORDER BY item.ordinal DESC
                          LIMIT 1
                        ) END, owner.plan_id) AS plan_id, owner.run_id, owner.provider_thread_id,
                        (
                          SELECT MAX(plan_id) FROM orchestration_v2_projection_plans
                          WHERE thread_id = ${threadId} AND run_id = owner.run_id
                        ) AS last_plan_id
                        FROM latest_owner AS owner
                      `,
                ],
                { concurrency: "unbounded" },
              );
        const skipTurnItems =
          (fields !== undefined && !fields.includes("turnItems")) ||
          // A command read loads its items once its runs are known.
          promptRuns !== null ||
          (window === undefined &&
            matchesNothing(
              filter?.turnItemRequestIds,
              filter?.turnItemTypes,
              filter?.turnItemStatuses,
              filter?.turnItemRunIds,
              filter?.turnItemNodeIds,
            ));
        const unboundedTurnItemsEffect =
          window !== undefined || skipTurnItems
            ? Effect.succeed([] as ReadonlyArray<WindowPayloadRow>)
            : filter?.firstUserMessageItemForMessageId !== undefined
              ? sql<PayloadRow>`
                SELECT payload_json
                FROM orchestration_v2_projection_turn_items
                  INDEXED BY orchestration_v2_projection_turn_items_message_ordinal_idx
                WHERE thread_id = ${threadId}
                  AND type IN ('user_message', 'assistant_message')
                  AND json_valid(payload_json)
                  AND json_extract(payload_json, '$.messageId') = ${filter.firstUserMessageItemForMessageId}
                  AND type = 'user_message'
                  ${turnItemPredicates(threadId, filter)}
                ORDER BY ordinal ASC, turn_item_id ASC
                LIMIT 1
              `
              : sql<PayloadRow>`
                SELECT payload_json
                FROM orchestration_v2_projection_turn_items
                ${
                  ancestorRunIds !== undefined
                    ? // Forks also inherit stored fork markers of any run. The index covers the match and the order, so skipped rows never read their payload.
                      sql`INDEXED BY orchestration_v2_projection_turn_items_window_ordinal_idx
                  WHERE thread_id = ${threadId} AND inline_work_output >= 0
                    AND (type = 'fork' OR ${runIdsMatchOnIndex([...ancestorRunIds, null])})`
                    : filter?.turnItemTypes === undefined &&
                        filter?.turnItemStatuses === undefined &&
                        filter?.turnItemRunId === undefined &&
                        filter?.turnItemRunIds === undefined
                      ? turnItemWhere(threadId, filter)
                      : // Matches on the type/status or run index and fetches only those payloads. Sorted, SQLite would walk the thread by ordinal instead.
                        sql`WHERE rowid IN (
                    SELECT rowid FROM orchestration_v2_projection_turn_items
                    ${turnItemWhere(threadId, filter)}
                  )`
                }
                ORDER BY ordinal ASC, turn_item_id ASC
              `;
        const decodeTurnItemRows = Effect.fnUntraced(function* (
          rows: ReadonlyArray<WindowPayloadRow>,
        ) {
          // Decode items once for cohort ids and projection; repeated parsing duplicates retained tool output.
          const decoded = yield* decodeRows(decodeTurnItemPayload, threadId)(rows);
          return decoded.map((item, index): OrchestrationV2TurnItem => {
            const turnDeferredWork = windowPlan?.turnDeferredWorkByAnchorId.get(String(item.id));
            if (turnDeferredWork !== undefined) {
              return { ...item, deferredWork: turnDeferredWork };
            }
            const row = rows[index]!;
            return row.work_last_id == null ||
              row.work_item_count == null ||
              row.work_last_ordinal == null
              ? item
              : {
                  ...item,
                  deferredWork: {
                    cursor: encodeThreadHistoryCursor({
                      snapshotSequence: 0,
                      sourceThreadId: threadId,
                      sourceItemId: TurnItemId.make(row.work_last_id),
                      position: row.work_last_ordinal,
                      inclusive: true,
                    }),
                    itemCount: row.work_item_count,
                    lastOrdinal: row.work_last_ordinal,
                  },
                };
          });
        });
        const windowedStoredTurnItems: ReadonlyArray<OrchestrationV2TurnItem> =
          window === undefined || skipTurnItems
            ? []
            : yield* decodeTurnItemRows(
                yield* sql<WindowPayloadRow>`
                  ${windowPlan!.query}
                  -- CROSS JOIN keeps the sorted IDs as the outer loop, so SQLite
                  -- skips sorting again once the payloads are attached. Carry the
                  -- rowid through selection to avoid a second string-key index lookup.
                  SELECT item.payload_json, tail.turn_item_id AS work_last_id,
                    deferred.last_ordinal AS work_last_ordinal, deferred.item_count AS work_item_count
                  FROM retained
                  CROSS JOIN orchestration_v2_projection_turn_items AS item
                    ON item.rowid = retained.item_rowid
                  LEFT JOIN deferred_work deferred ON deferred.run_id = item.run_id
                    AND deferred.first_ordinal = item.ordinal
                  LEFT JOIN orchestration_v2_projection_turn_items tail
                    ON tail.turn_item_id = (
                      SELECT turn_item_id FROM orchestration_v2_projection_turn_items
                      WHERE inline_work_output >= 0 AND thread_id = item.thread_id AND ordinal = deferred.last_ordinal
                      ORDER BY turn_item_id DESC LIMIT 1
                    )
                  ORDER BY retained.ordinal ASC, retained.turn_item_id ASC
                `,
              );
        const cohortJson = (field: string) => {
          if (window === undefined) return "[]";
          const ids = new Set<string>();
          for (const item of windowedStoredTurnItems) {
            const value = nullableStringField(item, field);
            if (value !== null) ids.add(value);
          }
          return JSON.stringify([...ids]);
        };
        const cohortRunIds = cohortJson("runId");
        const cohortNodeIds =
          window === undefined ||
          (fields !== undefined &&
            fields.every(
              (field) => field === "runs" || field === "attempts" || field === "turnItems",
            ))
            ? cohortJson("nodeId")
            : encodeIdList(
                (yield* sql<{ readonly node_id: string }>`
            WITH RECURSIVE retained(node_id) AS (
              SELECT value FROM json_each(${cohortJson("nodeId")})
              UNION
              SELECT node_id FROM orchestration_v2_projection_nodes AS live
                ${LIVE_NODES_INDEX}
              WHERE thread_id = ${threadId} AND status IN ('pending','starting','running','waiting')
                AND NOT ${todoListOfSettledRun(sql`live`)}
              UNION
              -- A subagent's own turns have no run, and its status is read from the last one's root.
              -- No item is sure to lead there once StepRetention dropped the steps' nodes.
              SELECT node_id FROM (
                SELECT node_id FROM orchestration_v2_projection_nodes
                  INDEXED BY orchestration_v2_projection_nodes_thread_run_idx
                WHERE thread_id = ${threadId} AND run_id IS NULL AND kind = 'root_turn'
                ORDER BY COALESCE(started_at, '') DESC, node_id DESC LIMIT 1
              )
              UNION
              -- One OR over these checks the status of every attempt the thread ever made.
              SELECT root_node_id FROM orchestration_v2_projection_run_attempts
                INDEXED BY orchestration_v2_projection_run_attempts_live_idx
              WHERE thread_id = ${threadId} AND status IN ('pending','starting','running','waiting')
              UNION
              SELECT root_node_id FROM orchestration_v2_projection_run_attempts
                INDEXED BY orchestration_v2_projection_run_attempts_thread_idx
              WHERE thread_id = ${threadId}
                AND run_id IN (SELECT value FROM json_each(${cohortRunIds}))
              ${
                window.requiredRunId === undefined
                  ? sql``
                  : sql`UNION
              SELECT root_node_id FROM orchestration_v2_projection_run_attempts
                INDEXED BY orchestration_v2_projection_run_attempts_thread_idx
              WHERE thread_id = ${threadId} AND run_id = ${window.requiredRunId}`
              }
              UNION
              SELECT json_extract(payload_json, '$.rootNodeId') FROM orchestration_v2_projection_runs
                INDEXED BY orchestration_v2_projection_runs_thread_status_idx
              WHERE thread_id = ${threadId}
                AND status IN ('queued','preparing','starting','running','waiting')
              UNION
              SELECT json_extract(payload_json, '$.rootNodeId') FROM orchestration_v2_projection_runs
              WHERE run_id IN (SELECT value FROM json_each(${cohortRunIds}))
                AND +thread_id = ${threadId}
              ${
                window.requiredRunId === undefined
                  ? sql``
                  : sql`UNION
              SELECT json_extract(payload_json, '$.rootNodeId') FROM orchestration_v2_projection_runs
              WHERE run_id = ${window.requiredRunId} AND +thread_id = ${threadId}`
              }
              UNION
              SELECT node_id FROM orchestration_v2_projection_runtime_requests
              WHERE thread_id = ${threadId} AND status IN ('pending','waiting')
              UNION
              SELECT parent_node_id FROM orchestration_v2_projection_subagents
              WHERE thread_id = ${threadId} AND status IN ('pending','starting','running','waiting')
              UNION
              SELECT node_id FROM orchestration_v2_projection_provider_turns
                INDEXED BY orchestration_v2_projection_provider_turns_live_idx
              WHERE thread_id = ${threadId} AND status IN ('starting','running','waiting')
              UNION
              SELECT parent.parent_node_id FROM orchestration_v2_projection_nodes AS parent
              INNER JOIN retained ON parent.node_id = retained.node_id
              WHERE parent.thread_id = ${threadId} AND parent.parent_node_id IS NOT NULL
            )
            -- Sort IDs before fetching bodies, so large payloads never enter
            -- SQLite's temporary sort. The node read restores this order by key.
            SELECT retained.node_id
            FROM retained
            LEFT JOIN orchestration_v2_projection_nodes AS node
              ON node.node_id = retained.node_id AND node.thread_id = ${threadId}
            WHERE retained.node_id IS NOT NULL
            ORDER BY COALESCE(node.started_at, ''), retained.node_id ASC
          `).map((row) => row.node_id),
              );
        const cohortProviderThreadIds = cohortJson("providerThreadId");
        const cohortProviderTurnIds = cohortJson("providerTurnId");
        const cohortMessageIds = cohortJson("messageId");
        const cohortPlanIds = cohortJson("planId");
        const cohortCheckpointIds = cohortJson("checkpointId");
        const cohortHandoffIds = cohortJson("contextHandoffId");
        const activeOrShownTransfer = sql`status IN ('pending','running','waiting')
          ${
            cohortHandoffIds === "[]"
              ? sql``
              : sql`OR json_extract(payload_json, '$.contextHandoffId') IN
                  (SELECT value FROM json_each(${cohortHandoffIds}))`
          }`;

        const thread = yield* decodeThreadRow(threadRow);
        const pruneWindowMessages =
          window?.pruneOffWindowMessages === true &&
          (fields === undefined || fields.includes("messages"));
        const childQueries = Effect.all(
          [
            (fields !== undefined && !fields.includes("runs")) ||
            (window === undefined &&
              (matchesNothing(selectedRunIds) ||
                (matchesNothing(filter?.runStatuses) &&
                  filter?.includeLatestRun !== true &&
                  filter?.includeLatestExecutedRun !== true &&
                  filter?.latestRunLimit === undefined)))
              ? Effect.succeed([])
              : window === undefined
                ? sql<PayloadRow>`
            SELECT payload_json
            FROM orchestration_v2_projection_runs
            ${
              filter?.delegatedDeliveriesOnly &&
              selectedRunIds === undefined &&
              filter.runForMessageId === undefined &&
              filter.latestRunLimit === undefined &&
              filter.latestStartedRunOnly !== true &&
              forkSource === undefined &&
              filter.includeLatestExecutedRun !== true &&
              !(filter.runStatuses !== undefined && filter.includeLatestRun === true)
                ? sql`INDEXED BY orchestration_v2_projection_runs_delegated_delivery_idx`
                : sql``
            }
            WHERE ${threadColumn(
              completedRunFloor === undefined &&
                filter?.latestRunLimit === undefined &&
                filter?.latestStartedRunOnly !== true &&
                (forkSource === undefined || forkSource.withLaterWork === true) &&
                filter?.includeLatestExecutedRun !== true &&
                !(filter?.runStatuses !== undefined && filter.includeLatestRun === true)
                ? (selectedRunIds ??
                    (filter?.runForMessageId === undefined &&
                    filter?.restartContinuationsOnly !== true
                      ? undefined
                      : []))
                : [],
            )} = ${threadId}
              ${
                completedRunFloor === undefined
                  ? sql``
                  : sql`AND run_id IN (${runIdsFromFloor(threadId, completedRunFloor)}
                    UNION SELECT value FROM json_each(${recentRunIds})
                  )`
              }
              ${selectedRunIds === undefined ? sql`` : runIdsMatch(threadId, selectedRunIds, filter?.includeRestartContinuations)}
              ${
                filter?.restartContinuationsOnly === true
                  ? sql`AND run_id IN (
                      SELECT run_id
                      FROM orchestration_v2_projection_runs
                        INDEXED BY orchestration_v2_projection_runs_restart_continuation_idx
                      WHERE thread_id = ${threadId} AND json_valid(payload_json)
                        AND json_extract(payload_json, '$.restartContinuationOfRunId') IS NOT NULL
                    )`
                  : sql``
              }
              ${
                filter?.throughRunId === undefined
                  ? sql``
                  : sql`AND ordinal <= (
                      SELECT ordinal
                      FROM orchestration_v2_projection_runs
                      WHERE thread_id = ${threadId} AND run_id = ${filter.throughRunId}
                    )`
              }
              ${
                filter?.delegatedDeliveriesOnly
                  ? sql`AND CASE WHEN json_valid(payload_json)
                THEN json_type(payload_json, '$.delegatedCompletion.delivery') = 'object'
                ELSE 0 END`
                  : sql``
              }
              ${
                filter?.runForMessageId === undefined
                  ? sql``
                  : sql`AND run_id = (
                      SELECT run_id FROM orchestration_v2_projection_messages
                      WHERE +thread_id = ${threadId} AND message_id = ${filter.runForMessageId}
                      LIMIT 1
                    )`
              }
              ${
                filter?.scheduledRunMessageId === undefined
                  ? sql``
                  : sql`AND json_valid(payload_json)
                    AND json_extract(payload_json, '$.userMessageId') GLOB 'scheduled-task-message:*'
                    AND json_extract(payload_json, '$.userMessageId') = ${filter.scheduledRunMessageId}`
              }
              ${
                forkSource?.withLaterWork === true
                  ? sql`AND ordinal >= ${sourceRun("ordinal")}`
                  : forkSource !== undefined
                    ? sql`AND run_id IN (
                      SELECT ${sourceRunId}
                      ${
                        filter?.includeLatestExecutedRun === true
                          ? sql`UNION ${latestExecutedRunId}`
                          : sql``
                      }
                    )`
                    : filter?.latestStartedRunOnly === true
                      ? sql`AND run_id = (
                      SELECT run_id FROM orchestration_v2_projection_runs
                      WHERE thread_id = ${threadId}
                        AND +status <> 'queued'
                        -- cancelledBeforeStart
                        AND NOT (
                          +status = 'cancelled'
                          AND json_extract(payload_json, '$.startedAt') IS NULL
                          AND json_extract(payload_json, '$.restartContinuationOfRunId') IS NULL
                        )
                      ORDER BY ordinal DESC LIMIT 1
                    )`
                      : sql``
              }
              ${
                filter?.latestRunLimit !== undefined
                  ? sql`AND run_id IN (
                      SELECT run_id FROM (
                        SELECT run_id FROM orchestration_v2_projection_runs
                        WHERE thread_id = ${threadId}
                        ORDER BY ordinal DESC
                        LIMIT ${filter.latestRunLimit}
                      )
                      ${
                        filter.runStatuses === undefined
                          ? sql``
                          : sql`UNION
                      SELECT run_id FROM orchestration_v2_projection_runs
                      WHERE thread_id = ${threadId}
                        AND status IN (SELECT value FROM json_each(${encodeIdList(filter.runStatuses)}))`
                      }
                    )
                    ORDER BY ordinal ASC`
                  : filter?.runStatuses === undefined
                    ? sql`ORDER BY ordinal ASC`
                    : filter.includeLatestRun !== true && filter.includeLatestExecutedRun !== true
                      ? // `+ordinal` stops SQLite from walking every run in the (thread_id, ordinal)
                        // index to skip a sort; a status index reads only matching runs.
                        sql`AND status IN (SELECT value FROM json_each(${encodeIdList(filter.runStatuses)}))
                    ORDER BY +ordinal ASC`
                      : filter.includeLatestExecutedRun === true
                        ? sql`AND run_id IN (
                      SELECT run_id FROM orchestration_v2_projection_runs
                      WHERE thread_id = ${threadId}
                        AND status IN (SELECT value FROM json_each(${encodeIdList(filter.runStatuses)}))
                      UNION
                      ${latestExecutedRunId}
                    )
                    ORDER BY ordinal ASC`
                        : sql`AND run_id IN (
                      SELECT run_id FROM orchestration_v2_projection_runs
                      WHERE thread_id = ${threadId}
                        AND status IN (SELECT value FROM json_each(${encodeIdList(filter.runStatuses)}))
                      UNION
                      SELECT run_id FROM (
                        SELECT run_id FROM orchestration_v2_projection_runs
                        WHERE thread_id = ${threadId}
                          AND (status <> 'cancelled' OR json_extract(payload_json, '$.startedAt') IS NOT NULL)
                        ORDER BY ordinal DESC
                        LIMIT 1
                      )
                    )
                    ORDER BY ordinal ASC`
              }
              ${filter?.scheduledRunMessageId === undefined ? sql`` : sql`LIMIT 1`}
          `
                : sql<PayloadRow>`
            SELECT payload_json FROM orchestration_v2_projection_runs
            WHERE rowid IN (
              SELECT rowid FROM orchestration_v2_projection_runs
                INDEXED BY orchestration_v2_projection_runs_thread_status_idx
              WHERE thread_id = ${threadId}
                AND status IN ('queued','preparing','starting','running','waiting')
              UNION ALL
              SELECT rowid FROM orchestration_v2_projection_runs
              WHERE run_id IN (SELECT value FROM json_each(${cohortRunIds}))
                AND +thread_id = ${threadId}
              ${
                window.requiredRunId === undefined
                  ? sql``
                  : sql`UNION ALL
              SELECT rowid FROM orchestration_v2_projection_runs
              WHERE run_id = ${window.requiredRunId} AND +thread_id = ${threadId}`
              }
              ${
                // Keep the shell's latest run even when its items are outside the newest window.
                window.anchorItemId === undefined && window.requiredRunId === undefined
                  ? sql`UNION ALL
              SELECT rowid FROM orchestration_v2_projection_runs
              WHERE run_id = ${presentedShellRunId(sql`${threadId}`)} AND +thread_id = ${threadId}`
                  : sql``
              }
              ${
                latestTodoList?.run_id === undefined
                  ? sql``
                  : sql`UNION ALL
              SELECT rowid FROM orchestration_v2_projection_runs
              WHERE run_id = ${latestTodoList.run_id} AND +thread_id = ${threadId}`
              }
              ${
                // Queued or cancelled turns must not hide the latest actual session.
                latestTodoList?.plan_id === undefined
                  ? sql``
                  : sql`UNION ALL
              SELECT rowid FROM (
                SELECT rowid FROM orchestration_v2_projection_runs
                WHERE thread_id = ${threadId}
                  AND provider_thread_id IS NOT NULL
                  AND json_extract(payload_json, '$.startedAt') IS NOT NULL
                ORDER BY ordinal DESC
                LIMIT 1
              )`
              }
            )
            ORDER BY ordinal ASC
          `,
            (fields !== undefined && !fields.includes("attempts")) ||
            (window === undefined && matchesNothing(filter?.attemptIds))
              ? Effect.succeed([])
              : window === undefined
                ? sql<PayloadRow>`
            SELECT payload_json
            FROM orchestration_v2_projection_run_attempts
            ${
              filter?.supersededAttemptsOnly === true &&
              filter.attemptIds === undefined &&
              forkSource === undefined &&
              recentRuns === null
                ? sql`INDEXED BY orchestration_v2_projection_run_attempts_superseded_idx`
                : sql``
            }
            WHERE ${threadColumn(filter?.attemptIds ?? recentRuns ?? (forkSource && []))} = ${threadId}
              ${filter?.supersededAttemptsOnly === true ? sql`AND status = 'superseded'` : sql``}
              ${filter?.attemptIds === undefined ? sql`` : sql`AND attempt_id IN (SELECT value FROM json_each(${encodeIdList(filter.attemptIds)}))`}
              ${
                forkSource === undefined
                  ? sql``
                  : forkSource.withLaterWork === true
                    ? sql`AND run_id IN (
                      SELECT run_id FROM orchestration_v2_projection_runs
                      WHERE thread_id = ${threadId} AND ordinal >= ${sourceRun("ordinal")})`
                    : sql`AND attempt_id = ${sourceAttemptId}`
              }
              ${
                filter?.archiveWorkOnly
                  ? sql`AND run_id IN (
                      SELECT run_id FROM orchestration_v2_projection_runs
                      WHERE thread_id = ${threadId} AND status IN ('queued', 'preparing')
                    ) AND status IN ('pending', 'running')`
                  : sql``
              }
              ${filter?.stopRunIds === undefined || selectedRunIds === undefined ? sql`` : sql`AND run_id IN (SELECT value FROM json_each(${encodeIdList(selectedRunIds)}))`}
              ${inRecentRuns("run_id")}
            ORDER BY run_id ASC, attempt_ordinal ASC
          `
                : sql<PayloadRow>`
            SELECT payload_json FROM orchestration_v2_projection_run_attempts
            -- Each branch seeks; one OR reads every attempt the thread ever made.
            WHERE rowid IN (
              SELECT rowid FROM orchestration_v2_projection_run_attempts
                INDEXED BY orchestration_v2_projection_run_attempts_live_idx
              WHERE thread_id = ${threadId} AND status IN ('pending','starting','running','waiting')
              UNION ALL
              SELECT rowid FROM orchestration_v2_projection_run_attempts
                INDEXED BY orchestration_v2_projection_run_attempts_thread_idx
              WHERE thread_id = ${threadId}
                AND run_id IN (SELECT value FROM json_each(${cohortRunIds}))
            )
            ORDER BY run_id ASC, attempt_ordinal ASC
          `,
            (fields !== undefined && !fields.includes("nodes")) ||
            (window === undefined && matchesNothing(filter?.nodeIds))
              ? Effect.succeed([])
              : window === undefined
                ? sql<PayloadRow>`
            SELECT payload_json
            FROM orchestration_v2_projection_nodes AS node
              ${filter?.archiveWorkOnly ? LIVE_NODES_INDEX : sql``}
            WHERE ${
              filter?.omitSettledLeafNodes === true
                ? // Seeks the kept nodes. One filter over the thread reads every settled leaf to
                  // drop it. The first predicate must match migration 083's index expression. A
                  // node's run is always a run of its own thread, and an active run is recent.
                  sql`node.rowid IN (
                    SELECT rowid FROM orchestration_v2_projection_nodes AS candidate
                      ${recentRunIndex("nodes_thread_run_idx")}
                    WHERE thread_id = ${threadId}
                      ${filter.nodeRunId === undefined ? sql`` : sql`AND run_id = ${filter.nodeRunId}`}
                      AND (kind IN ('tool_call', 'assistant_message', 'reasoning')
                        AND status IN ('completed', 'interrupted', 'failed', 'cancelled', 'rolled_back')
                        AND run_id IS NOT NULL) = 0
                      ${inRecentRuns("run_id")}
                    ${
                      filter.omitSettledSubagentRecords !== true
                        ? sql``
                        : recentRunIds !== null
                          ? // Checks only the recent runs' nodes, not every settled subagent.
                            sql`AND NOT EXISTS (
                      SELECT 1 FROM orchestration_v2_projection_subagents AS settled
                      WHERE settled.subagent_id = candidate.node_id
                        AND +settled.thread_id = ${threadId}
                        AND settled.rowid NOT IN (${unsettledSubagentRowids(threadId)})
                    )`
                          : // A subagent's node shares its id. Both indexes hold every column
                            // read here, so no settled subagent or node row is fetched.
                            sql`EXCEPT
                    SELECT settled_node.rowid
                    FROM orchestration_v2_projection_subagents AS settled
                      INDEXED BY orchestration_v2_projection_subagents_thread_idx
                    CROSS JOIN orchestration_v2_projection_nodes AS settled_node
                      ON settled_node.node_id = settled.subagent_id
                    WHERE settled.thread_id = ${threadId}
                      AND settled.rowid NOT IN (${unsettledSubagentRowids(threadId)})`
                    }
                    UNION ALL
                    SELECT rowid FROM orchestration_v2_projection_nodes
                    WHERE thread_id = ${threadId}
                      ${filter.nodeRunId === undefined ? sql`` : sql`AND run_id = ${filter.nodeRunId}`}
                      AND run_id IN (
                        SELECT run_id FROM orchestration_v2_projection_runs
                        WHERE thread_id = ${threadId}
                          AND status IN ('preparing', 'queued', 'starting', 'running', 'waiting')
                      )
                      AND kind IN ('tool_call', 'assistant_message', 'reasoning')
                      AND status IN ('completed', 'interrupted', 'failed', 'cancelled', 'rolled_back')
                  )`
                : sql`${threadColumn(filter?.nodeIds, "node.thread_id")} = ${threadId}
                    ${inRecentRuns("node.run_id")}`
            }
              ${filter?.nodeIds === undefined ? sql`` : sql`AND node.node_id IN (SELECT value FROM json_each(${encodeIdList(filter.nodeIds)}))`}
              ${filter?.archiveWorkOnly ? sql`AND node.status IN ('pending', 'starting', 'running', 'waiting')` : sql``}
              ${filter?.nodeRunId === undefined || filter.omitSettledLeafNodes === true ? sql`` : sql`AND node.run_id = ${filter.nodeRunId}`}
            ORDER BY COALESCE(node.started_at, ''), node.node_id ASC
              `
                : sql<PayloadRow & { readonly position: number }>`
            -- Keep retained IDs outermost so SQLite looks up each node by its
            -- primary key instead of scanning every historical node in the thread.
            SELECT node.payload_json, retained.key AS position
            FROM json_each(${cohortNodeIds}) AS retained
            CROSS JOIN orchestration_v2_projection_nodes AS node
              ON node.node_id = retained.value
            WHERE node.thread_id = ${threadId}
          `.pipe(
                    Effect.map((rows) =>
                      rows.toSorted((left, right) => left.position - right.position),
                    ),
                  ),
            (fields !== undefined && !fields.includes("subagents")) ||
            (window === undefined &&
              matchesNothing(
                filter?.subagentIds,
                filter?.subagentRunIds,
                filter?.subagentStatuses,
                filter?.subagentChildThreadIds,
              ))
              ? Effect.succeed([])
              : window === undefined
                ? sql<PayloadRow>`
            SELECT payload_json
            FROM orchestration_v2_projection_subagents AS subagent
              ${
                // This index holds run_id, so other runs' tasks are skipped without loading them.
                // SQLite prefers thread_idx, which loads every task of the thread.
                filter?.subagentRunIds !== undefined &&
                filter.subagentIds === undefined &&
                filter.subagentChildThreadIds === undefined &&
                filter.subagentRemoteResult === undefined &&
                filter.omitSettledSubagents === undefined
                  ? sql`INDEXED BY orchestration_v2_projection_subagents_settled_idx`
                  : sql``
              }
            WHERE ${threadColumn(filter?.subagentIds ?? filter?.subagentChildThreadIds ?? (filter?.omitSettledSubagents && []))} = ${threadId}
              ${filter?.subagentStatuses === undefined ? sql`` : sql`AND status IN (SELECT value FROM json_each(${encodeIdList(filter.subagentStatuses)}))`}
              ${filter?.subagentIds === undefined ? sql`` : sql`AND subagent_id IN (SELECT value FROM json_each(${encodeIdList(filter.subagentIds)}))`}
              ${filter?.subagentChildThreadIds === undefined ? sql`` : sql`AND child_thread_id IN (SELECT value FROM json_each(${encodeIdList(filter.subagentChildThreadIds)}))`}
              ${
                filter?.subagentRemoteResult === undefined
                  ? sql``
                  : sql`
                AND json_valid(payload_json)
                AND json_extract(payload_json, '$.remoteResultRunId') = ${filter.subagentRemoteResult.runId}
                AND json_extract(payload_json, '$.remoteChild.environmentId') = ${filter.subagentRemoteResult.environmentId}
                AND json_extract(payload_json, '$.remoteChild.threadId') = ${filter.subagentRemoteResult.threadId}
                ${
                  filter.subagentRemoteResult.shared
                    ? sql`AND json_extract(payload_json, '$.completionDelivery.sharedRemoteResult') = 1`
                    : sql`AND json_extract(payload_json, '$.completionDelivery.sharedRemoteResult') IS NULL
                          AND completion_delivery_state IS NOT 'disposed'`
                }
              `
              }
              ${filter?.subagentRunIds === undefined ? sql`` : sql`AND run_id IN (SELECT value FROM json_each(${encodeIdList(filter.subagentRunIds)}))`}
              ${
                filter?.omitSettledSubagents === true
                  ? sql`AND subagent.rowid IN (${unsettledSubagentRowids(threadId)})`
                  : filter?.omitSettledSubagents !== undefined
                    ? sql`AND subagent.rowid IN (
                      SELECT rowid FROM orchestration_v2_projection_subagents
                      WHERE subagent_id IN (SELECT value FROM json_each(${encodeIdList(filter.omitSettledSubagents.except)}))
                      UNION ALL
                      ${unsettledSubagentRowids(threadId)}
                    )`
                    : sql``
              }
              ${filter?.archiveWorkOnly ? sql`AND origin = 'app_owned'` : sql``}
            ORDER BY ${
              // Lets thread_idx supply the order, so full reads never sort payloads. Status and
              // remote result filters have narrower indexes, which SQLite would drop for this order.
              filter?.subagentStatuses === undefined && filter?.subagentRemoteResult === undefined
                ? sql`started_at`
                : sql`COALESCE(started_at, '')`
            }, subagent_id ASC
          `
                : sql<PayloadRow>`
            SELECT payload_json FROM orchestration_v2_projection_subagents
            -- Skip the parent node probes entirely on threads without tasks.
            WHERE EXISTS (
              SELECT 1 FROM orchestration_v2_projection_subagents WHERE thread_id = ${threadId}
            ) AND rowid IN (
              -- Covering indexes let us skip the prompts of unrelated tasks.
              SELECT rowid FROM orchestration_v2_projection_subagents
              WHERE thread_id = ${threadId}
                AND status IN ('pending','starting','running','waiting','idle')
              UNION ALL
              SELECT rowid FROM orchestration_v2_projection_subagents
              WHERE thread_id = ${threadId}
                AND run_id IN (SELECT value FROM json_each(${cohortRunIds}))
              UNION ALL
              SELECT rowid FROM orchestration_v2_projection_subagents
              WHERE parent_node_id IN (SELECT value FROM json_each(${cohortNodeIds}))
            )
              -- Unary + keeps the thread check on the selected rows instead of the whole thread.
              AND +thread_id = ${threadId}
            ORDER BY COALESCE(started_at, ''), subagent_id ASC
          `,
            fields !== undefined && !fields.includes("providerSessions")
              ? Effect.succeed([])
              : sql<PayloadRow>`
            SELECT sessions.payload_json
            FROM orchestration_v2_projection_provider_sessions AS sessions
            INNER JOIN orchestration_v2_projection_provider_session_bindings AS bindings
              ON bindings.provider_session_id = sessions.provider_session_id
            WHERE bindings.thread_id = ${threadId}
            ${
              window === undefined
                ? forkSource === undefined
                  ? sql``
                  : sql`AND bindings.provider_session_id = (
                    SELECT provider_session_id FROM orchestration_v2_projection_provider_threads
                    WHERE provider_thread_id = ${sourceRun("provider_thread_id")})`
                : sql`AND (
                  sessions.status IN ('starting','running','waiting')
                  OR sessions.provider_session_id IN (
                    SELECT threads.provider_session_id
                    FROM json_each(${cohortProviderThreadIds}) AS wanted
                    CROSS JOIN orchestration_v2_projection_provider_threads AS threads
                      ON threads.provider_thread_id = wanted.value
                  )
                )`
            }
            ORDER BY sessions.updated_at ASC, sessions.provider_session_id ASC
          `,
            (fields !== undefined && !fields.includes("providerThreads")) ||
            (window === undefined && matchesNothing(filter?.providerThreadIds))
              ? Effect.succeed([])
              : window === undefined
                ? filter?.providerThreadsWithPendingBackgroundTasksOnly === true
                  ? // Matches migration 98's partial index on direct rows while preserving
                    // owner-node and subagent-linked provider threads; CROSS JOIN forces
                    // rowid lookups instead of letting SQLite scan the outer table.
                    sql<PayloadRow>`
            SELECT pt.payload_json
            FROM (
              SELECT rowid FROM orchestration_v2_projection_provider_threads
                INDEXED BY orchestration_v2_projection_provider_threads_pending_tasks_idx
              WHERE thread_id = ${threadId}
                AND ${providerThreadHasPendingBackgroundTasks}
              UNION
              SELECT rowid FROM orchestration_v2_projection_provider_threads
                INDEXED BY orchestration_v2_projection_provider_threads_owner_idx
              WHERE owner_node_id IN (${nodesOwningProviderThreads(threadId)})
                AND ${providerThreadHasPendingBackgroundTasks}
              UNION
              SELECT rowid FROM orchestration_v2_projection_provider_threads
              WHERE provider_thread_id IN (
                SELECT provider_thread_id
                FROM orchestration_v2_projection_subagents
                WHERE ${
                  filter.omitSettledSubagentRecords === true
                    ? sql`rowid IN (${unsettledSubagentRowids(threadId)})`
                    : sql`thread_id = ${threadId}`
                }
                  AND provider_thread_id IS NOT NULL
              )
                AND ${providerThreadHasPendingBackgroundTasks}
              ${
                filter.omitSettledSubagentRecords === true
                  ? sql`UNION
              SELECT rowid FROM orchestration_v2_projection_provider_threads AS shared
                INDEXED BY orchestration_v2_projection_provider_threads_session_idx
              WHERE provider_session_id IN (
                  SELECT provider_session_id
                  FROM orchestration_v2_projection_provider_session_bindings
                  WHERE thread_id = ${threadId}
                )
                AND EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_subagents AS owner
                  WHERE owner.provider_thread_id = shared.provider_thread_id
                    AND owner.thread_id = ${threadId}
                )
                AND CASE WHEN json_valid(shared.payload_json)
                  THEN json_array_length(shared.payload_json, '$.pendingBackgroundTasks') > 0
                  ELSE 0 END`
                  : sql``
              }
            ) AS matched
            CROSS JOIN orchestration_v2_projection_provider_threads AS pt
              ON pt.rowid = matched.rowid
              ${filter.providerThreadSessionId === undefined ? sql`` : sql`AND +pt.provider_session_id = ${filter.providerThreadSessionId}`}
            ${filter.providerThreadIds === undefined ? sql`` : sql`WHERE pt.provider_thread_id IN (SELECT value FROM json_each(${encodeIdList(filter.providerThreadIds)}))`}
            ORDER BY COALESCE(pt.first_run_ordinal, 0), pt.provider_thread_id ASC
          `
                  : sql<PayloadRow>`
            SELECT payload_json
            FROM orchestration_v2_projection_provider_threads
            WHERE ${
              filter?.omitSettledSubagentRecords === true ||
              filter?.providerThreadSessionId !== undefined
                ? // A dispatcher's settled tasks' provider threads belong to the child threads;
                  // only a session this thread also uses is probed when it detaches. Most rows
                  // lack an owner or session, so ANALYZE rates those indexes as matching every
                  // row and SQLite scans for an OR of them; each union branch seeks instead.
                  sql`rowid IN (
              SELECT rowid FROM orchestration_v2_projection_provider_threads
              WHERE thread_id = ${threadId}
              UNION
              SELECT rowid FROM orchestration_v2_projection_provider_threads
                INDEXED BY orchestration_v2_projection_provider_threads_owner_idx
              WHERE owner_node_id IN (${nodesOwningProviderThreads(threadId)})
              ${
                filter.omitSettledSubagentRecords === true
                  ? sql`UNION
              SELECT rowid FROM orchestration_v2_projection_provider_threads
              WHERE provider_thread_id IN (
                SELECT provider_thread_id
                FROM orchestration_v2_projection_subagents
                WHERE rowid IN (${unsettledSubagentRowids(threadId)})
                  AND provider_thread_id IS NOT NULL
              )`
                  : sql``
              }
              UNION
              SELECT rowid FROM orchestration_v2_projection_provider_threads AS shared
                INDEXED BY orchestration_v2_projection_provider_threads_session_idx
              WHERE provider_session_id IN (${
                filter.omitSettledSubagentRecords === true
                  ? sql`
                  SELECT provider_session_id
                  FROM orchestration_v2_projection_provider_session_bindings
                  WHERE thread_id = ${threadId}`
                  : sql`${filter.providerThreadSessionId}`
              })
                AND EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_subagents AS owner
                  WHERE owner.provider_thread_id = shared.provider_thread_id
                    AND owner.thread_id = ${threadId}
                )
            )`
                : sql`(thread_id = ${threadId}
               OR owner_node_id IN (${nodesOwningProviderThreads(threadId)})
               OR provider_thread_id IN (
                 SELECT provider_thread_id
                 FROM orchestration_v2_projection_subagents
                 WHERE thread_id = ${threadId}
                   AND provider_thread_id IS NOT NULL
               ))`
            }
              ${
                // The + keeps SQLite off the session index: one session can hold most rows.
                filter?.providerThreadSessionId === undefined
                  ? sql``
                  : sql`AND +provider_session_id = ${filter.providerThreadSessionId}`
              }
              ${filter?.providerThreadIds === undefined ? sql`` : sql`AND provider_thread_id IN (SELECT value FROM json_each(${encodeIdList(filter.providerThreadIds)}))`}
              ${forkSource === undefined ? sql`` : sql`AND provider_thread_id = ${sourceRun("provider_thread_id")}`}
            ORDER BY COALESCE(first_run_ordinal, 0), provider_thread_id ASC
          `
                : sql<PayloadRow>`
            SELECT payload_json FROM orchestration_v2_projection_provider_threads
            WHERE (thread_id = ${threadId} AND status = 'active')
              OR provider_thread_id IN (SELECT value FROM json_each(${cohortProviderThreadIds}))
              -- A mostly NULL owner index can make SQLite scan all provider threads for this OR.
              OR rowid IN (
                SELECT rowid FROM orchestration_v2_projection_provider_threads
                WHERE owner_node_id IN (SELECT value FROM json_each(${cohortNodeIds}))
              )
              OR (thread_id = ${threadId}
                AND provider_thread_id = ${latestTodoList?.provider_thread_id ?? null})
              -- No item of an imported history names the provider thread that holds its context size.
              OR (thread_id = ${threadId}
                AND provider_thread_id = (
                  SELECT active_provider_thread_id FROM orchestration_v2_projection_threads
                  WHERE thread_id = ${threadId}
                ))
            ORDER BY COALESCE(first_run_ordinal, 0), provider_thread_id ASC
          `,
            (fields !== undefined && !fields.includes("providerTurns")) ||
            (window === undefined &&
              matchesNothing(
                filter?.providerTurnIds,
                filter?.providerTurnAttemptIds,
                filter?.providerTurnThreadIds,
              ))
              ? Effect.succeed([])
              : window === undefined
                ? sql<PayloadRow>`
            SELECT payload_json
            FROM orchestration_v2_projection_provider_turns
            ${
              filter?.latestProviderTurnOnly === true && filter.providerTurnThreadIds?.length === 1
                ? sql`INDEXED BY orchestration_v2_projection_provider_turns_thread_ordinal_idx`
                : filter?.runningProviderTurnsOnly === true
                  ? sql`INDEXED BY orchestration_v2_projection_provider_turns_live_idx`
                  : sql``
            }
            WHERE ${threadColumn(
              filter?.providerTurnIds ??
                filter?.providerTurnAttemptIds ??
                (recentRunIds === null &&
                delivery === undefined &&
                forkSource === undefined &&
                filter?.providerTurnAttemptId === undefined
                  ? undefined
                  : []),
            )} = ${threadId}
              ${filter?.providerTurnIds === undefined ? sql`` : sql`AND provider_turn_id IN (SELECT value FROM json_each(${encodeIdList(filter.providerTurnIds)}))`}
              ${
                recentRunIds === null
                  ? sql``
                  : sql`AND run_attempt_id IN (
                      SELECT attempt_id FROM orchestration_v2_projection_run_attempts
                      WHERE +thread_id = ${threadId} ${inRecentRuns("run_id")})`
              }
              ${
                delivery === undefined
                  ? sql``
                  : sql`AND run_attempt_id = (
                SELECT json_extract(payload_json, '$.activeAttemptId') FROM orchestration_v2_projection_runs
                WHERE run_id = (${deliveryRun}) AND +thread_id = ${threadId}
              )`
              }
              ${filter?.providerTurnAttemptIds === undefined ? sql`` : sql`AND run_attempt_id IN (SELECT value FROM json_each(${encodeIdList(filter.providerTurnAttemptIds)}))`}
              ${
                forkSource === undefined
                  ? sql``
                  : forkSource.withLaterWork === true || forkSource.withEarlierTurn === true
                    ? sql`AND provider_turn_id IN (
                      SELECT provider_turn_id FROM orchestration_v2_projection_provider_turns AS turn
                      WHERE provider_thread_id = ${sourceTurn("provider_thread_id")}
                        AND ordinal >= COALESCE((
                          SELECT ordinal FROM orchestration_v2_projection_provider_turns AS turn
                          WHERE provider_thread_id = ${sourceTurn("provider_thread_id")}
                            AND ordinal < ${sourceTurn("ordinal")}
                            AND ${turnNotRolledBack}
                            AND (json_type(${sourceTurn("payload_json")}, '$.nativeTurnRef') = 'object'
                              OR json_type(turn.payload_json, '$.nativeTurnRef') = 'object')
                          ORDER BY ordinal DESC LIMIT 1
                        ), (
                          SELECT ordinal FROM orchestration_v2_projection_provider_turns AS turn
                          WHERE provider_thread_id = ${sourceTurn("provider_thread_id")}
                            AND ordinal < ${sourceTurn("ordinal")}
                            AND ${turnNotRolledBack}
                          ORDER BY ordinal DESC LIMIT 1
                        ), ${sourceTurn("ordinal")})
                        AND (ordinal = ${sourceTurn("ordinal")} OR ${turnNotRolledBack})
                        ${forkSource.withEarlierTurn === true ? sql`AND ordinal <= ${sourceTurn("ordinal")}` : sql``})`
                    : sql`AND provider_turn_id = ${sourceTurn("provider_turn_id")}`
              }
              ${filter?.providerTurnAttemptId === undefined ? sql`` : sql`AND run_attempt_id IS ${filter.providerTurnAttemptId}`}
              ${
                filter?.providerTurnThreadIds === undefined
                  ? sql``
                  : filter.providerTurnThreadIds.length === 1
                    ? // Equality, not IN, lets the latest-usage index return its first entry.
                      sql`AND provider_thread_id = ${filter.providerTurnThreadIds[0]}`
                    : sql`AND provider_thread_id IN (SELECT value FROM json_each(${encodeIdList(filter.providerTurnThreadIds)}))`
              }
              ${
                filter?.runningProviderTurnsOnly === true
                  ? // SQLite uses the partial live index only when the query repeats its status list.
                    sql`AND status IN ('starting','running','waiting') AND status = 'running'`
                  : sql``
              }
              ${
                filter?.latestProviderTurnUsageOnly === true
                  ? sql`AND json_extract(payload_json, '$.tokenUsage') IS NOT NULL
            ORDER BY ${sql.literal(PROVIDER_TURN_USAGE_UPDATED_AT)} DESC,
              provider_thread_id ASC, ordinal ASC
            LIMIT 1`
                  : filter?.latestProviderTurnOnly === true
                    ? sql`ORDER BY ordinal DESC LIMIT 1`
                    : sql`ORDER BY provider_thread_id ASC, ordinal ASC`
              }
          `
                : sql<PayloadRow>`
            SELECT payload_json FROM orchestration_v2_projection_provider_turns
            WHERE rowid IN (
              SELECT rowid FROM orchestration_v2_projection_provider_turns
                INDEXED BY orchestration_v2_projection_provider_turns_live_idx
              WHERE thread_id = ${threadId} AND status IN ('starting','running','waiting')
              UNION ALL
              SELECT rowid FROM orchestration_v2_projection_provider_turns
              WHERE provider_turn_id IN (SELECT value FROM json_each(${cohortProviderTurnIds}))
              UNION ALL
              SELECT rowid FROM orchestration_v2_projection_provider_turns
                INDEXED BY orchestration_v2_projection_provider_turns_node_idx
              WHERE node_id IN (SELECT value FROM json_each(${cohortNodeIds}))
            )
              AND +thread_id = ${threadId}
            ORDER BY provider_thread_id ASC, ordinal ASC
          `,
            (fields !== undefined && !fields.includes("runtimeRequests")) ||
            (window === undefined && matchesNothing(filter?.runtimeRequestStatuses))
              ? Effect.succeed([])
              : window === undefined
                ? sql<PayloadRow>`
            SELECT payload_json
            FROM orchestration_v2_projection_runtime_requests
            WHERE thread_id = ${threadId}
              ${filter?.runtimeRequestStatuses === undefined ? sql`` : sql`AND status IN (SELECT value FROM json_each(${encodeIdList(filter.runtimeRequestStatuses)}))`}
            ORDER BY created_at ASC, runtime_request_id ASC
          `
                : sql<PayloadRow>`
            SELECT payload_json FROM orchestration_v2_projection_runtime_requests
            WHERE thread_id = ${threadId}
              AND (status IN ('pending','waiting')
                OR node_id IN (SELECT value FROM json_each(${cohortNodeIds}))
                OR provider_turn_id IN (SELECT value FROM json_each(${cohortProviderTurnIds})))
            ORDER BY created_at ASC, runtime_request_id ASC
          `,
            (fields !== undefined && !fields.includes("messages")) ||
            pruneWindowMessages ||
            (window === undefined &&
              matchesNothing(filter?.messageIds, filter?.messageRoles, filter?.messageRunIds))
              ? Effect.succeed([])
              : window === undefined
                ? sql<PayloadRow>`
                SELECT payload_json FROM orchestration_v2_projection_messages
                ${filter?.messageRunIds === undefined ? recentRunIndex("messages_run_idx") : sql`INDEXED BY orchestration_v2_projection_messages_run_idx`}
                WHERE ${recentRunIds === null ? threadColumn(filter?.messageIds) : sql.literal("thread_id")} = ${threadId}
                  ${inRecentRuns("run_id")}
                  ${filter?.messageIds === undefined ? sql`` : sql`AND message_id IN (SELECT value FROM json_each(${encodeIdList(filter.messageIds)}))`}
                  ${filter?.messageRoles === undefined ? sql`` : sql`AND role IN (SELECT value FROM json_each(${encodeIdList(filter.messageRoles)}))`}
                  ${
                    filter?.messageAttachmentId === undefined
                      ? sql``
                      : sql`AND EXISTS (
                    SELECT 1 FROM json_each(payload_json, '$.attachments') AS attachment
                    WHERE json_extract(attachment.value, '$.id') = ${filter.messageAttachmentId}
                  )`
                  }
                  ${filter?.monitorNotificationsOnly === true ? sql`AND json_extract(payload_json, '$.notification.source.kind') = 'monitor'` : sql``}
                  ${filter?.delegatedTaskMessagesOnly === true ? sql`AND ${sql.literal(DELEGATED_TASK_MESSAGE_CONDITION)}` : sql``}
                  ${filter?.messageRunIds === undefined ? sql`` : sql`AND run_id IN (SELECT value FROM json_each(${encodeIdList(filter.messageRunIds)}))`}
                ${
                  filter?.recentMessageLimit === undefined
                    ? sql`ORDER BY created_at ASC, message_id ASC`
                    : sql`ORDER BY created_at DESC, message_id DESC LIMIT ${filter.recentMessageLimit}`
                }
              `.pipe(
                    Effect.map((rows) =>
                      filter?.recentMessageLimit === undefined ? rows : rows.toReversed(),
                    ),
                  )
                : sql<PayloadRow>`
                -- Look the window's messages up by key and the live runs' by run. One filter
                -- over the thread reads every message the thread ever had.
                SELECT payload_json FROM (
                  SELECT message.payload_json, message.created_at, message.message_id
                  FROM json_each(${cohortMessageIds}) AS wanted
                  CROSS JOIN orchestration_v2_projection_messages AS message
                    ON message.message_id = wanted.value
                  WHERE message.thread_id = ${threadId}
                  UNION
                  SELECT message.payload_json, message.created_at, message.message_id
                  FROM orchestration_v2_projection_runs AS run
                  CROSS JOIN orchestration_v2_projection_messages AS message
                    ON message.run_id = run.run_id
                  WHERE run.thread_id = ${threadId}
                    AND run.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                    AND message.thread_id = ${threadId}
                )
                ORDER BY created_at ASC, message_id ASC
              `,
            fields !== undefined && !fields.includes("plans")
              ? Effect.succeed([])
              : window === undefined
                ? sql<PayloadRow>`
                SELECT payload_json FROM orchestration_v2_projection_plans
                WHERE thread_id = ${threadId} ORDER BY plan_id ASC
              `
                : sql<PayloadRow>`
                SELECT payload_json FROM orchestration_v2_projection_plans AS plan
                WHERE plan.thread_id = ${threadId}
                  AND (
                    (plan.status = 'active' AND NOT ${todoListOfSettledRun(sql`plan`)})
                    OR plan.plan_id = ${latestTodoList?.plan_id ?? null}
                    OR plan.plan_id IN (
                      SELECT value FROM json_each(${cohortPlanIds})
                    )
                  )
                -- Keep the selected artifact last within its run for equal-run consumers.
                ORDER BY CASE WHEN plan_id = ${latestTodoList?.plan_id ?? null}
                  THEN ${latestTodoList?.last_plan_id ?? null} ELSE plan_id END ASC,
                  plan_id = ${latestTodoList?.plan_id ?? null} ASC
              `,
            fields !== undefined && !fields.includes("checkpointScopes")
              ? Effect.succeed([])
              : window === undefined
                ? sql<PayloadRow>`
            SELECT payload_json
            FROM orchestration_v2_projection_checkpoint_scopes
            WHERE thread_id = ${threadId}
            ORDER BY ordinal_within_parent ASC, scope_id ASC
          `
                : sql<PayloadRow>`
            SELECT payload_json FROM orchestration_v2_projection_checkpoint_scopes
            WHERE thread_id = ${threadId}
              AND (run_id IN (SELECT value FROM json_each(${cohortRunIds}))
                OR node_id IN (SELECT value FROM json_each(${cohortNodeIds}))
                -- A repository scope names the run that first used it; every later run's
                -- checkpoints still need its label.
                OR kind = 'manual')
            ORDER BY ordinal_within_parent ASC, scope_id ASC
          `,
            (fields !== undefined && !fields.includes("checkpoints")) ||
            (window === undefined && matchesNothing(filter?.checkpointIds))
              ? Effect.succeed([])
              : window === undefined
                ? sql<PayloadRow>`
            SELECT payload_json
            FROM orchestration_v2_projection_checkpoints
            WHERE ${threadColumn(filter?.checkpointIds)} = ${threadId}
              ${filter?.checkpointIds === undefined ? sql`` : sql`AND checkpoint_id IN (SELECT value FROM json_each(${encodeIdList(filter.checkpointIds)}))`}
            ORDER BY scope_id ASC, ordinal_within_scope ASC
          `
                : sql<PayloadRow>`
            SELECT payload_json FROM orchestration_v2_projection_checkpoints
            -- A long thread keeps a checkpoint per turn; each branch seeks the few a window shows.
            WHERE rowid IN (
              SELECT rowid FROM orchestration_v2_projection_checkpoints
                INDEXED BY orchestration_v2_projection_checkpoints_live_idx
              WHERE thread_id = ${threadId} AND status IN ('pending','capturing')
              UNION ALL
              SELECT rowid FROM orchestration_v2_projection_checkpoints
                INDEXED BY orchestration_v2_projection_checkpoints_baseline_idx
              WHERE thread_id = ${threadId}
                AND run_id IS NULL AND ordinal_within_scope = 0 AND status = 'ready'
              UNION ALL
              -- The diff of the last finished turn stays in reach while a long run is at work.
              SELECT rowid FROM (
                SELECT rowid FROM orchestration_v2_projection_checkpoints
                  INDEXED BY orchestration_v2_projection_checkpoints_latest_ready_idx
                WHERE thread_id = ${threadId} AND status = 'ready'
                  AND app_run_ordinal IS NOT NULL
                ORDER BY app_run_ordinal DESC LIMIT 1
              )
              UNION ALL
              SELECT rowid FROM orchestration_v2_projection_checkpoints
              WHERE checkpoint_id IN (SELECT value FROM json_each(${cohortCheckpointIds}))
              UNION ALL
              SELECT rowid FROM orchestration_v2_projection_checkpoints
                INDEXED BY orchestration_v2_projection_checkpoints_run_idx
              WHERE run_id IN (SELECT value FROM json_each(${cohortRunIds}))
              UNION ALL
              SELECT rowid FROM orchestration_v2_projection_checkpoints
                INDEXED BY orchestration_v2_projection_checkpoints_node_idx
              WHERE node_id IN (SELECT value FROM json_each(${cohortNodeIds}))
            )
              AND +thread_id = ${threadId}
            ORDER BY scope_id ASC, ordinal_within_scope ASC
          `,
            fields !== undefined && !fields.includes("contextHandoffs")
              ? Effect.succeed([])
              : filter?.fullHandoffOmittingItemId !== undefined
                ? sql<PayloadRow>`
                SELECT payload_json FROM orchestration_v2_projection_context_handoffs
                WHERE thread_id = ${threadId} AND strategy = 'full_thread_summary'
                  AND ${filter.fullHandoffOmittingItemId} IN (
                    SELECT value FROM json_each(payload_json, '$.history.omittedItemIds')
                    UNION ALL
                    SELECT value FROM json_each(payload_json, '$.delivery.omittedItemIds')
                  )
                ORDER BY rowid DESC LIMIT 1
              `
                : window === undefined
                  ? sql<PayloadRow>`
                SELECT payload_json FROM orchestration_v2_projection_context_handoffs
                WHERE thread_id = ${threadId} ORDER BY rowid ASC
              `
                  : sql<PayloadRow>`
                -- The bodies are megabytes on a long thread, and projectContextHandoffForWire drops
                -- them. The index stores this exact expression, so the rows are never read.
                SELECT CASE WHEN json_valid(payload_json) THEN json_replace(
                  json_remove(payload_json, '$.history', '$.delivery.omittedItemIds', '$.delivery.runId'),
                  '$.summaryText', '', '$.delivery.itemIds', json('[]')
                ) END AS payload_json
                FROM orchestration_v2_projection_context_handoffs AS handoff
                  INDEXED BY orchestration_v2_projection_context_handoffs_window_idx
                WHERE handoff.thread_id = ${threadId}
                  AND (
                    handoff.status IN ('pending', 'ready')
                    OR handoff.context_handoff_id IN (
                      SELECT value FROM json_each(${cohortHandoffIds})
                    )
                  )
                ORDER BY rowid ASC
              `,
            (fields !== undefined && !fields.includes("contextTransfers")) ||
            (window === undefined && matchesNothing(filter?.contextTransferStatuses))
              ? Effect.succeed([])
              : window === undefined
                ? sql<PayloadRow>`
            SELECT payload_json
            FROM orchestration_v2_projection_context_transfers
            WHERE ${
              filter?.contextTransferStatuses === undefined
                ? sql`(source_thread_id = ${threadId} OR target_thread_id = ${threadId})`
                : // Each side seeks its (thread, status) index. One OR over both sides checks the
                  // status on every row the thread ever sent or received.
                  sql`rowid IN (
                    SELECT rowid FROM orchestration_v2_projection_context_transfers
                    WHERE source_thread_id = ${threadId}
                      AND status IN (SELECT value FROM json_each(${encodeIdList(filter.contextTransferStatuses)}))
                    UNION
                    SELECT rowid FROM orchestration_v2_projection_context_transfers
                    WHERE target_thread_id = ${threadId}
                      AND status IN (SELECT value FROM json_each(${encodeIdList(filter.contextTransferStatuses)}))
                  )`
            }
            ORDER BY rowid ASC
          `
                : sql<PayloadRow>`
            SELECT payload_json FROM orchestration_v2_projection_context_transfers
            WHERE rowid IN (
              SELECT rowid FROM orchestration_v2_projection_context_transfers
              WHERE source_thread_id = ${threadId} AND (${activeOrShownTransfer})
              UNION ALL
              SELECT rowid FROM orchestration_v2_projection_context_transfers
              WHERE target_thread_id = ${threadId} AND (${activeOrShownTransfer})
              UNION ALL
              SELECT rowid FROM orchestration_v2_projection_context_transfers
              WHERE target_run_id IN (SELECT value FROM json_each(${cohortRunIds}))
            )
              -- Check the endpoints after the run lookup so it uses the target run index.
              AND ${threadId} IN (source_thread_id, target_thread_id)
            ORDER BY rowid ASC
          `,
            fields?.includes("nodes") && !matchesNothing(filter?.nodeIds)
              ? missingSteps(threadId, filter ?? {})
              : Effect.succeed([]),
          ],
          { concurrency: "unbounded" },
        );

        const [
          storedTurnItems,
          [
            runRows,
            attemptRows,
            nodeRows,
            subagentRows,
            providerSessionRows,
            providerThreadRows,
            providerTurnRows,
            runtimeRequestRows,
            messageRows,
            planRows,
            checkpointScopeRows,
            checkpointRows,
            contextHandoffRows,
            contextTransferRows,
            extraNodes,
          ],
        ] = yield* Effect.all(
          [
            window === undefined
              ? unboundedTurnItemsEffect.pipe(Effect.flatMap(decodeTurnItemRows))
              : Effect.succeed(windowedStoredTurnItems),
            childQueries,
          ],
          { concurrency: "unbounded" },
        );
        const [
          runs,
          attempts,
          storedNodes,
          subagents,
          providerSessions,
          providerThreads,
          providerTurns,
          runtimeRequests,
          unprunedMessages,
          plans,
          checkpointScopes,
          checkpoints,
          contextHandoffs,
          contextTransfers,
        ] = yield* Effect.all([
          decodeRows(decodeRunPayload, threadId)(runRows),
          decodeRows(decodeRunAttemptPayload, threadId)(attemptRows),
          decodeRows(decodeNodePayload, threadId)(nodeRows),
          decodeRows(decodeSubagentPayload, threadId)(subagentRows),
          decodeRows(decodeProviderSessionPayload, threadId)(providerSessionRows),
          decodeRows(decodeProviderThreadPayload, threadId)(providerThreadRows),
          decodeRows(decodeProviderTurnPayload, threadId)(providerTurnRows),
          decodeRows(decodeRuntimeRequestPayload, threadId)(runtimeRequestRows),
          decodeRows(decodeMessagePayload, threadId)(messageRows),
          decodeRows(decodePlanJson, threadId)(planRows),
          decodeRows(decodeCheckpointScopePayload, threadId)(checkpointScopeRows),
          decodeRows(decodeCheckpointPayload, threadId)(checkpointRows),
          decodeRows(decodeContextHandoffPayload, threadId)(contextHandoffRows),
          decodeRows(decodeContextTransferPayload, threadId)(contextTransferRows),
        ]);
        const nodes =
          fields === undefined
            ? withStepNodes(storedNodes, storedTurnItems, attempts)
            : extraNodes.length === 0
              ? storedNodes
              : [...storedNodes, ...extraNodes];
        let messages = unprunedMessages;
        if (pruneWindowMessages) {
          // Collect referenced IDs from already-decoded window records so SQLite uses key/partial
          // index seeks instead of scanning and json_extract-parsing every assistant message.
          const wantedMessageIds = new Set<string>();
          for (const item of storedTurnItems) {
            if ("messageId" in item) wantedMessageIds.add(item.messageId);
          }
          const loadedRunIds = new Set<string>();
          const activeOrQueuedRunIds: string[] = [];
          const latestAssistantRunIds = new Set<string>();
          let latestRun: (typeof runs)[number] | undefined;
          for (const run of runs) {
            loadedRunIds.add(run.id);
            wantedMessageIds.add(run.userMessageId);
            if (run.delegatedCompletion?.delivery?.messageId !== undefined) {
              wantedMessageIds.add(run.delegatedCompletion.delivery.messageId);
            }
            if (latestRun === undefined || run.ordinal > latestRun.ordinal) {
              latestRun = run;
            }
            if (
              run.status === "queued" ||
              run.status === "preparing" ||
              run.status === "starting" ||
              run.status === "running" ||
              run.status === "waiting"
            ) {
              activeOrQueuedRunIds.push(run.id);
              latestAssistantRunIds.add(run.id);
            }
          }
          if (latestRun !== undefined) latestAssistantRunIds.add(latestRun.id);
          const extraRunIdsForUserMessage = new Set<string>();
          for (const providerThread of providerThreads) {
            for (const task of providerThread.pendingBackgroundTasks ?? []) {
              if (task.runId === undefined) continue;
              latestAssistantRunIds.add(task.runId);
              if (!loadedRunIds.has(task.runId)) extraRunIdsForUserMessage.add(task.runId);
            }
          }
          for (const checkpoint of checkpoints) {
            if (checkpoint.runId === null) continue;
            latestAssistantRunIds.add(checkpoint.runId);
            if (!loadedRunIds.has(checkpoint.runId)) {
              extraRunIdsForUserMessage.add(checkpoint.runId);
            }
          }
          for (const handoff of contextHandoffs) {
            if (handoff.summaryMessageId !== null) {
              wantedMessageIds.add(handoff.summaryMessageId);
            }
          }

          const branches: Array<Statement.Fragment> = [];
          if (wantedMessageIds.size > 0) {
            branches.push(sql`
                  SELECT message.payload_json, message.created_at, message.message_id
                  FROM json_each(${encodeIdList([...wantedMessageIds])}) AS wanted
                  CROSS JOIN orchestration_v2_projection_messages AS message
                    ON message.message_id = wanted.value
                  WHERE message.thread_id = ${threadId}
                `);
          }
          if (extraRunIdsForUserMessage.size > 0) {
            branches.push(sql`
                  SELECT message.payload_json, message.created_at, message.message_id
                  FROM json_each(${encodeIdList([...extraRunIdsForUserMessage])}) AS extra_run
                  CROSS JOIN orchestration_v2_projection_runs AS run
                    ON run.run_id = extra_run.value
                  CROSS JOIN orchestration_v2_projection_messages AS message
                    ON message.message_id = json_extract(run.payload_json, '$.userMessageId')
                  WHERE run.thread_id = ${threadId}
                    AND message.thread_id = ${threadId}
                `);
          }
          if (activeOrQueuedRunIds.length > 0) {
            branches.push(sql`
                  SELECT message.payload_json, message.created_at, message.message_id
                  FROM json_each(${encodeIdList(activeOrQueuedRunIds)}) AS active_run
                  CROSS JOIN orchestration_v2_projection_messages AS message
                    INDEXED BY orchestration_v2_projection_messages_run_idx
                    ON message.run_id = active_run.value
                  WHERE message.thread_id = ${threadId}
                    AND (message.role = 'user' OR message.streaming = 1)
                `);
          }
          branches.push(sql`
                SELECT payload_json, created_at, message_id FROM (
                  SELECT message.payload_json, message.created_at, message.message_id
                  FROM orchestration_v2_projection_messages AS message
                    INDEXED BY orchestration_v2_projection_messages_latest_user_idx
                  WHERE message.thread_id = ${threadId}
                    AND message.role = 'user'
                  ORDER BY message.updated_at DESC, message.message_id DESC
                  LIMIT 1
                )
              `);
          if (isProviderNativeSubagentThread(thread)) {
            branches.push(sql`
                  SELECT payload_json, created_at, message_id FROM (
                    SELECT message.payload_json, message.created_at, message.message_id
                    FROM orchestration_v2_projection_messages AS message
                      INDEXED BY orchestration_v2_projection_messages_thread_created_idx
                    WHERE message.thread_id = ${threadId}
                      AND message.role = 'user'
                    ORDER BY message.created_at ASC, message.message_id ASC
                    LIMIT 1
                  )
                `);
          }
          // Drive all per-run latest-assistant lookups through the run index so queued runs
          // without replies never scan thread history and 500+ runs stay below SQLite's
          // 500-term compound SELECT limit.
          if (latestAssistantRunIds.size > 0) {
            branches.push(sql`
                  SELECT message.payload_json, message.created_at, message.message_id
                  FROM json_each(${encodeIdList([...latestAssistantRunIds])}) AS target_run
                  CROSS JOIN orchestration_v2_projection_messages AS message
                    ON message.message_id = (
                      SELECT candidate.message_id
                      FROM orchestration_v2_projection_messages AS candidate
                        INDEXED BY orchestration_v2_projection_messages_run_idx
                      WHERE candidate.run_id = target_run.value
                        AND candidate.thread_id = ${threadId}
                        AND candidate.role = 'assistant'
                        AND candidate.streaming = 0
                      ORDER BY candidate.created_at DESC, candidate.message_id DESC
                      LIMIT 1
                    )
                  WHERE message.thread_id = ${threadId}
                `);
          }
          const unionBody = branches.reduce((acc, branch) => sql`${acc} UNION ${branch}`);
          const prunedMessageRows = yield* sql<PayloadRow>`
                SELECT payload_json FROM (${unionBody})
                ORDER BY created_at ASC, message_id ASC
              `;
          messages = yield* decodeRows(decodeMessagePayload, threadId)(prunedMessageRows);
        }
        const turnItems =
          promptRuns === null || (fields !== undefined && !fields.includes("turnItems"))
            ? storedTurnItems
            : yield* commandTurnItems(threadId, runs, promptRuns);
        const messageOrdinals = new Map<string, number>();
        // Only user items can name a user message, so a user-only read needs no assistant items.
        const userOnly = messages.every((message) => message.role === "user");
        // The loaded items already order the messages when they hold every item the lookup reads.
        const loadsEveryItemOf = (type: OrchestrationV2TurnItem["type"]) =>
          window === undefined &&
          promptRuns === null &&
          (fields === undefined || fields.includes("turnItems")) &&
          filter?.turnItemId === undefined &&
          filter?.turnItemRequestIds === undefined &&
          filter?.turnItemStatuses === undefined &&
          filter?.turnItemRunId === undefined &&
          filter?.turnItemRunIds === undefined &&
          filter?.turnItemNodeIds === undefined &&
          filter?.firstUserMessageItemForMessageId === undefined &&
          (filter?.turnItemTypes === undefined || filter.turnItemTypes.includes(type));
        if (
          fields !== undefined &&
          fields.includes("messages") &&
          messages.length > 1 &&
          !(loadsEveryItemOf("user_message") && (userOnly || loadsEveryItemOf("assistant_message")))
        ) {
          // Broad role reads keep the original query to avoid per-ID lookup overhead.
          const loadedMessageIds =
            filter?.messageIds === undefined &&
            filter?.messageRunIds === undefined &&
            (filter?.messageRoles === undefined ||
              (filter.messageRoles.includes("user") && filter.messageRoles.includes("assistant")))
              ? undefined
              : messages.map((message) => message.id);
          // Migration 94 indexes exactly this expression, type list and json_valid term: changing
          // any, even the IN order, silently drops the index. ProjectionStore.test.ts asserts the plan.
          const rows = yield* sql<{ message_id: string; ordinal: number }>`
            SELECT json_extract(payload_json, '$.messageId') AS message_id, MIN(ordinal) AS ordinal
            FROM orchestration_v2_projection_turn_items
            WHERE thread_id = ${threadId} AND type IN ('user_message', 'assistant_message')
              AND json_valid(payload_json)
              ${loadedMessageIds === undefined ? sql`` : sql`AND json_extract(payload_json, '$.messageId') IN (SELECT value FROM json_each(${encodeIdList(loadedMessageIds)}))`}
            GROUP BY json_extract(payload_json, '$.messageId')
          `;
          for (const row of rows) messageOrdinals.set(row.message_id, row.ordinal);
        }
        const orderedMessages = sortMessagesByTurnItemOrder(messages, turnItems, messageOrdinals);
        const projection = {
          thread,
          runs,
          attempts,
          nodes,
          subagents,
          providerSessions,
          providerThreads,
          providerTurns,
          runtimeRequests,
          messages: orderedMessages,
          plans,
          turnItems,
          checkpointScopes,
          checkpoints,
          contextHandoffs,
          contextTransfers,
          visibleTurnItems: [],
          updatedAt: thread.updatedAt,
        } satisfies OrchestrationV2ThreadProjection;
        return projection;
      },
      (effect, threadId, _window?, _fields?, _filter?, _ancestorRunIds?) =>
        effect.pipe(
          Effect.mapError((cause) =>
            isProjectionStoreThreadNotFoundError(cause)
              ? cause
              : new ProjectionStoreReadError({
                  threadId,
                  cause,
                }),
          ),
        ),
    );

    const readProjection: (
      threadId: ThreadId,
      seenThreadIds: ReadonlySet<ThreadId>,
      window?: ProjectionWindow,
      ancestorRunIds?: ReadonlyArray<RunId>,
    ) => Effect.Effect<OrchestrationV2ThreadProjection, ProjectionStoreV2Error> = Effect.fn(
      "ProjectionStore.readProjection",
    )(
      function* (
        threadId: ThreadId,
        seenThreadIds: ReadonlySet<ThreadId>,
        window?: ProjectionWindow,
        ancestorRunIds?: ReadonlyArray<RunId>,
      ) {
        const localWindow =
          window?.suppressLocal === true ||
          (window?.historyAnchor !== undefined && window.historyAnchor.threadId !== threadId)
            ? { ...window, rowLimit: 0, anchorItemId: undefined }
            : window;
        const projection = yield* readCanonicalProjection(
          threadId,
          localWindow,
          // Ancestors contribute visible items only; their other records belong to the source.
          seenThreadIds.size > 0 ? ["runs", "attempts", "turnItems"] : undefined,
          undefined,
          ancestorRunIds,
        );
        const forkedFrom = inheritedRunFork(projection.thread);
        if (forkedFrom === null || seenThreadIds.has(forkedFrom.threadId)) {
          return withLocalVisibleTurnItems(projection);
        }

        // Page unanchored local segments fully before inherited turns affect the boundary.
        if (
          window?.userTurnLimit !== undefined &&
          localWindow !== undefined &&
          localWindow.rowLimit > 0 &&
          projection.turnItems.length >= localWindow.rowLimit &&
          !projection.turnItems.some(isThreadHistoryUserTurn)
        ) {
          return withLocalVisibleTurnItems(projection);
        }

        // A spare visible row proves the initial page has older history. Its local
        // cursor carries the item ID and ordinal, so no ancestor offset is needed.
        const localRows = activeLocalTurnItems(projection);
        const localUserTurns = localRows.filter((row) => isThreadHistoryUserTurn(row.item)).length;
        if (
          window?.userTurnLimit !== undefined &&
          window.historyAnchor === undefined &&
          seenThreadIds.size === 0 &&
          localUserTurns > 0 &&
          localRows.length > THREAD_HISTORY_PAGE_POLICY.maxTurnItems
        ) {
          return { ...projection, visibleTurnItems: localRows };
        }

        const inheritedRunIds = yield* getForkSourceRunIds(threadId);
        let sourceWindow;
        if (window !== undefined) {
          const historyAnchor = window.historyAnchor;
          const anchorBelongsToSource = historyAnchor?.threadId === forkedFrom.threadId;
          const rows = yield* sql<{ readonly turn_item_id: string }>`
                  WITH fork_run AS (
                    SELECT ordinal
                    FROM orchestration_v2_projection_runs
                    WHERE thread_id = ${forkedFrom.threadId}
                      AND run_id = ${forkedFrom.runId}
                    LIMIT 1
                  ), fork_boundary AS (
                    SELECT (
                      SELECT item.ordinal
                      FROM orchestration_v2_projection_turn_items AS item
                      WHERE item.inline_work_output >= 0 AND item.run_id = run.run_id
                      ORDER BY item.ordinal DESC
                      LIMIT 1
                    ) AS ordinal
                    FROM orchestration_v2_projection_runs AS run
                    WHERE run.thread_id = ${forkedFrom.threadId}
                      AND run.ordinal <= (SELECT ordinal FROM fork_run)
                      AND EXISTS (
                        SELECT 1
                        FROM orchestration_v2_projection_turn_items AS item
                        WHERE item.inline_work_output >= 0 AND item.run_id = run.run_id
                        LIMIT 1
                      )
                    ORDER BY run.ordinal DESC
                    LIMIT 1
                  ), effective_boundary AS (
                    SELECT COALESCE(
                      (SELECT ordinal FROM fork_boundary),
                      (
                        SELECT ordinal
                        FROM orchestration_v2_projection_turn_items
                        WHERE thread_id = ${forkedFrom.threadId} AND inline_work_output >= 0
                          AND +run_id IS NULL
                          AND json_extract(payload_json, '$.historyOrigin') = 'v1_import'
                        ORDER BY ordinal DESC, turn_item_id DESC
                        LIMIT 1
                      ),
                      -1
                    ) AS ordinal
                  )
                  SELECT turn_item_id
                  FROM orchestration_v2_projection_turn_items
                  WHERE inline_work_output >= 0 AND thread_id = ${forkedFrom.threadId}
                    AND ordinal <= COALESCE(
                      (SELECT ordinal FROM effective_boundary),
                      -1
                    )
                    AND (
                      ${anchorBelongsToSource ? 1 : 0} = 0
                      OR ordinal <= COALESCE(
                        (SELECT ordinal FROM orchestration_v2_projection_turn_items
                         WHERE thread_id = ${forkedFrom.threadId}
                           AND turn_item_id = ${historyAnchor?.itemId ?? null}
                         LIMIT 1),
                        (SELECT ordinal FROM effective_boundary),
                        -1
                      )
                    )
                  ORDER BY ordinal DESC, turn_item_id DESC
                  LIMIT 1
                `;
          const anchor = rows[0]?.turn_item_id;
          const anchorIsInDescendant =
            historyAnchor !== undefined &&
            historyAnchor.threadId !== threadId &&
            historyAnchor.threadId !== forkedFrom.threadId;
          sourceWindow = {
            rowLimit: window.rowLimit,
            userTurnLimit: window.userTurnLimit,
            deferWork: window.deferWork,
            requiredRunId: forkedFrom.runId,
            forkRunIdsJson: yield* encodeForkRunIds(inheritedRunIds),
            suppressLocal: anchor === undefined || anchorIsInDescendant,
            ...(anchor === undefined || anchorIsInDescendant
              ? {}
              : { anchorItemId: TurnItemId.make(anchor) }),
            ...(historyAnchor === undefined || historyAnchor.threadId === threadId
              ? {}
              : { historyAnchor }),
          };
        }

        // Filled local pages need only the inherited count for cursor positions.
        // Run-forked parents still need the recursive read to include their ancestry.
        if (
          window?.userTurnLimit !== undefined &&
          window.historyAnchor === undefined &&
          seenThreadIds.size === 0 &&
          sourceWindow !== undefined &&
          localUserTurns >= Math.max(window.userTurnLimit, THREAD_HISTORY_PAGE_POLICY.maxUserTurns)
        ) {
          const inheritedWindowPlan = yield* retainedWindowRows(forkedFrom.threadId, {
            ...sourceWindow,
            rowLimit: sourceWindow.suppressLocal ? 0 : sourceWindow.rowLimit,
          });
          const counted = yield* sql<{ readonly inherited_rows: number | null }>`
            ${inheritedWindowPlan.query}
            SELECT CASE
              WHEN json_extract(source.payload_json, '$.forkedFrom.type') = 'run' THEN NULL
              WHEN NOT EXISTS (
                SELECT 1 FROM orchestration_v2_projection_runs
                WHERE thread_id = source.thread_id AND run_id = ${forkedFrom.runId}
              ) THEN 0
              ELSE (SELECT COUNT(*) FROM retained)
            END AS inherited_rows
            FROM orchestration_v2_projection_threads AS source
            WHERE source.thread_id = ${forkedFrom.threadId}
          `;
          const inheritedRowCount = counted[0]?.inherited_rows ?? null;
          if (inheritedRowCount !== null) {
            return {
              ...projection,
              visibleTurnItems: buildVisibleTurnItems({
                projection,
                sourceProjection: null,
                inheritedRowCount,
              }),
            };
          }
        }

        // A local user turn makes the page take whole turns, up to the turn row limit. The source
        // alone may see one long turn and return only the item row limit, which the page then
        // holds entirely, reporting no older history. Read it until both together reach that limit.
        const sourceProjection = yield* readProjection(
          forkedFrom.threadId,
          new Set([...seenThreadIds, threadId]),
          sourceWindow !== undefined &&
            sourceWindow.userTurnLimit !== undefined &&
            sourceWindow.rowLimit > 0 &&
            localUserTurns > 0
            ? {
                ...sourceWindow,
                rowLimit: Math.max(
                  sourceWindow.rowLimit,
                  THREAD_HISTORY_TURN_SNAPSHOT_ROW_LIMIT - localRows.length,
                ),
              }
            : sourceWindow,
          window === undefined ? inheritedRunIds : undefined,
        );
        return {
          ...projection,
          visibleTurnItems: buildVisibleTurnItems({
            projection,
            sourceProjection,
            inheritedRunIds,
          }),
        };
      },
      (effect, threadId, _seenThreadIds, _window?, _ancestorRunIds?) =>
        effect.pipe(
          Effect.mapError((cause) =>
            isProjectionStoreThreadNotFoundError(cause) || isProjectionStoreReadError(cause)
              ? cause
              : new ProjectionStoreReadError({ threadId, cause }),
          ),
        ),
    );

    // Older servers did not record who asked. Arming the thread again reads that from its runs.
    const mayBeExplicitResume = sql`COALESCE(json_extract(t.payload_json, '$.limitRecovery.explicitResume'), 1) = 1`;

    // The latest run's usage-limit reset is after the run ended.
    const laterReset = sql`COALESCE(julianday(json_extract(item.payload_json, '$.failure.resetAt')) > julianday(COALESCE(r.completed_at, r.requested_at)), 0)`;
    const refusedContinuation = sql`(
      json_extract(r.payload_json, '$.usageLimitContinuationOfRunId') IS NOT NULL AND NOT ${laterReset}
    )`;
    // A refusal that still waits for its source's reset, or for a retry after a backoff.
    const carriesRecovery = sql`(
      (${refusedContinuation}
        OR ABS(julianday(json_extract(item.payload_json, '$.failure.resetAt'))
          - julianday(json_extract(t.payload_json, '$.limitRecovery.resetAt'))) * 86400000 < ${SAME_RESET_MS})
      AND json_extract(t.payload_json, '$.limitRecovery.runId') IS json_extract(r.payload_json, '$.usageLimitContinuationOfRunId')
      AND json_extract(t.payload_json, '$.limitRecovery.autoResume') = 1
    )`;
    // The reset a continuation was sent ahead of: its source's, when still ahead as it ended.
    const standingResetOf = (alias: string) => {
      const run = sql.literal(alias);
      // A damaged row must not abort the statement and lose every other thread's limit.
      const payload = (row: string) =>
        sql.literal(`CASE WHEN json_valid(${row}.payload_json) THEN ${row}.payload_json END`);
      return sql`(
        SELECT CASE WHEN julianday(json_extract(${payload("error")}, '$.failure.resetAt'))
          > julianday(COALESCE(${run}.completed_at, ${run}.requested_at))
          THEN json_extract(${payload("error")}, '$.failure.resetAt') END
        FROM orchestration_v2_projection_runs source
        CROSS JOIN orchestration_v2_projection_turn_items error
          ON error.thread_id = source.thread_id AND error.run_id = source.run_id
          AND error.type = 'error' AND error.status = 'failed'
          AND error.node_id IS json_extract(${payload("source")}, '$.rootNodeId')
        WHERE source.run_id = json_extract(${payload(alias)}, '$.usageLimitContinuationOfRunId')
          AND source.thread_id = t.thread_id
        ORDER BY error.updated_at DESC, error.ordinal DESC, error.turn_item_id DESC
        LIMIT 1
      )`;
    };
    // The refused continuation `from` retried, when it was one too; mirrors usageLimitRecoveryResetAt.
    const refusedSourceOf = (alias: string, from: string) => {
      const run = sql.literal(alias);
      return sql`LEFT JOIN orchestration_v2_projection_runs ${run}
        ON ${run}.run_id = json_extract(${sql.literal(from)}.payload_json, '$.usageLimitContinuationOfRunId')
        AND ${run}.thread_id = t.thread_id
        AND ${run}.status = 'failed'
        AND json_valid(${run}.payload_json)
        AND json_extract(${run}.payload_json, '$.usageLimitContinuationOfRunId') IS NOT NULL
        AND COALESCE((
          SELECT CASE WHEN json_valid(error.payload_json) THEN
            json_extract(error.payload_json, '$.failure.class') = 'usage_limit'
              AND NOT COALESCE(julianday(json_extract(error.payload_json, '$.failure.resetAt'))
                > julianday(COALESCE(${run}.completed_at, ${run}.requested_at)), 0)
            ELSE 0 END
          FROM orchestration_v2_projection_turn_items error
          WHERE error.thread_id = t.thread_id AND error.run_id = ${run}.run_id
            AND error.type = 'error' AND error.status = 'failed'
            AND error.node_id IS json_extract(${run}.payload_json, '$.rootNodeId')
          ORDER BY error.updated_at DESC, error.ordinal DESC, error.turn_item_id DESC
          LIMIT 1
        ), 0)`;
    };

    const unusedLimitRecoveryPaths = sql.literal(unusedThreadPaths(LimitRecoveryThread.fields));
    const damagedHistoryLogged = new Set<string>();
    const getLimitRecoveryCandidates = Effect.fn("ProjectionStore.getLimitRecoveryCandidates")(
      function* (options: Parameters<ProjectionStoreV2Shape["getLimitRecoveryCandidates"]>[0]) {
        // Startup waits for the active limits and does not retry them, so it skips this lookup.
        const standingReset = (alias: string) =>
          options.activeLimitsOnly ? sql`NULL` : standingResetOf(alias);
        const rows = yield* sql<{
          readonly thread_id: string;
          readonly payload_json: string;
          readonly updated_at: string;
          readonly run_id: string;
          readonly completed_at: string | null;
          readonly requested_at: string;
          readonly failure_payload_json: string;
          readonly continuation_of_run_id: string | null;
          readonly refusals: number;
          readonly standing_reset_at: string | null;
          readonly damaged_history: number;
          readonly run_model: string;
          readonly last_error: string | null;
        }>`
          SELECT t.thread_id,
            -- json_remove throws on a corrupt row, which would lose every other thread's limit.
            CASE WHEN json_valid(t.payload_json)
              THEN json_remove(t.payload_json, ${unusedLimitRecoveryPaths})
              ELSE t.payload_json
            END AS payload_json,
            t.updated_at, r.run_id, r.completed_at, r.requested_at,
            json_extract(r.payload_json, '$.modelSelection.model') AS run_model,
            item.payload_json AS failure_payload_json,
            json_extract(r.payload_json, '$.usageLimitContinuationOfRunId') AS continuation_of_run_id,
            CASE WHEN ${refusedContinuation}
              THEN 1 + (c1.run_id IS NOT NULL) + (c2.run_id IS NOT NULL)
              ELSE 0
            END AS refusals,
            ${standingReset("r")} AS standing_reset_at,
            -- Resuming decodes every run and error of the thread, so one damaged row refuses it.
            (
              EXISTS (
                SELECT 1 FROM orchestration_v2_projection_runs damaged
                WHERE damaged.thread_id = t.thread_id AND NOT json_valid(damaged.payload_json)
              ) OR EXISTS (
                SELECT 1 FROM orchestration_v2_projection_turn_items damaged
                WHERE damaged.thread_id = t.thread_id AND damaged.type = 'error'
                  AND NOT json_valid(damaged.payload_json)
              )
            ) AS damaged_history,
            (
              SELECT json_extract(session.payload_json, '$.lastError')
              -- Keep bindings outermost: one provider instance can hold every session.
              FROM orchestration_v2_projection_provider_session_bindings binding
              CROSS JOIN orchestration_v2_projection_provider_sessions session
                ON session.provider_session_id = binding.provider_session_id
              WHERE binding.thread_id = t.thread_id
                AND session.provider_instance_id = t.provider_instance_id
              ORDER BY session.updated_at DESC, session.provider_session_id DESC
              LIMIT 1
            ) AS last_error
          FROM orchestration_v2_projection_threads t
          INNER JOIN orchestration_v2_projection_runs r ON r.run_id = (
            SELECT latest.run_id FROM orchestration_v2_projection_runs latest
            WHERE latest.thread_id = t.thread_id
              AND latest.status <> 'queued'
              AND NOT (
                latest.status = 'cancelled'
                AND json_extract(latest.payload_json, '$.startedAt') IS NULL
              )
            -- latestExecutedRun: the run that ended last (runRanAfter).
            ORDER BY latest.completed_at IS NULL DESC, latest.completed_at DESC,
              latest.ordinal DESC, latest.run_id DESC
            LIMIT 1
          ) AND r.status = 'failed' AND json_valid(r.payload_json)
          INNER JOIN orchestration_v2_projection_turn_items item ON item.turn_item_id = (
            SELECT error.turn_item_id FROM orchestration_v2_projection_turn_items error
            WHERE error.thread_id = t.thread_id AND error.run_id = r.run_id
              AND error.type = 'error' AND error.status = 'failed'
              AND error.node_id IS json_extract(r.payload_json, '$.rootNodeId')
            ORDER BY error.updated_at DESC, error.ordinal DESC, error.turn_item_id DESC
            LIMIT 1
          )
          ${refusedSourceOf("c1", "r")} AND ${standingReset("c1")} IS NULL
          ${refusedSourceOf("c2", "c1")} AND ${standingReset("c2")} IS NULL
          ${refusedSourceOf("c3", "c2")} AND ${standingReset("c3")} IS NULL
          WHERE t.deleted_at IS NULL
            AND ${options.threadId === undefined ? sql`1` : sql`t.thread_id = ${options.threadId}`}
            AND t.provider_instance_id = r.provider_instance_id
            -- The sweep runs every scheduler tick. Without this list the latest-run
            -- lookup above sorts every run of every thread, tens of milliseconds
            -- for one long thread; only threads with a usage-limit failure qualify.
            AND t.thread_id IN (
              SELECT failure.thread_id FROM orchestration_v2_projection_turn_items failure
              -- Spelled as in 099_BackgroundRecoveryIndexes so the partial index serves it.
              WHERE failure.type = 'error' AND failure.status = 'failed'
                AND ${options.threadId === undefined ? sql`1` : sql`failure.thread_id = ${options.threadId}`}
                AND CASE WHEN json_valid(failure.payload_json) THEN
                  json_extract(failure.payload_json, '$.failure.class') = 'usage_limit'
                  ELSE 0 END
            )
            AND json_valid(item.payload_json)
            AND json_extract(item.payload_json, '$.failure.class') = 'usage_limit'
            AND ${
              options.activeLimitsOnly
                ? sql`(julianday(json_extract(item.payload_json, '$.failure.resetAt')) > julianday(${DateTime.formatIso(options.now)})
                  OR (json_extract(item.payload_json, '$.failure.resetAt') IS NULL
                      AND julianday(r.completed_at) > julianday(${DateTime.formatIso(options.now)}, '-7 days')))`
                : sql`(${laterReset} OR (${refusedContinuation} AND c3.run_id IS NULL))
            AND t.archived_at IS NULL
            AND json_extract(t.payload_json, '$.settledOverride') IS NOT 'settled'
            AND json_extract(t.payload_json, '$.handoff.state') IS NOT 'departed'
            AND (
              (
                json_extract(t.payload_json, '$.limitRecovery.runId') IS r.run_id
                AND (
                  json_extract(t.payload_json, '$.limitRecovery.resetAt') IS json_extract(item.payload_json, '$.failure.resetAt')
                  OR NOT ${laterReset}
                )
                AND json_extract(t.payload_json, '$.limitRecovery.autoResume') = 1
                AND (
                  ${booleanInt(options.includePendingResumes === true)}
                  -- An older server armed it; the sweep keeps it only if the user asked for it.
                  OR (
                    json_extract(t.payload_json, '$.lineage.workflowStep') = 1
                    AND json_extract(t.payload_json, '$.limitRecovery.explicitResume') IS NULL
                  )
                  OR (
                    julianday(json_extract(t.payload_json, '$.limitRecovery.resetAt')) <= julianday(${DateTime.formatIso(options.now)})
                    AND (
                      json_extract(t.payload_json, '$.snoozedUntil') IS NULL
                      OR julianday(json_extract(t.payload_json, '$.snoozedUntil')) <= julianday(${DateTime.formatIso(options.now)})
                    )
                  )
                )
              )
              OR (
                (
                  json_extract(t.payload_json, '$.limitRecovery.runId') IS NOT r.run_id
                  OR (
                    json_extract(t.payload_json, '$.limitRecovery.resetAt') IS NOT json_extract(item.payload_json, '$.failure.resetAt')
                    AND ${laterReset}
                  )
                )
                AND (
                  -- The workflow owns its retries unless the user already chose to resume this run.
                  (${booleanInt(options.autoResume)} AND json_extract(t.payload_json, '$.lineage.workflowStep') IS NOT 1)
                  OR (${booleanInt(options.snooze)} AND julianday(json_extract(item.payload_json, '$.failure.resetAt')) > julianday(${DateTime.formatIso(options.now)}))
                  -- A per-thread resume of the run a refused continuation retries carries over.
                  OR (${carriesRecovery} AND (
                    json_extract(t.payload_json, '$.lineage.workflowStep') IS NOT 1 OR ${mayBeExplicitResume}
                  ))
                )
                -- A subagent of a settled, archived or deleted parent is abandoned work.
                AND ((${carriesRecovery} AND ${mayBeExplicitResume}) OR NOT EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_threads parent
                  WHERE json_extract(t.payload_json, '$.lineage.relationshipToParent') = 'subagent'
                    AND parent.thread_id = json_extract(t.payload_json, '$.lineage.parentThreadId')
                    AND (
                      json_extract(parent.payload_json, '$.settledOverride') = 'settled'
                      OR json_extract(parent.payload_json, '$.archivedAt') IS NOT NULL
                      OR parent.deleted_at IS NOT NULL
                    )
                ))
              )
            )
            AND NOT EXISTS (
              SELECT 1 FROM orchestration_v2_projection_runtime_requests request
              WHERE request.thread_id = t.thread_id AND request.status = 'pending'
            )`
            }
          ORDER BY t.thread_id
        `;
        const candidates: Array<LimitRecoveryRow> = [];
        for (const row of rows) {
          if (!options.activeLimitsOnly && row.damaged_history === 1) {
            if (!damagedHistoryLogged.has(row.thread_id)) {
              damagedHistoryLogged.add(row.thread_id);
              yield* Effect.logWarning("Skipped usage-limit recovery for damaged thread history", {
                threadId: row.thread_id,
              });
            }
            continue;
          }
          // One undecodable thread must not hide the others' limits, or stop the server from starting.
          const decoded = yield* Effect.all([
            decodeLimitRecoveryThreadRow(row),
            decodeTurnItemPayload(row.failure_payload_json),
          ]).pipe(
            Effect.tapError((cause) =>
              Effect.logWarning("Skipped an unreadable thread during usage-limit recovery", {
                threadId: row.thread_id,
                cause,
              }),
            ),
            Effect.option,
          );
          if (Option.isNone(decoded)) continue;
          const [thread, item] = decoded.value;
          const summary = threadErrorSummary(
            item.type === "error" ? item.failure : null,
            row.last_error,
          );
          if (summary.lastErrorClass !== "usage_limit") continue;
          const refusedSource =
            !options.activeLimitsOnly && row.refusals > 0 ? row.continuation_of_run_id : null;
          const repeatsSourceReset =
            row.standing_reset_at !== null &&
            summary.usageLimitResetAt != null &&
            Math.abs(Date.parse(summary.usageLimitResetAt) - Date.parse(row.standing_reset_at)) <
              SAME_RESET_MS;
          candidates.push({
            id: thread.id,
            providerInstanceId: thread.providerInstanceId,
            status: "failed",
            lastErrorClass: summary.lastErrorClass,
            usageLimitResetAt:
              refusedSource !== null
                ? (row.standing_reset_at ??
                  refusedContinuationRetryAt(
                    DateTime.makeUnsafe(row.completed_at ?? row.requested_at),
                    row.refusals,
                  ))
                : summary.usageLimitResetAt,
            ...(row.continuation_of_run_id === null ||
            (refusedSource === null && !repeatsSourceReset)
              ? {}
              : { refusedContinuationOfRunId: RunId.make(row.continuation_of_run_id) }),
            latestRunId: RunId.make(row.run_id),
            ...(row.completed_at === null
              ? { latestRunRequestedAt: DateTime.makeUnsafe(row.requested_at) }
              : {}),
            latestRunModel: row.run_model,
            ...(refusedSource === null ? {} : { refusedWithoutReset: true }),
            latestRunCompletedAt:
              row.completed_at === null ? null : DateTime.makeUnsafe(row.completed_at),
            updatedAt: thread.updatedAt,
            archivedAt: thread.archivedAt,
            settledOverride: thread.settledOverride,
            pendingRuntimeRequest: null,
            limitRecovery: thread.limitRecovery ?? null,
            snoozedUntil: thread.snoozedUntil ?? null,
            lineage: thread.lineage,
          });
        }
        return candidates;
      },
      Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
    );

    const getLimitRecoveryWakeAt = Effect.fn("ProjectionStore.getLimitRecoveryWakeAt")(
      function* (now: DateTime.Utc) {
        const nowIso = DateTime.formatIso(now);
        const rows = yield* sql<{
          readonly reset_ms: number | null;
          readonly snooze_ms: number | null;
        }>`
          SELECT
            MIN(CASE WHEN julianday(reset_at) > julianday(${nowIso})
              THEN (julianday(reset_at) - 2440587.5) * 86400000 END) AS reset_ms,
            MIN(CASE WHEN julianday(snoozed_until) > julianday(${nowIso})
              THEN (julianday(snoozed_until) - 2440587.5) * 86400000 END) AS snooze_ms
          FROM (
            SELECT
              CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.limitRecovery.resetAt') END AS reset_at,
              CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.snoozedUntil') END AS snoozed_until
            FROM orchestration_v2_projection_threads
            WHERE deleted_at IS NULL
              AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.limitRecovery.autoResume') END = 1
          )
        `;
        const wakes = [rows[0]?.reset_ms, rows[0]?.snooze_ms].filter(
          (value): value is number => value != null,
        );
        return wakes.length === 0 ? null : Math.round(Math.min(...wakes));
      },
      Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
    );

    // SQLite needs the full predicate of the partial index even for a single status.
    const recoveryRuns = sql`
      SELECT thread_id, status, payload_json FROM orchestration_v2_projection_runs
        INDEXED BY orchestration_v2_projection_runs_recovery_idx
      WHERE status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
    `;

    // An OR here parses every idle thread's payload. Collect rowids from the two
    // indexes so SQLite reads each matching provider thread once, in table order.
    const pendingProviderThreads = sql`
      SELECT provider_thread_id, thread_id, owner_node_id
      FROM orchestration_v2_projection_provider_threads
      WHERE rowid IN (
        SELECT rowid FROM orchestration_v2_projection_provider_threads
          INDEXED BY orchestration_v2_projection_provider_threads_instance_status_idx
        WHERE status = 'active'
        UNION ALL
        SELECT rowid FROM orchestration_v2_projection_provider_threads
          INDEXED BY orchestration_v2_projection_provider_threads_pending_tasks_idx
        WHERE ${providerThreadHasPendingBackgroundTasks}
      )
    `;

    const getRecoveryThreadIds = Effect.fn("ProjectionStore.getRecoveryThreadIds")(
      function* (
        kind: ProjectionRecoveryKind,
        projects?: {
          readonly include?: ReadonlyArray<string>;
          readonly exclude?: ReadonlyArray<string>;
        },
      ) {
        // The outer IN deduplicates candidates before ordering threads for recovery.
        const candidates = (() => {
          switch (kind) {
            case "queued-runs":
              return sql`
                SELECT thread_id FROM (${recoveryRuns}) AS queued
                WHERE status = 'queued'
                  AND NOT EXISTS (
                    SELECT 1 FROM orchestration_v2_projection_runs AS active
                    WHERE active.thread_id = queued.thread_id
                      AND active.status IN ('preparing', 'starting', 'running', 'waiting')
                  )
              `;
            case "unread-steers":
              return sql`
                SELECT item.thread_id
                FROM orchestration_v2_projection_turn_items AS item
                  INDEXED BY orchestration_v2_projection_turn_items_thread_type_idx
                JOIN orchestration_v2_projection_runs AS run ON run.run_id = item.run_id
                WHERE item.thread_id IN (
                  -- Probe once per thread. A todo list can stay running after its run ends.
                  SELECT DISTINCT thread_id FROM orchestration_v2_projection_turn_items
                    INDEXED BY orchestration_v2_projection_turn_items_active_ordinal_idx
                  WHERE status IN ('pending', 'running', 'waiting')
                )
                  AND item.type IN ('user_message', 'notification') AND item.status = 'pending'
                  AND run.status IN ('completed', 'interrupted', 'failed', 'cancelled')
                  AND CASE WHEN json_valid(item.payload_json)
                    THEN (item.type = 'user_message' AND json_extract(item.payload_json, '$.inputIntent') IN ('steer', 'promoted_queued_to_steer'))
                      OR (item.type = 'notification' AND json_extract(item.payload_json, '$.source.kind') = 'system' AND json_extract(item.payload_json, '$.source.launchedThreadId') IS NOT NULL)
                      OR (item.type = 'notification' AND json_extract(item.payload_json, '$.source.kind') = 'delegated_task' AND json_extract(item.payload_json, '$.outcome') <> 'updated')
                    ELSE 0 END
              `;
            case "delegated-completions":
              return sql`
                SELECT thread_id FROM orchestration_v2_projection_runs
                WHERE CASE WHEN json_valid(payload_json)
                  THEN json_type(payload_json, '$.delegatedCompletion.delivery') = 'object'
                  ELSE 0 END
              `;
            case "subagent-results":
              return sql`
                SELECT child.thread_id FROM orchestration_v2_projection_threads AS child
                  INDEXED BY orchestration_v2_projection_threads_subagent_result_idx
                WHERE CASE WHEN json_valid(child.payload_json) THEN
                  json_extract(child.payload_json, '$.lineage.relationshipToParent') = 'subagent'
                  AND json_extract(child.payload_json, '$.lineage.parentThreadId') IS NOT NULL
                  AND json_extract(child.payload_json, '$.forkedFrom.type') = 'node'
                  ELSE 0 END
                  -- A follow-up can still need a result after the original transfer.
                  AND (EXISTS (
                    SELECT 1 FROM orchestration_v2_projection_runs AS requested
                      INDEXED BY orchestration_v2_projection_runs_delegated_task_idx
                    JOIN orchestration_v2_projection_subagents AS task
                      ON task.subagent_id = json_extract(requested.payload_json, '$.delegatedTaskId')
                    WHERE requested.thread_id = child.thread_id
                      AND json_valid(requested.payload_json)
                      AND json_extract(requested.payload_json, '$.delegatedTaskId') IS NOT NULL
                      AND requested.status IN ('completed', 'interrupted', 'failed', 'cancelled', 'rolled_back')
                      AND task.child_thread_id = child.thread_id
                      AND CASE WHEN json_valid(task.payload_json)
                        THEN json_extract(task.payload_json, '$.origin') = 'app_owned'
                          AND json_extract(task.payload_json, '$.result') IS NULL
                        ELSE 0 END
                  ) OR (
                    -- Check the transfer first so delivered tasks need no latest-run lookup.
                    NOT EXISTS (
                      SELECT 1 FROM orchestration_v2_projection_context_transfers
                      WHERE source_thread_id = child.thread_id
                        AND target_thread_id = json_extract(child.payload_json, '$.lineage.parentThreadId')
                        AND type = 'subagent_result'
                    )
                    AND (SELECT status FROM orchestration_v2_projection_runs
                         WHERE thread_id = child.thread_id
                           AND NOT (status = 'queued' AND CASE WHEN json_valid(payload_json)
                             THEN json_extract(payload_json, '$.queueHeld') IS 1
                             ELSE 0 END)
                         ORDER BY ordinal DESC LIMIT 1
                    ) IN ('completed', 'interrupted', 'failed', 'cancelled', 'rolled_back')
                  ))
                UNION
                -- A thread a captain took over was not started for a task, so only its runs name them.
                SELECT requested.thread_id FROM orchestration_v2_projection_runs AS requested
                  INDEXED BY orchestration_v2_projection_runs_delegated_task_idx
                JOIN orchestration_v2_projection_subagents AS task
                  ON task.subagent_id = json_extract(requested.payload_json, '$.delegatedTaskId')
                JOIN orchestration_v2_projection_threads AS child
                  ON child.thread_id = requested.thread_id
                WHERE json_valid(requested.payload_json)
                  AND json_extract(requested.payload_json, '$.delegatedTaskId') IS NOT NULL
                  AND requested.status IN ('completed', 'interrupted', 'failed', 'cancelled', 'rolled_back')
                  AND task.child_thread_id = requested.thread_id
                  AND CASE WHEN json_valid(task.payload_json)
                    THEN json_extract(task.payload_json, '$.completedAt') IS NULL
                    ELSE 0 END
                  AND CASE WHEN json_valid(child.payload_json)
                    THEN json_type(child.payload_json, '$.takenOver') = 'object'
                    ELSE 0 END
              `;
            case "restart-continuations":
              return sql`
                -- Both bound and detached sessions need the same list of open work.
                WITH pending_work AS MATERIALIZED (
                  SELECT thread_id FROM (${pendingProviderThreads})
                  UNION ALL
                  SELECT thread_id FROM orchestration_v2_projection_turn_items
                    INDEXED BY orchestration_v2_projection_turn_items_active_ordinal_idx
                  WHERE type IN ('command_execution', 'dynamic_tool', 'subagent')
                    AND status IN ('pending', 'running', 'waiting')
                )
                SELECT thread_id FROM (
                  SELECT bindings.thread_id
                  FROM orchestration_v2_projection_provider_sessions AS sessions
                  JOIN orchestration_v2_projection_provider_session_bindings AS bindings
                    ON bindings.provider_session_id = sessions.provider_session_id
                  WHERE sessions.status NOT IN ('stopped', 'error')
                  UNION ALL
                  SELECT thread_id FROM orchestration_v2_projection_provider_sessions AS sessions
                  WHERE status NOT IN ('stopped', 'error') AND thread_id IS NOT NULL
                    AND NOT EXISTS (
                      SELECT 1 FROM orchestration_v2_projection_provider_session_bindings AS bindings
                      WHERE bindings.provider_session_id = sessions.provider_session_id
                    )
                )
                WHERE thread_id IN (SELECT thread_id FROM pending_work)
                UNION ALL
                SELECT thread_id FROM (${recoveryRuns})
                WHERE status = 'starting'
                  AND CASE WHEN json_valid(payload_json)
                    THEN json_extract(payload_json, '$.restartContinuationOfRunId') IS NOT NULL
                    ELSE 0 END
              `;
            case "runtime":
              return sql`
                WITH pending_provider_threads AS MATERIALIZED (${pendingProviderThreads}),
                pending_sessions AS MATERIALIZED (
                  SELECT provider_session_id, thread_id, status
                  FROM orchestration_v2_projection_provider_sessions
                  WHERE rowid IN (
                    SELECT rowid FROM orchestration_v2_projection_provider_sessions
                      INDEXED BY orchestration_v2_projection_provider_sessions_instance_status_idx
                    WHERE status <> 'stopped'
                  )
                    AND (status <> 'error' OR CASE WHEN json_valid(payload_json)
                      THEN json_array_length(payload_json, '$.extensionStatuses') > 0
                      ELSE 0 END)
                )
                SELECT thread_id FROM (${recoveryRuns})
                -- A held queue already went through recovery.
                WHERE status <> 'queued' OR CASE WHEN json_valid(payload_json)
                  THEN json_extract(payload_json, '$.queueHeld') IS NOT 1
                  ELSE 1 END
                UNION ALL
                SELECT thread_id FROM orchestration_v2_projection_runtime_requests
                WHERE status = 'pending'
                UNION ALL
                -- One bound thread stops the session. The other queries pick up
                -- bound threads with work and leave idle siblings alone.
                SELECT (
                  SELECT bindings.thread_id
                  FROM orchestration_v2_projection_provider_session_bindings AS bindings
                  JOIN orchestration_v2_projection_threads AS threads
                    ON threads.thread_id = bindings.thread_id
                  WHERE bindings.provider_session_id = sessions.provider_session_id
                    AND threads.deleted_at IS NULL
                  ORDER BY bindings.thread_id LIMIT 1
                )
                FROM pending_sessions AS sessions
                UNION ALL
                -- A detach drops the binding but keeps the session's status.
                SELECT sessions.thread_id
                FROM pending_sessions AS sessions
                WHERE sessions.status <> 'error'
                  AND sessions.thread_id IS NOT NULL
                  AND NOT EXISTS (
                    SELECT 1 FROM orchestration_v2_projection_provider_session_bindings AS bindings
                    WHERE bindings.provider_session_id = sessions.provider_session_id
                  )
                UNION ALL
                SELECT thread_id FROM pending_provider_threads
                UNION ALL
                SELECT nodes.thread_id FROM pending_provider_threads
                CROSS JOIN orchestration_v2_projection_nodes AS nodes
                  ON nodes.node_id = pending_provider_threads.owner_node_id
                UNION ALL
                SELECT subagents.thread_id FROM pending_provider_threads
                CROSS JOIN orchestration_v2_projection_subagents AS subagents
                  INDEXED BY orchestration_v2_projection_subagents_provider_thread_idx
                  ON subagents.provider_thread_id = pending_provider_threads.provider_thread_id
                -- A delegated task's provider thread belongs to its child thread.
                WHERE subagents.origin = 'provider_native'
                UNION ALL
                -- Check child membership once per live thread before reading its root nodes.
                SELECT live.thread_id FROM (
                  SELECT DISTINCT thread_id FROM orchestration_v2_projection_nodes
                    ${LIVE_NODES_INDEX}
                  WHERE status IN ('pending', 'starting', 'running', 'waiting')
                ) AS live
                WHERE EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_subagents AS task
                  WHERE task.child_thread_id = live.thread_id
                )
                  AND EXISTS (
                    SELECT 1 FROM orchestration_v2_projection_nodes AS node
                      ${LIVE_NODES_INDEX}
                    WHERE node.thread_id = live.thread_id
                      AND node.status IN ('pending', 'starting', 'running', 'waiting')
                      AND node.run_id IS NULL
                      AND node.kind = 'root_turn'
                  )
                UNION ALL
                -- No native subagent outlives the provider process that ran it.
                SELECT thread_id FROM orchestration_v2_projection_subagents
                  INDEXED BY orchestration_v2_projection_subagents_settled_idx
                WHERE origin = 'provider_native'
                  AND status IN ('pending', 'running', 'waiting')
                UNION ALL
                SELECT item.thread_id FROM orchestration_v2_projection_turn_items AS item
                WHERE NOT EXISTS (
                    SELECT 1 FROM orchestration_v2_projection_runs AS run
                    WHERE run.run_id = item.run_id AND run.status = 'rolled_back'
                  )
                  AND type IN ('command_execution', 'dynamic_tool', 'subagent')
                  AND status IN ('pending', 'running', 'waiting')
                UNION ALL
                SELECT thread_id FROM orchestration_v2_effect_outbox
                WHERE status IN ('pending', 'running')
              `;
          }
        })();
        const rows = yield* sql<{ readonly thread_id: string }>`
          SELECT thread_id FROM orchestration_v2_projection_threads
          WHERE deleted_at IS NULL
            AND thread_id IN (${candidates})
            ${projects?.include === undefined ? sql`` : sql`AND project_id IN (SELECT value FROM json_each(${encodeIdList(projects.include)}))`}
            ${projects?.exclude === undefined ? sql`` : sql`AND project_id NOT IN (SELECT value FROM json_each(${encodeIdList(projects.exclude)}))`}
            ${kind === "queued-runs" ? sql`AND archived_at IS NULL` : sql``}
          ORDER BY updated_at ASC, thread_id ASC
        `;
        return rows.map((row) => ThreadId.make(row.thread_id));
      },
      Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
    );

    const endDeletedThreadProviderWork = Effect.gen(function* () {
      const deletedAt = (table: string) => sql`(
        SELECT deleted_at FROM orchestration_v2_projection_threads AS owner
        WHERE owner.thread_id = ${sql(table)}.thread_id
      )`;
      const turnEndedAt = deletedAt("orchestration_v2_projection_provider_turns");
      yield* sql`
        UPDATE orchestration_v2_projection_provider_turns
          INDEXED BY orchestration_v2_projection_provider_turns_live_idx
        SET status = 'cancelled',
          completed_at = ${turnEndedAt},
          payload_json = json_set(
            payload_json, '$.status', 'cancelled', '$.completedAt', ${turnEndedAt}
          )
        -- The partial index needs its own WHERE term. json_set throws on a payload that is not
        -- JSON, which would undo the whole cleanup.
        WHERE status IN ('starting', 'running', 'waiting') AND ${turnEndedAt} IS NOT NULL
          AND json_valid(payload_json)
      `;
      yield* sql`
        UPDATE orchestration_v2_projection_provider_threads
          INDEXED BY orchestration_v2_projection_provider_threads_instance_status_idx
        SET status = 'idle', payload_json = json_set(payload_json, '$.status', 'idle')
        WHERE status = 'active'
          AND ${deletedAt("orchestration_v2_projection_provider_threads")} IS NOT NULL
          AND json_valid(payload_json)
      `;
      yield* sql`
        UPDATE orchestration_v2_projection_provider_sessions
          INDEXED BY orchestration_v2_projection_provider_sessions_instance_status_idx
        SET status = 'stopped', payload_json = json_set(payload_json, '$.status', 'stopped')
        WHERE status NOT IN ('stopped', 'error')
          AND ${deletedAt("orchestration_v2_projection_provider_sessions")} IS NOT NULL
          AND json_valid(payload_json)
      `;
    }).pipe(
      sql.withTransaction,
      Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
      Effect.withSpan("ProjectionStore.endDeletedThreadProviderWork"),
    );

    const getUnreadableThreadIds = Effect.fn("ProjectionStore.getUnreadableThreadIds")(
      function* () {
        const actualThreadIds = new Set<ThreadId>();
        const unreadable = new Set<ThreadId>();
        const forkChildren = new Map<ThreadId, Array<ThreadId>>();
        const tables: ReadonlyArray<{
          readonly name: string;
          readonly id: string;
          readonly decode: (payload: string, entityId: string) => Effect.Effect<unknown, unknown>;
        }> = [
          {
            name: "threads",
            id: "thread_id",
            decode: (payload: string, entityId: string) =>
              decodeThreadPayload(payload).pipe(
                Effect.tap((thread) =>
                  Effect.sync(() => {
                    if (thread.forkedFrom?.type !== "run") return;
                    const sourceId = thread.forkedFrom.threadId;
                    const children = forkChildren.get(sourceId) ?? [];
                    children.push(ThreadId.make(entityId));
                    forkChildren.set(sourceId, children);
                  }),
                ),
              ),
          },
          { name: "runs", id: "run_id", decode: (payload) => decodeRunPayload(payload) },
          {
            name: "run_attempts",
            id: "attempt_id",
            decode: (payload) => decodeRunAttemptPayload(payload),
          },
          { name: "nodes", id: "node_id", decode: (payload) => decodeNodePayload(payload) },
          {
            name: "subagents",
            id: "subagent_id",
            decode: (payload) => decodeSubagentPayload(payload),
          },
          {
            name: "provider_sessions",
            id: "provider_session_id",
            decode: (payload) => decodeProviderSessionPayload(payload),
          },
          {
            name: "provider_threads",
            id: "provider_thread_id",
            decode: (payload) => decodeProviderThreadPayload(payload),
          },
          {
            name: "provider_turns",
            id: "provider_turn_id",
            decode: (payload) => decodeProviderTurnPayload(payload),
          },
          {
            name: "runtime_requests",
            id: "runtime_request_id",
            decode: (payload) => decodeRuntimeRequestPayload(payload),
          },
          {
            name: "messages",
            id: "message_id",
            decode: (payload) => decodeMessagePayload(payload),
          },
          { name: "plans", id: "plan_id", decode: (payload) => decodePlanJson(payload) },
          {
            name: "turn_items",
            id: "turn_item_id",
            decode: (payload) => decodeTurnItemPayload(payload),
          },
          {
            name: "checkpoint_scopes",
            id: "scope_id",
            decode: (payload) => decodeCheckpointScopePayload(payload),
          },
          {
            name: "checkpoints",
            id: "checkpoint_id",
            decode: (payload) => decodeCheckpointPayload(payload),
          },
          {
            name: "context_handoffs",
            id: "context_handoff_id",
            decode: (payload) => decodeContextHandoffPayload(payload),
          },
          {
            name: "context_transfers",
            id: "context_transfer_id",
            decode: (payload) => decodeContextTransferPayload(payload),
          },
        ];
        const pageSize = 500;
        for (const table of tables) {
          let afterRowId = 0;
          while (true) {
            const rows = yield* sql<{
              readonly row_id: number;
              readonly entity_id: string;
              readonly thread_id: string | null;
              readonly target_thread_id: string | null;
              readonly payload_json: string;
            }>`
              SELECT rowid AS row_id, ${sql(table.id)} AS entity_id,
                ${sql(table.name === "context_transfers" ? "source_thread_id" : "thread_id")} AS thread_id,
                ${table.name === "context_transfers" ? sql`target_thread_id` : sql`NULL`} AS target_thread_id,
                payload_json
              FROM ${sql(`orchestration_v2_projection_${table.name}`)}
              WHERE rowid > ${afterRowId}
              ORDER BY rowid ASC LIMIT ${pageSize}
            `;
            for (const row of rows) {
              if (table.name === "threads") actualThreadIds.add(ThreadId.make(row.entity_id));
              const decoded = yield* Effect.exit(
                Effect.suspend(() => table.decode(row.payload_json, row.entity_id)),
              );
              if (decoded._tag === "Success") continue;
              if (table.name === "provider_sessions") {
                const bindings = yield* sql<{ readonly thread_id: string }>`
                  SELECT thread_id FROM orchestration_v2_projection_provider_session_bindings
                  WHERE provider_session_id = ${row.entity_id}
                `;
                for (const binding of bindings) unreadable.add(ThreadId.make(binding.thread_id));
              } else {
                if (row.thread_id !== null) unreadable.add(ThreadId.make(row.thread_id));
                if (row.target_thread_id !== null)
                  unreadable.add(ThreadId.make(row.target_thread_id));
              }
              if (table.name === "provider_threads") {
                const owners = yield* sql<{ readonly thread_id: string }>`
                  SELECT thread_id FROM orchestration_v2_projection_nodes
                  WHERE node_id = (
                    SELECT owner_node_id FROM orchestration_v2_projection_provider_threads
                    WHERE provider_thread_id = ${row.entity_id}
                  )
                  UNION
                  SELECT thread_id FROM orchestration_v2_projection_subagents
                  WHERE provider_thread_id = ${row.entity_id}
                `;
                for (const owner of owners) unreadable.add(ThreadId.make(owner.thread_id));
              }
            }
            if (rows.length < pageSize) break;
            afterRowId = rows[rows.length - 1]!.row_id;
            yield* Effect.yieldNow;
          }
        }
        const pending = [
          ...unreadable,
          ...[...forkChildren.keys()].filter((sourceId) => !actualThreadIds.has(sourceId)),
        ];
        for (let index = 0; index < pending.length; index += 1) {
          for (const childId of forkChildren.get(pending[index]!) ?? []) {
            if (unreadable.has(childId)) continue;
            unreadable.add(childId);
            pending.push(childId);
          }
        }
        return [...unreadable].filter((threadId) => actualThreadIds.has(threadId)).sort();
      },
      Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
    );

    // Each turn start on a long thread decodes the same run rows again. Recent reads' rows stay
    // decoded by their exact JSON, so only new or changed rows decode; bounded to cap memory.
    // Each read refreshes only its first 1024 rows, so a longer thread cannot evict its own hits.
    const reuseTurnStartRows = <A, E>(decode: (json: string) => Effect.Effect<A, E>) => {
      const cached = new Map<string, A>();
      const read = (json: string): Effect.Effect<A, E> => {
        const decoded = cached.get(json);
        return decoded === undefined ? decode(json) : Effect.succeed(decoded);
      };
      return (threadId: ThreadId) => (rows: ReadonlyArray<PayloadRow>) =>
        Effect.map(decodeRows(read, threadId)(rows), (values) => {
          for (const [index, row] of rows.slice(0, 1024).entries()) {
            if (row.payload_json.length > 2048) continue;
            cached.delete(row.payload_json);
            cached.set(row.payload_json, values[index]!);
          }
          for (const json of cached.keys()) {
            if (cached.size <= 1024) break;
            cached.delete(json);
          }
          return values;
        });
    };
    const decodeStartRun = reuseTurnStartRows(decodeRunPayload);
    const decodeStartAttempt = reuseTurnStartRows(decodeRunAttemptPayload);
    const decodeStartTurn = reuseTurnStartRows(decodeProviderTurnPayload);

    const turnStartRecords = Effect.fn("ProjectionStore.turnStartRecords")(function* (
      threadId: ThreadId,
      runId: RunId,
      providerThread: OrchestrationV2ProviderThread | undefined,
      handoffs: OrchestrationV2ThreadProjection["contextHandoffs"],
    ) {
      const providerId = providerThread?.id;
      const nativeId = providerThread?.nativeThreadRef?.nativeId;
      const bounded = providerThread !== undefined && providerId !== undefined && nativeId != null;
      if (!bounded) {
        // Unlike the bounded queries below, none of these needs another's rows.
        const [runRows, attemptRows, providerTurnRows] = yield* Effect.all(
          [
            sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_runs
              WHERE thread_id = ${threadId}
              ORDER BY ordinal ASC
            `,
            sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_run_attempts
              WHERE thread_id = ${threadId}
              ORDER BY run_id ASC, attempt_ordinal ASC
            `,
            sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_provider_turns
              WHERE thread_id = ${threadId}
              ORDER BY provider_thread_id ASC, ordinal ASC
            `,
          ],
          { concurrency: "unbounded" },
        );
        const runs = yield* decodeStartRun(threadId)(runRows);
        const attempts = yield* decodeStartAttempt(threadId)(attemptRows);
        const providerTurns = yield* decodeStartTurn(threadId)(providerTurnRows);
        return { runs, attempts, providerTurns, omittedCompletedRuns: false };
      }
      const runs = yield* sql<PayloadRow>`
        SELECT payload_json FROM orchestration_v2_projection_runs
        WHERE +thread_id = ${threadId}
        AND run_id IN (
          SELECT run_id FROM orchestration_v2_projection_runs
            INDEXED BY orchestration_v2_projection_runs_turn_start_idx
          WHERE thread_id = ${threadId} AND ${turnStartExceptions}
          UNION ALL SELECT ${runId}
          UNION ALL SELECT value FROM json_each(${encodeIdList(handoffs.map((handoff) => handoff.targetRunId))})
          UNION ALL
          SELECT run_id FROM orchestration_v2_projection_runs
          WHERE thread_id = ${threadId} AND ordinal = ${(providerThread.firstRunOrdinal ?? 0) - 1}
          UNION ALL
          SELECT run_id FROM (
            SELECT run_id FROM orchestration_v2_projection_runs
              INDEXED BY orchestration_v2_projection_runs_thread_ordinal_idx
            WHERE thread_id = ${threadId} AND status = 'completed'
            ORDER BY ordinal DESC LIMIT 1
          )
          UNION ALL
          SELECT run_id FROM (
            SELECT run_id FROM orchestration_v2_projection_runs
              INDEXED BY orchestration_v2_projection_runs_last_executed_idx
            WHERE thread_id = ${threadId} AND status <> 'queued'
              AND NOT (status = 'cancelled' AND json_extract(payload_json, '$.startedAt') IS NULL)
              AND status = 'completed'
            ORDER BY completed_at IS NULL DESC, completed_at DESC, ordinal DESC, run_id DESC LIMIT 1
          )
          UNION ALL
          SELECT run_id FROM (
            SELECT attempt.run_id FROM orchestration_v2_projection_provider_turns AS turn
              INDEXED BY orchestration_v2_projection_provider_turns_usage_idx
            CROSS JOIN orchestration_v2_projection_run_attempts AS attempt ON attempt.attempt_id = turn.run_attempt_id
            CROSS JOIN orchestration_v2_projection_runs AS source ON source.run_id = attempt.run_id
            WHERE EXISTS (
                SELECT 1 FROM orchestration_v2_projection_run_attempts AS latest_attempt
                WHERE latest_attempt.attempt_id = (
                  SELECT json_extract(payload_json, '$.activeAttemptId')
                  FROM orchestration_v2_projection_runs
                    INDEXED BY orchestration_v2_projection_runs_thread_ordinal_idx
                  WHERE thread_id = ${threadId} AND status = 'completed'
                  ORDER BY ordinal DESC LIMIT 1
                )
                  AND latest_attempt.provider_thread_id = ${providerId}
                  AND json_extract(latest_attempt.payload_json, '$.nativeThreadId') = ${nativeId}
              )
              AND turn.provider_thread_id = ${providerId} AND json_extract(turn.payload_json, '$.tokenUsage') IS NOT NULL
              AND attempt.provider_thread_id = ${providerId} AND attempt.root_node_id = turn.node_id
              AND json_extract(attempt.payload_json, '$.nativeThreadId') = ${nativeId}
              AND source.status <> 'rolled_back'
            ORDER BY ${sql.literal(PROVIDER_TURN_USAGE_UPDATED_AT.replaceAll("payload_json", "turn.payload_json"))} DESC, turn.ordinal ASC LIMIT 1
          )
        )
        ORDER BY ordinal ASC
      `.pipe(Effect.flatMap(decodeStartRun(threadId)));
      const attempts = yield* sql<PayloadRow>`
        SELECT payload_json FROM orchestration_v2_projection_run_attempts
        WHERE +thread_id = ${threadId}
        AND run_id IN (SELECT value FROM json_each(${encodeIdList(runs.map((run) => run.id))}))
        ORDER BY run_id ASC, attempt_ordinal ASC
      `.pipe(Effect.flatMap(decodeStartAttempt(threadId)));
      const providerTurns = yield* sql<PayloadRow>`
        SELECT payload_json FROM orchestration_v2_projection_provider_turns
        WHERE +thread_id = ${threadId}
        AND rowid IN (
          SELECT rowid FROM orchestration_v2_projection_provider_turns
            INDEXED BY orchestration_v2_projection_provider_turns_attempt_idx
          WHERE run_attempt_id IN (SELECT value FROM json_each(${encodeIdList(attempts.map((attempt) => attempt.id))}))
          UNION ALL SELECT rowid FROM (
            SELECT rowid FROM orchestration_v2_projection_provider_turns
            WHERE provider_thread_id = ${providerId} ORDER BY ordinal DESC LIMIT 1
          )
        )
        ORDER BY provider_thread_id ASC, ordinal ASC
      `.pipe(Effect.flatMap(decodeStartTurn(threadId)));
      return { runs, attempts, providerTurns, omittedCompletedRuns: true };
    });

    const getTurnStartContext: ProjectionStoreV2Shape["getTurnStartContext"] = (threadId, runId) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            // Each await costs a turn of the event loop, so independent reads go to the worker together.
            const [
              thread,
              nodes,
              routableSubagents,
              providerThreads,
              contextTransfers,
              currentRunTurnItems,
              [current],
              providerSessions,
              deferred,
              conversation,
            ] = yield* Effect.all(
              [
                getThread(threadId),
                sql<PayloadRow>`
                  SELECT payload_json FROM orchestration_v2_projection_nodes
                  -- Look up the root node by key, not every node in the thread.
                  INDEXED BY sqlite_autoindex_orchestration_v2_projection_nodes_1
                  WHERE thread_id = ${threadId} AND node_id IN (SELECT json_extract(payload_json, '$.rootNodeId') FROM orchestration_v2_projection_runs WHERE thread_id = ${threadId} AND run_id = ${runId}) ORDER BY node_id ASC
                `.pipe(Effect.flatMap(decodeRows(decodeNodePayload, threadId))),
                // Only the completed provider-native ones are routed, and routing only needs their IDs.
                // A child that another call still runs belongs to the run that made that call.
                sql`
                  SELECT child_thread_id AS "childThreadId", provider_thread_id AS "providerThreadId"
                  FROM orchestration_v2_projection_subagents INDEXED BY orchestration_v2_projection_subagents_routable_idx
                  WHERE thread_id = ${threadId} AND origin = 'provider_native' AND status = 'completed'
                    AND (child_thread_id IS NULL OR child_thread_id NOT IN (
                      SELECT child_thread_id
                      FROM orchestration_v2_projection_subagents INDEXED BY orchestration_v2_projection_subagents_running_native_idx
                      WHERE thread_id = ${threadId} AND origin = 'provider_native' AND status = 'running'
                        AND child_thread_id IS NOT NULL
                    ))
                  ORDER BY subagent_id ASC
                `.pipe(Effect.flatMap(decodeRoutableSubagents)),
                sql<PayloadRow>`
                  SELECT payload_json FROM orchestration_v2_projection_provider_threads
                  WHERE thread_id = ${threadId} ORDER BY COALESCE(first_run_ordinal, 0), provider_thread_id ASC
                `.pipe(Effect.flatMap(decodeRows(decodeProviderThreadPayload, threadId))),
                // The fork into this thread and the transfers its handoffs came from, not the thousands of delegated results.
                sql<PayloadRow>`
                  SELECT payload_json FROM orchestration_v2_projection_context_transfers
                  WHERE (target_thread_id = ${threadId} AND type = 'fork')
                    OR context_transfer_id IN (
                      SELECT json_extract(payload_json, '$.transferId')
                      FROM orchestration_v2_projection_context_handoffs WHERE thread_id = ${threadId}
                    )
                  ORDER BY rowid ASC
                `.pipe(Effect.flatMap(decodeRows(decodeContextTransferPayload, threadId))),
                sql<PayloadRow>`
                  SELECT payload_json FROM orchestration_v2_projection_turn_items
                  -- Look up one run's items by key, not by walking the thread's whole history in ordinal order.
                  INDEXED BY orchestration_v2_projection_turn_items_fold_run_idx
                  WHERE inline_work_output >= 0 AND thread_id = ${threadId} AND run_id = ${runId} ORDER BY ordinal ASC, turn_item_id ASC
                `.pipe(Effect.flatMap(decodeRows(decodeTurnItemPayload, threadId))),
                sql<{ provider_thread_id: string | null }>`
                  SELECT provider_thread_id FROM orchestration_v2_projection_runs
                  WHERE run_id = ${runId} AND +thread_id = ${threadId}
                `,
                sql<PayloadRow>`
                  SELECT sessions.payload_json FROM orchestration_v2_projection_provider_sessions AS sessions
                  INNER JOIN orchestration_v2_projection_provider_session_bindings AS bindings
                    ON bindings.provider_session_id = sessions.provider_session_id
                  WHERE bindings.thread_id = ${threadId}
                  ORDER BY sessions.updated_at ASC, sessions.provider_session_id ASC
                `.pipe(Effect.flatMap(decodeRows(decodeProviderSessionPayload, threadId))),
                sql<PayloadRow>`
                  SELECT payload_json FROM orchestration_v2_projection_messages
                  INDEXED BY orchestration_v2_projection_messages_deferred_command_idx
                  WHERE thread_id = ${threadId} AND ${sql.literal(DEFERRED_COMMAND_MESSAGE_CONDITION)}
                  ORDER BY created_at ASC, message_id ASC
                `.pipe(Effect.flatMap(decodeRows(decodeMessagePayload, threadId))),
                sql<{ present: number }>`
                  SELECT EXISTS(
                    SELECT 1 FROM orchestration_v2_projection_messages
                    WHERE thread_id = ${threadId} AND role = 'user'
                        AND (lower(trim(json_extract(payload_json, '$.text'), ${JAVASCRIPT_TRIM_WHITESPACE})) <> '/compact'
                          OR json_array_length(payload_json, '$.attachments') > 0)
                  ) AS present
                `,
              ],
              { concurrency: "unbounded" },
            );
            const providerThread = providerThreads.find(
              (candidate) => candidate.id === current?.provider_thread_id,
            );
            // A long thread's handoffs list megabytes of omitted item IDs. Cut them in SQLite unless this
            // start can deliver the handoff, count it as covered or write it back: a rewind resends fork
            // history on any provider thread, and settling a cut turn rewrites what its session took.
            const [checkpointScopes, contextHandoffs] = yield* Effect.all(
              [
                sql<PayloadRow>`
                  SELECT payload_json FROM orchestration_v2_projection_checkpoint_scopes
                  WHERE thread_id = ${threadId} AND scope_id IN ${sql.in(nodes.flatMap((node) => (node.checkpointScopeId === null ? [] : [node.checkpointScopeId])))} ORDER BY ordinal_within_parent ASC, scope_id ASC
                `.pipe(Effect.flatMap(decodeRows(decodeCheckpointScopePayload, threadId))),
                sql<PayloadRow>`
                  SELECT CASE
                    WHEN target_run_id = ${runId}
                      OR to_provider_thread_id IS ${current?.provider_thread_id ?? null}
                      OR json_type(payload_json, '$.delivery') IS NULL
                      OR json_extract(payload_json, '$.delivery.nativeThreadId') IS ${providerThread?.nativeThreadRef?.nativeId ?? null}
                      OR json_extract(payload_json, '$.transferId') IN (
                        SELECT context_transfer_id FROM orchestration_v2_projection_context_transfers
                        WHERE target_thread_id = ${threadId} AND type = 'fork'
                      )
                    THEN payload_json
                    ELSE json_remove(payload_json, '$.history.omittedItemIds', '$.delivery.omittedItemIds')
                  END AS payload_json
                  FROM orchestration_v2_projection_context_handoffs
                  WHERE thread_id = ${threadId} ORDER BY rowid ASC
                `.pipe(Effect.flatMap(decodeRows(decodeContextHandoffPayload, threadId))),
              ],
              { concurrency: "unbounded" },
            );
            const recent = yield* turnStartRecords(
              threadId,
              runId,
              providerThread,
              contextHandoffs,
            );
            // A delivered ordinary prompt on this native session subsumes earlier completed
            // prompts for retry, interruption and ordinal decisions. A rewind or an unsent
            // command can expose the earlier history again.
            const last = recent.runs.findLast((source) => source.status === "completed");
            const starting = recent.runs.find((source) => source.id === runId);
            const accepted = recent.attempts.find((source) => source.id === last?.activeAttemptId);
            const lastTurn = recent.providerTurns.findLast(
              (turn) =>
                turn.runAttemptId === accepted?.id &&
                turn.providerThreadId === starting?.providerThreadId,
            );
            // Older versions stored delegated results as handoffs too. Turn starts never deliver those.
            const subagentResultTransferIds = new Set(
              contextTransfers
                .filter((transfer) => transfer.type === "subagent_result")
                .map((transfer) => transfer.id),
            );
            const needsHistory =
              recent.omittedCompletedRuns &&
              last !== undefined &&
              (starting === undefined ||
                starting.ordinal <= last.ordinal ||
                starting.manualContinuationOfRunId !== undefined ||
                last.providerThreadId !== starting.providerThreadId ||
                last.startedAt === null ||
                last.restartContinuationOfRunId !== undefined ||
                accepted?.startedAt == null ||
                accepted.providerThreadId !== starting.providerThreadId ||
                accepted.nativeThreadId !== providerThread?.nativeThreadRef?.nativeId ||
                lastTurn?.status !== "completed" ||
                lastTurn.promptDropped === true ||
                lastTurn.contextDeferred === true ||
                deferred.some(
                  (message) => message.id === last.userMessageId && isSlashCommandMessage(message),
                ) ||
                recent.runs.some(
                  (source) =>
                    (source.status === "rolled_back" && source.ordinal > last.ordinal) ||
                    (source.status === "completed" && runRanAfter(source, last)),
                ) ||
                contextHandoffs.some(
                  (handoff) =>
                    handoff.status === "ready" &&
                    (handoff.targetRunId === runId ||
                      handoff.delivery?.status === "pending" ||
                      ((handoff.toProviderThreadId === starting.providerThreadId ||
                        thread.lineage.sideChat === true) &&
                        handoff.delivery === undefined &&
                        (handoff.transferId == null ||
                          !subagentResultTransferIds.has(handoff.transferId)))),
                ) ||
                thread.pullRequests?.some(
                  (link) =>
                    link.endedWatch?.stoppedAt !== undefined &&
                    Date.parse(link.endedWatch.stoppedAt) >=
                      DateTime.toEpochMillis(last.requestedAt),
                ));
            const { runs, attempts, providerTurns, omittedCompletedRuns } = needsHistory
              ? yield* turnStartRecords(threadId, runId, undefined, contextHandoffs)
              : recent;
            // contextBoundaryOrdinal checks fresh-context prompts to ignore scheduled fresh runs.
            const freshContextRunIds = runs
              .filter((candidate) => candidate.freshContext === true && candidate.id !== runId)
              .map((candidate) => candidate.id);
            const run = runs.find((source) => source.id === runId);
            const unsentSource = unsentManualContinuationSource(run, {
              runs,
              attempts,
              providerTurns,
            });
            const messageIds = [run, unsentSource].flatMap((source) =>
              source === undefined ? [] : [source.userMessageId],
            );
            // Provider wake-ups since the oldest undelivered handoff left it for a later prompt.
            const owedRunIds = new Set(
              contextHandoffs
                .filter(
                  (handoff) =>
                    handoff.status === "ready" &&
                    handoff.delivery === undefined &&
                    handoff.targetRunId !== runId &&
                    (handoff.transferId == null ||
                      !subagentResultTransferIds.has(handoff.transferId)) &&
                    (handoff.toProviderThreadId === run?.providerThreadId ||
                      thread.lineage.sideChat === true),
                )
                .map((handoff) => handoff.targetRunId),
            );
            const owedFrom = runs.findIndex((source) => owedRunIds.has(source.id));
            const owedMessageIds =
              owedFrom < 0 ? [] : runs.slice(owedFrom).map((source) => source.userMessageId);
            const [freshContextPrompts, messages] = yield* Effect.all(
              [
                freshContextRunIds.length === 0
                  ? Effect.succeed([])
                  : readCommandPrompts(threadId, freshContextRunIds),
                sql<PayloadRow>`
                  SELECT payload_json FROM orchestration_v2_projection_messages
                  WHERE +thread_id = ${threadId}
                    AND message_id IN (SELECT value FROM json_each(${encodeIdList([...messageIds, ...owedMessageIds])}))
                    AND (message_id IN ${sql.in(messageIds)}
                      OR (json_extract(payload_json, '$.creationSource') = 'provider'
                        AND json_extract(payload_json, '$.createdBy') = 'agent'))
                `.pipe(Effect.flatMap(decodeRows(decodeMessagePayload, threadId))),
              ],
              { concurrency: "unbounded" },
            );
            const turnItems =
              freshContextPrompts.length === 0
                ? currentRunTurnItems
                : [...currentRunTurnItems, ...freshContextPrompts].toSorted(
                    (left, right) =>
                      left.ordinal - right.ordinal ||
                      (left.id < right.id ? -1 : left.id > right.id ? 1 : 0),
                  );
            const loadedIds = new Set(messages.map((message) => message.id));
            return {
              omittedCompletedRuns,
              hasConversation:
                conversation[0]?.present === 1 ||
                inheritsForkConversation({ thread, contextTransfers, contextHandoffs }),
              thread,
              runs,
              attempts,
              nodes,
              routableSubagents,
              providerSessions,
              providerThreads,
              providerTurns,
              messages: [
                ...deferred.filter((message) => !loadedIds.has(message.id)),
                ...messages,
              ].toSorted(
                (a, b) =>
                  DateTime.Order(a.createdAt, b.createdAt) ||
                  (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
              ),
              checkpointScopes,
              contextHandoffs,
              contextTransfers,
              turnItems,
            };
          }),
        )
        .pipe(
          Effect.mapError((cause) =>
            isProjectionStoreThreadNotFoundError(cause)
              ? cause
              : new ProjectionStoreReadError({ threadId, cause }),
          ),
        );

    // Fetches payloads in key order, in pages of at most 1,024 rows or 4 MiB; one oversized item
    // can occupy a page on its own. Keys with null bytes are visited without a payload. Call inside
    // one transaction so rowids stay stable across pages.
    const visitPayloadPages = Effect.fnUntraced(function* <
      K extends { readonly rowid: number; readonly bytes: number | null },
      E,
    >(
      keys: ReadonlyArray<K>,
      visit: (key: K, payload: string | undefined) => Effect.Effect<void, E>,
      isDone: () => boolean = () => false,
    ) {
      for (let start = 0; start < keys.length && !isDone();) {
        const ids: number[] = [];
        let bytes = 0;
        let end = start;
        while (end < keys.length && end - start < 1024) {
          const key = keys[end]!;
          if (key.bytes !== null) {
            if (ids.length && bytes + key.bytes > 4 * 1024 * 1024) break;
            bytes += key.bytes;
            ids.push(key.rowid);
          }
          end++;
        }
        const rows =
          ids.length === 0
            ? []
            : yield* sql<PayloadRow & { readonly rowid: number }>`
                  SELECT rowid, payload_json FROM orchestration_v2_projection_turn_items
                  WHERE rowid IN (SELECT value FROM json_each(${encodeRowIdList(ids)}))
                `;
        const payloads = new Map(rows.map((row) => [row.rowid, row.payload_json]));
        for (; start < end && !isDone(); start++) {
          const key = keys[start]!;
          yield* visit(key, payloads.get(key.rowid));
        }
      }
    });

    // Sort only keys, never payloads. A single SQLite snapshot keeps rowids stable across pages.
    const visitHistory = Effect.fn("ProjectionStore.visitHistory")(
      function* (
        threadId: ThreadId,
        runIds: ReadonlyArray<RunId | null> | undefined,
        options:
          | { readonly mode: "turn-start" | "all"; readonly isDone?: () => boolean }
          | {
              readonly mode: "switch" | "bounded";
              readonly leaveOut: (
                item: Exclude<ProviderSwitchHistoryItem, OrchestrationV2TurnItem>,
              ) => void;
            },
        visit: (item: OrchestrationV2TurnItem) => void,
      ) {
        const { mode } = options;
        if (mode !== "turn-start") {
          const threads =
            yield* sql`SELECT 1 FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId}`;
          if (!threads.length) return yield* new ProjectionStoreThreadNotFoundError({ threadId });
        }
        if (runIds?.length === 0) return;
        const eligible = sql`type IN ${sql.literal(HANDOFF_HISTORY_ITEM_TYPES_LIST)}`;
        if (!("leaveOut" in options)) {
          const keys = yield* sql<{ readonly rowid: number; readonly bytes: number }>`
            SELECT rowid, octet_length(payload_json) AS bytes
            FROM orchestration_v2_projection_turn_items
              ${mode === "turn-start" && runIds !== undefined && !runIds.includes(null) ? sql`INDEXED BY orchestration_v2_projection_turn_items_fold_run_idx` : sql``}
            WHERE thread_id = ${threadId} AND inline_work_output >= 0
              ${mode === "turn-start" ? sql`AND ${eligible}` : sql``}
              ${runIds === undefined ? sql`` : turnItemRunIdsMatch(threadId, runIds)}
            ORDER BY ${runIds === undefined ? sql`ordinal` : sql`+ordinal`} ASC, turn_item_id ASC
          `;
          return yield* visitPayloadPages(
            keys,
            (_key, payload) => decodeTurnItemPayload(payload).pipe(Effect.map(visit)),
            options.isDone,
          );
        }
        // Even a payload's size costs a table read, so a covering index picks the rows before any
        // is measured. Runs are sought one by one: a walk between two distant runs reads every row
        // in between. Imported rows have no run to seek, and come with most of their thread.
        const seeksRuns = runIds !== undefined && !runIds.includes(null);
        const rows = yield* sql<{
          readonly rowid: number;
          readonly turn_item_id: string;
          readonly run_id: string | null;
          readonly type: string;
          readonly ordinal: number;
          readonly eligible: number;
        }>`
          SELECT rowid, turn_item_id, run_id, type, ordinal,
            ${mode === "switch" ? eligible : sql`1`} AS eligible
          FROM orchestration_v2_projection_turn_items
            ${seeksRuns ? sql`INDEXED BY orchestration_v2_projection_turn_items_fold_run_idx` : sql`INDEXED BY orchestration_v2_projection_turn_items_window_ordinal_idx`}
          WHERE thread_id = ${threadId} AND inline_work_output >= 0
            ${runIds === undefined ? sql`` : sql`AND ${runIdsMatchOnIndex(runIds)}`}
          ORDER BY ordinal ASC, turn_item_id ASC
        `;
        const past = toolRowsPastHandoff(rows);
        const wanted = rows.filter((row) => row.eligible === 1 && !past.has(row));
        const sizes =
          wanted.length === 0
            ? []
            : yield* sql<{ readonly rowid: number; readonly bytes: number }>`
                SELECT rowid, octet_length(payload_json) AS bytes
                FROM orchestration_v2_projection_turn_items
                WHERE rowid IN (SELECT value FROM json_each(${encodeRowIdList(wanted.map((row) => row.rowid))}))
              `;
        const bytes = new Map(sizes.map((row) => [row.rowid, row.bytes]));
        yield* visitPayloadPages(
          rows.map((row) => {
            const key = { ...row, bytes: bytes.get(row.rowid) ?? null };
            return past.has(row) ? { ...key, unread: true } : key;
          }),
          (key, payload) => {
            if (key.bytes !== null) return decodeTurnItemPayload(payload).pipe(Effect.map(visit));
            const id = TurnItemId.make(key.turn_item_id);
            return Effect.sync(() =>
              options.leaveOut(
                "unread" in key
                  ? {
                      id,
                      runId: key.run_id === null ? null : RunId.make(key.run_id),
                      ordinal: key.ordinal,
                      unread: true,
                    }
                  : { id, skipped: true },
              ),
            );
          },
        );
      },
      (effect, threadId) =>
        sql.withTransaction(effect).pipe(Effect.mapError(controlReadError(threadId))),
    );

    const getTurnStartHistory: ProjectionStoreV2Shape["getTurnStartHistory"] = Effect.fn(
      "ProjectionStore.getTurnStartHistory",
    )(function* (threadId, runIds) {
      const items: OrchestrationV2TurnItem[] = [];
      yield* visitHistory(threadId, runIds, { mode: "turn-start" }, (item) =>
        items.push(compactHandoffItem(item)),
      );
      return items;
    });

    const getHandoffItems: ProjectionStoreV2Shape["getHandoffItems"] = Effect.fn(
      "ProjectionStore.getHandoffItems",
    )(function* (threadId, runIds) {
      const items: OrchestrationV2TurnItem[] = [];
      yield* visitHistory(threadId, runIds, { mode: "all" }, (item) =>
        items.push(compactHandoffItem(item)),
      );
      return items;
    });

    const getBoundedHandoffItems: ProjectionStoreV2Shape["getBoundedHandoffItems"] = Effect.fn(
      "ProjectionStore.getBoundedHandoffItems",
    )(function* (threadId, runIds) {
      const items: HandoffHistoryItem[] = [];
      yield* visitHistory(
        threadId,
        runIds,
        {
          mode: "bounded",
          leaveOut: (item) => {
            if ("unread" in item) items.push(item);
          },
        },
        (item) => items.push(compactHandoffItem(item)),
      );
      return items;
    });

    const sumTurnStartHistory: ProjectionStoreV2Shape["sumTurnStartHistory"] = Effect.fn(
      "ProjectionStore.sumTurnStartHistory",
    )(function* (threadId, cost, limit = Number.POSITIVE_INFINITY) {
      let sum = 0;
      yield* visitHistory(
        threadId,
        undefined,
        { mode: "turn-start", isDone: () => sum >= limit },
        (item) => {
          sum += cost(item);
        },
      );
      return sum;
    });

    const getNodeErrorItems: ProjectionStoreV2Shape["getNodeErrorItems"] = Effect.fn(
      "ProjectionStore.getNodeErrorItems",
    )(
      function* (threadId, runId, nodeId) {
        const rows = yield* sql<PayloadRow>`
          SELECT payload_json FROM orchestration_v2_projection_turn_items
            INDEXED BY orchestration_v2_projection_turn_items_fold_run_idx
          WHERE thread_id = ${threadId} AND inline_work_output >= 0 AND type = 'error'
            AND run_id = ${runId} AND node_id IS ${nodeId}
          ORDER BY ordinal ASC, turn_item_id ASC
        `;
        const items = yield* decodeRows(decodeTurnItemPayload, threadId)(rows);
        return items.filter((item) => item.type === "error");
      },
      (effect, threadId, _runId, _nodeId) =>
        effect.pipe(Effect.mapError((cause) => new ProjectionStoreReadError({ threadId, cause }))),
    );

    const getProviderSwitchHistory: ProjectionStoreV2Shape["getProviderSwitchHistory"] = Effect.fn(
      "ProjectionStore.getProviderSwitchHistory",
    )(function* (threadId, runIds) {
      const items: ProviderSwitchHistoryItem[] = [];
      yield* visitHistory(
        threadId,
        runIds,
        { mode: "switch", leaveOut: (item) => items.push(item) },
        (item) => items.push(compactHandoffItem(item)),
      );
      return items;
    });

    const getTurnItemTail: ProjectionStoreV2Shape["getTurnItemTail"] = Effect.fn(
      "ProjectionStore.getTurnItemTail",
    )(
      function* (threadId, input) {
        const runIds = input.runIds.filter((id) => id !== null);
        if (input.runIds.length === 0 || input.types.length === 0) return [];
        // Migration 139's window index is walked backwards by ordinal and stops at the limit, so a
        // page costs its own rows however long the thread is. It holds run_id and type, so skipped
        // rows are rejected without a table read. A list of matching rowids (the run index, or a
        // UNION for imported rows) would be built in full before the limit applies.
        const rows = yield* sql<PayloadRow>`
          SELECT payload_json FROM orchestration_v2_projection_turn_items
            INDEXED BY orchestration_v2_projection_turn_items_window_ordinal_idx
          WHERE thread_id = ${threadId}
            AND inline_work_output >= 0
            AND type IN (SELECT value FROM json_each(${encodeIdList(input.types)}))
            AND ${runIdsMatchOnIndex(input.runIds)}
            ${input.before === undefined ? sql`` : sql`AND (ordinal, turn_item_id) < (${input.before.ordinal}, ${input.before.id})`}
            ${
              // Ends the walk at the runs' first rows once their items run out, instead of going
              // on through older history. Imported rows open the thread, so they need no bound.
              runIds.length < input.runIds.length
                ? sql``
                : sql`AND ordinal >= (
                    SELECT MIN((
                      SELECT MIN(ordinal) FROM orchestration_v2_projection_turn_items
                      WHERE run_id = wanted.value AND inline_work_output >= 0
                    ))
                    FROM json_each(${encodeIdList(runIds)}) AS wanted
                  )`
            }
          ORDER BY ordinal DESC, turn_item_id DESC
          LIMIT ${input.limit}
        `;
        return yield* decodeRows(decodeTurnItemPayload, threadId)(rows);
      },
      (effect, threadId, _input) =>
        effect.pipe(Effect.mapError((cause) => new ProjectionStoreReadError({ threadId, cause }))),
    );

    const getInheritedBackgroundTurnItems: ProjectionStoreV2Shape["getInheritedBackgroundTurnItems"] =
      Effect.fn("ProjectionStore.getInheritedBackgroundTurnItems")(
        function* (input) {
          return yield* sql.withTransaction(
            Effect.gen(function* () {
              const [, rows] = yield* Effect.all(
                [
                  requireThread(input.threadId),
                  sql<{
                    readonly turn_item_id: string;
                    readonly run_id: string;
                    readonly node_id: string | null;
                  }>`
                SELECT item.turn_item_id, item.run_id, item.node_id
                FROM orchestration_v2_projection_turn_items AS item
                  INDEXED BY orchestration_v2_projection_turn_items_active_ordinal_idx
                INNER JOIN orchestration_v2_projection_runs AS run
                  ON run.thread_id = item.thread_id
                  AND run.run_id = item.run_id
                WHERE item.thread_id = ${input.threadId}
                  AND item.provider_thread_id = ${input.currentProviderThreadId}
                  AND item.type IN ('command_execution', 'dynamic_tool', 'subagent')
                  AND item.status IN ('pending', 'running', 'waiting')
                  AND item.run_id IS NOT NULL
                  AND run.ordinal < ${input.currentRunOrdinal}
                  AND run.status IN ('interrupted', 'failed', 'cancelled')
                ORDER BY item.ordinal ASC, item.turn_item_id ASC
              `,
                ],
                { concurrency: "unbounded" },
              );
              return rows.map((row): ProjectionInheritedBackgroundTurnItem => ({
                id: TurnItemId.make(row.turn_item_id),
                runId: RunId.make(row.run_id),
                nodeId: row.node_id === null ? null : NodeId.make(row.node_id),
              }));
            }),
          );
        },
        (effect, input) =>
          effect.pipe(
            Effect.mapError((cause) =>
              isProjectionStoreThreadNotFoundError(cause)
                ? cause
                : new ProjectionStoreReadError({ threadId: input.threadId, cause }),
            ),
          ),
      );

    const getThreadProjection: ProjectionStoreV2Shape["getThreadProjection"] = (threadId) =>
      sql
        .withTransaction(readProjection(threadId, new Set()))
        .pipe(
          Effect.mapError((cause) =>
            isProjectionStoreThreadNotFoundError(cause) || isProjectionStoreReadError(cause)
              ? cause
              : new ProjectionStoreReadError({ threadId, cause }),
          ),
        );

    const getRuntimeRecoveryProjection: ProjectionStoreV2Shape["getRuntimeRecoveryProjection"] =
      Effect.fn("ProjectionStore.getRuntimeRecoveryProjection")(
        function* (threadId) {
          // One worker round trip and one SQLite snapshot; decisions still read after the prior commit.
          // Malformed JSON would fail the whole statement, which reads as a failing database. Check it
          // before extracting and still select the row, so decoding reports this thread as unreadable.
          const queries = {
            thread: sql<ThreadPayloadRow>`
              SELECT payload_json, updated_at FROM orchestration_v2_projection_threads
              WHERE thread_id = ${threadId}
            `,
            runs: sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_runs AS run
              WHERE run.rowid IN (
                SELECT rowid FROM orchestration_v2_projection_runs
                  INDEXED BY orchestration_v2_projection_runs_recovery_idx
                WHERE thread_id = ${threadId}
                  AND status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                UNION
                SELECT rowid FROM (
                  SELECT latest.rowid FROM orchestration_v2_projection_runs AS latest
                  WHERE latest.thread_id = ${threadId}
                  ORDER BY latest.ordinal DESC LIMIT 1
                )
                UNION
                -- Retain the latest ended run for each provider thread with lost
                -- background work, including owners used before a handoff. An
                -- unfinished run is read above and may prove never started.
                SELECT (
                  SELECT ended.rowid FROM orchestration_v2_projection_runs AS ended
                  WHERE ended.thread_id = ${threadId}
                    AND ended.provider_thread_id = roster.provider_thread_id
                    AND ended.status NOT IN (
                      'queued', 'preparing', 'starting', 'running', 'waiting', 'rolled_back'
                    )
                    -- A run that never started (see neverStarted) owns no work.
                    AND NOT CASE WHEN json_valid(ended.payload_json)
                      THEN json_type(ended.payload_json, '$.startedAt') = 'null'
                        AND json_type(ended.payload_json, '$.restartContinuationOfRunId') IS NULL
                      ELSE 0 END
                  ORDER BY ended.completed_at IS NULL DESC, ended.completed_at DESC,
                    ended.ordinal DESC
                  LIMIT 1
                )
                FROM orchestration_v2_projection_provider_threads AS roster
                WHERE roster.thread_id = ${threadId}
                  AND CASE WHEN json_valid(roster.payload_json)
                    THEN json_array_length(roster.payload_json, '$.pendingBackgroundTasks') > 0
                    ELSE 0 END
                UNION
                SELECT matched.rowid
                FROM orchestration_v2_projection_turn_items AS item
                  INDEXED BY orchestration_v2_projection_turn_items_active_ordinal_idx
                CROSS JOIN orchestration_v2_projection_runs AS matched
                  ON matched.run_id = item.run_id
                WHERE item.thread_id = ${threadId}
                  AND item.type IN ('command_execution', 'dynamic_tool', 'subagent')
                  AND item.status IN ('pending', 'running', 'waiting')
                  AND item.run_id IS NOT NULL
                  AND matched.thread_id = ${threadId}
              )
              ORDER BY run.ordinal ASC
            `,
            attempts: sql<PayloadRow>`
              SELECT attempt.payload_json
              FROM orchestration_v2_projection_run_attempts AS attempt
              WHERE attempt.thread_id = ${threadId}
                AND attempt.run_id IN (
                  SELECT run_id FROM orchestration_v2_projection_runs
                  WHERE thread_id = ${threadId}
                    AND status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                )
              ORDER BY attempt.run_id ASC, attempt.attempt_ordinal ASC
            `,
            nodes: sql<PayloadRow>`
              SELECT node.payload_json FROM orchestration_v2_projection_nodes AS node
                ${LIVE_NODES_INDEX}
              WHERE node.thread_id = ${threadId}
                AND node.status IN ('pending', 'starting', 'running', 'waiting')
                AND (
                  (node.run_id IS NULL AND node.kind = 'root_turn')
                  OR node.node_id IN (
                    SELECT node_id FROM orchestration_v2_projection_runtime_requests
                    WHERE thread_id = ${threadId} AND status = 'pending'
                  )
                  OR node.run_id IN (
                    SELECT run_id FROM orchestration_v2_projection_runs
                    WHERE thread_id = ${threadId}
                      AND status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                  )
                  OR node.node_id IN (
                    SELECT item.node_id FROM orchestration_v2_projection_turn_items AS item
                    WHERE item.thread_id = ${threadId}
                      AND item.type IN ('command_execution', 'dynamic_tool', 'subagent')
                      AND item.status IN ('pending', 'running', 'waiting')
                  )
                  OR node.node_id IN (
                    SELECT CASE WHEN json_valid(item.payload_json)
                      THEN json_extract(item.payload_json, '$.subagentId') END
                    FROM orchestration_v2_projection_turn_items AS item
                    WHERE item.thread_id = ${threadId} AND item.type = 'subagent'
                      AND item.status IN ('pending', 'running', 'waiting')
                  )
                  OR node.node_id IN (
                    SELECT subagent_id FROM orchestration_v2_projection_subagents
                    WHERE thread_id = ${threadId} AND origin = 'provider_native'
                      AND status IN ('pending', 'running', 'waiting')
                  )
                )
              ORDER BY COALESCE(node.started_at, ''), node.node_id ASC
            `,
            subagents: sql<PayloadRow>`
              SELECT subagent.payload_json FROM orchestration_v2_projection_subagents AS subagent
              WHERE subagent.rowid IN (
                SELECT rowid FROM orchestration_v2_projection_subagents
                  INDEXED BY orchestration_v2_projection_subagents_settled_idx
                WHERE thread_id = ${threadId}
                  AND status IN ('pending', 'starting', 'running', 'waiting')
                UNION ALL
                SELECT rowid FROM orchestration_v2_projection_subagents
                  INDEXED BY orchestration_v2_projection_subagents_settled_idx
                WHERE thread_id = ${threadId}
                  AND status = 'idle'
                  AND CASE WHEN json_valid(payload_json)
                    THEN json_extract(payload_json, '$.parked') = 1
                    ELSE 1 END
              )
                AND (
                  subagent.origin = 'provider_native'
                  OR subagent.run_id IN (
                    SELECT run_id FROM orchestration_v2_projection_runs
                    WHERE thread_id = ${threadId}
                      AND status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                  )
                  OR subagent.subagent_id IN (
                    SELECT CASE WHEN json_valid(item.payload_json)
                      THEN json_extract(item.payload_json, '$.subagentId') END
                    FROM orchestration_v2_projection_turn_items AS item
                    WHERE item.thread_id = ${threadId} AND item.type = 'subagent'
                      AND item.status IN ('pending', 'running', 'waiting')
                  )
                )
              ORDER BY COALESCE(subagent.started_at, ''), subagent.subagent_id ASC
            `,
            providerSessions: sql<PayloadRow>`
              SELECT session.payload_json
              FROM orchestration_v2_projection_provider_sessions AS session
              WHERE (
                  session.provider_session_id IN (
                    SELECT binding.provider_session_id
                    FROM orchestration_v2_projection_provider_session_bindings AS binding
                    WHERE binding.thread_id = ${threadId}
                  )
                  AND (
                    session.status NOT IN ('stopped', 'error')
                    OR (session.status = 'error' AND CASE WHEN json_valid(session.payload_json)
                      THEN json_array_length(session.payload_json, '$.extensionStatuses') > 0
                      ELSE 0 END)
                    OR session.provider_session_id IN (
                      SELECT provider_thread.provider_session_id
                      FROM orchestration_v2_projection_provider_threads AS provider_thread
                      WHERE provider_thread.provider_thread_id IN (
                        SELECT run.provider_thread_id
                        FROM orchestration_v2_projection_runs AS run
                        WHERE run.thread_id = ${threadId}
                          AND run.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                      )
                    )
                  )
                )
                -- This thread detached it, which keeps its status. Its process
                -- did not outlive the server either, so recovery stops it.
                OR (
                  session.thread_id = ${threadId}
                  AND session.status NOT IN ('stopped', 'error')
                  AND NOT EXISTS (
                    SELECT 1 FROM orchestration_v2_projection_provider_session_bindings AS binding
                    WHERE binding.provider_session_id = session.provider_session_id
                  )
                )
              ORDER BY session.updated_at ASC, session.provider_session_id ASC
            `,
            providerThreads: sql<PayloadRow>`
              SELECT provider_thread.payload_json
              FROM orchestration_v2_projection_provider_threads AS provider_thread
              WHERE provider_thread.provider_thread_id IN (
                  SELECT provider_thread_id FROM orchestration_v2_projection_provider_threads
                  WHERE thread_id = ${threadId}
                  UNION
                  SELECT provider_thread_id FROM orchestration_v2_projection_provider_threads
                    INDEXED BY orchestration_v2_projection_provider_threads_owner_idx
                  WHERE owner_node_id IN (${nodesOwningProviderThreads(threadId)})
                  UNION
                  SELECT provider_thread_id FROM orchestration_v2_projection_subagents
                  WHERE thread_id = ${threadId} AND provider_thread_id IS NOT NULL
                    AND origin = 'provider_native'
                )
                AND (
                  provider_thread.status = 'active'
                  OR CASE WHEN json_valid(provider_thread.payload_json)
                    THEN json_array_length(provider_thread.payload_json, '$.pendingBackgroundTasks') > 0
                    ELSE 0 END
                  OR provider_thread.provider_thread_id IN (
                    SELECT run.provider_thread_id FROM orchestration_v2_projection_runs AS run
                    WHERE run.thread_id = ${threadId}
                      AND run.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                  )
                  OR provider_thread.provider_thread_id IN (
                    SELECT item.provider_thread_id
                    FROM orchestration_v2_projection_turn_items AS item
                    WHERE item.thread_id = ${threadId}
                      AND item.status IN ('pending', 'running', 'waiting')
                  )
                  -- A native subagent's item names its own provider thread; the
                  -- run that waits on it (see awaitingProviderThreadId) is woken.
                  OR provider_thread.provider_thread_id IN (
                    SELECT run.provider_thread_id
                    FROM orchestration_v2_projection_turn_items AS item
                    JOIN orchestration_v2_projection_runs AS run ON run.run_id = item.run_id
                    WHERE item.thread_id = ${threadId}
                      AND item.status IN ('pending', 'running', 'waiting')
                  )
                )
              ORDER BY COALESCE(provider_thread.first_run_ordinal, 0), provider_thread.provider_thread_id ASC
            `,
            providerTurns: sql<PayloadRow>`
              SELECT provider_turn.payload_json
              FROM orchestration_v2_projection_provider_turns AS provider_turn
              WHERE provider_turn.thread_id = ${threadId}
                AND provider_turn.status IN ('pending', 'starting', 'running', 'waiting')
                AND (
                  provider_turn.run_attempt_id IN (
                    SELECT attempt_id FROM orchestration_v2_projection_run_attempts
                    WHERE thread_id = ${threadId}
                      AND run_id IN (
                        SELECT run_id FROM orchestration_v2_projection_runs
                        WHERE thread_id = ${threadId}
                          AND status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                      )
                  )
                  OR (
                    provider_turn.run_attempt_id IS NULL
                    AND provider_turn.node_id IN (
                      SELECT node_id FROM orchestration_v2_projection_nodes
                      WHERE thread_id = ${threadId}
                        AND run_id IS NULL
                        AND kind = 'root_turn'
                        AND status IN ('pending', 'running', 'waiting')
                    )
                  )
                )
              ORDER BY provider_turn.provider_thread_id ASC, provider_turn.ordinal ASC
            `,
            runtimeRequests: sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_runtime_requests
              WHERE thread_id = ${threadId} AND status = 'pending'
              ORDER BY created_at ASC, runtime_request_id ASC
            `,
            // CROSS JOIN keeps empty run cohorts out of message history; the run index bounds each lookup.
            messages: sql<PayloadRow>`
              SELECT message.payload_json FROM orchestration_v2_projection_runs AS message_run
              CROSS JOIN orchestration_v2_projection_messages AS message
                INDEXED BY orchestration_v2_projection_messages_run_idx ON message.run_id = message_run.run_id
              WHERE message_run.thread_id = ${threadId}
                AND message_run.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                AND message.thread_id = ${threadId} AND message.streaming = 1
              ORDER BY message.created_at ASC, message.message_id ASC
            `,
            turnItems: sql<PayloadRow>`
              SELECT item.payload_json FROM orchestration_v2_projection_turn_items AS item
              WHERE item.thread_id = ${threadId}
                AND item.status IN ('pending', 'running', 'waiting')
                AND (
                  item.run_id IN (
                    SELECT run_id FROM orchestration_v2_projection_runs
                    WHERE thread_id = ${threadId}
                      AND status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                  )
                  OR item.type IN ('command_execution', 'dynamic_tool', 'subagent')
                  OR (
                    item.type IN ('approval_request', 'user_input_request')
                    AND CASE WHEN json_valid(item.payload_json)
                      THEN json_extract(item.payload_json, '$.requestId') IN (
                        SELECT runtime_request_id FROM orchestration_v2_projection_runtime_requests
                        WHERE thread_id = ${threadId} AND status = 'pending'
                      )
                      ELSE 1 END
                  )
                  OR (
                    item.run_id IS NULL
                    AND item.node_id IN (
                      SELECT node_id FROM orchestration_v2_projection_nodes
                      WHERE thread_id = ${threadId}
                        AND run_id IS NULL
                        AND kind = 'root_turn'
                        AND status IN ('pending', 'running', 'waiting')
                    )
                  )
                )
              ORDER BY item.ordinal ASC, item.turn_item_id ASC
            `,
          };
          const sections = Object.entries(queries).map(
            ([section, query]) => sql`
              SELECT ${section} AS section, payload_json,
                ${section === "thread" ? sql`updated_at` : sql`NULL AS updated_at`},
                row_number() OVER () AS position
              FROM (${query})
            `,
          );
          const rows = yield* sql<
            PayloadRow & { readonly section: string; readonly updated_at: string | null }
          >`
            ${sql.join(" UNION ALL ", false)(sections)}
            ORDER BY section, position
          `;
          const bySection = Map.groupBy(rows, (row) => row.section);
          const readRows = (section: keyof typeof queries) => bySection.get(section) ?? [];
          const threadRow = readRows("thread")[0];
          if (threadRow === undefined || threadRow.updated_at === null)
            return yield* new ProjectionStoreThreadNotFoundError({ threadId });
          const thread = yield* decodeThreadRow({
            payload_json: threadRow.payload_json,
            updated_at: threadRow.updated_at,
          });
          const [
            runs,
            attempts,
            nodes,
            subagents,
            providerSessions,
            providerThreads,
            providerTurns,
            runtimeRequests,
            messages,
            turnItems,
          ] = yield* Effect.all([
            decodeRows(decodeRunPayload, threadId)(readRows("runs")),
            decodeRows(decodeRunAttemptPayload, threadId)(readRows("attempts")),
            decodeRows(decodeNodePayload, threadId)(readRows("nodes")),
            decodeRows(decodeSubagentPayload, threadId)(readRows("subagents")),
            decodeRows(decodeProviderSessionPayload, threadId)(readRows("providerSessions")),
            decodeRows(decodeProviderThreadPayload, threadId)(readRows("providerThreads")),
            decodeRows(decodeProviderTurnPayload, threadId)(readRows("providerTurns")),
            decodeRows(decodeRuntimeRequestPayload, threadId)(readRows("runtimeRequests")),
            decodeRows(decodeMessagePayload, threadId)(readRows("messages")),
            decodeRows(decodeTurnItemPayload, threadId)(readRows("turnItems")),
          ]);
          return {
            thread,
            runs,
            attempts,
            nodes: withStepNodes(nodes, turnItems, attempts),
            subagents,
            providerSessions,
            providerThreads,
            providerTurns,
            runtimeRequests,
            messages,
            turnItems,
          } satisfies ProjectionRuntimeRecoveryState;
        },
        (effect, threadId) =>
          effect.pipe(
            Effect.mapError((cause) =>
              isProjectionStoreThreadNotFoundError(cause)
                ? cause
                : new ProjectionStoreReadError({ threadId, cause }),
            ),
          ),
      );

    const selectThread = (threadId: ThreadId) =>
      sql<ThreadPayloadRow>`
        SELECT payload_json, updated_at FROM orchestration_v2_projection_threads
        WHERE thread_id = ${threadId}
      `.pipe(
        Effect.flatMap((rows) =>
          rows[0] === undefined ? Effect.succeed(null) : decodeThreadRow(rows[0]),
        ),
        Effect.mapError((cause) => new ProjectionStoreReadError({ threadId, cause })),
      );

    const getThread: ProjectionStoreV2Shape["getThread"] = Effect.fn("ProjectionStore.getThread")(
      function* (threadId) {
        const thread = yield* selectThread(threadId);
        if (thread === null) return yield* new ProjectionStoreThreadNotFoundError({ threadId });
        return thread;
      },
    );

    const findThread: ProjectionStoreV2Shape["findThread"] = Effect.fn(
      "ProjectionStore.findThread",
    )(selectThread);

    const hasProviderThread: ProjectionStoreV2Shape["hasProviderThread"] = Effect.fn(
      "ProjectionStore.hasProviderThread",
    )((threadId, providerThreadId) =>
      sql`
        SELECT 1 FROM orchestration_v2_projection_provider_threads
        WHERE provider_thread_id = ${providerThreadId}
      `.pipe(
        Effect.map((rows) => rows.length > 0),
        Effect.mapError((cause) => new ProjectionStoreReadError({ threadId, cause })),
      ),
    );

    const selectThreadExists = (threadId: ThreadId) => sql<{ readonly thread_id: string }>`
      SELECT thread_id FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId} LIMIT 1
    `;
    const requireThread = Effect.fn("ProjectionStore.requireThread")(function* (
      threadId: ThreadId,
    ) {
      const rows = yield* selectThreadExists(threadId);
      if (rows.length === 0) return yield* new ProjectionStoreThreadNotFoundError({ threadId });
    });
    /** Reads on one snapshot, failing when the thread is missing. */
    const atomicThreadBatch = <const Statements extends ReadonlyArray<Statement.Statement<any>>>(
      threadId: ThreadId,
      statements: Statements,
    ) =>
      NodeSqliteClient.atomicReadBatch(sql, [selectThreadExists(threadId), ...statements]).pipe(
        Effect.flatMap(([threadRows, ...rows]) =>
          threadRows.length === 0
            ? Effect.fail(new ProjectionStoreThreadNotFoundError({ threadId }))
            : Effect.succeed(
                rows as { readonly [K in keyof Statements]: Effect.Success<Statements[K]> },
              ),
        ),
      );
    const controlReadError = (threadId: ThreadId) => (cause: unknown) =>
      isProjectionStoreThreadNotFoundError(cause)
        ? cause
        : new ProjectionStoreReadError({ threadId, cause });

    const getPendingNativeRequests: ProjectionStoreV2Shape["getPendingNativeRequests"] = (
      threadId,
      providerTurnId,
      retained,
    ) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const rows = yield* sql<PayloadRow>`
              SELECT request.payload_json FROM orchestration_v2_projection_runtime_requests request
              WHERE request.thread_id = ${threadId} AND request.provider_turn_id = ${providerTurnId}
                AND request.status = 'pending'
                AND ${sql.in("kind", ["user_input", ...ProviderRequestKind.literals])}
                -- A nested approval points to the top-level child even if that child has
                -- finished. Only the provider knows whether the descendant is still waiting.
                AND NOT EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_nodes node
                  JOIN orchestration_v2_projection_subagents child ON child.subagent_id = node.parent_node_id
                  WHERE node.node_id = request.node_id AND node.thread_id = request.thread_id
                    AND node.kind = 'approval_request' AND child.thread_id = request.thread_id
                )
            `;
            const kept = new Set(retained);
            const runtimeRequests = (yield* decodeRows(
              decodeRuntimeRequestPayload,
              threadId,
            )(rows)).filter(
              (request) => request.responseCapability.type !== "message" && !kept.has(request.id),
            );
            if (runtimeRequests.length === 0) return { runtimeRequests, nodes: [], turnItems: [] };
            const nodeIds = runtimeRequests.map((request) => request.nodeId);
            const [nodeRows, itemRows] = yield* Effect.all(
              [
                sql<PayloadRow>`
                  SELECT payload_json FROM orchestration_v2_projection_nodes
                  WHERE thread_id = ${threadId} AND ${sql.in("node_id", nodeIds)}
                    AND kind IN ('approval_request', 'user_input_request')
                `,
                sql<PayloadRow>`
                  SELECT payload_json FROM orchestration_v2_projection_turn_items
                  WHERE thread_id = ${threadId} AND provider_turn_id = ${providerTurnId}
                    AND type IN ('approval_request', 'user_input_request')
                    AND status IN ('pending', 'running', 'waiting')
                `,
              ],
              { concurrency: "unbounded" },
            );
            const requestIds = new Set(runtimeRequests.map((request) => request.id));
            return {
              runtimeRequests,
              nodes: yield* decodeRows(decodeNodePayload, threadId)(nodeRows),
              turnItems: (yield* decodeRows(decodeTurnItemPayload, threadId)(itemRows)).filter(
                (item) =>
                  (item.type === "user_input_request" || item.type === "approval_request") &&
                  requestIds.has(item.requestId),
              ),
            };
          }),
        )
        .pipe(Effect.mapError(controlReadError(threadId)));

    const getPlan: ProjectionStoreV2Shape["getPlan"] = (threadId, planId) =>
      atomicThreadBatch(threadId, [
        sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_plans
          WHERE thread_id = ${threadId} AND plan_id = ${planId}`,
      ]).pipe(
        Effect.flatMap(([rows]) =>
          rows[0] === undefined ? Effect.undefined : decodePlanJson(rows[0].payload_json),
        ),
        Effect.mapError(controlReadError(threadId)),
      );

    const hasUnpairedRunInterruptRequest: ProjectionStoreV2Shape["hasUnpairedRunInterruptRequest"] =
      Effect.fn("ProjectionStore.hasUnpairedRunInterruptRequest")(
        function* (threadId, requestId, resultId) {
          const rows = yield* sql<{ pending: number }>`
        SELECT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ${threadId} AND turn_item_id = ${requestId} AND status <> 'cancelled'
        ) AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ${threadId} AND turn_item_id = ${resultId} AND status <> 'cancelled'
        ) AS pending
      `;
          return rows[0]?.pending === 1;
        },
        (effect, threadId, _requestId, _resultId) =>
          effect.pipe(Effect.mapError(controlReadError(threadId))),
      );

    const hasRunInterruptRequest: ProjectionStoreV2Shape["hasRunInterruptRequest"] = Effect.fn(
      "ProjectionStore.hasRunInterruptRequest",
    )(
      function* (threadId, runId) {
        yield* requireThread(threadId);
        // The literal type lets SQLite use the partial stop-request index.
        const rows = yield* sql<{ readonly found: number }>`
          SELECT 1 AS found FROM orchestration_v2_projection_turn_items
            INDEXED BY orchestration_v2_projection_turn_items_stop_request_idx
          WHERE thread_id = ${threadId} AND run_id = ${runId} AND type = 'run_interrupt_request' AND status <> 'cancelled'
          LIMIT 1`;
        return rows.length > 0;
      },
      (effect, threadId, _runId) =>
        sql.withTransaction(effect).pipe(Effect.mapError(controlReadError(threadId))),
    );

    const isNodeStored: ProjectionStoreV2Shape["isNodeStored"] = Effect.fn(
      "ProjectionStore.isNodeStored",
      { attributes: routineSpan },
    )(
      function* (node) {
        const payloadJson = yield* encodeNodePayload(node);
        const rows = yield* sql<PayloadRow>`
          SELECT payload_json FROM orchestration_v2_projection_nodes WHERE node_id = ${node.id}
        `;
        if (rows[0] !== undefined) return rows[0].payload_json === payloadJson;
        // Omitted steps can repeat on every text delta. Compare the same state clients
        // receive.
        if (
          node.runId === null ||
          node.parentNodeId !== node.rootNodeId ||
          (node.kind !== "tool_call" &&
            node.kind !== "assistant_message" &&
            node.kind !== "reasoning")
        )
          return false;
        const [step] = yield* missingSteps(node.threadId, { nodeIds: [node.id] });
        return step !== undefined && (yield* encodeNodePayload(step)) === payloadJson;
      },
      (effect, node) => effect.pipe(Effect.mapError(controlReadError(node.threadId))),
    );

    const getRuntimeRequest: ProjectionStoreV2Shape["getRuntimeRequest"] = (threadId, requestId) =>
      atomicThreadBatch(threadId, [
        sql<PayloadRow>`
          SELECT payload_json FROM orchestration_v2_projection_runtime_requests
          WHERE thread_id = ${threadId} AND runtime_request_id = ${requestId}
        `,
      ]).pipe(
        Effect.flatMap(([rows]) =>
          rows[0] === undefined
            ? Effect.undefined
            : decodeRuntimeRequestPayload(rows[0].payload_json),
        ),
        Effect.mapError(controlReadError(threadId)),
      );

    const getProviderControlContext: ProjectionStoreV2Shape["getProviderControlContext"] = (
      threadId,
      target,
    ) => {
      const messageId = target.messageId ?? null;
      return atomicThreadBatch(threadId, [
        sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_provider_threads
          WHERE provider_thread_id = ${target.providerThreadId} AND (
            thread_id = ${threadId}
            OR owner_node_id IN (${nodesOwningProviderThreads(threadId)})
            OR provider_thread_id IN (SELECT provider_thread_id FROM orchestration_v2_projection_subagents WHERE thread_id = ${threadId})
          )`,
        sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_provider_turns
          WHERE thread_id = ${threadId} AND provider_turn_id = ${target.providerTurnId}`,
        sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_run_attempts
          WHERE thread_id = ${threadId} AND attempt_id = ${target.attemptId ?? null}`,
        sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_messages
          WHERE thread_id = ${threadId} AND message_id = ${messageId}`,
        // Only a message target needs the run.
        sql<PayloadRow>`SELECT run.payload_json
          FROM orchestration_v2_projection_run_attempts AS attempt
          JOIN orchestration_v2_projection_runs AS run ON run.run_id = attempt.run_id
          WHERE ${messageId} IS NOT NULL
            AND attempt.attempt_id = (
              SELECT json_extract(payload_json, '$.runAttemptId')
              FROM orchestration_v2_projection_provider_turns
              WHERE thread_id = ${threadId} AND provider_turn_id = ${target.providerTurnId}
            )
            AND run.thread_id = ${threadId}
            AND json_extract(run.payload_json, '$.activeAttemptId') = attempt.attempt_id`,
      ]).pipe(
        Effect.flatMap(
          Effect.fnUntraced(function* ([
            [providerThread],
            [providerTurn],
            [attempt],
            [message],
            [run],
          ]) {
            return {
              providerThread:
                providerThread && (yield* decodeProviderThreadPayload(providerThread.payload_json)),
              providerTurn:
                providerTurn && (yield* decodeProviderTurnPayload(providerTurn.payload_json)),
              attempt: attempt && (yield* decodeRunAttemptPayload(attempt.payload_json)),
              message: message && (yield* decodeMessagePayload(message.payload_json)),
              run: run && (yield* decodeRunPayload(run.payload_json)),
            };
          }),
        ),
        Effect.mapError(controlReadError(threadId)),
      );
    };

    const getRunningTurnContext: ProjectionStoreV2Shape["getRunningTurnContext"] = (threadId) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const [, rows] = yield* Effect.all(
              [
                requireThread(threadId),
                sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_runs
          INDEXED BY orchestration_v2_projection_runs_thread_status_idx
          WHERE thread_id = ${threadId} AND status = 'running' ORDER BY ordinal ASC LIMIT 1`,
              ],
              { concurrency: "unbounded" },
            );
            const run =
              rows[0] === undefined ? undefined : yield* decodeRunPayload(rows[0].payload_json);
            if (run === undefined)
              return { run, providerThread: undefined, providerTurn: undefined };
            const [threadRows, turnRows] = yield* Effect.all(
              [
                sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_provider_threads WHERE provider_thread_id = ${run.providerThreadId}`,
                sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_provider_turns
          WHERE provider_thread_id = ${run.providerThreadId}
            AND run_attempt_id = ${run.activeAttemptId}
            AND node_id = ${run.rootNodeId}
            AND status = 'running'`,
              ],
              { concurrency: "unbounded" },
            );
            return {
              run,
              providerThread:
                threadRows[0] === undefined
                  ? undefined
                  : yield* decodeProviderThreadPayload(threadRows[0].payload_json),
              providerTurn:
                turnRows[0] === undefined
                  ? undefined
                  : yield* decodeProviderTurnPayload(turnRows[0].payload_json),
            };
          }),
        )
        .pipe(Effect.mapError(controlReadError(threadId)));

    const getThreadProviderContext: ProjectionStoreV2Shape["getThreadProviderContext"] = (
      threadId,
      targetInstanceId,
    ) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const [thread, sessionRows] = yield* Effect.all(
              [
                getThread(threadId),
                sql<PayloadRow>`
          SELECT session.payload_json FROM orchestration_v2_projection_provider_sessions AS session
          JOIN orchestration_v2_projection_provider_session_bindings AS binding
            ON binding.provider_session_id = session.provider_session_id
          WHERE binding.thread_id = ${threadId}
          ORDER BY session.updated_at ASC, session.provider_session_id ASC
        `,
              ],
              { concurrency: "unbounded" },
            );
            const threadRows =
              targetInstanceId === undefined
                ? []
                : yield* sql<PayloadRow>`
          SELECT payload_json FROM orchestration_v2_projection_provider_threads
          WHERE provider_thread_id = ${thread.activeProviderThreadId}
             OR provider_thread_id = (
               SELECT provider_thread_id FROM orchestration_v2_projection_provider_threads
               WHERE thread_id = ${threadId} AND owner_node_id IS NULL
                 AND provider_instance_id = ${targetInstanceId}
               ORDER BY updated_at DESC, provider_thread_id ASC LIMIT 1
             )
          ORDER BY updated_at ASC, provider_thread_id ASC
        `;
            return {
              thread,
              providerSessions: yield* decodeRows(
                decodeProviderSessionPayload,
                threadId,
              )(sessionRows),
              providerThreads: yield* decodeRows(decodeProviderThreadPayload, threadId)(threadRows),
            };
          }),
        )
        .pipe(Effect.mapError(controlReadError(threadId)));

    const getRuntimeResponseContext: ProjectionStoreV2Shape["getRuntimeResponseContext"] = (
      threadId,
      requestId,
    ) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const [, requestRows] = yield* Effect.all(
              [
                requireThread(threadId),
                sql<PayloadRow>`
          SELECT payload_json FROM orchestration_v2_projection_runtime_requests
          WHERE thread_id = ${threadId} AND runtime_request_id = ${requestId}
        `,
              ],
              { concurrency: "unbounded" },
            );
            const request =
              requestRows[0] === undefined
                ? undefined
                : yield* decodeRuntimeRequestPayload(requestRows[0].payload_json);
            if (request === undefined)
              return { request, node: undefined, item: undefined, session: undefined };
            const [nodeRows, itemRows, sessionRows] = yield* Effect.all(
              [
                sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_nodes
          WHERE thread_id = ${threadId} AND node_id = ${request.nodeId}`,
                sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ${threadId} AND node_id = ${request.nodeId} AND type IN ('approval_request', 'user_input_request')
            AND json_extract(payload_json, '$.requestId') = ${requestId}
          ORDER BY ordinal ASC LIMIT 1`,
                request.responseCapability.type !== "live"
                  ? Effect.succeed([] as ReadonlyArray<PayloadRow>)
                  : sql<PayloadRow>`
          SELECT session.payload_json FROM orchestration_v2_projection_provider_sessions AS session
          JOIN orchestration_v2_projection_provider_session_bindings AS binding
            ON binding.provider_session_id = session.provider_session_id
          WHERE binding.thread_id = ${threadId} AND session.provider_session_id = ${request.responseCapability.providerSessionId}`,
              ],
              { concurrency: "unbounded" },
            );
            return {
              request,
              node:
                nodeRows[0] === undefined
                  ? undefined
                  : yield* decodeNodePayload(nodeRows[0].payload_json),
              item:
                itemRows[0] === undefined
                  ? undefined
                  : yield* decodeTurnItemPayload(itemRows[0].payload_json),
              session:
                sessionRows[0] === undefined
                  ? undefined
                  : yield* decodeProviderSessionPayload(sessionRows[0].payload_json),
            };
          }),
        )
        .pipe(Effect.mapError(controlReadError(threadId)));

    const getCheckpointContext: ProjectionStoreV2Shape["getCheckpointContext"] = (threadId) =>
      // Select checkpoint metadata only; diffs need neither transcripts nor large run/checkpoint JSON.
      atomicThreadBatch(threadId, [
        sql`
          SELECT run_id AS id, ordinal, status
          FROM orchestration_v2_projection_runs
          WHERE thread_id = ${threadId}
          ORDER BY ordinal ASC
        `,
        sql`
          SELECT scope_id AS id, run_id AS "runId", kind,
            json_extract(payload_json, '$.cwd') AS cwd,
            json_extract(payload_json, '$.label') AS label,
            json_extract(payload_json, '$.repositoryPath') AS "repositoryPath"
          FROM orchestration_v2_projection_checkpoint_scopes
          WHERE thread_id = ${threadId}
          ORDER BY ordinal_within_parent ASC, scope_id ASC
        `,
        sql`
          SELECT scope_id AS "scopeId", run_id AS "runId",
            ordinal_within_scope AS "ordinalWithinScope",
            app_run_ordinal AS "appRunOrdinal", status,
            json_extract(payload_json, '$.ref') AS ref
          FROM orchestration_v2_projection_checkpoints
          WHERE thread_id = ${threadId}
          ORDER BY scope_id ASC, ordinal_within_scope ASC
        `,
      ]).pipe(
        Effect.flatMap(([runs, checkpointScopes, checkpoints]) =>
          decodeCheckpointContext({ runs, checkpointScopes, checkpoints }),
        ),
        Effect.mapError((cause) =>
          isProjectionStoreThreadNotFoundError(cause)
            ? cause
            : new ProjectionStoreReadError({ threadId, cause }),
        ),
      );

    const getCheckpointRefresh: ProjectionStoreV2Shape["getCheckpointRefresh"] = Effect.fn(
      "ProjectionStore.getCheckpointRefresh",
    )(
      function* (threadId, runId) {
        return yield* sql.withTransaction(
          Effect.gen(function* () {
            const threads = yield* sql<{
              readonly thread_id: string;
              readonly run_ordinal: number | null;
            }>`
              SELECT t.thread_id, r.ordinal AS run_ordinal
              FROM orchestration_v2_projection_threads t
              LEFT JOIN orchestration_v2_projection_runs r
                ON r.run_id = ${runId} AND r.thread_id = t.thread_id
              WHERE t.thread_id = ${threadId}
              LIMIT 1
            `;
            const thread = threads[0];
            if (thread === undefined) {
              return yield* new ProjectionStoreThreadNotFoundError({ threadId });
            }
            const runOrdinal = thread.run_ordinal;
            const rows = yield* sql`
              SELECT s.scope_id AS id,
                json_extract(s.payload_json, '$.cwd') AS cwd,
                ${
                  runOrdinal === null
                    ? sql`NULL`
                    : sql`CASE WHEN json_type(s.payload_json, '$.repositoryPath') = 'text'
                THEN (
                  SELECT 1 FROM orchestration_v2_projection_checkpoints c
                  WHERE c.scope_id = s.scope_id
                    AND c.ordinal_within_scope = ${runOrdinal}
                    AND +c.thread_id = s.thread_id
                    AND c.run_id = ${runId}
                  LIMIT 1
                ) END`
                } AS matched
              FROM orchestration_v2_projection_checkpoint_scopes s
              WHERE s.thread_id = ${threadId}
              ORDER BY s.ordinal_within_parent ASC, s.scope_id ASC
            `;
            const decoded = yield* decodeCheckpointRefreshRows(rows);
            return {
              scopes: decoded.map((scope) => ({
                id: scope.id,
                cwd: scope.cwd,
                hasCheckpointForRun: scope.matched !== null,
              })),
            };
          }),
        );
      },
      (effect, threadId, _runId) =>
        effect.pipe(
          Effect.mapError((cause) =>
            isProjectionStoreThreadNotFoundError(cause)
              ? cause
              : new ProjectionStoreReadError({ threadId, cause }),
          ),
        ),
    );

    const getCheckpointCaptureContext: ProjectionStoreV2Shape["getCheckpointCaptureContext"] = (
      threadId,
      target,
      options,
    ) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const [threadRows, runRows] = yield* Effect.all(
              [
                sql<{
                  readonly side_chat: number | null;
                  readonly project_id: ProjectId;
                  readonly worktree_path: string | null;
                }>`
          SELECT json_extract(payload_json, '$.lineage.sideChat') AS side_chat,
            json_extract(payload_json, '$.projectId') AS project_id,
            json_extract(payload_json, '$.worktreePath') AS worktree_path
          FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId} LIMIT 1`,
                sql<PayloadRow>`
          SELECT payload_json FROM orchestration_v2_projection_runs
          WHERE thread_id = ${threadId} AND run_id = ${target.runId}`,
              ],
              { concurrency: "unbounded" },
            );
            if (threadRows[0] === undefined) {
              return yield* new ProjectionStoreThreadNotFoundError({ threadId });
            }
            const run =
              runRows[0] === undefined
                ? undefined
                : yield* decodeRunPayload(runRows[0].payload_json);
            const preservedCheckpoint = sql`(status = 'ready' OR (status IN ('missing', 'error') AND run_id IS NOT NULL))`;
            const [
              nodeRows,
              scopeRows,
              providerRows,
              preservedRows,
              repositoryScopeRows,
              repositoryBaselineRows,
            ] = yield* Effect.all(
              [
                sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_nodes
            WHERE thread_id = ${threadId} AND node_id = ${run?.rootNodeId ?? null}`,
                sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_checkpoint_scopes
            WHERE thread_id = ${threadId} AND scope_id = ${target.scopeId}`,
                sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_provider_threads
            WHERE provider_thread_id = ${run?.providerThreadId ?? null}
              AND (thread_id = ${threadId}
                OR owner_node_id IN (${nodesOwningProviderThreads(threadId)})
                OR provider_thread_id IN (SELECT provider_thread_id FROM orchestration_v2_projection_subagents WHERE thread_id = ${threadId}))`,
                sql<{ readonly ordinal: number }>`SELECT ordinal_within_scope AS ordinal
            FROM orchestration_v2_projection_checkpoints
            WHERE thread_id = ${threadId} AND scope_id = ${target.scopeId}
              AND ${preservedCheckpoint}
              ${
                options?.preservedCheckpoints === "baselines"
                  ? sql`AND ordinal_within_scope IN (0, ${run === undefined ? null : Math.max(0, run.ordinal - 1)})`
                  : sql``
              }`,
                sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_checkpoint_scopes
            WHERE thread_id = ${threadId} AND kind = 'manual' ORDER BY scope_id ASC`,
                sql<{ readonly scope_id: CheckpointScopeId }>`SELECT scope_id
            FROM orchestration_v2_projection_checkpoints
            WHERE +thread_id = ${threadId}
              AND ordinal_within_scope = ${Math.max(0, (run?.ordinal ?? 0) - 1)}
              AND scope_id IN (SELECT scope_id FROM orchestration_v2_projection_checkpoint_scopes
                WHERE thread_id = ${threadId} AND kind = 'manual')
              AND ${preservedCheckpoint}`,
              ],
              { concurrency: "unbounded" },
            );
            return {
              run,
              rootNode:
                nodeRows[0] === undefined
                  ? undefined
                  : yield* decodeNodePayload(nodeRows[0].payload_json),
              scope:
                scopeRows[0] === undefined
                  ? undefined
                  : yield* decodeCheckpointScopePayload(scopeRows[0].payload_json),
              providerThread:
                providerRows[0] === undefined
                  ? undefined
                  : yield* decodeProviderThreadPayload(providerRows[0].payload_json),
              preservedCheckpointOrdinals: preservedRows.map(({ ordinal }) => ordinal),
              sideChat: threadRows[0].side_chat === 1,
              thread: {
                projectId: threadRows[0].project_id,
                worktreePath: threadRows[0].worktree_path,
              },
              repositoryScopes: yield* decodeRows(
                decodeCheckpointScopePayload,
                threadId,
              )(repositoryScopeRows),
              repositoryScopesWithBaseline: repositoryBaselineRows.map((row) => row.scope_id),
            };
          }),
        )
        .pipe(Effect.mapError(controlReadError(threadId)));

    const getCheckpointRollbackContext: ProjectionStoreV2Shape["getCheckpointRollbackContext"] = (
      threadId,
      target,
    ) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const [thread, providerRows, checkpointRows, scopeRows] = yield* Effect.all(
              [
                getThread(threadId),
                sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_provider_threads
            WHERE provider_thread_id = ${target.providerThreadId}
              AND (thread_id = ${threadId}
                OR owner_node_id IN (${nodesOwningProviderThreads(threadId)})
                OR provider_thread_id IN (SELECT provider_thread_id FROM orchestration_v2_projection_subagents WHERE thread_id = ${threadId}))`,
                sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_checkpoints
            WHERE thread_id = ${threadId} AND checkpoint_id = ${target.checkpointId}`,
                sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_checkpoint_scopes
            WHERE thread_id = ${threadId} AND scope_id = ${target.scopeId}`,
              ],
              { concurrency: "unbounded" },
            );
            const providerThread =
              providerRows[0] === undefined
                ? undefined
                : yield* decodeProviderThreadPayload(providerRows[0].payload_json);
            const checkpoint =
              checkpointRows[0] === undefined
                ? undefined
                : yield* decodeCheckpointPayload(checkpointRows[0].payload_json);
            const scope =
              scopeRows[0] === undefined
                ? undefined
                : yield* decodeCheckpointScopePayload(scopeRows[0].payload_json);
            const context: ProjectionCheckpointRollbackContext = {
              thread,
              providerThread,
              checkpoint,
              scope,
              discardedInlineHandoffs: [],
              providerSession: undefined,
              targetAttempt: undefined,
              providerTurns: [],
              rolledBackAttemptIds: [],
              runsToRollback: [],
              rootNodes: [],
              staleCheckpoints: [],
            };
            if (
              providerThread === undefined ||
              providerThread.providerSessionId === null ||
              checkpoint === undefined ||
              scope === undefined ||
              checkpoint.scopeId !== scope.id ||
              checkpoint.status === "stale" ||
              providerThread.id !== thread.activeProviderThreadId ||
              providerThread.providerInstanceId !== thread.modelSelection.instanceId
            )
              return context;

            const targetOrdinal = checkpoint.appRunOrdinal ?? checkpoint.ordinalWithinScope;
            const [
              rewindHandoffRows,
              attemptRows,
              runRows,
              activeRunRows,
              sessionRows,
              rolledBackAttempts,
              staleRows,
            ] = yield* Effect.all(
              [
                scope.kind === "root_run" && isIntermediateCheckpointBaseline(checkpoint)
                  ? sql<{ source: string; handoff: string }>`
                      SELECT source.payload_json AS source, handoff.payload_json AS handoff
                      FROM orchestration_v2_projection_runs AS source
                      JOIN orchestration_v2_projection_runs AS destination
                        ON destination.thread_id = source.thread_id AND destination.ordinal = source.ordinal + 1
                      JOIN orchestration_v2_projection_context_handoffs AS handoff
                        ON handoff.context_handoff_id = json_extract(destination.payload_json, '$.contextHandoffId')
                      WHERE source.thread_id = ${threadId} AND source.ordinal = ${targetOrdinal}
                        AND source.status = 'failed' AND handoff.thread_id = source.thread_id
                        AND json_extract(destination.payload_json, '$.rootNodeId') = ${checkpoint.nodeId}
                    `
                  : Effect.succeed([] as ReadonlyArray<{ source: string; handoff: string }>),
                sql`SELECT attempt.attempt_id AS id, attempt.provider_turn_id AS "providerTurnId"
            FROM orchestration_v2_projection_run_attempts AS attempt
            JOIN orchestration_v2_projection_runs AS run
              ON attempt.attempt_id = json_extract(run.payload_json, '$.activeAttemptId')
            WHERE run.thread_id = ${threadId} AND run.ordinal = ${targetOrdinal}
              AND run.status != 'rolled_back' AND attempt.thread_id = ${threadId}`,
                sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_runs
            WHERE thread_id = ${threadId} AND ordinal > ${targetOrdinal}
              AND status IN ('completed', 'interrupted', 'failed', 'cancelled')
            ORDER BY ordinal ASC`,
                sql<{ readonly active: number }>`SELECT EXISTS (
            SELECT 1 FROM orchestration_v2_projection_runs
            WHERE thread_id = ${threadId}
              AND status IN ('running', 'waiting')
          ) AS active`,
                sql<PayloadRow>`SELECT session.payload_json
            FROM orchestration_v2_projection_provider_sessions AS session
            JOIN orchestration_v2_projection_provider_session_bindings AS binding
              ON binding.provider_session_id = session.provider_session_id
            WHERE binding.thread_id = ${threadId}
              AND session.provider_session_id = ${providerThread.providerSessionId}`,
                sql<{ readonly id: RunAttemptId }>`SELECT attempt.attempt_id AS id
            FROM orchestration_v2_projection_runs AS run
              INDEXED BY orchestration_v2_projection_runs_thread_status_idx
            CROSS JOIN orchestration_v2_projection_run_attempts AS attempt
              ON attempt.run_id = run.run_id
            WHERE run.thread_id = ${threadId} AND run.status = 'rolled_back'
              AND attempt.thread_id = ${threadId}`,
                sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_checkpoints
            WHERE thread_id = ${threadId} AND status <> 'stale'
              -- Baselines carry no app run ordinal; theirs is the run's ordinal.
              AND ((scope_id = ${scope.id}
                  AND COALESCE(app_run_ordinal, ordinal_within_scope) > ${targetOrdinal})
                -- Repository checkpoints carry no app run ordinal; theirs is the run's ordinal.
                OR (ordinal_within_scope > ${targetOrdinal} AND scope_id IN (
                  SELECT scope_id FROM orchestration_v2_projection_checkpoint_scopes
                  WHERE thread_id = ${threadId} AND kind = 'manual')))
            ORDER BY scope_id = ${scope.id} DESC, scope_id ASC, ordinal_within_scope ASC`,
              ],
              { concurrency: "unbounded" },
            );
            const rewindHandoff =
              rewindHandoffRows[0] === undefined
                ? undefined
                : findProviderHandoffAtRewindBoundary(
                    providerThread,
                    yield* decodeRunPayload(rewindHandoffRows[0].source),
                    [yield* decodeContextHandoffPayload(rewindHandoffRows[0].handoff)],
                  );
            const targetAttempt = (yield* decodeRollbackTargetAttempts(attemptRows))[0];
            const runsToRollback = yield* decodeRows(decodeRunPayload, threadId)(runRows);
            const rolledBackRunIds = runsToRollback.map((run) => run.id);
            const [nodeRows, turnRows, discardedInlineHandoffRows, discardedPlanRows] =
              yield* Effect.all(
                [
                  sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_nodes
            WHERE thread_id = ${threadId} AND ${sql.in(
              "node_id",
              runsToRollback.map((run) => run.rootNodeId),
            )}
            ORDER BY node_id ASC`,
                  sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_provider_turns
            WHERE thread_id = ${threadId} AND (
              provider_thread_id = ${providerThread.id}
              OR provider_turn_id = ${targetAttempt?.providerTurnId ?? null}
              OR run_attempt_id = ${targetAttempt?.id ?? null})
            ORDER BY provider_thread_id ASC, ordinal ASC`,
                  rolledBackRunIds.length === 0
                    ? Effect.succeed<ReadonlyArray<PayloadRow>>([])
                    : sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_context_handoffs
            WHERE thread_id = ${threadId}
              AND to_provider_thread_id = ${providerThread.id}
              AND json_extract(payload_json, '$.delivery.status') = 'inline'
              AND (
                json_extract(payload_json, '$.delivery.runId') IN ${sql.in(rolledBackRunIds)}
                OR (
                  json_extract(payload_json, '$.delivery.runId') IS NULL
                  AND target_run_id IN ${sql.in(rolledBackRunIds)}
                )
              )
            ORDER BY rowid ASC`,
                  rolledBackRunIds.length === 0
                    ? Effect.succeed<ReadonlyArray<PayloadRow>>([])
                    : sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_plans
            WHERE thread_id = ${threadId} AND status <> 'superseded'
              AND run_id IN ${sql.in(rolledBackRunIds)}
            ORDER BY plan_id ASC`,
                ],
                { concurrency: "unbounded" },
              );
            return {
              ...context,
              rewindHandoff,
              discardedPlans: yield* decodeRows(decodePlanJson, threadId)(discardedPlanRows),
              discardedInlineHandoffs: yield* decodeRows(
                decodeContextHandoffPayload,
                threadId,
              )(discardedInlineHandoffRows),
              targetAttempt,
              runsToRollback,
              hasActiveRun: activeRunRows[0]?.active === 1,
              providerSession:
                sessionRows[0] === undefined
                  ? undefined
                  : yield* decodeProviderSessionPayload(sessionRows[0].payload_json),
              rolledBackAttemptIds: rolledBackAttempts.map(({ id }) => id),
              rootNodes: yield* decodeRows(decodeNodePayload, threadId)(nodeRows),
              providerTurns: yield* decodeRows(decodeProviderTurnPayload, threadId)(turnRows),
              staleCheckpoints: yield* decodeRows(decodeCheckpointPayload, threadId)(staleRows),
            };
          }),
        )
        .pipe(Effect.mapError(controlReadError(threadId)));

    const getRunMessage: ProjectionStoreV2Shape["getRunMessage"] = (threadId, runId) =>
      atomicThreadBatch(threadId, [
        sql<PayloadRow>`
          SELECT message.payload_json FROM orchestration_v2_projection_messages AS message
          JOIN orchestration_v2_projection_runs AS run
            ON message.message_id = json_extract(run.payload_json, '$.userMessageId')
          WHERE run.thread_id = ${threadId} AND run.run_id = ${runId}
            AND message.thread_id = ${threadId}`,
      ]).pipe(
        Effect.flatMap(([rows]) =>
          rows[0] === undefined ? Effect.undefined : decodeMessagePayload(rows[0].payload_json),
        ),
        Effect.mapError(controlReadError(threadId)),
      );

    const getDelegatedChildControls: ProjectionStoreV2Shape["getDelegatedChildControls"] = (
      threadId,
      { taskIds, windowSize },
    ) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const records = yield* getThreadRecords(
              threadId,
              ["messages", "subagents", "providerThreads", "turnItems"],
              {
                messageRoles: ["user"],
                delegatedTaskMessagesOnly: true,
                turnItemTypes: ["user_message", "notification"],
                turnItemStatuses: ["pending"],
                omitSettledSubagents: true,
              },
            );
            // Spells migration 84's order and predicate so the window walks that index.
            const windowRows = yield* sql<PayloadRow & { readonly completed_at: string | null }>`
              SELECT payload_json, completed_at FROM orchestration_v2_projection_runs
              WHERE thread_id = ${threadId}
                AND status <> 'queued'
                AND NOT (status = 'cancelled' AND json_extract(payload_json, '$.startedAt') IS NULL)
              ORDER BY (completed_at IS NULL) DESC, completed_at DESC, ordinal DESC, run_id DESC
              LIMIT ${windowSize}
            `;
            const window = yield* decodeRows(decodeRunPayload, threadId)(windowRows);
            const last = window.length < windowSize ? undefined : window.at(-1);
            const floorCompletedAt = windowRows.at(-1)?.completed_at ?? null;
            // A window ending in unfinished runs bounds nothing, so read the whole thread.
            const floor = floorCompletedAt === null ? undefined : last;
            const rest = yield* (
              last !== undefined && floor === undefined
                ? sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_runs
              WHERE thread_id = ${threadId}`
                : sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_runs
              WHERE thread_id = ${threadId}
                AND status IN ('preparing', 'queued', 'starting', 'running', 'waiting')
              UNION
              SELECT payload_json FROM orchestration_v2_projection_runs
              WHERE thread_id = ${threadId} AND json_valid(payload_json)
                AND json_extract(payload_json, '$.delegatedTaskId') IS NOT NULL
                AND json_extract(payload_json, '$.delegatedTaskId')
                  IN (SELECT value FROM json_each(${encodeIdList(taskIds)}))
              UNION
              -- Unstarted cancelled runs are outside the window's index.
              SELECT payload_json FROM orchestration_v2_projection_runs
              WHERE thread_id = ${threadId} AND status = 'cancelled'
                ${floor === undefined ? sql`` : sql`AND (completed_at IS NULL OR completed_at >= ${floorCompletedAt})`}`
            ).pipe(Effect.flatMap(decodeRows(decodeRunPayload, threadId)));
            const runs = new Map([...window, ...rest].map((run) => [run.id, run]));
            if (floor !== undefined) {
              const missingInstances = new Set<ProviderInstanceId>();
              for (const run of rest) {
                if (run.status !== "queued" || run.queueHeld === true) continue;
                missingInstances.add(run.providerInstanceId);
              }
              // A queued wake can follow the thread to a different provider.
              if (missingInstances.size > 0)
                missingInstances.add(records.thread.modelSelection.instanceId);
              for (const run of window) missingInstances.delete(run.providerInstanceId);
              if (missingInstances.size > 0) {
                const latest = yield* sql<PayloadRow>`
                  SELECT run.payload_json FROM json_each(${encodeIdList([...missingInstances])}) AS instance
                  CROSS JOIN orchestration_v2_projection_runs AS run ON run.run_id = (
                    SELECT run_id FROM orchestration_v2_projection_runs
                      INDEXED BY orchestration_v2_projection_runs_thread_instance_idx
                    WHERE thread_id = ${threadId} AND provider_instance_id = instance.value
                      AND status <> 'queued'
                      AND NOT (status = 'cancelled' AND json_extract(payload_json, '$.startedAt') IS NULL)
                    ORDER BY (completed_at IS NULL) DESC, completed_at DESC, ordinal DESC, run_id DESC
                    LIMIT 1
                  )`;
                for (const run of yield* decodeRows(decodeRunPayload, threadId)(latest)) {
                  runs.set(run.id, run);
                }
              }
            }
            const requested = new Set<RunId>();
            for (;;) {
              const wakeRunIds = [
                ...new Set(
                  records.messages.flatMap((message) =>
                    message.runId !== null &&
                    message.delegatedCompletion !== undefined &&
                    runs.has(message.delegatedCompletion.parentRunId) &&
                    !runs.has(message.runId) &&
                    !requested.has(message.runId)
                      ? [message.runId]
                      : [],
                  ),
                ),
              ];
              if (wakeRunIds.length === 0) break;
              for (const id of wakeRunIds) requested.add(id);
              const wakes = yield* getThreadRecords(threadId, ["runs"], { runIds: wakeRunIds });
              for (const run of wakes.runs) runs.set(run.id, run);
            }
            return {
              ...records,
              runs: [...runs.values()].toSorted((a, b) => a.ordinal - b.ordinal),
              runsFloor: floor,
            };
          }),
        )
        .pipe(Effect.mapError(controlReadError(threadId)));

    const getRun: ProjectionStoreV2Shape["getRun"] = (threadId, runId) =>
      atomicThreadBatch(threadId, [
        sql<PayloadRow>`
          SELECT payload_json FROM orchestration_v2_projection_runs
          WHERE run_id = ${runId} AND thread_id = ${threadId}`,
      ]).pipe(
        Effect.flatMap(([rows]) =>
          rows[0] === undefined ? Effect.undefined : decodeRunPayload(rows[0].payload_json),
        ),
        Effect.mapError(controlReadError(threadId)),
      );

    const hasRunForDelegatedTask: ProjectionStoreV2Shape["hasRunForDelegatedTask"] = (
      threadId,
      taskId,
    ) =>
      sql`
        SELECT 1 FROM orchestration_v2_projection_runs
          INDEXED BY orchestration_v2_projection_runs_delegated_task_idx
        WHERE thread_id = ${threadId} AND json_valid(payload_json)
          AND json_extract(payload_json, '$.delegatedTaskId') IS NOT NULL
          AND json_extract(payload_json, '$.delegatedTaskId') = ${taskId}
        LIMIT 1
      `.pipe(
        Effect.map((rows) => rows.length > 0),
        Effect.mapError(controlReadError(threadId)),
      );

    const canStartQueuedRun: ProjectionStoreV2Shape["canStartQueuedRun"] = (threadId) =>
      atomicThreadBatch(threadId, [
        sql<{ readonly ready: number }>`
          SELECT 1 AS ready FROM orchestration_v2_projection_threads AS thread
          WHERE thread.thread_id = ${threadId} AND thread.archived_at IS NULL AND thread.deleted_at IS NULL
            AND EXISTS (SELECT 1 FROM orchestration_v2_projection_runs
              WHERE thread_id = ${threadId} AND status = 'queued'
                AND json_extract(payload_json, '$.queueHeld') IS NOT 1)
            AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_runs
              WHERE thread_id = ${threadId}
                AND status IN ('preparing', 'starting', 'running', 'waiting'))`,
      ]).pipe(
        Effect.map(([rows]) => rows.length > 0),
        Effect.mapError(controlReadError(threadId)),
      );

    const getHeldQueuedRuns: ProjectionStoreV2Shape["getHeldQueuedRuns"] = (threadId) =>
      sql<PayloadRow>`
        SELECT payload_json FROM orchestration_v2_projection_runs
          INDEXED BY orchestration_v2_projection_runs_thread_status_idx
        WHERE thread_id = ${threadId} AND status = 'queued'
          AND json_extract(payload_json, '$.queueHeld') IS 1
        ORDER BY ordinal ASC
      `.pipe(
        Effect.flatMap(decodeRows(decodeRunPayload, threadId)),
        Effect.mapError(controlReadError(threadId)),
      );

    const getMessageCount: ProjectionStoreV2Shape["getMessageCount"] = (threadId) =>
      sql<{
        count: number;
      }>`SELECT COUNT(*) AS count FROM orchestration_v2_projection_messages WHERE thread_id = ${threadId}`.pipe(
        Effect.map((rows) => rows[0]?.count ?? 0),
        Effect.mapError(controlReadError(threadId)),
      );

    const hasMessages: ProjectionStoreV2Shape["hasMessages"] = (threadId) =>
      sql<{
        found: number;
      }>`SELECT 1 AS found FROM orchestration_v2_projection_messages WHERE thread_id = ${threadId} LIMIT 1`.pipe(
        Effect.map((rows) => rows.length > 0),
        Effect.mapError(controlReadError(threadId)),
      );
    // Settled tool output reaches the export unchanged, so its text bytes are a floor (active
    // commands are excluded because live-tail overlay can shorten them). Other stored bytes are not
    // a floor: decoding drops fields; rolled-back runs hide rows; inherited fork rows only add.
    // Payload parsing runs only when tool rows exceed `limit`.
    const getTranscriptByteFloor: ProjectionStoreV2Shape["getTranscriptByteFloor"] = (
      threadId,
      limit,
    ) =>
      sql<{ bytes: number }>`
        WITH tool_rows AS (
          SELECT payload_json FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ${threadId}
            AND (
              type = 'dynamic_tool'
              OR (type = 'command_execution' AND status NOT IN ('pending', 'running', 'waiting'))
            )
            AND (run_id IS NULL OR run_id NOT IN (
              SELECT run_id FROM orchestration_v2_projection_runs
              WHERE thread_id = ${threadId} AND status = 'rolled_back'
            ))
        )
        SELECT CASE
          WHEN (SELECT COALESCE(SUM(octet_length(payload_json)), 0) FROM tool_rows) <= ${limit}
            THEN 0
          -- A running total stops at the row that passes the limit instead of parsing every output.
          ELSE COALESCE((
            SELECT total FROM (
              SELECT SUM(bytes) OVER (ROWS UNBOUNDED PRECEDING) AS total FROM (
                -- json_valid is false past SQLite's nesting limit, where json_tree would fail.
                SELECT CASE WHEN json_valid(payload_json) THEN (
                  SELECT COALESCE(SUM(octet_length(leaf.value)), 0)
                  FROM json_tree(tool_rows.payload_json, '$.output') AS leaf
                  WHERE leaf.type = 'text'
                ) ELSE 0 END AS bytes
                FROM tool_rows
              )
            )
            WHERE total > ${limit}
            LIMIT 1
          ), 0)
        END AS bytes
      `.pipe(
        Effect.map((rows) => rows[0]?.bytes ?? 0),
        Effect.mapError(controlReadError(threadId)),
      );
    const getRunCount: ProjectionStoreV2Shape["getRunCount"] = (threadId) =>
      sql<{
        count: number;
      }>`SELECT COUNT(*) AS count FROM orchestration_v2_projection_runs WHERE thread_id = ${threadId}`.pipe(
        Effect.map((rows) => rows[0]?.count ?? 0),
        Effect.mapError(controlReadError(threadId)),
      );
    /**
     * The roots a thread's family is stored under: its own, and the one of each thread a captain
     * took over, which a child that started during the move can still name.
     */
    const familyRootIds = (threadId: ThreadId) => {
      const ownRoot = sql`(
        SELECT json_extract(member.payload_json, '$.lineage.rootThreadId')
        FROM orchestration_v2_projection_threads member
        WHERE member.thread_id = ${threadId}
      )`;
      return sql`(
        SELECT ${ownRoot}
        UNION ALL
        SELECT json_extract(moved.payload_json, '$.takenOver.lineage.rootThreadId')
        FROM orchestration_v2_projection_threads moved
        WHERE CASE WHEN json_valid(moved.payload_json)
            THEN json_extract(moved.payload_json, '$.lineage.rootThreadId') END = ${ownRoot}
          AND json_type(moved.payload_json, '$.takenOver') = 'object'
      )`;
    };
    const listAppOwnedChildThreadIds: ProjectionStoreV2Shape["listAppOwnedChildThreadIds"] = (
      threadId,
    ) =>
      sql<{ readonly thread_id: string }>`SELECT t.thread_id
        FROM orchestration_v2_projection_threads t
        WHERE CASE WHEN json_valid(t.payload_json)
            THEN json_extract(t.payload_json, '$.lineage.rootThreadId') END
            IN ${familyRootIds(threadId)}
          AND t.deleted_at IS NULL
          AND json_extract(t.payload_json, '$.lineage.parentThreadId') = ${threadId}
          AND json_extract(t.payload_json, '$.lineage.relationshipToParent') = 'subagent'
          AND json_extract(t.payload_json, '$.creationSource') IS NOT 'provider'
        ORDER BY t.created_at, t.thread_id`.pipe(
        Effect.map((rows) => rows.map((row) => ThreadId.make(row.thread_id))),
        Effect.mapError(controlReadError(threadId)),
      );
    // Stricter than Stop's own check, which still decides for every child this leaves out. A child
    // with a missing or unreadable thread row is left out too.
    const listIdleAppOwnedChildThreadIds: ProjectionStoreV2Shape["listIdleAppOwnedChildThreadIds"] =
      (threadId) =>
        sql<{ readonly thread_id: string }>`
        SELECT t.thread_id
        FROM (
          SELECT DISTINCT child_thread_id FROM orchestration_v2_projection_subagents
          WHERE thread_id = ${threadId} AND origin = 'app_owned' AND child_thread_id IS NOT NULL
        ) AS child
        CROSS JOIN orchestration_v2_projection_threads AS t ON t.thread_id = child.child_thread_id
        WHERE CASE WHEN json_valid(t.payload_json)
            THEN COALESCE(json_type(t.payload_json, '$.limitRecovery'), 'null') = 'null'
              AND NOT EXISTS (
                SELECT 1 FROM json_each(t.payload_json, '$.pullRequests') AS link
                WHERE CASE WHEN link.type = 'object'
                  THEN json_type(link.value, '$.watch') IS NOT NULL
                  ELSE 1 END
              )
            ELSE 0 END
          AND NOT EXISTS (
            SELECT 1 FROM orchestration_v2_projection_subagents AS nested
            WHERE nested.thread_id = t.thread_id
          )
          AND NOT EXISTS (
            SELECT 1 FROM orchestration_v2_projection_runs AS live
            WHERE live.thread_id = t.thread_id
              AND live.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
          )
          AND COALESCE((
            SELECT latest.status FROM orchestration_v2_projection_runs AS latest
            WHERE latest.thread_id = t.thread_id
            ORDER BY latest.ordinal DESC LIMIT 1
          ), '') NOT IN ('cancelled', 'failed')
          AND NOT EXISTS (
            SELECT 1 FROM orchestration_v2_projection_runs
            WHERE thread_id = t.thread_id
              AND CASE WHEN json_valid(payload_json)
                THEN json_type(payload_json, '$.delegatedCompletion.delivery') = 'object'
                ELSE 0 END
          )
          AND NOT EXISTS (
            SELECT 1 FROM orchestration_v2_projection_turn_items AS item
              INDEXED BY orchestration_v2_projection_turn_items_active_ordinal_idx
            WHERE item.thread_id = t.thread_id
              AND item.status IN ('pending', 'running', 'waiting')
          )
          AND t.thread_id NOT IN (
            SELECT thread_id FROM orchestration_v2_projection_provider_threads
              INDEXED BY orchestration_v2_projection_provider_threads_pending_tasks_idx
            WHERE thread_id IS NOT NULL AND ${providerThreadHasPendingBackgroundTasks}
          )
          AND t.thread_id NOT IN (
            SELECT owner.thread_id FROM orchestration_v2_projection_nodes AS owner
            WHERE owner.node_id IN (
              SELECT owner_node_id FROM orchestration_v2_projection_provider_threads
                INDEXED BY orchestration_v2_projection_provider_threads_pending_tasks_idx
              WHERE owner_node_id IS NOT NULL AND ${providerThreadHasPendingBackgroundTasks}
            )
          )`.pipe(
          Effect.map((rows) => rows.map((row) => ThreadId.make(row.thread_id))),
          Effect.mapError(controlReadError(threadId)),
        );
    // Subagents and side chats share their parent's root, so the root index bounds the read.
    const listLiveNestedThreads: ProjectionStoreV2Shape["listLiveNestedThreads"] = (threadId) =>
      sql<{
        readonly thread_id: string;
        readonly parent_thread_id: string;
        readonly project_id: string;
        readonly side_chat: number | null;
      }>`SELECT
          t.thread_id,
          t.project_id,
          json_extract(t.payload_json, '$.lineage.sideChat') AS side_chat,
          json_extract(t.payload_json, '$.lineage.parentThreadId') AS parent_thread_id
        FROM orchestration_v2_projection_threads t
        WHERE CASE WHEN json_valid(t.payload_json)
            THEN json_extract(t.payload_json, '$.lineage.rootThreadId') END
            IN ${familyRootIds(threadId)}
          AND t.deleted_at IS NULL
          AND json_extract(t.payload_json, '$.lineage.parentThreadId') IS NOT NULL
          AND (json_extract(t.payload_json, '$.lineage.relationshipToParent') = 'subagent'
            OR json_extract(t.payload_json, '$.lineage.sideChat') = 1)
        ORDER BY t.thread_id`.pipe(
        Effect.map((rows) =>
          rows.map((row) => ({
            threadId: ThreadId.make(row.thread_id),
            parentThreadId: ThreadId.make(row.parent_thread_id),
            projectId: ProjectId.make(row.project_id),
            sideChat: row.side_chat === 1,
          })),
        ),
        Effect.mapError(controlReadError(threadId)),
      );
    const hasPendingDelegatedCompletion: ProjectionStoreV2Shape["hasPendingDelegatedCompletion"] =
      Effect.fn("ProjectionStore.hasPendingDelegatedCompletion")((childThreadId) =>
        sql`SELECT 1 FROM orchestration_v2_projection_subagents AS task
        LEFT JOIN orchestration_v2_projection_runs AS owner ON owner.run_id = task.run_id
        WHERE task.child_thread_id = ${childThreadId} AND task.origin = 'app_owned'
          AND (json_extract(task.payload_json, '$.result') IS NULL
            OR (task.completion_delivery_state = 'claimed'
              AND json_extract(owner.payload_json, '$.delegatedCompletion.disposition') = 'open'
              AND json_type(owner.payload_json, '$.delegatedCompletion.delivery') = 'object'))
        LIMIT 1`.pipe(
          Effect.map((rows) => rows.length > 0),
          Effect.mapError(controlReadError(childThreadId)),
        ),
      );
    const getNextTurnItemOrdinal: ProjectionStoreV2Shape["getNextTurnItemOrdinal"] = (threadId) =>
      sql<{ ordinal: number | null }>`SELECT MAX(ordinal) AS ordinal
        FROM orchestration_v2_projection_turn_items WHERE thread_id = ${threadId} AND inline_work_output >= 0`.pipe(
        Effect.map((rows) => (rows[0]?.ordinal ?? 0) + 1),
        Effect.mapError(controlReadError(threadId)),
      );

    const getTurnItem: ProjectionStoreV2Shape["getTurnItem"] = ({ threadId, itemId }) =>
      sql<{ payload_json: string }>`SELECT payload_json
        FROM orchestration_v2_projection_turn_items
        WHERE turn_item_id = ${itemId} AND thread_id = ${threadId}`.pipe(
        Effect.flatMap((rows) =>
          rows[0] === undefined
            ? Effect.succeed(null)
            : decodeTurnItemPayload(rows[0].payload_json),
        ),
        Effect.flatMap((item) => {
          if (item?.type !== "notification" || item.detail?.trim() || item.runId === null) {
            return Effect.succeed(item);
          }
          const prefix = truncatedCommandNotificationPrefix(item);
          if (prefix === undefined) return Effect.succeed(item);
          // The legacy notice has no command ID. A unique prefix within the same run is enough.
          return sql<{ command: string }>`
            SELECT DISTINCT trim(json_extract(payload_json, '$.input'), ${JAVASCRIPT_TRIM_WHITESPACE}) AS command
            FROM orchestration_v2_projection_turn_items
            WHERE inline_work_output >= 0 AND thread_id = ${threadId} AND run_id = ${item.runId}
              AND ordinal < ${item.ordinal} AND type = 'command_execution'
              AND provider_thread_id IS ${item.providerThreadId}
              AND substr(ltrim(json_extract(payload_json, '$.input'), ${JAVASCRIPT_TRIM_WHITESPACE}), 1, length(${prefix})) = ${prefix}
            LIMIT 2
          `.pipe(
            Effect.map((commands) =>
              commands.length === 1 ? { ...item, detail: commands[0]!.command } : item,
            ),
          );
        }),
        Effect.mapError(controlReadError(threadId)),
      );

    // A run fork shows its source's history through the fork run without copying it, and every
    // run fork below it shows that history too. Returns the last source run live forks show, with
    // and without `leavingForkId`.
    const lastRunsShownByLiveForks = (threadId: ThreadId, leavingForkId: ThreadId) =>
      sql<{ with_fork: number | null; without_fork: number | null }>`
        WITH RECURSIVE showing(thread_id, deleted_at, through) AS (
          SELECT fork.thread_id, fork.deleted_at, fork_run.ordinal
          FROM orchestration_v2_projection_context_transfers AS transfer
          JOIN orchestration_v2_projection_threads AS fork
            ON fork.thread_id = transfer.target_thread_id
          JOIN orchestration_v2_projection_runs AS fork_run
            ON fork_run.run_id = json_extract(fork.payload_json, '$.forkedFrom.runId')
          WHERE transfer.source_thread_id = ${threadId}
            AND transfer.type = 'fork'
            AND fork_run.thread_id = ${threadId}
            AND json_extract(fork.payload_json, '$.forkedFrom.type') = 'run'
            AND json_extract(fork.payload_json, '$.forkedFrom.threadId') = ${threadId}
            AND json_extract(fork.payload_json, '$.lineage.sideChat') IS NOT 1
          UNION
          SELECT child.thread_id, child.deleted_at, showing.through
          FROM showing
          JOIN orchestration_v2_projection_context_transfers AS transfer
            ON transfer.source_thread_id = showing.thread_id AND transfer.type = 'fork'
          JOIN orchestration_v2_projection_threads AS child
            ON child.thread_id = transfer.target_thread_id
          WHERE json_extract(child.payload_json, '$.forkedFrom.type') = 'run'
            AND json_extract(child.payload_json, '$.forkedFrom.threadId') = showing.thread_id
            AND json_extract(child.payload_json, '$.lineage.sideChat') IS NOT 1
        )
        SELECT
          MAX(through) AS with_fork,
          MAX(CASE WHEN thread_id <> ${leavingForkId} THEN through END) AS without_fork
        FROM showing
        WHERE deleted_at IS NULL
      `.pipe(Effect.map((rows) => rows[0] ?? { with_fork: null, without_fork: null }));

    const isRunShownByLiveFork: ProjectionStoreV2Shape["isRunShownByLiveFork"] = Effect.fn(
      "ProjectionStore.isRunShownByLiveFork",
    )(
      function* (threadId, runId) {
        const shown = yield* lastRunsShownByLiveForks(threadId, threadId);
        const rows = yield* sql`
          SELECT 1 FROM orchestration_v2_projection_runs
          WHERE thread_id = ${threadId} AND run_id = ${runId} AND ordinal <= ${shown.with_fork}
        `;
        return rows.length > 0;
      },
      (effect, threadId) => effect.pipe(Effect.mapError(controlReadError(threadId))),
    );

    // A row with no run predates every run (-1), so any live fork shows it.
    const runOrdinalBetween = (runIdColumn: string, from: number, through: number) => sql`
      COALESCE((
        SELECT run.ordinal FROM orchestration_v2_projection_runs AS run
        WHERE run.run_id = ${sql.literal(runIdColumn)}
      ), -1) BETWEEN ${from} AND ${through}
    `;

    const runAttachmentIds = Effect.fn("ProjectionStore.runAttachmentIds")(function* (
      threadId: ThreadId,
      from: number,
      through: number,
    ) {
      // Every rendered page and MCP app sets inline_work_output. A stopped recording does not, but
      // its result is a few short fields. Other tool outputs, gigabytes in a long thread, stay unread.
      const hasRenderMarker = sql`CASE
        WHEN item.inline_work_output = 1 THEN item.payload_json LIKE '%htmlRender%'
          OR item.payload_json LIKE ${`%${MCP_APP_OUTPUT_KEY}%`}
          OR item.payload_json LIKE '%preview_recording_stop%'
        WHEN octet_length(item.payload_json) <= 65536
          THEN item.payload_json LIKE '%preview_recording_stop%'
        ELSE 0 END`;
      const itemInRuns = runOrdinalBetween("item.run_id", from, through);
      // A window that skips early runs is usually a few runs, so check the run first and
      // skip reading the other runs' large tool outputs. CASE keeps SQLite to that order.
      const isRenderInRuns =
        from <= -1
          ? sql`${hasRenderMarker} AND ${itemInRuns}`
          : sql`CASE WHEN ${itemInRuns} THEN ${hasRenderMarker} ELSE 0 END`;
      // One atomic batch keeps both reads on one reader and one snapshot.
      const [messages, answerFiles] = yield* NodeSqliteClient.atomicReadBatch(sql, [
        sql<{ id: string }>`
      SELECT DISTINCT json_extract(attachment.value, '$.id') AS id
      FROM orchestration_v2_projection_messages AS message,
        json_each(message.payload_json, '$.attachments') AS attachment
      WHERE message.thread_id = ${threadId}
        AND ${runOrdinalBetween("message.run_id", from, through)}
    `,
        sql<{ id: string }>`
      SELECT DISTINCT json_extract(attachment.value, '$.id') AS id
      FROM orchestration_v2_projection_turn_items AS item,
        json_each(item.payload_json, '$.questionAnswer.attachmentsByQuestionId') AS question,
        json_each(question.value) AS attachment
      WHERE item.thread_id = ${threadId}
        AND item.type = 'user_input_request'
        AND ${runOrdinalBetween("item.run_id", from, through)}
    `,
      ]);
      // Any output that quotes a marker matches, such as source code an agent read, so the
      // matches can total gigabytes. Keep only the ids of each page.
      const renders: string[] = [];
      yield* sql.withTransaction(
        Effect.gen(function* () {
          const keys = yield* sql<{ readonly rowid: number; readonly bytes: number }>`
            SELECT item.rowid AS rowid, octet_length(item.payload_json) AS bytes
            FROM orchestration_v2_projection_turn_items AS item
            WHERE item.thread_id = ${threadId}
              AND item.type = 'dynamic_tool'
              AND ${isRenderInRuns}
          `;
          yield* visitPayloadPages(keys, (_key, payload) =>
            Effect.sync(() => {
              if (payload === undefined) return;
              const { toolName, output } = parseEncodedPayload(payload);
              renders.push(
                ...threadHtmlRenderAttachmentIds(threadId, [
                  { toolName: typeof toolName === "string" ? toolName : null, output },
                ]),
              );
            }),
          );
        }),
      );
      return [...messages.map((row) => row.id), ...answerFiles.map((row) => row.id), ...renders];
    });

    const unshownRunAttachmentIds = Effect.fn("ProjectionStore.unshownRunAttachmentIds")(function* (
      threadId: ThreadId,
      from: number,
      through: number,
    ) {
      const candidates = yield* runAttachmentIds(threadId, from, through);
      if (from <= -1 || candidates.length === 0) return candidates;
      const retained = new Set(yield* runAttachmentIds(threadId, -1, from - 1));
      return candidates.filter((id) => !retained.has(id));
    });

    // Deleting a fork also frees what its deleted sources kept only for it.
    const getThreadAttachmentIds: ProjectionStoreV2Shape["getThreadAttachmentIds"] = Effect.fn(
      "ProjectionStore.getThreadAttachmentIds",
    )(
      function* (threadId, options) {
        const deletedSources = yield* sql<{ thread_id: ThreadId }>`
          WITH RECURSIVE source(thread_id) AS (
            SELECT json_extract(thread.payload_json, '$.forkedFrom.threadId')
            FROM orchestration_v2_projection_threads AS thread
            WHERE thread.thread_id = ${threadId}
              AND json_extract(thread.payload_json, '$.forkedFrom.type') = 'run'
              AND json_extract(thread.payload_json, '$.lineage.sideChat') IS NOT 1
            UNION
            SELECT json_extract(thread.payload_json, '$.forkedFrom.threadId')
            FROM orchestration_v2_projection_threads AS thread
            JOIN source USING (thread_id)
            WHERE thread.deleted_at IS NOT NULL
              AND json_extract(thread.payload_json, '$.forkedFrom.type') = 'run'
              AND json_extract(thread.payload_json, '$.lineage.sideChat') IS NOT 1
          )
          SELECT thread.thread_id
          FROM source
          JOIN orchestration_v2_projection_threads AS thread USING (thread_id)
          WHERE thread.deleted_at IS NOT NULL
        `;
        const afterRun = (ordinal: number | null) => (ordinal === null ? -1 : ordinal + 1);
        const own = yield* lastRunsShownByLiveForks(threadId, threadId);
        const released = yield* Effect.forEach(
          options?.includeShownByLiveFork ? [] : deletedSources,
          ({ thread_id: source }) =>
            lastRunsShownByLiveForks(source, threadId).pipe(
              Effect.flatMap((shown) =>
                shown.with_fork === null
                  ? Effect.succeed([])
                  : unshownRunAttachmentIds(source, afterRun(shown.without_fork), shown.with_fork),
              ),
            ),
        );
        // A guest's waiting files are pending uploads that no message row holds yet.
        const guestFiles = yield* sql<{ id: string }>`
          SELECT DISTINCT json_extract(attachment.value, '$.id') AS id
          FROM orchestration_v2_projection_threads AS thread,
            json_each(thread.payload_json, '$.guestShare.messages') AS message,
            json_each(message.value, '$.attachments') AS attachment
          WHERE thread.thread_id = ${threadId}
            AND json_extract(message.value, '$.status') = 'pending'
        `;
        return [
          ...new Set([
            ...(yield* unshownRunAttachmentIds(
              threadId,
              options?.includeShownByLiveFork ? -1 : afterRun(own.with_fork),
              Number.MAX_SAFE_INTEGER,
            )),
            ...guestFiles.map((row) => row.id),
            ...released.flat(),
          ]),
        ];
      },
      (effect, threadId) =>
        effect.pipe(Effect.mapError((cause) => new ProjectionStoreReadError({ threadId, cause }))),
    );

    const getMessagesById = Effect.fn("ProjectionStore.getMessagesById")(
      function* (threadId: ThreadId, messageIds: ReadonlyArray<MessageId>) {
        if (messageIds.length === 0)
          return new Map<MessageId, OrchestrationV2ConversationMessage>();
        const rows = yield* sql<PayloadRow>`
          SELECT message.payload_json
          FROM json_each(${encodeIdList([...new Set(messageIds)])}) AS requested
          CROSS JOIN orchestration_v2_projection_messages AS message
            ON message.message_id = requested.value
          WHERE message.thread_id = ${threadId}
        `;
        const messages = yield* decodeRows(decodeMessagePayload, threadId)(rows);
        return new Map(messages.map((message) => [message.id, message]));
      },
      (effect, threadId) => effect.pipe(Effect.mapError(controlReadError(threadId))),
    );

    const getProviderWakeUpIds = Effect.fn("ProjectionStore.getProviderWakeUpIds")(
      function* (threadId: ThreadId, messageIds: ReadonlyArray<MessageId>) {
        if (messageIds.length === 0) return new Set<MessageId>();
        const rows = yield* sql<{ readonly message_id: MessageId }>`
          SELECT message.message_id
          FROM json_each(${encodeIdList(messageIds)}) AS requested
          CROSS JOIN orchestration_v2_projection_messages AS message
            ON message.message_id = requested.value
          WHERE message.thread_id = ${threadId}
            AND json_extract(message.payload_json, '$.creationSource') = 'provider'
            AND json_extract(message.payload_json, '$.createdBy') = 'agent'
        `;
        return new Set(rows.map((row) => row.message_id));
      },
      (effect, threadId) => effect.pipe(Effect.mapError(controlReadError(threadId))),
    );

    const getForkSourceRunIds = Effect.fn("ProjectionStore.getForkSourceRunIds")(
      function* (threadId: ThreadId) {
        const rows = yield* sql<{ readonly run_ids: string }>`
          SELECT COALESCE(fork.fork_run_ids_json, (
            SELECT json_group_array(run.run_id)
            FROM orchestration_v2_projection_runs AS run
            WHERE run.thread_id = json_extract(fork.payload_json, '$.forkedFrom.threadId')
              AND run.ordinal <= (
                SELECT ordinal FROM orchestration_v2_projection_runs
                WHERE run_id = json_extract(fork.payload_json, '$.forkedFrom.runId')
              )
              AND NOT COALESCE(
                run.status = 'rolled_back' AND julianday(run.completed_at) < julianday(fork.created_at), 0
              )
          )) AS run_ids
          FROM orchestration_v2_projection_threads AS fork WHERE fork.thread_id = ${threadId}
        `;
        return yield* decodeForkRunIds(rows[0]?.run_ids ?? "[]");
      },
      (effect, threadId) => effect.pipe(Effect.mapError(controlReadError(threadId))),
    );

    const withPending = <A, E, R>(
      threadId: ThreadId,
      read: Effect.Effect<A, E, R>,
      overlay: (value: A, pending: ReadonlyArray<OrchestrationV2StoredEvent>) => A,
    ) =>
      Effect.flatMap(ProgressBuffer.view, (pending) => {
        if (!pending?.length) return read.pipe(Effect.mapError(controlReadError(threadId)));
        return sql
          .withTransaction(
            Effect.gen(function* () {
              const [row] = yield* sql<{
                last_sequence: number;
              }>`SELECT last_sequence FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId}`;
              return overlay(
                yield* read,
                pending.filter(
                  (stored) =>
                    stored.event.threadId === threadId &&
                    stored.sequence > (row?.last_sequence ?? 0),
                ),
              );
            }),
          )
          .pipe(Effect.mapError(controlReadError(threadId)));
      });

    const getThreadRecords: ProjectionStoreV2Shape["getThreadRecords"] = (
      threadId,
      fields,
      filter,
    ) =>
      sql
        .withTransaction(
          withPending(
            threadId,
            readCanonicalProjection(threadId, undefined, fields, filter),
            (projection, pending) => {
              const turns = new Map(
                pending.flatMap(({ event }) =>
                  event.type === "provider-turn.updated"
                    ? [[event.payload.id, event.payload] as const]
                    : [],
                ),
              );
              return {
                ...projection,
                providerTurns: projection.providerTurns.map((turn) => turns.get(turn.id) ?? turn),
              };
            },
          ),
        )
        .pipe(
          Effect.map(
            (projection) =>
              Object.fromEntries([
                ["thread", projection.thread],
                ...fields.map((field) => [field, projection[field]]),
              ]) as ProjectionRecords<(typeof fields)[number]>,
          ),
          Effect.mapError(controlReadError(threadId)),
        );

    const getRunProviderRecords: ProjectionStoreV2Shape["getRunProviderRecords"] = Effect.fn(
      "ProjectionStore.getRunProviderRecords",
    )(
      function* (threadId, runId, nodeId) {
        const controls = yield* getThreadRecords(threadId, ["runs", "nodes"], {
          runIds: [runId],
          nodeIds: [nodeId],
        });
        const run = controls.runs[0];
        const attemptIds = run?.activeAttemptId == null ? [] : [run.activeAttemptId];
        const records = yield* getThreadRecords(
          threadId,
          ["providerThreads", "providerTurns", "attempts"],
          {
            providerThreadIds: run?.providerThreadId == null ? [] : [run.providerThreadId],
            providerTurnAttemptIds: attemptIds,
            attemptIds,
          },
        );
        const attemptTurnId = records.attempts[0]?.providerTurnId;
        if (records.providerTurns.length > 0 || attemptTurnId == null)
          return { ...controls, ...records };
        // A steered run's attempt can point at a provider turn that another attempt started.
        const { providerTurns } = yield* getThreadRecords(threadId, ["providerTurns"], {
          providerTurnIds: [attemptTurnId],
        });
        return { ...controls, ...records, providerTurns };
      },
      (effect, threadId, _runId, _nodeId) =>
        sql.withTransaction(effect).pipe(Effect.mapError(controlReadError(threadId))),
    );

    const getRunCardRecords: ProjectionStoreV2Shape["getRunCardRecords"] = Effect.fn(
      "ProjectionStore.getRunCardRecords",
    )(
      function* (threadId, runId, nodeId, cardType) {
        const records = yield* getRunProviderRecords(threadId, runId, nodeId);
        const { turnItems } = yield* getThreadRecords(threadId, ["turnItems"], {
          turnItemTypes: [cardType],
        });
        return { ...records, turnItems };
      },
      (effect, threadId) =>
        sql.withTransaction(effect).pipe(Effect.mapError(controlReadError(threadId))),
    );

    const readThreadSequence = (threadId: ThreadId) =>
      sql<{ readonly last_sequence: number | null }>`
        SELECT last_sequence FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId}
      `.pipe(Effect.map(([row]) => row?.last_sequence ?? 0));

    const getThreadSnapshot: ProjectionStoreV2Shape["getThreadSnapshot"] = (threadId) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const [projection, snapshotSequence] = yield* Effect.all(
              [readProjection(threadId, new Set()), readThreadSequence(threadId)],
              { concurrency: "unbounded" },
            );
            // Deletion keeps the rows for surviving forks; a client reads the thread as gone.
            if (projection.thread.deletedAt !== null)
              return yield* new ProjectionStoreThreadNotFoundError({ threadId });
            return {
              schemaVersion: ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION,
              snapshotSequence,
              projection,
            };
          }),
        )
        .pipe(
          Effect.mapError((cause) =>
            isProjectionStoreThreadNotFoundError(cause) || isProjectionStoreReadError(cause)
              ? cause
              : new ProjectionStoreReadError({ threadId, cause }),
          ),
        );

    const timelineIndexCacheKey = (threadId: ThreadId, includeAttempts: boolean) =>
      `${includeAttempts ? "work" : "plain"}:${threadId}`;

    type TimelineWindowBaseRow = {
      readonly rowid: number;
      readonly turn_item_id: string;
      readonly run_id: string | null;
      readonly node_id: string | null;
      readonly type: OrchestrationV2TurnItem["type"];
      readonly status: OrchestrationV2TurnItem["status"];
      readonly ordinal: number;
      readonly persistent_output: number;
    };

    /** The columns of `TimelineWindowBaseRow` in order, as `readTimelineIndex` packs them. */
    type PackedTimelineRow = readonly [
      number,
      string,
      string | null,
      string | null,
      OrchestrationV2TurnItem["type"],
      OrchestrationV2TurnItem["status"],
      number,
      number,
    ];
    const unpackTimelineRows = (json: string) =>
      (JSON.parse(json) as ReadonlyArray<PackedTimelineRow>).map((row): TimelineWindowBaseRow => ({
        rowid: row[0],
        turn_item_id: row[1],
        run_id: row[2],
        node_id: row[3],
        type: row[4],
        status: row[5],
        ordinal: row[6],
        persistent_output: row[7],
      }));

    /**
     * Enriches covering-index timeline rows with message/error fields, run status, and latest
     * attempt metadata without touching turn-item, run, node, or attempt payloads for work rows.
     * Call inside a read transaction so rowid lookups observe one snapshot; `parentItemId` is only
     * populated for failed error rows (the only reader is `threadHistoryPaging.ts`).
     */
    const hydrateTimelineIndexItems = Effect.fnUntraced(function* (
      threadId: ThreadId,
      rows: ReadonlyArray<TimelineWindowBaseRow>,
      options: {
        readonly includePersistentOutput: boolean;
        readonly preloadedRunStatuses?: ReadonlyMap<string, OrchestrationV2Run["status"]>;
        readonly preloadedAttempts?: ReadonlyArray<TimelineIndexAttempt>;
      },
    ) {
      if (rows.length === 0) return [] as Array<TimelineIndexItem>;
      const metaRowIds: Array<number> = [];
      const distinctRunIds = new Set<string>();
      for (const row of rows) {
        if (row.run_id !== null) distinctRunIds.add(row.run_id);
        if (
          row.type === "user_message" ||
          row.type === "assistant_message" ||
          (row.type === "error" && row.status === "failed")
        ) {
          metaRowIds.push(row.rowid);
        }
      }
      const runIdList = [...distinctRunIds];
      const [metaRows, runStatusRows, attemptRows] = yield* Effect.all(
        [
          metaRowIds.length === 0
            ? Effect.succeed(
                [] as ReadonlyArray<{
                  readonly rowid: number;
                  readonly parent_item_id: string | null;
                  readonly input_intent: NonNullable<TimelineIndexItem["inputIntent"]> | null;
                  readonly created_by: "user" | "agent" | "system" | null;
                  readonly message_id: string | null;
                }>,
              )
            : sql<{
                readonly rowid: number;
                readonly parent_item_id: string | null;
                readonly input_intent: NonNullable<TimelineIndexItem["inputIntent"]> | null;
                readonly created_by: "user" | "agent" | "system" | null;
                readonly message_id: string | null;
              }>`
              SELECT
                item.rowid AS rowid,
                CASE WHEN item.type = 'error' AND item.status = 'failed' THEN item.parent_item_id END AS parent_item_id,
                CASE WHEN item.type = 'user_message' THEN json_extract(item.payload_json, '$.inputIntent') END AS input_intent,
                CASE WHEN item.type = 'user_message' THEN json_extract(item.payload_json, '$.createdBy') END AS created_by,
                CASE WHEN item.type IN ('user_message', 'assistant_message') THEN json_extract(item.payload_json, '$.messageId') END AS message_id
              FROM json_each(${encodeRowIdList(metaRowIds)}) AS wanted
              CROSS JOIN orchestration_v2_projection_turn_items AS item
                ON item.rowid = wanted.value`,
          options.preloadedRunStatuses !== undefined || runIdList.length === 0
            ? Effect.succeed(
                [] as ReadonlyArray<{
                  readonly run_id: string;
                  readonly status: OrchestrationV2Run["status"];
                }>,
              )
            : sql<{ readonly run_id: string; readonly status: OrchestrationV2Run["status"] }>`
              SELECT run.run_id, run.status
              FROM json_each(${encodeIdList(runIdList)}) AS wanted
              CROSS JOIN orchestration_v2_projection_runs AS run
                INDEXED BY orchestration_v2_projection_runs_run_status_idx
                ON run.run_id = wanted.value`,
          !options.includePersistentOutput ||
          options.preloadedAttempts !== undefined ||
          runIdList.length === 0
            ? Effect.succeed(
                [] as ReadonlyArray<{
                  readonly run_id: string;
                  readonly root_node_id: string;
                  readonly attempt_ordinal: number;
                  readonly attempt_id: string;
                  readonly status: string;
                }>,
              )
            : sql<{
                readonly run_id: string;
                readonly root_node_id: string;
                readonly attempt_ordinal: number;
                readonly attempt_id: string;
                readonly status: string;
              }>`
              SELECT attempt.run_id, attempt.root_node_id, attempt.attempt_ordinal,
                attempt.attempt_id, attempt.status
              FROM json_each(${encodeIdList(runIdList)}) AS wanted
              CROSS JOIN orchestration_v2_projection_run_attempts AS attempt
                INDEXED BY orchestration_v2_projection_run_attempts_root_latest_idx
                ON attempt.run_id = wanted.value`,
        ],
        { concurrency: "unbounded" },
      );

      const metaByRowId = new Map(metaRows.map((row) => [row.rowid, row]));
      const runStatuses =
        options.preloadedRunStatuses ??
        new Map(runStatusRows.map((row) => [row.run_id, row.status]));

      type Attempt = { readonly id: string; readonly status: string; readonly ordinal: number };
      const latestAttemptByRunRoot = new Map<string, Map<string, Attempt>>();
      const latestAttemptByRun = new Map<string, Attempt>();
      const recordAttempt = (
        runId: string,
        rootNodeId: string,
        ordinal: number,
        id: string,
        status: string,
      ) => {
        let byRoot = latestAttemptByRunRoot.get(runId);
        if (byRoot === undefined) {
          byRoot = new Map();
          latestAttemptByRunRoot.set(runId, byRoot);
        }
        const attempt = { id, status, ordinal };
        if (ordinal > (byRoot.get(rootNodeId)?.ordinal ?? -1)) byRoot.set(rootNodeId, attempt);
        if (ordinal > (latestAttemptByRun.get(runId)?.ordinal ?? -1))
          latestAttemptByRun.set(runId, attempt);
      };
      if (options.includePersistentOutput) {
        if (options.preloadedAttempts !== undefined) {
          for (const attempt of options.preloadedAttempts) {
            recordAttempt(
              String(attempt.runId),
              String(attempt.rootNodeId),
              attempt.attemptOrdinal,
              String(attempt.id),
              attempt.status,
            );
          }
        } else {
          for (const attempt of attemptRows) {
            recordAttempt(
              attempt.run_id,
              attempt.root_node_id,
              attempt.attempt_ordinal,
              attempt.attempt_id,
              attempt.status,
            );
          }
        }
      }

      const nodeRootByNodeId = new Map<string, string>();
      if (options.includePersistentOutput && latestAttemptByRunRoot.size > 0) {
        const neededNodeIds = new Set<string>();
        for (const row of rows) {
          if (
            row.node_id !== null &&
            row.run_id !== null &&
            latestAttemptByRunRoot.has(row.run_id)
          ) {
            neededNodeIds.add(row.node_id);
          }
        }
        if (neededNodeIds.size > 0) {
          // A LEFT JOIN keeps json_each outermost: a WHERE on node, or a CROSS JOIN with this
          // partial index hint, lets SQLite scan the node index instead of probing each id.
          const nodes = yield* sql<{
            readonly node_id: string | null;
            readonly root_node_id: string | null;
          }>`
            SELECT node.node_id, node.root_node_id
            FROM json_each(${encodeIdList([...neededNodeIds])}) AS wanted
            LEFT JOIN orchestration_v2_projection_nodes AS node
              INDEXED BY orchestration_v2_projection_nodes_root_idx
              ON node.node_id = wanted.value AND node.root_node_id IS NOT NULL`;
          for (const node of nodes) {
            if (node.node_id !== null && node.root_node_id !== null) {
              nodeRootByNodeId.set(node.node_id, node.root_node_id);
            }
          }
        }
      }

      return rows.map((row): TimelineIndexItem => {
        const meta = metaByRowId.get(row.rowid);
        const attempt =
          options.includePersistentOutput && row.run_id !== null && row.node_id !== null
            ? (latestAttemptByRunRoot
                .get(row.run_id)
                ?.get(nodeRootByNodeId.get(row.node_id) ?? row.node_id) ??
              // A finished step whose node is gone (see StepRetention).
              (nodeRootByNodeId.has(row.node_id) || !isStepNodeItem(row)
                ? undefined
                : latestAttemptByRun.get(row.run_id)))
            : undefined;
        return {
          id: TurnItemId.make(row.turn_item_id),
          threadId,
          runId: row.run_id === null ? null : RunId.make(row.run_id),
          nodeId: row.node_id === null ? null : NodeId.make(row.node_id),
          parentItemId: meta?.parent_item_id == null ? null : TurnItemId.make(meta.parent_item_id),
          rowid: row.rowid,
          type: row.type,
          status: row.status,
          ordinal: row.ordinal,
          runStatus: row.run_id === null ? undefined : runStatuses.get(row.run_id),
          attemptId: attempt?.id ?? null,
          attemptStatus: attempt?.status ?? null,
          persistentOutput: options.includePersistentOutput && row.persistent_output === 1,
          ...(meta?.input_intent == null ? {} : { inputIntent: meta.input_intent }),
          ...(meta?.created_by == null ? {} : { createdBy: meta.created_by }),
          ...(meta?.message_id == null ? {} : { messageId: MessageId.make(meta.message_id) }),
        };
      });
    });

    const readTimelineIndex: (
      threadId: ThreadId,
      seen: ReadonlySet<ThreadId>,
      includeAttempts?: boolean,
    ) => Effect.Effect<TimelineIndex, ProjectionStoreV2Error> = Effect.fn(
      "ProjectionStore.readTimelineIndex",
    )(
      function* (threadId: ThreadId, seen: ReadonlySet<ThreadId>, includeAttempts = false) {
        // Independent reads go to the worker together instead of one round trip each.
        const [{ thread }, runs, attempts, [packed]] = yield* Effect.all(
          [
            readCanonicalProjection(threadId, undefined, []),
            // A fork reads a rolled-back run with a cancelled attempt as cancelled, so both need startedAt.
            sql<TimelineIndexRun>`
              SELECT run_id AS id, status, ordinal,
                CASE WHEN status IN ('cancelled', 'rolled_back')
                  THEN json_extract(payload_json, '$.startedAt') END AS startedAt
              FROM orchestration_v2_projection_runs
              WHERE thread_id = ${threadId}
              ORDER BY ordinal ASC`,
            sql<TimelineIndexAttempt>`
              SELECT attempt_id AS id, run_id AS runId, root_node_id AS rootNodeId,
                attempt_ordinal AS attemptOrdinal, status
              FROM orchestration_v2_projection_run_attempts
              WHERE thread_id = ${threadId}`,
            // Copying one string from the worker costs a fraction of copying a row object per item.
            // The subquery takes its order from the covering index. An ORDER BY inside the
            // aggregate would sort every packed row again.
            sql<{ readonly items: string }>`
              SELECT json_group_array(json_array(
                rowid, turn_item_id, run_id, node_id, type, status, ordinal, persistent_output
              )) AS items
              FROM (
                SELECT item.rowid AS rowid, item.turn_item_id, item.run_id, item.node_id,
                  item.type, item.status, item.ordinal,
                  ${includeAttempts ? sql`item.inline_work_output` : sql`0`} AS persistent_output
                FROM orchestration_v2_projection_turn_items AS item
                WHERE item.thread_id = ${threadId} AND item.inline_work_output >= 0
                ORDER BY item.ordinal ASC, item.turn_item_id ASC
              )`,
          ],
          { concurrency: "unbounded" },
        );
        const records = { thread, runs, attempts };
        const rows = unpackTimelineRows(packed?.items ?? "[]");
        const runStatuses = new Map(runs.map((run) => [String(run.id), run.status]));
        const items = yield* hydrateTimelineIndexItems(threadId, rows, {
          includePersistentOutput: includeAttempts,
          preloadedRunStatuses: runStatuses,
          preloadedAttempts: attempts,
        });
        const local: Array<TimelineIndexRow> = items.map((item) => ({
          sourceThreadId: threadId,
          sourceItemId: item.id,
          visibility: "local",
          item,
        }));
        const isVisible = createOrchestrationV2TurnItemVisibility({
          runs,
          attempts,
          items,
        });
        const visible = local.filter((row) => isVisible(row.item));
        const fork = inheritedRunFork(thread);
        if (fork === null || seen.has(fork.threadId))
          return { records, threadIds: [threadId], local, visible };
        const source = yield* readTimelineIndex(
          fork.threadId,
          new Set([...seen, threadId]),
          includeAttempts,
        );
        const sourceRun = source.records.runs.find((run) => run.id === fork.runId);
        let inherited: Array<TimelineIndexRow> = [];
        if (sourceRun !== undefined) {
          const ordinals = forkMemberRunOrdinals(
            source.records.runs,
            yield* getForkSourceRunIds(threadId),
          );
          const isInheritedVisible = createInheritedTurnItemVisibility({
            runs: source.records.runs,
            attempts: source.records.attempts,
            items: source.local.map((row) => row.item),
          });
          inherited = [
            ...source.visible.filter(
              (row) => row.item.threadId !== fork.threadId || row.item.type === "fork",
            ),
            ...source.local.filter(
              (row) =>
                isInheritedVisible(row.item) &&
                isTurnItemAtOrBeforeRun({
                  historyOrigin: source.records.thread.historyOrigin,
                  itemRunId: row.item.runId,
                  runOrdinalById: ordinals,
                  sourceRunOrdinal: sourceRun.ordinal,
                }),
            ),
          ].map((row) => ({ ...row, visibility: "inherited" }));
        }
        const marker = makeForkMarkerTurnItem({
          targetProjection: records,
          sourceThreadId: fork.threadId,
          sourceRunId: fork.runId,
        });
        return {
          records,
          threadIds: [threadId, ...source.threadIds],
          local,
          visible: [
            ...inherited,
            {
              sourceThreadId: fork.threadId,
              sourceItemId: marker.id,
              visibility: "synthetic" as const,
              item: marker,
              synthetic: marker,
            },
            ...visible,
          ],
        };
      },
      (effect, threadId, _seen) =>
        effect.pipe(
          Effect.mapError((cause) =>
            isProjectionStoreThreadNotFoundError(cause) || isProjectionStoreReadError(cause)
              ? cause
              : new ProjectionStoreReadError({ threadId, cause }),
          ),
        ),
    );

    // Every committed projection write appends a thread event, so the newest event across the
    // index's threads identifies its snapshot; apply also drops entries for replayed writes. Step
    // retention deletes items without an event, so their count is part of the version. Call
    // inside the read transaction. Without the index hint SQLite walks every newer V2 event.
    const timelineVersion = (threadId: ThreadId, threadIds: ReadonlyArray<ThreadId>) =>
      sql<{ version: string }>`SELECT COALESCE(MAX(last_sequence), 0) || ':' || COALESCE((
          SELECT SUM(item_count) FROM orchestration_v2_projection_thread_item_counts
          WHERE thread_id IN ${sql.in(threadIds)}
        ), 0) AS version
        FROM orchestration_v2_projection_threads WHERE thread_id IN ${sql.in(threadIds)}`.pipe(
        Effect.map((rows) => rows[0]?.version ?? ""),
        Effect.mapError((cause) => new ProjectionStoreReadError({ threadId, cause })),
      );
    const readSnapshotTimelineIndex = Effect.fn("ProjectionStore.readSnapshotTimelineIndex")(
      function* (threadId: ThreadId, includeAttempts: boolean) {
        const key = timelineIndexCacheKey(threadId, includeAttempts);
        const cached = timelineIndexes.get(key);
        const index =
          cached !== undefined &&
          (yield* timelineVersion(threadId, cached.index.threadIds)) === cached.version
            ? cached.index
            : yield* readTimelineIndex(threadId, new Set(), includeAttempts);
        const version =
          index === cached?.index
            ? cached.version
            : yield* timelineVersion(threadId, index.threadIds);
        timelineIndexes.delete(key);
        timelineIndexes.set(key, { version, index });
        const oldest = timelineIndexes.keys().next();
        if (timelineIndexes.size > TIMELINE_INDEX_CACHE_LIMIT && oldest.done !== true)
          timelineIndexes.delete(oldest.value);
        return index;
      },
    );

    const getPullRequestThreadContext: ProjectionStoreV2Shape["getPullRequestThreadContext"] =
      Effect.fn("ProjectionStore.getPullRequestThreadContext")(
        function* (threadId) {
          const index = yield* readTimelineIndex(threadId, new Set());
          const { thread, runs } = yield* getThreadRecords(threadId, ["runs"]);
          const eligible = new Set<string>(HANDOFF_HISTORY_ITEM_TYPES);
          const rows = index.visible.flatMap(({ item, synthetic }) =>
            synthetic === undefined && item.rowid !== undefined && eligible.has(item.type)
              ? [{ rowid: item.rowid, type: item.type }]
              : [],
          );
          const past = toolRowsPastHandoff(rows);
          const rowids = rows.flatMap((row) => (past.has(row) ? [] : [row.rowid]));
          const sizes =
            rowids.length === 0
              ? []
              : yield* sql<{ readonly rowid: number; readonly bytes: number }>`
                  SELECT item.rowid AS rowid, octet_length(item.payload_json) AS bytes
                  FROM json_each(${encodeRowIdList(rowids)}) AS wanted
                  CROSS JOIN orchestration_v2_projection_turn_items AS item
                    ON item.rowid = wanted.value`;
          const bytes = new Map(sizes.map((row) => [row.rowid, row.bytes]));
          const history: OrchestrationV2TurnItem[] = [];
          // A key with no row has no payload, and its decode fails the read.
          yield* visitPayloadPages(
            rowids.map((rowid) => ({ rowid, bytes: bytes.get(rowid) ?? 0 })),
            (_key, payload) =>
              decodeTurnItemPayload(payload).pipe(
                Effect.map((item) => history.push(compactHandoffItem(item))),
              ),
          );
          return {
            thread,
            runs,
            visibleItems: index.visible.map(({ item }) => ({
              threadId: item.threadId,
              runId: item.runId,
            })),
            history,
            unreadItems: past.size,
          };
        },
        (effect, threadId) =>
          sql
            .withTransaction(effect)
            .pipe(
              Effect.mapError((cause) =>
                isProjectionStoreThreadNotFoundError(cause) || isProjectionStoreReadError(cause)
                  ? cause
                  : new ProjectionStoreReadError({ threadId, cause }),
              ),
            ),
      );

    const { searchThread, searchThreadStream } = yield* makeThreadFind((threadId) =>
      readSnapshotTimelineIndex(threadId, false).pipe(Effect.map((index) => index.visible)),
    );

    /**
     * Loads bounded turn-fold reply classification metadata for only the completed runs selected
     * for fold planning, keeping assistant text bodies out of the timeline index and its cache.
     */
    const readTurnFoldItemMeta = Effect.fn("ProjectionStore.readTurnFoldItemMeta")(
      function* (threadId: ThreadId, runs: ReadonlyArray<TurnFoldCandidateRun>) {
        if (runs.length === 0) return new Map<string, ReadonlyMap<string, TurnFoldItemMeta>>();
        const encodedRuns = yield* encodeTimelineSources(
          runs.map((run) => ({ threadId: String(run.sourceThreadId), id: run.runId })),
        );
        const rows = yield* sql<{
          readonly thread_id: string;
          readonly run_id: string;
          readonly turn_item_id: string;
          readonly assistant_text: string | null;
          readonly assistant_phase: string | null;
          readonly assistant_delivery: string | null;
          readonly assistant_streaming: number | null;
          readonly assistant_has_attachments: number;
          readonly is_workflow_subagent: number;
          readonly has_question_answer: number;
        }>`
        SELECT
          base.thread_id,
          base.run_id,
          base.turn_item_id,
          ${boundAssistantFoldTextSql(sql`base.assistant_raw_text`)} AS assistant_text,
          base.assistant_phase,
          base.assistant_delivery,
          base.assistant_streaming,
          base.assistant_has_attachments,
          base.is_workflow_subagent,
          base.has_question_answer
        FROM (
          SELECT
            item.thread_id,
            item.run_id,
            item.turn_item_id,
            CASE WHEN item.type = 'assistant_message' THEN json_extract(item.payload_json, '$.text') END AS assistant_raw_text,
            CASE WHEN item.type = 'assistant_message' THEN json_extract(item.payload_json, '$.phase') END AS assistant_phase,
            CASE WHEN item.type = 'assistant_message' THEN json_extract(item.payload_json, '$.delivery') END AS assistant_delivery,
            CASE WHEN item.type = 'assistant_message' THEN json_extract(item.payload_json, '$.streaming') END AS assistant_streaming,
            ${assistantHasAttachmentsSql(sql`item`)} AS assistant_has_attachments,
            ${isWorkflowSubagentSql(sql`item`)} AS is_workflow_subagent,
            CASE WHEN item.type = 'user_input_request' AND json_type(item.payload_json, '$.questionAnswer') IS NOT NULL THEN 1 ELSE 0 END AS has_question_answer
          FROM json_each(${encodedRuns}) AS wanted
          CROSS JOIN orchestration_v2_projection_turn_items AS item
            INDEXED BY orchestration_v2_projection_turn_items_fold_run_idx
            ON item.run_id = json_extract(wanted.value, '$.id')
              AND +item.thread_id = json_extract(wanted.value, '$.threadId')
              AND item.inline_work_output >= 0
          WHERE item.type IN ('assistant_message', 'subagent', 'user_input_request')
        ) AS base
      `;
        const metaByRunKey = new Map<string, Map<string, TurnFoldItemMeta>>();
        for (const run of runs) metaByRunKey.set(run.key, new Map());
        for (const row of rows) {
          const runMap = metaByRunKey.get(`${row.thread_id}:${row.run_id}`);
          if (runMap === undefined) continue;
          const phase = assistantPhase(row.assistant_phase);
          runMap.set(`${row.thread_id}:${row.turn_item_id}`, {
            ...(row.assistant_text === null ? {} : { text: row.assistant_text }),
            ...(phase === undefined ? {} : { phase }),
            ...(row.assistant_delivery === "async" ? { delivery: "async" as const } : {}),
            ...(row.assistant_streaming === null
              ? {}
              : { streaming: row.assistant_streaming === 1 }),
            ...(row.assistant_has_attachments === 1 ? { hasAttachments: true } : {}),
            ...(row.is_workflow_subagent === 1 ? { isWorkflowSubagent: true } : {}),
            ...(row.has_question_answer === 1 ? { hasQuestionAnswer: true } : {}),
          });
        }
        return metaByRunKey;
      },
      (effect, threadId) =>
        effect.pipe(Effect.mapError((cause) => new ProjectionStoreReadError({ threadId, cause }))),
    );

    /**
     * Index columns of the thread's own turn items that `where` selects, in timeline order. The
     * same columns as `readTimelineIndex`, which reads every row and stays as it is.
     */
    const readTimelineWindow = Effect.fn("ProjectionStore.readTimelineWindow")(function* (
      threadId: ThreadId,
      includePersistentOutput: boolean,
      where: Statement.Fragment,
      limit: Statement.Fragment = sql``,
      order: "ASC" | "DESC" = "ASC",
    ) {
      const rows = yield* sql<TimelineWindowBaseRow>`
        SELECT item.rowid AS rowid, item.turn_item_id, item.run_id, item.node_id,
          item.type, item.status, item.ordinal,
          ${includePersistentOutput ? sql`item.inline_work_output` : sql`0`} AS persistent_output
        FROM orchestration_v2_projection_turn_items AS item
        WHERE item.thread_id = ${threadId} AND item.inline_work_output >= 0 ${where}
        ORDER BY item.ordinal ${sql.literal(order)}, item.turn_item_id ${sql.literal(order)} ${limit}`;
      const orderedRows = order === "DESC" ? rows.toReversed() : rows;
      return yield* hydrateTimelineIndexItems(threadId, orderedRows, {
        includePersistentOutput,
      });
    });
    const localTimelineRow = (item: TimelineIndexItem): TimelineIndexRow => ({
      sourceThreadId: item.threadId,
      sourceItemId: item.id,
      visibility: "local",
      item,
    });

    /**
     * Reads parts of a thread's own timeline without indexing all of it. Null when a full index of
     * this snapshot is cached, or the thread shows fork ancestry and `allowInherited` is off. A fork
     * opened anyway counts positions from its own first row, so its caller falls back to the full
     * index wherever an answer depends on inherited rows.
     */
    const openLocalTimeline = Effect.fn("ProjectionStore.openLocalTimeline")(function* (
      threadId: ThreadId,
      includePersistentOutput = false,
      allowInherited = false,
    ) {
      // A read that only the full index can answer left it cached, and it answers faster than
      // a window. The key is the one `readSnapshotTimelineIndex` uses.
      const cached = timelineIndexes.get(timelineIndexCacheKey(threadId, includePersistentOutput));
      if (
        cached !== undefined &&
        (yield* timelineVersion(threadId, cached.index.threadIds)) === cached.version
      )
        return null;
      // Checked in SQL, so a fork loads no runs and no thread here before the full index does.
      const threadRows = yield* sql<ThreadPayloadRow>`
        SELECT payload_json, updated_at FROM orchestration_v2_projection_threads
        WHERE thread_id = ${threadId}${
          allowInherited
            ? sql``
            : sql`
          AND NOT (json_extract(payload_json, '$.forkedFrom.type') IS 'run'
            AND json_extract(payload_json, '$.lineage.sideChat') IS NOT 1)`
        }
        LIMIT 1`;
      const threadRow = threadRows[0];
      if (threadRow === undefined) {
        if (!allowInherited) return null;
        return yield* new ProjectionStoreThreadNotFoundError({ threadId });
      }
      const thread = yield* decodeThreadRow(threadRow);
      const inheritsHistory = inheritedRunFork(thread) !== null;
      if (inheritsHistory && !allowInherited) return null;
      // Only these runs and attempts can hide rows, and their columns are all visibility reads.
      const [hidingRuns, superseded] = yield* Effect.all(
        [
          sql<{ id: RunId; status: OrchestrationV2Run["status"] }>`
          SELECT run_id AS id, status FROM orchestration_v2_projection_runs
            INDEXED BY orchestration_v2_projection_runs_hidden_items_idx
          WHERE thread_id = ${threadId} AND status IN ('rolled_back', 'queued', 'cancelled')
            AND (status <> 'cancelled' OR json_extract(payload_json, '$.startedAt') IS NULL)`,
          sql<{ runId: RunId; rootNodeId: NodeId; status: "superseded" }>`
          SELECT run_id AS runId, root_node_id AS rootNodeId, status
          FROM orchestration_v2_projection_run_attempts
          WHERE thread_id = ${threadId} AND status = 'superseded'`,
        ],
        { concurrency: "unbounded" },
      );
      const stopRequests =
        superseded.length === 0
          ? []
          : yield* sql<{ run_id: string | null }>`
              SELECT DISTINCT run_id FROM orchestration_v2_projection_turn_items
              WHERE thread_id = ${threadId} AND type = 'run_interrupt_request' AND status <> 'cancelled'`;
      const isVisible = createOrchestrationV2TurnItemVisibility({
        runs: hidingRuns,
        attempts: superseded,
        items: stopRequests.map((row) => ({
          type: "run_interrupt_request" as const,
          runId: row.run_id === null ? null : RunId.make(row.run_id),
          nodeId: null,
        })),
      });
      // Only these runs can hide rows: every row of a rolled-back run, the queued turn of a
      // queued run or a cancelled one that never started, and the stop result of a replaced attempt.
      // So the hidden rows are found without reading the thread.
      const stoppedRuns = new Set(stopRequests.map((row) => row.run_id));
      const runsWithStatus = (...statuses: ReadonlyArray<OrchestrationV2Run["status"]>) =>
        hidingRuns.flatMap((run) => (statuses.includes(run.status) ? [String(run.id)] : []));
      const rolledBack = runsWithStatus("rolled_back");
      const heldInput = runsWithStatus("queued", "cancelled");
      const steered = [...new Set(superseded.map((attempt) => String(attempt.runId)))].filter(
        (runId) => !stoppedRuns.has(runId) && !rolledBack.includes(runId),
      );
      type HiddenCandidate = {
        turn_item_id: string;
        run_id: string;
        node_id: string | null;
        type: OrchestrationV2TurnItem["type"];
        ordinal: number;
        input_intent: NonNullable<TimelineIndexItem["inputIntent"]> | null;
      };
      const candidateColumns = sql`item.turn_item_id, item.run_id, item.node_id, item.type,
        item.ordinal, CASE WHEN item.type = 'user_message'
          THEN json_extract(item.payload_json, '$.inputIntent') END AS input_intent`;
      const [rolledBackRows, conversationRows] = yield* Effect.all(
        [
          rolledBack.length === 0
            ? Effect.succeed([])
            : sql<HiddenCandidate>`
              SELECT ${candidateColumns}
              FROM json_each(${encodeIdList(rolledBack)}) AS wanted
              CROSS JOIN orchestration_v2_projection_turn_items AS item
                INDEXED BY orchestration_v2_projection_turn_items_fold_run_idx
                ON item.thread_id = ${threadId} AND item.run_id = wanted.value AND item.inline_work_output >= 0`,
          heldInput.length + steered.length === 0
            ? Effect.succeed([])
            : sql<HiddenCandidate>`
              SELECT ${candidateColumns}
              FROM orchestration_v2_projection_turn_items AS item
                INDEXED BY orchestration_v2_projection_turn_items_queued_input_idx
              WHERE item.thread_id = ${threadId}
                AND item.type = 'user_message' AND json_valid(item.payload_json)
                AND json_extract(item.payload_json, '$.inputIntent') = 'queued_turn'
                AND item.run_id IN (SELECT value FROM json_each(${encodeIdList(heldInput)}))
              UNION ALL
              SELECT ${candidateColumns}
              FROM orchestration_v2_projection_turn_items AS item
                INDEXED BY orchestration_v2_projection_turn_items_thread_type_idx
              WHERE item.thread_id = ${threadId} AND item.type = 'run_interrupt_result'
                AND item.run_id IN (SELECT value FROM json_each(${encodeIdList(steered)}))`,
        ],
        { concurrency: "unbounded" },
      );
      const hidden = [...rolledBackRows, ...conversationRows].filter(
        (row) =>
          !isVisible({
            type: row.type,
            runId: RunId.make(row.run_id),
            nodeId: row.node_id === null ? null : NodeId.make(row.node_id),
            ...(row.input_intent === null ? {} : { inputIntent: row.input_intent }),
          }),
      );
      /** Counts the visible rows that sort before the given ordinal and item id. */
      const visibleBefore = Effect.fn("ProjectionStore.countVisibleTimelineRows")(function* (
        ordinal: number,
        itemId = "",
      ) {
        // Ordinals may tie or skip; the row-value comparison keeps exact timeline order.
        const exactBefore = sql`(ordinal, turn_item_id) < (${ordinal}, ${itemId})`;
        const fineBucket = Math.floor(ordinal / ORDINAL_FINE_BUCKET_SIZE);
        const coarseBucket = Math.floor(fineBucket / ORDINAL_FINE_BUCKETS_PER_COARSE);
        const rows = Number.isSafeInteger(ordinal)
          ? yield* sql<{ count: number }>`
              SELECT
                COALESCE((
                  SELECT SUM(item_count)
                  FROM orchestration_v2_projection_turn_item_ordinal_buckets
                  WHERE thread_id = ${threadId} AND level = 1 AND bucket < ${coarseBucket}
                ), 0)
                + COALESCE((
                  SELECT SUM(item_count)
                  FROM orchestration_v2_projection_turn_item_ordinal_buckets
                  WHERE thread_id = ${threadId} AND level = 2
                    AND bucket >= ${coarseBucket * ORDINAL_FINE_BUCKETS_PER_COARSE}
                    AND bucket < ${fineBucket}
                ), 0)
                + (
                  SELECT COUNT(*)
                  FROM orchestration_v2_projection_turn_items
                  WHERE thread_id = ${threadId} AND inline_work_output >= 0
                    AND ordinal >= ${fineBucket * ORDINAL_FINE_BUCKET_SIZE} AND ${exactBefore}
                ) AS count`
          : yield* sql<{ count: number }>`
              SELECT COUNT(*) AS count FROM orchestration_v2_projection_turn_items
              WHERE thread_id = ${threadId} AND inline_work_output >= 0 AND ${exactBefore}`;
        const hiddenBefore = hidden.filter(
          (row) =>
            row.ordinal < ordinal ||
            (row.ordinal === ordinal &&
              Buffer.compare(Buffer.from(row.turn_item_id), Buffer.from(itemId)) < 0),
        );
        return (rows[0]?.count ?? 0) - hiddenBefore.length;
      });
      return {
        records: { thread },
        inheritsHistory,
        isVisible,
        hidden,
        visibleBefore,
        read: (where: Statement.Fragment, limit?: Statement.Fragment, order?: "ASC" | "DESC") =>
          readTimelineWindow(threadId, includePersistentOutput, where, limit, order),
      };
    });
    type LocalTimeline = NonNullable<Effect.Success<ReturnType<typeof openLocalTimeline>>>;
    type IndexedTimelineRow = TimelineIndexRow & {
      readonly position: number;
      readonly canonicalPosition: number;
    };

    /** True when a visible human user message (optionally turn-starting only) sits before the ordinal. */
    const olderUserMessage = (local: LocalTimeline, ordinal: number, turnStartsOnly: boolean) =>
      sql<{
        run_id: string | null;
        node_id: string | null;
        input_intent: NonNullable<TimelineIndexItem["inputIntent"]>;
      }>`
        SELECT item.run_id, item.node_id,
          json_extract(item.payload_json, '$.inputIntent') AS input_intent
        FROM orchestration_v2_projection_turn_items AS item
          INDEXED BY orchestration_v2_projection_turn_items_user_message_idx
        WHERE item.thread_id = ${local.records.thread.id} AND item.type = 'user_message'
          AND item.ordinal < ${ordinal}
          ${turnStartsOnly ? sql`AND json_extract(item.payload_json, '$.inputIntent') IN ('turn_start', 'queued_turn')` : sql``}
          AND json_extract(item.payload_json, '$.createdBy') = 'user'
        ORDER BY item.ordinal DESC, item.turn_item_id DESC
        LIMIT ${local.hidden.length + 1}`.pipe(
        Effect.map((rows) =>
          rows.some((row) =>
            local.isVisible({
              type: "user_message",
              runId: row.run_id === null ? null : RunId.make(row.run_id),
              nodeId: row.node_id === null ? null : NodeId.make(row.node_id),
              inputIntent: row.input_intent,
            }),
          ),
        ),
      );
    const olderUserTurn = (local: LocalTimeline, ordinal: number) =>
      olderUserMessage(local, ordinal, true);

    /**
     * A notification starts a turn only as its run's first input. For each run whose first input
     * in `rows` is a notification, this finds whether an input row sits before the ordinal.
     */
    const runsStartedBefore = Effect.fn("ProjectionStore.runsStartedBefore")(function* (
      local: LocalTimeline,
      ordinal: number,
      rows: ReadonlyArray<TimelineIndexRow>,
    ) {
      const seen = new Set<string>();
      const unknown = new Set<string>();
      for (const { item } of rows) {
        if (item.runId === null) continue;
        if (item.type !== "user_message" && item.type !== "notification") continue;
        if (item.type === "notification" && !seen.has(item.runId)) unknown.add(item.runId);
        seen.add(item.runId);
      }
      if (unknown.size === 0) return new Set<string>();
      const counts = yield* sql<{ run_id: string; inputs: number }>`
        SELECT wanted.value AS run_id, (
          SELECT COUNT(*) FROM orchestration_v2_projection_turn_items AS input
            INDEXED BY orchestration_v2_projection_turn_items_conversation_idx
          WHERE input.thread_id = ${local.records.thread.id}
            AND input.ordinal >= (
              SELECT MIN(ordinal) FROM orchestration_v2_projection_turn_items
              WHERE inline_work_output >= 0 AND run_id = wanted.value
            )
            AND input.ordinal < ${ordinal}
            AND input.type NOT IN ${CONVERSATION_INDEX_EXCLUDED_TYPES}
            AND input.type IN ('user_message', 'notification')
            AND input.run_id = wanted.value
        ) AS inputs
        FROM json_each(${encodeIdList([...unknown])}) AS wanted`;
      const isHiddenInput = (row: LocalTimeline["hidden"][number], runId: string) =>
        row.run_id === runId &&
        row.ordinal < ordinal &&
        (row.type === "user_message" || row.type === "notification");
      return new Set(
        counts.flatMap((row) =>
          row.inputs > local.hidden.filter((hidden) => isHiddenInput(hidden, row.run_id)).length
            ? [row.run_id]
            : [],
        ),
      );
    });

    /**
     * Selects an older history page from the rows near its cursor. The window grows until the
     * page ends inside rows whose inputs are all known, so `select` gives the page it gives on
     * the full index. Null when the cursor names no visible row, which needs the full index.
     */
    const selectHistoryPageInWindow = Effect.fn("ProjectionStore.selectHistoryPageInWindow")(
      function* <
        Selection extends {
          readonly page: SelectTimelinePageResult<IndexedTimelineRow>;
          readonly historyItems: ReadonlyArray<IndexedTimelineRow>;
        },
      >(
        local: LocalTimeline,
        input: {
          readonly cursor: string;
          readonly throughEntryId: string | undefined;
          readonly workMode: "deferred" | "work" | undefined;
          readonly deferWorkMode: DeferredWorkMode;
          readonly inlineLimit: number;
          readonly conversationOnly: boolean | undefined;
        },
        select: (
          indexed: ReadonlyArray<IndexedTimelineRow>,
          prefix?: ThreadHistoryPrefix,
          anchor?: TimelineIndexRow,
        ) => Effect.Effect<Selection, ProjectionStoreV2Error>,
      ) {
        const threadId = local.records.thread.id;
        const decoded = Result.try(() => decodeThreadHistoryCursor(input.cursor));
        if (Result.isFailure(decoded) || decoded.success.st !== threadId) return null;
        const cursor = decoded.success;
        // Looked up by key alone: with the thread in the query, SQLite scans the thread's index.
        const ends = (yield* sql<{ turn_item_id: string; thread_id: string; ordinal: number }>`
          SELECT turn_item_id, thread_id, ordinal FROM orchestration_v2_projection_turn_items
          WHERE turn_item_id IN (${cursor.si}, ${input.throughEntryId ?? cursor.si})`).filter(
          (row) => row.thread_id === threadId,
        );
        const upper = ends.find((row) => row.turn_item_id === cursor.si)?.ordinal;
        if (upper === undefined) return null;
        /* Runs for each window this operation tries; the operation owns the span. */
        const indexFrom = Effect.fnUntraced(function* (
          items: ReadonlyArray<TimelineIndexItem>,
          from: number | null,
        ) {
          const base = from === null ? 0 : yield* local.visibleBefore(from);
          return items.filter(local.isVisible).map((item, offset): IndexedTimelineRow => ({
            ...localTimelineRow(item),
            position: base + offset,
            canonicalPosition: base + offset,
          }));
        });
        const isCursorRow = (row: TimelineIndexRow) => row.sourceItemId === cursor.si;
        // A fork's inherited rows sit below its own. Without a local user turn below the window,
        // whether an older turn exists depends on them. Only the conversation view reads it.
        const localOlderUserTurn = Effect.fnUntraced(function* (ordinal: number) {
          if (!local.inheritsHistory || input.conversationOnly !== true)
            return olderUserTurn(local, ordinal);
          return (yield* olderUserTurn(local, ordinal)) ? Effect.succeed(true) : null;
        });
        // The ordinals come from the stop request index, so this does not walk the thread.
        const interruptRequests = local
          .read(
            sql`AND item.type = 'run_interrupt_request' AND item.ordinal IN (
              SELECT ordinal FROM orchestration_v2_projection_turn_items
                INDEXED BY orchestration_v2_projection_turn_items_stop_request_idx
              WHERE thread_id = ${threadId} AND type = 'run_interrupt_request' AND status <> 'cancelled')`,
          )
          .pipe(Effect.flatMap((items) => indexFrom(items, null)));

        if (input.workMode === "work") {
          const throughEntryId = input.throughEntryId;
          if (throughEntryId === undefined) return null;
          const lower = ends.find((row) => row.turn_item_id === throughEntryId)?.ordinal;
          if (lower === undefined) return null;
          if (cursor.dt === true) {
            // Deferred-turn expansion (`dt: true`) reads the whole run so terminal and retained
            // reply selection agrees across every page of the expansion.
            let rangeFrom = lower;
            let rangeTo = upper;
            const [anchorMeta] = yield* sql<{ run_id: string | null }>`
              SELECT run_id FROM orchestration_v2_projection_turn_items
              WHERE turn_item_id = ${throughEntryId} AND thread_id = ${threadId}
              LIMIT 1`;
            if (anchorMeta?.run_id != null) {
              const [runExtent] = yield* sql<{ lower: number | null; higher: number | null }>`
                SELECT
                  (SELECT MIN(ordinal) FROM orchestration_v2_projection_turn_items
                    WHERE inline_work_output >= 0 AND run_id = ${anchorMeta.run_id}) AS lower,
                  (SELECT MAX(ordinal) FROM orchestration_v2_projection_turn_items
                    WHERE inline_work_output >= 0 AND run_id = ${anchorMeta.run_id}) AS higher`;
              if (runExtent?.lower != null && runExtent.lower < rangeFrom) {
                rangeFrom = runExtent.lower;
              }
              if (runExtent?.higher != null && runExtent.higher > rangeTo) {
                rangeTo = runExtent.higher;
              }
            }
            const indexed = yield* indexFrom(
              yield* local.read(
                sql`AND item.ordinal >= ${rangeFrom} AND item.ordinal <= ${rangeTo}`,
              ),
              rangeFrom,
            );
            if (!indexed.some(isCursorRow)) return null;
            if (!indexed.some((row) => row.sourceItemId === throughEntryId)) return null;
            const older = yield* localOlderUserTurn(rangeFrom);
            if (older === null) return null;
            return {
              indexed,
              selection: yield* select(indexed),
              prefix: undefined as ThreadHistoryPrefix | undefined,
              olderUserTurn: older,
              interruptRequests,
            };
          }
          // Page backward from the cursor so expanding a long work group reads near one page per
          // request instead of re-reading every metadata row back to the first item each time.
          let chunkSize = OLDER_THREAD_HISTORY_PAGE_POLICY.maxItems + 2;
          let items: Array<TimelineIndexItem> = [];
          let reachedLower = false;
          let anchorRow: TimelineIndexRow | undefined;
          while (true) {
            const chunk =
              items.length === 0
                ? yield* local.read(
                    sql`AND (item.ordinal, item.turn_item_id) >= (${lower}, ${throughEntryId})
                      AND (item.ordinal, item.turn_item_id) <= (${upper}, ${cursor.si})`,
                    sql`LIMIT ${chunkSize}`,
                    "DESC",
                  )
                : yield* local.read(
                    sql`AND (item.ordinal, item.turn_item_id) >= (${lower}, ${throughEntryId})
                      AND (item.ordinal, item.turn_item_id) < (${items[0]!.ordinal}, ${items[0]!.id})`,
                    sql`LIMIT ${chunkSize}`,
                    "DESC",
                  );
            if (chunk.length < chunkSize) reachedLower = true;
            if (chunk.length > 0) {
              items = chunk.concat(items);
              if (items[0]!.ordinal === lower && items[0]!.id === throughEntryId) {
                reachedLower = true;
              }
            }
            const first = items[0];
            const base =
              first === undefined ? 0 : yield* local.visibleBefore(first.ordinal, first.id);
            const indexed = items
              .filter(local.isVisible)
              .map((item, offset): IndexedTimelineRow => ({
                ...localTimelineRow(item),
                position: base + offset,
                canonicalPosition: base + offset,
              }));
            if (!indexed.some(isCursorRow)) return null;
            const anchorInChunk = indexed.some((row) => row.sourceItemId === throughEntryId);
            if (!anchorInChunk) {
              if (reachedLower) return null;
              if (anchorRow === undefined) {
                const [anchorItem] = yield* local.read(
                  sql`AND item.ordinal = ${lower} AND item.turn_item_id = ${throughEntryId}`,
                  sql`LIMIT 1`,
                );
                if (anchorItem === undefined || !local.isVisible(anchorItem)) return null;
                anchorRow = localTimelineRow(anchorItem);
              }
            }
            const selection = yield* select(
              indexed,
              undefined,
              anchorInChunk ? undefined : anchorRow,
            );
            if (reachedLower || selection.page.hasMoreHistory) {
              const older = yield* localOlderUserTurn(first === undefined ? lower : first.ordinal);
              if (older === null) return null;
              return {
                indexed,
                selection,
                prefix: undefined as ThreadHistoryPrefix | undefined,
                olderUserTurn: older,
                interruptRequests,
              };
            }
            chunkSize *= 2;
          }
        }

        const rowsBelow = (ordinal: number, count: number) =>
          sql<{ ordinal: number }>`
            SELECT ordinal FROM orchestration_v2_projection_turn_items
            WHERE thread_id = ${threadId} AND inline_work_output >= 0 AND ordinal < ${ordinal}
            ORDER BY ordinal DESC LIMIT 1 OFFSET ${count - 1}`.pipe(
            Effect.map((rows) => rows[0]?.ordinal ?? null),
          );
        // `trusted` is the lowest ordinal the page may reach. `lower` can sit below it, because
        // a run that folds work is read whole.
        let step = THREAD_HISTORY_TURN_SNAPSHOT_ROW_LIMIT;
        let trusted = yield* rowsBelow(upper, step);
        let lower = trusted;
        let higher = upper;
        let items = yield* local.read(
          lower === null
            ? sql`AND item.ordinal <= ${upper}`
            : sql`AND item.ordinal >= ${lower} AND item.ordinal <= ${upper}`,
        );
        const wholeRuns = new Set<string>();
        const unfoldedRunIds = yield* readOversizedRunIds([threadId]);
        while (true) {
          if (input.workMode === "deferred") {
            // Folding needs every row of a run: its stop and error rows, and its group sizes.
            const folding = new Set<string>();
            const turnCandidates = new Set<string>();
            for (const item of items) {
              if (item.runId === null || wholeRuns.has(item.runId)) continue;
              if (unfoldedRunIds.has(item.runId)) continue;
              if (item.ordinal > upper || (trusted !== null && item.ordinal < trusted)) continue;
              if (!local.isVisible(item)) continue;
              if (isFoldableWorkItem(item)) {
                folding.add(item.runId);
                turnCandidates.delete(item.runId);
              } else if (
                input.deferWorkMode === "turn" &&
                !folding.has(item.runId) &&
                isFoldableTurnItemCandidate(item)
              ) {
                turnCandidates.add(item.runId);
              }
            }
            if (turnCandidates.size > 0) {
              // In turn mode, only widen a run seen via non-work candidates when it actually has
              // a foldable work anchor and exceeds the inline limit.
              const matchingRuns = yield* sql<{ run_id: string }>`
                SELECT wanted.value AS run_id
                FROM json_each(${encodeIdList([...turnCandidates])}) AS wanted
                WHERE EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_turn_items AS anchor
                  WHERE anchor.inline_work_output >= 0 AND anchor.thread_id = ${threadId}
                    AND anchor.run_id = wanted.value
                    AND anchor.status = 'completed'
                    AND anchor.inline_work_output = 0
                    AND anchor.type IN ${sql.in(DEFERRED_WORK_ITEM_TYPES)}
                )
                AND (
                  SELECT 1 FROM orchestration_v2_projection_turn_items
                  WHERE inline_work_output >= 0 AND run_id = wanted.value
                  LIMIT 1 OFFSET ${input.inlineLimit}
                ) IS NOT NULL`;
              for (const row of matchingRuns) folding.add(row.run_id);
              for (const runId of turnCandidates) wholeRuns.add(runId);
            }
            if (folding.size > 0) {
              const runs = encodeIdList([...folding]);
              const [extent] = yield* sql<{ lower: number | null; higher: number | null }>`
                SELECT MIN(run.lower) AS lower, MAX(run.higher) AS higher FROM (
                  SELECT
                    (SELECT MIN(ordinal) FROM orchestration_v2_projection_turn_items
                      WHERE inline_work_output >= 0 AND run_id = wanted.value) AS lower,
                    (SELECT MAX(ordinal) FROM orchestration_v2_projection_turn_items
                      WHERE inline_work_output >= 0 AND run_id = wanted.value) AS higher
                  FROM json_each(${runs}) AS wanted
                ) AS run`;
              if (extent?.lower != null && lower !== null && extent.lower < lower) {
                const below = yield* local.read(
                  sql`AND item.ordinal >= ${extent.lower} AND item.ordinal < ${lower}`,
                );
                items = below.concat(items);
                lower = extent.lower;
              }
              if (extent?.higher != null && extent.higher > higher) {
                const newer = yield* local.read(
                  sql`AND item.ordinal > ${higher} AND item.ordinal <= ${extent.higher}`,
                );
                items = items.concat(newer);
                higher = extent.higher;
              }
              for (const runId of folding) wholeRuns.add(runId);
            }
          }
          const indexed = yield* indexFrom(items, lower);
          const end = indexed.findIndex(isCursorRow);
          if (end < 0) return null;
          const older = lower === null ? Effect.succeed(false) : olderUserTurn(local, lower);
          const beforeEnd = indexed.slice(0, end);
          const hasWindowUserTurn = beforeEnd.some((row) => isThreadHistoryUserTurn(row.item));
          const prefixUserTurn = lower === null || hasWindowUserTurn ? false : yield* older;
          // Below the window a fork's prefix also holds its inherited rows, which only the full
          // index reads; a local user turn settles every prefix flag the page reads.
          if (local.inheritsHistory && !hasWindowUserTurn && !prefixUserTurn) return null;
          const hasWindowHumanMessage =
            hasWindowUserTurn || beforeEnd.some((row) => isThreadHistoryHumanUserMessage(row.item));
          const prefixHumanMessage =
            lower === null || prefixUserTurn || hasWindowHumanMessage
              ? false
              : yield* olderUserMessage(local, lower, false);
          const prefix: ThreadHistoryPrefix | undefined =
            lower === null
              ? undefined
              : {
                  hasUserTurn: prefixUserTurn,
                  hasHumanUserMessage: prefixHumanMessage,
                  startedRuns: yield* runsStartedBefore(local, lower, indexed),
                };
          const selection = yield* select(indexed, prefix);
          // Without its row the cursor falls back to a position, which only the full index has.
          if (!selection.historyItems.some(isCursorRow)) return null;
          // A page that reaches a fork's first own row continues into its inherited rows.
          if (lower === null && local.inheritsHistory && !selection.page.hasMoreHistory)
            return null;
          const oldest = selection.page.oldestScanned;
          if (
            lower === null ||
            (trusted !== null &&
              oldest !== undefined &&
              oldest !== selection.historyItems[0] &&
              oldest.item.ordinal >= trusted)
          ) {
            return { indexed, selection, prefix, olderUserTurn: older, interruptRequests };
          }
          step *= 2;
          trusted = trusted === null ? null : yield* rowsBelow(trusted, step);
          if (trusted === null || trusted < lower) {
            const below = yield* local.read(
              trusted === null
                ? sql`AND item.ordinal < ${lower}`
                : sql`AND item.ordinal >= ${trusted} AND item.ordinal < ${lower}`,
            );
            items = below.concat(items);
            lower = trusted;
          }
        }
      },
    );

    const readThreadHistoryPage = (
      threadId: ThreadId,
      cursor: string,
      throughEntryId?: string,
      conversationOnly?: boolean,
      mode?: "deferred" | "deferred-turns" | "work" | "detached" | "detached-turns",
      /** Replaces the policy an older page takes from its cursor and target. */
      pagePolicy?: ThreadHistoryPagePolicy,
      retainEntryId = throughEntryId,
    ) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            // A client that can hold a gap still takes deferred pages; only a far jump differs.
            const detach = mode === "detached" || mode === "detached-turns";
            const deferWorkMode: DeferredWorkMode =
              conversationOnly !== true && (mode === "deferred-turns" || mode === "detached-turns")
                ? "turn"
                : "work";
            const workMode: "deferred" | "work" | undefined =
              mode === "work" ? "work" : mode !== undefined ? "deferred" : undefined;
            const decodedCursor = Result.try(() => decodeThreadHistoryCursor(cursor));
            const isDeferredTurnWork =
              workMode === "work" &&
              Result.isSuccess(decodedCursor) &&
              decodedCursor.success.dt === true;
            const deferredTurnSubagents = isDeferredTurnWork
              ? decodedCursor.success.ds !== false
              : undefined;
            const withWork = workMode !== undefined;
            const withTurnFoldMeta =
              (workMode === "deferred" && deferWorkMode === "turn") || isDeferredTurnWork;
            // A jump to a target entry selects from the whole index.
            const local =
              (workMode === "work") === (throughEntryId !== undefined)
                ? yield* openLocalTimeline(threadId, withWork, true)
                : null;
            const full =
              local === null ? yield* readSnapshotTimelineIndex(threadId, withWork) : null;
            if ((local ?? full)?.records.thread.deletedAt !== null)
              return yield* new ProjectionStoreThreadNotFoundError({ threadId });
            const revisions = yield* sql<{
              sequence: number;
            }>`SELECT last_sequence AS sequence FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId}`;
            const snapshotSequence = revisions[0]?.sequence ?? 0;
            const latestStartedRunId =
              workMode === "deferred" && deferWorkMode === "turn"
                ? yield* readLatestStartedRunId(threadId)
                : null;
            const inlineLimit =
              throughEntryId === undefined || detach ? THREAD_HISTORY_INLINE_WORK_ITEM_LIMIT : 1;
            const workDetailsById = new Map<string, TurnFoldWorkDetails>();
            const loadedTurnFoldMetaByRun = new Map<
              string,
              ReadonlyMap<string, TurnFoldItemMeta>
            >();
            const hydrateTurnFoldRuns = Effect.fn("ProjectionStore.hydrateTurnFoldRuns")(function* (
              indexed: ReadonlyArray<IndexedTimelineRow>,
              runs: ReadonlyArray<TurnFoldCandidateRun>,
            ) {
              if (runs.length === 0) return indexed;
              const missing = runs.filter((run) => !loadedTurnFoldMetaByRun.has(run.key));
              if (missing.length > 0) {
                const loaded = yield* readTurnFoldItemMeta(threadId, missing);
                for (const [key, map] of loaded) loadedTurnFoldMetaByRun.set(key, map);
              }
              const activeRunKeys = new Set(runs.map((run) => run.key));
              // A fold can skip a tool and expose another one. Keep details across growing
              // windows of this request, without adding them to the shared timeline index.
              const planning = [...indexed];
              const candidates: number[] = [];
              for (const [index, row] of indexed.entries()) {
                if (row.item.runId === null) continue;
                const runKey = `${row.sourceThreadId}:${row.item.runId}`;
                if (!activeRunKeys.has(runKey)) continue;
                candidates.push(index);
                const meta = loadedTurnFoldMetaByRun
                  .get(runKey)
                  ?.get(`${row.sourceThreadId}:${row.sourceItemId}`);
                if (meta !== undefined)
                  planning[index] = { ...row, item: { ...row.item, ...meta } };
              }
              while (true) {
                const rows = candidates.map((index) => {
                  const row = indexed[index]!;
                  const details = turnFoldWorkDetails(
                    row.item.type,
                    row.sourceItemId,
                    workDetailsById,
                  );
                  if (details !== undefined)
                    planning[index] = { ...row, item: { ...row.item, ...details } };
                  return planning[index]!;
                });
                const unread = new Map<ThreadId, Set<string>>();
                planDeferredWorkGroups(rows, {
                  mode: "turn",
                  onUnreadWorkRow: ({ sourceThreadId, sourceItemId }) => {
                    const ids = unread.get(sourceThreadId);
                    if (ids) ids.add(sourceItemId);
                    else unread.set(sourceThreadId, new Set([sourceItemId]));
                  },
                });
                if (unread.size === 0) return planning;
                for (const [source, ids] of unread) {
                  yield* loadTurnFoldWorkDetails(source, ids, workDetailsById).pipe(
                    Effect.mapError((cause) => new ProjectionStoreReadError({ threadId, cause })),
                  );
                }
              }
            });
            // Undo on a fork's source rolls back a run the fork still inherits. Only completed runs
            // issue `dt` cursors, so expanding one plans that inherited run as completed again.
            const restoreInheritedTurnFoldRun = (rows: ReadonlyArray<IndexedTimelineRow>) => {
              const anchorRow = rows.find((row) => row.sourceItemId === throughEntryId);
              const runId = anchorRow?.item.runId;
              if (
                anchorRow?.visibility !== "inherited" ||
                runId == null ||
                anchorRow.item.runStatus !== "rolled_back"
              )
                return rows;
              return rows.map((row) =>
                row.visibility === "inherited" &&
                row.sourceThreadId === anchorRow.sourceThreadId &&
                row.item.runId === runId
                  ? { ...row, item: { ...row.item, runStatus: "completed" as const } }
                  : row,
              );
            };
            const select = Effect.fn("ProjectionStore.selectHistoryPageRows")(function* (
              rows: ReadonlyArray<IndexedTimelineRow>,
              prefix?: ThreadHistoryPrefix,
              anchor?: TimelineIndexRow,
            ) {
              const indexed = isDeferredTurnWork ? restoreInheritedTurnFoldRun(rows) : rows;
              // A jump that cannot leave a gap folds every run, whatever its size.
              const unfoldedRunIds =
                workMode === "deferred" && inlineLimit === THREAD_HISTORY_INLINE_WORK_ITEM_LIMIT
                  ? yield* readOversizedRunIds([
                      ...new Set(indexed.map((row) => row.sourceThreadId)),
                    ]).pipe(
                      Effect.mapError((cause) => new ProjectionStoreReadError({ threadId, cause })),
                    )
                  : undefined;
              const policy =
                workMode === "work"
                  ? OLDER_THREAD_HISTORY_PAGE_POLICY
                  : yield* Effect.try({
                      try: () =>
                        pagePolicy ??
                        olderHistoryPagePolicy({ items: indexed, cursor, throughEntryId }),
                      catch: (cause) => new ProjectionStoreReadError({ threadId, cause }),
                    });
              const selectedRuns: ReadonlyArray<TurnFoldCandidateRun> = !withTurnFoldMeta
                ? []
                : isDeferredTurnWork
                  ? (() => {
                      const anchorRow =
                        indexed.find((row) => row.sourceItemId === throughEntryId) ?? anchor;
                      return anchorRow !== undefined &&
                        anchorRow.item.runId !== null &&
                        anchorRow.item.runStatus === "completed"
                        ? [
                            {
                              key: `${anchorRow.sourceThreadId}:${anchorRow.item.runId}`,
                              sourceThreadId: anchorRow.sourceThreadId,
                              runId: anchorRow.item.runId,
                            },
                          ]
                        : [];
                    })()
                  : yield* Effect.try({
                      try: () =>
                        selectTurnFoldCandidateRuns({
                          items: indexed,
                          cursor,
                          policy,
                          inlineLimit,
                          retainEntryId,
                          prefix,
                          unfoldedRunIds,
                        }),
                      catch: (cause) => new ProjectionStoreReadError({ threadId, cause }),
                    });
              const planningRows = yield* hydrateTurnFoldRuns(indexed, selectedRuns);
              const turnFoldRunKeys =
                workMode === "deferred" && deferWorkMode === "turn"
                  ? new Set(selectedRuns.map((run) => run.key))
                  : undefined;
              return yield* Effect.try({
                try: () => {
                  // A jump that cannot leave a gap loads every row between the window and its
                  // target, so the work on the way all stays folded until its turn is opened.
                  // Pages around a gap fold alike, so rows they share are the same rows.
                  const historyItems =
                    workMode === "deferred"
                      ? deferWorkHistoryRows(
                          planningRows,
                          inlineLimit,
                          retainEntryId,
                          deferWorkMode,
                          latestStartedRunId,
                          turnFoldRunKeys,
                          unfoldedRunIds,
                        )
                      : planningRows;
                  // Folding can hide the cursor's row: a snapshot folds no work in a thread with no
                  // user turn. The page then ends at the first row kept from the cursor on.
                  const cursorRow =
                    planningRows[
                      findCursorEndIndex(planningRows, decodeThreadHistoryCursor(cursor))
                    ];
                  const end =
                    cursorRow === undefined
                      ? -1
                      : historyItems.findIndex(
                          (row) => row.canonicalPosition >= cursorRow.canonicalPosition,
                        );
                  const page =
                    workMode === "work"
                      ? selectDeferredWorkPage({
                          items: planningRows,
                          cursor,
                          throughEntryId,
                          anchor,
                          snapshotSequence,
                          rowEncodedBytes: () => 0,
                        })
                      : selectHistoryPageFromCursor({
                          items: historyItems,
                          cursor,
                          exclusiveEndIndex: end === -1 ? historyItems.length : end,
                          snapshotSequence,
                          rowEncodedBytes: () => 0,
                          policy,
                          prefix,
                        });
                  return { policy, page, historyItems };
                },
                catch: (cause) => new ProjectionStoreReadError({ threadId, cause }),
              });
            });
            const window =
              local === null
                ? null
                : yield* selectHistoryPageInWindow(
                    local,
                    {
                      cursor,
                      throughEntryId,
                      workMode,
                      deferWorkMode,
                      inlineLimit,
                      conversationOnly,
                    },
                    select,
                  );
            const whole = Effect.gen(function* () {
              const index = full ?? (yield* readSnapshotTimelineIndex(threadId, withWork));
              const indexed = index.visible.map((row, position): IndexedTimelineRow => ({
                ...row,
                position,
                canonicalPosition: position,
              }));
              const selection = yield* select(indexed);
              return {
                indexed,
                selection,
                prefix: undefined as ThreadHistoryPrefix | undefined,
                olderUserTurn: Effect.succeed(false),
                interruptRequests: Effect.succeed(indexed),
              };
            });
            const {
              indexed,
              selection,
              prefix: windowPrefix,
              olderUserTurn,
              interruptRequests,
            } = window ?? (yield* whole);
            const { page } = selection;
            const policy =
              workMode === "work" ? OLDER_THREAD_HISTORY_PAGE_POLICY : selection.policy;
            const end = (page.items.at(-1)?.canonicalPosition ?? -1) + 1;
            const hasUserTurns =
              conversationOnly === true &&
              (indexed.some(
                (row) => row.canonicalPosition < end && isThreadHistoryUserTurn(row.item),
              ) ||
                (yield* olderUserTurn));
            const encodeSources = (rows: ReadonlyArray<IndexedTimelineRow>) =>
              encodeTimelineSources(
                rows.flatMap((row) =>
                  row.synthetic
                    ? []
                    : [
                        {
                          threadId: row.sourceThreadId,
                          id: row.sourceItemId,
                          rowid: row.item.rowid,
                        },
                      ],
                ),
              );
            const materialize = Effect.fn("ProjectionStore.materializeHistoryRows")(function* (
              rows: ReadonlyArray<IndexedTimelineRow>,
            ) {
              if (rows.length === 0) return [];
              const sources = yield* encodeSources(rows);
              const payloads = yield* sql<{
                thread_id: string;
                turn_item_id: string;
                payload_json: string;
              }>`
          SELECT item.thread_id, item.turn_item_id, item.payload_json
          FROM json_each(${sources}) AS wanted
          CROSS JOIN orchestration_v2_projection_turn_items AS item
            ON item.rowid = ${timelineItemRow(sql`wanted`)}
          WHERE item.thread_id = json_extract(wanted.value, '$.threadId')
            AND item.turn_item_id = json_extract(wanted.value, '$.id')`;
              const byIdentity = new Map(
                payloads.map((row) => [`${row.thread_id}:${row.turn_item_id}`, row.payload_json]),
              );
              // One synchronous pass: a jump materializes thousands of rows, and a fiber
              // step per row costs more than decoding it.
              return yield* Effect.try({
                try: () =>
                  rows.map((row) => {
                    const payload = byIdentity.get(`${row.sourceThreadId}:${row.sourceItemId}`);
                    if (row.synthetic === undefined && payload === undefined)
                      throw new ProjectionStoreReadError({ threadId });
                    const item = row.synthetic ?? decodeTurnItemPayloadSync(payload);
                    return {
                      position: row.canonicalPosition,
                      visibility: row.visibility,
                      sourceThreadId: row.sourceThreadId,
                      sourceItemId: row.sourceItemId,
                      item: projectTurnItemForWire(
                        row.item.deferredWork === undefined
                          ? item
                          : { ...item, deferredWork: row.item.deferredWork },
                      ),
                    };
                  }),
                catch: (cause) =>
                  isProjectionStoreReadError(cause)
                    ? cause
                    : new ProjectionStoreReadError({ threadId, cause }),
              });
            });
            const candidates = hasUserTurns
              ? page.items.filter((row) => isConversationHistoryItem(row.item))
              : page.items;
            const projectedBytes = new WeakMap<OrchestrationV2ProjectedTurnItem, number>();
            const materializeBounded = Effect.gen(function* () {
              if (candidates.length === 0) return [];
              const sources = yield* encodeSources(candidates);
              const candidateMessageIds = isDeferredTurnWork
                ? [
                    ...new Set(
                      candidates.flatMap((row) =>
                        row.item.type === "assistant_message" &&
                        row.sourceThreadId === threadId &&
                        row.item.messageId !== undefined
                          ? [String(row.item.messageId)]
                          : [],
                      ),
                    ),
                  ]
                : [];
              const [sizes, messageSizes] = yield* Effect.all(
                [
                  sql<{
                    thread_id: string;
                    turn_item_id: string;
                    bytes: number;
                    subagent_id: string | null;
                    subagent_bytes: number;
                  }>`
                  SELECT
                    item.thread_id,
                    item.turn_item_id,
                    octet_length(item.payload_json) AS bytes,
                    CASE
                      WHEN item.type = 'subagent' AND item.thread_id = ${threadId}
                        THEN json_extract(item.payload_json, '$.subagentId')
                    END AS subagent_id,
                    CASE
                      WHEN item.type = 'subagent' AND item.thread_id = ${threadId}
                        THEN COALESCE((
                          SELECT octet_length(sub.payload_json)
                          FROM orchestration_v2_projection_subagents AS sub
                          WHERE sub.thread_id = ${threadId}
                            AND sub.subagent_id = json_extract(item.payload_json, '$.subagentId')
                        ), 0)
                      ELSE 0
                    END AS subagent_bytes
                  FROM json_each(${sources}) AS wanted
                  CROSS JOIN orchestration_v2_projection_turn_items AS item
                    ON item.rowid = ${timelineItemRow(sql`wanted`)}
                  WHERE item.turn_item_id = json_extract(wanted.value, '$.id')
                    AND item.thread_id = json_extract(wanted.value, '$.threadId')`,
                  candidateMessageIds.length === 0
                    ? Effect.succeed([] as ReadonlyArray<{ message_id: string; bytes: number }>)
                    : sql<{ message_id: string; bytes: number }>`
                      SELECT message.message_id, octet_length(message.payload_json) AS bytes
                      FROM json_each(${encodeIdList(candidateMessageIds)}) AS wanted
                      CROSS JOIN orchestration_v2_projection_messages AS message
                        ON message.message_id = wanted.value
                      WHERE message.thread_id = ${threadId}`,
                ],
                { concurrency: "unbounded" },
              );
              const rawSizes = new Map<string, number>();
              const rawSubagentIdByItemKey = new Map<string, string>();
              const rawSubagentSizes = new Map<string, number>();
              for (const row of sizes) {
                const key = `${row.thread_id}:${row.turn_item_id}`;
                rawSizes.set(key, row.bytes);
                if (row.subagent_id !== null) {
                  rawSubagentIdByItemKey.set(key, row.subagent_id);
                  rawSubagentSizes.set(row.subagent_id, row.subagent_bytes);
                }
              }
              const rawMessageSizes = new Map(
                messageSizes.map((row) => [row.message_id, row.bytes]),
              );
              const loaded: OrchestrationV2ProjectedTurnItem[] = [];
              const countedRawMessageIds = new Set<string>();
              const countedWireMessageIds = new Set<string>();
              const countedRawSubagentIds = new Set<string>();
              const countedWireSubagentIds = new Set<string>();
              let wireBytes = 0;
              let exhaustedBudget = false;
              let end = candidates.length;
              while (end > 0 && !exhaustedBudget) {
                const remainingBytes = policy.maxEncodedBytes - wireBytes;
                let start = end;
                let rawBytes = 0;
                while (start > 0) {
                  const row = candidates[start - 1]!;
                  const itemKey = `${row.sourceThreadId}:${row.sourceItemId}`;
                  const messageId =
                    isDeferredTurnWork &&
                    row.item.type === "assistant_message" &&
                    row.sourceThreadId === threadId &&
                    row.item.messageId !== undefined
                      ? String(row.item.messageId)
                      : null;
                  const messageBytes =
                    messageId !== null && !countedRawMessageIds.has(messageId)
                      ? (rawMessageSizes.get(messageId) ?? 0)
                      : 0;
                  const subagentId = rawSubagentIdByItemKey.get(itemKey) ?? null;
                  const subagentBytes =
                    subagentId !== null && !countedRawSubagentIds.has(subagentId)
                      ? (rawSubagentSizes.get(subagentId) ?? 0)
                      : 0;
                  const bytes = (rawSizes.get(itemKey) ?? 0) + messageBytes + subagentBytes;
                  if (start < end && rawBytes + bytes > remainingBytes) break;
                  rawBytes += bytes;
                  if (messageId !== null) countedRawMessageIds.add(messageId);
                  if (subagentId !== null) countedRawSubagentIds.add(subagentId);
                  start -= 1;
                }
                const batch = yield* materialize(candidates.slice(start, end));
                for (const row of batch.reverse()) {
                  const messageId =
                    isDeferredTurnWork &&
                    row.item.type === "assistant_message" &&
                    row.sourceThreadId === threadId
                      ? String(row.item.messageId)
                      : null;
                  const messageBytes =
                    messageId !== null && !countedWireMessageIds.has(messageId)
                      ? (rawMessageSizes.get(messageId) ?? 0)
                      : 0;
                  if (messageId !== null) countedWireMessageIds.add(messageId);
                  const subagentId =
                    row.item.type === "subagent" && row.sourceThreadId === threadId
                      ? String(row.item.subagentId)
                      : null;
                  const subagentBytes =
                    subagentId !== null && !countedWireSubagentIds.has(subagentId)
                      ? (rawSubagentSizes.get(subagentId) ?? 0)
                      : 0;
                  if (subagentId !== null) countedWireSubagentIds.add(subagentId);
                  // Measure the zero-based page position the wire carries, not the canonical one
                  // that inherited rows shift. Counting backwards spends the same digits.
                  const rowBytes = projectedRowEncodedBytes({ ...row, position: loaded.length });
                  const bytes = rowBytes + messageBytes + subagentBytes;
                  projectedBytes.set(row, bytes);
                  wireBytes += bytes;
                  // Keep the first excluded row so the selector knows to emit a continuation.
                  exhaustedBudget = loaded.length > 0 && wireBytes > policy.maxEncodedBytes;
                  loaded.push(row);
                  if (exhaustedBudget) break;
                }
                end = start;
              }
              return loaded.reverse();
            });
            const items = yield* materializeBounded;
            const beforeStart = items[0]?.position ?? page.items[0]?.canonicalPosition;
            const beforePage =
              beforeStart === undefined
                ? []
                : indexed.filter((row) => row.canonicalPosition < beforeStart);
            const pass2StartedRuns = new Set<string>(windowPrefix?.startedRuns);
            for (const row of beforePage) {
              if (
                row.item.runId != null &&
                (row.item.type === "user_message" || row.item.type === "notification")
              ) {
                pass2StartedRuns.add(row.item.runId);
              }
            }
            const pass2Prefix: ThreadHistoryPrefix | undefined =
              workMode === "work"
                ? undefined
                : {
                    hasUserTurn:
                      windowPrefix?.hasUserTurn === true ||
                      beforePage.some((row) => isThreadHistoryUserTurn(row.item)),
                    hasHumanUserMessage:
                      windowPrefix?.hasHumanUserMessage === true ||
                      beforePage.some((row) => isThreadHistoryHumanUserMessage(row.item)),
                    startedRuns: pass2StartedRuns,
                  };
            const bounded = selectRecentTimelineWindow({
              items,
              snapshotSequence,
              policy,
              prefix: pass2Prefix,
              rowEncodedBytes: (row) => projectedBytes.get(row) ?? projectedRowEncodedBytes(row),
              ...(isDeferredTurnWork
                ? { deferredTurn: true, deferredSubagents: deferredTurnSubagents }
                : {}),
            });
            const requests =
              workMode === "work"
                ? []
                : yield* materialize(
                    missingInterruptRequests(
                      bounded.items.some((row) => row.item.type === "run_interrupt_result")
                        ? yield* interruptRequests
                        : [],
                      bounded.items,
                    ),
                  );
            const pageItems = [...requests, ...bounded.items].map((row, position) => ({
              ...row,
              position,
            }));
            const rows = conversationOnly
              ? pageItems.filter((row) => isConversationHistoryItem(row.item))
              : pageItems;
            // A bounded snapshot keeps only recent or active subagents.
            const subagentIds = rows.flatMap(({ sourceThreadId, item }) =>
              item.type === "subagent" && sourceThreadId === threadId ? [item.subagentId] : [],
            );
            const subagents =
              subagentIds.length === 0
                ? []
                : yield* sql<PayloadRow>`
            SELECT payload_json FROM orchestration_v2_projection_subagents
            WHERE thread_id = ${threadId}
              AND subagent_id IN (SELECT value FROM json_each(${encodeIdList(subagentIds)}))
            ORDER BY COALESCE(started_at, ''), subagent_id ASC
          `.pipe(Effect.flatMap(decodeRows(decodeSubagentPayload, threadId)));
            const hasMoreHistory = bounded.hasMoreHistory || page.hasMoreHistory;
            const hasEarlierUserMessage =
              workMode === "work" || !hasMoreHistory
                ? undefined
                : bounded.hasMoreHistory
                  ? bounded.hasEarlierUserMessage
                  : page.hasEarlierUserMessage;
            const messageIds = isDeferredTurnWork
              ? rows.flatMap(({ sourceThreadId, item }) =>
                  item.type === "assistant_message" && sourceThreadId === threadId
                    ? [item.messageId]
                    : [],
                )
              : [];
            const messages =
              messageIds.length === 0
                ? []
                : yield* sql<PayloadRow>`
            SELECT message.payload_json
            FROM json_each(${encodeIdList([...new Set(messageIds)])}) AS wanted
            CROSS JOIN orchestration_v2_projection_messages AS message
              ON message.message_id = wanted.value
            WHERE message.thread_id = ${threadId}
            ORDER BY message.created_at ASC, message.message_id ASC
          `.pipe(Effect.flatMap(decodeRows(decodeMessagePayload, threadId)));
            return {
              snapshotSequence,
              items: rows,
              nextCursor: bounded.hasMoreHistory ? bounded.nextCursor : page.nextCursor,
              hasMoreHistory,
              ...(hasEarlierUserMessage === true ? { hasEarlierUserMessage: true as const } : {}),
              ...(isDeferredTurnWork ? { deferredTurn: true as const } : {}),
              ...(subagents.length === 0 ? {} : { subagents }),
              ...(messages.length === 0 ? {} : { messages }),
            };
          }),
        )
        .pipe(Effect.mapError(controlReadError(threadId)));

    /**
     * The page around an entry far before `cursor`, for a client that can hold a gap. It is
     * a page that ends some way past the entry, so it reads only the rows near it. Null
     * when the entry is near the cursor, absent, or not reached by that page.
     */
    const readDetachedHistoryPage = Effect.fn("ProjectionStore.readDetachedHistoryPage")(
      function* (
        threadId: ThreadId,
        cursor: string,
        throughEntryId: string,
        conversationOnly?: boolean,
        deferWorkMode: DeferredWorkMode = "work",
      ) {
        const decoded = Result.try(() => decodeThreadHistoryCursor(cursor));
        if (Result.isFailure(decoded) || decoded.success.st !== threadId) return null;
        // A fork shows rows of other threads, which a client cannot place beside a gap.
        const forked = yield* sql`
          SELECT 1 FROM orchestration_v2_projection_threads
          WHERE thread_id = ${threadId} AND json_extract(payload_json, '$.forkedFrom.type') IS 'run'`;
        if (forked.length > 0) return null;
        const ordinalOf = (rows: ReadonlyArray<{ ordinal: number }>) => rows[0]?.ordinal;
        const from =
          ordinalOf(
            yield* sql<{ ordinal: number }>`
            SELECT ordinal FROM orchestration_v2_projection_turn_items
            WHERE turn_item_id = ${decoded.success.si} AND thread_id = ${threadId}`,
          ) ?? decoded.success.o;
        const target =
          ordinalOf(
            yield* sql<{ ordinal: number }>`
              SELECT ordinal FROM orchestration_v2_projection_turn_items
                INDEXED BY orchestration_v2_projection_turn_items_message_ordinal_idx
              WHERE thread_id = ${threadId}
                AND json_extract(payload_json, '$.messageId') = ${throughEntryId}
                AND type IN ('user_message', 'assistant_message') AND json_valid(payload_json)
              ORDER BY ordinal LIMIT 1`,
          ) ??
          ordinalOf(
            yield* sql<{ ordinal: number }>`
              SELECT ordinal FROM orchestration_v2_projection_turn_items
              WHERE turn_item_id = ${throughEntryId} AND thread_id = ${threadId}`,
          );
        if (from === undefined || target === undefined || target >= from) return null;
        const [between] = yield* sql<{ rows: number }>`
          SELECT COUNT(*) AS rows FROM (
            SELECT 1 FROM orchestration_v2_projection_turn_items
            WHERE thread_id = ${threadId} AND inline_work_output >= 0 AND ordinal > ${target} AND ordinal < ${from}
            LIMIT ${THREAD_HISTORY_DETACH_MIN_ROWS + 1}
          )`;
        if ((between?.rows ?? 0) <= THREAD_HISTORY_DETACH_MIN_ROWS) return null;
        // Matches are stepped through forwards, and what follows one is read with it, so the
        // page runs well past the match and keeps only a little before it.
        const rowPast = (rows: number) =>
          sql<{ id: string; ordinal: number }>`
            SELECT turn_item_id AS id, ordinal FROM orchestration_v2_projection_turn_items
            WHERE thread_id = ${threadId} AND inline_work_output >= 0 AND ordinal > ${target} AND ordinal < ${from}
            ORDER BY ordinal LIMIT 1 OFFSET ${rows}`.pipe(Effect.map((found) => found[0]));
        const lead = yield* rowPast(THREAD_HISTORY_DETACHED_LEAD_ROWS);
        const near = yield* rowPast(THREAD_HISTORY_DETACHED_TRAILING_ROWS);
        // Ending where a turn starts keeps the gap between turns. The page holds a bounded
        // number of turns, so it ends before it would hold too many to reach back to the match.
        const turns =
          lead === undefined
            ? []
            : yield* sql<{ id: string; ordinal: number }>`
                SELECT turn_item_id AS id, ordinal FROM orchestration_v2_projection_turn_items
                  INDEXED BY orchestration_v2_projection_turn_items_user_message_idx
                WHERE thread_id = ${threadId} AND type = 'user_message'
                  AND ordinal > ${target} AND ordinal <= ${lead.ordinal}
                  AND json_extract(payload_json, '$.createdBy') = 'user'
                  AND json_extract(payload_json, '$.inputIntent') IN ('turn_start', 'queued_turn')
                ORDER BY ordinal LIMIT ${THREAD_HISTORY_DETACHED_LEAD_TURNS}`;
        const turn = turns.at(-1);
        const [reach] =
          turn === undefined || turns.length === THREAD_HISTORY_DETACHED_LEAD_TURNS
            ? []
            : yield* sql<{ rows: number }>`
                SELECT COUNT(*) AS rows FROM orchestration_v2_projection_turn_items
                WHERE thread_id = ${threadId} AND inline_work_output >= 0 AND ordinal > ${target} AND ordinal < ${turn.ordinal}`;
        const primary =
          turn !== undefined &&
          (reach === undefined || reach.rows * 2 >= THREAD_HISTORY_DETACHED_LEAD_ROWS)
            ? turn
            : lead;
        // A page can hit its byte bound before reaching the match. Retry with a closer boundary.
        for (const end of [primary, near?.id === primary?.id ? undefined : near]) {
          if (end === undefined) continue;
          const page = yield* readThreadHistoryPage(
            threadId,
            encodeThreadHistoryCursor({
              snapshotSequence: 0,
              sourceThreadId: threadId,
              sourceItemId: TurnItemId.make(end.id),
              position: 0,
              ordinal: end.ordinal,
            }),
            undefined,
            conversationOnly,
            deferWorkMode === "turn" ? "deferred-turns" : "deferred",
            THREAD_HISTORY_DETACHED_PAGE_POLICY,
            throughEntryId,
          );
          const reached = page.items.some(
            ({ item }) =>
              item.id === throughEntryId ||
              ("messageId" in item && item.messageId === throughEntryId),
          );
          if (reached) {
            const { hasEarlierUserMessage: _, ...rest } = page;
            return { ...rest, detached: true as const };
          }
        }
        return null;
      },
      (effect, threadId) => effect.pipe(Effect.mapError(controlReadError(threadId))),
    );

    const getThreadHistoryPage: ProjectionStoreV2Shape["getThreadHistoryPage"] = (
      threadId,
      cursor,
      throughEntryId,
      conversationOnly,
      mode,
    ) =>
      (mode === "detached" || mode === "detached-turns") && throughEntryId !== undefined
        ? Effect.gen(function* () {
            const around = yield* readDetachedHistoryPage(
              threadId,
              cursor,
              throughEntryId,
              conversationOnly,
              conversationOnly !== true && mode === "detached-turns" ? "turn" : "work",
            );
            return (
              around ??
              (yield* readThreadHistoryPage(
                threadId,
                cursor,
                throughEntryId,
                conversationOnly,
                mode,
              ))
            );
          })
        : readThreadHistoryPage(threadId, cursor, throughEntryId, conversationOnly, mode);

    // A captain may answer a thread send in plain text. Only replace the assistant text of
    // runs that actually sent a reply, even when the two items are on opposite sides of a cursor.
    const captainReplies = Effect.fn("ProjectionStore.captainReplies")(function* (
      thread: OrchestrationV2AppThread,
      scopes: ReadonlyArray<Statement.Fragment>,
      visible?: ReadonlySet<TurnItemId>,
    ) {
      const ids = new Set<TurnItemId>();
      const runs = new Set<RunId>();
      if (scopes.length === 0) return { ids, runs };
      const queries = scopes.map(
        (scope) => sql`
        SELECT turn_item_id AS id, run_id AS runId, thread_id AS threadId,
          json_extract(payload_json, '$.toolName', '$.output') AS call,
          COALESCE(json_extract(payload_json, '$.startedAt'), updated_at) AS sentAt
        FROM orchestration_v2_projection_turn_items ${scope}
          AND inline_work_output >= 0 AND inline_work_output = 1
          AND type = 'dynamic_tool' AND status = 'completed' AND payload_json LIKE '%sentMessage%'`,
      );
      const candidates = yield* sql<{
        id: TurnItemId;
        runId: RunId | null;
        threadId: ThreadId;
        call: string;
        sentAt: string;
      }>`${sql.join(" UNION ALL ", false)(queries)}`;
      const wrapped: Array<{ threadId: ThreadId; runId: RunId; sentAt: string }> = [];
      for (const tool of candidates) {
        if (visible && !visible.has(tool.id)) continue;
        // Decode the SQLite envelope before the tool decoder counts the provider's bytes.
        const [toolName, output] = yield* decodeCaptainCall(tool.call);
        if (sentMessageFromToolItem({ toolName, output }) === undefined) continue;
        ids.add(tool.id);
        if (tool.runId === null) continue;
        if (
          resolveT3McpToolId(toolName) === MESSAGE_USER_TOOL_NAME ||
          (toolName === "execute" &&
            tool.threadId === thread.id &&
            thread.captain != null &&
            tool.sentAt >= thread.captain.promotedAt)
        ) {
          runs.add(tool.runId);
        } else if (toolName === "execute") {
          wrapped.push({ threadId: tool.threadId, runId: tool.runId, sentAt: tool.sentAt });
        }
      }
      if (wrapped.length === 0) return { ids, runs };
      // OpenCode wraps both progress and replies in execute. Forks inherit sends, so use
      // the source thread's role changes, including those outside the page.
      const changes = yield* sql<{
        threadId: ThreadId;
        promotedAt: string | null;
        at: string | null;
      }>`
        SELECT source.thread_id AS threadId,
          json_extract(source.payload_json, '$.captain.promotedAt') AS promotedAt,
          json_extract(notice.payload_json, '$.startedAt') AS at
        FROM orchestration_v2_projection_threads AS source
        LEFT JOIN orchestration_v2_projection_turn_items AS notice
          INDEXED BY orchestration_v2_projection_turn_items_thread_type_idx
          ON notice.thread_id = source.thread_id AND notice.type = 'system_notice'
          AND notice.status = 'completed' AND notice.turn_item_id GLOB ${`${CAPTAIN_ROLE_ITEM_PREFIX}*`}
          AND json_extract(notice.payload_json, '$.captainThread') IS NULL
        WHERE source.thread_id IN ${sql.in([...new Set(wrapped.map((tool) => tool.threadId))])}`;
      const bySource = Map.groupBy(changes, (change) => change.threadId);
      for (const tool of wrapped) {
        const history = bySource.get(tool.threadId);
        if (!history) continue;
        const promotedAt = history[0]!.promotedAt;
        let captain = promotedAt !== null && tool.sentAt >= promotedAt;
        // Before the current promotion the thread was ordinary. Each earlier role change
        // flips that state, including the first demotion of a thread created as a captain.
        for (const { at } of history) {
          if (at !== null && tool.sentAt < at && (promotedAt === null || at < promotedAt)) {
            captain = !captain;
          }
        }
        if (captain) runs.add(tool.runId);
      }
      return { ids, runs };
    });

    const isMessage = (
      type: OrchestrationV2TurnItem["type"],
      id: TurnItemId,
      runId: RunId | null,
      replies?: Effect.Success<ReturnType<typeof captainReplies>>,
    ) =>
      type === "user_message" ||
      type === "proposed_plan" ||
      (type === "assistant_message" && (runId === null || !replies?.runs.has(runId))) ||
      replies?.ids.has(id) === true;

    // Only inspect sends in the runs being paged. A long-lived captain can have thousands.
    const captainKeys = Effect.fn("ProjectionStore.captainKeys")(function* (
      thread: OrchestrationV2AppThread,
      items: Statement.Fragment,
      start: Statement.Fragment,
      descending: boolean,
      limit: number,
    ) {
      const keys: Array<typeof TimelineKey.Type> = [];
      const direction = sql.literal(descending ? "DESC" : "ASC");
      const past = sql.literal(descending ? "<" : ">");
      const size = Math.max(16, limit * 2);
      let range = start;
      while (keys.length < limit) {
        const rows = yield* sql<{
          ordinal: number;
          turn_item_id: TurnItemId;
          run_id: RunId | null;
          type: OrchestrationV2TurnItem["type"];
        }>`
          SELECT ordinal, turn_item_id, run_id, type ${items} ${range}
          AND (type IN ('user_message', 'assistant_message', 'proposed_plan')
            OR (type = 'dynamic_tool' AND status = 'completed' AND inline_work_output = 1))
          ORDER BY ordinal ${direction}, turn_item_id ${direction} LIMIT ${size}`;
        const last = rows.at(-1);
        if (!last) break;
        const runIds = new Set<RunId>();
        const runless: TurnItemId[] = [];
        for (const row of rows) {
          if (row.type !== "assistant_message" && row.type !== "dynamic_tool") continue;
          if (row.run_id !== null) runIds.add(row.run_id);
          else if (row.type === "dynamic_tool") runless.push(row.turn_item_id);
        }
        // An OR between the two lookups lets SQLite scan every completed tool in the thread.
        const scopes: Statement.Fragment[] = [];
        if (runIds.size > 0) {
          scopes.push(sql`INDEXED BY orchestration_v2_projection_turn_items_fold_run_idx
            WHERE thread_id = ${thread.id} AND run_id IN (SELECT value FROM json_each(${encodeIdList([...runIds])}))`);
        }
        if (runless.length > 0) scopes.push(sql`WHERE turn_item_id IN ${sql.in(runless)}`);
        const replies = yield* captainReplies(thread, scopes);
        for (const row of rows) {
          if (isMessage(row.type, row.turn_item_id, row.run_id, replies)) keys.push(row);
          if (keys.length === limit) break;
        }
        if (rows.length < size) break;
        range = sql`AND (ordinal, turn_item_id) ${past} (${last.ordinal}, ${last.turn_item_id})`;
      }
      return keys;
    });

    /** Page from the requested end. Positions count all visible items, even in the messages view. */
    const readLocalTimelinePage = Effect.fn("ProjectionStore.readLocalTimelinePage")(function* (
      local: LocalTimeline,
      options: ProjectionTimelinePageOptions,
    ) {
      const threadId = local.records.thread.id;
      // The shell's per-thread count excludes items written before their run. The timeline shows them.
      const [total] = yield* sql<{ count: number }>`
        SELECT COALESCE(SUM(item_count), 0) AS count
        FROM orchestration_v2_projection_turn_item_ordinal_buckets
        WHERE thread_id = ${threadId} AND level = 1`;
      const totalItems = (total?.count ?? 0) - local.hidden.length;
      const empty = { page: [], totalItems, hasMore: false, hasEarlier: false };
      if (totalItems === 0) return empty;
      const after = options.afterPosition ?? -1;
      if (options.itemId !== undefined) {
        const [item] = yield* local.read(sql`AND item.turn_item_id = ${options.itemId}`);
        if (item === undefined || !local.isVisible(item)) return empty;
        const position = yield* local.visibleBefore(item.ordinal, item.id);
        // As in the full index, bounds affect the flags but never exclude the requested item.
        return {
          page: options.limit === 0 ? [] : [{ ...localTimelineRow(item), position }],
          totalItems,
          hasMore:
            options.beforePosition === undefined
              ? options.limit === 0
              : position >= options.beforePosition,
          hasEarlier: options.limit === 0 && position <= after,
        };
      }
      const hiddenIds = local.hidden.map((row) => row.turn_item_id);
      const visible =
        hiddenIds.length === 0
          ? sql``
          : sql`AND turn_item_id NOT IN (SELECT value FROM json_each(${encodeIdList(hiddenIds)}))`;
      const allItems = sql`FROM orchestration_v2_projection_turn_items
        WHERE thread_id = ${threadId} AND inline_work_output >= 0 ${visible}`;
      const activity = options.view === "activity";
      const captain = options.view === "captain";
      const matches =
        activity || captain
          ? allItems
          : sql`FROM orchestration_v2_projection_turn_items
            INDEXED BY orchestration_v2_projection_turn_items_conversation_idx
            WHERE thread_id = ${threadId} ${visible}
              AND type NOT IN ${CONVERSATION_INDEX_EXCLUDED_TYPES}
              AND type IN ('user_message', 'assistant_message', 'proposed_plan')`;

      // The cursor is a visible position. Find its key from the nearer end, skipping the
      // lookup entirely for the first page in either direction.
      const descending = options.beforePosition !== undefined;
      const edge = descending
        ? Math.min(options.beforePosition, totalItems)
        : Math.min(after, totalItems - 1);
      const nearerEnd = edge >= totalItems / 2;
      const order = sql.literal(nearerEnd ? "DESC" : "ASC");
      const boundary =
        edge < 0 || edge >= totalItems
          ? undefined
          : (yield* sql<typeof TimelineKey.Type>`
              SELECT ordinal, turn_item_id ${allItems}
              ORDER BY ordinal ${order}, turn_item_id ${order}
              LIMIT 1 OFFSET ${nearerEnd ? totalItems - 1 - edge : edge}`)[0];

      const direction = sql.literal(descending ? "DESC" : "ASC");
      const past = sql.literal(descending ? "<" : ">");
      const through = sql.literal(descending ? ">=" : "<=");
      const cursor = boundary && sql`(${boundary.ordinal}, ${boundary.turn_item_id})`;
      const range = cursor ? sql`AND (ordinal, turn_item_id) ${past} ${cursor}` : sql``;
      const oppositeRange = cursor && sql`AND (ordinal, turn_item_id) ${through} ${cursor}`;
      const limit = Math.min(totalItems, options.limit) + 1;
      const [keys, oppositeRows] = yield* Effect.all(
        [
          captain
            ? captainKeys(local.records.thread, matches, range, descending, limit)
            : sql<typeof TimelineKey.Type>`
                SELECT ordinal, turn_item_id ${matches}
                ${range}
                ORDER BY ordinal ${direction}, turn_item_id ${direction}
                LIMIT ${limit}`,
          oppositeRange === undefined || activity
            ? Effect.succeed([])
            : captain
              ? captainKeys(local.records.thread, matches, oppositeRange, !descending, 1)
              : sql`SELECT 1 ${matches} ${oppositeRange} LIMIT 1`,
        ],
        { concurrency: "unbounded" },
      );
      const hasOppositePage = cursor !== undefined && (activity || oppositeRows.length > 0);

      // Count disjoint intervals on the covering index, excluding the previous message
      // and including the current one. The item id breaks ordinal ties in both directions.
      const selected = keys.slice(0, options.limit);
      const intervals = activity
        ? []
        : selected.map((to, i) => ({ from: selected[i - 1] ?? boundary, to }));
      const distances =
        intervals.length === 0
          ? []
          : yield* sql<{ distance: number }>`
              SELECT (
                SELECT COUNT(*) FROM (
                  SELECT 1 ${allItems}
                  AND (ordinal, turn_item_id) ${past} (
                    COALESCE(json_extract(gap.value, '$.from.ordinal'), ${descending ? Number.POSITIVE_INFINITY : -1}),
                    json_extract(gap.value, '$.from.turn_item_id'))
                  AND (ordinal, turn_item_id) ${through} (
                    json_extract(gap.value, '$.to.ordinal'), json_extract(gap.value, '$.to.turn_item_id'))
                  LIMIT ${ORDINAL_FINE_BUCKET_SIZE}
                )
              ) AS distance
              FROM json_each(${yield* encodeTimelineIntervals(intervals)}) AS gap
              ORDER BY gap.key`;
      let position = edge;
      const page: Array<Omit<TimelineIndexRow, "item"> & { position: number }> = [];
      for (const [i, key] of selected.entries()) {
        const distance = distances[i]?.distance ?? 1;
        // Once a gap fills a bucket, use the existing rank index instead of scanning the rest.
        position =
          distance === ORDINAL_FINE_BUCKET_SIZE
            ? yield* local.visibleBefore(key.ordinal, key.turn_item_id)
            : position + (descending ? -distance : distance);
        if (position <= after) break;
        page.push({
          sourceThreadId: threadId,
          sourceItemId: TurnItemId.make(key.turn_item_id),
          position,
          visibility: "local",
        });
      }
      if (descending) page.reverse();
      return {
        page,
        totalItems,
        hasEarlier: descending ? keys.length > page.length : hasOppositePage,
        hasMore: descending ? hasOppositePage : keys.length > page.length,
      };
    });

    const getTimelinePage: ProjectionStoreV2Shape["getTimelinePage"] = (threadId, options) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            // With crossed bounds or a zero-size backward page the two flags use different cursors.
            const { afterPosition = -1, beforePosition } = options;
            const local =
              options.attachmentId === undefined &&
              Number.isSafeInteger(options.limit) &&
              options.limit >= 0 &&
              Number.isSafeInteger(afterPosition) &&
              afterPosition >= -1 &&
              (beforePosition === undefined ||
                (options.limit > 0 &&
                  beforePosition > afterPosition &&
                  (beforePosition === Number.POSITIVE_INFINITY ||
                    Number.isSafeInteger(beforePosition))))
                ? yield* openLocalTimeline(threadId)
                : null;
            const whole = Effect.gen(function* () {
              const index = yield* readSnapshotTimelineIndex(threadId, false);
              const replies =
                options.view === "captain" && options.itemId === undefined
                  ? yield* captainReplies(
                      index.records.thread,
                      [
                        sql`INDEXED BY orchestration_v2_projection_turn_items_window_ordinal_idx
                        WHERE thread_id IN ${sql.in(index.threadIds)}`,
                      ],
                      new Set(index.visible.map((row) => row.sourceItemId)),
                    )
                  : undefined;
              const attachmentOwners =
                options.attachmentId === undefined
                  ? undefined
                  : new Set(
                      (yield* sql<{ thread_id: string; turn_item_id: string }>`
          SELECT item.thread_id, item.turn_item_id
          FROM orchestration_v2_projection_turn_items AS item,
            json_each(item.payload_json, '$.attachments') AS attachment
          WHERE item.thread_id IN ${sql.in([...new Set(index.visible.map((row) => row.sourceThreadId))])}
            AND item.type = 'user_message'
            AND json_extract(attachment.value, '$.id') = ${options.attachmentId}`).map(
                        (row) => `${row.thread_id}:${row.turn_item_id}`,
                      ),
                    );
              const inView = index.visible
                .map((row, position) => ({ ...row, position }))
                .filter((row) =>
                  options.itemId === undefined
                    ? options.view === "activity" ||
                      isMessage(row.item.type, row.sourceItemId, row.item.runId, replies)
                    : row.sourceItemId === options.itemId,
                )
                .filter(
                  (row) =>
                    attachmentOwners?.has(`${row.sourceThreadId}:${row.sourceItemId}`) ?? true,
                );
              const before = options.beforePosition ?? Number.POSITIVE_INFINITY;
              const matching =
                options.itemId === undefined
                  ? inView.filter(
                      (row) =>
                        row.position > (options.afterPosition ?? -1) && row.position < before,
                    )
                  : inView;
              const page =
                options.beforePosition === undefined
                  ? matching.slice(0, options.limit)
                  : matching.slice(Math.max(0, matching.length - options.limit));
              const pageStart = page[0]?.position ?? (options.afterPosition ?? -1) + 1;
              return {
                page,
                totalItems: index.visible.length,
                hasMore:
                  options.beforePosition === undefined
                    ? matching.length > page.length
                    : (inView.at(-1)?.position ?? -1) >= before,
                hasEarlier: (inView[0]?.position ?? Number.POSITIVE_INFINITY) < pageStart,
              };
            });
            const { page, totalItems, hasMore, hasEarlier } =
              local === null ? yield* whole : yield* readLocalTimelinePage(local, options);
            const sources = yield* encodeTimelineSources(
              page
                .filter((row) => row.synthetic === undefined)
                .map((row) => ({ threadId: row.sourceThreadId, id: row.sourceItemId })),
            );
            const payloads = yield* sql<{
              thread_id: string;
              turn_item_id: string;
              payload_json: string;
            }>`
          SELECT item.thread_id, item.turn_item_id, item.payload_json
          FROM orchestration_v2_projection_turn_items item JOIN json_each(${sources}) wanted
          ON item.thread_id = json_extract(wanted.value, '$.threadId')
            AND item.turn_item_id = json_extract(wanted.value, '$.id')`;
            const byIdentity = new Map(
              payloads.map((row) => [`${row.thread_id}:${row.turn_item_id}`, row.payload_json]),
            );
            const items = yield* Effect.forEach(page, (row) =>
              Effect.gen(function* () {
                if (row.synthetic !== undefined)
                  return {
                    position: row.position,
                    sourceThreadId: row.sourceThreadId,
                    sourceItemId: row.sourceItemId,
                    visibility: row.visibility,
                    item: row.synthetic,
                  };
                const payload = byIdentity.get(`${row.sourceThreadId}:${row.sourceItemId}`);
                if (payload === undefined)
                  return yield* new ProjectionStoreReadError({
                    threadId,
                    cause: "Timeline item disappeared during snapshot",
                  });
                const item = yield* decodeTurnItemPayload(payload).pipe(
                  Effect.mapError(
                    (cause) =>
                      new ProjectionStoreReadError({ threadId: row.sourceThreadId, cause }),
                  ),
                );
                return {
                  position: row.position,
                  sourceThreadId: row.sourceThreadId,
                  sourceItemId: row.sourceItemId,
                  visibility: row.visibility,
                  item,
                };
              }),
            );
            return { items, totalItems, hasMore, hasEarlier };
          }),
        )
        .pipe(
          Effect.mapError((cause) =>
            isProjectionStoreThreadNotFoundError(cause) || isProjectionStoreReadError(cause)
              ? cause
              : new ProjectionStoreReadError({ threadId, cause }),
          ),
        );

    // A window from inside one long turn starts after its prompt. Rows before the window are
    // read from older pages; the prompt joins the window on its own, so the open shows it.
    const readDetachedPrompt = Effect.fn("ProjectionStore.readDetachedPrompt")(function* (
      threadId: ThreadId,
      projection: OrchestrationV2ThreadProjection,
      options: Parameters<ProjectionStoreV2Shape["getThreadSnapshotWindow"]>[1],
    ) {
      const visible = projection.visibleTurnItems;
      const first = visible[0];
      if (
        options.detachPrompt !== true ||
        options.anchorItemId !== undefined ||
        options.requiredRunId !== undefined ||
        first === undefined ||
        inheritedRunFork(projection.thread) !== null ||
        visible.some((row) => row.visibility !== "local" || isThreadHistoryUserTurn(row.item))
      ) {
        return undefined;
      }
      // History hides rolled-back runs and queued input that never ran (see eligibleItems).
      const visibleRow = (row: Statement.Fragment, run: Statement.Fragment) => sql`
        (${run}.status IS NULL OR ${run}.status <> 'rolled_back')
        AND NOT (
          ${row}.type = 'user_message'
          AND COALESCE(${run}.status IN ('queued', 'cancelled'), 0)
          AND json_extract(${row}.payload_json, '$.inputIntent') = 'queued_turn'
          AND (${run}.status = 'queued' OR json_extract(${run}.payload_json, '$.startedAt') IS NULL)
        )`;
      // The prompt must start the turn the window is inside. A later turn start, such as a
      // wake's notification or another user turn, means the window belongs to a different turn,
      // including one that starts at the window's first row.
      const rows = yield* sql<{
        // Null when the prompt is over the byte cap, so an oversized payload never leaves SQL.
        readonly payload_json: string | null;
        readonly has_earlier: number;
        readonly crosses_turn: number;
        readonly payload_length: number;
      }>`
        SELECT CASE
            WHEN length(CAST(item.payload_json AS BLOB)) <= ${THREAD_HISTORY_DETACHED_PROMPT_MAX_BYTES}
            THEN item.payload_json
          END AS payload_json,
          length(CAST(item.payload_json AS BLOB)) AS payload_length, EXISTS (
          SELECT 1 FROM orchestration_v2_projection_turn_items AS earlier
          LEFT JOIN orchestration_v2_projection_runs AS earlier_run
            ON earlier_run.run_id = earlier.run_id
          WHERE earlier.thread_id = ${threadId} AND earlier.inline_work_output >= 0
            AND earlier.ordinal < item.ordinal
            AND ${visibleRow(sql`earlier`, sql`earlier_run`)}
        ) AS has_earlier, CASE
          -- The nearest turn start decides. One an agent sent is a later turn than any user
          -- prompt below it; seeking a user's own would read every message agents sent since.
          WHEN json_extract(item.payload_json, '$.createdBy') IS NOT 'user' THEN 1
          ELSE EXISTS (
            -- A notification starts a turn only as its run's first input; a stop hook's
            -- feedback mid-run continues the same turn.
            SELECT 1 FROM orchestration_v2_projection_turn_items AS boundary
              INDEXED BY orchestration_v2_projection_turn_items_thread_type_idx
            JOIN orchestration_v2_projection_runs AS boundary_run
              ON boundary_run.run_id = boundary.run_id
            WHERE boundary.thread_id = ${threadId} AND boundary.type = 'notification'
              AND boundary.ordinal > item.ordinal AND boundary.ordinal <= ${first.item.ordinal}
              AND boundary_run.status NOT IN ('rolled_back', 'queued')
              AND NOT EXISTS (
                SELECT 1 FROM orchestration_v2_projection_turn_items AS prior_input
                WHERE prior_input.inline_work_output >= 0 AND prior_input.run_id = boundary.run_id
                  AND prior_input.type IN ('user_message', 'notification')
                  AND prior_input.ordinal < boundary.ordinal
              )
          ) OR EXISTS (
            SELECT 1 FROM orchestration_v2_projection_turn_items AS boundary
              INDEXED BY orchestration_v2_projection_turn_items_user_message_idx
            LEFT JOIN orchestration_v2_projection_runs AS boundary_run
              ON boundary_run.run_id = boundary.run_id
            WHERE boundary.thread_id = ${threadId} AND boundary.type = 'user_message'
              AND boundary.ordinal > item.ordinal AND boundary.ordinal <= ${first.item.ordinal}
              AND json_extract(boundary.payload_json, '$.inputIntent')
                IN ('turn_start', 'queued_turn')
              AND ${visibleRow(sql`boundary`, sql`boundary_run`)}
          )
        END AS crosses_turn
        FROM orchestration_v2_projection_turn_items AS item
          INDEXED BY orchestration_v2_projection_turn_items_user_message_idx
        LEFT JOIN orchestration_v2_projection_runs AS run ON run.run_id = item.run_id
        WHERE item.thread_id = ${threadId} AND item.type = 'user_message'
          AND item.ordinal < ${first.item.ordinal}
          AND json_extract(item.payload_json, '$.inputIntent') IN ('turn_start', 'queued_turn')
          AND ${visibleRow(sql`item`, sql`run`)}
        ORDER BY item.ordinal DESC
        LIMIT 1
      `;
      const row = rows[0];
      // A prompt too large to share the window's budget stays behind the top cursor.
      if (
        row === undefined ||
        row.crosses_turn === 1 ||
        row.payload_length > THREAD_HISTORY_DETACHED_PROMPT_MAX_BYTES
      ) {
        return undefined;
      }
      if (row.payload_json === null) return undefined;
      const [item] = yield* decodeRows(
        decodeTurnItemPayload,
        threadId,
      )([{ payload_json: row.payload_json }]);
      return item === undefined ? undefined : { item, hasEarlier: row.has_earlier === 1 };
    });

    const getThreadSnapshotWindow: ProjectionStoreV2Shape["getThreadSnapshotWindow"] = (
      threadId,
      options,
    ) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const historyAnchor =
              options.anchorItemId === undefined
                ? undefined
                : {
                    itemId: options.anchorItemId,
                    threadId:
                      options.anchorThreadId ??
                      (yield* sql<{ readonly thread_id: string }>`
                        SELECT thread_id
                        FROM orchestration_v2_projection_turn_items
                        WHERE turn_item_id = ${options.anchorItemId}
                        LIMIT 1
                      `).map((row) => ThreadId.make(row.thread_id))[0] ??
                      threadId,
                  };
            const [projection, snapshotSequence] = yield* Effect.all(
              [
                readProjection(threadId, new Set(), {
                  rowLimit: options.rowLimit,
                  userTurnLimit: options.userTurnLimit,
                  deferWork: options.deferWork,
                  pruneOffWindowMessages: options.pruneOffWindowMessages,
                  ...(historyAnchor?.threadId === threadId
                    ? { anchorItemId: historyAnchor.itemId }
                    : {}),
                  ...(historyAnchor === undefined ? {} : { historyAnchor }),
                }),
                readThreadSequence(threadId),
              ],
              { concurrency: "unbounded" },
            );
            if (projection.thread.deletedAt !== null)
              return yield* new ProjectionStoreThreadNotFoundError({ threadId });
            // Pending requests outlive their turn's window; clients read their prompt from the card.
            const [detachedPrompt, pendingCardRows] = yield* Effect.all(
              [
                readDetachedPrompt(threadId, projection, options),
                sql<PayloadRow>`
                  SELECT item.payload_json
                  FROM orchestration_v2_projection_runtime_requests AS request
                  CROSS JOIN orchestration_v2_projection_turn_items AS item
                    ON item.node_id = request.node_id
                    AND item.type IN ('approval_request', 'user_input_request')
                    AND json_extract(item.payload_json, '$.requestId') = request.runtime_request_id
                  WHERE request.thread_id = ${threadId} AND request.status = 'pending'
                    AND item.thread_id = ${threadId}
                `,
              ],
              { concurrency: "unbounded" },
            );
            const retainedIds = new Set(projection.turnItems.map((item) => item.id));
            const pendingCards = (yield* decodeRows(
              decodeTurnItemPayload,
              threadId,
            )(pendingCardRows)).filter((item) => !retainedIds.has(item.id));
            const windowProjection =
              pendingCards.length === 0
                ? projection
                : {
                    ...projection,
                    turnItems: [...projection.turnItems, ...pendingCards].toSorted(
                      (left, right) =>
                        left.ordinal - right.ordinal || left.id.localeCompare(right.id),
                    ),
                  };
            return {
              schemaVersion: ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION,
              snapshotSequence,
              projection: windowProjection,
              ...(detachedPrompt === undefined ? {} : { detachedPrompt }),
            };
          }),
        )
        .pipe(
          Effect.mapError((cause) =>
            isProjectionStoreThreadNotFoundError(cause) || isProjectionStoreReadError(cause)
              ? cause
              : new ProjectionStoreReadError({ threadId, cause }),
          ),
        );

    const trimWhitespace = sql`char(9, 10, 11, 12, 13, 32, 160, 5760, 8192, 8193, 8194, 8195,
      8196, 8197, 8198, 8199, 8200, 8201, 8202, 8232, 8233, 8239, 8287, 12288, 65279)`;
    // A message's text trimmed of JavaScript trim whitespace.
    const trimmedMessageText = (alias: string) =>
      sql`trim(json_extract(${sql.literal(`${alias}.payload_json`)}, '$.text'), ${trimWhitespace})`;
    // Mirror idleCompactionOf.
    const isIdleCompactionMessage = (alias: string) => {
      const payload = sql.literal(`${alias}.payload_json`);
      return sql`(
        ${sql.literal(`${alias}.role`)} = 'user'
        AND lower(${trimmedMessageText(alias)}) = ${IDLE_COMPACTION_TEXT}
        AND coalesce(json_array_length(${payload}, '$.attachments'), 0) = 0
        AND (
          json_extract(${payload}, '$.idleCompaction') IS NOT NULL
          OR (
            json_extract(${payload}, '$.createdBy') = 'agent'
            AND json_extract(${payload}, '$.creationSource') = 'server'
          )
        )
      )`;
    };
    // One malformed payload aborts the whole statement, so every run a list or sweep reads goes
    // through here: a damaged run loses its details, not the list. SQLite flattens the subquery.
    const readableRunPayload = (alias: string) => {
      const payload = sql.literal(`${alias}.payload_json`);
      return sql`CASE WHEN json_valid(${payload}) THEN ${payload} END`;
    };
    const readableRuns = sql`(
      SELECT stored.rowid AS rowid, stored.run_id, stored.thread_id, stored.ordinal, stored.status,
        stored.requested_at, stored.completed_at, ${readableRunPayload("stored")} AS payload_json
      FROM orchestration_v2_projection_runs stored
    )`;
    // Mirrors isSilentRunForShell.
    const isSilentShellRun = (alias: string) => {
      const run = sql.literal(alias);
      return sql`(
        ${run}.status <> 'failed'
        AND EXISTS (
          SELECT 1 FROM orchestration_v2_projection_messages prompt
          WHERE prompt.message_id = json_extract(${readableRunPayload(alias)}, '$.userMessageId')
            AND ${isIdleCompactionMessage("prompt")}
        ) AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_turn_items compaction
          WHERE compaction.thread_id = ${run}.thread_id AND compaction.run_id = ${run}.run_id
            AND compaction.type = 'compaction'
            AND compaction.status = 'failed'
        )
      )`;
    };
    // The newest run not held or outlived before it started, matching latestUnheldRun.
    const presentedShellRunId = (threadId: Statement.Fragment) => sql`(
      SELECT candidate.run_id
      FROM orchestration_v2_projection_runs candidate
      WHERE candidate.thread_id = ${threadId}
        AND NOT (
          candidate.status = 'queued'
          AND json_extract(${readableRunPayload("candidate")}, '$.queueHeld') IS 1
        )
        AND NOT (
          candidate.status = 'cancelled'
          AND json_extract(${readableRunPayload("candidate")}, '$.startedAt') IS NULL
          AND candidate.completed_at IS NOT NULL
          -- A scalar subquery keeps ORDER BY, so the walk starts at the nearest earlier run,
          -- which usually settles it; EXISTS would scan from the oldest.
          AND (
            SELECT 1 FROM orchestration_v2_projection_runs earlier
            WHERE earlier.thread_id = candidate.thread_id
              AND earlier.ordinal < candidate.ordinal
              AND earlier.status <> 'queued'
              AND NOT ${isSilentShellRun("earlier")}
              AND (
                earlier.completed_at IS NULL
                OR julianday(earlier.completed_at) >= julianday(candidate.completed_at)
              )
            ORDER BY earlier.ordinal DESC
            LIMIT 1
          ) IS NOT NULL
        )
        AND NOT ${isSilentShellRun("candidate")}
      ORDER BY candidate.ordinal DESC, candidate.run_id DESC
      LIMIT 1
    )`;

    const activeShellRunId = (threadId: Statement.Fragment) => sql`(
      SELECT r.run_id
      FROM orchestration_v2_projection_runs r
        INDEXED BY orchestration_v2_projection_runs_thread_status_idx
      WHERE r.thread_id = ${threadId}
        AND r.status IN ('preparing', 'starting', 'running')
        AND NOT ${isSilentShellRun("r")}
      ORDER BY r.ordinal DESC, r.run_id DESC
      LIMIT 1
    )`;

    const permissionDeniedShellRun = (alias: string) => {
      const run = sql.literal(alias);
      return sql`(
        ${run}.status IS 'completed'
        AND json_extract(${run}.payload_json, '$.permissionDenied') IS 1
      )`;
    };

    // latestExecutedRun: the run that ended last (runRanAfter).
    const lastExecutedShellRunId = sql`(
      SELECT candidate.run_id
      FROM orchestration_v2_projection_runs candidate
      WHERE candidate.thread_id = t.thread_id
        AND candidate.status <> 'queued'
        AND NOT (
          candidate.status = 'cancelled'
          AND json_extract(candidate.payload_json, '$.startedAt') IS NULL
        )
      ORDER BY candidate.completed_at IS NULL DESC, candidate.completed_at DESC,
        candidate.ordinal DESC, candidate.run_id DESC
      LIMIT 1
    )`;

    // Mirrors isBackgroundWakeRunForShell. Stored sources keep the legacy encoding, where a
    // command is background_command and a subagent is background_task with work "subagent".
    const isBackgroundWakeShellRun = (alias: string) => {
      const run = sql.literal(alias);
      return sql`EXISTS (
        SELECT 1 FROM orchestration_v2_projection_messages wake
        WHERE wake.message_id = json_extract(${readableRunPayload(alias)}, '$.userMessageId')
          AND json_extract(wake.payload_json, '$.notification.source.kind')
            IN ('background_task', 'background_command', 'command', 'monitor')
          AND json_extract(wake.payload_json, '$.notification.source.work') IS NULL
          AND json_extract(wake.payload_json, '$.notification.outcome') = 'updated'
          AND json_extract(wake.payload_json, '$.delegatedCompletion') IS NULL
      ) AND NOT EXISTS (
        SELECT 1 FROM orchestration_v2_projection_messages steer
        WHERE steer.run_id = ${run}.run_id
          AND json_extract(steer.payload_json, '$.createdBy') = 'user'
      )`;
    };

    // Mirrors isQuietRunForShell up to the tool check, which quietRunFromToolsJson finishes.
    // NULL when the run is not a quiet candidate, else a JSON array of its possible tool replies.
    // A sent message or rendered page always sets inline_work_output, and the markers keep
    // ordinary tool bodies off this path.
    const quietShellRunTools = (alias: string) => {
      const run = sql.literal(alias);
      const shownByTools = sql`(
        SELECT json_group_array(json_object(
          'toolName', json_extract(shown.payload_json, '$.toolName'),
          'output', json(shown.payload_json -> '$.output')
        ))
        FROM orchestration_v2_projection_turn_items shown
        WHERE shown.run_id = ${run}.run_id
          AND shown.inline_work_output >= 0 AND shown.inline_work_output = 1
          AND shown.type = 'dynamic_tool'
          AND shown.status = 'completed'
          AND (shown.payload_json LIKE '%sentMessage%' OR shown.payload_json LIKE '%htmlRender%')
      )`;
      return sql`CASE
        WHEN EXISTS (
          SELECT 1 FROM orchestration_v2_projection_threads captain
          WHERE captain.thread_id = ${run}.thread_id
            AND json_type(captain.payload_json, '$.captain') = 'object'
        ) THEN CASE WHEN ${run}.status = 'completed' THEN ${shownByTools} END
        WHEN NOT (
          ${run}.status = 'completed'
          AND json_extract(${run}.payload_json, '$.output') IS NULL
          AND EXISTS (
            SELECT 1 FROM orchestration_v2_projection_messages prompt
            WHERE prompt.message_id = json_extract(${run}.payload_json, '$.userMessageId')
              AND json_extract(prompt.payload_json, '$.scheduledTaskId') IS NOT NULL
          )
        ) THEN NULL
        WHEN EXISTS (
          SELECT 1 FROM orchestration_v2_projection_messages said
          WHERE said.run_id = ${run}.run_id
            AND said.message_id <> json_extract(${run}.payload_json, '$.userMessageId')
            AND (
              ${trimmedMessageText("said")} <> ''
              OR coalesce(json_array_length(said.payload_json, '$.attachments'), 0) > 0
            )
        ) THEN NULL
        ELSE ${shownByTools}
      END`;
    };

    // Migrations 98, 138 and 150 index these exact expressions, so reads take them from the index
    // instead of parsing every active thread's payload. Changing one here needs a matching index change.
    const indexedField = (path: string, read: "json_extract" | "json_type" = "json_extract") =>
      sql.literal(
        `CASE WHEN json_valid(t.payload_json) THEN ${read}(t.payload_json, '${path}') END`,
      );

    // Mirrors threadShellFromProjection: a provider-native subagent's live runless root turn.
    const runlessWorkShellColumn = (column: "status" | "started_at") => {
      const value = sql.literal(`n.${column}`);
      return sql`CASE
        WHEN json_extract(t.payload_json, '$.creationSource') = 'provider'
          AND ${indexedField("$.lineage.relationshipToParent")} = 'subagent'
        THEN (
          SELECT ${value}
          FROM orchestration_v2_projection_nodes n
            INDEXED BY orchestration_v2_projection_nodes_live_idx
          WHERE n.thread_id = t.thread_id
            AND n.status IN ('pending', 'starting', 'running', 'waiting')
            AND n.kind = 'root_turn' AND n.run_id IS NULL
          ORDER BY n.started_at DESC, n.node_id DESC
          LIMIT 1
        )
      END`;
    };

    const inheritsShellHistory = sql`json_extract(t.payload_json, '$.forkedFrom.type') IS 'run'
      AND ${indexedField("$.lineage.sideChat")} IS NOT 1`;

    // Cover every activity_run_status and include queued to match the recovery index.
    const liveRunThreadIds = sql`
      SELECT r.thread_id FROM orchestration_v2_projection_runs r
      WHERE r.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
    `;
    // Provider-native subagents can work without a run, as in runlessWorkShellColumn.
    const runlessWorkThreadIds = sql`
      SELECT n.thread_id FROM orchestration_v2_projection_nodes n
        INDEXED BY orchestration_v2_projection_nodes_live_idx
      WHERE n.status IN ('pending', 'starting', 'running', 'waiting')
        AND n.kind = 'root_turn' AND n.run_id IS NULL
    `;

    const latestUserMessage = (authored: boolean) => sql`(
      SELECT message.updated_at
      FROM orchestration_v2_projection_messages message
      WHERE message.thread_id = t.thread_id
        AND message.role = 'user'
        ${
          authored
            ? sql`AND json_valid(message.payload_json)
                  AND json_extract(message.payload_json, '$.createdBy') = 'user'
                  AND json_extract(message.payload_json, '$.scheduledTaskId') IS NULL`
            : sql``
        }
        AND NOT ${isIdleCompactionMessage("message")}
      ORDER BY message.updated_at DESC, message.message_id DESC
      LIMIT 1
    )`;
    const latestUserMessageAt = latestUserMessage(false);
    const latestUserAuthoredMessageAt = latestUserMessage(true);
    const linkReplyAt = sql`CASE WHEN EXISTS (
      SELECT 1 FROM orchestration_v2_projection_turn_items link
        INDEXED BY orchestration_v2_projection_turn_items_waiting_link_idx
      WHERE link.thread_id = t.thread_id
        AND link.type = 'link_request' AND link.status = 'waiting'
    ) THEN ${latestUserAuthoredMessageAt} END`;

    const selectShellThreadRows = (
      threadId?: ThreadId,
      {
        location,
        projectId,
        unsettledOnly = false,
        activityCandidatesOnly = false,
        familyOf,
        worktreePath,
        threadIds,
        groupId,
        listedOnly = false,
        awarenessOnly = false,
      }: ShellSnapshotOptions & {
        readonly listedOnly?: boolean;
        readonly awarenessOnly?: boolean;
      } = {},
    ) =>
      sql<ShellThreadRow>`
            SELECT
              t.thread_id,
              ${awarenessOnly ? sql`json_remove(t.payload_json, '$.issues')` : sql`t.payload_json`} AS payload_json,
              t.updated_at, t.last_sequence,
              ${inheritsShellHistory} AS inherits_history,
              json_extract(t.payload_json, '$.worktreePath') AS worktree_path,
              presented.run_id AS latest_run_id,
              presented.status AS latest_run_status,
              presented.requested_at AS latest_run_requested_at,
              json_extract(presented.payload_json, '$.startedAt') AS latest_run_started_at,
              presented.completed_at AS latest_run_completed_at,
              EXISTS (
                SELECT 1 FROM orchestration_v2_projection_turn_items stop_request
                  INDEXED BY orchestration_v2_projection_turn_items_stop_request_idx
                WHERE stop_request.thread_id = t.thread_id AND stop_request.run_id = presented.run_id
                  AND stop_request.type = 'run_interrupt_request' AND stop_request.status <> 'cancelled'
              ) AS latest_run_stop_requested,
              ${isBackgroundWakeShellRun("presented")} AS latest_run_background_wake,
              ${quietShellRunTools("presented")} AS latest_run_quiet_tools_json,
              ${permissionDeniedShellRun("presented")} AS latest_run_permission_denied,
              active.run_id AS active_run_id,
              active.status AS active_run_status,
              -- Mirrors ORCHESTRATION_V2_HANDOFF_BLOCKING_RUN_STATUSES over every run, held ones too.
              EXISTS (
                SELECT 1 FROM orchestration_v2_projection_runs r
                  INDEXED BY orchestration_v2_projection_runs_thread_status_idx
                WHERE r.thread_id = t.thread_id
                  AND r.status IN ('preparing', 'queued', 'starting', 'running', 'waiting')
              ) AS handoff_blocked,
              activity.status AS activity_run_status,
              -- Mirrors orchestrationV2RunWorkStartedAt.
              COALESCE(
                json_extract(activity.payload_json, '$.workStartedAt'),
                json_extract(activity.payload_json, '$.startedAt'),
                activity.requested_at
              ) AS activity_run_started_at,
              ${runlessWorkShellColumn("status")} AS runless_work_status,
              ${runlessWorkShellColumn("started_at")} AS runless_work_started_at,
              (
                SELECT json_extract(session.payload_json, '$.lastError')
                -- Keep bindings outermost: one provider instance can hold every session.
                FROM orchestration_v2_projection_provider_session_bindings binding
                CROSS JOIN orchestration_v2_projection_provider_sessions session
                  ON session.provider_session_id = binding.provider_session_id
                WHERE binding.thread_id = t.thread_id
                  AND session.provider_instance_id = t.provider_instance_id
                ORDER BY session.updated_at DESC, session.provider_session_id DESC
                LIMIT 1
              ) AS last_error,
              (
                SELECT item.payload_json
                FROM orchestration_v2_projection_turn_items item
                WHERE presented.status = 'failed'
                  AND item.thread_id = t.thread_id
                  AND item.run_id = presented.run_id
                  AND item.type = 'error' AND item.status = 'failed'
                  AND item.node_id IS json_extract(presented.payload_json, '$.rootNodeId')
                ORDER BY item.updated_at DESC, item.ordinal DESC, item.turn_item_id DESC
                LIMIT 1
              ) AS terminal_failure_payload_json,
              blocked.run_id AS blocking_run_id,
              blocked.requested_at AS blocking_run_requested_at,
              json_extract(${readableRunPayload("blocked")}, '$.startedAt') AS blocking_run_started_at,
              blocked.completed_at AS blocking_run_completed_at,
              EXISTS (
                SELECT 1 FROM orchestration_v2_projection_turn_items stop_request
                  INDEXED BY orchestration_v2_projection_turn_items_stop_request_idx
                WHERE stop_request.thread_id = t.thread_id AND stop_request.run_id = blocked.run_id
                  AND stop_request.type = 'run_interrupt_request' AND stop_request.status <> 'cancelled'
              ) AS blocking_run_stop_requested,
              ${isBackgroundWakeShellRun("blocked")} AS blocking_run_background_wake,
              (
                SELECT item.payload_json
                FROM orchestration_v2_projection_turn_items item
                WHERE item.thread_id = t.thread_id
                  AND item.run_id = blocked.run_id
                  AND item.type = 'error' AND item.status = 'failed'
                  AND item.node_id IS json_extract(${readableRunPayload("blocked")}, '$.rootNodeId')
                ORDER BY item.updated_at DESC, item.ordinal DESC, item.turn_item_id DESC
                LIMIT 1
              ) AS blocking_failure_payload_json,
              (
                SELECT request.payload_json
                FROM orchestration_v2_projection_runtime_requests request
                WHERE request.thread_id = t.thread_id
                  AND request.status = 'pending'
                ORDER BY (request.kind = 'user_input') ASC,
                  request.created_at DESC, request.runtime_request_id DESC
                LIMIT 1
              ) AS pending_request_payload_json,
              (
                SELECT secret.payload_json
                -- Keep runs outermost and read only live items, so a running run's settled
                -- history is never fetched. The status IN term must match active_ordinal_idx exactly.
                FROM orchestration_v2_projection_runs r
                  INDEXED BY orchestration_v2_projection_runs_thread_status_idx
                CROSS JOIN orchestration_v2_projection_turn_items secret
                  INDEXED BY orchestration_v2_projection_turn_items_active_ordinal_idx
                WHERE r.thread_id = t.thread_id
                  AND r.status IN ('preparing', 'starting', 'running', 'waiting')
                  AND secret.thread_id = t.thread_id AND secret.run_id = r.run_id
                  AND secret.status IN ('pending', 'running', 'waiting')
                  AND secret.type = 'secret_request' AND secret.status = 'waiting'
                ORDER BY secret.updated_at DESC, secret.turn_item_id DESC
                LIMIT 1
              ) AS pending_secret_request_payload_json,
              (
                SELECT link.payload_json
                FROM orchestration_v2_projection_turn_items link
                  INDEXED BY orchestration_v2_projection_turn_items_waiting_link_idx
                WHERE link.thread_id = t.thread_id
                  AND link.type = 'link_request' AND link.status = 'waiting'
                  -- linkCardStillAsks: a later completed run has moved past the card.
                  AND NOT EXISTS (
                    SELECT 1 FROM orchestration_v2_projection_runs later
                    WHERE later.thread_id = t.thread_id AND later.status = 'completed'
                      AND later.requested_at > COALESCE(
                        json_extract(link.payload_json, '$.startedAt'), link.updated_at
                      )
                      AND NOT ${isSilentShellRun("later")}
                  )
                ORDER BY link.updated_at DESC, link.turn_item_id DESC
                LIMIT 1
              ) AS pending_link_request_payload_json,
              ${awarenessOnly ? sql`NULL` : latestUserMessageAt} AS latest_user_message_at,
              ${awarenessOnly ? linkReplyAt : latestUserAuthoredMessageAt} AS latest_user_authored_message_at,
              EXISTS (
                SELECT 1
                FROM orchestration_v2_projection_plans plan
                WHERE plan.thread_id = t.thread_id
                  AND plan.kind = 'proposed_plan'
                  AND plan.status = 'active'
              ) AS has_actionable_proposed_plan
            FROM orchestration_v2_projection_threads t
            LEFT JOIN orchestration_v2_projection_runs active
              ON active.run_id = ${activeShellRunId(sql.literal("t.thread_id"))}
            LEFT JOIN ${readableRuns} activity ON activity.rowid = (
              SELECT r.rowid
              FROM orchestration_v2_projection_runs r
                INDEXED BY orchestration_v2_projection_runs_thread_status_idx
              WHERE r.thread_id = t.thread_id
                AND r.status IN ('preparing', 'starting', 'running', 'waiting')
                AND NOT ${isSilentShellRun("r")}
              ORDER BY r.ordinal DESC, r.run_id DESC
              LIMIT 1
            )
            LEFT JOIN ${readableRuns} presented
              ON presented.run_id = ${presentedShellRunId(sql.literal("t.thread_id"))}
            LEFT JOIN orchestration_v2_projection_runs blocked ON blocked.run_id = ${lastExecutedShellRunId}
              AND blocked.status = 'failed'
            WHERE t.deleted_at IS NULL${
              listedOnly
                ? sql` AND ${indexedField("$.lineage.relationshipToParent")} IS NOT 'subagent'
                    AND ${indexedField("$.lineage.sideChat")} IS NOT 1`
                : sql``
            }${threadId === undefined ? sql`` : sql` AND t.thread_id = ${threadId}`}${
              projectId === undefined ? sql`` : sql` AND t.project_id = ${projectId}`
            }${
              activityCandidatesOnly
                ? sql` AND t.thread_id IN (${liveRunThreadIds} UNION ALL ${runlessWorkThreadIds})`
                : sql``
            }${
              location === "active"
                ? sql` AND t.archived_at IS NULL`
                : location === "archive"
                  ? sql` AND t.archived_at IS NOT NULL`
                  : sql``
            }${
              unsettledOnly
                ? sql` AND ${indexedField("$.settledAt")} IS NULL AND ${indexedField("$.settledOverride")} IS NOT 'settled'`
                : sql``
            }${
              familyOf === undefined
                ? sql``
                : sql` AND CASE WHEN json_valid(t.payload_json)
                    THEN json_extract(t.payload_json, '$.lineage.rootThreadId') END
                    IN ${familyRootIds(familyOf)}`
            }${
              worktreePath === undefined
                ? sql``
                : // Matches orchestration_v2_projection_threads_worktree_path_key_idx, so this never
                  // scans. SQLite lower() folds only ASCII: Windows paths differing only in the case
                  // of another letter are not found. readShellSnapshotRows keeps the exact comparison.
                  sql` AND CASE WHEN json_valid(t.payload_json)
                    THEN lower(rtrim(replace(trim(json_extract(t.payload_json, '$.worktreePath')), '\\', '/'), '/'))
                  END = lower(rtrim(replace(trim(${worktreePath}), '\\', '/'), '/'))`
            }${threadIds === undefined ? sql`` : sql` AND t.thread_id IN (SELECT value FROM json_each(${encodeIdList(threadIds)}))`}${
              groupId === undefined ? sql`` : sql` AND ${indexedField("$.group.id")} = ${groupId}`
            }
            ORDER BY t.updated_at ASC, t.thread_id ASC
          `;

    // A retained fork includes even a deleted source. UNION visits shared ancestors once
    // and stops cycles without loading the source's current work or later history.
    const shellForkAncestry = (forkIds: ReadonlyArray<ThreadId>) => sql`ancestry(thread_id) AS (
      SELECT value FROM json_each(${encodeIdList(forkIds)})
      UNION
      SELECT json_extract(t.payload_json, '$.forkedFrom.threadId')
      FROM ancestry
      CROSS JOIN orchestration_v2_projection_threads t ON t.thread_id = ancestry.thread_id
      WHERE ${inheritsShellHistory}
    )`;
    const selectShellForkRows = (forkIds: ReadonlyArray<ThreadId>) =>
      sql<ShellForkRow>`
        WITH RECURSIVE ${shellForkAncestry(forkIds)}
        SELECT t.thread_id, t.fork_run_ids_json,
          json_extract(t.payload_json, '$.createdAt') AS created_at,
          source.thread_id AS source_thread_id, cut.ordinal AS source_ordinal,
          CASE WHEN json_extract(source.payload_json, '$.historyOrigin') = 'v1_import'
            THEN COALESCE((
              SELECT item_count FROM orchestration_v2_projection_turn_item_counts
              WHERE thread_id = source.thread_id AND run_key = ''
            ), 0) ELSE 0 END AS runless_item_count
        FROM ancestry
        CROSS JOIN orchestration_v2_projection_threads t ON t.thread_id = ancestry.thread_id
        CROSS JOIN orchestration_v2_projection_threads source
          ON source.thread_id = json_extract(t.payload_json, '$.forkedFrom.threadId')
        LEFT JOIN orchestration_v2_projection_runs cut
          ON cut.thread_id = source.thread_id
          AND cut.run_id = json_extract(t.payload_json, '$.forkedFrom.runId')
        WHERE ${inheritsShellHistory}
      `;

    // A started run delivered its queued input. Only held rows need the run payload.
    const undeliveredInputCount = sql`(
      SELECT COUNT(*)
      FROM orchestration_v2_projection_turn_items held
        INDEXED BY orchestration_v2_projection_turn_items_queued_input_idx
      WHERE held.run_id = counts.run_key
        AND held.type = 'user_message'
        AND json_valid(held.payload_json)
        AND json_extract(held.payload_json, '$.inputIntent') = 'queued_turn'
        AND NOT EXISTS (
          SELECT 1 FROM ${readableRuns} AS started
          WHERE started.run_id = held.run_id
            AND started.status <> 'queued'
            AND json_extract(started.payload_json, '$.startedAt') IS NOT NULL
        )
    )`;

    // Siblings share one range read, through the last run any of them inherits.
    const selectShellForkRuns = (forkIds: ReadonlyArray<ThreadId>) =>
      sql<ShellForkRunRow>`
        WITH RECURSIVE ${shellForkAncestry(forkIds)}, limits AS (
          SELECT source.thread_id AS key, MAX(cut.ordinal) AS value
          FROM ancestry
          CROSS JOIN orchestration_v2_projection_threads t ON t.thread_id = ancestry.thread_id
          CROSS JOIN orchestration_v2_projection_threads source
            ON source.thread_id = json_extract(t.payload_json, '$.forkedFrom.threadId')
          CROSS JOIN orchestration_v2_projection_runs cut
            ON cut.thread_id = source.thread_id
            AND cut.run_id = json_extract(t.payload_json, '$.forkedFrom.runId')
          WHERE ${inheritsShellHistory}
          GROUP BY source.thread_id
        )
        SELECT r.thread_id, r.run_id, r.ordinal,
          CASE WHEN r.status = 'rolled_back' THEN r.completed_at END AS rolled_back_at,
          counts.item_count - CASE
            -- A cancelled run can still hold queued input after rollback.
            WHEN r.status IN ('queued', 'cancelled') OR (
              r.status = 'rolled_back' AND EXISTS (
                SELECT 1 FROM orchestration_v2_projection_run_attempts attempt
                WHERE attempt.run_id = r.run_id AND attempt.status = 'cancelled'
              )
            ) THEN ${undeliveredInputCount} ELSE 0 END AS item_count
        FROM limits
        CROSS JOIN orchestration_v2_projection_runs r
          INDEXED BY orchestration_v2_projection_runs_thread_ordinal_idx
          ON r.thread_id = limits.key AND r.ordinal <= limits.value
        CROSS JOIN orchestration_v2_projection_turn_item_counts counts
          ON counts.thread_id = r.thread_id AND counts.run_key = r.run_id AND counts.run_key <> ''
      `;

    const selectShellItemCounts = (threadIds: ReadonlyArray<ThreadId>) =>
      sql<ShellItemCountRow>`
        -- Only the thread's hidden runs are visited, so settled history costs nothing here.
        SELECT totals.thread_id,
          totals.item_count - COALESCE((
            SELECT SUM(CASE WHEN r.status = 'rolled_back' THEN counts.item_count
              ELSE ${undeliveredInputCount} END)
            FROM orchestration_v2_projection_runs r
              INDEXED BY orchestration_v2_projection_runs_hidden_items_idx
            JOIN orchestration_v2_projection_turn_item_counts counts
              ON counts.thread_id = r.thread_id AND counts.run_key = r.run_id
            WHERE r.thread_id = totals.thread_id
              AND r.status IN ('rolled_back', 'queued', 'cancelled')
          ), 0) AS item_count
        FROM orchestration_v2_projection_thread_item_counts totals
        WHERE totals.thread_id IN (SELECT value FROM json_each(${encodeIdList(threadIds)}))
      `;

    const selectShellProviderThreadRows = (threadIds?: ReadonlyArray<ThreadId>) =>
      threadIds === undefined
        ? sql<PayloadRow & { readonly thread_id: string }>`
            SELECT thread_id, payload_json
            FROM orchestration_v2_projection_provider_threads
            WHERE thread_id IS NOT NULL
          `
        : sql<PayloadRow & { readonly thread_id: string }>`
            SELECT thread_id, payload_json
            FROM orchestration_v2_projection_provider_threads
            WHERE thread_id IN (SELECT value FROM json_each(${encodeIdList(threadIds)}))
          `;

    const selectShellPendingTurnItemRows = (
      threadIds?: ReadonlyArray<ThreadId>,
      activeRunIds?: Statement.Fragment,
    ) => sql<ShellPendingTurnItemRow>`
      SELECT i.thread_id, i.payload_json, p.provider_instance_id AS owning_provider_instance_id,
        0 AS owed_delivery,
        -- The same unfinished agents countWorkflowAgents counts; NULL when this is no workflow.
        CASE WHEN i.type = 'subagent' AND i.status IN ('pending', 'running', 'waiting') THEN (
          SELECT SUM(
            json_extract(agent.value, '$.state') = 'queued'
            OR (
              json_extract(agent.value, '$.state') = 'running'
              AND json_extract(agent.value, '$.stopped') IS NOT 1
            )
          )
          FROM orchestration_v2_projection_subagents workflow
          CROSS JOIN json_each(
            CASE WHEN json_valid(workflow.payload_json) THEN workflow.payload_json ELSE '{}' END,
            '$.workflow.agents'
          ) agent
          WHERE workflow.subagent_id = i.node_id AND workflow.thread_id = i.thread_id
        ) END AS live_workflow_agents
      FROM orchestration_v2_projection_turn_items i
        INDEXED BY orchestration_v2_projection_turn_items_shell_pending_idx
      LEFT JOIN orchestration_v2_projection_provider_threads p
        ON p.provider_thread_id = i.provider_thread_id
      LEFT JOIN orchestration_v2_projection_runs r
        ON r.run_id = i.run_id
      WHERE i.type IN ('command_execution', 'dynamic_tool', 'subagent')
        AND i.status NOT IN ('completed', 'interrupted', 'failed', 'cancelled')
        AND (i.run_id IS NULL OR r.status <> 'rolled_back')
        ${threadIds === undefined ? sql`` : sql`AND i.thread_id IN (SELECT value FROM json_each(${encodeIdList(threadIds)}))`}
      -- A finished delegate's result commits before its wake run exists, and a delivery run ends
      -- before the next delivery is claimed, so an owed task holds the parent while its open
      -- cohort has a delivery reserved. Without an owning instance it holds completion, not
      -- caller access.
      UNION ALL
      SELECT i.thread_id, json_set(i.payload_json, '$.status', 'waiting') AS payload_json,
        NULL AS owning_provider_instance_id,
        1 AS owed_delivery, NULL AS live_workflow_agents
      -- Pinned: without stats the planner walks every turn item of the thread instead.
      FROM orchestration_v2_projection_subagents task
        INDEXED BY orchestration_v2_projection_subagents_settled_idx
      CROSS JOIN orchestration_v2_projection_runs r ON r.run_id = task.run_id
      CROSS JOIN orchestration_v2_projection_turn_items i
        INDEXED BY orchestration_v2_projection_turn_items_node_ordinal_idx
        ON i.node_id = task.subagent_id AND i.thread_id = task.thread_id AND i.type = 'subagent'
      WHERE task.status IN ('completed', 'interrupted', 'failed', 'cancelled')
        AND r.status <> 'rolled_back'
        AND task.completion_delivery_state IN ('claimed', 'pending')
        AND task.origin = 'app_owned'
        ${threadIds === undefined ? sql`` : sql`AND task.thread_id IN (SELECT value FROM json_each(${encodeIdList(threadIds)}))`}
        AND i.status IN ('completed', 'interrupted', 'failed', 'cancelled')
        AND json_extract(${readableRunPayload("r")}, '$.delegatedCompletion.disposition') = 'open'
        AND json_extract(${readableRunPayload("r")}, '$.delegatedCompletion.delivery.messageId') IS NOT NULL
      ${
        activeRunIds === undefined
          ? sql``
          : sql`
        -- Preserve the pending-item partial index; read other work only from running runs.
        -- The run lookup supplies thread_id so live items seek active_ordinal_idx instead of
        -- walking every settled item of the run. Its status IN term must match the index exactly.
        UNION ALL
        SELECT i.thread_id, i.payload_json, NULL AS owning_provider_instance_id,
          0 AS owed_delivery, NULL AS live_workflow_agents
        FROM (${activeRunIds}) active
        CROSS JOIN orchestration_v2_projection_runs active_run ON active_run.run_id = active.run_id
        CROSS JOIN orchestration_v2_projection_turn_items i
          INDEXED BY orchestration_v2_projection_turn_items_active_ordinal_idx
          ON i.thread_id = active_run.thread_id AND i.run_id = active_run.run_id
        WHERE i.status IN ('pending', 'running', 'waiting')
          AND i.type IN ('file_change', 'file_search', 'web_search', 'compaction')
          AND i.status IN ('running', 'waiting')
      `
      }
    `;

    const shellForkCounts = Effect.fn("ProjectionStore.shellForkCounts")(function* (
      forks: ReadonlyArray<ShellForkRow>,
      runs: ReadonlyArray<ShellForkRunRow>,
    ) {
      const bySource = Map.groupBy(runs, (run) => run.thread_id);
      for (const source of bySource.values()) {
        source.sort((a, b) => a.ordinal - b.ordinal);
      }
      const counts = new Map<string, { readonly sourceId: string; readonly count: number }>();
      for (const fork of forks) {
        // A fork still has a marker if its source exists but the chosen run is empty or missing.
        let count = 1;
        if (fork.source_ordinal !== null) {
          count += fork.runless_item_count;
          const createdAt = DateTime.makeUnsafe(fork.created_at);
          const membership =
            fork.fork_run_ids_json === null
              ? null
              : new Set<string>(yield* decodeForkRunIds(fork.fork_run_ids_json));
          for (const run of bySource.get(fork.source_thread_id) ?? []) {
            if (run.ordinal > fork.source_ordinal) break;
            const inherited =
              membership?.has(run.run_id) ??
              (run.rolled_back_at === null ||
                !isRolledBackBeforeFork(DateTime.makeUnsafe(run.rolled_back_at), createdAt));
            if (inherited) count += run.item_count;
          }
        }
        counts.set(fork.thread_id, { sourceId: fork.source_thread_id, count });
      }
      return counts;
    });

    const pendingBackgroundDataByThreadId = Effect.fn(
      "ProjectionStore.pendingBackgroundDataByThreadId",
    )(function* (input: {
      readonly providerThreadRows: ReadonlyArray<PayloadRow & { readonly thread_id: string }>;
      readonly pendingTurnItemRows: ReadonlyArray<ShellPendingTurnItemRow>;
    }) {
      const providerThreadsByThreadId = new Map<
        ThreadId,
        Array<OrchestrationV2ThreadProjection["providerThreads"][number]>
      >();
      for (const row of input.providerThreadRows) {
        const providerThread = yield* decodeProviderThreadPayload(row.payload_json);
        const threadId =
          row.thread_id.length > 0 ? ThreadId.make(row.thread_id) : providerThread.appThreadId;
        if (threadId === null) {
          continue;
        }
        const existing = providerThreadsByThreadId.get(threadId) ?? [];
        existing.push(providerThread);
        providerThreadsByThreadId.set(threadId, existing);
      }

      const pendingTurnItemsByThreadId = new Map<ThreadId, Array<ShellPendingTurnItem>>();
      for (const row of input.pendingTurnItemRows) {
        const turnItem: ShellPendingTurnItem = {
          ...(yield* decodeTurnItemPayload(row.payload_json)),
          ...(row.owning_provider_instance_id === null
            ? {}
            : {
                owningProviderInstanceId: ProviderInstanceId.make(row.owning_provider_instance_id),
              }),
          ...(row.owed_delivery === 1 ? { owedDelivery: true } : {}),
          ...(row.live_workflow_agents === null
            ? {}
            : { liveWorkflowAgents: Math.max(1, row.live_workflow_agents) }),
        };
        const threadId = ThreadId.make(row.thread_id);
        const existing = pendingTurnItemsByThreadId.get(threadId) ?? [];
        existing.push(turnItem);
        pendingTurnItemsByThreadId.set(threadId, existing);
      }

      return { providerThreadsByThreadId, pendingTurnItemsByThreadId };
    });

    const unusedSweepPaths = sql.literal(unusedThreadPaths(SweepThread.fields));
    // Matches the client's hasUnseenPermissionDenial.
    const unseenPermissionDenial = (alias: string) => sql`(
      ${permissionDeniedShellRun(alias)}
      AND COALESCE(
        julianday(json_extract(t.payload_json, '$.lastVisitedAt'))
          < julianday(${sql.literal(alias)}.completed_at),
        1
      )
    )`;
    const getSettlementCandidates: ProjectionStoreV2Shape["getSettlementCandidates"] = (threadId) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const rows = yield* sql<SettlementThreadRow>`
            SELECT t.thread_id, json_remove(t.payload_json, ${unusedSweepPaths}) AS payload_json,
              t.updated_at,
              r.run_id AS latest_run_id,
              r.status AS latest_run_status,
              r.requested_at AS latest_run_requested_at,
              json_extract(r.payload_json, '$.startedAt') AS latest_run_started_at,
              r.completed_at AS latest_run_completed_at,
              ${quietShellRunTools("r")} AS latest_run_quiet_tools_json,
              (
                ${unseenPermissionDenial("r")}
                -- The sidebar shows the run before a held or never-started one. Only those look it up.
                OR (
                  r.status IN ('queued', 'cancelled')
                  AND EXISTS (
                    SELECT 1 FROM ${readableRuns} presented
                    WHERE presented.run_id = ${presentedShellRunId(sql.literal("t.thread_id"))}
                      AND ${unseenPermissionDenial("presented")}
                  )
                )
              ) AS unseen_permission_denial,
              (
                SELECT message.updated_at
                FROM orchestration_v2_projection_messages message
                WHERE message.thread_id = t.thread_id AND message.role = 'user'
                  AND NOT ${isIdleCompactionMessage("message")}
                ORDER BY message.updated_at DESC, message.message_id DESC
                LIMIT 1
              ) AS latest_user_message_at,
              (
                SELECT message.updated_at
                FROM orchestration_v2_projection_messages message
                WHERE message.thread_id = t.thread_id AND message.role = 'user'
                  AND NOT ${isIdleCompactionMessage("message")}
                  AND ${sql.literal(resumingMessageCondition("message.payload_json"))}
                ORDER BY message.updated_at DESC, message.message_id DESC
                LIMIT 1
              ) AS latest_resuming_message_at
            FROM orchestration_v2_projection_threads t
            LEFT JOIN ${readableRuns} r ON r.run_id = (
              SELECT latest.run_id FROM orchestration_v2_projection_runs latest
              WHERE latest.thread_id = t.thread_id
                AND NOT ${isSilentShellRun("latest")}
              ORDER BY latest.ordinal DESC, latest.run_id DESC
              LIMIT 1
            )
            WHERE t.deleted_at IS NULL${threadId === undefined ? sql`` : sql` AND t.thread_id = ${threadId}`}
              AND t.archived_at IS NULL
              AND (
                ${indexedField("$.settledOverride")} IS NULL
                OR (
                  ${indexedField("$.settledOverride")} = 'active'
                  AND ${indexedField("$.snoozedUntil")} IS NOT NULL
                )
              )
              AND ${indexedField("$.pinnedAt")} IS NULL
              AND json_extract(t.payload_json, '$.autoSettleDisabledAt') IS NULL
              AND (
                ${indexedField("$.lineage.relationshipToParent")} IS NOT 'subagent'
                OR json_type(t.payload_json, '$.takenOver') = 'object'
                OR NOT EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_threads parent
                  WHERE parent.thread_id = ${indexedField("$.lineage.parentThreadId")}
                    AND parent.deleted_at IS NULL
                    AND parent.archived_at IS NULL
                    AND json_extract(parent.payload_json, '$.settledOverride') IS NOT 'settled'
                )
                -- A pinned or long-lived parent may never settle, so a child also settles once
                -- its own run has ended and its parent holds every result it produced. A
                -- provider-native child has no run of its own; its task record carries its state.
                OR (
                  (
                    r.status IN ('completed', 'interrupted', 'failed', 'cancelled', 'rolled_back')
                    OR (
                      r.run_id IS NULL
                      AND EXISTS (
                        SELECT 1 FROM orchestration_v2_projection_subagents task
                        WHERE task.child_thread_id = t.thread_id
                      )
                    )
                  )
                  AND NOT EXISTS (
                    SELECT 1 FROM orchestration_v2_projection_subagents task
                    WHERE task.child_thread_id = t.thread_id
                      AND (
                        (
                          task.status NOT IN ('completed', 'failed', 'cancelled', 'interrupted')
                          -- A native task that went idle with a completion time has reported back.
                          AND NOT (
                            task.origin = 'provider_native' AND task.status = 'idle'
                            AND task.completed_at IS NOT NULL
                          )
                        )
                        OR task.completion_delivery_state IN ('pending', 'claimed')
                      )
                  )
                )
              )
              AND NOT EXISTS (
                SELECT 1 FROM orchestration_v2_projection_runs active
                WHERE active.thread_id = t.thread_id
                  AND active.status IN ('preparing', 'starting', 'running', 'waiting')
              )
              AND NOT EXISTS (
                SELECT 1 FROM orchestration_v2_projection_runtime_requests request
                WHERE request.thread_id = t.thread_id AND request.status = 'pending'
              )
              AND NOT EXISTS (
                SELECT 1 FROM orchestration_v2_projection_turn_items link
                  INDEXED BY orchestration_v2_projection_turn_items_waiting_link_idx
                WHERE link.thread_id = t.thread_id
                  AND link.type = 'link_request' AND link.status = 'waiting'
                  -- linkCardStillAsks: once the user writes or a later run completes after the
                  -- card, it stops asking.
                  AND NOT EXISTS (
                    SELECT 1 FROM orchestration_v2_projection_runs later
                    WHERE later.thread_id = t.thread_id AND later.status = 'completed'
                      AND later.requested_at > COALESCE(
                        json_extract(link.payload_json, '$.startedAt'), link.updated_at
                      )
                      AND NOT ${isSilentShellRun("later")}
                  )
                  AND NOT EXISTS (
                    SELECT 1 FROM orchestration_v2_projection_messages message
                    WHERE message.thread_id = t.thread_id AND message.role = 'user'
                      AND json_extract(message.payload_json, '$.createdBy') = 'user'
                      AND json_extract(message.payload_json, '$.scheduledTaskId') IS NULL
                      AND NOT ${isIdleCompactionMessage("message")}
                      AND message.updated_at > COALESCE(
                        json_extract(link.payload_json, '$.startedAt'), link.updated_at
                      )
                  )
              )
            ORDER BY t.updated_at ASC, t.thread_id ASC
          `;
            if (rows.length === 0) return [];
            const threadIds = rows.map((row) => ThreadId.make(row.thread_id));
            const { providerThreadsByThreadId, pendingTurnItemsByThreadId } =
              yield* pendingBackgroundDataByThreadId({
                providerThreadRows: yield* selectShellProviderThreadRows(threadIds),
                pendingTurnItemRows: yield* selectShellPendingTurnItemRows(threadIds),
              });
            return yield* Effect.forEach(rows, (row) =>
              Effect.gen(function* () {
                const thread = overlayThreadUpdatedAt(
                  yield* decodeSweepThread(row.payload_json),
                  row.updated_at,
                );
                const status = shellStatusFromStoredRunStatus(row.latest_run_status);
                const latestRunId =
                  row.latest_run_id === null ? null : RunId.make(row.latest_run_id);
                return {
                  ...thread,
                  pinnedAt: thread.pinnedAt ?? null,

                  autoSettleDisabledAt: thread.autoSettleDisabledAt ?? null,
                  snoozedUntil: thread.snoozedUntil ?? null,
                  snoozedAt: thread.snoozedAt ?? null,
                  status,
                  latestRunId,
                  latestRunRequestedAt:
                    row.latest_run_requested_at === null
                      ? null
                      : DateTime.makeUnsafe(row.latest_run_requested_at),
                  latestRunStartedAt:
                    row.latest_run_started_at === null
                      ? null
                      : DateTime.makeUnsafe(row.latest_run_started_at),
                  latestRunCompletedAt:
                    row.latest_run_completed_at === null
                      ? null
                      : DateTime.makeUnsafe(row.latest_run_completed_at),
                  latestRunQuiet: yield* quietRunFromToolsJson(row.latest_run_quiet_tools_json),
                  hasUnseenPermissionDenial: row.unseen_permission_denial === 1,
                  latestUserMessageAt:
                    row.latest_user_message_at === null
                      ? null
                      : DateTime.makeUnsafe(row.latest_user_message_at),
                  latestResumingMessageAt:
                    row.latest_resuming_message_at === null
                      ? null
                      : DateTime.makeUnsafe(row.latest_resuming_message_at),
                  activityRunStatus: null,
                  activityRunStartedAt: null,
                  pendingRuntimeRequest: null,
                  pendingGuestMessageCount: pendingGuestMessageCount(thread.guestShare),
                  pendingBackgroundTasks: derivePendingBackgroundWork({
                    latestRun:
                      latestRunId === null || status === "idle"
                        ? null
                        : { id: latestRunId, ordinal: 0, status },
                    providerThreads: providerThreadsByThreadId.get(thread.id) ?? [],
                    turnItems: pendingTurnItemsByThreadId.get(thread.id) ?? [],
                    activeProviderThreadId: thread.activeProviderThreadId,
                    hasActiveRun: false,
                    pullRequests: thread.pullRequests,
                  }),
                } satisfies ProjectionSettlementCandidate;
              }),
            );
          }),
        )
        .pipe(Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })));

    const getOpenRemoteDelegatedTasks: ProjectionStoreV2Shape["getOpenRemoteDelegatedTasks"] = sql<{
      readonly thread_id: string;
      readonly subagent_id: string;
    }>`
      SELECT thread_id, subagent_id FROM orchestration_v2_projection_subagents
        INDEXED BY orchestration_v2_projection_subagents_remote_idx
      WHERE ${sql.literal(REMOTE_DELEGATED_TASK_CONDITION)}
        AND ${sql.literal(OPEN_REMOTE_DELEGATED_TASK)} = 1
    `.pipe(
      Effect.map((rows) =>
        rows.map((row) => ({
          parentThreadId: ThreadId.make(row.thread_id),
          taskId: NodeId.make(row.subagent_id),
        })),
      ),
      Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
    );

    const findRecordedRemoteChildren: ProjectionStoreV2Shape["findRecordedRemoteChildren"] =
      Effect.fn("ProjectionStore.findRecordedRemoteChildren")(
        function* (parentThreadId, childThreadIds) {
          const [parent] = yield* sql<ThreadPayloadRow>`
            SELECT payload_json, updated_at FROM orchestration_v2_projection_threads
            WHERE thread_id = ${parentThreadId} AND deleted_at IS NULL
          `;
          if (parent === undefined) return null;
          const thread = yield* Effect.option(decodeThreadRow(parent));
          if (Option.isNone(thread) || thread.value.deletedAt !== null) return null;
          // Only where each remote task runs leaves SQLite: a parent's whole task list can
          // exhaust memory. A damaged row of any kind comes back as null.
          const rows = yield* sql<{ readonly remote_child: string | null }>`
            SELECT CASE WHEN json_valid(payload_json) THEN
              CASE WHEN json_type(payload_json, '$.remoteChild') = 'object'
                THEN json_extract(payload_json, '$.remoteChild') END
            END AS remote_child
            FROM orchestration_v2_projection_subagents
            WHERE thread_id = ${parentThreadId}
              AND CASE
                WHEN NOT json_valid(payload_json) THEN 1
                WHEN json_type(payload_json) <> 'object' THEN 1
                ELSE child_thread_id IS NULL AND origin <> 'provider_native'
              END
          `;
          const wanted = new Set(childThreadIds);
          const recorded = new Set<ThreadId>();
          for (const row of rows) {
            const child = decodeRemoteTaskChild(row.remote_child);
            if (Option.isNone(child)) return null;
            if (wanted.has(child.value.threadId)) recorded.add(child.value.threadId);
          }
          return recorded;
        },
        // One snapshot, so a parent deleted meanwhile is not read as one without tasks.
        sql.withTransaction,
        (effect, threadId) =>
          effect.pipe(
            Effect.mapError((cause) => new ProjectionStoreReadError({ threadId, cause })),
          ),
      );

    const hasRecoveredDelegationClaims: ProjectionStoreV2Shape["hasRecoveredDelegationClaims"] =
      Effect.fn("ProjectionStore.hasRecoveredDelegationClaims")(
        function* (environmentId) {
          const rows = yield* sql`
            SELECT 1 FROM orchestration_v2_projection_metadata
            WHERE projection_name = ${delegationRecoveryMark(environmentId)}
          `;
          return rows.length > 0;
        },
        Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
      );

    const markDelegationClaimsRecovered: ProjectionStoreV2Shape["markDelegationClaimsRecovered"] =
      Effect.fn("ProjectionStore.markDelegationClaimsRecovered")(
        function* (environmentId) {
          const now = yield* DateTime.now;
          yield* sql`
            INSERT OR IGNORE INTO orchestration_v2_projection_metadata (
              projection_name, schema_version, last_sequence, updated_at
            ) VALUES (
              ${delegationRecoveryMark(environmentId)},
              ${ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION}, 0, ${DateTime.formatIso(now)}
            )
          `;
        },
        Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
      );

    // The minute sweeps reread mostly unchanged rows; reuse a thread's decode while its payload digest matches.
    const textEncoder = new TextEncoder();
    const decodedPullRequestThreads = new Map<
      string,
      { readonly digest: string; readonly thread: ProjectionThreadPullRequests }
    >();
    const pullRequestSweepIds = {
      active: new Set<string>(),
      includeArchived: new Set<string>(),
    };
    const getThreadsWithPullRequests: ProjectionStoreV2Shape["getThreadsWithPullRequests"] =
      Effect.fn("ProjectionStore.getThreadsWithPullRequests")(
        function* (threadId, options) {
          const watchCandidatesOnly =
            options?.watchCandidatesOnly === true &&
            threadId === undefined &&
            options?.includeArchived !== true;
          // Keep the pull request filter identical to migration 123's WHERE so sweeps walk that index.
          const rows = watchCandidatesOnly
            ? yield* sql<PayloadRow & { readonly thread_id: string }>`
                SELECT thread_id, json_remove(payload_json, ${unusedSweepPaths}) AS payload_json
                FROM orchestration_v2_projection_threads
                  INDEXED BY orchestration_v2_projection_threads_pull_request_watch_idx
                WHERE ${sql.literal(PULL_REQUEST_WATCH_CANDIDATE_CONDITION)}
                  AND (CASE WHEN json_valid(payload_json) THEN json_type(payload_json, '$.pullRequests[0]') END) IS NOT NULL
                ORDER BY updated_at ASC, thread_id ASC
              `
            : yield* sql<PayloadRow & { readonly thread_id: string }>`
                SELECT thread_id, json_remove(payload_json, ${unusedSweepPaths}) AS payload_json
                FROM orchestration_v2_projection_threads
                WHERE deleted_at IS NULL${threadId === undefined ? sql`` : sql` AND thread_id = ${threadId}`}
                  ${options?.includeArchived === true ? sql`` : sql`AND archived_at IS NULL`}
                  AND (CASE WHEN json_valid(payload_json) THEN json_type(payload_json, '$.pullRequests[0]') END) IS NOT NULL
                ORDER BY updated_at ASC, thread_id ASC
              `;
          let cacheHits = 0;
          const threads = yield* Effect.forEach(rows, (row) =>
            Effect.gen(function* () {
              const digest = yield* digests.digestHex(
                Digest.sha256,
                textEncoder.encode(row.payload_json),
              );
              const cached = decodedPullRequestThreads.get(row.thread_id);
              if (cached?.digest === digest) {
                cacheHits++;
                return cached.thread;
              }
              return yield* decodeSweepThread(row.payload_json).pipe(
                Effect.map((thread): ProjectionThreadPullRequests => ({
                  id: thread.id,
                  projectId: thread.projectId,
                  lineage: thread.lineage,
                  settledOverride: thread.settledOverride,
                  settledAt: thread.settledAt,
                  ...(thread.handoff === undefined ? {} : { handoff: thread.handoff }),
                  pullRequests: thread.pullRequests ?? [],
                })),
                Effect.tap((thread) =>
                  Effect.sync(() =>
                    decodedPullRequestThreads.set(row.thread_id, { digest, thread }),
                  ),
                ),
              );
            }),
          );
          yield* Effect.annotateCurrentSpan({
            "orchestration_v2.projection_row_count": rows.length,
            "orchestration_v2.decode_cache_hit_count": cacheHits,
            "orchestration_v2.decode_cache_miss_count": rows.length - cacheHits,
          });
          if (threadId === undefined && !watchCandidatesOnly) {
            pullRequestSweepIds[options?.includeArchived === true ? "includeArchived" : "active"] =
              new Set(rows.map((row) => row.thread_id));
            for (const id of decodedPullRequestThreads.keys()) {
              if (
                !pullRequestSweepIds.active.has(id) &&
                !pullRequestSweepIds.includeArchived.has(id)
              ) {
                decodedPullRequestThreads.delete(id);
              }
            }
          }
          return threads;
        },
        Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
      );

    const getThreadWorktreePaths: ProjectionStoreV2Shape["getThreadWorktreePaths"] = (options) =>
      sql<{ readonly thread_id: string; readonly worktree_path: string }>`
        SELECT thread_id,
          CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.worktreePath') END AS worktree_path
        FROM orchestration_v2_projection_threads
        WHERE deleted_at IS NULL
          ${options?.includeArchived === true ? sql`` : sql`AND archived_at IS NULL`}
          AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.worktreePath') END IS NOT NULL
      `.pipe(
        Effect.map((rows) =>
          rows.map((row) => ({
            threadId: ThreadId.make(row.thread_id),
            worktreePath: row.worktree_path,
          })),
        ),
        Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
      );

    const shellThreadStateFromRow =
      /* Runs once per shell row; the enclosing snapshot or thread read owns the span. */
      Effect.fnUntraced(function* (input: {
        readonly row: ShellThreadRow;
        readonly itemCount: number;
        readonly providerThreadsByThreadId: ReadonlyMap<
          ThreadId,
          ReadonlyArray<OrchestrationV2ThreadProjection["providerThreads"][number]>
        >;
        readonly pendingTurnItemsByThreadId: ReadonlyMap<
          ThreadId,
          ReadonlyArray<ShellPendingTurnItem>
        >;
      }) {
        const { row, itemCount, providerThreadsByThreadId, pendingTurnItemsByThreadId } = input;
        const thread = yield* decodeThreadRow(row);
        const latestUserAuthoredMessageAt =
          row.latest_user_authored_message_at === null
            ? null
            : DateTime.makeUnsafe(row.latest_user_authored_message_at);
        const waitingCards = [
          row.pending_secret_request_payload_json === null
            ? null
            : yield* decodeTurnItemPayload(row.pending_secret_request_payload_json),
          row.pending_link_request_payload_json === null
            ? null
            : yield* decodeTurnItemPayload(row.pending_link_request_payload_json),
        ]
          .filter((item) => item !== null)
          .filter(
            (item) =>
              item.type !== "link_request" || linkCardStillAsks(item, latestUserAuthoredMessageAt),
          );
        let pendingRuntimeRequest =
          row.pending_request_payload_json !== null
            ? pendingRuntimeRequestSummary(
                yield* decodeRuntimeRequestPayload(row.pending_request_payload_json),
              )
            : null;
        if (
          (pendingRuntimeRequest === null || pendingRuntimeRequest.kind === "user_input") &&
          waitingCards.length > 0
        ) {
          const waitingCard = secretRequestAsPendingInput(
            waitingCards.toSorted(
              (left, right) =>
                DateTime.toEpochMillis(right.updatedAt) - DateTime.toEpochMillis(left.updatedAt),
            )[0] ?? null,
          );
          if (
            waitingCard !== null &&
            (pendingRuntimeRequest === null ||
              DateTime.toEpochMillis(waitingCard.createdAt) >=
                DateTime.toEpochMillis(pendingRuntimeRequest.createdAt))
          ) {
            pendingRuntimeRequest = waitingCard;
          }
        }
        let terminalFailureItem =
          row.terminal_failure_payload_json === null
            ? null
            : yield* decodeTurnItemPayload(row.terminal_failure_payload_json).pipe(
                Effect.orElseSucceed(() => null),
              );
        let latestRunId = row.latest_run_id === null ? null : RunId.make(row.latest_run_id);
        let latestRunStatus = shellStatusFromStoredRunStatus(row.latest_run_status);
        let latestRunRequestedAt =
          row.latest_run_requested_at === null
            ? null
            : DateTime.makeUnsafe(row.latest_run_requested_at);
        let latestRunStartedAt =
          row.latest_run_started_at === null
            ? null
            : DateTime.makeUnsafe(row.latest_run_started_at);
        let latestRunCompletedAt =
          row.latest_run_completed_at === null
            ? null
            : DateTime.makeUnsafe(row.latest_run_completed_at);
        let latestRunStopRequested = row.latest_run_stop_requested === 1;
        let latestRunBackgroundWake = row.latest_run_background_wake === 1;
        let latestRunQuiet = yield* quietRunFromToolsJson(row.latest_run_quiet_tools_json);
        let latestRunPermissionDenied = row.latest_run_permission_denied === 1;
        if (row.blocking_run_id !== null && row.blocking_failure_payload_json !== null) {
          const blockingFailure = yield* decodeTurnItemPayload(
            row.blocking_failure_payload_json,
          ).pipe(Effect.orElseSucceed(() => null));
          const blocksQueue =
            threadErrorSummary(
              blockingFailure?.type === "error" ? blockingFailure.failure : null,
              row.last_error,
            ).lastErrorClass === "usage_limit";
          if (blocksQueue && blockingFailure !== null) {
            terminalFailureItem = blockingFailure;
            latestRunId = RunId.make(row.blocking_run_id);
            latestRunStopRequested = row.blocking_run_stop_requested === 1;
            latestRunBackgroundWake = row.blocking_run_background_wake === 1;
            latestRunQuiet = false;
            latestRunPermissionDenied = false;
            latestRunStatus = "failed";
            latestRunRequestedAt =
              row.blocking_run_requested_at === null
                ? null
                : DateTime.makeUnsafe(row.blocking_run_requested_at);
            latestRunStartedAt =
              row.blocking_run_started_at === null
                ? null
                : DateTime.makeUnsafe(row.blocking_run_started_at);
            latestRunCompletedAt =
              row.blocking_run_completed_at === null
                ? null
                : DateTime.makeUnsafe(row.blocking_run_completed_at);
          }
        }
        const providerThreads = providerThreadsByThreadId.get(thread.id) ?? [];
        const pendingTurnItems = pendingTurnItemsByThreadId.get(thread.id) ?? [];
        const latestRunForBackground =
          latestRunId === null || latestRunStatus === "idle"
            ? null
            : {
                id: latestRunId,
                ordinal: 0,
                status: latestRunStatus,
              };
        const unfinishedTurnItems = pendingTurnItems.filter((item) => item.owedDelivery !== true);
        // A queued result cannot wake a usage-limited thread, even without a reset time.
        const limitHoldsDeliveries =
          row.active_run_id === null &&
          latestRunStatus === "failed" &&
          terminalFailureItem?.type === "error" &&
          terminalFailureItem.failure.class === "usage_limit";
        const pendingBackgroundTasks = [
          ...derivePendingBackgroundWork({
            latestRun: latestRunForBackground,
            providerThreads,
            turnItems: limitHoldsDeliveries ? unfinishedTurnItems : pendingTurnItems,
            activeProviderThreadId: thread.activeProviderThreadId,
            hasActiveRun: row.active_run_id !== null,
            pullRequests: thread.pullRequests,
          }),
        ];
        const runningSubagentCount = deriveRunningSubagentCount({
          latestRun: latestRunForBackground,
          providerThreads,
          turnItems: unfinishedTurnItems,
          activeProviderThreadId: thread.activeProviderThreadId,
          workflowAgents: new Map(
            unfinishedTurnItems.flatMap((item) =>
              item.type === "subagent" && item.liveWorkflowAgents !== undefined
                ? [[item.subagentId, { live: item.liveWorkflowAgents }] as const]
                : [],
            ),
          ),
        });
        return {
          thread,
          latestRunId,
          latestRunStatus,
          latestRunRequestedAt,
          latestRunStartedAt,
          latestRunCompletedAt,
          latestRunStopRequested,
          latestRunBackgroundWake,
          latestRunQuiet,
          latestRunPermissionDenied,
          activeRunId: row.active_run_id === null ? null : RunId.make(row.active_run_id),
          blockedOnThreadWait: deriveBlockedOnThreadWait({
            activeRun:
              row.active_run_id === null || row.active_run_status !== "running"
                ? null
                : { id: RunId.make(row.active_run_id), status: "running" },
            turnItems: pendingTurnItemsByThreadId.get(thread.id) ?? [],
          }),
          handoffBlocked: row.handoff_blocked === 1,
          ...shellActivity(row),
          ...threadErrorSummary(
            terminalFailureItem?.type === "error" ? terminalFailureItem.failure : null,
            row.last_error,
          ),
          pendingRuntimeRequest,
          latestUserMessageAt:
            row.latest_user_message_at === null
              ? null
              : DateTime.makeUnsafe(row.latest_user_message_at),
          latestUserAuthoredMessageAt,
          hasActionableProposedPlan: row.has_actionable_proposed_plan === 1,
          pendingBackgroundTasks,
          runningSubagentCount,
          providerInstanceHistory: providerInstanceHistoryForShell({
            threadId: thread.id,
            providerThreads: providerThreadsByThreadId.get(thread.id) ?? [],
          }),
          goal: activeProviderGoalForShell(
            providerThreadsByThreadId.get(thread.id) ?? [],
            thread.activeProviderThreadId,
          ),
          itemCount,
          updatedAt: thread.updatedAt,
        } satisfies ShellThreadState;
      });

    const shellActivity = (row: ShellThreadRow) => {
      const runStatus =
        row.activity_run_status === "preparing" ||
        row.activity_run_status === "starting" ||
        row.activity_run_status === "running" ||
        row.activity_run_status === "waiting"
          ? row.activity_run_status
          : null;
      const runlessStatus =
        runStatus === null ? runlessWorkActivityStatus(row.runless_work_status) : null;
      const startedAt =
        runlessStatus === null ? row.activity_run_started_at : row.runless_work_started_at;
      return {
        activityRunStatus: runStatus ?? runlessStatus,
        activityRunStartedAt: startedAt === null ? null : DateTime.makeUnsafe(startedAt),
      };
    };

    const shellSnapshotReadError = (cause: unknown) =>
      new ProjectionStoreReadError({ threadId: ThreadId.make("thread:shell"), cause });

    const getLiveSessionCwds: ProjectionStoreV2Shape["getLiveSessionCwds"] = () =>
      sql<{ readonly thread_id: ThreadId; readonly cwd: string }>`
        SELECT binding.thread_id, json_extract(session.payload_json, '$.cwd') AS cwd
        FROM orchestration_v2_projection_provider_sessions AS session
        JOIN orchestration_v2_projection_provider_session_bindings AS binding
          ON binding.provider_session_id = session.provider_session_id
        WHERE session.rowid IN (
          SELECT rowid FROM orchestration_v2_projection_provider_sessions
            INDEXED BY orchestration_v2_projection_provider_sessions_instance_status_idx
          WHERE status <> 'stopped'
        ) AND json_extract(session.payload_json,
          '$.capabilities.sessions.supportsMultipleProviderThreadsPerSession') = 0
      `.pipe(
        Effect.map((rows) => Map.groupBy(rows, (row) => row.thread_id)),
        Effect.mapError(shellSnapshotReadError),
      );

    const shellOverlay = Effect.fnUntraced(function* (
      threadRows: ReadonlyArray<{ thread_id: string; last_sequence: number }>,
    ) {
      const pending = yield* ProgressBuffer.view;
      const heads = new Map(threadRows.map((row) => [row.thread_id, row.last_sequence]));
      const overlay =
        pending
          ?.filter(({ event, sequence }) => sequence > (heads.get(event.threadId) ?? Infinity))
          .sort((a, b) => a.sequence - b.sequence) ?? [];
      return overlay;
    });

    const applyShellOverlay = (
      background: Effect.Success<ReturnType<typeof pendingBackgroundDataByThreadId>>,
      overlay: ReadonlyArray<OrchestrationV2StoredEvent>,
      count?: (id: ThreadId, item: OrchestrationV2TurnItem) => void,
    ) => {
      const updated = new Map<string, string>();
      for (const { event } of overlay) {
        const id = event.threadId;
        updated.set(id, DateTime.formatIso(event.occurredAt));
        if (event.type !== "turn-item.updated") continue;
        const item = event.payload;
        count?.(id, item);
        const active = (background.pendingTurnItemsByThreadId.get(id) ?? []).filter(
          (row) => row.id !== item.id,
        );
        if (isOrchestrationV2WorkActive(item.status)) active.push(item);
        background.pendingTurnItemsByThreadId.set(id, active);
      }
      return updated;
    };

    const selectRunIds = (ids: ReadonlyArray<string>) =>
      sql`SELECT DISTINCT value AS run_id FROM json_each(${encodeIdList(ids)})`;
    const selectStoredTurnItems = (ids: ReadonlyArray<string>) =>
      sql<{ readonly turn_item_id: string }>`
        SELECT turn_item_id FROM orchestration_v2_projection_turn_items
        WHERE turn_item_id IN (SELECT value FROM json_each(${encodeIdList(ids)}))`;

    const readShellRows = Effect.fn("ProjectionStore.readShellRows")(function* (
      threadRows: ReadonlyArray<ShellThreadRow>,
    ) {
      if (threadRows.length === 0) return null;
      const threadIds: Array<ThreadId> = [];
      const forkIds: Array<ThreadId> = [];
      const activeRunIds: Array<string> = [];
      for (const row of threadRows) {
        const id = ThreadId.make(row.thread_id);
        threadIds.push(id);
        if (row.inherits_history === 1) forkIds.push(id);
        if (row.active_run_id !== null && row.active_run_status === "running") {
          activeRunIds.push(row.active_run_id);
        }
      }
      const overlay = yield* shellOverlay(threadRows);
      const ids = overlay.flatMap(({ event }) =>
        event.type === "turn-item.updated" ? [event.payload.id] : [],
      );
      const [
        shellItemCountRows,
        providerThreadRows,
        pendingTurnItemRows,
        stored,
        forkRows,
        runRows,
      ] = yield* sql.batch([
        selectShellItemCounts(threadIds),
        selectShellProviderThreadRows(threadIds),
        selectShellPendingTurnItemRows(threadIds, selectRunIds(activeRunIds)),
        selectStoredTurnItems(ids),
        selectShellForkRows(forkIds),
        selectShellForkRuns(forkIds),
      ]);
      return {
        threadRows,
        overlay,
        existing: new Set(stored.map((row) => row.turn_item_id)),
        forkRows,
        runRows,
        shellItemCountRows,
        providerThreadRows,
        pendingTurnItemRows,
      };
    });

    const decodeShells = Effect.fn("ProjectionStore.decodeShells")(function* (
      rows: Effect.Success<ReturnType<typeof readShellRows>>,
    ) {
      if (rows === null) return [];
      const forkCounts = yield* shellForkCounts(rows.forkRows, rows.runRows);
      const itemCounts = new Map(
        rows.shellItemCountRows.map((row) => [row.thread_id, row.item_count]),
      );
      const background = yield* pendingBackgroundDataByThreadId(rows);
      const updated = applyShellOverlay(background, rows.overlay, (id, item) => {
        if (!rows.existing.has(item.id)) itemCounts.set(id, (itemCounts.get(id) ?? 0) + 1);
      });
      const shells: Array<OrchestrationV2ThreadShell> = [];
      for (const row of rows.threadRows) {
        const state = yield* shellThreadStateFromRow({
          row: updated.has(row.thread_id)
            ? { ...row, updated_at: updated.get(row.thread_id)! }
            : row,
          itemCount: itemCounts.get(row.thread_id) ?? 0,
          ...background,
        });
        let visibleItemCount = state.itemCount;
        if (row.inherits_history === 1) {
          const seen = new Set<string>();
          let id = row.thread_id;
          while (!seen.has(id)) {
            const fork = forkCounts.get(id);
            if (fork === undefined) break;
            seen.add(id);
            visibleItemCount += fork.count;
            id = fork.sourceId;
          }
        }
        shells.push(shellFromState({ state, visibleItemCount }));
      }
      return shells;
    });

    const selectLatestThreadSequence = sql<{ readonly sequence: number | null }>`
      SELECT MAX(sequence) AS sequence FROM orchestration_events
        INDEXED BY idx_orchestration_events_application_sequence
      WHERE application_event_version = 2 AND aggregate_kind = 'thread'
    `;
    /** Pairs rows with the thread event sequence of their own snapshot. */
    const readWithThreadSequence = <A extends object>(query: Statement.Statement<A>) =>
      Effect.flatMap(ProgressBuffer.publishedHead, (head) =>
        head !== undefined
          ? Effect.map(query, (rows) => ({ rows, snapshotSequence: head }))
          : Effect.map(
              NodeSqliteClient.atomicReadBatch(sql, [query, selectLatestThreadSequence]),
              ([rows, [latest]]) => ({ rows, snapshotSequence: latest?.sequence ?? 0 }),
            ),
      );
    const readShellSnapshotRows = Effect.fn("ProjectionStore.readShellSnapshotRows")(function* (
      options: ShellSnapshotOptions | undefined,
    ) {
      const worktreePath = options?.worktreePath;
      const worktreeKey =
        worktreePath === undefined ? undefined : normalizeProjectPathForComparison(worktreePath);
      const { rows: threadRows, snapshotSequence } = yield* readWithThreadSequence(
        selectShellThreadRows(undefined, options),
      );
      const targetThreadRows = threadRows.filter(
        (row) =>
          worktreePath === undefined ||
          (row.worktree_path !== null &&
            normalizeProjectPathForComparison(row.worktree_path) === worktreeKey),
      );
      const rows = yield* readShellRows(targetThreadRows);
      return { rows, snapshotSequence };
    });

    const decodeShellSnapshot = Effect.fn("ProjectionStore.decodeShellSnapshot")(function* ({
      rows,
      snapshotSequence,
    }: Effect.Success<ReturnType<typeof readShellSnapshotRows>>) {
      const shells = yield* decodeShells(rows);
      return {
        schemaVersion: ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION,
        snapshotSequence,
        threads: shells.filter((thread) => thread.archivedAt === null),
        archivedThreads: shells.filter((thread) => thread.archivedAt !== null),
      };
    }, Effect.mapError(shellSnapshotReadError));

    const readShellSnapshot: ProjectionStoreV2Shape["readShellSnapshot"] = (options) =>
      readShellSnapshotRows(options).pipe(
        Effect.mapError(shellSnapshotReadError),
        Effect.map(decodeShellSnapshot),
      );

    const getPullRequestSnapshot: ProjectionStoreV2Shape["getPullRequestSnapshot"] = Effect.fn(
      "ProjectionStore.getPullRequestSnapshot",
    )(function* ({ threadId, settled, excludeSubagents = false }) {
      const visible = sql`t.deleted_at IS NULL AND ${
        threadId === undefined ? sql`t.archived_at IS NULL` : sql`t.thread_id = ${threadId}`
      }${
        threadId === undefined && excludeSubagents
          ? sql` AND ${indexedField("$.lineage.relationshipToParent")} IS NOT 'subagent'`
          : sql``
      }`;
      const unsettled = sql`(${indexedField("$.settledAt")} IS NULL
        AND ${indexedField("$.settledOverride")} IS NOT 'settled')`;
      // The cutoff takes the lowest thread ids first on ties, as in the stable newest-first sort.
      const backfill =
        settled === undefined || settled === "none"
          ? sql``
          : "recent" in settled
            ? sql` OR t.thread_id IN (
            SELECT t.thread_id FROM orchestration_v2_projection_threads t
            WHERE ${visible} AND NOT ${unsettled}
              AND json_extract(t.payload_json, '$.branch') IS NOT NULL
              AND json_extract(t.payload_json, '$.branchPullRequest') IS NULL
            ORDER BY t.updated_at DESC, t.thread_id ASC LIMIT ${settled.recent}
          )`
            : sql` OR t.thread_id IN (SELECT value FROM json_each(${encodeIdList(settled.threadIds)}))`;
      const { rows, snapshotSequence } = yield* readWithThreadSequence(sql<ThreadPayloadRow>`
        SELECT t.payload_json, t.updated_at FROM orchestration_v2_projection_threads t
        WHERE ${visible}${settled === undefined ? sql`` : sql` AND (${unsettled}${backfill})`}
        ORDER BY t.updated_at ASC, t.thread_id ASC
      `);
      // Decode after releasing the reader, keeping rows and sequence from the same transaction.
      const threads = yield* Effect.forEach(rows, (row) =>
        decodePullRequestThreadRow(row).pipe(
          Effect.map((thread) => ({ ...thread, pullRequests: threadPullRequestsOf(thread) })),
        ),
      );
      return { snapshotSequence, threads };
    }, Effect.mapError(shellSnapshotReadError));

    // A run counts by the folder it started in, as its thread may have moved since. A deleted
    // thread's unfinished run counts only until the deletion.
    const hasOtherProjectFolderRun: ProjectionStoreV2Shape["hasOtherProjectFolderRun"] = (
      input,
    ) => {
      const since = DateTime.formatIso(input.since);
      return sql<{ readonly found: number }>`
        WITH RECURSIVE started(thread_id) AS (
          SELECT ${input.threadId}
          UNION
          SELECT t.thread_id FROM orchestration_v2_projection_threads t
          WHERE EXISTS (
            SELECT 1 FROM (
              SELECT run_id FROM orchestration_v2_projection_runs
                INDEXED BY orchestration_v2_projection_runs_last_executed_idx
              WHERE thread_id = t.thread_id AND (completed_at IS NULL) = 0
                AND completed_at >= ${since}
                AND status <> 'queued'
                AND NOT (status = 'cancelled' AND json_extract(payload_json, '$.startedAt') IS NULL)
              UNION ALL
              SELECT run_id FROM orchestration_v2_projection_runs
                INDEXED BY orchestration_v2_projection_runs_last_executed_idx
              WHERE thread_id = t.thread_id AND (completed_at IS NULL) = 1
                AND (t.deleted_at IS NULL OR t.deleted_at >= ${since})
                AND status <> 'queued'
                AND NOT (status = 'cancelled' AND json_extract(payload_json, '$.startedAt') IS NULL)
            ) recent
            CROSS JOIN orchestration_v2_projection_runs r ON r.run_id = recent.run_id
            WHERE json_extract(r.payload_json, '$.startedAt') IS NOT NULL
              AND (
                (
                  t.project_id = ${input.projectId}
                  AND json_extract(t.payload_json, '$.worktreePath') IS NULL
                )
                OR EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_checkpoint_scopes scope
                  WHERE scope.thread_id = r.thread_id
                    AND scope.run_id = r.run_id
                    AND json_extract(scope.payload_json, '$.cwd') = ${input.workspaceRoot}
                )
              )
          )
        ),
        -- Climbs from each subagent to the thread it works for; a fork works for itself.
        climb(started_id, thread_id, parent_id) AS (
          SELECT started.thread_id, t.thread_id,
            CASE WHEN json_extract(t.payload_json, '$.lineage.relationshipToParent') = 'subagent'
              THEN json_extract(t.payload_json, '$.lineage.parentThreadId') END
          FROM started JOIN orchestration_v2_projection_threads t ON t.thread_id = started.thread_id
          UNION
          SELECT climb.started_id, t.thread_id,
            CASE WHEN json_extract(t.payload_json, '$.lineage.relationshipToParent') = 'subagent'
              THEN json_extract(t.payload_json, '$.lineage.parentThreadId') END
          FROM climb JOIN orchestration_v2_projection_threads t ON t.thread_id = climb.parent_id
        )
        SELECT EXISTS (
          SELECT 1 FROM climb
          WHERE parent_id IS NULL
            AND thread_id <> (
              SELECT thread_id FROM climb WHERE started_id = ${input.threadId} AND parent_id IS NULL
            )
        ) AS found
      `.pipe(
        Effect.map((rows) => rows[0]?.found === 1),
        Effect.mapError(shellSnapshotReadError),
      );
    };

    // The planner otherwise scans the whole (thread_id, type, status) index for this list.
    const PENDING_ITEMS_INDEX = sql.literal(
      "INDEXED BY orchestration_v2_projection_turn_items_shell_pending_idx",
    );
    // Matches migration 098's partial index on provider threads with pending background tasks.
    const providerThreadHasPendingTasksSql = sql`
      CASE WHEN json_valid(provider_thread.payload_json)
        THEN json_array_length(provider_thread.payload_json, '$.pendingBackgroundTasks') > 0
        ELSE 0 END
    `;
    const mayBeLiveSql = sql`
      t.thread_id IN (${liveRunThreadIds})
      -- Matches migration 079's partial index: an open delegated completion delivery can hold a
      -- completed parent in running until its wake run starts.
      OR t.thread_id IN (
        SELECT r.thread_id FROM orchestration_v2_projection_runs r
        WHERE CASE WHEN json_valid(r.payload_json)
          THEN json_type(r.payload_json, '$.delegatedCompletion.delivery') = 'object'
          ELSE 0 END
      )
      OR t.thread_id IN (
        SELECT request.thread_id FROM orchestration_v2_projection_runtime_requests request
        WHERE request.status = 'pending'
      )
      -- Same predicates as the shell's pending item and link reads, for their partial indexes.
      OR t.thread_id IN (
        SELECT item.thread_id
        FROM orchestration_v2_projection_turn_items item ${PENDING_ITEMS_INDEX}
        WHERE item.type IN ('command_execution', 'dynamic_tool', 'subagent')
          AND item.status NOT IN ('completed', 'interrupted', 'failed', 'cancelled')
      )
      OR t.thread_id IN (
        SELECT link_request.thread_id FROM orchestration_v2_projection_turn_items link_request
        WHERE link_request.type = 'link_request' AND link_request.status = 'waiting'
      )
      OR t.thread_id IN (${runlessWorkThreadIds})
      OR t.thread_id IN (
        SELECT provider_thread.thread_id
        FROM orchestration_v2_projection_provider_threads provider_thread
        WHERE ${providerThreadHasPendingTasksSql}
      )
      -- One list for the whole read: only watch candidates parse their links. CASE, not AND:
      -- SQLite 3.50 evaluates both AND operands here.
      OR t.thread_id IN (
        SELECT w.thread_id FROM orchestration_v2_projection_threads w
          INDEXED BY orchestration_v2_projection_threads_pull_request_watch_idx
        WHERE ${sql.literal(PULL_REQUEST_WATCH_CANDIDATE_CONDITION)}
          AND CASE WHEN (CASE WHEN json_valid(w.payload_json)
              THEN json_type(w.payload_json, '$.pullRequests[0]') END) IS NOT NULL
            THEN EXISTS (
              SELECT 1 FROM json_each(w.payload_json, '$.pullRequests') link
              WHERE json_type(link.value, '$.watch') IS NOT NULL
            )
            ELSE 0 END
      )
    `;

    const activeListedShellSql = sql`
      t.deleted_at IS NULL
      AND t.archived_at IS NULL
      AND ${indexedField("$.lineage.relationshipToParent")} IS NOT 'subagent'
      AND ${indexedField("$.lineage.sideChat")} IS NOT 1
      AND ${indexedField("$.lineage.workflowStep")} IS NOT 1
    `;

    const getAgentAwarenessSnapshot = Effect.fn("ProjectionStore.getAgentAwarenessSnapshot")(
      function* (
        threadId?: ThreadId,
        options?: {
          readonly completedAfter?: string;
        },
      ) {
        const { threadRows, providerThreadRows, pendingTurnItemRows } = yield* sql.withTransaction(
          Effect.gen(function* () {
            let threadRows: ReadonlyArray<ShellThreadRow>;
            if (threadId === undefined && options?.completedAfter !== undefined) {
              const completedAfter = options.completedAfter;
              const candidates = yield* sql<{
                readonly thread_id: string;
                readonly is_child: number;
              }>`
                -- One active index walk for listed threads, subagents, and recently completed
                -- side chats, so the live-work lists are built once.
                SELECT t.thread_id, ${indexedField("$.lineage.relationshipToParent")} IS 'subagent' AS is_child
                FROM orchestration_v2_projection_threads t
                  INDEXED BY orchestration_v2_projection_threads_active_shell_idx
                WHERE t.deleted_at IS NULL
                  AND t.archived_at IS NULL
                  AND (
                    (
                      (
                        ${indexedField("$.lineage.relationshipToParent")} IS 'subagent'
                        OR ${indexedField("$.lineage.sideChat")} IS NOT 1
                      )
                      AND (${mayBeLiveSql})
                    )
                    OR (
                      ${indexedField("$.lineage.relationshipToParent")} IS NOT 'subagent'
                      AND EXISTS (
                        SELECT 1 FROM orchestration_v2_projection_runs r
                        WHERE r.thread_id = t.thread_id
                          AND r.status <> 'queued'
                          AND NOT (
                            r.status = 'cancelled'
                            AND json_extract(r.payload_json, '$.startedAt') IS NULL
                          )
                          AND (r.completed_at IS NULL) = 0
                          AND r.completed_at > ${completedAfter}
                      )
                    )
                  )
                UNION ALL
                -- A side chat also reaches its parent through a wait that needs the user.
                SELECT t.thread_id, 1 AS is_child
                FROM orchestration_v2_projection_threads t
                WHERE t.deleted_at IS NULL
                  AND t.archived_at IS NULL
                  AND ${indexedField("$.lineage.relationshipToParent")} IS NOT 'subagent'
                  AND ${indexedField("$.lineage.sideChat")} = 1
                  AND t.thread_id IN (
                    SELECT provider_thread.thread_id
                    FROM orchestration_v2_projection_provider_threads provider_thread,
                      json_each(CASE WHEN json_valid(provider_thread.payload_json)
                        THEN provider_thread.payload_json ELSE '{}' END,
                        '$.pendingBackgroundTasks') task
                    WHERE ${providerThreadHasPendingTasksSql}
                      AND json_extract(task.value, '$.needsUserAction') = 1
                  )
              `;
              if (candidates.length === 0) {
                return { threadRows: [], providerThreadRows: [], pendingTurnItemRows: [] };
              }
              const candidateIds = candidates.map((row) => ThreadId.make(row.thread_id));
              const childIds = new Set(
                candidates.flatMap((row) => (row.is_child === 1 ? [row.thread_id] : [])),
              );
              const fetchedRows = yield* selectShellThreadRows(undefined, {
                location: "active",
                threadIds: candidateIds,
                awarenessOnly: true,
              });
              threadRows =
                childIds.size === 0
                  ? fetchedRows
                  : [
                      ...fetchedRows.filter((row) => !childIds.has(row.thread_id)),
                      ...fetchedRows.filter((row) => childIds.has(row.thread_id)),
                    ];
            } else {
              threadRows = yield* selectShellThreadRows(
                threadId,
                threadId === undefined
                  ? { location: "active", listedOnly: true, awarenessOnly: true }
                  : { awarenessOnly: true },
              );
            }
            const ids = threadRows.map((row) => ThreadId.make(row.thread_id));
            if (ids.length === 0) {
              return { threadRows, providerThreadRows: [], pendingTurnItemRows: [] };
            }
            const [providerThreadRows, pendingTurnItemRows] = yield* sql.batch([
              selectShellProviderThreadRows(ids),
              selectShellPendingTurnItemRows(
                ids,
                selectRunIds(
                  threadRows.flatMap((row) =>
                    row.active_run_id !== null && row.active_run_status === "running"
                      ? [row.active_run_id]
                      : [],
                  ),
                ),
              ),
            ]);
            return { threadRows, providerThreadRows, pendingTurnItemRows };
          }),
        );
        const background = yield* pendingBackgroundDataByThreadId({
          providerThreadRows,
          pendingTurnItemRows,
        });
        const updated = applyShellOverlay(background, yield* shellOverlay(threadRows));
        const threads = yield* Effect.forEach(threadRows, (row) =>
          shellThreadStateFromRow({
            row: updated.has(row.thread_id)
              ? { ...row, updated_at: updated.get(row.thread_id)! }
              : row,
            // Awareness never consumes timeline counts or inherited fork history.
            itemCount: 0,
            ...background,
          }).pipe(
            Effect.map((state): AgentAwarenessThread => ({
              id: state.thread.id,
              projectId: state.thread.projectId,
              creationSource: state.thread.creationSource,
              archivedAt: state.thread.archivedAt,
              lastVisitedAt: state.thread.lastVisitedAt,
              snoozedUntil: state.thread.snoozedUntil ?? null,
              snoozedAt: state.thread.snoozedAt ?? null,
              pendingGuestMessageCount: pendingGuestMessageCount(state.thread.guestShare),
              activeRunId: state.activeRunId,
              latestRunId: state.latestRunId,
              hasActionableProposedPlan: state.hasActionableProposedPlan,
              title: state.thread.title,
              lineage: state.thread.lineage,
              ...(state.thread.captain == null ? {} : { captain: state.thread.captain }),
              ...(state.thread.delegatedFrom == null
                ? {}
                : { delegatedFrom: state.thread.delegatedFrom }),
              modelSelection: state.thread.modelSelection,
              settledOverride: state.thread.settledOverride,
              updatedAt: state.updatedAt,
              status: state.latestRunStatus,
              activityRunStatus: state.activityRunStatus,
              latestRunCompletedAt: state.latestRunCompletedAt,
              latestRunStopRequested: state.latestRunStopRequested,
              latestRunBackgroundWake: state.latestRunBackgroundWake,
              latestRunQuiet: state.latestRunQuiet,
              pendingRuntimeRequest: state.pendingRuntimeRequest,
              pendingBackgroundTasks: state.pendingBackgroundTasks,
              runningSubagentCount: state.runningSubagentCount,
            })),
          ),
        );
        return { threads };
      },
      Effect.mapError(shellSnapshotReadError),
    );

    const getShellSnapshot: ProjectionStoreV2Shape["getShellSnapshot"] = (options) =>
      sql
        .withTransaction(readShellSnapshotRows(options))
        .pipe(Effect.mapError(shellSnapshotReadError), Effect.flatMap(decodeShellSnapshot));

    // One transaction: a row repaired between two reads would be missing from both.
    const getWorktreeUse: ProjectionStoreV2Shape["getWorktreeUse"] = Effect.fn(
      "ProjectionStore.getWorktreeUse",
    )(
      function* (projectId, worktreePath, isUsed) {
        const worktree = yield* readShellSnapshotRows({ worktreePath }).pipe(
          Effect.flatMap(decodeShellSnapshot),
        );
        if (isUsed(worktree)) return { worktree, unknownThreadIds: [] };
        const path = indexedField("$.worktreePath");
        // The index answers for absolute paths, so only the other rows are parsed.
        const unknown = yield* sql<{ readonly thread_id: string }>`
          SELECT t.thread_id
          FROM orchestration_v2_projection_threads t
            INDEXED BY orchestration_v2_projection_threads_worktree_path_idx
          WHERE (${path} GLOB '/*' OR ${path} GLOB '?:*') IS NOT 1
            AND t.deleted_at IS NULL AND t.archived_at IS NULL
            AND (
              t.project_id = ${projectId}
              OR t.project_id NOT IN (SELECT project_id FROM projection_projects)
            )
            AND NOT COALESCE(
              CASE WHEN json_valid(t.payload_json) THEN
                CASE json_type(t.payload_json, '$.worktreePath')
                  WHEN 'null' THEN 1
                  WHEN 'text' THEN
                    trim(json_extract(t.payload_json, '$.worktreePath'), ${trimWhitespace}) <> ''
                END
              END,
              0
            )
        `;
        return { worktree, unknownThreadIds: unknown.map((row) => ThreadId.make(row.thread_id)) };
      },
      sql.withTransaction,
      Effect.mapError(shellSnapshotReadError),
    );

    const getPendingGuestSnapshot = Effect.fn("ProjectionStore.getPendingGuestSnapshot")(
      function* () {
        // An expired link stops new submissions, but its owner can still answer pending ones.
        const { rows, snapshotSequence } = yield* readWithThreadSequence(sql<{
          readonly thread_id: string;
          readonly share_id: string;
          readonly message_id: string;
        }>`
          SELECT t.thread_id, ${indexedField("$.guestShare.id")} AS share_id,
            json_extract(message.value, '$.id') AS message_id
          FROM orchestration_v2_projection_threads t
            INDEXED BY orchestration_v2_projection_threads_guest_share_idx,
            json_each(t.payload_json, '$.guestShare.messages') AS message
          WHERE ${indexedField("$.guestShare.id")} IS NOT NULL
            AND t.deleted_at IS NULL AND t.archived_at IS NULL
            AND json_extract(message.value, '$.status') = 'pending'
        `);
        const pending = new Map<ThreadId, Map<GuestMessageId, GuestShareId>>();
        for (const row of rows) {
          const threadId = ThreadId.make(row.thread_id);
          const messages = pending.get(threadId) ?? new Map<GuestMessageId, GuestShareId>();
          messages.set(GuestMessageId.make(row.message_id), GuestShareId.make(row.share_id));
          pending.set(threadId, messages);
        }
        return { pending, snapshotSequence };
      },
      Effect.mapError(shellSnapshotReadError),
    );

    const getPendingHandoffSnapshot = Effect.fn("ProjectionStore.getPendingHandoffSnapshot")(
      function* () {
        const { rows, snapshotSequence } = yield* readWithThreadSequence(sql<{
          readonly thread_id: string;
        }>`
          SELECT t.thread_id FROM orchestration_v2_projection_threads t
            INDEXED BY orchestration_v2_projection_threads_pending_handoff_idx
          WHERE t.deleted_at IS NULL AND t.archived_at IS NULL
            AND ${indexedField("$.handoff.state")} IN ('pending', 'departing')
          ORDER BY t.updated_at, t.thread_id
        `);
        // Replay from the same snapshot, including turns that end while recovery is running.
        return {
          threadIds: rows.map((row) => ThreadId.make(row.thread_id)),
          snapshotSequence,
        };
      },
      Effect.mapError(shellSnapshotReadError),
    );

    const listActiveSubagentThreadIds = Effect.fn("ProjectionStore.listActiveSubagentThreadIds")(
      function* () {
        // A shell resume can have thousands of children. Send one string from the SQLite
        // worker and keep the inner scan ordered by the active shell index.
        const [row] = yield* sql<{ readonly ids: string }>`
          SELECT json_group_array(thread_id) AS ids FROM (
            SELECT thread_id
            FROM orchestration_v2_projection_threads t
            WHERE deleted_at IS NULL
              AND archived_at IS NULL
              AND ${indexedField("$.lineage.relationshipToParent")} = 'subagent'
            ORDER BY updated_at
          )
        `;
        return yield* decodeSubagentThreadIds(row?.ids ?? "[]");
      },
      Effect.mapError(shellSnapshotReadError),
    );

    const findAppOwnedTaskThreadId: ProjectionStoreV2Shape["findAppOwnedTaskThreadId"] = (taskId) =>
      sql<{ readonly thread_id: string }>`SELECT thread_id
        FROM orchestration_v2_projection_subagents
        WHERE subagent_id = ${taskId} AND origin = 'app_owned'`.pipe(
        Effect.map((rows) => (rows[0] === undefined ? null : ThreadId.make(rows[0].thread_id))),
        Effect.mapError(shellSnapshotReadError),
      );

    const countThreads = Effect.fn("ProjectionStore.countThreads")(function* () {
      const rows = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM orchestration_v2_projection_threads WHERE deleted_at IS NULL
      `;
      return rows[0]?.count ?? 0;
    }, Effect.mapError(shellSnapshotReadError));

    const findWelcomeThreadId = Effect.fn("ProjectionStore.findWelcomeThreadId")(function* (
      projectId: ProjectId,
    ) {
      const rows = yield* sql<{ readonly thread_id: string }>`
        SELECT t.thread_id
        FROM orchestration_v2_projection_threads t
          INDEXED BY orchestration_v2_projection_threads_active_shell_idx
        WHERE t.project_id = ${projectId} AND ${activeListedShellSql}
          -- Seek past unrelated history, or skip the active index entirely for an empty project.
          AND t.updated_at >= (
            SELECT MIN(updated_at) FROM orchestration_v2_projection_threads
            WHERE project_id = ${projectId}
          )
        ORDER BY t.updated_at ASC, t.thread_id ASC
        LIMIT 1
      `;
      return rows[0] === undefined ? null : ThreadId.make(rows[0].thread_id);
    }, Effect.mapError(shellSnapshotReadError));

    const listActiveShellIndex = Effect.fn("ProjectionStore.listActiveShellIndex")(function* () {
      const rows = yield* sql<{
        readonly thread_id: string;
        readonly project_id: string;
        readonly relationship_to_parent: string | null;
        readonly parent_thread_id: string | null;
        readonly root_thread_id: string;
        readonly side_chat: number | null;
        readonly workflow_step: number | null;
        readonly delegated_from_environment_id: string | null;
        readonly delegated_from_thread_id: string | null;
        readonly delegated_from_title: string | null;
        readonly settled_override: string | null;
        readonly settled_at: string | null;
        readonly pinned_at: string | null;
        readonly pin_order_key: string | null;
        readonly snoozed_until: string | null;
        readonly may_be_live: number;
        readonly has_remote_tasks: number;
      }>`
        SELECT
          t.thread_id,
          t.project_id,
          ${indexedField("$.lineage.relationshipToParent")} AS relationship_to_parent,
          ${indexedField("$.lineage.parentThreadId")} AS parent_thread_id,
          ${indexedField("$.lineage.rootThreadId")} AS root_thread_id,
          ${indexedField("$.lineage.sideChat")} AS side_chat,
          ${indexedField("$.lineage.workflowStep")} AS workflow_step,
          ${indexedField("$.delegatedFrom.environmentId")} AS delegated_from_environment_id,
          ${indexedField("$.delegatedFrom.threadId")} AS delegated_from_thread_id,
          ${indexedField("$.delegatedFrom.title")} AS delegated_from_title,
          ${indexedField("$.settledOverride")} AS settled_override,
          ${indexedField("$.settledAt")} AS settled_at,
          ${indexedField("$.pinnedAt")} AS pinned_at,
          ${indexedField("$.pinOrderKey")} AS pin_order_key,
          ${indexedField("$.snoozedUntil")} AS snoozed_until,
          -- A superset of isLiveSubagentShell: the sources of its run status, pending request,
          -- and pending background work. Each source is one list for the whole read, found
          -- through its partial index, so finished threads cost no lookups.
          (${mayBeLiveSql}) AS may_be_live,
          -- One list for the whole read, from the partial index alone. Pinned: SQLite otherwise
          -- picks child_thread_idx and parses every remote task's payload.
          t.thread_id IN (
            SELECT thread_id FROM orchestration_v2_projection_subagents
              INDEXED BY orchestration_v2_projection_subagents_remote_idx
            WHERE ${sql.literal(REMOTE_DELEGATED_TASK_CONDITION)}
          ) AS has_remote_tasks
        -- Pinned: with ANALYZE stats SQLite may pick project_settled_idx and seek every row.
        FROM orchestration_v2_projection_threads t
          INDEXED BY orchestration_v2_projection_threads_active_shell_idx
        WHERE t.deleted_at IS NULL
          AND t.archived_at IS NULL
        ORDER BY t.updated_at ASC, t.thread_id ASC
      `;
      return rows.map((row): ActiveShellIndexEntry => ({
        id: ThreadId.make(row.thread_id),
        projectId: ProjectId.make(row.project_id),
        lineage: shellIndexLineage(row),
        ...(row.delegated_from_environment_id === null || row.delegated_from_thread_id === null
          ? {}
          : {
              delegatedFrom: {
                environmentId: EnvironmentId.make(row.delegated_from_environment_id),
                threadId: ThreadId.make(row.delegated_from_thread_id),
                title: row.delegated_from_title ?? "",
              },
            }),
        settledOverride:
          row.settled_override === "settled" || row.settled_override === "active"
            ? row.settled_override
            : null,
        settledAt: row.settled_at === null ? null : DateTime.makeUnsafe(row.settled_at),
        pinnedAt: row.pinned_at === null ? null : DateTime.makeUnsafe(row.pinned_at),
        pinOrderKey: row.pin_order_key,
        snoozedUntil: row.snoozed_until === null ? null : DateTime.makeUnsafe(row.snoozed_until),
        mayBeLive: row.may_be_live === 1,
        hasRemoteTasks: row.has_remote_tasks === 1,
      }));
    }, Effect.mapError(shellSnapshotReadError));

    const listThreadsDelegatedFrom: ProjectionStoreV2Shape["listThreadsDelegatedFrom"] = Effect.fn(
      "ProjectionStore.listThreadsDelegatedFrom",
    )(function* (environmentId) {
      // This index holds the claim of every thread, archived ones too.
      const rows = yield* sql<ThreadPayloadRow>`
        SELECT t.payload_json, t.updated_at
        FROM orchestration_v2_projection_threads t
          INDEXED BY orchestration_v2_projection_threads_project_settled_idx
        WHERE t.deleted_at IS NULL
          AND ${indexedField("$.delegatedFrom.environmentId")} = ${environmentId}
      `;
      const threads: Array<OrchestrationV2AppThread> = [];
      for (const row of rows) {
        const thread = yield* Effect.option(decodeThreadRow(row));
        if (Option.isSome(thread)) threads.push(thread.value);
      }
      return threads;
    }, Effect.mapError(shellSnapshotReadError));

    const listActiveThreadPage: ProjectionStoreV2Shape["listActiveThreadPage"] = Effect.fn(
      "ProjectionStore.listActiveThreadPage",
    )(function* ({ projectId, archived, cursor, limit, excludeLocalSubagents }) {
      // The project index stores archive and lineage fields but lacks updated_at.
      // Materialize the candidates so the count and page share the timestamp lookups.
      const source = archived
        ? sql`INDEXED BY orchestration_v2_projection_threads_project_settled_idx
              WHERE t.deleted_at IS NULL AND t.archived_at IS NOT NULL`
        : sql`INDEXED BY orchestration_v2_projection_threads_active_shell_idx
              WHERE t.deleted_at IS NULL AND t.archived_at IS NULL`;
      const projectRange =
        archived || projectId === null
          ? sql``
          : sql`AND t.updated_at BETWEEN
              (SELECT MIN(updated_at) FROM orchestration_v2_projection_threads WHERE project_id = ${projectId})
              AND (SELECT MAX(updated_at) FROM orchestration_v2_projection_threads WHERE project_id = ${projectId})`;
      const filters = sql`
          AND ${indexedField("$.lineage.sideChat")} IS NOT 1
          AND ${indexedField("$.lineage.workflowStep")} IS NOT 1
          ${
            excludeLocalSubagents
              ? sql`AND ${indexedField("$.lineage.relationshipToParent")} IS NOT 'subagent'`
              : sql``
          }
          ${projectId === null ? sql`` : sql`AND t.project_id = ${projectId}`}`;
      const candidates = sql`
        SELECT t.thread_id, t.updated_at FROM orchestration_v2_projection_threads t
        ${source} ${filters} ${projectRange}`;
      const slice = (threads: Array<{ id: ThreadId; updatedAt: string }>, start: number) =>
        threads
          .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id))
          .slice(start, start + limit);
      // A small project's oldest and newest threads can span the entire active index.
      // Probe just that project before scanning unrelated threads in the timestamp range.
      if (cursor === 0 && (archived || projectId !== null)) {
        const firstPage = archived
          ? candidates
          : sql`SELECT t.thread_id, t.updated_at FROM orchestration_v2_projection_threads t
                INDEXED BY orchestration_v2_projection_threads_project_settled_idx
                WHERE t.deleted_at IS NULL AND t.archived_at IS NULL ${filters}`;
        const all = yield* sql<{ thread_id: ThreadId; updated_at: string }>`
          ${firstPage} LIMIT ${limit + 1}
        `;
        if (all.length <= limit) {
          return {
            total: all.length,
            threads: slice(
              all.map((row) => ({ id: row.thread_id, updatedAt: row.updated_at })),
              0,
            ),
          };
        }
      }
      // Read whole timestamp ties at both page edges. SQLite's binary id order differs
      // from localeCompare, so only JavaScript can decide which tied ids belong on the page.
      const rows = yield* sql<{
        readonly id: ThreadId | null;
        readonly updated_at: string | null;
        readonly total: number;
        readonly skipped: number;
      }>`
        WITH candidates AS ${archived ? sql`MATERIALIZED` : sql`NOT MATERIALIZED`} (
          ${candidates}
        ), page AS MATERIALIZED (
          SELECT updated_at FROM candidates ORDER BY updated_at DESC LIMIT ${limit} OFFSET ${cursor}
        ), counts AS (
          SELECT COUNT(*) AS total,
            COUNT(*) FILTER (WHERE updated_at > (SELECT MAX(updated_at) FROM page)) AS skipped
          FROM candidates
        ), tied AS MATERIALIZED (
          SELECT thread_id AS id, updated_at FROM candidates
          WHERE updated_at BETWEEN (SELECT MIN(updated_at) FROM page) AND (SELECT MAX(updated_at) FROM page)
        )
        SELECT counts.*, tied.* FROM counts LEFT JOIN tied ON TRUE
      `;
      const total = rows[0]?.total ?? 0;
      const start = cursor - (rows[0]?.skipped ?? 0);
      const threads = rows.flatMap(({ id, updated_at }) =>
        id === null || updated_at === null ? [] : [{ id, updatedAt: updated_at }],
      );
      return { total, threads: slice(threads, start) };
    }, Effect.mapError(shellSnapshotReadError));

    // The watch index behind mayBeLiveSql leaves archived threads out, so they check their payload.
    const knownStatusColumns = (archived: boolean) => sql`,
      (${mayBeLiveSql} ${
        archived
          ? sql`OR instr(t.payload_json, '"watch"') > 0
              OR instr(t.payload_json, char(92) || 'u00') > 0`
          : sql``
      }) AS may_be_live,
      (
        SELECT presented.status FROM orchestration_v2_projection_runs presented
        WHERE presented.run_id = ${presentedShellRunId(sql.literal("t.thread_id"))}
      ) AS presented_status,
      (
        SELECT executed.status FROM orchestration_v2_projection_runs executed
        WHERE executed.run_id = ${lastExecutedShellRunId}
      ) AS last_executed_status`;

    const listActiveThreads = Effect.fn("ProjectionStore.listActiveThreads")(function* (
      projectId?: ProjectId,
      liveCandidatesOnly?: boolean,
      threadId?: ThreadId,
      archived?: boolean,
      statuses?: ReadonlyArray<OrchestrationV2ShellThreadStatus>,
    ) {
      // After ANALYZE SQLite can scan the table and parse every payload for PR links.
      // The active shell index stores whether a thread has links.
      const index =
        threadId === undefined && (liveCandidatesOnly || (projectId === undefined && !archived))
          ? sql`INDEXED BY orchestration_v2_projection_threads_active_shell_idx`
          : sql``;
      const rows = yield* sql<{
        readonly thread_id: string;
        readonly project_id: string;
        readonly title: string;
        readonly updated_at: string;
        readonly relationship_to_parent: string | null;
        readonly parent_thread_id: string | null;
        readonly root_thread_id: string;
        readonly side_chat: number | null;
        readonly workflow_step: number | null;
        readonly delegated_from_environment_id: string | null;
        readonly delegated_from_thread_id: string | null;
        readonly delegated_from_title: string | null;
        readonly settled_override: string | null;
        readonly settled_at: string | null;
        readonly snoozed_until: string | null;
        readonly may_be_live?: number;
        readonly presented_status?: string | null;
        readonly last_executed_status?: string | null;
      }>`
        SELECT
          t.thread_id,
          t.project_id,
          t.title,
          t.updated_at,
          ${indexedField("$.lineage.relationshipToParent")} AS relationship_to_parent,
          ${indexedField("$.lineage.parentThreadId")} AS parent_thread_id,
          ${indexedField("$.lineage.rootThreadId")} AS root_thread_id,
          ${indexedField("$.lineage.sideChat")} AS side_chat,
          ${indexedField("$.lineage.workflowStep")} AS workflow_step,
          ${indexedField("$.delegatedFrom.environmentId")} AS delegated_from_environment_id,
          ${indexedField("$.delegatedFrom.threadId")} AS delegated_from_thread_id,
          ${indexedField("$.delegatedFrom.title")} AS delegated_from_title,
          ${indexedField("$.settledOverride")} AS settled_override,
          ${indexedField("$.settledAt")} AS settled_at,
          ${indexedField("$.snoozedUntil")} AS snoozed_until
          ${statuses === undefined ? sql`` : knownStatusColumns(archived === true)}
        FROM orchestration_v2_projection_threads t ${index}
        WHERE t.deleted_at IS NULL
          ${archived ? sql`AND t.archived_at IS NOT NULL` : sql`AND t.archived_at IS NULL`}
          ${projectId === undefined ? sql`` : sql`AND t.project_id = ${projectId}`}
          ${threadId === undefined ? sql`` : sql`AND t.thread_id = ${threadId}`}
          ${liveCandidatesOnly ? sql`AND (${mayBeLiveSql})` : sql``}
          ${
            statuses === undefined
              ? sql``
              : sql`AND (
                  may_be_live
                  OR COALESCE(presented_status, 'idle') IN (SELECT value FROM json_each(${encodeIdList(statuses)}))
                  OR (last_executed_status = 'failed' AND presented_status IS NOT 'failed')
                )`
          }
      `;
      return rows.map((row): ActiveThreadListEntry => ({
        id: ThreadId.make(row.thread_id),
        projectId: ProjectId.make(row.project_id),
        title: row.title,
        lineage: shellIndexLineage(row),
        ...(row.delegated_from_environment_id === null || row.delegated_from_thread_id === null
          ? {}
          : {
              delegatedFrom: {
                environmentId: EnvironmentId.make(row.delegated_from_environment_id),
                threadId: ThreadId.make(row.delegated_from_thread_id),
                title: row.delegated_from_title ?? "",
              },
            }),
        settledOverride:
          row.settled_override === "settled" || row.settled_override === "active"
            ? row.settled_override
            : null,
        settledAt: row.settled_at === null ? null : DateTime.makeUnsafe(row.settled_at),
        snoozedUntil: row.snoozed_until === null ? null : DateTime.makeUnsafe(row.snoozed_until),
        updatedAt: DateTime.makeUnsafe(row.updated_at),
        // A usage-limited run can present as failed over a newer one, which only the shell decides.
        ...(row.may_be_live !== 0 ||
        (row.last_executed_status === "failed" && row.presented_status !== "failed")
          ? {}
          : { knownStatus: shellStatusFromStoredRunStatus(row.presented_status ?? null) }),
      }));
    }, Effect.mapError(shellSnapshotReadError));

    const getThreadLinkMetadata = Effect.fn("ProjectionStore.getThreadLinkMetadata")(function* (
      threadIds: ReadonlyArray<ThreadId>,
    ) {
      if (threadIds.length === 0) return {};
      const rows = yield* sql<{
        readonly thread_id: ThreadId;
        readonly title: string;
        readonly project_id: ProjectId;
      }>`
        SELECT thread_id, title, project_id
        FROM orchestration_v2_projection_threads
        WHERE deleted_at IS NULL AND thread_id IN ${sql.in(threadIds)}
      `;
      return Object.fromEntries(
        rows.map((row) => [row.thread_id, { title: row.title, projectId: row.project_id }]),
      );
    }, Effect.mapError(shellSnapshotReadError));

    const getThreadTitles = Effect.fn("ProjectionStore.getThreadTitles")(function* (
      threadIds: ReadonlyArray<ThreadId>,
    ) {
      if (threadIds.length === 0) return {};
      const rows = yield* sql<{ readonly thread_id: ThreadId; readonly title: string }>`
        SELECT thread_id, title
        FROM orchestration_v2_projection_threads
        WHERE deleted_at IS NULL AND thread_id IN ${sql.in(threadIds)}
      `;
      return Object.fromEntries(rows.map((row) => [row.thread_id, row.title]));
    }, Effect.mapError(shellSnapshotReadError));

    const findGuestShareThreadId = Effect.fn("ProjectionStore.findGuestShareThreadId")(function* (
      shareId: GuestShareId,
    ) {
      const rows = yield* sql<{ readonly thread_id: string }>`
        SELECT thread_id
        FROM orchestration_v2_projection_threads
        WHERE CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.guestShare.id') END = ${shareId}
          AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.guestShare.id') END IS NOT NULL
        LIMIT 1
      `;
      return rows[0] === undefined ? null : ThreadId.make(rows[0].thread_id);
    }, Effect.mapError(shellSnapshotReadError));

    const listGuestShares = Effect.fn("ProjectionStore.listGuestShares")(function* () {
      // Both sides come from DateTime.formatIso, so the strings order like the times.
      const now = DateTime.formatIso(yield* DateTime.now);
      const rows = yield* sql<{
        readonly thread_id: string;
        readonly share_id: string;
        readonly title: string;
        readonly guest_name: string | null;
        readonly expires_at: string;
      }>`
        SELECT thread_id, title,
          json_extract(payload_json, '$.guestShare.id') AS share_id,
          json_extract(payload_json, '$.guestShare.guestName') AS guest_name,
          json_extract(payload_json, '$.guestShare.expiresAt') AS expires_at
        FROM orchestration_v2_projection_threads
          INDEXED BY orchestration_v2_projection_threads_guest_share_idx
        WHERE CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.guestShare.id') END IS NOT NULL
          AND json_extract(payload_json, '$.guestShare.expiresAt') > ${now}
          AND deleted_at IS NULL
        ORDER BY json_extract(payload_json, '$.guestShare.expiresAt') DESC
      `;
      return rows.map((row) => ({
        threadId: ThreadId.make(row.thread_id),
        shareId: GuestShareId.make(row.share_id),
        title: row.title,
        guestName: row.guest_name,
        expiresAt: row.expires_at,
      }));
    }, Effect.mapError(shellSnapshotReadError));

    const listOlderSettledThreads: ProjectionStoreV2Shape["listOlderSettledThreads"] = Effect.fn(
      "ProjectionStore.listOlderSettledThreads",
    )(function* ({ before, projectIds, delegatedFromEnvironmentIds, limit }) {
      // Both indexes cover every field read here, so neither path seeks thread payloads.
      const index =
        projectIds === undefined
          ? sql`INDEXED BY orchestration_v2_projection_threads_active_shell_idx`
          : sql`INDEXED BY orchestration_v2_projection_threads_project_settled_idx`;
      const field = (path: string) => {
        const raw = sql.literal(`json_extract(t.payload_json, '${path}')`);
        // An indexed root id proves json_valid. Otherwise let json_extract handle legacy
        // payloads and raise the same error for malformed JSON.
        return sql`CASE WHEN ${indexedField("$.lineage.rootThreadId")} IS NULL
          THEN ${raw} ELSE ${indexedField(path)} END`;
      };
      // ISO strings in one format, so string order is time order.
      const older = sql`
        SELECT t.thread_id, t.project_id,
          ${field("$.settledAt")} AS settled_at,
          ${field("$.delegatedFrom.environmentId")} AS delegated_from_environment_id,
          ${field("$.delegatedFrom.threadId")} AS delegated_from_thread_id
        FROM orchestration_v2_projection_threads t ${index}
        WHERE t.deleted_at IS NULL
          AND t.archived_at IS NULL
          AND ${field("$.lineage.relationshipToParent")} IS NOT 'subagent'
          AND ${field("$.lineage.sideChat")} IS NOT 1
          AND ${field("$.lineage.workflowStep")} IS NOT 1
          AND ${field("$.settledOverride")} = 'settled'
          ${projectIds === undefined ? sql`` : sql`AND t.project_id IN ${sql.in(projectIds)}`}
      `;
      const belowCursor =
        before.threadId === undefined
          ? sql`older.settled_at < ${before.settledAt}`
          : sql`(older.settled_at < ${before.settledAt}
              OR (older.settled_at = ${before.settledAt} AND older.thread_id > ${before.threadId}))`;
      const listed = sql`${belowCursor}
        AND (older.delegated_from_environment_id IS NULL OR older.delegated_from_thread_id IS NULL${
          delegatedFromEnvironmentIds === undefined || delegatedFromEnvironmentIds.length === 0
            ? sql``
            : sql` OR older.delegated_from_environment_id IN ${sql.in(delegatedFromEnvironmentIds)}`
        })`;
      const pageRows =
        limit === 0
          ? []
          : yield* sql<{ readonly thread_id: string }>`
              WITH older AS (${older})
              SELECT older.thread_id FROM older
              WHERE ${listed}
              ORDER BY older.settled_at DESC, older.thread_id ASC
              LIMIT ${limit}
            `;
      const countRows =
        limit !== 0
          ? []
          : yield* sql<{ readonly project_id: string; readonly count: number }>`
              WITH older AS (${older})
              SELECT older.project_id, COUNT(*) AS count FROM older
              WHERE ${listed}
              GROUP BY older.project_id
            `;
      return {
        threadIds: pageRows.map((row) => ThreadId.make(row.thread_id)),
        counts: countRows.map((row) => ({
          projectId: ProjectId.make(row.project_id),
          count: row.count,
        })),
      };
    }, Effect.mapError(shellSnapshotReadError));

    const getThreadShell: ProjectionStoreV2Shape["getThreadShell"] = Effect.fn(
      "ProjectionStore.getThreadShell",
    )(
      function* (threadId) {
        const pending = yield* ProgressBuffer.view;
        const pendingItemIds = (pending ?? []).flatMap(({ event }) =>
          event.threadId === threadId && event.type === "turn-item.updated"
            ? [event.payload.id]
            : [],
        );
        const [
          threadRows,
          shellItemCountRows,
          providerThreadRows,
          pendingTurnItemRows,
          stored,
          forkRows,
          runRows,
        ] = yield* NodeSqliteClient.atomicReadBatch(sql, [
          selectShellThreadRows(threadId),
          selectShellItemCounts([threadId]),
          selectShellProviderThreadRows([threadId]),
          selectShellPendingTurnItemRows(
            [threadId],
            sql`SELECT run_id FROM orchestration_v2_projection_runs
              WHERE run_id = ${activeShellRunId(sql`${threadId}`)} AND status = 'running'`,
          ),
          selectStoredTurnItems(pendingItemIds),
          selectShellForkRows([threadId]),
          selectShellForkRuns([threadId]),
        ]);
        if (threadRows.length === 0) return null;
        const [shell] = yield* decodeShells({
          threadRows,
          overlay: yield* shellOverlay(threadRows),
          existing: new Set(stored.map((row) => row.turn_item_id)),
          forkRows,
          runRows,
          shellItemCountRows,
          providerThreadRows,
          pendingTurnItemRows,
        });
        return shell ?? null;
      },
      (effect, threadId) =>
        effect.pipe(Effect.mapError((cause) => new ProjectionStoreReadError({ threadId, cause }))),
    );

    const getCheckpointScopeCwds: ProjectionStoreV2Shape["getCheckpointScopeCwds"] = () =>
      sql<{ readonly thread_id: ThreadId; readonly cwd: string }>`
        SELECT thread_id, json_extract(payload_json, '$.cwd') AS cwd
        FROM orchestration_v2_projection_checkpoint_scopes
      `.pipe(
        Effect.map((rows) => Map.groupBy(rows, (row) => row.thread_id)),
        Effect.mapError(shellSnapshotReadError),
      );

    const getRestoreIsolationThreads = Effect.fn("ProjectionStore.getRestoreIsolationThreads")(
      function* (threadId: ThreadId, worktreePath: string) {
        const { rows, peerRows } = yield* sql.withTransaction(
          Effect.gen(function* () {
            const rows = yield* sql<{
              readonly thread_id: string;
              readonly worktree_path: unknown;
            }>`
              SELECT t.thread_id, t.project_id,
                json_extract(t.payload_json, '$.worktreePath') AS worktree_path,
                json_extract(t.payload_json, '$.lineage.parentThreadId') AS parent_thread_id,
                json_extract(t.payload_json, '$.lineage.relationshipToParent') AS relationship_to_parent
              FROM orchestration_v2_projection_threads t
              WHERE t.deleted_at IS NULL
              ORDER BY t.archived_at IS NOT NULL, t.updated_at ASC, t.thread_id ASC
            `;
            const peerIds = rows
              .filter((row) => row.worktree_path === worktreePath && row.thread_id !== threadId)
              .map((row) => ThreadId.make(row.thread_id));
            const peerRows =
              peerIds.length === 0
                ? null
                : yield* readShellRows(
                    yield* selectShellThreadRows(undefined, { threadIds: peerIds }),
                  );
            return { rows, peerRows };
          }),
        );
        const threads = (yield* decodeRestoreIsolationThreadRows(rows)).map(
          (row): RestoreIsolationThread => ({
            id: row.thread_id,
            projectId: row.project_id,
            worktreePath: row.worktree_path,
            lineage: {
              parentThreadId: row.parent_thread_id,
              relationshipToParent: row.relationship_to_parent,
            },
          }),
        );
        return { threads, peers: yield* decodeShells(peerRows) };
      },
      Effect.mapError(shellSnapshotReadError),
    );

    const beforeRead = (id?: ThreadId) =>
      ProgressBuffer.flush(sql, id).pipe(
        Effect.mapError(
          (cause) =>
            new ProjectionStoreReadError({ threadId: id ?? ThreadId.make("thread:all"), cause }),
        ),
      );
    // New projection reads flush by default. Exempt only reads of unrelated tables,
    // or reads that merge a captured view inside their read transaction.
    const readOnReader =
      <Args extends ReadonlyArray<unknown>, A, E, R>(
        method: (...args: Args) => Effect.Effect<A, E, R>,
      ) =>
      (...args: Args) =>
        beforeRead().pipe(Effect.andThen(method(...args).pipe(NodeSqliteClient.readOnly)));
    const readThread =
      <
        First extends ThreadId | { readonly threadId: ThreadId },
        Args extends ReadonlyArray<unknown>,
        A,
        E,
        R,
      >(
        method: (first: First, ...args: Args) => Effect.Effect<A, E, R>,
      ) =>
      (first: First, ...args: Args) =>
        beforeRead(typeof first === "string" ? first : first.threadId).pipe(
          Effect.andThen(method(first, ...args).pipe(NodeSqliteClient.readOnly)),
        );
    const independent =
      <Args extends ReadonlyArray<unknown>, A, E, R>(
        method: (...args: Args) => Effect.Effect<A, E, R>,
      ) =>
      (...args: Args) =>
        method(...args).pipe(NodeSqliteClient.readOnly);
    const shellRead =
      <Args extends ReadonlyArray<unknown>, A, E, R>(
        method: (...args: Args) => Effect.Effect<A, E, R>,
      ) =>
      (...args: Args) =>
        method(...args).pipe(NodeSqliteClient.readOnly, ProgressBuffer.capture(sql));

    return {
      apply: (event) => apply(event),
      saveProgress: Effect.fnUntraced(
        function* (events) {
          const writes: Array<Statement.Statement<unknown>> = [];
          const touches = new Map<ThreadId, OrchestrationV2StoredEvent>();
          for (const stored of events) {
            touches.set(stored.event.threadId, stored);
            if (stored.event.type !== "node.updated")
              yield* apply(stored.event, writes, undefined, undefined, true);
          }
          for (const { event } of events) {
            if (event.type === "node.updated")
              yield* apply(event, writes, undefined, undefined, true);
          }
          for (const [id, { event, sequence }] of touches) {
            writes.push(sql`UPDATE orchestration_v2_projection_threads SET last_sequence = ${sequence},
            updated_at = ${DateTime.formatIso(event.occurredAt)} WHERE thread_id = ${id}`);
          }
          yield* sql.batch(writes);
        },
        Effect.mapError(
          (cause) => new ProjectionStoreApplyEventError({ eventType: "progress", cause }),
        ),
      ),
      prepareProgress: Effect.fnUntraced(function* (event, payloadJson, sequence) {
        const writes: Array<Statement.Statement<unknown>> = [];
        yield* apply(event, writes, sequence, payloadJson);
        return writes;
      }),
      applyStoredEvents,
      getAgentAwarenessSnapshot: shellRead(getAgentAwarenessSnapshot),
      getShellSnapshot: shellRead(getShellSnapshot),
      getLiveSessionCwds: independent(getLiveSessionCwds),
      getPullRequestSnapshot: shellRead(getPullRequestSnapshot),
      hasOtherProjectFolderRun: independent(hasOtherProjectFolderRun),
      getPendingHandoffSnapshot: shellRead(getPendingHandoffSnapshot),
      getPendingGuestSnapshot: shellRead(getPendingGuestSnapshot),
      listActiveSubagentThreadIds: independent(listActiveSubagentThreadIds),
      countThreads: independent(countThreads),
      findWelcomeThreadId: independent(findWelcomeThreadId),
      listActiveShellIndex: independent(listActiveShellIndex),
      listActiveThreads: shellRead(listActiveThreads),
      listActiveThreadPage: shellRead(listActiveThreadPage),
      readShellSnapshot: shellRead(readShellSnapshot),
      listOlderSettledThreads: shellRead(listOlderSettledThreads),
      getThreadShell: shellRead(getThreadShell),
      hasProviderThread: independent(hasProviderThread),
      findGuestShareThreadId: independent(findGuestShareThreadId),
      listGuestShares: independent(listGuestShares),
      getThread: independent(getThread),
      findThread: independent(findThread),
      getSettlementCandidates: (id) =>
        beforeRead(id).pipe(
          Effect.andThen(getSettlementCandidates(id).pipe(NodeSqliteClient.readOnly)),
        ),
      getThreadsWithPullRequests: independent(getThreadsWithPullRequests),
      getThreadTitles: independent(getThreadTitles),
      getThreadLinkMetadata: independent(getThreadLinkMetadata),
      getThreadWorktreePaths: independent(getThreadWorktreePaths),
      getWorktreeUse: shellRead(getWorktreeUse),
      getOpenRemoteDelegatedTasks: getOpenRemoteDelegatedTasks.pipe(NodeSqliteClient.readOnly),
      listThreadsDelegatedFrom: independent(listThreadsDelegatedFrom),
      findRecordedRemoteChildren: independent(findRecordedRemoteChildren),
      hasRecoveredDelegationClaims: independent(hasRecoveredDelegationClaims),
      markDelegationClaimsRecovered,
      getThreadProjection: readThread(getThreadProjection),
      getTurnStartContext: readThread(getTurnStartContext),
      getHandoffItems: readThread(getHandoffItems),
      getBoundedHandoffItems: readThread(getBoundedHandoffItems),
      getPullRequestThreadContext: readThread(getPullRequestThreadContext),
      sumTurnStartHistory: readThread(sumTurnStartHistory),
      getTurnStartHistory: readThread(getTurnStartHistory),
      getNodeErrorItems: readThread(getNodeErrorItems),
      getProviderSwitchHistory: readThread(getProviderSwitchHistory),
      getTurnItemTail: readThread(getTurnItemTail),
      getInheritedBackgroundTurnItems: readThread(getInheritedBackgroundTurnItems),
      getRuntimeRecoveryProjection: readThread(getRuntimeRecoveryProjection),
      getRunningTurnContext: readThread(getRunningTurnContext),
      getThreadProviderContext: independent(getThreadProviderContext),
      getRuntimeResponseContext: readThread(getRuntimeResponseContext),
      getCheckpointContext: readThread(getCheckpointContext),
      getCheckpointScopeCwds: independent(getCheckpointScopeCwds),
      getRestoreIsolationThreads: shellRead(getRestoreIsolationThreads),
      getCheckpointRefresh: readThread(getCheckpointRefresh),
      getCheckpointCaptureContext: readThread(getCheckpointCaptureContext),
      getCheckpointRollbackContext: readThread(getCheckpointRollbackContext),
      getRunMessage: readThread(getRunMessage),
      getDelegatedChildControls: readThread(getDelegatedChildControls),
      getRun: independent(getRun),
      hasRunForDelegatedTask: independent(hasRunForDelegatedTask),
      canStartQueuedRun: independent(canStartQueuedRun),
      getHeldQueuedRuns: independent(getHeldQueuedRuns),
      getPendingNativeRequests: readThread(getPendingNativeRequests),
      hasUnpairedRunInterruptRequest: independent(hasUnpairedRunInterruptRequest),
      hasRunInterruptRequest: independent(hasRunInterruptRequest),
      getRunProviderRecords: shellRead(getRunProviderRecords),
      getRunCardRecords: readThread(getRunCardRecords),
      isNodeStored: readThread(isNodeStored),
      getMessageCount: readThread(getMessageCount),
      hasMessages: readThread(hasMessages),
      getTranscriptByteFloor: readThread(getTranscriptByteFloor),
      getRunCount: independent(getRunCount),
      listAppOwnedChildThreadIds: independent(listAppOwnedChildThreadIds),
      listIdleAppOwnedChildThreadIds: readThread(listIdleAppOwnedChildThreadIds),
      findAppOwnedTaskThreadId: independent(findAppOwnedTaskThreadId),
      listLiveNestedThreads: readThread(listLiveNestedThreads),
      hasPendingDelegatedCompletion: independent(hasPendingDelegatedCompletion),
      getNextTurnItemOrdinal: readThread(getNextTurnItemOrdinal),
      getTurnItem: (input) =>
        withPending(input.threadId, getTurnItem(input), (value, pending) => {
          for (const { event } of pending)
            if (event.type === "turn-item.updated" && event.payload.id === input.itemId)
              return event.payload;
          return value;
        }).pipe(NodeSqliteClient.readOnly, ProgressBuffer.capture(sql, input.threadId)),
      getMessagesById: (id, ids) =>
        withPending(id, getMessagesById(id, ids), (messages, pending) => {
          for (const { event } of pending)
            if (event.type === "message.updated" && ids.includes(event.payload.id))
              messages.set(event.payload.id, event.payload);
          return messages;
        }).pipe(NodeSqliteClient.readOnly, ProgressBuffer.capture(sql, id)),
      getProviderWakeUpIds: readThread(getProviderWakeUpIds),
      getForkSourceRunIds: independent(getForkSourceRunIds),
      getThreadRecords: (threadId, fields, filter) => {
        const progress =
          fields.some(
            (field) =>
              field === "nodes" ||
              (field === "messages" && (filter?.messageRoles?.includes("assistant") ?? true)) ||
              (field === "turnItems" &&
                (filter?.turnItemTypes?.some((type) => isStepNodeItem({ type })) ?? true)),
          ) ||
          filter?.stopRunIds !== undefined ||
          filter?.latestProviderTurnUsageOnly === true ||
          filter?.forkSource !== undefined ||
          filter?.runForMessageId !== undefined;
        const read = getThreadRecords(threadId, fields, filter).pipe(NodeSqliteClient.readOnly);
        return progress
          ? beforeRead(threadId).pipe(Effect.andThen(read))
          : fields.some((field) => field === "providerTurns")
            ? read.pipe(ProgressBuffer.capture(sql, threadId))
            : read;
      },
      getRuntimeRequest: independent(getRuntimeRequest),
      getPlan: independent(getPlan),
      getProviderControlContext: independent(getProviderControlContext),
      getLimitRecoveryCandidates: readOnReader(getLimitRecoveryCandidates),
      getLimitRecoveryWakeAt: readOnReader(getLimitRecoveryWakeAt),
      getRecoveryThreadIds: readOnReader(getRecoveryThreadIds),
      endDeletedThreadProviderWork,
      getUnreadableThreadIds: readOnReader(getUnreadableThreadIds),
      getThreadSnapshot: readThread(getThreadSnapshot),
      getThreadSnapshotWindow: readThread(getThreadSnapshotWindow),
      getTimelinePage: readThread(getTimelinePage),
      getThreadHistoryPage: readThread(getThreadHistoryPage),
      searchThread,
      searchThreadStream,
      getThreadAttachmentIds: readThread(getThreadAttachmentIds),
      isRunShownByLiveFork: independent(isRunShownByLiveFork),
    } satisfies ProjectionStoreV2Shape;
  }),
);
