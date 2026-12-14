import { recordFixClaim } from "../failures/contracts.ts";
import { freezeTurnIdentities } from "../failures/turnIdentity.ts";
import { threadWork } from "@t3tools/contracts/orchestrationV2";
import { AgentSessionSource } from "@t3tools/contracts/agentSessions";
import { CODEX_WORKSPACE_ROUTING_FAILURE_CODE } from "../provider/CodexWorkspaceRouting.ts";
import {
  CheckpointId,
  CheckpointScopeId,
  EnvironmentId,
  type GuestShareId,
  MessageId,
  NodeId,
  type PlanId,
  ProjectId,
  type ProviderThreadId,
  type ProviderTurnId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  isReadOnlyGuestShare,
  pendingGuestMessageCount,
  type ThreadGuestShare,
} from "@t3tools/contracts/guestShare";
import { AutoRoutingConstraints, ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  applyOrchestrationV2ThreadVisit,
  AUTH_REFRESH_FAILED_FAILURE_CODE,
  AUTHENTICATION_FAILED_FAILURE_CODE,
  countOlderSettledFolders,
  IDLE_COMPACTION_TEXT,
  idleCompactionOf,
  isQueuedProviderThreadPlaceholder,
  type OrchestrationV2AppThread,
  type OrchestrationV2OrganizeAfterRun,
  OrchestrationV2AppThreadJson as OrchestrationV2AppThreadJsonSchema,
  type OrchestrationV2Checkpoint,
  OrchestrationV2CheckpointJson as OrchestrationV2CheckpointJsonSchema,
  type OrchestrationV2CheckpointScope,
  OrchestrationV2CheckpointScopeJson as OrchestrationV2CheckpointScopeJsonSchema,
  OrchestrationV2ContextHandoffJson as OrchestrationV2ContextHandoffJsonSchema,
  type OrchestrationV2ContextTransfer,
  OrchestrationV2ContextTransferJson as OrchestrationV2ContextTransferJsonSchema,
  type OrchestrationV2ConversationMessage,
  OrchestrationV2ConversationMessageJson as OrchestrationV2ConversationMessageJsonSchema,
  type OrchestrationV2DomainEvent,
  OrchestrationV2PushWatch,
  type OrchestrationV2ExecutionNode,
  OrchestrationV2ExecutionNodeJson as OrchestrationV2ExecutionNodeJsonSchema,
  type OrchestrationV2OlderSettledCount,
  type OrchestrationV2OlderSettledCursor,
  type OrchestrationV2OlderSettledFolderCount,
  type OrchestrationV2PendingRuntimeRequestSummary,
  type OrchestrationV2PlanArtifact,
  OrchestrationV2PlanArtifact as OrchestrationV2PlanArtifactSchema,
  type OrchestrationV2ProjectedTurnItem,
  OrchestrationV2ProviderSessionJson as OrchestrationV2ProviderSessionJsonSchema,
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2ProviderThread,
  OrchestrationV2ProviderThreadJson as OrchestrationV2ProviderThreadJsonSchema,
  type OrchestrationV2ProviderTurn,
  OrchestrationV2ProviderTurnJson as OrchestrationV2ProviderTurnJsonSchema,
  type OrchestrationV2Run,
  type OrchestrationV2RunOutput,
  OrchestrationV2RunAttemptJson as OrchestrationV2RunAttemptJsonSchema,
  OrchestrationV2RunJson as OrchestrationV2RunJsonSchema,
  type OrchestrationV2RuntimeRequest,
  OrchestrationV2RuntimeRequestJson as OrchestrationV2RuntimeRequestJsonSchema,
  orchestrationV2RuntimeRequestUpdateApplies,
  orchestrationV2RunWorkStartedAt,
  type OrchestrationV2SearchThreadInput,
  type OrchestrationV2SearchThreadResult,
  type OrchestrationV2ShellThreadStatus,
  type OrchestrationV2Subagent,
  OrchestrationV2SubagentJson as OrchestrationV2SubagentJsonSchema,
  type OrchestrationV2ThreadHistoryPage,
  type OrchestrationV2ThreadLinkMetadata,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2ThreadShellSnapshot,
  type OrchestrationV2TurnItem,
  OrchestrationV2TurnItemJson as OrchestrationV2TurnItemJsonSchema,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ScheduledTaskSchedule } from "@t3tools/contracts/scheduledTask";
import { threadFolderKeyOf } from "@t3tools/contracts/threadFolders";
import {
  isPullRequestReadyToLand,
  ThreadPullRequestLink,
  type ThreadPullRequestSnapshot,
} from "@t3tools/contracts/threadPullRequest";
import type { ProjectThreadAwarenessV2Input } from "@t3tools/shared/agentAwareness";
import { provenTaskResultReadsSql } from "./taskResultReadEvidence.ts";
import {
  applyThreadPullRequestLinkUpdate,
  threadPullRequestKeyOf,
} from "../sourceControl/threadPullRequests.ts";
import {
  ACP_CATALOG_UNAVAILABLE_FAILURE_DETAIL,
  MODEL_NOT_SUPPORTED_FAILURE_CODE,
} from "@t3tools/provider-core/server/failure";
import { nodePayloadSql, stripNodePayloadColumns } from "./NodePayloadColumns.ts";
import { TURN_ITEM_PAYLOAD_REMOVE_PATHS, turnItemPayloadSql } from "./TurnItemPayloadColumns.ts";
import { projectTurnItemForWire } from "./WireProjection.ts";
import * as Hash from "effect/Hash";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { makeThreadFind } from "./ThreadFind.ts";
import { LANDING_UNIT_MAX_DEPTH, landsInPlace } from "../peer/LandCommand.ts";
import { isNonImplementationThread } from "../peer/ThreadIntent.ts";
import { unsentManualContinuationSource } from "@t3tools/shared/orchestrationV2ManualContinuation";
import {
  isProviderOverloadFailure,
  isUndeliveredFailure,
  latestExecutedRun,
  latestRootProviderFailure,
  NON_WORK_TURN_ITEM_TYPES,
  PROVIDER_OVERLOAD_FAILURE_CODES,
  latestUnheldRun,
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
import { createOrchestrationV2TurnItemVisibility } from "@t3tools/shared/orchestrationV2Timeline";
import {
  deriveBlockedOnThreadWait,
  derivePendingBackgroundWork,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";

import { MCP_APP_OUTPUT_KEY } from "@t3tools/shared/mcpApp";
import {
  AUTH_REFRESH_FAILURE_COOLDOWN_MS,
  CHATGPT_APP_CAP_CODE,
} from "@t3tools/shared/usageLimits";
import { normalizeProjectPathForComparison } from "@t3tools/shared/path";
import { threadHtmlRenderAttachmentIds } from "../attachmentStore.ts";
import { DELEGATED_TASK_MESSAGE_CONDITION } from "./delegatedTaskMessage.ts";
import {
  DEFERRED_COMMAND_MESSAGE_CONDITION,
  JAVASCRIPT_TRIM_WHITESPACE,
} from "./deferredCommandMessage.ts";
import { readableSearchText } from "./messageSearchIndex.ts";
import {
  isFoldableWorkItem,
  isThreadHistoryUserTurn,
  isConversationHistoryItem,
  THREAD_HISTORY_MAX_RAW_TURNS,
  missingInterruptRequests,
  DEFERRED_WORK_ITEM_TYPES,
  decodeThreadHistoryCursor,
  deferWorkHistoryRows,
  findCursorEndIndex,
  selectDeferredWorkPage,
  encodeThreadHistoryCursor,
  olderHistoryPagePolicy,
  selectHistoryPageFromCursor,
  selectRecentTimelineWindow,
  THREAD_HISTORY_PAGE_POLICY,
  THREAD_HISTORY_INLINE_WORK_ITEM_LIMIT,
  THREAD_HISTORY_TURN_SNAPSHOT_ROW_LIMIT,
  type SelectTimelinePageResult,
  type ThreadHistoryPrefix,
} from "./threadHistoryPaging.ts";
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

/** Starts the message id of a run sent to another account after an OAuth refresh failure. */
export const AUTH_REFRESH_FAILOVER_MESSAGE_PREFIX = "auth-refresh-failover:";

/** A thread whose latest run a rejected login stopped. */
export type ProjectionSignedOutCandidate = Pick<
  OrchestrationV2ThreadShell,
  | "id"
  | "projectId"
  | "providerInstanceId"
  | "modelSelection"
  | "archivedAt"
  | "settledOverride"
  | "snoozedUntil"
> & {
  readonly latestRunId: RunId;
  /** The account whose login failed; the thread may point elsewhere since. */
  readonly latestRunProviderInstanceId: ProviderInstanceId | null;
  readonly latestRunCompletedAt: DateTime.Utc;
  /** The message that started the run, which tells a resume the server sent apart. */
  readonly latestRunUserMessageId: MessageId;
  /** The run did work, so the agent saw the message. */
  readonly workDone: boolean;
  /** Failure code of the root error that stopped the run (defaults to authentication_failed). */
  readonly failureCode?: string | null;
  /** Scheduled-task fallbacks configured for the run's scheduled task, if any. */
  readonly fallbackModelSelections?: ReadonlyArray<ModelSelection>;
  /** Whether the stopped run belonged to a scheduled task. */
  readonly scheduled?: boolean;
  /** Refresh-failure failovers in the latest run's continuation chain, itself included, whatever came between. */
  readonly authRefreshFailovers: number;
  /** The run started a fresh session, which a resend keeps. */
  readonly freshContext?: true;
  readonly runtimeMode?: OrchestrationV2ThreadShell["runtimeMode"];
  readonly message: Pick<
    OrchestrationV2ConversationMessage,
    "text" | "context" | "attachments" | "scheduledTaskId"
  >;
};

export type ProjectionRecoveryKind =
  | "queued-runs"
  | "runtime"
  | "restart-hold"
  | "restart-continuations"
  | "subagent-results"
  | "delegated-completions"
  | "unread-steers";

export type ProjectionLimitRecoveryCandidate = Pick<
  OrchestrationV2ThreadShell,
  | "id"
  | "projectId"
  | "providerInstanceId"
  | "modelSelection"
  | "autoRouteOwnerRunId"
  | "status"
  | "lastErrorClass"
  | "latestRunId"
  | "usageLimitResetAt"
  | "archivedAt"
  | "settledOverride"
  | "pendingRuntimeRequest"
  | "latestRunCompletedAt"
  | "updatedAt"
  | "limitRecovery"
  | "snoozedUntil"
> & {
  readonly observationOnly?: true;
  /** The thread's runtime mode, used to filter cross-provider Auto failover targets. */
  readonly runtimeMode?: OrchestrationV2ThreadShell["runtimeMode"];
  /** The account the limited run used; the thread may point elsewhere since. */
  readonly latestRunProviderInstanceId?: ProviderInstanceId | null;
  /** The model the limited run used; an Auto thread may run another one next. */
  readonly latestRunModel?: string | null;
  /** The message that started the limited run, which tells a server resume apart. */
  readonly latestRunUserMessageId?: MessageId | null;
  /** The limited run did work, so resuming it is not repeating a zero-progress failure. */
  readonly latestRunWorkDone?: boolean;
  /** How many server resumes in a row led to the limited run; each one hit a limit again. */
  readonly latestRunResumeDepth?: number;
  /** The person stopped the limited run; its limit can land after the Stop, before anything records it. */
  readonly latestRunStopRequested?: boolean | undefined;
  /**
   * Saved fallback model selections from the scheduled task that started this zero-work run
   * (omitted once any run in the scheduled occurrence's continuation chain has done work).
   */
  readonly scheduledTaskFallbackModelSelections?: ReadonlyArray<ModelSelection>;
  /** What the limited Auto run's task asked Auto for (`getAutoRoutingConstraints`). */
  readonly routingConstraints?: AutoRoutingConstraints;
  /**
   * Set when the provider holds the running attempt until the usage limit resets, instead of
   * stopping it. The thread then reads as running.
   */
  readonly heldAttemptId?: RunAttemptId;
};

/** A `t3_command_run` task without a result yet, with what the update dialogs show of it. */
export interface ProjectionOpenCommandTask {
  readonly parentThreadId: ThreadId;
  readonly taskId: NodeId;
  readonly threadTitle: string;
  /** Set when its thread is archived or deleted, which keeps nothing running. */
  readonly threadClosed: "archived" | "deleted" | null;
  readonly label: string | null;
  readonly command: string;
  /** The folder it runs in, which names the repository a chat at its project's root works on. */
  readonly cwd: string;
  readonly processFinished?: boolean;
}

export interface ProjectionTurnCommandCheckout {
  readonly threadId: ThreadId;
  readonly cwd: string;
}

/** What a thread's recorded commands show of the git commits and pushes it made, and where. */
export interface ProjectionThreadGitWrites {
  /** Newest first, bounded; each output keeps its start and end, where git reports what it wrote. */
  readonly commands: ReadonlyArray<{ readonly input: string; readonly output: string }>;
  /** Where the thread's command tasks ran, whose own output stays in their log files. */
  readonly commandTaskFolders: ReadonlyArray<string>;
}

/**
 * The latest run of a thread that a lost connection or an overloaded provider API stopped, as
 * network recovery reads it.
 */
export interface ProjectionNetworkRecoveryCandidate {
  readonly threadId: ThreadId;
  readonly run: OrchestrationV2Run;
  /** The provider's API was overloaded, so the resume waits for it and not for the network. */
  readonly overloaded: boolean;
  /** When the run's agent last did something; null when it did nothing. */
  readonly lastWorkAt: DateTime.Utc | null;
  /** The run failed before its agent received the message, so it is retried, not continued. */
  readonly undelivered: boolean;
  readonly heldQueue?: boolean;
}

export type ProjectionThreadPullRequests = Pick<
  OrchestrationV2AppThread,
  "id" | "projectId" | "lineage" | "settledOverride" | "settledAt" | "pullRequests"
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
  | "latestUserMessageAt"
  | "status"
  | "activityRunStartedAt"
  | "activityRunStatus"
  | "pendingRuntimeRequest"
  | "pendingBackgroundTasks"
  | "pendingGuestMessageCount"
> &
  Pick<
    OrchestrationV2AppThread,
    "lastSnoozeWakeAt" | "launchedFrom" | "delegatedFrom" | "rollbackFailure"
  > & {
    readonly latestUserAuthoredMessageAt: DateTime.Utc | null;
    /** A person typed a message in a client; imports and server or scheduled prompts do not count. */
    readonly hasPersonWrittenMessage: boolean;
    readonly startedByScheduledTask: boolean;
    readonly hasPendingScheduledWork: boolean;
    /** Any run ever started or reached a status other than queued/cancelled. */
    readonly hasExecutedRun: boolean;
    /** Whether any turn item exists for this thread (EXISTS, not COUNT). */
    readonly hasTurnItems: boolean;
    /** When the newest finished task result still on its way to the agent landed. */
    readonly pendingTaskResultAt?: DateTime.Utc | null;
    /** The parent's worktree, which a subagent or side chat working in it leaves to the parent. */
    readonly parentWorktreePath: string | null;
    /** When the parent's latest task on this child completed with a result. */
    readonly parentResultAt: DateTime.Utc | null;
    /** The parent is deleted, archived or settled, so a subagent settles with it. */
    readonly parentDone: boolean;
    /** Names that result by task and content, since a result can change under the same completedAt. */
    readonly parentResultKey: string | null;
    /** Latest user or MCP agent message; automatic server and provider wakes are excluded. */
    readonly latestResumingMessageAt: DateTime.Utc | null;
    /** An enabled scheduled task will post into this thread again. */
    readonly hasScheduledFollowUp: boolean;
    /** A chat this thread launched is still unsettled, so it still shows among active chats. */
    readonly hasActiveLaunchedChat: boolean;
  };

/** What a subagent's automatic settle saw of its parent's task when it was decided. */
export interface AutoSettleParentExpectation {
  readonly parentResultKey?: string | undefined;
  readonly parentResultAt?: DateTime.Utc | undefined;
}

/**
 * Whether a subagent's automatic settle still matches its parent's task. A settle on a delivered
 * result names that result by its key, its time or both, and each one named must still match; one
 * without a result settles with a parent that is still done, so a reopened parent keeps the child.
 */
export const autoSettleParentHolds = (
  candidate:
    | Pick<ProjectionSettlementCandidate, "parentResultKey" | "parentResultAt" | "parentDone">
    | undefined,
  expected: AutoSettleParentExpectation,
): boolean => {
  if (candidate === undefined) return false;
  const { parentResultKey, parentResultAt } = expected;
  if (parentResultKey === undefined && parentResultAt === undefined) return candidate.parentDone;
  return (
    (parentResultKey === undefined || candidate.parentResultKey === parentResultKey) &&
    (parentResultAt === undefined ||
      (candidate.parentResultAt !== null &&
        DateTime.toEpochMillis(candidate.parentResultAt) ===
          DateTime.toEpochMillis(parentResultAt)))
  );
};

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
  readonly thread: OrchestrationV2AppThread;
  readonly providerThread: OrchestrationV2ProviderThread | undefined;
  readonly providerSession: OrchestrationV2ThreadProjection["providerSessions"][number] | undefined;
  readonly checkpoint: OrchestrationV2Checkpoint | undefined;
  readonly scope: OrchestrationV2CheckpointScope | undefined;
  readonly targetAttempt: (typeof RollbackTargetAttempts.Type)[number] | undefined;
  readonly providerTurns: ReadonlyArray<OrchestrationV2ProviderTurn>;
  readonly rolledBackAttemptIds: ReadonlyArray<RunAttemptId>;
  /** Runs after the target that have left the queue and are not rolled back yet. */
  readonly laterRuns: ReadonlyArray<OrchestrationV2Run>;
  readonly rootNodes: ReadonlyArray<OrchestrationV2ExecutionNode>;
  /** Ready checkpoints of the target scope and of repository scopes that the rollback discards. */
  readonly staleCheckpoints: ReadonlyArray<OrchestrationV2Checkpoint>;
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

export type ProjectionPendingUserInputs = Pick<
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
  "runStatuses",
  "latestRunLimit",
  "turnItemRunId",
  "turnItemRunIds",
  "turnItemNodeIds",
  "turnItemRequestIds",
  "turnItemStatuses",
] as const satisfies ReadonlyArray<keyof ProjectionRecordFilter>;

export interface ProjectionRecordFilter {
  readonly providerThreadIds?: ReadonlyArray<ProviderThreadId>;
  readonly providerTurnIds?: ReadonlyArray<ProviderTurnId>;
  readonly providerTurnAttemptIds?: ReadonlyArray<RunAttemptId>;
  readonly attemptIds?: ReadonlyArray<RunAttemptId>;
  readonly messageRoles?: ReadonlyArray<OrchestrationV2ConversationMessage["role"]>;
  readonly monitorNotificationsOnly?: boolean;
  /** User messages that are monitor notifications or delegated-completion wakes, through their partial index. */
  readonly delegatedTaskMessagesOnly?: true;
  readonly turnItemRunId?: RunId;
  readonly messageIds?: ReadonlyArray<MessageId>;
  readonly messageRunIds?: ReadonlyArray<RunId>;
  readonly turnItemRunIds?: ReadonlyArray<RunId | null>;
  readonly turnItemNodeIds?: ReadonlyArray<NodeId>;
  readonly runIds?: ReadonlyArray<RunId>;
  /** Without `includeLatestRun`, reads through a status index and sorts the matches, so keep it to statuses few runs hold. */
  readonly runStatuses?: ReadonlyArray<OrchestrationV2Run["status"]>;
  /** Keeps the thread's highest-ordinal run even when `runStatuses` excludes it. */
  readonly includeLatestRun?: true;
  /** The thread's N highest-ordinal runs, plus any run `runStatuses` matches. Ignores `includeLatestRun`. */
  readonly latestRunLimit?: number;
  /** Keeps the run `latestExecutedRun` picks even when `runStatuses` excludes it. Ignores `includeLatestRun`. */
  readonly includeLatestExecutedRun?: true;
  readonly providerTurnThreadIds?: ReadonlyArray<ProviderThreadId>;
  /** Only the provider turn whose token usage was updated last. */
  readonly latestProviderTurnUsageOnly?: true;
  readonly runtimeRequestStatuses?: ReadonlyArray<OrchestrationV2RuntimeRequest["status"]>;
  readonly contextTransferStatuses?: ReadonlyArray<OrchestrationV2ContextTransfer["status"]>;
  readonly subagentIds?: ReadonlyArray<NodeId>;
  readonly workflowDeclarationId?: NodeId;
  readonly subagentRunIds?: ReadonlyArray<RunId>;
  readonly subagentChildThreadIds?: ReadonlyArray<ThreadId>;
  /** Only the subagents its delegation named with this `scopeKey`. */
  readonly subagentScopeKey?: string;
  readonly nodeIds?: ReadonlyArray<NodeId>;
  readonly turnItemRequestIds?: ReadonlyArray<RuntimeRequestId>;
  readonly turnItemTypes?: ReadonlyArray<OrchestrationV2TurnItem["type"]>;
  readonly turnItemStatuses?: ReadonlyArray<OrchestrationV2TurnItem["status"]>;
  readonly omitSettledLeafNodes?: boolean;
  /**
   * Skips ended subagents whose completion was acknowledged, delivered or disposed, unless their
   * run is active or `except` names them.
   */
  readonly omitSettledSubagents?: true | { readonly except: ReadonlyArray<NodeId> };
  /**
   * Also skips the provider thread of each subagent that `omitSettledSubagents: true` skips, and
   * with `omitSettledLeafNodes` its node. A provider thread that shares a provider session with
   * the thread stays.
   */
  readonly omitSettledSubagentRecords?: boolean;
  /**
   * For a compacted thread, reads attempts, nodes, messages and provider turns of the recent runs
   * and the runs named here. Turn items are the failed errors of every run and the prompts of the
   * recent, fresh-context and model-switch runs. `turnItemTypes` does not apply. A read without `runs`, or with a run or turn-item
   * filter, keeps its filtered items. Runs stay whole.
   */
  readonly sinceLastCompaction?: {
    readonly keepRunIds: ReadonlyArray<RunId>;
    /** Keeps the run that already holds this message, for a message that is sent again. */
    readonly keepMessageId: MessageId;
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

export interface ProjectionReviewRound {
  readonly part: number;
  readonly round: number;
  /** The reason the round's part was started with, on its first round. */
  readonly newPartReason: string | null;
  readonly answered: boolean;
}

/**
 * A page holds the oldest matches after `afterPosition`, or with `beforePosition`,
 * the newest matches before it. `itemId` ignores both bounds.
 */
export interface ProjectionTimelinePageOptions {
  readonly afterPosition?: number;
  readonly beforePosition?: number;
  readonly itemId?: TurnItemId;
  readonly attachmentId?: string;
  readonly view?: "messages" | "activity";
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
  /**
   * Only the threads sharing this thread's `lineage.rootThreadId`: the root, its forks, and their
   * subagent trees. The thread may be deleted: forks keep a deleted source's root.
   */
  readonly familyOf?: ThreadId;
  readonly worktreePath?: string;
  readonly scopeKey?: string;
  readonly threadIds?: ReadonlyArray<ThreadId>;
}

/** A review task still at work, with the commit and persisted push watch captured at start. */
export interface ActiveReviewTask {
  readonly parentThreadId: ThreadId;
  readonly taskId: NodeId;
  readonly childThreadId: ThreadId;
  readonly head: string;
  readonly pushWatch: OrchestrationV2PushWatch;
}

/** What a shell subscriber's trims read from an active thread, without building its shell. */
export interface ActiveShellIndexEntry extends Pick<
  OrchestrationV2ThreadShell,
  | "id"
  | "projectId"
  | "lineage"
  | "settledOverride"
  | "settledAt"
  | "pinnedAt"
  | "pinOrderKey"
  | "snoozedUntil"
  | "folder"
> {
  /** False only when no run, request, work item, or watch can make the shell live. */
  readonly mayBeLive: boolean;
  /** Whether it delegated a task to a linked environment, whose clients nest that task under it. */
  readonly hasRemoteTasks: boolean;
  /**
   * The chat on this server it was started from: its launcher or forked run, else its lineage
   * parent or root. Null for a root chat and for one delegated from a linked environment.
   */
  readonly localParentThreadId: ThreadId | null;
}

export interface ActiveTurnWorkspace {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  /** Null when the turn works in the project root. */
  readonly worktreePath: string | null;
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
>;

export interface OlderSettledThreadsQuery {
  readonly before: OrchestrationV2OlderSettledCursor;
  readonly projectIds?: ReadonlyArray<ProjectId> | undefined;
  /** A folder name or key, or null for threads in no folder; every thread when absent. */
  readonly folder?: string | null | undefined;
  readonly limit: number;
}

export interface OlderSettledThreadsListing {
  readonly threadIds: ReadonlyArray<ThreadId>;
  /** Only for `limit: 0`. */
  readonly counts: ReadonlyArray<OrchestrationV2OlderSettledCount>;
  /** Only for `limit: 0`. */
  readonly folderCounts: ReadonlyArray<OrchestrationV2OlderSettledFolderCount>;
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
  readonly getThreadHistoryPage: (
    threadId: ThreadId,
    cursor: string,
    throughEntryId?: string,
    conversationOnly?: boolean,
    workMode?: "deferred" | "work",
  ) => Effect.Effect<OrchestrationV2ThreadHistoryPage, ProjectionStoreV2Error>;
  readonly getTimelinePage: (
    threadId: ThreadId,
    options: ProjectionTimelinePageOptions,
  ) => Effect.Effect<ProjectionTimelinePage, ProjectionStoreV2Error>;
  readonly hasStarableMessage: (
    thread: OrchestrationV2AppThread,
    messageId: MessageId,
  ) => Effect.Effect<boolean, ProjectionStoreV2Error>;
  readonly getMessageIdsInRuns: (
    threadId: ThreadId,
    messageIds: ReadonlyArray<MessageId>,
    runIds: ReadonlyArray<RunId>,
  ) => Effect.Effect<ReadonlyArray<MessageId>, ProjectionStoreV2Error>;
  readonly getMessageCount: (threadId: ThreadId) => Effect.Effect<number, ProjectionStoreV2Error>;
  /** Bytes of tool output a transcript export is sure to hold, or 0 when it can fit in `limit`. */
  readonly getTranscriptByteFloor: (
    threadId: ThreadId,
    limit: number,
  ) => Effect.Effect<number, ProjectionStoreV2Error>;
  readonly firstProvenTaskResultRead: (task: OrchestrationV2Subagent) => Effect.Effect<
    {
      readonly runId: RunId;
      readonly at: DateTime.Utc;
      readonly sourceChildRunId?: RunId;
      readonly proofVersion?: 2;
    } | null,
    ProjectionStoreV2Error
  >;
  readonly listActiveCommandCwds: () => Effect.Effect<
    ReadonlyArray<string>,
    ProjectionStoreV2Error
  >;
  readonly getSubagentCount: (threadId: ThreadId) => Effect.Effect<number, ProjectionStoreV2Error>;
  readonly getRunCount: (threadId: ThreadId) => Effect.Effect<number, ProjectionStoreV2Error>;
  /** Child threads of the thread's app-owned tasks, in task order, without decoding the tasks. */
  readonly listAppOwnedChildThreadIds: (
    threadId: ThreadId,
  ) => Effect.Effect<ReadonlyArray<ThreadId>, ProjectionStoreV2Error>;
  readonly hasPendingDelegatedCompletion: (
    childThreadId: ThreadId,
  ) => Effect.Effect<boolean, ProjectionStoreV2Error>;
  /** A project's completed review tasks that recorded a verdict, newest first. */
  readonly listReviewRecords: (input: {
    readonly projectId: ProjectId;
    readonly branch?: string | undefined;
    readonly head?: string | undefined;
    readonly limit: number;
  }) => Effect.Effect<ReadonlyArray<OrchestrationV2Subagent>, ProjectionStoreV2Error>;
  /** The thread's latest review round, and whether a reviewer in it has answered. */
  readonly getLatestReviewRound: (
    threadId: ThreadId,
  ) => Effect.Effect<ProjectionReviewRound | null, ProjectionStoreV2Error>;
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
  readonly getPullRequestSnapshot: (options: {
    readonly threadId?: ThreadId;
    readonly unsettledOnly?: boolean;
  }) => Effect.Effect<
    {
      readonly snapshotSequence: number;
      readonly threads: ReadonlyArray<typeof PullRequestThread.Type>;
    },
    ProjectionStoreV2Error
  >;
  readonly getAgentAwarenessSnapshot: (
    threadId?: ThreadId,
  ) => Effect.Effect<
    { readonly snapshotSequence: number; readonly threads: ReadonlyArray<AgentAwarenessThread> },
    ProjectionStoreV2Error
  >;
  readonly getShellSnapshot: (
    options?: ShellSnapshotOptions,
  ) => Effect.Effect<OrchestrationV2ThreadShellSnapshot, ProjectionStoreV2Error>;
  readonly listActiveSubagentThreadIds: () => Effect.Effect<
    ReadonlyArray<ThreadId>,
    ProjectionStoreV2Error
  >;
  /** Active app-owned review tasks with a local child thread and the HEAD each was asked to review. */
  readonly listActiveReviewTasks: () => Effect.Effect<
    ReadonlyArray<ActiveReviewTask>,
    ProjectionStoreV2Error
  >;
  /** Threads, archived ones included, whose agent asked to settle or archive them when a run ends. */
  readonly listThreadsOrganizingAfterRun: () => Effect.Effect<
    ReadonlyArray<{
      readonly threadId: ThreadId;
      readonly projectId: ProjectId;
      readonly organizeAfterRun: OrchestrationV2OrganizeAfterRun;
    }>,
    ProjectionStoreV2Error
  >;
  /** Claude and Codex sessions owned by this project's threads, deleted ones included. */
  readonly listProjectNativeSessions: (projectId: ProjectId) => Effect.Effect<
    ReadonlyArray<{
      readonly threadId: ThreadId;
      readonly source: AgentSessionSource;
      readonly providerInstanceId: ProviderInstanceId;
      readonly nativeId: string;
    }>,
    ProjectionStoreV2Error
  >;
  /** Threads that are not deleted, archived ones included. */
  readonly countThreads: () => Effect.Effect<number, ProjectionStoreV2Error>;
  /** Every active thread, in shell order. */
  readonly listActiveShellIndex: () => Effect.Effect<
    ReadonlyArray<ActiveShellIndexEntry>,
    ProjectionStoreV2Error
  >;
  /** Every active thread, or one project's. */
  readonly listActiveThreads: (
    projectId?: ProjectId,
  ) => Effect.Effect<ReadonlyArray<ActiveThreadListEntry>, ProjectionStoreV2Error>;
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
  /** The thread whose current guest share has this id. Scans thread rows; only redeem uses it. */
  readonly findGuestShareThreadId: (
    shareId: GuestShareId,
  ) => Effect.Effect<ThreadId | null, ProjectionStoreV2Error>;
  readonly getThread: (
    threadId: ThreadId,
  ) => Effect.Effect<OrchestrationV2AppThread, ProjectionStoreV2Error>;
  /** Like getThread, but a missing thread is null, so an expected miss is not an error span. */
  readonly findThread: (
    threadId: ThreadId,
  ) => Effect.Effect<OrchestrationV2AppThread | null, ProjectionStoreV2Error>;
  readonly getScheduledTaskRecoveryState: (
    taskId: ScheduledTaskId,
    requestedAt: DateTime.Utc,
  ) => Effect.Effect<
    {
      readonly title: string;
      readonly schedule: ScheduledTaskSchedule;
      readonly lastRunAt: string | null;
      readonly scheduledFor: string | null;
    } | null,
    ProjectionStoreV2Error
  >;
  /**
   * With `waiting`, also stops still waiting for a reset ahead, whatever their recovery choice, and
   * running turns the provider holds until one: account switching and reset credits can continue
   * them before it. The caller skips the ones the person stopped or cancelled.
   */
  readonly getLimitRecoveryCandidates: (options: {
    readonly now: DateTime.Utc;
    readonly autoResume: boolean;
    readonly snooze: boolean;
    readonly waiting?: boolean;
    readonly observeStops?: boolean;
    /** Check only this thread's failed turn before starting its next queued message. */
    readonly failedThreadId?: ThreadId;
  }) => Effect.Effect<ReadonlyArray<ProjectionLimitRecoveryCandidate>, ProjectionStoreV2Error>;
  /**
   * What the task behind an Auto thread asked Auto for: the constraints `runId` was routed with,
   * else those of the thread's first run, since later turns of the same work record none.
   */
  readonly getAutoRoutingConstraints: (
    threadId: ThreadId,
    runId?: RunId,
  ) => Effect.Effect<AutoRoutingConstraints | undefined, ProjectionStoreV2Error>;
  /** Threads whose latest run failed on a rejected login within `maxAgeMs`. */
  readonly getSignedOutCandidates: (options: {
    readonly now: DateTime.Utc;
    readonly maxAgeMs: number;
  }) => Effect.Effect<ReadonlyArray<ProjectionSignedOutCandidate>, ProjectionStoreV2Error>;
  /**
   * Usage refusals that can still hold an account: a reset still ahead, or an unknown reset within
   * the longest hold (five hours). Work on the account started after the refusal drops it, once it
   * completed or the provider answered it with token usage; for a model-scoped refusal, only work
   * whose model `coversScope`.
   */
  readonly getUsageLimitedProviderInstances: (
    now: DateTime.Utc,
    coversScope: UsageScopeMatcher,
  ) => Effect.Effect<
    ReadonlyMap<ProviderInstanceId, ReadonlyArray<RecordedUsageLimit>>,
    ProjectionStoreV2Error
  >;
  /**
   * Ends the hold of every refusal recorded on the account up to `now`, so its next turn runs. A
   * refusal after `now` holds again.
   */
  readonly liftUsageLimitHolds: (
    instanceId: ProviderInstanceId,
    now: DateTime.Utc,
  ) => Effect.Effect<void, ProjectionStoreV2Error>;
  /**
   * Durably records a usage-limit refusal that did not emit a visible error turn item (for example
   * during transparent in-run failover) so subsequent routing skips the account until reset or lift.
   */
  readonly recordUsageLimitRefusal: (input: {
    readonly providerInstanceId: ProviderInstanceId;
    readonly refusedAt: DateTime.Utc;
    readonly resetAt?: string | null;
    readonly code?: string | null;
    readonly modelScope?: string | null;
  }) => Effect.Effect<void, ProjectionStoreV2Error>;
  /**
   * Epoch ms of the next armed reset or snooze end after `now`, when a waiting thread becomes a
   * candidate. `waiting` counts every snooze end, since a stop may then move to another account.
   */
  readonly getLimitRecoveryWakeAt: (
    now: DateTime.Utc,
    options?: { readonly waiting?: boolean },
  ) => Effect.Effect<number | null, ProjectionStoreV2Error>;
  /**
   * Threads whose latest run a lost connection or an overloaded provider API stopped after
   * `since`, with nothing queued, pending, archived, settled or snoozed that makes resuming them
   * unsafe. Delegated children are left out.
   */
  readonly getNetworkRecoveryCandidates: (options: {
    readonly threadId?: ThreadId;
    readonly now: DateTime.Utc;
    readonly since: DateTime.Utc;
  }) => Effect.Effect<ReadonlyArray<ProjectionNetworkRecoveryCandidate>, ProjectionStoreV2Error>;
  readonly getSettlementCandidates: (
    threadId?: ThreadId,
  ) => Effect.Effect<ReadonlyArray<ProjectionSettlementCandidate>, ProjectionStoreV2Error>;
  /** Whether the thread has any non-queued run whose demandId differs from the given demandId. */
  readonly hasOtherRunDemand: (
    threadId: ThreadId,
    demandId: string,
  ) => Effect.Effect<boolean, ProjectionStoreV2Error>;
  /** Threads an enabled scheduled task will run in again: `hasScheduledFollowUp` on a candidate. */
  readonly getScheduledFollowUpThreadIds: () => Effect.Effect<
    ReadonlyArray<ThreadId>,
    ProjectionStoreV2Error
  >;
  readonly getThreadsWithPullRequests: (
    threadId?: ThreadId,
    options?: { readonly includeArchived?: boolean },
  ) => Effect.Effect<ReadonlyArray<ProjectionThreadPullRequests>, ProjectionStoreV2Error>;
  /** Titles of the given threads that exist, archived ones included. */
  readonly getThreadLinkMetadata: (
    threadIds: ReadonlyArray<ThreadId>,
  ) => Effect.Effect<Record<ThreadId, OrchestrationV2ThreadLinkMetadata>, ProjectionStoreV2Error>;
  readonly getThreadTitles: (
    threadIds: ReadonlyArray<ThreadId>,
  ) => Effect.Effect<Record<ThreadId, string>, ProjectionStoreV2Error>;
  /**
   * Whether another unsettled, visible chat works in this worktree and looks after it. A subagent
   * or side chat in its parent's worktree leaves that to its parent, so it does not count.
   */
  readonly hasOtherLiveWorktreeOwner: (input: {
    readonly threadId: ThreadId;
    readonly worktreePath: string;
    /** Counts only a chat a person wrote in. */
    readonly requiresPersonWritten?: boolean;
  }) => Effect.Effect<boolean, ProjectionStoreV2Error>;
  readonly getThreadWorktreePaths: (options?: {
    readonly includeArchived?: boolean;
  }) => Effect.Effect<
    ReadonlyArray<{ readonly threadId: ThreadId; readonly worktreePath: string }>,
    ProjectionStoreV2Error
  >;
  /** Every thread bound to one checkout, archived ones too, and whether it has a turn underway. */
  readonly getCheckoutThreads: (
    worktreePath: string,
  ) => Effect.Effect<
    ReadonlyArray<{ readonly threadId: ThreadId; readonly turnActive: boolean }>,
    ProjectionStoreV2Error
  >;
  /** Threads with a turn underway. */
  readonly getActiveTurnWorkspaces: () => Effect.Effect<
    ReadonlyArray<ActiveTurnWorkspace>,
    ProjectionStoreV2Error
  >;
  /** Unsettled worktrees and any projected work that can wake their thread. */
  readonly getRepoCapacityWorktrees: () => Effect.Effect<
    ReadonlyArray<{
      readonly threadId: ThreadId;
      readonly projectId: ProjectId;
      readonly revision: string;
      readonly wakeReason: RepoCapacityWakeReason | null;
    }>,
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
  /** Implementation chats with a change ready to land and not landed yet, longest ready first. */
  readonly getThreadsAwaitingLanding: Effect.Effect<
    ReadonlyArray<ThreadId>,
    ProjectionStoreSetupError
  >;
  /**
   * Whether this live implementation chat has a change under way that a reviewer may send it back
   * to: an open, non-draft pull request not merged yet, whatever its checks, or a review since its
   * last landing.
   */
  readonly hasChangeInFlight: (
    threadId: ThreadId,
  ) => Effect.Effect<boolean, ProjectionStoreSetupError>;
  /**
   * Whether any of these threads exists to move finished changes on: a reviewer, or one whose
   * latest started prompt from a person or a schedule came from a schedule exempt as `drain`.
   */
  readonly hasDrainSender: (
    threadIds: ReadonlyArray<ThreadId>,
  ) => Effect.Effect<boolean, ProjectionStoreSetupError>;
  readonly getOpenCommandTasks: Effect.Effect<
    ReadonlyArray<ProjectionOpenCommandTask>,
    ProjectionStoreV2Error
  >;
  /** {@link getOpenCommandTasks} of one thread, read by its index rather than every command. */
  readonly getThreadOpenCommandTasks: (
    threadId: ThreadId,
  ) => Effect.Effect<ReadonlyArray<ProjectionOpenCommandTask>, ProjectionStoreV2Error>;
  /** Where each command a thread's active run started runs, finished or not; one thread's alone when given. */
  readonly getTurnCommandCheckouts: (
    threadId?: ThreadId,
  ) => Effect.Effect<ReadonlyArray<ProjectionTurnCommandCheckout>, ProjectionStoreV2Error>;
  readonly getThreadGitWrites: (
    threadId: ThreadId,
  ) => Effect.Effect<ProjectionThreadGitWrites, ProjectionStoreV2Error>;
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
      | "subagents"
      | "providerSessions"
      | "providerThreads"
      | "providerTurns"
      | "messages"
      | "checkpointScopes"
      | "contextHandoffs"
      | "contextTransfers"
      | "turnItems"
    > & { readonly hasConversation: boolean },
    ProjectionStoreV2Error
  >;
  readonly getTurnStartHistory: (
    threadId: ThreadId,
    runIds?: ReadonlyArray<RunId>,
  ) => Effect.Effect<ReadonlyArray<OrchestrationV2TurnItem>, ProjectionStoreV2Error>;
  readonly getThreadProjection: (
    threadId: ThreadId,
  ) => Effect.Effect<OrchestrationV2ThreadProjection, ProjectionStoreV2Error>;
  readonly getRuntimeRecoveryProjection: (
    threadId: ThreadId,
  ) => Effect.Effect<ProjectionRuntimeRecoveryState, ProjectionStoreV2Error>;
  readonly getPendingNativeUserInputs: (
    threadId: ThreadId,
    providerTurnId: ProviderTurnId,
  ) => Effect.Effect<ProjectionPendingUserInputs, ProjectionStoreV2Error>;
  /** The provider turn's requests still waiting for an answer, oldest first. */
  readonly getPendingProviderTurnRequests: (
    threadId: ThreadId,
    providerTurnId: ProviderTurnId,
  ) => Effect.Effect<
    ReadonlyArray<OrchestrationV2ThreadProjection["runtimeRequests"][number]>,
    ProjectionStoreV2Error
  >;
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
    cardType: "secret_request" | "link_request",
  ) => Effect.Effect<
    ProjectionRecords<
      "runs" | "nodes" | "providerThreads" | "providerTurns" | "attempts" | "turnItems"
    >,
    ProjectionStoreV2Error
  >;
  readonly isNodeStored: (
    node: OrchestrationV2ExecutionNode,
  ) => Effect.Effect<boolean, ProjectionStoreV2Error>;
  /** The runs of a thread that carry lost background work, read without decoding their payloads. */
  readonly getRunsWithLostBackgroundWork: (
    threadId: ThreadId,
  ) => Effect.Effect<
    ReadonlyArray<{ readonly id: RunId; readonly status: OrchestrationV2Run["status"] }>,
    ProjectionStoreV2Error
  >;
  /** The ids the turn items of `runIds` go by, read without decoding their payloads. */
  readonly getRunTurnItemIdentities: (
    threadId: ThreadId,
    runIds: ReadonlyArray<RunId>,
  ) => Effect.Effect<
    ReadonlyArray<{ readonly id: string; readonly nativeId: string | null }>,
    ProjectionStoreV2Error
  >;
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
  readonly getRuntimeResponseContext: (
    threadId: ThreadId,
    requestId: RuntimeRequestId,
  ) => Effect.Effect<ProjectionRuntimeResponseContext, ProjectionStoreV2Error>;
  readonly getCheckpointContext: (
    threadId: ThreadId,
  ) => Effect.Effect<ProjectionCheckpointContext, ProjectionStoreV2Error>;
  readonly getCheckpointCaptureContext: (
    threadId: ThreadId,
    target: { readonly runId: RunId; readonly scopeId: CheckpointScopeId },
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
   * One snapshot: the `windowSize` runs that ended last, unfinished runs, the runs of `taskIds` and
   * their wakes. `runsFloor` is set when older runs were left out; every run that ran after it is
   * in `runs`.
   */
  readonly getDelegatedChildControls: (
    threadId: ThreadId,
    input: { readonly taskIds: ReadonlyArray<NodeId>; readonly windowSize: number },
  ) => Effect.Effect<
    ProjectionRecords<"runs" | "messages" | "subagents" | "providerThreads"> & {
      readonly runsFloor: OrchestrationV2Run | undefined;
    },
    ProjectionStoreV2Error
  >;
  /** The run's opening message, then every user message steered into it, oldest first. */
  readonly getRunUserMessages: (
    threadId: ThreadId,
    runId: RunId,
  ) => Effect.Effect<ReadonlyArray<OrchestrationV2ConversationMessage>, ProjectionStoreV2Error>;
  /** Whether an agent answered a question the run asked, which feeds its words into the run. */
  readonly runHasAgentAnswer: (
    threadId: ThreadId,
    runId: RunId,
  ) => Effect.Effect<boolean, ProjectionStoreV2Error>;
  /** How the thread's first user message reached it: a scheduled task, or another thread's launch. */
  readonly getThreadOrigin: (threadId: ThreadId) => Effect.Effect<
    {
      readonly startedByScheduledTask: boolean;
      readonly launchedByThreadId: ThreadId | null;
    },
    ProjectionStoreV2Error
  >;
  readonly canStartQueuedRun: (
    threadId: ThreadId,
  ) => Effect.Effect<boolean, ProjectionStoreV2Error>;
  /** The thread's held queued runs a later completed run may release; not the repo-cap queue's. */
  readonly getHeldQueuedRuns: (
    threadId: ThreadId,
  ) => Effect.Effect<ReadonlyArray<OrchestrationV2Run>, ProjectionStoreV2Error>;
  /**
   * The runs held for the repository cap, across threads, oldest request first, so the repo-cap
   * queue starts them in the order they were sent.
   */
  readonly getRepoCapHeldRuns: (
    options?: RepoCapHeldRunsPageOptions,
  ) => Effect.Effect<ReadonlyArray<OrchestrationV2Run>, ProjectionStoreV2Error>;
  /** The turns running or waiting on the user on these accounts, in chats not deleted. */
  readonly getRunsUnderwayOn: (
    instanceIds: ReadonlyArray<ProviderInstanceId>,
  ) => Effect.Effect<ReadonlyArray<OrchestrationV2Run>, ProjectionStoreV2Error>;
  /**
   * The automatic starts under memory admission, across threads: the ones still waiting, in the
   * order they began to wait (the earlier request first when several began at once), and whether
   * an admitted one is still on its way to its provider.
   */
  readonly getMemoryAdmissionQueue: () => Effect.Effect<
    {
      readonly waiting: ReadonlyArray<OrchestrationV2Run>;
      readonly admittedStarting: boolean;
    },
    ProjectionStoreV2Error
  >;
  readonly getRecoveryThreadIds: (
    kind: ProjectionRecoveryKind,
    projects?: {
      readonly include?: ReadonlyArray<string>;
      readonly exclude?: ReadonlyArray<string>;
    },
  ) => Effect.Effect<ReadonlyArray<ThreadId>, ProjectionStoreV2Error>;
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
      readonly deferWork?: boolean | undefined;
      readonly anchorItemId?: TurnItemId | undefined;
      readonly anchorThreadId?: ThreadId | undefined;
      readonly requiredRunId?: RunId | undefined;
    },
  ) => Effect.Effect<
    {
      readonly schemaVersion: number;
      readonly snapshotSequence: number;
      readonly projection: OrchestrationV2ThreadProjection;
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

/** What can start an idle thread again by itself; a turn waiting out a usage limit counts as idle. */
type RepoCapacityWakeReason =
  | "usage limit"
  | "queued turn"
  | "active delegate"
  | "watched pull request";

export interface RecordedUsageLimit {
  readonly resetAt: string | null;
  readonly refusedAt: string;
  /** ChatGPT's connected-app cap stopped it, so the plan's own room does not end the hold. */
  readonly appCap?: true;
  /** The refusal happened while spending included Claude API credits, not the subscription plan. */
  readonly apiCredit?: true;
  /** OAuth token refresh failed transiently during session open; cools the account down briefly without signing it out. */
  readonly authRefreshFailure?: true;
  /** The model family the refusal limits, such as `opus`; absent when it limits the whole account. */
  readonly modelScope?: string;
}

/** Whether work on `model` that the account finished or answered shows a `scope` refusal has room. */
export type UsageScopeMatcher = (
  instanceId: ProviderInstanceId,
  scope: string,
  model: string,
) => boolean;

export class ProjectionStoreV2 extends Context.Service<ProjectionStoreV2, ProjectionStoreV2Shape>()(
  "t3/orchestration-v2/ProjectionStore/ProjectionStoreV2",
) {}

// The provider batch owns the writer, so no other write can change these rows before it commits.
export interface ProviderBatchProjection {
  readonly nodeReads: Map<NodeId, string | undefined>;
  /** Thread `updated_at` bumps, written once by `writeThreadTouches` before the batch commits. */
  readonly threadTouches: Map<ThreadId, string>;
}
export class ProviderBatchProjectionState extends Context.Reference<
  ProviderBatchProjection | undefined
>("t3/orchestration-v2/ProjectionStore/ProviderBatchProjectionState", {
  defaultValue: () => undefined,
}) {}

// Runs per projected event or once per batch; the projection or batch commit span traces it.
export const writeThreadTouches = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  touches: ReadonlyMap<ThreadId, string>,
) {
  for (const [threadId, updatedAt] of touches) {
    yield* sql`
      UPDATE orchestration_v2_projection_threads
      SET
        updated_at = ${updatedAt},
        payload_json = json_set(payload_json, '$.updatedAt', ${updatedAt})
      WHERE thread_id = ${threadId}
    `;
  }
});

export const ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION = 2;

// Absent unless set, so shells of the many threads without such a link stay as small as before.
const readOnlyGuestShareField = (
  share: ThreadGuestShare | null | undefined,
  lastRunReadOnly: boolean,
) => (isReadOnlyGuestShare(share) || lastRunReadOnly ? { readOnlyGuestShare: true as const } : {});

/** Keeps only a reset strictly after the refusal time; stale or unparseable resets fall back to a bounded hold. */
function normalizeUsageLimitResetAt(
  resetAt: string | null | undefined,
  refusedAt: DateTime.Utc,
): string | null {
  if (resetAt == null) return null;
  const parsedResetMs = Date.parse(resetAt);
  return Number.isFinite(parsedResetMs) && parsedResetMs > DateTime.toEpochMillis(refusedAt)
    ? resetAt
    : null;
}

function upsertById<T extends { readonly id: string }>(items: ReadonlyArray<T>, next: T): Array<T> {
  const index = items.findIndex((item) => item.id === next.id);
  if (index === -1) {
    return [...items, next];
  }

  const updated = [...items];
  updated[index] = next;
  return updated;
}

/** Adapters resend whole rosters without runs, so a task keeps the run it first appeared under. */
function attributePendingBackgroundTasks(
  next: OrchestrationV2ProviderThread,
  previous: Pick<OrchestrationV2ProviderThread, "pendingBackgroundTasks"> | undefined,
  runId: OrchestrationV2DomainEvent["runId"],
): OrchestrationV2ProviderThread {
  const tasks = next.pendingBackgroundTasks ?? [];
  if (tasks.every((task) => task.runId !== undefined)) return next;
  const known = new Map(
    (previous?.pendingBackgroundTasks ?? []).map((task) => [task.taskId, task.runId]),
  );
  return {
    ...next,
    pendingBackgroundTasks: tasks.map((task) => {
      const owner = task.runId ?? (known.has(task.taskId) ? known.get(task.taskId) : runId);
      return owner === undefined ? task : { ...task, runId: owner };
    }),
  };
}

function upsertProviderTurn(
  turns: ReadonlyArray<OrchestrationV2ProviderTurn>,
  next: OrchestrationV2ProviderTurn,
): Array<OrchestrationV2ProviderTurn> {
  const current = turns.find((turn) => turn.id === next.id);
  return upsertById(turns, {
    ...next,
    ...((next.tokenUsage ?? current?.tokenUsage) === undefined
      ? {}
      : { tokenUsage: next.tokenUsage ?? current?.tokenUsage }),
  });
}

/** Whether a submitted result is for the run's current attempt; older events name none. */
function isForActiveAttempt(run: OrchestrationV2Run, output: OrchestrationV2RunOutput): boolean {
  return output.attemptId === undefined || output.attemptId === run.activeAttemptId;
}

/** A result as the run holds it: marked when it reached a run that had already completed. */
function runOutputAfter(
  status: OrchestrationV2Run["status"],
  output: OrchestrationV2RunOutput,
): OrchestrationV2RunOutput {
  return status === "completed" ? { ...output, afterRunEnded: true } : output;
}

function preserveRunRecordedFields(
  current: OrchestrationV2Run | undefined,
  next: OrchestrationV2Run,
): OrchestrationV2Run {
  if (current === undefined) return next;
  const { output: _copied, ...written } = next;
  return {
    ...written,
    ...(next.delegatedCompletion === undefined && current.delegatedCompletion !== undefined
      ? { delegatedCompletion: current.delegatedCompletion }
      : {}),
    // Only its own event changes it: a run finishes from the snapshot it started with.
    ...(current.restartCancelledBackgroundWork === undefined
      ? {}
      : { restartCancelledBackgroundWork: current.restartCancelledBackgroundWork }),
    ...(next.explicitQueue === undefined && current.explicitQueue !== undefined
      ? { explicitQueue: current.explicitQueue }
      : {}),
    // Only a submission sets the output, and only for its attempt: a lifecycle write carries it as
    // it was when read, and a new attempt owes its own.
    ...(current.output !== undefined && current.activeAttemptId === next.activeAttemptId
      ? { output: current.output }
      : {}),
  };
}

function preserveCompletionDelivery(
  current: OrchestrationV2Subagent | undefined,
  next: OrchestrationV2Subagent,
): OrchestrationV2Subagent {
  if (current === undefined) return next;
  const existingObservation = current.terminalResultObservation;
  const incomingObservation = next.terminalResultObservation;
  const existingUnversionedInferred =
    existingObservation?.sourceChildRunId !== undefined && existingObservation.proofVersion !== 2;
  const preserveExistingObservation =
    existingObservation !== undefined &&
    !(incomingObservation !== undefined && existingUnversionedInferred) &&
    (incomingObservation?.resultFingerprint === undefined ||
      existingObservation.resultFingerprint === incomingObservation.resultFingerprint);
  return {
    ...next,
    ...(next.completionDelivery === undefined && current.completionDelivery !== undefined
      ? { completionDelivery: current.completionDelivery }
      : {}),
    ...(preserveExistingObservation ? { terminalResultObservation: existingObservation } : {}),
  };
}

export function emptyProjection(
  event: Extract<OrchestrationV2DomainEvent, { readonly type: "thread.created" }>,
): OrchestrationV2ThreadProjection {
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
  const base = {
    ...projection,
    thread: {
      ...projection.thread,
      updatedAt: event.occurredAt,
    },
    updatedAt: event.occurredAt,
  };

  switch (event.type) {
    case "thread.message-stars-updated":
      return { ...projection, thread: { ...projection.thread, starredMessageIds: event.payload } };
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
        thread: { ...event.payload, starredMessageIds: projection.thread.starredMessageIds },
      };
    // Reordering, putting off, and PR refreshes preserve the orchestrator's activity timestamp.
    case "thread.active-reordered":
    case "thread.later-set":
    case "thread.tags-updated":
    case "thread.notification-level-updated":
    case "thread.color-updated":
    case "thread.folder-updated":
    case "thread.artifacts-updated":
    case "thread.pull-request-synced":
    case "thread.issue-synced":
      return {
        ...base,
        thread: { ...event.payload, starredMessageIds: projection.thread.starredMessageIds },
        updatedAt: event.payload.updatedAt,
      };
    case "thread.visited":
    case "thread.marked-unread":
      return {
        ...projection,
        thread: { ...event.payload, starredMessageIds: projection.thread.starredMessageIds },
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
    case "run.delegated-completion-updated":
      return {
        ...base,
        runs: base.runs.map((run) =>
          run.id === event.payload.runId
            ? { ...run, delegatedCompletion: event.payload.delegatedCompletion }
            : run,
        ),
      };
    case "run.output-submitted":
      return {
        ...base,
        runs: base.runs.map((run) =>
          run.id === event.payload.runId && isForActiveAttempt(run, event.payload.output)
            ? { ...run, output: runOutputAfter(run.status, event.payload.output) }
            : run,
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
    case "provider-session.attached":
    case "provider-session.updated":
      return {
        ...base,
        providerSessions: upsertById(base.providerSessions, event.payload),
      };
    case "provider-session.detached":
      return {
        ...base,
        providerSessions: base.providerSessions.filter(
          (session) => session.id !== event.payload.providerSessionId,
        ),
      };
    case "provider-thread.updated":
      return {
        ...base,
        thread:
          event.payload.appThreadId === base.thread.id &&
          !isQueuedProviderThreadPlaceholder(event.payload)
            ? {
                ...base.thread,
                activeProviderThreadId: event.payload.id,
              }
            : base.thread,
        providerThreads: upsertById(base.providerThreads, {
          ...attributePendingBackgroundTasks(
            event.payload,
            base.providerThreads.find((thread) => thread.id === event.payload.id),
            event.runId,
          ),
          pinnedSystemInstructions:
            base.providerThreads.find((providerThread) => providerThread.id === event.payload.id)
              ?.pinnedSystemInstructions ?? null,
        }),
      };
    case "provider-thread.pinned-instructions-set":
      return {
        ...projection,
        providerThreads: projection.providerThreads.map((providerThread) =>
          providerThread.id === event.payload.providerThreadId
            ? {
                ...providerThread,
                pinnedSystemInstructions: { key: event.payload.key, text: event.payload.text },
              }
            : providerThread,
        ),
      };
    case "provider-turn.updated":
      return {
        ...base,
        providerTurns: upsertProviderTurn(base.providerTurns, event.payload),
      };
    case "runtime-request.updated":
      return orchestrationV2RuntimeRequestUpdateApplies(
        base.runtimeRequests.find((request) => request.id === event.payload.id),
        event.payload,
      )
        ? { ...base, runtimeRequests: upsertById(base.runtimeRequests, event.payload) }
        : base;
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
        contextHandoffs: upsertById(base.contextHandoffs, event.payload),
      };
    case "context-transfer.created":
    case "context-transfer.updated":
      return {
        ...base,
        contextTransfers: upsertById(base.contextTransfers, event.payload),
      };
  }
}

interface LandingCandidateRow {
  readonly thread_id: string;
  readonly kind: "link" | "review" | "unreadable";
  /** For a review, its date; null when its recorded time does not parse. */
  readonly since: number | null;
  /** For a review, its recorded time as written. */
  readonly stamp: string | null;
  readonly verdict: string | null;
  readonly part: number | null;
  readonly round: number | null;
  /** For a link, one chat's copy of a pull request link, as JSON. */
  readonly link: string | null;
  readonly on_live_chat: number | null;
  /** Whether PullRequestSyncReactor still refreshes the chat's links. */
  readonly chat_syncs: number | null;
  /** Whether the link is a candidate chat's own. */
  readonly own: number | null;
}

const decodeLandingLink = Schema.decodeUnknownEffect(Schema.fromJsonString(ThreadPullRequestLink));
// SQLite's julianday divides whole milliseconds since the Julian epoch once; the same division keeps
// an ISO date with at most millisecond precision, as the app writes them, equal to it in SQL.
const julianDay = (iso: string) => (Date.parse(iso) + 210_866_760_000_000) / 86_400_000;

interface LandingCopy {
  readonly link: ThreadPullRequestLink;
  readonly snapshot: ThreadPullRequestSnapshot;
  readonly upForMerge: boolean;
  readonly synced: number;
  /** When a sync last found it not up for merge, kept after it recovers. */
  readonly blocked: number | null;
  readonly since: number;
  /** When a merged pull request landed: its merge, else the sync that found it merged. */
  readonly merged: number | null;
  readonly threadId: string;
  readonly onLiveChat: boolean;
  /** Whether PullRequestSyncReactor still refreshes it, so its failure still holds. */
  readonly syncs: boolean;
  readonly own: boolean;
}

class LandingDateError extends Schema.TaggedError<LandingDateError>()("LandingDateError", {
  date: Schema.String,
}) {}

// IsoDateTime is any string, so a date that does not parse is caught here.
const landingDay = (iso: string) => {
  const day = julianDay(iso);
  return Number.isFinite(day)
    ? Effect.succeed(day)
    : Effect.fail(new LandingDateError({ date: iso }));
};

/** One chat's copy of a pull request link, or its bare link while it has no snapshot. */
const decodeLandingCopy = Effect.fnUntraced(function* (json: string) {
  const link = yield* decodeLandingLink(json);
  const { snapshot } = link;
  if (snapshot === null) return { unsynced: link };
  const linked = yield* landingDay(link.linkedAt);
  const readySince = link.readySince === undefined ? null : yield* landingDay(link.readySince);
  const synced = yield* landingDay(snapshot.syncedAt);
  const copy: Omit<LandingCopy, "threadId" | "onLiveChat" | "syncs" | "own"> = {
    link,
    snapshot,
    upForMerge: isPullRequestReadyToLand(snapshot),
    synced,
    blocked: link.blockedAt === undefined ? null : yield* landingDay(link.blockedAt),
    since: readySince ?? linked,
    merged:
      snapshot.state !== "merged"
        ? null
        : snapshot.mergedAt == null
          ? synced
          : yield* landingDay(snapshot.mergedAt),
  };
  return copy;
});

interface LandingRow {
  readonly thread_id: string;
  readonly command: string;
  readonly at: number | null;
  /** Where the command task started. */
  readonly cwd: string;
  /** The reviewed chat's checkout, or its project's root when it has none of its own. */
  readonly reviewed_checkout: string | null;
}

// The landing script lands the HEAD of the checkout it runs in, so a run counts only when it
// started in the reviewed chat's checkout and moved nowhere else first. A provider's shell records
// neither where nor when a command started, so only the chat's command tasks prove a landing.
const landsReviewedChange = (landing: LandingRow): boolean => {
  if (!landsInPlace(landing.command)) return false;
  return (
    landing.reviewed_checkout !== null &&
    normalizeProjectPathForComparison(landing.cwd) ===
      normalizeProjectPathForComparison(landing.reviewed_checkout)
  );
};

type PayloadRow = {
  readonly payload_json: string;
};

type ShellPendingTurnItemRow = PayloadRow & {
  readonly thread_id: string;
  readonly owning_provider_instance_id: string | null;
};

export type AgentAwarenessThread = ProjectThreadAwarenessV2Input["thread"] &
  Pick<
    OrchestrationV2ThreadShell,
    | "projectId"
    | "creationSource"
    | "latestRunCompletedAt"
    | "archivedAt"
    | "snoozedUntil"
    | "snoozedAt"
    | "pendingGuestMessageCount"
    | "activeRunId"
    | "latestRunId"
    | "hasActionableProposedPlan"
  >;

type ShellThreadRow = {
  readonly fork_run_ids_json: string | null;
  readonly thread_id: string;
  readonly payload_json: string;
  readonly forked_from_run_source_thread_id: string | null;
  readonly worktree_path: string | null;
  readonly latest_run_id: string | null;
  readonly latest_run_status: string | null;
  readonly latest_run_requested_at: string | null;
  readonly latest_run_started_at: string | null;
  readonly latest_run_completed_at: string | null;
  readonly latest_run_model_selection_json: string | null;
  readonly latest_run_stop_requested: number;
  readonly latest_run_background_wake: number;
  readonly queue_held: number;
  readonly last_run_read_only: number | null;
  readonly active_run_id: string | null;
  readonly active_run_status: string | null;
  readonly activity_run_status: string | null;
  readonly activity_run_started_at: string | null;
  readonly activity_run_model_selection_json: string | null;
  readonly last_error: string | null;
  readonly terminal_failure_payload_json: string | null;
  readonly blocking_run_id: string | null;
  readonly blocking_run_requested_at: string | null;
  readonly blocking_run_started_at: string | null;
  readonly blocking_run_completed_at: string | null;
  readonly blocking_run_model_selection_json: string | null;
  readonly blocking_run_stop_requested: number;
  readonly blocking_run_background_wake: number;
  readonly blocking_failure_payload_json: string | null;
  readonly pending_request_payload_json: string | null;
  readonly pending_secret_request_payload_json: string | null;
  readonly pending_link_request_payload_json: string | null;
  readonly latest_user_message_at: string | null;
  readonly latest_user_authored_message_at: string | null;
  readonly scheduled_task_id: string | null;
  readonly has_actionable_proposed_plan: number;
};

type ShellRunRow = {
  readonly thread_id: string;
  readonly run_id: string;
  readonly ordinal: number;
  readonly rolled_back_at: string | null;
};

type ShellRun = {
  readonly ordinal: number;
  readonly rolledBackAt: DateTime.Utc | null;
};

type SettlementThreadRow = Pick<
  ShellThreadRow,
  | "thread_id"
  | "payload_json"
  | "latest_run_id"
  | "latest_run_status"
  | "latest_run_requested_at"
  | "latest_run_started_at"
  | "latest_run_completed_at"
  | "latest_user_message_at"
  | "latest_user_authored_message_at"
> & {
  readonly latest_resuming_message_at: string | null;
  readonly started_by_scheduled_task: number | null;
  readonly has_person_written_message: number;
  readonly has_pending_scheduled_work: number;
  readonly has_executed_run: number;
  readonly has_turn_items: number;
  readonly pending_task_result_at: string | null;
  readonly parent_worktree_path: string | null;
  readonly parent_result_at: string | null;
  readonly parent_done: number;
  readonly parent_result_task_id: string | null;
  readonly parent_result_text: string | null;
};

type ShellRunItemCountRow = {
  readonly thread_id: string;
  readonly run_id: string;
  readonly item_count: number;
};

type ShellItemCountRow = {
  readonly thread_id: string;
  readonly item_count: number;
  readonly runless_item_count: number;
};

const encodeTimelineSources = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Array(Schema.Struct({ threadId: Schema.String, id: Schema.NullOr(Schema.String) })),
  ),
);
const shellIndexLineage = (row: {
  readonly relationship_to_parent: string | null;
  readonly parent_thread_id: string | null;
  readonly root_thread_id: string;
  readonly side_chat: number | null;
}): OrchestrationV2ThreadShell["lineage"] => ({
  parentThreadId: row.parent_thread_id === null ? null : ThreadId.make(row.parent_thread_id),
  relationshipToParent:
    row.relationship_to_parent === "fork" || row.relationship_to_parent === "subagent"
      ? row.relationship_to_parent
      : null,
  rootThreadId: ThreadId.make(row.root_thread_id),
  ...(row.side_chat === null ? {} : { sideChat: row.side_chat === 1 }),
});

const encodeIdList = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));
const encodeFirstReviewAt = Schema.encodeSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Number)),
);
// One page of the later models an account's model-scoped refusals are checked against.
const LATER_MODELS_PAGE = 32;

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
const encodeDelegatedCompletion = Schema.encodeEffect(
  Schema.fromJsonString(OrchestrationV2RunJsonSchema.fields.delegatedCompletion),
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
const encodeProviderThreadPayload = Schema.encodeEffect(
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

const decodeTaskSchedule = Schema.decodeEffect(Schema.fromJsonString(ScheduledTaskSchedule));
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

const forkRunIdsJson = Schema.fromJsonString(Schema.Array(RunId));
const decodeForkRunIds = Schema.decodeUnknownEffect(forkRunIdsJson);
const encodeForkRunIds = Schema.encodeEffect(forkRunIdsJson);

const decodeThreadPayload = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2AppThreadJsonSchema),
);
const decodeRunPayload = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2RunJsonSchema),
);
const decodeRunModelSelection = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2RunJsonSchema.fields.modelSelection),
);
const decodeRunAttemptPayload = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2RunAttemptJsonSchema),
);
const decodeNodePayload = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2ExecutionNodeJsonSchema),
);
const decodeSubagentPayload = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2SubagentJsonSchema),
);
const decodeProviderSessionPayload = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2ProviderSessionJsonSchema),
);
const decodeProviderThreadPayload = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2ProviderThreadJsonSchema),
);
// The pin is written only by provider-thread.pinned-instructions-set, so payload_json never holds it.
export const encodeStoredProviderThreadPayload = (providerThread: OrchestrationV2ProviderThread) =>
  Effect.map(encodeProviderThreadPayload(providerThread), (encodedJson) => {
    const { pinnedSystemInstructions: _pinned, ...payload } = parseEncodedPayload(encodedJson);
    return { payload, payloadJson: JSON.stringify(payload) };
  });
// Shell reads skip the pin columns; adapter-facing reads hydrate the pin from them.
const providerThreadPayloadSql = (alias?: string): string => {
  const prefix = alias === undefined ? "" : `${alias}.`;
  return `CASE WHEN ${prefix}pinned_system_instructions IS NOT NULL AND ${prefix}pinned_system_instructions_key IS NOT NULL AND json_valid(${prefix}payload_json) THEN json_set(${prefix}payload_json, '$.pinnedSystemInstructions', json_object('key', ${prefix}pinned_system_instructions_key, 'text', ${prefix}pinned_system_instructions)) ELSE ${prefix}payload_json END`;
};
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
export const decodeTurnItemPayload = Schema.decodeUnknownEffect(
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
const decodeFallbackModelSelectionsOption = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(ModelSelection)),
);

const decodeAutoRoutingConstraintsOption = Schema.decodeUnknownOption(
  Schema.fromJsonString(AutoRoutingConstraints),
);

const isProjectionStoreThreadNotFoundError = Schema.is(ProjectionStoreThreadNotFoundError);
const isProjectionStoreReadError = Schema.is(ProjectionStoreReadError);

function parseEncodedPayload(json: string): Record<string, unknown> {
  return JSON.parse(json) as Record<string, unknown>;
}

function canonicalPayload(json: string): string {
  return JSON.stringify(
    Object.entries(parseEncodedPayload(json)).toSorted(([a], [b]) => (a < b ? -1 : 1)),
  );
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

// A machine has a few dozen chats; the queue is read a page at a time and only its head starts.
const MEMORY_ADMISSION_QUEUE_LIMIT = 200;
// More turns than a machine runs at once.
const RUNS_UNDERWAY_LIMIT = 200;

/** Deep enough that the recovery backoff has reached its cap. */
const RESUME_DEPTH_LIMIT = 12;

// Busy chats record a few hundred git commits and pushes; older ones are rarely still unlanded.
const GIT_WRITE_COMMANDS_LIMIT = 500;
const GIT_WRITE_OUTPUT_EDGE_CHARS = 16 * 1024;

// Server-emitted workspace setup uses command_execution without a provider turn; it is not agent work.
const WORKSPACE_PREPARATION_INPUT = "Preparing workspace";

/**
 * Items that show a stopped run's agent got something done before it stopped. An assistant message
 * does not: Claude and Antigravity write the API error or refusal that stopped the run as one. Nor
 * do lifecycle items (handoff, compaction, checkpoint, interrupts).
 */
const RECOVERY_WORK_ITEM_TYPES = [
  "reasoning",
  "proposed_plan",
  "todo_list",
  "user_input_request",
  "file_change",
  "command_execution",
  "file_search",
  "web_search",
  "approval_request",
  "subagent",
  "dynamic_tool",
  "thread_created",
] as const satisfies ReadonlyArray<OrchestrationV2TurnItem["type"]>;

/** Sends waiting on the repository cap, across threads; far beyond any real backlog. */
export const REPO_CAP_HELD_RUNS_LIMIT = 500;

export interface RepoCapHeldRunsCursor {
  readonly requestedAt: DateTime.Utc;
  readonly ordinal: number;
  readonly runId: RunId;
}

export interface RepoCapHeldRunsPageOptions {
  readonly after?: RepoCapHeldRunsCursor | undefined;
  readonly limit?: number | undefined;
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
  runs: ReadonlyArray<OrchestrationV2Run>,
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
 * until the user writes in the thread again and so has moved past it.
 */
const waitsOnUser = (
  item: OrchestrationV2TurnItem,
  liveRunIds: ReadonlySet<RunId>,
  latestUserAuthoredMessageAt: DateTime.Utc | null,
) =>
  (item.type === "link_request" && linkCardStillAsks(item, latestUserAuthoredMessageAt)) ||
  (item.type === "secret_request" && item.runId !== null && liveRunIds.has(item.runId));

const linkCardStillAsks = (
  item: OrchestrationV2TurnItem,
  latestUserAuthoredMessageAt: DateTime.Utc | null,
) =>
  latestUserAuthoredMessageAt === null ||
  !DateTime.isGreaterThan(latestUserAuthoredMessageAt, item.startedAt ?? item.updatedAt);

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
  // T3.CodeShip's own idle compactions stay out of the shell unless they fail, so thread lists,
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
    userMessages.find((message) => message.createdBy === "user")?.updatedAt ?? null;
  if (pendingRuntimeRequest === null || pendingRuntimeRequest.kind === "user_input") {
    const waitingCard = secretRequestAsPendingInput(
      projection.turnItems
        .filter(
          (item) =>
            item.status === "waiting" && waitsOnUser(item, liveRunIds, latestUserAuthoredMessageAt),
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
  return {
    createdBy: projection.thread.createdBy,
    creationSource: projection.thread.creationSource,
    id: projection.thread.id,
    projectId: projection.thread.projectId,
    title: projection.thread.title,
    providerInstanceId: projection.thread.providerInstanceId,
    modelSelection: projection.thread.modelSelection,
    ...(projection.thread.autoRouteOwnerRunId
      ? { autoRouteOwnerRunId: projection.thread.autoRouteOwnerRunId }
      : {}),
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
    ...threadWork(projection.thread),
    ...(projection.thread.launchedFrom === undefined
      ? {}
      : { launchedFrom: projection.thread.launchedFrom }),
    latestRunId: latestRun?.id ?? null,
    latestRunRequestedAt: latestRun?.requestedAt ?? null,
    latestRunStartedAt: latestRun?.startedAt ?? null,
    latestRunCompletedAt: latestRun?.completedAt ?? null,
    latestRunStopRequested:
      latestRun != null &&
      projection.turnItems.some(
        (item) => item.runId === latestRun.id && item.type === "run_interrupt_request",
      ),
    latestRunBackgroundWake:
      latestRun != null && isBackgroundWakeRunForShell(latestRun, projection),
    ...(projection.runs.some((run) => run.status === "queued" && run.queueHeld === true)
      ? { queueHeld: true }
      : {}),
    activeRunId: activeRun?.id ?? null,
    blockedOnThreadWait: deriveBlockedOnThreadWait({ activeRun, turnItems: projection.turnItems }),
    activityRunStatus: activityRun?.status ?? null,
    activityRunStartedAt:
      activityRun === null ? null : orchestrationV2RunWorkStartedAt(activityRun),
    latestRunModelSelection: latestRun?.modelSelection ?? null,
    activityRunModelSelection: activityRun?.modelSelection ?? null,
    status: latestRun?.status ?? "idle",
    ...threadErrorSummary(
      latestRootProviderFailure(latestRun, projection.turnItems),
      providerSession?.lastError ?? null,
    ),
    pendingRuntimeRequest,
    pendingGuestMessageCount: pendingGuestMessageCount(projection.thread.guestShare),
    ...readOnlyGuestShareField(
      projection.thread.guestShare,
      latestExecutedRun(projection.runs)?.readOnlyGuestShare === true,
    ),
    // Thread detail owns message bodies. Keeping them out of shell rows makes
    // initial hydration and streaming updates independent of transcript size.
    latestVisibleMessage: null,
    latestUserMessageAt: latestUserMessage?.updatedAt ?? null,
    latestUserAuthoredMessageAt,
    hasActionableProposedPlan: projection.plans.some(
      (plan) => plan.kind === "proposed_plan" && plan.status === "active",
    ),
    pendingBackgroundTasks: [...pendingBackgroundTasks],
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
    settledReason: projection.thread.settledReason ?? null,
    unsettledAt: projection.thread.unsettledAt ?? null,
    snoozedUntil: projection.thread.snoozedUntil ?? null,
    snoozedAt: projection.thread.snoozedAt ?? null,
    pinnedAt: projection.thread.pinnedAt ?? null,

    autoSettleDisabledAt: projection.thread.autoSettleDisabledAt ?? null,
    laterAt: projection.thread.laterAt ?? null,
    pinOrderKey: projection.thread.pinOrderKey ?? null,
    ...(projection.thread.tags?.length ? { tags: projection.thread.tags } : {}),
    notificationLevel: projection.thread.notificationLevel ?? "default",
    color: projection.thread.color ?? null,
    ...(threadFolderKeyOf(projection.thread.folder) === null
      ? {}
      : { folder: projection.thread.folder }),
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

function isSilentRunForShell(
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
  readonly lastRunReadOnly: boolean;
  readonly scheduledTaskId: ScheduledTaskId | null;
  readonly latestRunId: RunId | null;
  readonly latestRunStatus: OrchestrationV2ShellThreadStatus;
  readonly latestRunRequestedAt: DateTime.Utc | null;
  readonly latestRunStartedAt: DateTime.Utc | null;
  readonly latestRunCompletedAt: DateTime.Utc | null;
  readonly latestRunStopRequested: boolean;
  readonly latestRunBackgroundWake: boolean;
  readonly queueHeld: boolean;
  readonly activeRunId: RunId | null;
  readonly blockedOnThreadWait: boolean;
  readonly activityRunStatus: ShellActivityRunStatus | null;
  readonly activityRunStartedAt: DateTime.Utc | null;
  readonly latestRunModelSelection: ModelSelection | null;
  readonly activityRunModelSelection: ModelSelection | null;
  readonly lastError: string | null;
  readonly lastErrorClass: OrchestrationV2ThreadShell["lastErrorClass"];
  readonly lastErrorCode: OrchestrationV2ThreadShell["lastErrorCode"];
  readonly usageLimitResetAt: OrchestrationV2ThreadShell["usageLimitResetAt"];
  readonly pendingRuntimeRequest: OrchestrationV2PendingRuntimeRequestSummary | null;
  readonly latestUserMessageAt: DateTime.Utc | null;
  readonly latestUserAuthoredMessageAt: DateTime.Utc | null;
  readonly hasActionableProposedPlan: boolean;
  readonly pendingBackgroundTasks: OrchestrationV2ThreadShell["pendingBackgroundTasks"];
  readonly providerInstanceHistory: OrchestrationV2ThreadShell["providerInstanceHistory"];
  readonly goal: OrchestrationV2ThreadShell["goal"];
  readonly itemCount: number;
  readonly runlessItemCount: number;
  readonly updatedAt: OrchestrationV2ThreadProjection["updatedAt"];
  readonly runsById: ReadonlyMap<RunId, ShellRun>;
  readonly inheritedRunIds: ReadonlySet<RunId> | null;
  readonly itemCountByRunId: ReadonlyMap<RunId, number>;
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

function itemCountThroughRun(input: {
  readonly state: ShellThreadState;
  readonly runId: RunId;
  readonly forkCreatedAt: DateTime.Utc;
  readonly inheritedRunIds: ReadonlySet<RunId> | null;
}): number {
  const runOrdinal = input.state.runsById.get(input.runId)?.ordinal;
  if (runOrdinal === undefined) {
    return 0;
  }

  let count = input.state.thread.historyOrigin === "v1_import" ? input.state.runlessItemCount : 0;
  for (const [runId, itemCount] of input.state.itemCountByRunId) {
    const itemRun = input.state.runsById.get(runId);
    if (
      itemRun !== undefined &&
      itemRun.ordinal <= runOrdinal &&
      (input.inheritedRunIds?.has(runId) ??
        !isRolledBackBeforeFork(itemRun.rolledBackAt, input.forkCreatedAt))
    ) {
      count += itemCount;
    }
  }
  return count;
}

function shellForkSourceIds(
  rows: ReadonlyArray<{ readonly forked_from_run_source_thread_id: string | null }>,
): ReadonlyArray<ThreadId> {
  return [
    ...new Set(
      rows.flatMap((row) =>
        row.forked_from_run_source_thread_id === null
          ? []
          : [ThreadId.make(row.forked_from_run_source_thread_id)],
      ),
    ),
  ];
}

function visibleItemCountForShell(input: {
  readonly threadId: ThreadId;
  readonly statesByThreadId: ReadonlyMap<ThreadId, ShellThreadState>;
  readonly seenThreadIds?: ReadonlySet<ThreadId>;
}): number {
  const state = input.statesByThreadId.get(input.threadId);
  if (state === undefined) {
    return 0;
  }

  const forkedFrom = inheritedRunFork(state.thread);
  if (forkedFrom === null) {
    return state.itemCount;
  }

  const seenThreadIds = input.seenThreadIds ?? new Set<ThreadId>();
  if (seenThreadIds.has(state.thread.id)) {
    return state.itemCount;
  }

  const sourceState = input.statesByThreadId.get(forkedFrom.threadId);
  if (sourceState === undefined) {
    return state.itemCount;
  }

  const inheritedPrefixCount =
    inheritedRunFork(sourceState.thread) !== null
      ? visibleItemCountForShell({
          threadId: sourceState.thread.id,
          statesByThreadId: input.statesByThreadId,
          seenThreadIds: new Set([...seenThreadIds, state.thread.id]),
        }) - sourceState.itemCount
      : 0;

  return (
    inheritedPrefixCount +
    itemCountThroughRun({
      state: sourceState,
      runId: forkedFrom.runId,
      forkCreatedAt: state.thread.createdAt,
      inheritedRunIds: state.inheritedRunIds,
    }) +
    1 +
    state.itemCount
  );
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
    ...(input.state.thread.autoRouteOwnerRunId
      ? { autoRouteOwnerRunId: input.state.thread.autoRouteOwnerRunId }
      : {}),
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
    ...threadWork(input.state.thread),
    ...(input.state.thread.launchedFrom === undefined
      ? {}
      : { launchedFrom: input.state.thread.launchedFrom }),
    ...(input.state.scheduledTaskId === null
      ? {}
      : { scheduledTaskId: input.state.scheduledTaskId }),
    latestRunId: input.state.latestRunId,
    latestRunRequestedAt: input.state.latestRunRequestedAt,
    latestRunStartedAt: input.state.latestRunStartedAt,
    latestRunCompletedAt: input.state.latestRunCompletedAt,
    latestRunStopRequested: input.state.latestRunStopRequested,
    latestRunBackgroundWake: input.state.latestRunBackgroundWake,
    ...(input.state.queueHeld ? { queueHeld: true } : {}),
    activeRunId: input.state.activeRunId,
    blockedOnThreadWait: input.state.blockedOnThreadWait,
    activityRunStatus: input.state.activityRunStatus,
    activityRunStartedAt: input.state.activityRunStartedAt,
    latestRunModelSelection: input.state.latestRunModelSelection,
    activityRunModelSelection: input.state.activityRunModelSelection,
    status: input.state.latestRunStatus,
    lastError: input.state.lastError,
    lastErrorClass: input.state.lastErrorClass,
    lastErrorCode: input.state.lastErrorCode,
    usageLimitResetAt: input.state.usageLimitResetAt,
    pendingRuntimeRequest: input.state.pendingRuntimeRequest,
    pendingGuestMessageCount: pendingGuestMessageCount(input.state.thread.guestShare),
    ...readOnlyGuestShareField(input.state.thread.guestShare, input.state.lastRunReadOnly),
    latestVisibleMessage: null,
    latestUserMessageAt: input.state.latestUserMessageAt,
    latestUserAuthoredMessageAt: input.state.latestUserAuthoredMessageAt,
    hasActionableProposedPlan: input.state.hasActionableProposedPlan,
    pendingBackgroundTasks: input.state.pendingBackgroundTasks,
    providerInstanceHistory: input.state.providerInstanceHistory,
    goal: input.state.goal,
    itemCount: input.state.itemCount,
    visibleItemCount: input.visibleItemCount,
    createdAt: input.state.thread.createdAt,
    updatedAt: input.state.updatedAt,
    archivedAt: input.state.thread.archivedAt,
    settledOverride: input.state.thread.settledOverride,
    settledAt: input.state.thread.settledAt,
    settledReason: input.state.thread.settledReason ?? null,
    unsettledAt: input.state.thread.unsettledAt ?? null,
    snoozedUntil: input.state.thread.snoozedUntil ?? null,
    snoozedAt: input.state.thread.snoozedAt ?? null,
    pinnedAt: input.state.thread.pinnedAt ?? null,

    autoSettleDisabledAt: input.state.thread.autoSettleDisabledAt ?? null,
    laterAt: input.state.thread.laterAt ?? null,
    pinOrderKey: input.state.thread.pinOrderKey ?? null,
    ...(input.state.thread.tags?.length ? { tags: input.state.thread.tags } : {}),
    notificationLevel: input.state.thread.notificationLevel ?? "default",
    color: input.state.thread.color ?? null,
    ...(threadFolderKeyOf(input.state.thread.folder) === null
      ? {}
      : { folder: input.state.thread.folder }),
    lastVisitedAt: input.state.thread.lastVisitedAt,
    opens: input.state.thread.opens ?? null,
    titleRegeneration: input.state.thread.titleRegeneration ?? null,
    lastTitleRegeneration: input.state.thread.lastTitleRegeneration ?? null,
    limitRecovery: input.state.thread.limitRecovery ?? null,
    deletedAt: input.state.thread.deletedAt,
  };
}

// The thread shell and settlement candidates both read this, so a runless thread's background
// work cannot count in one and not the other.
function pendingBackgroundTasksForThread(input: {
  readonly thread: OrchestrationV2AppThread;
  readonly latestRunId: RunId | null;
  readonly latestRunStatus: OrchestrationV2ShellThreadStatus;
  readonly hasActiveRun: boolean;
  readonly providerThreadsByThreadId: ReadonlyMap<
    ThreadId,
    ReadonlyArray<OrchestrationV2ThreadProjection["providerThreads"][number]>
  >;
  readonly pendingTurnItemsByThreadId: ReadonlyMap<
    ThreadId,
    ReadonlyArray<OrchestrationV2TurnItem>
  >;
}) {
  const { thread, latestRunId, latestRunStatus } = input;
  return derivePendingBackgroundWork({
    latestRun:
      latestRunId === null || latestRunStatus === "idle"
        ? null
        : { id: latestRunId, ordinal: 0, status: latestRunStatus },
    providerThreads: input.providerThreadsByThreadId.get(thread.id) ?? [],
    turnItems: input.pendingTurnItemsByThreadId.get(thread.id) ?? [],
    activeProviderThreadId: thread.activeProviderThreadId,
    hasActiveRun: input.hasActiveRun,
    holdsWorkWithoutRun: latestRunId === null,
    pullRequests: thread.pullRequests,
  });
}

// Dynamic tool output the client renders inline (HTML, MCP apps, viewed images, delegated
// tasks, messages sent to the user), so its work group never defers. Mirrors the LIKE backfill
// in migration 095, where a tool name counts anywhere after the first toolName. Searching from
// that first one once avoids rescanning the payload for every nested toolName.
const INLINE_WORK_OUTPUT = new RegExp(
  `htmlRender|${MCP_APP_OUTPUT_KEY}|"viewedImagePath"|sentMessage`,
  "i",
);
const TOOL_NAME_PREFIX = /"toolName":"/i;
const INLINE_TOOL_NAME = /(?:delegate.task|send.to.user)"/is;

const isInlineWorkOutput = (payloadJson: string) => {
  if (INLINE_WORK_OUTPUT.test(payloadJson)) return true;
  const toolName = TOOL_NAME_PREFIX.exec(payloadJson);
  return (
    toolName !== null &&
    INLINE_TOOL_NAME.test(payloadJson.slice(toolName.index + toolName[0].length))
  );
};

export const layer: Layer.Layer<ProjectionStoreV2, never, SqlClient.SqlClient> = Layer.effect(
  ProjectionStoreV2,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    // SQLite uses the partial conversation index of migration 082 only for this exact predicate.
    const CONVERSATION_INDEX_EXCLUDED_TYPES = sql.literal(
      `(${DEFERRED_WORK_ITEM_TYPES.map((type) => `'${type}'`).join(", ")})`,
    );

    // Other node indexes also start with thread_id. Without this hint SQLite reads a thread's live
    // nodes through one of them and fetches every node of the thread to check its status. The
    // query must filter on the same status list as the index of migration 060.
    const LIVE_NODES_INDEX = sql.literal("INDEXED BY orchestration_v2_projection_nodes_live_idx");

    // An ended task whose completion was acknowledged, delivered or disposed, outside an active run.
    const settledSubagent = (row: Statement.Fragment) => sql`(
      ${row}.status IN ('completed', 'failed', 'cancelled', 'interrupted')
      AND COALESCE(${row}.completion_delivery_state, '') IN ('acknowledged', 'delivered', 'disposed')
      AND NOT EXISTS (
        SELECT 1 FROM orchestration_v2_projection_runs AS run
          INDEXED BY orchestration_v2_projection_runs_run_status_idx
        WHERE run.run_id = ${row}.run_id
          AND run.status IN ('preparing', 'queued', 'starting', 'running', 'waiting')
      )
    )`;

    // The settled index holds every column the check reads, so the settled tasks are dropped
    // there and their rows, each with a full prompt, stay unread.
    const unsettledSubagentRowids = (threadId: ThreadId) => sql`
      SELECT candidate.rowid
      FROM orchestration_v2_projection_subagents AS candidate
        INDEXED BY orchestration_v2_projection_subagents_settled_idx
      WHERE candidate.thread_id = ${threadId}
        AND NOT ${settledSubagent(sql`candidate`)}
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

    // Start from the few owned provider threads; a thread can have a large settled node history.
    const nodesOwningProviderThreads = (threadId: ThreadId) => sql`
      SELECT owner.node_id
      FROM orchestration_v2_projection_provider_threads AS owned
        INDEXED BY orchestration_v2_projection_provider_threads_owner_idx
      CROSS JOIN orchestration_v2_projection_nodes AS owner
        ON owner.node_id = owned.owner_node_id
      WHERE owned.owner_node_id IS NOT NULL AND owner.thread_id = ${threadId}
    `;

    let hasPinnedSystemInstructionsColumnCached = false;
    const hasPinnedSystemInstructionsColumn = Effect.gen(function* () {
      if (hasPinnedSystemInstructionsColumnCached) return true;
      const columns = yield* sql<{ readonly name: string }>`
        PRAGMA table_info(orchestration_v2_projection_provider_threads)
      `;
      if (columns.some((column) => column.name === "pinned_system_instructions_key")) {
        hasPinnedSystemInstructionsColumnCached = true;
        return true;
      }
      return false;
    });
    const selectProviderThreadPayloadSql = (alias?: string) =>
      Effect.map(hasPinnedSystemInstructionsColumn, (hasColumn) =>
        hasColumn
          ? providerThreadPayloadSql(alias)
          : `${alias === undefined ? "" : `${alias}.`}payload_json`,
      );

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
    // Dedicated events own these fields. A lifecycle write can carry a stale snapshot.
    const keepStoredRunField = (payload: Statement.Fragment, path: string) => sql`
      CASE
        WHEN json_type(orchestration_v2_projection_runs.payload_json, ${path}) IS NOT NULL
        THEN json_set(
          ${payload},
          ${path},
          orchestration_v2_projection_runs.payload_json -> ${path}
        )
        ELSE ${payload}
      END
    `;
    // `run.output-submitted` owns the output, and it lasts as long as the attempt that gave it.
    const keepAttemptOutput = (payload: Statement.Fragment) => sql`
      CASE
        WHEN json_type(orchestration_v2_projection_runs.payload_json, '$.output') IS NOT NULL
          AND (orchestration_v2_projection_runs.payload_json ->> '$.activeAttemptId')
            IS (excluded.payload_json ->> '$.activeAttemptId')
        THEN json_set(
          ${payload},
          '$.output',
          orchestration_v2_projection_runs.payload_json -> '$.output'
        )
        ELSE json_remove(${payload}, '$.output')
      END
    `;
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
    };
    type TimelineIndexRow = {
      readonly sourceThreadId: ThreadId;
      readonly sourceItemId: TurnItemId;
      readonly visibility: OrchestrationV2ProjectedTurnItem["visibility"];
      readonly item: TimelineIndexItem;
      readonly synthetic?: OrchestrationV2TurnItem;
    };
    type TimelineIndex = {
      readonly records: ProjectionRecords<"runs" | "attempts">;
      /** The thread and every fork source the index read. */
      readonly threadIds: ReadonlyArray<ThreadId>;
      readonly local: ReadonlyArray<TimelineIndexRow>;
      readonly visible: ReadonlyArray<TimelineIndexRow>;
    };
    // Least recently used first; a few cover clients scrolling side by side without pinning every thread.
    const TIMELINE_INDEX_CACHE_LIMIT = 8;
    const timelineIndexes = new Map<
      string,
      { readonly sequence: number; readonly index: TimelineIndex }
    >();

    const apply: ProjectionStoreV2Shape["apply"] =
      /* This helper runs for individual orchestration events; the enclosing operation owns the span. */
      Effect.fnUntraced(
        function* (event) {
          for (const [key, cached] of timelineIndexes) {
            if (cached.index.threadIds.includes(event.threadId)) timelineIndexes.delete(key);
          }
          const batch = yield* ProviderBatchProjectionState;
          // These rewrite the thread row from what they read, so a deferred bump must land first.
          const rewrittenThreadId = event.type.startsWith("thread.")
            ? event.threadId
            : event.type === "provider-thread.updated"
              ? event.payload.appThreadId
              : null;
          const deferredUpdatedAt =
            rewrittenThreadId === null ? undefined : batch?.threadTouches.get(rewrittenThreadId);
          if (
            batch !== undefined &&
            rewrittenThreadId !== null &&
            deferredUpdatedAt !== undefined
          ) {
            batch.threadTouches.delete(rewrittenThreadId);
            yield* writeThreadTouches(sql, new Map([[rewrittenThreadId, deferredUpdatedAt]]));
          }
          switch (event.type) {
            case "thread.message-stars-updated":
              yield* sql`
                UPDATE orchestration_v2_projection_threads
                SET payload_json = json_set(payload_json, '$.starredMessageIds', json(${encodeIdList(event.payload)}))
                WHERE thread_id = ${event.threadId}
              `;
              break;
            case "thread.pull-request-link-updated": {
              const thread = yield* getThread(event.threadId);
              yield* apply({
                ...event,
                type: "thread.pull-request-synced",
                payload: applyThreadPullRequestLinkUpdate(thread, event.payload),
              });
              break;
            }
            case "thread.visit-recorded": {
              const thread = yield* getThread(event.threadId);
              yield* apply({
                ...event,
                type: "thread.visited",
                payload: applyOrchestrationV2ThreadVisit(thread, event.payload),
              });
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
            case "thread.later-set":
            case "thread.pinned":
            case "thread.unpinned":
            case "thread.pin-reordered":
            case "thread.active-reordered":
            case "thread.tags-updated":
            case "thread.notification-level-updated":
            case "thread.color-updated":
            case "thread.folder-updated":
            case "thread.artifacts-updated":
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
              yield* sql`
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
                payload_json = json_patch(excluded.payload_json, json_object(
                  'starredMessageIds', json_extract(orchestration_v2_projection_threads.payload_json, '$.starredMessageIds')
                ))
            `;
              // EventSink applies committed events serially; retries retain the original membership.
              if (event.type === "thread.created" && event.payload.forkedFrom?.type === "run") {
                const fork = event.payload.forkedFrom;
                yield* sql`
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
                `;
              }
              break;
            }
            case "run.created":
            case "run.updated": {
              const payloadJson = yield* encodeRunPayload(event.payload);
              const payload = parseEncodedPayload(payloadJson);
              yield* sql`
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
                payload_json = ${keepAttemptOutput(
                  keepRecordedRunField(
                    keepStoredRunField(
                      keepRecordedRunField(sql`excluded.payload_json`, "$.delegatedCompletion"),
                      "$.restartCancelledBackgroundWork",
                    ),
                    "$.explicitQueue",
                  ),
                )}
            `;
              break;
            }
            case "run.background-work-cancelled": {
              // Only this field changes, so a concurrent lifecycle write is never regressed.
              const workJson = yield* encodeRestartCancelledBackgroundWork(
                event.payload.restartCancelledBackgroundWork,
              );
              yield* sql`
              UPDATE orchestration_v2_projection_runs
              SET payload_json = json_set(
                payload_json,
                '$.restartCancelledBackgroundWork',
                json(${workJson})
              )
              WHERE run_id = ${event.payload.runId} AND thread_id = ${event.threadId}
            `;
              break;
            }
            case "run.delegated-completion-updated": {
              const cohortJson = yield* encodeDelegatedCompletion(
                event.payload.delegatedCompletion,
              );
              yield* sql`
              UPDATE orchestration_v2_projection_runs
              SET payload_json = json_set(payload_json, '$.delegatedCompletion', json(${cohortJson}))
              WHERE run_id = ${event.payload.runId} AND thread_id = ${event.threadId}
            `;
              break;
            }
            case "run.output-submitted": {
              // Only this field changes, so a concurrent lifecycle write is never regressed.
              const outputJson = yield* encodeRunOutput(
                runOutputAfter("running", event.payload.output),
              );
              const lateJson = yield* encodeRunOutput(
                runOutputAfter("completed", event.payload.output),
              );
              yield* sql`
              UPDATE orchestration_v2_projection_runs
              SET payload_json = json_set(
                payload_json,
                '$.output',
                json(CASE json_extract(payload_json, '$.status')
                  WHEN 'completed' THEN ${lateJson} ELSE ${outputJson} END)
              )
              WHERE run_id = ${event.payload.runId} AND thread_id = ${event.threadId}
                AND (
                  ${event.payload.output.attemptId ?? null} IS NULL
                  OR payload_json ->> '$.activeAttemptId' = ${event.payload.output.attemptId ?? null}
                )
            `;
              break;
            }
            case "run-attempt.created":
            case "run-attempt.updated": {
              const payloadJson = yield* encodeRunAttemptPayload(event.payload);
              yield* sql`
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
            `;
              break;
            }
            case "node.updated": {
              const payloadJson = yield* encodeNodePayload(event.payload);
              const payload = parseEncodedPayload(payloadJson);
              yield* sql`
              INSERT INTO orchestration_v2_projection_nodes (
                node_id,
                thread_id,
                run_id,
                parent_node_id,
                root_node_id,
                kind,
                status,
                provider_thread_id,
                provider_turn_id,
                started_at,
                completed_at,
                payload_json
              )
              VALUES (
                ${event.payload.id},
                ${event.payload.threadId},
                ${event.payload.runId},
                ${event.payload.parentNodeId},
                ${event.payload.rootNodeId},
                ${event.payload.kind},
                ${event.payload.status},
                ${event.payload.providerThreadId},
                ${event.payload.providerTurnId},
                ${nullableStringField(payload, "startedAt")},
                ${nullableStringField(payload, "completedAt")},
                ${stripNodePayloadColumns(payload)}
              )
              ON CONFLICT(node_id)
              DO UPDATE SET
                thread_id = excluded.thread_id,
                run_id = excluded.run_id,
                parent_node_id = excluded.parent_node_id,
                root_node_id = excluded.root_node_id,
                kind = excluded.kind,
                status = excluded.status,
                provider_thread_id = excluded.provider_thread_id,
                provider_turn_id = excluded.provider_turn_id,
                started_at = excluded.started_at,
                completed_at = excluded.completed_at,
                payload_json = excluded.payload_json
            `;
              batch?.nodeReads.set(event.payload.id, payloadJson);
              break;
            }
            case "subagent.updated": {
              const payloadJson = yield* encodeSubagentPayload(event.payload);
              const payload = parseEncodedPayload(payloadJson);
              yield* sql`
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
                  WHEN json_type(orchestration_v2_projection_subagents.payload_json, '$.terminalResultObservation') IS 'object'
                    AND NOT (
                      json_type(excluded.payload_json, '$.terminalResultObservation') IS 'object'
                      AND json_type(orchestration_v2_projection_subagents.payload_json, '$.terminalResultObservation.sourceChildRunId') IS NOT NULL
                      AND COALESCE(json_extract(orchestration_v2_projection_subagents.payload_json, '$.terminalResultObservation.proofVersion'), 0) != 2
                    )
                    AND (
                      json_type(excluded.payload_json, '$.terminalResultObservation.resultFingerprint') IS NOT 'text'
                      OR json_extract(orchestration_v2_projection_subagents.payload_json, '$.terminalResultObservation.resultFingerprint') = json_extract(excluded.payload_json, '$.terminalResultObservation.resultFingerprint')
                    )
                  THEN json_set(
                    CASE
                      WHEN json_type(excluded.payload_json, '$.completionDelivery') IS NULL
                        AND json_type(orchestration_v2_projection_subagents.payload_json, '$.completionDelivery') IS 'object'
                      THEN json_set(
                        excluded.payload_json,
                        '$.completionDelivery',
                        json(json_extract(
                          orchestration_v2_projection_subagents.payload_json,
                          '$.completionDelivery'
                        ))
                      )
                      ELSE excluded.payload_json
                    END,
                    '$.terminalResultObservation',
                    json(json_extract(
                      orchestration_v2_projection_subagents.payload_json,
                      '$.terminalResultObservation'
                    ))
                  )
                  ELSE CASE
                    WHEN json_type(excluded.payload_json, '$.completionDelivery') IS NULL
                      AND json_type(orchestration_v2_projection_subagents.payload_json, '$.completionDelivery') IS 'object'
                    THEN json_set(
                      excluded.payload_json,
                      '$.completionDelivery',
                      json(json_extract(
                        orchestration_v2_projection_subagents.payload_json,
                        '$.completionDelivery'
                      ))
                    )
                    ELSE excluded.payload_json
                  END
                END
            `;
              break;
            }
            case "provider-session.attached":
            case "provider-session.updated": {
              const payloadJson = yield* encodeProviderSessionPayload(event.payload);
              const payload = parseEncodedPayload(payloadJson);
              yield* sql`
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
            `;
              if (event.type === "provider-session.attached") {
                yield* sql`
                INSERT OR IGNORE INTO orchestration_v2_projection_provider_session_bindings (
                  provider_session_id,
                  thread_id
                )
                VALUES (${event.payload.id}, ${event.threadId})
              `;
              }
              break;
            }
            case "provider-session.detached": {
              yield* sql`
              DELETE FROM orchestration_v2_projection_provider_session_bindings
              WHERE provider_session_id = ${event.payload.providerSessionId}
                AND thread_id = ${event.threadId}
            `;
              break;
            }
            case "provider-thread.updated": {
              const existingRows = (event.payload.pendingBackgroundTasks ?? []).some(
                (task) => task.runId === undefined,
              )
                ? yield* sql<PayloadRow>`
                    SELECT payload_json
                    FROM orchestration_v2_projection_provider_threads
                    WHERE provider_thread_id = ${event.payload.id}
                    LIMIT 1
                  `
                : [];
              const existing = existingRows[0];
              const { payload, payloadJson } = yield* encodeStoredProviderThreadPayload(
                attributePendingBackgroundTasks(
                  event.payload,
                  existing === undefined
                    ? undefined
                    : yield* decodeProviderThreadPayload(existing.payload_json),
                  event.runId,
                ),
              );
              yield* sql`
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
            `;
              if (
                event.payload.appThreadId !== null &&
                !isQueuedProviderThreadPlaceholder(event.payload)
              ) {
                const threadRows = yield* sql<PayloadRow>`
                SELECT payload_json
                FROM orchestration_v2_projection_threads
                WHERE thread_id = ${event.payload.appThreadId}
                LIMIT 1
              `;
                const threadRow = threadRows[0];
                if (threadRow !== undefined) {
                  const thread = yield* decodeThreadPayload(threadRow.payload_json);
                  const updatedThread = {
                    ...thread,
                    activeProviderThreadId: event.payload.id,
                    updatedAt: event.payload.updatedAt,
                  };
                  const updatedThreadPayloadJson = yield* encodeThreadPayload(updatedThread);
                  yield* sql`
                  UPDATE orchestration_v2_projection_threads
                  SET
                    active_provider_thread_id = ${event.payload.id},
                    updated_at = ${stringField(parseEncodedPayload(updatedThreadPayloadJson), "updatedAt")},
                    payload_json = ${updatedThreadPayloadJson}
                  WHERE thread_id = ${event.payload.appThreadId}
                `;
                }
              }
              break;
            }
            case "provider-thread.pinned-instructions-set": {
              if (yield* hasPinnedSystemInstructionsColumn) {
                yield* sql`
                UPDATE orchestration_v2_projection_provider_threads
                SET
                  pinned_system_instructions = ${event.payload.text},
                  pinned_system_instructions_key = ${event.payload.key}
                WHERE provider_thread_id = ${event.payload.providerThreadId}
              `;
              }
              break;
            }
            case "provider-turn.updated": {
              const existingRows =
                event.payload.tokenUsage === undefined
                  ? yield* sql<PayloadRow>`
                    SELECT payload_json
                    FROM orchestration_v2_projection_provider_turns
                    WHERE provider_turn_id = ${event.payload.id}
                    LIMIT 1
                  `
                  : [];
              const existing = existingRows[0];
              const providerTurn =
                existing === undefined
                  ? event.payload
                  : upsertProviderTurn(
                      [yield* decodeProviderTurnPayload(existing.payload_json)],
                      event.payload,
                    )[0]!;
              const payloadJson = yield* encodeProviderTurnPayload(providerTurn);
              const payload = parseEncodedPayload(payloadJson);
              yield* sql`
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
              VALUES (
                ${event.payload.id},
                ${event.threadId},
                ${providerTurn.providerThreadId},
                ${providerTurn.nodeId},
                ${providerTurn.runAttemptId},
                ${providerTurn.ordinal},
                ${providerTurn.status},
                ${nullableStringField(payload, "startedAt")},
                ${nullableStringField(payload, "completedAt")},
                ${payloadJson}
              )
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
            `;
              break;
            }
            case "runtime-request.updated": {
              const payloadJson = yield* encodeRuntimeRequestPayload(event.payload);
              const payload = parseEncodedPayload(payloadJson);
              yield* sql`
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
              -- An answered or ended request stays so when its question is asked again.
              WHERE excluded.status <> 'pending'
                OR orchestration_v2_projection_runtime_requests.status = 'pending'
            `;
              break;
            }
            case "message.updated": {
              const payloadJson = yield* encodeMessagePayload(event.payload);
              const createdAt = yield* encodePayloadTimestamp(event.payload.createdAt);
              const updatedAt = yield* encodePayloadTimestamp(event.payload.updatedAt);
              yield* sql`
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
                search_text
              )
              VALUES (
                ${event.payload.id},
                ${event.payload.threadId},
                ${event.payload.runId},
                ${event.payload.nodeId},
                ${event.payload.role},
                ${booleanInt(event.payload.streaming)},
                ${createdAt},
                ${updatedAt},
                ${payloadJson},
                ${readableSearchText(event.payload.text)}
              )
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
                search_text = excluded.search_text
            `;
              if (event.payload.role === "assistant" && !event.payload.streaming) {
                yield* recordFixClaim(sql, event.payload, updatedAt);
              }
              break;
            }
            case "plan.updated": {
              const payloadJson = yield* encodePlanPayload(event.payload);
              yield* sql`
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
                ${payloadJson}
              )
              ON CONFLICT(plan_id)
              DO UPDATE SET
                thread_id = excluded.thread_id,
                run_id = excluded.run_id,
                node_id = excluded.node_id,
                kind = excluded.kind,
                status = excluded.status,
                payload_json = excluded.payload_json
            `;
              break;
            }
            case "turn-item.updated": {
              const itemPayload =
                event.payload.type === "error" &&
                event.payload.status === "failed" &&
                event.payload.failure.class === "usage_limit" &&
                event.payload.failure.resetAt != null &&
                normalizeUsageLimitResetAt(
                  event.payload.failure.resetAt,
                  event.payload.updatedAt,
                ) === null
                  ? { ...event.payload, failure: { ...event.payload.failure, resetAt: null } }
                  : event.payload;
              const payloadJson = yield* encodeTurnItemPayload(itemPayload);
              const updatedAt = yield* encodePayloadTimestamp(itemPayload.updatedAt);
              yield* sql`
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
              VALUES (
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
                CASE WHEN json_valid(${payloadJson}) THEN json_remove(${payloadJson}, ${sql.literal(TURN_ITEM_PAYLOAD_REMOVE_PATHS)}) ELSE ${payloadJson} END,
                ${event.payload.type === "dynamic_tool" && isInlineWorkOutput(payloadJson) ? 1 : 0}
              )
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
              if (itemPayload.type === "error" || itemPayload.status === "failed") {
                yield* freezeTurnIdentities(sql, {
                  item: itemPayload.id,
                  attempt: itemPayload.type === "error" ? itemPayload.retry?.attempt : undefined,
                });
              }
              break;
            }
            case "checkpoint-scope.created": {
              const payloadJson = yield* encodeCheckpointScopePayload(event.payload);
              const payload = parseEncodedPayload(payloadJson);
              yield* sql`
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
            `;
              break;
            }
            case "checkpoint.captured": {
              const payloadJson = yield* encodeCheckpointPayload(event.payload);
              const payload = parseEncodedPayload(payloadJson);
              yield* sql`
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
            `;
              break;
            }
            case "checkpoint.rollback-requested":
              break;
            case "context-handoff.updated": {
              const payloadJson = yield* encodeContextHandoffPayload(event.payload);
              const payload = parseEncodedPayload(payloadJson);
              yield* sql`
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
            `;
              break;
            }
            case "context-transfer.created":
            case "context-transfer.updated": {
              const payloadJson = yield* encodeContextTransferPayload(event.payload);
              const payload = parseEncodedPayload(payloadJson);
              yield* sql`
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
            `;
              break;
            }
          }

          if (
            event.type !== "thread.created" &&
            event.type !== "thread.archived" &&
            event.type !== "thread.unarchived" &&
            event.type !== "thread.deleted" &&
            event.type !== "thread.settled" &&
            event.type !== "thread.unsettled" &&
            event.type !== "thread.snoozed" &&
            event.type !== "thread.unsnoozed" &&
            event.type !== "thread.auto-settle-set" &&
            event.type !== "thread.later-set" &&
            event.type !== "thread.pinned" &&
            event.type !== "thread.unpinned" &&
            event.type !== "thread.pin-reordered" &&
            event.type !== "thread.active-reordered" &&
            event.type !== "thread.tags-updated" &&
            event.type !== "thread.notification-level-updated" &&
            event.type !== "thread.color-updated" &&
            event.type !== "thread.folder-updated" &&
            event.type !== "thread.artifacts-updated" &&
            event.type !== "thread.message-stars-updated" &&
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
            event.type !== "provider-thread.pinned-instructions-set"
          ) {
            const updatedAt = yield* encodeThreadUpdatedAt(event.occurredAt);
            if (batch !== undefined) batch.threadTouches.set(event.threadId, updatedAt);
            else yield* writeThreadTouches(sql, new Map([[event.threadId, updatedAt]]));
          }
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

    // Share selection so counting discarded ancestry preserves payload-read positions.
    const retainedWindowRows = Effect.fn("ProjectionStore.retainedWindowRows")(function* (
      threadId: ThreadId,
      window: ProjectionWindow,
    ) {
      const eligible = sql`
                WITH eligible AS NOT MATERIALIZED (
                  SELECT item.rowid AS item_rowid, item.payload_json, item.ordinal, item.turn_item_id,
                    item.run_id, item.node_id, item.type, item.status, item.inline_work_output,
                    run.status AS run_status,
                    attempt.attempt_id, attempt.status AS attempt_status
                  FROM orchestration_v2_projection_turn_items AS item
                  LEFT JOIN orchestration_v2_projection_runs AS run
                    ON run.run_id = item.run_id
                  LEFT JOIN orchestration_v2_projection_nodes AS node
                    ON ${window.deferWork ? 1 : 0} = 1 AND node.node_id = item.node_id
                  LEFT JOIN orchestration_v2_projection_run_attempts AS attempt
                    ON ${window.deferWork ? 1 : 0} = 1 AND attempt.attempt_id = (
                      SELECT attempt_id FROM orchestration_v2_projection_run_attempts
                      WHERE run_id = item.run_id AND root_node_id = COALESCE(node.root_node_id, item.node_id)
                      ORDER BY attempt_ordinal DESC LIMIT 1
                    )
                  WHERE item.thread_id = ${threadId}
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
                      AND json_extract(item.payload_json, '$.inputIntent') = 'queued_turn'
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
                          AND request.type = 'run_interrupt_request'
                      )
                    )
                )`;
      // Resolve anchors separately: repeated CTE expansion exceeds SQLite's subquery limit.
      const anchors = yield* sql<{ readonly ordinal: number; readonly latest: number | null }>`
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
                    WHERE first_input.run_id = recent_run.run_id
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
                )
                SELECT ordinal, (SELECT MAX(ordinal) FROM user_anchors) AS latest FROM boundary
              `;
      const boundary = anchors[0]!;
      // Folding needs whole segments, so the window would walk every item since the boundary.
      // It stays above the newest `tailRows` rows that are sure to keep their own row. Start at
      // the latest segment start of each run that reaches that point, clamped to it so runless
      // rows below stay in the scan.
      const tailRows = Math.max(window.rowLimit, THREAD_HISTORY_TURN_SNAPSHOT_ROW_LIMIT);
      // The newest rows sure to keep their own row: conversation rows, and every row of the
      // running run, which folds nothing. More of them than a whole turn may hold means the
      // window pages from inside the newest turn with the row limit, so the tail shrinks to
      // that limit. A turn of thousands of rows is then not walked to return the newest few.
      const tailWorkStart = sql<{
        readonly ordinal: number | null;
        readonly long_turn: number;
      }>`
                ${eligible}, live_run AS (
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
                ), visible_tail AS (
                  SELECT ordinal FROM (
                    SELECT ordinal FROM eligible
                    WHERE ordinal >= ${boundary.ordinal}
                      AND type NOT IN ${CONVERSATION_INDEX_EXCLUDED_TYPES}
                    ORDER BY ordinal DESC
                    LIMIT ${tailRows}
                  )
                  UNION
                  SELECT ordinal FROM (
                    SELECT live_item.ordinal
                    FROM orchestration_v2_projection_turn_items AS live_item
                    -- The unary plus keeps this on the run index, whose ordinal order ends
                    -- the walk at the limit.
                    WHERE live_item.run_id = (SELECT run_id FROM live_run)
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
                ), tail AS (
                  SELECT visible_tail.ordinal FROM visible_tail
                  ORDER BY visible_tail.ordinal DESC
                  LIMIT 1 OFFSET (
                    SELECT MAX(CASE WHEN long_turn THEN ${window.rowLimit} ELSE ${tailRows} END, 1) - 1
                    FROM turn
                  )
                ), tail_runs AS (
                  SELECT DISTINCT item.run_id
                  FROM tail CROSS JOIN eligible AS item
                  WHERE item.ordinal >= tail.ordinal AND item.run_id IS NOT NULL
                )
                SELECT MIN(MIN(CASE
                  -- Only a completed run or a superseded attempt folds work, and folding is
                  -- what needs the whole segment. Any other run keeps every row.
                  WHEN (
                    SELECT status FROM orchestration_v2_projection_runs
                    WHERE run_id = tail_runs.run_id
                  ) IS NOT 'completed' AND NOT EXISTS (
                    SELECT 1 FROM orchestration_v2_projection_run_attempts
                    WHERE run_id = tail_runs.run_id AND status = 'superseded'
                  ) THEN tail.ordinal
                  ELSE COALESCE(
                    (
                      SELECT start.ordinal FROM eligible AS start
                      WHERE start.run_id = tail_runs.run_id AND start.type = 'user_message'
                        AND start.ordinal <= tail.ordinal
                      ORDER BY start.ordinal DESC LIMIT 1
                    ),
                    (
                      SELECT MIN(first.ordinal) FROM orchestration_v2_projection_turn_items AS first
                      WHERE first.thread_id = ${threadId} AND first.run_id = tail_runs.run_id
                    ),
                    tail.ordinal
                  )
                END, tail.ordinal)) AS ordinal, (SELECT long_turn FROM turn) AS long_turn
                FROM tail LEFT JOIN tail_runs
              `;
      // A negative or fractional limit makes SQLite's LIMIT disagree with `tailRows`; keep the old start.
      const tail =
        window.deferWork === true &&
        boundary.latest !== null &&
        Number.isSafeInteger(window.rowLimit) &&
        window.rowLimit >= 0
          ? (yield* tailWorkStart)[0]
          : undefined;
      const longTurn = tail?.long_turn === 1;
      const workStart = Math.max(boundary.ordinal, tail?.ordinal ?? 0);
      return sql`
                ${eligible}, blocked_runs AS MATERIALIZED (
                  SELECT DISTINCT run_id FROM orchestration_v2_projection_turn_items
                  WHERE thread_id = ${threadId} AND run_id IS NOT NULL
                    AND ${window.deferWork ? 1 : 0} = 1
                    -- Only a run that can fold asks whether it is blocked. A live run cannot,
                    -- and this check would read every row it ever wrote.
                    AND run_id IN (
                      SELECT run_id FROM eligible
                      WHERE ordinal >= ${workStart} AND run_id IS NOT NULL
                        AND (run_status = 'completed' OR attempt_status = 'superseded')
                    )
                    AND (type IN ('run_interrupt_request', 'run_interrupt_result')
                      OR (type = 'error' AND status = 'failed' AND parent_item_id IS NULL))
                ), work_segments AS (
                  SELECT item_rowid, ordinal, turn_item_id, run_id, type, attempt_id,
                    MAX(CASE WHEN type = 'user_message' THEN ordinal ELSE 0 END)
                      OVER (PARTITION BY run_id ORDER BY ordinal) AS segment,
                    CASE WHEN status = 'completed' AND (run_status = 'completed' OR attempt_status = 'superseded')
                      AND type IN ${sql.in(DEFERRED_WORK_ITEM_TYPES)}
                      AND inline_work_output = 0
                      AND run_id NOT IN (SELECT run_id FROM blocked_runs)
                      THEN 1 ELSE 0 END AS can_defer
                  FROM eligible AS item
                  WHERE ${window.deferWork ? 1 : 0} = 1
                    AND ${boundary.latest === null ? 0 : 1} = 1
                    AND ordinal >= ${workStart}
                ), deferred_work AS (
                  SELECT run_id, segment, attempt_id, MIN(ordinal) AS first_ordinal,
                    MAX(ordinal) AS last_ordinal, COUNT(*) AS item_count
                  FROM work_segments WHERE can_defer = 1
                  GROUP BY run_id, segment, attempt_id HAVING COUNT(*) > ${THREAD_HISTORY_INLINE_WORK_ITEM_LIMIT}
                ), window_items AS NOT MATERIALIZED (
                  SELECT item_rowid, ordinal, turn_item_id, run_id, type
                  FROM eligible WHERE ${window.deferWork ? 1 : 0} = 0
                    OR ${boundary.latest === null ? 1 : 0} = 1
                  UNION ALL
                  SELECT item.item_rowid, item.ordinal, item.turn_item_id, item.run_id, item.type
                  FROM work_segments item LEFT JOIN deferred_work deferred
                    ON deferred.run_id = item.run_id AND deferred.segment = item.segment
                    AND deferred.attempt_id IS item.attempt_id
                  WHERE item.can_defer = 0 OR deferred.run_id IS NULL OR item.ordinal = deferred.first_ordinal
                ), latest_user_turn AS (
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
                  WHERE ordinal >= ${boundary.ordinal}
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
                  WHERE request.run_id IN (
                      SELECT run_id FROM selected
                      WHERE type = 'run_interrupt_result' AND run_id IS NOT NULL
                    )
                    AND request.type = 'run_interrupt_request'
                  UNION
                  SELECT latest.item_rowid, latest.ordinal, latest.turn_item_id
                  FROM (
                    SELECT rowid AS item_rowid, ordinal, turn_item_id
                    FROM orchestration_v2_projection_turn_items
                    WHERE thread_id = ${threadId}
                      AND ${window.anchorItemId ?? null} IS NULL
                      AND ${window.requiredRunId ?? null} IS NULL
                    ORDER BY ordinal DESC, turn_item_id DESC
                    LIMIT 1
                  ) AS latest
                  ORDER BY ordinal ASC, turn_item_id ASC
                )
              `;
    });

    const turnItemMatch = (threadId: ThreadId, filter: ProjectionRecordFilter | undefined) => sql`
      ${threadColumn(filter?.turnItemNodeIds)} = ${threadId}
        ${filter?.turnItemRequestIds === undefined ? sql`` : sql`AND json_extract(payload_json, '$.requestId') IN (SELECT value FROM json_each(${encodeIdList(filter.turnItemRequestIds)}))`}
        ${filter?.turnItemTypes === undefined ? sql`` : sql`AND type IN (SELECT value FROM json_each(${encodeIdList(filter.turnItemTypes)}))`}
        ${filter?.turnItemStatuses === undefined ? sql`` : sql`AND status IN (SELECT value FROM json_each(${encodeIdList(filter.turnItemStatuses)}))`}
        ${filter?.turnItemRunId === undefined ? sql`` : sql`AND run_id = ${filter.turnItemRunId}`}
        ${filter?.turnItemNodeIds === undefined ? sql`` : sql`AND node_id IN (SELECT value FROM json_each(${encodeIdList(filter.turnItemNodeIds)}))`}
        ${filter?.turnItemRunIds === undefined ? sql`` : sql`AND (run_id IN (SELECT value FROM json_each(${encodeIdList(filter.turnItemRunIds.filter((id): id is RunId => id !== null))})) OR (${filter.turnItemRunIds.includes(null) ? 1 : 0} = 1 AND run_id IS NULL))`}
    `;

    // An id filter reads by primary key. `+` keeps SQLite off the thread index, which walks
    // every row of the thread to find the few ids.
    const threadColumn = (ids: ReadonlyArray<unknown> | undefined, column = "thread_id") =>
      sql.literal(ids === undefined ? column : `+${column}`);

    /** The ids of the runs whose records a new message reads. Null when nothing was compacted. */
    const runIdsSinceLastCompaction = Effect.fn("ProjectionStore.runIdsSinceLastCompaction")(
      function* (
        threadId: ThreadId,
        keep: NonNullable<ProjectionRecordFilter["sinceLastCompaction"]>,
      ) {
        // A held queue can run out of ordinal order, so a run that ended after the compaction's
        // run was requested is recent too. Every run row is read anyway, so this scan reads no
        // extra pages.
        const recent = yield* sql<{ readonly run_id: RunId }>`
          WITH compaction AS (
            SELECT run.ordinal, run.requested_at
            FROM orchestration_v2_projection_turn_items AS item
              INDEXED BY orchestration_v2_projection_turn_items_conversation_idx
            INNER JOIN orchestration_v2_projection_runs AS run ON run.run_id = item.run_id
            WHERE item.thread_id = ${threadId}
              AND item.type = 'compaction' AND item.status = 'completed'
              AND item.type NOT IN ${CONVERSATION_INDEX_EXCLUDED_TYPES}
              AND run.status <> 'rolled_back'
            ORDER BY item.ordinal DESC
            LIMIT 1
          )
          SELECT run.run_id
          FROM compaction
          INNER JOIN orchestration_v2_projection_runs AS run ON run.thread_id = ${threadId}
          WHERE run.ordinal >= compaction.ordinal
            OR run.completed_at IS NULL
            OR run.completed_at >= compaction.requested_at
            OR run.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
          UNION
          SELECT message.run_id
          FROM compaction
          INNER JOIN orchestration_v2_projection_messages AS message
            ON message.message_id = ${keep.keepMessageId}
          WHERE message.thread_id = ${threadId} AND message.run_id IS NOT NULL
        `;
        // The compaction's own run is always recent, so no rows means no compaction.
        return recent.length === 0
          ? null
          : [...recent.map((row) => row.run_id), ...keep.keepRunIds];
      },
    );

    /**
     * What a command reads of a compacted thread's prompts and errors: the failed errors of every
     * run, and the prompts of the recent runs, of fresh-context runs, and of the newest runs back
     * to the one `modelSwitchSince` measures from. That one can be older than the compaction.
     */
    const commandTurnItems = Effect.fn("ProjectionStore.commandTurnItems")(function* (
      threadId: ThreadId,
      runs: ReadonlyArray<OrchestrationV2Run>,
      recentRunIds: ReadonlyArray<RunId>,
    ) {
      const errors = yield* sql<PayloadRow>`
        SELECT ${sql.literal(turnItemPayloadSql())} AS payload_json
        FROM orchestration_v2_projection_turn_items
          INDEXED BY orchestration_v2_projection_turn_items_failed_error_idx
        WHERE thread_id = ${threadId} AND type = 'error' AND status = 'failed'
      `.pipe(Effect.flatMap(decodeRows(decodeTurnItemPayload, threadId)));
      const readPrompts = (runIds: ReadonlyArray<string>) =>
        sql<PayloadRow>`
          SELECT ${sql.literal(turnItemPayloadSql())} AS payload_json
          FROM orchestration_v2_projection_turn_items
            INDEXED BY orchestration_v2_projection_turn_items_thread_run_idx
          WHERE thread_id = ${threadId} AND type = 'user_message'
            AND run_id IN (SELECT value FROM json_each(${encodeIdList(runIds)}))
        `.pipe(Effect.flatMap(decodeRows(decodeTurnItemPayload, threadId)));
      const read = new Set<string>(recentRunIds);
      for (const run of runs) if (run.freshContext === true) read.add(run.id);
      const prompts = yield* readPrompts([...read]);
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
          const more = yield* readPrompts(unread.map((run) => run.id));
          showPrompts(more);
          prompts.push(...more);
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
      ) {
        const threadRows = yield* sql<PayloadRow>`
          SELECT payload_json
          FROM orchestration_v2_projection_threads
          WHERE thread_id = ${threadId}
          LIMIT 1
        `;
        const threadRow = threadRows[0];
        if (!threadRow) {
          return yield* new ProjectionStoreThreadNotFoundError({ threadId });
        }
        const recentRuns =
          window === undefined && filter?.sinceLastCompaction !== undefined
            ? yield* runIdsSinceLastCompaction(threadId, filter.sinceLastCompaction)
            : null;
        const recentRunIds = recentRuns === null ? null : encodeIdList(recentRuns);
        const readsWholeHistory =
          (fields === undefined || fields.includes("runs")) &&
          PROMPT_NARROWING_BLOCKING_FILTERS.every((key) => filter?.[key] === undefined);
        const promptRuns = readsWholeHistory ? recentRuns : null;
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
        const boundedTurnItemRows: ReadonlyArray<WindowPayloadRow> =
          (fields !== undefined && !fields.includes("turnItems")) ||
          // A compacted thread reads its items once its runs are known.
          promptRuns !== null ||
          (window === undefined &&
            matchesNothing(
              filter?.turnItemRequestIds,
              filter?.turnItemTypes,
              filter?.turnItemStatuses,
              filter?.turnItemRunIds,
              filter?.turnItemNodeIds,
            ))
            ? []
            : window === undefined
              ? yield* sql<PayloadRow>`
                SELECT ${sql.literal(turnItemPayloadSql())} AS payload_json
                FROM orchestration_v2_projection_turn_items
                ${
                  filter?.turnItemTypes === undefined && filter?.turnItemStatuses === undefined
                    ? sql`WHERE ${turnItemMatch(threadId, filter)}`
                    : // Matches on the type/status index and fetches only those payloads. Sorted, SQLite would walk the thread by ordinal instead.
                      sql`WHERE rowid IN (
                    SELECT rowid FROM orchestration_v2_projection_turn_items
                    WHERE ${turnItemMatch(threadId, filter)}
                  )`
                }
                ORDER BY ordinal ASC, turn_item_id ASC
              `
              : yield* sql<PayloadRow>`
                ${yield* retainedWindowRows(threadId, window)}
                -- CROSS JOIN keeps the sorted IDs as the outer loop, so SQLite
                -- skips sorting again once the payloads are attached. Carry the
                -- rowid through selection to avoid a second string-key index lookup.
                SELECT ${sql.literal(turnItemPayloadSql("item"))} AS payload_json, tail.turn_item_id AS work_last_id,
                  deferred.last_ordinal AS work_last_ordinal, deferred.item_count AS work_item_count
                FROM retained
                CROSS JOIN orchestration_v2_projection_turn_items AS item
                  ON item.rowid = retained.item_rowid
                LEFT JOIN deferred_work deferred ON deferred.run_id = item.run_id
                  AND deferred.first_ordinal = item.ordinal
                LEFT JOIN orchestration_v2_projection_turn_items tail
                  ON tail.turn_item_id = (
                    SELECT turn_item_id FROM orchestration_v2_projection_turn_items
                    WHERE thread_id = item.thread_id AND ordinal = deferred.last_ordinal
                    ORDER BY turn_item_id DESC LIMIT 1
                  )
                ORDER BY retained.ordinal ASC, retained.turn_item_id ASC
              `;
        // Decode items once for cohort ids and projection; repeated parsing duplicates retained tool output.
        const decodedTurnItems = yield* decodeRows(
          decodeTurnItemPayload,
          threadId,
        )(boundedTurnItemRows);
        const storedTurnItems = decodedTurnItems.map((item, index) => {
          const row = boundedTurnItemRows[index]!;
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
        const cohortJson = (field: string) =>
          JSON.stringify(
            storedTurnItems.flatMap((payload) => {
              const value = nullableStringField(payload, field);
              return value === null ? [] : [value];
            }),
          );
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
              SELECT root_node_id FROM orchestration_v2_projection_run_attempts
              WHERE thread_id = ${threadId} AND (
                status IN ('pending','starting','running','waiting')
                OR run_id IN (SELECT value FROM json_each(${cohortRunIds}))
                OR run_id = ${window.requiredRunId ?? null})
              UNION
              SELECT json_extract(payload_json, '$.rootNodeId') FROM orchestration_v2_projection_runs
              WHERE thread_id = ${threadId} AND (
                status IN ('queued','preparing','starting','running','waiting')
                OR run_id IN (SELECT value FROM json_each(${cohortRunIds}))
                OR run_id = ${window.requiredRunId ?? null})
              UNION
              SELECT node_id FROM orchestration_v2_projection_runtime_requests
              WHERE thread_id = ${threadId} AND status IN ('pending','waiting')
              UNION
              SELECT parent_node_id FROM orchestration_v2_projection_subagents
              WHERE thread_id = ${threadId} AND status IN ('pending','starting','running','waiting')
              UNION
              SELECT node_id FROM orchestration_v2_projection_provider_turns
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
        // A newer completion must keep an older active list from resurfacing after paging.
        const [latestTodoList] =
          window === undefined ||
          (fields !== undefined &&
            !fields.some(
              (field) => field === "plans" || field === "runs" || field === "providerThreads",
            ))
            ? []
            : yield* sql<{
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
              `;

        const thread = yield* decodeThreadPayload(threadRow.payload_json);
        const [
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
        ] = yield* Effect.all([
          (fields !== undefined && !fields.includes("runs")) ||
          (window === undefined &&
            (matchesNothing(filter?.runIds) ||
              (matchesNothing(filter?.runStatuses) &&
                filter?.includeLatestRun !== true &&
                filter?.includeLatestExecutedRun !== true &&
                filter?.latestRunLimit === undefined)))
            ? Effect.succeed([])
            : window === undefined
              ? sql<PayloadRow>`
            SELECT payload_json
            FROM orchestration_v2_projection_runs
            WHERE ${threadColumn(
              filter?.latestRunLimit === undefined && filter?.includeLatestExecutedRun !== true
                ? filter?.runIds
                : [],
            )} = ${threadId}
              ${filter?.runIds === undefined ? sql`` : sql`AND run_id IN (SELECT value FROM json_each(${encodeIdList(filter.runIds)}))`}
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
                      SELECT run_id FROM (
                        SELECT run_id FROM orchestration_v2_projection_runs
                        WHERE thread_id = ${threadId}
                          AND status <> 'queued'
                          AND NOT (
                            status = 'cancelled'
                            AND json_extract(payload_json, '$.startedAt') IS NULL
                          )
                        -- latestExecutedRun: the run that ended last (runRanAfter).
                        ORDER BY completed_at IS NULL DESC, completed_at DESC, ordinal DESC,
                          run_id DESC
                        LIMIT 1
                      )
                    )
                    ORDER BY ordinal ASC`
                        : sql`AND (status IN (SELECT value FROM json_each(${encodeIdList(filter.runStatuses)}))
                    OR run_id = (
                      SELECT run_id FROM orchestration_v2_projection_runs
                      WHERE thread_id = ${threadId}
                        AND (status <> 'cancelled' OR json_extract(payload_json, '$.startedAt') IS NOT NULL)
                      ORDER BY ordinal DESC
                      LIMIT 1
                    ))
                    ORDER BY ordinal ASC`
              }
          `
              : sql<PayloadRow>`
            SELECT payload_json FROM orchestration_v2_projection_runs
            WHERE thread_id = ${threadId}
              AND (status IN ('queued','preparing','starting','running','waiting')
                OR run_id IN (SELECT value FROM json_each(${cohortRunIds}))
                OR run_id = ${window.requiredRunId ?? null}
                ${
                  // Keep the shell's latest run even when its items are outside the newest window.
                  window.anchorItemId === undefined && window.requiredRunId === undefined
                    ? sql`OR run_id = ${presentedShellRunId(sql`${threadId}`)}`
                    : sql``
                }
                OR run_id = ${fields === undefined && window.requiredRunId === undefined ? (thread.autoRouteOwnerRunId ?? null) : null}
                -- Queued or cancelled turns must not hide the latest actual session.
                OR run_id = ${latestTodoList?.run_id ?? null}
                OR run_id = (
                  SELECT run_id FROM orchestration_v2_projection_runs
                  WHERE thread_id = ${threadId}
                    AND provider_thread_id IS NOT NULL
                    AND json_extract(payload_json, '$.startedAt') IS NOT NULL
                    AND ${latestTodoList?.plan_id ?? null} IS NOT NULL
                  ORDER BY ordinal DESC
                  LIMIT 1
                ))
            ORDER BY ordinal ASC
          `,
          (fields !== undefined && !fields.includes("attempts")) ||
          (window === undefined && matchesNothing(filter?.attemptIds))
            ? Effect.succeed([])
            : window === undefined
              ? sql<PayloadRow>`
            SELECT payload_json
            FROM orchestration_v2_projection_run_attempts
            WHERE ${threadColumn(filter?.attemptIds)} = ${threadId}
              ${filter?.attemptIds === undefined ? sql`` : sql`AND attempt_id IN (SELECT value FROM json_each(${encodeIdList(filter.attemptIds)}))`}
              ${inRecentRuns("run_id")}
            ORDER BY run_id ASC, attempt_ordinal ASC
          `
              : sql<PayloadRow>`
            SELECT payload_json FROM orchestration_v2_projection_run_attempts
            WHERE thread_id = ${threadId}
              AND (status IN ('pending','starting','running','waiting')
                OR run_id IN (SELECT value FROM json_each(${cohortRunIds})))
            ORDER BY run_id ASC, attempt_ordinal ASC
          `,
          (fields !== undefined && !fields.includes("nodes")) ||
          (window === undefined && matchesNothing(filter?.nodeIds))
            ? Effect.succeed([])
            : window === undefined
              ? sql<PayloadRow>`
            SELECT ${sql.literal(nodePayloadSql("node"))} AS payload_json
            FROM orchestration_v2_projection_nodes AS node
            WHERE ${
              filter?.omitSettledLeafNodes === true
                ? // Seeks the kept nodes. One filter over the thread reads every settled leaf to
                  // drop it. The first predicate must match migration 083's index expression. A
                  // node's run is always a run of its own thread, and an active run is recent.
                  sql`node.rowid IN (
                    SELECT rowid FROM orchestration_v2_projection_nodes
                      ${recentRunIndex("nodes_thread_run_idx")}
                    WHERE thread_id = ${threadId}
                      AND (kind IN ('tool_call', 'assistant_message', 'reasoning')
                        AND status IN ('completed', 'interrupted', 'failed', 'cancelled', 'rolled_back')
                        AND run_id IS NOT NULL) = 0
                      ${inRecentRuns("run_id")}
                    ${
                      filter.omitSettledSubagentRecords === true
                        ? // A subagent's node shares its id. Both indexes hold every column
                          // read here, so no settled subagent or node row is fetched.
                          sql`EXCEPT
                    SELECT settled_node.rowid
                    FROM orchestration_v2_projection_subagents AS settled
                      INDEXED BY orchestration_v2_projection_subagents_thread_idx
                    CROSS JOIN orchestration_v2_projection_nodes AS settled_node
                      ON settled_node.node_id = settled.subagent_id
                    WHERE settled.thread_id = ${threadId}
                      AND settled.rowid NOT IN (${unsettledSubagentRowids(threadId)})`
                        : sql``
                    }
                    UNION ALL
                    SELECT rowid FROM orchestration_v2_projection_nodes
                    WHERE thread_id = ${threadId}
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
            ORDER BY COALESCE(node.started_at, ''), node.node_id ASC
              `
              : sql<PayloadRow & { readonly position: number }>`
            -- Keep retained IDs outermost so SQLite looks up each node by its
            -- primary key instead of scanning every historical node in the thread.
            SELECT ${sql.literal(nodePayloadSql("node"))} AS payload_json, retained.key AS position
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
              filter?.subagentChildThreadIds,
            ))
            ? Effect.succeed([])
            : window === undefined
              ? sql<PayloadRow>`
            SELECT payload_json
            FROM orchestration_v2_projection_subagents AS subagent
            WHERE ${threadColumn(filter?.subagentIds ?? filter?.subagentChildThreadIds)} = ${threadId}
              ${filter?.subagentIds === undefined ? sql`` : sql`AND subagent_id IN (SELECT value FROM json_each(${encodeIdList(filter.subagentIds)}))`}
              ${filter?.subagentChildThreadIds === undefined ? sql`` : sql`AND child_thread_id IN (SELECT value FROM json_each(${encodeIdList(filter.subagentChildThreadIds)}))`}
              ${filter?.workflowDeclarationId === undefined ? sql`` : sql`AND (subagent_id = ${filter.workflowDeclarationId} OR CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.workflowParticipation.declaredBy') END = ${filter.workflowDeclarationId})`}
              ${filter?.subagentRunIds === undefined ? sql`` : sql`AND run_id IN (SELECT value FROM json_each(${encodeIdList(filter.subagentRunIds)}))`}
              ${filter?.subagentScopeKey === undefined ? sql`` : sql`AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.scopeKey') END = ${filter.subagentScopeKey}`}
              ${
                filter?.omitSettledSubagents === true
                  ? sql`AND subagent.rowid IN (${unsettledSubagentRowids(threadId)})`
                  : filter?.omitSettledSubagents !== undefined
                    ? sql`AND (
                      subagent_id IN (SELECT value FROM json_each(${encodeIdList(filter.omitSettledSubagents.except)}))
                      OR NOT ${settledSubagent(sql`subagent`)}
                    )`
                    : sql``
              }
            ORDER BY COALESCE(started_at, ''), subagent_id ASC
          `
              : sql<PayloadRow>`
            SELECT payload_json FROM orchestration_v2_projection_subagents
            WHERE thread_id = ${threadId}
              AND (status IN ('pending','starting','running','waiting')
                OR run_id IN (SELECT value FROM json_each(${cohortRunIds}))
                OR parent_node_id IN (SELECT value FROM json_each(${cohortNodeIds})))
            ORDER BY COALESCE(started_at, ''), subagent_id ASC
          `,
          fields !== undefined && !fields.includes("providerSessions")
            ? Effect.succeed([])
            : window === undefined
              ? sql<PayloadRow>`
            SELECT sessions.payload_json
            FROM orchestration_v2_projection_provider_sessions AS sessions
            INNER JOIN orchestration_v2_projection_provider_session_bindings AS bindings
              ON bindings.provider_session_id = sessions.provider_session_id
            WHERE bindings.thread_id = ${threadId}
            ORDER BY sessions.updated_at ASC, sessions.provider_session_id ASC
          `
              : sql<PayloadRow>`
            SELECT DISTINCT sessions.payload_json
            FROM orchestration_v2_projection_provider_sessions AS sessions
            INNER JOIN orchestration_v2_projection_provider_session_bindings AS bindings
              ON bindings.provider_session_id = sessions.provider_session_id
            LEFT JOIN orchestration_v2_projection_provider_threads AS threads
              ON threads.provider_session_id = sessions.provider_session_id
            WHERE bindings.thread_id = ${threadId}
              AND (sessions.status IN ('starting','running','waiting')
                OR threads.provider_thread_id IN (SELECT value FROM json_each(${cohortProviderThreadIds})))
            ORDER BY sessions.updated_at ASC, sessions.provider_session_id ASC
          `,
          (fields !== undefined && !fields.includes("providerThreads")) ||
          (window === undefined && matchesNothing(filter?.providerThreadIds))
            ? Effect.succeed([])
            : Effect.flatMap(selectProviderThreadPayloadSql(), (payloadSql) =>
                window === undefined
                  ? sql<PayloadRow>`
            SELECT ${sql.literal(payloadSql)} AS payload_json
            FROM orchestration_v2_projection_provider_threads
            WHERE ${
              filter?.omitSettledSubagentRecords === true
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
              UNION
              SELECT rowid FROM orchestration_v2_projection_provider_threads
              WHERE provider_thread_id IN (
                SELECT provider_thread_id
                FROM orchestration_v2_projection_subagents
                WHERE rowid IN (${unsettledSubagentRowids(threadId)})
                  AND provider_thread_id IS NOT NULL
              )
              UNION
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
              ${filter?.providerThreadIds === undefined ? sql`` : sql`AND provider_thread_id IN (SELECT value FROM json_each(${encodeIdList(filter.providerThreadIds)}))`}
            ORDER BY COALESCE(first_run_ordinal, 0), provider_thread_id ASC
          `
                  : sql<PayloadRow>`
            SELECT ${sql.literal(payloadSql)} AS payload_json FROM orchestration_v2_projection_provider_threads
            WHERE (thread_id = ${threadId} AND status = 'active')
              OR provider_thread_id IN (SELECT value FROM json_each(${cohortProviderThreadIds}))
              OR owner_node_id IN (SELECT value FROM json_each(${cohortNodeIds}))
              OR (thread_id = ${threadId}
                AND provider_thread_id = ${latestTodoList?.provider_thread_id ?? null})
            ORDER BY COALESCE(first_run_ordinal, 0), provider_thread_id ASC
          `,
              ),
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
            WHERE ${threadColumn(filter?.providerTurnIds ?? filter?.providerTurnAttemptIds)} = ${threadId}
              ${filter?.providerTurnIds === undefined ? sql`` : sql`AND provider_turn_id IN (SELECT value FROM json_each(${encodeIdList(filter.providerTurnIds)}))`}
              ${
                recentRunIds === null
                  ? sql``
                  : sql`AND run_attempt_id IN (
                      SELECT attempt_id FROM orchestration_v2_projection_run_attempts
                      WHERE thread_id = ${threadId} ${inRecentRuns("run_id")})`
              }
              ${filter?.providerTurnAttemptIds === undefined ? sql`` : sql`AND run_attempt_id IN (SELECT value FROM json_each(${encodeIdList(filter.providerTurnAttemptIds)}))`}
              ${filter?.providerTurnThreadIds === undefined ? sql`` : sql`AND provider_thread_id IN (SELECT value FROM json_each(${encodeIdList(filter.providerTurnThreadIds)}))`}
              ${
                filter?.latestProviderTurnUsageOnly === true
                  ? sql`AND json_extract(payload_json, '$.tokenUsage') IS NOT NULL
            ORDER BY julianday(json_extract(payload_json, '$.tokenUsage.updatedAt')) DESC,
              provider_thread_id ASC, ordinal ASC
            LIMIT 1`
                  : sql`ORDER BY provider_thread_id ASC, ordinal ASC`
              }
          `
              : sql<PayloadRow>`
            SELECT payload_json FROM orchestration_v2_projection_provider_turns
            WHERE thread_id = ${threadId}
              AND (status IN ('starting','running','waiting')
                OR provider_turn_id IN (SELECT value FROM json_each(${cohortProviderTurnIds}))
                OR node_id IN (SELECT value FROM json_each(${cohortNodeIds})))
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
          (window === undefined &&
            matchesNothing(filter?.messageIds, filter?.messageRoles, filter?.messageRunIds))
            ? Effect.succeed([])
            : window === undefined
              ? sql<PayloadRow>`
                SELECT payload_json FROM orchestration_v2_projection_messages
                ${recentRunIndex("messages_run_idx")}
                WHERE ${recentRunIds === null ? threadColumn(filter?.messageIds) : sql.literal("thread_id")} = ${threadId}
                  ${inRecentRuns("run_id")}
                  ${filter?.messageIds === undefined ? sql`` : sql`AND message_id IN (SELECT value FROM json_each(${encodeIdList(filter.messageIds)}))`}
                  ${filter?.messageRoles === undefined ? sql`` : sql`AND role IN (SELECT value FROM json_each(${encodeIdList(filter.messageRoles)}))`}
                  ${filter?.monitorNotificationsOnly === true ? sql`AND json_extract(payload_json, '$.notification.source.kind') = 'monitor'` : sql``}
                  ${filter?.delegatedTaskMessagesOnly === true ? sql`AND ${sql.literal(DELEGATED_TASK_MESSAGE_CONDITION)}` : sql``}
                  ${filter?.messageRunIds === undefined ? sql`` : sql`AND run_id IN (SELECT value FROM json_each(${encodeIdList(filter.messageRunIds)}))`}
                ORDER BY created_at ASC, message_id ASC
              `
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
          fields !== undefined && !fields.includes("checkpoints")
            ? Effect.succeed([])
            : window === undefined
              ? sql<PayloadRow>`
            SELECT payload_json
            FROM orchestration_v2_projection_checkpoints
            WHERE thread_id = ${threadId}
            ORDER BY scope_id ASC, ordinal_within_scope ASC
          `
              : sql<PayloadRow>`
            SELECT payload_json FROM orchestration_v2_projection_checkpoints
            WHERE thread_id = ${threadId}
              AND (status IN ('pending','capturing')
                OR (run_id IS NULL AND ordinal_within_scope = 0 AND status = 'ready')
                -- The diff of the last finished turn stays in reach while a long run is at work.
                OR checkpoint_id = (
                  SELECT checkpoint_id FROM orchestration_v2_projection_checkpoints
                  WHERE thread_id = ${threadId} AND status = 'ready'
                    AND app_run_ordinal IS NOT NULL
                  ORDER BY app_run_ordinal DESC LIMIT 1
                )
                OR checkpoint_id IN (SELECT value FROM json_each(${cohortCheckpointIds}))
                OR run_id IN (SELECT value FROM json_each(${cohortRunIds}))
                OR node_id IN (SELECT value FROM json_each(${cohortNodeIds})))
            ORDER BY scope_id ASC, ordinal_within_scope ASC
          `,
          fields !== undefined && !fields.includes("contextHandoffs")
            ? Effect.succeed([])
            : window === undefined
              ? sql<PayloadRow>`
                SELECT payload_json FROM orchestration_v2_projection_context_handoffs
                WHERE thread_id = ${threadId} ORDER BY rowid ASC
              `
              : sql<PayloadRow>`
                -- Megabytes on a long thread, and projectContextHandoffForWire drops both.
                SELECT json_remove(payload_json, '$.history', '$.delivery') AS payload_json
                FROM orchestration_v2_projection_context_handoffs AS handoff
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
            WHERE (source_thread_id = ${threadId} OR target_thread_id = ${threadId})
              AND (status IN ('pending','running','waiting')
                OR target_run_id IN (SELECT value FROM json_each(${cohortRunIds}))
                OR json_extract(payload_json, '$.contextHandoffId') IN
                  (SELECT value FROM json_each(${cohortHandoffIds})))
            ORDER BY rowid ASC
          `,
        ]);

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
          filter?.turnItemRequestIds === undefined &&
          filter?.turnItemStatuses === undefined &&
          filter?.turnItemRunId === undefined &&
          filter?.turnItemRunIds === undefined &&
          filter?.turnItemNodeIds === undefined &&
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
      (effect, threadId, _window?, _fields?, _filter?) =>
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
    ) => Effect.Effect<OrchestrationV2ThreadProjection, ProjectionStoreV2Error> = Effect.fn(
      "ProjectionStore.readProjection",
    )(
      function* (
        threadId: ThreadId,
        seenThreadIds: ReadonlySet<ThreadId>,
        window?: ProjectionWindow,
      ) {
        const localWindow =
          window?.suppressLocal === true ||
          (window?.historyAnchor !== undefined && window.historyAnchor.threadId !== threadId)
            ? { ...window, rowLimit: 0, anchorItemId: undefined }
            : window;
        const projection = yield* readCanonicalProjection(
          threadId,
          localWindow,
          window !== undefined && seenThreadIds.size > 0
            ? ["runs", "attempts", "turnItems"]
            : undefined,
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

        const inheritedRunIds = yield* getForkSourceRunIds(threadId);
        const sourceWindow =
          window === undefined
            ? undefined
            : yield* Effect.gen(function* () {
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
                      WHERE item.run_id = run.run_id
                      ORDER BY item.ordinal DESC
                      LIMIT 1
                    ) AS ordinal
                    FROM orchestration_v2_projection_runs AS run
                    WHERE run.thread_id = ${forkedFrom.threadId}
                      AND run.ordinal <= (SELECT ordinal FROM fork_run)
                      AND EXISTS (
                        SELECT 1
                        FROM orchestration_v2_projection_turn_items AS item
                        WHERE item.run_id = run.run_id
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
                        WHERE thread_id = ${forkedFrom.threadId}
                          AND run_id IS NULL
                          AND json_extract(payload_json, '$.historyOrigin') = 'v1_import'
                        ORDER BY ordinal DESC, turn_item_id DESC
                        LIMIT 1
                      ),
                      -1
                    ) AS ordinal
                  )
                  SELECT turn_item_id
                  FROM orchestration_v2_projection_turn_items
                  WHERE thread_id = ${forkedFrom.threadId}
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
                return {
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
              });

        // Filled local pages need only the inherited count for cursor positions.
        // Run-forked parents still need the recursive read to include their ancestry.
        if (
          window?.userTurnLimit !== undefined &&
          window.historyAnchor === undefined &&
          seenThreadIds.size === 0 &&
          sourceWindow !== undefined &&
          activeLocalTurnItems(projection).filter((row) => isThreadHistoryUserTurn(row.item))
            .length >= Math.max(window.userTurnLimit, THREAD_HISTORY_PAGE_POLICY.maxUserTurns)
        ) {
          const counted = yield* sql<{ readonly inherited_rows: number | null }>`
            ${yield* retainedWindowRows(forkedFrom.threadId, {
              ...sourceWindow,
              rowLimit: sourceWindow.suppressLocal ? 0 : sourceWindow.rowLimit,
            })}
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

        const sourceProjection = yield* readProjection(
          forkedFrom.threadId,
          new Set([...seenThreadIds, threadId]),
          sourceWindow,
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
      (effect, threadId, _seenThreadIds, _window?) =>
        effect.pipe(
          Effect.mapError((cause) =>
            isProjectionStoreThreadNotFoundError(cause) || isProjectionStoreReadError(cause)
              ? cause
              : new ProjectionStoreReadError({ threadId, cause }),
          ),
        ),
    );

    const getScheduledTaskRecoveryState = Effect.fn(
      "ProjectionStore.getScheduledTaskRecoveryState",
    )(
      function* (taskId: ScheduledTaskId, requestedAt: DateTime.Utc) {
        const [row] = yield* sql<{
          title: string;
          schedule_json: string;
          last_run_at: string | null;
          scheduled_for: string | null;
        }>`SELECT title, schedule_json, last_run_at,
            (SELECT scheduled_for FROM scheduled_task_runs
             WHERE task_id = ${taskId} AND started_at <= ${DateTime.formatIso(requestedAt)}
               AND outcome <> 'skipped'
             ORDER BY started_at DESC LIMIT 1) AS scheduled_for
          FROM scheduled_tasks WHERE task_id = ${taskId}`;
        if (row === undefined) return null;
        return {
          title: row.title,
          schedule: yield* decodeTaskSchedule(row.schedule_json),
          lastRunAt: row.last_run_at,
          scheduledFor: row.scheduled_for,
        };
      },
      Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
    );

    let scheduledTaskFallbacksColumnPresent = false;
    const hasScheduledTaskFallbacksColumn = Effect.fn(
      "ProjectionStore.hasScheduledTaskFallbacksColumn",
    )(function* () {
      if (scheduledTaskFallbacksColumnPresent) return true;
      const columns = yield* sql<{ readonly name: string }>`PRAGMA table_info(scheduled_tasks)`;
      if (columns.some((column) => column.name === "fallback_model_selections_json")) {
        scheduledTaskFallbacksColumnPresent = true;
        return true;
      }
      return false;
    });

    /**
     * The scheduled task a run's continuation chain started from, and its fallbacks while no earlier
     * run of the chain did work: a continuation's own message names no task. Also counts the chain's
     * refresh-failure failovers, which bound the next one: over the whole chain, since a depth-limited
     * walk would lose spent failovers behind later continuations and restart the budget.
     */
    const loadOriginScheduledTask = Effect.fn("ProjectionStore.loadOriginScheduledTask")(function* (
      threadId: ThreadId,
      runId: RunId,
    ) {
      const fallbacksColumn = yield* hasScheduledTaskFallbacksColumn();
      const [row] = yield* sql<{
        readonly task_id: string | null;
        readonly auth_refresh_failovers: number;
        readonly prior_work_done: number;
        readonly fallback_model_selections_json: string | null;
      }>`
        WITH RECURSIVE origin_chain(run_id, parent_run_id, user_message_id, depth) AS (
          SELECT r.run_id,
            COALESCE(
              json_extract(r.payload_json, '$.automaticContinuationOfRunId'),
              json_extract(r.payload_json, '$.usageLimitContinuationOfRunId'),
              json_extract(r.payload_json, '$.restartContinuationOfRunId')
            ),
            json_extract(r.payload_json, '$.userMessageId'),
            0
          FROM orchestration_v2_projection_runs r
          WHERE r.thread_id = ${threadId} AND r.run_id = ${runId}
          UNION ALL
          SELECT cur.run_id,
            COALESCE(
              json_extract(cur.payload_json, '$.automaticContinuationOfRunId'),
              json_extract(cur.payload_json, '$.usageLimitContinuationOfRunId'),
              json_extract(cur.payload_json, '$.restartContinuationOfRunId')
            ),
            json_extract(cur.payload_json, '$.userMessageId'),
            origin_chain.depth + 1
          FROM origin_chain
          INNER JOIN orchestration_v2_projection_runs cur
            ON cur.thread_id = ${threadId} AND cur.run_id = origin_chain.parent_run_id
          WHERE origin_chain.parent_run_id IS NOT NULL
            AND origin_chain.depth < ${RESUME_DEPTH_LIMIT}
        ),
        failover_chain(run_id, parent_run_id) AS (
          SELECT run_id, parent_run_id
          FROM origin_chain
          WHERE depth = 0
          UNION
          SELECT cur.run_id,
            COALESCE(
              json_extract(cur.payload_json, '$.automaticContinuationOfRunId'),
              json_extract(cur.payload_json, '$.usageLimitContinuationOfRunId'),
              json_extract(cur.payload_json, '$.restartContinuationOfRunId')
            )
          FROM failover_chain
          INNER JOIN orchestration_v2_projection_runs cur
            ON cur.thread_id = ${threadId} AND cur.run_id = failover_chain.parent_run_id
        ),
        origin AS (
          SELECT run_id, user_message_id
          FROM origin_chain
          ORDER BY depth DESC
          LIMIT 1
        ),
        origin_task AS (
          SELECT COALESCE(
            (
              SELECT json_extract(msg.payload_json, '$.scheduledTaskId')
              FROM orchestration_v2_projection_messages msg
              WHERE msg.message_id = origin.user_message_id
                AND json_valid(msg.payload_json)
              LIMIT 1
            ),
            (
              SELECT json_extract(item.payload_json, '$.scheduledTaskId')
              FROM orchestration_v2_projection_turn_items item
              WHERE item.thread_id = ${threadId}
                AND item.run_id = origin.run_id
                AND item.type = 'user_message'
                AND json_valid(item.payload_json)
              ORDER BY item.ordinal ASC
              LIMIT 1
            )
          ) AS task_id
          FROM origin
        )
        SELECT (SELECT task_id FROM origin_task) AS task_id,
        (
          -- An in-place restart replaces a run's userMessageId; the failover message keeps its run.
          SELECT COUNT(*)
          FROM failover_chain
          WHERE EXISTS (
            SELECT 1 FROM orchestration_v2_projection_messages failover
            WHERE failover.run_id = failover_chain.run_id
              AND substr(failover.message_id, 1, ${AUTH_REFRESH_FAILOVER_MESSAGE_PREFIX.length}) = ${AUTH_REFRESH_FAILOVER_MESSAGE_PREFIX}
          )
        ) AS auth_refresh_failovers,
        EXISTS (
          SELECT 1
          FROM origin_chain prior
          INNER JOIN orchestration_v2_projection_turn_items work
            ON work.thread_id = ${threadId} AND work.run_id = prior.run_id
          WHERE prior.depth > 0
            AND work.type IN ${sql.in(RECOVERY_WORK_ITEM_TYPES)}
            AND NOT (
              work.type = 'command_execution'
              AND work.provider_turn_id IS NULL
              AND json_valid(work.payload_json)
              AND json_extract(work.payload_json, '$.input') = ${WORKSPACE_PREPARATION_INPUT}
            )
        ) AS prior_work_done,
        ${
          fallbacksColumn
            ? sql`(
          SELECT st.fallback_model_selections_json
          FROM scheduled_tasks st
          WHERE st.task_id = (SELECT task_id FROM origin_task)
          LIMIT 1
        )`
            : sql`NULL`
        } AS fallback_model_selections_json
      `;
      const decoded =
        row === undefined ||
        row.prior_work_done === 1 ||
        row.fallback_model_selections_json === null
          ? Option.none()
          : decodeFallbackModelSelectionsOption(row.fallback_model_selections_json);
      const fallbacks =
        Option.isSome(decoded) && decoded.value.length > 0 ? decoded.value : undefined;
      return {
        taskId: row?.task_id == null ? null : ScheduledTaskId.make(row.task_id),
        authRefreshFailovers: row?.auth_refresh_failovers ?? 0,
        fallbacks,
      };
    });

    const loadZeroWorkScheduledFallbacks = (threadId: ThreadId, runId: RunId) =>
      loadOriginScheduledTask(threadId, runId).pipe(Effect.map((origin) => origin.fallbacks));

    const getAutoRoutingConstraints = Effect.fn("ProjectionStore.getAutoRoutingConstraints")(
      function* (threadId: ThreadId, runId?: RunId) {
        const [row] = yield* sql<{ readonly routing_constraints_json: string }>`
          SELECT json_extract(payload_json, '$.autoRoute.routingConstraints')
            AS routing_constraints_json
          FROM orchestration_v2_projection_runs
          WHERE thread_id = ${threadId}
            AND (ordinal = 1 OR run_id = ${runId ?? null})
            AND routing_constraints_json IS NOT NULL
          ORDER BY ordinal DESC
          LIMIT 1
        `;
        if (row === undefined) return undefined;
        const decoded = decodeAutoRoutingConstraintsOption(row.routing_constraints_json);
        if (Option.isNone(decoded)) {
          yield* Effect.logWarning("orchestration-v2.projection.routing-constraints-unreadable", {
            threadId,
          });
        }
        return Option.getOrUndefined(decoded);
      },
      Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
    );

    const getLimitRecoveryCandidates = Effect.fn("ProjectionStore.getLimitRecoveryCandidates")(
      function* (options: Parameters<ProjectionStoreV2Shape["getLimitRecoveryCandidates"]>[0]) {
        const stopRequestedColumn = sql`EXISTS (
          SELECT 1 FROM orchestration_v2_projection_turn_items stop
          WHERE stop.thread_id = t.thread_id AND stop.run_id = r.run_id
            AND stop.type = 'run_interrupt_request'
        ) AS stop_requested`;
        // Scoped to the run's current attempt, to break a loop of reset credits.
        const workDoneExists = sql`EXISTS (
          SELECT 1 FROM orchestration_v2_projection_turn_items work
          LEFT JOIN orchestration_v2_projection_provider_turns pt
            ON pt.provider_turn_id = work.provider_turn_id
          WHERE work.thread_id = t.thread_id AND work.run_id = r.run_id
            AND work.type IN ${sql.in(RECOVERY_WORK_ITEM_TYPES)}
            AND NOT (
              work.type = 'command_execution'
              AND work.provider_turn_id IS NULL
              AND json_valid(work.payload_json)
              AND json_extract(work.payload_json, '$.input') = ${WORKSPACE_PREPARATION_INPUT}
            )
            AND (
              pt.run_attempt_id IS NULL
              OR json_extract(r.payload_json, '$.activeAttemptId') IS NULL
              OR pt.run_attempt_id = json_extract(r.payload_json, '$.activeAttemptId')
            )
            AND work.ordinal > COALESCE(
              (
                SELECT MAX(prompt.ordinal)
                FROM orchestration_v2_projection_turn_items prompt
                WHERE prompt.thread_id = t.thread_id
                  AND prompt.run_id = r.run_id
                  AND prompt.type = 'user_message'
                  AND json_extract(r.payload_json, '$.userMessageId') IS NOT NULL
                  AND json_extract(prompt.payload_json, '$.messageId') = json_extract(r.payload_json, '$.userMessageId')
              ),
              -1
            )
        )`;
        const workDoneColumn = sql`${workDoneExists} AS work_done`;
        // A subagent of a settled, archived or deleted parent is abandoned work.
        const notAbandonedSubagent = sql`NOT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_threads parent
          WHERE json_extract(t.payload_json, '$.lineage.relationshipToParent') = 'subagent'
            AND parent.thread_id = json_extract(t.payload_json, '$.lineage.parentThreadId')
            AND (
              json_extract(parent.payload_json, '$.settledOverride') = 'settled'
              OR json_extract(parent.payload_json, '$.archivedAt') IS NOT NULL
              OR parent.deleted_at IS NOT NULL
            )
        )`;
        const rows = yield* sql<{
          readonly payload_json: string;
          readonly recovery_candidate: number | null;
          readonly run_id: string;
          readonly completed_at: string | null;
          readonly failure_payload_json: string;
          readonly last_error: string | null;
          readonly provider_instance_id: string | null;
          readonly run_model: string | null;
          readonly user_message_id: string | null;
          readonly stop_requested: number;
          readonly work_done: number;
          readonly resume_depth: number;
        }>`
          SELECT ((json_extract(item.payload_json, '$.failure.resetAt') IS NOT NULL
            AND julianday(json_extract(item.payload_json, '$.failure.resetAt')) > julianday(COALESCE(r.completed_at, json_extract(t.payload_json, '$.updatedAt')))
            AND (
              (
                json_extract(t.payload_json, '$.limitRecovery.runId') IS r.run_id
                AND json_extract(t.payload_json, '$.limitRecovery.resetAt') IS json_extract(item.payload_json, '$.failure.resetAt')
                AND json_extract(t.payload_json, '$.limitRecovery.autoResume') = 1
                -- Before its reset, a stop still continues where its next turn has room.
                AND (
                  json_extract(t.payload_json, '$.snoozedUntil') IS NULL
                  OR julianday(json_extract(t.payload_json, '$.snoozedUntil')) <= julianday(${DateTime.formatIso(options.now)})
                  -- A hidden stop can still continue on an account that regains usage.
                  OR ${booleanInt(options.waiting === true)}
                )
              )
              -- Auto-resume left off by default or turned off: the caller tells which from
              -- autoResumeUnset and the stop flag.
              OR (
                json_extract(t.payload_json, '$.limitRecovery.runId') IS r.run_id
                AND json_extract(t.payload_json, '$.limitRecovery.resetAt') IS json_extract(item.payload_json, '$.failure.resetAt')
                AND json_extract(t.payload_json, '$.limitRecovery.autoResume') = 0
                AND ${booleanInt(options.waiting === true)}
                AND julianday(json_extract(item.payload_json, '$.failure.resetAt')) > julianday(${DateTime.formatIso(options.now)})
              )
              OR (
                (
                  json_extract(t.payload_json, '$.limitRecovery.runId') IS NOT r.run_id
                  OR json_extract(t.payload_json, '$.limitRecovery.resetAt') IS NOT json_extract(item.payload_json, '$.failure.resetAt')
                )
                AND (
                  ${booleanInt(options.autoResume)}
                  OR (
                    (${booleanInt(options.snooze)} OR ${booleanInt(options.waiting === true)})
                    AND julianday(json_extract(item.payload_json, '$.failure.resetAt')) > julianday(${DateTime.formatIso(options.now)})
                  )
                )
                AND ${notAbandonedSubagent}
              )
            ))
            OR (
              ${booleanInt(options.waiting === true)}
              AND json_extract(item.payload_json, '$.failure.resetAt') IS NULL
              AND julianday(COALESCE(r.completed_at, item.updated_at), '+5 hours') > julianday(${DateTime.formatIso(options.now)})
              AND NOT (${workDoneExists})
              AND ${notAbandonedSubagent}
            )) AS recovery_candidate, t.payload_json, r.run_id, r.completed_at, r.provider_instance_id,
            json_extract(r.payload_json, '$.modelSelection.model') AS run_model,
            json_extract(r.payload_json, '$.userMessageId') AS user_message_id,
            ${sql.literal(turnItemPayloadSql("item"))} AS failure_payload_json,
            ${stopRequestedColumn},
            ${workDoneColumn},
            (
              WITH RECURSIVE chain(run_id, depth) AS (
                SELECT r.run_id, 0
                UNION ALL
                SELECT json_extract(cur.payload_json, '$.usageLimitContinuationOfRunId'), chain.depth + 1
                FROM chain
                INNER JOIN orchestration_v2_projection_runs cur ON cur.run_id = chain.run_id
                WHERE json_extract(cur.payload_json, '$.usageLimitContinuationOfRunId') IS NOT NULL
                  AND chain.depth < ${RESUME_DEPTH_LIMIT}
              )
              SELECT MAX(depth) FROM chain
            ) AS resume_depth,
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
          ) AND r.status = 'failed'
          INNER JOIN orchestration_v2_projection_turn_items item ON item.turn_item_id = (
            SELECT error.turn_item_id FROM orchestration_v2_projection_turn_items error
            WHERE error.thread_id = t.thread_id AND error.run_id = r.run_id
              AND error.type = 'error' AND error.status = 'failed'
              AND error.node_id IS json_extract(r.payload_json, '$.rootNodeId')
            ORDER BY error.updated_at DESC, error.ordinal DESC, error.turn_item_id DESC
            LIMIT 1
          )
          WHERE t.deleted_at IS NULL
            ${options.failedThreadId === undefined ? sql.literal("") : sql`AND t.thread_id = ${options.failedThreadId}`}
            -- The sweep runs every scheduler tick. Without this list the latest-run
            -- lookup above sorts every run of every thread, tens of milliseconds
            -- for one long thread; only threads with a usage-limit failure qualify. These are
            -- migration 099's filters, so the list reads only the usage-limit index.
            AND t.thread_id IN (
              SELECT failure.thread_id FROM orchestration_v2_projection_turn_items failure
              -- Spelled as in 099_BackgroundRecoveryIndexes so the partial index serves it.
              WHERE failure.type = 'error' AND failure.status = 'failed'
                ${options.failedThreadId === undefined ? sql.literal("") : sql`AND failure.thread_id = ${options.failedThreadId}`}
                AND CASE WHEN json_valid(failure.payload_json) THEN
                  json_extract(failure.payload_json, '$.failure.class') = 'usage_limit'
                  ELSE 0 END
            )
            AND t.archived_at IS NULL
            AND json_extract(t.payload_json, '$.settledOverride') IS NOT 'settled'
            AND json_valid(item.payload_json)
            AND json_extract(item.payload_json, '$.failure.class') = 'usage_limit'
            AND (recovery_candidate OR (
              ${booleanInt(options.observeStops === true)}
              AND julianday(item.updated_at) >= julianday(${DateTime.formatIso(DateTime.subtract(options.now, { days: 1 }))})
              AND julianday(item.updated_at) >= (SELECT julianday(created_at) FROM codeship_migrations WHERE name = 'UsageStopDecisions')
            ))
            AND NOT EXISTS (
              SELECT 1 FROM orchestration_v2_projection_runtime_requests request
              WHERE request.thread_id = t.thread_id AND request.status = 'pending'
            )
          ORDER BY t.thread_id
        `;
        const candidates: Array<ProjectionLimitRecoveryCandidate> = [];
        const threadFields = (
          thread: OrchestrationV2AppThread,
          row: {
            readonly run_id: string;
            readonly provider_instance_id: string | null;
            readonly run_model: string | null;
            readonly user_message_id: string | null;
            readonly stop_requested: number;
            readonly work_done: number;
            readonly resume_depth?: number;
          },
        ) => ({
          id: thread.id,
          projectId: thread.projectId,
          providerInstanceId: thread.providerInstanceId,
          modelSelection: thread.modelSelection,
          ...(thread.autoRouteOwnerRunId
            ? { autoRouteOwnerRunId: thread.autoRouteOwnerRunId }
            : {}),
          runtimeMode: thread.runtimeMode,
          latestRunProviderInstanceId:
            row.provider_instance_id === null
              ? null
              : ProviderInstanceId.make(row.provider_instance_id),
          latestRunModel: row.run_model,
          latestRunId: RunId.make(row.run_id),
          latestRunUserMessageId:
            row.user_message_id === null ? null : MessageId.make(row.user_message_id),
          latestRunWorkDone: row.work_done === 1,
          ...(row.work_done === 0 && (row.resume_depth ?? 0) > 0
            ? { latestRunResumeDepth: row.resume_depth }
            : {}),
          latestRunStopRequested: row.stop_requested === 1,
          updatedAt: thread.updatedAt,
          archivedAt: thread.archivedAt,
          settledOverride: thread.settledOverride,
          pendingRuntimeRequest: null,
          limitRecovery: thread.limitRecovery ?? null,
          snoozedUntil: thread.snoozedUntil ?? null,
        });
        const autoConstraints = (thread: OrchestrationV2AppThread, runId: string) =>
          thread.modelSelection.quotaAwareAuto || thread.autoRouteOwnerRunId
            ? getAutoRoutingConstraints(thread.id, RunId.make(runId)).pipe(
                Effect.map((routingConstraints) => routingConstraints && { routingConstraints }),
              )
            : Effect.undefined;
        for (const row of rows) {
          const thread = yield* decodeThreadPayload(row.payload_json);
          const item = yield* decodeTurnItemPayload(row.failure_payload_json);
          const summary = threadErrorSummary(
            item.type === "error" ? item.failure : null,
            row.last_error,
          );
          if (summary.lastErrorClass !== "usage_limit") continue;
          const scheduledTaskFallbackModelSelections =
            row.work_done === 0
              ? yield* loadZeroWorkScheduledFallbacks(thread.id, RunId.make(row.run_id))
              : undefined;
          candidates.push({
            ...threadFields(thread, row),
            ...(yield* autoConstraints(thread, row.run_id)),
            ...(scheduledTaskFallbackModelSelections === undefined
              ? {}
              : { scheduledTaskFallbackModelSelections }),
            ...(row.recovery_candidate ? {} : { observationOnly: true as const }),
            status: "failed",
            lastErrorClass: summary.lastErrorClass,
            usageLimitResetAt: summary.usageLimitResetAt,
            latestRunCompletedAt:
              row.completed_at === null ? null : DateTime.makeUnsafe(row.completed_at),
          });
        }
        if (options.failedThreadId !== undefined || options.waiting !== true) return candidates;
        // Only account switching and reset credits act on a held turn; the provider resumes it at the
        // reset itself.
        const heldRows = yield* sql<{
          readonly payload_json: string;
          readonly run_id: string;
          readonly attempt_id: string;
          readonly provider_instance_id: string | null;
          readonly run_model: string | null;
          readonly user_message_id: string | null;
          readonly held_payload_json: string;
          readonly stop_requested: number;
          readonly work_done: number;
        }>`
          SELECT t.payload_json, r.run_id, r.provider_instance_id,
            json_extract(r.payload_json, '$.modelSelection.model') AS run_model,
            json_extract(r.payload_json, '$.userMessageId') AS user_message_id,
            json_extract(r.payload_json, '$.activeAttemptId') AS attempt_id,
            ${sql.literal(turnItemPayloadSql("held"))} AS held_payload_json,
            ${stopRequestedColumn},
            ${workDoneColumn}
          FROM orchestration_v2_projection_turn_items held
          INNER JOIN orchestration_v2_projection_runs r ON r.run_id = held.run_id
          INNER JOIN orchestration_v2_projection_threads t ON t.thread_id = held.thread_id
          -- The first status term matches the live-item partial index.
          WHERE held.status IN ('pending', 'running', 'waiting')
            AND held.status = 'running'
            AND held.type = 'error'
            AND json_extract(held.payload_json, '$.failure.class') = 'usage_limit'
            AND julianday(json_extract(held.payload_json, '$.failure.resetAt')) > julianday(${DateTime.formatIso(options.now)})
            AND r.status = 'running'
            AND json_extract(r.payload_json, '$.activeAttemptId') IS NOT NULL
            AND held.node_id IS json_extract(r.payload_json, '$.rootNodeId')
            AND t.deleted_at IS NULL
            AND json_extract(t.payload_json, '$.archivedAt') IS NULL
            AND json_extract(t.payload_json, '$.settledOverride') IS NOT 'settled'
            AND NOT EXISTS (
              SELECT 1 FROM orchestration_v2_projection_runtime_requests request
              WHERE request.thread_id = t.thread_id AND request.status = 'pending'
            )
          ORDER BY t.thread_id
        `;
        for (const row of heldRows) {
          const thread = yield* decodeThreadPayload(row.payload_json);
          const item = yield* decodeTurnItemPayload(row.held_payload_json);
          if (item.type !== "error" || item.failure.resetAt === undefined) continue;
          const scheduledTaskFallbackModelSelections =
            row.work_done === 0
              ? yield* loadZeroWorkScheduledFallbacks(thread.id, RunId.make(row.run_id))
              : undefined;
          candidates.push({
            ...threadFields(thread, row),
            ...(yield* autoConstraints(thread, row.run_id)),
            ...(scheduledTaskFallbackModelSelections === undefined
              ? {}
              : { scheduledTaskFallbackModelSelections }),
            heldAttemptId: RunAttemptId.make(row.attempt_id),
            status: "running",
            lastErrorClass: "usage_limit",
            usageLimitResetAt: item.failure.resetAt,
            latestRunCompletedAt: null,
          });
        }
        return candidates;
      },
      Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
    );

    const getSignedOutCandidates = Effect.fn("ProjectionStore.getSignedOutCandidates")(
      function* (options: Parameters<ProjectionStoreV2Shape["getSignedOutCandidates"]>[0]) {
        const cutoff = DateTime.formatIso(
          DateTime.subtract(options.now, { milliseconds: options.maxAgeMs }),
        );
        const recoveryFailureCodes = [
          AUTHENTICATION_FAILED_FAILURE_CODE,
          AUTH_REFRESH_FAILED_FAILURE_CODE,
        ];
        const rows = yield* sql<{
          readonly payload_json: string;
          readonly run_id: string;
          readonly provider_instance_id: string | null;
          readonly completed_at: string;
          readonly message_id: string;
          readonly message_payload_json: string;
          readonly error_code: string | null;
          readonly work_done: number;
          readonly fresh_context: number | null;
          readonly prompt_scheduled_task_id: string | null;
        }>`
          SELECT t.payload_json, r.run_id, r.provider_instance_id, r.completed_at,
            message.message_id, message.payload_json AS message_payload_json,
            json_extract(r.payload_json, '$.freshContext') AS fresh_context,
            -- An in-place restart replaces userMessageId; the run's first prompt keeps its schedule.
            (
              SELECT json_extract(prompt.payload_json, '$.scheduledTaskId')
              FROM orchestration_v2_projection_turn_items prompt
              WHERE prompt.thread_id = t.thread_id AND prompt.run_id = r.run_id
                AND prompt.type = 'user_message' AND json_valid(prompt.payload_json)
              ORDER BY prompt.ordinal ASC
              LIMIT 1
            ) AS prompt_scheduled_task_id,
            (
              SELECT json_extract(error.payload_json, '$.failure.code')
              FROM orchestration_v2_projection_turn_items error
              WHERE error.thread_id = t.thread_id AND error.run_id = r.run_id
                AND error.type = 'error' AND error.status = 'failed'
                AND error.node_id IS json_extract(r.payload_json, '$.rootNodeId')
                AND json_extract(error.payload_json, '$.failure.code') IN ${sql.in(recoveryFailureCodes)}
              ORDER BY error.updated_at DESC, error.ordinal DESC, error.turn_item_id DESC
              LIMIT 1
            ) AS error_code,
            EXISTS (
              SELECT 1 FROM orchestration_v2_projection_turn_items work
              WHERE work.thread_id = t.thread_id AND work.run_id = r.run_id
                AND work.type NOT IN ${sql.in(NON_WORK_TURN_ITEM_TYPES)}
                AND NOT (
                  work.type = 'command_execution'
                  AND work.provider_turn_id IS NULL
                  AND json_valid(work.payload_json)
                  AND json_extract(work.payload_json, '$.input') = ${WORKSPACE_PREPARATION_INPUT}
                )
            ) AS work_done
          FROM orchestration_v2_projection_threads t
          INNER JOIN orchestration_v2_projection_runs r ON r.run_id = (
            SELECT latest.run_id FROM orchestration_v2_projection_runs latest
            WHERE latest.thread_id = t.thread_id
              AND latest.status <> 'queued'
              AND NOT (
                latest.status = 'cancelled'
                AND json_extract(latest.payload_json, '$.startedAt') IS NULL
              )
            ORDER BY latest.completed_at IS NULL DESC, latest.completed_at DESC,
              latest.ordinal DESC, latest.run_id DESC
            LIMIT 1
          ) AND r.status = 'failed' AND r.completed_at > ${cutoff}
          INNER JOIN orchestration_v2_projection_messages message
            ON message.message_id = json_extract(r.payload_json, '$.userMessageId')
          WHERE t.deleted_at IS NULL
            -- Read only the recent failures, not every error the threads ever had.
            AND t.thread_id IN (
              SELECT failure.thread_id FROM orchestration_v2_projection_turn_items failure
              WHERE failure.type = 'error' AND failure.status = 'failed'
                AND failure.updated_at > ${cutoff}
                AND json_extract(failure.payload_json, '$.failure.code') IN ${sql.in(recoveryFailureCodes)}
            )
            AND json_extract(t.payload_json, '$.archivedAt') IS NULL
            AND json_extract(t.payload_json, '$.settledOverride') IS NOT 'settled'
            AND EXISTS (
              SELECT 1 FROM orchestration_v2_projection_turn_items error
              WHERE error.thread_id = t.thread_id AND error.run_id = r.run_id
                AND error.type = 'error' AND error.status = 'failed'
                AND error.node_id IS json_extract(r.payload_json, '$.rootNodeId')
                AND json_extract(error.payload_json, '$.failure.code') IN ${sql.in(recoveryFailureCodes)}
            )
            AND NOT EXISTS (
              SELECT 1 FROM orchestration_v2_projection_runtime_requests request
              WHERE request.thread_id = t.thread_id AND request.status = 'pending'
            )
          ORDER BY t.thread_id
        `;
        const candidates: Array<ProjectionSignedOutCandidate> = [];
        for (const row of rows) {
          const thread = yield* decodeThreadPayload(row.payload_json);
          const message = yield* decodeMessagePayload(row.message_payload_json);
          const { text, context, attachments } = message;
          const scheduledTaskId =
            message.scheduledTaskId ??
            (row.prompt_scheduled_task_id === null
              ? undefined
              : ScheduledTaskId.make(row.prompt_scheduled_task_id));
          // Only a run with no work fails over, so only its chain's scheduled task matters.
          const origin =
            row.work_done === 1
              ? undefined
              : yield* loadOriginScheduledTask(thread.id, RunId.make(row.run_id));
          const scheduled = scheduledTaskId !== undefined || origin?.taskId != null;
          candidates.push({
            id: thread.id,
            projectId: thread.projectId,
            providerInstanceId: thread.providerInstanceId,
            modelSelection: thread.modelSelection,
            archivedAt: thread.archivedAt,
            settledOverride: thread.settledOverride,
            snoozedUntil: thread.snoozedUntil ?? null,
            runtimeMode: thread.runtimeMode,
            latestRunId: RunId.make(row.run_id),
            latestRunProviderInstanceId:
              row.provider_instance_id === null
                ? null
                : ProviderInstanceId.make(row.provider_instance_id),
            latestRunCompletedAt: DateTime.makeUnsafe(row.completed_at),
            latestRunUserMessageId: MessageId.make(row.message_id),
            workDone: row.work_done === 1,
            ...(row.error_code === null ? {} : { failureCode: row.error_code }),
            ...(scheduled ? { scheduled: true } : {}),
            authRefreshFailovers: origin?.authRefreshFailovers ?? 0,
            ...(row.fresh_context === 1 ? { freshContext: true as const } : {}),
            ...(origin?.fallbacks === undefined
              ? {}
              : { fallbackModelSelections: origin.fallbacks }),
            message: {
              text,
              attachments,
              ...(context === undefined ? {} : { context }),
              ...(scheduledTaskId === undefined ? {} : { scheduledTaskId }),
            },
          });
        }
        return candidates;
      },
      Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
    );

    // The model-scoped refusals on one account that later work in their scope lifts: a completed
    // run or an answered attempt, started after them. Reads each later model once with its latest
    // start, from the earliest refusal.
    const liftedScopedRefusals = Effect.fn("ProjectionStore.liftedScopedRefusals")(function* <
      Refusal extends { readonly refused_at: string; readonly model_scope: string },
    >(
      instanceId: ProviderInstanceId,
      refusals: ReadonlyArray<Refusal>,
      coversScope: UsageScopeMatcher,
    ) {
      const since = refusals
        .map((refusal) => refusal.refused_at)
        .reduce((earliest, at) => (Date.parse(at) < Date.parse(earliest) ? at : earliest));
      const held = new Set(refusals);
      let after = "";
      while (held.size > 0) {
        // A run started after the refusal also completed after it, so completed_at only narrows
        // the index range; the start decides. An answered attempt counts with its run's model only
        // until a restart supersedes it: the restart can move the run to another model or account.
        const models = yield* sql<{ readonly model: string; readonly started_at: string }>`
          SELECT model, MAX(started_at) AS started_at FROM (
            SELECT json_extract(later.payload_json, '$.modelSelection.model') AS model,
              json_extract(later.payload_json, '$.startedAt') AS started_at
            FROM orchestration_v2_projection_runs later
            WHERE later.provider_instance_id = ${instanceId}
              AND later.status = 'completed'
              AND later.completed_at > ${since}
              AND julianday(json_extract(later.payload_json, '$.startedAt')) > julianday(${since})
            UNION ALL
            SELECT json_extract(answered_run.payload_json, '$.modelSelection.model'),
              json_extract(answered_attempt.payload_json, '$.startedAt')
            FROM orchestration_v2_projection_run_attempts answered_attempt
            INNER JOIN orchestration_v2_projection_runs answered_run
              ON answered_run.run_id = answered_attempt.run_id
            WHERE answered_attempt.provider_instance_id = ${instanceId}
              AND answered_attempt.status <> 'superseded'
              AND CASE WHEN json_valid(answered_attempt.payload_json)
                THEN json_extract(answered_attempt.payload_json, '$.startedAt') END > ${since}
              AND julianday(json_extract(answered_attempt.payload_json, '$.startedAt'))
                > julianday(${since})
              AND EXISTS (
                SELECT 1 FROM orchestration_v2_projection_provider_turns answered
                INDEXED BY orchestration_v2_projection_provider_turns_answered_attempt_idx
                WHERE answered.run_attempt_id = answered_attempt.attempt_id
                  AND json_valid(answered.payload_json)
                  AND json_extract(answered.payload_json, '$.tokenUsage') IS NOT NULL
              )
          )
          WHERE model > ${after}
          GROUP BY model
          ORDER BY model
          LIMIT ${LATER_MODELS_PAGE}
        `;
        for (const refusal of held) {
          const refusedMs = Date.parse(refusal.refused_at);
          if (
            models.some(
              (row) =>
                Date.parse(row.started_at) > refusedMs &&
                coversScope(instanceId, refusal.model_scope, row.model),
            )
          )
            held.delete(refusal);
        }
        if (models.length < LATER_MODELS_PAGE) break;
        after = models.at(-1)!.model;
      }
      return refusals.filter((refusal) => !held.has(refusal));
    });

    const liftUsageLimitHolds = Effect.fn("ProjectionStore.liftUsageLimitHolds")(
      function* (instanceId: ProviderInstanceId, now: DateTime.Utc) {
        yield* sql`
          INSERT INTO orchestration_v2_usage_limit_lifts (provider_instance_id, lifted_at)
          VALUES (${instanceId}, ${DateTime.formatIso(now)})
          ON CONFLICT (provider_instance_id) DO UPDATE SET lifted_at = excluded.lifted_at
        `;
      },
      Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
    );

    let usageLimitRefusalsTablePresent = false;
    const hasUsageLimitRefusalsTable = Effect.fn("ProjectionStore.hasUsageLimitRefusalsTable")(
      function* () {
        if (usageLimitRefusalsTablePresent) return true;
        const rows = yield* sql<{ readonly present: number }>`
          SELECT 1 AS present
          FROM sqlite_master
          WHERE type = 'table' AND name = 'orchestration_v2_usage_limit_refusals'
          LIMIT 1
        `;
        if (rows.length > 0) {
          usageLimitRefusalsTablePresent = true;
          return true;
        }
        return false;
      },
    );

    const recordUsageLimitRefusal = Effect.fn("ProjectionStore.recordUsageLimitRefusal")(
      function* (input: {
        readonly providerInstanceId: ProviderInstanceId;
        readonly refusedAt: DateTime.Utc;
        readonly resetAt?: string | null;
        readonly code?: string | null;
        readonly modelScope?: string | null;
      }) {
        if (!(yield* hasUsageLimitRefusalsTable())) return;
        const refusedAtIso = DateTime.formatIso(input.refusedAt);
        const resetAt = normalizeUsageLimitResetAt(input.resetAt, input.refusedAt);
        const code = input.code ?? null;
        const modelScope = input.modelScope ?? null;
        yield* sql`
          DELETE FROM orchestration_v2_usage_limit_refusals
          WHERE COALESCE(
            julianday(reset_at),
            julianday(refused_at, '+5 hours')
          ) <= julianday(${refusedAtIso})
        `;
        yield* sql`
          INSERT INTO orchestration_v2_usage_limit_refusals (
            provider_instance_id,
            refused_at,
            reset_at,
            code,
            model_scope
          )
          VALUES (${input.providerInstanceId}, ${refusedAtIso}, ${resetAt}, ${code}, ${modelScope})
        `;
      },
      Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
    );

    const getUsageLimitedProviderInstances = Effect.fn(
      "ProjectionStore.getUsageLimitedProviderInstances",
    )(
      function* (now: DateTime.Utc, coversScope: UsageScopeMatcher) {
        // Every failure counts, so an account that refused one thread is skipped for all of them.
        // Work on that account started after the refusal lifts it early, as when the account's
        // sign-in changed or its plan reset: a completed run, or an attempt the provider answered
        // with token usage while it still runs. For a model-scoped refusal only work in its scope.
        const nowIso = DateTime.formatIso(now);
        const authRefreshCutoffIso = DateTime.formatIso(
          DateTime.subtract(now, { milliseconds: AUTH_REFRESH_FAILURE_COOLDOWN_MS }),
        );
        const includeSilentRefusals = yield* hasUsageLimitRefusalsTable();
        const silentRefusalsUnion = includeSilentRefusals
          ? sql`
            UNION ALL
            -- Silent failover refusals recorded without a visible error turn item.
            SELECT silent.provider_instance_id,
              silent.reset_at,
              silent.refused_at,
              silent.code,
              silent.model_scope
            FROM orchestration_v2_usage_limit_refusals silent
            WHERE (
              CASE
                WHEN silent.code = ${AUTH_REFRESH_FAILED_FAILURE_CODE} THEN
                  COALESCE(julianday(silent.reset_at), julianday(${nowIso}) + 1) > julianday(${nowIso})
                  AND julianday(silent.refused_at) > julianday(${authRefreshCutoffIso})
                ELSE
                  COALESCE(
                    julianday(silent.reset_at),
                    julianday(silent.refused_at, '+5 hours')
                  ) > julianday(${nowIso})
              END
            )
              AND (
                silent.code IS NOT ${MODEL_NOT_SUPPORTED_FAILURE_CODE}
                OR NULLIF(silent.model_scope, '') IS NOT NULL
              )
          `
          : sql.literal("");
        const rows = yield* sql<{
          readonly provider_instance_id: string;
          readonly reset_at: string | null;
          readonly refused_at: string;
          readonly code: string | null;
          readonly model_scope: string | null;
        }>`
          WITH refusals AS (
            SELECT failure.thread_id, failure.run_id, failure.node_id, ${sql.literal(turnItemPayloadSql("failure"))} AS payload_json
            FROM orchestration_v2_projection_turn_items failure
            WHERE failure.type = 'error' AND failure.status = 'failed'
              AND json_valid(failure.payload_json)
              AND json_extract(failure.payload_json, '$.failure.class') = 'usage_limit'
              -- The latest a refusal can hold: its reset, else usageHoldMs (at most five hours).
              -- These filters and this exact expression are the hold-end index's (CodeShip
              -- migration 18); any difference drops the index.
              AND COALESCE(
                julianday(json_extract(failure.payload_json, '$.failure.resetAt')),
                julianday(failure.updated_at, '+5 hours')
              ) > julianday(${nowIso})
            UNION ALL
            -- A model this account's login cannot run holds that model like a model-scoped limit
            -- with no reset: the account's own model list still offers it. Unscoped rows are
            -- ignored so a missing modelScope never locks out the entire account for 5 hours.
            SELECT refused.thread_id, refused.run_id, refused.node_id, ${sql.literal(turnItemPayloadSql("refused"))} AS payload_json
            FROM orchestration_v2_projection_turn_items refused
            WHERE refused.type = 'error' AND refused.status = 'failed'
              AND json_extract(refused.payload_json, '$.failure.code') = ${MODEL_NOT_SUPPORTED_FAILURE_CODE}
              AND NULLIF(json_extract(refused.payload_json, '$.failure.modelScope'), '') IS NOT NULL
              AND julianday(refused.updated_at, '+5 hours') > julianday(${nowIso})
            UNION ALL
            -- A turn the provider holds until the reset; the first status term matches the
            -- live-item partial index.
            SELECT held.thread_id, held.run_id, held.node_id, ${sql.literal(turnItemPayloadSql("held"))} AS payload_json
            FROM orchestration_v2_projection_turn_items held
            WHERE held.status IN ('pending', 'running', 'waiting')
              AND held.status = 'running'
              AND held.type = 'error'
              AND json_extract(held.payload_json, '$.failure.class') = 'usage_limit'
          ),
          limited AS (
            -- A restart moves its run to the new account; the attempt keeps the one it ran on.
            SELECT COALESCE(attempt.provider_instance_id, r.provider_instance_id) AS provider_instance_id,
              json_extract(refusal.payload_json, '$.failure.resetAt') AS reset_at,
              json_extract(refusal.payload_json, '$.updatedAt') AS refused_at,
              json_extract(refusal.payload_json, '$.failure.code') AS code,
              json_extract(refusal.payload_json, '$.failure.modelScope') AS model_scope
            FROM refusals refusal
            INNER JOIN orchestration_v2_projection_runs r ON r.run_id = refusal.run_id
            LEFT JOIN orchestration_v2_projection_run_attempts attempt
              ON attempt.thread_id = refusal.thread_id
              AND attempt.run_id = refusal.run_id
              AND attempt.root_node_id = refusal.node_id
            WHERE julianday(json_extract(refusal.payload_json, '$.failure.resetAt')) IS NULL
              OR julianday(json_extract(refusal.payload_json, '$.failure.resetAt')) > julianday(${nowIso})
            ${silentRefusalsUnion}
          ),
          held AS (
            -- One account-wide row per known or unknown reset, keeping short auth-refresh
            -- cooldowns separate so they never overwrite longer usage-limit holds. A model-scoped
            -- row per scope and reset: its latest refusal is the last a later run lifts.
            SELECT limited.*, ROW_NUMBER() OVER (
              PARTITION BY provider_instance_id, model_scope,
                CASE WHEN code = ${AUTH_REFRESH_FAILED_FAILURE_CODE} THEN 1 ELSE 0 END,
                reset_at IS NULL,
                CASE WHEN model_scope IS NULL THEN NULL ELSE reset_at END
              ORDER BY julianday(reset_at) DESC, julianday(refused_at) DESC
            ) AS priority
            FROM limited
            WHERE provider_instance_id IS NOT NULL
              AND NOT EXISTS (
                SELECT 1 FROM orchestration_v2_usage_limit_lifts lift
                WHERE lift.provider_instance_id = limited.provider_instance_id
                  AND julianday(lift.lifted_at) >= julianday(limited.refused_at)
              )
              AND (model_scope IS NOT NULL OR (NOT EXISTS (
                SELECT 1 FROM orchestration_v2_projection_runs later
                WHERE later.provider_instance_id = limited.provider_instance_id
                  AND later.status = 'completed'
                  AND later.completed_at > limited.refused_at
                  AND julianday(json_extract(later.payload_json, '$.startedAt'))
                    > julianday(limited.refused_at)
              ) AND NOT EXISTS (
                SELECT 1 FROM orchestration_v2_projection_run_attempts answered_attempt
                WHERE answered_attempt.provider_instance_id = limited.provider_instance_id
                  AND CASE WHEN json_valid(answered_attempt.payload_json)
                    THEN json_extract(answered_attempt.payload_json, '$.startedAt') END
                    > limited.refused_at
                  AND julianday(json_extract(answered_attempt.payload_json, '$.startedAt'))
                    > julianday(limited.refused_at)
                  AND EXISTS (
                    SELECT 1 FROM orchestration_v2_projection_provider_turns answered
                    INDEXED BY orchestration_v2_projection_provider_turns_answered_attempt_idx
                    WHERE answered.run_attempt_id = answered_attempt.attempt_id
                      AND json_valid(answered.payload_json)
                      AND json_extract(answered.payload_json, '$.tokenUsage') IS NOT NULL
                  )
              )))
          )
          SELECT provider_instance_id, reset_at, refused_at, code, model_scope
          FROM held WHERE priority = 1
        `;
        const scopedRefusals = Map.groupBy(
          rows.filter(
            (row): row is (typeof rows)[number] & { readonly model_scope: string } =>
              row.model_scope !== null,
          ),
          (row) => ProviderInstanceId.make(row.provider_instance_id),
        );
        const lifted = new Set<(typeof rows)[number]>();
        for (const [instanceId, refusals] of scopedRefusals) {
          for (const refusal of yield* liftedScopedRefusals(instanceId, refusals, coversScope)) {
            lifted.add(refusal);
          }
        }
        const limited = new Map<ProviderInstanceId, ReadonlyArray<RecordedUsageLimit>>();
        for (const row of rows) {
          if (lifted.has(row)) continue;
          const instanceId = ProviderInstanceId.make(row.provider_instance_id);
          const refusal: RecordedUsageLimit = {
            resetAt: row.reset_at,
            refusedAt: row.refused_at,
            ...(row.code === CHATGPT_APP_CAP_CODE ? { appCap: true as const } : {}),
            ...(row.code === AUTH_REFRESH_FAILED_FAILURE_CODE
              ? { authRefreshFailure: true as const }
              : {}),
            ...(row.code === "api_credit_exhausted" || row.code === "api_credit_rate_limited"
              ? { apiCredit: true as const }
              : {}),
            ...(row.model_scope === null ? {} : { modelScope: row.model_scope }),
          };
          limited.set(instanceId, [...(limited.get(instanceId) ?? []), refusal]);
        }
        return limited;
      },
      Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
    );

    const getLimitRecoveryWakeAt = Effect.fn("ProjectionStore.getLimitRecoveryWakeAt")(
      function* (now: DateTime.Utc, options?: { readonly waiting?: boolean }) {
        const nowIso = DateTime.formatIso(now);
        const waiting = options?.waiting === true ? 1 : 0;
        const rows = yield* sql<{
          readonly reset_ms: number | null;
          readonly snooze_ms: number | null;
        }>`
          SELECT
            MIN(CASE WHEN auto_resume = 1 AND julianday(reset_at) > julianday(${nowIso})
              THEN (julianday(reset_at) - 2440587.5) * 86400000 END) AS reset_ms,
            MIN(CASE WHEN julianday(snoozed_until) > julianday(${nowIso})
              THEN (julianday(snoozed_until) - 2440587.5) * 86400000 END) AS snooze_ms
          FROM (
            SELECT json_extract(payload_json, '$.limitRecovery.resetAt') AS reset_at,
              json_extract(payload_json, '$.limitRecovery.autoResume') AS auto_resume,
              json_extract(payload_json, '$.snoozedUntil') AS snoozed_until
            FROM orchestration_v2_projection_threads
            WHERE deleted_at IS NULL
              AND (
                json_extract(payload_json, '$.limitRecovery.autoResume') = 1
                OR (${waiting} = 1 AND json_extract(payload_json, '$.snoozedUntil') IS NOT NULL)
              )
          )
        `;
        const wakes = [rows[0]?.reset_ms, rows[0]?.snooze_ms].filter(
          (value): value is number => value != null,
        );
        return wakes.length === 0 ? null : Math.round(Math.min(...wakes));
      },
      Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
    );

    const getNetworkRecoveryCandidates = Effect.fn("ProjectionStore.getNetworkRecoveryCandidates")(
      function* (options: Parameters<ProjectionStoreV2Shape["getNetworkRecoveryCandidates"]>[0]) {
        const nowIso = DateTime.formatIso(options.now);
        const sinceIso = DateTime.formatIso(options.since);
        // isProviderOverloadFailure, or a lost connection.
        const passingFailure = (alias: "failure" | "item") => {
          const failure = sql.literal(`json_extract(${alias}.payload_json, '$.failure.class')`);
          const code = sql.literal(`json_extract(${alias}.payload_json, '$.failure.code')`);
          return sql`(${failure} = 'transport_error'
            OR (${failure} = 'provider_error' AND ${code} IN ${sql.in(PROVIDER_OVERLOAD_FAILURE_CODES)}))`;
        };
        const rows = yield* sql<{
          readonly thread_id: string;
          readonly run_payload_json: string;
          readonly failure_class: OrchestrationV2ProviderFailure["class"];
          readonly failure_code: string | null;
          readonly failure_detail: string | null;
          readonly last_work_at: string | null;
          readonly held_queue: number;
        }>`
          SELECT t.thread_id, r.payload_json AS run_payload_json,
            json_extract(item.payload_json, '$.failure.class') AS failure_class,
            json_extract(item.payload_json, '$.failure.code') AS failure_code,
            json_extract(item.payload_json, '$.failure.detail') AS failure_detail,
            EXISTS (
              SELECT 1 FROM orchestration_v2_projection_runs queued
              WHERE queued.thread_id = t.thread_id AND queued.status = 'queued'
                AND json_extract(queued.payload_json, '$.queueHeldByFailure') = r.run_id
            ) AS held_queue,
            -- By run alone: the thread's index would walk every earlier run of one that did nothing.
            (
              SELECT work.updated_at FROM orchestration_v2_projection_turn_items work
              WHERE work.run_id = r.run_id AND work.type IN ${sql.in(RECOVERY_WORK_ITEM_TYPES)}
              ORDER BY work.ordinal DESC
              LIMIT 1
            ) AS last_work_at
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
          ) AND r.status = 'failed'
          INNER JOIN orchestration_v2_projection_turn_items item ON item.turn_item_id = (
            SELECT error.turn_item_id FROM orchestration_v2_projection_turn_items error
            WHERE error.thread_id = t.thread_id AND error.run_id = r.run_id
              AND error.type = 'error' AND error.status = 'failed'
              AND error.node_id IS json_extract(r.payload_json, '$.rootNodeId')
            ORDER BY error.updated_at DESC, error.ordinal DESC, error.turn_item_id DESC
            LIMIT 1
          )
          WHERE t.deleted_at IS NULL
            ${options.threadId === undefined ? sql`` : sql`AND t.thread_id = ${options.threadId}`}
            -- Only recent failures of these kinds qualify; this keeps the per-tick latest-run
            -- lookup off every other thread.
            AND t.thread_id IN (
              SELECT failure.thread_id FROM orchestration_v2_projection_turn_items failure
              WHERE failure.type = 'error' AND failure.status = 'failed'
                AND failure.updated_at >= ${sinceIso}
                AND ${passingFailure("failure")}
            )
            AND ${passingFailure("item")}
            AND julianday(r.completed_at) >= julianday(${sinceIso})
            -- A delegated child is its parent's call: the parent may already have replaced it.
            AND json_extract(t.payload_json, '$.lineage.relationshipToParent') IS NOT 'subagent'
            -- Linked routing failures use the restart continuation lane, which the parent follows.
            AND NOT (
              json_extract(t.payload_json, '$.delegatedFrom') IS NOT NULL
              AND json_extract(item.payload_json, '$.failure.code') IS ${CODEX_WORKSPACE_ROUTING_FAILURE_CODE}
            )
            AND json_extract(t.payload_json, '$.archivedAt') IS NULL
            AND json_extract(t.payload_json, '$.settledOverride') IS NOT 'settled'
            AND json_extract(t.payload_json, '$.settledAt') IS NULL
            AND (
              json_extract(t.payload_json, '$.snoozedUntil') IS NULL
              OR julianday(json_extract(t.payload_json, '$.snoozedUntil')) <= julianday(${nowIso})
            )
            AND NOT EXISTS (
              SELECT 1 FROM orchestration_v2_projection_runtime_requests request
              WHERE request.thread_id = t.thread_id AND request.status = 'pending'
            )
            -- A Stop that reached the failed run leaves it to the person.
            AND NOT EXISTS (
              SELECT 1 FROM orchestration_v2_projection_turn_items stop
              WHERE stop.thread_id = t.thread_id AND stop.run_id = r.run_id
                AND stop.type = 'run_interrupt_request'
            )
            -- An eligible queued run already has an admission path. A failure-held queue
            -- waits until its failed run retries, including holds stored by older servers.
            AND NOT EXISTS (
              SELECT 1 FROM orchestration_v2_projection_runs queued
              WHERE queued.thread_id = t.thread_id AND queued.status = 'queued'
                AND (
                  json_extract(queued.payload_json, '$.queueHeld') IS NOT 1
                  OR json_extract(queued.payload_json, '$.queueHeldByFailure') IS NOT r.run_id
                )
            )
            AND NOT EXISTS (
              SELECT 1 FROM orchestration_v2_effect_outbox continuation
              WHERE continuation.effect_id = 'effect:restart-continuation:' || r.run_id
                AND continuation.status IN ('pending', 'running')
            )
          ORDER BY r.completed_at, t.thread_id
          LIMIT 50
        `;
        const candidates: Array<ProjectionNetworkRecoveryCandidate> = [];
        for (const row of rows) {
          candidates.push({
            threadId: ThreadId.make(row.thread_id),
            run: yield* decodeRunPayload(row.run_payload_json),
            overloaded:
              isProviderOverloadFailure({
                class: row.failure_class,
                code: row.failure_code,
              }) || row.failure_detail === ACP_CATALOG_UNAVAILABLE_FAILURE_DETAIL,
            lastWorkAt: row.last_work_at === null ? null : DateTime.makeUnsafe(row.last_work_at),
            undelivered: isUndeliveredFailure({ code: row.failure_code }),
            heldQueue: row.held_queue === 1,
          });
        }
        return candidates;
      },
      Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
    );

    const getRecoveryThreadIds = Effect.fn("ProjectionStore.getRecoveryThreadIds")(
      function* (
        kind: ProjectionRecoveryKind,
        projects?: {
          readonly include?: ReadonlyArray<string>;
          readonly exclude?: ReadonlyArray<string>;
        },
      ) {
        const candidates = (() => {
          switch (kind) {
            case "queued-runs":
              return sql`
                SELECT thread_id FROM orchestration_v2_projection_runs
                WHERE status = 'queued'
                  AND NOT EXISTS (
                    SELECT 1 FROM orchestration_v2_projection_runs AS active
                    WHERE active.thread_id = orchestration_v2_projection_runs.thread_id
                      AND active.status IN ('preparing', 'starting', 'running', 'waiting')
                  )
              `;
            case "unread-steers":
              return sql`
                SELECT item.thread_id FROM orchestration_v2_projection_turn_items AS item
                JOIN orchestration_v2_projection_runs AS run ON run.run_id = item.run_id
                WHERE item.type = 'user_message' AND item.status = 'pending'
                  AND run.status IN ('completed', 'interrupted', 'failed', 'cancelled')
                  AND CASE WHEN json_valid(item.payload_json)
                    THEN json_extract(item.payload_json, '$.inputIntent') IN ('steer', 'promoted_queued_to_steer')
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
                WHERE CASE WHEN json_valid(child.payload_json) THEN
                  json_extract(child.payload_json, '$.lineage.relationshipToParent') = 'subagent'
                  AND json_extract(child.payload_json, '$.lineage.parentThreadId') IS NOT NULL
                  AND json_extract(child.payload_json, '$.forkedFrom.type') = 'node'
                  ELSE 0 END
                  AND (EXISTS (
                    SELECT 1 FROM orchestration_v2_projection_runs AS requested
                    JOIN orchestration_v2_projection_subagents AS task
                      ON task.subagent_id = json_extract(requested.payload_json, '$.delegatedTaskId')
                    WHERE requested.thread_id = child.thread_id
                      AND requested.status IN ('completed', 'interrupted', 'failed', 'cancelled', 'rolled_back')
                      AND task.child_thread_id = child.thread_id
                      AND json_extract(task.payload_json, '$.origin') = 'app_owned'
                      AND json_extract(task.payload_json, '$.result') IS NULL
                  ) OR (
                    -- The original task still waits for the latest unheld work.
                    (SELECT status FROM orchestration_v2_projection_runs
                     WHERE thread_id = child.thread_id
                       AND NOT (status = 'queued' AND json_extract(payload_json, '$.queueHeld') IS 1)
                     ORDER BY ordinal DESC LIMIT 1
                    ) IN ('completed', 'interrupted', 'failed', 'cancelled', 'rolled_back')
                    AND NOT EXISTS (
                    SELECT 1 FROM orchestration_v2_projection_context_transfers
                    WHERE source_thread_id = child.thread_id
                      AND target_thread_id = json_extract(child.payload_json, '$.lineage.parentThreadId')
                      AND type = 'subagent_result'
                  )))
              `;
            case "restart-continuations":
              return sql`
                SELECT thread_id FROM (
                  SELECT bindings.thread_id
                  FROM orchestration_v2_projection_provider_sessions AS sessions
                  JOIN orchestration_v2_projection_provider_session_bindings AS bindings
                    ON bindings.provider_session_id = sessions.provider_session_id
                  WHERE sessions.status NOT IN ('stopped', 'error')
                  UNION
                  SELECT thread_id FROM orchestration_v2_projection_provider_sessions AS sessions
                  WHERE status NOT IN ('stopped', 'error') AND thread_id IS NOT NULL
                    AND NOT EXISTS (
                      SELECT 1 FROM orchestration_v2_projection_provider_session_bindings AS bindings
                      WHERE bindings.provider_session_id = sessions.provider_session_id
                    )
                )
                -- A live session alone continues nothing: restartContinuationRun
                -- also needs an active provider thread or open background work.
                WHERE thread_id IN (
                  SELECT thread_id FROM orchestration_v2_projection_provider_threads
                  WHERE status = 'active'
                    OR CASE WHEN json_valid(payload_json)
                      THEN json_array_length(payload_json, '$.pendingBackgroundTasks') > 0
                      ELSE 0 END
                  UNION
                  SELECT thread_id FROM orchestration_v2_projection_turn_items
                  WHERE type IN ('command_execution', 'dynamic_tool', 'subagent')
                    AND status IN ('pending', 'running', 'waiting')
                )
                UNION
                -- Neither a run cut before its provider took the prompt nor a continuation not yet
                -- started needs a live session to start again.
                SELECT thread_id FROM orchestration_v2_projection_runs
                WHERE status IN ('preparing', 'starting', 'running')
              `;
            // The chats with work a restart cuts. Unlike "runtime", a live session alone does
            // not count: one shared Codex session binds every chat that ever used it.
            case "restart-hold":
              return sql`
                WITH background_provider_threads AS MATERIALIZED (
                  SELECT provider_thread_id, thread_id
                  FROM orchestration_v2_projection_provider_threads
                  WHERE CASE WHEN json_valid(payload_json)
                    THEN json_array_length(payload_json, '$.pendingBackgroundTasks') > 0
                    ELSE 0 END
                )
                SELECT thread_id FROM orchestration_v2_projection_runs
                WHERE status IN ('preparing', 'starting', 'running', 'waiting')
                UNION
                SELECT thread_id FROM background_provider_threads
                UNION
                SELECT subagents.thread_id FROM background_provider_threads
                CROSS JOIN orchestration_v2_projection_subagents AS subagents
                  ON subagents.provider_thread_id = background_provider_threads.provider_thread_id
                WHERE subagents.origin = 'provider_native'
                UNION
                SELECT item.thread_id FROM orchestration_v2_projection_turn_items AS item
                WHERE NOT EXISTS (
                    SELECT 1 FROM orchestration_v2_projection_runs AS run
                    WHERE run.run_id = item.run_id AND run.status = 'rolled_back'
                  )
                  AND type IN ('command_execution', 'dynamic_tool', 'subagent')
                  AND status IN ('pending', 'running', 'waiting')
              `;
            // For passes that run once per start or stop: a live session puts every chat it
            // binds here, and one shared Codex session binds most chats.
            case "runtime":
              return sql`
                WITH pending_provider_threads AS MATERIALIZED (
                  SELECT provider_thread_id, thread_id, owner_node_id
                  FROM orchestration_v2_projection_provider_threads
                  WHERE status = 'active'
                    OR CASE WHEN json_valid(payload_json)
                      THEN json_array_length(payload_json, '$.pendingBackgroundTasks') > 0
                      ELSE 0 END
                )
                SELECT thread_id FROM orchestration_v2_projection_runs
                WHERE status IN ('preparing', 'starting', 'running', 'waiting')
                UNION
                -- A held queue already went through recovery; rereading it on
                -- every boot costs a projection read per held thread.
                SELECT thread_id FROM orchestration_v2_projection_runs
                WHERE status = 'queued'
                  AND CASE WHEN json_valid(payload_json)
                    THEN json_extract(payload_json, '$.queueHeld') IS NOT 1
                    ELSE 1 END
                UNION
                SELECT thread_id FROM orchestration_v2_projection_runtime_requests
                WHERE status = 'pending'
                UNION
                -- One bound thread stops a session; the other arms select the
                -- bound threads with work, so idle threads on a shared session stay out.
                SELECT (
                  SELECT bindings.thread_id
                  FROM orchestration_v2_projection_provider_session_bindings AS bindings
                  JOIN orchestration_v2_projection_threads AS threads
                    ON threads.thread_id = bindings.thread_id
                  WHERE bindings.provider_session_id = sessions.provider_session_id
                    AND threads.deleted_at IS NULL
                  ORDER BY bindings.thread_id LIMIT 1
                )
                FROM orchestration_v2_projection_provider_sessions AS sessions
                WHERE sessions.status NOT IN ('stopped', 'error')
                  OR (sessions.status = 'error' AND CASE WHEN json_valid(sessions.payload_json)
                    THEN json_array_length(sessions.payload_json, '$.extensionStatuses') > 0
                    ELSE 0 END)
                UNION
                -- A detach drops the binding but keeps the session's status.
                SELECT sessions.thread_id
                FROM orchestration_v2_projection_provider_sessions AS sessions
                WHERE sessions.status NOT IN ('stopped', 'error')
                  AND sessions.thread_id IS NOT NULL
                  AND NOT EXISTS (
                    SELECT 1 FROM orchestration_v2_projection_provider_session_bindings AS bindings
                    WHERE bindings.provider_session_id = sessions.provider_session_id
                  )
                UNION
                SELECT thread_id FROM pending_provider_threads
                UNION
                SELECT nodes.thread_id FROM pending_provider_threads
                CROSS JOIN orchestration_v2_projection_nodes AS nodes
                  ON nodes.node_id = pending_provider_threads.owner_node_id
                UNION
                -- A delegated task's chat recovers its own provider thread.
                SELECT subagents.thread_id FROM pending_provider_threads
                CROSS JOIN orchestration_v2_projection_subagents AS subagents
                  ON subagents.provider_thread_id = pending_provider_threads.provider_thread_id
                -- A delegated task's provider thread belongs to its child thread.
                WHERE subagents.origin = 'provider_native'
                UNION
                SELECT subagents.child_thread_id FROM orchestration_v2_projection_subagents AS subagents
                WHERE subagents.child_thread_id IS NOT NULL
                  AND EXISTS (
                    SELECT 1 FROM orchestration_v2_projection_nodes AS node
                      ${LIVE_NODES_INDEX}
                    WHERE node.thread_id = subagents.child_thread_id
                      AND node.status IN ('pending', 'starting', 'running', 'waiting')
                      AND node.run_id IS NULL
                      AND node.kind = 'root_turn'
                  )
                UNION
                -- No native subagent outlives the provider process that ran it.
                SELECT thread_id FROM orchestration_v2_projection_subagents
                WHERE origin = 'provider_native'
                  AND status IN ('pending', 'running', 'waiting')
                UNION
                SELECT item.thread_id FROM orchestration_v2_projection_turn_items AS item
                WHERE NOT EXISTS (
                    SELECT 1 FROM orchestration_v2_projection_runs AS run
                    WHERE run.run_id = item.run_id AND run.status = 'rolled_back'
                  )
                  AND type IN ('command_execution', 'dynamic_tool', 'subagent')
                  AND status IN ('pending', 'running', 'waiting')
                UNION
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
            ${kind === "queued-runs" || kind === "restart-hold" ? sql`AND archived_at IS NULL` : sql``}
          ORDER BY updated_at ASC, thread_id ASC
        `;
        return rows.map((row) => ThreadId.make(row.thread_id));
      },
      Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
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
        // Provider threads are scanned as plain payload_json: their pin lives in TEXT columns that
        // cannot make a row unreadable, so rebuilding every pin into the payload at boot is waste.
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
                ${table.name === "nodes" ? sql.literal(`${nodePayloadSql()} AS payload_json`) : table.name === "turn_items" ? sql.literal(`${turnItemPayloadSql()} AS payload_json`) : sql`payload_json`}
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

    const getTurnStartContext: ProjectionStoreV2Shape["getTurnStartContext"] = (threadId, runId) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const thread = yield* getThread(threadId);
            const runs = yield* sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_runs
              WHERE thread_id = ${threadId} ORDER BY ordinal ASC
            `.pipe(Effect.flatMap(decodeRows(decodeRunPayload, threadId)));
            const attempts = yield* sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_run_attempts
              WHERE thread_id = ${threadId} ORDER BY run_id ASC, attempt_ordinal ASC
            `.pipe(Effect.flatMap(decodeRows(decodeRunAttemptPayload, threadId)));
            const nodes = yield* sql<PayloadRow>`
              SELECT ${sql.literal(nodePayloadSql())} AS payload_json FROM orchestration_v2_projection_nodes
              -- Look up the root node by key, not every node in the thread.
              INDEXED BY sqlite_autoindex_orchestration_v2_projection_nodes_1
              WHERE thread_id = ${threadId} AND node_id IN (SELECT json_extract(payload_json, '$.rootNodeId') FROM orchestration_v2_projection_runs WHERE thread_id = ${threadId} AND run_id = ${runId}) ORDER BY node_id ASC
            `.pipe(Effect.flatMap(decodeRows(decodeNodePayload, threadId)));
            // Only the completed provider-native ones are routed. A long thread holds thousands of delegated ones.
            const subagents = yield* sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_subagents
              WHERE thread_id = ${threadId} AND origin = 'provider_native' AND status = 'completed' ORDER BY subagent_id ASC
            `.pipe(Effect.flatMap(decodeRows(decodeSubagentPayload, threadId)));
            const providerThreadSql = yield* selectProviderThreadPayloadSql();
            const providerThreads = yield* sql<PayloadRow>`
              SELECT ${sql.literal(providerThreadSql)} AS payload_json FROM orchestration_v2_projection_provider_threads
              WHERE thread_id = ${threadId} ORDER BY COALESCE(first_run_ordinal, 0), provider_thread_id ASC
            `.pipe(Effect.flatMap(decodeRows(decodeProviderThreadPayload, threadId)));
            const providerTurns = yield* sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_provider_turns
              WHERE thread_id = ${threadId} ORDER BY provider_thread_id ASC, ordinal ASC
            `.pipe(Effect.flatMap(decodeRows(decodeProviderTurnPayload, threadId)));
            const checkpointScopes = yield* sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_checkpoint_scopes
              WHERE thread_id = ${threadId} AND scope_id IN ${sql.in(nodes.flatMap((node) => (node.checkpointScopeId === null ? [] : [node.checkpointScopeId])))} ORDER BY ordinal_within_parent ASC, scope_id ASC
            `.pipe(Effect.flatMap(decodeRows(decodeCheckpointScopePayload, threadId)));
            const contextHandoffs = yield* sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_context_handoffs
              WHERE thread_id = ${threadId} ORDER BY rowid ASC
            `.pipe(Effect.flatMap(decodeRows(decodeContextHandoffPayload, threadId)));
            // The fork into this thread and the transfers its handoffs came from, not the thousands of delegated results.
            const contextTransfers = yield* sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_context_transfers
              WHERE (target_thread_id = ${threadId} AND type = 'fork')
                OR context_transfer_id IN (
                  SELECT json_extract(payload_json, '$.transferId')
                  FROM orchestration_v2_projection_context_handoffs WHERE thread_id = ${threadId}
                )
              ORDER BY rowid ASC
            `.pipe(Effect.flatMap(decodeRows(decodeContextTransferPayload, threadId)));
            const turnItems = yield* sql<PayloadRow>`
              SELECT ${sql.literal(turnItemPayloadSql())} AS payload_json FROM orchestration_v2_projection_turn_items
              -- Look up one run's items by key, not by walking the thread's whole history in ordinal order.
              INDEXED BY orchestration_v2_projection_turn_items_run_ordinal_idx
              WHERE thread_id = ${threadId} AND run_id = ${runId} ORDER BY ordinal ASC, turn_item_id ASC
            `.pipe(Effect.flatMap(decodeRows(decodeTurnItemPayload, threadId)));
            const providerSessions = yield* sql<PayloadRow>`
              SELECT sessions.payload_json FROM orchestration_v2_projection_provider_sessions AS sessions
              INNER JOIN orchestration_v2_projection_provider_session_bindings AS bindings
                ON bindings.provider_session_id = sessions.provider_session_id
              WHERE bindings.thread_id = ${threadId}
              ORDER BY sessions.updated_at ASC, sessions.provider_session_id ASC
            `.pipe(Effect.flatMap(decodeRows(decodeProviderSessionPayload, threadId)));
            const run = runs.find((source) => source.id === runId);
            const unsentSource = unsentManualContinuationSource(run, {
              runs,
              attempts,
              providerTurns,
            });
            const messageIds = [run, unsentSource].flatMap((source) =>
              source === undefined ? [] : [source.userMessageId],
            );
            // Earlier slash command turns defer context too; isSlashCommandMessage narrows the match.
            // The opening-user index has the same columns over every user message, so without
            // INDEXED BY SQLite can pick it and test the condition against the whole history.
            const messages = yield* sql<PayloadRow>`
              SELECT payload_json FROM (
                SELECT payload_json, created_at, message_id FROM orchestration_v2_projection_messages
                WHERE thread_id = ${threadId} AND message_id IN ${sql.in(messageIds)}
                UNION
                SELECT payload_json, created_at, message_id FROM orchestration_v2_projection_messages
                INDEXED BY orchestration_v2_projection_messages_deferred_command_idx
                WHERE thread_id = ${threadId} AND ${sql.literal(DEFERRED_COMMAND_MESSAGE_CONDITION)}
              ) ORDER BY created_at ASC, message_id ASC
            `.pipe(Effect.flatMap(decodeRows(decodeMessagePayload, threadId)));
            const conversation = yield* sql<{ present: number }>`
              SELECT EXISTS(
                SELECT 1 FROM orchestration_v2_projection_messages
                WHERE thread_id = ${threadId} AND role = 'user'
                    AND (lower(trim(json_extract(payload_json, '$.text'), ${JAVASCRIPT_TRIM_WHITESPACE})) <> '/compact'
                      OR json_array_length(payload_json, '$.attachments') > 0)
              ) AS present
            `;
            return {
              hasConversation:
                conversation[0]?.present === 1 ||
                inheritsForkConversation({ thread, contextTransfers, contextHandoffs }),
              thread,
              runs,
              attempts,
              nodes,
              subagents,
              providerSessions,
              providerThreads,
              providerTurns,
              messages,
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

    const getTurnStartHistory: ProjectionStoreV2Shape["getTurnStartHistory"] = Effect.fn(
      "ProjectionStore.getTurnStartHistory",
    )(
      function* (threadId, runIds) {
        const rows = yield* sql<PayloadRow>`
          SELECT ${sql.literal(turnItemPayloadSql())} AS payload_json FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ${threadId}
            AND type IN ('user_message','assistant_message','command_execution','error',
              'run_interrupt_result','file_change','proposed_plan')
            AND ${runIds === undefined ? sql`1` : sql`run_id IN ${sql.in(runIds)}`}
          ORDER BY ordinal ASC, turn_item_id ASC
        `;
        return yield* decodeRows(decodeTurnItemPayload, threadId)(rows);
      },
      (effect, threadId, _runIds) =>
        effect.pipe(Effect.mapError((cause) => new ProjectionStoreReadError({ threadId, cause }))),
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
          const threadRows = yield* sql<PayloadRow>`
            SELECT payload_json FROM orchestration_v2_projection_threads
            WHERE thread_id = ${threadId}
          `;
          if (threadRows[0] === undefined) {
            return yield* new ProjectionStoreThreadNotFoundError({ threadId });
          }
          const thread = yield* decodeThreadPayload(threadRows[0].payload_json);
          const providerThreadSql = yield* selectProviderThreadPayloadSql("provider_thread");
          // One worker round trip and one SQLite snapshot; decisions still read after the prior commit.
          const queries = {
            runs: sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_runs AS run
              WHERE run.thread_id = ${threadId}
                AND (
                  run.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                  OR run.run_id = (
                    SELECT latest.run_id FROM orchestration_v2_projection_runs AS latest
                    WHERE latest.thread_id = ${threadId}
                    ORDER BY latest.ordinal DESC LIMIT 1
                  )
                  -- Retain the latest ended run for each provider thread with lost
                  -- background work, including owners used before a handoff. An
                  -- unfinished run is read above and may prove never started.
                  OR run.run_id IN (
                    SELECT (
                      SELECT ended.run_id FROM orchestration_v2_projection_runs AS ended
                      WHERE ended.thread_id = ${threadId}
                        AND ended.provider_thread_id = roster.provider_thread_id
                        AND ended.status NOT IN (
                          'queued', 'preparing', 'starting', 'running', 'waiting', 'rolled_back'
                        )
                        -- A run that never started (see neverStarted) owns no work.
                        AND NOT (
                          json_type(ended.payload_json, '$.startedAt') = 'null'
                          AND json_type(ended.payload_json, '$.restartContinuationOfRunId') IS NULL
                        )
                      ORDER BY ended.completed_at IS NULL DESC, ended.completed_at DESC,
                        ended.ordinal DESC
                      LIMIT 1
                    )
                    FROM orchestration_v2_projection_provider_threads AS roster
                    WHERE roster.thread_id = ${threadId}
                      AND CASE WHEN json_valid(roster.payload_json)
                        THEN json_array_length(roster.payload_json, '$.pendingBackgroundTasks') > 0
                        ELSE 0 END
                  )
                  OR run.run_id IN (
                    SELECT item.run_id FROM orchestration_v2_projection_turn_items AS item
                    WHERE item.thread_id = ${threadId}
                      AND item.type IN ('command_execution', 'dynamic_tool', 'subagent')
                      AND item.status IN ('pending', 'running', 'waiting')
                      AND item.run_id IS NOT NULL
                  )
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
              SELECT ${sql.literal(nodePayloadSql("node"))} AS payload_json FROM orchestration_v2_projection_nodes AS node
                ${LIVE_NODES_INDEX}
              WHERE node.thread_id = ${threadId}
                AND node.status IN ('pending', 'starting', 'running', 'waiting')
                AND (
                  (node.run_id IS NULL AND node.kind = 'root_turn')
                  OR node.node_id IN (
                    SELECT node_id FROM orchestration_v2_projection_runtime_requests
                    WHERE thread_id = ${threadId} AND status = 'pending' AND kind = 'user_input'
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
                    SELECT json_extract(item.payload_json, '$.subagentId')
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
              WHERE subagent.thread_id = ${threadId}
                AND subagent.status IN ('pending', 'starting', 'running', 'waiting')
                AND (
                  subagent.origin = 'provider_native'
                  OR subagent.run_id IN (
                    SELECT run_id FROM orchestration_v2_projection_runs
                    WHERE thread_id = ${threadId}
                      AND status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                  )
                  OR subagent.subagent_id IN (
                    SELECT json_extract(item.payload_json, '$.subagentId')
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
              SELECT ${sql.literal(providerThreadSql)} AS payload_json
              FROM orchestration_v2_projection_provider_threads AS provider_thread
              WHERE provider_thread.provider_thread_id IN (
                  SELECT provider_thread_id FROM orchestration_v2_projection_provider_threads
                  WHERE thread_id = ${threadId}
                  UNION
                  -- Start with non-null owners; a thread can have a large settled node history.
                  SELECT owned.provider_thread_id
                  FROM orchestration_v2_projection_provider_threads AS owned
                    INDEXED BY orchestration_v2_projection_provider_threads_owner_idx
                  CROSS JOIN orchestration_v2_projection_nodes AS owner
                    ON owner.node_id = owned.owner_node_id
                  WHERE owned.owner_node_id IS NOT NULL AND owner.thread_id = ${threadId}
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
                  -- Work a provider process lost leaves the roster empty; the latest run carries it.
                  OR provider_thread.provider_thread_id = (
                    SELECT latest.provider_thread_id FROM orchestration_v2_projection_runs AS latest
                    WHERE latest.thread_id = ${threadId}
                      AND CASE WHEN json_valid(latest.payload_json)
                        THEN json_array_length(latest.payload_json, '$.restartCancelledBackgroundWork') > 0
                        ELSE 0 END
                      AND latest.ordinal = (
                        SELECT MAX(ordinal) FROM orchestration_v2_projection_runs
                        WHERE thread_id = ${threadId}
                      )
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
              SELECT ${sql.literal(turnItemPayloadSql("item"))} AS payload_json FROM orchestration_v2_projection_turn_items AS item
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
                    item.type = 'user_input_request'
                    AND json_extract(item.payload_json, '$.requestId') IN (
                      SELECT runtime_request_id FROM orchestration_v2_projection_runtime_requests
                      WHERE thread_id = ${threadId} AND status = 'pending' AND kind = 'user_input'
                    )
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
              SELECT ${section} AS section, payload_json, row_number() OVER () AS position
              FROM (${query})
            `,
          );
          const rows = yield* sql<PayloadRow & { readonly section: string }>`
            ${sql.join(" UNION ALL ", false)(sections)}
            ORDER BY section, position
          `;
          const readRows = (section: keyof typeof queries) =>
            rows.filter((row) => row.section === section);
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
            nodes,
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
      sql<PayloadRow>`
        SELECT payload_json FROM orchestration_v2_projection_threads
        WHERE thread_id = ${threadId}
      `.pipe(
        Effect.flatMap((rows) =>
          rows[0] === undefined ? Effect.succeed(null) : decodeThreadPayload(rows[0].payload_json),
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

    const requireThread = Effect.fn("ProjectionStore.requireThread")(function* (
      threadId: ThreadId,
    ) {
      const rows = yield* sql<{ readonly thread_id: string }>`
        SELECT thread_id FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId} LIMIT 1
      `;
      if (rows.length === 0) return yield* new ProjectionStoreThreadNotFoundError({ threadId });
    });
    const controlReadError = (threadId: ThreadId) => (cause: unknown) =>
      isProjectionStoreThreadNotFoundError(cause)
        ? cause
        : new ProjectionStoreReadError({ threadId, cause });

    const getPendingProviderTurnRequests: ProjectionStoreV2Shape["getPendingProviderTurnRequests"] =
      (threadId, providerTurnId) =>
        sql<PayloadRow>`
          SELECT payload_json FROM orchestration_v2_projection_runtime_requests
          WHERE thread_id = ${threadId} AND provider_turn_id = ${providerTurnId}
            AND status = 'pending'
          ORDER BY created_at ASC, runtime_request_id ASC
        `.pipe(
          Effect.flatMap(decodeRows(decodeRuntimeRequestPayload, threadId)),
          Effect.mapError(controlReadError(threadId)),
        );

    const getPendingNativeUserInputs: ProjectionStoreV2Shape["getPendingNativeUserInputs"] = (
      threadId,
      providerTurnId,
    ) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const rows = yield* sql<PayloadRow>`
          SELECT payload_json FROM orchestration_v2_projection_runtime_requests
          WHERE thread_id = ${threadId} AND provider_turn_id = ${providerTurnId}
            AND kind = 'user_input' AND status = 'pending'
        `;
            const runtimeRequests = (yield* decodeRows(
              decodeRuntimeRequestPayload,
              threadId,
            )(rows)).filter((request) => request.responseCapability.type !== "message");
            if (runtimeRequests.length === 0) return { runtimeRequests, nodes: [], turnItems: [] };
            const nodeRows = yield* sql<PayloadRow>`
          SELECT ${sql.literal(nodePayloadSql())} AS payload_json FROM orchestration_v2_projection_nodes
          WHERE thread_id = ${threadId} AND ${sql.in(
            "node_id",
            runtimeRequests.map((request) => request.nodeId),
          )}
        `;
            const itemRows = yield* sql<PayloadRow>`
          SELECT ${sql.literal(turnItemPayloadSql())} AS payload_json FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ${threadId} AND provider_turn_id = ${providerTurnId}
            AND type = 'user_input_request'
        `;
            const requestIds = new Set(runtimeRequests.map((request) => request.id));
            return {
              runtimeRequests,
              nodes: yield* decodeRows(decodeNodePayload, threadId)(nodeRows),
              turnItems: (yield* decodeRows(decodeTurnItemPayload, threadId)(itemRows)).filter(
                (item) => item.type === "user_input_request" && requestIds.has(item.requestId),
              ),
            };
          }),
        )
        .pipe(Effect.mapError(controlReadError(threadId)));

    const getPlan: ProjectionStoreV2Shape["getPlan"] = (threadId, planId) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            yield* requireThread(threadId);
            const rows =
              yield* sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_plans
          WHERE thread_id = ${threadId} AND plan_id = ${planId}`;
            return rows[0] === undefined ? undefined : yield* decodePlanJson(rows[0].payload_json);
          }),
        )
        .pipe(Effect.mapError(controlReadError(threadId)));

    const getRunsWithLostBackgroundWork: ProjectionStoreV2Shape["getRunsWithLostBackgroundWork"] =
      Effect.fn("ProjectionStore.getRunsWithLostBackgroundWork")(
        function* (threadId) {
          return yield* sql<{ readonly id: RunId; readonly status: OrchestrationV2Run["status"] }>`
            SELECT run_id AS id, status
            FROM orchestration_v2_projection_runs
            WHERE thread_id = ${threadId}
              AND json_array_length(payload_json, '$.restartCancelledBackgroundWork') > 0
          `;
        },
        (effect, threadId) => effect.pipe(Effect.mapError(controlReadError(threadId))),
      );

    const getRunTurnItemIdentities: ProjectionStoreV2Shape["getRunTurnItemIdentities"] = Effect.fn(
      "ProjectionStore.getRunTurnItemIdentities",
    )(
      function* (threadId, runIds) {
        if (runIds.length === 0) return [];
        return yield* sql<{ readonly id: string; readonly nativeId: string | null }>`
          SELECT
            turn_item_id AS id,
            json_extract(payload_json, '$.nativeItemRef.nativeId') AS "nativeId"
          FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ${threadId}
            AND run_id IN (SELECT value FROM json_each(${encodeIdList(runIds)}))
        `;
      },
      (effect, threadId) => effect.pipe(Effect.mapError(controlReadError(threadId))),
    );

    const hasUnpairedRunInterruptRequest: ProjectionStoreV2Shape["hasUnpairedRunInterruptRequest"] =
      Effect.fn("ProjectionStore.hasUnpairedRunInterruptRequest")(
        function* (threadId, requestId, resultId) {
          const rows = yield* sql<{ pending: number }>`
        SELECT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ${threadId} AND turn_item_id = ${requestId}
        ) AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ${threadId} AND turn_item_id = ${resultId}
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
          WHERE thread_id = ${threadId} AND run_id = ${runId} AND type = 'run_interrupt_request'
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
        const cache = (yield* ProviderBatchProjectionState)?.nodeReads;
        let stored = cache?.get(node.id);
        if (!cache?.has(node.id)) {
          const rows = yield* sql<PayloadRow>`
          SELECT ${sql.literal(nodePayloadSql())} AS payload_json FROM orchestration_v2_projection_nodes WHERE node_id = ${node.id}
        `;
          stored = rows[0]?.payload_json;
          cache?.set(node.id, stored);
        }
        return (
          stored === payloadJson ||
          (stored !== undefined && canonicalPayload(stored) === canonicalPayload(payloadJson))
        );
      },
      (effect, node) => effect.pipe(Effect.mapError(controlReadError(node.threadId))),
    );

    const getRuntimeRequest: ProjectionStoreV2Shape["getRuntimeRequest"] = (threadId, requestId) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            yield* requireThread(threadId);
            const rows = yield* sql<PayloadRow>`
          SELECT payload_json FROM orchestration_v2_projection_runtime_requests
          WHERE thread_id = ${threadId} AND runtime_request_id = ${requestId}
        `;
            return rows[0] === undefined
              ? undefined
              : yield* decodeRuntimeRequestPayload(rows[0].payload_json);
          }),
        )
        .pipe(Effect.mapError(controlReadError(threadId)));

    const getProviderControlContext: ProjectionStoreV2Shape["getProviderControlContext"] = (
      threadId,
      target,
    ) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            yield* requireThread(threadId);
            const providerThreadSql = yield* selectProviderThreadPayloadSql();
            const [threadRows, turnRows, attemptRows, messageRows] = yield* Effect.all([
              sql<PayloadRow>`SELECT ${sql.literal(providerThreadSql)} AS payload_json FROM orchestration_v2_projection_provider_threads
            WHERE provider_thread_id = ${target.providerThreadId} AND (
              thread_id = ${threadId}
              OR owner_node_id IN (${nodesOwningProviderThreads(threadId)})
              OR provider_thread_id IN (SELECT provider_thread_id FROM orchestration_v2_projection_subagents WHERE thread_id = ${threadId})
            )`,
              sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_provider_turns
            WHERE thread_id = ${threadId} AND provider_turn_id = ${target.providerTurnId}`,
              target.attemptId === undefined
                ? Effect.succeed([] as ReadonlyArray<PayloadRow>)
                : sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_run_attempts
              WHERE thread_id = ${threadId} AND attempt_id = ${target.attemptId}`,
              target.messageId === undefined
                ? Effect.succeed([] as ReadonlyArray<PayloadRow>)
                : sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_messages
              WHERE thread_id = ${threadId} AND message_id = ${target.messageId}`,
            ]);
            const providerThread =
              threadRows[0] === undefined
                ? undefined
                : yield* decodeProviderThreadPayload(threadRows[0].payload_json);
            const providerTurn =
              turnRows[0] === undefined
                ? undefined
                : yield* decodeProviderTurnPayload(turnRows[0].payload_json);
            const attempt =
              attemptRows[0] === undefined
                ? undefined
                : yield* decodeRunAttemptPayload(attemptRows[0].payload_json);
            const message =
              messageRows[0] === undefined
                ? undefined
                : yield* decodeMessagePayload(messageRows[0].payload_json);
            let run: OrchestrationV2Run | undefined;
            if (target.messageId !== undefined && providerTurn !== undefined) {
              const rows =
                yield* sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_runs
            WHERE thread_id = ${threadId} AND json_extract(payload_json, '$.activeAttemptId') IS ${providerTurn.runAttemptId}
            ORDER BY ordinal ASC LIMIT 1`;
              if (rows[0] !== undefined) run = yield* decodeRunPayload(rows[0].payload_json);
            }
            return { providerThread, providerTurn, attempt, message, run };
          }),
        )
        .pipe(Effect.mapError(controlReadError(threadId)));

    const getRunningTurnContext: ProjectionStoreV2Shape["getRunningTurnContext"] = (threadId) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            yield* requireThread(threadId);
            const rows =
              yield* sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_runs
          WHERE thread_id = ${threadId} AND status = 'running' ORDER BY ordinal ASC LIMIT 1`;
            const run =
              rows[0] === undefined ? undefined : yield* decodeRunPayload(rows[0].payload_json);
            if (run === undefined)
              return { run, providerThread: undefined, providerTurn: undefined };
            const providerThreadSql = yield* selectProviderThreadPayloadSql();
            const threadRows =
              yield* sql<PayloadRow>`SELECT ${sql.literal(providerThreadSql)} AS payload_json FROM orchestration_v2_projection_provider_threads WHERE provider_thread_id = ${run.providerThreadId}`;
            const turnRows =
              yield* sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_provider_turns
          WHERE provider_thread_id = ${run.providerThreadId}
            AND run_attempt_id = ${run.activeAttemptId}
            AND node_id = ${run.rootNodeId}
            AND status = 'running'`;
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
            const thread = yield* getThread(threadId);
            const sessionRows = yield* sql<PayloadRow>`
          SELECT session.payload_json FROM orchestration_v2_projection_provider_sessions AS session
          JOIN orchestration_v2_projection_provider_session_bindings AS binding
            ON binding.provider_session_id = session.provider_session_id
          WHERE binding.thread_id = ${threadId}
          ORDER BY session.updated_at ASC, session.provider_session_id ASC
        `;
            const providerThreadSql =
              targetInstanceId === undefined ? "" : yield* selectProviderThreadPayloadSql();
            const threadRows =
              targetInstanceId === undefined
                ? []
                : yield* sql<PayloadRow>`
          SELECT ${sql.literal(providerThreadSql)} AS payload_json FROM orchestration_v2_projection_provider_threads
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
            yield* requireThread(threadId);
            const request = yield* getRuntimeRequest(threadId, requestId);
            if (request === undefined)
              return { request, node: undefined, item: undefined, session: undefined };
            const nodeRows =
              yield* sql<PayloadRow>`SELECT ${sql.literal(nodePayloadSql())} AS payload_json FROM orchestration_v2_projection_nodes
          WHERE thread_id = ${threadId} AND node_id = ${request.nodeId}`;
            const itemRows =
              yield* sql<PayloadRow>`SELECT ${sql.literal(turnItemPayloadSql())} AS payload_json FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ${threadId} AND node_id = ${request.nodeId} AND type IN ('approval_request', 'user_input_request')
            AND json_extract(payload_json, '$.requestId') = ${requestId}
          ORDER BY ordinal ASC LIMIT 1`;
            const sessionRows =
              request.responseCapability.type !== "live"
                ? []
                : yield* sql<PayloadRow>`
          SELECT session.payload_json FROM orchestration_v2_projection_provider_sessions AS session
          JOIN orchestration_v2_projection_provider_session_bindings AS binding
            ON binding.provider_session_id = session.provider_session_id
          WHERE binding.thread_id = ${threadId} AND session.provider_session_id = ${request.responseCapability.providerSessionId}`;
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
      sql
        .withTransaction(
          Effect.gen(function* () {
            const threads = yield* sql<{ readonly thread_id: string }>`
            SELECT thread_id FROM orchestration_v2_projection_threads
            WHERE thread_id = ${threadId} LIMIT 1
          `;
            if (threads.length === 0) {
              return yield* new ProjectionStoreThreadNotFoundError({ threadId });
            }
            // Select checkpoint metadata only; diffs need neither transcripts nor large run/checkpoint JSON.
            const [runs, checkpointScopes, checkpoints] = yield* Effect.all([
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
            ]);
            return yield* decodeCheckpointContext({ runs, checkpointScopes, checkpoints });
          }),
        )
        .pipe(
          Effect.mapError((cause) =>
            isProjectionStoreThreadNotFoundError(cause)
              ? cause
              : new ProjectionStoreReadError({ threadId, cause }),
          ),
        );

    const getCheckpointCaptureContext: ProjectionStoreV2Shape["getCheckpointCaptureContext"] = (
      threadId,
      target,
    ) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const threadRows = yield* sql<{
              readonly side_chat: number | null;
              readonly project_id: ProjectId;
              readonly worktree_path: string | null;
            }>`
          SELECT json_extract(payload_json, '$.lineage.sideChat') AS side_chat,
            json_extract(payload_json, '$.projectId') AS project_id,
            json_extract(payload_json, '$.worktreePath') AS worktree_path
          FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId} LIMIT 1`;
            if (threadRows[0] === undefined) {
              return yield* new ProjectionStoreThreadNotFoundError({ threadId });
            }
            const runRows = yield* sql<PayloadRow>`
          SELECT payload_json FROM orchestration_v2_projection_runs
          WHERE thread_id = ${threadId} AND run_id = ${target.runId}`;
            const run =
              runRows[0] === undefined
                ? undefined
                : yield* decodeRunPayload(runRows[0].payload_json);
            const providerThreadSql = yield* selectProviderThreadPayloadSql();
            const preservedCheckpoint = sql`(status = 'ready' OR (status IN ('missing', 'error') AND run_id IS NOT NULL))`;
            const [
              nodeRows,
              scopeRows,
              providerRows,
              preservedRows,
              repositoryScopeRows,
              repositoryBaselineRows,
            ] = yield* Effect.all([
              sql<PayloadRow>`SELECT ${sql.literal(nodePayloadSql())} AS payload_json FROM orchestration_v2_projection_nodes
            WHERE thread_id = ${threadId} AND node_id = ${run?.rootNodeId ?? null}`,
              sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_checkpoint_scopes
            WHERE thread_id = ${threadId} AND scope_id = ${target.scopeId}`,
              sql<PayloadRow>`SELECT ${sql.literal(providerThreadSql)} AS payload_json FROM orchestration_v2_projection_provider_threads
            WHERE provider_thread_id = ${run?.providerThreadId ?? null}
              AND (thread_id = ${threadId}
                OR owner_node_id IN (${nodesOwningProviderThreads(threadId)})
                OR provider_thread_id IN (SELECT provider_thread_id FROM orchestration_v2_projection_subagents WHERE thread_id = ${threadId}))`,
              sql<{ readonly ordinal: number }>`SELECT ordinal_within_scope AS ordinal
            FROM orchestration_v2_projection_checkpoints
            WHERE thread_id = ${threadId} AND scope_id = ${target.scopeId}
              AND ${preservedCheckpoint}`,
              sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_checkpoint_scopes
            WHERE thread_id = ${threadId} AND kind = 'manual' ORDER BY scope_id ASC`,
              sql<{ readonly scope_id: CheckpointScopeId }>`SELECT scope_id
            FROM orchestration_v2_projection_checkpoints
            WHERE thread_id = ${threadId}
              AND ordinal_within_scope = ${Math.max(0, (run?.ordinal ?? 0) - 1)}
              AND scope_id IN (SELECT scope_id FROM orchestration_v2_projection_checkpoint_scopes
                WHERE thread_id = ${threadId} AND kind = 'manual')
              AND ${preservedCheckpoint}`,
            ]);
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
            const thread = yield* getThread(threadId);
            const providerThreadSql = yield* selectProviderThreadPayloadSql();
            const [providerRows, checkpointRows, scopeRows] = yield* Effect.all([
              sql<PayloadRow>`SELECT ${sql.literal(providerThreadSql)} AS payload_json FROM orchestration_v2_projection_provider_threads
            WHERE provider_thread_id = ${target.providerThreadId}
              AND (thread_id = ${threadId}
                OR owner_node_id IN (${nodesOwningProviderThreads(threadId)})
                OR provider_thread_id IN (SELECT provider_thread_id FROM orchestration_v2_projection_subagents WHERE thread_id = ${threadId}))`,
              sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_checkpoints
            WHERE thread_id = ${threadId} AND checkpoint_id = ${target.checkpointId}`,
              sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_checkpoint_scopes
            WHERE thread_id = ${threadId} AND scope_id = ${target.scopeId}`,
            ]);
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
              providerSession: undefined,
              targetAttempt: undefined,
              providerTurns: [],
              rolledBackAttemptIds: [],
              laterRuns: [],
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

            const targetOrdinal = checkpoint.appRunOrdinal ?? 0;
            const [attemptRows, runRows, sessionRows, rolledBackAttempts, staleRows] =
              yield* Effect.all([
                sql`SELECT attempt.attempt_id AS id, attempt.provider_turn_id AS "providerTurnId"
            FROM orchestration_v2_projection_run_attempts AS attempt
            JOIN orchestration_v2_projection_runs AS run
              ON attempt.attempt_id = json_extract(run.payload_json, '$.activeAttemptId')
            WHERE run.thread_id = ${threadId} AND run.ordinal = ${targetOrdinal}
              AND run.status != 'rolled_back' AND attempt.thread_id = ${threadId}`,
                sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_runs
            WHERE thread_id = ${threadId} AND ordinal > ${targetOrdinal}
              AND status NOT IN ('queued', 'rolled_back')
            ORDER BY ordinal ASC`,
                sql<PayloadRow>`SELECT session.payload_json
            FROM orchestration_v2_projection_provider_sessions AS session
            JOIN orchestration_v2_projection_provider_session_bindings AS binding
              ON binding.provider_session_id = session.provider_session_id
            WHERE binding.thread_id = ${threadId}
              AND session.provider_session_id = ${providerThread.providerSessionId}`,
                sql<{ readonly id: RunAttemptId }>`SELECT attempt.attempt_id AS id
            FROM orchestration_v2_projection_run_attempts AS attempt
            JOIN orchestration_v2_projection_runs AS run ON run.run_id = attempt.run_id
            WHERE run.thread_id = ${threadId} AND run.status = 'rolled_back'
              AND attempt.thread_id = ${threadId}`,
                sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_checkpoints
            WHERE thread_id = ${threadId} AND status = 'ready'
              AND ((scope_id = ${scope.id} AND app_run_ordinal > ${targetOrdinal})
                -- Repository checkpoints carry no app run ordinal; theirs is the run's ordinal.
                OR (ordinal_within_scope > ${targetOrdinal} AND scope_id IN (
                  SELECT scope_id FROM orchestration_v2_projection_checkpoint_scopes
                  WHERE thread_id = ${threadId} AND kind = 'manual')))
            ORDER BY scope_id = ${scope.id} DESC, scope_id ASC, ordinal_within_scope ASC`,
              ]);
            const targetAttempt = (yield* decodeRollbackTargetAttempts(attemptRows))[0];
            const laterRuns = yield* decodeRows(decodeRunPayload, threadId)(runRows);
            const [nodeRows, turnRows] = yield* Effect.all([
              sql<PayloadRow>`SELECT ${sql.literal(nodePayloadSql())} AS payload_json FROM orchestration_v2_projection_nodes
            WHERE thread_id = ${threadId} AND ${sql.in(
              "node_id",
              laterRuns.map((run) => run.rootNodeId),
            )}
            ORDER BY node_id ASC`,
              sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_provider_turns
            WHERE thread_id = ${threadId} AND (
              provider_thread_id = ${providerThread.id}
              OR provider_turn_id = ${targetAttempt?.providerTurnId ?? null}
              OR run_attempt_id = ${targetAttempt?.id ?? null})
            ORDER BY provider_thread_id ASC, ordinal ASC`,
            ]);
            return {
              ...context,
              targetAttempt,
              laterRuns,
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
      sql
        .withTransaction(
          Effect.gen(function* () {
            yield* requireThread(threadId);
            const rows = yield* sql<PayloadRow>`
          SELECT message.payload_json FROM orchestration_v2_projection_messages AS message
          JOIN orchestration_v2_projection_runs AS run
            ON message.message_id = json_extract(run.payload_json, '$.userMessageId')
          WHERE run.thread_id = ${threadId} AND run.run_id = ${runId}
            AND message.thread_id = ${threadId}`;
            return rows[0] === undefined
              ? undefined
              : yield* decodeMessagePayload(rows[0].payload_json);
          }),
        )
        .pipe(Effect.mapError(controlReadError(threadId)));

    const getDelegatedChildControls: ProjectionStoreV2Shape["getDelegatedChildControls"] = (
      threadId,
      { taskIds, windowSize },
    ) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const records = yield* getThreadRecords(
              threadId,
              ["messages", "subagents", "providerThreads"],
              { messageRoles: ["user"], delegatedTaskMessagesOnly: true },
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
      sql
        .withTransaction(
          Effect.gen(function* () {
            yield* requireThread(threadId);
            const rows = yield* sql<PayloadRow>`
          SELECT payload_json FROM orchestration_v2_projection_runs
          WHERE run_id = ${runId} AND thread_id = ${threadId}`;
            return rows[0] === undefined
              ? undefined
              : yield* decodeRunPayload(rows[0].payload_json);
          }),
        )
        .pipe(Effect.mapError(controlReadError(threadId)));

    const getRunUserMessages: ProjectionStoreV2Shape["getRunUserMessages"] = (threadId, runId) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            yield* requireThread(threadId);
            const rows = yield* sql<PayloadRow>`
          SELECT message.payload_json FROM orchestration_v2_projection_messages AS message
          WHERE message.thread_id = ${threadId} AND message.role = 'user'
            AND (message.run_id = ${runId} OR message.message_id = (
              SELECT json_extract(run.payload_json, '$.userMessageId')
              FROM orchestration_v2_projection_runs AS run
              WHERE run.thread_id = ${threadId} AND run.run_id = ${runId}))
          ORDER BY message.created_at ASC, message.message_id ASC`;
            return yield* Effect.forEach(rows, (row) => decodeMessagePayload(row.payload_json));
          }),
        )
        .pipe(Effect.mapError(controlReadError(threadId)));

    const runHasAgentAnswer: ProjectionStoreV2Shape["runHasAgentAnswer"] = (threadId, runId) =>
      sql<{ readonly answered: number }>`
        SELECT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_runtime_requests AS request
          JOIN orchestration_v2_projection_nodes AS node ON node.node_id = request.node_id
          WHERE request.thread_id = ${threadId} AND node.run_id = ${runId}
            AND json_extract(request.payload_json, '$.answeredByAgent') = 1
        ) AS answered
      `.pipe(
        Effect.map(([row]) => row?.answered === 1),
        Effect.mapError(controlReadError(threadId)),
      );

    // Matches `started_by_scheduled_task` in the shell rows: the first user message decides.
    const getThreadOrigin: ProjectionStoreV2Shape["getThreadOrigin"] = (threadId) =>
      sql<{
        readonly scheduled: number;
        readonly sender_thread_id: string | null;
      }>`${openingUserMessage(
        sql`${threadId}`,
        sql`json_type(message.payload_json, '$.scheduledTaskId') IS 'text'
            OR message.message_id GLOB 'scheduled-task-message:*' AS scheduled,
          json_extract(message.payload_json, '$.senderThreadId') AS sender_thread_id`,
      )}`.pipe(
        Effect.map(([row]) => ({
          startedByScheduledTask: row?.scheduled === 1,
          launchedByThreadId:
            typeof row?.sender_thread_id === "string" ? ThreadId.make(row.sender_thread_id) : null,
        })),
        Effect.mapError(controlReadError(threadId)),
      );

    const canStartQueuedRun: ProjectionStoreV2Shape["canStartQueuedRun"] = (threadId) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            yield* requireThread(threadId);
            const rows = yield* sql<{ readonly ready: number }>`
          SELECT 1 AS ready FROM orchestration_v2_projection_threads AS thread
          WHERE thread.thread_id = ${threadId} AND thread.archived_at IS NULL AND thread.deleted_at IS NULL
            AND EXISTS (SELECT 1 FROM orchestration_v2_projection_runs
              WHERE thread_id = ${threadId} AND status = 'queued'
                AND json_extract(payload_json, '$.queueHeld') IS NOT 1)
            AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_runs
              WHERE thread_id = ${threadId}
                AND status IN ('preparing', 'starting', 'running', 'waiting'))`;
            return rows.length > 0;
          }),
        )
        .pipe(Effect.mapError(controlReadError(threadId)));

    const getHeldQueuedRuns: ProjectionStoreV2Shape["getHeldQueuedRuns"] = (threadId) =>
      sql<PayloadRow>`
        SELECT payload_json FROM orchestration_v2_projection_runs
        WHERE thread_id = ${threadId} AND status = 'queued'
          AND json_extract(payload_json, '$.queueHeld') IS 1
          AND json_extract(payload_json, '$.queueHeldByRepoCap') IS NOT 1
        ORDER BY ordinal ASC
      `.pipe(
        Effect.flatMap(decodeRows(decodeRunPayload, threadId)),
        Effect.mapError(controlReadError(threadId)),
      );

    const getRepoCapHeldRuns = Effect.fn("ProjectionStore.getRepoCapHeldRuns")(
      function* (options?: RepoCapHeldRunsPageOptions) {
        const limit = Math.max(
          1,
          Math.min(
            REPO_CAP_HELD_RUNS_LIMIT,
            Math.trunc(options?.limit ?? REPO_CAP_HELD_RUNS_LIMIT),
          ),
        );
        const after = options?.after;
        // The first status term is the recovery index's own condition (see getMemoryAdmissionQueue).
        const rows =
          after === undefined
            ? yield* sql<PayloadRow>`
                SELECT run.payload_json FROM orchestration_v2_projection_runs AS run
                JOIN orchestration_v2_projection_threads AS thread ON thread.thread_id = run.thread_id
                WHERE run.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                  AND run.status = 'queued'
                  AND json_extract(run.payload_json, '$.queueHeldByRepoCap') IS 1
                  AND thread.deleted_at IS NULL AND thread.archived_at IS NULL
                ORDER BY run.requested_at, run.ordinal, run.run_id
                LIMIT ${limit}
              `
            : yield* sql<PayloadRow>`
                SELECT run.payload_json FROM orchestration_v2_projection_runs AS run
                JOIN orchestration_v2_projection_threads AS thread ON thread.thread_id = run.thread_id
                WHERE run.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                  AND run.status = 'queued'
                  AND json_extract(run.payload_json, '$.queueHeldByRepoCap') IS 1
                  AND thread.deleted_at IS NULL AND thread.archived_at IS NULL
                  AND (run.requested_at, run.ordinal, run.run_id) > (
                    ${DateTime.formatIso(after.requestedAt)},
                    ${after.ordinal},
                    ${after.runId}
                  )
                ORDER BY run.requested_at, run.ordinal, run.run_id
                LIMIT ${limit}
              `;
        return yield* Effect.forEach(rows, (row) => decodeRunPayload(row.payload_json));
      },
      Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
    );

    const getRunsUnderwayOn = Effect.fn("ProjectionStore.getRunsUnderwayOn")(
      function* (instanceIds: ReadonlyArray<ProviderInstanceId>) {
        if (instanceIds.length === 0) return [];
        // The first status term is the recovery index's own condition (see getMemoryAdmissionQueue).
        const rows = yield* sql<PayloadRow>`
          SELECT run.payload_json FROM orchestration_v2_projection_runs AS run
          JOIN orchestration_v2_projection_threads AS thread ON thread.thread_id = run.thread_id
          WHERE run.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
            AND run.status IN ('running', 'waiting')
            AND run.provider_instance_id IN ${sql.in(instanceIds)}
            AND thread.deleted_at IS NULL
          ORDER BY run.requested_at, run.run_id
          LIMIT ${RUNS_UNDERWAY_LIMIT}
        `;
        return yield* Effect.forEach(rows, (row) => decodeRunPayload(row.payload_json));
      },
      Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
    );

    const getMemoryAdmissionQueue = Effect.fn("ProjectionStore.getMemoryAdmissionQueue")(
      function* () {
        // The first status term is the recovery index's own condition, which lets SQLite read
        // only unfinished runs through that index instead of scanning every run.
        const waitingRows = yield* sql<PayloadRow>`
          SELECT payload_json FROM orchestration_v2_projection_runs
          WHERE status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
            AND status IN ('preparing', 'starting')
            AND json_extract(payload_json, '$.memoryAdmission.waitingSince') IS NOT NULL
            AND json_extract(payload_json, '$.memoryAdmission.admittedAt') IS NULL
          ORDER BY json_extract(payload_json, '$.memoryAdmission.waitingSince'), requested_at, run_id
          LIMIT ${MEMORY_ADMISSION_QUEUE_LIMIT}
        `;
        const admittedRows = yield* sql<{ readonly admitted: number }>`
          SELECT 1 AS admitted FROM orchestration_v2_projection_runs
          WHERE status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
            AND status IN ('preparing', 'starting')
            AND json_extract(payload_json, '$.memoryAdmission.admittedAt') IS NOT NULL
          LIMIT 1
        `;
        return {
          waiting: yield* Effect.forEach(waitingRows, (row) => decodeRunPayload(row.payload_json)),
          admittedStarting: admittedRows.length > 0,
        };
      },
      Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
    );

    const getMessageIdsInRuns: ProjectionStoreV2Shape["getMessageIdsInRuns"] = Effect.fn(
      "ProjectionStore.getMessageIdsInRuns",
    )(
      function* (threadId, messageIds, runIds) {
        const rows = yield* sql<{ message_id: MessageId }>`
          SELECT DISTINCT message.message_id
          FROM json_each(${encodeIdList(messageIds)}) AS wanted
          CROSS JOIN orchestration_v2_projection_messages AS message
            ON message.message_id = wanted.value
          WHERE message.thread_id = ${threadId}
            AND message.run_id IN (SELECT value FROM json_each(${encodeIdList(runIds)}))
        `;
        return rows.map((row) => row.message_id);
      },
      (effect, threadId) => effect.pipe(Effect.mapError(controlReadError(threadId))),
    );

    const getMessageCount: ProjectionStoreV2Shape["getMessageCount"] = (threadId) =>
      sql<{
        count: number;
      }>`SELECT COUNT(*) AS count FROM orchestration_v2_projection_messages WHERE thread_id = ${threadId}`.pipe(
        Effect.map((rows) => rows[0]?.count ?? 0),
        Effect.mapError(controlReadError(threadId)),
      );
    // Tool output reaches the export unchanged, so the bytes of its text, also inside a structured
    // result, are a floor for the export. Other stored bytes are not: decoding drops fields. A
    // rolled back run is the only way the export hides a tool row, and rows a fork inherits only
    // add to it. The output sum parses payloads, so it runs only when the tool rows exceed `limit`.
    const getTranscriptByteFloor: ProjectionStoreV2Shape["getTranscriptByteFloor"] = (
      threadId,
      limit,
    ) =>
      sql<{ bytes: number }>`
        WITH tool_rows AS (
          SELECT payload_json FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ${threadId}
            AND type IN ('command_execution', 'dynamic_tool')
            AND (run_id IS NULL OR run_id NOT IN (
              SELECT run_id FROM orchestration_v2_projection_runs
              WHERE thread_id = ${threadId} AND status = 'rolled_back'
            ))
        )
        SELECT CASE
          WHEN (SELECT COALESCE(SUM(octet_length(payload_json)), 0) FROM tool_rows) <= ${limit}
            THEN 0
          ELSE (
            -- json_valid is false past SQLite's nesting limit, where json_tree would fail.
            SELECT COALESCE(SUM(CASE WHEN json_valid(payload_json) THEN (
              SELECT COALESCE(SUM(octet_length(leaf.value)), 0)
              FROM json_tree(tool_rows.payload_json, '$.output') AS leaf
              WHERE leaf.type = 'text'
            ) ELSE 0 END), 0)
            FROM tool_rows
          )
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
    const firstProvenTaskResultRead: ProjectionStoreV2Shape["firstProvenTaskResultRead"] = (task) =>
      sql<{ runId: RunId; at: string; sourceChildRunId: RunId | null }>`
        WITH first AS MATERIALIZED (
          SELECT (SELECT json_object('reader',reader,'at',at,'child',source_child_run_id)
            FROM (${sql.literal(provenTaskResultReadsSql)})
            ORDER BY at,read_sequence LIMIT 1) AS evidence FROM orchestration_v2_projection_subagents t
          WHERE t.thread_id = ${task.threadId} AND t.subagent_id = ${task.id}
        )
        SELECT json_extract(evidence,'$.reader') AS runId, json_extract(evidence,'$.at') AS at,
          json_extract(evidence,'$.child') AS sourceChildRunId
        FROM first WHERE evidence IS NOT NULL
      `.pipe(
        Effect.map(([first]) =>
          first
            ? {
                runId: first.runId,
                at: DateTime.makeUnsafe(first.at),
                ...(first.sourceChildRunId !== null && {
                  sourceChildRunId: first.sourceChildRunId,
                  proofVersion: 2 as const,
                }),
              }
            : null,
        ),
        Effect.mapError(controlReadError(task.threadId)),
      );
    const listActiveCommandCwds: ProjectionStoreV2Shape["listActiveCommandCwds"] = () =>
      sql<{ readonly cwd: string }>`
        SELECT DISTINCT cwd
        FROM command_runs
        WHERE status IN ('queued', 'running') OR delivered_at IS NULL
      `.pipe(
        Effect.map((rows) => rows.map((row) => row.cwd)),
        Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
      );
    const getSubagentCount: ProjectionStoreV2Shape["getSubagentCount"] = (threadId) =>
      sql<{
        count: number;
      }>`SELECT COUNT(*) AS count FROM orchestration_v2_projection_subagents WHERE thread_id = ${threadId}`.pipe(
        Effect.map((rows) => rows[0]?.count ?? 0),
        Effect.mapError(controlReadError(threadId)),
      );
    const listAppOwnedChildThreadIds: ProjectionStoreV2Shape["listAppOwnedChildThreadIds"] = (
      threadId,
    ) =>
      sql<{ readonly child_thread_id: string }>`SELECT child_thread_id
        FROM orchestration_v2_projection_subagents
        WHERE thread_id = ${threadId} AND origin = 'app_owned' AND child_thread_id IS NOT NULL
        ORDER BY COALESCE(started_at, ''), subagent_id ASC`.pipe(
        Effect.map((rows) => [...new Set(rows.map((row) => ThreadId.make(row.child_thread_id)))]),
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
    // A reviewer's answer is readable in its own thread as soon as its run completes, before the
    // parent records it, so that run answers the round. A rollback there rewrites the run's status,
    // so the parent's records of completed work in that thread, follow-ups included, keep the round
    // answered. A reviewer in another environment has no thread here; its own record answers it.
    const getLatestReviewRound: ProjectionStoreV2Shape["getLatestReviewRound"] = (threadId) =>
      sql<{ part: number; round: number; newPartReason: string | null; answered: number }>`
        SELECT
          json_extract(reviewer.payload_json, '$.review.part') AS part,
          json_extract(reviewer.payload_json, '$.review.round') AS round,
          MAX(json_extract(reviewer.payload_json, '$.review.newPartReason')) AS newPartReason,
          MAX(
            reviewer.status = 'completed'
            OR EXISTS (
              SELECT 1 FROM orchestration_v2_projection_subagents AS work
              WHERE work.child_thread_id = reviewer.child_thread_id
                AND work.thread_id = reviewer.thread_id
                AND work.status = 'completed'
            )
            OR EXISTS (
              SELECT 1 FROM orchestration_v2_projection_runs AS run
              WHERE run.thread_id = reviewer.child_thread_id AND run.status = 'completed'
            )
          ) AS answered
        FROM orchestration_v2_projection_subagents AS reviewer
        WHERE reviewer.thread_id = ${threadId}
          AND json_type(reviewer.payload_json, '$.review') IS NOT NULL
        GROUP BY part, round
        ORDER BY part DESC, round DESC
        LIMIT 1`.pipe(
        Effect.map((rows) => {
          const row = rows[0];
          return row === undefined
            ? null
            : {
                part: row.part,
                round: row.round,
                newPartReason: row.newPartReason,
                answered: row.answered === 1,
              };
        }),
        Effect.mapError(controlReadError(threadId)),
      );
    // Migration 68 indexes these guarded expressions, which the query repeats exactly.
    const reviewField = (field: "head" | "branch") =>
      sql.literal(
        `CASE WHEN json_valid(task.payload_json) THEN json_extract(task.payload_json, '$.review.subject.${field}') END`,
      );
    const listReviewRecords: ProjectionStoreV2Shape["listReviewRecords"] = (input) =>
      sql<PayloadRow & { readonly thread_id: string }>`
        SELECT task.payload_json, task.thread_id
        FROM orchestration_v2_projection_subagents AS task
        CROSS JOIN orchestration_v2_projection_threads AS parent
          ON parent.thread_id = task.thread_id
        WHERE parent.project_id = ${input.projectId} AND parent.deleted_at IS NULL
          AND CASE WHEN json_valid(task.payload_json) THEN json_type(task.payload_json, '$.review.outcome') END = 'object'
          ${input.head === undefined ? sql`` : sql`AND ${reviewField("head")} = ${input.head}`}
          ${input.branch === undefined ? sql`` : sql`AND ${reviewField("branch")} = ${input.branch}`}
        ORDER BY CASE WHEN json_valid(task.payload_json) THEN json_extract(task.payload_json, '$.completedAt') END DESC, task.subagent_id
        LIMIT ${input.limit}`.pipe(
        Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
        Effect.flatMap((rows) =>
          Effect.forEach(rows, (row) =>
            decodeSubagentPayload(row.payload_json).pipe(
              Effect.mapError(
                (cause) =>
                  new ProjectionStoreReadError({ threadId: ThreadId.make(row.thread_id), cause }),
              ),
            ),
          ),
        ),
      );
    const getNextTurnItemOrdinal: ProjectionStoreV2Shape["getNextTurnItemOrdinal"] = (threadId) =>
      sql<{ ordinal: number | null }>`SELECT MAX(ordinal) AS ordinal
        FROM orchestration_v2_projection_turn_items WHERE thread_id = ${threadId}`.pipe(
        Effect.map((rows) => (rows[0]?.ordinal ?? 0) + 1),
        Effect.mapError(controlReadError(threadId)),
      );

    const getTurnItem: ProjectionStoreV2Shape["getTurnItem"] = ({ threadId, itemId }) =>
      sql<{ payload_json: string }>`SELECT ${sql.literal(turnItemPayloadSql())} AS payload_json
        FROM orchestration_v2_projection_turn_items
        WHERE turn_item_id = ${itemId} AND thread_id = ${threadId}`.pipe(
        Effect.flatMap((rows) =>
          rows[0] === undefined
            ? Effect.succeed(null)
            : decodeTurnItemPayload(rows[0].payload_json),
        ),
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
      const [messages, renders, answerFiles] = yield* Effect.all([
        sql<{ id: string }>`
      SELECT DISTINCT json_extract(attachment.value, '$.id') AS id
      FROM orchestration_v2_projection_messages AS message,
        json_each(message.payload_json, '$.attachments') AS attachment
      WHERE message.thread_id = ${threadId}
        AND ${runOrdinalBetween("message.run_id", from, through)}
    `,
        sql<{ payload_json: string }>`
      SELECT item.payload_json
      FROM orchestration_v2_projection_turn_items AS item
      WHERE item.thread_id = ${threadId}
        AND item.type = 'dynamic_tool'
        AND (item.payload_json LIKE '%htmlRender%'
          OR item.payload_json LIKE ${`%${MCP_APP_OUTPUT_KEY}%`}
          OR item.payload_json LIKE '%preview_recording_stop%')
        AND ${runOrdinalBetween("item.run_id", from, through)}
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
      return [
        ...messages.map((row) => row.id),
        ...answerFiles.map((row) => row.id),
        ...threadHtmlRenderAttachmentIds(
          threadId,
          renders.map((row) => {
            const item = parseEncodedPayload(row.payload_json);
            return {
              toolName: typeof item.toolName === "string" ? item.toolName : null,
              output: item.output,
            };
          }),
        ),
      ];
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

    const getThreadRecords: ProjectionStoreV2Shape["getThreadRecords"] = (
      threadId,
      fields,
      filter,
    ) =>
      sql.withTransaction(readCanonicalProjection(threadId, undefined, fields, filter)).pipe(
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

    const getThreadSnapshot: ProjectionStoreV2Shape["getThreadSnapshot"] = (threadId) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const projection = yield* getThreadProjection(threadId);
            // Deletion keeps the rows for surviving forks; a client reads the thread as gone.
            if (projection.thread.deletedAt !== null)
              return yield* new ProjectionStoreThreadNotFoundError({ threadId });
            const rows = yield* sql<{ readonly snapshot_sequence: number | null }>`
            SELECT MAX(sequence) AS snapshot_sequence
            FROM orchestration_events
            WHERE application_event_version = 2
              AND aggregate_kind = 'thread'
              AND stream_id = ${threadId}
          `;
            return {
              schemaVersion: ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION,
              snapshotSequence: rows[0]?.snapshot_sequence ?? 0,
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

    const readTimelineIndex: (
      threadId: ThreadId,
      seen: ReadonlySet<ThreadId>,
      includeAttempts?: boolean,
    ) => Effect.Effect<TimelineIndex, ProjectionStoreV2Error> = Effect.fn(
      "ProjectionStore.readTimelineIndex",
    )(
      function* (threadId: ThreadId, seen: ReadonlySet<ThreadId>, includeAttempts = false) {
        const records = yield* getThreadRecords(threadId, ["runs", "attempts"]);
        const rows = yield* sql<{
          turn_item_id: string;
          run_id: string | null;
          node_id: string | null;
          parent_item_id: string | null;
          type: OrchestrationV2TurnItem["type"];
          input_intent: NonNullable<TimelineIndexItem["inputIntent"]> | null;
          created_by: "user" | "agent" | "system" | null;
          message_id: string | null;
          status: OrchestrationV2TurnItem["status"];
          ordinal: number;
          attempt_id: string | null;
          attempt_status: string | null;
        }>`SELECT item.turn_item_id, item.run_id, item.node_id, item.parent_item_id, item.type, item.status, item.ordinal,
          ${includeAttempts ? sql`attempt.attempt_id` : sql`NULL`} AS attempt_id,
          ${includeAttempts ? sql`attempt.status` : sql`NULL`} AS attempt_status,
          CASE WHEN item.type = 'user_message' THEN json_extract(item.payload_json, '$.inputIntent') END AS input_intent,
          CASE WHEN item.type = 'user_message' THEN json_extract(item.payload_json, '$.createdBy') END AS created_by,
          CASE WHEN item.type IN ('user_message', 'assistant_message') THEN json_extract(item.payload_json, '$.messageId') END AS message_id
        FROM orchestration_v2_projection_turn_items AS item
        ${
          includeAttempts
            ? sql`LEFT JOIN orchestration_v2_projection_nodes AS node ON node.node_id = item.node_id
        LEFT JOIN orchestration_v2_projection_run_attempts AS attempt ON attempt.attempt_id = (
          SELECT attempt_id FROM orchestration_v2_projection_run_attempts
          WHERE run_id = item.run_id AND root_node_id = COALESCE(node.root_node_id, item.node_id)
          ORDER BY attempt_ordinal DESC LIMIT 1
        )`
            : sql``
        }
        WHERE item.thread_id = ${threadId}
        ORDER BY item.ordinal ASC, item.turn_item_id ASC`;
        const runStatuses = new Map(records.runs.map((run) => [String(run.id), run.status]));
        const items: Array<TimelineIndexItem> = rows.map((row) => ({
          id: TurnItemId.make(row.turn_item_id),
          threadId,
          runId: row.run_id === null ? null : RunId.make(row.run_id),
          nodeId: row.node_id === null ? null : NodeId.make(row.node_id),
          parentItemId: row.parent_item_id === null ? null : TurnItemId.make(row.parent_item_id),
          type: row.type,
          status: row.status,
          ordinal: row.ordinal,
          runStatus: row.run_id === null ? undefined : runStatuses.get(row.run_id),
          attemptId: row.attempt_id,
          attemptStatus: row.attempt_status,
          ...(row.input_intent === null ? {} : { inputIntent: row.input_intent }),
          ...(row.created_by === null ? {} : { createdBy: row.created_by }),
          ...(row.message_id === null ? {} : { messageId: MessageId.make(row.message_id) }),
        }));
        const local: Array<TimelineIndexRow> = items.map((item) => ({
          sourceThreadId: threadId,
          sourceItemId: item.id,
          visibility: "local",
          item,
        }));
        const isVisible = createOrchestrationV2TurnItemVisibility({
          runs: records.runs,
          attempts: records.attempts,
          items,
        });
        const visible = local.filter((row) => isVisible(row.item));
        const fork = inheritedRunFork(records.thread);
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
    // index's threads identifies its snapshot; apply also drops entries for replayed writes. Call
    // inside the read transaction. Without the index hint SQLite walks every newer V2 event.
    const latestThreadEventSequence = (threadId: ThreadId, threadIds: ReadonlyArray<ThreadId>) =>
      sql<{ sequence: number }>`SELECT COALESCE(MAX(sequence), 0) AS sequence
        FROM orchestration_events INDEXED BY idx_orchestration_events_agent_stream_sequence
        WHERE application_event_version = 2
        AND aggregate_kind = 'thread' AND stream_id IN ${sql.in(threadIds)}`.pipe(
        Effect.map((rows) => rows[0]?.sequence ?? 0),
        Effect.mapError((cause) => new ProjectionStoreReadError({ threadId, cause })),
      );
    const readSnapshotTimelineIndex = Effect.fn("ProjectionStore.readSnapshotTimelineIndex")(
      function* (threadId: ThreadId, includeAttempts: boolean) {
        const key = `${includeAttempts ? "work" : "plain"}:${threadId}`;
        const cached = timelineIndexes.get(key);
        const index =
          cached !== undefined &&
          (yield* latestThreadEventSequence(threadId, cached.index.threadIds)) === cached.sequence
            ? cached.index
            : yield* readTimelineIndex(threadId, new Set(), includeAttempts);
        const sequence =
          index === cached?.index
            ? cached.sequence
            : yield* latestThreadEventSequence(threadId, index.threadIds);
        timelineIndexes.delete(key);
        timelineIndexes.set(key, { sequence, index });
        const oldest = timelineIndexes.keys().next();
        if (timelineIndexes.size > TIMELINE_INDEX_CACHE_LIMIT && oldest.done !== true)
          timelineIndexes.delete(oldest.value);
        return index;
      },
    );

    const hasStarableMessage: ProjectionStoreV2Shape["hasStarableMessage"] = Effect.fn(
      "ProjectionStore.hasStarableMessage",
    )(
      function* (thread, messageId) {
        const starableRun = sql`
          (run.status IS NULL OR run.status NOT IN ('rolled_back', 'queued', 'preparing'))
          AND (run.status IS NOT 'cancelled' OR json_extract(run.payload_json, '$.startedAt') IS NOT NULL)
        `;
        const rows = yield* sql<{ eligible: number }>`
          SELECT 1 AS eligible
          FROM orchestration_v2_projection_messages AS message
          LEFT JOIN orchestration_v2_projection_runs AS run ON run.run_id = message.run_id
          WHERE message.thread_id = ${thread.id} AND message.message_id = ${messageId}
            AND message.role IN ('user', 'assistant') AND ${starableRun}
        `;
        if (rows.length > 0) return true;

        const seen = new Set([thread.id]);
        let fork = inheritedRunFork(thread);
        while (fork !== null && !seen.has(fork.threadId)) {
          seen.add(fork.threadId);
          const source = yield* getThread(fork.threadId);
          const [boundary] = yield* sql<{ eligible: number }>`
            SELECT EXISTS (
              SELECT 1
              FROM orchestration_v2_projection_turn_items AS item
                INDEXED BY orchestration_v2_projection_turn_items_message_ordinal_idx
              LEFT JOIN orchestration_v2_projection_runs AS run ON run.run_id = item.run_id
              WHERE item.thread_id = boundary.thread_id
                AND item.type IN ('user_message', 'assistant_message')
                AND json_valid(item.payload_json)
                AND json_extract(item.payload_json, '$.messageId') = ${messageId}
                AND NOT (
                  item.type = 'user_message'
                  AND json_extract(item.payload_json, '$.inputIntent') IS 'queued_turn'
                  AND item.status IS 'pending'
                )
                AND (
                  run.ordinal <= boundary.ordinal
                  OR (item.run_id IS NULL AND ${source.historyOrigin ?? null} = 'v1_import')
                )
            ) AS eligible
            FROM orchestration_v2_projection_runs AS boundary
            WHERE boundary.run_id = ${fork.runId} AND boundary.thread_id = ${fork.threadId}
          `;
          if (boundary === undefined) break;
          if (boundary.eligible === 1) return true;
          fork = inheritedRunFork(source);
        }
        return false;
      },
      (effect, thread) => effect.pipe(Effect.mapError(controlReadError(thread.id))),
    );

    const { searchThread, searchThreadStream } = yield* makeThreadFind((threadId) =>
      readTimelineIndex(threadId, new Set()).pipe(Effect.map((index) => index.visible)),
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
    ) {
      const rows = yield* sql<{
        turn_item_id: string;
        run_id: string | null;
        node_id: string | null;
        parent_item_id: string | null;
        type: OrchestrationV2TurnItem["type"];
        input_intent: NonNullable<TimelineIndexItem["inputIntent"]> | null;
        created_by: "user" | "agent" | "system" | null;
        message_id: string | null;
        status: OrchestrationV2TurnItem["status"];
        ordinal: number;
        persistent_output: number;
        attempt_id: string | null;
        attempt_status: string | null;
        run_status: OrchestrationV2Run["status"] | null;
      }>`SELECT item.turn_item_id, item.run_id, item.node_id, item.parent_item_id, item.type, item.status, item.ordinal,
          run.status AS run_status,
          ${includePersistentOutput ? sql`attempt.attempt_id` : sql`NULL`} AS attempt_id,
          ${includePersistentOutput ? sql`attempt.status` : sql`NULL`} AS attempt_status,
          ${includePersistentOutput ? sql`item.inline_work_output` : sql`0`} AS persistent_output,
          CASE WHEN item.type = 'user_message' THEN json_extract(item.payload_json, '$.inputIntent') END AS input_intent,
          CASE WHEN item.type = 'user_message' THEN json_extract(item.payload_json, '$.createdBy') END AS created_by,
          CASE WHEN item.type IN ('user_message', 'assistant_message') THEN json_extract(item.payload_json, '$.messageId') END AS message_id
        FROM orchestration_v2_projection_turn_items AS item
        LEFT JOIN orchestration_v2_projection_runs AS run ON run.run_id = item.run_id
        ${
          includePersistentOutput
            ? sql`LEFT JOIN orchestration_v2_projection_nodes AS node ON node.node_id = item.node_id
        LEFT JOIN orchestration_v2_projection_run_attempts AS attempt ON attempt.attempt_id = (
          SELECT attempt_id FROM orchestration_v2_projection_run_attempts
          WHERE run_id = item.run_id AND root_node_id = COALESCE(node.root_node_id, item.node_id)
          ORDER BY attempt_ordinal DESC LIMIT 1
        )`
            : sql``
        }
        WHERE item.thread_id = ${threadId} ${where}
        ORDER BY item.ordinal ASC, item.turn_item_id ASC ${limit}`;
      return rows.map((row): TimelineIndexItem => ({
        id: TurnItemId.make(row.turn_item_id),
        threadId,
        runId: row.run_id === null ? null : RunId.make(row.run_id),
        nodeId: row.node_id === null ? null : NodeId.make(row.node_id),
        parentItemId: row.parent_item_id === null ? null : TurnItemId.make(row.parent_item_id),
        type: row.type,
        status: row.status,
        ordinal: row.ordinal,
        runStatus: row.run_status ?? undefined,
        attemptId: row.attempt_id,
        attemptStatus: row.attempt_status,
        persistentOutput: row.persistent_output === 1,
        ...(row.input_intent === null ? {} : { inputIntent: row.input_intent }),
        ...(row.created_by === null ? {} : { createdBy: row.created_by }),
        ...(row.message_id === null ? {} : { messageId: MessageId.make(row.message_id) }),
      }));
    });
    const localTimelineRow = (item: TimelineIndexItem): TimelineIndexRow => ({
      sourceThreadId: item.threadId,
      sourceItemId: item.id,
      visibility: "local",
      item,
    });

    /**
     * Reads parts of a thread's own timeline without indexing all of it. Null when callers read
     * the full index instead: the thread shows fork ancestry, so its rows come from other threads,
     * or a full index of this snapshot is cached already.
     */
    const openLocalTimeline = Effect.fn("ProjectionStore.openLocalTimeline")(function* (
      threadId: ThreadId,
      includePersistentOutput = false,
    ) {
      // A read that only the full index can answer left it cached, and it answers faster than
      // a window. The key is the one `readSnapshotTimelineIndex` uses.
      const cached = timelineIndexes.get(
        `${includePersistentOutput ? "work" : "plain"}:${threadId}`,
      );
      if (
        cached !== undefined &&
        (yield* latestThreadEventSequence(threadId, cached.index.threadIds)) === cached.sequence
      )
        return null;
      // Checked in SQL, so a fork loads no runs and no thread here before the full index does.
      const ownRowsOnly = yield* sql`
        SELECT 1 FROM orchestration_v2_projection_threads
        WHERE thread_id = ${threadId}
          AND NOT (json_extract(payload_json, '$.forkedFrom.type') IS 'run'
            AND json_extract(payload_json, '$.lineage.sideChat') IS NOT 1)`;
      if (ownRowsOnly.length === 0) return null;
      const records = yield* getThreadRecords(threadId, []);
      if (inheritedRunFork(records.thread) !== null) return null;
      // Only these runs and attempts can hide rows, and their columns are all visibility reads.
      const [hidingRuns, superseded] = yield* Effect.all([
        sql<{ id: RunId; status: OrchestrationV2Run["status"] }>`
          SELECT run_id AS id, status FROM orchestration_v2_projection_runs
          WHERE thread_id = ${threadId}
            AND (status IN ('rolled_back', 'queued')
              OR (status = 'cancelled' AND json_extract(payload_json, '$.startedAt') IS NULL))`,
        sql<{ runId: RunId; rootNodeId: NodeId; status: "superseded" }>`
          SELECT run_id AS runId, root_node_id AS rootNodeId, status
          FROM orchestration_v2_projection_run_attempts
          WHERE thread_id = ${threadId} AND status = 'superseded'`,
      ]);
      const stopRequests =
        superseded.length === 0
          ? []
          : yield* sql<{ run_id: string | null }>`
              SELECT DISTINCT run_id FROM orchestration_v2_projection_turn_items
              WHERE thread_id = ${threadId} AND type = 'run_interrupt_request'`;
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
      const [rolledBackRows, conversationRows] = yield* Effect.all([
        rolledBack.length === 0
          ? Effect.succeed([])
          : sql<HiddenCandidate>`
              SELECT ${candidateColumns}
              FROM json_each(${encodeIdList(rolledBack)}) AS wanted
              CROSS JOIN orchestration_v2_projection_turn_items AS item
                INDEXED BY orchestration_v2_projection_turn_items_thread_run_idx
                ON item.thread_id = ${threadId} AND item.run_id = wanted.value`,
        // The conversation index holds the type and run of these rows, so only the matches are
        // fetched. Through the run index, every row of each such run would be.
        heldInput.length + steered.length === 0
          ? Effect.succeed([])
          : sql<HiddenCandidate>`
              SELECT ${candidateColumns}
              FROM orchestration_v2_projection_turn_items AS item
                INDEXED BY orchestration_v2_projection_turn_items_conversation_idx
              WHERE item.thread_id = ${threadId}
                AND item.type NOT IN ${CONVERSATION_INDEX_EXCLUDED_TYPES}
                AND ((item.type = 'user_message'
                    AND item.run_id IN (SELECT value FROM json_each(${encodeIdList(heldInput)})))
                  OR (item.type = 'run_interrupt_result'
                    AND item.run_id IN (SELECT value FROM json_each(${encodeIdList(steered)}))))`,
      ]);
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
        const rows = yield* sql<{ count: number }>`
          SELECT COUNT(*) AS count FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ${threadId} AND (ordinal, turn_item_id) < (${ordinal}, ${itemId})`;
        const hiddenBefore = hidden.filter(
          (row) =>
            row.ordinal < ordinal ||
            (row.ordinal === ordinal &&
              Buffer.compare(Buffer.from(row.turn_item_id), Buffer.from(itemId)) < 0),
        );
        return (rows[0]?.count ?? 0) - hiddenBefore.length;
      });
      return {
        records,
        isVisible,
        hidden,
        visibleBefore,
        read: (where: Statement.Fragment, limit?: Statement.Fragment) =>
          readTimelineWindow(threadId, includePersistentOutput, where, limit),
      };
    });
    type LocalTimeline = NonNullable<Effect.Success<ReturnType<typeof openLocalTimeline>>>;
    type IndexedTimelineRow = TimelineIndexRow & {
      readonly position: number;
      readonly canonicalPosition: number;
    };

    /** True when a visible user turn starts before the ordinal. Reads the nearest user messages. */
    const olderUserTurn = (local: LocalTimeline, ordinal: number) =>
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
          AND json_extract(item.payload_json, '$.inputIntent') IN ('turn_start', 'queued_turn')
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
              WHERE run_id = wanted.value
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
        },
        select: (
          indexed: ReadonlyArray<IndexedTimelineRow>,
          prefix?: ThreadHistoryPrefix,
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
        // The ordinals come from the stop request index, so this does not walk the thread.
        const interruptRequests = local
          .read(
            sql`AND item.type = 'run_interrupt_request' AND item.ordinal IN (
              SELECT ordinal FROM orchestration_v2_projection_turn_items
                INDEXED BY orchestration_v2_projection_turn_items_stop_request_idx
              WHERE thread_id = ${threadId} AND type = 'run_interrupt_request')`,
          )
          .pipe(Effect.flatMap((items) => indexFrom(items, null)));

        if (input.workMode === "work") {
          // A work group lies between its first row and the cursor, so that range is the read.
          const lower = ends.find((row) => row.turn_item_id === input.throughEntryId)?.ordinal;
          if (lower === undefined) return null;
          const indexed = yield* indexFrom(
            yield* local.read(sql`AND item.ordinal >= ${lower} AND item.ordinal <= ${upper}`),
            lower,
          );
          if (!indexed.some(isCursorRow)) return null;
          if (!indexed.some((row) => row.sourceItemId === input.throughEntryId)) return null;
          return {
            indexed,
            selection: yield* select(indexed),
            olderUserTurn: olderUserTurn(local, lower),
            interruptRequests,
          };
        }

        const rowsBelow = (ordinal: number, count: number) =>
          sql<{ ordinal: number }>`
            SELECT ordinal FROM orchestration_v2_projection_turn_items
            WHERE thread_id = ${threadId} AND ordinal < ${ordinal}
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
        while (true) {
          if (input.workMode === "deferred") {
            // Folding needs every row of a run: its stop and error rows, and its group sizes.
            const folding = new Set<string>();
            for (const item of items) {
              if (item.runId === null || wholeRuns.has(item.runId)) continue;
              if (item.ordinal > upper || (trusted !== null && item.ordinal < trusted)) continue;
              if (isFoldableWorkItem(item) && local.isVisible(item)) folding.add(item.runId);
            }
            if (folding.size > 0) {
              const runs = encodeIdList([...folding]);
              const [extent] = yield* sql<{ lower: number; higher: number }>`
                SELECT MIN(run.lower) AS lower, MAX(run.higher) AS higher FROM (
                  SELECT
                    (SELECT MIN(ordinal) FROM orchestration_v2_projection_turn_items
                      WHERE run_id = wanted.value) AS lower,
                    (SELECT MAX(ordinal) FROM orchestration_v2_projection_turn_items
                      WHERE run_id = wanted.value) AS higher
                  FROM json_each(${runs}) AS wanted
                ) AS run`;
              if (extent !== undefined && lower !== null && extent.lower < lower) {
                const below = yield* local.read(
                  sql`AND item.ordinal >= ${extent.lower} AND item.ordinal < ${lower}`,
                );
                items = below.concat(items);
                lower = extent.lower;
              }
              if (extent !== undefined && extent.higher > higher) {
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
          const prefix: ThreadHistoryPrefix | undefined =
            lower === null
              ? undefined
              : {
                  hasUserTurn: indexed
                    .slice(0, end)
                    .some((row) => isThreadHistoryUserTurn(row.item))
                    ? false
                    : yield* older,
                  startedRuns: yield* runsStartedBefore(local, lower, indexed),
                };
          const selection = yield* select(indexed, prefix);
          // Without its row the cursor falls back to a position, which only the full index has.
          if (!selection.historyItems.some(isCursorRow)) return null;
          const oldest = selection.page.oldestScanned;
          if (
            lower === null ||
            (trusted !== null &&
              oldest !== undefined &&
              oldest !== selection.historyItems[0] &&
              oldest.item.ordinal >= trusted)
          ) {
            return { indexed, selection, olderUserTurn: older, interruptRequests };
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

    const getThreadHistoryPage: ProjectionStoreV2Shape["getThreadHistoryPage"] = (
      threadId,
      cursor,
      throughEntryId,
      conversationOnly,
      workMode,
    ) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const withWork = workMode !== undefined;
            // A jump to a target entry selects from the whole index.
            const local =
              (workMode === "work") === (throughEntryId !== undefined)
                ? yield* openLocalTimeline(threadId, withWork)
                : null;
            const full =
              local === null ? yield* readSnapshotTimelineIndex(threadId, withWork) : null;
            if ((local ?? full)?.records.thread.deletedAt !== null)
              return yield* new ProjectionStoreThreadNotFoundError({ threadId });
            const revisions = yield* sql<{
              sequence: number;
            }>`SELECT COALESCE(MAX(sequence), 0) AS sequence
          FROM orchestration_events WHERE application_event_version = 2
          AND aggregate_kind = 'thread' AND stream_id = ${threadId}`;
            const snapshotSequence = revisions[0]?.sequence ?? 0;
            const select = (
              indexed: ReadonlyArray<IndexedTimelineRow>,
              prefix?: ThreadHistoryPrefix,
            ) =>
              Effect.try({
                try: () => {
                  const historyItems =
                    workMode === "deferred" ? deferWorkHistoryRows(indexed) : indexed;
                  const policy = olderHistoryPagePolicy({ items: indexed, cursor, throughEntryId });
                  // Folding can hide the cursor's row: a snapshot folds no work in a thread with no
                  // user turn. The page then ends at the first row kept from the cursor on.
                  const cursorRow =
                    indexed[findCursorEndIndex(indexed, decodeThreadHistoryCursor(cursor))];
                  const end =
                    cursorRow === undefined
                      ? -1
                      : historyItems.findIndex(
                          (row) => row.canonicalPosition >= cursorRow.canonicalPosition,
                        );
                  const page =
                    workMode === "work"
                      ? selectDeferredWorkPage({
                          items: indexed,
                          cursor,
                          throughEntryId,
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
            const window =
              local === null
                ? null
                : yield* selectHistoryPageInWindow(
                    local,
                    { cursor, throughEntryId, workMode },
                    select,
                  );
            const whole = Effect.gen(function* () {
              const index = full ?? (yield* readSnapshotTimelineIndex(threadId, withWork));
              const indexed = index.visible.map((row, position): IndexedTimelineRow => ({
                ...row,
                position,
                canonicalPosition: position,
              }));
              let selection = yield* select(indexed);
              if (workMode !== undefined) {
                // The full index does not say which rows hold inline output: finding it scans
                // payloads, which costs a whole long thread several seconds. Scan only the runs
                // the page spans, then select again with what they hold.
                const scannedRuns = new Set<string>();
                const persistentOutputs = new Set<string>();
                // Rows hidden in a work group move the page, so the scan always reaches the
                // cursor's own row, or the row its stale position falls back to.
                const cursorPosition = Math.min(
                  findCursorEndIndex(indexed, decodeThreadHistoryCursor(cursor)),
                  indexed.length - 1,
                );
                for (;;) {
                  const { page } = selection;
                  const span = [...page.items.slice(0, 1), ...page.items.slice(-1)].map(
                    (row) => row.canonicalPosition,
                  );
                  if (cursorPosition >= 0) span.push(cursorPosition);
                  if (span.length === 0) break;
                  const runs = new Map(
                    // A work page holds rows of one run, which can be the rows that have no run.
                    (workMode === "work"
                      ? page.items.slice(0, 1)
                      : indexed.slice(Math.min(...span), Math.max(...span) + 1)
                    ).flatMap(({ sourceThreadId, item }) =>
                      (workMode === "work" ||
                        (item.runId !== null &&
                          (item.runStatus === "completed" ||
                            item.attemptStatus === "superseded"))) &&
                      !scannedRuns.has(`${sourceThreadId}:${item.runId}`)
                        ? [
                            [
                              `${sourceThreadId}:${item.runId}`,
                              { threadId: sourceThreadId, id: item.runId },
                            ] as const,
                          ]
                        : [],
                    ),
                  );
                  if (runs.size === 0) break;
                  for (const run of runs.keys()) scannedRuns.add(run);
                  const found = yield* sql<{ thread_id: string; turn_item_id: string }>`
          SELECT item.thread_id, item.turn_item_id
          FROM json_each(${yield* encodeTimelineSources([...runs.values()])}) AS wanted
          CROSS JOIN orchestration_v2_projection_turn_items AS item
            ON item.thread_id = json_extract(wanted.value, '$.threadId')
            AND item.run_id IS json_extract(wanted.value, '$.id')
          WHERE item.status = 'completed' AND item.inline_work_output = 1`;
                  if (found.length === 0) break;
                  for (const row of found)
                    persistentOutputs.add(`${row.thread_id}:${row.turn_item_id}`);
                  selection = yield* select(
                    indexed.map((row) =>
                      persistentOutputs.has(`${row.sourceThreadId}:${row.sourceItemId}`)
                        ? { ...row, item: { ...row.item, persistentOutput: true } }
                        : row,
                    ),
                  );
                }
              }
              return {
                indexed,
                selection,
                olderUserTurn: Effect.succeed(false),
                interruptRequests: Effect.succeed(indexed),
              };
            });
            const { indexed, selection, olderUserTurn, interruptRequests } =
              window ?? (yield* whole);
            const { page } = selection;
            const policy = workMode === "work" ? THREAD_HISTORY_PAGE_POLICY : selection.policy;
            const end = (page.items.at(-1)?.canonicalPosition ?? -1) + 1;
            const hasUserTurns =
              conversationOnly === true &&
              (indexed.some(
                (row) => row.canonicalPosition < end && isThreadHistoryUserTurn(row.item),
              ) ||
                (yield* olderUserTurn));
            const materialize = Effect.fn("ProjectionStore.materializeHistoryRows")(function* (
              rows: ReadonlyArray<IndexedTimelineRow>,
            ) {
              if (rows.length === 0) return [];
              const sources = yield* encodeTimelineSources(
                rows
                  .filter((row) => !row.synthetic)
                  .map((row) => ({ threadId: row.sourceThreadId, id: row.sourceItemId })),
              );
              const payloads = yield* sql<{
                thread_id: string;
                turn_item_id: string;
                payload_json: string;
              }>`
          SELECT item.thread_id, item.turn_item_id, ${sql.literal(turnItemPayloadSql("item"))} AS payload_json
          FROM orchestration_v2_projection_turn_items item JOIN json_each(${sources}) wanted
          ON item.thread_id = json_extract(wanted.value, '$.threadId')
            AND item.turn_item_id = json_extract(wanted.value, '$.id')`;
              const byIdentity = new Map(
                payloads.map((row) => [`${row.thread_id}:${row.turn_item_id}`, row.payload_json]),
              );
              return yield* Effect.forEach(rows, (row) =>
                Effect.gen(function* () {
                  const payload = byIdentity.get(`${row.sourceThreadId}:${row.sourceItemId}`);
                  const item =
                    row.synthetic ??
                    (payload === undefined
                      ? yield* new ProjectionStoreReadError({ threadId })
                      : yield* decodeTurnItemPayload(payload));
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
              );
            });
            const items = yield* materialize(
              hasUserTurns
                ? page.items.filter((row) => isConversationHistoryItem(row.item))
                : page.items,
            );
            const bounded = selectRecentTimelineWindow({ items, snapshotSequence, policy });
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
            return {
              snapshotSequence,
              items: rows,
              nextCursor: bounded.hasMoreHistory ? bounded.nextCursor : page.nextCursor,
              hasMoreHistory: bounded.hasMoreHistory || page.hasMoreHistory,
              ...(subagents.length === 0 ? {} : { subagents }),
            };
          }),
        )
        .pipe(Effect.mapError(controlReadError(threadId)));

    /**
     * The rows `getTimelinePage` matches, cut after the first `limit + 1`, with their positions
     * in the full visible index. Reads only the rows from the start position to the page end.
     */
    const matchLocalTimelineRows = Effect.fn("ProjectionStore.matchLocalTimelineRows")(function* (
      local: LocalTimeline,
      options: ProjectionTimelinePageOptions,
      totalItems: number,
    ) {
      const threadId = local.records.thread.id;
      if (options.itemId !== undefined) {
        const found = (yield* local.read(sql`AND item.turn_item_id = ${options.itemId}`)).filter(
          local.isVisible,
        );
        const matching = yield* Effect.forEach(found, (item) =>
          local
            .visibleBefore(item.ordinal, item.id)
            .pipe(Effect.map((position) => ({ ...localTimelineRow(item), position }))),
        );
        return { matching, totalItems, hasEarlier: false };
      }
      const afterPosition = options.afterPosition ?? -1;
      const firstPosition = Math.max(afterPosition + 1, 0);
      // The row at this raw offset sorts at or before the first wanted row: hidden rows only
      // push visible rows to later offsets.
      const starts = yield* sql<{ ordinal: number }>`
        SELECT ordinal FROM orchestration_v2_projection_turn_items
        WHERE thread_id = ${threadId}
        ORDER BY ordinal ASC, turn_item_id ASC LIMIT 1 OFFSET ${firstPosition}`;
      const start = starts[0]?.ordinal;
      if (start === undefined) return { matching: [], totalItems, hasEarlier: false };
      const base = yield* local.visibleBefore(start);
      const hiddenAfter = local.hidden.filter((row) => row.ordinal >= start).length;
      const messagesOnly = options.view !== "activity";
      const candidates = (yield* local.read(
        messagesOnly
          ? sql`AND item.ordinal >= ${start}
              AND item.type IN ('user_message', 'assistant_message', 'proposed_plan')`
          : sql`AND item.ordinal >= ${start}`,
        sql`LIMIT ${firstPosition - base + Math.min(options.limit, totalItems) + 1 + hiddenAfter}`,
      )).filter(local.isVisible);
      const positions = new Map<string, number>();
      const last = candidates.at(-1);
      if (messagesOnly && last !== undefined) {
        const hiddenIds = new Set(local.hidden.map((row) => row.turn_item_id));
        const span = yield* sql<{ turn_item_id: string }>`
          SELECT turn_item_id FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ${threadId} AND ordinal >= ${start} AND ordinal <= ${last.ordinal}
          ORDER BY ordinal ASC, turn_item_id ASC`;
        for (const row of span) {
          if (!hiddenIds.has(row.turn_item_id))
            positions.set(row.turn_item_id, base + positions.size);
        }
      }
      const rows = candidates.map((item, offset) => ({
        ...localTimelineRow(item),
        position: messagesOnly ? (positions.get(item.id) ?? -1) : base + offset,
      }));
      const matching = rows.filter((row) => row.position > afterPosition);
      // At most `hidden.length` of the first matches before the start are hidden.
      const hasEarlier =
        matching.length < rows.length ||
        (base > 0 &&
          (!messagesOnly ||
            (yield* local.read(
              sql`AND item.ordinal < ${start}
                AND item.type IN ('user_message', 'assistant_message', 'proposed_plan')`,
              sql`LIMIT ${local.hidden.length + 1}`,
            )).some(local.isVisible)));
      return { matching, totalItems, hasEarlier };
    });

    /**
     * A `getTimelinePage` page from `matchLocalTimelineRows`. A backward page reads forward from
     * ever earlier starts until it holds `limit` matches or reaches `afterPosition`.
     */
    const readLocalTimelinePage = Effect.fn("ProjectionStore.readLocalTimelinePage")(function* (
      local: LocalTimeline,
      options: ProjectionTimelinePageOptions,
    ) {
      const totals = yield* sql<{ count: number }>`
        SELECT COUNT(*) AS count FROM orchestration_v2_projection_turn_items
        WHERE thread_id = ${local.records.thread.id}`;
      const totalItems = (totals[0]?.count ?? 0) - local.hidden.length;
      if (options.beforePosition === undefined || options.itemId !== undefined) {
        const { matching, hasEarlier } = yield* matchLocalTimelineRows(local, options, totalItems);
        return {
          page: matching.slice(0, options.limit),
          totalItems,
          hasMore: matching.length > options.limit,
          hasEarlier,
        };
      }
      const afterPosition = options.afterPosition ?? -1;
      const end = Math.min(options.beforePosition, totalItems);
      let span = Math.max(options.limit, 1);
      while (true) {
        // The `span` positions before `end` hold at most `span` matches, so a forward read of
        // `span + 1` from the start holds all of them and shows whether any follow.
        const from = Math.max(afterPosition, end - span - 1);
        const read = yield* matchLocalTimelineRows(
          local,
          { ...options, afterPosition: from, limit: span },
          totalItems,
        );
        const before = read.matching.filter((row) => row.position < end);
        if (before.length >= options.limit || from === afterPosition) {
          const page = before.slice(Math.max(0, before.length - options.limit));
          return {
            page,
            totalItems,
            hasMore: read.matching.length > before.length,
            hasEarlier: read.hasEarlier || before.length > page.length,
          };
        }
        span *= 2;
      }
    });

    const getTimelinePage: ProjectionStoreV2Shape["getTimelinePage"] = (threadId, options) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const local =
              options.attachmentId === undefined &&
              Number.isSafeInteger(options.limit) &&
              options.limit >= 0 &&
              Number.isSafeInteger(options.afterPosition ?? -1) &&
              (options.beforePosition === undefined ||
                options.beforePosition === Number.POSITIVE_INFINITY ||
                Number.isSafeInteger(options.beforePosition))
                ? yield* openLocalTimeline(threadId)
                : null;
            const whole = Effect.gen(function* () {
              const index = yield* readSnapshotTimelineIndex(threadId, false);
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
                      ["user_message", "assistant_message", "proposed_plan"].includes(row.item.type)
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
          SELECT item.thread_id, item.turn_item_id, ${sql.literal(turnItemPayloadSql("item"))} AS payload_json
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
            const projection = yield* readProjection(threadId, new Set(), {
              rowLimit: options.rowLimit,
              userTurnLimit: options.userTurnLimit,
              deferWork: options.deferWork,
              ...(historyAnchor?.threadId === threadId
                ? { anchorItemId: historyAnchor.itemId }
                : {}),
              ...(historyAnchor === undefined ? {} : { historyAnchor }),
            });
            if (projection.thread.deletedAt !== null)
              return yield* new ProjectionStoreThreadNotFoundError({ threadId });
            // Pending requests outlive their turn's window; clients read their prompt from the card.
            const retainedIds = new Set(projection.turnItems.map((item) => item.id));
            const pendingCards = (yield* decodeRows(
              decodeTurnItemPayload,
              threadId,
            )(
              yield* sql<PayloadRow>`
                SELECT ${sql.literal(turnItemPayloadSql("item"))} AS payload_json
                FROM orchestration_v2_projection_runtime_requests AS request
                CROSS JOIN orchestration_v2_projection_turn_items AS item
                  ON item.node_id = request.node_id
                  AND item.type IN ('approval_request', 'user_input_request')
                  AND json_extract(item.payload_json, '$.requestId') = request.runtime_request_id
                WHERE request.thread_id = ${threadId} AND request.status = 'pending'
                  AND item.thread_id = ${threadId}
              `,
            )).filter((item) => !retainedIds.has(item.id));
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
            const rows = yield* sql<{ readonly snapshot_sequence: number | null }>`
              SELECT MAX(sequence) AS snapshot_sequence
              FROM orchestration_events
              WHERE application_event_version = 2
                AND aggregate_kind = 'thread'
                AND stream_id = ${threadId}
            `;
            return {
              schemaVersion: ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION,
              snapshotSequence: rows[0]?.snapshot_sequence ?? 0,
              projection: windowProjection,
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

    // Mirrors typedByPersonInClient: server recoveries, reviews and answers carry createdBy user
    // too, and a scheduled run's prompt carries its task's creator.
    // A malformed message reads as not person-written instead of failing the whole read.
    const hasPersonWrittenMessage = (threadAlias: string) => sql`EXISTS (
      SELECT 1 FROM orchestration_v2_projection_messages message
      WHERE message.thread_id = ${sql.literal(`${threadAlias}.thread_id`)} AND message.role = 'user'
        AND CASE WHEN json_valid(message.payload_json) THEN
          json_extract(message.payload_json, '$.createdBy') = 'user'
          AND json_extract(message.payload_json, '$.creationSource') IN ('web', 'mobile')
          AND json_extract(message.payload_json, '$.scheduledTaskId') IS NULL
        ELSE 0 END
    )`;
    // Mirror idleCompactionOf, including JavaScript trim whitespace.
    const isIdleCompactionMessage = (alias: string) => {
      const payload = sql.literal(`${alias}.payload_json`);
      return sql`(
        ${sql.literal(`${alias}.role`)} = 'user'
        AND lower(trim(json_extract(${payload}, '$.text'),
          char(9, 10, 11, 12, 13, 32, 160, 5760, 8192, 8193, 8194, 8195,
            8196, 8197, 8198, 8199, 8200, 8201, 8202, 8232, 8233, 8239, 8287, 12288, 65279)
        )) = ${IDLE_COMPACTION_TEXT}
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

    // The one rule for a thread's opening user message, shared by the shell, settlement and
    // getThreadOrigin. Fork migration 52's partial index serves the WHERE and ORDER BY exactly.
    const openingUserMessage = (threadId: Statement.Fragment, selected: Statement.Fragment) => sql`
      SELECT ${selected}
      FROM orchestration_v2_projection_messages message
      WHERE message.thread_id = ${threadId} AND message.role = 'user'
        AND NOT ${isIdleCompactionMessage("message")}
        AND json_type(message.payload_json, '$.notification') IS NULL
      ORDER BY message.created_at ASC, message.message_id ASC
      LIMIT 1
    `;
    const SHELL_THREAD_ID = sql.literal("t.thread_id");
    // Mirrors isSilentRunForShell.
    const isSilentShellRun = (alias: string) => {
      const run = sql.literal(alias);
      return sql`(
        ${run}.status <> 'failed'
        AND EXISTS (
          SELECT 1 FROM orchestration_v2_projection_messages prompt
          WHERE prompt.message_id = json_extract(${run}.payload_json, '$.userMessageId')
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
          AND json_extract(candidate.payload_json, '$.queueHeld') IS 1
        )
        AND NOT (
          candidate.status = 'cancelled'
          AND json_extract(candidate.payload_json, '$.startedAt') IS NULL
          AND candidate.completed_at IS NOT NULL
          AND EXISTS (
            SELECT 1 FROM orchestration_v2_projection_runs earlier
            WHERE earlier.thread_id = candidate.thread_id
              AND earlier.ordinal < candidate.ordinal
              AND earlier.status <> 'queued'
              AND NOT ${isSilentShellRun("earlier")}
              AND (
                earlier.completed_at IS NULL
                OR julianday(earlier.completed_at) >= julianday(candidate.completed_at)
              )
          )
        )
        AND NOT ${isSilentShellRun("candidate")}
      ORDER BY candidate.ordinal DESC, candidate.run_id DESC
      LIMIT 1
    )`;

    // Mirrors isBackgroundWakeRunForShell. Stored sources keep the legacy encoding, where a
    // command is background_command and a subagent is background_task with work "subagent".
    const isBackgroundWakeShellRun = (alias: string) => {
      const run = sql.literal(alias);
      return sql`EXISTS (
        SELECT 1 FROM orchestration_v2_projection_messages wake
        WHERE wake.message_id = json_extract(${run}.payload_json, '$.userMessageId')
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

    const selectShellThreadRows = (
      threadId?: ThreadId,
      {
        location,
        projectId,
        unsettledOnly = false,
        familyOf,
        worktreePath,
        scopeKey,
        threadIds,
        listedOnly = false,
        includeDeleted = false,
      }: ShellSnapshotOptions & {
        readonly listedOnly?: boolean;
        // A retained fork still shows the history of a deleted source run.
        readonly includeDeleted?: boolean;
      } = {},
    ) =>
      sql<ShellThreadRow>`
            SELECT
              t.thread_id,
              t.payload_json,
              t.fork_run_ids_json,
              CASE
                WHEN json_extract(t.payload_json, '$.forkedFrom.type') = 'run'
                  AND json_extract(t.payload_json, '$.lineage.sideChat') IS NOT 1
                  THEN json_extract(t.payload_json, '$.forkedFrom.threadId')
                ELSE NULL
              END AS forked_from_run_source_thread_id,
              json_extract(t.payload_json, '$.worktreePath') AS worktree_path,
              presented.run_id AS latest_run_id,
              presented.status AS latest_run_status,
              presented.requested_at AS latest_run_requested_at,
              json_extract(presented.payload_json, '$.startedAt') AS latest_run_started_at,
              presented.completed_at AS latest_run_completed_at,
              json_extract(presented.payload_json, '$.modelSelection')
                AS latest_run_model_selection_json,
              EXISTS (
                SELECT 1 FROM orchestration_v2_projection_turn_items stop_request
                WHERE stop_request.thread_id = t.thread_id AND stop_request.run_id = presented.run_id
                  AND stop_request.type = 'run_interrupt_request'
              ) AS latest_run_stop_requested,
              ${isBackgroundWakeShellRun("presented")} AS latest_run_background_wake,
              EXISTS (
                SELECT 1 FROM orchestration_v2_projection_runs held
                WHERE held.thread_id = t.thread_id AND held.status = 'queued'
                  AND json_extract(held.payload_json, '$.queueHeld') IS 1
              ) AS queue_held,
              json_extract(executed.payload_json, '$.readOnlyGuestShare') AS last_run_read_only,
              active.run_id AS active_run_id,
              active.status AS active_run_status,
              (
                SELECT r.status
                -- Read active runs by status. Walking the ordinal index to skip this sort
                -- reads every run of a thread with none active.
                FROM orchestration_v2_projection_runs r
                  INDEXED BY orchestration_v2_projection_runs_thread_status_idx
                WHERE r.thread_id = t.thread_id
                  AND r.status IN ('preparing', 'starting', 'running', 'waiting')
                  AND NOT ${isSilentShellRun("r")}
                ORDER BY r.ordinal DESC, r.run_id DESC
                LIMIT 1
              ) AS activity_run_status,
              (
                -- Mirrors orchestrationV2RunWorkStartedAt.
                SELECT COALESCE(
                  json_extract(r.payload_json, '$.workStartedAt'),
                  json_extract(r.payload_json, '$.startedAt'),
                  r.requested_at
                )
                FROM orchestration_v2_projection_runs r
                  INDEXED BY orchestration_v2_projection_runs_thread_status_idx
                WHERE r.thread_id = t.thread_id
                  AND r.status IN ('preparing', 'starting', 'running', 'waiting')
                  AND NOT ${isSilentShellRun("r")}
                ORDER BY r.ordinal DESC, r.run_id DESC
                LIMIT 1
              ) AS activity_run_started_at,
              (
                SELECT json_extract(r.payload_json, '$.modelSelection')
                FROM orchestration_v2_projection_runs r
                  INDEXED BY orchestration_v2_projection_runs_thread_status_idx
                WHERE r.thread_id = t.thread_id
                  AND r.status IN ('preparing', 'starting', 'running', 'waiting')
                  AND NOT ${isSilentShellRun("r")}
                ORDER BY r.ordinal DESC, r.run_id DESC
                LIMIT 1
              ) AS activity_run_model_selection_json,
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
                SELECT ${sql.literal(turnItemPayloadSql("item"))}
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
              json_extract(blocked.payload_json, '$.startedAt') AS blocking_run_started_at,
              blocked.completed_at AS blocking_run_completed_at,
              json_extract(blocked.payload_json, '$.modelSelection')
                AS blocking_run_model_selection_json,
              EXISTS (
                SELECT 1 FROM orchestration_v2_projection_turn_items stop_request
                WHERE stop_request.thread_id = t.thread_id AND stop_request.run_id = blocked.run_id
                  AND stop_request.type = 'run_interrupt_request'
              ) AS blocking_run_stop_requested,
              ${isBackgroundWakeShellRun("blocked")} AS blocking_run_background_wake,
              (
                SELECT ${sql.literal(turnItemPayloadSql("item"))}
                FROM orchestration_v2_projection_turn_items item
                WHERE item.thread_id = t.thread_id
                  AND item.run_id = blocked.run_id
                  AND item.type = 'error' AND item.status = 'failed'
                  AND item.node_id IS json_extract(blocked.payload_json, '$.rootNodeId')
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
                SELECT ${sql.literal(turnItemPayloadSql("secret"))}
                -- Keep runs outermost so completed history is never scanned for a pending secret.
                FROM orchestration_v2_projection_runs r
                  INDEXED BY orchestration_v2_projection_runs_thread_status_idx
                CROSS JOIN orchestration_v2_projection_turn_items secret
                  INDEXED BY orchestration_v2_projection_turn_items_thread_run_idx
                WHERE r.thread_id = t.thread_id
                  AND r.status IN ('preparing', 'starting', 'running', 'waiting')
                  AND secret.thread_id = t.thread_id AND secret.run_id = r.run_id
                  AND secret.type = 'secret_request' AND secret.status = 'waiting'
                ORDER BY secret.updated_at DESC, secret.turn_item_id DESC
                LIMIT 1
              ) AS pending_secret_request_payload_json,
              (
                SELECT ${sql.literal(turnItemPayloadSql("link"))}
                FROM orchestration_v2_projection_turn_items link
                  INDEXED BY orchestration_v2_projection_turn_items_waiting_link_idx
                WHERE link.thread_id = t.thread_id
                  AND link.type = 'link_request' AND link.status = 'waiting'
                ORDER BY link.updated_at DESC, link.turn_item_id DESC
                LIMIT 1
              ) AS pending_link_request_payload_json,
              (
                SELECT message.updated_at
                FROM orchestration_v2_projection_messages message
                WHERE message.thread_id = t.thread_id
                  AND message.role = 'user'
                  AND NOT ${isIdleCompactionMessage("message")}
                ORDER BY message.updated_at DESC, message.message_id DESC
                LIMIT 1
              ) AS latest_user_message_at,
              (
                SELECT message.updated_at
                FROM orchestration_v2_projection_messages message
                WHERE message.thread_id = t.thread_id
                  AND message.role = 'user'
                  AND json_extract(message.payload_json, '$.createdBy') = 'user'
                  AND NOT ${isIdleCompactionMessage("message")}
                ORDER BY message.updated_at DESC, message.message_id DESC
                LIMIT 1
              ) AS latest_user_authored_message_at,
              (${openingUserMessage(
                SHELL_THREAD_ID,
                sql`json_extract(message.payload_json, '$.scheduledTaskId')`,
              )}) AS scheduled_task_id,
              EXISTS (
                SELECT 1
                FROM orchestration_v2_projection_plans plan
                WHERE plan.thread_id = t.thread_id
                  AND plan.kind = 'proposed_plan'
                  AND plan.status = 'active'
              ) AS has_actionable_proposed_plan
            FROM orchestration_v2_projection_threads t
            LEFT JOIN orchestration_v2_projection_runs active ON active.run_id = (
              SELECT r.run_id
              FROM orchestration_v2_projection_runs r
                INDEXED BY orchestration_v2_projection_runs_thread_status_idx
              WHERE r.thread_id = t.thread_id
                AND r.status IN ('preparing', 'starting', 'running')
                AND NOT ${isSilentShellRun("r")}
              ORDER BY r.ordinal DESC, r.run_id DESC
              LIMIT 1
            )
            LEFT JOIN orchestration_v2_projection_runs presented
              ON presented.run_id = ${presentedShellRunId(sql.literal("t.thread_id"))}
            LEFT JOIN orchestration_v2_projection_runs executed ON executed.run_id = (
              SELECT candidate.run_id
              FROM orchestration_v2_projection_runs candidate
              WHERE candidate.thread_id = t.thread_id
                AND candidate.status <> 'queued'
                AND NOT (
                  candidate.status = 'cancelled'
                  AND json_extract(candidate.payload_json, '$.startedAt') IS NULL
                )
              -- latestExecutedRun: the run that ended last (runRanAfter).
              ORDER BY candidate.completed_at IS NULL DESC, candidate.completed_at DESC,
                candidate.ordinal DESC, candidate.run_id DESC
              LIMIT 1
            )
            LEFT JOIN orchestration_v2_projection_runs blocked
              ON executed.status = 'failed' AND blocked.run_id = executed.run_id
            WHERE ${includeDeleted ? sql`1 = 1` : sql`t.deleted_at IS NULL`}${
              listedOnly
                ? sql` AND json_extract(t.payload_json, '$.lineage.relationshipToParent') IS NOT 'subagent'
                    AND json_extract(t.payload_json, '$.lineage.sideChat') IS NOT 1`
                : sql``
            }${threadId === undefined ? sql`` : sql` AND t.thread_id = ${threadId}`}${
              projectId === undefined ? sql`` : sql` AND t.project_id = ${projectId}`
            }${
              location === "active"
                ? sql` AND t.archived_at IS NULL`
                : location === "archive"
                  ? sql` AND t.archived_at IS NOT NULL`
                  : sql``
            }${
              unsettledOnly
                ? sql` AND json_extract(t.payload_json, '$.settledAt') IS NULL AND json_extract(t.payload_json, '$.settledOverride') IS NOT 'settled'`
                : sql``
            }${
              familyOf === undefined
                ? sql``
                : sql` AND CASE WHEN json_valid(t.payload_json)
                    THEN json_extract(t.payload_json, '$.lineage.rootThreadId') END = (
                    SELECT json_extract(member.payload_json, '$.lineage.rootThreadId')
                    FROM orchestration_v2_projection_threads member
                    WHERE member.thread_id = ${familyOf}
                  )`
            }${
              worktreePath === undefined
                ? sql``
                : // Matches orchestration_v2_projection_threads_worktree_path_key_idx, so this never
                  // scans. SQLite lower() folds only ASCII: Windows paths differing only in the case
                  // of another letter are not found. readShellSnapshotRows keeps the exact comparison.
                  sql` AND CASE WHEN json_valid(t.payload_json)
                    THEN lower(rtrim(replace(trim(json_extract(t.payload_json, '$.worktreePath')), '\\', '/'), '/'))
                  END = lower(rtrim(replace(trim(${worktreePath}), '\\', '/'), '/'))`
            }${
              scopeKey === undefined
                ? sql``
                : sql` AND CASE WHEN json_valid(t.payload_json)
                    THEN json_extract(t.payload_json, '$.scopeKey') END = ${scopeKey}`
            }${threadIds === undefined ? sql`` : sql` AND t.thread_id IN (SELECT value FROM json_each(${encodeIdList(threadIds)}))`}
            ORDER BY t.updated_at ASC, t.thread_id ASC
          `;

    const selectShellRunRows = (threadIds?: ReadonlyArray<ThreadId>) =>
      threadIds === undefined
        ? sql<ShellRunRow>`
            SELECT thread_id, run_id, ordinal,
              CASE WHEN status = 'rolled_back' THEN completed_at END AS rolled_back_at
            FROM orchestration_v2_projection_runs
          `
        : sql<ShellRunRow>`
            SELECT thread_id, run_id, ordinal,
              CASE WHEN status = 'rolled_back' THEN completed_at END AS rolled_back_at
            FROM orchestration_v2_projection_runs
            WHERE thread_id IN (SELECT value FROM json_each(${encodeIdList(threadIds)}))
          `;

    // Forks do not inherit undelivered queued input, including from cancelled runs
    // rolled back later. Checking the run first limits sparse-index seeks to those few runs.
    const selectShellRunItemCounts = (threadIds: ReadonlyArray<ThreadId>) =>
      sql<ShellRunItemCountRow>`
        SELECT per_run.thread_id, per_run.run_key AS run_id,
          per_run.item_count - CASE
            WHEN EXISTS (
              SELECT 1
              FROM orchestration_v2_projection_runs AS run
                INDEXED BY orchestration_v2_projection_runs_run_status_idx
              WHERE run.run_id = per_run.run_key
                AND (
                  run.status IN ('queued', 'cancelled')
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
            ) THEN (
              SELECT COUNT(*)
              FROM orchestration_v2_projection_turn_items AS held
                INDEXED BY orchestration_v2_projection_turn_items_queued_input_idx
              WHERE held.run_id = per_run.run_key
                AND held.type = 'user_message'
                AND json_valid(held.payload_json)
                AND json_extract(held.payload_json, '$.inputIntent') = 'queued_turn'
                -- A started run delivered its queued input; only held rows load the run's payload.
                AND NOT EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_runs AS started
                  WHERE started.run_id = held.run_id
                    AND started.status <> 'queued'
                    AND json_extract(started.payload_json, '$.startedAt') IS NOT NULL
                )
            )
            ELSE 0
          END AS item_count
        FROM orchestration_v2_projection_turn_item_counts AS per_run
        WHERE per_run.run_key <> '' AND per_run.thread_id IN (SELECT value FROM json_each(${encodeIdList(threadIds)}))
      `;

    const selectShellItemCounts = (threadIds: ReadonlyArray<ThreadId>) =>
      sql<ShellItemCountRow>`
        -- Only the thread's hidden runs are visited, so settled history costs nothing here.
        SELECT totals.thread_id,
          totals.item_count - COALESCE((
            SELECT SUM(CASE WHEN r.status = 'rolled_back' THEN counts.item_count ELSE (
              SELECT COUNT(*)
              FROM orchestration_v2_projection_turn_items held
              INDEXED BY orchestration_v2_projection_turn_items_queued_input_idx
              WHERE held.run_id = counts.run_key
                AND held.type = 'user_message'
                AND json_valid(held.payload_json)
                AND json_extract(held.payload_json, '$.inputIntent') = 'queued_turn'
                -- A started run delivered its queued input; only held rows load the run's payload.
                AND NOT EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_runs AS started
                  WHERE started.run_id = held.run_id
                    AND started.status <> 'queued'
                    AND json_extract(started.payload_json, '$.startedAt') IS NOT NULL
                )
            ) END)
            FROM orchestration_v2_projection_runs r
              INDEXED BY orchestration_v2_projection_runs_hidden_items_idx
            JOIN orchestration_v2_projection_turn_item_counts counts
              ON counts.thread_id = r.thread_id AND counts.run_key = r.run_id
            WHERE r.thread_id = totals.thread_id
              AND r.status IN ('rolled_back', 'queued', 'cancelled')
          ), 0) AS item_count,
          COALESCE((
            SELECT runless.item_count
            FROM orchestration_v2_projection_turn_item_counts runless
            WHERE runless.thread_id = totals.thread_id AND runless.run_key = ''
          ), 0) AS runless_item_count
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
      activeRunIds: ReadonlyArray<string> = [],
    ) => sql<ShellPendingTurnItemRow>`
      SELECT i.thread_id, ${sql.literal(turnItemPayloadSql("i"))} AS payload_json, p.provider_instance_id AS owning_provider_instance_id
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
      ${
        activeRunIds.length === 0
          ? sql``
          : sql`
        -- Preserve the pending-item partial index; read other work only from running runs.
        UNION ALL
        SELECT i.thread_id, ${sql.literal(turnItemPayloadSql("i"))} AS payload_json, NULL AS owning_provider_instance_id
        FROM orchestration_v2_projection_turn_items i
        WHERE i.run_id IN (SELECT value FROM json_each(${encodeIdList(activeRunIds)}))
          AND i.type IN ('file_change', 'file_search', 'web_search', 'compaction')
          AND i.status IN ('running', 'waiting')
      `
      }
    `;

    const runMapsByThreadId = (input: {
      readonly runRows: ReadonlyArray<ShellRunRow>;
      readonly itemCountRows: ReadonlyArray<ShellRunItemCountRow>;
    }) => {
      const runsByThreadId = new Map<ThreadId, Map<RunId, ShellRun>>();
      for (const row of input.runRows) {
        const threadId = ThreadId.make(row.thread_id);
        const runId = RunId.make(row.run_id);
        const existing = runsByThreadId.get(threadId) ?? new Map<RunId, ShellRun>();
        existing.set(runId, {
          ordinal: row.ordinal,
          rolledBackAt:
            row.rolled_back_at === null ? null : DateTime.makeUnsafe(row.rolled_back_at),
        });
        runsByThreadId.set(threadId, existing);
      }
      const itemCountsByThreadId = new Map<ThreadId, Map<RunId, number>>();
      for (const row of input.itemCountRows) {
        const threadId = ThreadId.make(row.thread_id);
        const runId = RunId.make(row.run_id);
        const existing = itemCountsByThreadId.get(threadId) ?? new Map<RunId, number>();
        existing.set(runId, row.item_count);
        itemCountsByThreadId.set(threadId, existing);
      }
      return { runsByThreadId, itemCountsByThreadId };
    };

    const shellItemCountMap = (rows: ReadonlyArray<ShellItemCountRow>) =>
      new Map(
        rows.map(
          (row) =>
            [
              ThreadId.make(row.thread_id),
              { itemCount: row.item_count, runlessItemCount: row.runless_item_count },
            ] as const,
        ),
      );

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

      const pendingTurnItemsByThreadId = new Map<ThreadId, Array<OrchestrationV2TurnItem>>();
      for (const row of input.pendingTurnItemRows) {
        const turnItem = {
          ...(yield* decodeTurnItemPayload(row.payload_json)),
          ...(row.owning_provider_instance_id === null
            ? {}
            : {
                owningProviderInstanceId: ProviderInstanceId.make(row.owning_provider_instance_id),
              }),
        };
        const threadId = ThreadId.make(row.thread_id);
        const existing = pendingTurnItemsByThreadId.get(threadId) ?? [];
        existing.push(turnItem);
        pendingTurnItemsByThreadId.set(threadId, existing);
      }

      return { providerThreadsByThreadId, pendingTurnItemsByThreadId };
    });

    const selectScheduledFollowUpThreadIds = (threadId?: ThreadId) =>
      sql<{ readonly thread_id: string }>`
        SELECT DISTINCT thread_id FROM scheduled_tasks
        WHERE enabled = 1 AND next_run_at IS NOT NULL
          AND ${threadId === undefined ? sql`thread_id IS NOT NULL` : sql`thread_id = ${threadId}`}
      `.pipe(Effect.map((rows) => rows.map((row) => ThreadId.make(row.thread_id))));

    const getScheduledFollowUpThreadIds: ProjectionStoreV2Shape["getScheduledFollowUpThreadIds"] =
      () =>
        selectScheduledFollowUpThreadIds().pipe(
          Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
        );

    const getSettlementCandidates: ProjectionStoreV2Shape["getSettlementCandidates"] = (threadId) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const parentDone = sql`(
              parent.thread_id IS NULL OR parent.deleted_at IS NOT NULL
              OR json_extract(parent.payload_json, '$.archivedAt') IS NOT NULL
              OR json_extract(parent.payload_json, '$.settledOverride') IS 'settled'
            )`;
            const parentHoldsResult = sql`(
              task.status = 'completed'
              AND json_extract(task.payload_json, '$.result') IS NOT NULL
              AND COALESCE(task.completion_delivery_state, '') NOT IN ('pending', 'claimed')
            )`;
            const rows = yield* sql<SettlementThreadRow>`
            SELECT t.thread_id, t.payload_json,
              r.run_id AS latest_run_id,
              r.status AS latest_run_status,
              r.requested_at AS latest_run_requested_at,
              json_extract(r.payload_json, '$.startedAt') AS latest_run_started_at,
              r.completed_at AS latest_run_completed_at,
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
                  AND (
                    json_extract(message.payload_json, '$.createdBy') = 'user'
                    OR (
                      json_extract(message.payload_json, '$.createdBy') = 'agent'
                      AND json_extract(message.payload_json, '$.creationSource') = 'mcp'
                    )
                  )
                ORDER BY message.updated_at DESC, message.message_id DESC
                LIMIT 1
              ) AS latest_resuming_message_at,
              (
                SELECT message.updated_at
                FROM orchestration_v2_projection_messages message
                WHERE message.thread_id = t.thread_id AND message.role = 'user'
                  AND json_extract(message.payload_json, '$.createdBy') = 'user'
                  AND NOT ${isIdleCompactionMessage("message")}
                ORDER BY message.updated_at DESC, message.message_id DESC
                LIMIT 1
              ) AS latest_user_authored_message_at,
              ${hasPersonWrittenMessage("t")} AS has_person_written_message,
              (${openingUserMessage(
                SHELL_THREAD_ID,
                sql`json_type(message.payload_json, '$.scheduledTaskId') IS 'text'
                  OR message.message_id GLOB 'scheduled-task-message:*'`,
              )}) AS started_by_scheduled_task,
              (
                EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_runs queued
                  WHERE queued.thread_id = t.thread_id AND queued.status = 'queued'
                ) OR EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_plans plan
                  WHERE plan.thread_id = t.thread_id
                    AND plan.kind = 'proposed_plan' AND plan.status = 'active'
                )
              ) AS has_pending_scheduled_work,
              EXISTS (
                SELECT 1 FROM orchestration_v2_projection_runs executed
                WHERE executed.thread_id = t.thread_id
                  AND (
                    json_extract(executed.payload_json, '$.startedAt') IS NOT NULL
                    OR executed.status NOT IN ('queued', 'cancelled')
                  )
              ) AS has_executed_run,
              EXISTS (
                SELECT 1 FROM orchestration_v2_projection_turn_items item
                WHERE item.thread_id = t.thread_id
              ) AS has_turn_items,
              (
                SELECT MAX(wake.updated_at)
                FROM orchestration_v2_projection_subagents wake
                WHERE wake.thread_id = t.thread_id
                  AND wake.status IN ('completed', 'failed', 'cancelled', 'interrupted')
                  AND wake.completion_delivery_state IN ('pending', 'claimed')
              ) AS pending_task_result_at,
              json_extract(parent.payload_json, '$.worktreePath') AS parent_worktree_path,
              CASE WHEN ${parentHoldsResult} THEN task.completed_at END AS parent_result_at,
              ${parentDone} AS parent_done,
              CASE
                WHEN task.status = 'completed'
                  AND json_extract(t.payload_json, '$.lineage.relationshipToParent') = 'subagent'
                THEN task.subagent_id
              END AS parent_result_task_id,
              CASE
                WHEN task.status = 'completed'
                  AND json_extract(t.payload_json, '$.lineage.relationshipToParent') = 'subagent'
                THEN json_extract(task.payload_json, '$.result')
              END AS parent_result_text
            FROM orchestration_v2_projection_threads t
            LEFT JOIN orchestration_v2_projection_threads parent
              ON parent.thread_id = json_extract(t.payload_json, '$.lineage.parentThreadId')
            LEFT JOIN orchestration_v2_projection_runs r ON r.run_id = (
              SELECT latest.run_id FROM orchestration_v2_projection_runs latest
              WHERE latest.thread_id = t.thread_id
                AND NOT ${isSilentShellRun("latest")}
              ORDER BY latest.ordinal DESC, latest.run_id DESC
              LIMIT 1
            )
            -- The parent's latest task on this child. Started time, not updated: acknowledging an
            -- older task's delivery bumps its row.
            LEFT JOIN orchestration_v2_projection_subagents task ON task.subagent_id = (
              SELECT latest.subagent_id FROM orchestration_v2_projection_subagents latest
              WHERE latest.child_thread_id = t.thread_id
                AND latest.thread_id = json_extract(t.payload_json, '$.lineage.parentThreadId')
              ORDER BY coalesce(latest.started_at, latest.updated_at) DESC, latest.subagent_id DESC
              LIMIT 1
            )
            WHERE t.deleted_at IS NULL${threadId === undefined ? sql`` : sql` AND t.thread_id = ${threadId}`}
              AND json_extract(t.payload_json, '$.archivedAt') IS NULL
              AND json_extract(t.payload_json, '$.settledOverride') IS NULL
              AND json_extract(t.payload_json, '$.pinnedAt') IS NULL
              AND json_extract(t.payload_json, '$.autoSettleDisabledAt') IS NULL
              -- A subagent settles with its parent, or before that once the parent holds its result.
              AND (
                json_extract(t.payload_json, '$.lineage.relationshipToParent') IS NOT 'subagent'
                OR ${parentDone}
                OR ${parentHoldsResult}
              )
              AND NOT EXISTS (
                SELECT 1 FROM orchestration_v2_projection_runs active
                WHERE active.thread_id = t.thread_id
                  AND active.status IN ('preparing', 'starting', 'running', 'waiting')
              )
              -- A message the repository cap or an update drain holds starts by itself; settling cancels it.
              AND NOT EXISTS (
                SELECT 1 FROM orchestration_v2_projection_runs held
                WHERE held.thread_id = t.thread_id AND held.status = 'queued'
                  AND (
                    json_extract(held.payload_json, '$.queueHeldByRepoCap') IS 1
                    OR json_extract(held.payload_json, '$.queueHeldByUpdateDrain') IS 1
                  )
              )
              -- A provider-native subagent works on its parent's run, so only its task shows it working.
              AND NOT coalesce(
                task.origin = 'provider_native' AND task.status IN ('pending', 'running', 'waiting'),
                0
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
                  -- linkCardStillAsks: once the user writes after the card, it stops asking.
                  AND NOT EXISTS (
                    SELECT 1 FROM orchestration_v2_projection_messages message
                    WHERE message.thread_id = t.thread_id AND message.role = 'user'
                      AND json_extract(message.payload_json, '$.createdBy') = 'user'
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
            const followUpThreadIds = new Set<string>(
              yield* selectScheduledFollowUpThreadIds(threadId),
            );
            // The WHERE terms match orchestration_v2_projection_threads_active_launched_from_idx.
            const activeLauncherIds = new Set(
              (yield* sql<{ readonly launcher_id: string }>`
                SELECT DISTINCT CASE WHEN json_valid(child.payload_json) THEN json_extract(child.payload_json, '$.launchedFrom.threadId') END AS launcher_id
                FROM orchestration_v2_projection_threads child
                WHERE child.deleted_at IS NULL
                  AND CASE WHEN json_valid(child.payload_json) THEN json_extract(child.payload_json, '$.launchedFrom.threadId') END IS NOT NULL
                  ${threadId === undefined ? sql`` : sql`AND CASE WHEN json_valid(child.payload_json) THEN json_extract(child.payload_json, '$.launchedFrom.threadId') END = ${threadId}`}
                  AND json_extract(child.payload_json, '$.archivedAt') IS NULL
                  AND json_extract(child.payload_json, '$.settledOverride') IS NOT 'settled'
              `).map((row) => row.launcher_id),
            );
            const { providerThreadsByThreadId, pendingTurnItemsByThreadId } =
              yield* pendingBackgroundDataByThreadId({
                providerThreadRows: yield* selectShellProviderThreadRows(threadIds),
                pendingTurnItemRows: yield* selectShellPendingTurnItemRows(threadIds),
              });
            return yield* Effect.forEach(rows, (row) =>
              Effect.gen(function* () {
                const thread = yield* decodeThreadPayload(row.payload_json);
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
                  latestUserMessageAt:
                    row.latest_user_message_at === null
                      ? null
                      : DateTime.makeUnsafe(row.latest_user_message_at),
                  latestResumingMessageAt:
                    row.latest_resuming_message_at === null
                      ? null
                      : DateTime.makeUnsafe(row.latest_resuming_message_at),
                  latestUserAuthoredMessageAt:
                    row.latest_user_authored_message_at === null
                      ? null
                      : DateTime.makeUnsafe(row.latest_user_authored_message_at),
                  hasPersonWrittenMessage: row.has_person_written_message === 1,
                  startedByScheduledTask: row.started_by_scheduled_task === 1,
                  hasPendingScheduledWork: row.has_pending_scheduled_work === 1,
                  hasExecutedRun: row.has_executed_run === 1,
                  hasTurnItems: row.has_turn_items === 1,
                  pendingTaskResultAt:
                    row.pending_task_result_at === null
                      ? null
                      : DateTime.makeUnsafe(row.pending_task_result_at),
                  parentWorktreePath: row.parent_worktree_path,
                  parentDone: row.parent_done === 1,
                  parentResultAt:
                    row.parent_result_at === null
                      ? null
                      : DateTime.makeUnsafe(row.parent_result_at),
                  parentResultKey:
                    row.parent_result_task_id === null || row.parent_result_text === null
                      ? null
                      : `${row.parent_result_task_id}:${row.parent_result_at ?? ""}:${row.parent_result_text.length}:${Hash.string(row.parent_result_text)}`,
                  hasScheduledFollowUp: followUpThreadIds.has(row.thread_id),
                  hasActiveLaunchedChat: activeLauncherIds.has(row.thread_id),
                  activityRunStatus: null,
                  activityRunStartedAt: null,
                  pendingRuntimeRequest: null,
                  pendingGuestMessageCount: pendingGuestMessageCount(thread.guestShare),
                  pendingBackgroundTasks: pendingBackgroundTasksForThread({
                    thread,
                    latestRunId,
                    latestRunStatus: status,
                    hasActiveRun: false,
                    providerThreadsByThreadId,
                    pendingTurnItemsByThreadId,
                  }),
                } satisfies ProjectionSettlementCandidate;
              }),
            );
          }),
        )
        .pipe(Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })));

    const hasOtherRunDemand: ProjectionStoreV2Shape["hasOtherRunDemand"] = (threadId, demandId) =>
      sql<{ readonly has_other: number }>`
        SELECT (
          EXISTS (
            SELECT 1 FROM orchestration_v2_projection_runs
            WHERE thread_id = ${threadId}
              AND status != 'queued'
              AND (CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.demandId') END) IS NULL
            LIMIT 1
          )
          OR EXISTS (
            SELECT 1 FROM orchestration_v2_projection_runs
            WHERE thread_id = ${threadId}
              AND status != 'queued'
              AND (CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.demandId') END) < ${demandId}
            LIMIT 1
          )
          OR EXISTS (
            SELECT 1 FROM orchestration_v2_projection_runs
            WHERE thread_id = ${threadId}
              AND status != 'queued'
              AND (CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.demandId') END) > ${demandId}
            LIMIT 1
          )
        ) AS has_other
      `.pipe(
        Effect.map((rows) => rows[0]?.has_other === 1),
        Effect.mapError(controlReadError(threadId)),
      );

    const getOpenRemoteDelegatedTasks: ProjectionStoreV2Shape["getOpenRemoteDelegatedTasks"] = sql<{
      readonly thread_id: string;
      readonly subagent_id: string;
    }>`
      SELECT thread_id, subagent_id FROM orchestration_v2_projection_subagents
      WHERE origin = 'app_owned'
        AND child_thread_id IS NULL
        AND json_type(payload_json, '$.remoteChild') = 'object'
        AND (
          json_type(payload_json, '$.result') = 'null'
          OR (
            json_extract(payload_json, '$.status') IN ('cancelled', 'interrupted')
            AND json_type(payload_json, '$.remoteChild.stoppedThere') IS NOT 'true'
          )
          OR json_type(payload_json, '$.remoteChild.stoppedThere') = 'false'
        )
    `.pipe(
      Effect.map((rows) =>
        rows.map((row) => ({
          parentThreadId: ThreadId.make(row.thread_id),
          taskId: NodeId.make(row.subagent_id),
        })),
      ),
      Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
    );

    // A change is in flight from its first review or open pull request until it lands, and ready
    // once it is approved or up for merge: its pull request merged, or a landing turn in its
    // landing unit pushed it. Longest ready first. Given a thread, only that one's.
    const landingStates = Effect.fnUntraced(function* (only: ThreadId | null) {
      const candidates = yield* sql<LandingCandidateRow>`
        WITH RECURSIVE checked AS MATERIALIZED (
          -- Across every chat, a chat whose payload or one of whose subagents cannot be read is
          -- reported and passed over, so a missing veto cannot approve it; asked about one chat,
          -- its read fails. Only the pull request links are kept: copying whole payloads costs more.
          SELECT thread_id, readable,
            CASE WHEN readable AND json_type(payload_json, '$.pullRequests') = 'array'
              THEN json_extract(payload_json, '$.pullRequests')
            END AS pull_requests
          FROM (
            SELECT thread_id, payload_json,
              ${
                only === null
                  ? sql`json_valid(payload_json) AND NOT EXISTS (
                      SELECT 1 FROM orchestration_v2_projection_subagents AS subagent
                      WHERE subagent.thread_id = thread.thread_id AND NOT json_valid(subagent.payload_json)
                    )`
                  : sql`1`
              } AS readable
            FROM orchestration_v2_projection_threads AS thread
            WHERE deleted_at IS NULL AND archived_at IS NULL
              ${only === null ? sql`` : sql`AND thread_id = ${only}`}
          )
          WHERE CASE WHEN readable
            THEN json_extract(payload_json, '$.settledOverride') IS NOT 'settled'
              AND json_extract(payload_json, '$.settledAt') IS NULL
            ELSE 1
          END
        ),
        live AS MATERIALIZED (SELECT thread_id, pull_requests FROM checked WHERE readable),
        -- The live chats' subagents, each payload read once. CROSS JOIN keeps the chats the outer
        -- loop, so only a readable chat's subagent is ever parsed; later steps compare columns.
        subagents AS MATERIALIZED (
          SELECT subagent.subagent_id, subagent.thread_id, subagent.status, subagent.completed_at,
            subagent.updated_at, subagent.started_at,
            (
              json_type(subagent.payload_json, '$.review') = 'object'
              OR json_extract(subagent.payload_json, '$.workflowRole') = 'review'
            ) AS is_review,
            json_extract(subagent.payload_json, '$.review.outcome.verdict') AS verdict,
            json_extract(subagent.payload_json, '$.review.part') AS part,
            json_extract(subagent.payload_json, '$.review.round') AS round,
            json_extract(subagent.payload_json, '$.replacedByTaskId') AS replaced_by
          FROM live
          CROSS JOIN orchestration_v2_projection_subagents AS subagent ON subagent.thread_id = live.thread_id
        ),
        -- What each failed reviewer was replaced by, through retries that were cancelled in turn.
        -- UNION drops a row already reached, so a cycle of replacements ends the walk.
        review_replacements(origin_id, thread_id, target_id) AS (
          SELECT subagent_id, thread_id, replaced_by FROM subagents
          WHERE status IN ('failed', 'interrupted') AND replaced_by IS NOT NULL
          UNION
          SELECT chain.origin_id, chain.thread_id, next.replaced_by
          FROM review_replacements AS chain
          JOIN subagents AS next ON next.subagent_id = chain.target_id AND next.thread_id = chain.thread_id
          WHERE next.status = 'cancelled' AND next.replaced_by IS NOT NULL
        ),
        -- Every entry of a candidate's links, as JSON, for landingStates to decode: one that is no
        -- link at all may hide the chat's veto.
        own_links AS MATERIALIZED (
          SELECT live.thread_id,
            CASE WHEN link.type IN ('object', 'array') THEN link.value ELSE json_quote(link.value) END AS link
          FROM live, json_each(live.pull_requests) AS link
        ),
        -- Matched by number alone: one pull request's links spell its host and repository in
        -- several ways, and landingStates groups the copies by their canonical identity.
        linked_numbers AS MATERIALIZED (
          SELECT DISTINCT json_extract(link, '$.number') AS number
          FROM own_links
          WHERE json_type(link) = 'object'
        ),
        -- Other chats' copies of a pull request a candidate links, deleted chats' too. The WHERE
        -- condition is the partial index of chats with pull request links (CodeShip migration 81);
        -- JSON text holds a quoted state verbatim, so a deleted chat without a merge stays unparsed.
        foreign_copies AS MATERIALIZED (
          SELECT thread.thread_id, link.value AS link,
            thread.deleted_at IS NULL AS on_live_chat,
            (
              thread.deleted_at IS NULL AND thread.archived_at IS NULL
              AND json_extract(thread.payload_json, '$.settledOverride') IS NOT 'settled'
              AND json_extract(thread.payload_json, '$.settledAt') IS NULL
            ) AS chat_syncs
          FROM orchestration_v2_projection_threads AS thread
          CROSS JOIN json_each(
            CASE
              WHEN (thread.deleted_at IS NULL OR instr(thread.payload_json, '"merged"') > 0)
                AND json_valid(thread.payload_json)
              THEN thread.payload_json
              ELSE '{}'
            END,
            '$.pullRequests'
          ) AS link
          JOIN linked_numbers AS linked
            ON linked.number = (CASE WHEN link.type = 'object' THEN json_extract(link.value, '$.number') END)
          WHERE CASE WHEN json_valid(thread.payload_json) THEN json_type(thread.payload_json, '$.pullRequests[0]') END IS NOT NULL
            AND thread.thread_id NOT IN (SELECT thread_id FROM live)
        ),
        -- A review still in progress, failed or interrupted is dated by its last update and holds its
        -- round back until a retry of its round starts after it; a cancelled one was replaced and
        -- judges nothing.
        reviews AS (
          SELECT review.thread_id, 'review' AS kind,
            CASE WHEN review.status = 'completed' THEN review.completed_at ELSE review.updated_at END AS stamp,
            review.verdict, review.part, review.round
          FROM subagents AS review
          WHERE review.is_review
            AND (
              (review.status = 'completed' AND review.completed_at IS NOT NULL)
              OR review.status IN ('idle', 'pending', 'running', 'waiting', 'failed', 'interrupted')
            )
            -- The retry is the one the failure records as its replacement, or that replacement's own
            -- when it was cancelled; without that record, a
            -- later review of the round no other failure claims, when no other failure is unrecorded.
            AND NOT (
              review.status IN ('failed', 'interrupted')
              AND EXISTS (
                SELECT 1 FROM subagents AS retry
                WHERE retry.thread_id = review.thread_id
                  AND retry.subagent_id <> review.subagent_id
                  AND retry.status <> 'cancelled'
                  AND retry.is_review
                  AND (
                    retry.subagent_id IN (
                      SELECT target_id FROM review_replacements WHERE origin_id = review.subagent_id
                    )
                    OR (
                      review.replaced_by IS NULL
                      AND retry.part IS review.part
                      AND retry.round IS review.round
                      AND julianday(COALESCE(retry.started_at, retry.updated_at)) >= julianday(review.updated_at)
                      AND NOT EXISTS (
                        SELECT 1 FROM subagents AS claimant
                        WHERE claimant.thread_id = review.thread_id
                          AND claimant.replaced_by = retry.subagent_id
                      )
                      AND NOT EXISTS (
                        SELECT 1 FROM subagents AS twin
                        WHERE twin.thread_id = review.thread_id
                          AND twin.subagent_id <> review.subagent_id
                          AND twin.status IN ('failed', 'interrupted')
                          AND twin.replaced_by IS NULL
                          AND twin.is_review
                          AND twin.part IS review.part
                          AND twin.round IS review.round
                      )
                    )
                  )
              )
            )
        )
        SELECT thread_id, 'link' AS kind, NULL AS since, NULL AS stamp, NULL AS verdict, NULL AS part,
          NULL AS round, link, 1 AS on_live_chat, 1 AS chat_syncs, 1 AS own
        FROM own_links
        UNION ALL
        SELECT thread_id, 'link', NULL, NULL, NULL, NULL, NULL, link, on_live_chat, chat_syncs, 0
        FROM foreign_copies
        UNION ALL
        SELECT thread_id, kind, julianday(stamp), stamp, verdict, part, round, NULL, NULL, NULL, NULL
        FROM reviews
        UNION ALL
        SELECT thread_id, 'unreadable', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL
        FROM checked WHERE NOT readable
      `;
      for (const row of candidates) {
        if (row.kind !== "unreadable") continue;
        yield* Effect.logWarning("orchestration-v2.projection.landing-candidate-unreadable", {
          threadId: row.thread_id,
        });
      }
      // Across every chat, one unreadable chat must not cost the others their place in line; asked
      // about one chat, its read failing is the answer.
      const readOrPassOver = <A, E>(threadId: string, read: Effect.Effect<A, E>) =>
        only !== null
          ? read
          : read.pipe(
              Effect.tapError((cause) =>
                Effect.logWarning("orchestration-v2.projection.landing-candidate-unreadable", {
                  threadId,
                  cause,
                }),
              ),
              Effect.orElseSucceed(() => null),
            );
      const unreadable = new Set<string>();
      const readySince = new Map<string, number>();
      const inFlight = new Set<string>();
      const ready = (threadId: string, since: number) =>
        readySince.set(threadId, Math.min(readySince.get(threadId) ?? Infinity, since));
      // A pull request is one change however many chats link it: a merge on any copy, deleted chats'
      // too, landed it, and a later failing sync of a copy still synced holds it. A copy no longer
      // synced keeps its last failure, which dates a block but cannot hold one; a copy that is no
      // valid link proves nothing, and a candidate with one is passed over.
      const copiesByPullRequest = new Map<string, Array<LandingCopy>>();
      const ownLinks: Array<{ threadId: string; key: string; judges?: boolean }> = [];
      const ownMerges: Array<{ threadId: string; key: string }> = [];
      for (const row of candidates) {
        if (row.kind !== "link" || row.link === null) continue;
        const own = row.own === 1;
        const read = decodeLandingCopy(row.link);
        const copy = yield* own
          ? readOrPassOver(row.thread_id, read)
          : read.pipe(
              Effect.tapError((cause) =>
                Effect.logWarning("orchestration-v2.projection.landing-evidence-unreadable", {
                  threadId: row.thread_id,
                  cause,
                }),
              ),
              Effect.orElseSucceed(() => null),
            );
        if (copy === null) {
          if (own) unreadable.add(row.thread_id);
          continue;
        }
        if ("unsynced" in copy) {
          if (own && copy.unsynced.source !== "stack-dismissed") {
            ownLinks.push({ threadId: row.thread_id, key: threadPullRequestKeyOf(copy.unsynced) });
          }
          continue;
        }
        const key = threadPullRequestKeyOf(copy.link);
        const group = copiesByPullRequest.get(key) ?? [];
        copiesByPullRequest.set(key, group);
        const placed = {
          ...copy,
          threadId: row.thread_id,
          onLiveChat: row.on_live_chat === 1,
          syncs: row.chat_syncs === 1 && copy.link.source !== "stack-dismissed",
          own,
        };
        group.push(placed);
        // A dismissed link is no longer the chat's change: only a merge its own copy saw speaks for
        // it, dated by the earliest record of that merge.
        if (own && copy.link.source === "stack-dismissed") {
          if (copy.merged !== null) ownMerges.push({ threadId: row.thread_id, key });
        } else if (own) {
          ownLinks.push({ threadId: row.thread_id, key, judges: copy.snapshot.state === "open" });
        }
      }
      const reviewRows = [];
      for (const row of candidates) {
        if (row.kind !== "review") continue;
        if (row.since === null) {
          yield* readOrPassOver(
            row.thread_id,
            Effect.fail(new LandingDateError({ date: row.stamp ?? "" })),
          );
          unreadable.add(row.thread_id);
          continue;
        }
        reviewRows.push({ ...row, since: row.since });
      }
      // A chat with an open pull request is ready when that pull request is, whatever was reviewed;
      // a merge of a pull request it links, recorded on any chat, landed every review before it.
      const judgedByPullRequest = new Set<string>();
      const landedAt = new Map<string, number>();
      const landed = (threadId: string, at: number) =>
        landedAt.set(threadId, Math.max(landedAt.get(threadId) ?? -Infinity, at));
      const mergedAt = new Map<string, number>();
      for (const [key, group] of copiesByPullRequest) {
        for (const copy of group) {
          if (copy.merged !== null) {
            mergedAt.set(key, Math.min(mergedAt.get(key) ?? Infinity, copy.merged));
          }
        }
      }
      for (const merge of ownMerges) landed(merge.threadId, mergedAt.get(merge.key) ?? -Infinity);
      for (const link of ownLinks) {
        const merge = mergedAt.get(link.key);
        if (merge !== undefined) landed(link.threadId, merge);
        else if (link.judges) judgedByPullRequest.add(link.threadId);
      }
      const reviews = reviewRows
        .filter((row) => !unreadable.has(row.thread_id) && !judgedByPullRequest.has(row.thread_id))
        .toSorted((a, b) => a.since - b.since);
      // Each reviewed chat's first review: a landing before it landed none of its reviews.
      const firstReviewAt: Record<string, number> = {};
      for (const row of reviews) firstReviewAt[row.thread_id] ??= row.since;
      // A chat with its own checkout lands through the chats above it in its project, as
      // RepoCapWakeQueue.landingChainOf climbs; landsReviewedChange decides which runs landed it.
      const landings =
        reviews.length === 0
          ? []
          : yield* sql<LandingRow>`
              WITH RECURSIVE unit(thread_id, member_id, depth, cutoff) AS (
                SELECT key, key, 0, value FROM json_each(${encodeFirstReviewAt(firstReviewAt)})
                UNION ALL
                SELECT unit.thread_id, parent.thread_id, unit.depth + 1, unit.cutoff
                FROM unit
                JOIN orchestration_v2_projection_threads AS child ON child.thread_id = unit.member_id
                JOIN orchestration_v2_projection_threads AS parent
                  ON parent.thread_id = json_extract(child.payload_json, '$.lineage.parentThreadId')
                WHERE unit.depth < ${LANDING_UNIT_MAX_DEPTH}
                  AND json_extract(child.payload_json, '$.lineage.relationshipToParent') = 'subagent'
                  AND json_extract(child.payload_json, '$.worktreePath') IS NOT NULL
                  -- An unreadable parent ends only its own chain.
                  AND (CASE WHEN json_valid(parent.payload_json) THEN json_extract(parent.payload_json, '$.projectId') END)
                    = json_extract(child.payload_json, '$.projectId')
              ),
              -- The chat's task record outlives the runner's, which goes after a week or sooner
              -- under its log budget. A task completes only on a clean exit; dated by its start, it
              -- lands only reviews finished before the script could have pushed. A record that is
              -- no command task proves no landing.
              command_task AS (
                SELECT task.thread_id,
                  CASE WHEN json_valid(task.payload_json)
                    AND json_type(task.payload_json, '$.command.command') = 'text'
                    AND json_type(task.payload_json, '$.command.cwd') = 'text'
                  THEN json_extract(task.payload_json, '$.command.command') END AS command,
                  json_extract(CASE WHEN json_valid(task.payload_json) THEN task.payload_json END,
                    '$.command.cwd') AS cwd,
                  julianday(task.started_at) AS at
                FROM orchestration_v2_projection_subagents AS task
                WHERE task.thread_id IN (SELECT member_id FROM unit)
                  AND task.origin = 'app_owned' AND task.status = 'completed'
              ),
              landing AS (
                SELECT thread_id, 'command' AS kind, command, at, cwd
                FROM command_task
                WHERE command LIKE '%landing-turn%' AND cwd IS NOT NULL
                  AND at > (SELECT MIN(cutoff) FROM unit WHERE member_id = command_task.thread_id)
              ),
              placed AS (
                SELECT unit.thread_id, landing.command, landing.at, landing.cwd,
                  -- A checkout that is no path proves no landing in it.
                  CASE
                    WHEN NOT json_valid(reviewed.payload_json) THEN NULL
                    WHEN json_type(reviewed.payload_json, '$.worktreePath') = 'text'
                      THEN json_extract(reviewed.payload_json, '$.worktreePath')
                    WHEN COALESCE(json_type(reviewed.payload_json, '$.worktreePath'), 'null') = 'null'
                      THEN project.workspace_root
                  END AS reviewed_checkout
                FROM unit
                JOIN landing ON landing.thread_id = unit.member_id
                JOIN orchestration_v2_projection_threads AS reviewed ON reviewed.thread_id = unit.thread_id
                LEFT JOIN projection_projects AS project
                  ON project.project_id = json_extract(reviewed.payload_json, '$.projectId')
              )
              SELECT thread_id, command, at, cwd, reviewed_checkout FROM placed
            `;
      for (const landing of landings) {
        if (landing.at !== null && landsReviewedChange(landing))
          landed(landing.thread_id, landing.at);
      }
      for (const group of copiesByPullRequest.values()) {
        if (group.some((copy) => copy.snapshot.state === "merged")) continue;
        let blockedSynced: number | null = null;
        let blockedNow: number | null = null;
        for (const copy of group) {
          const block = copy.upForMerge ? copy.blocked : copy.synced;
          if (copy.onLiveChat && block !== null) {
            blockedSynced = Math.max(blockedSynced ?? block, block);
          }
          if (copy.syncs && !copy.upForMerge) {
            blockedNow = Math.max(blockedNow ?? copy.synced, copy.synced);
          }
        }
        // A copy that missed a block another live copy saw keeps a stale readySince: the current
        // ready period starts after the last block, at a copy's own start when that is later, else
        // at the first sync that found it up for merge again, and never before the block.
        let recovered = Infinity;
        if (blockedSynced !== null) {
          for (const copy of group) {
            if (!copy.onLiveChat || !copy.upForMerge || copy.synced <= blockedSynced) continue;
            recovered = Math.min(recovered, copy.since > blockedSynced ? copy.since : copy.synced);
          }
        }
        for (const copy of group) {
          if (
            !copy.own ||
            unreadable.has(copy.threadId) ||
            copy.link.source === "stack-dismissed" ||
            copy.snapshot.state !== "open" ||
            copy.snapshot.isDraft
          ) {
            continue;
          }
          inFlight.add(copy.threadId);
          if (!copy.upForMerge || (blockedNow !== null && blockedNow > copy.synced)) continue;
          ready(
            copy.threadId,
            blockedSynced === null || blockedSynced < copy.since
              ? copy.since
              : recovered === Infinity
                ? blockedSynced
                : recovered,
          );
        }
      }
      // A round approves only when each of its reviewers did, and a later round or part overrules
      // it. Ready from the first approving, unoverruled round finished since the last landing; a
      // round the landing split keeps its veto. A review without a round sorts first.
      const roundsByThread = new Map<
        string,
        Map<string, { part: number; round: number; approved: boolean; at: number }>
      >();
      for (const row of reviews) {
        const rounds = roundsByThread.get(row.thread_id) ?? new Map();
        roundsByThread.set(row.thread_id, rounds);
        const recorded = row.part !== null && row.round !== null;
        const key = recorded ? `${row.part}:${row.round}` : `unrecorded:${rounds.size}`;
        const round = rounds.get(key) ?? {
          part: recorded ? row.part! : 0,
          round: recorded ? row.round! : 0,
          approved: true,
          at: row.since,
        };
        round.approved &&= row.verdict === "approved";
        round.at = Math.max(round.at, row.since);
        rounds.set(key, round);
      }
      for (const [threadId, rounds] of roundsByThread) {
        const landing = landedAt.get(threadId) ?? -Infinity;
        const ordered = [...rounds.values()]
          .filter((round) => round.at > landing)
          .toSorted((a, b) => a.part - b.part || a.round - b.round || a.at - b.at);
        if (ordered.length === 0) continue;
        inFlight.add(threadId);
        let since: number | null = null;
        for (const round of ordered) since = round.approved ? (since ?? round.at) : null;
        if (since !== null) ready(threadId, since);
      }
      if (inFlight.size === 0) return { ready: [], inFlight: new Set<ThreadId>() };
      const inFlightIds = encodeIdList([...inFlight]);
      const rows = yield* sql<{ readonly thread_id: string; readonly payload_json: string }>`
        SELECT thread_id, payload_json FROM orchestration_v2_projection_threads
        WHERE thread_id IN (SELECT value FROM json_each(${inFlightIds}))
      `;
      // The SQL reads reviewer records field by field, so one that parses but is not a reviewer
      // record (`{}`) would drop its veto: every subagent of a candidate must decode.
      const subagentRows = yield* sql<{
        readonly thread_id: string;
        readonly payload_json: string;
      }>`
        SELECT thread_id, payload_json FROM orchestration_v2_projection_subagents
        WHERE thread_id IN (SELECT value FROM json_each(${inFlightIds}))
      `;
      for (const row of subagentRows) {
        if (unreadable.has(row.thread_id)) continue;
        const subagent = yield* readOrPassOver(
          row.thread_id,
          decodeSubagentPayload(row.payload_json),
        );
        if (subagent === null) unreadable.add(row.thread_id);
      }
      const decoded = yield* Effect.forEach(rows, (row) =>
        unreadable.has(row.thread_id)
          ? Effect.succeed(null)
          : readOrPassOver(row.thread_id, decodeThreadPayload(row.payload_json)),
      );
      const threads = decoded.filter((thread) => thread !== null);
      // A review, plan or research chat lands nothing, whatever it reviewed or linked.
      const implementations = threads.filter((thread) => !isNonImplementationThread(thread));
      const sinceOf = (thread: { readonly id: ThreadId }) => readySince.get(thread.id) ?? 0;
      return {
        ready: implementations
          .filter((thread) => readySince.has(thread.id))
          .toSorted((a, b) => sinceOf(a) - sinceOf(b) || a.id.localeCompare(b.id))
          .map((thread) => thread.id),
        inFlight: new Set(implementations.map((thread) => thread.id)),
      };
    });
    const getThreadsAwaitingLanding = landingStates(null).pipe(
      Effect.map((states) => states.ready),
      Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
    );
    const hasChangeInFlight: ProjectionStoreV2Shape["hasChangeInFlight"] = (threadId) =>
      landingStates(threadId).pipe(
        Effect.map((states) => states.inFlight.has(threadId)),
        Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
      );
    const hasDrainSender: ProjectionStoreV2Shape["hasDrainSender"] = (threadIds) =>
      threadIds.length === 0
        ? Effect.succeed(false)
        : sql`
            SELECT 1 FROM orchestration_v2_projection_threads AS t
            WHERE t.thread_id IN ${sql.in(threadIds)}
              AND (
                json_type(t.payload_json, '$.reviewAssignment') = 'object'
                OR EXISTS (
                  SELECT 1 FROM json_each(t.payload_json, '$.tags') AS tag
                  WHERE lower(trim(tag.value)) = 'review'
                )
                OR (
                  -- What the chat works on: its latest prompt from a person or a schedule that
                  -- reached a turn. One still queued, or removed from the queue, changes nothing.
                  SELECT exemption.exemption FROM scheduled_task_cap_exemption AS exemption
                  WHERE exemption.task_id = (
                    SELECT json_extract(message.payload_json, '$.scheduledTaskId')
                    FROM orchestration_v2_projection_messages AS message
                    WHERE message.thread_id = t.thread_id AND message.role = 'user'
                      AND (
                        json_extract(message.payload_json, '$.createdBy') = 'user'
                        OR json_extract(message.payload_json, '$.scheduledTaskId') IS NOT NULL
                      )
                      AND NOT EXISTS (
                        SELECT 1 FROM orchestration_v2_projection_runs AS unstarted
                        WHERE unstarted.run_id = json_extract(message.payload_json, '$.runId')
                          AND json_extract(unstarted.payload_json, '$.startedAt') IS NULL
                      )
                    ORDER BY message.created_at DESC, message.message_id DESC
                    LIMIT 1
                  )
                ) = 'drain'
              )
            LIMIT 1
          `.pipe(
            Effect.map((rows) => rows.length > 0),
            Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
          );
    const readOpenCommandTasks = (threadId: ThreadId | undefined) =>
      sql<{
        readonly thread_id: string;
        readonly subagent_id: string;
        readonly label: string | null;
        readonly command: string;
        readonly cwd: string;
        readonly process_finished: 0 | 1;
        readonly thread_title: string | null;
        readonly archived_at: string | null;
        readonly deleted_at: string | null;
      }>`
      SELECT task.thread_id, task.subagent_id,
        json_extract(task.payload_json, '$.title') AS label,
        json_extract(task.payload_json, '$.command.command') AS command,
        json_extract(task.payload_json, '$.command.cwd') AS cwd,
        thread.title AS thread_title, thread.archived_at, thread.deleted_at,
        (process.status IS NOT NULL AND process.status NOT IN ('queued', 'running'))
          AS process_finished
      FROM orchestration_v2_projection_subagents AS task
      LEFT JOIN orchestration_v2_projection_threads AS thread
        ON thread.thread_id = task.thread_id
      LEFT JOIN command_runs AS process ON process.task_id = task.subagent_id
      WHERE task.origin = 'app_owned'
        AND task.child_thread_id IS NULL
        AND json_type(task.payload_json, '$.command') = 'object'
        AND json_type(task.payload_json, '$.result') = 'null'
        ${threadId === undefined ? sql`` : sql`AND task.thread_id = ${threadId}`}
      ORDER BY task.thread_id, task.subagent_id
    `.pipe(
        Effect.map((rows) =>
          rows.map((row): ProjectionOpenCommandTask => ({
            parentThreadId: ThreadId.make(row.thread_id),
            taskId: NodeId.make(row.subagent_id),
            threadTitle: row.thread_title ?? "",
            // Without a thread row there is no title, and nothing to keep running for.
            threadClosed:
              row.thread_title === null || row.deleted_at !== null
                ? "deleted"
                : row.archived_at !== null
                  ? "archived"
                  : null,
            label: row.label,
            command: row.command,
            cwd: row.cwd,
            processFinished: row.process_finished === 1,
          })),
        ),
        Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
      );

    const getTurnCommandCheckouts: ProjectionStoreV2Shape["getTurnCommandCheckouts"] = (threadId) =>
      sql<{ readonly thread_id: string; readonly cwd: string }>`
        -- CROSS JOIN keeps this order: active runs first, so only their own tasks are read.
        SELECT DISTINCT task.thread_id, json_extract(task.payload_json, '$.command.cwd') AS cwd
        FROM orchestration_v2_projection_runs AS run
        CROSS JOIN orchestration_v2_projection_threads AS thread
          ON thread.thread_id = run.thread_id AND thread.deleted_at IS NULL
        CROSS JOIN orchestration_v2_projection_subagents AS task
          ON task.thread_id = run.thread_id AND task.run_id = run.run_id
        -- Repeats the recovery index's WHERE so SQLite can use that partial index; queued runs stay out.
        WHERE run.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
          AND run.status <> 'queued'
          AND task.origin = 'app_owned'
          AND task.child_thread_id IS NULL
          AND json_type(task.payload_json, '$.command') = 'object'
          ${threadId === undefined ? sql`` : sql`AND run.thread_id = ${threadId}`}
      `.pipe(
        Effect.map((rows) =>
          rows.map((row) => ({ threadId: ThreadId.make(row.thread_id), cwd: row.cwd })),
        ),
        Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
      );

    // Every command a long chat ran can hold megabytes of output; git prints the branches it
    // committed to or pushed near an output's start or end, after any hook output.
    const getThreadGitWrites: ProjectionStoreV2Shape["getThreadGitWrites"] = (threadId) =>
      Effect.all({
        commands: sql<{ readonly input: string; readonly output: string }>`
          SELECT input, CASE WHEN length(output) <= ${GIT_WRITE_OUTPUT_EDGE_CHARS * 2} THEN output
            ELSE substr(output, 1, ${GIT_WRITE_OUTPUT_EDGE_CHARS}) || char(10)
              || substr(output, ${-GIT_WRITE_OUTPUT_EDGE_CHARS}) END AS output
          FROM (
            SELECT json_extract(payload_json, '$.input') AS input,
              COALESCE(json_extract(payload_json, '$.output'), '') AS output
            FROM orchestration_v2_projection_turn_items
            WHERE thread_id = ${threadId}
              AND type = 'command_execution'
              AND json_valid(payload_json)
              AND json_extract(payload_json, '$.input') LIKE '%git%'
              AND (
                json_extract(payload_json, '$.input') LIKE '%commit%'
                OR json_extract(payload_json, '$.input') LIKE '%push%'
                OR json_extract(payload_json, '$.input') LIKE '%cherry-pick%'
                OR json_extract(payload_json, '$.input') LIKE '%revert%'
              )
            ORDER BY ordinal DESC, turn_item_id DESC
            LIMIT ${GIT_WRITE_COMMANDS_LIMIT}
          )
        `,
        commandTaskFolders: sql<{ readonly cwd: string }>`
          SELECT DISTINCT json_extract(payload_json, '$.command.cwd') AS cwd
          FROM orchestration_v2_projection_subagents
          WHERE thread_id = ${threadId}
            AND origin = 'app_owned'
            AND json_valid(payload_json)
            AND json_type(payload_json, '$.command.cwd') = 'text'
        `,
      }).pipe(
        Effect.map(({ commands, commandTaskFolders }) => ({
          commands,
          commandTaskFolders: commandTaskFolders.map((row) => row.cwd),
        })),
        Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
      );

    const getThreadsWithPullRequests: ProjectionStoreV2Shape["getThreadsWithPullRequests"] =
      Effect.fn("ProjectionStore.getThreadsWithPullRequests")(
        function* (threadId, options) {
          const rows = yield* sql<PayloadRow>`
          SELECT payload_json
          FROM orchestration_v2_projection_threads
          WHERE deleted_at IS NULL${threadId === undefined ? sql`` : sql` AND thread_id = ${threadId}`}
            ${options?.includeArchived === true ? sql`` : sql`AND json_extract(payload_json, '$.archivedAt') IS NULL`}
            AND json_array_length(payload_json, '$.pullRequests') > 0
          ORDER BY updated_at ASC, thread_id ASC
        `;
          return yield* Effect.forEach(rows, (row) =>
            decodeThreadPayload(row.payload_json).pipe(
              Effect.map((thread): ProjectionThreadPullRequests => ({
                id: thread.id,
                projectId: thread.projectId,
                lineage: thread.lineage,
                settledOverride: thread.settledOverride,
                settledAt: thread.settledAt,
                pullRequests: thread.pullRequests ?? [],
              })),
            ),
          );
        },
        Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
      );

    // A malformed payload reads as NULL instead of failing the read.
    const threadPayloadField = (alias: string, path: string) =>
      sql.literal(
        `CASE WHEN json_valid(${alias}.payload_json) THEN json_extract(${alias}.payload_json, '${path}') END`,
      );
    // The first four terms match orchestration_v2_projection_threads_live_worktree_idx exactly.
    const hasOtherLiveWorktreeOwner: ProjectionStoreV2Shape["hasOtherLiveWorktreeOwner"] = ({
      threadId,
      worktreePath,
      requiresPersonWritten,
    }) =>
      sql<{ readonly shared: number }>`
        SELECT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_threads t
          WHERE t.deleted_at IS NULL
            AND ${threadPayloadField("t", "$.worktreePath")} IS NOT NULL
            AND ${threadPayloadField("t", "$.archivedAt")} IS NULL
            AND ${threadPayloadField("t", "$.settledOverride")} IS NOT 'settled'
            AND ${threadPayloadField("t", "$.worktreePath")} = ${worktreePath}
            AND t.thread_id <> ${threadId}
            AND NOT (
              (
                ${threadPayloadField("t", "$.lineage.relationshipToParent")} IS 'subagent'
                OR ${threadPayloadField("t", "$.lineage.sideChat")} IS 1
              )
              AND EXISTS (
                SELECT 1 FROM orchestration_v2_projection_threads parent
                WHERE parent.thread_id = ${threadPayloadField("t", "$.lineage.parentThreadId")}
                  AND ${threadPayloadField("parent", "$.worktreePath")} = ${worktreePath}
              )
            )
            ${requiresPersonWritten === true ? sql`AND ${hasPersonWrittenMessage("t")}` : sql``}
        ) AS shared
      `.pipe(
        Effect.map((rows) => rows[0]?.shared === 1),
        Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
      );

    const getThreadWorktreePaths: ProjectionStoreV2Shape["getThreadWorktreePaths"] = (options) =>
      sql<{ readonly thread_id: string; readonly worktree_path: string }>`
        SELECT thread_id, json_extract(payload_json, '$.worktreePath') AS worktree_path
        FROM orchestration_v2_projection_threads
        WHERE deleted_at IS NULL
          ${options?.includeArchived === true ? sql`` : sql`AND archived_at IS NULL`}
          AND json_extract(payload_json, '$.worktreePath') IS NOT NULL
      `.pipe(
        Effect.map((rows) =>
          rows.map((row) => ({
            threadId: ThreadId.make(row.thread_id),
            worktreePath: row.worktree_path,
          })),
        ),
        Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
      );

    const getActiveTurnWorkspaces: ProjectionStoreV2Shape["getActiveTurnWorkspaces"] = () =>
      sql<{
        readonly thread_id: string;
        readonly project_id: string;
        readonly worktree_path: string | null;
      }>`
        SELECT t.thread_id, t.project_id, json_extract(t.payload_json, '$.worktreePath') AS worktree_path
        FROM orchestration_v2_projection_threads t
        WHERE t.deleted_at IS NULL
          AND EXISTS (
            SELECT 1 FROM orchestration_v2_projection_runs r
            WHERE r.thread_id = t.thread_id
              AND r.status IN ('preparing', 'starting', 'running', 'waiting')
          )
      `.pipe(
        Effect.map((rows) =>
          rows.map((row) => ({
            threadId: ThreadId.make(row.thread_id),
            projectId: ProjectId.make(row.project_id),
            worktreePath: row.worktree_path,
          })),
        ),
        Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
      );

    const getCheckoutThreads: ProjectionStoreV2Shape["getCheckoutThreads"] = (worktreePath) =>
      sql<{ readonly thread_id: string; readonly turn_active: number }>`
        SELECT t.thread_id, EXISTS (
          SELECT 1 FROM orchestration_v2_projection_runs r
          WHERE r.thread_id = t.thread_id
            AND r.status IN ('preparing', 'starting', 'running', 'waiting')
        ) AS turn_active
        FROM orchestration_v2_projection_threads t
        WHERE t.deleted_at IS NULL
          AND ${threadPayloadField("t", "$.worktreePath")} = ${worktreePath}
      `.pipe(
        Effect.map((rows) =>
          rows.map((row) => ({
            threadId: ThreadId.make(row.thread_id),
            turnActive: row.turn_active === 1,
          })),
        ),
        Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
      );

    const getRepoCapacityWorktrees = Effect.fn("ProjectionStore.getRepoCapacityWorktrees")(
      function* () {
        const nowIso = DateTime.formatIso(yield* DateTime.now);
        const rows = yield* sql<{
          readonly thread_id: string;
          readonly project_id: string;
          readonly revision: string;
          readonly wake_reason: RepoCapacityWakeReason | null;
        }>`
        SELECT t.thread_id, t.project_id,
          COALESCE((
            SELECT r.run_id || ':' || r.status || ':' || COALESCE(r.completed_at, '')
            FROM orchestration_v2_projection_runs r
            WHERE r.thread_id = t.thread_id
              -- A run that never started left the worktree as it was.
              AND r.status <> 'queued'
              AND NOT (
                r.status = 'cancelled' AND json_extract(r.payload_json, '$.startedAt') IS NULL
              )
            ORDER BY r.ordinal DESC
            LIMIT 1
          ), '') || '/' || COALESCE((
            SELECT MAX(COALESCE(c.ended_at, c.started_at))
            FROM command_runs c
            WHERE c.thread_id = t.thread_id
          ), '') AS revision,
          CASE
            -- First, because its result starts the thread whatever else it waits for.
            WHEN EXISTS (
              SELECT 1 FROM orchestration_v2_projection_subagents task
              WHERE task.thread_id = t.thread_id
                AND task.origin = 'app_owned'
                AND task.status IN ('pending', 'running', 'waiting')
                AND json_type(task.payload_json, '$.result') = 'null'
                AND (task.child_thread_id IS NOT NULL
                  OR json_type(task.payload_json, '$.remoteChild') = 'object')
                AND NOT EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_threads child
                  WHERE child.thread_id = task.child_thread_id
                    AND (
                      child.deleted_at IS NOT NULL OR child.archived_at IS NOT NULL
                      OR (
                        EXISTS (
                          SELECT 1 FROM orchestration_v2_projection_runs r
                          WHERE r.thread_id = child.thread_id
                            AND r.status IN ('completed', 'failed', 'cancelled', 'interrupted', 'rolled_back')
                        )
                        AND NOT EXISTS (
                          SELECT 1 FROM orchestration_v2_projection_runs r
                          WHERE r.thread_id = child.thread_id
                            AND (r.status IN ('preparing', 'starting', 'running', 'waiting')
                              OR (r.status = 'queued' AND json_extract(r.payload_json, '$.queueHeld') IS NOT 1))
                        )
                      )
                    )
                )
            ) THEN 'active delegate'
            -- A turn its provider holds until the reset, or messages queued behind a turn that
            -- stopped on the limit (usageLimitHoldsQueue).
            WHEN EXISTS (
              SELECT 1 FROM orchestration_v2_projection_turn_items held
              INNER JOIN orchestration_v2_projection_runs r ON r.run_id = held.run_id
              WHERE held.thread_id = t.thread_id
                AND held.status = 'running'
                AND held.type = 'error'
                AND json_extract(held.payload_json, '$.failure.class') = 'usage_limit'
                AND julianday(json_extract(held.payload_json, '$.failure.resetAt')) > julianday(${nowIso})
                AND held.node_id IS json_extract(r.payload_json, '$.rootNodeId')
                AND r.status = 'running'
            ) OR (
              EXISTS (
                SELECT 1 FROM orchestration_v2_projection_runs r
                WHERE r.thread_id = t.thread_id
                  AND r.status = 'queued'
                  AND json_extract(r.payload_json, '$.queueHeld') IS NOT 1
              )
              AND (
                SELECT json_extract(failure.payload_json, '$.failure.class')
                FROM orchestration_v2_projection_runs stopped
                INNER JOIN orchestration_v2_projection_turn_items failure
                  ON failure.thread_id = stopped.thread_id AND failure.run_id = stopped.run_id
                WHERE stopped.run_id = (
                    SELECT candidate.run_id FROM orchestration_v2_projection_runs candidate
                    WHERE candidate.thread_id = t.thread_id
                      AND candidate.status <> 'queued'
                      AND NOT (
                        candidate.status = 'cancelled'
                        AND json_extract(candidate.payload_json, '$.startedAt') IS NULL
                      )
                    -- latestExecutedRun: the run that ended last (runRanAfter).
                    ORDER BY candidate.completed_at IS NULL DESC, candidate.completed_at DESC,
                      candidate.ordinal DESC, candidate.run_id DESC
                    LIMIT 1
                  )
                  AND stopped.status = 'failed'
                  -- A message queued for another account starts without waiting for the reset.
                  AND NOT EXISTS (
                    SELECT 1 FROM orchestration_v2_projection_runs other
                    WHERE other.thread_id = stopped.thread_id
                      AND other.status = 'queued'
                      AND json_extract(other.payload_json, '$.queueHeld') IS NOT 1
                      AND other.provider_instance_id IS NOT stopped.provider_instance_id
                  )
                  AND failure.type = 'error' AND failure.status = 'failed'
                  AND failure.node_id IS json_extract(stopped.payload_json, '$.rootNodeId')
                ORDER BY failure.updated_at DESC, failure.ordinal DESC, failure.turn_item_id DESC
                LIMIT 1
              ) = 'usage_limit'
            ) THEN 'usage limit'
            WHEN EXISTS (
              SELECT 1 FROM orchestration_v2_projection_runs r
              WHERE r.thread_id = t.thread_id
                AND r.status = 'queued'
                AND json_extract(r.payload_json, '$.queueHeld') IS NOT 1
            ) THEN 'queued turn'
            WHEN EXISTS (
              SELECT 1 FROM json_each(t.payload_json, '$.pullRequests') link
              WHERE json_type(link.value, '$.watch') = 'object'
                AND json_extract(link.value, '$.source') IS NOT 'stack-dismissed'
                AND json_extract(link.value, '$.snapshot.state') IS NOT 'merged'
                AND json_extract(link.value, '$.snapshot.state') IS NOT 'closed'
            ) THEN 'watched pull request'
          END AS wake_reason
        FROM orchestration_v2_projection_threads t
        WHERE t.deleted_at IS NULL
          AND t.archived_at IS NULL
          AND json_extract(t.payload_json, '$.worktreePath') IS NOT NULL
          AND json_extract(t.payload_json, '$.settledOverride') IS NOT 'settled'
          AND json_extract(t.payload_json, '$.settledAt') IS NULL
      `;
        return rows.map((row) => ({
          threadId: ThreadId.make(row.thread_id),
          projectId: ProjectId.make(row.project_id),
          revision: row.revision,
          wakeReason: row.wake_reason,
        }));
      },
      Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
    );

    const shellThreadStateFromRow =
      /* Runs once per shell row; the enclosing snapshot or thread read owns the span. */
      Effect.fnUntraced(function* (input: {
        readonly row: ShellThreadRow;
        readonly runsByThreadId: ReadonlyMap<ThreadId, Map<RunId, ShellRun>>;
        readonly itemCountsByThreadId: ReadonlyMap<ThreadId, Map<RunId, number>>;
        readonly shellItemCountsByThreadId: ReadonlyMap<
          ThreadId,
          { readonly itemCount: number; readonly runlessItemCount: number }
        >;
        readonly providerThreadsByThreadId: ReadonlyMap<
          ThreadId,
          ReadonlyArray<OrchestrationV2ThreadProjection["providerThreads"][number]>
        >;
        readonly pendingTurnItemsByThreadId: ReadonlyMap<
          ThreadId,
          ReadonlyArray<OrchestrationV2TurnItem>
        >;
      }) {
        const {
          row,
          runsByThreadId,
          itemCountsByThreadId,
          shellItemCountsByThreadId,
          providerThreadsByThreadId,
          pendingTurnItemsByThreadId,
        } = input;
        const thread = yield* decodeThreadPayload(row.payload_json);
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
            : yield* decodeTurnItemPayload(row.terminal_failure_payload_json);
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
        let latestRunModelSelectionJson = row.latest_run_model_selection_json;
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
            latestRunModelSelectionJson = row.blocking_run_model_selection_json;
          }
        }
        const pendingBackgroundTasks = pendingBackgroundTasksForThread({
          thread,
          latestRunId,
          latestRunStatus,
          hasActiveRun: row.active_run_id !== null,
          providerThreadsByThreadId,
          pendingTurnItemsByThreadId,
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
          queueHeld: row.queue_held === 1,
          lastRunReadOnly: row.last_run_read_only === 1,
          scheduledTaskId:
            typeof row.scheduled_task_id === "string"
              ? ScheduledTaskId.make(row.scheduled_task_id)
              : null,
          activeRunId: row.active_run_id === null ? null : RunId.make(row.active_run_id),
          blockedOnThreadWait: deriveBlockedOnThreadWait({
            activeRun:
              row.active_run_id === null || row.active_run_status !== "running"
                ? null
                : { id: RunId.make(row.active_run_id), status: "running" },
            turnItems: pendingTurnItemsByThreadId.get(thread.id) ?? [],
          }),
          activityRunStartedAt:
            row.activity_run_started_at === null
              ? null
              : DateTime.makeUnsafe(row.activity_run_started_at),
          activityRunStatus:
            row.activity_run_status === "preparing" ||
            row.activity_run_status === "starting" ||
            row.activity_run_status === "running" ||
            row.activity_run_status === "waiting"
              ? row.activity_run_status
              : null,
          latestRunModelSelection:
            latestRunModelSelectionJson === null
              ? null
              : yield* decodeRunModelSelection(latestRunModelSelectionJson),
          activityRunModelSelection:
            row.activity_run_model_selection_json === null
              ? null
              : yield* decodeRunModelSelection(row.activity_run_model_selection_json),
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
          providerInstanceHistory: providerInstanceHistoryForShell({
            threadId: thread.id,
            providerThreads: providerThreadsByThreadId.get(thread.id) ?? [],
          }),
          goal: activeProviderGoalForShell(
            providerThreadsByThreadId.get(thread.id) ?? [],
            thread.activeProviderThreadId,
          ),
          itemCount: shellItemCountsByThreadId.get(thread.id)?.itemCount ?? 0,
          runlessItemCount: shellItemCountsByThreadId.get(thread.id)?.runlessItemCount ?? 0,
          updatedAt: thread.updatedAt,
          runsById: runsByThreadId.get(ThreadId.make(row.thread_id)) ?? new Map(),
          inheritedRunIds:
            row.fork_run_ids_json === null
              ? null
              : new Set(yield* decodeForkRunIds(row.fork_run_ids_json)),
          itemCountByRunId: itemCountsByThreadId.get(ThreadId.make(row.thread_id)) ?? new Map(),
        } satisfies ShellThreadState;
      });

    const shellSnapshotReadError = (cause: unknown) =>
      new ProjectionStoreReadError({ threadId: ThreadId.make("thread:shell"), cause });

    const readShellSnapshotRows = Effect.fn("ProjectionStore.readShellSnapshotRows")(function* (
      options: ShellSnapshotOptions | undefined,
    ) {
      const worktreeKey =
        options?.worktreePath === undefined
          ? undefined
          : normalizeProjectPathForComparison(options.worktreePath);
      const targetThreadRows = (yield* selectShellThreadRows(undefined, options)).filter(
        (row) =>
          worktreeKey === undefined ||
          (row.worktree_path !== null &&
            normalizeProjectPathForComparison(row.worktree_path) === worktreeKey),
      );
      const targetThreadIds = new Set(targetThreadRows.map((row) => ThreadId.make(row.thread_id)));
      const rowsByThreadId = new Map(
        targetThreadRows.map((row) => [ThreadId.make(row.thread_id), row] as const),
      );
      const pendingSourceIds = targetThreadRows.flatMap((row) =>
        row.forked_from_run_source_thread_id === null
          ? []
          : [ThreadId.make(row.forked_from_run_source_thread_id)],
      );
      while (pendingSourceIds.length > 0) {
        const sourceId = pendingSourceIds.pop();
        if (sourceId === undefined || rowsByThreadId.has(sourceId)) continue;
        const source = (yield* selectShellThreadRows(sourceId, { includeDeleted: true }))[0];
        if (source === undefined) continue;
        rowsByThreadId.set(sourceId, source);
        if (source.forked_from_run_source_thread_id !== null) {
          pendingSourceIds.push(ThreadId.make(source.forked_from_run_source_thread_id));
        }
      }
      const threadRows = [...rowsByThreadId.values()];
      const threadIds = [...rowsByThreadId.keys()];
      const forkSourceIds = shellForkSourceIds(threadRows);
      const readForThreadIds = <A>(
        read: (ids: ReadonlyArray<ThreadId>) => Effect.Effect<ReadonlyArray<A>, unknown>,
        ids: ReadonlyArray<ThreadId> = threadIds,
      ) => (ids.length === 0 ? Effect.succeed([] as ReadonlyArray<A>) : read(ids));
      const [
        runRows,
        itemCountRows,
        shellItemCountRows,
        sequenceRows,
        providerThreadRows,
        pendingTurnItemRows,
      ] = yield* Effect.all([
        readForThreadIds(selectShellRunRows, forkSourceIds),
        readForThreadIds(selectShellRunItemCounts, forkSourceIds),
        readForThreadIds(selectShellItemCounts),
        sql<{ readonly snapshot_sequence: number | null }>`
        SELECT MAX(sequence) AS snapshot_sequence
        FROM orchestration_events
        WHERE application_event_version = 2
          AND aggregate_kind = 'thread'
      `,
        readForThreadIds(selectShellProviderThreadRows),
        readForThreadIds((ids) =>
          selectShellPendingTurnItemRows(
            ids,
            threadRows.flatMap((row) =>
              row.active_run_id !== null && row.active_run_status === "running"
                ? [row.active_run_id]
                : [],
            ),
          ),
        ),
      ]);
      return {
        targetThreadIds,
        threadRows,
        runRows,
        itemCountRows,
        shellItemCountRows,
        sequenceRows,
        providerThreadRows,
        pendingTurnItemRows,
      };
    });

    const decodeShellSnapshot = Effect.fn("ProjectionStore.decodeShellSnapshot")(function* ({
      targetThreadIds,
      threadRows,
      runRows,
      itemCountRows,
      shellItemCountRows,
      sequenceRows,
      providerThreadRows,
      pendingTurnItemRows,
    }: Effect.Success<ReturnType<typeof readShellSnapshotRows>>) {
      const { runsByThreadId, itemCountsByThreadId } = runMapsByThreadId({
        runRows,
        itemCountRows,
      });
      const shellItemCountsByThreadId = shellItemCountMap(shellItemCountRows);
      const { providerThreadsByThreadId, pendingTurnItemsByThreadId } =
        yield* pendingBackgroundDataByThreadId({ providerThreadRows, pendingTurnItemRows });
      const states = yield* Effect.forEach(threadRows, (row) =>
        shellThreadStateFromRow({
          row,
          runsByThreadId,
          itemCountsByThreadId,
          shellItemCountsByThreadId,
          providerThreadsByThreadId,
          pendingTurnItemsByThreadId,
        }),
      );
      const statesByThreadId = new Map(states.map((state) => [state.thread.id, state]));

      const shells = states
        .filter((state) => targetThreadIds.has(state.thread.id))
        .map((state) =>
          shellFromState({
            state,
            visibleItemCount: visibleItemCountForShell({
              threadId: state.thread.id,
              statesByThreadId,
            }),
          }),
        );

      return {
        schemaVersion: ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION,
        snapshotSequence: sequenceRows[0]?.snapshot_sequence ?? 0,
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
    )(function* ({ threadId, unsettledOnly = false }) {
      const { rows, sequenceRows } = yield* sql.withTransaction(
        Effect.gen(function* () {
          const rows = yield* sql<PayloadRow>`
          SELECT t.payload_json FROM orchestration_v2_projection_threads t
          WHERE t.deleted_at IS NULL${
            threadId === undefined
              ? sql` AND t.archived_at IS NULL`
              : sql` AND t.thread_id = ${threadId}`
          }${
            unsettledOnly
              ? sql` AND json_extract(t.payload_json, '$.settledAt') IS NULL
                AND json_extract(t.payload_json, '$.settledOverride') IS NOT 'settled'`
              : sql``
          }
          ORDER BY t.updated_at ASC, t.thread_id ASC
        `;
          const sequenceRows = yield* sql<{ readonly snapshot_sequence: number | null }>`
          SELECT MAX(sequence) AS snapshot_sequence FROM orchestration_events
          WHERE application_event_version = 2 AND aggregate_kind = 'thread'
        `;
          return { rows, sequenceRows };
        }),
      );
      // Decode after releasing the reader, keeping rows and sequence from the same transaction.
      const threads = yield* Effect.forEach(rows, (row) =>
        decodePullRequestThread(row.payload_json).pipe(
          Effect.map((thread) => ({ ...thread, pullRequests: threadPullRequestsOf(thread) })),
        ),
      );
      return { snapshotSequence: sequenceRows[0]?.snapshot_sequence ?? 0, threads };
    }, Effect.mapError(shellSnapshotReadError));

    const getAgentAwarenessSnapshot = Effect.fn("ProjectionStore.getAgentAwarenessSnapshot")(
      function* (threadId?: ThreadId) {
        const { threadRows, providerThreadRows, pendingTurnItemRows, sequenceRows } =
          yield* sql.withTransaction(
            Effect.gen(function* () {
              const threadRows = yield* selectShellThreadRows(
                threadId,
                threadId === undefined ? { location: "active", listedOnly: true } : {},
              );
              const ids = threadRows.map((row) => ThreadId.make(row.thread_id));
              const providerThreadRows =
                ids.length === 0 ? [] : yield* selectShellProviderThreadRows(ids);
              const pendingTurnItemRows =
                ids.length === 0
                  ? []
                  : yield* selectShellPendingTurnItemRows(
                      ids,
                      threadRows.flatMap((row) =>
                        row.active_run_id !== null && row.active_run_status === "running"
                          ? [row.active_run_id]
                          : [],
                      ),
                    );
              const sequenceRows = yield* sql<{ readonly snapshot_sequence: number | null }>`
              SELECT MAX(sequence) AS snapshot_sequence FROM orchestration_events
              WHERE application_event_version = 2 AND aggregate_kind = 'thread'
            `;
              return { threadRows, providerThreadRows, pendingTurnItemRows, sequenceRows };
            }),
          );
        const { providerThreadsByThreadId, pendingTurnItemsByThreadId } =
          yield* pendingBackgroundDataByThreadId({ providerThreadRows, pendingTurnItemRows });
        const threads = yield* Effect.forEach(threadRows, (row) =>
          shellThreadStateFromRow({
            row,
            // Awareness never consumes timeline counts or inherited fork history.
            runsByThreadId: new Map(),
            itemCountsByThreadId: new Map(),
            shellItemCountsByThreadId: new Map(),
            providerThreadsByThreadId,
            pendingTurnItemsByThreadId,
          }).pipe(
            Effect.map((state): AgentAwarenessThread => ({
              id: state.thread.id,
              projectId: state.thread.projectId,
              creationSource: state.thread.creationSource,
              archivedAt: state.thread.archivedAt,
              snoozedUntil: state.thread.snoozedUntil ?? null,
              snoozedAt: state.thread.snoozedAt ?? null,
              pendingGuestMessageCount: pendingGuestMessageCount(state.thread.guestShare),
              activeRunId: state.activeRunId,
              latestRunId: state.latestRunId,
              hasActionableProposedPlan: state.hasActionableProposedPlan,
              title: state.thread.title,
              lineage: state.thread.lineage,
              modelSelection: state.thread.modelSelection,
              settledOverride: state.thread.settledOverride,
              updatedAt: state.updatedAt,
              status: state.latestRunStatus,
              activityRunStatus: state.activityRunStatus,
              latestRunCompletedAt: state.latestRunCompletedAt,
              latestRunStopRequested: state.latestRunStopRequested,
              latestRunBackgroundWake: state.latestRunBackgroundWake,
              pendingRuntimeRequest: state.pendingRuntimeRequest,
              pendingBackgroundTasks: state.pendingBackgroundTasks,
            })),
          ),
        );
        return { snapshotSequence: sequenceRows[0]?.snapshot_sequence ?? 0, threads };
      },
      Effect.mapError(shellSnapshotReadError),
    );

    const getShellSnapshot: ProjectionStoreV2Shape["getShellSnapshot"] = (options) =>
      sql
        .withTransaction(readShellSnapshotRows(options))
        .pipe(Effect.mapError(shellSnapshotReadError), Effect.flatMap(decodeShellSnapshot));

    const listActiveSubagentThreadIds = Effect.fn("ProjectionStore.listActiveSubagentThreadIds")(
      function* () {
        const rows = yield* sql<{ readonly thread_id: string }>`
        SELECT thread_id
        FROM orchestration_v2_projection_threads
        WHERE deleted_at IS NULL
          AND archived_at IS NULL
          AND json_extract(payload_json, '$.lineage.relationshipToParent') = 'subagent'
      `;
        return rows.map((row) => ThreadId.make(row.thread_id));
      },
      Effect.mapError(shellSnapshotReadError),
    );

    const decodePushWatch = Schema.decodeUnknownOption(
      Schema.fromJsonString(OrchestrationV2PushWatch),
    );
    const listActiveReviewTasks = Effect.fn("ProjectionStore.listActiveReviewTasks")(function* () {
      const rows = yield* sql<{
        readonly thread_id: string;
        readonly subagent_id: string;
        readonly child_thread_id: string;
        readonly head: string;
        readonly push_watch_json: string;
      }>`
        SELECT
          thread_id,
          subagent_id,
          child_thread_id,
          json_extract(payload_json, '$.review.head') AS head,
          json_extract(payload_json, '$.review.pushWatch') AS push_watch_json
        FROM orchestration_v2_projection_subagents
          INDEXED BY orchestration_v2_projection_subagents_active_idx
        WHERE status IN ('pending', 'running', 'waiting')
          AND origin = 'app_owned'
          AND child_thread_id IS NOT NULL
          AND CASE WHEN json_valid(payload_json)
            THEN json_extract(payload_json, '$.review.head')
          END IS NOT NULL
          AND CASE WHEN json_valid(payload_json)
            THEN json_extract(payload_json, '$.review.pushWatch')
          END IS NOT NULL
      `;
      const active: Array<ActiveReviewTask> = [];
      for (const row of rows) {
        const pushWatch = decodePushWatch(row.push_watch_json);
        if (Option.isNone(pushWatch)) continue;
        active.push({
          parentThreadId: ThreadId.make(row.thread_id),
          taskId: NodeId.make(row.subagent_id),
          childThreadId: ThreadId.make(row.child_thread_id),
          head: row.head,
          pushWatch: pushWatch.value,
        });
      }
      return active;
    }, Effect.mapError(shellSnapshotReadError));

    const listThreadsOrganizingAfterRun = Effect.fn(
      "ProjectionStore.listThreadsOrganizingAfterRun",
    )(function* () {
      const rows = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json
        FROM orchestration_v2_projection_threads
        WHERE deleted_at IS NULL
          AND CASE WHEN json_valid(payload_json)
            THEN json_extract(payload_json, '$.organizeAfterRun')
          END IS NOT NULL
      `;
      return yield* Effect.forEach(rows, (row) =>
        decodeThreadPayload(row.payload_json).pipe(
          Effect.map((thread) =>
            thread.organizeAfterRun == null
              ? []
              : [
                  {
                    threadId: thread.id,
                    projectId: thread.projectId,
                    organizeAfterRun: thread.organizeAfterRun,
                  },
                ],
          ),
        ),
      ).pipe(Effect.map((entries) => entries.flat()));
    }, Effect.mapError(shellSnapshotReadError));

    const listProjectNativeSessions = Effect.fn("ProjectionStore.listProjectNativeSessions")(
      function* (projectId: ProjectId) {
        const rows = yield* sql<{
          readonly thread_id: string;
          readonly driver: AgentSessionSource;
          readonly provider_instance_id: string;
          readonly native_id: string;
        }>`
        SELECT
          threads.thread_id,
          provider_threads.driver,
          provider_threads.provider_instance_id,
          json_extract(provider_threads.payload_json, '$.nativeThreadRef.nativeId') AS native_id
        FROM orchestration_v2_projection_threads AS threads
        INNER JOIN orchestration_v2_projection_provider_threads AS provider_threads
          ON provider_threads.thread_id = threads.thread_id
        WHERE threads.project_id = ${projectId}
          AND provider_threads.driver IN ${sql.in(AgentSessionSource.literals)}
          AND provider_threads.provider_instance_id IS NOT NULL
          AND native_id IS NOT NULL
      `;
        return rows.map((row) => ({
          threadId: ThreadId.make(row.thread_id),
          source: row.driver,
          providerInstanceId: ProviderInstanceId.make(row.provider_instance_id),
          nativeId: row.native_id,
        }));
      },
      Effect.mapError(shellSnapshotReadError),
    );

    const countThreads = Effect.fn("ProjectionStore.countThreads")(function* () {
      const rows = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM orchestration_v2_projection_threads WHERE deleted_at IS NULL
      `;
      return rows[0]?.count ?? 0;
    }, Effect.mapError(shellSnapshotReadError));

    // Migration 98 indexes these exact expressions, so the read takes them from the index instead
    // of parsing every active thread's payload. Changing one here needs a matching index change.
    const indexedField = (path: string, read: "json_extract" | "json_type" = "json_extract") =>
      sql.literal(
        `CASE WHEN json_valid(t.payload_json) THEN ${read}(t.payload_json, '${path}') END`,
      );
    // The planner otherwise scans the whole (thread_id, type, status) index for this list.
    const PENDING_ITEMS_INDEX = sql.literal(
      "INDEXED BY orchestration_v2_projection_turn_items_shell_pending_idx",
    );
    const listActiveShellIndex = Effect.fn("ProjectionStore.listActiveShellIndex")(function* () {
      const rows = yield* sql<{
        readonly thread_id: string;
        readonly project_id: string;
        readonly relationship_to_parent: string | null;
        readonly parent_thread_id: string | null;
        readonly root_thread_id: string;
        readonly side_chat: number | null;
        readonly settled_override: string | null;
        readonly settled_at: string | null;
        readonly pinned_at: string | null;
        readonly pin_order_key: string | null;
        readonly snoozed_until: string | null;
        readonly folder: string | null;
        readonly may_be_live: number;
        readonly has_remote_tasks: number;
        readonly delegated: number;
        readonly launched_from_thread_id: string | null;
        readonly forked_from_thread_id: string | null;
      }>`
        SELECT
          t.thread_id,
          t.project_id,
          ${indexedField("$.lineage.relationshipToParent")} AS relationship_to_parent,
          ${indexedField("$.lineage.parentThreadId")} AS parent_thread_id,
          ${indexedField("$.lineage.rootThreadId")} AS root_thread_id,
          ${indexedField("$.lineage.sideChat")} AS side_chat,
          ${indexedField("$.settledOverride")} AS settled_override,
          ${indexedField("$.settledAt")} AS settled_at,
          ${indexedField("$.pinnedAt")} AS pinned_at,
          ${indexedField("$.pinOrderKey")} AS pin_order_key,
          ${indexedField("$.snoozedUntil")} AS snoozed_until,
          ${indexedField("$.folder")} AS folder,
          ${indexedField("$.delegatedFrom", "json_type")} IS NOT NULL AS delegated,
          ${indexedField("$.launchedFrom.threadId")} AS launched_from_thread_id,
          CASE ${indexedField("$.forkedFrom.type")}
            WHEN 'run' THEN ${indexedField("$.forkedFrom.threadId")}
          END AS forked_from_thread_id,
          -- A superset of isLiveSubagentShell: the sources of its run status, pending request,
          -- and pending background work. Each source is one list for the whole read, found
          -- through its partial index, so finished threads cost no lookups.
          (
            t.thread_id IN (
              SELECT r.thread_id FROM orchestration_v2_projection_runs r
              WHERE r.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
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
            OR t.thread_id IN (
              SELECT provider_thread.thread_id
              FROM orchestration_v2_projection_provider_threads provider_thread
              WHERE CASE WHEN json_valid(provider_thread.payload_json)
                THEN json_array_length(provider_thread.payload_json, '$.pendingBackgroundTasks') > 0
                ELSE 0 END
            )
            -- Only a thread with a pull request link reads its payload. CASE, not AND: SQLite
            -- 3.50 evaluates both AND operands here.
            OR CASE WHEN ${indexedField("$.pullRequests[0]", "json_type")} IS NOT NULL
              THEN EXISTS (
                SELECT 1 FROM json_each(t.payload_json, '$.pullRequests') link
                WHERE json_type(link.value, '$.watch') IS NOT NULL
              )
              ELSE 0 END
          ) AS may_be_live,
          -- One list for the whole read, found through the child_thread_id index. A lookup per
          -- thread would parse the payload of every subagent row.
          t.thread_id IN (
            SELECT subagent.thread_id FROM orchestration_v2_projection_subagents subagent
            WHERE subagent.origin = 'app_owned'
              AND subagent.child_thread_id IS NULL
              AND json_type(subagent.payload_json, '$.remoteChild') = 'object'
          ) AS has_remote_tasks
        FROM orchestration_v2_projection_threads t
        WHERE t.deleted_at IS NULL
          AND t.archived_at IS NULL
        ORDER BY t.updated_at ASC, t.thread_id ASC
      `;
      const localParentThreadId = (row: (typeof rows)[number]) => {
        if (row.delegated === 1) return null;
        const parent =
          row.launched_from_thread_id ??
          row.forked_from_thread_id ??
          row.parent_thread_id ??
          row.root_thread_id;
        return parent === row.thread_id ? null : ThreadId.make(parent);
      };
      return rows.map((row): ActiveShellIndexEntry => ({
        id: ThreadId.make(row.thread_id),
        projectId: ProjectId.make(row.project_id),
        lineage: shellIndexLineage(row),
        settledOverride:
          row.settled_override === "settled" || row.settled_override === "active"
            ? row.settled_override
            : null,
        settledAt: row.settled_at === null ? null : DateTime.makeUnsafe(row.settled_at),
        pinnedAt: row.pinned_at === null ? null : DateTime.makeUnsafe(row.pinned_at),
        pinOrderKey: row.pin_order_key,
        snoozedUntil: row.snoozed_until === null ? null : DateTime.makeUnsafe(row.snoozed_until),
        folder: row.folder,
        mayBeLive: row.may_be_live === 1,
        hasRemoteTasks: row.has_remote_tasks === 1,
        localParentThreadId: localParentThreadId(row),
      }));
    }, Effect.mapError(shellSnapshotReadError));

    const listActiveThreads = Effect.fn("ProjectionStore.listActiveThreads")(function* (
      projectId?: ProjectId,
    ) {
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
      }>`
        SELECT
          t.thread_id,
          t.project_id,
          t.title,
          t.updated_at,
          json_extract(t.payload_json, '$.lineage.relationshipToParent') AS relationship_to_parent,
          json_extract(t.payload_json, '$.lineage.parentThreadId') AS parent_thread_id,
          json_extract(t.payload_json, '$.lineage.rootThreadId') AS root_thread_id,
          json_extract(t.payload_json, '$.lineage.sideChat') AS side_chat,
          json_extract(t.payload_json, '$.lineage.workflowStep') AS workflow_step,
          json_extract(t.payload_json, '$.delegatedFrom.environmentId') AS delegated_from_environment_id,
          json_extract(t.payload_json, '$.delegatedFrom.threadId') AS delegated_from_thread_id,
          json_extract(t.payload_json, '$.delegatedFrom.title') AS delegated_from_title,
          json_extract(t.payload_json, '$.settledOverride') AS settled_override,
          json_extract(t.payload_json, '$.settledAt') AS settled_at,
          json_extract(t.payload_json, '$.snoozedUntil') AS snoozed_until
        FROM orchestration_v2_projection_threads t
        WHERE t.deleted_at IS NULL
          AND t.archived_at IS NULL${projectId === undefined ? sql`` : sql` AND t.project_id = ${projectId}`}
      `;
      return rows.map((row): ActiveThreadListEntry => ({
        id: ThreadId.make(row.thread_id),
        projectId: ProjectId.make(row.project_id),
        title: row.title,
        lineage: {
          ...shellIndexLineage(row),
          ...(row.workflow_step === 1 ? { workflowStep: true } : {}),
        },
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
        WHERE json_extract(payload_json, '$.guestShare.id') = ${shareId}
        LIMIT 1
      `;
      return rows[0] === undefined ? null : ThreadId.make(rows[0].thread_id);
    }, Effect.mapError(shellSnapshotReadError));

    const listOlderSettledThreads: ProjectionStoreV2Shape["listOlderSettledThreads"] = Effect.fn(
      "ProjectionStore.listOlderSettledThreads",
    )(function* ({ before, projectIds, folder, limit }) {
      // ISO strings in one format, so string order is time order.
      const older = sql`
        SELECT t.thread_id, t.project_id,
          json_extract(t.payload_json, '$.settledAt') AS settled_at,
          json_extract(t.payload_json, '$.folder') AS folder
        FROM orchestration_v2_projection_threads t
        WHERE t.deleted_at IS NULL
          AND t.archived_at IS NULL
          AND json_extract(t.payload_json, '$.lineage.relationshipToParent') IS NOT 'subagent'
          AND json_extract(t.payload_json, '$.lineage.sideChat') IS NOT 1
          AND json_extract(t.payload_json, '$.settledOverride') = 'settled'
          AND json_extract(t.payload_json, '$.settledAt') IS NOT NULL${
            projectIds === undefined ? sql`` : sql` AND t.project_id IN ${sql.in(projectIds)}`
          }
      `;
      const belowCursor =
        before.threadId === undefined
          ? sql`older.settled_at < ${before.settledAt}`
          : sql`(older.settled_at < ${before.settledAt}
              OR (older.settled_at = ${before.settledAt} AND older.thread_id > ${before.threadId}))`;
      // Folder names match by threadFolderKey, which SQLite's ASCII-only lower() cannot compute, so
      // the spellings in use are matched here and the queries filter by them.
      let inFolder = sql``;
      if (folder !== undefined) {
        const key = folder === null ? null : threadFolderKeyOf(folder);
        const spellings = yield* sql<{ readonly folder: string }>`
          WITH older AS (${older})
          SELECT DISTINCT older.folder FROM older WHERE older.folder IS NOT NULL
        `;
        const matching = spellings.flatMap((row) =>
          threadFolderKeyOf(row.folder) === key ? [row.folder] : [],
        );
        if (key === null) {
          inFolder =
            matching.length === 0
              ? sql` AND older.folder IS NULL`
              : sql` AND (older.folder IS NULL OR older.folder IN ${sql.in(matching)})`;
        } else if (matching.length === 0) {
          return { threadIds: [], counts: [], folderCounts: [] };
        } else {
          inFolder = sql` AND older.folder IN ${sql.in(matching)}`;
        }
      }
      const pageRows =
        limit === 0
          ? []
          : yield* sql<{ readonly thread_id: string }>`
              WITH older AS (${older})
              SELECT older.thread_id FROM older
              WHERE ${belowCursor}${inFolder}
              ORDER BY older.settled_at DESC, older.thread_id ASC
              LIMIT ${limit}
            `;
      const countRows =
        limit !== 0
          ? []
          : yield* sql<{
              readonly project_id: string;
              readonly folder: string | null;
              readonly count: number;
            }>`
              WITH older AS (${older})
              SELECT older.project_id, older.folder, COUNT(*) AS count FROM older
              WHERE ${belowCursor}${inFolder}
              GROUP BY older.project_id, older.folder
            `;
      const counts = new Map<ProjectId, number>();
      for (const row of countRows) {
        const projectId = ProjectId.make(row.project_id);
        counts.set(projectId, (counts.get(projectId) ?? 0) + row.count);
      }
      return {
        threadIds: pageRows.map((row) => ThreadId.make(row.thread_id)),
        counts: Array.from(counts, ([projectId, count]) => ({ projectId, count })),
        folderCounts: countOlderSettledFolders(
          countRows.map((row) => ({
            projectId: ProjectId.make(row.project_id),
            folder: row.folder,
            count: row.count,
          })),
        ),
      };
    }, Effect.mapError(shellSnapshotReadError));

    const getThreadShell: ProjectionStoreV2Shape["getThreadShell"] = (threadId) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const rowsByThreadId = new Map<ThreadId, ShellThreadRow>();
            const pending: Array<ThreadId> = [threadId];
            while (pending.length > 0) {
              const nextId = pending.pop();
              if (nextId === undefined || rowsByThreadId.has(nextId)) {
                continue;
              }
              const rows = yield* selectShellThreadRows(nextId, {
                includeDeleted: nextId !== threadId,
              });
              const row = rows[0];
              if (row === undefined) {
                continue;
              }
              rowsByThreadId.set(nextId, row);
              if (row.forked_from_run_source_thread_id !== null) {
                pending.push(ThreadId.make(row.forked_from_run_source_thread_id));
              }
            }
            if (!rowsByThreadId.has(threadId)) {
              return null;
            }

            const threadIds = [...rowsByThreadId.keys()];
            const forkSourceIds = shellForkSourceIds([...rowsByThreadId.values()]);
            const [
              runRows,
              itemCountRows,
              shellItemCountRows,
              providerThreadRows,
              pendingTurnItemRows,
            ] = yield* Effect.all([
              forkSourceIds.length === 0
                ? Effect.succeed([] as ReadonlyArray<ShellRunRow>)
                : selectShellRunRows(forkSourceIds),
              forkSourceIds.length === 0
                ? Effect.succeed([] as ReadonlyArray<ShellRunItemCountRow>)
                : selectShellRunItemCounts(forkSourceIds),
              selectShellItemCounts(threadIds),
              selectShellProviderThreadRows(threadIds),
              selectShellPendingTurnItemRows(
                threadIds,
                [...rowsByThreadId.values()].flatMap((row) =>
                  row.active_run_id !== null && row.active_run_status === "running"
                    ? [row.active_run_id]
                    : [],
                ),
              ),
            ]);
            const { runsByThreadId, itemCountsByThreadId } = runMapsByThreadId({
              runRows,
              itemCountRows,
            });
            const shellItemCountsByThreadId = shellItemCountMap(shellItemCountRows);
            const { providerThreadsByThreadId, pendingTurnItemsByThreadId } =
              yield* pendingBackgroundDataByThreadId({ providerThreadRows, pendingTurnItemRows });

            const states = yield* Effect.forEach([...rowsByThreadId.values()], (row) =>
              shellThreadStateFromRow({
                row,
                runsByThreadId,
                itemCountsByThreadId,
                shellItemCountsByThreadId,
                providerThreadsByThreadId,
                pendingTurnItemsByThreadId,
              }),
            );
            const statesByThreadId = new Map(states.map((state) => [state.thread.id, state]));
            const state = statesByThreadId.get(threadId);
            if (state === undefined) {
              return null;
            }
            return shellFromState({
              state,
              visibleItemCount: visibleItemCountForShell({ threadId, statesByThreadId }),
            });
          }),
        )
        .pipe(Effect.mapError((cause) => new ProjectionStoreReadError({ threadId, cause })));

    const readOnReader =
      <Args extends ReadonlyArray<unknown>, A, E, R>(
        method: (...args: Args) => Effect.Effect<A, E, R>,
      ) =>
      (...args: Args): Effect.Effect<A, E, R> =>
        method(...args).pipe(NodeSqliteClient.readOnly);

    return {
      apply,
      getAgentAwarenessSnapshot: readOnReader(getAgentAwarenessSnapshot),
      getShellSnapshot: readOnReader(getShellSnapshot),
      getPullRequestSnapshot: readOnReader(getPullRequestSnapshot),
      listActiveSubagentThreadIds: readOnReader(listActiveSubagentThreadIds),
      listActiveReviewTasks: readOnReader(listActiveReviewTasks),
      listThreadsOrganizingAfterRun: readOnReader(listThreadsOrganizingAfterRun),
      listProjectNativeSessions: readOnReader(listProjectNativeSessions),
      countThreads: readOnReader(countThreads),
      listActiveShellIndex: readOnReader(listActiveShellIndex),
      listActiveThreads: readOnReader(listActiveThreads),
      readShellSnapshot: readOnReader(readShellSnapshot),
      listOlderSettledThreads: readOnReader(listOlderSettledThreads),
      getThreadShell: readOnReader(getThreadShell),
      findGuestShareThreadId: readOnReader(findGuestShareThreadId),
      getThread: readOnReader(getThread),
      findThread: readOnReader(findThread),
      getSettlementCandidates: readOnReader(getSettlementCandidates),
      hasOtherRunDemand: readOnReader(hasOtherRunDemand),
      getScheduledFollowUpThreadIds: readOnReader(getScheduledFollowUpThreadIds),
      getThreadsWithPullRequests: readOnReader(getThreadsWithPullRequests),
      getThreadTitles: readOnReader(getThreadTitles),
      getThreadLinkMetadata: readOnReader(getThreadLinkMetadata),
      hasOtherLiveWorktreeOwner: readOnReader(hasOtherLiveWorktreeOwner),
      getThreadWorktreePaths: readOnReader(getThreadWorktreePaths),
      getCheckoutThreads: readOnReader(getCheckoutThreads),
      getActiveTurnWorkspaces: readOnReader(getActiveTurnWorkspaces),
      getRepoCapacityWorktrees: readOnReader(getRepoCapacityWorktrees),
      getOpenRemoteDelegatedTasks: getOpenRemoteDelegatedTasks.pipe(NodeSqliteClient.readOnly),
      getThreadsAwaitingLanding: getThreadsAwaitingLanding.pipe(NodeSqliteClient.readOnly),
      hasChangeInFlight: (threadId) => hasChangeInFlight(threadId).pipe(NodeSqliteClient.readOnly),
      hasDrainSender: (threadIds) => hasDrainSender(threadIds).pipe(NodeSqliteClient.readOnly),
      getOpenCommandTasks: readOpenCommandTasks(undefined).pipe(NodeSqliteClient.readOnly),
      getThreadOpenCommandTasks: (threadId) =>
        readOpenCommandTasks(threadId).pipe(NodeSqliteClient.readOnly),
      getTurnCommandCheckouts: (threadId) =>
        getTurnCommandCheckouts(threadId).pipe(NodeSqliteClient.readOnly),
      getThreadGitWrites: readOnReader(getThreadGitWrites),
      getThreadProjection: readOnReader(getThreadProjection),
      getTurnStartContext: readOnReader(getTurnStartContext),
      getTurnStartHistory: readOnReader(getTurnStartHistory),
      getRuntimeRecoveryProjection: readOnReader(getRuntimeRecoveryProjection),
      getRunningTurnContext: readOnReader(getRunningTurnContext),
      getThreadProviderContext: readOnReader(getThreadProviderContext),
      getRuntimeResponseContext: readOnReader(getRuntimeResponseContext),
      getCheckpointContext: readOnReader(getCheckpointContext),
      getCheckpointCaptureContext: readOnReader(getCheckpointCaptureContext),
      getCheckpointRollbackContext: readOnReader(getCheckpointRollbackContext),
      getRunMessage: readOnReader(getRunMessage),
      getDelegatedChildControls: readOnReader(getDelegatedChildControls),
      getRun: readOnReader(getRun),
      getRunUserMessages: readOnReader(getRunUserMessages),
      runHasAgentAnswer: readOnReader(runHasAgentAnswer),
      getThreadOrigin: readOnReader(getThreadOrigin),
      canStartQueuedRun: readOnReader(canStartQueuedRun),
      getHeldQueuedRuns: readOnReader(getHeldQueuedRuns),
      getRepoCapHeldRuns: readOnReader(getRepoCapHeldRuns),
      getMemoryAdmissionQueue: readOnReader(getMemoryAdmissionQueue),
      getRunsUnderwayOn: readOnReader(getRunsUnderwayOn),
      getPendingNativeUserInputs: readOnReader(getPendingNativeUserInputs),
      getPendingProviderTurnRequests: readOnReader(getPendingProviderTurnRequests),
      hasUnpairedRunInterruptRequest: readOnReader(hasUnpairedRunInterruptRequest),
      getRunTurnItemIdentities: readOnReader(getRunTurnItemIdentities),
      getRunsWithLostBackgroundWork: readOnReader(getRunsWithLostBackgroundWork),
      hasRunInterruptRequest: readOnReader(hasRunInterruptRequest),
      getRunProviderRecords: readOnReader(getRunProviderRecords),
      getRunCardRecords: readOnReader(getRunCardRecords),
      isNodeStored: readOnReader(isNodeStored),
      hasStarableMessage: readOnReader(hasStarableMessage),
      getMessageIdsInRuns: readOnReader(getMessageIdsInRuns),
      getMessageCount: readOnReader(getMessageCount),
      getTranscriptByteFloor: readOnReader(getTranscriptByteFloor),
      getSubagentCount: readOnReader(getSubagentCount),
      getRunCount: readOnReader(getRunCount),
      listAppOwnedChildThreadIds: readOnReader(listAppOwnedChildThreadIds),
      hasPendingDelegatedCompletion: readOnReader(hasPendingDelegatedCompletion),
      getLatestReviewRound: readOnReader(getLatestReviewRound),
      listReviewRecords: readOnReader(listReviewRecords),
      firstProvenTaskResultRead: readOnReader(firstProvenTaskResultRead),
      listActiveCommandCwds: readOnReader(listActiveCommandCwds),
      getNextTurnItemOrdinal: readOnReader(getNextTurnItemOrdinal),
      getTurnItem: readOnReader(getTurnItem),
      getMessagesById: readOnReader(getMessagesById),
      getForkSourceRunIds: readOnReader(getForkSourceRunIds),
      getThreadRecords: (threadId, fields, filter) =>
        getThreadRecords(threadId, fields, filter).pipe(NodeSqliteClient.readOnly),
      getRuntimeRequest: readOnReader(getRuntimeRequest),
      getPlan: readOnReader(getPlan),
      getProviderControlContext: readOnReader(getProviderControlContext),
      getScheduledTaskRecoveryState: readOnReader(getScheduledTaskRecoveryState),
      getLimitRecoveryCandidates: readOnReader(getLimitRecoveryCandidates),
      getAutoRoutingConstraints: readOnReader(getAutoRoutingConstraints),
      getSignedOutCandidates: readOnReader(getSignedOutCandidates),
      getUsageLimitedProviderInstances: readOnReader(getUsageLimitedProviderInstances),
      liftUsageLimitHolds,
      recordUsageLimitRefusal,
      getLimitRecoveryWakeAt: readOnReader(getLimitRecoveryWakeAt),
      getNetworkRecoveryCandidates: readOnReader(getNetworkRecoveryCandidates),
      getRecoveryThreadIds: readOnReader(getRecoveryThreadIds),
      getUnreadableThreadIds: readOnReader(getUnreadableThreadIds),
      getThreadSnapshot: readOnReader(getThreadSnapshot),
      getThreadSnapshotWindow: readOnReader(getThreadSnapshotWindow),
      getTimelinePage: readOnReader(getTimelinePage),
      getThreadHistoryPage: readOnReader(getThreadHistoryPage),
      searchThread: readOnReader(searchThread),
      searchThreadStream,
      getThreadAttachmentIds: readOnReader(getThreadAttachmentIds),
    } satisfies ProjectionStoreV2Shape;
  }),
);
