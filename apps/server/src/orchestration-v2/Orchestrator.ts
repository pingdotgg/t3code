import { threadWork } from "@t3tools/contracts/orchestrationV2";
import {
  CommandId,
  type GuestMessageId,
  type GuestShareId,
  MessageId,
  NodeId,
  type ProjectId,
  type ProviderSessionId,
  type RunAttemptId,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  type ChatAttachment,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
} from "@t3tools/contracts/chatAttachment";
import { isReadOnlyGuestShare, pendingGuestMessageCount } from "@t3tools/contracts/guestShare";
import { threadIssueKeysEqual } from "@t3tools/contracts/issue";
import { managedRuntimeModeCeilingMessage } from "@t3tools/contracts/managedPolicy";
import { hasVendorExclusions, type ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  DELEGATED_REVIEW_ROUND_LIMIT,
  idleCompactionOf,
  isAppOwnedTaskWork,
  isCompactionCommandMessage,
  isDeliveredProviderTurn,
  isDelegatedAppThread,
  isOrchestrationV2TerminalRunStatus,
  isOrchestrationV2WorkActive,
  isProviderNativeSubagentThread,
  latestProviderTurnForAttempt,
  MAX_THREAD_STARRED_MESSAGES,
  ORCHESTRATION_V2_PROMPT_NOT_SENT_FAILURE_CODE,
  ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
  type OrchestrationV2AppThread,
  OrchestrationV2Command,
  type ThreadAutoSettledReason,
  type OrchestrationV2OrganizeAfterRun,
  type OrchestrationV2ContextHandoff,
  type OrchestrationV2ContextSourcePoint,
  type OrchestrationV2ContextTransfer,
  type OrchestrationV2ContextTransferResolution,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DelegatedCompletionCohort,
  type OrchestrationV2DelegatedCompletionDelivery,
  type OrchestrationV2DelegatedReviewRequest,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2InternalCommand,
  type OrchestrationV2LimitRecoveryUpdate,
  OrchestrationV2MessageStarRejection,
  type OrchestrationV2ModelSwitch,
  type OrchestrationV2Notification,
  type OrchestrationV2OpeningTurn,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2RemoteTaskChild,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
  orchestrationV2RunAwaitsMemory,
  orchestrationV2RunWorkStartedAt,
  type OrchestrationV2SearchThreadInput,
  type OrchestrationV2SearchThreadResult,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadHistoryPage,
  type OrchestrationV2ThreadLinkMetadata,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2ThreadShellSnapshot,
  type OrchestrationV2TurnItem,
  parseGoalCommand,
  repositoryRewindCheckpoint,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { isNonImplementationTag } from "@t3tools/contracts/repoCap";
import {
  isRuntimeModeAbove,
  ProviderInteractionMode,
  ProviderRequestKind,
  RuntimeMode,
} from "@t3tools/contracts/providerPolicy";
import {
  isProviderInstanceBackgroundAllowed,
  resolveProjectProviderInstanceEnabled,
  usageLimitRecoveryChoice,
} from "@t3tools/contracts/settings";
import { sameThreadFolder } from "@t3tools/contracts/threadFolders";
import {
  isPullRequestReadyToLand,
  type PullRequestWatchUntil,
  ThreadLinkedPullRequest,
  type ThreadPullRequestLink,
  type ThreadPullRequestWatch,
} from "@t3tools/contracts/threadPullRequest";
import {
  isContinuableFailure,
  isProviderOverloadFailure,
  isUndeliveredFailure,
  latestExecutedRun,
  latestRootProviderFailure,
  limitRecoveryDeclined,
  orchestrationV2WorktreePending,
  runRanAfter,
  snoozeHoldsStop,
  usageLimitBlockedRun,
} from "@t3tools/shared/orchestrationV2ThreadError";
import { originalDemandId } from "./demandId.ts";
import { networkRecoveryPlans } from "./NetworkRecoveryPlan.ts";
import { resultFingerprint } from "./taskResultReadEvidence.ts";
import { withWorkspaceProcessStart } from "../workspace/workspaceLease.ts";
import { canonicalizeGitCafePullRequestUrl } from "@t3tools/source-control-definitions/registry";
import { threadPullRequestsOf } from "../sourceControl/threadPullRequests.ts";
import {
  normalizeThreadPullRequestKey,
  visibleThreadPullRequests,
  threadPullRequestKeysEqual,
  legacyThreadPullRequestKey,
} from "../sourceControl/threadPullRequests.ts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import {
  composerModelPicksEqual,
  modelPicksEqual,
  modelSelectionsEqual,
  pinnedModelSelection,
} from "@t3tools/shared/model";
import { expandAssistantCitationsForProvider } from "@t3tools/shared/assistantCitations";
import { modelSwitchSince } from "./modelSwitch.ts";
import {
  contextBoundaryOrdinal,
  isScheduledFreshRun,
  turnItemsSinceContextBoundary,
} from "./contextBoundary.ts";
import { isPlaceholderThreadTitle } from "./placeholderThreadTitle.ts";
import { combinePullRequestWatchWakes, type PullRequestWatchWake } from "./pullRequestWatch.ts";
import { outputRequestProblem } from "./runOutput.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import { recordThreadOpen } from "@t3tools/shared/paletteSearch";
import { isSlashCommand } from "@t3tools/shared/composerTrigger";
import {
  backgroundWorkHoldsCompletion,
  derivePendingBackgroundWork,
  isPullRequestWatchTask,
  hasPendingBackgroundSubagent,
  isTerminalDelegatedTaskStatus,
  pendingBackgroundTurnItems,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FiberMap from "effect/FiberMap";
import * as FiberSet from "effect/FiberSet";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { AccountRouting, MIN_FAILOVER_WAIT_MS } from "./AccountRouting.ts";
import * as ProjectStore from "./ProjectStore.ts";
import {
  isDrainingRef,
  type StartedBy,
  tryAdmitStartRef,
  UpdateDrain,
  watchDrainingRef,
  watchHoldingPeopleRef,
} from "../cloud/updateDrain.ts";
import { nextScheduledRunAt } from "../scheduledTasks/Schedule.ts";

import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import {
  isCheckpointRestoreIsolated,
  SHARED_WORKSPACE_RESTORE_MESSAGE,
} from "./CheckpointRestoreSafety.ts";
import { CheckpointServiceV2 } from "./CheckpointService.ts";
import {
  CommandPolicyV2,
  followUpOwnerRun,
  goalCommandStopsActiveRun,
  isActiveRun,
  isNativeMaintenanceCommand,
  providerSwitchWaitsForTurn,
  providerTurnCapabilities,
  resolveMessageDispatch,
  resolveMessageDispatchIntent,
  typedByPersonInClient,
} from "./CommandPolicy.ts";
import { CommandReceiptStoreV2, type CommandReceiptV2 } from "./CommandReceiptStore.ts";
import {
  ContextHandoffServiceV2,
  readForkHistoryItems,
  readInheritedHandoffItems,
  visibleConversationItems,
  visibleDeltaRunOrdinals,
} from "./ContextHandoffService.ts";
import { CONTINUE_PROMPT, continuesAfterRestart } from "./RestartContinuation.ts";
import { runLiftsScope } from "./AccountRouting.ts";
import * as AutoDecisionRecord from "./AutoDecisionRecord.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import {
  classifyRecoverySend,
  evaluateRecoveryResumeGuard,
  evaluateRecoveryScarcity,
  isRecoveryRun,
  threadStartedByUser,
} from "./RecoveryResumeGuard.ts";
import { runningTaskForScopeKey, supersedingTaskId, tasksReplacedBy } from "./DelegatedWorkKey.ts";
import { commonSource, notificationTurnItem } from "@t3tools/provider-core/server/notification";
import {
  backgroundWorkStoppedNoticeId,
  continuationFailedBeforePrompt,
  continuationSource,
  continuationStartRetryDelayMs,
  delegatedWorkSource,
  delegatedTaskAwaitsWork,
  delegatedTaskResultRun,
  delegatedTaskRuns,
  isRestartContinuationSource,
  isSettledRun,
  promptNeverDelivered,
  restartHeldBySnooze,
  restartLeavesThreadAsIs,
  restartRetryDelivery,
  restartRetryNoticeId,
  restartRetryNotices,
  runOutcome,
  supersededRun,
} from "./RestartBackgroundNote.ts";
import {
  isBufferedProviderNotification,
  isUndeliveredMailboxSteer,
  PROVIDER_TURNED_OFF_FOR_PROJECT,
} from "./NotificationMailbox.ts";
import { EventSinkV2 } from "./EventSink.ts";
import {
  decideGuestMessageSend,
  guestShareAfterCancelledSend,
  releasedGuestAttachmentIds,
  withoutGuestAttribution,
  decideGuestShareCommand,
  READ_ONLY_SHARE_RUN_ACTIVE,
  READ_ONLY_SHARE_UNSUPPORTED,
  type GuestShareCommand,
} from "./GuestShareDecider.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import {
  parseAttachmentFileExtension,
  parseAttachmentUuid,
  parseThreadSegmentFromAttachmentId,
  toSafeThreadAttachmentSegment,
} from "../attachmentStore.ts";
import { withCommandMetrics } from "../observability/Metrics.ts";
import type { OrchestrationEffectRequestV2, PendingOrchestrationEffectV2 } from "./EffectOutbox.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import {
  DispatchModeLimit,
  exceededDispatchModeLimit,
  narrowToCeiling,
  type RuntimeModeCeiling,
  runtimeModeCeilingRefusal,
  threadsStartingWork,
} from "./DispatchModeLimit.ts";
import {
  applyToProjection,
  autoSettleParentHolds,
  emptyProjection,
  threadShellFromProjection,
  ProjectionStoreV2,
  type ProjectionStoreV2Shape,
  type ProjectionRecordField,
  type ProjectionTimelinePage,
  type ProjectionTimelinePageOptions,
  type ProjectionRecordFilter,
  type ProjectionRecords,
  type ProjectionCheckpointContext,
  type OlderSettledThreadsListing,
  type ActiveShellIndexEntry,
  type ActiveThreadListEntry,
  type OlderSettledThreadsQuery,
  type ShellSnapshotOptions,
  type ActiveReviewTask,
} from "./ProjectionStore.ts";
import { openingTurnOf, withReviewEvidence, withReviewOutcome } from "./reviewRecord.ts";
import { ProviderAdapterRegistryV2 } from "./ProviderAdapterRegistry.ts";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as RunExecutionService from "./RunExecutionService.ts";
import { makeInterruptResultTurnItem } from "./runInterruptResult.ts";
import { ProviderSessionManagerV2 } from "./ProviderSessionManager.ts";
import { ProviderSwitchServiceV2 } from "./ProviderSwitchService.ts";
import { isAutomaticCompletionRun, queuedRunsInDeliveryOrder } from "./QueuedRunOrder.ts";
import { isRuntimePolicyAboveCeilingError, RuntimePolicyV2 } from "./RuntimePolicy.ts";
import {
  endOrphanedNativeSubagent,
  endRunlessRootTurns,
  makeSubagentChildThread,
  SUBAGENT_RESULT_TURN_ITEM_TYPES,
  subagentResultForRun,
  delegatedTaskProgress,
  delegatedTaskReportRuns,
  monitorUpdateRunIds,
  subagentThreadTitle,
} from "@t3tools/provider-core/server/subagentProjection";
import {
  forkableSourceRunStatusError,
  isForkableSourceRunStatus,
  ThreadForkServiceV2,
} from "./ThreadForkService.ts";
import { planThreadDeletion } from "./ThreadDeletion.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { isCodexWorkspaceRoutingFailure } from "../provider/CodexWorkspaceRouting.ts";
import * as ServerSettings from "../serverSettings.ts";

const isMessageQuestionAnswer = Schema.is(
  Schema.Union([TrimmedNonEmptyString, Schema.NonEmptyArray(TrimmedNonEmptyString)]),
);
const isProviderApprovalKind = Schema.is(ProviderRequestKind);

/** Model-facing: the provider passes it to the agent as the reason its step was refused. */
export const UNATTENDED_DECLINE_FEEDBACK =
  "Declined automatically: a scheduled task started this run, so nobody is watching it to approve this step. The step did not run. Do not try to get around the check another way. Finish the rest of the task without it, and say in your final report what still needs a person and why.";

export class OrchestratorDispatchError extends Schema.TaggedError<OrchestratorDispatchError>()(
  "OrchestratorDispatchError",
  {
    commandId: CommandId,
    commandType: Schema.String,
    /** The command expected thread state that changed before it could apply. */
    stale: Schema.optional(Schema.Boolean),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to dispatch orchestration command ${this.commandType} (${this.commandId}).`;
  }
}

export class OrchestratorMessageStarError extends Schema.TaggedError<OrchestratorMessageStarError>()(
  "OrchestratorMessageStarError",
  {
    threadId: ThreadId,
    messageId: MessageId,
    reason: OrchestrationV2MessageStarRejection,
  },
) {
  override get message(): string {
    return this.reason === "message-not-found"
      ? "This message is no longer in the conversation."
      : `This thread already has ${MAX_THREAD_STARRED_MESSAGES} starred messages.`;
  }
}

const MessageStarReceiptError = Schema.fromJsonString(
  Schema.Struct({
    messageId: MessageId,
    starred: Schema.Boolean,
    reason: OrchestrationV2MessageStarRejection,
  }),
);
const encodeMessageStarReceiptError = Schema.encodeSync(MessageStarReceiptError);
const decodeMessageStarReceiptError = Schema.decodeUnknownOption(MessageStarReceiptError);

export class OrchestratorThreadAlreadyExistsError extends Schema.TaggedError<OrchestratorThreadAlreadyExistsError>()(
  "OrchestratorThreadAlreadyExistsError",
  { commandId: CommandId, threadId: ThreadId },
) {
  override get message(): string {
    return `Thread ${this.threadId} already exists. Use a new thread id.`;
  }
}

export class OrchestratorCommandRejectedError extends Schema.TaggedError<OrchestratorCommandRejectedError>()(
  "OrchestratorCommandRejectedError",
  { commandId: CommandId, commandType: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return `Orchestration command ${this.commandType} (${this.commandId}) was rejected before commit.`;
  }
}

export class OrchestratorProjectionError extends Schema.TaggedError<OrchestratorProjectionError>()(
  "OrchestratorProjectionError",
  {
    threadId: ThreadId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to load orchestration projection for thread ${this.threadId}.`;
  }
}

const isOrchestratorProjectionError = Schema.is(OrchestratorProjectionError);

/** The thread has no projection: it never existed, or a rebuild dropped it after deletion. */
export function isThreadNotFound(error: unknown): boolean {
  return (
    Predicate.hasProperty(error, "cause") &&
    Predicate.hasProperty(error.cause, "_tag") &&
    error.cause._tag === "ProjectionStoreThreadNotFoundError"
  );
}

export class OrchestratorDomainEventStreamError extends Schema.TaggedError<OrchestratorDomainEventStreamError>()(
  "OrchestratorDomainEventStreamError",
  {
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return "Failed while streaming orchestration domain events.";
  }
}

export class OrchestratorProviderAdapterError extends Schema.TaggedError<OrchestratorProviderAdapterError>()(
  "OrchestratorProviderAdapterError",
  {
    commandId: CommandId,
    providerInstanceId: ProviderInstanceId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Provider adapter failed while dispatching orchestration command ${this.commandId}.`;
  }
}

export class OrchestratorAutoRouteUnavailableError extends Schema.TaggedError<OrchestratorAutoRouteUnavailableError>()(
  "OrchestratorAutoRouteUnavailableError",
  { commandId: CommandId, detail: Schema.String },
) {
  override get message(): string {
    return this.detail;
  }
}

export class OrchestratorSendTargetUnavailableError extends Schema.TaggedError<OrchestratorSendTargetUnavailableError>()(
  "OrchestratorSendTargetUnavailableError",
  { threadId: ThreadId, reason: Schema.Literals(["not_found", "archived"]) },
) {}

export class OrchestratorSubagentThreadReadOnlyError extends Schema.TaggedError<OrchestratorSubagentThreadReadOnlyError>()(
  "OrchestratorSubagentThreadReadOnlyError",
  { commandId: CommandId, threadId: ThreadId },
) {
  override get message(): string {
    return "This subagent is run by its provider and cannot take messages. Message the parent thread instead.";
  }
}

export class OrchestratorThreadAboveModeLimitError extends Schema.TaggedError<OrchestratorThreadAboveModeLimitError>()(
  "OrchestratorThreadAboveModeLimitError",
  {
    commandId: CommandId,
    threadId: ThreadId,
    mode: Schema.Literals(["runtime", "interaction"]),
    runtimeMode: RuntimeMode,
    interactionMode: ProviderInteractionMode,
  },
) {
  override get message(): string {
    return `Thread ${this.threadId} now runs in ${this.runtimeMode}/${this.interactionMode} mode, above what this caller may change.`;
  }
}

export class OrchestratorContinuationSnoozedError extends Schema.TaggedError<OrchestratorContinuationSnoozedError>()(
  "OrchestratorContinuationSnoozedError",
  { commandId: CommandId, threadId: ThreadId },
) {
  override get message(): string {
    return `Thread ${this.threadId} is snoozed, so it continues after it wakes.`;
  }
}

export class OrchestratorRecoveryLimitReachedError extends Schema.TaggedError<OrchestratorRecoveryLimitReachedError>()(
  "OrchestratorRecoveryLimitReachedError",
  {
    commandId: CommandId,
    threadId: ThreadId,
    demandKey: Schema.String,
    priorResumes: Schema.Number,
    maxResumes: Schema.Number,
  },
) {
  override get message(): string {
    return `Thread ${this.threadId} already used its automatic resume limit (${this.priorResumes}/${this.maxResumes}) for this demand.`;
  }
}

export class OrchestratorRecoveryDeferredError extends Schema.TaggedError<OrchestratorRecoveryDeferredError>()(
  "OrchestratorRecoveryDeferredError",
  {
    commandId: CommandId,
    threadId: ThreadId,
    reason: Schema.String,
    notBeforeAt: Schema.optional(Schema.String),
  },
) {
  override get message(): string {
    return this.notBeforeAt === undefined
      ? `Automatic resume for thread ${this.threadId} deferred (${this.reason}).`
      : `Automatic resume for thread ${this.threadId} deferred (${this.reason}) until ${this.notBeforeAt}.`;
  }
}

export class OrchestratorProviderSelectionBusyError extends Schema.TaggedError<OrchestratorProviderSelectionBusyError>()(
  "OrchestratorProviderSelectionBusyError",
  { commandId: CommandId, threadId: ThreadId },
) {
  override get message(): string {
    return `Thread ${this.threadId} has an active turn. Wait for it to finish, then retry the provider selection change.`;
  }
}

export class OrchestratorReviewRoundLimitError extends Schema.TaggedError<OrchestratorReviewRoundLimitError>()(
  "OrchestratorReviewRoundLimitError",
  { commandId: CommandId, threadId: ThreadId, part: Schema.Number, rounds: Schema.Number },
) {
  override get message(): string {
    return `Thread ${this.threadId} already delegated ${this.rounds} review rounds of part ${this.part} of its change. Re-plan or split the change before another.`;
  }
}

export class OrchestratorRepoCapAdmissionRequiredError extends Schema.TaggedError<OrchestratorRepoCapAdmissionRequiredError>()(
  "OrchestratorRepoCapAdmissionRequiredError",
  { commandId: CommandId, threadId: ThreadId },
) {
  override get message(): string {
    return `Thread ${this.threadId} became idle before dispatch; re-enter repository admission before starting.`;
  }
}

export function repoCapQueueHeldMessage(waitingCount: number): string {
  return waitingCount === 1
    ? "A queued message waits for a repository slot and starts by itself when one frees. Resuming starts every queued message of the thread, so resume after it has started."
    : `${waitingCount} queued messages wait for a repository slot and start by themselves when one frees. Resuming starts every queued message of the thread, so resume after they have started.`;
}

export class OrchestratorRepoCapQueueHeldError extends Schema.TaggedError<OrchestratorRepoCapQueueHeldError>()(
  "OrchestratorRepoCapQueueHeldError",
  { commandId: CommandId, threadId: ThreadId, waitingCount: Schema.Number },
) {
  override get message(): string {
    return repoCapQueueHeldMessage(this.waitingCount);
  }
}

const isOrchestratorDispatchError = Schema.is(OrchestratorDispatchError);

export function isStaleDispatchError(error: unknown): boolean {
  let current = error;
  while (isOrchestratorDispatchError(current)) {
    if (current.stale === true) return true;
    current = current.cause;
  }
  return false;
}

/** The ceiling refusal under however many dispatch errors wrapped it on the way out. */
function runtimePolicyCeilingCause(error: unknown) {
  let current = error;
  while (isOrchestratorDispatchError(current)) current = current.cause;
  return isRuntimePolicyAboveCeilingError(current) ? current : undefined;
}

export class OrchestratorRuntimeModeAboveCeilingError extends Schema.TaggedError<OrchestratorRuntimeModeAboveCeilingError>()(
  "OrchestratorRuntimeModeAboveCeilingError",
  {
    commandId: CommandId,
    threadId: ThreadId,
    refused: Schema.Literals(["mode", "turn"]),
    runtimeMode: RuntimeMode,
    maxRuntimeMode: RuntimeMode,
    organization: Schema.String,
  },
) {
  override get message(): string {
    const limit = managedRuntimeModeCeilingMessage(this.organization, this.maxRuntimeMode);
    return this.refused === "turn" ? `${limit} Switch this thread's mode to continue.` : limit;
  }
}

export class OrchestratorCommandPreviouslyRejectedError extends Schema.TaggedError<OrchestratorCommandPreviouslyRejectedError>()(
  "OrchestratorCommandPreviouslyRejectedError",
  {
    commandId: CommandId,
    commandType: Schema.String,
    detail: Schema.String,
  },
) {
  override get message(): string {
    return `Command ${this.commandId} was previously rejected: ${this.detail}`;
  }
}

function replayRejectedCommand(command: OrchestrationV2ServerCommand, receipt: CommandReceiptV2) {
  if (
    command.type === "thread.message.star" &&
    receipt.commandType === command.type &&
    receipt.threadId === command.threadId
  ) {
    const error = decodeMessageStarReceiptError(receipt.error);
    if (
      Option.isSome(error) &&
      error.value.messageId === command.messageId &&
      error.value.starred === command.starred
    ) {
      return new OrchestratorMessageStarError({
        threadId: command.threadId,
        messageId: error.value.messageId,
        reason: error.value.reason,
      });
    }
  }
  return new OrchestratorCommandPreviouslyRejectedError({
    commandId: command.commandId,
    commandType: command.type,
    detail:
      receipt.commandType === "thread.message.star"
        ? "Previously rejected."
        : (receipt.error ?? "Previously rejected."),
  });
}

export class OrchestratorCommandIdConflictError extends Schema.TaggedError<OrchestratorCommandIdConflictError>()(
  "OrchestratorCommandIdConflictError",
  {
    commandId: CommandId,
    commandType: Schema.String,
    receiptThreadId: ThreadId,
    commandThreadId: ThreadId,
  },
) {
  override get message(): string {
    return `Command ${this.commandId} was already handled for thread ${this.receiptThreadId} and cannot be replayed for ${this.commandThreadId}.`;
  }
}

export const OrchestratorV2Error = Schema.Union([
  OrchestratorDispatchError,
  OrchestratorMessageStarError,
  OrchestratorThreadAlreadyExistsError,
  OrchestratorCommandRejectedError,
  OrchestratorProjectionError,
  OrchestratorDomainEventStreamError,
  OrchestratorProviderAdapterError,
  OrchestratorCommandPreviouslyRejectedError,
  OrchestratorCommandIdConflictError,
  OrchestratorSubagentThreadReadOnlyError,
  OrchestratorAutoRouteUnavailableError,
  OrchestratorSendTargetUnavailableError,
  OrchestratorThreadAboveModeLimitError,
  OrchestratorProviderSelectionBusyError,
  OrchestratorRuntimeModeAboveCeilingError,
  OrchestratorContinuationSnoozedError,
  OrchestratorRecoveryLimitReachedError,
  OrchestratorRecoveryDeferredError,
  OrchestratorReviewRoundLimitError,
  OrchestratorRepoCapAdmissionRequiredError,
  OrchestratorRepoCapQueueHeldError,
]);
export type OrchestratorV2Error = typeof OrchestratorV2Error.Type;

export interface OrchestratorV2DispatchResult {
  readonly sequence: number;
  readonly storedEvents: ReadonlyArray<OrchestrationV2StoredEvent>;
  /** The command id was already accepted; analytics skip it. */
  readonly replayed?: true;
  /** The run stayed held because UpdateDrain declined its start; callers should not back off. */
  readonly deferredByUpdateDrain?: true;
  /** A `run.repo-cap-admit` started, revived, or settled work under the thread lock; callers should not back off. */
  readonly repoCapAdmitted?: true;
}

export interface OrchestratorV2Shape {
  readonly resumeQueuedRuns: Effect.Effect<number, OrchestratorV2Error>;
  readonly recoverDelegatedTasks: Effect.Effect<void>;
  readonly recoverDelegatedTask: (
    threadId: ThreadId,
    options?: { readonly sourceRunId?: RunId; readonly completedRunId?: RunId },
  ) => Effect.Effect<void, OrchestratorProjectionError>;
  /** Commits cancellation with the child's Stop after descendants accept stopping. */
  readonly cancelDelegatedTask: <E, R>(input: {
    readonly parentThreadId: ThreadId;
    readonly taskId: NodeId;
    readonly command: Extract<OrchestrationV2ServerCommand, { readonly type: "thread.stop" }>;
    readonly stopDescendants: (
      dispatch: OrchestratorV2Shape["dispatch"],
    ) => Effect.Effect<void, E, R>;
  }) => Effect.Effect<void, E | OrchestratorV2Error, R>;
  readonly delegatedTaskResultPending: (
    childThreadId: ThreadId,
    taskId?: NodeId,
  ) => Effect.Effect<boolean, OrchestratorProjectionError>;
  readonly restartContinuationPending: (run: OrchestrationV2Run) => Effect.Effect<boolean>;
  /** Declined continuations emit no thread event; this still wakes waiters. */
  readonly awaitRestartContinuation: (run: OrchestrationV2Run) => Effect.Effect<void>;
  readonly dispatch: (
    command: OrchestrationV2ServerCommand,
  ) => Effect.Effect<OrchestratorV2DispatchResult, OrchestratorV2Error>;
  readonly autoArmLimitRecovery: (input: {
    readonly commandId: CommandId;
    readonly threadId: ThreadId;
    readonly limitRecovery: OrchestrationV2LimitRecoveryUpdate;
  }) => Effect.Effect<void, OrchestratorV2Error>;
  readonly searchThreadStream: (
    input: OrchestrationV2SearchThreadInput,
  ) => Stream.Stream<OrchestrationV2SearchThreadResult, OrchestratorV2Error>;
  readonly searchThread: (
    input: OrchestrationV2SearchThreadInput,
  ) => Effect.Effect<OrchestrationV2SearchThreadResult, OrchestratorV2Error>;
  readonly getThreadHistoryPage: (
    threadId: ThreadId,
    cursor: string,
    throughEntryId?: string,
    conversationOnly?: boolean,
    workMode?: "deferred" | "work",
  ) => Effect.Effect<OrchestrationV2ThreadHistoryPage, OrchestratorV2Error>;
  readonly getTimelinePage: (
    threadId: ThreadId,
    options: ProjectionTimelinePageOptions,
  ) => Effect.Effect<ProjectionTimelinePage, OrchestratorProjectionError>;
  readonly getMessageCount: (threadId: ThreadId) => Effect.Effect<number, OrchestratorV2Error>;
  readonly getRunCount: (threadId: ThreadId) => Effect.Effect<number, OrchestratorV2Error>;
  readonly getMessagesById: (
    threadId: ThreadId,
    messageIds: ReadonlyArray<MessageId>,
  ) => Effect.Effect<
    ReadonlyMap<MessageId, OrchestrationV2ConversationMessage>,
    OrchestratorV2Error
  >;
  readonly getTranscriptByteFloor: (
    threadId: ThreadId,
    limit: number,
  ) => Effect.Effect<number, OrchestratorV2Error>;
  readonly getTurnItem: (input: {
    readonly threadId: ThreadId;
    readonly itemId: TurnItemId;
  }) => Effect.Effect<OrchestrationV2TurnItem | null, OrchestratorV2Error>;
  readonly getThreadRecords: <K extends ProjectionRecordField>(
    threadId: ThreadId,
    fields: ReadonlyArray<K>,
    filter?: ProjectionRecordFilter,
  ) => Effect.Effect<ProjectionRecords<K>, OrchestratorV2Error>;
  readonly listAppOwnedChildThreadIds: (
    threadId: ThreadId,
  ) => Effect.Effect<ReadonlyArray<ThreadId>, OrchestratorV2Error>;
  readonly listReviewRecords: (
    input: Parameters<ProjectionStoreV2Shape["listReviewRecords"]>[0],
  ) => Effect.Effect<ReadonlyArray<OrchestrationV2Subagent>, OrchestratorV2Error>;
  readonly getThreadProjection: (
    threadId: ThreadId,
  ) => Effect.Effect<OrchestrationV2ThreadProjection, OrchestratorV2Error>;
  readonly getCheckpointContext: (
    threadId: ThreadId,
  ) => Effect.Effect<ProjectionCheckpointContext, OrchestratorV2Error>;
  readonly getThreadSnapshot: (threadId: ThreadId) => Effect.Effect<
    {
      readonly schemaVersion: number;
      readonly snapshotSequence: number;
      readonly projection: OrchestrationV2ThreadProjection;
    },
    OrchestratorV2Error
  >;
  readonly getThreadSnapshotWindow: (
    threadId: ThreadId,
    options: Parameters<ProjectionStoreV2["Service"]["getThreadSnapshotWindow"]>[1],
  ) => Effect.Effect<
    {
      readonly schemaVersion: number;
      readonly snapshotSequence: number;
      readonly projection: OrchestrationV2ThreadProjection;
    },
    OrchestratorV2Error
  >;
  readonly getPullRequestSnapshot: (
    options: Parameters<ProjectionStoreV2["Service"]["getPullRequestSnapshot"]>[0],
  ) => Effect.Effect<
    Effect.Success<ReturnType<ProjectionStoreV2["Service"]["getPullRequestSnapshot"]>>,
    OrchestratorV2Error
  >;
  readonly getAgentAwarenessSnapshot: (
    threadId?: ThreadId,
  ) => Effect.Effect<
    Effect.Success<ReturnType<ProjectionStoreV2["Service"]["getAgentAwarenessSnapshot"]>>,
    OrchestratorV2Error
  >;
  readonly getShellSnapshot: (
    options?: ShellSnapshotOptions,
  ) => Effect.Effect<OrchestrationV2ThreadShellSnapshot, OrchestratorV2Error>;
  readonly listActiveSubagentThreadIds: () => Effect.Effect<
    ReadonlyArray<ThreadId>,
    OrchestratorV2Error
  >;
  readonly listActiveReviewTasks: () => Effect.Effect<
    ReadonlyArray<ActiveReviewTask>,
    OrchestratorV2Error
  >;
  readonly listThreadsOrganizingAfterRun: () => Effect.Effect<
    ReadonlyArray<{
      readonly threadId: ThreadId;
      readonly projectId: ProjectId;
      readonly organizeAfterRun: OrchestrationV2OrganizeAfterRun;
    }>,
    OrchestratorV2Error
  >;
  readonly countThreads: () => Effect.Effect<number, OrchestratorV2Error>;
  readonly listActiveShellIndex: () => Effect.Effect<
    ReadonlyArray<ActiveShellIndexEntry>,
    OrchestratorV2Error
  >;
  readonly listActiveThreads: (
    projectId?: ProjectId,
  ) => Effect.Effect<ReadonlyArray<ActiveThreadListEntry>, OrchestratorV2Error>;
  readonly listOlderSettledThreads: (
    query: OlderSettledThreadsQuery,
  ) => Effect.Effect<OlderSettledThreadsListing, OrchestratorV2Error>;
  readonly readShellSnapshot: (
    options?: ShellSnapshotOptions,
  ) => Effect.Effect<
    Effect.Effect<OrchestrationV2ThreadShellSnapshot, OrchestratorV2Error>,
    OrchestratorV2Error
  >;
  readonly getThreadShell: (
    threadId: ThreadId,
  ) => Effect.Effect<OrchestrationV2ThreadShell | null, OrchestratorV2Error>;
  readonly findGuestShareThreadId: (
    shareId: GuestShareId,
  ) => Effect.Effect<ThreadId | null, OrchestratorV2Error>;
  /** Titles of the given threads that exist, archived ones included. */
  readonly getThreadLinkMetadata: (
    threadIds: ReadonlyArray<ThreadId>,
  ) => Effect.Effect<Record<ThreadId, OrchestrationV2ThreadLinkMetadata>, OrchestratorV2Error>;
  readonly getThreadTitles: (
    threadIds: ReadonlyArray<ThreadId>,
  ) => Effect.Effect<Record<ThreadId, string>, OrchestratorV2Error>;
  readonly readCommandEvents: (command: {
    readonly commandId: CommandId;
    readonly type: string;
  }) => Effect.Effect<ReadonlyArray<OrchestrationV2StoredEvent>, OrchestratorDispatchError>;
  readonly getThreadEventSequence: (
    threadId: ThreadId,
  ) => Effect.Effect<number, OrchestratorV2Error>;
  readonly streamStoredEvents: Stream.Stream<OrchestrationV2StoredEvent, OrchestratorV2Error>;
  /** Events arrive projected for the wire and shared by every subscriber; never mutate them. */
  readonly streamStoredEventsFrom: (input?: {
    readonly threadId?: ThreadId;
    readonly afterSequence?: number;
    readonly eventType?: OrchestrationV2DomainEvent["type"];
  }) => Stream.Stream<OrchestrationV2StoredEvent, OrchestratorV2Error>;
  readonly streamDomainEvents: Stream.Stream<OrchestrationV2DomainEvent, OrchestratorV2Error>;
}

export class OrchestratorV2 extends Context.Service<OrchestratorV2, OrchestratorV2Shape>()(
  "t3/orchestration-v2/Orchestrator/OrchestratorV2",
) {}

/** Run ordinals can skip values: a queued run moves past newer runs when it starts. */
function nextRunOrdinal(projection: Pick<OrchestrationV2ThreadProjection, "runs">): number {
  return projection.runs.reduce((max, run) => Math.max(max, run.ordinal), 0) + 1;
}

/**
 * Stamp at wake start; queued prompts lack start times and delegated results jump the queue.
 * Auto-drained agent messages continue active work; explicit queue starts reset it.
 */
function wakeWorkStartedAt(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "subagents">,
  trigger: Pick<
    OrchestrationV2ConversationMessage,
    "createdBy" | "creationSource" | "senderThreadId"
  > & {
    readonly notification?: unknown;
    readonly delegatedCompletion?: unknown;
    readonly restartContinuationOfRunId?: RunId | undefined;
  },
  delivery: "immediate" | "automatic-queue" | "explicit-queue" = "immediate",
): Pick<OrchestrationV2Run, "workStartedAt"> {
  if (
    trigger.notification === undefined &&
    trigger.delegatedCompletion === undefined &&
    trigger.restartContinuationOfRunId === undefined &&
    !(
      trigger.createdBy === "agent" &&
      trigger.creationSource === "mcp" &&
      trigger.senderThreadId !== undefined &&
      (delivery === "automatic-queue" ||
        (delivery === "immediate" &&
          projection.subagents.some(
            (subagent) =>
              subagent.origin === "app_owned" && subagent.childThreadId === trigger.senderThreadId,
          )))
    )
  ) {
    return {};
  }
  const previous = projection.runs
    .flatMap((run) => (run.startedAt === null ? [] : [{ run, startedAt: run.startedAt }]))
    .toSorted(
      (left, right) =>
        DateTime.Order(right.startedAt, left.startedAt) || right.run.ordinal - left.run.ordinal,
    )[0]?.run;
  return previous === undefined ? {} : { workStartedAt: orchestrationV2RunWorkStartedAt(previous) };
}

function withThreadModelSelection(
  { autoRouteOwnerRunId: _previousOwner, ...thread }: OrchestrationV2AppThread,
  modelSelection: ModelSelection,
  autoRouteOwnerRunId?: RunId,
): OrchestrationV2AppThread {
  return {
    ...thread,
    providerInstanceId: modelSelection.instanceId,
    modelSelection,
    ...(autoRouteOwnerRunId === undefined ? {} : { autoRouteOwnerRunId }),
  };
}

function threadIsAuto(
  thread: Pick<OrchestrationV2AppThread, "modelSelection" | "autoRouteOwnerRunId">,
): boolean {
  return thread.modelSelection.quotaAwareAuto === true || thread.autoRouteOwnerRunId !== undefined;
}

function threadSelectionWithAuto(
  modelSelection: ModelSelection,
  keepAuto: boolean,
): ModelSelection {
  const pinned = pinnedModelSelection(modelSelection);
  return keepAuto ? { ...pinned, quotaAwareAuto: true } : pinned;
}

function dispatchKeepsAuto(
  thread: Pick<OrchestrationV2AppThread, "modelSelection" | "autoRouteOwnerRunId">,
  command:
    | Pick<
        Extract<OrchestrationV2ServerCommand, { readonly type: "message.dispatch" }>,
        "type" | "modelSelection" | "requestedModelSelection" | "automaticContinuationOfRunId"
      >
    | { readonly type: "queued-message.promote-to-steer" },
  autoRoute: OrchestrationV2Run["autoRoute"],
): boolean {
  if (autoRoute !== undefined) return true;
  const auto = threadIsAuto(thread);
  if (command.type !== "message.dispatch") return auto;
  if (
    command.modelSelection?.quotaAwareAuto === true ||
    command.requestedModelSelection?.quotaAwareAuto === true
  ) {
    return true;
  }
  return (
    auto &&
    (command.modelSelection === undefined || command.automaticContinuationOfRunId !== undefined)
  );
}

const threadPullRequestLinksEqual = Schema.toEquivalence(Schema.NullOr(ThreadLinkedPullRequest));

/** Unfinished runs (including queued) or open requests block moving a thread to another project. */
export function threadHasUnfinishedWork(records: {
  readonly runs: ReadonlyArray<{ readonly status: string }>;
  readonly runtimeRequests: ReadonlyArray<{ readonly status: string }>;
}): boolean {
  return (
    records.runs.some(
      (run) =>
        run.status !== "completed" &&
        run.status !== "failed" &&
        run.status !== "cancelled" &&
        run.status !== "interrupted" &&
        run.status !== "rolled_back",
    ) || records.runtimeRequests.some((request) => request.status === "pending")
  );
}

/** The thread after a usage-limit recovery choice; `bySettings` marks the automatic arm's. */
function withLimitRecovery(
  thread: OrchestrationV2AppThread,
  update: OrchestrationV2LimitRecoveryUpdate | null,
  commandId: CommandId,
  now: DateTime.Utc,
  bySettings: boolean,
): OrchestrationV2AppThread {
  const previous =
    update !== null &&
    thread.limitRecovery?.runId === update.runId &&
    thread.limitRecovery.resetAt === update.resetAt
      ? thread.limitRecovery
      : null;
  const autoResumeUnset =
    update?.autoResume === undefined && (previous === null || previous.autoResumeUnset === true);
  const snooze = update?.snooze ?? previous?.snooze ?? false;
  // A snooze the person picks is theirs; one they leave alone keeps where it came from.
  const snoozeBySettings =
    snooze && (update?.snooze === undefined ? previous?.snoozeBySettings === true : bySettings);
  const limitRecovery =
    update === null
      ? null
      : {
          runId: update.runId,
          resetAt: update.resetAt,
          autoResume: update.autoResume ?? previous?.autoResume ?? false,
          ...(autoResumeUnset ? { autoResumeUnset } : {}),
          snooze,
          ...(snoozeBySettings ? { snoozeBySettings } : {}),
          requestId: commandId,
        };
  return {
    ...thread,
    limitRecovery,
    ...(limitRecovery?.snooze === true &&
    Date.parse(limitRecovery.resetAt) > DateTime.toEpochMillis(now)
      ? {
          snoozedUntil: DateTime.makeUnsafe(limitRecovery.resetAt),
          // Recovery updates acknowledge the same stopped run; their timestamps must not trigger fresh failure wakes.
          snoozedAt: now,
        }
      : thread.limitRecovery?.snooze &&
          thread.snoozedUntil != null &&
          DateTime.toEpochMillis(thread.snoozedUntil) === Date.parse(thread.limitRecovery.resetAt)
        ? { snoozedUntil: null, snoozedAt: null, lastSnoozeWakeAt: now }
        : {}),
  };
}

function commandThreadId(command: OrchestrationV2ServerCommand): ThreadId {
  switch (command.type) {
    case "thread.create":
    case "thread.archive":
    case "thread.unarchive":
    case "thread.delete":
    case "thread.guest-share.open":
    case "thread.guest-share.redeem":
    case "thread.guest-share.close":
    case "thread.guest-message.submit":
    case "thread.guest-message.dismiss":
    case "thread.settle":
    case "thread.auto-settle":
    case "thread.unsettle":
    case "thread.snooze":
    case "thread.unsnooze":
    case "thread.auto-settle.set":
    case "thread.later.set":
    case "thread.pin":
    case "thread.unpin":
    case "thread.pin.reorder":
    case "thread.active.reorder":
    case "thread.tag.set":
    case "thread.notification-level.set":
    case "thread.color.set":
    case "thread.folder.set":
    case "thread.artifact.hide":
    case "thread.message.star":
    case "thread.visit":
    case "thread.mark-unread":
    case "thread.metadata.update":
    case "thread.limit-recovery.arm":
    case "thread.organize-after-run.set":
    case "thread.pull-request.link":
    case "thread.pull-request.unlink":
    case "thread.pull-request-link.sync":
    case "thread.issue.link":
    case "thread.issue.unlink":
    case "thread.pull-request.watch":
    case "thread.pull-request-watch.sync":
    case "thread.pull-request-watch.checks-reopen":
    case "thread.pull-request.sync":
    case "thread.title.regeneration.complete":
    case "thread.project.adopt-folder":
    case "thread.runtime-mode.set":
    case "thread.interaction-mode.set":
    case "thread.model-selection.set":
    case "provider-session.detach":
    case "provider-session.detach-idle":
    case "run.memory-admit":
    case "run.memory-wait":
    case "run.repo-cap-admit":
    case "delegated_task.completion-delivery.observe":
    case "delegated_task.completion-delivery.observe-disposed":
    case "message.dispatch":
    case "notification.delivery.accept":
    case "prepared-run.release":
    case "prepared-run.progress":
    case "prepared-run.fail":
    case "prepared-run.retry":
    case "subagent.stop":
    case "run.interrupt":
    case "run.output.submit":
    case "queued-message.promote-to-steer":
    case "queued-run.start":
    case "queue.resume":
    case "queued-run.reorder":
    case "queued-run.cancel":
    case "queued-run.edit":
    case "runtime-request.respond":
    case "runtime-request.delivery.fail":
    case "runtime-request.decline-unattended":
    case "thread.user-input.dismiss":
    case "checkpoint.rollback":
    case "checkpoint.rollback.fail":
    case "thread.background-work.settle":
    case "thread.interrupt.unresponsive":
    case "thread.stop":
    case "provider.switch":
      return command.threadId;
    case "delegated_task.request":
    case "delegated_task.remote.request":
    case "delegated_task.remote.complete":
    case "delegated_task.remote.stop":
    case "delegated_task.remote.attach-run":
    case "delegated_task.command.request":
    case "delegated_task.command.start":
    case "delegated_task.command.complete":
    case "delegated_task.wake-policy":
    case "delegated_task.completion-delivery.acknowledge":
    case "delegated_task.completion-delivery.dispose":
    case "thread.created.record":
      return command.parentThreadId;
    case "secret_request.record":
    case "link_request.record":
    case "user_input_request.record":
    case "feedback_request.record":
      return command.threadId;
    case "thread.fork":
    case "thread.merge_back":
      return command.targetThreadId;
  }
}

// Validate before resolving the request: adapters may otherwise coerce unusable answers.
const decodeUserInputAnswers = Schema.decodeUnknownEffect(
  Schema.Record(
    Schema.String,
    Schema.Union([
      Schema.String,
      Schema.Array(Schema.String),
      Schema.Struct({ answers: Schema.Array(Schema.String) }),
    ]),
  ),
);

function pendingThreadTitleGenerationEffect(
  commandId: CommandId,
  threadId: ThreadId,
  kind:
    | { readonly type: "initial"; readonly messageId: MessageId }
    | { readonly type: "regenerate" },
): PendingOrchestrationEffectV2 {
  return {
    id: `effect:${commandId}:thread-title.generate`,
    commandId,
    threadId,
    request: { type: "thread-title.generate", kind },
  };
}

// Clients seed a new thread with its first message, and empty threads start as "New thread" or
// an agent's placeholder. Any other title on a thread without messages was chosen on purpose.
// A fork or side chat starts with a title its first message replaces, so only a rename keeps it.
function hasTitleSetBeforeFirstMessage(
  thread: OrchestrationV2AppThread,
  titleSeed: string | undefined,
): boolean {
  if (thread.titleRenamed === true) return true;
  const title = thread.title.trim();
  return (
    thread.forkedFrom === null &&
    thread.lineage.sideChat !== true &&
    title.length > 0 &&
    title !== "New thread" &&
    !isPlaceholderThreadTitle(title) &&
    title !== titleSeed?.trim()
  );
}

function delegatedTasksStopEffect(command: {
  readonly commandId: CommandId;
  readonly threadId: ThreadId;
  readonly reason?: string | undefined;
}): PendingOrchestrationEffectV2 {
  return {
    id: `effect:${command.commandId}:delegated-tasks.stop`,
    commandId: command.commandId,
    threadId: command.threadId,
    request: {
      type: "delegated-tasks.stop",
      ...(command.reason === undefined ? {} : { reason: command.reason }),
    },
  };
}

// A stop that names no reason. A person's Stop gets USER_STOP_REASON where it enters the server,
// so a server caller that forgets its reason is never counted as a person stopping the run.
const UNATTRIBUTED_STOP_REASON = "Stopped";

const WORKSPACE_PREPARATION_INPUT = "Preparing workspace";
/** How long automatic settlement waits for a queued turn to start. */
export const QUEUED_TURN_START_GRACE_MS = 2 * 60 * 1_000;
const RUNTIME_REQUEST_DELIVERY_FAILED_MESSAGE =
  "T3.CodeShip could not confirm that your answer reached the agent. If the run stays stuck, stop it and try again.";

function withoutPreparationResult(
  item: Extract<OrchestrationV2TurnItem, { readonly type: "command_execution" }>,
) {
  const { output: _output, exitCode: _exitCode, outputIndicatesFailure: _failure, ...rest } = item;
  return rest;
}

/** Stop ended this task, so its result is not delivered to the parent agent. */
function cancelledAppOwnedTask(
  task: OrchestrationV2Subagent,
  now: DateTime.Utc,
): OrchestrationV2Subagent {
  return {
    ...task,
    status: "cancelled",
    completedAt: now,
    updatedAt: now,
    completionDelivery: { state: "disposed", observedByRunId: null },
  };
}

function askedForLinkedMachine(
  card: Extract<OrchestrationV2TurnItem, { readonly type: "link_request" }>,
  linked: Extract<OrchestrationV2InternalCommand, { readonly type: "link_request.record" }>,
): boolean {
  if (card.requestedAccess !== linked.requestedAccess) return false;
  if (card.environmentId !== undefined) return card.environmentId === linked.linkedEnvironmentId;
  if (card.url !== undefined) return linked.url !== undefined && card.url === linked.url;
  const normalize = (text: string | undefined) => text?.trim().toLowerCase() ?? "";
  const hint = normalize(card.hint);
  return hint !== "" && hint === normalize(linked.hint) && hint === normalize(linked.linkedLabel);
}

// A workspace change detaches the session, which can settle the calling run at once. Queuing its
// follow-up in a later command would let a delegated task report its result before that exists.
function metadataUpdateContinuation(
  command: Extract<OrchestrationV2Command, { readonly type: "thread.metadata.update" }>,
): Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }> | undefined {
  return command.continuation === undefined
    ? undefined
    : {
        type: "message.dispatch",
        commandId: command.commandId,
        threadId: command.threadId,
        messageId: command.continuation.messageId,
        text: command.continuation.text,
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        ...(command.continuation.demandSourceRunId === undefined
          ? {}
          : { demandSourceRunId: command.continuation.demandSourceRunId }),
        createdBy: "agent",
        creationSource: "mcp",
      };
}

// A later command for the first message would leave the new thread committed with no run,
// and every client would show it idle until that command landed.
function threadCreateInitialMessage(
  command: Extract<OrchestrationV2ServerCommand, { readonly type: "thread.create" }>,
): Extract<OrchestrationV2ServerCommand, { readonly type: "message.dispatch" }> | undefined {
  if (command.initialMessage === undefined) return undefined;
  const { workspaceStrategy, ...message } = command.initialMessage;
  return {
    ...message,
    type: "message.dispatch",
    commandId: command.commandId,
    threadId: command.threadId,
    modelSelection: message.autoRoute?.selection ?? command.modelSelection,
    dispatchMode:
      workspaceStrategy === undefined
        ? { type: "start_immediately" }
        : { type: "defer_start", workspaceStrategy },
    createdBy: command.createdBy,
    creationSource: command.creationSource,
  };
}

// Provider wakes can start follow-up work; monitor updates only report progress.
// Dispatch takes the parent's lock for follow-ups because intake writes the parent.
function mayStartSubagentFollowup(
  command: Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>,
): boolean {
  if (command.scheduledTaskId !== undefined || command.restartContinuationOfRunId !== undefined)
    return false;
  if (isCompactionCommandMessage({ role: "user", ...command })) return false;
  if (command.notification !== undefined)
    return (
      command.notification.source.kind !== "monitor" || command.notification.outcome !== "updated"
    );
  return (
    command.createdBy === "user" ||
    command.creationSource === "mcp" ||
    command.usageLimitContinuationOfRunId !== undefined
  );
}

/** Waiting runs only drain post-terminal output; their agent turn is over and still needs a wake. */
function isLiveRun(run: OrchestrationV2Run): boolean {
  return run.status === "preparing" || run.status === "starting" || run.status === "running";
}

function hasLiveRun(projection: Pick<OrchestrationV2ThreadProjection, "runs">): boolean {
  return projection.runs.some(isLiveRun);
}

function withPullRequestWatch(
  link: ThreadPullRequestLink,
  watch: ThreadPullRequestWatch | undefined,
): ThreadPullRequestLink {
  const { watch: previous, endedWatch, ...rest } = link;
  if (watch !== undefined) return { ...rest, watch };
  const ended = previous ?? endedWatch;
  return ended === undefined ? rest : { ...rest, endedWatch: ended };
}

function syncedPullRequestWatch(
  existing: ThreadPullRequestWatch | undefined,
  command: {
    readonly watch: ThreadPullRequestWatch | null;
    readonly checksPendingBefore?: boolean | undefined;
  },
): ThreadPullRequestWatch | undefined {
  if (command.watch === null) return undefined;
  // Only the agent sets `until`, so a read in flight keeps what the watch has now.
  const watch = withUntil(command.watch, existing?.until ?? "checks");
  // A push cleared the answer while this read was in flight, so its answer is the old head's.
  if (command.checksPendingBefore === undefined || existing?.checksPending !== undefined) {
    return watch;
  }
  return withoutChecksAnswer(watch);
}

function withUntil(
  watch: ThreadPullRequestWatch,
  until: PullRequestWatchUntil | undefined,
): ThreadPullRequestWatch {
  if (until === undefined || until === (watch.until ?? "checks")) return watch;
  if (until === "merged") return { ...watch, until };
  const { until: _checks, ...rest } = watch;
  return rest;
}

const withoutChecksAnswer = ({
  checksPending: _answer,
  ...watch
}: ThreadPullRequestWatch): ThreadPullRequestWatch => watch;

function legacyPullRequestLink(
  thread: OrchestrationV2AppThread,
  linked: ThreadLinkedPullRequest,
  now: DateTime.Utc,
): ThreadPullRequestLink {
  const key = legacyThreadPullRequestKey(linked);
  const existing = threadPullRequestsOf(thread).find((link) =>
    threadPullRequestKeysEqual(link, key),
  );
  return withPullRequestWatch(
    {
      ...key,
      url: canonicalizeGitCafePullRequestUrl(linked.url),
      source: "manual",
      linkedAt: DateTime.formatIso(now),
      snapshot: null,
      stack: null,
      ...(existing?.repositoryWebUrl !== undefined && {
        repositoryWebUrl: existing.repositoryWebUrl,
      }),
      ...(existing?.endedWatch && { endedWatch: existing.endedWatch }),
    },
    existing?.watch,
  );
}

const DELEGATED_RESULT_INLINE_BYTES = 16_000;

// Keeps a thread's hidden list from growing without bound; the oldest ids drop first.
const MAX_HIDDEN_ARTIFACTS = 200;

export function delegatedCompletionWakeDetail(
  taskIds: ReadonlyArray<string>,
  tasks: ReadonlyArray<{
    readonly id: string;
    readonly status: string;
    readonly title: string | null;
    readonly result: string | null;
    readonly childThreadId?: ThreadId | null;
    readonly command?: unknown;
  }>,
  inlineResults?: Set<string>,
): string {
  let remainingBytes = DELEGATED_RESULT_INLINE_BYTES;
  return taskIds
    .map((taskId) => {
      const task = tasks.find((candidate) => candidate.id === taskId);
      // A follow-up gets a fresh task id; the child thread links it to the task delegate_task returned.
      const thread = task?.childThreadId == null ? "" : ` in child thread ${task.childThreadId}`;
      const label = `${task?.command == null ? "Delegated task" : "Command"} ${taskId}${task?.title == null ? "" : ` (${task.title})`}${thread}${task === undefined ? " reached a terminal state" : ` [${task.status}]`}`;
      if (task?.result != null) {
        const detail = `${label}:\n${task.result}`;
        const bytes = Buffer.byteLength(detail);
        if (bytes <= remainingBytes) {
          remainingBytes -= bytes;
          inlineResults?.add(taskId);
          return detail;
        }
      }
      return `${label}. Use task_status with taskId ${taskId} to read the result.`;
    })
    .join("\n\n");
}

// Startup recovery settles whatever is still missed after this window.
const parentTaskSyncRetry = Schedule.exponential("1 second").pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.seconds(30))),
  ),
  Schedule.upTo({ duration: Duration.hours(1) }),
);

function taskResultReadDuringRun(
  task: OrchestrationV2Subagent,
  run: OrchestrationV2Run,
  at: DateTime.Utc,
  earliestReadAt: DateTime.Utc,
) {
  return (
    task.completedAt !== null &&
    isTerminalDelegatedTaskStatus(task.status) &&
    typeof task.result === "string" &&
    DateTime.isGreaterThanOrEqualTo(at, task.completedAt) &&
    DateTime.isGreaterThanOrEqualTo(at, earliestReadAt) &&
    (isActiveRun(run) ||
      (run.completedAt !== null && DateTime.isLessThanOrEqualTo(at, run.completedAt)))
  );
}

function previousTaskResultObservation(
  task: OrchestrationV2Subagent,
  runs: ReadonlyArray<OrchestrationV2Run>,
) {
  const delivery = task.completionDelivery;
  if (
    (delivery?.state !== "acknowledged" && delivery?.state !== "disposed") ||
    delivery.observedByRunId === null
  )
    return;
  const run = runs.find((r) => r.id === delivery.observedByRunId && r.threadId === task.threadId);
  if (
    run === undefined ||
    delivery.observedAt === undefined ||
    delivery.resultFingerprint !== terminalTaskResultFingerprint(task)
  )
    return;
  const at = DateTime.makeUnsafe(delivery.observedAt);
  // A restart replaces startedAt on this run after the earlier read has been verified.
  if (!taskResultReadDuringRun(task, run, at, run.requestedAt)) return;
  return { run, at };
}

export function canRefreshDelegatedTaskObservation(
  task: OrchestrationV2Subagent,
  runs: ReadonlyArray<OrchestrationV2Run>,
  observingRun: OrchestrationV2Run | undefined,
): boolean {
  const delivery = task.completionDelivery;
  if (
    (delivery?.state !== "acknowledged" && delivery?.state !== "disposed") ||
    observingRun === undefined ||
    observingRun.threadId !== task.threadId ||
    !isActiveRun(observingRun)
  )
    return false;
  const previous = previousTaskResultObservation(task, runs);
  return (
    previous === undefined ||
    (previous.run.status !== "completed" && isOrchestrationV2TerminalRunStatus(previous.run.status))
  );
}

export function terminalTaskResultFingerprint(
  task: Pick<OrchestrationV2Subagent, "status" | "result">,
): string | null {
  if (!isTerminalDelegatedTaskStatus(task.status) || typeof task.result !== "string") return null;
  return resultFingerprint(task.result);
}

function delegatedTaskTerminalStatus(
  status: OrchestrationV2Run["status"],
): OrchestrationV2Subagent["status"] | null {
  switch (status) {
    case "completed":
    case "failed":
    case "cancelled":
    case "interrupted":
      return status;
    case "rolled_back":
      return "cancelled";
    case "preparing":
    case "queued":
    case "starting":
    case "running":
    case "waiting":
      return null;
  }
}

/**
 * Failed worktree setup keeps the queue held so queued messages cannot start in the project checkout.
 * A run that started had its worktree, so ending it later is not a failed setup.
 */
function worktreeSetupPending(
  projection: Pick<OrchestrationV2ThreadProjection, "thread" | "runs">,
): boolean {
  return (
    projection.thread.worktreePath === null &&
    projection.runs.some(
      (run) =>
        (run.status === "failed" || run.status === "interrupted") &&
        run.startedAt === null &&
        run.workspacePreparation?.type === "worktree",
    )
  );
}

const skippedRecoveryItemId = (runId: RunId) => TurnItemId.make(`scheduled-recovery-skip:${runId}`);

const MEMORY_WAIT_NOTICE_PREFIX = "memory-wait:";
// Chat Doctor matches this text to stop retrying a recovery the run has moved past.
const RUN_NOT_RESUMABLE = "This thread can no longer be resumed from that run.";
const memoryWaitNoticeId = (runId: RunId, at: DateTime.Utc) =>
  TurnItemId.make(`${MEMORY_WAIT_NOTICE_PREFIX}${runId}:${DateTime.toEpochMillis(at)}`);
const isMemoryWaitNoticeId = (id: TurnItemId) => id.startsWith(MEMORY_WAIT_NOTICE_PREFIX);

/**
 * An automatic start waits for memory from when the run it continues stopped, so a restart that
 * continues its cut runs in any order admits them in the order they stopped.
 */
const memoryAdmissionAfter = (
  runs: ReadonlyArray<OrchestrationV2Run>,
  sourceRunId: RunId | undefined,
  now: DateTime.Utc,
) =>
  sourceRunId === undefined
    ? {}
    : {
        memoryAdmission: {
          waitingSince: runs.find((run) => run.id === sourceRunId)?.completedAt ?? now,
        },
      };

/** A delegation asked for while memory was short waits from when it was asked for. */
const waitingForMemorySince = (now: DateTime.Utc) => ({ memoryAdmission: { waitingSince: now } });

interface DispatchMessageOptions {
  readonly bypassUpdateDrain?: boolean;
  /** Its run waits in the memory admission queue instead of starting. */
  readonly waitsForMemory?: boolean;
}

/**
 * A run an automatic retry starts over waits for memory again, in the place it first waited in, or
 * else from when it stopped.
 */
const waitingForMemoryAgain = (run: OrchestrationV2Run, at: DateTime.Utc): OrchestrationV2Run => ({
  ...run,
  memoryAdmission: { waitingSince: run.memoryAdmission?.waitingSince ?? run.completedAt ?? at },
});

/** A run a person retries by hand starts at once, whatever an earlier automatic start waited for. */
const withoutMemoryAdmission = (run: OrchestrationV2Run): OrchestrationV2Run => {
  const { memoryAdmission: _earlierWait, ...rest } = run;
  return rest;
};

function guestRunRestriction(
  projection: Pick<OrchestrationV2ThreadProjection, "thread" | "runs">,
  message: Pick<
    OrchestrationV2ConversationMessage,
    "createdBy" | "creationSource" | "scheduledTaskId" | "idleCompaction"
  >,
  sourceRunId?: RunId,
): Pick<OrchestrationV2Run, "readOnlyGuestShare"> {
  const automatic = !typedByPersonInClient(message) || message.idleCompaction !== undefined;
  return isReadOnlyGuestShare(projection.thread.guestShare) ||
    (sourceRunId !== undefined &&
      projection.runs.some((run) => run.id === sourceRunId && run.readOnlyGuestShare)) ||
    (automatic && latestExecutedRun(projection.runs)?.readOnlyGuestShare)
    ? { readOnlyGuestShare: true }
    : {};
}

// A person waits on the message they typed, so an automatic update's hours-long drain lets it start.
const drainStartedBy = (
  message: Pick<
    OrchestrationV2ConversationMessage,
    "createdBy" | "creationSource" | "scheduledTaskId"
  >,
): StartedBy => (typedByPersonInClient(message) ? "person" : "automatic");

// Queue commands stay automatic: agents send them too, and a queued person's message is admitted
// by its author when it starts.
const commandStartedBy = (command: OrchestrationV2ServerCommand): StartedBy => {
  switch (command.type) {
    case "thread.create": {
      const message = threadCreateInitialMessage(command);
      return message === undefined ? "automatic" : drainStartedBy(message);
    }
    case "message.dispatch":
      return drainStartedBy(command);
    case "prepared-run.retry":
      return command.automatic === true ? "automatic" : "person";
    default:
      return "automatic";
  }
};

const sameKnownDemand = (left: string | null | undefined, right: string | null | undefined) =>
  left != null && left === right;

type RunUpdatedEvent = Extract<OrchestrationV2DomainEvent, { readonly type: "run.updated" }>;

/** Commands that can start work after a run a restart cut before its agent got the message. */
type RevivingCommand = Extract<
  OrchestrationV2ServerCommand,
  {
    readonly type:
      | "prepared-run.retry"
      | "message.dispatch"
      | "queue.resume"
      | "queued-run.start"
      | "run.repo-cap-admit";
  }
>;

type RerunProjection = Pick<
  OrchestrationV2ThreadProjection,
  "thread" | "runs" | "attempts" | "nodes" | "providerThreads" | "providerTurns" | "turnItems"
>;

/** No provider turn took `run`'s message, and the run can still start again where it was. */
function canRerunUndelivered(projection: RerunProjection, run: OrchestrationV2Run): boolean {
  const providerThread = providerThreadForRun(projection, run);
  return (
    // Not when the thread moved to another provider, or the run belongs to a subagent's thread.
    projection.thread.providerInstanceId === run.providerInstanceId &&
    providerThread !== undefined &&
    providerThread.appThreadId === projection.thread.id &&
    providerThread.ownerNodeId === null &&
    promptNeverDelivered(run, projection.providerTurns) &&
    projection.thread.archivedAt === null &&
    projection.thread.deletedAt === null
  );
}

/** Another run is active or ran after `run`, so running `run` again now would reorder the work. */
function threadMovedOnFrom(run: OrchestrationV2Run, runs: ReadonlyArray<OrchestrationV2Run>) {
  return (
    runs.some((other) => other.id !== run.id && isActiveRun(other)) || supersededRun(run, runs)
  );
}

/**
 * Any hold change ends a restart's, a drain's and the repository cap's claim on the run. A hold
 * placed on a run waiting for a repository slot (Stop, a failed worktree or provider) makes it the
 * person's to release, like any other hold, so the repo-cap queue never starts it behind their back.
 */
function withQueueHold(run: OrchestrationV2Run, queueHeld: boolean): OrchestrationV2Run {
  const {
    queueWaitingForQuota: _quota,
    queueHeldByFailure: _byFailure,
    queueReleasedForFailure: release,
    queueHeldByRestart: _byRestart,
    queueHeldByUpdateDrain: _byDrain,
    queueHeldByRepoCap: _byRepoCap,
    ...rest
  } = run;
  return {
    ...rest,
    queueHeld,
    ...(!queueHeld && release ? { queueReleasedForFailure: release } : {}),
  };
}

function interruptedAtToolLimit(run: OrchestrationV2Run | null | undefined) {
  return run?.status === "interrupted" && run.interruptedAtToolLimit === true;
}

function releasedForFailure(
  run: OrchestrationV2Run,
  failed: OrchestrationV2Run | null | undefined,
) {
  const release = run.queueReleasedForFailure;
  return (
    release !== undefined &&
    release.runId === failed?.id &&
    release.completedAtMs === (failed.completedAt?.epochMilliseconds ?? null)
  );
}

// Stop can replace a failure hold. A person's release acknowledges the latest
// failure even then, but never a later failure of the same retried run.
function releaseQueueByUser(
  run: OrchestrationV2Run,
  latest: OrchestrationV2Run | null | undefined,
  draining: boolean,
): OrchestrationV2Run {
  return {
    ...withQueueHold(run, false),
    ...(latest && (latest.status === "failed" || interruptedAtToolLimit(latest))
      ? {
          queueReleasedForFailure: {
            runId: latest.id,
            completedAtMs: latest.completedAt?.epochMilliseconds ?? null,
          },
        }
      : {}),
    ...(draining ? { queueHeldByUpdateDrain: true } : {}),
  };
}

function withFailureQueueHold(run: OrchestrationV2Run, owner: RunId | undefined) {
  return {
    ...withQueueHold(run, true),
    ...(owner === undefined ? {} : { queueHeldByFailure: owner }),
  };
}

function cancelledQueuedRunEvents(
  projection: Pick<OrchestrationV2ThreadProjection, "nodes" | "attempts">,
  threadId: ThreadId,
  run: OrchestrationV2Run,
  now: DateTime.Utc,
): ReadonlyArray<Omit<OrchestrationV2DomainEvent, "id">> {
  const rootNode =
    run.rootNodeId === null
      ? undefined
      : projection.nodes.find((candidate) => candidate.id === run.rootNodeId);
  const attempt =
    run.activeAttemptId === null
      ? undefined
      : projection.attempts.find((candidate) => candidate.id === run.activeAttemptId);
  return [
    {
      type: "run.updated" as const,
      threadId,
      runId: run.id,
      ...(run.rootNodeId === null ? {} : { nodeId: run.rootNodeId }),
      providerInstanceId: run.providerInstanceId,
      occurredAt: now,
      payload: { ...run, status: "cancelled" as const, queuePosition: null, completedAt: now },
    },
    ...(attempt === undefined || rootNode === undefined
      ? []
      : [
          {
            type: "run-attempt.updated" as const,
            threadId,
            runId: run.id,
            nodeId: rootNode.id,
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: { ...attempt, status: "cancelled" as const, completedAt: now },
          },
        ]),
    ...(rootNode === undefined
      ? []
      : [
          {
            type: "node.updated" as const,
            threadId,
            runId: run.id,
            nodeId: rootNode.id,
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: { ...rootNode, status: "cancelled" as const, completedAt: now },
          },
        ]),
  ];
}

function nextQueuedRun(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
): OrchestrationV2Run | undefined {
  return queuedRunsInDeliveryOrder(projection).find((run) => run.queueHeld !== true);
}

function nextRepoCapQueuedRun(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
): OrchestrationV2Run | undefined {
  return queuedRunsInDeliveryOrder(projection).find((run) => run.queueHeldByRepoCap === true);
}

// Delegated completions, monitor notifications and queued messages that name no model never choose a
// model, so a queued one runs on the thread's current pick rather than the one frozen at queue time.
function followsCurrentConversation(
  message:
    | Pick<
        OrchestrationV2ConversationMessage,
        | "createdBy"
        | "creationSource"
        | "notification"
        | "delegatedCompletion"
        | "followsThreadSelection"
      >
    | undefined,
): boolean {
  return (
    message?.delegatedCompletion !== undefined ||
    message?.followsThreadSelection === true ||
    (message?.notification?.source.kind === "monitor" && !isBufferedProviderNotification(message))
  );
}

// Auto threads store `quotaAwareAuto: true` on `thread.modelSelection`, while executable runs must
// carry a resolved selection so ProviderTurnStartService only rejects genuinely unrouted Auto runs.
function hasStartedResolvedRun(
  projection: Pick<OrchestrationV2ThreadProjection, "thread" | "runs">,
): boolean {
  return (
    projection.thread.autoRouteOwnerRunId !== undefined ||
    projection.runs.some(
      (candidate) =>
        candidate.modelSelection.quotaAwareAuto !== true &&
        candidate.status !== "queued" &&
        candidate.status !== "rolled_back" &&
        (candidate.status !== "cancelled" || candidate.startedAt !== null),
    )
  );
}

function resolveStartedAutoSelection(
  projection: Pick<OrchestrationV2ThreadProjection, "thread" | "runs">,
  selection: ModelSelection,
): ModelSelection {
  if (selection.quotaAwareAuto !== true) return selection;
  return hasStartedResolvedRun(projection) ? pinnedModelSelection(selection) : selection;
}

function resolvedThreadModelSelection(
  projection: Pick<OrchestrationV2ThreadProjection, "thread" | "runs">,
): ModelSelection {
  return resolveStartedAutoSelection(projection, projection.thread.modelSelection);
}

function queuedRunModelSelection(
  projection: Pick<OrchestrationV2ThreadProjection, "thread" | "messages" | "runs">,
  run: OrchestrationV2Run,
): ModelSelection {
  const message = projection.messages.find((candidate) => candidate.id === run.userMessageId);
  if (!followsCurrentConversation(message)) return run.modelSelection;
  if (run.autoRoute !== undefined && threadIsAuto(projection.thread)) {
    return pinnedModelSelection(run.modelSelection);
  }
  return resolvedThreadModelSelection(projection);
}

/** When a run stopped working: its end or when its background work was first stopped, or the start of the usage-limit hold that keeps it. */
function runStoppedAt(
  run: OrchestrationV2Run,
  turnItems: OrchestrationV2ThreadProjection["turnItems"],
): DateTime.Utc {
  if (run.completedAt !== null) {
    const noticeId = backgroundWorkStoppedNoticeId(run.id);
    const workStoppedAt = turnItems.find((item) => item.id === noticeId)?.startedAt;
    return workStoppedAt != null && DateTime.isGreaterThan(workStoppedAt, run.completedAt)
      ? workStoppedAt
      : run.completedAt;
  }
  const hold = turnItems.find(
    (item) =>
      item.type === "error" &&
      item.runId === run.id &&
      item.nodeId === run.rootNodeId &&
      item.status === "running" &&
      item.failure.class === "usage_limit",
  );
  return hold?.startedAt ?? hold?.updatedAt ?? orchestrationV2RunWorkStartedAt(run);
}

/** The selection the thread will be on once every queued run has started. */
function queueTailModelSelection(
  projection: Pick<OrchestrationV2ThreadProjection, "thread" | "runs" | "messages">,
): ModelSelection {
  const lastTailRun = queuedRunsInDeliveryOrder(projection).findLast((run) => {
    const message = projection.messages.find((candidate) => candidate.id === run.userMessageId);
    return (
      !followsCurrentConversation(message) ||
      (run.autoRoute !== undefined && threadIsAuto(projection.thread))
    );
  });
  return lastTailRun === undefined
    ? resolvedThreadModelSelection(projection)
    : resolveStartedAutoSelection(projection, lastTailRun.modelSelection);
}

function attemptStillHeldForUsage(
  projection: Pick<OrchestrationV2ThreadProjection, "providerTurns" | "turnItems" | "runs">,
  runId: RunId,
  attemptId: RunAttemptId,
  nowMs: number,
): boolean {
  const run = projection.runs.find((candidate) => candidate.id === runId);
  if (run?.status !== "running" || run.activeAttemptId !== attemptId) return false;
  const turn = latestProviderTurnForAttempt(
    projection.providerTurns.filter((candidate) => candidate.nodeId === run.rootNodeId),
    attemptId,
  );
  if (turn !== undefined && turn.status !== "running") return false;
  return projection.turnItems.some(
    (item) =>
      item.type === "error" &&
      item.status === "running" &&
      item.runId === runId &&
      item.nodeId === run.rootNodeId &&
      (item.providerTurnId === null || item.providerTurnId === turn?.id) &&
      item.failure.class === "usage_limit" &&
      item.failure.resetAt != null &&
      Date.parse(item.failure.resetAt) > nowMs,
  );
}

/**
 * The provider's latest run stopped on its usage limit and nothing ran after it.
 * With `now` (automatic starts), a run on another provider since does not lift
 * a reported reset still in the future; an unknown reset is lifted, as transient 429s are.
 */
function usageLimitHoldsQueue(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "turnItems" | "providerSessions">,
  providerInstanceId: ModelSelection["instanceId"],
  now?: DateTime.Utc,
): boolean {
  let latestSession: OrchestrationV2ThreadProjection["providerSessions"][number] | undefined;
  for (const session of projection.providerSessions) {
    if (
      session.providerInstanceId === providerInstanceId &&
      (latestSession === undefined ||
        DateTime.isGreaterThan(session.updatedAt, latestSession.updatedAt))
    ) {
      latestSession = session;
    }
  }
  const limited = usageLimitBlockedRun(
    projection.runs.filter((run) => run.providerInstanceId === providerInstanceId),
    projection.turnItems,
    latestSession?.lastError ?? null,
  );
  if (limited === null) return false;
  if (latestExecutedRun(projection.runs)?.id === limited.id) return true;
  if (now === undefined) return false;
  const resetAt = latestRootProviderFailure(limited, projection.turnItems)?.resetAt;
  return resetAt != null && Date.parse(resetAt) > DateTime.toEpochMillis(now);
}

function pullRequestSnapshotEndsWatch(
  snapshot: ThreadPullRequestLink["snapshot"],
  watchStartedAt: ThreadPullRequestWatch["startedAt"],
): boolean {
  return (
    snapshot?.state === "merged" ||
    // A restarted watch can see a closed snapshot from before the PR reopened.
    (snapshot?.state === "closed" &&
      DateTime.isGreaterThanOrEqualTo(
        DateTime.makeUnsafe(snapshot.syncedAt),
        DateTime.makeUnsafe(watchStartedAt),
      ))
  );
}

type MonitorPullRequestStamp = NonNullable<
  Extract<OrchestrationV2Notification["source"], { readonly kind: "monitor" }>["pullRequest"]
>;

function monitorPullRequestStamps(
  source: OrchestrationV2Notification["source"] | undefined,
): ReadonlyArray<MonitorPullRequestStamp> {
  if (source?.kind !== "monitor" || source.pullRequest === undefined) return [];
  return [source.pullRequest, ...(source.otherPullRequests ?? [])];
}

function isStalePullRequestWatchStamp(
  projection: Pick<OrchestrationV2ThreadProjection, "thread" | "messages">,
  stamp: MonitorPullRequestStamp,
): boolean {
  const link = threadPullRequestsOf(projection.thread).find(
    (candidate) =>
      candidate.source !== "stack-dismissed" && threadPullRequestKeysEqual(candidate, stamp),
  );
  if (link === undefined) return true;
  if (stamp.watchEnded === true) {
    // The final notice outlives its watch, but a replacement watch supersedes it.
    const latestWatch = link.watch ?? link.endedWatch;
    return latestWatch?.startedAt !== stamp.watchStartedAt;
  }
  if (link.watch === undefined) {
    // A watch the server ended with a final notice still owes the wakes it queued before it.
    const endedWithNotice = projection.messages.some((message) =>
      monitorPullRequestStamps(message.notification?.source).some(
        (ending) =>
          ending.watchEnded === true &&
          ending.watchStartedAt === stamp.watchStartedAt &&
          threadPullRequestKeysEqual(ending, stamp),
      ),
    );
    return (
      !endedWithNotice ||
      link.endedWatch?.startedAt !== stamp.watchStartedAt ||
      pullRequestSnapshotEndsWatch(link.snapshot, stamp.watchStartedAt)
    );
  }
  return (
    link.watch.startedAt !== stamp.watchStartedAt ||
    (stamp.headSha !== null && link.watch.headSha !== stamp.headSha) ||
    pullRequestSnapshotEndsWatch(link.snapshot, link.watch.startedAt)
  );
}

function isStalePullRequestWatchWake(
  projection: Pick<OrchestrationV2ThreadProjection, "thread" | "messages">,
  run: OrchestrationV2Run,
): boolean {
  const stamps = monitorPullRequestStamps(
    projection.messages.find((message) => message.id === run.userMessageId)?.notification?.source,
  );
  return (
    stamps.length > 0 && stamps.every((stamp) => isStalePullRequestWatchStamp(projection, stamp))
  );
}

/**
 * A queued wake covering several pull requests, rebuilt from the ones still current, or
 * undefined when it needs no change.
 */
function currentPullRequestWatchWake(
  projection: Pick<OrchestrationV2ThreadProjection, "thread" | "messages">,
  run: OrchestrationV2Run,
): OrchestrationV2ConversationMessage | undefined {
  const message = projection.messages.find((candidate) => candidate.id === run.userMessageId);
  const stamps = monitorPullRequestStamps(message?.notification?.source);
  if (message === undefined || stamps.length < 2) return undefined;
  const current = stamps.filter((stamp) => !isStalePullRequestWatchStamp(projection, stamp));
  const [first, ...rest] = current;
  if (first === undefined || rest.length === stamps.length - 1) return undefined;
  const sections = current.flatMap(({ section }) => (section === undefined ? [] : [section]));
  if (sections.length !== current.length) return undefined;
  const wake = combinePullRequestWatchWakes(
    sections.map(({ text, outcome, summary }) => ({
      text,
      notification: { source: { kind: "monitor" }, outcome, summary },
    })) as [PullRequestWatchWake, ...Array<PullRequestWatchWake>],
  );
  return {
    ...message,
    text: wake.text,
    notification: {
      ...wake.notification,
      source: {
        kind: "monitor",
        pullRequest: rest.length === 0 ? withoutSection(first) : first,
        ...(rest.length === 0 ? {} : { otherPullRequests: rest }),
      },
    },
  };
}

function withoutSection({ section: _, ...stamp }: MonitorPullRequestStamp) {
  return stamp;
}

function queuedRunCancellationEvents(
  projection: Pick<OrchestrationV2ThreadProjection, "nodes" | "attempts">,
  run: OrchestrationV2Run,
  now: DateTime.Utc,
): ReadonlyArray<Omit<OrchestrationV2DomainEvent, "id">> {
  const rootNode = projection.nodes.find((node) => node.id === run.rootNodeId);
  const attempt = projection.attempts.find((candidate) => candidate.id === run.activeAttemptId);
  const events: Array<Omit<OrchestrationV2DomainEvent, "id">> = [
    {
      type: "run.updated",
      threadId: run.threadId,
      runId: run.id,
      ...(run.rootNodeId === null ? {} : { nodeId: run.rootNodeId }),
      providerInstanceId: run.providerInstanceId,
      occurredAt: now,
      payload: { ...run, status: "cancelled", queuePosition: null, completedAt: now },
    },
  ];
  if (attempt !== undefined && rootNode !== undefined) {
    events.push({
      type: "run-attempt.updated",
      threadId: run.threadId,
      runId: run.id,
      nodeId: rootNode.id,
      providerInstanceId: run.providerInstanceId,
      occurredAt: now,
      payload: { ...attempt, status: "cancelled", completedAt: now },
    });
  }
  if (rootNode !== undefined) {
    events.push({
      type: "node.updated",
      threadId: run.threadId,
      runId: run.id,
      nodeId: rootNode.id,
      providerInstanceId: run.providerInstanceId,
      occurredAt: now,
      payload: { ...rootNode, status: "cancelled", completedAt: now },
    });
  }
  return events;
}

function latestStartedRun(runs: ReadonlyArray<OrchestrationV2Run>): OrchestrationV2Run | undefined {
  return runs
    .filter((run) => run.status !== "queued")
    .reduce<OrchestrationV2Run | undefined>(
      (latest, run) => (latest === undefined || run.ordinal > latest.ordinal ? run : latest),
      undefined,
    );
}

function latestStableRun(
  projection: Pick<OrchestrationV2ThreadProjection, "runs">,
): OrchestrationV2Run | null {
  return (
    projection.runs
      .filter((run) => run.status === "completed" && run.checkpointId !== null)
      .toSorted((left, right) => right.ordinal - left.ordinal)[0] ?? null
  );
}

function runForSourcePoint(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "checkpoints">,
  sourcePoint: Extract<
    OrchestrationV2Command,
    { readonly type: "thread.fork" | "thread.merge_back" }
  >["sourcePoint"],
): OrchestrationV2Run | null {
  switch (sourcePoint.type) {
    case "latest_stable":
      return latestStableRun(projection);
    case "run":
      return projection.runs.find((run) => run.id === sourcePoint.runId) ?? null;
    case "checkpoint": {
      const checkpoint = projection.checkpoints.find(
        (candidate) => candidate.id === sourcePoint.checkpointId,
      );
      return checkpoint?.runId === null || checkpoint === undefined
        ? null
        : (projection.runs.find((run) => run.id === checkpoint.runId) ?? null);
    }
  }
}

const DELEGATED_CHILD_RUN_WINDOW = 20;

type DelegatedChildControls = ProjectionRecords<
  "runs" | "messages" | "subagents" | "providerThreads"
> & {
  /** Set when `runs` holds only what ran since this run, plus older unfinished and task runs. */
  readonly runsFloor?: OrchestrationV2Run | undefined;
};

function ranSince(run: OrchestrationV2Run, floor: OrchestrationV2Run): boolean {
  return run.id === floor.id || runRanAfter(run, floor);
}

/** The walk back to a report is exact when it stops at a run that ran since the floor. */
function reportRunsRead(
  controls: DelegatedChildControls,
  run: OrchestrationV2Run,
  reportRuns: ReadonlyArray<OrchestrationV2Run>,
): boolean {
  const floor = controls.runsFloor;
  if (floor === undefined || run.status !== "completed") return true;
  const oldest = reportRuns.at(-1) ?? run;
  if (!ranSince(oldest, floor)) return false;
  const monitorRuns = monitorUpdateRunIds(controls.messages);
  return controls.runs.some(
    (candidate) =>
      candidate.id !== run.id &&
      candidate.startedAt !== null &&
      candidate.status !== "rolled_back" &&
      !monitorRuns.has(candidate.id) &&
      runRanAfter(oldest, candidate) &&
      ranSince(candidate, floor),
  );
}

function providerThreadForRun(
  projection: Pick<OrchestrationV2ThreadProjection, "providerThreads">,
  run: OrchestrationV2Run,
): OrchestrationV2ProviderThread | undefined {
  return run.providerThreadId === null
    ? undefined
    : projection.providerThreads.find((candidate) => candidate.id === run.providerThreadId);
}

export function providerTurnForRun(
  projection: Pick<OrchestrationV2ThreadProjection, "providerTurns" | "attempts">,
  run: OrchestrationV2Run,
): OrchestrationV2ProviderTurn | undefined {
  if (run.activeAttemptId === null) {
    return undefined;
  }
  const latest = latestProviderTurnForAttempt(projection.providerTurns, run.activeAttemptId);
  if (latest !== undefined) {
    return latest;
  }
  const namedTurnId = projection.attempts.find(
    (candidate) => candidate.id === run.activeAttemptId,
  )?.providerTurnId;
  return namedTurnId === undefined || namedTurnId === null
    ? undefined
    : projection.providerTurns.find((turn) => turn.id === namedTurnId);
}

function contextSourcePointForRun(
  projection: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "providerThreads" | "providerTurns" | "attempts"
  >,
  run: OrchestrationV2Run,
): OrchestrationV2ContextSourcePoint {
  const providerThread = providerThreadForRun(projection, run);
  const providerTurn = providerTurnForRun(projection, run);
  return {
    threadId: projection.thread.id,
    runId: run.id,
    ...(run.checkpointId === null ? {} : { checkpointId: run.checkpointId }),
    ...(providerThread?.nativeThreadRef === null || providerThread?.nativeThreadRef === undefined
      ? {}
      : { providerThreadRef: providerThread.nativeThreadRef }),
    ...(providerTurn?.nativeTurnRef === null || providerTurn?.nativeTurnRef === undefined
      ? {}
      : { providerTurnRef: providerTurn.nativeTurnRef }),
  };
}

function pendingForkTransferForThread(
  projection: Pick<OrchestrationV2ThreadProjection, "contextTransfers" | "thread">,
): OrchestrationV2ContextTransfer | undefined {
  return projection.contextTransfers.find(
    (transfer) =>
      transfer.type === "fork" &&
      transfer.targetThreadId === projection.thread.id &&
      transfer.status === "pending",
  );
}

/** A fork transfer still pending when a fresh run starts would bring the parent's context back. */
function forkTransferSupersededEvent(
  transfer: OrchestrationV2ContextTransfer,
  runId: RunId,
  providerInstanceId: ProviderInstanceId,
  now: DateTime.Utc,
): Omit<OrchestrationV2DomainEvent, "id"> {
  return {
    type: "context-transfer.updated",
    threadId: transfer.targetThreadId,
    runId,
    providerInstanceId,
    occurredAt: now,
    payload: {
      ...transfer,
      status: "superseded",
      error: "Superseded by a fresh session.",
      updatedAt: now,
    },
  };
}

function pendingMergeBackTransfersForThread(
  projection: Pick<OrchestrationV2ThreadProjection, "contextTransfers" | "thread">,
): ReadonlyArray<OrchestrationV2ContextTransfer> {
  return projection.contextTransfers.filter(
    (transfer) =>
      transfer.type === "merge_back" &&
      transfer.targetThreadId === projection.thread.id &&
      transfer.status === "pending",
  );
}

function latestContextTransfer(
  transfers: ReadonlyArray<OrchestrationV2ContextTransfer>,
): OrchestrationV2ContextTransfer | undefined {
  return transfers.reduce<OrchestrationV2ContextTransfer | undefined>((latest, transfer) => {
    if (latest === undefined) {
      return transfer;
    }
    return DateTime.toEpochMillis(transfer.updatedAt) >= DateTime.toEpochMillis(latest.updatedAt)
      ? transfer
      : latest;
  }, undefined);
}

export function shouldPrepareLegacyImportHandoff(input: {
  readonly hasNativeHistory?: boolean;
  readonly hasCompletedRun: boolean;
  readonly historyOrigin: OrchestrationV2AppThread["historyOrigin"];
  readonly legacyImportItemCount: number;
}): boolean {
  return (
    input.historyOrigin === "v1_import" &&
    !input.hasNativeHistory &&
    !input.hasCompletedRun &&
    input.legacyImportItemCount > 0
  );
}

function appendContextHandoffId(
  handoffIds: OrchestrationV2ProviderThread["handoffIds"],
  handoffId: OrchestrationV2ContextHandoff["id"] | null,
): OrchestrationV2ProviderThread["handoffIds"] {
  return handoffId === null ? handoffIds : Array.from(new Set([...handoffIds, handoffId]));
}

/** The provider thread a message continues: the active one, unless a fresh-session schedule run started it or it predates the latest fresh start. */
function conversationProviderThread(
  projection: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "providerThreads" | "runs" | "turnItems"
  >,
): OrchestrationV2ProviderThread | undefined {
  const startedByScheduledFreshRun = (providerThread: OrchestrationV2ProviderThread) =>
    projection.runs.some(
      (run) =>
        run.ordinal === providerThread.firstRunOrdinal &&
        isScheduledFreshRun(run, projection.turnItems),
    );
  const active = projection.providerThreads.find(
    (candidate) => candidate.id === projection.thread.activeProviderThreadId,
  );
  if (active === undefined) return active;
  const boundary = contextBoundaryOrdinal(projection);
  // A pre-clear session that is still alive (background work) can become active again on its updates.
  if (!startedByScheduledFreshRun(active) && !providerThreadPredatesBoundary(active, boundary)) {
    return active;
  }
  return (
    projection.providerThreads
      .filter(
        (candidate) =>
          candidate.appThreadId === projection.thread.id &&
          candidate.ownerNodeId === null &&
          candidate.lastRunOrdinal !== null &&
          !providerThreadPredatesBoundary(candidate, boundary) &&
          !startedByScheduledFreshRun(candidate),
      )
      .toSorted((left, right) => (right.lastRunOrdinal ?? 0) - (left.lastRunOrdinal ?? 0))[0] ??
    active
  );
}

/** Wakes and fresh starts act on the active session; a message continues the conversation. */
function dispatchProviderThread(
  projection: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "providerThreads" | "runs" | "turnItems"
  >,
  message: Pick<OrchestrationV2ConversationMessage, "notification" | "delegatedCompletion">,
  freshContext: boolean,
): OrchestrationV2ProviderThread | undefined {
  return freshContext ||
    message.notification !== undefined ||
    message.delegatedCompletion !== undefined
    ? projection.providerThreads.find(
        (candidate) => candidate.id === projection.thread.activeProviderThreadId,
      )
    : conversationProviderThread(projection);
}

/** Threads with no started run (imported, or reserved by another queued run) never cross it. */
function providerThreadPredatesBoundary(
  providerThread: Pick<OrchestrationV2ProviderThread, "firstRunOrdinal">,
  boundary: number,
): boolean {
  return (
    boundary > 0 &&
    (providerThread.firstRunOrdinal === null || providerThread.firstRunOrdinal < boundary)
  );
}

/** A provider that hosts one native thread per session keeps the old conversation alive otherwise. */
function sessionsReleasedByFreshContext(
  projection: Pick<OrchestrationV2ThreadProjection, "providerSessions">,
  activeProviderThread: OrchestrationV2ProviderThread | undefined,
): ReadonlyArray<OrchestrationV2ProviderSession> {
  const sessionId = activeProviderThread?.providerSessionId ?? null;
  return projection.providerSessions.filter(
    (session) =>
      session.id === sessionId &&
      session.status !== "stopped" &&
      session.status !== "error" &&
      !session.capabilities.sessions.supportsMultipleProviderThreadsPerSession,
  );
}

const FRESH_CONTEXT_DETACH_REASON = "Started a fresh session.";

function uniqueSessions(
  sessions: ReadonlyArray<OrchestrationV2ProviderSession>,
): ReadonlyArray<OrchestrationV2ProviderSession> {
  return Array.from(new Map(sessions.map((session) => [session.id, session])).values());
}

function rootProviderThreadsForProvider(
  projection: Pick<
    OrchestrationV2ThreadProjection,
    "providerThreads" | "thread" | "runs" | "turnItems"
  >,
  providerInstanceId: ModelSelection["instanceId"],
): ReadonlyArray<OrchestrationV2ProviderThread> {
  const boundary = contextBoundaryOrdinal(projection);
  return projection.providerThreads
    .filter(
      (providerThread) =>
        providerThread.providerInstanceId === providerInstanceId &&
        providerThread.appThreadId === projection.thread.id &&
        providerThread.ownerNodeId === null &&
        !providerThreadPredatesBoundary(providerThread, boundary),
    )
    .toSorted(
      (left, right) =>
        (right.lastRunOrdinal ?? 0) - (left.lastRunOrdinal ?? 0) ||
        DateTime.toEpochMillis(right.updatedAt) - DateTime.toEpochMillis(left.updatedAt),
    );
}

function isHandoffSourceRun(run: OrchestrationV2Run): boolean {
  return (
    run.status === "completed" ||
    run.status === "failed" ||
    run.status === "interrupted" ||
    // A queued request cancelled before it started never reached any provider.
    (run.status === "cancelled" && run.startedAt !== null)
  );
}

function lastDeliveredRunForProviderThread(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "providerTurns">,
  providerThreadId: OrchestrationV2ProviderThread["id"],
): OrchestrationV2Run | undefined {
  return projection.runs.findLast(
    (run) =>
      isHandoffSourceRun(run) &&
      run.providerThreadId === providerThreadId &&
      (run.status === "completed" ||
        projection.providerTurns.some(
          (turn) => turn.runAttemptId === run.activeAttemptId && isDeliveredProviderTurn(turn),
        )),
  );
}

type DyingNativeSubagent = {
  readonly projection: Pick<OrchestrationV2ThreadProjection, "nodes" | "subagents" | "turnItems">;
  readonly subagent: Pick<
    Extract<OrchestrationV2TurnItem, { readonly type: "subagent" }>,
    "subagentId" | "origin" | "childThreadId" | "providerInstanceId"
  >;
};

const nativeSubagentRef = (subagent: OrchestrationV2Subagent): DyingNativeSubagent["subagent"] => ({
  subagentId: subagent.id,
  origin: subagent.origin,
  childThreadId: subagent.childThreadId,
  providerInstanceId: subagent.providerInstanceId,
});

const hasRunningDelegatedTasks = (subagents: ReadonlyArray<OrchestrationV2Subagent>) =>
  subagents.some(
    (task) =>
      task.origin === "app_owned" &&
      task.childThreadId !== null &&
      isOrchestrationV2WorkActive(task.status),
  );

// Carries the atomic tryAdmitStartRef decision from dispatchWithReceiptEffect through
// dispatchOnce and eventSink.commitCommand so draining checks and run commits never race.
class UpdateDrainAdmission extends Context.Reference<boolean | undefined>(
  "t3/orchestration-v2/UpdateDrainAdmission",
  { defaultValue: () => undefined },
) {}

const makeOrchestrator = Effect.fn("orchestrationV2.Orchestrator.layer")(function* () {
  const checkpointService = yield* CheckpointServiceV2;
  const commandPolicy = yield* CommandPolicyV2;
  const contextHandoffService = yield* ContextHandoffServiceV2;
  const eventSink = yield* EventSinkV2;
  const commandReceipts = yield* CommandReceiptStoreV2;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const taskFolderStore = yield* TaskFolderStore.TaskFolderStore;
  const worktreeSetupTracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
  const projectionStore = yield* ProjectionStoreV2;
  const effectOutbox = yield* EffectOutbox.EffectOutboxV2;
  const nextTurnItemOrdinal = (
    projection: Pick<OrchestrationV2ThreadProjection, "thread"> &
      Partial<Pick<OrchestrationV2ThreadProjection, "turnItems">>,
  ) =>
    projectionStore.getNextTurnItemOrdinal(projection.thread.id).pipe(
      Effect.mapError(
        (cause) => new OrchestratorProjectionError({ threadId: projection.thread.id, cause }),
      ),
      Effect.map((next) =>
        (projection.turnItems ?? []).reduce(
          (ordinal, item) => Math.max(ordinal, item.ordinal + 1),
          next,
        ),
      ),
    );

  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const providerAdapters = yield* ProviderAdapterRegistryV2;
  const continuationRequests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
  const providerSessions = yield* ProviderSessionManagerV2;
  const accountRouting = yield* Effect.serviceOption(AccountRouting);
  const providerSwitchService = yield* ProviderSwitchServiceV2;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const runtimePolicy = yield* RuntimePolicyV2;
  const providerRegistry = Option.getOrUndefined(
    yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry),
  );
  const autoDecisionRecord = Option.getOrUndefined(
    yield* Effect.serviceOption(AutoDecisionRecord.AutoDecisionRecord),
  );
  const recordRecoveryDecision = (input: {
    readonly threadId: ThreadId;
    readonly runId?: RunId | null;
    readonly demandId?: string | null;
    readonly detail: Readonly<Record<string, unknown>>;
  }) =>
    autoDecisionRecord === undefined
      ? Effect.void
      : autoDecisionRecord.record({ kind: "recovery_resume", ...input });
  const threadForkService = yield* ThreadForkServiceV2;
  const threadDispatch = yield* ThreadCommandExecutor.ThreadCommandExecutor;
  const messageIntake = yield* KeyedLock.make<ThreadId>();
  const updateDrain = yield* UpdateDrain;
  const isUpdateDraining = Effect.gen(function* () {
    const admitted = yield* UpdateDrainAdmission;
    return admitted === undefined ? yield* isDrainingRef(updateDrain) : !admitted;
  });
  // Read once: the policy is fixed for the server's life, and dispatch takes it as an input.
  const { managedPolicy } = serverSettings;
  const runtimeModeCeiling: RuntimeModeCeiling | undefined =
    managedPolicy?.limits?.maxRuntimeMode === undefined
      ? undefined
      : {
          organization: managedPolicy.organization,
          maxRuntimeMode: managedPolicy.limits.maxRuntimeMode,
        };

  /** The driver when this provider runs `/goal` natively, else undefined. */
  const goalDriverFor = Effect.fn("Orchestrator.goalDriverFor")(function* (
    command: Pick<OrchestrationV2ServerCommand, "commandId" | "type">,
    providerInstanceId: ProviderInstanceId,
  ) {
    const adapter = yield* providerAdapters.get(providerInstanceId).pipe(mapDispatchError(command));
    const { driver } = adapter;
    if (driver === "opencode" || driver === "antigravity") {
      const capabilities = yield* adapter.getCapabilities().pipe(mapDispatchError(command));
      return capabilities.turns.supportsNativeGoals === true ? driver : undefined;
    }
    return driver === "codex" || driver === "claudeAgent" ? driver : undefined;
  });

  /** Unsupported goal controls can become new objectives in native providers. */
  const ensureGoalCommandSupported = Effect.fn("Orchestrator.ensureGoalCommandSupported")(
    function* (
      command: Pick<OrchestrationV2ServerCommand, "commandId" | "type">,
      message: { readonly text: string; readonly attachments: ReadonlyArray<ChatAttachment> },
      providerInstanceId: ProviderInstanceId,
    ) {
      const goalCommand = parseGoalCommand(message);
      if (goalCommand === null || goalCommand.type === "set") return;
      const driver = yield* goalDriverFor(command, providerInstanceId);
      if (driver === "antigravity") {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause:
            "Antigravity accepts /goal followed by an objective. Interrupt the running turn, then ask Antigravity to stop the current goal.",
        });
      }
      if (goalCommand.type !== "pause" && goalCommand.type !== "resume") return;
      if (driver !== "claudeAgent") return;
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: "Claude goals cannot be paused or resumed. Send /goal clear to remove the goal.",
      });
    },
  );

  const mapDispatchError =
    (command: Pick<OrchestrationV2ServerCommand, "commandId" | "type">) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, OrchestratorDispatchError, R> =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new OrchestratorDispatchError({
              commandId: command.commandId,
              commandType: command.type,
              cause,
            }),
        ),
      );

  const mapDelegatedCompletionError = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.mapError(
        (cause) =>
          new OrchestratorDispatchError({
            commandId: CommandId.make("command:system:delegated-completion-delivery"),
            commandType: "delegated_task.completion-delivery",
            cause,
          }),
      ),
    );

  const providerSessionIdFor = (input: {
    readonly adapter: ProviderAdapter.ProviderAdapterV2["Service"];
    readonly providerInstanceId: ProviderInstanceId;
    readonly threadId: ThreadId;
    readonly thread: Pick<OrchestrationV2AppThread, "reviewAssignment">;
  }) =>
    input.adapter.getCapabilities().pipe(
      Effect.flatMap((capabilities) =>
        // A restricted reviewer runs in its own provider process, never in the instance's shared one.
        capabilities.sessions.supportsMultipleProviderThreadsPerSession &&
        input.thread.reviewAssignment === undefined
          ? Effect.succeed(
              idAllocator.derive.providerSession({
                providerInstanceId: input.providerInstanceId,
              }),
            )
          : idAllocator.allocate.providerSession({
              providerInstanceId: input.providerInstanceId,
              threadId: input.threadId,
            }),
      ),
    );

  const makeEvent =
    /* This helper runs for individual orchestration events; the enclosing operation owns the span. */
    Effect.fnUntraced(function* <Event extends OrchestrationV2DomainEvent>(
      command: OrchestrationV2ServerCommand,
      event: Omit<Event, "id">,
    ) {
      const eventId = yield* mapDispatchError(command)(idAllocator.allocate.event());
      return {
        ...event,
        id: eventId,
      } as Event;
    });

  const pendingQueuedProviderThread = (
    appThreadId: ThreadId,
    driver: OrchestrationV2ProviderThread["driver"],
    providerInstanceId: ProviderInstanceId,
    nativeThreadId: string,
    now: DateTime.Utc,
  ): OrchestrationV2ProviderThread => ({
    id: idAllocator.derive.providerThread({ driver, nativeThreadId }),
    driver,
    providerInstanceId,
    providerSessionId: null,
    appThreadId,
    ownerNodeId: null,
    nativeThreadRef: null,
    nativeConversationHeadRef: null,
    status: "not_loaded",
    firstRunOrdinal: null,
    lastRunOrdinal: null,
    handoffIds: [],
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
  });

  const emit =
    (events: Ref.Ref<Array<OrchestrationV2DomainEvent>>, command: OrchestrationV2ServerCommand) =>
    <Event extends OrchestrationV2DomainEvent>(event: Omit<Event, "id">) =>
      Effect.gen(function* () {
        const withId = yield* makeEvent(command, event);
        yield* Ref.update(events, (existing) => [...existing, withId]);
        return withId;
      });

  // Detaching kills background work running inside the provider process.
  // Probe even with an empty roster: Claude's native subagents never reach
  // pendingBackgroundTasks. Sessions shared across threads probe per thread.
  const sessionHasBackgroundWork = Effect.fn("Orchestrator.sessionHasBackgroundWork")(function* (
    detaching: OrchestrationV2ThreadProjection["providerSessions"][number],
    providerThreads: OrchestrationV2ThreadProjection["providerThreads"],
  ) {
    const session = yield* providerSessions
      .get(detaching.id)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isNone(session)) return false;
    const runtime = session.value;
    const probes =
      !detaching.capabilities.sessions.supportsMultipleProviderThreadsPerSession &&
      runtime.hasPendingBackgroundWork !== undefined
        ? [runtime.hasPendingBackgroundWork]
        : providerThreads.flatMap((providerThread) =>
            providerThread.providerSessionId === detaching.id &&
            runtime.hasPendingBackgroundWorkForThread !== undefined
              ? [runtime.hasPendingBackgroundWorkForThread(providerThread)]
              : [],
          );
    for (const probe of probes) {
      // A failed probe cannot confirm that the work ended.
      if (yield* probe.pipe(Effect.catchCause(() => Effect.succeed(true)))) return true;
    }
    return false;
  });

  // Runs in every command transaction; avoid reading thousands of finished leaf nodes.
  const readCommandProjection = (
    threadId: ThreadId,
    recent?: ProjectionRecordFilter["sinceLastCompaction"],
  ) =>
    projectionStore
      .getThreadRecords(
        threadId,
        [
          "runs",
          "attempts",
          "nodes",
          "subagents",
          "providerSessions",
          "providerThreads",
          "providerTurns",
          "runtimeRequests",
          "messages",
          "turnItems",
          "checkpointScopes",
          "contextTransfers",
        ],
        {
          turnItemTypes: ["user_message", "error"],
          messageRoles: ["user"],
          omitSettledLeafNodes: true,
          // Commands here read only undelivered or active tasks; a dispatcher thread keeps
          // thousands of delivered ones, each carrying its full prompt.
          omitSettledSubagents: true,
          // No command reads a settled task's node or its child's provider thread.
          omitSettledSubagentRecords: true,
          // Commands act on pending forks and merge-backs only; consumed ones stay unread.
          contextTransferStatuses: ["pending"],
          ...(recent === undefined ? {} : { sinceLastCompaction: recent }),
        },
      )
      .pipe(
        Effect.map((records): OrchestrationV2ThreadProjection => ({
          ...records,
          checkpoints: [],
          plans: [],
          contextHandoffs: [],
          visibleTurnItems: [],
          updatedAt: records.thread.updatedAt,
        })),
        Effect.flatMap(holdRunAwaitingCapture),
        Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })),
      );

  // Commands decide as if the latest run were still `waiting` until its turn-end capture commits:
  // the capture keeps the thread's effect lane, and steers and queued turns must line up behind it.
  const holdRunAwaitingCapture = Effect.fn("Orchestrator.holdRunAwaitingCapture")(function* (
    projection: OrchestrationV2ThreadProjection,
  ) {
    const latest = latestStartedRun(projection.runs);
    if (latest === undefined || !(yield* awaitsCheckpointCapture(latest))) return projection;
    return {
      ...projection,
      runs: projection.runs.map((run) =>
        run.id === latest.id ? { ...run, status: "waiting" as const, completedAt: null } : run,
      ),
    };
  });

  // Command reads omit settled tasks, but a completion notice counts its whole cohort.
  const notificationTasks = (
    threadId: ThreadId,
    message: Pick<OrchestrationV2ConversationMessage, "delegatedCompletion">,
    loaded: ReadonlyArray<OrchestrationV2Subagent>,
  ) =>
    message.delegatedCompletion === undefined
      ? Effect.succeed(loaded)
      : projectionStore
          .getThreadRecords(threadId, ["subagents"], {
            subagentRunIds: [message.delegatedCompletion.parentRunId],
          })
          .pipe(
            Effect.map((records) => records.subagents),
            Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })),
          );

  const readHandoffItems = (threadId: ThreadId, runIds?: ReadonlyArray<RunId | null>) =>
    projectionStore
      .getThreadRecords(
        threadId,
        ["turnItems"],
        runIds === undefined ? undefined : { turnItemRunIds: runIds },
      )
      .pipe(
        Effect.map((records) => records.turnItems),
        Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })),
      );

  const readInheritedItems = (thread: OrchestrationV2AppThread) =>
    readInheritedHandoffItems(projectionStore, thread).pipe(
      Effect.mapError((cause) => new OrchestratorProjectionError({ threadId: thread.id, cause })),
    );

  const selectPendingMergeBack = Effect.fn("Orchestrator.selectPendingMergeBack")(function* (
    commandId: CommandId,
    threadId: ThreadId,
    pendingMergeBackTransfers: ReadonlyArray<OrchestrationV2ContextTransfer>,
  ) {
    const sourceThreadIds = new Set(
      pendingMergeBackTransfers.map((transfer) => transfer.sourceThreadId),
    );
    if (sourceThreadIds.size > 1) {
      return yield* new OrchestratorDispatchError({
        commandId,
        commandType: "message.dispatch",
        cause: `Thread ${threadId} has pending merge-back transfers from multiple forks.`,
      });
    }
    const pendingMergeBackTransfer = latestContextTransfer(pendingMergeBackTransfers);
    const supersededMergeBackTransfers = pendingMergeBackTransfers.filter(
      (transfer) => transfer.id !== pendingMergeBackTransfer?.id,
    );
    return { pendingMergeBackTransfer, supersededMergeBackTransfers };
  });

  const preparePendingMergeBackHandoff = Effect.fn("Orchestrator.preparePendingMergeBackHandoff")(
    function* (input: {
      readonly commandId: CommandId;
      readonly threadId: ThreadId;
      readonly runId: RunId;
      readonly providerThreadId: OrchestrationV2ProviderThread["id"];
      readonly providerInstanceId: ProviderInstanceId;
      readonly capabilities: Parameters<
        typeof commandPolicy.ensureContextHandoff
      >[0]["capabilities"];
      readonly pendingMergeBackTransfer: OrchestrationV2ContextTransfer | undefined;
      readonly now: DateTime.Utc;
    }) {
      if (input.pendingMergeBackTransfer === undefined) {
        return {
          mergeBackSourceRun: null,
          mergeBackHandoff: null,
          mergeBackResolution: null,
        };
      }
      const transfer = input.pendingMergeBackTransfer;
      const sourceProjection = yield* projectionStore
        .getThreadRecords(transfer.sourceThreadId, [
          "runs",
          "attempts",
          "providerThreads",
          "providerTurns",
        ])
        .pipe(
          Effect.mapError(
            (cause) =>
              new OrchestratorProjectionError({
                threadId: transfer.sourceThreadId,
                cause,
              }),
          ),
        );
      const mergeBackSourceRun =
        transfer.sourcePoint.runId === undefined
          ? null
          : (sourceProjection.runs.find(
              (candidate) => candidate.id === transfer.sourcePoint.runId,
            ) ?? null);
      if (mergeBackSourceRun === null) {
        return yield* new OrchestratorDispatchError({
          commandId: input.commandId,
          commandType: "message.dispatch",
          cause: `Pending merge-back transfer ${transfer.id} has no resolvable source run.`,
        });
      }
      const sourceProviderThread = providerThreadForRun(sourceProjection, mergeBackSourceRun);
      if (sourceProviderThread === undefined) {
        return yield* new OrchestratorDispatchError({
          commandId: input.commandId,
          commandType: "message.dispatch",
          cause: `Pending merge-back transfer ${transfer.id} has no resolvable source provider thread.`,
        });
      }
      yield* commandPolicy.ensureContextHandoff({
        commandId: input.commandId,
        threadId: input.threadId,
        providerInstanceId: input.providerInstanceId,
        capabilities: input.capabilities,
        strategy: "fork_delta_context",
      });
      const sourceRuns = sourceProjection.runs.filter(
        (run) => run.ordinal <= mergeBackSourceRun.ordinal,
      );
      const rawItems = yield* readHandoffItems(
        sourceProjection.thread.id,
        sourceRuns.map((run) => run.id),
      );
      const { turnItems } = turnItemsSinceContextBoundary({
        runs: sourceRuns,
        turnItems: rawItems,
      });
      const deltaItems = visibleConversationItems(sourceProjection, turnItems);
      const mergeBackHandoff = yield* contextHandoffService
        .prepareForkDelta({
          sourceThreadId: transfer.sourceThreadId,
          targetThreadId: input.threadId,
          targetRunId: input.runId,
          transferId: transfer.id,
          fromProviderThreadIds: [sourceProviderThread.id],
          toProviderThreadId: input.providerThreadId,
          fromProviderInstanceId: mergeBackSourceRun.providerInstanceId,
          toProviderInstanceId: input.providerInstanceId,
          coveredRunOrdinals: visibleDeltaRunOrdinals(sourceProjection, deltaItems),
          deltaItems,
          createdAt: input.now,
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new OrchestratorDispatchError({
                commandId: input.commandId,
                commandType: "message.dispatch",
                cause,
              }),
          ),
        );
      const mergeBackResolution: OrchestrationV2ContextTransferResolution = {
        strategy: "fork_delta_context",
        contextHandoffId: mergeBackHandoff.id,
      };
      return { mergeBackSourceRun, mergeBackHandoff, mergeBackResolution };
    },
  );

  const mergeBackConsumptionEvents = (input: {
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly providerInstanceId: ProviderInstanceId;
    readonly now: DateTime.Utc;
    readonly pendingMergeBackTransfer: OrchestrationV2ContextTransfer | undefined;
    readonly supersededMergeBackTransfers: ReadonlyArray<OrchestrationV2ContextTransfer>;
    readonly mergeBackHandoff: OrchestrationV2ContextHandoff | null;
    readonly mergeBackResolution: OrchestrationV2ContextTransferResolution | null;
  }): ReadonlyArray<Omit<OrchestrationV2DomainEvent, "id">> => [
    ...(input.mergeBackHandoff === null
      ? []
      : [
          {
            type: "context-handoff.updated" as const,
            threadId: input.threadId,
            runId: input.runId,
            providerInstanceId: input.providerInstanceId,
            occurredAt: input.now,
            payload: input.mergeBackHandoff,
          },
        ]),
    ...input.supersededMergeBackTransfers.map((supersededTransfer) => ({
      type: "context-transfer.updated" as const,
      threadId: input.threadId,
      runId: input.runId,
      providerInstanceId: input.providerInstanceId,
      occurredAt: input.now,
      payload: {
        ...supersededTransfer,
        status: "superseded" as const,
        error:
          input.pendingMergeBackTransfer === undefined
            ? "Superseded while consuming merge-back transfer."
            : `Superseded by merge-back transfer ${input.pendingMergeBackTransfer.id}.`,
        updatedAt: input.now,
      },
    })),
    ...(input.pendingMergeBackTransfer === undefined || input.mergeBackResolution === null
      ? []
      : [
          {
            type: "context-transfer.updated" as const,
            threadId: input.threadId,
            runId: input.runId,
            providerInstanceId: input.providerInstanceId,
            occurredAt: input.now,
            payload: {
              ...input.pendingMergeBackTransfer,
              targetProviderInstanceId: input.providerInstanceId,
              targetRunId: input.runId,
              status: "consumed" as const,
              resolution: input.mergeBackResolution,
              error: null,
              updatedAt: input.now,
              consumedAt: input.now,
            },
          },
        ]),
  ];

  /** Includes tombstones, which still reserve their id. */
  const findThread = (threadId: ThreadId) =>
    projectionStore
      .findThread(threadId)
      .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));

  /** Side chats live inside their parent, so deleting or archiving the parent takes them too. */
  const liveSideChatIds = Effect.fn("Orchestrator.liveSideChatIds")(
    function* (threadId: ThreadId) {
      const { contextTransfers } = yield* projectionStore
        .getThreadRecords(threadId, ["contextTransfers"])
        .pipe(
          Effect.catchTags({
            ProjectionStoreThreadNotFoundError: () => Effect.succeed({ contextTransfers: [] }),
          }),
        );
      const sideChatIds: Array<ThreadId> = [];
      for (const transfer of contextTransfers) {
        if (transfer.type !== "fork" || transfer.sourceThreadId !== threadId) continue;
        const child = yield* projectionStore.findThread(transfer.targetThreadId);
        if (child?.lineage.sideChat === true && child.deletedAt === null) {
          sideChatIds.push(child.id);
        }
      }
      return sideChatIds;
    },
    (effect, threadId) =>
      effect.pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause }))),
  );

  const getProjectionWithPendingEvents =
    /* This helper runs for individual orchestration events; the enclosing operation owns the span. */
    Effect.fnUntraced(function* (
      threadId: ThreadId,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
      recent?: ProjectionRecordFilter["sinceLastCompaction"],
    ) {
      const pending = (yield* Ref.get(events)).filter((event) => event.threadId === threadId);
      const created = pending.find(
        (
          event,
        ): event is Extract<OrchestrationV2DomainEvent, { readonly type: "thread.created" }> =>
          event.type === "thread.created",
      );
      // A thread created here has no stored row: create and fork refuse used ids, delegation derives a fresh one.
      let projection: OrchestrationV2ThreadProjection;
      if (created === undefined) {
        projection = yield* readCommandProjection(threadId, recent);
      } else {
        projection = emptyProjection(created);
      }

      for (const event of pending) {
        if (event.type === "thread.created" && projection.thread.id === event.payload.id) {
          projection = { ...projection, thread: event.payload, updatedAt: event.occurredAt };
          continue;
        }
        projection = applyToProjection(projection, event);
      }
      return projection;
    });

  const retargetQueuedMessages = Effect.fn("Orchestrator.retargetQueuedMessages")(function* ({
    command,
    events,
    runs,
    selection,
    providerThreadId,
    now,
  }: {
    readonly command: Extract<
      OrchestrationV2ServerCommand,
      { readonly type: "message.dispatch" | "provider.switch" }
    >;
    readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
    readonly runs: ReadonlyArray<OrchestrationV2Run>;
    readonly selection: ModelSelection;
    readonly providerThreadId: OrchestrationV2Run["providerThreadId"];
    readonly now: DateTime.Utc;
  }) {
    const { sent } = yield* partitionQueuedRuns(command, runs);
    if (sent.length === 0) return;
    const emitEvent = emit(events, command);
    let targetId = providerThreadId;
    if (targetId === null) {
      const adapter = yield* providerAdapters
        .get(selection.instanceId)
        .pipe(mapDispatchError(command));
      const target = pendingQueuedProviderThread(
        command.threadId,
        adapter.driver,
        selection.instanceId,
        `pending:queue-switch:${command.commandId}`,
        now,
      );
      yield* emitEvent({
        type: "provider-thread.updated",
        threadId: command.threadId,
        providerInstanceId: selection.instanceId,
        occurredAt: now,
        payload: target,
      });
      targetId = target.id;
    }
    for (const run of sent) {
      yield* emitEvent({
        type: "run.updated",
        threadId: command.threadId,
        runId: run.id,
        providerInstanceId: selection.instanceId,
        occurredAt: now,
        payload: {
          ...run,
          providerInstanceId: selection.instanceId,
          modelSelection: selection,
          providerThreadId: targetId,
        },
      });
    }
  });

  const makeSystemEvent =
    /* This helper runs for individual orchestration events; the enclosing operation owns the span. */
    Effect.fnUntraced(function* <Event extends OrchestrationV2DomainEvent>(
      event: Omit<Event, "id">,
    ) {
      const eventId = yield* idAllocator.allocate.event();
      return {
        ...event,
        id: eventId,
      } as Event;
    });

  const writeSystemEvents =
    /* This helper runs for individual orchestration events; the enclosing operation owns the span. */
    Effect.fnUntraced(function* (
      events: ReadonlyArray<Omit<OrchestrationV2DomainEvent, "id">>,
      effects: ReadonlyArray<PendingOrchestrationEffectV2> = [],
      commandId?: CommandId,
    ) {
      const withIds = yield* Effect.forEach(events, (event) => makeSystemEvent(event));
      yield* eventSink.writeWithEffects({
        events: withIds,
        effects,
        ...(commandId === undefined ? {} : { commandId }),
      });
    });

  const delegatedCompletionUpdated = (
    run: OrchestrationV2Run,
    delegatedCompletion: OrchestrationV2DelegatedCompletionCohort,
    occurredAt: DateTime.Utc,
  ) => ({
    type: "run.delegated-completion-updated" as const,
    threadId: run.threadId,
    runId: run.id,
    ...(run.rootNodeId === null ? {} : { nodeId: run.rootNodeId }),
    providerInstanceId: run.providerInstanceId,
    occurredAt,
    payload: { runId: run.id, delegatedCompletion },
  });

  const completionDeliveryRun = (
    projection: Pick<OrchestrationV2ThreadProjection, "messages" | "runs">,
    delivery: OrchestrationV2DelegatedCompletionDelivery | null | undefined,
  ) => {
    if (delivery == null) return undefined;
    const message = projection.messages.find((candidate) => candidate.id === delivery.messageId);
    return projection.runs.find((candidate) => candidate.id === message?.runId);
  };

  const completionDeliveryMessage = (
    projection: Pick<OrchestrationV2ThreadProjection, "messages">,
    delivery: OrchestrationV2DelegatedCompletionDelivery | null | undefined,
  ) =>
    delivery === null || delivery === undefined
      ? undefined
      : projection.messages.find((candidate) => candidate.id === delivery.messageId);

  const isUnobservedAcknowledgement = (
    command: OrchestrationV2ServerCommand,
  ): command is Extract<
    OrchestrationV2ServerCommand,
    { readonly type: "delegated_task.completion-delivery.acknowledge" }
  > & { readonly observedByRunId: null } =>
    command.type === "delegated_task.completion-delivery.acknowledge" &&
    command.observedByRunId === null;

  /** Parent cohort and wake message events that commit a planDelegatedCompletionDelivery result. */
  const delegatedCompletionPlanEvents = (
    threadId: ThreadId,
    plan: {
      readonly cohortUpdate:
        | {
            readonly run: OrchestrationV2Run;
            readonly cohort: OrchestrationV2DelegatedCompletionCohort;
          }
        | undefined;
      readonly message: OrchestrationV2ThreadProjection["messages"][number] | undefined;
    },
    threadProviderInstanceId: ProviderInstanceId,
    occurredAt: DateTime.Utc,
  ): ReadonlyArray<Omit<OrchestrationV2DomainEvent, "id">> => [
    ...(plan.cohortUpdate === undefined
      ? []
      : [delegatedCompletionUpdated(plan.cohortUpdate.run, plan.cohortUpdate.cohort, occurredAt)]),
    ...(plan.message === undefined
      ? []
      : [
          {
            type: "message.updated" as const,
            threadId,
            ...(plan.message.runId === null ? {} : { runId: plan.message.runId }),
            ...(plan.message.nodeId === null ? {} : { nodeId: plan.message.nodeId }),
            providerInstanceId:
              plan.cohortUpdate?.run.providerInstanceId ?? threadProviderInstanceId,
            occurredAt,
            payload: plan.message,
          },
        ]),
  ];

  /** The parent records `planDelegatedCompletionDelivery` reads for one task: its run, and the queued wake's message, run and tasks. */
  const readDelegatedCompletionPlanRecords =
    /* The delegated task operation that calls this owns the span. */
    Effect.fnUntraced(function* (parentThreadId: ThreadId, task: OrchestrationV2Subagent) {
      const {
        thread,
        runs: [parentRun],
      } = yield* projectionStore.getThreadRecords(parentThreadId, ["runs"], {
        runIds: task.runId === null ? [] : [task.runId],
      });
      const delivery = parentRun?.delegatedCompletion?.delivery;
      if (delivery == null) return { thread, parentRun, runs: [], messages: [], subagents: [] };
      const { messages } = yield* projectionStore.getThreadRecords(parentThreadId, ["messages"], {
        messageIds: [delivery.messageId],
        messageRoles: ["user"],
      });
      const deliveryRunId = messages[0]?.runId;
      const { runs, subagents } = yield* projectionStore.getThreadRecords(
        parentThreadId,
        ["runs", "subagents"],
        {
          runIds: deliveryRunId == null ? [] : [deliveryRunId],
          subagentIds: [...delivery.taskIds, task.id],
        },
      );
      return { thread, parentRun, runs, messages, subagents };
    });

  const offerDelegatedCompletionDelivery =
    /* This helper runs for individual orchestration events; the enclosing operation owns the span. */
    Effect.fnUntraced(function* (threadId: ThreadId, parentRunId: RunId) {
      const controls = yield* projectionStore.getThreadRecords(threadId, ["runs"], {
        runIds: [parentRunId],
      });
      const parentRun = controls.runs[0];
      const cohort = parentRun?.delegatedCompletion;
      const delivery = cohort?.delivery;
      if (
        parentRun === undefined ||
        cohort?.disposition !== "open" ||
        delivery == null ||
        delivery.taskIds.length === 0 ||
        controls.thread.archivedAt !== null ||
        controls.thread.deletedAt !== null
      )
        return;
      const messages = yield* projectionStore.getThreadRecords(threadId, ["messages"], {
        messageIds: [delivery.messageId],
      });
      const message = messages.messages[0];
      if (message !== undefined) {
        if (message.delegatedCompletion === undefined || message.runId === null) return;
        const runs = yield* projectionStore.getThreadRecords(threadId, ["runs"], {
          runIds: [message.runId],
        });
        const run = runs.runs[0];
        const turns = yield* projectionStore.getThreadRecords(threadId, ["providerTurns"], {
          providerTurnAttemptIds: run?.activeAttemptId == null ? [] : [run.activeAttemptId],
        });
        if (!isUndeliveredMailboxSteer({ ...messages, ...runs, ...turns }, delivery.messageId))
          return;
      }
      const projection = yield* projectionStore.getThreadRecords(threadId, ["providerThreads"], {
        providerThreadIds: parentRun.providerThreadId === null ? [] : [parentRun.providerThreadId],
      });
      const providerThread =
        parentRun.providerThreadId === null
          ? undefined
          : projection.providerThreads.find(
              (candidate) => candidate.id === parentRun.providerThreadId,
            );
      if (providerThread === undefined) {
        return;
      }
      // Hold fresh turns on idle threads while draining; the open delivery stays durable in SQLite
      // and is re-offered automatically when drain clears or on post-restart startup.
      if (yield* isDrainingRef(updateDrain)) {
        // Only the thread's active runs, so a long thread's history stays unread.
        const { runs: activeRuns } = yield* projectionStore.getThreadRecords(threadId, ["runs"], {
          runStatuses: ["preparing", "starting", "running", "waiting"],
        });
        if (!activeRuns.some(isActiveRun)) return;
      }
      yield* continuationRequests.offer({
        threadId,
        providerThreadId: providerThread.id,
        driver: providerThread.driver,
        detail: null,
        delivery: "message_text",
        delegatedCompletion: {
          parentRunId,
          generation: delivery.generation,
          messageId: delivery.messageId,
        },
      });
    });

  const offerDelegatedCompletionDeliveries =
    /* This helper runs for individual orchestration events; the enclosing operation owns the span. */
    Effect.fnUntraced(function* (threadId: ThreadId) {
      const projection = yield* projectionStore.getThreadRecords(threadId, ["runs"]);
      for (const run of projection.runs) {
        if (
          run.delegatedCompletion?.delivery !== undefined &&
          run.delegatedCompletion.delivery !== null
        ) {
          yield* offerDelegatedCompletionDelivery(threadId, run.id);
        }
      }
    });

  const offerChildTaskDeliveries =
    /* This helper runs for individual orchestration events; the enclosing operation owns the span. */
    Effect.fnUntraced(function* (parentThreadId: ThreadId, childThreadId: ThreadId) {
      // A task's wake lives on the run that requested it; the parent's other wakes are not this child's.
      const { subagents } = yield* projectionStore.getThreadRecords(parentThreadId, ["subagents"], {
        subagentChildThreadIds: [childThreadId],
      });
      const parentRunIds = new Set(
        subagents.flatMap((task) =>
          task.childThreadId === childThreadId && task.runId !== null ? [task.runId] : [],
        ),
      );
      for (const parentRunId of parentRunIds) {
        yield* offerDelegatedCompletionDelivery(parentThreadId, parentRunId);
      }
    });

  /** Marks a wake the provider received delivered and reserves the next one for pending siblings. */
  const acceptDelegatedCompletionDelivery = Effect.fn(
    "Orchestrator.acceptDelegatedCompletionDelivery",
  )(function* (input: {
    readonly command: OrchestrationV2ServerCommand;
    readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
    readonly projection: Pick<
      OrchestrationV2ThreadProjection,
      "thread" | "runs" | "messages" | "subagents"
    >;
    readonly messageId: OrchestrationV2ConversationMessage["id"];
    readonly now: DateTime.Utc;
  }) {
    const { projection, now } = input;
    const message = projection.messages.find((row) => row.id === input.messageId);
    const ownership = message?.delegatedCompletion;
    const parentRun = projection.runs.find((run) => run.id === ownership?.parentRunId);
    const cohort = parentRun?.delegatedCompletion;
    const delivery = cohort?.delivery;
    if (
      parentRun === undefined ||
      cohort === undefined ||
      cohort.disposition !== "open" ||
      delivery == null ||
      delivery.messageId !== input.messageId ||
      delivery.generation !== ownership?.generation
    ) {
      return undefined;
    }
    const threadId = projection.thread.id;
    const parentIsLive = hasLiveRun({ runs: [parentRun] });
    const pendingTaskIds =
      projection.thread.archivedAt === null && projection.thread.deletedAt === null
        ? projection.subagents
            .filter(
              (task) =>
                task.origin === "app_owned" &&
                task.runId === parentRun.id &&
                task.completionDelivery?.state === "pending" &&
                isTerminalDelegatedTaskStatus(task.status) &&
                (!parentIsLive || task.completionWake === "always"),
            )
            .map((task) => task.id)
        : [];
    const nextDelivery =
      pendingTaskIds.length === 0
        ? null
        : {
            generation: cohort.nextGeneration,
            messageId: yield* mapDelegatedCompletionError(
              idAllocator.allocate.message({
                threadId,
                ordinal:
                  (yield* mapDelegatedCompletionError(projectionStore.getMessageCount(threadId))) +
                  1,
              }),
            ),
            taskIds: pendingTaskIds,
          };
    const emitEvent = emit(input.events, input.command);
    const acceptedIds = new Set(delivery.taskIds);
    const pendingIds = new Set(pendingTaskIds);
    for (const task of projection.subagents) {
      const state = pendingIds.has(task.id)
        ? "claimed"
        : acceptedIds.has(task.id) && task.completionDelivery?.state === "claimed"
          ? "delivered"
          : undefined;
      if (state === undefined) continue;
      yield* emitEvent({
        type: "subagent.updated",
        threadId,
        runId: parentRun.id,
        nodeId: task.id,
        driver: task.driver,
        providerInstanceId: task.providerInstanceId,
        occurredAt: now,
        payload: { ...task, completionDelivery: { state, observedByRunId: null }, updatedAt: now },
      });
    }
    yield* emitEvent(
      delegatedCompletionUpdated(
        parentRun,
        {
          ...cohort,
          nextGeneration: cohort.nextGeneration + (nextDelivery === null ? 0 : 1),
          delivery: nextDelivery,
        },
        now,
      ),
    );
    return parentRun.id;
  });

  const emitQueuedRunCancellation = Effect.fn("Orchestrator.emitQueuedRunCancellation")(
    function* (input: {
      readonly command: OrchestrationV2ServerCommand;
      readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
      readonly projection: Pick<OrchestrationV2ThreadProjection, "nodes" | "attempts">;
      readonly run: OrchestrationV2Run;
      readonly now: DateTime.Utc;
    }) {
      const emitEvent = emit(input.events, input.command);
      for (const event of queuedRunCancellationEvents(
        input.projection,
        withQueueHold(input.run, false),
        input.now,
      )) {
        yield* emitEvent(event);
      }
    },
  );

  const failQueuedRunStart = Effect.fn("Orchestrator.failQueuedRunStart")(function* (
    threadId: ThreadId,
    cause: unknown,
    queuedRunId?: RunId,
    admitRepoCapRun?: boolean,
  ) {
    const projection = yield* projectionStore.getThreadRecords(
      threadId,
      ["runs", "nodes", "attempts", "providerThreads", "turnItems", "messages"],
      { turnItemTypes: ["user_message"], messageRoles: ["user"] },
    );
    const queuedRun =
      queuedRunId === undefined
        ? admitRepoCapRun === true
          ? nextRepoCapQueuedRun(projection)
          : nextQueuedRun(projection)
        : projection.runs.find((run) => run.id === queuedRunId && run.status === "queued");
    if (queuedRun === undefined) return;
    // A steer that fell back to the queue keeps its user item, hidden while the
    // run is queued. Republish it before the failure so clients whose bounded
    // snapshot omitted it can show the prompt beside the error.
    const retainedUserItems = projection.turnItems.filter(
      (item) => item.type === "user_message" && item.runId === queuedRun.id,
    );
    const now = yield* DateTime.now;
    const rootNode = projection.nodes.find((node) => node.id === queuedRun.rootNodeId);
    const attempt = projection.attempts.find((entry) => entry.id === queuedRun.activeAttemptId);
    const providerThread = projection.providerThreads.find(
      (entry) => entry.id === queuedRun.providerThreadId,
    );
    const handoffUnsupported =
      typeof cause === "object" &&
      cause !== null &&
      "_tag" in cause &&
      cause._tag === "CommandPolicyCapabilityUnsupportedError";
    const failureCause =
      typeof cause === "object" &&
      cause !== null &&
      "_tag" in cause &&
      cause._tag === "OrchestratorDispatchError" &&
      "cause" in cause
        ? cause.cause
        : cause;
    const failure = makeProviderFailure({
      cause: failureCause,
      code: handoffUnsupported ? "context_handoff_unsupported" : "queued_start_failed",
      class: handoffUnsupported ? "validation_error" : "unknown",
    });
    yield* writeSystemEvents([
      ...retainedUserItems.map((item) => ({
        type: "turn-item.updated" as const,
        threadId,
        runId: queuedRun.id,
        ...(rootNode === undefined ? {} : { nodeId: rootNode.id }),
        providerInstanceId: queuedRun.providerInstanceId,
        occurredAt: now,
        payload: { ...item, status: "failed" as const, completedAt: now, updatedAt: now },
      })),
      ...(attempt !== undefined && rootNode !== undefined
        ? [
            {
              type: "run-attempt.updated" as const,
              threadId,
              runId: queuedRun.id,
              nodeId: rootNode.id,
              providerInstanceId: queuedRun.providerInstanceId,
              occurredAt: now,
              payload: { ...attempt, status: "failed" as const, completedAt: now },
            },
          ]
        : []),
      ...(rootNode === undefined
        ? []
        : [
            {
              type: "node.updated" as const,
              threadId,
              runId: queuedRun.id,
              nodeId: rootNode.id,
              providerInstanceId: queuedRun.providerInstanceId,
              occurredAt: now,
              payload: { ...rootNode, status: "failed" as const, completedAt: now },
            },
          ]),
      ...(rootNode === undefined || providerThread === undefined
        ? []
        : [
            {
              type: "turn-item.updated" as const,
              threadId,
              runId: queuedRun.id,
              nodeId: rootNode.id,
              providerInstanceId: queuedRun.providerInstanceId,
              occurredAt: now,
              payload: {
                id: idAllocator.derive.turnItemFromProviderItem({
                  driver: providerThread.driver,
                  nativeItemId: `queued-start-failure:${queuedRun.id}`,
                }),
                threadId,
                runId: queuedRun.id,
                nodeId: rootNode.id,
                providerThreadId: providerThread.id,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: yield* nextTurnItemOrdinal(projection),
                status: "failed" as const,
                title: "Queued provider could not start",
                startedAt: now,
                completedAt: now,
                updatedAt: now,
                type: "error" as const,
                failure,
              },
            },
          ]),
      {
        type: "run.updated",
        threadId,
        runId: queuedRun.id,
        ...(rootNode === undefined ? {} : { nodeId: rootNode.id }),
        providerInstanceId: queuedRun.providerInstanceId,
        occurredAt: now,
        payload: {
          ...(queuedRun.queueHeldByRepoCap === true ? withQueueHold(queuedRun, false) : queuedRun),
          status: "failed",
          queuePosition: null,
          completedAt: now,
        },
      },
    ]);
  });

  const isStaleQuestionWake = Effect.fn("Orchestrator.isStaleQuestionWake")(function* (
    projection: Pick<OrchestrationV2ThreadProjection, "thread" | "subagents">,
    messageId: MessageId,
    notification: OrchestrationV2ThreadProjection["messages"][number]["notification"],
  ) {
    if (notification?.source.kind !== "delegated_task" || notification.outcome !== "updated")
      return false;
    const source = notification.source;
    const threadId = projection.thread.id;
    const task =
      projection.subagents.find((candidate) => source.taskIds.includes(candidate.id)) ??
      // Command projections omit settled tasks whose result was already handed over.
      (yield* projectionStore
        .getThreadRecords(threadId, ["subagents"], { subagentIds: source.taskIds })
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause }))))
        .subagents[0];
    // An unknown task gives no evidence the question is obsolete.
    if (task === undefined) return false;
    const childThreadId = task.childThreadId;
    if (
      childThreadId === null ||
      ["completed", "failed", "cancelled", "interrupted"].includes(task.status)
    )
      return true;
    const child = yield* projectionStore
      .getThreadRecords(childThreadId, ["runtimeRequests"])
      .pipe(
        Effect.mapError(
          (cause) => new OrchestratorProjectionError({ threadId: childThreadId, cause }),
        ),
      );
    return !child.runtimeRequests.some(
      (request) =>
        request.kind === "user_input" &&
        request.status === "pending" &&
        messageId === `message:delegated-task-question:${threadId}:${request.id}`,
    );
  });

  const cancelStaleQuestionWakes = Effect.fn("Orchestrator.cancelStaleQuestionWakes")(function* (
    projection: OrchestrationV2ThreadProjection,
  ) {
    const events = yield* Ref.make<Array<OrchestrationV2DomainEvent>>([]);
    for (const run of projection.runs) {
      if (run.status !== "queued") continue;
      const message = projection.messages.find((candidate) => candidate.id === run.userMessageId);
      if (
        message === undefined ||
        !(yield* isStaleQuestionWake(projection, message.id, message.notification).pipe(
          // A child thread read must not fail the parent's unrelated next queued run.
          Effect.catchTags({
            OrchestratorProjectionError: (cause) =>
              Effect.logWarning("Failed to check a queued task question wake", {
                runId: run.id,
                cause,
              }).pipe(Effect.as(false)),
          }),
        ))
      )
        continue;
      yield* emitQueuedRunCancellation({
        command: {
          type: "queued-run.cancel",
          commandId: CommandId.make(`command:system:stale-question:${run.id}`),
          threadId: projection.thread.id,
          runId: run.id,
        },
        events,
        projection,
        run,
        now: yield* DateTime.now,
      });
    }
    const cancellations = yield* Ref.get(events);
    if (cancellations.length === 0) return false;
    yield* writeSystemEvents(cancellations);
    return true;
  });

  const startNextQueuedRunOnce = Effect.fn("Orchestrator.startNextQueuedRun")(function* (
    threadId: ThreadId,
    options?: {
      readonly failedRunId?: RunId;
      readonly endedRunId?: RunId;
      readonly queuedRunId?: RunId;
      /** Treat the latest executed run as the one that just ended, as its run-end handler would. */
      readonly latestRunEnded?: boolean;
      readonly userStarted?: boolean;
      readonly admitRepoCapRun?: boolean;
      readonly onUpdateDrainRefused?: () => void;
      readonly onAdmitted?: () => void;
    },
  ) {
    let selectedRunId: RunId | undefined = options?.queuedRunId;
    return yield* Effect.scoped(
      Effect.gen(function* () {
        if (
          options?.admitRepoCapRun !== true &&
          !(yield* projectionStore.canStartQueuedRun(threadId))
        )
          return;
        let projection = yield* readCommandProjection(threadId);
        if (
          projection.thread.archivedAt !== null ||
          projection.thread.deletedAt !== null ||
          projection.runs.some(isActiveRun)
        ) {
          return;
        }

        if (yield* cancelStaleQuestionWakes(projection)) {
          projection = yield* readCommandProjection(threadId);
        }
        let storedQueuedRun =
          options?.queuedRunId === undefined
            ? options?.admitRepoCapRun === true
              ? nextRepoCapQueuedRun(projection)
              : nextQueuedRun(projection)
            : projection.runs.find(
                (run) =>
                  run.id === options.queuedRunId &&
                  run.status === "queued" &&
                  (options.admitRepoCapRun === true
                    ? run.queueHeldByRepoCap === true
                    : run.queueHeld !== true),
              );
        while (
          storedQueuedRun !== undefined &&
          isStalePullRequestWatchWake(projection, storedQueuedRun)
        ) {
          yield* writeSystemEvents(
            queuedRunCancellationEvents(
              projection,
              withQueueHold(storedQueuedRun, false),
              yield* DateTime.now,
            ),
            [],
            CommandId.make(`command:system:stale_pull_request_watch:${storedQueuedRun.id}`),
          );
          projection = yield* readCommandProjection(threadId);
          storedQueuedRun =
            options?.admitRepoCapRun === true ? undefined : nextQueuedRun(projection);
        }
        // A wake that outlived some of its pull requests tells only the current ones.
        const currentWake =
          storedQueuedRun === undefined
            ? undefined
            : currentPullRequestWatchWake(projection, storedQueuedRun);
        if (storedQueuedRun !== undefined && currentWake !== undefined) {
          const now = yield* DateTime.now;
          yield* writeSystemEvents([
            {
              type: "message.updated",
              threadId,
              runId: storedQueuedRun.id,
              ...(storedQueuedRun.rootNodeId === null
                ? {}
                : { nodeId: storedQueuedRun.rootNodeId }),
              providerInstanceId: storedQueuedRun.providerInstanceId,
              occurredAt: now,
              payload: { ...currentWake, updatedAt: now },
            },
          ]);
          const runId = storedQueuedRun.id;
          projection = yield* readCommandProjection(threadId);
          storedQueuedRun = projection.runs.find((run) => run.id === runId);
        }
        if (storedQueuedRun === undefined) {
          return;
        }
        selectedRunId = storedQueuedRun.id;
        const storedMessage = projection.messages.find(
          (candidate) => candidate.id === storedQueuedRun.userMessageId,
        );
        if (
          !(yield* tryAdmitStartRef(
            updateDrain,
            storedMessage === undefined ? "automatic" : drainStartedBy(storedMessage),
          ))
        ) {
          if (storedMessage === undefined || !isBufferedProviderNotification(storedMessage)) {
            options?.onUpdateDrainRefused?.();
            if (
              storedQueuedRun.queueHeld !== true &&
              storedQueuedRun.queueHeldByUpdateDrain !== true
            ) {
              const now = yield* DateTime.now;
              yield* writeSystemEvents([
                {
                  type: "run.updated",
                  threadId,
                  runId: storedQueuedRun.id,
                  providerInstanceId: storedQueuedRun.providerInstanceId,
                  occurredAt: now,
                  payload: { ...storedQueuedRun, queueHeldByUpdateDrain: true },
                },
              ]);
            }
            return;
          }
        }
        const withQueuedModel = (run: OrchestrationV2Run) => {
          const message = projection.messages.find(
            (candidate) => candidate.id === run.userMessageId,
          );
          const modelSelection = queuedRunModelSelection(projection, run);
          if (
            run.autoRoute !== undefined &&
            ((followsCurrentConversation(message) && !threadIsAuto(projection.thread)) ||
              !modelSelectionsEqual(run.autoRoute.selection, modelSelection))
          ) {
            const { autoRoute: _superseded, ...withoutAutoRoute } = run;
            return {
              ...withoutAutoRoute,
              modelSelection,
              providerInstanceId: modelSelection.instanceId,
            };
          }
          return { ...run, modelSelection, providerInstanceId: modelSelection.instanceId };
        };
        // Record the wait once, before arming its in-memory timer. Repo-cap admission
        // already persists its own wait and retries it independently.
        const pending = storedQueuedRun;
        const quotaWait = Effect.gen(function* () {
          if (options?.admitRepoCapRun) return;
          if (!pending.queueWaitingForQuota) {
            yield* writeSystemEvents([
              {
                type: "run.updated",
                threadId,
                runId: pending.id,
                providerInstanceId: pending.providerInstanceId,
                occurredAt: yield* DateTime.now,
                payload: { ...pending, queueWaitingForQuota: true },
              },
            ]);
          }
          return "quota-blocked" as const;
        });
        const originalRun = withQueuedModel(storedQueuedRun);
        const settings = yield* serverSettings.getSettings.pipe(Effect.orDie);
        const switching = usageLimitRecoveryChoice(settings) === "switch-and-resume";
        const nowForLimits = options?.userStarted === true ? undefined : yield* DateTime.now;
        const threadLimited = usageLimitHoldsQueue(
          projection,
          originalRun.providerInstanceId,
          nowForLimits,
        );
        // Waits without a hold: lowering the thread's mode starts the queue again. No wake waits
        // here: this server refuses runs and mode switches above its ceiling, so no session exists.
        if (isRuntimeModeAbove(projection.thread.runtimeMode, runtimeModeCeiling?.maxRuntimeMode)) {
          return;
        }
        // Failed worktree creation would run queued work in the project checkout; wait for the
        // user. No wake waits here: no provider started, and leaving a worktree stops sessions.
        const failedRun = latestExecutedRun(projection.runs);
        // Recovery can race the run-end handler. Repo-cap admission already checked whether
        // this failure owned the send, including a fresh send in the same clock tick.
        const recoverFailure =
          options?.admitRepoCapRun !== true &&
          options?.userStarted !== true &&
          options?.endedRunId === undefined &&
          failedRun?.status === "failed" &&
          runPredatedOrAccompanied(originalRun, failedRun);
        const endedRunId =
          options?.latestRunEnded === true || recoverFailure ? failedRun?.id : options?.endedRunId;
        const failedRunId =
          (options?.latestRunEnded === true || recoverFailure) && failedRun?.status === "failed"
            ? failedRun.id
            : options?.failedRunId;
        const failure =
          failedRun && failedRunId !== undefined && failedRun.id === failedRunId
            ? latestRootProviderFailure(failedRun, projection.turnItems)
            : null;
        const worktreeMissing =
          endedRunId !== undefined &&
          failedRun?.id === endedRunId &&
          failedRun.startedAt === null &&
          failedRun.workspacePreparation?.type === "worktree" &&
          projection.thread.worktreePath === null;
        const instanceDisabledForProject = (instanceId: ProviderInstanceId) =>
          ServerSettings.isProviderInstanceDisabledForQueue(
            settings,
            projection.thread.projectId,
            instanceId,
          );
        const providerFailed =
          options?.userStarted !== true &&
          failure !== null &&
          !releasedForFailure(originalRun, failedRun) &&
          failure.class !== "validation_error" &&
          failure.class !== "usage_limit" &&
          failedRun?.providerInstanceId === originalRun.providerInstanceId;
        const hardHold =
          worktreeMissing || instanceDisabledForProject(originalRun.providerInstanceId);
        // Resume can only target the last executed run, including after a server restart.
        const toolLimitHold =
          options?.userStarted !== true &&
          interruptedAtToolLimit(failedRun) &&
          !releasedForFailure(originalRun, failedRun);
        const queueHeld = hardHold || providerFailed || toolLimitHold;
        // A buffered wake is a turn the provider already started; held, it works with no run and
        // its tool calls are refused. So a hold judges each wake by its own provider: it starts the
        // first one that can run, and wakes on a provider turned off for the project end with the
        // sessions that started them.
        const wakes = queueHeld
          ? queuedRunsInDeliveryOrder(projection)
              .filter((run) => {
                const message = projection.messages.find(
                  (candidate) => candidate.id === run.userMessageId,
                );
                return (
                  run.queueHeld !== true &&
                  message !== undefined &&
                  isBufferedProviderNotification(message)
                );
              })
              .map(withQueuedModel)
          : [];
        const stoppedWakes = wakes.filter((run) =>
          instanceDisabledForProject(run.providerInstanceId),
        );
        const wake = worktreeMissing
          ? undefined
          : wakes.find(
              (run) =>
                !stoppedWakes.includes(run) &&
                !usageLimitHoldsQueue(projection, run.providerInstanceId),
            );
        if (queueHeld) {
          const now = yield* DateTime.now;
          const newlyHeld = projection.runs.filter(
            (run) =>
              run.status === "queued" &&
              (hardHold || run.queueHeld !== true) &&
              run.id !== wake?.id &&
              !stoppedWakes.some((stopped) => stopped.id === run.id),
          );
          const failureOwner = providerFailed && !hardHold ? failedRun?.id : undefined;
          const stoppedSessionIds = new Set(
            stoppedWakes.map(
              (run) =>
                projection.providerThreads.find((thread) => thread.id === run.providerThreadId)
                  ?.providerSessionId,
            ),
          );
          const stoppedSessions = projection.providerSessions.filter(
            (session) =>
              session.status !== "stopped" &&
              session.status !== "error" &&
              stoppedSessionIds.has(session.id),
          );
          const stopCommandId = CommandId.make(
            `command:system:stop-disabled-wakes:${stoppedWakes[0]?.id ?? threadId}`,
          );
          yield* writeSystemEvents(
            [
              ...newlyHeld.map((run) => ({
                type: "run.updated" as const,
                threadId,
                runId: run.id,
                providerInstanceId: run.providerInstanceId,
                occurredAt: now,
                payload: withFailureQueueHold(run, failureOwner),
              })),
              ...stoppedWakes.flatMap((run) =>
                cancelledQueuedRunEvents(projection, threadId, run, now),
              ),
              ...stoppedSessions.map((session) => ({
                type: "provider-session.detached" as const,
                threadId,
                driver: session.driver,
                providerInstanceId: session.providerInstanceId,
                occurredAt: now,
                payload: {
                  providerSessionId: session.id,
                  detachedAt: now,
                  reason: PROVIDER_TURNED_OFF_FOR_PROJECT,
                },
              })),
            ],
            stoppedSessions.map((session) => ({
              id: `effect:${stopCommandId}:provider-session.detach:${session.id}`,
              commandId: stopCommandId,
              threadId,
              request: {
                type: "provider-session.detach" as const,
                providerSessionId: session.id,
                detail: PROVIDER_TURNED_OFF_FOR_PROJECT,
              },
            })),
          );
          options?.onAdmitted?.();
          if (wake === undefined) return wakes.length > 0;
        }
        // Recovery works on the latest turn. Starting a new one would erase its claim to a continuation.
        if (
          !wake &&
          threadLimited &&
          failedRun?.status === "failed" &&
          failedRun.providerInstanceId === originalRun.providerInstanceId &&
          projection.thread.providerInstanceId === failedRun.providerInstanceId &&
          settings.autoResumeLimitedThreads &&
          !limitRecoveryDeclined(projection.thread.limitRecovery, failedRun.id) &&
          (yield* projectionStore.getLimitRecoveryCandidates({
            failedThreadId: threadId,
            now: nowForLimits ?? (yield* DateTime.now),
            autoResume: true,
            snooze: settings.snoozeLimitedThreads,
            waiting: switching || settings.redeemUsageResets,
          })).some(
            (candidate) =>
              candidate.latestRunId === failedRun.id && !candidate.latestRunStopRequested,
          )
        )
          // A zero-work refusal can age out of recovery without a thread event.
          return switching ? yield* quotaWait : undefined;
        let nextRun = originalRun;
        // Both ordinary starts and repo-cap admissions reach this point under the thread lock.
        // Buffered notifications and linked seats belong to their original provider.
        if (
          !wake &&
          Option.isSome(accountRouting) &&
          switching &&
          storedMessage !== undefined &&
          !isBufferedProviderNotification(storedMessage) &&
          originalRun.autoRoute?.linkedBinding === undefined
        ) {
          const route = yield* accountRouting.value.failoverLaunch({
            selection: originalRun.modelSelection,
            projectId: projection.thread.projectId,
            requesterThreadId: threadId,
            scheduled: storedMessage.scheduledTaskId !== undefined,
            discoverMcpSignIns: false,
            queue: {
              threadLimited,
              auto:
                threadIsAuto(projection.thread) &&
                (originalRun.autoRoute !== undefined || followsCurrentConversation(storedMessage)),
              runtimeMode: projection.thread.runtimeMode,
              sameDriverOnly: projection.thread.reviewAssignment !== undefined,
              runId: originalRun.id,
            },
          });
          // RepoCapWakeQueue owns its own retry and its slot. Ordinary queues have no such wake.
          if (route.queueBlocked) return yield* quotaWait;
          if (route.failover?.reason === "usageLimit") {
            const { autoRoute: _superseded, ...run } = originalRun;
            nextRun = {
              ...run,
              ...(route.failover.crossProviderFrom === undefined
                ? {}
                : { crossProviderFailoverFrom: route.failover.crossProviderFrom }),
              modelSelection: route.selection,
              providerInstanceId: route.selection.instanceId,
            };
          }
        }
        // A fresh route accounts for later successes and model-specific limits. An old
        // error on the destination thread cannot tell whether that account recovered.
        if (!wake && nextRun === originalRun && threadLimited)
          return switching ? yield* quotaWait : undefined;
        const queuedRun = wake ?? nextRun;
        selectedRunId = queuedRun.id;
        const queuedMessage = projection.messages.find(
          (candidate) => candidate.id === queuedRun.userMessageId,
        );
        // Move queued ordinals after runs that started while they waited to preserve transcript and checkpoint order.
        // Started runs have prompts; cancelled queued messages do not.
        const newerRunIds = projection.runs
          .filter((run) => run.status !== "queued" && run.ordinal > queuedRun.ordinal)
          .map((run) => run.id);
        const startedAhead =
          newerRunIds.length > 0 &&
          (yield* projectionStore.getThreadRecords(threadId, ["turnItems"], {
            turnItemTypes: ["user_message", "notification"],
            turnItemRunIds: newerRunIds,
          })).turnItems.length > 0;
        const ordinal = startedAhead ? nextRunOrdinal(projection) : queuedRun.ordinal;
        const commandId = CommandId.make(`command:system:start-queued:${queuedRun.id}`);
        const rootNodeId = queuedRun.rootNodeId;
        const attemptId = queuedRun.activeAttemptId;
        const providerThreadId = queuedRun.providerThreadId;
        if (rootNodeId === null || attemptId === null || providerThreadId === null) {
          return yield* new OrchestratorDispatchError({
            commandId,
            commandType: "message.dispatch",
            cause: `Queued run ${queuedRun.id} is missing execution identity.`,
          });
        }

        const rootNode = projection.nodes.find((candidate) => candidate.id === rootNodeId);
        const attempt = projection.attempts.find((candidate) => candidate.id === attemptId);
        const legacyQueuedTurnItem = projection.turnItems.find(
          (
            candidate,
          ): candidate is Extract<OrchestrationV2TurnItem, { readonly type: "user_message" }> =>
            candidate.type === "user_message" &&
            candidate.runId === queuedRun.id &&
            candidate.messageId === queuedRun.userMessageId,
        );
        const storedProviderThread = projection.providerThreads.find(
          (candidate) => candidate.id === providerThreadId,
        );
        const storedCheckpointScope = projection.checkpointScopes.find(
          (scope) => scope.id === rootNode?.checkpointScopeId,
        );
        if (
          rootNode === undefined ||
          attempt === undefined ||
          queuedMessage === undefined ||
          storedProviderThread === undefined ||
          (rootNode.checkpointScopeId !== null && storedCheckpointScope === undefined)
        ) {
          return yield* new OrchestratorDispatchError({
            commandId,
            commandType: "message.dispatch",
            cause: `Queued run ${queuedRun.id} is missing projection state.`,
          });
        }
        // A scheduled delivery starts on the thread's current pick, so /goal must suit that provider.
        yield* ensureGoalCommandSupported(
          { commandId, type: "message.dispatch" },
          queuedMessage,
          queuedRun.providerInstanceId,
        );

        const now = yield* DateTime.now;
        const targetAdapter = yield* providerAdapters.get(queuedRun.providerInstanceId).pipe(
          Effect.mapError(
            (cause) =>
              new OrchestratorDispatchError({
                commandId,
                commandType: "message.dispatch",
                cause,
              }),
          ),
        );
        const followsCurrent = followsCurrentConversation(queuedMessage);
        const freshContext = queuedRun.freshContext === true;
        // A scheduled fresh run is a side conversation, so it must not drop the fork's context.
        const supersededForkTransfer =
          freshContext && queuedMessage.scheduledTaskId === undefined
            ? pendingForkTransferForThread(projection)
            : undefined;
        const activeProviderThread = dispatchProviderThread(
          projection,
          queuedMessage,
          freshContext,
        );
        const contextBoundary = freshContext ? ordinal : contextBoundaryOrdinal(projection);
        const selectionChanged = !modelSelectionsEqual(
          projection.thread.modelSelection,
          queuedRun.modelSelection,
        );
        // The picker may already have moved ahead of the native conversation.
        const switchFromActiveProvider =
          followsCurrent &&
          activeProviderThread !== undefined &&
          activeProviderThread.providerInstanceId !== queuedRun.providerInstanceId;
        const switchPlan =
          selectionChanged || switchFromActiveProvider
            ? yield* providerSwitchService
                .plan({
                  projection: switchFromActiveProvider
                    ? {
                        ...projection,
                        thread: {
                          ...projection.thread,
                          modelSelection: {
                            ...projection.thread.modelSelection,
                            instanceId: activeProviderThread.providerInstanceId,
                          },
                        },
                      }
                    : projection,
                  targetModelSelection: queuedRun.modelSelection,
                })
                .pipe(
                  Effect.mapError(
                    (cause) =>
                      new OrchestratorDispatchError({
                        commandId,
                        commandType: "message.dispatch",
                        cause,
                      }),
                  ),
                )
            : null;
        const releasableSessions = uniqueSessions([
          ...projection.providerSessions.filter(
            (session) =>
              switchPlan?.releaseProviderSessionIds.includes(session.id) &&
              session.status !== "stopped" &&
              session.status !== "error",
          ),
          ...(freshContext ? sessionsReleasedByFreshContext(projection, activeProviderThread) : []),
        ]);
        const canResumeAcrossInstances =
          !freshContext &&
          switchPlan?.instanceChanged === true &&
          switchPlan.transition.type === "restart_and_resume" &&
          activeProviderThread !== undefined &&
          activeProviderThread.nativeThreadRef !== null;
        const latestHandoffRun = projection.runs.findLast(isHandoffSourceRun);
        const isProviderSwitch =
          !freshContext &&
          !canResumeAcrossInstances &&
          latestHandoffRun !== undefined &&
          latestHandoffRun.providerInstanceId !== queuedRun.providerInstanceId;
        const isQueuedRecoveryCrossProviderSwitch =
          isProviderSwitch &&
          isRecoveryRun(queuedRun, projection) &&
          ((activeProviderThread !== undefined &&
            activeProviderThread.driver !== targetAdapter.driver) ||
            projection.runs.some((run) => {
              if (
                !isHandoffSourceRun(run) ||
                run.ordinal < contextBoundary ||
                run.ordinal > latestHandoffRun.ordinal
              )
                return false;
              const driver = providerThreadForRun(projection, run)?.driver;
              return driver !== undefined && driver !== targetAdapter.driver;
            }));
        // A run queued before a fresh run started is bound to the conversation that run left behind.
        const followsLatestContext =
          !freshContext &&
          (followsCurrent ||
            storedProviderThread.providerInstanceId !== queuedRun.providerInstanceId ||
            providerThreadPredatesBoundary(storedProviderThread, contextBoundary));
        const targetProviderThread = isQueuedRecoveryCrossProviderSwitch
          ? undefined
          : followsLatestContext
            ? activeProviderThread?.providerInstanceId === queuedRun.providerInstanceId &&
              !providerThreadPredatesBoundary(activeProviderThread, contextBoundary)
              ? activeProviderThread
              : rootProviderThreadsForProvider(projection, queuedRun.providerInstanceId)[0]
            : freshContext &&
                // The reserved row belongs to the instance the run queued on, which may have changed.
                (storedProviderThread.providerInstanceId !== queuedRun.providerInstanceId ||
                  storedProviderThread.firstRunOrdinal !== null ||
                  storedProviderThread.nativeThreadRef !== null)
              ? undefined
              : storedProviderThread;
        const queuedProviderThread =
          targetProviderThread ??
          pendingQueuedProviderThread(
            threadId,
            targetAdapter.driver,
            queuedRun.providerInstanceId,
            // The queue reserved `pending:<run>` for this run; another run may have taken it. An edit
            // that moved the run to another instance of the same driver must not replace that row.
            freshContext || isQueuedRecoveryCrossProviderSwitch
              ? `pending:${queuedRun.id}:fresh`
              : storedProviderThread.providerInstanceId === queuedRun.providerInstanceId
                ? `pending:${queuedRun.id}`
                : `pending:${queuedRun.id}:${queuedRun.providerInstanceId}`,
            now,
          );
        const busySessionIds = new Set<ProviderSessionId>();
        // An account move ends the replaced process; its turn is told what background work ended.
        for (const session of canResumeAcrossInstances ? [] : releasableSessions) {
          if (yield* sessionHasBackgroundWork(session, projection.providerThreads)) {
            busySessionIds.add(session.id);
          }
        }
        // Nobody waits on a queued start to refuse it. A handoff runs in its own session, so a
        // busy one stays up; a restart resumes the busy session's native thread, so wait instead.
        // A fresh run resumes nothing, so it never waits.
        if (
          busySessionIds.size > 0 &&
          !freshContext &&
          switchPlan?.transition.type === "restart_and_resume"
        ) {
          yield* Effect.logInfo(
            "Holding the queue: the replaced provider session still runs background work",
            { threadId, runId: queuedRun.id, providerSessionIds: Array.from(busySessionIds) },
          );
          yield* writeSystemEvents(
            projection.runs
              .filter((run) => run.status === "queued")
              .map((run) => ({
                type: "run.updated" as const,
                threadId,
                runId: run.id,
                providerInstanceId: run.providerInstanceId,
                occurredAt: now,
                payload: withQueueHold(run, true),
              })),
          );
          options?.onAdmitted?.();
          return;
        }
        const sessionsToDetach = releasableSessions.filter(
          (session) => !busySessionIds.has(session.id),
        );
        const deliveryProviderThread = canResumeAcrossInstances
          ? {
              ...queuedProviderThread,
              status: activeProviderThread.status,
              nativeThreadRef: activeProviderThread.nativeThreadRef,
              nativeConversationHeadRef: activeProviderThread.nativeConversationHeadRef,
              nativeMetadata: activeProviderThread.nativeMetadata,
            }
          : queuedProviderThread;
        const targetCapabilities = yield* targetAdapter.getCapabilities().pipe(
          Effect.mapError(
            (cause) =>
              new OrchestratorDispatchError({
                commandId,
                commandType: "message.dispatch",
                cause,
              }),
          ),
        );
        const pendingMergeBackTransfers = pendingMergeBackTransfersForThread(projection);
        const { pendingMergeBackTransfer, supersededMergeBackTransfers } =
          yield* selectPendingMergeBack(commandId, threadId, pendingMergeBackTransfers);
        if (freshContext && pendingMergeBackTransfer !== undefined) {
          return yield* new OrchestratorDispatchError({
            commandId,
            commandType: "message.dispatch",
            cause: "Send a message without /clear to apply the merged context first.",
          });
        }
        const latestCompletedRun = projection.runs.findLast((run) => run.status === "completed");
        const targetLastCompletedRun = lastDeliveredRunForProviderThread(
          projection,
          queuedProviderThread.id,
        );
        const requiresFullProviderSwitchContext =
          isProviderSwitch &&
          (pendingMergeBackTransfer !== undefined || isQueuedRecoveryCrossProviderSwitch);
        const coveredRuns = !isProviderSwitch
          ? []
          : projection.runs.filter(
              (run) =>
                isHandoffSourceRun(run) &&
                run.ordinal >= contextBoundary &&
                run.ordinal >
                  (requiresFullProviderSwitchContext
                    ? 0
                    : (targetLastCompletedRun?.ordinal ?? 0)) &&
                run.ordinal <= latestHandoffRun.ordinal,
            );
        const needsFullContext =
          deliveryProviderThread.nativeThreadRef === null || requiresFullProviderSwitchContext;
        const legacyImportItems =
          projection.thread.historyOrigin === "v1_import" && contextBoundary === 0
            ? yield* readHandoffItems(threadId, [null])
            : [];
        const handoffStrategy = needsFullContext
          ? ("full_thread_summary" as const)
          : ("delta_since_target_last_seen" as const);
        const transferId =
          coveredRuns.length === 0
            ? null
            : yield* idAllocator.allocate
                .contextTransfer({
                  sourceThreadId: threadId,
                  targetThreadId: threadId,
                  type: "provider_handoff",
                })
                .pipe(
                  Effect.mapError(
                    (cause) =>
                      new OrchestratorDispatchError({
                        commandId,
                        commandType: "message.dispatch",
                        cause,
                      }),
                  ),
                );
        if (transferId !== null) {
          yield* commandPolicy.ensureContextHandoff({
            commandId,
            threadId,
            providerInstanceId: queuedRun.providerInstanceId,
            capabilities: targetCapabilities,
            strategy: needsFullContext ? "full_thread_summary" : "delta_context",
          });
        }
        const handoffItems =
          transferId === null || latestHandoffRun === undefined
            ? []
            : [
                ...(needsFullContext && contextBoundary === 0
                  ? yield* readInheritedItems(projection.thread)
                  : []),
                ...(needsFullContext && latestCompletedRun !== undefined ? legacyImportItems : []),
                ...(yield* readHandoffItems(
                  threadId,
                  coveredRuns.map((run) => run.id),
                )),
              ];
        const handoff =
          transferId === null || latestHandoffRun === undefined
            ? null
            : yield* (
                isQueuedRecoveryCrossProviderSwitch
                  ? contextHandoffService.prepareCompactRecoverySummary({
                      threadId,
                      targetRunId: queuedRun.id,
                      transferId,
                      fromProviderThreadIds: Array.from(
                        new Set(
                          coveredRuns.flatMap((run) =>
                            run.providerThreadId === null ? [] : [run.providerThreadId],
                          ),
                        ),
                      ),
                      toProviderThreadId: queuedProviderThread.id,
                      fromProviderInstanceId: latestHandoffRun.providerInstanceId,
                      toProviderInstanceId: queuedRun.providerInstanceId,
                      coveredRunOrdinals: {
                        from: coveredRuns[0]!.ordinal,
                        to: coveredRuns.at(-1)!.ordinal,
                      },
                      items: handoffItems,
                      createdAt: now,
                    })
                  : contextHandoffService.prepareProviderHandoff({
                      threadId,
                      targetRunId: queuedRun.id,
                      transferId,
                      fromProviderThreadIds: Array.from(
                        new Set(
                          coveredRuns.flatMap((run) =>
                            run.providerThreadId === null ? [] : [run.providerThreadId],
                          ),
                        ),
                      ),
                      toProviderThreadId: queuedProviderThread.id,
                      fromProviderInstanceId: latestHandoffRun.providerInstanceId,
                      toProviderInstanceId: queuedRun.providerInstanceId,
                      coveredRunOrdinals: {
                        from: coveredRuns[0]!.ordinal,
                        to: coveredRuns.at(-1)!.ordinal,
                      },
                      runs: projection.runs,
                      strategy: handoffStrategy,
                      items: handoffItems,
                      createdAt: now,
                    })
              ).pipe(
                Effect.mapError(
                  (cause) =>
                    new OrchestratorDispatchError({
                      commandId,
                      commandType: "message.dispatch",
                      cause,
                    }),
                ),
              );
        const legacyImportRecoveryHandoff =
          !isQueuedRecoveryCrossProviderSwitch &&
          latestCompletedRun === undefined &&
          needsFullContext &&
          legacyImportItems.length > 0
            ? yield* contextHandoffService
                .prepareLegacyImport({
                  threadId,
                  targetRunId: queuedRun.id,
                  toProviderThreadId: queuedProviderThread.id,
                  toProviderInstanceId: queuedRun.providerInstanceId,
                  items: legacyImportItems,
                  createdAt: now,
                })
                .pipe(
                  Effect.mapError(
                    (cause) =>
                      new OrchestratorDispatchError({
                        commandId,
                        commandType: "message.dispatch",
                        cause,
                      }),
                  ),
                )
            : null;
        const { mergeBackSourceRun, mergeBackHandoff, mergeBackResolution } =
          yield* preparePendingMergeBackHandoff({
            commandId,
            threadId,
            runId: queuedRun.id,
            providerThreadId: queuedProviderThread.id,
            providerInstanceId: queuedRun.providerInstanceId,
            capabilities: targetCapabilities,
            pendingMergeBackTransfer,
            now,
          });
        const activeHandoff = mergeBackHandoff ?? handoff ?? legacyImportRecoveryHandoff;
        const runContextHandoffId =
          handoff?.id ?? mergeBackHandoff?.id ?? legacyImportRecoveryHandoff?.id ?? null;
        const mapQueuedStartError = Effect.mapError(
          (cause: unknown) =>
            new OrchestratorDispatchError({
              commandId,
              commandType: "message.dispatch",
              cause,
            }),
        );
        const executionCwd =
          storedCheckpointScope !== undefined &&
          storedCheckpointScope.cwd === projection.thread.worktreePath
            ? storedCheckpointScope.cwd
            : yield* runtimePolicy
                .resolve({ thread: projection.thread, modelSelection: queuedRun.modelSelection })
                .pipe(
                  Effect.map(
                    (resolvedRuntimePolicy) =>
                      resolvedRuntimePolicy.cwd ?? projection.thread.worktreePath ?? process.cwd(),
                  ),
                  mapQueuedStartError,
                );
        // The thread may have moved between worktree and checkout while this message waited.
        const reusableCheckpointScope =
          storedCheckpointScope?.cwd === executionCwd ? storedCheckpointScope : undefined;
        const needsWorkspacePreparation = queuedRun.workspacePreparation !== undefined;
        const checkpointScope = needsWorkspacePreparation
          ? null
          : (reusableCheckpointScope ??
            (yield* checkpointService
              .prepareRootRunScope({
                threadId,
                runId: queuedRun.id,
                rootNodeId: rootNode.id,
                providerThreadId: queuedProviderThread.id,
                cwd: executionCwd,
                createdAt: now,
              })
              .pipe(mapQueuedStartError)));
        const providerSessionId =
          (!canResumeAcrossInstances &&
          queuedProviderThread.providerSessionId !== null &&
          !switchPlan?.releaseProviderSessionIds.includes(queuedProviderThread.providerSessionId)
            ? queuedProviderThread.providerSessionId
            : null) ??
          (yield* providerAdapters.get(queuedRun.providerInstanceId).pipe(
            Effect.flatMap((adapter) =>
              providerSessionIdFor({
                adapter,
                providerInstanceId: queuedRun.providerInstanceId,
                threadId,
                thread: projection.thread,
              }),
            ),
            Effect.mapError(
              (cause) =>
                new OrchestratorDispatchError({
                  commandId,
                  commandType: "message.dispatch",
                  cause,
                }),
            ),
          ));
        const providerThread: OrchestrationV2ProviderThread = {
          ...deliveryProviderThread,
          providerSessionId,
          status: deliveryProviderThread.status === "error" ? "error" : "not_loaded",
          firstRunOrdinal: queuedProviderThread.firstRunOrdinal ?? ordinal,
          lastRunOrdinal: ordinal,
          handoffIds: appendContextHandoffId(
            appendContextHandoffId(
              appendContextHandoffId(queuedProviderThread.handoffIds, handoff?.id ?? null),
              mergeBackHandoff?.id ?? null,
            ),
            legacyImportRecoveryHandoff?.id ?? null,
          ),
          updatedAt: now,
        };
        // Resume can clear the hold before the stopped run ends; its Stop marker still makes the drain explicit.
        const queueDelivery =
          endedRunId === undefined ||
          queuedRun.queueHeld === true ||
          (yield* projectionStore
            .getThreadRecords(threadId, ["turnItems"], {
              turnItemTypes: ["run_interrupt_request"],
              turnItemRunIds: [endedRunId],
            })
            .pipe(
              Effect.map(({ turnItems }) => turnItems.length > 0),
              Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })),
            ))
            ? "explicit-queue"
            : "automatic-queue";
        const {
          queueWaitingForQuota: _quota,
          queueHeldByUpdateDrain: _byDrain,
          ...queuedRunBase
        } = queuedRun.queueHeldByRepoCap === true ? withQueueHold(queuedRun, false) : queuedRun;
        const startingRun: OrchestrationV2Run = {
          ...queuedRunBase,
          ...guestRunRestriction(projection, queuedMessage),
          providerThreadId: queuedProviderThread.id,
          ordinal,
          status: needsWorkspacePreparation ? "preparing" : "starting",
          queuePosition: null,
          startedAt: null,
          contextHandoffId: runContextHandoffId,
          ...wakeWorkStartedAt(
            projection,
            {
              createdBy: queuedMessage.createdBy,
              creationSource: queuedMessage.creationSource,
              senderThreadId: queuedMessage.senderThreadId,
              notification: queuedMessage.notification,
              delegatedCompletion: queuedMessage.delegatedCompletion,
              restartContinuationOfRunId: queuedRun.restartContinuationOfRunId,
            },
            queueDelivery,
          ),
        };
        const userTurnItem: OrchestrationV2TurnItem = {
          ...(legacyQueuedTurnItem ?? {
            id: idAllocator.derive.userTurnItem({ messageId: queuedMessage.id }),
            threadId,
            runId: queuedRun.id,
            nodeId: rootNodeId,
            providerThreadId: queuedProviderThread.id,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: ordinal * 100,
            status: "completed",
            title: null,
            type: "user_message",
            messageId: queuedMessage.id,
            text: queuedMessage.text,
            attachments: queuedMessage.attachments,
            ...(queuedMessage.context ? { context: queuedMessage.context } : {}),
            createdBy: queuedMessage.createdBy,
            creationSource: queuedMessage.creationSource,
            ...(queuedMessage.scheduledTaskId === undefined
              ? {}
              : { scheduledTaskId: queuedMessage.scheduledTaskId }),
            ...(queuedMessage.senderThreadId === undefined
              ? {}
              : { senderThreadId: queuedMessage.senderThreadId }),
            ...(queuedMessage.linkedSender === undefined
              ? {}
              : { linkedSender: queuedMessage.linkedSender }),
            ...(queuedMessage.idleCompaction === undefined
              ? {}
              : { idleCompaction: queuedMessage.idleCompaction }),
          }),
          ...(freshContext ? { freshContext: true } : {}),
          providerThreadId: queuedProviderThread.id,
          inputIntent: "queued_turn",
          status: "completed",
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          ...(activeHandoff === null ? modelSwitchSince(projection, queuedRun.modelSelection) : {}),
        };
        const handoffSourceRuns =
          handoff !== null ? coveredRuns : mergeBackSourceRun !== null ? [mergeBackSourceRun] : [];
        const handoffTurnItem: OrchestrationV2TurnItem | null =
          activeHandoff === null
            ? null
            : {
                id: idAllocator.derive.runSignalTurnItem({
                  runId: queuedRun.id,
                  signal: `context-handoff:${activeHandoff.id}`,
                }),
                threadId,
                runId: queuedRun.id,
                nodeId: rootNodeId,
                providerThreadId: queuedProviderThread.id,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: ordinal * 100 - 1,
                status: "completed",
                title:
                  handoff !== null
                    ? "Provider handoff"
                    : mergeBackHandoff !== null
                      ? "Merge-back context"
                      : "Imported context",
                startedAt: now,
                completedAt: now,
                updatedAt: now,
                type: "handoff",
                contextHandoffId: activeHandoff.id,
                fromProviderThreadIds: activeHandoff.fromProviderThreadIds,
                toProviderThreadId: activeHandoff.toProviderThreadId,
                fromProviderInstanceIds: Array.from(
                  new Set(handoffSourceRuns.map((run) => run.providerInstanceId)),
                ),
                toProviderInstanceId: queuedRun.providerInstanceId,
                fromModelSelections: Array.from(
                  new Map(
                    handoffSourceRuns.map((run) => [
                      `${run.modelSelection.instanceId}\0${run.modelSelection.model}`,
                      run.modelSelection,
                    ]),
                  ).values(),
                ),
                toModel: queuedRun.modelSelection.model,
                strategy: activeHandoff.strategy,
                summary: activeHandoff.summaryText,
              };
        const preparationTurnItem: OrchestrationV2TurnItem | null = needsWorkspacePreparation
          ? {
              id: idAllocator.derive.turnItemFromProviderItem({
                driver: targetAdapter.driver,
                nativeItemId: `workspace-preparation:${queuedRun.id}`,
              }),
              threadId,
              runId: queuedRun.id,
              nodeId: rootNodeId,
              providerThreadId: queuedProviderThread.id,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: userTurnItem.ordinal + 1,
              status: "running",
              title: WORKSPACE_PREPARATION_INPUT,
              startedAt: now,
              completedAt: null,
              updatedAt: now,
              type: "command_execution",
              input: WORKSPACE_PREPARATION_INPUT,
            }
          : null;
        const executionIdentityEvents: ReadonlyArray<Omit<OrchestrationV2DomainEvent, "id">> =
          (checkpointScope !== null && reusableCheckpointScope === undefined) ||
          storedProviderThread.id !== queuedProviderThread.id ||
          attempt.providerInstanceId !== queuedRun.providerInstanceId
            ? [
                ...(checkpointScope === null
                  ? []
                  : [
                      {
                        type: "checkpoint-scope.created" as const,
                        threadId,
                        runId: queuedRun.id,
                        nodeId: rootNodeId,
                        providerInstanceId: queuedRun.providerInstanceId,
                        occurredAt: now,
                        payload: { ...checkpointScope, providerThreadId: queuedProviderThread.id },
                      },
                    ]),
                {
                  type: "node.updated",
                  threadId,
                  runId: queuedRun.id,
                  nodeId: rootNodeId,
                  providerInstanceId: queuedRun.providerInstanceId,
                  occurredAt: now,
                  payload: {
                    ...rootNode,
                    providerThreadId: queuedProviderThread.id,
                    checkpointScopeId: checkpointScope?.id ?? rootNode.checkpointScopeId,
                  },
                },
                {
                  type: "run-attempt.updated",
                  threadId,
                  runId: queuedRun.id,
                  nodeId: rootNodeId,
                  providerInstanceId: queuedRun.providerInstanceId,
                  occurredAt: now,
                  payload: {
                    ...attempt,
                    providerInstanceId: queuedRun.providerInstanceId,
                    providerThreadId: queuedProviderThread.id,
                  },
                },
              ]
            : [];
        const detachReason = freshContext
          ? FRESH_CONTEXT_DETACH_REASON
          : "Provider or model selection changed.";
        const queuedKeepAuto =
          (queuedRun === nextRun &&
            nextRun !== originalRun &&
            threadIsAuto(projection.thread) &&
            (originalRun.autoRoute !== undefined || followsCurrent)) ||
          queuedRun.autoRoute !== undefined ||
          (threadIsAuto(projection.thread) &&
            modelSelectionsEqual(projection.thread.modelSelection, queuedRun.modelSelection));
        const nextQueuedThreadSelection = threadSelectionWithAuto(
          queuedRun.modelSelection,
          queuedKeepAuto,
        );
        const nextQueuedAutoOwner =
          queuedRun.autoRoute !== undefined
            ? queuedRun.id
            : queuedKeepAuto &&
                modelSelectionsEqual(projection.thread.modelSelection, queuedRun.modelSelection)
              ? projection.thread.autoRouteOwnerRunId
              : undefined;
        yield* writeSystemEvents(
          [
            ...(!modelPicksEqual(projection.thread.modelSelection, nextQueuedThreadSelection) ||
            projection.thread.autoRouteOwnerRunId !== nextQueuedAutoOwner
              ? [
                  {
                    type:
                      queuedRun.providerInstanceId === projection.thread.providerInstanceId
                        ? ("thread.model-selection-updated" as const)
                        : ("thread.provider-switched" as const),
                    threadId,
                    providerInstanceId: queuedRun.providerInstanceId,
                    occurredAt: now,
                    payload: {
                      ...withThreadModelSelection(
                        projection.thread,
                        nextQueuedThreadSelection,
                        nextQueuedAutoOwner,
                      ),
                      updatedAt: now,
                    },
                  },
                ]
              : []),
            ...(handoff === null || transferId === null || latestHandoffRun === undefined
              ? []
              : [
                  {
                    type: "context-transfer.created" as const,
                    threadId,
                    runId: queuedRun.id,
                    providerInstanceId: queuedRun.providerInstanceId,
                    occurredAt: now,
                    payload: {
                      id: transferId,
                      type: "provider_handoff" as const,
                      sourceThreadId: threadId,
                      targetThreadId: threadId,
                      sourcePoint: contextSourcePointForRun(projection, latestHandoffRun),
                      basePoint:
                        needsFullContext || targetLastCompletedRun === undefined
                          ? null
                          : contextSourcePointForRun(projection, targetLastCompletedRun),
                      sourceProviderInstanceId: latestHandoffRun.providerInstanceId,
                      targetProviderInstanceId: queuedRun.providerInstanceId,
                      targetRunId: queuedRun.id,
                      status: "consumed" as const,
                      resolution: {
                        strategy: needsFullContext
                          ? ("portable_context" as const)
                          : ("delta_context" as const),
                        contextHandoffId: handoff.id,
                      },
                      createdBy: queuedMessage.createdBy,
                      error: null,
                      createdAt: now,
                      updatedAt: now,
                      consumedAt: now,
                    },
                  },
                  {
                    type: "context-handoff.updated" as const,
                    threadId,
                    runId: queuedRun.id,
                    providerInstanceId: queuedRun.providerInstanceId,
                    occurredAt: now,
                    payload: handoff,
                  },
                ]),
            ...(legacyImportRecoveryHandoff === null
              ? []
              : [
                  {
                    type: "context-handoff.updated" as const,
                    threadId,
                    runId: queuedRun.id,
                    providerInstanceId: queuedRun.providerInstanceId,
                    occurredAt: now,
                    payload: legacyImportRecoveryHandoff,
                  },
                ]),
            ...mergeBackConsumptionEvents({
              threadId,
              runId: queuedRun.id,
              providerInstanceId: queuedRun.providerInstanceId,
              now,
              pendingMergeBackTransfer,
              supersededMergeBackTransfers,
              mergeBackHandoff,
              mergeBackResolution,
            }),
            ...(supersededForkTransfer === undefined
              ? []
              : [
                  forkTransferSupersededEvent(
                    supersededForkTransfer,
                    queuedRun.id,
                    queuedRun.providerInstanceId,
                    now,
                  ),
                ]),
            ...(handoffTurnItem === null
              ? []
              : [
                  {
                    type: "turn-item.updated" as const,
                    threadId,
                    runId: queuedRun.id,
                    nodeId: rootNodeId,
                    providerInstanceId: queuedRun.providerInstanceId,
                    occurredAt: now,
                    payload: handoffTurnItem,
                  },
                ]),
            ...sessionsToDetach.map((session) => ({
              type: "provider-session.detached" as const,
              threadId,
              driver: session.driver,
              providerInstanceId: session.providerInstanceId,
              occurredAt: now,
              payload: {
                providerSessionId: session.id,
                detachedAt: now,
                reason: detachReason,
              },
            })),
            ...executionIdentityEvents,
            {
              type: "provider-thread.updated",
              threadId,
              providerInstanceId: queuedRun.providerInstanceId,
              occurredAt: now,
              payload: providerThread,
            },
            {
              type: "turn-item.updated",
              threadId,
              runId: queuedRun.id,
              nodeId: rootNodeId,
              providerInstanceId: queuedRun.providerInstanceId,
              occurredAt: now,
              payload: notificationTurnItem(
                userTurnItem,
                queuedMessage,
                yield* notificationTasks(threadId, queuedMessage, projection.subagents),
              ),
            },
            ...(preparationTurnItem === null
              ? []
              : [
                  {
                    type: "turn-item.updated" as const,
                    threadId,
                    runId: queuedRun.id,
                    nodeId: rootNodeId,
                    providerInstanceId: queuedRun.providerInstanceId,
                    occurredAt: now,
                    payload: preparationTurnItem,
                  },
                ]),
            {
              type: "run.updated",
              threadId,
              runId: queuedRun.id,
              nodeId: rootNodeId,
              providerInstanceId: queuedRun.providerInstanceId,
              occurredAt: now,
              payload: startingRun,
            },
          ],
          [
            ...sessionsToDetach.map((session) => ({
              id: `effect:${commandId}:provider-session.detach:${session.id}`,
              commandId,
              threadId,
              request: {
                type: "provider-session.detach" as const,
                providerSessionId: session.id,
                detail: detachReason,
              },
            })),
            needsWorkspacePreparation
              ? {
                  // A restart can return this run to the queue after its previous start effect was cancelled.
                  id: `effect:${commandId}:workspace.prepare:${queuedRun.id}:${yield* idAllocator.allocate.event()}`,
                  commandId,
                  threadId,
                  request: { type: "workspace.prepare" as const, runId: queuedRun.id },
                }
              : {
                  // A restart can return this run to the queue after its previous start effect was cancelled.
                  id: `effect:${commandId}:provider-turn.start:${queuedRun.id}:${yield* idAllocator.allocate.event()}`,
                  commandId,
                  threadId,
                  request: { type: "provider-turn.start" as const, runId: queuedRun.id },
                },
          ],
        );
        options?.onAdmitted?.();
      }),
    ).pipe(
      Effect.catch((cause) =>
        failQueuedRunStart(threadId, cause, selectedRunId, options?.admitRepoCapRun).pipe(
          Effect.tap(() => Effect.sync(() => options?.onAdmitted?.())),
        ),
      ),
    );
  });

  // The account can regain room without a thread event. Coalesce retries, then re-read the
  // queue under its lock so a pause, cancellation or reordered message takes precedence.
  const queuedLimitRetries = yield* FiberMap.make<ThreadId>();
  const retryLimitedQueue = Effect.fn("Orchestrator.retryLimitedQueue")(
    function* (threadId: ThreadId) {
      while (true) {
        yield* Effect.sleep(MIN_FAILOVER_WAIT_MS);
        const blocked = yield* threadDispatch.withLock(threadId, startNextQueuedRunOnce(threadId));
        if (blocked !== "quota-blocked") return;
      }
    },
    (effect, threadId) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Queued usage-limit retry failed", { threadId, cause }),
        ),
        FiberMap.run(queuedLimitRetries, threadId, { onlyIfMissing: true }),
        Effect.asVoid,
      ),
  );

  // A provider failure hold leaves buffered wakes unheld, so a second pass starts the first one.
  const startNextQueuedRun = (...args: Parameters<typeof startNextQueuedRunOnce>) =>
    startNextQueuedRunOnce(...args).pipe(
      Effect.filterOrElse(
        (result) => result !== true,
        () => startNextQueuedRunOnce(args[0]),
      ),
      Effect.flatMap((result) =>
        result === "quota-blocked" ? retryLimitedQueue(args[0]) : Effect.void,
      ),
    );

  // Under load a resumed provider can time out before taking the prompt; the restart still owes the turn.
  const retryContinuationStart = Effect.fn("Orchestrator.retryContinuationStart")(function* (
    threadId: ThreadId,
    runId: RunId,
  ) {
    const projection = yield* projectionStore.getThreadRecords(
      threadId,
      ["runs", "providerTurns", "turnItems"],
      { turnItemTypes: ["error"], turnItemRunIds: [runId] },
    );
    const run = projection.runs.find((candidate) => candidate.id === runId);
    if (
      run === undefined ||
      (yield* awaitsRestartContinuation(run)) ||
      (yield* projectionStore.hasRunInterruptRequest(threadId, run.id))
    )
      return;
    const delayMs = continuationStartRetryDelayMs(run, projection);
    if (delayMs === undefined) return;
    const commandId = CommandId.make(`command:restart-continuation-retry:${run.id}`);
    // A start retry is not a crash: carry the crash budget forward unchanged.
    const previous =
      run.restartContinuationOfRunId === undefined
        ? undefined
        : Option.getOrUndefined(
            yield* effectOutbox.get(
              `effect:restart-continuation:${run.restartContinuationOfRunId}`,
            ),
          )?.request;
    const processLossCount =
      previous?.type === "provider-runtime.continue" ? previous.processLossCount : undefined;
    yield* writeSystemEvents(
      [],
      [
        EffectOutbox.restartContinuationEffect({
          commandId,
          threadId,
          sourceRunId: run.id,
          ...(processLossCount === undefined ? {} : { processLossCount }),
          availableAt: DateTime.add(yield* DateTime.now, { milliseconds: delayMs }),
        }),
      ],
    );
  });

  const takeoverFailureOwner = Effect.fn("Orchestrator.takeoverFailureOwner")(function* (
    projection: Pick<OrchestrationV2ThreadProjection, "thread" | "runs" | "messages" | "turnItems">,
    failedRun: OrchestrationV2Run,
    next: OrchestrationV2Run,
  ) {
    const failure = latestRootProviderFailure(failedRun, projection.turnItems);
    const provider = queuedRunModelSelection(projection, next).instanceId;
    if (
      failedRun.status !== "failed" ||
      failure === null ||
      failure.class === "validation_error" ||
      failedRun.providerInstanceId !== provider ||
      (failedRun.startedAt === null &&
        failedRun.workspacePreparation?.type === "worktree" &&
        projection.thread.worktreePath === null)
    )
      return undefined;
    const settings = yield* serverSettings.getSettings.pipe(Effect.orDie);
    return ServerSettings.isProviderInstanceDisabledForQueue(
      settings,
      projection.thread.projectId,
      provider,
    )
      ? undefined
      : failedRun.id;
  });

  // A failure can take over a restart's holds once the restart has no retry scheduled.
  // Recovery cancels buffered wakes whose turns ended with the old server.
  const adoptRestartHolds = Effect.fn("Orchestrator.adoptRestartHolds")(function* (
    threadId: ThreadId,
    failedRun: OrchestrationV2Run,
  ) {
    const held = (yield* projectionStore.getHeldQueuedRuns(threadId)).filter(
      (run) => run.queueHeldByRestart === true,
    );
    if (held.length === 0 || (yield* awaitsRestartContinuation(failedRun))) return;
    const projection = yield* projectionStore.getThreadRecords(
      threadId,
      ["runs", "messages", "turnItems"],
      {
        messageIds: held.map((run) => run.userMessageId),
        turnItemTypes: ["error"],
        turnItemRunIds: [failedRun.id],
      },
    );
    if (latestExecutedRun(projection.runs)?.id !== failedRun.id) return;
    const next = queuedRunsInDeliveryOrder({ runs: held, messages: projection.messages })[0]!;
    const owner = yield* takeoverFailureOwner(projection, failedRun, next);
    const now = yield* DateTime.now;
    yield* writeSystemEvents(
      held.map((run) => ({
        type: "run.updated" as const,
        threadId,
        runId: run.id,
        providerInstanceId: run.providerInstanceId,
        occurredAt: now,
        payload: withFailureQueueHold(run, owner),
      })),
    );
  });

  interface SettledFailureRun {
    readonly runId: RunId;
    readonly activeAttemptId: OrchestrationV2Run["activeAttemptId"];
    readonly completedAtMs: number | null;
  }

  // Latest failed run snapshot already handled for repo-cap hold takeover.
  const lastSettledFailureRunByThread = new Map<ThreadId, SettledFailureRun>();

  const settledFailureOf = (run: OrchestrationV2Run): SettledFailureRun => ({
    runId: run.id,
    activeAttemptId: run.activeAttemptId,
    completedAtMs: run.completedAt === null ? null : DateTime.toEpochMillis(run.completedAt),
  });

  const matchesSettledFailure = (settled: SettledFailureRun | undefined, run: OrchestrationV2Run) =>
    settled !== undefined &&
    settled.runId === run.id &&
    settled.activeAttemptId === run.activeAttemptId &&
    settled.completedAtMs ===
      (run.completedAt === null ? null : DateTime.toEpochMillis(run.completedAt));

  const sameRunCompletion = (candidate: OrchestrationV2Run | null, endedRun: OrchestrationV2Run) =>
    candidate !== null &&
    candidate.id === endedRun.id &&
    candidate.status === endedRun.status &&
    candidate.activeAttemptId === endedRun.activeAttemptId &&
    (candidate.completedAt === null
      ? endedRun.completedAt === null
      : endedRun.completedAt !== null &&
        DateTime.toEpochMillis(candidate.completedAt) ===
          DateTime.toEpochMillis(endedRun.completedAt));

  const runPredatedOrAccompanied = (run: OrchestrationV2Run, endedRun: OrchestrationV2Run) =>
    run.ordinal < endedRun.ordinal ||
    endedRun.completedAt === null ||
    !DateTime.isGreaterThan(run.requestedAt, endedRun.completedAt);

  const repoCapHoldTakeover = Effect.fn("Orchestrator.repoCapHoldTakeover")(function* (
    projection: Pick<
      OrchestrationV2ThreadProjection,
      "thread" | "runs" | "messages" | "turnItems" | "providerSessions"
    >,
    endedRun: OrchestrationV2Run,
    held: ReadonlyArray<OrchestrationV2Run>,
  ) {
    const [next] = queuedRunsInDeliveryOrder({ runs: held, messages: projection.messages });
    if (next === undefined) return;
    if (
      endedRun.workspacePreparation?.type === "worktree" &&
      projection.thread.worktreePath === null
    ) {
      return { owner: undefined };
    }
    const nextProvider = queuedRunModelSelection(projection, next).instanceId;
    if (
      !held.some((candidate) => runPredatedOrAccompanied(candidate, endedRun)) ||
      usageLimitHoldsQueue(projection, nextProvider) ||
      endedRun.status !== "failed" ||
      (yield* awaitsRestartContinuation(endedRun))
    ) {
      return;
    }
    const failureClass = latestRootProviderFailure(endedRun, projection.turnItems)?.class;
    if (
      failureClass === undefined ||
      failureClass === "validation_error" ||
      endedRun.providerInstanceId !== nextProvider
    ) {
      return;
    }
    return { owner: yield* takeoverFailureOwner(projection, endedRun, next) };
  });

  // A failure hold takes over queued sends waiting for a repo slot, just as it holds unheld queued
  // work in startNextQueuedRun, so RepoCapWakeQueue never starts them behind the person's back.
  const adoptRepoCapHoldsOnFailure = Effect.fn("Orchestrator.adoptRepoCapHoldsOnFailure")(
    function* (threadId: ThreadId, endedRun: OrchestrationV2Run) {
      if (endedRun.status !== "failed" && endedRun.workspacePreparation?.type !== "worktree") {
        return;
      }
      const { thread, runs } = yield* projectionStore.getThreadRecords(threadId, ["runs"]);
      if (!sameRunCompletion(latestExecutedRun(runs), endedRun)) return;
      const isWorktreeMissing =
        endedRun.workspacePreparation?.type === "worktree" && thread.worktreePath === null;
      if (!isWorktreeMissing && endedRun.status !== "failed") return;
      if (
        !isWorktreeMissing &&
        matchesSettledFailure(lastSettledFailureRunByThread.get(threadId), endedRun)
      ) {
        return;
      }
      const held = runs.filter((run) => run.status === "queued" && run.queueHeldByRepoCap === true);
      if (held.length === 0) {
        if (endedRun.status === "failed") {
          lastSettledFailureRunByThread.set(threadId, settledFailureOf(endedRun));
        }
        return;
      }
      const projection = yield* projectionStore.getThreadRecords(
        threadId,
        ["runs", "messages", "turnItems", "providerSessions"],
        {
          messageIds: held.map((run) => run.userMessageId),
          turnItemTypes: ["error"],
        },
      );
      if (!sameRunCompletion(latestExecutedRun(projection.runs), endedRun)) return;
      const takeover = yield* repoCapHoldTakeover(projection, endedRun, held);
      if (takeover !== undefined) {
        const now = yield* DateTime.now;
        yield* writeSystemEvents(
          held.map((run) => ({
            type: "run.updated" as const,
            threadId,
            runId: run.id,
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: withFailureQueueHold(run, takeover.owner),
          })),
        );
      }
      if (endedRun.status === "failed") {
        lastSettledFailureRunByThread.set(threadId, settledFailureOf(endedRun));
      }
    },
  );

  const clearSettledFailureOnCompletion = Effect.fn("Orchestrator.clearSettledFailureOnCompletion")(
    function* (threadId: ThreadId, completedRun: OrchestrationV2Run) {
      if (!lastSettledFailureRunByThread.has(threadId)) return;
      const { runs } = yield* projectionStore.getThreadRecords(threadId, ["runs"]);
      if (sameRunCompletion(latestExecutedRun(runs), completedRun)) {
        lastSettledFailureRunByThread.delete(threadId);
      }
    },
  );

  // A hold waits for a person to review what they queued. Nobody reviews messages from agents,
  // the server or scheduled tasks, or holds a restart placed, so a later completed run releases
  // those unless it was stopped.
  const releaseUnattendedHolds = Effect.fn("Orchestrator.releaseUnattendedHolds")(function* (
    threadId: ThreadId,
    completedRunId: RunId,
  ) {
    const held = yield* projectionStore.getHeldQueuedRuns(threadId);
    if (held.length === 0) return;
    const projection = yield* projectionStore.getThreadRecords(
      threadId,
      ["runs", "messages", "turnItems"],
      {
        messageIds: held.map((run) => run.userMessageId),
        turnItemTypes: ["run_interrupt_request"],
        turnItemRunIds: [completedRunId],
      },
    );
    // Only the newest run completing shows the thread moved past the hold; a late or
    // bookkeeping update to an older run, overtaken by a failure or Stop, does not.
    if (
      latestExecutedRun(projection.runs)?.id !== completedRunId ||
      projection.turnItems.length > 0 ||
      worktreeSetupPending(projection)
    )
      return;
    // A restart's resume goes first; what the restart held waits until it has run. A resume whose
    // run a later one superseded will stand down, so it holds nothing.
    const resumeSources = projection.runs.filter(
      (run) =>
        (run.status === "cancelled" ||
          (run.status === "failed" && run.restartContinuationOfRunId !== undefined) ||
          (isSettledRun(run) && (run.restartCancelledBackgroundWork?.length ?? 0) > 0)) &&
        !supersededRun(run, projection.runs),
    );
    if ((yield* Effect.forEach(resumeSources, awaitsRestartContinuation)).includes(true)) return;
    const { messages } = projection;
    const unattended = new Set(
      messages
        .filter((message) => message.createdBy !== "user" || message.scheduledTaskId !== undefined)
        .map((message) => message.id),
    );
    const now = yield* DateTime.now;
    // With continuation off a restart's hold is left for the person on purpose.
    const continues = continuesAfterRestart(
      false,
      yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null)),
      projection.thread.projectId,
    );
    const cutCandidates = continues
      ? projection.runs.filter((run) => run.status === "cancelled")
      : [];
    const { turnItems: cutNotices } =
      cutCandidates.length === 0
        ? { turnItems: [] }
        : yield* projectionStore.getThreadRecords(threadId, ["turnItems"], {
            turnItemTypes: ["system_notice"],
            turnItemRunIds: cutCandidates.map((run) => run.id),
          });
    const cutRuns = cutCandidates.filter((run) => cutByRestart(run, cutNotices));
    const released = held.filter(
      (run) =>
        run.queueHeldByRestart === true ||
        unattended.has(run.userMessageId) ||
        queuedDuringRestartCut(run, cutRuns),
    );
    if (released.length === 0) return;
    yield* writeSystemEvents(
      released.map((run) => ({
        type: "run.updated" as const,
        threadId,
        runId: run.id,
        providerInstanceId: run.providerInstanceId,
        occurredAt: now,
        payload: withQueueHold(run, false),
      })),
    );
  });

  // Holds a restart placed before queueHeldByRestart existed carry no flag. A queued message that
  // arrived while a run executed and that run was then cut by a restart was held by that restart.
  const queuedDuringRestartCut = (
    run: OrchestrationV2Run,
    cutRuns: ReadonlyArray<OrchestrationV2Run>,
  ) =>
    cutRuns.some(
      (cut) =>
        cut.completedAt !== null &&
        DateTime.isLessThanOrEqualTo(cut.startedAt ?? cut.requestedAt, run.requestedAt) &&
        DateTime.isGreaterThanOrEqualTo(cut.completedAt, run.requestedAt),
    );

  // A steer still pending after its run ended was never read: the provider marks one it read
  // completed, and one Stop dropped cancelled. It runs next, in its place among waiting messages.
  // A run completes before its turn-end checkpoint capture. Steers and queued turns advance when
  // the capture commits and repeats the update, after the deliveries ahead of it on the lane.
  const awaitsCheckpointCapture = (run: OrchestrationV2Run) =>
    run.status !== "completed" || run.checkpointId !== null
      ? Effect.succeed(false)
      : effectOutbox.get(`effect:checkpoint.capture:${run.id}`).pipe(
          Effect.map(
            Option.exists((effect) => effect.status === "pending" || effect.status === "running"),
          ),
          Effect.orElseSucceed(() => false),
        );

  const awaitLatestRunCapture = Effect.fn("Orchestrator.awaitLatestRunCapture")(
    function* (threadId: ThreadId) {
      const { runs } = yield* projectionStore.getThreadRecords(threadId, ["runs"]);
      const latest = latestStartedRun(runs);
      if (latest === undefined || !(yield* awaitsCheckpointCapture(latest))) return;
      yield* effectOutbox.awaitSettled(`effect:checkpoint.capture:${latest.id}`);
    },
    (effect) => Effect.ignore(effect),
  );

  const requeueUnreadSteers = Effect.fn("Orchestrator.requeueUnreadSteers")(function* (
    threadId: ThreadId,
    runIds?: ReadonlyArray<RunId>,
  ) {
    const { turnItems } = yield* projectionStore.getThreadRecords(threadId, ["turnItems"], {
      turnItemTypes: ["user_message"],
      turnItemStatuses: ["pending"],
      ...(runIds === undefined ? {} : { turnItemRunIds: runIds }),
    });
    const unread = turnItems.filter(
      (item) =>
        item.type === "user_message" &&
        (item.inputIntent === "steer" || item.inputIntent === "promoted_queued_to_steer"),
    );
    if (unread.length === 0) return;
    const projection = yield* projectionStore.getThreadRecords(threadId, ["runs", "messages"], {
      messageIds: unread.flatMap((item) => (item.type === "user_message" ? [item.messageId] : [])),
    });
    const placed = [];
    for (const item of unread) {
      const run = projection.runs.find((candidate) => candidate.id === item.runId);
      const message = projection.messages.find(
        (candidate) =>
          item.type === "user_message" &&
          candidate.id === item.messageId &&
          candidate.runId === item.runId,
      );
      if (
        run === undefined ||
        message === undefined ||
        isActiveRun(run) ||
        (yield* awaitsCheckpointCapture(run))
      ) {
        continue;
      }
      // Stop drops a steer it reached; say so, as the adapter does for steers it still held.
      if (yield* projectionStore.hasRunInterruptRequest(threadId, run.id)) {
        const now = yield* DateTime.now;
        yield* writeSystemEvents([
          {
            type: "turn-item.updated",
            threadId,
            runId: run.id,
            ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: { ...item, status: "cancelled" as const, completedAt: now, updatedAt: now },
          },
          {
            type: "turn-item.updated",
            threadId,
            runId: run.id,
            ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: {
              id: idAllocator.derive.runSignalTurnItem({
                runId: run.id,
                signal: `unread-steer:${message.id}`,
              }),
              threadId,
              runId: run.id,
              nodeId: item.nodeId,
              providerThreadId: item.providerThreadId ?? null,
              providerTurnId: item.providerTurnId ?? null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: item.ordinal,
              type: "system_notice" as const,
              status: "completed" as const,
              title: "Steer delivery not confirmed",
              message: `The agent did not confirm reading your steer before Stop. It may not have been delivered. Resend it if needed: "${message.text}"`,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
            },
          },
        ]);
        continue;
      }
      // The message's first steer effect recorded which runs were queued before it was sent; a
      // queued message that was promoted also stays behind only the runs queued before its own.
      const firstSteer = Option.getOrUndefined(
        yield* effectOutbox.firstSteer(threadId, message.id),
      )?.request;
      const steer = firstSteer?.type === "provider-turn.steer" ? firstSteer : undefined;
      const afterRunOrdinal = Math.max(
        0,
        Math.min(
          steer?.steerFollowUpAfterRunOrdinal ??
            Math.max(...projection.runs.map((candidate) => candidate.ordinal)),
          ...projection.runs.flatMap((candidate) =>
            candidate.userMessageId === message.id ? [candidate.ordinal - 1] : [],
          ),
        ),
      );
      placed.push({ item, run, message, steer, afterRunOrdinal });
    }
    // Each requeue starts the queue once it commits, so earlier places go first.
    placed.sort(
      (left, right) =>
        left.afterRunOrdinal - right.afterRunOrdinal || left.item.ordinal - right.item.ordinal,
    );
    for (const { run, message, steer, afterRunOrdinal } of placed) {
      yield* dispatchWithReceiptEffect({
        type: "message.dispatch",
        commandId: CommandId.make(`command:unread-steer:${run.id}:${message.id}`),
        threadId,
        messageId: message.id,
        steerFollowUpOfRunId: run.id,
        steerFollowUpAfterRunOrdinal: afterRunOrdinal,
        ...(message.followsThreadSelection === true
          ? {}
          : { modelSelection: steer?.modelSelection ?? run.modelSelection }),
        text: message.text,
        ...(message.context ? { context: message.context } : {}),
        attachments: message.attachments,
        ...(message.delegatedCompletion === undefined
          ? {}
          : { delegatedCompletion: message.delegatedCompletion }),
        ...(message.notification === undefined ? {} : { notification: message.notification }),
        dispatchMode: { type: "queue_after_active" },
        createdBy: message.createdBy,
        creationSource: message.creationSource,
        ...(message.scheduledTaskId === undefined
          ? {}
          : { scheduledTaskId: message.scheduledTaskId }),
        ...(message.senderThreadId === undefined ? {} : { senderThreadId: message.senderThreadId }),
        ...(message.linkedSender === undefined ? {} : { linkedSender: message.linkedSender }),
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Failed to requeue an unread steer", {
            threadId,
            messageId: message.id,
            cause,
          }),
        ),
      );
    }
  });

  const resumeQueuedRuns = Effect.gen(function* () {
    const threadIds = yield* projectionStore.getRecoveryThreadIds("queued-runs");
    let resumed = 0;
    for (const threadId of threadIds) {
      const resumedThread = yield* threadDispatch
        .withLock(
          threadId,
          Effect.gen(function* () {
            // The run-update listener does not replay completions a restart cut it off from.
            const { runs, thread } = yield* projectionStore.getThreadRecords(threadId, ["runs"]);
            const latest = latestExecutedRun(runs);
            // A restart cut run that nothing resumes leaves its queue held by the restart for good.
            if (
              latest?.status === "completed" ||
              (latest?.status === "cancelled" &&
                !restartLeavesThreadAsIs(thread, yield* DateTime.now))
            )
              yield* releaseUnattendedHolds(threadId, latest.id);
            if (!(yield* projectionStore.canStartQueuedRun(threadId))) return false;
            yield* startNextQueuedRun(threadId);
            return true;
          }),
        )
        .pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Failed to resume queued V2 run after recovery", {
              threadId,
              cause,
            }).pipe(Effect.as(false)),
          ),
        );
      if (resumedThread) {
        resumed += 1;
      }
    }
    return resumed;
  }).pipe(
    Effect.mapError(
      (cause) =>
        new OrchestratorDispatchError({
          commandId: CommandId.make("command:system:resume-queued-runs"),
          commandType: "message.dispatch",
          cause,
        }),
    ),
  );

  const firstTaskResultObservation = Effect.fn("Orchestrator.firstTaskResultObservation")(
    function* (
      task: OrchestrationV2Subagent,
      runs: ReadonlyArray<OrchestrationV2Run>,
      observer: RunId | null,
      now: DateTime.Utc,
    ) {
      const fingerprint = terminalTaskResultFingerprint(task);
      if (fingerprint === null) return undefined;
      const first = task.terminalResultObservation;
      if (
        first?.resultFingerprint === fingerprint &&
        (first.sourceChildRunId === undefined || first.proofVersion === 2)
      )
        return first;
      const state = task.completionDelivery?.state;
      if (state === "acknowledged" || state === "disposed") {
        const prior = yield* projectionStore
          .firstProvenTaskResultRead(task)
          .pipe(
            Effect.mapError(
              (cause) => new OrchestratorProjectionError({ threadId: task.threadId, cause }),
            ),
          );
        const recorded = previousTaskResultObservation(task, runs);
        if (recorded && (prior === null || DateTime.isLessThan(recorded.at, prior.at))) {
          return { runId: recorded.run.id, at: recorded.at, resultFingerprint: fingerprint };
        }
        if (prior !== null) return { ...prior, resultFingerprint: fingerprint };
      }
      return observer === null
        ? undefined
        : { runId: observer, at: now, resultFingerprint: fingerprint };
    },
  );

  const dispatchDelegatedTaskCompletionDeliveryResolution = Effect.fn(
    "Orchestrator.dispatchDelegatedTaskCompletionDeliveryResolution",
  )(function* (
    command: Extract<
      OrchestrationV2Command,
      {
        readonly type:
          | "delegated_task.completion-delivery.acknowledge"
          | "delegated_task.completion-delivery.dispose";
      }
    >,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    const projection = yield* loadProjectionForCommand(command, ["subagents"], {
      subagentIds: [command.taskId],
    });
    const task = projection.subagents.find(
      (candidate) => candidate.id === command.taskId && candidate.origin === "app_owned",
    );
    if (task === undefined) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Delegated task ${command.taskId} is not an app-owned task of thread ${command.parentThreadId}.`,
      });
    }
    const state =
      command.type === "delegated_task.completion-delivery.acknowledge"
        ? "acknowledged"
        : "disposed";
    const observingRunId =
      command.type === "delegated_task.completion-delivery.acknowledge"
        ? command.observedByRunId
        : null;
    const relevantRunIds = [
      ...new Set(
        [observingRunId, task.completionDelivery?.observedByRunId ?? null, task.runId].filter(
          (id): id is RunId => id !== null,
        ),
      ),
    ];
    const { runs: relevantRuns } =
      relevantRunIds.length === 0
        ? { runs: [] as ReadonlyArray<OrchestrationV2Run> }
        : yield* loadProjectionForCommand(command, ["runs"], { runIds: relevantRunIds });
    const observer = relevantRuns.find((run) => run.id === observingRunId);
    const acknowledgement =
      command.type === "delegated_task.completion-delivery.acknowledge" ? command : undefined;
    const readerActive =
      observer !== undefined && observer.threadId === task.threadId && isActiveRun(observer);
    const staleRead =
      acknowledgement !== undefined &&
      ((observingRunId !== null &&
        (!readerActive ||
          (acknowledgement.resultFingerprint !== undefined &&
            acknowledgement.providerInstanceId !== observer?.providerInstanceId) ||
          !isTerminalDelegatedTaskStatus(task.status) ||
          typeof task.result !== "string")) ||
        (acknowledgement.resultFingerprint !== undefined &&
          terminalTaskResultFingerprint(task) !== acknowledgement.resultFingerprint));
    const verifiedRead =
      acknowledgement?.resultFingerprint !== undefined && readerActive && !staleRead;
    const refreshObservation =
      verifiedRead &&
      task.completionDelivery?.state === "acknowledged" &&
      canRefreshDelegatedTaskObservation(task, relevantRuns, observer);
    const now = yield* DateTime.now;
    const emitEvent = emit(events, command);
    const parentRun =
      task.runId === null
        ? undefined
        : relevantRuns.find((candidate) => candidate.id === task.runId);
    // A late wait can arrive after finalization held the result for its still-live spawning run.
    // Already-delivered mailbox tasks fall through to mark completionDelivery acknowledged.
    if (isUnobservedAcknowledgement(command) && task.completionDelivery?.state !== "delivered") {
      if (
        !isTerminalDelegatedTaskStatus(task.status) ||
        task.completionDelivery?.state !== "pending"
      )
        return;
      if (parentRun !== undefined && isLiveRun(parentRun)) return;
      const records = yield* loadProjectionForCommand(
        command,
        ["runs", "subagents", "messages", "providerTurns"],
        { messageRoles: ["user"] },
      );
      const plan = yield* planDelegatedCompletionDelivery({
        parentProjection: records,
        parentRun,
        task,
        updatedTask: task,
        now,
      }).pipe(mapDispatchError(command));
      if (plan.task.completionDelivery?.state === "pending") return;
      yield* emitEvent({
        type: "subagent.updated",
        threadId: command.parentThreadId,
        ...(task.runId === null ? {} : { runId: task.runId }),
        nodeId: task.id,
        driver: task.driver,
        providerInstanceId: task.providerInstanceId,
        occurredAt: now,
        payload: plan.task,
      });
      for (const event of delegatedCompletionPlanEvents(
        command.parentThreadId,
        plan,
        projection.thread.providerInstanceId,
        now,
      )) {
        yield* emitEvent(event);
      }
      return;
    }
    // task_status and t3_thread_read use distinct command IDs, so two
    // valid observations can race after their read preflight. Re-emit the
    // existing task row so the second dispatch is a successful idempotent
    // no-op rather than "already acknowledged/disposed" or empty-events.
    if (
      staleRead ||
      (task.completionDelivery?.state === state && !refreshObservation) ||
      (command.type === "delegated_task.completion-delivery.acknowledge" &&
        task.completionDelivery?.state === "disposed")
    ) {
      yield* emitEvent({
        type: "subagent.updated",
        threadId: command.parentThreadId,
        ...(task.runId === null ? {} : { runId: task.runId }),
        nodeId: task.id,
        driver: task.driver,
        providerInstanceId: task.providerInstanceId,
        occurredAt: now,
        payload: task,
      });
      return;
    }
    const updatedTask: OrchestrationV2Subagent = {
      ...task,
      terminalResultObservation: yield* firstTaskResultObservation(
        task,
        relevantRuns,
        verifiedRead ? observingRunId : null,
        now,
      ),
      completionDelivery: {
        state,
        observedByRunId: verifiedRead ? observingRunId : null,
        ...(verifiedRead && {
          observedAt: DateTime.formatIso(now),
          resultFingerprint: acknowledgement.resultFingerprint,
        }),
      },
      updatedAt: now,
    };
    yield* emitEvent({
      type: "subagent.updated",
      threadId: command.parentThreadId,
      ...(task.runId === null ? {} : { runId: task.runId }),
      nodeId: task.id,
      driver: task.driver,
      providerInstanceId: task.providerInstanceId,
      occurredAt: now,
      payload: updatedTask,
    });

    // The initial acknowledgement already resolved this task's pending notification.
    if (refreshObservation) return;
    const cohort = parentRun?.delegatedCompletion;
    const delivery = cohort?.delivery;
    if (
      parentRun === undefined ||
      cohort === undefined ||
      delivery === null ||
      delivery === undefined
    ) {
      return;
    }
    if (!delivery.taskIds.includes(task.id)) {
      return;
    }

    const { messages } = yield* loadProjectionForCommand(command, ["messages"], {
      messageRoles: ["user"],
      messageIds: [delivery.messageId],
    });
    const deliveryRunId = completionDeliveryMessage({ messages }, delivery)?.runId ?? null;
    const { runs } = yield* loadProjectionForCommand(command, ["runs"], {
      runIds: deliveryRunId === null ? [] : [deliveryRunId],
    });
    const deliveryProjection = { messages, runs };
    const remainingTaskIds = delivery.taskIds.filter((taskId) => taskId !== task.id);
    const deliveryRun = completionDeliveryRun(deliveryProjection, delivery);
    const clearDelivery =
      remainingTaskIds.length === 0 &&
      (deliveryRun === undefined || deliveryRun.status === "queued");
    const updatedCohort: OrchestrationV2DelegatedCompletionCohort = {
      ...cohort,
      delivery: clearDelivery
        ? null
        : {
            ...delivery,
            taskIds: remainingTaskIds,
          },
    };
    yield* emitEvent(delegatedCompletionUpdated(parentRun, updatedCohort, now));

    if (deliveryRun?.status === "queued") {
      if (remainingTaskIds.length === 0) {
        const rootNodeFilter = {
          nodeIds: deliveryRun.rootNodeId === null ? [] : [deliveryRun.rootNodeId],
        };
        yield* emitQueuedRunCancellation({
          command,
          events,
          // Attempts have no id filter; a wake that never started has no attempt to cancel.
          projection:
            deliveryRun.activeAttemptId === null
              ? {
                  attempts: [],
                  ...(yield* loadProjectionForCommand(command, ["nodes"], rootNodeFilter)),
                }
              : yield* loadProjectionForCommand(command, ["nodes", "attempts"], rootNodeFilter),
          run: deliveryRun,
          now,
        });
        return;
      }
      const message = completionDeliveryMessage(deliveryProjection, delivery);
      if (message !== undefined) {
        const { subagents: remainingTasks } = yield* loadProjectionForCommand(
          command,
          ["subagents"],
          { subagentIds: remainingTaskIds },
        );
        yield* emitEvent({
          type: "message.updated",
          threadId: command.parentThreadId,
          runId: deliveryRun.id,
          ...(deliveryRun.rootNodeId === null ? {} : { nodeId: deliveryRun.rootNodeId }),
          providerInstanceId: deliveryRun.providerInstanceId,
          occurredAt: now,
          payload: {
            ...message,
            text: delegatedCompletionWakeDetail(remainingTaskIds, remainingTasks),
            delegatedCompletion: {
              parentRunId: parentRun.id,
              generation: delivery.generation,
              taskIds: remainingTaskIds,
            },
            updatedAt: now,
          },
        });
      }
    }
  });

  const dispatchTaskResultObservation = Effect.fn("Orchestrator.dispatchTaskResultObservation")(
    function* (
      command: Extract<
        OrchestrationV2InternalCommand,
        {
          readonly type:
            | "delegated_task.completion-delivery.observe"
            | "delegated_task.completion-delivery.observe-disposed";
        }
      >,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    ) {
      const { subagents } = yield* loadProjectionForCommand(command, ["subagents"], {
        subagentIds: [command.taskId],
      });
      const task = subagents.find(
        (candidate) =>
          candidate.id === command.taskId &&
          candidate.threadId === command.threadId &&
          candidate.origin === "app_owned",
      );
      if (task === undefined || terminalTaskResultFingerprint(task) !== command.resultFingerprint)
        return;
      const state = task.completionDelivery?.state;
      const disposedOnly = command.type === "delegated_task.completion-delivery.observe-disposed";
      if (
        disposedOnly ? state !== "disposed" : state === "disposed" && command.source === "implicit"
      )
        return;
      const previous = task.completionDelivery?.observedByRunId;
      const { runs } = yield* loadProjectionForCommand(command, ["runs"], {
        runIds: [command.observedByRunId, previous, task.terminalResultObservation?.runId].filter(
          (id): id is RunId => id != null,
        ),
      });
      const observer = runs.find((run) => run.id === command.observedByRunId);
      const now = yield* DateTime.now;
      if (
        observer?.providerInstanceId !== command.providerInstanceId ||
        observer.threadId !== task.threadId ||
        !isActiveRun(observer) ||
        (!disposedOnly &&
          (observer.activeAttemptId !== command.observedByAttemptId ||
            !taskResultReadDuringRun(
              task,
              observer,
              now,
              observer.startedAt ?? observer.requestedAt,
            )))
      ) {
        return;
      }
      if (state !== "acknowledged" && state !== "disposed") {
        yield* dispatchDelegatedTaskCompletionDeliveryResolution(
          {
            type: "delegated_task.completion-delivery.acknowledge",
            commandId: command.commandId,
            parentThreadId: command.threadId,
            taskId: command.taskId,
            observedByRunId: command.observedByRunId,
            providerInstanceId: command.providerInstanceId,
            resultFingerprint: command.resultFingerprint,
          },
          events,
        );
        return;
      }
      if (!canRefreshDelegatedTaskObservation(task, runs, observer)) return;
      yield* emit(
        events,
        command,
      )({
        type: "subagent.updated",
        threadId: task.threadId,
        ...(task.runId === null ? {} : { runId: task.runId }),
        nodeId: task.id,
        driver: task.driver,
        providerInstanceId: task.providerInstanceId,
        occurredAt: now,
        payload: {
          ...task,
          terminalResultObservation: yield* firstTaskResultObservation(
            task,
            runs,
            command.observedByRunId,
            now,
          ),
          completionDelivery: {
            state,
            observedByRunId: command.observedByRunId,
            observedAt: DateTime.formatIso(now),
            resultFingerprint: command.resultFingerprint,
          },
          updatedAt: now,
        },
      });
    },
  );

  const disposeDelegatedCompletionCohort = Effect.fn(
    "Orchestrator.disposeDelegatedCompletionCohort",
  )(function* (input: {
    readonly command: OrchestrationV2ServerCommand;
    readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
    readonly projection: Pick<
      OrchestrationV2ThreadProjection,
      "runs" | "subagents" | "messages" | "nodes" | "attempts"
    >;
    readonly parentRunId: RunId;
    readonly disposition: "stopped" | "disposed";
    readonly now: DateTime.Utc;
    readonly cancelQueuedDelivery?: boolean;
    // An interrupted or cancelled wake disposes only the results it carried. The cohort stays
    // open, and its delivery stays the wake's, so the wake's terminal reserves any sibling's result.
    readonly interruptedWakeTaskIds?: ReadonlyArray<NodeId>;
  }) {
    const parentRun = input.projection.runs.find((candidate) => candidate.id === input.parentRunId);
    if (parentRun === undefined) {
      return;
    }
    const cohort = parentRun.delegatedCompletion;
    const tasks = input.projection.subagents.filter(
      (candidate) => candidate.origin === "app_owned" && candidate.runId === input.parentRunId,
    );
    if (cohort === undefined && tasks.length === 0) {
      return;
    }
    const emitEvent = emit(input.events, input.command);
    const wakeTaskIds = input.interruptedWakeTaskIds;
    const keptTaskIds = new Set(
      wakeTaskIds !== undefined && cohort?.disposition === "open"
        ? tasks
            .filter(
              (task) =>
                !wakeTaskIds.includes(task.id) &&
                task.completionDelivery?.state !== "acknowledged" &&
                task.completionDelivery?.state !== "delivered" &&
                task.completionDelivery?.state !== "disposed",
            )
            .map((task) => task.id)
        : [],
    );
    const nextCohort =
      keptTaskIds.size > 0
        ? cohort!
        : ({
            disposition: cohort?.disposition === "disposed" ? "disposed" : input.disposition,
            nextGeneration: cohort?.nextGeneration ?? 1,
            delivery: null,
          } as const);
    yield* emitEvent(delegatedCompletionUpdated(parentRun, nextCohort, input.now));
    for (const task of tasks) {
      if (
        keptTaskIds.has(task.id) ||
        task.completionDelivery?.state === "acknowledged" ||
        task.completionDelivery?.state === "delivered" ||
        task.completionDelivery?.state === "disposed"
      ) {
        continue;
      }
      yield* emitEvent({
        type: "subagent.updated",
        threadId: parentRun.threadId,
        ...(task.runId === null ? {} : { runId: task.runId }),
        nodeId: task.id,
        driver: task.driver,
        providerInstanceId: task.providerInstanceId,
        occurredAt: input.now,
        payload: {
          ...task,
          completionDelivery: {
            state: "disposed",
            observedByRunId: null,
          },
          updatedAt: input.now,
        },
      });
    }
    const deliveryRun = completionDeliveryRun(input.projection, cohort?.delivery ?? null);
    if (
      keptTaskIds.size === 0 &&
      input.cancelQueuedDelivery !== false &&
      deliveryRun?.status === "queued"
    ) {
      yield* emitQueuedRunCancellation({
        command: input.command,
        events: input.events,
        projection: input.projection,
        run: deliveryRun,
        now: input.now,
      });
    }
  });

  const disposeAllDelegatedCompletionCohorts = (input: {
    readonly command: OrchestrationV2Command;
    readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
    readonly projection: Pick<
      OrchestrationV2ThreadProjection,
      "runs" | "subagents" | "messages" | "nodes" | "attempts"
    >;
    readonly now: DateTime.Utc;
    readonly cancelQueuedDelivery?: boolean;
  }) =>
    Effect.forEach(
      Array.from(
        new Set([
          ...input.projection.runs
            .filter((run) => run.delegatedCompletion !== undefined)
            .map((run) => run.id),
          ...input.projection.subagents
            .filter((task) => task.origin === "app_owned" && task.runId !== null)
            .map((task) => task.runId!),
        ]),
      ),
      (parentRunId) =>
        disposeDelegatedCompletionCohort({
          ...input,
          parentRunId,
          disposition: "disposed",
        }),
      { concurrency: 1, discard: true },
    );

  const dispatchThreadCreate = Effect.fn("orchestrationV2.dispatch.threadCreate")(function* (
    command: Extract<OrchestrationV2Command, { readonly type: "thread.create" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    yield* Effect.annotateCurrentSpan({
      "orchestration_v2.command_id": command.commandId,
      "orchestration_v2.command_type": command.type,
      "orchestration_v2.thread_id": command.threadId,
      "orchestration_v2.driver": command.modelSelection.instanceId,
    });

    // Tombstones reserve their ids too; recreating one would overwrite its history.
    const existing = yield* findThread(command.threadId);
    if (existing !== null) {
      return yield* new OrchestratorThreadAlreadyExistsError({
        commandId: command.commandId,
        threadId: command.threadId,
      });
    }

    const now = yield* DateTime.now;
    const emitEvent = emit(events, command);
    const initialTags =
      command.tags === undefined || command.tags.length === 0
        ? undefined
        : [...new Set(command.tags)];
    const thread: OrchestrationV2AppThread = {
      createdBy: command.createdBy,
      creationSource: command.creationSource,
      id: command.threadId,
      projectId: command.projectId,
      title: command.title,
      ...(command.titleRenamed === true ? { titleRenamed: true } : {}),
      providerInstanceId: command.modelSelection.instanceId,
      modelSelection: command.modelSelection,
      runtimeMode: command.runtimeMode,
      interactionMode: command.interactionMode,
      branch: command.branch,
      worktreePath: command.worktreePath,
      activeProviderThreadId: null,
      pullRequests: [],
      ...(command.linkOrigin === undefined ? {} : { linkOrigin: command.linkOrigin }),
      ...(command.folder === undefined ? {} : { folder: command.folder }),
      ...(initialTags === undefined ? {} : { tags: initialTags }),
      // Only stamped work names a remote parent, so a client cannot claim one.
      ...(command.linkOrigin === undefined || command.delegatedFrom === undefined
        ? {}
        : { delegatedFrom: command.delegatedFrom }),
      ...(command.workflowRun === undefined ? {} : { workflowRun: command.workflowRun }),
      ...(command.launchedFrom === undefined ||
      command.createdBy !== "agent" ||
      command.delegatedFrom !== undefined
        ? {}
        : { launchedFrom: command.launchedFrom }),
      ...(command.repoCapBypass === undefined ? {} : { repoCapBypass: command.repoCapBypass }),
      ...threadWork(command),
      ...(command.scopeKey === undefined ? {} : { scopeKey: command.scopeKey }),
      lineage: {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: command.threadId,
        ...(command.workflowRun === undefined ? {} : { workflowStep: true }),
      },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      snoozedUntil: null,
      snoozedAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    };

    yield* emitEvent({
      type: "thread.created",
      threadId: command.threadId,
      providerInstanceId: command.modelSelection.instanceId,
      occurredAt: now,
      payload: thread,
    });
    if (command.importedNativeThread !== undefined) {
      yield* emitEvent({
        type: "provider-thread.updated",
        threadId: command.threadId,
        driver: command.importedNativeThread.ref.driver,
        providerInstanceId: command.modelSelection.instanceId,
        occurredAt: now,
        payload: {
          id: idAllocator.derive.providerThread({
            driver: command.importedNativeThread.ref.driver,
            providerInstanceId: command.modelSelection.instanceId,
            nativeThreadId: command.importedNativeThread.ref.nativeId,
          }),
          driver: command.importedNativeThread.ref.driver,
          providerInstanceId: command.modelSelection.instanceId,
          providerSessionId: null,
          appThreadId: command.threadId,
          ownerNodeId: null,
          nativeThreadRef: command.importedNativeThread.ref,
          nativeConversationHeadRef: null,
          status: "not_loaded",
          firstRunOrdinal: null,
          lastRunOrdinal: null,
          handoffIds: [],
          forkedFrom: null,
          contextUsage: null,
          nativeMetadata: command.importedNativeThread.metadata ?? null,
          createdAt: now,
          updatedAt: now,
        },
      });
    }
  });

  const dispatchThreadVisit = Effect.fn("orchestrationV2.dispatch.threadVisit")(function* (
    command: Extract<OrchestrationV2Command, { readonly type: "thread.visit" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    const thread = yield* projectionStore
      .getThread(command.threadId)
      .pipe(
        Effect.mapError(
          (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
        ),
      );
    if (thread.deletedAt !== null) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Thread ${command.threadId} is deleted.`,
      });
    }
    const visitedAt = DateTime.make(command.visitedAt);
    if (Option.isNone(visitedAt)) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Thread ${command.threadId} visit time ${command.visitedAt} is not a valid timestamp.`,
      });
    }
    const movesForward =
      thread.lastVisitedAt === null ||
      DateTime.toEpochMillis(visitedAt.value) > DateTime.toEpochMillis(thread.lastVisitedAt);
    const occurredAt = yield* DateTime.now;
    // Opens are timed by the server clock so devices with skewed clocks agree.
    const opens = command.opened
      ? recordThreadOpen(
          thread.opens ?? null,
          DateTime.toEpochMillis(occurredAt),
          command.searchQuery,
        )
      : null;
    if (!movesForward && opens === null) return;
    // Viewing a thread changes read state only. Loading its transcript, bumping
    // updatedAt, or copying the thread into the event makes a read receipt scale with it.
    yield* emit(
      events,
      command,
    )({
      type: "thread.visit-recorded",
      threadId: command.threadId,
      providerInstanceId: thread.providerInstanceId,
      occurredAt,
      payload: {
        lastVisitedAt: movesForward ? visitedAt.value : thread.lastVisitedAt,
        ...(opens ? { opens } : {}),
      },
    });
  });

  // Recheck under the lock after reading the host. Record the watch first so wake events carry it.
  const dispatchPullRequestWatchSync = Effect.fn("orchestrationV2.dispatch.pullRequestWatchSync")(
    function* (
      command: Extract<
        OrchestrationV2ServerCommand,
        { readonly type: "thread.pull-request-watch.sync" }
      >,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
      effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
    ) {
      const thread = yield* projectionStore
        .getThread(command.threadId)
        .pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
          ),
        );
      const { others = [], wake, ...primary } = command;
      const entries = [
        { ...primary, includesRemarks: wake?.includesRemarks },
        ...others.map((other) => ({
          type: primary.type,
          commandId: primary.commandId,
          threadId: primary.threadId,
          ...other,
        })),
      ].map((entry) => {
        const key = normalizeThreadPullRequestKey(entry);
        const link = threadPullRequestsOf(thread).find(
          (candidate) =>
            candidate.source !== "stack-dismissed" && threadPullRequestKeysEqual(candidate, key),
        );
        return { entry, key, link };
      });
      const inactive =
        thread.archivedAt !== null ||
        thread.settledOverride === "settled" ||
        thread.settledAt !== null ||
        isProviderNativeSubagentThread(thread);
      // An idle thread dispatches immediately, bypassing queued-wake validation.
      const outdated = entries.map(
        ({ entry, link }) =>
          wake?.notification.source.kind === "monitor" &&
          entry.watch !== null &&
          pullRequestSnapshotEndsWatch(link?.snapshot ?? null, entry.startedAt),
      );
      if (
        entries.some(({ entry, link }) => link?.watch?.startedAt !== entry.startedAt) ||
        (wake && inactive) ||
        // One wake cannot drop the news of just some of its pull requests; the sender splits it.
        (entries.length > 1 && outdated.some(Boolean))
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "The pull request watch ended or its thread settled while it was read.",
        });
      }
      for (const { entry } of entries) {
        const { includesRemarks: _, ...mutation } = entry;
        yield* dispatchThreadMutation(mutation, events, effects);
      }
      if (wake === undefined || outdated[0]) return;
      const { sections, ...wakeMessage } = wake;
      const stamps = entries.map(({ entry, key }, index) => ({
        ...key,
        watchStartedAt: entry.startedAt,
        headSha: entry.includesRemarks === true ? null : (entry.watch?.headSha ?? null),
        ...(entry.watch === null ? { watchEnded: true } : {}),
        ...(entries.length > 1 && sections?.[index] !== undefined
          ? { section: sections[index] }
          : {}),
      }));
      yield* dispatchMessage(
        {
          type: "message.dispatch",
          commandId: command.commandId,
          threadId: command.threadId,
          messageId: wakeMessage.messageId,
          text: wakeMessage.text,
          notification: {
            ...wakeMessage.notification,
            source:
              wake.notification.source.kind === "monitor"
                ? {
                    kind: "monitor",
                    pullRequest: stamps[0]!,
                    ...(stamps.length > 1 ? { otherPullRequests: stamps.slice(1) } : {}),
                  }
                : wake.notification.source,
          },
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        },
        events,
        effects,
      );
    },
  );

  // Deleted after the share change commits: the files of waiting messages it dismissed or dropped.
  const releaseGuestAttachments = (
    command: { readonly commandId: CommandId; readonly threadId: ThreadId },
    before: OrchestrationV2AppThread["guestShare"],
    after: OrchestrationV2AppThread["guestShare"],
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
  ) => {
    const attachmentIds = releasedGuestAttachmentIds(before ?? null, after ?? null);
    return attachmentIds.length === 0
      ? Effect.void
      : Ref.update(effects, (existing) => [
          ...existing,
          {
            id: `effect:${command.commandId}:guest-attachment.cleanup`,
            commandId: command.commandId,
            threadId: command.threadId,
            request: { type: "attachment.cleanup", attachmentIds: [...attachmentIds] },
          } satisfies PendingOrchestrationEffectV2,
        ]);
  };

  const dispatchGuestShare = Effect.fn("orchestrationV2.dispatch.guestShare")(function* (
    command: GuestShareCommand,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
  ) {
    const projectionFailure = (cause: unknown) =>
      new OrchestratorProjectionError({ threadId: command.threadId, cause });
    const readRecords = <K extends ProjectionRecordField>(fields: ReadonlyArray<K>) =>
      projectionStore
        .getThreadRecords(command.threadId, fields)
        .pipe(Effect.mapError(projectionFailure));
    const { thread } = yield* readRecords([]);
    const now = yield* DateTime.now;
    // Opening a read-only link restarts the thread's provider sessions, so a command or tool a
    // session was allowed to run before cannot carry into the guest's turns. Turns already ran
    // read-only under a read-only link, so replacing one restarts nothing.
    const opensReadOnly =
      command.type === "thread.guest-share.open" && command.access === "read-only";
    const restartsSessions = opensReadOnly && !isReadOnlyGuestShare(thread.guestShare);
    const { providerSessions } = restartsSessions
      ? yield* readRecords(["providerSessions"])
      : { providerSessions: [] };
    const readOnlySupported =
      !opensReadOnly ||
      (yield* providerAdapters.get(thread.modelSelection.instanceId).pipe(
        Effect.flatMap((adapter) => adapter.getCapabilities()),
        Effect.mapError(
          (cause) =>
            new OrchestratorProviderAdapterError({
              commandId: command.commandId,
              providerInstanceId: thread.modelSelection.instanceId,
              cause,
            }),
        ),
      )).runtimePolicy.readOnlyGuestAnalysis === true;
    // Read here, in the thread's serialized dispatch, so two guest messages cannot both find it idle.
    // The provider's background work counts: a session restart would end it, and a guest's turn
    // would race it. A watched pull request is the server's, and can wait for days.
    const busy =
      restartsSessions ||
      (command.type === "thread.guest-message.submit" && isReadOnlyGuestShare(thread.guestShare))
        ? yield* projectionStore.getThreadShell(command.threadId).pipe(
            Effect.map(
              (shell) =>
                shell !== null &&
                ((shell.status !== "idle" && !isOrchestrationV2TerminalRunStatus(shell.status)) ||
                  (shell.pendingBackgroundTasks ?? []).some(
                    (task) => !isPullRequestWatchTask(task),
                  )),
            ),
            Effect.mapError(projectionFailure),
          )
        : false;
    const decided =
      thread.deletedAt !== null
        ? Result.fail(`Thread ${command.threadId} is deleted.`)
        : !readOnlySupported
          ? Result.fail(READ_ONLY_SHARE_UNSUPPORTED)
          : restartsSessions && busy
            ? Result.fail(READ_ONLY_SHARE_RUN_ACTIVE)
            : decideGuestShareCommand({ thread, command, now, runInProgress: busy });
    if (Result.isFailure(decided)) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: decided.failure,
      });
    }
    if (decided.success === thread) return;
    yield* emit(
      events,
      command,
    )({
      type: "thread.guest-share-updated",
      threadId: command.threadId,
      providerInstanceId: thread.providerInstanceId,
      occurredAt: now,
      payload: decided.success,
    });
    yield* releaseGuestAttachments(command, thread.guestShare, decided.success.guestShare, effects);
    const reason = "Read-only guest link opened.";
    for (const session of providerSessions) {
      if (session.status === "stopped" || session.status === "error") continue;
      yield* emit(
        events,
        command,
      )({
        type: "provider-session.detached",
        threadId: command.threadId,
        driver: session.driver,
        providerInstanceId: session.providerInstanceId,
        occurredAt: now,
        payload: { providerSessionId: session.id, detachedAt: now, reason },
      });
      yield* Ref.update(effects, (existing) => [
        ...existing,
        {
          id: `effect:${command.commandId}:provider-session.detach:${session.id}`,
          commandId: command.commandId,
          threadId: command.threadId,
          request: {
            type: "provider-session.detach",
            providerSessionId: session.id,
            detail: reason,
          },
        } satisfies PendingOrchestrationEffectV2,
      ]);
    }
  });

  // Emitted before the message so the send and the status change commit together, and so
  // `dispatchMessage`, which reads pending events, keeps the updated share.
  const emitGuestMessageSent = Effect.fn("orchestrationV2.dispatch.guestMessageSent")(function* (
    command: Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>,
    guestMessageId: GuestMessageId,
    thread: OrchestrationV2AppThread,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    const now = yield* DateTime.now;
    const decided = decideGuestMessageSend({ thread, guestMessageId, now });
    if (Result.isFailure(decided)) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: decided.failure,
      });
    }
    yield* emit(
      events,
      command,
    )({
      type: "thread.guest-share-updated",
      threadId: command.threadId,
      providerInstanceId: thread.providerInstanceId,
      occurredAt: now,
      payload: decided.success.thread,
    });
    return decided.success;
  });

  const dispatchMessageStar = Effect.fn("orchestrationV2.dispatch.messageStar")(function* (
    command: Extract<OrchestrationV2Command, { type: "thread.message.star" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    const { threadId, messageId, starred } = command;
    const thread = yield* projectionStore.getThread(threadId).pipe(mapDispatchError(command));
    const ids = thread.starredMessageIds ?? [];
    // Removing a listed star needs no message: one left without its message must stay removable.
    const needsMessage = starred && !ids.includes(messageId);
    if (
      thread.deletedAt !== null ||
      (needsMessage &&
        !(yield* projectionStore
          .hasStarableMessage(thread, messageId)
          .pipe(mapDispatchError(command))))
    ) {
      return yield* new OrchestratorMessageStarError({
        threadId,
        messageId,
        reason: "message-not-found",
      });
    }

    if (ids.includes(messageId) === starred) return;
    if (starred && ids.length >= MAX_THREAD_STARRED_MESSAGES) {
      return yield* new OrchestratorMessageStarError({
        threadId,
        messageId,
        reason: "limit-reached",
      });
    }
    yield* emit(
      events,
      command,
    )({
      type: "thread.message-stars-updated",
      threadId,
      occurredAt: yield* DateTime.now,
      payload: starred ? [...ids, messageId] : ids.filter((id) => id !== messageId),
    });
  });

  const dispatchThreadMutation = Effect.fn("orchestrationV2.dispatch.threadMutation")(function* (
    command: Extract<
      OrchestrationV2ServerCommand,
      {
        readonly type:
          | "thread.archive"
          | "thread.unarchive"
          | "thread.settle"
          | "thread.unsettle"
          | "thread.snooze"
          | "thread.unsnooze"
          | "thread.auto-settle.set"
          | "thread.later.set"
          | "thread.pin"
          | "thread.unpin"
          | "thread.pin.reorder"
          | "thread.tag.set"
          | "thread.notification-level.set"
          | "thread.color.set"
          | "thread.folder.set"
          | "thread.artifact.hide"
          | "thread.active.reorder"
          | "thread.mark-unread"
          | "thread.metadata.update"
          | "thread.limit-recovery.arm"
          | "thread.organize-after-run.set"
          | "thread.pull-request.link"
          | "thread.pull-request.unlink"
          | "thread.pull-request-link.sync"
          | "thread.issue.link"
          | "thread.issue.unlink"
          | "thread.pull-request.watch"
          | "thread.pull-request-watch.sync"
          | "thread.pull-request-watch.checks-reopen"
          | "thread.pull-request.sync"
          | "thread.title.regeneration.complete"
          | "thread.runtime-mode.set"
          | "thread.interaction-mode.set"
          | "thread.model-selection.set"
          | "provider.switch";
      }
    >,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
    options?: {
      readonly cascadeSideChat?: boolean;
      readonly autoSettledReason?: ThreadAutoSettledReason;
      readonly cancelledRunId?: RunId;
    },
  ) {
    const thread = yield* projectionStore.getThread(command.threadId).pipe(
      Effect.mapError(
        (cause) =>
          new OrchestratorProjectionError({
            threadId: command.threadId,
            cause,
          }),
      ),
    );
    if (thread.deletedAt !== null) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Thread ${command.threadId} is deleted.`,
      });
    }
    if (
      command.type === "thread.pull-request.watch" &&
      command.watching &&
      isProviderNativeSubagentThread(thread)
    ) {
      return yield* new OrchestratorSubagentThreadReadOnlyError({
        commandId: command.commandId,
        threadId: command.threadId,
      });
    }
    if (
      command.type === "thread.pull-request.watch" &&
      command.watching &&
      (thread.settledOverride === "settled" ||
        thread.settledAt !== null ||
        thread.archivedAt !== null)
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Thread ${command.threadId} is settled or archived and cannot watch pull requests.`,
      });
    }
    // Child tasks report to their parent, which owns PR monitoring; child watches would cause unrelated wakes.
    if (
      command.type === "thread.pull-request.watch" &&
      command.watching &&
      thread.lineage.relationshipToParent === "subagent"
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Thread ${command.threadId} is a subagent; its parent thread watches pull requests.`,
      });
    }
    // Agent watches use the latest executed run to catch calls racing Stop; users can still watch.
    if (
      command.type === "thread.pull-request.watch" &&
      command.watching &&
      command.link?.source === "agent"
    ) {
      const { runs } = yield* projectionStore
        .getThreadRecords(command.threadId, ["runs"])
        .pipe(mapDispatchError(command));
      const latest = latestExecutedRun(runs);
      if (latest !== null && (yield* stopReachedRun(command, command.threadId, latest.id))) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Thread ${command.threadId} was stopped.`,
        });
      }
    }
    if (
      command.type === "thread.metadata.update" &&
      command.expectedWorktreePath !== undefined &&
      command.expectedWorktreePath !== thread.worktreePath
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        stale: true,
        cause: `Thread ${command.threadId} worktree changed before the metadata update could be applied.`,
      });
    }
    if (
      command.type === "thread.metadata.update" &&
      command.expectedBranch !== undefined &&
      command.expectedBranch !== thread.branch
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        stale: true,
        cause: `Thread ${command.threadId} branch changed before the metadata update could be applied.`,
      });
    }
    if (command.type === "thread.metadata.update" && command.expectedEmpty === true) {
      const records = yield* projectionStore
        .getThreadRecords(command.threadId, ["runs"])
        .pipe(mapDispatchError(command));
      const messageCount = yield* projectionStore
        .getMessageCount(command.threadId)
        .pipe(mapDispatchError(command));
      if (messageCount > 0 || records.runs.length > 0)
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          stale: true,
          cause: `Thread ${command.threadId} is no longer empty.`,
        });
    }
    if (
      command.type === "thread.folder.set" &&
      command.from !== undefined &&
      !sameThreadFolder(thread.folder, command.from)
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        stale: true,
        cause: `Thread ${command.threadId} is no longer in the folder.`,
      });
    }
    // A page belongs to the thread that published it; a forged id must not poison another thread's list.
    if (
      command.type === "thread.artifact.hide" &&
      (parseThreadSegmentFromAttachmentId(command.attachmentId) !==
        (toSafeThreadAttachmentSegment(command.threadId) ?? undefined) ||
        parseAttachmentUuid(command.attachmentId) === null ||
        parseAttachmentFileExtension(command.attachmentId) !== "html")
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Artifact ${command.attachmentId} was not published by thread ${command.threadId}.`,
      });
    }
    if (command.type === "thread.archive" && thread.archivedAt !== null) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Thread ${command.threadId} is already archived.`,
      });
    }
    if (command.type === "thread.archive") {
      // Archiving detaches the provider session, which would end a live turn as failed.
      // Archiving a parent stops and archives its side chats alongside it.
      if (options?.cascadeSideChat !== true) {
        const { runs } = yield* loadProjectionForCommand(command, ["runs"], { turnItemTypes: [] });
        const blocker = runs.some((run) => run.status === "starting" || run.status === "running")
          ? "is still running. Stop it before archiving."
          : command.onlyIfNoQueuedMessage === true &&
              (yield* partitionQueuedRuns(command, runs)).sent.length > 0
            ? "has a queued message. Send it or remove it from the queue before archiving."
            : null;
        if (blocker !== null) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: `Thread ${command.threadId} ${blocker}`,
          });
        }
      }
      const records = yield* projectionStore
        .getThreadRecords(command.threadId, ["subagents"])
        .pipe(mapDispatchError(command));
      if (hasRunningDelegatedTasks(records.subagents)) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Thread ${command.threadId} has running delegated tasks. Wait for them or cancel them before archiving.`,
        });
      }
    }
    if (command.type === "thread.unarchive" && thread.archivedAt === null) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Thread ${command.threadId} is not archived.`,
      });
    }
    if (
      (command.type === "thread.settle" ||
        command.type === "thread.unsettle" ||
        command.type === "thread.snooze" ||
        command.type === "thread.unsnooze" ||
        command.type === "thread.auto-settle.set" ||
        command.type === "thread.later.set" ||
        command.type === "thread.pin" ||
        command.type === "thread.unpin" ||
        command.type === "thread.pin.reorder" ||
        command.type === "thread.active.reorder" ||
        command.type === "thread.pull-request.sync") &&
      thread.archivedAt !== null
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Thread ${command.threadId} is archived.`,
      });
    }
    // Reject reorder after unpin so a raced request cannot restore a cleared pin.
    if (command.type === "thread.pin.reorder" && thread.pinnedAt == null) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Thread ${command.threadId} is not pinned and cannot be reordered.`,
      });
    }
    if (
      command.type === "thread.active.reorder" &&
      (thread.pinnedAt != null || thread.settledOverride === "settled")
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Thread ${command.threadId} is not active and cannot be reordered.`,
      });
    }
    if (command.type === "thread.pull-request.sync") {
      const project = yield* projects.get(command.projectId).pipe(mapDispatchError(command));
      const currentSequence = yield* eventSink.latestSequence({ threadId: command.threadId }).pipe(
        Effect.mapError(
          (cause) =>
            new OrchestratorProjectionError({
              threadId: command.threadId,
              cause,
            }),
        ),
      );
      if (
        Option.isNone(project) ||
        project.value.deletedAt !== null ||
        project.value.workspaceRoot !== command.expected.workspaceRoot ||
        // A replacement rewrites pullRequests, which the expected fields do not capture.
        (command.linkedPullRequest !== undefined && currentSequence > command.snapshotSequence) ||
        thread.projectId !== command.projectId ||
        thread.branch !== command.expected.branch ||
        thread.worktreePath !== command.expected.worktreePath ||
        !threadPullRequestLinksEqual(
          thread.linkedPullRequest ?? null,
          command.expected.linkedPullRequest,
        ) ||
        !threadPullRequestLinksEqual(
          thread.branchPullRequest ?? null,
          command.expected.branchPullRequest,
        )
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Thread ${command.threadId} changed before pull request discovery.`,
        });
      }
    }
    if (command.type === "thread.settle") {
      const projection = yield* loadProjectionForCommand(
        command,
        ["runs", "runtimeRequests", "providerThreads", "turnItems"],
        {
          turnItemTypes: ["command_execution", "dynamic_tool", "subagent"],
          turnItemStatuses: ["pending", "running", "waiting"],
        },
      );
      if (
        command.expectedLatestRunId !== undefined &&
        projection.runs.reduce<OrchestrationV2Run | undefined>(
          (latest, run) => (latest === undefined || run.ordinal > latest.ordinal ? run : latest),
          undefined,
        )?.id !== command.expectedLatestRunId
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "The thread received another run before settlement.",
        });
      }
      const effectiveRuns =
        options?.cancelledRunId === undefined
          ? projection.runs
          : projection.runs.filter((run) => run.id !== options.cancelledRunId);
      const queued = yield* partitionQueuedRuns(command, effectiveRuns);
      const automaticQueuedRuns = queued.automatic;
      const runningRunExists = effectiveRuns.some((run) =>
        ["preparing", "starting", "running", "waiting"].includes(run.status),
      );
      const queuedMessageExists = queued.sent.length > 0;
      const pendingRequests = projection.runtimeRequests.filter(
        (request) => request.status === "pending",
      );
      const blockingRequestExists = pendingRequests.some(
        (request) => request.kind !== "user_input" || request.responseCapability.type !== "message",
      );
      // Settling detaches the provider session, which ends the work running inside it. Hold for
      // the work auto-settle waits on. Delegated tasks run in their own thread and survive.
      const awaitedSessionWorkExists =
        !runningRunExists &&
        backgroundWorkHoldsCompletion(
          derivePendingBackgroundWork({
            latestRun: projection.runs.findLast((run) => run.status !== "queued"),
            providerThreads: projection.providerThreads,
            turnItems: projection.turnItems.filter(
              (item) => item.type !== "subagent" || item.origin !== "app_owned",
            ),
            activeProviderThreadId: projection.thread.activeProviderThreadId,
            runs: projection.runs,
          }),
        );
      const blocker = blockingRequestExists
        ? "is waiting on an approval or question. Answer it before settling."
        : runningRunExists
          ? "is still running. Stop it before settling."
          : queuedMessageExists
            ? "has a queued message. Send it or remove it from the queue before settling."
            : awaitedSessionWorkExists
              ? "is still running background agents or commands, and settling would end them. Wait for them to finish, or press Stop, then settle."
              : null;
      if (blocker !== null) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Thread ${command.threadId} ${blocker}`,
        });
      }

      for (const request of pendingRequests) {
        yield* dispatchRuntimeRequestRespond(
          {
            type: "runtime-request.respond",
            commandId: command.commandId,
            threadId: command.threadId,
            requestId: request.id,
            decision: "cancel",
          },
          events,
          effects,
        );
      }
      for (const run of automaticQueuedRuns) {
        yield* dispatchQueuedRunCancel(
          {
            type: "queued-run.cancel",
            commandId: command.commandId,
            threadId: command.threadId,
            runId: run.id,
          },
          events,
          "cohort",
        );
      }
    }

    const needsProviderState =
      command.type === "thread.runtime-mode.set" ||
      command.type === "thread.model-selection.set" ||
      command.type === "provider.switch" ||
      command.type === "thread.archive" ||
      command.type === "thread.settle" ||
      (command.type === "thread.metadata.update" &&
        command.worktreePath !== undefined &&
        command.worktreePath !== thread.worktreePath);
    const providerContext = needsProviderState
      ? yield* projectionStore
          .getThreadProviderContext(
            command.threadId,
            command.type === "thread.model-selection.set" || command.type === "provider.switch"
              ? command.modelSelection.instanceId
              : undefined,
          )
          .pipe(mapDispatchError(command))
      : null;
    const providerSwitchPlan =
      command.type === "thread.model-selection.set" || command.type === "provider.switch"
        ? yield* Effect.gen(function* () {
            yield* providerAdapters.get(command.modelSelection.instanceId).pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestratorProviderAdapterError({
                    commandId: command.commandId,
                    providerInstanceId: command.modelSelection.instanceId,
                    cause,
                  }),
              ),
            );
            const plan = yield* providerSwitchService
              .plan({
                projection: providerContext!,
                targetModelSelection: command.modelSelection,
              })
              .pipe(mapDispatchError(command));
            if (plan.instanceChanged || plan.releaseProviderSessionIds.length > 0) {
              const projection = yield* loadProjectionForCommand(command, ["runs"], {
                turnItemTypes: [],
              });
              if (projection.runs.some(isActiveRun)) {
                return yield* new OrchestratorProviderSelectionBusyError({
                  commandId: command.commandId,
                  threadId: command.threadId,
                });
              }
            }
            return plan;
          })
        : null;

    // Archive and settle stop idle background work; serialized commands prevent starts racing detach.
    // Settlement rejects active or blocked runs.
    const detachSessionIds = new Set(
      command.type === "thread.archive" || command.type === "thread.settle"
        ? (providerContext?.providerSessions ?? []).map((session) => session.id)
        : command.type === "thread.metadata.update" &&
            command.worktreePath !== undefined &&
            command.worktreePath !== thread.worktreePath
          ? (providerContext?.providerSessions ?? []).map((session) => session.id)
          : command.type === "thread.runtime-mode.set"
            ? (providerContext?.providerSessions ?? [])
                .filter(
                  (session) => !session.capabilities.sessions.supportsRuntimeModeSwitchInSession,
                )
                .map((session) => session.id)
            : (providerSwitchPlan?.releaseProviderSessionIds ?? []),
    );
    const liveSessions = (providerContext?.providerSessions ?? []).filter(
      (session) =>
        detachSessionIds.has(session.id) &&
        session.status !== "stopped" &&
        session.status !== "error",
    );
    if (
      command.type !== "thread.archive" &&
      command.type !== "thread.settle" &&
      liveSessions.length > 0
    ) {
      // The provider context holds only the active and target provider threads; a session kept
      // busy by an earlier queued hand-off owns neither, so probe every thread of this one.
      const { providerThreads } = yield* projectionStore
        .getThreadRecords(command.threadId, ["providerThreads"], {
          omitSettledSubagentRecords: true,
        })
        .pipe(mapDispatchError(command));
      for (const session of liveSessions) {
        if (yield* sessionHasBackgroundWork(session, providerThreads)) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause:
              "The current session is still running background agents or commands, and this change would end them. Wait for them to finish, or press Stop, then try again.",
          });
        }
      }
    }

    const now = yield* DateTime.now;
    if (command.type === "provider.switch" && command.continueQueuedFrom !== undefined) {
      if (!composerModelPicksEqual(thread.modelSelection, command.continueQueuedFrom)) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          stale: true,
          cause: "The thread's selection changed before continuing its queue.",
        });
      }
      const { runs, turnItems } = yield* loadProjectionForCommand(command, ["runs", "turnItems"]);
      yield* retargetQueuedMessages({
        command,
        events,
        now,
        runs: runs.filter(
          (run) =>
            run.status === "queued" &&
            composerModelPicksEqual(run.modelSelection, thread.modelSelection),
        ),
        selection: command.modelSelection,
        providerThreadId:
          rootProviderThreadsForProvider(
            { ...providerContext!, runs, turnItems },
            command.modelSelection.instanceId,
          )[0]?.id ?? null,
      });
    }
    if (
      (command.type === "thread.metadata.update" || command.type === "thread.limit-recovery.arm") &&
      command.limitRecovery != null
    ) {
      const projection = yield* loadProjectionForCommand(
        command,
        ["runs", "runtimeRequests", "turnItems"],
        { turnItemTypes: ["error"] },
      );
      const run = usageLimitBlockedRun(projection.runs, projection.turnItems, null);
      const failure = latestRootProviderFailure(run, projection.turnItems);
      const resetMs = Date.parse(command.limitRecovery.resetAt);
      if (command.limitRecovery.snooze === true && resetMs <= DateTime.toEpochMillis(now)) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "The reset time has passed. Retry the thread manually.",
        });
      }
      if (thread.settledOverride === "settled") {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "The thread is settled. Un-settle it to resume at the reset.",
        });
      }
      if (
        !Number.isFinite(resetMs) ||
        thread.archivedAt !== null ||
        run?.id !== command.limitRecovery.runId ||
        failure?.class !== "usage_limit" ||
        failure.resetAt !== command.limitRecovery.resetAt ||
        resetMs <= DateTime.toEpochMillis(run.completedAt ?? run.requestedAt) ||
        projection.runtimeRequests.some((request) => request.status === "pending")
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "The provider limit changed before recovery could be configured.",
        });
      }
    }
    let restoredUnsettledAt: DateTime.Utc | null | undefined;
    if (command.type === "thread.unsettle" && command.restoreUnsettledAt !== undefined) {
      const parsed =
        command.restoreUnsettledAt === null
          ? Option.some(null)
          : DateTime.make(command.restoreUnsettledAt);
      if (Option.isNone(parsed)) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Thread ${command.threadId} unsettle anchor ${command.restoreUnsettledAt} is not a valid time.`,
        });
      }
      restoredUnsettledAt = parsed.value;
    }
    let snoozedUntil: DateTime.Utc | null = null;
    if (command.type === "thread.snooze") {
      const projection = yield* loadProjectionForCommand(command, ["runs", "runtimeRequests"], {
        turnItemTypes: [],
      });
      const parsedSnoozedUntil = DateTime.make(command.snoozedUntil);
      if (
        Option.isNone(parsedSnoozedUntil) ||
        DateTime.toEpochMillis(parsedSnoozedUntil.value) <= DateTime.toEpochMillis(now)
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Thread ${command.threadId} snooze wake time ${command.snoozedUntil} is not in the future.`,
        });
      }
      if (
        projection.runtimeRequests.some(
          (request) => request.status === "pending" && request.kind !== "user_input",
        )
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Thread ${command.threadId} has a pending approval and cannot be snoozed.`,
        });
      }
      const queuedRuns = projection.runs.filter((run) => run.status === "queued");
      const queuedMessages =
        queuedRuns.length === 0
          ? []
          : (yield* loadProjectionForCommand(command, ["messages"], {
              messageIds: queuedRuns.map((run) => run.userMessageId),
            })).messages;
      const automaticMessageIds = new Set(
        queuedMessages
          .filter(
            (message) =>
              message.notification !== undefined || message.delegatedCompletion !== undefined,
          )
          .map((message) => message.id),
      );
      const userRuns = queuedRuns.filter((run) => !automaticMessageIds.has(run.userMessageId));
      // User work waiting behind a usage limit cannot start until the reset or the user acts.
      const latest = latestExecutedRun(projection.runs);
      const limitRecords =
        userRuns.length === 0 || latest?.status !== "failed"
          ? null
          : yield* loadProjectionForCommand(command, ["turnItems", "providerSessions"], {
              turnItemTypes: ["error"],
              turnItemRunIds: [latest.id],
            });
      const heldBehindLimit =
        limitRecords !== null &&
        userRuns.every((run) =>
          usageLimitHoldsQueue({ ...limitRecords, runs: projection.runs }, run.providerInstanceId),
        );
      if (userRuns.length > 0 && !heldBehindLimit) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Thread ${command.threadId} has a queued run and cannot be snoozed.`,
        });
      }
      snoozedUntil = parsedSnoozedUntil.value;
    }
    let markUnreadVisitedAt: DateTime.Utc | null = null;
    if (command.type === "thread.mark-unread") {
      const shell = yield* projectionStore
        .getThreadShell(command.threadId)
        .pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
          ),
        );
      const latestRunCompletedAt = shell?.latestRunCompletedAt ?? null;
      if (latestRunCompletedAt === null) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Thread ${command.threadId} has no completed run to mark unread.`,
        });
      }
      markUnreadVisitedAt = DateTime.subtract(latestRunCompletedAt, { milliseconds: 1 });
    }
    const updatedThread: OrchestrationV2AppThread = (() => {
      switch (command.type) {
        case "thread.archive":
          return {
            ...thread,
            archivedAt: now,
            titleRegeneration: null,
            organizeAfterRun: null,
            guestShare: null,
            pullRequests: thread.pullRequests?.map((link) => withPullRequestWatch(link, undefined)),
            updatedAt: now,
          };
        case "thread.unarchive":
          return { ...thread, archivedAt: null, updatedAt: now };
        case "thread.settle": {
          const wasPinned = thread.pinnedAt != null;
          const alreadySettled =
            thread.settledOverride === "settled" && thread.settledAt !== null && !wasPinned;
          return {
            ...thread,
            settledOverride: "settled",
            settledAt: alreadySettled ? thread.settledAt : (command.settledAt ?? now),
            // Settled threads refuse recovery, so an armed resume would stay hidden until un-settled.
            limitRecovery: thread.limitRecovery
              ? { ...thread.limitRecovery, autoResume: false, snooze: false }
              : thread.limitRecovery,
            settledReason: alreadySettled
              ? thread.settledReason
              : (options?.autoSettledReason ?? command.settledReason ?? "user"),
            // Auto-settles land here too, and must not drop an archive the agent asked for.
            organizeAfterRun:
              thread.organizeAfterRun?.action === "settle" ? null : thread.organizeAfterRun,
            pullRequests: thread.pullRequests?.map((link) => withPullRequestWatch(link, undefined)),
            unsettledAt: null,
            pinnedAt: null,
            pinOrderKey: null,
            activeOrderKey: null,
            snoozedUntil: null,
            snoozedAt: null,
            updatedAt:
              alreadySettled && thread.snoozedUntil == null && thread.snoozedAt == null
                ? thread.updatedAt
                : now,
          };
        }
        case "thread.unsettle": {
          const alreadyPinnedActive = thread.settledOverride === "active";
          return {
            ...thread,
            settledOverride: "active",
            settledAt: null,
            unsettledAt: alreadyPinnedActive
              ? (thread.unsettledAt ?? null)
              : restoredUnsettledAt === undefined
                ? now
                : restoredUnsettledAt,
            settledReason: null,
            // Keeping the thread active outranks a settle its agent asked for earlier.
            organizeAfterRun: null,
            updatedAt: alreadyPinnedActive ? thread.updatedAt : now,
          };
        }
        case "thread.snooze": {
          // Re-snoozing acknowledges the latest wake even at the same time; commandId deduplicates retries.
          // A snooze hides the thread until later, which outranks its agent's turn-end request.
          const snoozed = {
            ...thread,
            snoozedUntil,
            snoozedAt: now,
            organizeAfterRun: null,
            updatedAt: now,
          };
          if (!thread.limitRecovery) return { ...snoozed, limitRecovery: null };
          // The person's snooze replaces a limit stop's hide.
          const { snoozeBySettings: _replacedHide, ...recovery } = thread.limitRecovery;
          return { ...snoozed, limitRecovery: { ...recovery, snooze: false } };
        }
        case "thread.unsnooze": {
          const alreadyAwake = thread.snoozedUntil == null;
          return {
            ...thread,
            snoozedUntil: null,
            snoozedAt: null,
            lastSnoozeWakeAt: alreadyAwake ? thread.lastSnoozeWakeAt : now,
            updatedAt: alreadyAwake ? thread.updatedAt : now,
          };
        }
        case "thread.auto-settle.set": {
          const unchanged = command.enabled === (thread.autoSettleDisabledAt == null);
          return {
            ...thread,
            autoSettleDisabledAt: command.enabled ? null : (thread.autoSettleDisabledAt ?? now),
            updatedAt: unchanged ? thread.updatedAt : now,
          };
        }
        case "thread.later.set": {
          // Like a reorder, putting a wait off is not thread activity, so updatedAt stays.
          if (!command.later) return { ...thread, laterAt: null };
          return { ...thread, laterAt: now };
        }
        case "thread.pin": {
          const alreadyPinned = thread.pinnedAt != null;
          const promotes = thread.settledOverride === "settled" || thread.snoozedUntil != null;
          return {
            ...thread,
            pinnedAt: alreadyPinned ? thread.pinnedAt : now,
            ...(alreadyPinned || command.orderKey === undefined
              ? {}
              : { pinOrderKey: command.orderKey }),
            settledOverride:
              thread.settledOverride === "settled" ? "active" : thread.settledOverride,
            settledAt: thread.settledOverride === "settled" ? null : thread.settledAt,
            ...(thread.settledOverride === "settled" ? { unsettledAt: now } : {}),
            settledReason: thread.settledOverride === "settled" ? null : thread.settledReason,
            snoozedUntil: null,
            snoozedAt: null,
            lastSnoozeWakeAt: thread.snoozedUntil == null ? thread.lastSnoozeWakeAt : now,
            // Pinning keeps the thread in view, which outranks its agent's turn-end request.
            organizeAfterRun: null,
            updatedAt: alreadyPinned && !promotes ? thread.updatedAt : now,
          };
        }
        case "thread.unpin": {
          const alreadyUnpinned = thread.pinnedAt == null;
          return {
            ...thread,
            pinnedAt: null,
            pinOrderKey: null,
            updatedAt: alreadyUnpinned ? thread.updatedAt : now,
          };
        }
        case "thread.pin.reorder": {
          const keyUnchanged = thread.pinOrderKey === command.orderKey;
          return {
            ...thread,
            pinOrderKey: command.orderKey,
            updatedAt: keyUnchanged ? thread.updatedAt : now,
          };
        }
        case "thread.active.reorder": {
          return {
            ...thread,
            activeOrderKey: command.orderKey,
            updatedAt: thread.updatedAt,
          };
        }
        case "thread.tag.set": {
          const current = thread.tags ?? [];
          return {
            ...thread,
            tags: command.tagged
              ? current.includes(command.tag)
                ? current
                : [...current, command.tag]
              : current.filter((tag) => tag !== command.tag),
          };
        }
        case "thread.notification-level.set":
          return { ...thread, notificationLevel: command.notificationLevel };
        case "thread.color.set":
          return { ...thread, color: command.color };
        case "thread.folder.set": {
          const { folder: _previous, ...rest } = thread;
          return command.folder === null ? rest : { ...rest, folder: command.folder };
        }
        case "thread.artifact.hide": {
          const current = thread.hiddenArtifacts ?? [];
          return {
            ...thread,
            hiddenArtifacts: command.hidden
              ? current.includes(command.attachmentId)
                ? current
                : [...current, command.attachmentId].slice(-MAX_HIDDEN_ARTIFACTS)
              : current.filter((id) => id !== command.attachmentId),
          };
        }
        case "thread.mark-unread": {
          // Retire the wake before rewinding the visit, preserving its settlement timer.
          const snoozeExpired =
            thread.snoozedUntil != null &&
            DateTime.toEpochMillis(thread.snoozedUntil) <= DateTime.toEpochMillis(now);
          return {
            ...thread,
            lastVisitedAt: markUnreadVisitedAt,
            ...(snoozeExpired
              ? { snoozedUntil: null, snoozedAt: null, lastSnoozeWakeAt: thread.snoozedUntil }
              : {}),
          };
        }
        case "thread.organize-after-run.set":
          return command.onlyIfCurrent === undefined ||
            (thread.organizeAfterRun?.runId === command.onlyIfCurrent.runId &&
              thread.organizeAfterRun.action === command.onlyIfCurrent.action)
            ? { ...thread, organizeAfterRun: command.organizeAfterRun }
            : thread;
        case "thread.limit-recovery.arm":
          return {
            ...withLimitRecovery(thread, command.limitRecovery, command.commandId, now, true),
            updatedAt: now,
          };
        case "thread.metadata.update": {
          return {
            ...(command.limitRecovery === undefined
              ? thread
              : withLimitRecovery(thread, command.limitRecovery, command.commandId, now, false)),
            ...(command.title === undefined ? {} : { title: command.title, titleRenamed: true }),
            ...(command.branch === undefined ? {} : { branch: command.branch }),
            ...(command.worktreePath === undefined ? {} : { worktreePath: command.worktreePath }),
            ...(command.linkedPullRequest === undefined
              ? {}
              : {
                  linkedPullRequest: command.linkedPullRequest,
                  pullRequests: [
                    ...threadPullRequestsOf(thread).filter(
                      (link) =>
                        !(
                          thread.linkedPullRequest &&
                          threadPullRequestKeysEqual(
                            link,
                            legacyThreadPullRequestKey(thread.linkedPullRequest),
                          )
                        ) &&
                        !(
                          command.linkedPullRequest &&
                          threadPullRequestKeysEqual(
                            link,
                            legacyThreadPullRequestKey(command.linkedPullRequest),
                          )
                        ),
                    ),
                    ...(command.linkedPullRequest
                      ? [legacyPullRequestLink(thread, command.linkedPullRequest, now)]
                      : []),
                  ],
                }),
            ...(command.regenerateTitle === true
              ? { titleRegeneration: { requestId: command.commandId, startedAt: now } }
              : command.regenerateTitle === false || command.title !== undefined
                ? { titleRegeneration: null }
                : {}),
            updatedAt: now,
          };
        }
        case "thread.pull-request.link":
        case "thread.pull-request.unlink":
        case "thread.pull-request-link.sync": {
          const key = normalizeThreadPullRequestKey(command);
          const links = threadPullRequestsOf(thread);
          const existing = links.find((link) => threadPullRequestKeysEqual(link, key));
          let pullRequests = links;
          if (command.type === "thread.pull-request.link") {
            const undismisses =
              existing?.source === "stack-dismissed" &&
              command.source !== "stack" &&
              command.source !== "stack-dismissed";
            if (existing && !undismisses) return thread;
            const link = existing
              ? {
                  ...existing,
                  source: command.source,
                  url: canonicalizeGitCafePullRequestUrl(command.url),
                  ...(command.repositoryWebUrl !== undefined && {
                    repositoryWebUrl: command.repositoryWebUrl,
                  }),
                }
              : {
                  ...key,
                  url: canonicalizeGitCafePullRequestUrl(command.url),
                  ...(command.repositoryWebUrl !== undefined && {
                    repositoryWebUrl: command.repositoryWebUrl,
                  }),
                  source: command.source,
                  linkedAt: DateTime.formatIso(now),
                  snapshot: null,
                  stack: null,
                };
            const branch = thread.branchPullRequest;
            const branchKey = branch ? legacyThreadPullRequestKey(branch) : null;
            // A link hides the branch pull request, so the first one keeps it: always when the
            // user links, and for one opened here when it is in another repository, such as a
            // tracked one.
            const keepsBranchPullRequest =
              command.source === "manual" ||
              (command.source === "created" &&
                branchKey !== null &&
                (branchKey.host !== key.host || branchKey.repository !== key.repository));
            pullRequests = [
              ...(keepsBranchPullRequest &&
              branch &&
              branchKey &&
              visibleThreadPullRequests(links).length === 0 &&
              !threadPullRequestKeysEqual(branchKey, key) &&
              !links.some((entry) => threadPullRequestKeysEqual(entry, branchKey))
                ? [
                    {
                      ...branchKey,
                      url: canonicalizeGitCafePullRequestUrl(branch.url),
                      source: "manual" as const,
                      linkedAt: DateTime.formatIso(now),
                      snapshot: null,
                      stack: null,
                    },
                  ]
                : []),
              ...links.filter((entry) => !threadPullRequestKeysEqual(entry, key)),
              link,
            ];
          } else if (command.type === "thread.pull-request.unlink") {
            if (!existing) return thread;
            const belongsToStack =
              existing.source === "stack" ||
              existing.stack !== null ||
              links.some(
                (link) =>
                  link.host.toLowerCase() === key.host &&
                  link.repository.toLowerCase() === key.repository &&
                  link.stack?.layers.some((layer) => layer.number === key.number),
              );
            pullRequests = belongsToStack
              ? links.map((link) =>
                  link === existing
                    ? {
                        ...withPullRequestWatch(link, undefined),
                        source: "stack-dismissed" as const,
                      }
                    : link,
                )
              : links.filter((link) => link !== existing);
          } else {
            if (!existing) return thread;
            pullRequests = links.map((link) => {
              if (link !== existing) return link;
              const { readySince, ...synced } = link;
              if (!isPullRequestReadyToLand(command.snapshot)) {
                return {
                  ...synced,
                  blockedAt: command.snapshot?.syncedAt ?? DateTime.formatIso(now),
                  snapshot: command.snapshot,
                  stack: command.stack,
                };
              }
              // Kept across ready syncs, so its wait to land counts from when it became ready. A
              // link synced ready before this was recorded keeps the age it was ranked by.
              return {
                ...synced,
                readySince: isPullRequestReadyToLand(link.snapshot)
                  ? (readySince ?? link.linkedAt)
                  : DateTime.formatIso(now),
                snapshot: command.snapshot,
                stack: command.stack,
              };
            });
          }
          return {
            ...thread,
            pullRequests,
            linkedPullRequest:
              thread.linkedPullRequest &&
              pullRequests.some(
                (link) =>
                  link.source !== "stack-dismissed" &&
                  threadPullRequestKeysEqual(
                    link,
                    legacyThreadPullRequestKey(thread.linkedPullRequest!),
                  ),
              )
                ? thread.linkedPullRequest
                : null,
            updatedAt: command.type === "thread.pull-request-link.sync" ? thread.updatedAt : now,
          };
        }
        case "thread.issue.link":
        case "thread.issue.unlink": {
          const links = thread.issues ?? [];
          const existing = links.find((link) => threadIssueKeysEqual(link, command));
          if (command.type === "thread.issue.unlink") {
            if (!existing) return thread;
            return { ...thread, issues: links.filter((link) => link !== existing), updatedAt: now };
          }
          if (existing) return thread;
          return {
            ...thread,
            issues: [
              ...links,
              {
                tracker: command.tracker,
                host: command.host.trim().toLowerCase(),
                scope: command.scope.trim(),
                key: command.key.trim(),
                projectId: command.projectId,
                url: command.url,
                displayKey: command.displayKey,
                title: command.title,
                source: command.source,
                linkedAt: DateTime.formatIso(now),
              },
            ],
            updatedAt: now,
          };
        }
        case "thread.pull-request-watch.checks-reopen": {
          const linked = threadPullRequestsOf(thread);
          if (!linked.some((link) => link.watch?.checksPending !== undefined)) return thread;
          return {
            ...thread,
            pullRequests: linked.map((link) =>
              link.watch?.checksPending === undefined
                ? link
                : { ...link, watch: withoutChecksAnswer(link.watch) },
            ),
          };
        }
        case "thread.pull-request.watch":
        case "thread.pull-request-watch.sync": {
          const key = normalizeThreadPullRequestKey(command);
          const startedAt = DateTime.formatIso(now);
          const linked = threadPullRequestsOf(thread);
          const visible = (link: ThreadPullRequestLink) =>
            link.source !== "stack-dismissed" && threadPullRequestKeysEqual(link, key);
          const dismissed = linked.find((link) => threadPullRequestKeysEqual(link, key));
          const links =
            command.type === "thread.pull-request.watch" &&
            command.watching &&
            command.link !== undefined &&
            !linked.some(visible)
              ? [
                  ...linked.filter((link) => !threadPullRequestKeysEqual(link, key)),
                  {
                    ...key,
                    url: canonicalizeGitCafePullRequestUrl(command.link.url),
                    ...((command.link.repositoryWebUrl ?? dismissed?.repositoryWebUrl) !==
                      undefined && {
                      repositoryWebUrl:
                        command.link.repositoryWebUrl ?? dismissed?.repositoryWebUrl,
                    }),
                    source: command.link.source,
                    linkedAt: startedAt,
                    snapshot: null,
                    stack: null,
                    ...(dismissed?.endedWatch && { endedWatch: dismissed.endedWatch }),
                  },
                ]
              : linked;
          const existing = links.find(visible);
          if (existing === undefined) return thread;
          const watch =
            command.type === "thread.pull-request-watch.sync"
              ? existing.watch?.startedAt === command.startedAt
                ? syncedPullRequestWatch(existing.watch, command)
                : existing.watch
              : !command.watching
                ? undefined
                : withUntil(
                    existing.watch ?? {
                      startedAt,
                      headSha: null,
                      failedChecks: [],
                      passed: false,
                      passedChecks: [],
                      conflicting: false,
                      // Watching again must not repeat check or conflict news the last watch told.
                      ...(existing.endedWatch && {
                        headSha: existing.endedWatch.headSha,
                        failedChecks: existing.endedWatch.failedChecks,
                        passed: existing.endedWatch.passed,
                        passedChecks: existing.endedWatch.passedChecks,
                        conflicting: existing.endedWatch.conflicting,
                        rebaseRequired: existing.endedWatch.rebaseRequired,
                      }),
                      awaitingBaseline: existing.endedWatch
                        ? existing.endedWatch.awaitingBaseline
                        : "all",
                      ...(existing.endedWatch?.owedChecks !== undefined && {
                        owedChecks: existing.endedWatch.owedChecks,
                      }),
                      ...(existing.endedWatch?.awaitingApproval !== undefined && {
                        awaitingApproval: existing.endedWatch.awaitingApproval,
                      }),
                      ...(existing.endedWatch?.approvalAnnounced !== undefined && {
                        approvalAnnounced: existing.endedWatch.approvalAnnounced,
                      }),
                      // CI pending with no failure yet at the start may fail before the first
                      // read. A caller's fresh read beats the link's last sync; a finished-checks
                      // answer kept from the last watch may be an older head's.
                      ...((command.type === "thread.pull-request.watch" &&
                      command.checksPending !== undefined
                        ? command.checksPending
                        : existing.snapshot?.checksState === "pending" ||
                          existing.endedWatch?.checksPending === true) && { checksPending: true }),
                      ...(existing.endedWatch?.checksAwaitedSince !== undefined && {
                        checksAwaitedSince: existing.endedWatch.checksAwaitedSince,
                      }),
                      remarksThrough: startedAt,
                      remarkIds: [],
                      wakes: 0,
                    },
                    command.until,
                  );
          if (watch === existing.watch && links === linked) return thread;
          const final =
            command.type === "thread.pull-request-watch.sync" && watch === undefined
              ? command.endedWatch
              : undefined;
          return {
            ...thread,
            pullRequests: links.map((link) =>
              link === existing
                ? withPullRequestWatch(final ? { ...link, watch: final } : link, watch)
                : link,
            ),
            updatedAt: command.type === "thread.pull-request.watch" ? now : thread.updatedAt,
          };
        }
        case "thread.pull-request.sync":
          return {
            ...thread,
            branchPullRequest: command.branchPullRequest,
            ...(command.linkedPullRequest === undefined
              ? {}
              : {
                  linkedPullRequest: command.linkedPullRequest,
                  pullRequests: [
                    ...threadPullRequestsOf(thread).filter(
                      (link) =>
                        !(
                          thread.linkedPullRequest &&
                          threadPullRequestKeysEqual(
                            link,
                            legacyThreadPullRequestKey(thread.linkedPullRequest),
                          )
                        ) &&
                        !(
                          command.linkedPullRequest &&
                          threadPullRequestKeysEqual(
                            link,
                            legacyThreadPullRequestKey(command.linkedPullRequest),
                          )
                        ),
                    ),
                    ...(command.linkedPullRequest
                      ? [legacyPullRequestLink(thread, command.linkedPullRequest, now)]
                      : []),
                  ],
                }),
            updatedAt: thread.updatedAt,
          };
        case "thread.title.regeneration.complete":
          return thread.titleRegeneration?.requestId === command.requestId
            ? {
                ...thread,
                ...(command.title === undefined
                  ? {}
                  : { title: command.title, titleRenamed: false }),
                ...(command.outcome === undefined
                  ? {}
                  : {
                      lastTitleRegeneration: {
                        ...command.outcome,
                        requestId: command.requestId,
                        completedAt: now,
                      },
                    }),
                titleRegeneration: null,
                updatedAt: now,
              }
            : thread;
        case "thread.runtime-mode.set":
          return { ...thread, runtimeMode: command.runtimeMode, updatedAt: now };
        case "thread.interaction-mode.set":
          return { ...thread, interactionMode: command.interactionMode, updatedAt: now };
        case "thread.model-selection.set":
        case "provider.switch": {
          const preservedOwner =
            command.modelSelection.quotaAwareAuto === true &&
            modelSelectionsEqual(thread.modelSelection, command.modelSelection)
              ? thread.autoRouteOwnerRunId
              : undefined;
          return {
            ...withThreadModelSelection(thread, command.modelSelection, preservedOwner),
            updatedAt: now,
          };
        }
      }
    })();
    if (command.type === "thread.pull-request-watch.checks-reopen") {
      if (updatedThread === thread) return;
      yield* emit(
        events,
        command,
      )({
        type: "thread.pull-request-synced",
        threadId: command.threadId,
        providerInstanceId: updatedThread.providerInstanceId,
        occurredAt: now,
        payload: updatedThread,
      });
      return;
    }
    // A request that is no longer the stored one changes nothing, so it tells no client.
    if (command.type === "thread.organize-after-run.set" && updatedThread === thread) return;
    if (
      command.type === "thread.pull-request-link.sync" ||
      command.type === "thread.pull-request-watch.sync"
    ) {
      if (updatedThread === thread) return;
      const link = threadPullRequestsOf(updatedThread).find((candidate) =>
        threadPullRequestKeysEqual(candidate, normalizeThreadPullRequestKey(command)),
      );
      if (link === undefined) return;
      yield* emit(
        events,
        command,
      )({
        type: "thread.pull-request-link-updated",
        threadId: command.threadId,
        providerInstanceId: updatedThread.providerInstanceId,
        occurredAt: now,
        payload: link,
      });
      return;
    }
    const eventType = (() => {
      switch (command.type) {
        case "thread.archive":
          return "thread.archived" as const;
        case "thread.unarchive":
          return "thread.unarchived" as const;
        case "thread.settle":
          return "thread.settled" as const;
        case "thread.unsettle":
          return "thread.unsettled" as const;
        case "thread.snooze":
          return "thread.snoozed" as const;
        case "thread.unsnooze":
          return "thread.unsnoozed" as const;
        case "thread.auto-settle.set":
          return "thread.auto-settle-set" as const;
        case "thread.later.set":
          return "thread.later-set" as const;
        case "thread.pin":
          return "thread.pinned" as const;
        case "thread.unpin":
          return "thread.unpinned" as const;
        case "thread.pin.reorder":
          return "thread.pin-reordered" as const;
        case "thread.active.reorder":
          return "thread.active-reordered" as const;
        case "thread.tag.set":
          return "thread.tags-updated" as const;
        case "thread.notification-level.set":
          return "thread.notification-level-updated" as const;
        case "thread.color.set":
          return "thread.color-updated" as const;
        case "thread.folder.set":
          return "thread.folder-updated" as const;
        case "thread.artifact.hide":
          return "thread.artifacts-updated" as const;
        case "thread.mark-unread":
          return "thread.marked-unread" as const;
        case "thread.metadata.update":
        case "thread.limit-recovery.arm":
        case "thread.organize-after-run.set":
        case "thread.title.regeneration.complete":
          return "thread.metadata-updated" as const;
        case "thread.pull-request.link":
        case "thread.pull-request.unlink":
        case "thread.pull-request.watch":
        case "thread.pull-request.sync":
          return "thread.pull-request-synced" as const;
        case "thread.issue.link":
        case "thread.issue.unlink":
          return "thread.issue-synced" as const;
        case "thread.runtime-mode.set":
          return "thread.runtime-mode-updated" as const;
        case "thread.interaction-mode.set":
          return "thread.interaction-mode-updated" as const;
        case "thread.model-selection.set":
          return thread.providerInstanceId === command.modelSelection.instanceId
            ? ("thread.model-selection-updated" as const)
            : ("thread.provider-switched" as const);
        case "provider.switch":
          return "thread.provider-switched" as const;
      }
    })();
    yield* emit(
      events,
      command,
    )({
      type: eventType,
      threadId: command.threadId,
      providerInstanceId: updatedThread.providerInstanceId,
      occurredAt: now,
      payload: updatedThread,
    });
    // Archiving ends the guest share, so its waiting files go too.
    yield* releaseGuestAttachments(command, thread.guestShare, updatedThread.guestShare, effects);

    if (
      command.type === "thread.model-selection.set" &&
      providerSwitchPlan !== null &&
      !providerSwitchPlan.instanceChanged &&
      providerSwitchPlan.releaseProviderSessionIds.length === 0
    ) {
      const { providerThread, providerTurn } = yield* projectionStore
        .getRunningTurnContext(command.threadId)
        .pipe(mapDispatchError(command));
      const providerSessionId = providerThread?.providerSessionId;
      if (providerThread !== undefined && providerTurn !== undefined && providerSessionId) {
        const session = yield* providerSessions.get(providerSessionId).pipe(
          Effect.mapError(
            (cause) =>
              new OrchestratorDispatchError({
                commandId: command.commandId,
                commandType: command.type,
                cause,
              }),
          ),
        );
        if (Option.isSome(session) && session.value.applyModelSelection !== undefined) {
          yield* Ref.update(effects, (existing) => [
            ...existing,
            {
              id: `effect:${command.commandId}:provider-session.apply-model-selection`,
              commandId: command.commandId,
              threadId: command.threadId,
              request: {
                type: "provider-session.apply-model-selection",
                providerSessionId,
                providerThreadId: providerThread.id,
                modelSelection: command.modelSelection,
              },
            } satisfies PendingOrchestrationEffectV2,
          ]);
        }
      }
    }

    // Queued even while no session is live: it runs after any in-flight turn start publishes one.
    if (
      (command.type === "thread.metadata.update" ||
        command.type === "thread.title.regeneration.complete") &&
      updatedThread.title !== thread.title
    ) {
      yield* Ref.update(effects, (existing) => [
        ...existing,
        {
          id: `effect:${command.commandId}:provider-session.apply-thread-title`,
          commandId: command.commandId,
          threadId: command.threadId,
          request: { type: "provider-session.apply-thread-title", title: updatedThread.title },
        } satisfies PendingOrchestrationEffectV2,
      ]);
    }

    if (command.type === "thread.metadata.update" && command.regenerateTitle === true) {
      yield* Ref.update(effects, (existing) => [
        ...existing,
        pendingThreadTitleGenerationEffect(command.commandId, command.threadId, {
          type: "regenerate",
        }),
      ]);
    }

    if (command.type === "thread.archive") {
      const projection = yield* loadProjectionForCommand(
        command,
        ["runs", "attempts", "nodes", "subagents", "messages"],
        { turnItemTypes: [], messageRoles: ["user"] },
      );
      const emitEvent = emit(events, command);
      const activeRunIds = new Set(
        projection.runs
          .filter((run) => run.status === "queued" || run.status === "preparing")
          .map((run) => run.id),
      );
      const preparingRuns = projection.runs.filter((run) => run.status === "preparing");
      const preparationItems =
        preparingRuns.length === 0
          ? []
          : (yield* loadProjectionForCommand(command, ["turnItems"], {
              turnItemTypes: ["command_execution"],
              turnItemRunIds: preparingRuns.map((run) => run.id),
            })).turnItems;
      for (const run of projection.runs.filter((candidate) => activeRunIds.has(candidate.id))) {
        yield* emitEvent({
          type: "run.updated",
          threadId: command.threadId,
          runId: run.id,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: { ...run, status: "cancelled", queuePosition: null, completedAt: now },
        });
      }
      for (const run of preparingRuns) {
        const preparationItem = preparationItems.find(
          (item) =>
            item.runId === run.id &&
            item.type === "command_execution" &&
            item.input === WORKSPACE_PREPARATION_INPUT &&
            item.status === "running",
        );
        if (preparationItem === undefined) continue;
        yield* emitEvent({
          type: "turn-item.updated",
          threadId: command.threadId,
          runId: run.id,
          nodeId: preparationItem.nodeId ?? undefined,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: {
            ...preparationItem,
            status: "cancelled",
            title: "Workspace preparation cancelled",
            completedAt: now,
            updatedAt: now,
          },
        });
      }
      for (const attempt of projection.attempts.filter(
        (candidate) =>
          activeRunIds.has(candidate.runId) &&
          (candidate.status === "pending" || candidate.status === "running"),
      )) {
        const run = projection.runs.find((candidate) => candidate.id === attempt.runId)!;
        yield* emitEvent({
          type: "run-attempt.updated",
          threadId: command.threadId,
          runId: attempt.runId,
          nodeId: attempt.rootNodeId,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: { ...attempt, status: "cancelled", completedAt: now },
        });
      }
      for (const node of projection.nodes.filter(
        (candidate) =>
          candidate.runId !== null &&
          activeRunIds.has(candidate.runId) &&
          ["pending", "running", "waiting"].includes(candidate.status),
      )) {
        const run = projection.runs.find((candidate) => candidate.id === node.runId)!;
        yield* emitEvent({
          type: "node.updated",
          threadId: command.threadId,
          runId: run.id,
          nodeId: node.id,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: { ...node, status: "cancelled", completedAt: now },
        });
      }
      yield* disposeAllDelegatedCompletionCohorts({
        command,
        events,
        projection: yield* getProjectionWithPendingEvents(command.threadId, events),
        now,
        cancelQueuedDelivery: false,
      });
    }
    if (command.type === "thread.archive" || command.type === "thread.settle") {
      yield* closePendingLinkRequests({ command, events, threadId: command.threadId, now });
    }

    if (liveSessions.length > 0) {
      yield* Effect.forEach(
        liveSessions,
        (session) =>
          Effect.gen(function* () {
            yield* emit(
              events,
              command,
            )({
              type: "provider-session.detached",
              threadId: command.threadId,
              driver: session.driver,
              providerInstanceId: session.providerInstanceId,
              occurredAt: now,
              payload: {
                providerSessionId: session.id,
                detachedAt: now,
                reason:
                  command.type === "thread.archive"
                    ? "Thread archived."
                    : command.type === "thread.settle"
                      ? "Thread settled."
                      : command.type === "thread.metadata.update"
                        ? "Workspace changed."
                        : command.type === "thread.runtime-mode.set"
                          ? "Runtime mode changed."
                          : "Provider or model selection changed.",
              },
            });
            const pendingEffect = {
              id: `effect:${command.commandId}:provider-session.detach:${session.id}`,
              commandId: command.commandId,
              threadId: command.threadId,
              request: {
                type: "provider-session.detach",
                providerSessionId: session.id,
                detail:
                  command.type === "thread.archive"
                    ? "Thread archived."
                    : command.type === "thread.settle"
                      ? "Thread settled."
                      : command.type === "thread.metadata.update"
                        ? "Workspace changed."
                        : command.type === "thread.runtime-mode.set"
                          ? "Runtime mode changed."
                          : "Provider or model selection changed.",
                // Terminal detaches revoke MCP credentials; reattachments need other detach reasons to preserve them.
                ...(command.type === "thread.archive" ? { revokeMcpCredential: true } : {}),
              },
            } satisfies PendingOrchestrationEffectV2;
            yield* Ref.update(effects, (existing) => [...existing, pendingEffect]);
          }),
        { concurrency: 1, discard: true },
      );
    }

    if (command.type === "thread.archive") {
      yield* Ref.update(effects, (existing) => [
        ...existing,
        {
          id: `effect:${command.commandId}:terminal.cleanup`,
          commandId: command.commandId,
          threadId: command.threadId,
          request: { type: "terminal.cleanup" },
        } satisfies PendingOrchestrationEffectV2,
      ]);
    }
  });

  const dispatchProviderSessionDetach = Effect.fn("orchestrationV2.dispatch.providerSessionDetach")(
    function* (
      command: Extract<
        OrchestrationV2ServerCommand,
        { readonly type: "provider-session.detach" | "provider-session.detach-idle" }
      >,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
      effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
    ) {
      const projection = yield* projectionStore
        .getThreadRecords(command.threadId, ["providerSessions", "providerThreads", "runs"])
        .pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
          ),
        );
      const session = projection.providerSessions.find(
        (candidate) => candidate.id === command.providerSessionId,
      );
      if (session === undefined) {
        if (command.type === "provider-session.detach-idle") return;
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Provider session ${command.providerSessionId} does not belong to thread ${command.threadId}.`,
        });
      }
      if (
        command.type === "provider-session.detach-idle" &&
        (session.status === "stopped" ||
          session.status === "error" ||
          projection.providerThreads.find((thread) => thread.id === command.providerThreadId)
            ?.providerSessionId !== session.id ||
          projection.runs.some(
            (run) => run.providerThreadId === command.providerThreadId && isActiveRun(run),
          ))
      ) {
        return;
      }
      const now = yield* DateTime.now;
      yield* emit(
        events,
        command,
      )({
        type: "provider-session.detached",
        threadId: command.threadId,
        driver: session.driver,
        providerInstanceId: session.providerInstanceId,
        occurredAt: now,
        payload: {
          providerSessionId: session.id,
          detachedAt: now,
          ...(command.reason === undefined ? {} : { reason: command.reason }),
        },
      });
      const pendingEffect = {
        id: `effect:${command.commandId}:provider-session.detach:${command.providerSessionId}`,
        commandId: command.commandId,
        threadId: command.threadId,
        request: {
          type: "provider-session.detach",
          providerSessionId: command.providerSessionId,
          ...(command.reason === undefined ? {} : { detail: command.reason }),
        },
      } satisfies PendingOrchestrationEffectV2;
      yield* Ref.update(effects, (existing) => [...existing, pendingEffect]);
    },
  );

  const dispatchThreadProjectAdoptFolder = Effect.fn(
    "orchestrationV2.dispatch.threadProjectAdoptFolder",
  )(function* (
    command: Extract<
      OrchestrationV2ServerCommand,
      { readonly type: "thread.project.adopt-folder" }
    >,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    const reject = (cause: string) =>
      new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Thread ${command.threadId} ${cause}`,
      });
    const projection = yield* projectionStore
      .getThreadRecords(command.threadId, ["runs", "runtimeRequests"], { turnItemTypes: [] })
      .pipe(
        Effect.mapError(
          (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
        ),
      );
    const thread = projection.thread;
    if (thread.deletedAt !== null) return yield* reject("is deleted.");
    if (threadHasUnfinishedWork(projection)) {
      return yield* reject("still has work in progress. Finish or stop it first.");
    }
    const current = yield* projects.get(thread.projectId).pipe(mapDispatchError(command));
    const target = yield* projects.get(command.projectId).pipe(mapDispatchError(command));
    if (Option.isNone(target) || target.value.deletedAt !== null) {
      return yield* reject(`cannot move to missing project ${command.projectId}.`);
    }
    // The thread always lands in the project root, so the move must not change its cwd.
    const cwd = thread.worktreePath ?? Option.getOrUndefined(current)?.workspaceRoot;
    if (cwd !== target.value.workspaceRoot) {
      return yield* reject(`does not work in ${target.value.workspaceRoot}.`);
    }
    const now = yield* DateTime.now;
    yield* emit(
      events,
      command,
    )({
      type: "thread.metadata-updated",
      threadId: command.threadId,
      providerInstanceId: thread.providerInstanceId,
      occurredAt: now,
      payload: { ...thread, projectId: command.projectId, worktreePath: null, updatedAt: now },
    });
  });

  // A turn keeps the modes it started with, so a thread lowered since can hold a broader one.
  // A turn that recorded none is taken as unrestricted.
  const turnStartedModes = (
    attempts: ReadonlyArray<OrchestrationV2RunAttempt>,
    run: OrchestrationV2Run | undefined,
  ) =>
    attempts.find((attempt) => attempt.id === run?.activeAttemptId)?.startedModes ?? {
      runtimeMode: "full-access" as const,
      interactionMode: "default" as const,
    };

  // A parked steer is delivered later by the server, without the caller's limit, into a turn
  // whose modes are not recorded yet. Only a caller allowed any turn may park or rewrite one.
  const limitForbidsParkedSteer = Effect.gen(function* () {
    const limit = narrowToCeiling(yield* DispatchModeLimit, runtimeModeCeiling);
    return (
      limit !== undefined &&
      exceededDispatchModeLimit(limit, {
        runtimeMode: "full-access",
        interactionMode: "default",
      }) !== undefined
    );
  });

  const refuseAboveDispatchModeLimit = Effect.fn("orchestrationV2.dispatch.refuseAboveModeLimit")(
    function* (
      command: OrchestrationV2ServerCommand,
      threadId: ThreadId,
      modes: {
        readonly runtimeMode: RuntimeMode;
        readonly interactionMode: ProviderInteractionMode;
      },
    ) {
      const limit = narrowToCeiling(yield* DispatchModeLimit, runtimeModeCeiling);
      const exceeded = limit === undefined ? undefined : exceededDispatchModeLimit(limit, modes);
      if (limit === undefined || exceeded === undefined) return;
      const refusal = {
        threadId,
        mode: exceeded,
        runtimeMode: modes.runtimeMode,
        interactionMode: modes.interactionMode,
      };
      if (limit.refused !== undefined) yield* Ref.set(limit.refused, refusal);
      return yield* new OrchestratorThreadAboveModeLimitError({
        commandId: command.commandId,
        ...refusal,
      });
    },
  );

  const refuseAboveRuntimeModeCeiling = Effect.fn(
    "orchestrationV2.dispatch.refuseAboveRuntimeModeCeiling",
  )(function* (
    command: OrchestrationV2ServerCommand,
    events: ReadonlyArray<OrchestrationV2DomainEvent>,
  ) {
    if (runtimeModeCeiling === undefined) return;
    const runtimeModes = new Map<ThreadId, RuntimeMode>();
    for (const threadId of threadsStartingWork(events)) {
      const thread = yield* findThread(threadId);
      if (thread !== null) runtimeModes.set(threadId, thread.runtimeMode);
    }
    const refusal = runtimeModeCeilingRefusal(
      runtimeModeCeiling.maxRuntimeMode,
      events,
      runtimeModes,
    );
    if (refusal === undefined) return;
    return yield* new OrchestratorRuntimeModeAboveCeilingError({
      commandId: command.commandId,
      ...refusal,
      ...runtimeModeCeiling,
    });
  });

  const dispatchThreadFork = Effect.fn("orchestrationV2.dispatch.threadFork")(function* (
    command: Extract<OrchestrationV2Command, { readonly type: "thread.fork" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    yield* Effect.annotateCurrentSpan({
      "orchestration_v2.command_id": command.commandId,
      "orchestration_v2.command_type": command.type,
      "orchestration_v2.source_thread_id": command.sourceThreadId,
      "orchestration_v2.target_thread_id": command.targetThreadId,
      "orchestration_v2.source_point_type": command.sourcePoint.type,
    });

    const sourceProjection = yield* projectionStore
      .getThreadRecords(command.sourceThreadId, [
        "runs",
        ...(command.sourcePoint.type === "checkpoint" ? (["checkpoints"] as const) : []),
        "providerThreads",
        "providerTurns",
        "attempts",
      ])
      .pipe(
        Effect.mapError(
          (cause) =>
            new OrchestratorProjectionError({
              threadId: command.sourceThreadId,
              cause,
            }),
        ),
      );
    // Read under the source's lock; validate the modes copied here, not an earlier read.
    yield* refuseAboveDispatchModeLimit(command, command.sourceThreadId, sourceProjection.thread);
    if (sourceProjection.thread.deletedAt !== null) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Thread ${command.sourceThreadId} was deleted.`,
      });
    }
    if (
      command.sideChat === true &&
      (orchestrationV2WorktreePending(
        sourceProjection.thread.worktreePath,
        sourceProjection.runs,
      ) ||
        (yield* worktreeSetupTracker.workspaceIsHeld(command.sourceThreadId)))
    ) {
      const workspaceStatus =
        sourceProjection.thread.worktreePath === null
          ? "has no worktree yet"
          : "is still preparing its worktree";
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Thread ${command.sourceThreadId} ${workspaceStatus}. Start the side chat once its worktree is set up.`,
      });
    }
    if ((yield* findThread(command.targetThreadId)) !== null) {
      return yield* new OrchestratorThreadAlreadyExistsError({
        commandId: command.commandId,
        threadId: command.targetThreadId,
      });
    }

    const sourceRun = runForSourcePoint(sourceProjection, command.sourcePoint);

    // A side chat may open during the parent's first turn; it starts from a digest instead.
    if (
      sourceRun === null &&
      !(command.sideChat === true && command.sourcePoint.type === "latest_stable")
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `No stable source run was found for fork source ${command.sourcePoint.type}.`,
      });
    }
    if (sourceRun !== null && !isForkableSourceRunStatus(sourceRun.status)) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: forkableSourceRunStatusError(sourceRun),
      });
    }
    const sourceProviderThread =
      sourceRun === null ? undefined : providerThreadForRun(sourceProjection, sourceRun);
    const now = command.createdAt ?? (yield* DateTime.now);
    const emitEvent = emit(events, command);
    const transferId = yield* mapDispatchError(command)(
      idAllocator.allocate.contextTransfer({
        sourceThreadId: sourceProjection.thread.id,
        targetThreadId: command.targetThreadId,
        type: "fork",
      }),
    );
    const { targetThread, transfer } = yield* threadForkService
      .plan({
        sourceProjection,
        sourceRun,
        sourceProviderThread,
        sourceTokenUsage:
          sourceRun === null
            ? undefined
            : providerTurnForRun(sourceProjection, sourceRun)?.tokenUsage,
        canonicalSourcePoint:
          sourceRun === null
            ? { threadId: sourceProjection.thread.id }
            : contextSourcePointForRun(sourceProjection, sourceRun),
        transferId,
        targetThreadId: command.targetThreadId,
        ...(command.title === undefined ? {} : { title: command.title }),
        ...(command.sideChat ? { sideChat: true } : {}),
        createdBy: command.createdBy,
        creationSource: command.creationSource,
        createdAt: now,
      })
      .pipe(mapDispatchError(command));

    yield* emitEvent({
      type: "thread.created",
      threadId: command.targetThreadId,
      providerInstanceId: targetThread.providerInstanceId,
      occurredAt: now,
      payload: targetThread,
    });
    yield* emitEvent({
      type: "context-transfer.created",
      threadId: command.targetThreadId,
      providerInstanceId: transfer.sourceProviderInstanceId ?? targetThread.providerInstanceId,
      occurredAt: now,
      payload: transfer,
    });
  });

  const dispatchThreadMergeBack = Effect.fn("orchestrationV2.dispatch.threadMergeBack")(function* (
    command: Extract<OrchestrationV2Command, { readonly type: "thread.merge_back" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    yield* Effect.annotateCurrentSpan({
      "orchestration_v2.command_id": command.commandId,
      "orchestration_v2.command_type": command.type,
      "orchestration_v2.source_thread_id": command.sourceThreadId,
      "orchestration_v2.target_thread_id": command.targetThreadId,
      "orchestration_v2.source_point_type": command.sourcePoint.type,
    });

    const sourceProjection = yield* projectionStore
      .getThreadRecords(command.sourceThreadId, [
        "runs",
        "checkpoints",
        "providerThreads",
        "providerTurns",
        "attempts",
        "contextTransfers",
      ])
      .pipe(
        Effect.mapError(
          (cause) =>
            new OrchestratorProjectionError({
              threadId: command.sourceThreadId,
              cause,
            }),
        ),
      );
    // The source is unlocked; validate the modes copied here, not an earlier read.
    yield* refuseAboveDispatchModeLimit(command, command.sourceThreadId, sourceProjection.thread);
    const targetProjection = yield* projectionStore
      .getThreadRecords(command.targetThreadId, ["runs", "contextTransfers"])
      .pipe(
        Effect.mapError(
          (cause) =>
            new OrchestratorProjectionError({
              threadId: command.targetThreadId,
              cause,
            }),
        ),
      );

    if (
      sourceProjection.thread.lineage.relationshipToParent !== "fork" ||
      sourceProjection.thread.lineage.parentThreadId !== command.targetThreadId
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Thread ${command.sourceThreadId} is not a fork of ${command.targetThreadId}.`,
      });
    }
    if (sourceProjection.thread.deletedAt !== null) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Thread ${command.sourceThreadId} was deleted.`,
      });
    }
    if (targetProjection.thread.deletedAt !== null || targetProjection.thread.archivedAt !== null) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Thread ${command.targetThreadId} is archived or deleted.`,
      });
    }
    // Queued runs cannot consume merge-back context. Refuse under the target's
    // command lock before a pending transfer can block its ordinary messages.
    if (targetProjection.runs.some((run) => isActiveRun(run) || run.status === "queued")) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause:
          "Finish or stop the target thread's active work and clear its queue before merging back.",
      });
    }
    const otherPendingMergeBack = targetProjection.contextTransfers.some(
      (transfer) =>
        transfer.type === "merge_back" &&
        transfer.status === "pending" &&
        transfer.targetThreadId === command.targetThreadId &&
        transfer.sourceThreadId !== command.sourceThreadId,
    );
    if (otherPendingMergeBack) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Thread ${command.targetThreadId} already has pending context from another side chat or fork. Send a message there first.`,
      });
    }

    const sourceRun = runForSourcePoint(sourceProjection, command.sourcePoint);
    if (sourceRun === null) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `No stable source run was found for merge-back source ${command.sourcePoint.type}.`,
      });
    }
    if (sourceRun.status !== "completed" && sourceRun.status !== "waiting") {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Merge-back source run ${sourceRun.id} is ${sourceRun.status}; only provider-finished runs are supported.`,
      });
    }

    const forkTransfer = sourceProjection.contextTransfers.findLast(
      (transfer) =>
        transfer.type === "fork" &&
        transfer.sourceThreadId === command.targetThreadId &&
        transfer.targetThreadId === command.sourceThreadId,
    );
    if (forkTransfer === undefined) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `No fork transfer exists between ${command.targetThreadId} and ${command.sourceThreadId}.`,
      });
    }

    const sourceProviderThread = providerThreadForRun(sourceProjection, sourceRun);
    const now = command.createdAt ?? (yield* DateTime.now);
    const emitEvent = emit(events, command);
    const transferId = yield* mapDispatchError(command)(
      idAllocator.allocate.contextTransfer({
        sourceThreadId: command.sourceThreadId,
        targetThreadId: command.targetThreadId,
        type: "merge_back",
      }),
    );
    const pendingMergeBackTransfersForPair = targetProjection.contextTransfers.filter(
      (transfer) =>
        transfer.type === "merge_back" &&
        transfer.status === "pending" &&
        transfer.sourceThreadId === command.sourceThreadId &&
        transfer.targetThreadId === command.targetThreadId,
    );
    const transfer: OrchestrationV2ContextTransfer = {
      id: transferId,
      type: "merge_back",
      sourceThreadId: command.sourceThreadId,
      targetThreadId: command.targetThreadId,
      sourcePoint: contextSourcePointForRun(sourceProjection, sourceRun),
      basePoint: forkTransfer.sourcePoint,
      sourceProviderInstanceId: sourceRun.providerInstanceId,
      targetProviderInstanceId: targetProjection.thread.modelSelection.instanceId,
      targetRunId: null,
      status: "pending",
      resolution: null,
      createdBy: command.createdBy,
      error:
        sourceProviderThread === undefined ? "Source merge-back run has no provider thread." : null,
      createdAt: now,
      updatedAt: now,
      consumedAt: null,
    };

    for (const pendingTransfer of pendingMergeBackTransfersForPair) {
      yield* emitEvent({
        type: "context-transfer.updated",
        threadId: command.targetThreadId,
        providerInstanceId: sourceRun.providerInstanceId,
        occurredAt: now,
        payload: {
          ...pendingTransfer,
          status: "superseded",
          error: `Superseded by merge-back transfer ${transferId}.`,
          updatedAt: now,
        },
      });
    }
    yield* emitEvent({
      type: "context-transfer.created",
      threadId: command.targetThreadId,
      providerInstanceId: sourceRun.providerInstanceId,
      occurredAt: now,
      payload: transfer,
    });
  });

  const ensureSteeringMessage = Effect.fn("Orchestrator.ensureSteeringMessage")(function* (
    command: Extract<
      OrchestrationV2Command,
      { readonly type: "message.dispatch" | "queued-message.promote-to-steer" }
    >,
    message: Pick<OrchestrationV2ConversationMessage, "text" | "attachments" | "context">,
  ) {
    if (
      expandAssistantCitationsForProvider(message.text).length > PROVIDER_SEND_TURN_MAX_INPUT_CHARS
    ) {
      return yield* new OrchestratorCommandRejectedError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Message exceeds ${PROVIDER_SEND_TURN_MAX_INPUT_CHARS.toLocaleString("en-US")} characters after expanding quotes. Shorten it and try again.`,
      });
    }
    if (isNativeMaintenanceCommand(message)) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause:
          message.text.trim().toLowerCase() === "/compact"
            ? "Context compaction must run as a separate turn. Queue it or wait for the active turn to finish."
            : "Signing out must run as a separate turn. Queue it or wait for the active turn to finish.",
      });
    }
    if (parseGoalCommand(message) !== null) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause:
          "Goal commands must run as a separate turn. Queue it or wait for the active turn to finish.",
      });
    }
  });

  const dispatchSteerIntoRun = Effect.fn("Orchestrator.dispatchSteerIntoRun")(function* (input: {
    readonly command: Extract<
      OrchestrationV2Command,
      { readonly type: "message.dispatch" | "queued-message.promote-to-steer" }
    >;
    readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
    readonly effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>;
    readonly projection: Pick<
      OrchestrationV2ThreadProjection,
      | "runs"
      | "messages"
      | "providerSessions"
      | "providerThreads"
      | "providerTurns"
      | "subagents"
      | "attempts"
      | "nodes"
      | "thread"
      | "turnItems"
    >;
    readonly modelSelection: ModelSelection;
    readonly targetRunId: OrchestrationV2Run["id"];
    readonly messageId: OrchestrationV2ConversationMessage["id"];
    readonly text: string;
    readonly attachments: ReadonlyArray<ChatAttachment>;
    readonly context?:
      | import("@t3tools/contracts/composerContext").OrchestrationMessageContext
      | undefined;
    readonly createdBy: OrchestrationV2ConversationMessage["createdBy"];
    readonly creationSource: OrchestrationV2ConversationMessage["creationSource"];
    readonly scheduledTaskId?: OrchestrationV2ConversationMessage["scheduledTaskId"];
    readonly senderThreadId?: OrchestrationV2ConversationMessage["senderThreadId"];
    readonly linkedSender?: OrchestrationV2ConversationMessage["linkedSender"];
    readonly idleCompaction?: OrchestrationV2ConversationMessage["idleCompaction"];
    readonly delegatedCompletion?: OrchestrationV2ConversationMessage["delegatedCompletion"];
    readonly notification?: OrchestrationV2ConversationMessage["notification"];
    readonly crossProviderFailoverFrom?: ProviderInstanceId;
    readonly forceRestart: boolean;
    readonly recoveryOrigin?: boolean;
    readonly restartReason: Extract<
      OrchestrationV2RunAttempt["reason"],
      "steering_restart" | "provider_recovery"
    >;
  }) {
    const targetRun = input.projection.runs.find((candidate) => candidate.id === input.targetRunId);
    if (targetRun === undefined) {
      return yield* new OrchestratorDispatchError({
        commandId: input.command.commandId,
        commandType: input.command.type,
        cause: `Target run ${input.targetRunId} was not found.`,
      });
    }
    yield* ensureSteeringMessage(input.command, input);
    // An explicit restart already gives up the turn, so only steering holds commands back.
    if (!input.forceRestart && isSlashCommand(input)) {
      return yield* new OrchestratorDispatchError({
        commandId: input.command.commandId,
        commandType: input.command.type,
        cause:
          "Commands must run as a separate turn. Queue it or wait for the active turn to finish.",
      });
    }
    const targetMessage = input.projection.messages.find(
      (message) => message.id === targetRun.userMessageId,
    );
    if (targetMessage !== undefined && isNativeMaintenanceCommand(targetMessage)) {
      return yield* new OrchestratorDispatchError({
        commandId: input.command.commandId,
        commandType: input.command.type,
        cause:
          targetMessage.text.trim().toLowerCase() === "/compact"
            ? "Wait for context compaction to finish before steering the thread."
            : "Wait for sign-out to finish before steering the thread.",
      });
    }
    const rootNodeId = targetRun.rootNodeId;
    if (rootNodeId === null) {
      return yield* new OrchestratorDispatchError({
        commandId: input.command.commandId,
        commandType: input.command.type,
        cause: `Target run ${targetRun.id} has no root node.`,
      });
    }
    if (targetRun.status !== "running") {
      return yield* new OrchestratorDispatchError({
        commandId: input.command.commandId,
        commandType: input.command.type,
        cause: `Target run ${targetRun.id} is ${targetRun.status} and cannot be steered.`,
      });
    }
    // The run reads as running until its provider stops, but a steer accepted
    // after Stop never reaches the agent.
    if (yield* stopReachedRun(input.command, input.command.threadId, targetRun.id)) {
      return yield* new OrchestratorDispatchError({
        commandId: input.command.commandId,
        commandType: input.command.type,
        cause: `Target run ${targetRun.id} is stopping and cannot be steered.`,
      });
    }
    const providerThread = input.projection.providerThreads.find(
      (candidate) => candidate.id === targetRun.providerThreadId,
    );
    if (providerThread === undefined || providerThread.providerSessionId === null) {
      return yield* new OrchestratorDispatchError({
        commandId: input.command.commandId,
        commandType: input.command.type,
        cause: `Provider thread ${targetRun.providerThreadId} has no active provider session for steering.`,
      });
    }
    const providerSessionId = providerThread.providerSessionId;
    const providerTurn = input.projection.providerTurns.find(
      (candidate) =>
        candidate.runAttemptId === targetRun.activeAttemptId && candidate.status === "running",
    );
    if (providerTurn === undefined) {
      return yield* new OrchestratorDispatchError({
        commandId: input.command.commandId,
        commandType: input.command.type,
        cause: `No running provider turn found for active run ${targetRun.id}.`,
      });
    }
    const sessionOption = yield* providerSessions.get(providerSessionId).pipe(
      Effect.mapError(
        (cause) =>
          new OrchestratorDispatchError({
            commandId: input.command.commandId,
            commandType: input.command.type,
            cause,
          }),
      ),
    );
    if (Option.isNone(sessionOption)) {
      return yield* new OrchestratorDispatchError({
        commandId: input.command.commandId,
        commandType: input.command.type,
        cause: `Provider session ${providerThread.providerSessionId} is not active.`,
      });
    }

    const session = sessionOption.value;
    const now = yield* DateTime.now;
    const emitEvent = emit(input.events, input.command);
    const selectionChanged = !modelSelectionsEqual(targetRun.modelSelection, input.modelSelection);
    const providerInstanceChanged =
      targetRun.providerInstanceId !== input.modelSelection.instanceId;
    const selectionTransition =
      selectionChanged && !providerInstanceChanged
        ? yield* providerAdapters.get(targetRun.providerInstanceId).pipe(
            Effect.flatMap((adapter) =>
              adapter.planSelectionTransition({
                current: targetRun.modelSelection,
                target: input.modelSelection,
                sessionCapabilities: session.providerSession.capabilities,
              }),
            ),
            Effect.mapError(
              (cause) =>
                new OrchestratorProviderAdapterError({
                  commandId: input.command.commandId,
                  providerInstanceId: targetRun.providerInstanceId,
                  cause,
                }),
            ),
          )
        : null;
    if (selectionTransition?.type === "reject") {
      return yield* new OrchestratorDispatchError({
        commandId: input.command.commandId,
        commandType: input.command.type,
        cause: selectionTransition.reason,
      });
    }
    const appendSteeringMessage = Effect.fn("Orchestrator.appendSteeringMessage")(
      function* (messageInput: {
        readonly runId: OrchestrationV2Run["id"];
        readonly nodeId: OrchestrationV2ExecutionNode["id"];
        readonly providerTurnId: typeof providerTurn.id | null;
        readonly providerThreadId: OrchestrationV2ProviderThread["id"];
        readonly providerInstanceId: ProviderInstanceId;
        readonly modelSwitch?: OrchestrationV2ModelSwitch | undefined;
        readonly ordinal?: number;
      }) {
        const message: OrchestrationV2ConversationMessage = {
          createdBy: input.createdBy,
          creationSource: input.creationSource,
          ...(input.delegatedCompletion === undefined
            ? {}
            : { delegatedCompletion: input.delegatedCompletion }),
          ...(input.notification === undefined ? {} : { notification: input.notification }),
          ...(input.scheduledTaskId === undefined
            ? {}
            : { scheduledTaskId: input.scheduledTaskId }),
          ...(input.senderThreadId === undefined ? {} : { senderThreadId: input.senderThreadId }),
          ...(input.linkedSender === undefined ? {} : { linkedSender: input.linkedSender }),
          ...(input.idleCompaction === undefined ? {} : { idleCompaction: input.idleCompaction }),
          id: input.messageId,
          threadId: input.command.threadId,
          runId: messageInput.runId,
          nodeId: messageInput.nodeId,
          role: "user",
          text: input.text,
          attachments: input.attachments,
          ...(input.context ? { context: input.context } : {}),
          streaming: false,
          createdAt: now,
          updatedAt: now,
        };
        const turnItem: OrchestrationV2TurnItem = {
          createdBy: input.createdBy,
          creationSource: input.creationSource,
          ...(input.scheduledTaskId === undefined
            ? {}
            : { scheduledTaskId: input.scheduledTaskId }),
          ...(input.senderThreadId === undefined ? {} : { senderThreadId: input.senderThreadId }),
          ...(input.linkedSender === undefined ? {} : { linkedSender: input.linkedSender }),
          ...(input.idleCompaction === undefined ? {} : { idleCompaction: input.idleCompaction }),
          id: idAllocator.derive.userTurnItem({ messageId: input.messageId }),
          threadId: input.command.threadId,
          runId: messageInput.runId,
          nodeId: messageInput.nodeId,
          providerThreadId: messageInput.providerThreadId,
          providerTurnId: messageInput.providerTurnId,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: messageInput.ordinal ?? (yield* nextTurnItemOrdinal(input.projection)),
          status: "completed",
          title: null,
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          type: "user_message",
          messageId: input.messageId,
          inputIntent:
            input.command.type === "queued-message.promote-to-steer"
              ? "promoted_queued_to_steer"
              : "steer",
          text: input.text,
          attachments: input.attachments,
          ...(input.context ? { context: input.context } : {}),
          ...(messageInput.modelSwitch === undefined
            ? {}
            : { modelSwitch: messageInput.modelSwitch }),
        };
        yield* emitEvent({
          type: "message.updated",
          threadId: input.command.threadId,
          runId: messageInput.runId,
          nodeId: messageInput.nodeId,
          providerInstanceId: messageInput.providerInstanceId,
          occurredAt: now,
          payload: message,
        });
        yield* emitEvent({
          type: "turn-item.updated",
          threadId: input.command.threadId,
          runId: messageInput.runId,
          nodeId: messageInput.nodeId,
          providerInstanceId: messageInput.providerInstanceId,
          occurredAt: now,
          payload: notificationTurnItem(
            turnItem,
            message,
            yield* notificationTasks(input.command.threadId, message, input.projection.subagents),
          ),
        });
      },
    );

    // A selection the provider applies on its next turn joins the running
    // turn as a steer and waits for the next turn. Restarting the turn for it
    // would end the turn's native subagents, which a steer must never do.
    const selectionMustApplyNow =
      selectionChanged &&
      (providerInstanceChanged || selectionTransition?.type !== "apply_on_next_turn");
    const attachmentsNeedRestart =
      input.attachments.length > 0 &&
      session.providerSession.capabilities.turns.activeSteeringAcceptsAttachments === false;
    const steeringPolicy = yield* mapDispatchError(input.command)(
      commandPolicy.decideSteeringExecution({
        commandId: input.command.commandId,
        threadId: input.command.threadId,
        providerInstanceId: targetRun.providerInstanceId,
        capabilities: session.providerSession.capabilities,
        forceRestart: input.forceRestart || selectionMustApplyNow || attachmentsNeedRestart,
      }),
    );

    if (steeringPolicy === "active_steering") {
      yield* refuseAboveDispatchModeLimit(
        input.command,
        input.command.threadId,
        turnStartedModes(input.projection.attempts, targetRun),
      );
      const instanceChanged =
        input.projection.thread.providerInstanceId !== input.modelSelection.instanceId;
      // Only a user's steer carries the picker's selection; the adapter applies it to the live turn.
      const steerCarriesSelection =
        input.delegatedCompletion === undefined && input.notification === undefined;
      const steerKeepAuto = dispatchKeepsAuto(input.projection.thread, input.command, undefined);
      const nextSteerThreadSelection = threadSelectionWithAuto(input.modelSelection, steerKeepAuto);
      const nextSteerAutoOwner =
        steerKeepAuto &&
        modelSelectionsEqual(input.projection.thread.modelSelection, input.modelSelection)
          ? input.projection.thread.autoRouteOwnerRunId
          : undefined;
      if (
        steerCarriesSelection &&
        (instanceChanged ||
          !modelPicksEqual(input.projection.thread.modelSelection, nextSteerThreadSelection) ||
          input.projection.thread.autoRouteOwnerRunId !== nextSteerAutoOwner)
      ) {
        yield* emitEvent({
          type: instanceChanged ? "thread.provider-switched" : "thread.model-selection-updated",
          threadId: input.command.threadId,
          providerInstanceId: input.modelSelection.instanceId,
          occurredAt: now,
          payload: {
            ...withThreadModelSelection(
              input.projection.thread,
              nextSteerThreadSelection,
              nextSteerAutoOwner,
            ),
            updatedAt: now,
          },
        });
      }
      yield* appendSteeringMessage({
        runId: targetRun.id,
        nodeId: rootNodeId,
        providerTurnId: providerTurn.id,
        providerThreadId: providerThread.id,
        providerInstanceId: targetRun.providerInstanceId,
      });
      yield* Ref.update(input.effects, (existing) => [
        ...existing,
        {
          id: `effect:${input.command.commandId}:provider-turn.steer:${providerTurn.id}`,
          commandId: input.command.commandId,
          threadId: input.command.threadId,
          request: {
            type: "provider-turn.steer",
            providerSessionId,
            providerThreadId: providerThread.id,
            providerTurnId: providerTurn.id,
            messageId: input.messageId,
            ...(steerCarriesSelection ? { modelSelection: input.modelSelection } : {}),
            steerFollowUpAfterRunOrdinal: Math.max(
              0,
              ...input.projection.runs.map((run) => run.ordinal),
            ),
          },
        } satisfies PendingOrchestrationEffectV2,
      ]);
      return;
    }

    const currentAttempt = input.projection.attempts.find(
      (candidate) => candidate.id === targetRun.activeAttemptId,
    );
    const currentRootNode = input.projection.nodes.find((candidate) => candidate.id === rootNodeId);
    const attemptOrdinal =
      Math.max(
        0,
        ...input.projection.attempts
          .filter((candidate) => candidate.runId === targetRun.id)
          .map((candidate) => candidate.attemptOrdinal),
      ) + 1;
    const nextAttemptId = idAllocator.derive.runAttempt({
      runId: targetRun.id,
      attemptOrdinal,
    });
    const nextRootNodeId = idAllocator.derive.rootNodeAttempt({
      runId: targetRun.id,
      attemptOrdinal,
    });
    let restartProviderThread = providerThread;
    let restartSessionTransition:
      | {
          readonly type: "replace";
          readonly replacementProviderSessionId: ProviderSessionId;
        }
      | { readonly type: "detach" }
      | null = null;
    let restartHandoff: OrchestrationV2ContextHandoff | null = null;
    let restartTransfer: OrchestrationV2ContextTransfer | null = null;
    const canResumeAcrossInstances =
      providerInstanceChanged &&
      providerThread.nativeThreadRef !== null &&
      (yield* providerSwitchService
        .plan({
          projection: {
            ...input.projection,
            thread: { ...input.projection.thread, modelSelection: targetRun.modelSelection },
          },
          targetModelSelection: input.modelSelection,
        })
        .pipe(mapDispatchError(input.command))).transition.type === "restart_and_resume";
    const requiresProviderThreadHandoff =
      (providerInstanceChanged && !canResumeAcrossInstances) ||
      selectionTransition?.type === "create_with_handoff";
    const requiresProviderSessionRestart =
      canResumeAcrossInstances || selectionTransition?.type === "restart_session";
    if (requiresProviderThreadHandoff) {
      const targetAdapter = yield* providerAdapters.get(input.modelSelection.instanceId).pipe(
        Effect.mapError(
          (cause) =>
            new OrchestratorProviderAdapterError({
              commandId: input.command.commandId,
              providerInstanceId: input.modelSelection.instanceId,
              cause,
            }),
        ),
      );
      const targetCapabilities = yield* targetAdapter.getCapabilities().pipe(
        Effect.mapError(
          (cause) =>
            new OrchestratorProviderAdapterError({
              commandId: input.command.commandId,
              providerInstanceId: input.modelSelection.instanceId,
              cause,
            }),
        ),
      );
      yield* mapDispatchError(input.command)(
        commandPolicy.ensureContextHandoff({
          commandId: input.command.commandId,
          threadId: input.command.threadId,
          providerInstanceId: input.modelSelection.instanceId,
          capabilities: targetCapabilities,
          strategy: "full_thread_summary",
        }),
      );
      const contextBoundary = contextBoundaryOrdinal(input.projection);
      const restartCoveredRuns = input.projection.runs.filter(
        (run) =>
          (run.id === targetRun.id || isHandoffSourceRun(run)) && run.ordinal >= contextBoundary,
      );
      const isRecoveryRestartCrossProvider =
        input.recoveryOrigin === true &&
        (providerThread.driver !== targetAdapter.driver ||
          restartCoveredRuns.some((run) => {
            const driver = providerThreadForRun(input.projection, run)?.driver;
            return driver !== undefined && driver !== targetAdapter.driver;
          }));
      const existingTargetProviderThread = isRecoveryRestartCrossProvider
        ? undefined
        : rootProviderThreadsForProvider(input.projection, input.modelSelection.instanceId).find(
            (candidate) => candidate.id !== providerThread.id,
          );
      const targetProviderSessionId =
        existingTargetProviderThread?.providerSessionId ??
        (yield* mapDispatchError(input.command)(
          providerSessionIdFor({
            adapter: targetAdapter,
            providerInstanceId: input.modelSelection.instanceId,
            threadId: input.command.threadId,
            thread: input.projection.thread,
          }),
        ));
      const targetProviderThreadBase: OrchestrationV2ProviderThread =
        existingTargetProviderThread === undefined
          ? {
              id: idAllocator.derive.providerThread({
                driver: targetAdapter.driver,
                nativeThreadId: `pending:${targetRun.id}:attempt:${attemptOrdinal}`,
              }),
              driver: targetAdapter.driver,
              providerInstanceId: input.modelSelection.instanceId,
              providerSessionId: targetProviderSessionId,
              appThreadId: input.command.threadId,
              ownerNodeId: null,
              nativeThreadRef: null,
              nativeConversationHeadRef: null,
              status: "not_loaded",
              firstRunOrdinal: targetRun.ordinal,
              lastRunOrdinal: targetRun.ordinal,
              handoffIds: [],
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
            }
          : {
              ...existingTargetProviderThread,
              providerSessionId: targetProviderSessionId,
              lastRunOrdinal: targetRun.ordinal,
              updatedAt: now,
            };
      const transferId = yield* mapDispatchError(input.command)(
        idAllocator.allocate.contextTransfer({
          sourceThreadId: input.command.threadId,
          targetThreadId: input.command.threadId,
          type: "provider_handoff",
        }),
      );
      const restartHandoffRunIds: Array<RunId | null> = [
        ...(contextBoundary === 0 && input.projection.thread.historyOrigin === "v1_import"
          ? [null]
          : []),
        ...restartCoveredRuns.map((run) => run.id),
      ];
      const restartHandoffItems = visibleConversationItems(
        input.projection,
        yield* readHandoffItems(input.command.threadId, restartHandoffRunIds),
      );
      restartHandoff = yield* (
        isRecoveryRestartCrossProvider
          ? contextHandoffService.prepareCompactRecoverySummary({
              threadId: input.command.threadId,
              targetRunId: targetRun.id,
              transferId,
              fromProviderThreadIds: [providerThread.id],
              toProviderThreadId: targetProviderThreadBase.id,
              fromProviderInstanceId: targetRun.providerInstanceId,
              toProviderInstanceId: input.modelSelection.instanceId,
              coveredRunOrdinals: { from: Math.max(1, contextBoundary), to: targetRun.ordinal },
              items: restartHandoffItems,
              createdAt: now,
            })
          : contextHandoffService.prepareProviderHandoff({
              threadId: input.command.threadId,
              targetRunId: targetRun.id,
              transferId,
              fromProviderThreadIds: [providerThread.id],
              toProviderThreadId: targetProviderThreadBase.id,
              fromProviderInstanceId: targetRun.providerInstanceId,
              toProviderInstanceId: input.modelSelection.instanceId,
              coveredRunOrdinals: { from: Math.max(1, contextBoundary), to: targetRun.ordinal },
              strategy: "full_thread_summary",
              items: restartHandoffItems,
              runs: input.projection.runs,
              createdAt: now,
            })
      ).pipe(mapDispatchError(input.command));
      restartProviderThread = {
        ...targetProviderThreadBase,
        handoffIds: Array.from(
          new Set([...targetProviderThreadBase.handoffIds, restartHandoff.id]),
        ),
      };
      restartTransfer = {
        id: transferId,
        type: "provider_handoff",
        sourceThreadId: input.command.threadId,
        targetThreadId: input.command.threadId,
        sourcePoint: contextSourcePointForRun(input.projection, targetRun),
        basePoint: null,
        sourceProviderInstanceId: targetRun.providerInstanceId,
        targetProviderInstanceId: input.modelSelection.instanceId,
        targetRunId: targetRun.id,
        status: "consumed",
        resolution: {
          strategy: "portable_context",
          contextHandoffId: restartHandoff.id,
        },
        createdBy: input.createdBy,
        error: null,
        createdAt: now,
        updatedAt: now,
        consumedAt: now,
      };
      restartSessionTransition = { type: "detach" };
    } else if (requiresProviderSessionRestart) {
      const nextProviderSessionId = yield* mapDispatchError(input.command)(
        idAllocator.allocate.providerSession({
          providerInstanceId: input.modelSelection.instanceId,
          threadId: input.command.threadId,
        }),
      );
      restartProviderThread = {
        ...providerThread,
        providerInstanceId: input.modelSelection.instanceId,
        providerSessionId: nextProviderSessionId,
        status: "not_loaded",
        updatedAt: now,
      };
      restartSessionTransition = {
        type: "replace",
        replacementProviderSessionId: nextProviderSessionId,
      };
    }
    const resolvedRuntimePolicy = yield* runtimePolicy
      .resolve({ thread: input.projection.thread, modelSelection: input.modelSelection })
      .pipe(
        Effect.mapError(
          (cause) =>
            new OrchestratorDispatchError({
              commandId: input.command.commandId,
              commandType: input.command.type,
              cause,
            }),
        ),
      );
    const checkpointScope = yield* checkpointService
      .prepareRootRunScope({
        threadId: input.command.threadId,
        runId: targetRun.id,
        rootNodeId: nextRootNodeId,
        providerThreadId: restartProviderThread.id,
        cwd:
          resolvedRuntimePolicy.cwd ??
          input.projection.thread.worktreePath ??
          session.providerSession.cwd,
        createdAt: now,
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new OrchestratorDispatchError({
              commandId: input.command.commandId,
              commandType: input.command.type,
              cause,
            }),
        ),
      );
    const restartedRun: OrchestrationV2Run = {
      ...targetRun,
      ...(input.recoveryOrigin === true ? { recoveryOrigin: true as const } : {}),
      ...(input.crossProviderFailoverFrom === undefined
        ? {}
        : { crossProviderFailoverFrom: input.crossProviderFailoverFrom }),
      providerInstanceId: input.modelSelection.instanceId,
      modelSelection: input.modelSelection,
      providerThreadId: restartProviderThread.id,
      rootNodeId: nextRootNodeId,
      activeAttemptId: nextAttemptId,
      userMessageId: input.messageId,
      status: "starting",
      contextHandoffId: restartHandoff?.id ?? targetRun.contextHandoffId,
    };
    const nextAttempt: OrchestrationV2RunAttempt = {
      id: nextAttemptId,
      runId: targetRun.id,
      attemptOrdinal,
      rootNodeId: nextRootNodeId,
      providerInstanceId: input.modelSelection.instanceId,
      providerThreadId: restartProviderThread.id,
      providerTurnId: null,
      reason: input.restartReason,
      status: "pending",
      startedAt: null,
      completedAt: null,
    };
    const nextRootNode: OrchestrationV2ExecutionNode = {
      id: nextRootNodeId,
      threadId: input.command.threadId,
      runId: targetRun.id,
      parentNodeId: null,
      rootNodeId: nextRootNodeId,
      kind: "root_turn",
      status: "pending",
      countsForRun: true,
      providerThreadId: restartProviderThread.id,
      providerTurnId: null,
      nativeItemRef: null,
      runtimeRequestId: null,
      checkpointScopeId: checkpointScope.id,
      startedAt: null,
      completedAt: null,
    };
    if (currentAttempt !== undefined) {
      yield* emitEvent({
        type: "run-attempt.updated",
        threadId: input.command.threadId,
        runId: targetRun.id,
        nodeId: rootNodeId,
        providerInstanceId: targetRun.providerInstanceId,
        occurredAt: now,
        payload: { ...currentAttempt, status: "superseded", completedAt: now },
      });
    }
    if (currentRootNode !== undefined) {
      yield* emitEvent({
        type: "node.updated",
        threadId: input.command.threadId,
        runId: targetRun.id,
        nodeId: rootNodeId,
        providerInstanceId: targetRun.providerInstanceId,
        occurredAt: now,
        payload: { ...currentRootNode, status: "interrupted", completedAt: now },
      });
    }
    const restartKeepAuto = dispatchKeepsAuto(input.projection.thread, input.command, undefined);
    const nextRestartThreadSelection = threadSelectionWithAuto(
      input.modelSelection,
      restartKeepAuto,
    );
    const nextRestartAutoOwner =
      restartKeepAuto &&
      modelSelectionsEqual(input.projection.thread.modelSelection, input.modelSelection)
        ? input.projection.thread.autoRouteOwnerRunId
        : undefined;
    if (
      selectionChanged ||
      !modelPicksEqual(input.projection.thread.modelSelection, nextRestartThreadSelection) ||
      input.projection.thread.autoRouteOwnerRunId !== nextRestartAutoOwner
    ) {
      yield* emitEvent({
        type: providerInstanceChanged
          ? "thread.provider-switched"
          : "thread.model-selection-updated",
        threadId: input.command.threadId,
        providerInstanceId: input.modelSelection.instanceId,
        occurredAt: now,
        payload: {
          ...withThreadModelSelection(
            input.projection.thread,
            nextRestartThreadSelection,
            nextRestartAutoOwner,
          ),
          updatedAt: now,
        },
      });
    }
    if (requiresProviderThreadHandoff || requiresProviderSessionRestart) {
      yield* emitEvent({
        type: "provider-thread.updated",
        threadId: input.command.threadId,
        driver: restartProviderThread.driver,
        providerInstanceId: input.modelSelection.instanceId,
        occurredAt: now,
        payload: restartProviderThread,
      });
    }
    if (restartHandoff !== null) {
      yield* emitEvent({
        type: "context-handoff.updated",
        threadId: input.command.threadId,
        runId: targetRun.id,
        providerInstanceId: input.modelSelection.instanceId,
        occurredAt: now,
        payload: restartHandoff,
      });
    }
    if (restartTransfer !== null) {
      yield* emitEvent({
        type: "context-transfer.created",
        threadId: input.command.threadId,
        runId: targetRun.id,
        providerInstanceId: input.modelSelection.instanceId,
        occurredAt: now,
        payload: restartTransfer,
      });
    }
    yield* emitEvent({
      type: "run.updated",
      threadId: input.command.threadId,
      runId: targetRun.id,
      nodeId: nextRootNodeId,
      providerInstanceId: input.modelSelection.instanceId,
      occurredAt: now,
      payload: restartedRun,
    });
    yield* emitEvent({
      type: "run-attempt.created",
      threadId: input.command.threadId,
      runId: targetRun.id,
      nodeId: nextRootNodeId,
      providerInstanceId: input.modelSelection.instanceId,
      occurredAt: now,
      payload: nextAttempt,
    });
    yield* emitEvent({
      type: "node.updated",
      threadId: input.command.threadId,
      runId: targetRun.id,
      nodeId: nextRootNodeId,
      providerInstanceId: input.modelSelection.instanceId,
      occurredAt: now,
      payload: nextRootNode,
    });
    yield* emitEvent({
      type: "checkpoint-scope.created",
      threadId: input.command.threadId,
      runId: targetRun.id,
      nodeId: nextRootNodeId,
      providerInstanceId: input.modelSelection.instanceId,
      occurredAt: now,
      payload: checkpointScope,
    });
    // The restart replaces the run's input, so the wake it was running can no longer be
    // settled at its terminal. Its provider turn was running, so the wake already landed.
    yield* acceptDelegatedCompletionDelivery({
      command: input.command,
      events: input.events,
      projection: input.projection,
      messageId: targetRun.userMessageId,
      now,
    });
    const steeringOrdinal = yield* nextTurnItemOrdinal(input.projection);
    if (restartHandoff !== null) {
      const covered = restartHandoff.coveredRunOrdinals;
      const coveredRuns = input.projection.runs.filter(
        (run) => run.ordinal >= covered.from && run.ordinal <= covered.to,
      );
      yield* emitEvent({
        type: "turn-item.updated",
        threadId: input.command.threadId,
        runId: targetRun.id,
        nodeId: nextRootNodeId,
        providerInstanceId: input.modelSelection.instanceId,
        occurredAt: now,
        payload: {
          id: idAllocator.derive.runSignalTurnItem({
            runId: targetRun.id,
            signal: `context-handoff:${restartHandoff.id}`,
          }),
          threadId: input.command.threadId,
          runId: targetRun.id,
          nodeId: nextRootNodeId,
          providerThreadId: restartProviderThread.id,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: steeringOrdinal,
          status: "completed",
          title: "Provider handoff",
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          type: "handoff",
          contextHandoffId: restartHandoff.id,
          fromProviderThreadIds: restartHandoff.fromProviderThreadIds,
          toProviderThreadId: restartHandoff.toProviderThreadId,
          fromProviderInstanceIds: Array.from(
            new Set(coveredRuns.map((run) => run.providerInstanceId)),
          ),
          toProviderInstanceId: input.modelSelection.instanceId,
          fromModelSelections: Array.from(
            new Map(
              coveredRuns.map((run) => [
                `${run.modelSelection.instanceId}\0${run.modelSelection.model}`,
                run.modelSelection,
              ]),
            ).values(),
          ),
          toModel: input.modelSelection.model,
          strategy: restartHandoff.strategy,
          summary: restartHandoff.summaryText,
        },
      });
    }
    yield* appendSteeringMessage({
      runId: targetRun.id,
      nodeId: nextRootNodeId,
      providerTurnId: null,
      providerThreadId: restartProviderThread.id,
      providerInstanceId: input.modelSelection.instanceId,
      // Measured on the pre-restart projection, so the rewritten run is not its own baseline.
      ...(restartHandoff === null ? modelSwitchSince(input.projection, input.modelSelection) : {}),
      ordinal: restartHandoff === null ? steeringOrdinal : steeringOrdinal + 1,
    });
    const interruptedAttemptId = targetRun.activeAttemptId;
    if (interruptedAttemptId === null) {
      return yield* new OrchestratorDispatchError({
        commandId: input.command.commandId,
        commandType: input.command.type,
        cause: `Active run ${targetRun.id} has no attempt to interrupt.`,
      });
    }
    yield* Ref.update(input.effects, (existing) => [
      ...existing,
      {
        id: `effect:${input.command.commandId}:provider-turn.restart:${providerTurn.id}`,
        commandId: input.command.commandId,
        threadId: input.command.threadId,
        request: {
          type: "provider-turn.restart",
          providerSessionId,
          providerThreadId: providerThread.id,
          providerTurnId: providerTurn.id,
          interruptedAttemptId,
          runId: targetRun.id,
          attemptId: nextAttemptId,
          rootNodeId: nextRootNodeId,
          ...(restartSessionTransition === null
            ? {}
            : { sessionTransition: restartSessionTransition }),
        },
      } satisfies PendingOrchestrationEffectV2,
    ]);
  });

  /** The message that started the work `run` continues, with that work's first run. */
  const continuationOrigin = Effect.fnUntraced(function* (
    threadId: ThreadId,
    run: OrchestrationV2Run,
    projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    walk: typeof continuationSource = continuationSource,
  ) {
    const find = (from: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">) => {
      const source = walk(run, from);
      const message = from.messages.find((item) => item.id === source.userMessageId);
      return {
        source,
        message,
        firstRun: from.runs.every((other) => other.ordinal >= source.ordinal),
      };
    };
    const found = find(projection);
    // A compacted read keeps only recent runs' messages; the continuations can start earlier.
    return found.message === undefined
      ? find(yield* getProjectionWithPendingEvents(threadId, events))
      : found;
  });

  /**
   * Why a subagent's parent no longer waits on `run`'s work: it has the result, cancelled it or
   * started a newer task for its `scopeKey`. Null while the parent still waits, and always for
   * work a person started. Only the delegating machine knows whether it still waits on a chat it
   * delegated here.
   */
  const abandonedDelegateNotice = Effect.fnUntraced(function* (
    threadId: ThreadId,
    run: OrchestrationV2Run,
    projection: Pick<OrchestrationV2ThreadProjection, "thread" | "runs" | "messages">,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    const { lineage, forkedFrom } = projection.thread;
    if (lineage.relationshipToParent !== "subagent" || lineage.parentThreadId === null) return null;
    const origin = yield* continuationOrigin(
      threadId,
      run,
      projection,
      events,
      delegatedWorkSource,
    );
    const startedBy = origin.message?.creationSource;
    if (startedBy === "web" || startedBy === "mobile") return null;
    // A chat that took follow-ups has a task per run; its first run's task is the one it forked from.
    const taskId =
      origin.source.delegatedTaskId ??
      (origin.firstRun && forkedFrom?.type === "node" ? forkedFrom.nodeId : undefined);
    if (taskId === undefined) return null;
    const parent = yield* projectionStore
      .getThreadRecords(lineage.parentThreadId, ["subagents"], { subagentIds: [taskId] })
      .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
    const task = parent.subagents.find((candidate) => candidate.id === taskId);
    if (task === undefined) return null;
    const isFollowupTask = forkedFrom?.type === "node" && task.id !== forkedFrom.nodeId;
    if (task.cancelledRunId !== undefined)
      return "Not resumed: the chat that delegated this work cancelled it.";
    if (!isFollowupTask && task.replacedByTaskId !== undefined)
      return "Not resumed: the chat that delegated this work started a newer task for it.";
    if (!isFollowupTask && task.scopeKey !== undefined) {
      const sameKey = yield* projectionStore
        .getThreadRecords(lineage.parentThreadId, ["subagents"], {
          subagentScopeKey: task.scopeKey,
        })
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
      if (supersedingTaskId(sameKey.subagents, task) !== undefined)
        return "Not resumed: the chat that delegated this work started a newer task for it.";
    }
    return task.result === null
      ? null
      : "Not resumed: the chat that delegated this work has its result.";
  });

  /** Why a scheduled chat's recovery is stale: its task is gone, replaced, or past its window. */
  const staleScheduledNotice = Effect.fnUntraced(function* (
    command: Extract<
      OrchestrationV2Command,
      {
        readonly type:
          | "message.dispatch"
          | "prepared-run.retry"
          | "queue.resume"
          | "queued-run.start";
      }
    >,
    candidate: OrchestrationV2Run,
    projection: Pick<OrchestrationV2ThreadProjection, "thread" | "runs" | "messages" | "turnItems">,
    { source, message }: Effect.Success<ReturnType<typeof continuationOrigin>>,
  ) {
    const scheduledTaskId = message?.scheduledTaskId;
    if (scheduledTaskId === undefined) return null;
    const task = yield* projectionStore
      .getScheduledTaskRecoveryState(scheduledTaskId, source.requestedAt)
      .pipe(
        Effect.mapError(
          (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
        ),
      );
    const now = yield* DateTime.now;
    // Runs of one task overlap, so only what happened while this one was stopped makes it stale.
    // Command projections omit system notices; the background-work-stopped one is on the run.
    const stopNotices =
      candidate.completedAt !== null && candidate.restartCancelledBackgroundWork?.length
        ? yield* projectionStore
            .getThreadRecords(command.threadId, ["turnItems"], {
              turnItemRunIds: [candidate.id],
              turnItemTypes: ["system_notice"],
            })
            .pipe(
              Effect.map((records) => records.turnItems),
              Effect.mapError(
                (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
              ),
            )
        : [];
    const stoppedMs = DateTime.toEpochMillis(
      runStoppedAt(candidate, [...projection.turnItems, ...stopNotices]),
    );
    let notice: string | undefined;
    if (task === null) notice = "Skipped: the scheduled task no longer exists.";
    else if (task.lastRunAt !== null && Date.parse(task.lastRunAt) > stoppedMs) {
      notice = `Skipped: a newer run of ${task.title} replaced this one.`;
    } else {
      let following = nextScheduledRunAt(
        task.schedule,
        DateTime.makeZonedUnsafe(task.scheduledFor ?? source.requestedAt, {
          timeZone: DateTime.zoneMakeLocal(),
        }),
      );
      while (following !== null && DateTime.toEpochMillis(following) <= stoppedMs)
        following = nextScheduledRunAt(task.schedule, following);
      if (following !== null && DateTime.toEpochMillis(now) >= DateTime.toEpochMillis(following))
        notice = `Skipped: the run window for ${task.title} has ended.`;
    }
    // Only a scheduled chat's recovery is skipped here, so it settles as a finished agent-started chat.
    return notice === undefined
      ? null
      : { notice, settledReason: "agent_started_complete" as const };
  });

  const skipStaleRecovery = Effect.fn("Orchestrator.skipStaleRecovery")(function* (
    command: Extract<
      OrchestrationV2Command,
      {
        readonly type:
          | "message.dispatch"
          | "prepared-run.retry"
          | "queue.resume"
          | "queued-run.start";
      }
    >,
    sourceRunId: RunId,
    projection: Pick<OrchestrationV2ThreadProjection, "thread" | "runs" | "messages" | "turnItems">,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
  ) {
    const candidate = projection.runs.find((run) => run.id === sourceRunId);
    if (
      candidate === undefined ||
      projection.runs.some(
        (run) => run.id !== sourceRunId && run.status !== "queued" && runRanAfter(run, candidate),
      )
    )
      return null;
    if (
      projection.thread.archivedAt !== null ||
      projection.thread.deletedAt !== null ||
      projection.thread.settledOverride === "settled"
    ) {
      yield* emit(
        events,
        command,
      )({
        type: "thread.metadata-updated",
        threadId: command.threadId,
        occurredAt: yield* DateTime.now,
        payload: projection.thread,
      });
      return { cancelUnsettledEffects: undefined };
    }
    const delegateNotice = yield* abandonedDelegateNotice(
      command.threadId,
      candidate,
      projection,
      events,
    );
    const skip =
      delegateNotice === null
        ? yield* staleScheduledNotice(
            command,
            candidate,
            projection,
            yield* continuationOrigin(command.threadId, candidate, projection, events),
          )
        : // A child whose parent moved on settles as one that handed its work back.
          { notice: delegateNotice, settledReason: "delivered" as const };
    if (skip === null) return null;
    const { notice, settledReason } = skip;
    const now = yield* DateTime.now;
    const cancelUnsettledEffects = yield* dispatchThreadStop(
      {
        type: "thread.stop",
        commandId: command.commandId,
        threadId: command.threadId,
        reason: notice,
      },
      events,
      effects,
    );
    const queued = projection.runs.filter((run) => run.status === "queued");
    if (queued.length > 0) {
      // A bound task's next occurrence shares this chat; retire only the obsolete run.
      if (candidate.status === "failed" || candidate.status === "interrupted") {
        yield* emit(
          events,
          command,
        )({
          type: "run.updated",
          threadId: command.threadId,
          runId: candidate.id,
          occurredAt: now,
          payload: { ...candidate, status: "cancelled", completedAt: now },
        });
      }
      for (const run of queued) {
        const unattended = projection.messages.some(
          (item) =>
            item.id === run.userMessageId &&
            (item.scheduledTaskId !== undefined || item.createdBy !== "user"),
        );
        yield* emit(
          events,
          command,
        )({
          type: "run.updated",
          threadId: command.threadId,
          runId: run.id,
          occurredAt: now,
          // The skip's Stop is not the user's: their messages keep the hold they had.
          payload: unattended && run.queueHeldByRepoCap !== true ? withQueueHold(run, false) : run,
        });
      }
    }
    const updated = yield* getProjectionWithPendingEvents(command.threadId, events);
    yield* emit(
      events,
      command,
    )({
      type: "turn-item.updated",
      threadId: command.threadId,
      runId: sourceRunId,
      occurredAt: now,
      payload: {
        id: skippedRecoveryItemId(sourceRunId),
        type: "system_notice",
        threadId: command.threadId,
        runId: sourceRunId,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: yield* nextTurnItemOrdinal(updated),
        status: "completed",
        title: notice,
        message: notice,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
      },
    });
    yield* emit(
      events,
      command,
    )({
      type: "thread.metadata-updated",
      threadId: command.threadId,
      occurredAt: now,
      payload: {
        ...updated.thread,
        settledOverride: queued.length === 0 ? "settled" : null,
        settledAt: queued.length === 0 ? now : null,
        settledReason: queued.length === 0 ? settledReason : null,
        unsettledAt: null,
        pinnedAt: null,
        pinOrderKey: null,
        activeOrderKey: null,
        snoozedUntil: null,
        snoozedAt: null,
        limitRecovery: null,
        updatedAt: now,
      },
    });
    return { cancelUnsettledEffects };
  });

  // Providers own native subagent conversations; messages cannot target them, and adapters ask questions on the parent.
  const refuseNativeSubagentMessage = Effect.fnUntraced(function* (
    command: Pick<OrchestrationV2Command, "commandId"> & {
      readonly threadId: ThreadId;
      readonly sendToProjectId?: ProjectId | undefined;
    },
  ) {
    const thread = yield* projectionStore
      .getThread(command.threadId)
      .pipe(
        Effect.mapError(
          (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
        ),
      );
    if (command.sendToProjectId !== undefined) {
      if (thread.projectId !== command.sendToProjectId || thread.deletedAt !== null)
        return yield* new OrchestratorSendTargetUnavailableError({
          threadId: command.threadId,
          reason: "not_found",
        });
      if (thread.archivedAt !== null)
        return yield* new OrchestratorSendTargetUnavailableError({
          threadId: command.threadId,
          reason: "archived",
        });
    }
    if (isProviderNativeSubagentThread(thread)) {
      return yield* new OrchestratorSubagentThreadReadOnlyError({
        commandId: command.commandId,
        threadId: command.threadId,
      });
    }
    return thread;
  });

  /* dispatchMessage owns the span; this creates the run in whichever branch fits the thread. */
  const dispatchMessageRun = Effect.fnUntraced(function* (
    command: Extract<OrchestrationV2ServerCommand, { readonly type: "message.dispatch" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
    options?: DispatchMessageOptions,
  ) {
    // A compacted thread reads every run and turn item, but attempts, nodes, messages and provider
    // turns only for its recent runs and the runs this command names. An idle compaction reads
    // in full: its busy check below looks for a delegated result's message under any old run.
    let projection = yield* getProjectionWithPendingEvents(
      command.threadId,
      events,
      command.idleCompaction === undefined
        ? {
            keepRunIds: [
              command.manualContinuationOfRunId,
              command.restartContinuationOfRunId,
              command.usageLimitContinuationOfRunId,
              command.steerFollowUpOfRunId,
              ...(command.dispatchMode.type === "steer_active" ||
              command.dispatchMode.type === "restart_active"
                ? [command.dispatchMode.targetRunId]
                : []),
            ].flatMap((runId) => (runId === undefined ? [] : [runId])),
            keepMessageId: command.messageId,
          }
        : undefined,
    );
    if (
      command.expectedHeldAttemptId !== undefined &&
      (command.dispatchMode.type !== "restart_active" ||
        !attemptStillHeldForUsage(
          projection,
          command.dispatchMode.targetRunId,
          command.expectedHeldAttemptId,
          DateTime.toEpochMillis(yield* DateTime.now),
        ))
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        stale: true,
        cause: "The captured attempt is no longer held for a usage limit.",
      });
    }
    if (command.steerFollowUpOfRunId !== undefined) {
      const source = projection.runs.find((run) => run.id === command.steerFollowUpOfRunId);
      if (
        source === undefined ||
        command.dispatchMode.type !== "queue_after_active" ||
        !projection.messages.some(
          (message) => message.id === command.messageId && message.runId === source.id,
        ) ||
        projection.thread.archivedAt !== null ||
        projection.thread.deletedAt !== null ||
        (yield* stopReachedRun(command, command.threadId, source.id))
      ) {
        yield* emit(
          events,
          command,
        )({
          type: "thread.metadata-updated",
          threadId: command.threadId,
          occurredAt: yield* DateTime.now,
          payload: projection.thread,
        });
        return;
      }
    }
    if (yield* isStaleQuestionWake(projection, command.messageId, command.notification)) {
      yield* emit(
        events,
        command,
      )({
        type: "thread.metadata-updated",
        threadId: command.threadId,
        occurredAt: yield* DateTime.now,
        payload: projection.thread,
      });
      return;
    }
    const activeProviderInstanceId = projection.providerThreads.find(
      (candidate) => candidate.id === projection.thread.activeProviderThreadId,
    )?.providerInstanceId;
    // Another provider is handed what ran since it last saw the thread, which can be older than
    // the compaction, so a provider switch reads the whole history.
    if (
      activeProviderInstanceId !== undefined &&
      activeProviderInstanceId !==
        (command.modelSelection ?? projection.thread.modelSelection).instanceId
    ) {
      projection = yield* getProjectionWithPendingEvents(command.threadId, events);
    }
    const automaticSourceRunId =
      command.automaticContinuationOfRunId ??
      command.usageLimitContinuationOfRunId ??
      command.restartContinuationOfRunId;
    const continuationSourceRunId = command.manualContinuationOfRunId ?? automaticSourceRunId;
    const recoveryOrigin = classifyRecoverySend({
      command,
      projection,
      hasDelegatedCompletion: command.delegatedCompletion !== undefined,
    });
    if (automaticSourceRunId !== undefined) {
      const skipped = yield* skipStaleRecovery(
        command,
        automaticSourceRunId,
        projection,
        events,
        effects,
      );
      if (skipped !== null) return skipped.cancelUnsettledEffects;
    }
    if (
      automaticSourceRunId === undefined &&
      recoveryOrigin?.kind === "external_agent" &&
      recoveryOrigin.targetRunId !== undefined &&
      latestExecutedRun(projection.runs)?.id === recoveryOrigin.targetRunId
    ) {
      const skipped = yield* skipStaleRecovery(
        command,
        recoveryOrigin.targetRunId,
        projection,
        events,
        effects,
      );
      if (skipped !== null) return skipped.cancelUnsettledEffects;
    }
    const continuedRunId = automaticSourceRunId ?? command.manualContinuationOfRunId;
    const readOnlyGuestRun = guestRunRestriction(
      projection,
      command,
      continuedRunId ?? command.demandSourceRunId,
    );
    // The read-only provider has no slash commands. Skip idle maintenance so the next owner send can proceed.
    if (readOnlyGuestRun.readOnlyGuestShare && idleCompactionOf({ ...command, role: "user" }))
      return;
    // A restart that names its run recovers that still-running run (a stalled provider turn)
    // instead of steering it.
    const recoversRunningRun =
      command.dispatchMode.type === "restart_active" &&
      command.dispatchMode.targetRunId === command.manualContinuationOfRunId;
    if (command.manualContinuationOfRunId !== undefined) {
      const source = projection.runs.find((run) => run.id === command.manualContinuationOfRunId);
      const stopped = latestRootProviderFailure(source ?? null, projection.turnItems);
      const resumesStoppedRun =
        command.dispatchMode.type === "start_immediately" &&
        (source?.status === "interrupted" || isContinuableFailure(stopped));
      if (
        source === undefined ||
        !(resumesStoppedRun || (recoversRunningRun && source.status === "running")) ||
        (recoversRunningRun && command.guestMessageId !== undefined) ||
        latestExecutedRun(projection.runs)?.id !== source.id ||
        projection.thread.archivedAt !== null ||
        projection.thread.deletedAt !== null ||
        projection.runtimeRequests.some((request) => request.status === "pending")
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: RUN_NOT_RESUMABLE,
        });
      }
    }
    if (command.automaticContinuationOfRunId !== undefined) {
      const sourceRunId = command.automaticContinuationOfRunId;
      // A Stop or a declined auto-resume can commit after a worker chose to continue the run.
      if (
        limitRecoveryDeclined(projection.thread.limitRecovery, sourceRunId) ||
        (yield* stopReachedRun(command, command.threadId, sourceRunId))
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "The thread was stopped, or its automatic continuation was turned off.",
        });
      }
      // So can the person's snooze, which holds the stop until it wakes. Resuming after a lost
      // connection never waited for a snooze.
      const source = projection.runs.find((run) => run.id === sourceRunId) ?? null;
      if (
        latestRootProviderFailure(source, projection.turnItems)?.class !== "transport_error" &&
        snoozeHoldsStop(projection.thread, sourceRunId, DateTime.toEpochMillis(yield* DateTime.now))
      ) {
        return yield* new OrchestratorContinuationSnoozedError({
          commandId: command.commandId,
          threadId: command.threadId,
        });
      }
    }
    if (command.usageLimitContinuationOfRunId !== undefined) {
      const run = usageLimitBlockedRun(projection.runs, projection.turnItems, null);
      const failure = latestRootProviderFailure(run, projection.turnItems);
      const recovery = projection.thread.limitRecovery;
      const now = yield* DateTime.now;
      if (
        run?.id !== command.usageLimitContinuationOfRunId ||
        failure?.class !== "usage_limit" ||
        threadShellFromProjection(projection).lastErrorClass !== "usage_limit" ||
        !recovery?.autoResume ||
        recovery.requestId !== command.usageLimitRecoveryRequestId ||
        recovery.runId !== run.id ||
        recovery.resetAt !== failure.resetAt ||
        // Before the reset it runs only on the target the recovery worker found room on.
        (Date.parse(recovery.resetAt) > DateTime.toEpochMillis(now) &&
          command.modelSelection === undefined) ||
        projection.thread.archivedAt !== null ||
        projection.thread.deletedAt !== null ||
        projection.thread.settledOverride === "settled" ||
        projection.thread.providerInstanceId !== run.providerInstanceId ||
        projection.runtimeRequests.some((request) => request.status === "pending") ||
        (projection.thread.snoozedUntil != null &&
          DateTime.toEpochMillis(projection.thread.snoozedUntil) > DateTime.toEpochMillis(now))
      ) {
        yield* emit(
          events,
          command,
        )({
          type: "thread.metadata-updated",
          threadId: command.threadId,
          occurredAt: now,
          payload: {
            ...projection.thread,
            ...(recovery?.autoResume &&
            recovery.requestId === command.usageLimitRecoveryRequestId &&
            recovery.runId === command.usageLimitContinuationOfRunId &&
            projection.thread.snoozedUntil != null &&
            DateTime.toEpochMillis(projection.thread.snoozedUntil) > DateTime.toEpochMillis(now)
              ? { limitRecovery: { ...recovery, requestId: command.commandId } }
              : {}),
          },
        });
        return;
      }
    }

    if (command.restartContinuationOfRunId !== undefined) {
      const source = projection.runs.find((run) => run.id === command.restartContinuationOfRunId);
      if (
        !source ||
        !(
          isRestartContinuationSource(source, projection.providerTurns) ||
          continuationFailedBeforePrompt(source, projection.providerTurns) ||
          isCodexWorkspaceRoutingFailure(latestRootProviderFailure(source, projection.turnItems))
        ) ||
        projection.thread.archivedAt !== null ||
        projection.thread.deletedAt !== null ||
        projection.thread.providerInstanceId !== source.providerInstanceId ||
        supersededRun(source, projection.runs) ||
        // A Stop or a snooze can commit after the restart chose to continue the run.
        restartHeldBySnooze(projection.thread, yield* DateTime.now) ||
        (yield* stopReachedRun(command, command.threadId, source.id))
      ) {
        // Preserve the current row so stale automatic deliveries receive an
        // accepted receipt without changing work or repeatedly retrying.
        yield* emit(
          events,
          command,
        )({
          type: "thread.metadata-updated",
          threadId: command.threadId,
          occurredAt: yield* DateTime.now,
          payload: projection.thread,
        });
        return;
      }
    }

    if (recoveryOrigin !== null && recoveryOrigin.targetRunId !== undefined) {
      // Compacted projections keep only recent runs' messages; reload full history if the first
      // run's message or any legacy manual-continuation run's message is missing.
      const firstRun = projection.runs.reduce<OrchestrationV2Run | undefined>(
        (earliest, candidate) =>
          earliest === undefined || candidate.ordinal < earliest.ordinal ? candidate : earliest,
        undefined,
      );
      const missingFirstRunMessage =
        firstRun !== undefined &&
        !projection.messages.some((message) => message.id === firstRun.userMessageId);
      const missingLegacyManualMessage = projection.runs.some(
        (run) =>
          run.manualContinuationOfRunId !== undefined &&
          run.recoveryOrigin === undefined &&
          !projection.messages.some((message) => message.id === run.userMessageId),
      );
      if (missingFirstRunMessage || missingLegacyManualMessage) {
        projection = yield* getProjectionWithPendingEvents(command.threadId, events);
      }
      const targetRun = projection.runs.find((run) => run.id === recoveryOrigin.targetRunId);
      if (targetRun !== undefined) {
        const now = yield* DateTime.now;
        const nowMs = DateTime.toEpochMillis(now);
        const plannedSelection = command.modelSelection ?? projection.thread.modelSelection;
        const targetFailure = latestRootProviderFailure(targetRun, projection.turnItems);
        // Server-origin continuations already verified reset/early-room eligibility; external
        // callers must wait out a usage-limit reset when staying on the limited instance.
        const allowEarlySameInstance = recoveryOrigin.kind !== "external_agent";
        const guard = evaluateRecoveryResumeGuard({
          projection,
          targetRun,
          targetInstanceId: plannedSelection.instanceId,
          targetFailureClass: targetFailure?.class,
          targetResetAt: targetFailure?.resetAt,
          nowMs,
          allowEarlySameInstance,
        });
        if (guard.kind === "cap_reached") {
          yield* recordRecoveryDecision({
            threadId: command.threadId,
            runId: targetRun.id,
            demandId: targetRun.demandId ?? null,
            detail: {
              action: "refused_cap",
              origin: recoveryOrigin.kind,
              demandKey: guard.demandKey,
              priorResumes: guard.priorResumes,
              maxResumes: guard.maxResumes,
            },
          });
          return yield* new OrchestratorRecoveryLimitReachedError({
            commandId: command.commandId,
            threadId: command.threadId,
            demandKey: guard.demandKey,
            priorResumes: guard.priorResumes,
            maxResumes: guard.maxResumes,
          });
        }
        if (guard.kind === "backoff") {
          const notBeforeAt = DateTime.formatIso(DateTime.makeUnsafe(guard.notBeforeMs));
          yield* recordRecoveryDecision({
            threadId: command.threadId,
            runId: targetRun.id,
            demandId: targetRun.demandId ?? null,
            detail: {
              action: "deferred_backoff",
              origin: recoveryOrigin.kind,
              demandKey: guard.demandKey,
              notBeforeAt,
            },
          });
          return yield* new OrchestratorRecoveryDeferredError({
            commandId: command.commandId,
            threadId: command.threadId,
            reason: "backoff",
            notBeforeAt,
          });
        }
        if (providerRegistry !== undefined) {
          const startedByUser = threadStartedByUser(projection);
          if (!startedByUser) {
            const providers = yield* providerRegistry.getProviders;
            const recordedLimits = yield* projectionStore
              .getUsageLimitedProviderInstances(now, runLiftsScope(providers))
              .pipe(Effect.orElseSucceed(() => new Map()));
            const sourceProviderThread = projection.providerThreads.find(
              (candidate) => candidate.id === projection.thread.activeProviderThreadId,
            );
            const sourceDriver =
              sourceProviderThread?.driver ??
              providers.find((provider) => provider.instanceId === targetRun.providerInstanceId)
                ?.driver ??
              null;
            const scarcity = evaluateRecoveryScarcity({
              providers,
              targetInstanceId: plannedSelection.instanceId,
              targetModel: plannedSelection.model,
              sourceDriver,
              startedByUser,
              nowMs,
              recordedLimits,
            });
            if (scarcity.kind === "defer") {
              yield* recordRecoveryDecision({
                threadId: command.threadId,
                runId: targetRun.id,
                demandId: targetRun.demandId ?? null,
                detail: {
                  action: "deferred_scarcity",
                  origin: recoveryOrigin.kind,
                  reason: scarcity.reason,
                  remainingPercent: scarcity.remainingPercent ?? null,
                  targetInstanceId: plannedSelection.instanceId,
                  targetModel: plannedSelection.model,
                },
              });
              return yield* new OrchestratorRecoveryDeferredError({
                commandId: command.commandId,
                threadId: command.threadId,
                reason: scarcity.reason,
              });
            }
          }
        }
      }
    }

    // The service checked idleness before this command; a run or a delegated result that landed
    // since makes the thread busy, and that turn refreshes the cache anyway.
    if (
      command.idleCompaction === "beforeCacheExpires" &&
      projection.runs.some(
        (run) =>
          run.status === "queued" ||
          isActiveRun(run) ||
          (run.delegatedCompletion?.disposition === "open" &&
            run.delegatedCompletion.delivery !== null &&
            !projection.messages.some(
              (message) => message.id === run.delegatedCompletion?.delivery?.messageId,
            )),
      )
    ) {
      yield* emit(
        events,
        command,
      )({
        type: "thread.metadata-updated",
        threadId: command.threadId,
        occurredAt: yield* DateTime.now,
        payload: projection.thread,
      });
      return;
    }

    if (projection.thread.lastVisitedAt === null && !isNativeMaintenanceCommand(command)) {
      const now = yield* DateTime.now;
      // Null keeps imported history read. The first fresh dispatch establishes
      // a read watermark so its completion can be unread on every client.
      // Offset it so a completion in the same millisecond is still unread.
      const event = yield* emit(
        events,
        command,
      )({
        type: "thread.metadata-updated",
        threadId: command.threadId,
        providerInstanceId: projection.thread.providerInstanceId,
        occurredAt: now,
        payload: {
          ...projection.thread,
          lastVisitedAt: DateTime.subtract(now, { milliseconds: 1 }),
        },
      });
      projection = applyToProjection(projection, event);
    }

    // A run the thread queues for itself continues the task of the run that sent it.
    const continuedTaskId = projection.runs.find((run) =>
      command.restartContinuationOfRunId === undefined
        ? command.senderThreadId === command.threadId && isActiveRun(run)
        : run.id === command.restartContinuationOfRunId,
    )?.delegatedTaskId;

    if (projection.thread.settledOverride !== null) {
      const now = yield* DateTime.now;
      const thread: OrchestrationV2AppThread = {
        ...projection.thread,
        settledOverride: null,
        settledAt: null,
        settledReason: null,
        unsettledAt:
          projection.thread.settledOverride === "active"
            ? (projection.thread.unsettledAt ?? null)
            : now,
        updatedAt: now,
      };
      const event = yield* emit(
        events,
        command,
      )({
        type: "thread.unsettled",
        threadId: command.threadId,
        providerInstanceId: thread.providerInstanceId,
        occurredAt: now,
        payload: thread,
      });
      projection = applyToProjection(projection, event);
    }
    // Background wakes, delegated completions and scheduled-task runs continue work the user
    // already snoozed, so only a message someone actually sent ends the snooze.
    const automaticWake =
      command.notification !== undefined ||
      command.delegatedCompletion !== undefined ||
      command.scheduledTaskId !== undefined;
    if (projection.thread.snoozedUntil != null && !automaticWake) {
      const now = yield* DateTime.now;
      const thread: OrchestrationV2AppThread = {
        ...projection.thread,
        snoozedUntil: null,
        snoozedAt: null,
        updatedAt: now,
      };
      const event = yield* emit(
        events,
        command,
      )({
        type: "thread.unsnoozed",
        threadId: command.threadId,
        providerInstanceId: thread.providerInstanceId,
        occurredAt: now,
        payload: thread,
      });
      projection = applyToProjection(projection, event);
    }
    const userMessages = projection.messages.filter((message) => message.role === "user");
    // The recent runs of a compacted thread can hold only a `/compact` while an older prompt
    // exists, so when every loaded prompt is one, every user message is checked.
    const onlyMaintenanceHistory = [
      ...userMessages,
      ...projection.turnItems.flatMap((item) => (item.type === "user_message" ? [item] : [])),
    ].every(isNativeMaintenanceCommand)
      ? projectionStore
          .getThreadRecords(command.threadId, ["messages"], { messageRoles: ["user"] })
          .pipe(
            // A thread this command creates has no stored messages yet.
            Effect.catchTags({
              ProjectionStoreThreadNotFoundError: () => Effect.succeed({ messages: [] }),
            }),
            Effect.map(({ messages }) => [...messages, ...userMessages]),
            Effect.map((all) => all.length > 0 && all.every(isNativeMaintenanceCommand)),
            mapDispatchError(command),
          )
      : Effect.succeed(false);
    // A thread named before its first message (for example by an MCP launch that tracks an issue)
    // keeps that name instead of a title generated from a terse prompt such as "work on this".
    const seedsUntitledThread =
      command.titleSeed !== undefined &&
      (yield* projectionStore.getMessageCount(command.threadId).pipe(mapDispatchError(command))) ===
        0 &&
      !hasTitleSetBeforeFirstMessage(projection.thread, command.titleSeed);
    if (
      !isNativeMaintenanceCommand(command) &&
      (seedsUntitledThread ||
        (command.createdBy === "user" &&
          // A draft opened by `/compact` is titled after it, so only a chosen title stays here.
          projection.thread.titleRenamed !== true &&
          (yield* onlyMaintenanceHistory)))
    ) {
      const now = yield* DateTime.now;
      const thread: OrchestrationV2AppThread = {
        ...projection.thread,
        title: command.titleSeed ?? projection.thread.title,
        titleRegeneration: { requestId: command.commandId, startedAt: now },
        updatedAt: now,
      };
      const event = yield* emit(
        events,
        command,
      )({
        type: "thread.metadata-updated",
        threadId: command.threadId,
        providerInstanceId: thread.providerInstanceId,
        occurredAt: now,
        payload: thread,
      });
      yield* Ref.update(effects, (existing) => [
        ...existing,
        pendingThreadTitleGenerationEffect(command.commandId, command.threadId, {
          type: "initial",
          messageId: command.messageId,
        }),
      ]);
      projection = applyToProjection(projection, event);
    }
    const staleLaunchRoute =
      command.crossProviderFailoverFrom !== undefined && projection.runs.length > 0;
    // A concurrent first message (or concurrent turn during started-Auto re-route) may already have
    // moved this thread since Auto read its shell.
    const previousRun = projection.runs.at(-1);
    const boundRun =
      command.autoRoute === undefined ||
      (command.autoRoutePreviousRunId !== undefined &&
        previousRun?.id === command.autoRoutePreviousRunId)
        ? undefined
        : previousRun;
    const autoRoute = boundRun === undefined ? command.autoRoute : undefined;
    if (
      boundRun !== undefined &&
      command.scheduledTaskId !== undefined &&
      hasVendorExclusions(command.routingConstraints)
    ) {
      return yield* new OrchestratorAutoRouteUnavailableError({
        commandId: command.commandId,
        detail: "The thread changed before its constrained Auto route was accepted.",
      });
    }
    const crossProviderFailoverFrom = staleLaunchRoute
      ? undefined
      : command.crossProviderFailoverFrom;
    const explicitRequest =
      command.requestedModelSelection?.quotaAwareAuto === true
        ? undefined
        : command.requestedModelSelection;
    let modelSelection =
      boundRun?.modelSelection ??
      (staleLaunchRoute ? explicitRequest : command.modelSelection) ??
      resolvedThreadModelSelection(projection);
    if (staleLaunchRoute || boundRun !== undefined) {
      const settings = yield* serverSettings.getSettings.pipe(Effect.orDie);
      if (
        !resolveProjectProviderInstanceEnabled(
          settings,
          projection.thread.projectId,
          modelSelection.instanceId,
        )
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "The provider for this project is disabled.",
        });
      }
      const isBackgroundRun =
        command.scheduledTaskId !== undefined ||
        projection.thread.delegatedFrom !== undefined ||
        projection.thread.lineage?.relationshipToParent === "subagent" ||
        command.demandSourceRunId !== undefined ||
        (command.createdBy === "agent" && command.creationSource !== "provider");
      if (
        isBackgroundRun &&
        !isProviderInstanceBackgroundAllowed(settings, modelSelection.instanceId)
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Provider instance "${modelSelection.instanceId}" is reserved for interactive chats only (background runs disabled).`,
        });
      }
    }
    const demandSourceRunId =
      continuationSourceRunId ??
      (recoveryOrigin?.kind === "external_agent" ? recoveryOrigin.targetRunId : undefined) ??
      command.demandSourceRunId;
    // Undefined lets a person's steering message join the target demand; a new turn starts its own.
    let incomingDemand: string | null | undefined;
    if (command.guestMessageId !== undefined) {
      incomingDemand = originalDemandId("guest-message", command.threadId, command.guestMessageId);
    } else if (demandSourceRunId !== undefined) {
      incomingDemand =
        projection.runs.find((run) => run.id === demandSourceRunId)?.demandId ?? null;
    } else if (command.demandId !== undefined) {
      incomingDemand = command.demandId;
    } else if (
      command.idleCompaction === "onReturn" &&
      isCompactionCommandMessage({
        role: "user",
        text: command.text,
        attachments: command.attachments,
      }) &&
      typedByPersonInClient(command)
    ) {
      incomingDemand =
        command.compactionForMessageId !== undefined
          ? originalDemandId("message", command.threadId, command.compactionForMessageId)
          : null;
    } else if (!typedByPersonInClient(command)) {
      incomingDemand = null;
    }
    // Native goal commands must not steer an existing turn.
    const parsedGoalCommand = parseGoalCommand(command);
    const goalCommand =
      parsedGoalCommand === null ||
      (yield* goalDriverFor(command, modelSelection.instanceId)) === undefined
        ? null
        : parsedGoalCommand;
    // A goal command keeps the run it was sent at; the goal handling below queues it.
    let dispatchMode =
      goalCommand === null
        ? resolveMessageDispatch(projection, command)
        : resolveMessageDispatchIntent(projection, command.dispatchMode, command.deliveryIntent);
    if (dispatchMode.type === "steer_active" || dispatchMode.type === "restart_active") {
      const targetRunId = dispatchMode.targetRunId;
      const target = projection.runs.find((run) => run.id === targetRunId);
      if (target !== undefined) {
        const targetDemand = target.demandId ?? null;
        if (readOnlyGuestRun.readOnlyGuestShare && !target.readOnlyGuestShare) {
          dispatchMode = { type: "queue_after_active" };
        } else if (continuationSourceRunId === targetRunId) {
          // Recovering this run is the run's own work, whoever owns it, an unowned run included.
          // Queued behind the stalled run it recovers, it would never start.
          incomingDemand = targetDemand;
        } else if (incomingDemand === undefined) {
          if (goalCommand === null) incomingDemand = targetDemand;
        } else if (!sameKnownDemand(incomingDemand, targetDemand)) {
          dispatchMode = { type: "queue_after_active" };
        }
      }
      const turn = latestProviderTurnForAttempt(
        projection.providerTurns.filter((candidate) => candidate.nodeId === target?.rootNodeId),
        target?.activeAttemptId,
      );
      // The client may still show a running turn while its completion is being
      // projected. Preserve the submission as a new turn when steering or
      // stopping is too late.
      if (
        target !== undefined &&
        (target.status === "completed" ||
          (dispatchMode.type === "restart_active" && !isActiveRun(target)) ||
          ((target.status === "running" || target.status === "waiting") &&
            turn !== undefined &&
            (turn.status === "completed" ||
              (dispatchMode.type === "restart_active" &&
                turn.status !== "pending" &&
                turn.status !== "running"))))
      ) {
        dispatchMode = { type: "start_immediately" };
      }
    }
    // Stop leaves the run reading as running until its provider stops. A plain
    // send in that window queues behind the stopped queue instead of steering
    // text the agent never receives, and like any user send it releases the
    // hold; an explicit steer still fails below.
    if (
      command.deliveryIntent === "auto" &&
      (dispatchMode.type === "steer_active" || dispatchMode.type === "restart_active") &&
      (yield* stopReachedRun(command, command.threadId, dispatchMode.targetRunId))
    ) {
      dispatchMode = { type: "queue_after_active" };
    }
    // An agent's automatic send must not overtake its own earlier message still queued
    // (e.g. behind /compact), or the agent receives them out of send order. A message it
    // explicitly queued as a later turn is no such barrier.
    if (
      command.deliveryIntent === "auto" &&
      command.createdBy === "agent" &&
      (dispatchMode.type === "steer_active" || dispatchMode.type === "restart_active")
    ) {
      const queuedRuns = projection.runs.filter(
        (run) => run.status === "queued" && run.queueHeld !== true && run.explicitQueue !== true,
      );
      if (queuedRuns.length > 0) {
        const queuedMessages = yield* projectionStore
          .getMessagesById(
            command.threadId,
            queuedRuns.map((run) => run.userMessageId),
          )
          .pipe(mapDispatchError(command));
        if (
          [...queuedMessages.values()].some(
            (message) =>
              message.createdBy === "agent" && message.senderThreadId === command.senderThreadId,
          )
        ) {
          dispatchMode = { type: "queue_after_active" };
        }
      }
    }
    // An explicit restart that Stop reached has only its start left, so it
    // queues behind the stopping run like any other start.
    if (
      dispatchMode.type === "restart_active" &&
      (yield* stopReachedRun(command, command.threadId, dispatchMode.targetRunId))
    ) {
      dispatchMode = { type: "start_immediately" };
    }
    const freshContext = command.freshContext === true;
    // A result is asked of one whole turn, so a send that declares one never joins a running turn.
    // A run that continues one cut short still owes that run's result.
    const outputSchema =
      command.outputSchema ??
      (continuedRunId === undefined
        ? undefined
        : projection.runs.find((run) => run.id === continuedRunId)?.outputSchema);
    const schemaProblem =
      command.outputSchema === undefined
        ? null
        : outputRequestProblem(command.outputSchema, command);
    if (schemaProblem !== null) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: schemaProblem,
      });
    }
    const output = outputSchema === undefined ? {} : { outputSchema };
    if (
      (freshContext || command.outputSchema !== undefined) &&
      (dispatchMode.type === "steer_active" || dispatchMode.type === "restart_active")
    ) {
      dispatchMode = { type: "queue_after_active" };
    }
    let queuedRunStop:
      | { readonly runId: RunId; readonly reason: string; readonly skipsHeldQueue?: true }
      | undefined;
    if (goalCommand !== null) {
      // A goal command never joins a running turn. One that starts or ends goal
      // work stops the run and goes first in the queue; the rest wait. A send
      // that asked to be queued (no delivery intent) only queues, and a run
      // that is only finishing or running background work is never stopped.
      const resolvedMode = dispatchMode;
      const target =
        resolvedMode.type === "steer_active" || resolvedMode.type === "restart_active"
          ? projection.runs.find((run) => run.id === resolvedMode.targetRunId)
          : resolvedMode.type === "queue_after_active" && command.deliveryIntent !== undefined
            ? projection.runs.findLast(isLiveRun)
            : undefined;
      if (target !== undefined) {
        const goal = projection.providerThreads.find(
          (candidate) => candidate.id === target.providerThreadId,
        )?.goal;
        const targetMessage = projection.messages.find(
          (message) => message.id === target.userMessageId,
        );
        if (
          isLiveRun(target) &&
          (incomingDemand === undefined || sameKnownDemand(incomingDemand, target.demandId)) &&
          goalCommandStopsActiveRun(goalCommand, goal?.status ?? null) &&
          (targetMessage === undefined || !isNativeMaintenanceCommand(targetMessage)) &&
          !(yield* stopReachedRun(command, command.threadId, target.id))
        ) {
          queuedRunStop = { runId: target.id, reason: "Stopped to apply /goal" };
        }
        dispatchMode = { type: "queue_after_active" };
      }
    }
    // A recovery that cannot restart its run (it finished, Stop reached it, a guest share or a goal
    // command holds it) must not land as a new turn or queue behind the run it was meant to recover.
    if (recoversRunningRun && dispatchMode.type !== "restart_active") {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: RUN_NOT_RESUMABLE,
      });
    }
    if (
      command.notification !== undefined &&
      (command.createdBy !== "agent" ||
        (command.creationSource !== "server" && command.creationSource !== "provider") ||
        (dispatchMode.type !== "queue_after_active" &&
          !(
            command.restartContinuationOfRunId !== undefined &&
            dispatchMode.type === "start_immediately"
          )))
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: "Notifications must be server- or provider-created queued messages.",
      });
    }
    let delegatedCompletion: OrchestrationV2ConversationMessage["delegatedCompletion"] | undefined;
    if (command.delegatedCompletion !== undefined) {
      const requestedCompletion = command.delegatedCompletion;
      if (
        command.createdBy !== "agent" ||
        command.creationSource !== "server" ||
        dispatchMode.type !== "queue_after_active"
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "Delegated completion delivery must be a server-created queued message.",
        });
      }
      const parentRun = projection.runs.find(
        (candidate) => candidate.id === requestedCompletion.parentRunId,
      );
      const delivery = parentRun?.delegatedCompletion?.delivery;
      if (
        parentRun?.delegatedCompletion?.disposition !== "open" ||
        delivery === null ||
        delivery === undefined ||
        delivery.generation !== requestedCompletion.generation ||
        delivery.messageId !== command.messageId ||
        (projection.messages.some((candidate) => candidate.id === command.messageId) &&
          command.steerFollowUpOfRunId === undefined &&
          !isUndeliveredMailboxSteer(projection, command.messageId))
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "Delegated completion delivery is no longer dispatchable.",
        });
      }
      const owners = new Map(projection.subagents.map((task) => [task.id, task.demandId]));
      incomingDemand = commonSource(delivery.taskIds.map((id) => owners.get(id))) ?? null;
      delegatedCompletion = {
        parentRunId: requestedCompletion.parentRunId,
        generation: delivery.generation,
        taskIds: delivery.taskIds,
      };
    }
    // A steer that switches provider needs a new turn. A provider that cannot restart its
    // turn for new input takes it after the turn, like a provider that cannot steer at all.
    // An explicit steer that Stop reached still fails below.
    if (dispatchMode.type === "steer_active" && command.modelSelection !== undefined) {
      const targetRunId = dispatchMode.targetRunId;
      const target = projection.runs.find((run) => run.id === targetRunId);
      if (
        target !== undefined &&
        isActiveRun(target) &&
        target.providerInstanceId !== command.modelSelection.instanceId &&
        !(yield* stopReachedRun(command, command.threadId, target.id))
      ) {
        // Before the provider session starts, the adapter's capabilities stand in for its own.
        const turns =
          providerTurnCapabilities(projection, target) ??
          (yield* providerAdapters.get(target.providerInstanceId).pipe(
            Effect.flatMap((adapter) => adapter.getCapabilities()),
            mapDispatchError(command),
          )).turns;
        if (providerSwitchWaitsForTurn(turns)) {
          dispatchMode = { type: "queue_after_active" };
        }
      }
    }
    // A provider that can stop a turn but not restart it with new input runs a
    // restart as the next turn: first in the queue, with the running turn stopped.
    if (dispatchMode.type === "restart_active" && !isNativeMaintenanceCommand(command)) {
      const targetRunId = dispatchMode.targetRunId;
      const target = projection.runs.find((run) => run.id === targetRunId);
      const providerSessionId = projection.providerThreads.find(
        (candidate) => candidate.id === target?.providerThreadId,
      )?.providerSessionId;
      const turns = projection.providerSessions.find((session) => session.id === providerSessionId)
        ?.capabilities.turns;
      const targetMessage = projection.messages.find(
        (message) => message.id === target?.userMessageId,
      );
      if (
        target?.status === "running" &&
        turns !== undefined &&
        turns.supportsInterrupt &&
        turns.supportsQueuedMessages &&
        !turns.supportsSteeringByInterruptRestart &&
        (targetMessage === undefined || !isNativeMaintenanceCommand(targetMessage)) &&
        !(yield* stopReachedRun(command, command.threadId, target.id))
      ) {
        // The restart replaces the stopped turn, so an older held queue does not hold it.
        queuedRunStop = {
          runId: target.id,
          reason: "Stopped to send a new message",
          skipsHeldQueue: true,
        };
        dispatchMode = { type: "queue_after_active" };
      }
    }
    // Steer mailbox deliveries, delegated task questions, and command notices
    // into an active goal under the thread lock: queued behind a long turn or a
    // goal run, they are never seen. Never interrupt/restart a turn for one.
    const noticeKind = command.notification?.source.kind;
    const commandNotice = noticeKind === "command" && command.creationSource === "server";
    if (
      !freshContext &&
      // A steer follow-up was declined by the active turn; steering it again loses it.
      command.steerFollowUpOfRunId === undefined &&
      // Steering refuses a command, so a notice that reads like one stays queued.
      !isSlashCommand(command) &&
      (delegatedCompletion !== undefined
        ? delegatedCompletion.taskIds.every(
            (id) =>
              projection.subagents.find((task) => task.id === id)?.completionWake === "always",
          )
        : noticeKind === "delegated_task" || commandNotice)
    ) {
      const active = projection.runs.find((run) => run.status === "running");
      const providerThread = projection.providerThreads.find(
        (row) => row.id === active?.providerThreadId,
      );
      const activeTurn = projection.providerTurns.find(
        (turn) => turn.runAttemptId === active?.activeAttemptId && turn.status === "running",
      );
      const activeMessage = projection.messages.find(
        (message) => message.id === active?.userMessageId,
      );
      if (
        active !== undefined &&
        sameKnownDemand(active.demandId, incomingDemand) &&
        activeTurn !== undefined &&
        providerThread?.providerSessionId != null &&
        (!commandNotice || providerThread.goal?.status === "active") &&
        (activeMessage === undefined || !isNativeMaintenanceCommand(activeMessage))
      ) {
        const session = yield* providerSessions
          .get(providerThread.providerSessionId)
          .pipe(Effect.orElseSucceed(() => Option.none()));
        if (
          Option.isSome(session) &&
          session.value.providerSession.capabilities.turns.supportsActiveSteering &&
          session.value.providerSession.capabilities.turns.activeSteeringInterruptsTools !== true &&
          !(yield* stopReachedRun(command, command.threadId, active.id))
        ) {
          dispatchMode = { type: "steer_active", targetRunId: active.id };
        }
      }
    }
    const notification =
      command.manualContinuationOfRunId === undefined
        ? command.notification
        : {
            source: { kind: "system" as const },
            outcome: "updated" as const,
            summary: "Resumed thread",
          };
    const dispatchText =
      command.manualContinuationOfRunId !== undefined
        ? ""
        : delegatedCompletion === undefined
          ? command.text
          : delegatedCompletionWakeDetail(delegatedCompletion.taskIds, projection.subagents);
    const sourcePlanProjection =
      command.sourcePlanRef === undefined
        ? null
        : yield* getProjectionWithPendingEvents(command.sourcePlanRef.threadId, events);
    const sourcePlanArtifact =
      command.sourcePlanRef === undefined
        ? undefined
        : yield* projectionStore
            .getPlan(command.sourcePlanRef.threadId, command.sourcePlanRef.planId)
            .pipe(mapDispatchError(command));
    const sourcePlan = sourcePlanArtifact?.kind === "proposed_plan" ? sourcePlanArtifact : null;
    if (command.sourcePlanRef !== undefined && sourcePlan === null) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Proposed plan ${command.sourcePlanRef.planId} does not exist on thread ${command.sourcePlanRef.threadId}.`,
      });
    }
    if (
      sourcePlanProjection !== null &&
      sourcePlanProjection.thread.projectId !== projection.thread.projectId
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Proposed plan ${command.sourcePlanRef?.planId} belongs to a different project.`,
      });
    }
    if (sourcePlan !== null && sourcePlan.status !== "active") {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Proposed plan ${sourcePlan.id} is not active.`,
      });
    }
    const completeSourcePlan = (occurredAt: DateTime.Utc) =>
      sourcePlan === null
        ? Effect.void
        : emit(
            events,
            command,
          )({
            type: "plan.updated",
            threadId: sourcePlan.threadId,
            ...(sourcePlan.runId === null ? {} : { runId: sourcePlan.runId }),
            nodeId: sourcePlan.nodeId,
            occurredAt,
            payload: { ...sourcePlan, status: "completed" },
          });

    let steerWhenReadyRunId: RunId | undefined;
    if (dispatchMode.type === "steer_active") {
      const targetRunId = dispatchMode.targetRunId;
      const target = projection.runs.find((run) => run.id === targetRunId);
      if (
        (target?.status === "preparing" ||
          target?.status === "starting" ||
          (target?.status === "running" &&
            !projection.providerTurns.some(
              (turn) => turn.runAttemptId === target.activeAttemptId && turn.status === "running",
            ))) &&
        !(yield* stopReachedRun(command, command.threadId, target.id))
      ) {
        // Such a caller's message waits for its own turn instead.
        if (yield* limitForbidsParkedSteer) {
          dispatchMode = { type: "queue_after_active" };
        } else {
          const adapter = yield* providerAdapters
            .get(target.providerInstanceId)
            .pipe(mapDispatchError(command));
          const capabilities = yield* adapter.getCapabilities().pipe(mapDispatchError(command));
          yield* commandPolicy
            .decideSteeringExecution({
              commandId: command.commandId,
              threadId: command.threadId,
              providerInstanceId: target.providerInstanceId,
              capabilities,
            })
            .pipe(mapDispatchError(command));
          yield* ensureSteeringMessage(command, command);
          steerWhenReadyRunId = target.id;
          dispatchMode = { type: "queue_after_active" };
        }
      }
    }
    if (dispatchMode.type === "steer_active" || dispatchMode.type === "restart_active") {
      yield* ensureGoalCommandSupported(command, command, modelSelection.instanceId);
      yield* dispatchSteerIntoRun({
        command,
        events,
        effects,
        projection,
        modelSelection:
          delegatedCompletion === undefined && notification === undefined
            ? modelSelection
            : (projection.runs.find((run) => run.id === dispatchMode.targetRunId)?.modelSelection ??
              modelSelection),
        delegatedCompletion,
        ...(notification === undefined ? {} : { notification }),
        targetRunId: dispatchMode.targetRunId,
        messageId: command.messageId,
        text: dispatchText,
        ...(command.context ? { context: command.context } : {}),
        attachments: command.attachments,
        createdBy: command.createdBy,
        creationSource: command.creationSource,
        ...(command.scheduledTaskId === undefined
          ? {}
          : { scheduledTaskId: command.scheduledTaskId }),
        ...(command.senderThreadId === undefined ? {} : { senderThreadId: command.senderThreadId }),
        ...(command.linkedSender === undefined ? {} : { linkedSender: command.linkedSender }),
        ...(command.idleCompaction === undefined ? {} : { idleCompaction: command.idleCompaction }),
        ...(crossProviderFailoverFrom === undefined ? {} : { crossProviderFailoverFrom }),
        forceRestart: dispatchMode.type === "restart_active",
        ...(recoveryOrigin === null ? {} : { recoveryOrigin: true }),
        // A continuation restarts its run to recover it; any other mid-run send steers it.
        restartReason:
          continuationSourceRunId === undefined ? "steering_restart" : "provider_recovery",
      });
      return;
    }

    // A steer re-dispatched after it could not join its turn was sent before any Stop since, and
    // was meant to go before the queue. If a Stop reached its run, it waits held, even once that
    // run has ended. A declined steer keeps its place in the queue instead.
    const redispatchedMessage = projection.messages.find(
      (message) => message.id === command.messageId,
    );
    const redispatchedSteer =
      redispatchedMessage !== undefined && command.steerFollowUpOfRunId === undefined;
    const sentByUserFromClient =
      command.steerFollowUpOfRunId === undefined &&
      typedByPersonInClient(command) &&
      !redispatchedSteer;
    // A restart kept the thread's latest message from its agent. When a person or an agent sends
    // another, that message goes first, in the workspace it asked for, and this one queues behind
    // it. Server and provider messages (wakes, notifications, scheduled runs) bring nothing back.
    if (
      command.requireActiveRunForRepoCap === true &&
      !projection.runs.some(isActiveRun) &&
      !projection.runs.some((run) => run.status === "queued" && run.queueHeldByRepoCap === true)
    ) {
      return yield* new OrchestratorRepoCapAdmissionRequiredError({
        commandId: command.commandId,
        threadId: command.threadId,
      });
    }
    const bufferedProviderWake =
      command.createdBy === "agent" && command.creationSource === "provider";
    const updateDraining =
      !options?.bypassUpdateDrain && !bufferedProviderWake && (yield* isUpdateDraining);
    const startsOrQueuesRun =
      dispatchMode.type === "defer_start" ||
      dispatchMode.type === "start_immediately" ||
      dispatchMode.type === "queue_after_active";
    // When an agent MCP send will wait held for the repo-cap queue on an idle thread, defer
    // reviving any restart-cut run until admission grants a repository slot so full capacity
    // cannot be bypassed by revival.
    const holdsForRepoCapWithoutActiveRun =
      command.createdBy === "agent" &&
      command.creationSource === "mcp" &&
      startsOrQueuesRun &&
      !sentByUserFromClient &&
      (projection.runs.some((run) => run.status === "queued" && run.queueHeldByRepoCap === true) ||
        (command.holdForRepoCap === true && !projection.runs.some(isActiveRun)));
    const sentBySomeone =
      automaticSourceRunId === undefined &&
      command.manualContinuationOfRunId === undefined &&
      command.creationSource !== "provider" &&
      command.creationSource !== "server";
    if (
      sentBySomeone &&
      !holdsForRepoCapWithoutActiveRun &&
      (yield* reviveLatestRestartCutRun(
        command,
        { runs: projection.runs, waitsForMemory: !sentByUserFromClient || updateDraining },
        events,
        effects,
      ))
    ) {
      projection = yield* getProjectionWithPendingEvents(command.threadId, events);
    }
    // A person is at the thread now, so its automatic start stops waiting for memory and goes
    // first (unless the server is draining for an update). An agent's message, or a steer the
    // server sends again, waits behind it.
    const memoryHeldRun =
      automaticSourceRunId === undefined && sentByUserFromClient && !updateDraining
        ? projection.runs.find(orchestrationV2RunAwaitsMemory)
        : undefined;
    if (memoryHeldRun !== undefined) {
      yield* startMemoryHeldRun(command, memoryHeldRun, events, effects);
      projection = yield* getProjectionWithPendingEvents(command.threadId, events);
    }
    const activeProviderThread = dispatchProviderThread(
      projection,
      { ...command, delegatedCompletion },
      freshContext,
    );
    const activeRun = projection.runs.find(isActiveRun);
    // Messages after failed or stopped worktree setup must wait for a worktree,
    // rather than start in the project checkout.
    const latestRun = latestExecutedRun(projection.runs);
    const worktreeMissingRun =
      activeRun === undefined &&
      (dispatchMode.type === "queue_after_active" || dispatchMode.type === "start_immediately") &&
      (latestRun?.status === "failed" || latestRun?.status === "interrupted") &&
      latestRun.startedAt === null &&
      latestRun.workspacePreparation?.type === "worktree" &&
      projection.thread.worktreePath === null
        ? latestRun
        : undefined;
    const steerRunId = redispatchedMessage?.runId ?? null;
    const stoppedSteerRun =
      steerRunId !== null && (yield* stopReachedRun(command, command.threadId, steerRunId))
        ? projection.runs.find((run) => run.id === steerRunId)
        : undefined;
    const demandId =
      incomingDemand === undefined
        ? originalDemandId("message", command.threadId, command.messageId)
        : incomingDemand;
    // A steer whose run already ended still keeps its place in the queue.
    const steerFollowUpSource =
      command.steerFollowUpOfRunId === undefined
        ? undefined
        : projection.runs.find((run) => run.id === command.steerFollowUpOfRunId);
    const queueBehindRun =
      activeRun ?? worktreeMissingRun ?? stoppedSteerRun ?? steerFollowUpSource;
    const pendingMergeBackTransfers = pendingMergeBackTransfersForThread(projection);
    const queueForUpdateDrain = updateDraining && queueBehindRun === undefined && startsOrQueuesRun;
    // An agent woke an idle implementation thread at its repository's cap: the message waits, held,
    // for the repo-cap queue. Behind a run it already waits on that run's slot, so only an idle
    // thread holds it. Once one message waits so, later agent messages join its line, in order,
    // instead of starting first.
    const joinsRepoCapQueue =
      command.createdBy === "agent" &&
      command.creationSource === "mcp" &&
      startsOrQueuesRun &&
      !sentByUserFromClient &&
      (projection.runs.some((run) => run.status === "queued" && run.queueHeldByRepoCap === true) ||
        (command.holdForRepoCap === true && queueBehindRun === undefined));
    const worktreeSetupUnresolved = worktreeSetupPending(projection);
    const heldRunsToRelease =
      sentByUserFromClient && startsOrQueuesRun && !worktreeSetupUnresolved
        ? projection.runs.filter((run) => run.status === "queued" && run.queueHeld === true)
        : [];
    const nowForQueue = yield* DateTime.now;
    // Queue admission sees the dispatch and its mutations together, including a watch's new head.
    const waitsForQueue =
      queueBehindRun === undefined &&
      startsOrQueuesRun &&
      continuationSourceRunId === undefined &&
      projection.runs.some((run) => {
        if (run.status !== "queued" || (run.queueHeld === true && heldRunsToRelease.length === 0))
          return false;
        const queuedProvider = queuedRunModelSelection(projection, run).instanceId;
        return (
          queuedProvider === modelSelection.instanceId ||
          !usageLimitHoldsQueue(projection, queuedProvider, nowForQueue)
        );
      });
    // A recovering thread drains its own queue. An independent cap wake would move it past
    // the failed turn that recovery still owes.
    const unattendedStart =
      queueBehindRun === undefined &&
      startsOrQueuesRun &&
      continuationSourceRunId === undefined &&
      !sentByUserFromClient &&
      !isBufferedProviderNotification({ ...command, delegatedCompletion });
    const queueForToolLimit =
      unattendedStart &&
      interruptedAtToolLimit(latestRun) &&
      !projection.runs.some((run) => run.status === "queued" && releasedForFailure(run, latestRun));
    const queueForProviderRecovery =
      unattendedStart &&
      latestRun?.status === "failed" &&
      projection.runs.some(
        (run) => run.status === "queued" && run.queueHeldByFailure === latestRun.id,
      ) &&
      (yield* networkRecoveryPlans(
        projectionStore,
        nowForQueue,
        (yield* serverSettings.getSettings.pipe(mapDispatchError(command)))
          .retryThreadsAfterNetworkErrors,
        command.threadId,
      ).pipe(mapDispatchError(command))).some((plan) => plan.heldQueue);
    const shouldQueue =
      queueForToolLimit ||
      queueForProviderRecovery ||
      waitsForQueue ||
      (queueBehindRun !== undefined && startsOrQueuesRun) ||
      queueForUpdateDrain ||
      joinsRepoCapQueue;
    // An explicit pick queued ahead reaches the thread only when its run starts. A goal or
    // restart command that stops the active run goes first, so nothing queued applies before it.
    // Buffered provider wakes drain output their own provider already produced.
    const incomingMessage = { ...command, delegatedCompletion };
    // A message that names no model runs on the thread's pick when it starts, not a copy from now.
    const followsThreadSelection =
      command.modelSelection === undefined &&
      (command.scheduledTaskId !== undefined ||
        (shouldQueue &&
          !followsCurrentConversation(incomingMessage) &&
          !isBufferedProviderNotification(incomingMessage)));
    if (
      shouldQueue &&
      // A steer whose run ended keeps the thread's selection, as it did before it queued.
      queueBehindRun !== steerFollowUpSource &&
      steerWhenReadyRunId === undefined &&
      command.modelSelection === undefined &&
      queuedRunStop === undefined &&
      !followsCurrentConversation(incomingMessage) &&
      !isBufferedProviderNotification(incomingMessage)
    ) {
      modelSelection = queueTailModelSelection(projection);
    }
    yield* ensureGoalCommandSupported(command, command, modelSelection.instanceId);
    for (const held of heldRunsToRelease) {
      yield* emit(
        events,
        command,
      )({
        type: "run.updated",
        threadId: command.threadId,
        runId: held.id,
        providerInstanceId: held.providerInstanceId,
        occurredAt: nowForQueue,
        payload: releaseQueueByUser(held, latestRun, updateDraining),
      });
    }
    if (shouldQueue) {
      if (pendingMergeBackTransfers.length > 0) {
        yield* selectPendingMergeBack(
          command.commandId,
          command.threadId,
          pendingMergeBackTransfers,
        );
        if (freshContext) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: "Send a message without /clear to apply the merged context first.",
          });
        }
      }
      const queueProviderThread =
        activeProviderThread ??
        (queueBehindRun === undefined
          ? rootProviderThreadsForProvider(projection, modelSelection.instanceId)[0]
          : projection.providerThreads.find(
              (candidate) => candidate.id === queueBehindRun.providerThreadId,
            ));
      if (queueBehindRun !== undefined && queueProviderThread === undefined) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Active run ${queueBehindRun.id} has no provider thread for queued dispatch.`,
        });
      }
      const now = yield* DateTime.now;
      const ordinal = nextRunOrdinal(projection);
      const runId = idAllocator.derive.run({ threadId: command.threadId, ordinal });
      const targetProviderThread = freshContext
        ? undefined
        : queueProviderThread !== undefined &&
            modelSelection.instanceId === queueProviderThread.providerInstanceId
          ? queueProviderThread
          : rootProviderThreadsForProvider(projection, modelSelection.instanceId)[0];
      const queuedAdapter = yield* providerAdapters
        .get(modelSelection.instanceId)
        .pipe(mapDispatchError(command));
      const selectedProviderSession =
        targetProviderThread?.providerSessionId === null ||
        targetProviderThread?.providerSessionId === undefined
          ? undefined
          : projection.providerSessions.find(
              (candidate) => candidate.id === targetProviderThread.providerSessionId,
            );
      const queuedCapabilities =
        selectedProviderSession?.capabilities ??
        (yield* queuedAdapter.getCapabilities().pipe(mapDispatchError(command)));
      yield* mapDispatchError(command)(
        commandPolicy.ensureQueuedMessages({
          commandId: command.commandId,
          threadId: command.threadId,
          providerInstanceId: modelSelection.instanceId,
          capabilities: queuedCapabilities,
        }),
      );
      const queuedProviderThread =
        targetProviderThread ??
        pendingQueuedProviderThread(
          command.threadId,
          queuedAdapter.driver,
          modelSelection.instanceId,
          `pending:${runId}`,
          now,
        );
      const attemptId = idAllocator.derive.runAttempt({ runId, attemptOrdinal: 1 });
      const rootNodeId = idAllocator.derive.rootNode({ runId });
      const deferWorkspace = dispatchMode.type === "defer_start";
      const checkpointScope =
        queueBehindRun?.status === "preparing" || worktreeMissingRun !== undefined || deferWorkspace
          ? null
          : yield* runtimePolicy.resolve({ thread: projection.thread, modelSelection }).pipe(
              Effect.flatMap((resolvedRuntimePolicy) =>
                checkpointService.prepareRootRunScope({
                  threadId: command.threadId,
                  runId,
                  rootNodeId,
                  providerThreadId: queuedProviderThread.id,
                  cwd:
                    resolvedRuntimePolicy.cwd ??
                    selectedProviderSession?.cwd ??
                    projection.thread.worktreePath ??
                    process.cwd(),
                  createdAt: now,
                }),
              ),
              Effect.mapError(
                (cause) =>
                  new OrchestratorDispatchError({
                    commandId: command.commandId,
                    commandType: command.type,
                    cause,
                  }),
              ),
            );
      const queueIsHeld = projection.runs.some(
        (candidate) => candidate.status === "queued" && candidate.queueHeld === true,
      );
      // Buffered wakes need a T3 run for output the CLI already started producing.
      // Stop still holds wakes that arrive before the active run settles: its runtime restart
      // ends the turn they came from.
      const wakeSkipsHold =
        !worktreeSetupUnresolved &&
        activeRun !== undefined &&
        queueIsHeld &&
        command.createdBy === "agent" &&
        command.creationSource === "provider" &&
        !(yield* stopReachedRun(command, command.threadId, activeRun.id));
      let steerFollowUpQueuePosition: number | undefined;
      if (command.steerFollowUpAfterRunOrdinal !== undefined) {
        const afterRunOrdinal = command.steerFollowUpAfterRunOrdinal;
        const steerOrdinal =
          projection.turnItems.find(
            (item) => item.type === "user_message" && item.messageId === command.messageId,
          )?.ordinal ?? -1;
        // Earlier declined steers have newer runs but retain their original turn-item ordinals.
        const earlierSteerMessageIds = new Set(
          projection.turnItems.flatMap((item) =>
            item.type === "user_message" && item.ordinal < steerOrdinal ? [item.messageId] : [],
          ),
        );
        steerFollowUpQueuePosition =
          Math.max(
            0,
            ...projection.runs
              .filter(
                (candidate) =>
                  candidate.status === "queued" &&
                  (candidate.ordinal <= afterRunOrdinal ||
                    earlierSteerMessageIds.has(candidate.userMessageId)),
              )
              .map((candidate) => candidate.queuePosition ?? candidate.ordinal),
          ) + 1;
      }
      const run: OrchestrationV2Run = {
        id: runId,
        threadId: command.threadId,
        ordinal,
        providerInstanceId: modelSelection.instanceId,
        modelSelection,
        ...(autoRoute === undefined ? {} : { autoRoute }),
        ...(crossProviderFailoverFrom === undefined ? {} : { crossProviderFailoverFrom }),
        providerThreadId: queuedProviderThread.id,
        userMessageId: command.messageId,
        demandId,
        rootNodeId,
        activeAttemptId: attemptId,
        status: "queued",
        ...(command.explicitQueue === true ? { explicitQueue: true as const } : {}),
        ...(steerWhenReadyRunId === undefined ? {} : { steerWhenReadyRunId }),
        // A restart cancels its run; nobody knows whether the provider read the steer, so a person decides.
        ...(queueForToolLimit
          ? { queueHeld: true }
          : queueForProviderRecovery
            ? { queueHeld: true, queueHeldByFailure: latestRun.id }
            : joinsRepoCapQueue
              ? { queueHeld: true, queueHeldByRepoCap: true }
              : worktreeMissingRun !== undefined ||
                  stoppedSteerRun !== undefined ||
                  steerFollowUpSource?.status === "cancelled" ||
                  (heldRunsToRelease.length === 0 &&
                    queueIsHeld &&
                    !wakeSkipsHold &&
                    queuedRunStop?.skipsHeldQueue !== true)
                ? { queueHeld: true }
                : updateDraining
                  ? { queueHeldByUpdateDrain: true }
                  : {}),
        queuePosition:
          redispatchedSteer || queuedRunStop !== undefined
            ? 1
            : (steerFollowUpQueuePosition ??
              Math.max(
                0,
                ...projection.runs
                  .filter((candidate) => candidate.status === "queued")
                  .map((candidate) => candidate.queuePosition ?? candidate.ordinal),
              ) + 1),
        requestedAt: now,
        startedAt: null,
        completedAt: null,
        checkpointId: null,
        contextHandoffId: null,
        ...(command.sourcePlanRef === undefined ? {} : { sourcePlanRef: command.sourcePlanRef }),
        ...(automaticSourceRunId === undefined
          ? {}
          : { automaticContinuationOfRunId: automaticSourceRunId }),
        ...(command.restartContinuationOfRunId === undefined
          ? {}
          : { restartContinuationOfRunId: command.restartContinuationOfRunId }),
        ...(command.manualContinuationOfRunId === undefined
          ? {}
          : { manualContinuationOfRunId: command.manualContinuationOfRunId }),
        ...(command.usageLimitContinuationOfRunId === undefined
          ? {}
          : { usageLimitContinuationOfRunId: command.usageLimitContinuationOfRunId }),
        ...(recoveryOrigin === null ? {} : { recoveryOrigin: true as const }),
        ...(dispatchMode.type === "defer_start" && dispatchMode.workspaceStrategy !== undefined
          ? { workspacePreparation: dispatchMode.workspaceStrategy }
          : {}),
        ...(continuedTaskId === undefined ? {} : { delegatedTaskId: continuedTaskId }),
        ...(freshContext ? { freshContext: true } : {}),
        ...readOnlyGuestRun,
        ...output,
      };
      const attempt: OrchestrationV2RunAttempt = {
        id: attemptId,
        runId,
        attemptOrdinal: 1,
        rootNodeId,
        providerInstanceId: modelSelection.instanceId,
        providerThreadId: queuedProviderThread.id,
        providerTurnId: null,
        reason: "initial",
        status: "pending",
        startedAt: null,
        completedAt: null,
      };
      const rootNode: OrchestrationV2ExecutionNode = {
        id: rootNodeId,
        threadId: command.threadId,
        runId,
        parentNodeId: null,
        rootNodeId,
        kind: "root_turn",
        status: "pending",
        countsForRun: true,
        providerThreadId: queuedProviderThread.id,
        providerTurnId: null,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId: checkpointScope?.id ?? null,
        startedAt: null,
        completedAt: null,
      };
      const message: OrchestrationV2ConversationMessage = {
        createdBy: command.createdBy,
        creationSource: command.creationSource,
        ...(command.scheduledTaskId === undefined
          ? {}
          : { scheduledTaskId: command.scheduledTaskId }),
        ...(command.senderThreadId === undefined ? {} : { senderThreadId: command.senderThreadId }),
        ...(command.linkedSender === undefined ? {} : { linkedSender: command.linkedSender }),
        ...(command.idleCompaction === undefined ? {} : { idleCompaction: command.idleCompaction }),
        ...(followsThreadSelection ? { followsThreadSelection: true as const } : {}),
        id: command.messageId,
        threadId: command.threadId,
        runId,
        nodeId: rootNodeId,
        role: "user",
        text: dispatchText,
        ...(command.context ? { context: command.context } : {}),
        attachments: command.attachments,
        streaming: false,
        createdAt: now,
        updatedAt: now,
        ...(delegatedCompletion === undefined ? {} : { delegatedCompletion }),
        ...(notification === undefined ? {} : { notification }),
      };
      const emitEvent = emit(events, command);
      if (targetProviderThread === undefined) {
        yield* emitEvent({
          type: "provider-thread.updated",
          threadId: command.threadId,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: now,
          payload: queuedProviderThread,
        });
      }
      yield* emitEvent({
        type: "run.created",
        threadId: command.threadId,
        runId,
        nodeId: rootNodeId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: run,
      });
      if (steerFollowUpQueuePosition !== undefined) {
        for (const queued of projection.runs) {
          if (
            queued.status !== "queued" ||
            (queued.queuePosition ?? queued.ordinal) < steerFollowUpQueuePosition
          )
            continue;
          yield* emitEvent({
            type: "run.updated",
            threadId: command.threadId,
            runId: queued.id,
            providerInstanceId: queued.providerInstanceId,
            occurredAt: now,
            payload: {
              ...(heldRunsToRelease.includes(queued)
                ? releaseQueueByUser(queued, latestRun, updateDraining)
                : queued),
              queuePosition: (queued.queuePosition ?? queued.ordinal) + 1,
            },
          });
        }
      }
      yield* completeSourcePlan(now);
      yield* emitEvent({
        type: "run-attempt.created",
        threadId: command.threadId,
        runId,
        nodeId: rootNodeId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: attempt,
      });
      yield* emitEvent({
        type: "node.updated",
        threadId: command.threadId,
        runId,
        nodeId: rootNodeId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: rootNode,
      });
      if (checkpointScope !== null) {
        yield* emitEvent({
          type: "checkpoint-scope.created",
          threadId: command.threadId,
          runId,
          nodeId: rootNodeId,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: now,
          payload: checkpointScope,
        });
      }
      yield* emitEvent({
        type: "message.updated",
        threadId: command.threadId,
        runId,
        nodeId: rootNodeId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: message,
      });
      const existingItem = projection.turnItems.find(
        (item) => item.type === "user_message" && item.messageId === command.messageId,
      );
      if (existingItem?.type === "user_message") {
        yield* emitEvent({
          type: "turn-item.updated",
          threadId: command.threadId,
          runId,
          nodeId: rootNodeId,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: now,
          payload: {
            ...existingItem,
            runId,
            nodeId: rootNodeId,
            providerThreadId: queuedProviderThread.id,
            providerTurnId: null,
            inputIntent: "queued_turn",
            status: "pending",
            startedAt: null,
            completedAt: null,
            updatedAt: now,
          },
        });
      }
      const starredMessageIds = projection.thread.starredMessageIds;
      if (starredMessageIds?.includes(command.messageId)) {
        yield* emitEvent({
          type: "thread.message-stars-updated",
          threadId: command.threadId,
          occurredAt: now,
          payload: starredMessageIds.filter((id) => id !== command.messageId),
        });
      }
      if (redispatchedSteer || queuedRunStop !== undefined) {
        return yield* stopRunForQueuedCommand({
          command,
          events,
          effects,
          projection: yield* getProjectionWithPendingEvents(command.threadId, events),
          queuedRunId: runId,
          targetRunId: queuedRunStop?.runId,
          reason: queuedRunStop?.reason ?? "Stopped to apply /goal",
          now,
        });
      }
      return;
    }
    // A scheduled fresh run is a side conversation, so it must not drop the fork's context.
    const supersedesForkTransfer = freshContext && command.scheduledTaskId === undefined;
    const pendingForkTransfer = supersedesForkTransfer
      ? undefined
      : pendingForkTransferForThread(projection);
    const pendingMergeBackSourceThreadIds = new Set(
      pendingMergeBackTransfers.map((transfer) => transfer.sourceThreadId),
    );
    if (pendingMergeBackSourceThreadIds.size > 1) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Thread ${command.threadId} has pending merge-back transfers from multiple forks.`,
      });
    }
    const pendingMergeBackTransfer = latestContextTransfer(pendingMergeBackTransfers);
    const supersededMergeBackTransfers = pendingMergeBackTransfers.filter(
      (transfer) => transfer.id !== pendingMergeBackTransfer?.id,
    );
    const now = yield* DateTime.now;
    const ordinal = nextRunOrdinal(projection);
    const runId = idAllocator.derive.run({ threadId: command.threadId, ordinal });
    const keepAuto = dispatchKeepsAuto(projection.thread, command, autoRoute);
    const nextThreadModelSelection = threadSelectionWithAuto(modelSelection, keepAuto);
    const nextAutoRouteOwnerRunId =
      autoRoute !== undefined
        ? runId
        : keepAuto && modelSelectionsEqual(projection.thread.modelSelection, modelSelection)
          ? projection.thread.autoRouteOwnerRunId
          : undefined;
    if (
      autoRoute !== undefined ||
      !modelPicksEqual(projection.thread.modelSelection, nextThreadModelSelection) ||
      projection.thread.providerInstanceId !== nextThreadModelSelection.instanceId ||
      projection.thread.autoRouteOwnerRunId !== nextAutoRouteOwnerRunId
    ) {
      yield* emit(
        events,
        command,
      )({
        type:
          projection.thread.providerInstanceId === nextThreadModelSelection.instanceId
            ? "thread.model-selection-updated"
            : "thread.provider-switched",
        threadId: command.threadId,
        providerInstanceId: nextThreadModelSelection.instanceId,
        occurredAt: now,
        payload: {
          ...withThreadModelSelection(
            projection.thread,
            nextThreadModelSelection,
            nextAutoRouteOwnerRunId,
          ),
          updatedAt: now,
        },
      });
    }
    if (
      freshContext &&
      (pendingForkTransfer !== undefined || pendingMergeBackTransfer !== undefined)
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause:
          pendingMergeBackTransfer !== undefined
            ? "Send a message without /clear to apply the merged context first."
            : "A fresh session can't start while a fork or merge is still being applied.",
      });
    }
    const contextBoundary = freshContext ? ordinal : contextBoundaryOrdinal(projection);
    const latestCompletedRun = projection.runs.findLast((run) => run.status === "completed");
    const latestHandoffRun = projection.runs.findLast(isHandoffSourceRun);
    const legacyImportItems =
      projection.thread.historyOrigin === "v1_import" && contextBoundary === 0
        ? yield* readHandoffItems(command.threadId, [null])
        : [];
    const isProviderSwitch =
      activeProviderThread !== undefined &&
      activeProviderThread.providerInstanceId !== modelSelection.instanceId;
    // Account overlays share native history. Selection commands may already
    // have updated the app thread, so classify against the native thread's owner.
    const providerSwitchPlan = isProviderSwitch
      ? yield* providerSwitchService
          .plan({
            projection: {
              ...projection,
              thread: {
                ...projection.thread,
                modelSelection: {
                  ...projection.thread.modelSelection,
                  instanceId: activeProviderThread.providerInstanceId,
                },
              },
            },
            targetModelSelection: modelSelection,
          })
          .pipe(mapDispatchError(command))
      : null;
    const canResumeAcrossInstances =
      !freshContext &&
      isProviderSwitch &&
      activeProviderThread.nativeThreadRef !== null &&
      providerSwitchPlan?.transition.type === "restart_and_resume";
    const releasableSessions = uniqueSessions([
      ...projection.providerSessions.filter(
        (session) =>
          providerSwitchPlan?.releaseProviderSessionIds.includes(session.id) &&
          session.status !== "stopped" &&
          session.status !== "error",
      ),
      ...(freshContext ? sessionsReleasedByFreshContext(projection, activeProviderThread) : []),
    ]);
    const sessionsToDetach: Array<OrchestrationV2ProviderSession> = [];
    for (const detaching of releasableSessions) {
      // An account move ends the replaced process; its turn is told what background work ended.
      if (
        !canResumeAcrossInstances &&
        (yield* sessionHasBackgroundWork(detaching, projection.providerThreads))
      ) {
        // A schedule has nobody to wait or press Stop; like a queued fresh start, leave it running.
        if (freshContext && command.scheduledTaskId !== undefined) continue;
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: freshContext
            ? "The current session is still running background agents or commands, and a fresh session would end them. Wait for them to finish, or press Stop, then send the message again."
            : "The previous provider is still running background agents or commands, and switching would end them. Wait for them to finish, or press Stop, then send the message again.",
        });
      }
      sessionsToDetach.push(detaching);
    }

    if (
      pendingForkTransfer === undefined &&
      pendingMergeBackTransfer === undefined &&
      (!isProviderSwitch || freshContext)
    ) {
      const reusableProviderThread = freshContext ? undefined : activeProviderThread;
      const adapter = yield* providerAdapters.get(modelSelection.instanceId).pipe(
        Effect.mapError(
          (cause) =>
            new OrchestratorProviderAdapterError({
              commandId: command.commandId,
              providerInstanceId: modelSelection.instanceId,
              cause,
            }),
        ),
      );
      const providerSessionId =
        reusableProviderThread?.providerSessionId ??
        (yield* mapDispatchError(command)(
          providerSessionIdFor({
            adapter,
            providerInstanceId: modelSelection.instanceId,
            threadId: command.threadId,
            thread: projection.thread,
          }),
        ));
      const providerThreadId =
        reusableProviderThread?.id ??
        idAllocator.derive.providerThread({
          driver: adapter.driver,
          nativeThreadId: `pending:${runId}`,
        });
      const legacyImportHandoff = shouldPrepareLegacyImportHandoff({
        hasNativeHistory:
          activeProviderThread !== undefined && activeProviderThread.nativeThreadRef !== null,
        historyOrigin: projection.thread.historyOrigin,
        hasCompletedRun: latestCompletedRun !== undefined,
        legacyImportItemCount: legacyImportItems.length,
      })
        ? yield* contextHandoffService
            .prepareLegacyImport({
              threadId: command.threadId,
              targetRunId: runId,
              toProviderThreadId: providerThreadId,
              toProviderInstanceId: modelSelection.instanceId,
              items: legacyImportItems,
              createdAt: now,
            })
            .pipe(mapDispatchError(command))
        : null;
      const providerThread: OrchestrationV2ProviderThread =
        reusableProviderThread === undefined
          ? {
              id: providerThreadId,
              driver: adapter.driver,
              providerInstanceId: modelSelection.instanceId,
              providerSessionId,
              appThreadId: command.threadId,
              ownerNodeId: null,
              nativeThreadRef: null,
              nativeConversationHeadRef: null,
              status: "not_loaded",
              firstRunOrdinal: ordinal,
              lastRunOrdinal: ordinal,
              handoffIds: legacyImportHandoff === null ? [] : [legacyImportHandoff.id],
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
            }
          : {
              ...reusableProviderThread,
              providerSessionId,
              lastRunOrdinal: ordinal,
              handoffIds: appendContextHandoffId(
                reusableProviderThread.handoffIds,
                legacyImportHandoff?.id ?? null,
              ),
              updatedAt: now,
            };
      const attemptId = idAllocator.derive.runAttempt({ runId, attemptOrdinal: 1 });
      const rootNodeId = idAllocator.derive.rootNode({ runId });
      const checkpointScope =
        dispatchMode.type === "defer_start"
          ? null
          : yield* runtimePolicy
              .resolve({
                thread: projection.thread,
                modelSelection,
              })
              .pipe(
                mapDispatchError(command),
                Effect.flatMap((resolvedRuntimePolicy) =>
                  checkpointService.prepareRootRunScope({
                    threadId: command.threadId,
                    runId,
                    rootNodeId,
                    providerThreadId,
                    cwd:
                      resolvedRuntimePolicy.cwd ?? projection.thread.worktreePath ?? process.cwd(),
                    createdAt: now,
                  }),
                ),
                mapDispatchError(command),
              );
      const run: OrchestrationV2Run = {
        id: runId,
        threadId: command.threadId,
        ordinal,
        providerInstanceId: modelSelection.instanceId,
        modelSelection,
        ...(autoRoute === undefined ? {} : { autoRoute }),
        ...(crossProviderFailoverFrom === undefined ? {} : { crossProviderFailoverFrom }),
        providerThreadId,
        userMessageId: command.messageId,
        demandId,
        rootNodeId,
        activeAttemptId: attemptId,
        status: dispatchMode.type === "defer_start" ? "preparing" : "starting",
        queuePosition: null,
        requestedAt: now,
        startedAt: null,
        completedAt: null,
        checkpointId: null,
        contextHandoffId: legacyImportHandoff?.id ?? null,
        ...(command.sourcePlanRef === undefined ? {} : { sourcePlanRef: command.sourcePlanRef }),
        ...(automaticSourceRunId === undefined
          ? {}
          : { automaticContinuationOfRunId: automaticSourceRunId }),
        ...(command.restartContinuationOfRunId === undefined
          ? {}
          : { restartContinuationOfRunId: command.restartContinuationOfRunId }),
        ...(command.manualContinuationOfRunId === undefined
          ? {}
          : { manualContinuationOfRunId: command.manualContinuationOfRunId }),
        ...(command.usageLimitContinuationOfRunId === undefined
          ? {}
          : { usageLimitContinuationOfRunId: command.usageLimitContinuationOfRunId }),
        ...(recoveryOrigin === null ? {} : { recoveryOrigin: true as const }),
        ...(dispatchMode.type === "defer_start" && dispatchMode.workspaceStrategy !== undefined
          ? { workspacePreparation: dispatchMode.workspaceStrategy }
          : {}),
        ...(continuedTaskId === undefined ? {} : { delegatedTaskId: continuedTaskId }),
        ...readOnlyGuestRun,
        ...wakeWorkStartedAt(projection, command),
        ...(freshContext ? { freshContext: true } : {}),
        ...(options?.waitsForMemory === true
          ? waitingForMemorySince(now)
          : dispatchMode.type === "defer_start"
            ? {}
            : memoryAdmissionAfter(projection.runs, automaticSourceRunId, now)),
        ...output,
      };
      const attempt: OrchestrationV2RunAttempt = {
        id: attemptId,
        runId,
        attemptOrdinal: 1,
        rootNodeId,
        providerInstanceId: modelSelection.instanceId,
        providerThreadId,
        providerTurnId: null,
        reason: "initial",
        status: "pending",
        startedAt: null,
        completedAt: null,
      };
      const rootNode: OrchestrationV2ExecutionNode = {
        id: rootNodeId,
        threadId: command.threadId,
        runId,
        parentNodeId: null,
        rootNodeId,
        kind: "root_turn",
        status: "pending",
        countsForRun: true,
        providerThreadId,
        providerTurnId: null,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId: checkpointScope?.id ?? null,
        startedAt: null,
        completedAt: null,
      };
      const message: OrchestrationV2ConversationMessage = {
        createdBy: command.createdBy,
        creationSource: command.creationSource,
        ...(command.scheduledTaskId === undefined
          ? {}
          : { scheduledTaskId: command.scheduledTaskId }),
        ...(command.senderThreadId === undefined ? {} : { senderThreadId: command.senderThreadId }),
        ...(command.linkedSender === undefined ? {} : { linkedSender: command.linkedSender }),
        ...(command.idleCompaction === undefined ? {} : { idleCompaction: command.idleCompaction }),
        ...(followsThreadSelection ? { followsThreadSelection: true as const } : {}),
        id: command.messageId,
        threadId: command.threadId,
        runId,
        nodeId: rootNodeId,
        role: "user",
        text: dispatchText,
        ...(command.context ? { context: command.context } : {}),
        attachments: command.attachments,
        streaming: false,
        createdAt: now,
        updatedAt: now,
        ...(delegatedCompletion === undefined ? {} : { delegatedCompletion }),
        ...(notification === undefined ? {} : { notification }),
      };
      const turnItem: OrchestrationV2TurnItem = {
        createdBy: command.createdBy,
        creationSource: command.creationSource,
        ...(command.scheduledTaskId === undefined
          ? {}
          : { scheduledTaskId: command.scheduledTaskId }),
        ...(command.senderThreadId === undefined ? {} : { senderThreadId: command.senderThreadId }),
        ...(command.linkedSender === undefined ? {} : { linkedSender: command.linkedSender }),
        ...(command.idleCompaction === undefined ? {} : { idleCompaction: command.idleCompaction }),
        id: idAllocator.derive.userTurnItem({ messageId: command.messageId }),
        threadId: command.threadId,
        runId,
        nodeId: rootNodeId,
        providerThreadId,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: yield* nextTurnItemOrdinal(projection),
        status: "completed",
        title: null,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "user_message",
        messageId: command.messageId,
        inputIntent: "turn_start",
        text: dispatchText,
        ...(command.context ? { context: command.context } : {}),
        attachments: command.attachments,
        ...(freshContext ? { freshContext: true } : {}),
        ...(run.contextHandoffId === null ? modelSwitchSince(projection, modelSelection) : {}),
      };
      const preparationTurnItem: OrchestrationV2TurnItem | null =
        dispatchMode.type === "defer_start"
          ? {
              id: idAllocator.derive.turnItemFromProviderItem({
                driver: adapter.driver,
                nativeItemId: `workspace-preparation:${runId}`,
              }),
              threadId: command.threadId,
              runId,
              nodeId: rootNodeId,
              providerThreadId,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: turnItem.ordinal + 1,
              status: "running",
              title: WORKSPACE_PREPARATION_INPUT,
              startedAt: now,
              completedAt: null,
              updatedAt: now,
              type: "command_execution",
              input: WORKSPACE_PREPARATION_INPUT,
            }
          : null;
      const emitEvent = emit(events, command);
      yield* emitEvent({
        type: "provider-thread.updated",
        threadId: command.threadId,
        driver: adapter.driver,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: providerThread,
      });
      if (legacyImportHandoff !== null) {
        yield* emitEvent({
          type: "context-handoff.updated",
          threadId: command.threadId,
          runId,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: now,
          payload: legacyImportHandoff,
        });
      }
      yield* emitEvent({
        type: "run.created",
        threadId: command.threadId,
        runId,
        nodeId: rootNodeId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: run,
      });
      yield* completeSourcePlan(now);
      const supersededForkTransfer = supersedesForkTransfer
        ? pendingForkTransferForThread(projection)
        : undefined;
      if (supersededForkTransfer !== undefined) {
        yield* emitEvent(
          forkTransferSupersededEvent(
            supersededForkTransfer,
            runId,
            modelSelection.instanceId,
            now,
          ),
        );
      }
      yield* emitEvent({
        type: "run-attempt.created",
        threadId: command.threadId,
        runId,
        nodeId: rootNodeId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: attempt,
      });
      yield* emitEvent({
        type: "node.updated",
        threadId: command.threadId,
        runId,
        nodeId: rootNodeId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: rootNode,
      });
      if (checkpointScope !== null) {
        yield* emitEvent({
          type: "checkpoint-scope.created",
          threadId: command.threadId,
          runId,
          nodeId: rootNodeId,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: now,
          payload: checkpointScope,
        });
      }
      yield* emitEvent({
        type: "message.updated",
        threadId: command.threadId,
        runId,
        nodeId: rootNodeId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: message,
      });
      yield* emitEvent({
        type: "turn-item.updated",
        threadId: command.threadId,
        runId,
        nodeId: rootNodeId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: notificationTurnItem(
          turnItem,
          message,
          yield* notificationTasks(command.threadId, message, projection.subagents),
        ),
      });
      if (preparationTurnItem !== null) {
        yield* emitEvent({
          type: "turn-item.updated",
          threadId: command.threadId,
          runId,
          nodeId: rootNodeId,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: now,
          payload: preparationTurnItem,
        });
      }
      for (const session of sessionsToDetach) {
        if (session.id === providerSessionId) continue;
        yield* emitEvent({
          type: "provider-session.detached",
          threadId: command.threadId,
          driver: session.driver,
          providerInstanceId: session.providerInstanceId,
          occurredAt: now,
          payload: {
            providerSessionId: session.id,
            detachedAt: now,
            reason: FRESH_CONTEXT_DETACH_REASON,
          },
        });
        yield* Ref.update(effects, (existing) => [
          ...existing,
          {
            id: `effect:${command.commandId}:provider-session.detach:${session.id}`,
            commandId: command.commandId,
            threadId: command.threadId,
            request: {
              type: "provider-session.detach",
              providerSessionId: session.id,
              detail: FRESH_CONTEXT_DETACH_REASON,
            },
          } satisfies PendingOrchestrationEffectV2,
        ]);
      }
      if (run.status === "starting" && run.memoryAdmission === undefined) {
        yield* addRunStartEffect(command, run, effects);
      }
      return;
    }
    const sourceProjection =
      pendingForkTransfer === undefined
        ? null
        : yield* projectionStore
            .getThreadRecords(pendingForkTransfer.sourceThreadId, [
              "runs",
              "attempts",
              "providerThreads",
              "providerTurns",
            ])
            .pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestratorProjectionError({
                    threadId: pendingForkTransfer.sourceThreadId,
                    cause,
                  }),
              ),
            );
    const sourceRun =
      pendingForkTransfer?.sourcePoint.runId === undefined || sourceProjection === null
        ? null
        : (sourceProjection.runs.find(
            (candidate) => candidate.id === pendingForkTransfer.sourcePoint.runId,
          ) ?? null);
    const sourceProviderThread =
      sourceProjection === null || sourceRun === null
        ? undefined
        : providerThreadForRun(sourceProjection, sourceRun);
    const sourceProviderTurnId =
      sourceProjection === null || sourceRun === null || sourceRun.activeAttemptId === null
        ? undefined
        : (latestProviderTurnForAttempt(sourceProjection.providerTurns, sourceRun.activeAttemptId)
            ?.id ??
          sourceProjection.attempts.find((candidate) => candidate.id === sourceRun.activeAttemptId)
            ?.providerTurnId ??
          undefined);
    const sideChatFork =
      pendingForkTransfer !== undefined && projection.thread.lineage.sideChat === true;
    // Opened during the parent's first turn: the digest is the whole context.
    const sideChatWithoutSource =
      sideChatFork && pendingForkTransfer.sourcePoint.runId === undefined;
    if (pendingForkTransfer !== undefined) {
      if (!sideChatWithoutSource && (sourceRun === null || sourceProviderThread === undefined)) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Pending fork transfer ${pendingForkTransfer.id} has no resolvable source provider thread.`,
        });
      }
      if (pendingForkTransfer.sourceProviderInstanceId === null) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Pending fork transfer ${pendingForkTransfer.id} has no source provider.`,
        });
      }
    }

    const adapter = yield* providerAdapters.get(modelSelection.instanceId).pipe(
      Effect.mapError(
        (cause) =>
          new OrchestratorProviderAdapterError({
            commandId: command.commandId,
            providerInstanceId: modelSelection.instanceId,
            cause,
          }),
      ),
    );
    const isRecoveryCrossProviderSwitch =
      recoveryOrigin !== null &&
      isProviderSwitch &&
      !canResumeAcrossInstances &&
      (activeProviderThread.driver !== adapter.driver ||
        projection.runs.some((run) => {
          if (
            !isHandoffSourceRun(run) ||
            run.ordinal < contextBoundary ||
            (latestHandoffRun !== undefined && run.ordinal > latestHandoffRun.ordinal)
          )
            return false;
          const driver = providerThreadForRun(projection, run)?.driver;
          return driver !== undefined && driver !== adapter.driver;
        }));
    const targetProviderThread = isRecoveryCrossProviderSwitch
      ? undefined
      : isProviderSwitch && !canResumeAcrossInstances
        ? rootProviderThreadsForProvider(projection, modelSelection.instanceId)[0]
        : activeProviderThread;
    const providerSessionId =
      (canResumeAcrossInstances ? undefined : targetProviderThread?.providerSessionId) ??
      (yield* mapDispatchError(command)(
        providerSessionIdFor({
          adapter,
          providerInstanceId: modelSelection.instanceId,
          threadId: command.threadId,
          thread: projection.thread,
        }),
      ));
    const existingProviderSession = projection.providerSessions.find(
      (candidate) => candidate.id === providerSessionId,
    );
    const resolvedRuntimePolicy = yield* runtimePolicy
      .resolve({ thread: projection.thread, modelSelection })
      .pipe(
        Effect.mapError(
          (cause) =>
            new OrchestratorDispatchError({
              commandId: command.commandId,
              commandType: command.type,
              cause,
            }),
        ),
      );

    const capabilities = yield* adapter.getCapabilities().pipe(
      Effect.mapError(
        (cause) =>
          new OrchestratorProviderAdapterError({
            commandId: command.commandId,
            providerInstanceId: modelSelection.instanceId,
            cause,
          }),
      ),
    );
    const sourceRunsAfterFork =
      sourceProjection === null
        ? []
        : sourceProjection.runs.filter(
            (candidate) => sourceRun === null || candidate.ordinal > sourceRun.ordinal,
          );
    const forkExecution =
      pendingForkTransfer === undefined || sourceRun === null
        ? null
        : yield* mapDispatchError(command)(
            commandPolicy.decideForkExecution({
              commandId: command.commandId,
              threadId: command.threadId,
              providerInstanceId: modelSelection.instanceId,
              capabilities,
              sameProvider:
                pendingForkTransfer.sourceProviderInstanceId === modelSelection.instanceId,
              hasStrongNativeSource: sourceProviderThread?.nativeThreadRef?.strength === "strong",
              hasNativeTurnBoundary:
                sourceProjection?.providerTurns.find((turn) => turn.id === sourceProviderTurnId)
                  ?.nativeTurnRef != null,
              sourceRunStatus: sourceRun.status,
              fromSpecificTurn: sourceRun !== null,
              sourceBusy: sourceRunsAfterFork.some(isActiveRun),
            }),
          );
    const canResolveForkNatively = forkExecution === "native_fork";
    const requiresPortableFork = forkExecution === "portable_context";

    if (canResolveForkNatively) {
      yield* mapDispatchError(command)(
        commandPolicy.ensureNativeFork({
          commandId: command.commandId,
          threadId: command.threadId,
          providerInstanceId: modelSelection.instanceId,
          capabilities,
          fromSpecificTurn: sourceRun !== null,
        }),
      );
    }

    const ensuredProviderThread: OrchestrationV2ProviderThread =
      targetProviderThread === undefined
        ? {
            id: idAllocator.derive.providerThread({
              driver: adapter.driver,
              nativeThreadId: `pending:${runId}`,
            }),
            driver: adapter.driver,
            providerInstanceId: modelSelection.instanceId,
            providerSessionId,
            appThreadId: command.threadId,
            ownerNodeId: null,
            nativeThreadRef: null,
            nativeConversationHeadRef: null,
            status: "not_loaded",
            firstRunOrdinal: ordinal,
            lastRunOrdinal: ordinal,
            handoffIds: [],
            forkedFrom:
              canResolveForkNatively && sourceProviderThread !== undefined
                ? {
                    providerThreadId: sourceProviderThread.id,
                    ...(sourceProviderTurnId === undefined
                      ? {}
                      : { providerTurnId: sourceProviderTurnId }),
                  }
                : null,
            createdAt: now,
            updatedAt: now,
          }
        : {
            ...targetProviderThread,
            providerInstanceId: modelSelection.instanceId,
            providerSessionId,
            updatedAt: now,
          };
    const portableForkItems =
      !requiresPortableFork || sourceProjection === null || sourceRun === null
        ? []
        : yield* readForkHistoryItems(
            projectionStore,
            sourceProjection,
            sourceRun,
            projection.thread,
          ).pipe(
            Effect.mapError(
              (cause) =>
                new OrchestratorProjectionError({ threadId: sourceProjection.thread.id, cause }),
            ),
          );
    const portableForkHandoff =
      !requiresPortableFork ||
      pendingForkTransfer === undefined ||
      sourceProjection === null ||
      sourceRun === null
        ? null
        : yield* contextHandoffService
            .prepareProviderHandoff({
              threadId: command.threadId,
              sourceThreadId: sourceProjection.thread.id,
              targetRunId: runId,
              transferId: pendingForkTransfer.id,
              fromProviderThreadIds:
                sourceProviderThread === undefined ? [] : [sourceProviderThread.id],
              toProviderThreadId: ensuredProviderThread.id,
              fromProviderInstanceId: sourceRun.providerInstanceId,
              toProviderInstanceId: modelSelection.instanceId,
              coveredRunOrdinals: visibleDeltaRunOrdinals(sourceProjection, portableForkItems),
              strategy: "full_thread_summary",
              items: portableForkItems,
              runs: sourceProjection.runs,
              createdAt: now,
            })
            .pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestratorDispatchError({
                    commandId: command.commandId,
                    commandType: command.type,
                    cause,
                  }),
              ),
            );
    // Without a source run the digest covers the parent's whole history: inherited fork rows
    // first, so the cap truncates them first, then imported and run items.
    const sideChatParentRunIds = [
      // Queued messages have not reached the main thread yet.
      ...sourceRunsAfterFork.filter((run) => run.status !== "queued").map((run) => run.id),
      ...(sourceRun === null && sourceProjection?.thread.historyOrigin === "v1_import"
        ? [null]
        : []),
    ];
    const sideChatParentItems =
      !sideChatFork || sourceProjection === null
        ? []
        : [
            ...(sideChatWithoutSource ? yield* readInheritedItems(sourceProjection.thread) : []),
            ...(sideChatParentRunIds.length === 0
              ? []
              : visibleConversationItems(
                  sourceProjection,
                  yield* readHandoffItems(sourceProjection.thread.id, sideChatParentRunIds),
                )),
          ];
    // The framing note goes in even when the parent has no activity after the fork point.
    const sideChatContextHandoff =
      !sideChatFork || pendingForkTransfer === undefined || sourceProjection === null
        ? null
        : yield* contextHandoffService
            .prepareSideChatContext({
              threadId: command.threadId,
              parentThreadId: sourceProjection.thread.id,
              targetRunId: runId,
              transferId: pendingForkTransfer.id,
              toProviderThreadId: ensuredProviderThread.id,
              fromProviderInstanceId:
                pendingForkTransfer.sourceProviderInstanceId ?? modelSelection.instanceId,
              toProviderInstanceId: modelSelection.instanceId,
              coveredRunOrdinals: visibleDeltaRunOrdinals(sourceProjection, sideChatParentItems),
              parentItems: sideChatParentItems,
              createdAt: now,
            })
            .pipe(mapDispatchError(command));
    const requiresFullProviderSwitchContext =
      isProviderSwitch && (pendingMergeBackTransfer !== undefined || isRecoveryCrossProviderSwitch);
    const targetLastCompletedRun =
      targetProviderThread === undefined
        ? undefined
        : lastDeliveredRunForProviderThread(projection, targetProviderThread.id);
    const providerSwitchCoveredRuns =
      !isProviderSwitch || canResumeAcrossInstances || latestHandoffRun === undefined
        ? []
        : projection.runs.filter(
            (run) =>
              isHandoffSourceRun(run) &&
              run.ordinal >= contextBoundary &&
              run.ordinal >
                (requiresFullProviderSwitchContext ? 0 : (targetLastCompletedRun?.ordinal ?? 0)) &&
              run.ordinal <= latestHandoffRun.ordinal,
          );
    const providerSwitchNeedsFullContext =
      targetProviderThread === undefined ||
      targetProviderThread.nativeThreadRef === null ||
      requiresFullProviderSwitchContext;
    const providerSwitchItems =
      providerSwitchCoveredRuns.length === 0
        ? []
        : [
            ...(providerSwitchNeedsFullContext && contextBoundary === 0
              ? yield* readInheritedItems(projection.thread)
              : []),
            ...(latestCompletedRun !== undefined && providerSwitchNeedsFullContext
              ? legacyImportItems
              : []),
            ...(yield* readHandoffItems(
              command.threadId,
              providerSwitchCoveredRuns.map((run) => run.id),
            )),
          ];
    const providerSwitchTransferId =
      providerSwitchCoveredRuns.length === 0 || latestHandoffRun === undefined
        ? null
        : yield* mapDispatchError(command)(
            idAllocator.allocate.contextTransfer({
              sourceThreadId: command.threadId,
              targetThreadId: command.threadId,
              type: "provider_handoff",
            }),
          );
    if (providerSwitchTransferId !== null) {
      yield* mapDispatchError(command)(
        commandPolicy.ensureContextHandoff({
          commandId: command.commandId,
          threadId: command.threadId,
          providerInstanceId: modelSelection.instanceId,
          capabilities,
          strategy: providerSwitchNeedsFullContext ? "full_thread_summary" : "delta_context",
        }),
      );
    }
    const providerSwitchHandoff =
      providerSwitchTransferId === null || latestHandoffRun === undefined
        ? null
        : yield* (
            isRecoveryCrossProviderSwitch
              ? contextHandoffService
                  .prepareCompactRecoverySummary({
                    threadId: command.threadId,
                    targetRunId: runId,
                    transferId: providerSwitchTransferId,
                    fromProviderThreadIds: Array.from(
                      new Set(
                        providerSwitchCoveredRuns.flatMap((run) =>
                          run.providerThreadId === null ? [] : [run.providerThreadId],
                        ),
                      ),
                    ),
                    toProviderThreadId: ensuredProviderThread.id,
                    fromProviderInstanceId: latestHandoffRun.providerInstanceId,
                    toProviderInstanceId: modelSelection.instanceId,
                    coveredRunOrdinals: {
                      from: providerSwitchCoveredRuns[0]!.ordinal,
                      to: providerSwitchCoveredRuns.at(-1)!.ordinal,
                    },
                    items: providerSwitchItems,
                    createdAt: now,
                  })
                  .pipe(
                    Effect.tap(() =>
                      recordRecoveryDecision({
                        threadId: command.threadId,
                        runId,
                        demandId,
                        detail: {
                          action: "compact_handoff",
                          origin: recoveryOrigin.kind,
                          fromInstanceId: latestHandoffRun.providerInstanceId,
                          toInstanceId: modelSelection.instanceId,
                          fromDriver: activeProviderThread.driver,
                          toDriver: adapter.driver,
                        },
                      }),
                    ),
                  )
              : contextHandoffService.prepareProviderHandoff({
                  threadId: command.threadId,
                  targetRunId: runId,
                  transferId: providerSwitchTransferId,
                  fromProviderThreadIds: Array.from(
                    new Set(
                      providerSwitchCoveredRuns.flatMap((run) =>
                        run.providerThreadId === null ? [] : [run.providerThreadId],
                      ),
                    ),
                  ),
                  toProviderThreadId: ensuredProviderThread.id,
                  fromProviderInstanceId: latestHandoffRun.providerInstanceId,
                  toProviderInstanceId: modelSelection.instanceId,
                  coveredRunOrdinals: {
                    from: providerSwitchCoveredRuns[0]!.ordinal,
                    to: providerSwitchCoveredRuns.at(-1)!.ordinal,
                  },
                  strategy: providerSwitchNeedsFullContext
                    ? "full_thread_summary"
                    : "delta_since_target_last_seen",
                  items: providerSwitchItems,
                  runs: projection.runs,
                  createdAt: now,
                })
          ).pipe(
            Effect.mapError(
              (cause) =>
                new OrchestratorDispatchError({
                  commandId: command.commandId,
                  commandType: command.type,
                  cause,
                }),
            ),
          );
    const legacyImportRecoveryHandoff =
      !isRecoveryCrossProviderSwitch &&
      isProviderSwitch &&
      !canResumeAcrossInstances &&
      ensuredProviderThread.nativeThreadRef === null &&
      latestCompletedRun === undefined &&
      legacyImportItems.length > 0
        ? yield* contextHandoffService
            .prepareLegacyImport({
              threadId: command.threadId,
              targetRunId: runId,
              toProviderThreadId: ensuredProviderThread.id,
              toProviderInstanceId: modelSelection.instanceId,
              items: legacyImportItems,
              createdAt: now,
            })
            .pipe(mapDispatchError(command))
        : null;
    const providerThread: OrchestrationV2ProviderThread = {
      ...ensuredProviderThread,
      status: ensuredProviderThread.status === "error" ? "error" : "active",
      firstRunOrdinal: ensuredProviderThread.firstRunOrdinal ?? ordinal,
      lastRunOrdinal: ordinal,
      handoffIds: [
        ...ensuredProviderThread.handoffIds,
        ...[
          portableForkHandoff,
          sideChatContextHandoff,
          providerSwitchHandoff,
          legacyImportRecoveryHandoff,
        ].flatMap((handoff) => (handoff === null ? [] : [handoff.id])),
      ],
      updatedAt: now,
    };

    const attemptId = idAllocator.derive.runAttempt({ runId, attemptOrdinal: 1 });
    const rootNodeId = idAllocator.derive.rootNode({ runId });
    const emitEvent = emit(events, command);
    const mergeBackSourceProjection =
      pendingMergeBackTransfer === undefined
        ? null
        : yield* projectionStore
            .getThreadRecords(pendingMergeBackTransfer.sourceThreadId, [
              "runs",
              "attempts",
              "providerThreads",
              "providerTurns",
            ])
            .pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestratorProjectionError({
                    threadId: pendingMergeBackTransfer.sourceThreadId,
                    cause,
                  }),
              ),
            );
    const mergeBackSourceRun =
      pendingMergeBackTransfer?.sourcePoint.runId === undefined ||
      mergeBackSourceProjection === null
        ? null
        : (mergeBackSourceProjection.runs.find(
            (candidate) => candidate.id === pendingMergeBackTransfer.sourcePoint.runId,
          ) ?? null);
    if (pendingMergeBackTransfer !== undefined && mergeBackSourceRun === null) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Pending merge-back transfer ${pendingMergeBackTransfer.id} has no resolvable source run.`,
      });
    }
    const mergeBackSourceProviderThread =
      mergeBackSourceProjection === null || mergeBackSourceRun === null
        ? undefined
        : providerThreadForRun(mergeBackSourceProjection, mergeBackSourceRun);
    if (pendingMergeBackTransfer !== undefined && mergeBackSourceProviderThread === undefined) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Pending merge-back transfer ${pendingMergeBackTransfer.id} has no resolvable source provider thread.`,
      });
    }
    if (pendingMergeBackTransfer !== undefined) {
      yield* mapDispatchError(command)(
        commandPolicy.ensureContextHandoff({
          commandId: command.commandId,
          threadId: command.threadId,
          providerInstanceId: modelSelection.instanceId,
          capabilities,
          strategy: "fork_delta_context",
        }),
      );
    }
    const mergeBackDeltaItems =
      mergeBackSourceProjection === null || mergeBackSourceRun === null
        ? []
        : yield* Effect.gen(function* () {
            const sourceRuns = mergeBackSourceProjection.runs.filter(
              (run) => run.ordinal <= mergeBackSourceRun.ordinal,
            );
            const rawItems = yield* readHandoffItems(
              mergeBackSourceProjection.thread.id,
              sourceRuns.map((run) => run.id),
            );
            const { turnItems } = turnItemsSinceContextBoundary({
              runs: sourceRuns,
              turnItems: rawItems,
            });
            return visibleConversationItems(mergeBackSourceProjection, turnItems);
          });
    const mergeBackHandoff =
      pendingMergeBackTransfer === undefined ||
      mergeBackSourceProjection === null ||
      mergeBackSourceRun === null ||
      mergeBackSourceProviderThread === undefined
        ? null
        : yield* contextHandoffService
            .prepareForkDelta({
              sourceThreadId: pendingMergeBackTransfer.sourceThreadId,
              targetThreadId: command.threadId,
              targetRunId: runId,
              transferId: pendingMergeBackTransfer.id,
              fromProviderThreadIds: [mergeBackSourceProviderThread.id],
              toProviderThreadId: providerThread.id,
              fromProviderInstanceId: mergeBackSourceRun.providerInstanceId,
              toProviderInstanceId: modelSelection.instanceId,
              coveredRunOrdinals: visibleDeltaRunOrdinals(
                mergeBackSourceProjection,
                mergeBackDeltaItems,
              ),
              deltaItems: mergeBackDeltaItems,
              createdAt: now,
            })
            .pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestratorDispatchError({
                    commandId: command.commandId,
                    commandType: command.type,
                    cause,
                  }),
              ),
            );
    const checkpointScope = yield* checkpointService
      .prepareRootRunScope({
        threadId: command.threadId,
        runId,
        rootNodeId,
        providerThreadId: providerThread.id,
        cwd:
          resolvedRuntimePolicy.cwd ??
          existingProviderSession?.cwd ??
          projection.thread.worktreePath ??
          process.cwd(),
        createdAt: now,
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new OrchestratorDispatchError({
              commandId: command.commandId,
              commandType: command.type,
              cause,
            }),
        ),
      );
    const run: OrchestrationV2Run = {
      id: runId,
      threadId: command.threadId,
      ordinal,
      providerInstanceId: modelSelection.instanceId,
      modelSelection,
      ...(crossProviderFailoverFrom === undefined ? {} : { crossProviderFailoverFrom }),
      ...(autoRoute === undefined ? {} : { autoRoute }),
      providerThreadId: providerThread.id,
      userMessageId: command.messageId,
      demandId,
      rootNodeId,
      activeAttemptId: attemptId,
      status: "starting",
      queuePosition: null,
      requestedAt: now,
      startedAt: null,
      completedAt: null,
      checkpointId: null,
      contextHandoffId:
        portableForkHandoff?.id ??
        providerSwitchHandoff?.id ??
        mergeBackHandoff?.id ??
        legacyImportRecoveryHandoff?.id ??
        null,
      ...(command.sourcePlanRef === undefined ? {} : { sourcePlanRef: command.sourcePlanRef }),
      ...(automaticSourceRunId === undefined
        ? {}
        : { automaticContinuationOfRunId: automaticSourceRunId }),
      ...(command.restartContinuationOfRunId === undefined
        ? {}
        : { restartContinuationOfRunId: command.restartContinuationOfRunId }),
      ...(command.manualContinuationOfRunId === undefined
        ? {}
        : { manualContinuationOfRunId: command.manualContinuationOfRunId }),
      ...(command.usageLimitContinuationOfRunId === undefined
        ? {}
        : { usageLimitContinuationOfRunId: command.usageLimitContinuationOfRunId }),
      ...(recoveryOrigin === null ? {} : { recoveryOrigin: true as const }),
      ...(continuedTaskId === undefined ? {} : { delegatedTaskId: continuedTaskId }),
      ...readOnlyGuestRun,
      ...wakeWorkStartedAt(projection, command),
      ...(options?.waitsForMemory === true
        ? waitingForMemorySince(now)
        : memoryAdmissionAfter(projection.runs, automaticSourceRunId, now)),
      ...output,
    };
    const attempt: OrchestrationV2RunAttempt = {
      id: attemptId,
      runId,
      attemptOrdinal: 1,
      rootNodeId,
      providerInstanceId: modelSelection.instanceId,
      providerThreadId: providerThread.id,
      providerTurnId: null,
      reason: "initial",
      status: "pending",
      startedAt: null,
      completedAt: null,
    };
    const rootNode: OrchestrationV2ExecutionNode = {
      id: rootNodeId,
      threadId: command.threadId,
      runId,
      parentNodeId: null,
      rootNodeId,
      kind: "root_turn",
      status: "pending",
      countsForRun: true,
      providerThreadId: providerThread.id,
      providerTurnId: null,
      nativeItemRef: null,
      runtimeRequestId: null,
      checkpointScopeId: checkpointScope.id,
      startedAt: null,
      completedAt: null,
    };
    const message: OrchestrationV2ConversationMessage = {
      createdBy: command.createdBy,
      creationSource: command.creationSource,
      ...(command.scheduledTaskId === undefined
        ? {}
        : { scheduledTaskId: command.scheduledTaskId }),
      ...(command.senderThreadId === undefined ? {} : { senderThreadId: command.senderThreadId }),
      ...(command.linkedSender === undefined ? {} : { linkedSender: command.linkedSender }),
      ...(command.idleCompaction === undefined ? {} : { idleCompaction: command.idleCompaction }),
      id: command.messageId,
      threadId: command.threadId,
      runId,
      nodeId: rootNodeId,
      role: "user",
      text: dispatchText,
      ...(command.context ? { context: command.context } : {}),
      attachments: command.attachments,
      streaming: false,
      createdAt: now,
      updatedAt: now,
      ...(delegatedCompletion === undefined ? {} : { delegatedCompletion }),
      ...(notification === undefined ? {} : { notification }),
    };
    const turnItem: OrchestrationV2TurnItem = {
      createdBy: command.createdBy,
      creationSource: command.creationSource,
      ...(command.scheduledTaskId === undefined
        ? {}
        : { scheduledTaskId: command.scheduledTaskId }),
      ...(command.senderThreadId === undefined ? {} : { senderThreadId: command.senderThreadId }),
      ...(command.linkedSender === undefined ? {} : { linkedSender: command.linkedSender }),
      ...(command.idleCompaction === undefined ? {} : { idleCompaction: command.idleCompaction }),
      id: idAllocator.derive.userTurnItem({ messageId: command.messageId }),
      threadId: command.threadId,
      runId,
      nodeId: rootNodeId,
      providerThreadId: providerThread.id,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: ordinal * 100,
      status: "completed",
      title: null,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
      type: "user_message",
      messageId: command.messageId,
      inputIntent: "turn_start",
      text: dispatchText,
      ...(command.context ? { context: command.context } : {}),
      attachments: command.attachments,
      ...(run.contextHandoffId === null
        ? modelSwitchSince(
            projection,
            modelSelection,
            // Side chats do not show the parent's runs.
            sideChatFork ? undefined : sourceRun?.modelSelection,
          )
        : {}),
    };
    // A side chat's "Context from" divider already marks its copied context.
    const activeHandoff =
      (sideChatFork ? null : portableForkHandoff) ?? mergeBackHandoff ?? providerSwitchHandoff;
    const handoffSourceRuns =
      portableForkHandoff !== null
        ? sourceRun === null
          ? []
          : [sourceRun]
        : providerSwitchHandoff === null
          ? mergeBackSourceRun === null
            ? []
            : [mergeBackSourceRun]
          : providerSwitchCoveredRuns;
    const handoffFromModelSelections = Array.from(
      new Map(
        handoffSourceRuns.map((run) => [
          `${run.modelSelection.instanceId}\0${run.modelSelection.model}`,
          run.modelSelection,
        ]),
      ).values(),
    );
    const handoffTurnItem: OrchestrationV2TurnItem | null =
      activeHandoff === null
        ? null
        : {
            id: idAllocator.derive.runSignalTurnItem({
              runId,
              signal: `context-handoff:${activeHandoff.id}`,
            }),
            threadId: command.threadId,
            runId,
            nodeId: rootNodeId,
            providerThreadId: providerThread.id,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: ordinal * 100 - 1,
            status: "completed",
            title:
              portableForkHandoff !== null
                ? "Fork context"
                : providerSwitchHandoff !== null
                  ? "Provider handoff"
                  : "Merge-back context",
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "handoff",
            contextHandoffId: activeHandoff.id,
            fromProviderThreadIds: activeHandoff.fromProviderThreadIds,
            toProviderThreadId: activeHandoff.toProviderThreadId,
            fromProviderInstanceIds: Array.from(
              new Set(handoffSourceRuns.map((run) => run.providerInstanceId)),
            ),
            toProviderInstanceId: modelSelection.instanceId,
            fromModelSelections: handoffFromModelSelections,
            toModel: modelSelection.model,
            strategy: activeHandoff.strategy,
            summary: activeHandoff.summaryText,
          };
    const nativeForkResolution: OrchestrationV2ContextTransferResolution | null =
      !canResolveForkNatively || providerThread.nativeThreadRef === null
        ? null
        : {
            strategy: "native_fork",
            providerThreadRef: providerThread.nativeThreadRef,
          };
    const portableForkContext =
      portableForkHandoff ?? (sideChatWithoutSource ? sideChatContextHandoff : null);
    const portableForkResolution: OrchestrationV2ContextTransferResolution | null =
      pendingForkTransfer === undefined || portableForkContext === null
        ? null
        : {
            strategy: "portable_context",
            contextHandoffId: portableForkContext.id,
          };
    const mergeBackResolution: OrchestrationV2ContextTransferResolution | null =
      pendingMergeBackTransfer === undefined || mergeBackHandoff === null
        ? null
        : {
            strategy: "fork_delta_context",
            contextHandoffId: mergeBackHandoff.id,
          };

    if (pendingForkTransfer !== undefined && canResolveForkNatively) {
      yield* emitEvent({
        type: "context-transfer.updated",
        threadId: command.threadId,
        runId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: {
          ...pendingForkTransfer,
          targetProviderInstanceId: modelSelection.instanceId,
          targetRunId: runId,
          status: "pending",
          resolution: null,
          error: null,
          updatedAt: now,
        },
      });
    }
    if (pendingForkTransfer !== undefined && portableForkResolution !== null) {
      yield* emitEvent({
        type: "context-transfer.updated",
        threadId: command.threadId,
        runId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: {
          ...pendingForkTransfer,
          targetProviderInstanceId: modelSelection.instanceId,
          targetRunId: runId,
          status: "resolved_portable",
          resolution: portableForkResolution,
          error: null,
          updatedAt: now,
        },
      });
    }
    yield* emitEvent({
      type: "provider-thread.updated",
      threadId: command.threadId,
      providerInstanceId: modelSelection.instanceId,
      occurredAt: now,
      payload: providerThread,
    });
    if (portableForkHandoff !== null) {
      yield* emitEvent({
        type: "context-handoff.updated",
        threadId: command.threadId,
        runId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: portableForkHandoff,
      });
    }
    if (sideChatContextHandoff !== null) {
      yield* emitEvent({
        type: "context-handoff.updated",
        threadId: command.threadId,
        runId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: sideChatContextHandoff,
      });
    }
    if (legacyImportRecoveryHandoff !== null) {
      yield* emitEvent({
        type: "context-handoff.updated",
        threadId: command.threadId,
        runId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: legacyImportRecoveryHandoff,
      });
    }
    if (
      providerSwitchTransferId !== null &&
      providerSwitchHandoff !== null &&
      latestHandoffRun !== undefined
    ) {
      const transfer: OrchestrationV2ContextTransfer = {
        id: providerSwitchTransferId,
        type: "provider_handoff",
        sourceThreadId: command.threadId,
        targetThreadId: command.threadId,
        sourcePoint: contextSourcePointForRun(projection, latestHandoffRun),
        basePoint:
          requiresFullProviderSwitchContext || targetLastCompletedRun === undefined
            ? null
            : contextSourcePointForRun(projection, targetLastCompletedRun),
        sourceProviderInstanceId: latestHandoffRun.providerInstanceId,
        targetProviderInstanceId: modelSelection.instanceId,
        targetRunId: runId,
        status: "consumed",
        resolution: {
          strategy:
            providerSwitchHandoff.strategy === "full_thread_summary" ||
            providerSwitchHandoff.strategy === "checkpoint_summary"
              ? "portable_context"
              : "delta_context",
          contextHandoffId: providerSwitchHandoff.id,
        },
        createdBy: command.createdBy,
        error: null,
        createdAt: now,
        updatedAt: now,
        consumedAt: now,
      };
      yield* emitEvent({
        type: "context-transfer.created",
        threadId: command.threadId,
        runId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: transfer,
      });
      yield* emitEvent({
        type: "context-handoff.updated",
        threadId: command.threadId,
        runId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: providerSwitchHandoff,
      });
    }
    if (mergeBackHandoff !== null) {
      yield* emitEvent({
        type: "context-handoff.updated",
        threadId: command.threadId,
        runId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: mergeBackHandoff,
      });
    }
    for (const supersededTransfer of supersededMergeBackTransfers) {
      yield* emitEvent({
        type: "context-transfer.updated",
        threadId: command.threadId,
        runId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: {
          ...supersededTransfer,
          status: "superseded",
          error:
            pendingMergeBackTransfer === undefined
              ? "Superseded while consuming merge-back transfer."
              : `Superseded by merge-back transfer ${pendingMergeBackTransfer.id}.`,
          updatedAt: now,
        },
      });
    }
    if (pendingMergeBackTransfer !== undefined && mergeBackResolution !== null) {
      yield* emitEvent({
        type: "context-transfer.updated",
        threadId: command.threadId,
        runId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: {
          ...pendingMergeBackTransfer,
          targetProviderInstanceId: modelSelection.instanceId,
          targetRunId: runId,
          status: "consumed",
          resolution: mergeBackResolution,
          error: null,
          updatedAt: now,
          consumedAt: now,
        },
      });
    }
    yield* emitEvent({
      type: "run.created",
      threadId: command.threadId,
      runId,
      nodeId: rootNodeId,
      providerInstanceId: modelSelection.instanceId,
      occurredAt: now,
      payload: run,
    });
    yield* completeSourcePlan(now);
    yield* emitEvent({
      type: "run-attempt.created",
      threadId: command.threadId,
      runId,
      nodeId: rootNodeId,
      providerInstanceId: modelSelection.instanceId,
      occurredAt: now,
      payload: attempt,
    });
    yield* emitEvent({
      type: "node.updated",
      threadId: command.threadId,
      runId,
      nodeId: rootNodeId,
      providerInstanceId: modelSelection.instanceId,
      occurredAt: now,
      payload: rootNode,
    });
    yield* emitEvent({
      type: "checkpoint-scope.created",
      threadId: command.threadId,
      runId,
      nodeId: rootNodeId,
      providerInstanceId: modelSelection.instanceId,
      occurredAt: now,
      payload: checkpointScope,
    });
    if (handoffTurnItem !== null) {
      yield* emitEvent({
        type: "turn-item.updated",
        threadId: command.threadId,
        runId,
        nodeId: rootNodeId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: handoffTurnItem,
      });
    }
    yield* emitEvent({
      type: "message.updated",
      threadId: command.threadId,
      runId,
      nodeId: rootNodeId,
      providerInstanceId: modelSelection.instanceId,
      occurredAt: now,
      payload: message,
    });
    yield* emitEvent({
      type: "turn-item.updated",
      threadId: command.threadId,
      runId,
      nodeId: rootNodeId,
      providerInstanceId: modelSelection.instanceId,
      occurredAt: now,
      payload: notificationTurnItem(
        turnItem,
        message,
        yield* notificationTasks(command.threadId, message, projection.subagents),
      ),
    });
    const forkResolution = nativeForkResolution ?? portableForkResolution;
    if (pendingForkTransfer !== undefined && forkResolution !== null) {
      yield* emitEvent({
        type: "context-transfer.updated",
        threadId: command.threadId,
        runId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: {
          ...pendingForkTransfer,
          targetProviderInstanceId: modelSelection.instanceId,
          targetRunId: runId,
          status: "consumed",
          resolution: forkResolution,
          error: null,
          updatedAt: now,
          consumedAt: now,
        },
      });
    }

    const detachDetail = canResumeAcrossInstances
      ? "Provider account changed; continuing the native thread."
      : "Provider or model selection changed.";
    for (const session of sessionsToDetach) {
      yield* emitEvent({
        type: "provider-session.detached",
        threadId: command.threadId,
        driver: session.driver,
        providerInstanceId: session.providerInstanceId,
        occurredAt: now,
        payload: {
          providerSessionId: session.id,
          detachedAt: now,
          reason: detachDetail,
        },
      });
      yield* Ref.update(effects, (existing) => [
        ...existing,
        {
          id: `effect:${command.commandId}:provider-session.detach:${session.id}`,
          commandId: command.commandId,
          threadId: command.threadId,
          request: {
            type: "provider-session.detach",
            providerSessionId: session.id,
            detail: detachDetail,
          },
        } satisfies PendingOrchestrationEffectV2,
      ]);
    }
    if (run.memoryAdmission === undefined) {
      yield* addRunStartEffect(command, run, effects);
    }
  });

  const dispatchMessage = Effect.fn("Orchestrator.dispatchMessage")(function* (
    command: Extract<OrchestrationV2ServerCommand, { readonly type: "message.dispatch" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
    options?: DispatchMessageOptions,
  ) {
    return yield* dispatchMessageRun(command, events, effects, options);
  });

  // A native background subagent keeps working, and delegating, after the latest run settles.
  const backgroundSubagentOutlivesRun = (run: OrchestrationV2Run) =>
    projectionStore.getThreadShell(run.threadId).pipe(
      Effect.map(
        (shell) =>
          shell !== null &&
          shell.archivedAt === null &&
          shell.activeRunId === null &&
          shell.latestRunId === run.id &&
          hasPendingBackgroundSubagent(shell.pendingBackgroundTasks, run.providerInstanceId),
      ),
      Effect.mapError(
        (cause) => new OrchestratorProjectionError({ threadId: run.threadId, cause }),
      ),
    );

  /**
   * Validates that no task is still active for `command.scopeKey` and returns the earlier stopped
   * tasks that the new task `taskId` will mark replaced after emitting the new task's own events.
   */
  const planScopeKeyReplacements = Effect.fnUntraced(function* (
    command: Extract<
      OrchestrationV2ServerCommand,
      { readonly type: "delegated_task.request" | "delegated_task.remote.request" }
    >,
    taskId: NodeId,
  ) {
    if (command.scopeKey === undefined) return [] as ReadonlyArray<OrchestrationV2Subagent>;
    const { subagents } = yield* projectionStore
      .getThreadRecords(command.parentThreadId, ["subagents"], {
        subagentScopeKey: command.scopeKey,
      })
      .pipe(
        Effect.mapError(
          (cause) => new OrchestratorProjectionError({ threadId: command.parentThreadId, cause }),
        ),
      );
    const running = runningTaskForScopeKey(subagents, command.scopeKey);
    if (running !== undefined && running.id !== taskId) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Task ${running.id} is still running for scopeKey "${command.scopeKey}".`,
      });
    }
    return tasksReplacedBy(subagents, command.scopeKey, taskId);
  });

  const emitReplacedScopeKeyTasks = Effect.fnUntraced(function* (
    command: Extract<
      OrchestrationV2ServerCommand,
      { readonly type: "delegated_task.request" | "delegated_task.remote.request" }
    >,
    replaced: ReadonlyArray<OrchestrationV2Subagent>,
    taskId: NodeId,
    now: DateTime.Utc,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    if (replaced.length === 0) return;
    const emitEvent = emit(events, command);
    for (const task of replaced) {
      yield* emitEvent({
        type: "subagent.updated",
        threadId: command.parentThreadId,
        ...(task.runId === null ? {} : { runId: task.runId }),
        nodeId: task.id,
        driver: task.driver,
        providerInstanceId: task.providerInstanceId,
        occurredAt: now,
        payload: { ...task, replacedByTaskId: taskId, updatedAt: now },
      });
    }
  });

  const dispatchDelegatedTaskRequest = Effect.fn("orchestrationV2.dispatch.delegatedTaskRequest")(
    function* (
      command: Extract<OrchestrationV2ServerCommand, { readonly type: "delegated_task.request" }>,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
      effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
    ) {
      const parentProjection = yield* projectionStore
        .getRunProviderRecords(command.parentThreadId, command.parentRunId, command.parentNodeId)
        .pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: command.parentThreadId, cause }),
          ),
        );
      const parentRun = parentProjection.runs.find(
        (candidate) => candidate.id === command.parentRunId,
      );
      if (
        parentRun === undefined ||
        !(isActiveRun(parentRun) || (yield* backgroundSubagentOutlivesRun(parentRun)))
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Parent run ${command.parentRunId} is not active.`,
        });
      }
      if (yield* stopReachedRun(command, command.parentThreadId, parentRun.id)) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Parent run ${command.parentRunId} is stopping.`,
        });
      }
      const parentNode = parentProjection.nodes.find(
        (candidate) => candidate.id === command.parentNodeId,
      );
      if (
        parentNode === undefined ||
        parentNode.runId !== parentRun.id ||
        parentRun.rootNodeId === null
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Parent node ${command.parentNodeId} is not part of active run ${parentRun.id}.`,
        });
      }
      const { review, verdictSchema } = withReviewEvidence(
        yield* reviewRound(command),
        command.reviewEvidence,
        command.task,
      );

      const targetAdapter = yield* providerAdapters.get(command.modelSelection.instanceId).pipe(
        Effect.mapError(
          (cause) =>
            new OrchestratorProviderAdapterError({
              commandId: command.commandId,
              providerInstanceId: command.modelSelection.instanceId,
              cause,
            }),
        ),
      );

      const now = command.createdAt ?? (yield* DateTime.now);
      const taskNodeId = idAllocator.derive.delegatedTaskNode({
        commandId: command.commandId,
      });
      const replacedScopeKeyTasks = yield* planScopeKeyReplacements(command, taskNodeId);
      const childThreadId = idAllocator.derive.delegatedTaskThread({
        commandId: command.commandId,
      });
      const childMessageId = idAllocator.derive.delegatedTaskMessage({
        commandId: command.commandId,
      });
      const taskTurnItemId = idAllocator.derive.delegatedTaskTurnItem({
        commandId: command.commandId,
      });
      const taskTitle = subagentThreadTitle({
        parentTitle: parentProjection.thread.title,
        prompt: command.task,
        ...(command.title === undefined ? {} : { title: command.title }),
        ordinal: (yield* subagentCount(command.parentThreadId)) + 1,
      });
      const baseChildThread = makeSubagentChildThread({
        parentThread: parentProjection.thread,
        childThreadId,
        parentNodeId: taskNodeId,
        activeProviderThreadId: null,
        providerInstanceId: command.modelSelection.instanceId,
        modelSelection: command.modelSelection,
        title: taskTitle,
        now,
        createdBy: command.createdBy,
        creationSource: command.creationSource,
      });
      // The child's intent and role are its own, never the parent's.
      const inheritedTags = baseChildThread.tags?.filter((tag) => !isNonImplementationTag(tag));
      const mergedTags =
        command.tags === undefined || command.tags.length === 0
          ? inheritedTags
          : [...new Set([...(inheritedTags ?? []), ...command.tags])];
      const childThread: OrchestrationV2AppThread = {
        ...baseChildThread,
        ...threadWork(command, parentProjection.thread),
        runtimeMode: command.runtimeMode,
        interactionMode: command.interactionMode,
        ...(mergedTags === undefined ? {} : { tags: mergedTags }),
        ...(command.projectId === undefined ? {} : { projectId: command.projectId }),
        ...(command.workspaceStrategy === undefined ? {} : { branch: null, worktreePath: null }),
        ...(command.reviewAssignment === undefined
          ? {}
          : { reviewAssignment: command.reviewAssignment }),
        ...(command.repoCapBypass === undefined ? {} : { repoCapBypass: command.repoCapBypass }),
      };
      // Matches latestActiveRun in withSenderDemand; the rare stale-credential case is accepted so multi-demand threads stay attributed.
      const childDemand = parentRun.demandId ?? null;
      const task: OrchestrationV2Subagent = {
        demandId: childDemand,
        workflowRole: command.role ?? "general",
        ...(command.workflowParticipation
          ? { workflowParticipation: command.workflowParticipation }
          : {}),
        id: taskNodeId,
        threadId: command.parentThreadId,
        runId: parentRun.id,
        parentNodeId: command.parentNodeId,
        origin: "app_owned",
        createdBy: command.createdBy,
        driver: targetAdapter.driver,
        providerInstanceId: command.modelSelection.instanceId,
        providerThreadId: null,
        childThreadId,
        nativeTaskRef: null,
        prompt: command.task,
        title: command.title ?? null,
        model: command.modelSelection.model,
        modelSelection: command.modelSelection,
        ...(command.degradedReason === undefined ? {} : { degradedReason: command.degradedReason }),
        ...(command.completionWake === undefined ? {} : { completionWake: command.completionWake }),
        ...(command.scopeKey === undefined ? {} : { scopeKey: command.scopeKey }),
        ...(command.worktreeTarget === undefined ? {} : { worktreeTarget: command.worktreeTarget }),
        ...(review === undefined ? {} : { review }),
        status: "running",
        result: null,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
      };
      const taskNode: OrchestrationV2ExecutionNode = {
        id: taskNodeId,
        threadId: command.parentThreadId,
        runId: parentRun.id,
        parentNodeId: command.parentNodeId,
        rootNodeId: parentRun.rootNodeId,
        kind: "subagent",
        status: "running",
        countsForRun: false,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt: now,
        completedAt: null,
      };
      const parentProviderTurn = providerTurnForRun(parentProjection, parentRun);
      const taskTurnItem: OrchestrationV2TurnItem = {
        id: taskTurnItemId,
        threadId: command.parentThreadId,
        runId: parentRun.id,
        nodeId: taskNodeId,
        providerThreadId: parentRun.providerThreadId,
        providerTurnId: parentProviderTurn?.id ?? null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: yield* nextTurnItemOrdinal(parentProjection),
        status: "running",
        title: command.title ?? taskTitle,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
        type: "subagent",
        subagentId: taskNodeId,
        origin: "app_owned",
        driver: targetAdapter.driver,
        providerInstanceId: command.modelSelection.instanceId,
        childThreadId,
        prompt: command.task,
        result: null,
      };
      const emitEvent = emit(events, command);

      yield* emitEvent({
        type: "thread.created",
        threadId: childThreadId,
        driver: targetAdapter.driver,
        providerInstanceId: command.modelSelection.instanceId,
        occurredAt: now,
        payload: childThread,
      });
      yield* emitEvent({
        type: "node.updated",
        threadId: command.parentThreadId,
        runId: parentRun.id,
        nodeId: taskNodeId,
        driver: targetAdapter.driver,
        providerInstanceId: command.modelSelection.instanceId,
        occurredAt: now,
        payload: taskNode,
      });
      yield* emitEvent({
        type: "subagent.updated",
        threadId: command.parentThreadId,
        runId: parentRun.id,
        nodeId: taskNodeId,
        driver: targetAdapter.driver,
        providerInstanceId: command.modelSelection.instanceId,
        occurredAt: now,
        payload: task,
      });
      yield* emitEvent({
        type: "turn-item.updated",
        threadId: command.parentThreadId,
        runId: parentRun.id,
        nodeId: taskNodeId,
        driver: targetAdapter.driver,
        providerInstanceId: command.modelSelection.instanceId,
        occurredAt: now,
        payload: taskTurnItem,
      });
      yield* emitReplacedScopeKeyTasks(command, replacedScopeKeyTasks, taskNodeId, now, events);

      const childMessageCommand = {
        type: "message.dispatch",
        createdBy: command.createdBy,
        creationSource: command.creationSource,
        commandId: command.commandId,
        threadId: childThreadId,
        senderThreadId: command.parentThreadId,
        demandId: childDemand,
        messageId: childMessageId,
        text: command.task,
        attachments: [],
        modelSelection: command.modelSelection,
        ...(command.autoRoute === undefined ? {} : { autoRoute: command.autoRoute }),
        ...(command.crossProviderFailoverFrom === undefined
          ? {}
          : { crossProviderFailoverFrom: command.crossProviderFailoverFrom }),
        dispatchMode:
          command.workspaceStrategy === undefined
            ? { type: "start_immediately" }
            : { type: "defer_start", workspaceStrategy: command.workspaceStrategy },
        ...(verdictSchema === undefined ? {} : { outputSchema: verdictSchema }),
      } satisfies Extract<OrchestrationV2ServerCommand, { readonly type: "message.dispatch" }>;
      // `mode: "wait"` children (`completionWake: "settled_only"`) block an already-running parent
      // turn, so they must run even while draining. `mode: "async"` children queue until drain clears,
      // unless they wait for memory: that queue pauses for the drain, and the drain's queue would later
      // start them without asking for memory.
      yield* dispatchMessage(childMessageCommand, events, effects, {
        bypassUpdateDrain: command.completionWake !== "always" || command.waitForMemory === true,
        waitsForMemory: command.waitForMemory === true,
      });

      const childProjection = yield* getProjectionWithPendingEvents(childThreadId, events);
      const childRun = childProjection.runs[0];
      if (childRun === undefined) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Delegated child thread ${childThreadId} did not create a run.`,
        });
      }
      const spawnTransferId = yield* mapDispatchError(command)(
        idAllocator.allocate.contextTransfer({
          sourceThreadId: command.parentThreadId,
          targetThreadId: childThreadId,
          type: "subagent_spawn",
        }),
      );
      const spawnTransfer: OrchestrationV2ContextTransfer = {
        id: spawnTransferId,
        type: "subagent_spawn",
        sourceThreadId: command.parentThreadId,
        targetThreadId: childThreadId,
        sourcePoint: {
          ...contextSourcePointForRun(parentProjection, parentRun),
          turnItemId: taskTurnItemId,
        },
        basePoint: null,
        sourceProviderInstanceId: parentRun.providerInstanceId,
        targetProviderInstanceId: command.modelSelection.instanceId,
        targetRunId: childRun.id,
        status: "consumed",
        resolution: null,
        createdBy: command.createdBy,
        error: null,
        createdAt: now,
        updatedAt: now,
        consumedAt: now,
      };
      yield* emitEvent({
        type: "context-transfer.created",
        threadId: childThreadId,
        runId: childRun.id,
        providerInstanceId: command.modelSelection.instanceId,
        occurredAt: now,
        payload: spawnTransfer,
      });
    },
  );

  const recordSubagentFollowup = Effect.fnUntraced(function* (
    command: Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    if (!mayStartSubagentFollowup(command)) return;
    const pending = yield* Ref.get(events);
    const message = pending
      .flatMap((event) =>
        event.type === "message.updated" && event.payload.id === command.messageId
          ? [event.payload]
          : [],
      )
      .at(-1);
    if (message?.runId == null) return;
    // Only new attempts can own tasks; steers join an existing snapshot that cannot settle newly bound tasks.
    const startsAttempt = pending.some(
      (event) =>
        (event.type === "run.created" && event.payload.id === message.runId) ||
        (event.type === "run-attempt.created" && event.payload.runId === message.runId),
    );
    if (!startsAttempt) return;
    const child = yield* projectionStore.getThread(command.threadId);
    const parentThreadId = child.lineage.parentThreadId;
    // A send with no sender thread comes from a client acting for the owner, like a user send.
    if (
      child.lineage.relationshipToParent !== "subagent" ||
      parentThreadId === null ||
      (command.notification === undefined &&
        command.createdBy !== "user" &&
        command.usageLimitContinuationOfRunId === undefined &&
        command.senderThreadId !== undefined &&
        command.senderThreadId !== parentThreadId)
    )
      return;
    const run =
      pending
        .flatMap((event) =>
          (event.type === "run.created" || event.type === "run.updated") &&
          event.payload.id === message.runId
            ? [event.payload]
            : [],
        )
        .at(-1) ??
      (yield* projectionStore.getThreadRecords(command.threadId, ["runs"])).runs.find(
        (row) => row.id === message.runId,
      );
    if (run === undefined || run.delegatedTaskId !== undefined) return;
    // A wake continues the latest follow-up while it is open, as it continues the original task.
    const latestFollowupId =
      command.notification === undefined
        ? undefined
        : (yield* projectionStore
            .getThreadRecords(command.threadId, ["runs"])
            .pipe(mapDispatchError(command))).runs
            .filter((row) => row.id !== run.id && row.delegatedTaskId !== undefined)
            .toSorted((a, b) => b.ordinal - a.ordinal)[0]?.delegatedTaskId;
    const parent = yield* projectionStore
      .getThreadRecords(parentThreadId, ["runs", "subagents"], {
        // Every run followUpOwnerRun can pick, so a long parent's history stays unread.
        runStatuses: ["preparing", "starting", "running", "waiting"],
        includeLatestExecutedRun: true,
        subagentIds: [
          ...(child.forkedFrom?.type === "node" ? [child.forkedFrom.nodeId] : []),
          ...(latestFollowupId === undefined ? [] : [latestFollowupId]),
        ],
      })
      .pipe(mapDispatchError(command));
    const original = parent.subagents.find(
      (task) =>
        task.origin === "app_owned" &&
        task.childThreadId === child.id &&
        task.id === (child.forkedFrom?.type === "node" ? child.forkedFrom.nodeId : undefined),
    );
    if (original === undefined || original.result === null) return;
    const openFollowup = parent.subagents.find(
      (task) =>
        task.id === latestFollowupId &&
        task.origin === "app_owned" &&
        task.childThreadId === child.id &&
        task.cancelledRunId === undefined &&
        task.result === null,
    );
    if (openFollowup !== undefined) {
      yield* emit(
        events,
        command,
      )({
        type: "run.updated",
        threadId: child.id,
        runId: run.id,
        occurredAt: message.createdAt,
        payload: { ...run, delegatedTaskId: openFollowup.id },
      });
      return;
    }
    const owner = followUpOwnerRun(parent.runs);
    if (owner === null || owner.rootNodeId === null) return;
    const ownerRecords = yield* projectionStore
      .getRunProviderRecords(parentThreadId, owner.id, owner.rootNodeId)
      .pipe(mapDispatchError(command));
    const now = message.createdAt;
    const adapter = yield* providerAdapters.get(run.providerInstanceId);
    const taskId = idAllocator.derive.delegatedTaskNode({ commandId: command.commandId });
    const task: OrchestrationV2Subagent = {
      ...original,
      demandId: run.demandId ?? null,
      terminalResultObservation: undefined,
      createdBy: command.createdBy,
      driver: adapter.driver,
      id: taskId,
      runId: owner.id,
      parentNodeId: owner.rootNodeId,
      providerInstanceId: run.providerInstanceId,
      providerThreadId: run.providerThreadId,
      model: run.modelSelection.model,
      modelSelection: run.modelSelection,
      prompt: command.text,
      title: child.title,
      completionWake: "always",
      completionDelivery: { state: "pending", observedByRunId: null },
      status: run.status === "queued" ? (run.queueHeld === true ? "idle" : "pending") : "running",
      progress: undefined,
      cancelledRunId: undefined,
      // A follow-up is unkeyed work of its own, never a second live task for the original key.
      scopeKey: undefined,
      replacedByTaskId: undefined,
      // A message to a reviewer is not a review round of its own.
      review: undefined,
      result: null,
      startedAt: now,
      completedAt: null,
      updatedAt: now,
    };
    const node: OrchestrationV2ExecutionNode = {
      id: taskId,
      threadId: parentThreadId,
      runId: owner.id,
      parentNodeId: owner.rootNodeId,
      rootNodeId: owner.rootNodeId,
      kind: "subagent",
      status: task.status,
      countsForRun: false,
      providerThreadId: run.providerThreadId,
      providerTurnId: null,
      nativeItemRef: null,
      runtimeRequestId: null,
      checkpointScopeId: null,
      startedAt: now,
      completedAt: null,
    };
    const turnItem: OrchestrationV2TurnItem = {
      id: idAllocator.derive.delegatedTaskTurnItem({ commandId: command.commandId }),
      threadId: parentThreadId,
      runId: owner.id,
      nodeId: taskId,
      providerThreadId: owner.providerThreadId,
      providerTurnId: providerTurnForRun(ownerRecords, owner)?.id ?? null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: yield* nextTurnItemOrdinal(parent),
      status: task.status,
      title: child.title,
      startedAt: now,
      completedAt: null,
      updatedAt: now,
      type: "subagent",
      subagentId: taskId,
      origin: "app_owned",
      driver: task.driver,
      providerInstanceId: task.providerInstanceId,
      childThreadId: child.id,
      prompt: command.text,
      result: null,
    };
    const emitEvent = emit(events, command);
    // Stop disposed the results owed at the time; a follow-up started after it is owed a wake again.
    // Re-read the owner so a terminal update since `parent` was read is kept.
    const currentOwner =
      owner.delegatedCompletion?.disposition === "stopped"
        ? (yield* projectionStore
            .getThreadRecords(parentThreadId, ["runs"], { runIds: [owner.id] })
            .pipe(mapDispatchError(command))).runs[0]
        : undefined;
    if (currentOwner?.delegatedCompletion?.disposition === "stopped") {
      yield* emitEvent(
        delegatedCompletionUpdated(
          currentOwner,
          {
            ...currentOwner.delegatedCompletion,
            disposition: "open",
            reopenedAfterStop: true,
          },
          now,
        ),
      );
    }
    yield* emitEvent({
      type: "run.updated",
      threadId: child.id,
      runId: run.id,
      occurredAt: now,
      payload: { ...run, delegatedTaskId: taskId },
    });
    yield* emitEvent({
      type: "node.updated",
      threadId: parentThreadId,
      runId: owner.id,
      nodeId: taskId,
      occurredAt: now,
      payload: node,
    });
    yield* emitEvent({
      type: "subagent.updated",
      threadId: parentThreadId,
      runId: owner.id,
      nodeId: taskId,
      occurredAt: now,
      payload: task,
    });
    yield* emitEvent({
      type: "turn-item.updated",
      threadId: parentThreadId,
      runId: owner.id,
      nodeId: taskId,
      occurredAt: now,
      payload: turnItem,
    });
  });

  /**
   * Records a task that runs in a linked environment on its parent: the
   * task, its node and its turn item, as a local delegation does, but no child
   * thread here. The parent's own checks are the local request's.
   */
  const dispatchRemoteDelegatedTaskRequest = Effect.fn(
    "orchestrationV2.dispatch.remoteDelegatedTaskRequest",
  )(function* (
    command: Extract<
      OrchestrationV2InternalCommand,
      { readonly type: "delegated_task.remote.request" }
    >,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    const parentProjection = yield* projectionStore
      .getThreadRecords(command.parentThreadId, ["runs", "providerTurns", "attempts", "subagents"])
      .pipe(
        Effect.mapError(
          (cause) => new OrchestratorProjectionError({ threadId: command.parentThreadId, cause }),
        ),
      );
    const parentRun = parentProjection.runs.find(
      (candidate) => candidate.id === command.parentRunId,
    );
    // A follow-up to a finished task there binds as one to a child here does.
    const followsUp = parentProjection.subagents.some(
      (task) =>
        task.result !== null &&
        task.remoteChild?.environmentId === command.remoteChild.environmentId &&
        task.remoteChild.threadId === command.remoteChild.threadId,
    );
    if (
      parentRun === undefined ||
      (followsUp
        ? parentRun.id !== followUpOwnerRun(parentProjection.runs)?.id
        : !isActiveRun(parentRun)) ||
      parentRun.rootNodeId === null
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Parent run ${command.parentRunId} is not active.`,
      });
    }
    if (yield* stopReachedRun(command, command.parentThreadId, parentRun.id)) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Parent run ${command.parentRunId} is stopping.`,
      });
    }
    // The run there is asked for the verdict; the subject here is what it is recorded for.
    const { review } = withReviewEvidence(
      yield* reviewRound(command),
      command.reviewEvidence,
      command.task,
    );
    const now = yield* DateTime.now;
    const taskNodeId = idAllocator.derive.delegatedTaskNode({ commandId: command.commandId });
    const replacedScopeKeyTasks = yield* planScopeKeyReplacements(command, taskNodeId);
    const taskTurnItemId = idAllocator.derive.delegatedTaskTurnItem({
      commandId: command.commandId,
    });
    const taskTitle = subagentThreadTitle({
      parentTitle: parentProjection.thread.title,
      prompt: command.task,
      ...(command.title === undefined ? {} : { title: command.title }),
      ordinal: (yield* subagentCount(command.parentThreadId)) + 1,
    });
    const common = {
      threadId: command.parentThreadId,
      runId: parentRun.id,
      nodeId: taskNodeId,
      driver: command.driver,
      providerInstanceId: command.modelSelection.instanceId,
      occurredAt: now,
    };
    const emitEvent = emit(events, command);
    yield* emitEvent({
      ...common,
      type: "node.updated",
      payload: {
        id: taskNodeId,
        threadId: command.parentThreadId,
        runId: parentRun.id,
        parentNodeId: command.parentNodeId,
        rootNodeId: parentRun.rootNodeId,
        kind: "subagent",
        status: "running",
        countsForRun: false,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt: now,
        completedAt: null,
      },
    });
    yield* emitEvent({
      ...common,
      type: "subagent.updated",
      payload: {
        id: taskNodeId,
        threadId: command.parentThreadId,
        runId: parentRun.id,
        parentNodeId: command.parentNodeId,
        origin: "app_owned",
        createdBy: "agent",
        demandId: parentRun.demandId ?? null,
        driver: command.driver,
        providerInstanceId: command.modelSelection.instanceId,
        providerThreadId: null,
        childThreadId: null,
        ...(command.workflowParticipation
          ? {
              workflowParticipation: command.workflowParticipation,
              workflowRole: command.role ?? "general",
            }
          : {}),
        remoteChild: command.remoteChild,
        nativeTaskRef: null,
        prompt: command.task,
        title: command.title ?? null,
        model: command.modelSelection.model,
        // The child's thread is on the other machine, so its effort and options are kept here.
        modelSelection: command.modelSelection,
        ...(command.completionWake === undefined ? {} : { completionWake: command.completionWake }),
        ...(command.scopeKey === undefined ? {} : { scopeKey: command.scopeKey }),
        ...(command.worktreeTarget === undefined ? {} : { worktreeTarget: command.worktreeTarget }),
        ...(review === undefined ? {} : { review }),
        status: "running",
        result: null,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
      },
    });
    yield* emitEvent({
      ...common,
      type: "turn-item.updated",
      payload: {
        id: taskTurnItemId,
        threadId: command.parentThreadId,
        runId: parentRun.id,
        nodeId: taskNodeId,
        providerThreadId: parentRun.providerThreadId,
        providerTurnId: providerTurnForRun(parentProjection, parentRun)?.id ?? null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: yield* nextTurnItemOrdinal(parentProjection),
        status: "running",
        title: command.title ?? taskTitle,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
        type: "subagent",
        subagentId: taskNodeId,
        origin: "app_owned",
        driver: command.driver,
        providerInstanceId: command.modelSelection.instanceId,
        childThreadId: null,
        remoteChild: command.remoteChild,
        prompt: command.task,
        result: null,
      },
    });
    yield* emitReplacedScopeKeyTasks(command, replacedScopeKeyTasks, taskNodeId, now, events);
  });

  /**
   * Completes a task that ran in a linked environment: the parent half of
   * `finalizeAppOwnedSubagent`, with the result its thread there ended with.
   * It runs under the parent's lock, so it never interleaves with a wake
   * policy change or a delivery on the same task.
   */
  const dispatchRemoteDelegatedTaskComplete = Effect.fn(
    "orchestrationV2.dispatch.remoteDelegatedTaskComplete",
  )(function* (
    command: Extract<
      OrchestrationV2InternalCommand,
      { readonly type: "delegated_task.remote.complete" }
    >,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    // Delivery planning reads only this task and the undelivered tasks of the queued delivery;
    // the task's own node and turn item are all it updates besides.
    const parentProjection = yield* projectionStore
      .getThreadRecords(
        command.parentThreadId,
        ["runs", "messages", "subagents", "providerTurns", "nodes", "turnItems"],
        {
          turnItemTypes: ["subagent"],
          messageRoles: ["user"],
          omitSettledSubagents: { except: [command.taskId] },
          nodeIds: [command.taskId],
          turnItemNodeIds: [command.taskId],
        },
      )
      .pipe(
        Effect.mapError(
          (cause) => new OrchestratorProjectionError({ threadId: command.parentThreadId, cause }),
        ),
      );
    const task = parentProjection.subagents.find(
      (candidate) =>
        candidate.id === command.taskId &&
        candidate.origin === "app_owned" &&
        candidate.remoteChild !== undefined,
    );
    if (task === undefined) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Delegated task ${command.taskId} is not a remote task of thread ${command.parentThreadId}.`,
      });
    }
    if (
      command.stoppedThere === "stopped" &&
      (command.stopCount ?? 0) !== (task.remoteChild?.stopCount ?? 0)
    )
      return;
    // A cancel whose stop did not reach there leaves its key, so the follower sends that stop.
    const remoteChild =
      command.stoppedThere !== undefined
        ? { ...task.remoteChild!, stoppedThere: true }
        : command.stopKey === undefined
          ? task.remoteChild
          : { ...task.remoteChild!, stopKey: command.stopKey };
    // The first result stands, so a repeated or superseded report records nothing. A stop
    // there after the result is still recorded, but a run that ended by itself does not
    // settle a stop the task here still owes.
    if (task.result !== null) {
      // A Stop or cancel here that lost the race to the result still owes its stop.
      if (command.stoppedThere === undefined) {
        return yield* emitRemoteStopOwed(events, command, task, task.remoteChild!);
      }
      const owesStop =
        task.status === "cancelled" ||
        task.status === "interrupted" ||
        task.remoteChild?.stoppedThere === false;
      if (
        task.remoteChild?.stoppedThere === true ||
        (owesStop && command.stoppedThere !== "stopped")
      )
        return;
      const now = yield* DateTime.now;
      yield* emit(
        events,
        command,
      )({
        type: "subagent.updated",
        threadId: command.parentThreadId,
        ...(task.runId === null ? {} : { runId: task.runId }),
        nodeId: task.id,
        driver: task.driver,
        occurredAt: now,
        payload: { ...task, remoteChild, updatedAt: now },
      });
      return;
    }
    yield* recordAppOwnedTaskResult({
      command,
      events,
      parentProjection,
      task,
      updatedTask: {
        ...task,
        remoteChild,
        ...(command.executedModel === undefined ? {} : { executedModel: command.executedModel }),
      },
      answer: command.openingTurn,
    });
  });

  /**
   * Records the result of an app-owned task that has no child thread here (one in a linked
   * environment, or a command): the parent half of `finalizeAppOwnedSubagent`, so its thread
   * wakes exactly as for a child here.
   */
  const recordAppOwnedTaskResult = Effect.fn("orchestrationV2.recordAppOwnedTaskResult")(
    function* (input: {
      readonly command: Extract<
        OrchestrationV2InternalCommand,
        { readonly type: "delegated_task.remote.complete" | "delegated_task.command.complete" }
      >;
      readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
      readonly parentProjection: Pick<
        OrchestrationV2ThreadProjection,
        "thread" | "messages" | "runs" | "subagents" | "providerTurns" | "nodes" | "turnItems"
      >;
      readonly task: OrchestrationV2Subagent;
      readonly updatedTask: OrchestrationV2Subagent;
      /** How the run there answered, judged there; without it an earlier verdict is dropped. */
      readonly answer?: OrchestrationV2OpeningTurn | undefined;
    }) {
      const { command, events, parentProjection, task } = input;
      const now = yield* DateTime.now;
      const updatedTask = withReviewOutcome(
        {
          ...input.updatedTask,
          status: command.status,
          result: command.result,
          completedAt: now,
          updatedAt: now,
        },
        input.answer,
      );
      const parentRun =
        task.runId === null
          ? undefined
          : parentProjection.runs.find((candidate) => candidate.id === task.runId);
      const plan = yield* planDelegatedCompletionDelivery({
        parentProjection,
        parentRun,
        task,
        updatedTask,
        now,
      }).pipe(mapDispatchError(command));
      const emitEvent = emit(events, command);
      yield* emitEvent({
        type: "subagent.updated",
        threadId: command.parentThreadId,
        ...(task.runId === null ? {} : { runId: task.runId }),
        nodeId: task.id,
        driver: task.driver,
        occurredAt: now,
        payload: plan.task,
      });
      for (const event of delegatedCompletionPlanEvents(
        command.parentThreadId,
        plan,
        parentProjection.thread.providerInstanceId,
        now,
      )) {
        yield* emitEvent(event);
      }
      const node = parentProjection.nodes.find((candidate) => candidate.id === task.id);
      if (node !== undefined) {
        yield* emitEvent({
          type: "node.updated",
          threadId: command.parentThreadId,
          ...(node.runId === null ? {} : { runId: node.runId }),
          nodeId: node.id,
          driver: task.driver,
          occurredAt: now,
          payload: { ...node, status: command.status, completedAt: now },
        });
      }
      const item = parentProjection.turnItems.find(
        (candidate) => candidate.type === "subagent" && candidate.subagentId === task.id,
      );
      if (item !== undefined) {
        yield* emitEvent({
          type: "turn-item.updated",
          threadId: command.parentThreadId,
          ...(item.runId === null ? {} : { runId: item.runId }),
          ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
          driver: task.driver,
          occurredAt: now,
          payload: {
            ...item,
            status: command.status,
            result: command.result,
            completedAt: now,
            updatedAt: now,
          } as OrchestrationV2TurnItem,
        });
      }
    },
  );

  /**
   * Records a `t3_command_run` command on the thread whose run started it: the task, its node
   * and its turn item, as a remote task is recorded. Its own checks are the remote request's.
   */
  const dispatchCommandTaskRequest = Effect.fn("orchestrationV2.dispatch.commandTaskRequest")(
    function* (
      command: Extract<
        OrchestrationV2InternalCommand,
        { readonly type: "delegated_task.command.request" }
      >,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    ) {
      const parentProjection = yield* projectionStore
        .getThreadRecords(command.parentThreadId, ["runs", "providerTurns", "attempts"])
        .pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: command.parentThreadId, cause }),
          ),
        );
      const parentRun = parentProjection.runs.find(
        (candidate) => candidate.id === command.parentRunId,
      );
      if (parentRun === undefined || !isActiveRun(parentRun) || parentRun.rootNodeId === null) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Parent run ${command.parentRunId} is not active.`,
        });
      }
      if (yield* stopReachedRun(command, command.parentThreadId, parentRun.id)) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Parent run ${command.parentRunId} is stopping.`,
        });
      }
      const now = yield* DateTime.now;
      const taskNodeId = idAllocator.derive.delegatedTaskNode({ commandId: command.commandId });
      const taskTurnItemId = idAllocator.derive.delegatedTaskTurnItem({
        commandId: command.commandId,
      });
      const title = command.title ?? null;
      const status = command.waiting === undefined ? "running" : "pending";
      const startedAt = command.waiting === undefined ? now : null;
      const progress = command.waiting === undefined ? {} : { progress: command.waiting };
      const common = {
        threadId: command.parentThreadId,
        runId: parentRun.id,
        nodeId: taskNodeId,
        driver: command.driver,
        providerInstanceId: command.providerInstanceId,
        occurredAt: now,
      };
      const emitEvent = emit(events, command);
      yield* emitEvent({
        ...common,
        type: "node.updated",
        payload: {
          id: taskNodeId,
          threadId: command.parentThreadId,
          runId: parentRun.id,
          parentNodeId: command.parentNodeId,
          rootNodeId: parentRun.rootNodeId,
          kind: "subagent",
          status,
          countsForRun: false,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          runtimeRequestId: null,
          checkpointScopeId: null,
          startedAt,
          completedAt: null,
        },
      });
      yield* emitEvent({
        ...common,
        type: "subagent.updated",
        payload: {
          id: taskNodeId,
          threadId: command.parentThreadId,
          runId: parentRun.id,
          parentNodeId: command.parentNodeId,
          origin: "app_owned",
          createdBy: "agent",
          demandId: parentRun.demandId ?? null,
          driver: command.driver,
          providerInstanceId: command.providerInstanceId,
          providerThreadId: null,
          childThreadId: null,
          command: command.command,
          nativeTaskRef: null,
          prompt: command.command.command,
          title,
          model: null,
          // The agent's turn has usually ended by the time a command does.
          completionWake: "always",
          status,
          ...progress,
          result: null,
          startedAt,
          completedAt: null,
          updatedAt: now,
        },
      });
      yield* emitEvent({
        ...common,
        type: "turn-item.updated",
        payload: {
          id: taskTurnItemId,
          threadId: command.parentThreadId,
          runId: parentRun.id,
          nodeId: taskNodeId,
          providerThreadId: parentRun.providerThreadId,
          providerTurnId: providerTurnForRun(parentProjection, parentRun)?.id ?? null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: yield* nextTurnItemOrdinal(parentProjection),
          status,
          title: title ?? command.command.command,
          startedAt,
          completedAt: null,
          updatedAt: now,
          type: "subagent",
          subagentId: taskNodeId,
          origin: "app_owned",
          driver: command.driver,
          providerInstanceId: command.providerInstanceId,
          childThreadId: null,
          command: command.command,
          prompt: command.command.command,
          ...progress,
          result: null,
        },
      });
    },
  );

  /** The command task's records that its start and its end change. */
  const commandTaskRecords = Effect.fn("orchestrationV2.dispatch.commandTaskRecords")(function* (
    command: Extract<
      OrchestrationV2InternalCommand,
      { readonly type: "delegated_task.command.start" | "delegated_task.command.complete" }
    >,
  ) {
    const parentProjection = yield* projectionStore
      .getThreadRecords(
        command.parentThreadId,
        ["runs", "messages", "subagents", "providerTurns", "nodes", "turnItems"],
        {
          turnItemTypes: ["subagent"],
          messageRoles: ["user"],
          omitSettledSubagents: { except: [command.taskId] },
          nodeIds: [command.taskId],
          turnItemNodeIds: [command.taskId],
        },
      )
      .pipe(
        Effect.mapError(
          (cause) => new OrchestratorProjectionError({ threadId: command.parentThreadId, cause }),
        ),
      );
    const task = parentProjection.subagents.find(
      (candidate) =>
        candidate.id === command.taskId &&
        candidate.origin === "app_owned" &&
        candidate.command !== undefined,
    );
    if (task === undefined) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Task ${command.taskId} is not a command of thread ${command.parentThreadId}.`,
      });
    }
    return { parentProjection, task };
  });

  /** Records that a waiting command started: its task, node and turn item become running. */
  const dispatchCommandTaskStart = Effect.fn("orchestrationV2.dispatch.commandTaskStart")(
    function* (
      command: Extract<
        OrchestrationV2InternalCommand,
        { readonly type: "delegated_task.command.start" }
      >,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    ) {
      const { parentProjection, task } = yield* commandTaskRecords(command);
      // A chat closed first keeps its command unstarted, which a start decided before only stops.
      if (
        task.result !== null ||
        task.status !== "pending" ||
        parentProjection.thread.archivedAt !== null ||
        parentProjection.thread.deletedAt !== null
      ) {
        return;
      }
      const now = yield* DateTime.now;
      const emitEvent = emit(events, command);
      const { progress: _taskProgress, ...startedTask } = task;
      yield* emitEvent({
        type: "subagent.updated",
        threadId: command.parentThreadId,
        ...(task.runId === null ? {} : { runId: task.runId }),
        nodeId: task.id,
        driver: task.driver,
        occurredAt: now,
        payload: { ...startedTask, status: "running", startedAt: now, updatedAt: now },
      });
      const node = parentProjection.nodes.find((candidate) => candidate.id === task.id);
      if (node !== undefined) {
        yield* emitEvent({
          type: "node.updated",
          threadId: command.parentThreadId,
          ...(node.runId === null ? {} : { runId: node.runId }),
          nodeId: node.id,
          driver: task.driver,
          occurredAt: now,
          payload: { ...node, status: "running", startedAt: now },
        });
      }
      const item = parentProjection.turnItems.find(
        (candidate) => candidate.type === "subagent" && candidate.subagentId === task.id,
      );
      if (item?.type === "subagent") {
        const { progress: _itemProgress, ...startedItem } = item;
        yield* emitEvent({
          type: "turn-item.updated",
          threadId: command.parentThreadId,
          ...(item.runId === null ? {} : { runId: item.runId }),
          ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
          driver: task.driver,
          occurredAt: now,
          payload: { ...startedItem, status: "running", startedAt: now, updatedAt: now },
        });
      }
    },
  );

  /** Records how a command ended; the first result stands, so a later report records nothing. */
  const dispatchCommandTaskComplete = Effect.fn("orchestrationV2.dispatch.commandTaskComplete")(
    function* (
      command: Extract<
        OrchestrationV2InternalCommand,
        { readonly type: "delegated_task.command.complete" }
      >,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    ) {
      const { parentProjection, task } = yield* commandTaskRecords(command);
      if (task.result !== null) return;
      yield* recordAppOwnedTaskResult({
        command,
        events,
        parentProjection,
        task,
        updatedTask: task,
      });
    },
  );

  /**
   * Owes a stop to the thread there of a remote task that already has its
   * result. Only `remoteChild.stoppedThere` changes, so the result and its
   * delivery stand; the follower sends the stop and clears it.
   */
  const dispatchRemoteDelegatedTaskStop = Effect.fn(
    "orchestrationV2.dispatch.remoteDelegatedTaskStop",
  )(function* (
    command: Extract<
      OrchestrationV2InternalCommand,
      { readonly type: "delegated_task.remote.stop" }
    >,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    const { subagents } = yield* projectionStore
      .getThreadRecords(command.parentThreadId, ["subagents"])
      .pipe(
        Effect.mapError(
          (cause) => new OrchestratorProjectionError({ threadId: command.parentThreadId, cause }),
        ),
      );
    const task = subagents.find(
      (candidate) =>
        candidate.id === command.taskId &&
        candidate.origin === "app_owned" &&
        candidate.remoteChild !== undefined &&
        candidate.result !== null,
    );
    if (task?.remoteChild === undefined) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Delegated task ${command.taskId} is not a finished remote task of thread ${command.parentThreadId}.`,
      });
    }
    yield* emitRemoteStopOwed(events, command, task, task.remoteChild);
  });

  const dispatchRemoteDelegatedTaskAttachRun = Effect.fn(
    "orchestrationV2.dispatch.remoteDelegatedTaskAttachRun",
  )(function* (
    command: Extract<
      OrchestrationV2InternalCommand,
      { readonly type: "delegated_task.remote.attach-run" }
    >,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    const { subagents, turnItems } = yield* projectionStore
      .getThreadRecords(command.parentThreadId, ["subagents", "turnItems"], {
        turnItemTypes: ["subagent"],
        turnItemNodeIds: [command.taskId],
      })
      .pipe(
        Effect.mapError(
          (cause) => new OrchestratorProjectionError({ threadId: command.parentThreadId, cause }),
        ),
      );
    const task = subagents.find(
      (candidate) =>
        candidate.id === command.taskId &&
        candidate.origin === "app_owned" &&
        candidate.remoteChild !== undefined,
    );
    if (task?.remoteChild === undefined) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Delegated task ${command.taskId} is not a remote task of thread ${command.parentThreadId}.`,
      });
    }
    // The first run named stands, and a finished task only needs the actual model.
    const runId = task.result === null ? command.runId : undefined;
    if (
      task.remoteChild.runId !== undefined ||
      (runId === undefined && command.modelSelection === undefined)
    )
      return;
    const selection = command.modelSelection;
    const remoteChild = runId === undefined ? task.remoteChild : { ...task.remoteChild, runId };
    const now = yield* DateTime.now;
    yield* emit(
      events,
      command,
    )({
      type: "subagent.updated",
      threadId: command.parentThreadId,
      ...(task.runId === null ? {} : { runId: task.runId }),
      nodeId: task.id,
      driver: task.driver,
      occurredAt: now,
      payload: {
        ...task,
        remoteChild,
        ...(selection === undefined
          ? {}
          : {
              providerInstanceId: selection.instanceId,
              model: selection.model,
              modelSelection: selection,
            }),
        updatedAt: now,
      },
    });
    const turnItem = turnItems.find(
      (item): item is Extract<typeof item, { readonly type: "subagent" }> =>
        item.type === "subagent" && item.subagentId === task.id,
    );
    if (turnItem !== undefined) {
      yield* emit(
        events,
        command,
      )({
        type: "turn-item.updated",
        threadId: command.parentThreadId,
        ...(turnItem.runId === null ? {} : { runId: turnItem.runId }),
        nodeId: task.id,
        driver: turnItem.driver,
        occurredAt: now,
        payload: {
          ...turnItem,
          remoteChild,
          ...(selection === undefined ? {} : { providerInstanceId: selection.instanceId }),
          updatedAt: now,
        },
      });
    }
  });

  const emitRemoteStopOwed = Effect.fn("orchestrationV2.dispatch.remoteStopOwed")(function* (
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    command: Extract<
      OrchestrationV2InternalCommand,
      { readonly type: "delegated_task.remote.complete" | "delegated_task.remote.stop" }
    >,
    task: OrchestrationV2Subagent,
    remoteChild: OrchestrationV2RemoteTaskChild,
  ) {
    const now = yield* DateTime.now;
    // A Stop here owes a stop of its own; a cancel owes the one it named.
    const { stopKey: _earlierKey, ...owed } = remoteChild;
    yield* emit(
      events,
      command,
    )({
      type: "subagent.updated",
      threadId: command.parentThreadId,
      ...(task.runId === null ? {} : { runId: task.runId }),
      nodeId: task.id,
      driver: task.driver,
      occurredAt: now,
      payload: {
        ...task,
        remoteChild: {
          ...owed,
          stoppedThere: false,
          stopCount: (remoteChild.stopCount ?? 0) + 1,
          ...(command.stopKey === undefined ? {} : { stopKey: command.stopKey }),
        },
        updatedAt: now,
      },
    });
  });

  // After blocking waits time out, enable later completions to wake the parent.
  // Hold the parent dispatch lock shared with finalization to serialize full-row writes.
  const dispatchDelegatedTaskWakePolicy = Effect.fn(
    "orchestrationV2.dispatch.delegatedTaskWakePolicy",
  )(function* (
    command: Extract<OrchestrationV2Command, { readonly type: "delegated_task.wake-policy" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    // Delivery planning reads only this task and the undelivered tasks of the queued delivery.
    const parentProjection = yield* projectionStore
      .getThreadRecords(
        command.parentThreadId,
        ["subagents", "runs", "messages", "providerTurns"],
        {
          omitSettledSubagents: { except: [command.taskId] },
        },
      )
      .pipe(
        Effect.mapError(
          (cause) =>
            new OrchestratorProjectionError({
              threadId: command.parentThreadId,
              cause,
            }),
        ),
      );
    const task = parentProjection.subagents.find(
      (candidate) => candidate.id === command.taskId && candidate.origin === "app_owned",
    );
    if (task === undefined) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Delegated task ${command.taskId} is not an app-owned task of thread ${command.parentThreadId}.`,
      });
    }
    if (task.completionWake === command.completionWake) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Delegated task ${command.taskId} already wakes the parent with completionWake ${command.completionWake}.`,
      });
    }
    const now = yield* DateTime.now;
    const emitEvent = emit(events, command);
    const updatedTask: OrchestrationV2Subagent = {
      ...task,
      completionWake: command.completionWake,
      updatedAt: now,
    };
    // Finalization already offered for ended parent runs; another offer would duplicate the wake.
    const parentRun =
      task.runId === null
        ? undefined
        : parentProjection.runs.find((candidate) => candidate.id === task.runId);
    const completionPlan =
      command.completionWake === "always" &&
      isTerminalDelegatedTaskStatus(task.status) &&
      parentRun !== undefined &&
      hasLiveRun({ runs: [parentRun] })
        ? yield* planDelegatedCompletionDelivery({
            parentProjection,
            parentRun,
            task: updatedTask,
            updatedTask,
            now,
          })
        : undefined;
    yield* emitEvent({
      type: "subagent.updated",
      threadId: command.parentThreadId,
      ...(task.runId === null ? {} : { runId: task.runId }),
      nodeId: task.id,
      driver: task.driver,
      providerInstanceId: task.providerInstanceId,
      occurredAt: now,
      payload: completionPlan?.task ?? updatedTask,
    });
    if (completionPlan === undefined) {
      return;
    }
    for (const event of delegatedCompletionPlanEvents(
      command.parentThreadId,
      completionPlan,
      parentProjection.thread.providerInstanceId,
      now,
    )) {
      yield* emitEvent(event);
    }
  });

  const dispatchCreatedThreadRecord = Effect.fn("orchestrationV2.dispatch.createdThreadRecord")(
    function* (
      command: Extract<OrchestrationV2Command, { readonly type: "thread.created.record" }>,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    ) {
      const parentProjection = yield* projectionStore
        .getThreadRecords(
          command.parentThreadId,
          ["runs", "nodes", "turnItems", "attempts", "providerTurns"],
          { turnItemTypes: [], messageRoles: ["user"] },
        )
        .pipe(
          Effect.mapError(
            (cause) =>
              new OrchestratorProjectionError({
                threadId: command.parentThreadId,
                cause,
              }),
          ),
        );
      const targetProjection = yield* projectionStore
        .getThreadRecords(
          command.targetThreadId,
          ["runs", "nodes", "turnItems", "attempts", "providerTurns"],
          { turnItemTypes: [], messageRoles: ["user"] },
        )
        .pipe(
          Effect.mapError(
            (cause) =>
              new OrchestratorProjectionError({
                threadId: command.targetThreadId,
                cause,
              }),
          ),
        );
      const parentRun = parentProjection.runs.find(
        (candidate) => candidate.id === command.parentRunId,
      );
      const parentNode = parentProjection.nodes.find(
        (candidate) => candidate.id === command.parentNodeId,
      );
      if (
        parentRun === undefined ||
        parentNode === undefined ||
        parentNode.runId !== command.parentRunId ||
        parentRun.rootNodeId !== command.parentNodeId
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Parent node ${command.parentNodeId} is not the root of run ${command.parentRunId}.`,
        });
      }
      if (parentProjection.thread.projectId !== targetProjection.thread.projectId) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Target thread ${command.targetThreadId} belongs to another project.`,
        });
      }
      if (
        command.targetRunId !== null &&
        !targetProjection.runs.some((candidate) => candidate.id === command.targetRunId)
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Target run ${command.targetRunId} does not belong to thread ${command.targetThreadId}.`,
        });
      }

      const now = yield* DateTime.now;
      const parentProviderTurn = providerTurnForRun(parentProjection, parentRun);
      const turnItem: OrchestrationV2TurnItem = {
        id: idAllocator.derive.createdThreadTurnItem({ commandId: command.commandId }),
        threadId: command.parentThreadId,
        runId: command.parentRunId,
        nodeId: command.parentNodeId,
        providerThreadId: parentRun.providerThreadId,
        providerTurnId: parentProviderTurn?.id ?? null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: yield* nextTurnItemOrdinal(parentProjection),
        status: "completed",
        title: targetProjection.thread.title,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "thread_created",
        targetThreadId: command.targetThreadId,
        targetRunId: command.targetRunId,
        targetProviderInstanceId: targetProjection.thread.modelSelection.instanceId,
        targetModel: targetProjection.thread.modelSelection.model,
      };

      yield* emit(
        events,
        command,
      )({
        type: "turn-item.updated",
        threadId: command.parentThreadId,
        runId: command.parentRunId,
        nodeId: command.parentNodeId,
        providerInstanceId: parentRun.providerInstanceId,
        occurredAt: now,
        payload: turnItem,
      });
    },
  );

  const dispatchSecretRequestRecord = Effect.fn("orchestrationV2.dispatch.secretRequestRecord")(
    function* (
      command: Extract<OrchestrationV2InternalCommand, { readonly type: "secret_request.record" }>,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    ) {
      const projection = yield* projectionStore
        .getRunCardRecords(command.threadId, command.runId, command.nodeId, "secret_request")
        .pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
          ),
        );
      const run = projection.runs.find((candidate) => candidate.id === command.runId);
      if (run === undefined) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Run ${command.runId} was not found.`,
        });
      }
      const existing = projection.turnItems.find((item) => item.id === command.turnItemId);
      // Only a new card needs its run's current root. A steer restarts the run
      // under a new root, and the card asked before it must still close.
      if (existing === undefined && run.rootNodeId !== command.nodeId) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Node ${command.nodeId} is not the root of run ${command.runId}.`,
        });
      }
      if (existing !== undefined && existing.type !== "secret_request") {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Turn item ${command.turnItemId} is not a secret request.`,
        });
      }
      if (existing !== undefined && existing.runId !== command.runId) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Secret request ${command.turnItemId} belongs to another run.`,
        });
      }
      const nodeId = existing?.nodeId ?? command.nodeId;
      const now = yield* DateTime.now;
      const unchanged =
        existing !== undefined &&
        (existing.secretStatus !== "pending" || command.secretStatus === "pending");
      const pending = command.secretStatus === "pending";
      const turnItem: OrchestrationV2TurnItem = unchanged
        ? existing
        : {
            id: command.turnItemId,
            threadId: command.threadId,
            runId: command.runId,
            nodeId,
            // An update keeps where the card was asked, even after a restart.
            ...(existing === undefined
              ? {
                  providerThreadId: run.providerThreadId,
                  providerTurnId: providerTurnForRun(projection, run)?.id ?? null,
                }
              : {
                  providerThreadId: existing.providerThreadId,
                  providerTurnId: existing.providerTurnId,
                }),
            nativeItemRef: null,
            parentItemId: null,
            ordinal: existing?.ordinal ?? (yield* nextTurnItemOrdinal(projection)),
            status: pending
              ? "waiting"
              : command.secretStatus === "saved"
                ? "completed"
                : "cancelled",
            title: command.label,
            startedAt: existing?.startedAt ?? now,
            completedAt: pending ? null : now,
            updatedAt: now,
            type: "secret_request",
            label: command.label,
            reason: command.reason,
            ...(command.url === undefined ? {} : { url: command.url }),
            ...(command.placeholder === undefined ? {} : { placeholder: command.placeholder }),
            ...(command.delivery === undefined ? {} : { delivery: command.delivery }),
            ...(command.fields === undefined ? {} : { fields: command.fields }),
            secretStatus: command.secretStatus,
          };
      if (
        !unchanged &&
        command.secretStatus === "saved" &&
        projection.thread.snoozedUntil != null
      ) {
        yield* emit(
          events,
          command,
        )({
          type: "thread.unsnoozed",
          threadId: command.threadId,
          providerInstanceId: projection.thread.providerInstanceId,
          occurredAt: now,
          payload: { ...projection.thread, snoozedUntil: null, snoozedAt: null, updatedAt: now },
        });
      }
      yield* emit(
        events,
        command,
      )({
        type: "turn-item.updated",
        threadId: command.threadId,
        runId: command.runId,
        nodeId,
        providerInstanceId: run.providerInstanceId,
        occurredAt: now,
        payload: turnItem,
      });
    },
  );

  /** Records or updates the card for a feedback report the user asked the agent to send. */
  const dispatchFeedbackRequestRecord = Effect.fn("orchestrationV2.dispatch.feedbackRequestRecord")(
    function* (
      command: Extract<
        OrchestrationV2InternalCommand,
        { readonly type: "feedback_request.record" }
      >,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    ) {
      const projection = yield* projectionStore
        .getThreadRecords(
          command.threadId,
          ["runs", "nodes", "turnItems", "attempts", "providerTurns"],
          { turnItemTypes: ["feedback_request"], messageRoles: [] },
        )
        .pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
          ),
        );
      const fail = (cause: string) =>
        new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause,
        });
      const run = projection.runs.find((candidate) => candidate.id === command.runId);
      const existing = projection.turnItems.find((item) => item.id === command.turnItemId);
      if (
        existing !== undefined &&
        (existing.type !== "feedback_request" || existing.runId !== command.runId)
      ) {
        return yield* fail(
          `Turn item ${command.turnItemId} is not a feedback report of run ${command.runId}.`,
        );
      }
      // A decided card stays decided, so a late close cannot reopen or relabel it.
      if (existing !== undefined && existing.feedbackStatus !== "pending") return;
      if (existing !== undefined && command.feedbackStatus === "pending") return;
      if (run === undefined) return yield* fail(`Run ${command.runId} does not exist.`);
      // Only a new card must sit on the run's current root. A steering restart can replace the
      // root before the user answers, and the answer must still close the card.
      if (existing === undefined && run.rootNodeId !== command.nodeId) {
        return yield* fail(`Node ${command.nodeId} is not the root of run ${command.runId}.`);
      }
      const nodeId = existing?.nodeId ?? command.nodeId;
      const now = yield* DateTime.now;
      const pending = command.feedbackStatus === "pending";
      yield* emit(
        events,
        command,
      )({
        type: "turn-item.updated",
        threadId: command.threadId,
        runId: command.runId,
        ...(nodeId === null ? {} : { nodeId }),
        providerInstanceId: run.providerInstanceId,
        occurredAt: now,
        payload: {
          id: command.turnItemId,
          threadId: command.threadId,
          runId: command.runId,
          nodeId,
          providerThreadId: existing?.providerThreadId ?? run.providerThreadId,
          providerTurnId:
            existing === undefined
              ? (providerTurnForRun(projection, run)?.id ?? null)
              : existing.providerTurnId,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: existing?.ordinal ?? (yield* nextTurnItemOrdinal(projection)),
          status: pending
            ? "waiting"
            : command.feedbackStatus === "sent"
              ? "completed"
              : "cancelled",
          title: "Feedback for the T3 team",
          startedAt: existing?.startedAt ?? now,
          completedAt: pending ? null : now,
          updatedAt: now,
          type: "feedback_request",
          preview: command.preview,
          // An answered card keeps only what was sent, so its answer drops the unsent text.
          ...(command.conversationTrace === undefined
            ? {}
            : { conversationTrace: command.conversationTrace }),
          feedbackStatus: command.feedbackStatus,
        },
      });
    },
  );

  /**
   * Records or updates the card for a link an agent asked the user to make.
   * The pairing code goes straight to the link and never through orchestration.
   */
  const dispatchLinkRequestRecord = Effect.fn("orchestrationV2.dispatch.linkRequestRecord")(
    function* (
      command: Extract<OrchestrationV2InternalCommand, { readonly type: "link_request.record" }>,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
      effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
    ) {
      const projection = yield* projectionStore
        .getRunCardRecords(command.threadId, command.runId, command.nodeId, "link_request")
        .pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
          ),
        );
      const run = projection.runs.find((candidate) => candidate.id === command.runId);
      if (run === undefined) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Run ${command.runId} was not found.`,
        });
      }
      const existing = projection.turnItems.find((item) => item.id === command.turnItemId);
      if (existing !== undefined && existing.type !== "link_request") {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Turn item ${command.turnItemId} is not a link request.`,
        });
      }
      if (existing !== undefined && existing.runId !== command.runId) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Link request ${command.turnItemId} belongs to another run.`,
        });
      }
      // Only a new card needs its run's current root and a live run. An answer
      // may land long after a steer restarted the run or the run ended, and the
      // link it reports is already made.
      if (existing === undefined && run.rootNodeId !== command.nodeId) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Node ${command.nodeId} is not the root of run ${command.runId}.`,
        });
      }
      if (
        existing === undefined &&
        (!isActiveRun(run) || (yield* stopReachedRun(command, command.threadId, run.id)))
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Run ${command.runId} is not active.`,
        });
      }
      const nodeId = existing?.nodeId ?? command.nodeId;
      const now = yield* DateTime.now;
      // A request is answered once, and a retry finds its card as it was
      // asked: either one records the card unchanged.
      const unchanged =
        existing !== undefined &&
        (existing.linkStatus !== "pending" || command.linkStatus === "pending");
      const pending = command.linkStatus === "pending";
      const {
        type: _type,
        commandId: _commandId,
        turnItemId: _turnItemId,
        answeringTurnItemIds,
        wake,
        ...fields
      } = command;
      const turnItem: OrchestrationV2TurnItem = unchanged
        ? existing
        : {
            ...fields,
            id: command.turnItemId,
            // An update keeps where the card was asked, even after a restart.
            ...(existing === undefined
              ? {
                  providerThreadId: run.providerThreadId,
                  providerTurnId: providerTurnForRun(projection, run)?.id ?? null,
                }
              : {
                  nodeId: existing.nodeId,
                  providerThreadId: existing.providerThreadId,
                  providerTurnId: existing.providerTurnId,
                }),
            nativeItemRef: null,
            parentItemId: null,
            ordinal: existing?.ordinal ?? (yield* nextTurnItemOrdinal(projection)),
            status: pending
              ? "waiting"
              : command.linkStatus === "linked"
                ? "completed"
                : command.linkStatus === "failed"
                  ? "failed"
                  : "cancelled",
            title: command.label ?? command.url ?? "Link an environment",
            startedAt: existing?.startedAt ?? now,
            completedAt: pending ? null : now,
            updatedAt: now,
            type: "link_request",
          };
      if (!unchanged && command.linkStatus === "linked" && projection.thread.snoozedUntil != null) {
        yield* emit(
          events,
          command,
        )({
          type: "thread.unsnoozed",
          threadId: command.threadId,
          providerInstanceId: projection.thread.providerInstanceId,
          occurredAt: now,
          payload: { ...projection.thread, snoozedUntil: null, snoozedAt: null, updatedAt: now },
        });
      }
      yield* emit(
        events,
        command,
      )({
        type: "turn-item.updated",
        threadId: command.threadId,
        runId: command.runId,
        nodeId,
        providerInstanceId: run.providerInstanceId,
        occurredAt: now,
        payload: turnItem,
      });
      // The link answers the older cards that asked for the same machine and
      // access. They end without waking anyone: the agent hears this link.
      // A card still being answered stays open for its own answer to end.
      if (!unchanged && command.linkStatus === "linked") {
        for (const item of projection.turnItems) {
          if (
            item.type !== "link_request" ||
            item.linkStatus !== "pending" ||
            item.ordinal >= turnItem.ordinal ||
            answeringTurnItemIds?.includes(item.id) === true ||
            !askedForLinkedMachine(item, command)
          ) {
            continue;
          }
          yield* emit(
            events,
            command,
          )({
            type: "turn-item.updated",
            threadId: command.threadId,
            ...(item.runId === null ? {} : { runId: item.runId }),
            ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
            occurredAt: now,
            payload: {
              ...item,
              status: "cancelled",
              linkStatus: "cancelled",
              completedAt: now,
              updatedAt: now,
            },
          });
        }
      }
      // The agent asked without waiting, so the answer reaches it as a
      // notification: it starts a turn, or follows the one running. Only the
      // answer that closes the card wakes it, and never a closed thread.
      if (
        wake === undefined ||
        unchanged ||
        projection.thread.archivedAt !== null ||
        projection.thread.deletedAt !== null
      ) {
        return;
      }
      yield* dispatchMessage(
        {
          type: "message.dispatch",
          commandId: command.commandId,
          threadId: command.threadId,
          messageId: wake.messageId,
          text: wake.text,
          notification: wake.notification,
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        },
        events,
        effects,
      );
    },
  );

  /**
   * Answering it, dismissing it or settling the thread closes it, through the
   * message-mode paths a provider's async question already takes.
   */
  const dispatchUserInputRequestRecord = Effect.fn(
    "orchestrationV2.dispatch.userInputRequestRecord",
  )(function* (
    command: Extract<
      OrchestrationV2InternalCommand,
      { readonly type: "user_input_request.record" }
    >,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    const projection = yield* projectionStore
      .getThreadRecords(
        command.threadId,
        ["runs", "attempts", "providerTurns", "runtimeRequests"],
        {
          messageRoles: [],
        },
      )
      .pipe(mapDispatchError(command));
    const now = yield* DateTime.now;
    const emitEvent = emit(events, command);
    const existing = projection.runtimeRequests.find((request) => request.id === command.requestId);
    if (existing !== undefined) {
      // A retry finds its question as it was asked, or answered.
      yield* emitEvent({
        type: "runtime-request.updated",
        threadId: command.threadId,
        nodeId: existing.nodeId,
        occurredAt: now,
        payload: existing,
      });
      return;
    }
    const run = projection.runs.find((candidate) => candidate.id === command.runId);
    const rootNodeId = run?.rootNodeId ?? null;
    if (
      run === undefined ||
      rootNodeId === null ||
      !isActiveRun(run) ||
      (yield* stopReachedRun(command, command.threadId, run.id))
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Run ${command.runId} is not active.`,
      });
    }
    const nodeId = NodeId.make(`node:user-input:${command.requestId}`);
    const providerTurnId = providerTurnForRun(projection, run)?.id ?? null;
    const base = {
      threadId: command.threadId,
      runId: run.id,
      nodeId,
      providerInstanceId: run.providerInstanceId,
      occurredAt: now,
    };
    yield* emitEvent({
      ...base,
      type: "node.updated",
      payload: {
        id: nodeId,
        threadId: command.threadId,
        runId: run.id,
        parentNodeId: rootNodeId,
        rootNodeId,
        kind: "user_input_request",
        status: "waiting",
        countsForRun: false,
        providerThreadId: run.providerThreadId,
        providerTurnId,
        nativeItemRef: null,
        runtimeRequestId: command.requestId,
        checkpointScopeId: null,
        startedAt: now,
        completedAt: null,
      },
    });
    yield* emitEvent({
      ...base,
      type: "runtime-request.updated",
      payload: {
        id: command.requestId,
        nodeId,
        providerTurnId,
        nativeRequestRef: null,
        kind: "user_input",
        status: "pending",
        responseCapability: { type: "message" },
        createdAt: now,
        resolvedAt: null,
      },
    });
    yield* emitEvent({
      ...base,
      type: "turn-item.updated",
      payload: {
        id: TurnItemId.make(`turn-item:user-input:${command.requestId}`),
        threadId: command.threadId,
        runId: run.id,
        nodeId,
        providerThreadId: run.providerThreadId,
        providerTurnId,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: yield* nextTurnItemOrdinal(projection),
        status: "waiting",
        title: null,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
        type: "user_input_request",
        requestId: command.requestId,
        questions: command.questions,
        responseMode: "message",
      },
    });
  });

  /**
   * Closes the link cards still waiting for the user. Their agent stopped
   * waiting long ago, so nobody is woken: stopping or archiving the thread
   * means the user is done with it.
   */
  const closePendingLinkRequests = Effect.fn("orchestrationV2.closePendingLinkRequests")(
    function* (input: {
      readonly command: OrchestrationV2ServerCommand;
      readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
      readonly threadId: ThreadId;
      readonly now: DateTime.Utc;
    }) {
      const { turnItems } = yield* projectionStore
        .getThreadRecords(input.threadId, ["turnItems"], {
          turnItemTypes: ["link_request"],
          turnItemStatuses: ["waiting"],
          messageRoles: [],
        })
        .pipe(mapDispatchError(input.command));
      for (const item of turnItems) {
        if (item.type !== "link_request" || item.linkStatus !== "pending") continue;
        yield* emit(
          input.events,
          input.command,
        )({
          type: "turn-item.updated",
          threadId: input.threadId,
          ...(item.runId === null ? {} : { runId: item.runId }),
          ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
          occurredAt: input.now,
          payload: {
            ...item,
            status: "cancelled",
            linkStatus: "cancelled",
            completedAt: input.now,
            updatedAt: input.now,
          },
        });
      }
    },
  );

  const dispatchRuntimeRequestRespond = Effect.fn("Orchestrator.dispatchRuntimeRequestRespond")(
    function* (
      command: Extract<OrchestrationV2ServerCommand, { readonly type: "runtime-request.respond" }>,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
      effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
      // The server's own replies show as T3.CodeShip's, not the person's.
      feedbackAuthor: "user" | "agent" = "user",
    ) {
      const context = yield* projectionStore
        .getRuntimeResponseContext(command.threadId, command.requestId)
        .pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
          ),
        );
      const runtimeRequest = context.request;
      if (runtimeRequest === undefined) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Runtime request ${command.requestId} was not found.`,
        });
      }
      if (runtimeRequest.status !== "pending") {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Runtime request ${command.requestId} is ${runtimeRequest.status}.`,
        });
      }
      if (runtimeRequest.responseCapability.type === "not_resumable") {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: runtimeRequest.responseCapability.reason,
        });
      }
      if (
        command.feedback !== undefined &&
        (runtimeRequest.responseCapability.type !== "live" ||
          !runtimeRequest.responseCapability.supportsFeedback ||
          runtimeRequest.kind === "user_input" ||
          command.decision !== "decline" ||
          !command.feedback.trim())
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "Feedback requires a live approval that supports it and a decline decision.",
        });
      }
      const providerSessionId =
        runtimeRequest.responseCapability.type === "live"
          ? runtimeRequest.responseCapability.providerSessionId
          : null;
      if (providerSessionId !== null && (yield* DispatchModeLimit) !== undefined) {
        // The answer goes into the turn that asked, which keeps the modes it started with.
        const live = yield* projectionStore
          .getThreadRecords(command.threadId, ["runs", "attempts"])
          .pipe(
            Effect.mapError(
              (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
            ),
          );
        yield* refuseAboveDispatchModeLimit(
          command,
          command.threadId,
          turnStartedModes(
            live.attempts,
            live.runs.find((run) => run.id === context.node?.runId),
          ),
        );
      }
      const providerSession = context.session;
      if (providerSessionId !== null && providerSession === undefined) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Provider session ${providerSessionId} was not found.`,
        });
      }
      let answers = command.answers;
      if (runtimeRequest.kind === "user_input" && answers !== undefined) {
        const decoded = yield* decodeUserInputAnswers(answers).pipe(mapDispatchError(command));
        answers = Object.fromEntries(
          Object.entries(decoded).map(([questionId, answer]) => [
            questionId,
            typeof answer === "object" && "answers" in answer ? answer.answers : answer,
          ]),
        );
      }

      const approvalTurnItem = context.item;
      const resolvedNodeStatus =
        command.decision === "decline" || command.decision === "cancel"
          ? ("cancelled" as const)
          : ("completed" as const);
      const replies: string[] = [];
      if (
        runtimeRequest.responseCapability.type === "message" &&
        resolvedNodeStatus !== "cancelled"
      ) {
        if (approvalTurnItem?.type !== "user_input_request") {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: "The question for this request was not found.",
          });
        }
        const thread = yield* projectionStore
          .getThread(command.threadId)
          .pipe(mapDispatchError(command));
        const settings = yield* serverSettings.getSettings.pipe(Effect.orDie);
        if (
          !resolveProjectProviderInstanceEnabled(
            settings,
            thread.projectId,
            thread.providerInstanceId,
          )
        ) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: "The provider for this project is disabled.",
          });
        }
        const questionIds = new Set(approvalTurnItem.questions.map((question) => question.id));
        if (
          !Object.entries(answers ?? {}).every(
            ([questionId, answer]) =>
              questionIds.has(questionId) || isMessageQuestionAnswer(answer),
          )
        ) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: "Answer each question before sending.",
          });
        }
        for (const question of approvalTurnItem.questions) {
          const answer = answers?.[question.id];
          if (
            question.multiSelect === true &&
            question.required !== true &&
            Array.isArray(answer) &&
            answer.length === 0
          ) {
            replies.push(`${question.question}\nNone selected`);
            continue;
          }
          const answered = isMessageQuestionAnswer(answer);
          // Clients send "" for a skipped optional question or an attachment-only answer.
          if (!answered && !command.attachmentsByQuestionId?.[question.id]?.length) {
            if (question.required === false) continue;
            return yield* new OrchestratorDispatchError({
              commandId: command.commandId,
              commandType: command.type,
              cause: "Answer each question before sending.",
            });
          }
          if (!answered) {
            replies.push(question.question);
            continue;
          }
          const text = typeof answer === "string" ? answer : answer.join(", ");
          replies.push(`${question.question}\n${text.trim()}`);
        }
        if (replies.length === 0) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: "Enter an answer before sending.",
          });
        }
      }

      const now = yield* DateTime.now;
      const resolvedRequest = {
        ...runtimeRequest,
        status: "resolved" as const,
        resolvedAt: now,
        ...(command.decision === undefined ? {} : { decision: command.decision }),
        ...(command.feedback === undefined ? {} : { feedback: command.feedback }),
        ...(answers === undefined ? {} : { answers }),
        ...(answers !== undefined && command.answeredByAgent
          ? { answeredByAgent: true as const }
          : {}),
        ...(command.answeredVia === undefined ? {} : { answeredVia: command.answeredVia }),
      };
      const emitEvent = emit(events, command);
      const requestNode = context.node;
      if (command.feedback !== undefined) {
        const messageId = MessageId.make(`approval-feedback:${command.requestId}`);
        // Record the reply for every client without dispatching a prompt to the parent agent.
        yield* emitEvent({
          type: "message.updated",
          threadId: command.threadId,
          ...(requestNode?.runId == null ? {} : { runId: requestNode.runId }),
          nodeId: runtimeRequest.nodeId,
          occurredAt: now,
          payload: {
            id: messageId,
            threadId: command.threadId,
            runId: requestNode?.runId ?? null,
            nodeId: runtimeRequest.nodeId,
            role: "user",
            text: command.feedback,
            attachments: [],
            streaming: false,
            createdBy: feedbackAuthor,
            creationSource: "server",
            createdAt: now,
            updatedAt: now,
          },
        });
        yield* emitEvent({
          type: "turn-item.updated",
          threadId: command.threadId,
          ...(requestNode?.runId == null ? {} : { runId: requestNode.runId }),
          nodeId: runtimeRequest.nodeId,
          occurredAt: now,
          payload: {
            id: idAllocator.derive.userTurnItem({ messageId }),
            threadId: command.threadId,
            runId: requestNode?.runId ?? null,
            nodeId: runtimeRequest.nodeId,
            providerThreadId:
              context.item?.providerThreadId ?? requestNode?.providerThreadId ?? null,
            providerTurnId: runtimeRequest.providerTurnId,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: yield* projectionStore
              .getNextTurnItemOrdinal(command.threadId)
              .pipe(
                Effect.mapError(
                  (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
                ),
              ),
            status: "completed",
            title: null,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "user_message",
            messageId,
            inputIntent: "steer",
            text: command.feedback,
            attachments: [],
            createdBy: feedbackAuthor,
            creationSource: "server",
          },
        });
      }
      yield* emitEvent({
        type: "runtime-request.updated",
        threadId: command.threadId,
        ...(requestNode?.runId == null ? {} : { runId: requestNode.runId }),
        nodeId: runtimeRequest.nodeId,
        ...(providerSession === undefined
          ? {}
          : {
              driver: providerSession.driver,
              providerInstanceId: providerSession.providerInstanceId,
            }),
        occurredAt: now,
        payload: resolvedRequest,
      });
      if (requestNode !== undefined) {
        yield* emitEvent({
          type: "node.updated",
          threadId: command.threadId,
          ...(requestNode.runId === null ? {} : { runId: requestNode.runId }),
          nodeId: requestNode.id,
          ...(providerSession === undefined
            ? {}
            : {
                driver: providerSession.driver,
                providerInstanceId: providerSession.providerInstanceId,
              }),
          occurredAt: now,
          payload: {
            ...requestNode,
            status: resolvedNodeStatus,
            completedAt: now,
          },
        });
      }

      if (approvalTurnItem !== undefined) {
        yield* emitEvent({
          type: "turn-item.updated",
          threadId: command.threadId,
          ...(approvalTurnItem.runId === null ? {} : { runId: approvalTurnItem.runId }),
          ...(approvalTurnItem.nodeId === null ? {} : { nodeId: approvalTurnItem.nodeId }),
          ...(providerSession === undefined
            ? {}
            : {
                driver: providerSession.driver,
                providerInstanceId: providerSession.providerInstanceId,
              }),
          occurredAt: now,
          payload: {
            ...approvalTurnItem,
            ...(approvalTurnItem.type === "user_input_request" && answers !== undefined
              ? {
                  questionAnswer: {
                    requestId: command.requestId,
                    answers,
                    attachmentsByQuestionId: command.attachmentsByQuestionId ?? {},
                    questionTextById: Object.fromEntries(
                      approvalTurnItem.questions.map((question) => [
                        question.id,
                        question.question,
                      ]),
                    ),
                  },
                }
              : {}),
            status: resolvedNodeStatus,
            completedAt: now,
            updatedAt: now,
          },
        });
      }
      if (runtimeRequest.responseCapability.type === "message") {
        if (resolvedNodeStatus === "cancelled") return;
        let dispatchMode: Extract<
          OrchestrationV2Command,
          { type: "message.dispatch" }
        >["dispatchMode"] = {
          type: "queue_after_active",
        };
        const {
          run: activeRun,
          providerThread: activeProviderThread,
          providerTurn: activeProviderTurn,
        } = yield* projectionStore
          .getRunningTurnContext(command.threadId)
          .pipe(mapDispatchError(command));
        if (activeRun && activeProviderTurn && activeProviderThread?.providerSessionId) {
          const activeSession = yield* providerSessions
            .get(activeProviderThread.providerSessionId)
            .pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestratorDispatchError({
                    commandId: command.commandId,
                    commandType: command.type,
                    cause,
                  }),
              ),
            );
          if (
            Option.isSome(activeSession) &&
            activeSession.value.providerSession.capabilities.turns.supportsActiveSteering
          ) {
            dispatchMode = { type: "steer_active", targetRunId: activeRun.id };
          }
        }
        const sourceRunId = approvalTurnItem?.runId ?? requestNode?.runId;
        const answer = {
          type: "message.dispatch" as const,
          ...(sourceRunId == null ? { demandId: null } : { demandSourceRunId: sourceRunId }),
          commandId: command.commandId,
          threadId: command.threadId,
          messageId: MessageId.make(`async-answer:${command.requestId}`),
          text: replies.join("\n\n"),
          attachments: Object.values(command.attachmentsByQuestionId ?? {}).flat(),
          createdBy: "user" as const,
          creationSource: "server" as const,
          dispatchMode,
        };
        yield* dispatchMessage(answer, events, effects);
        return yield* recordSubagentFollowup(answer, events).pipe(mapDispatchError(answer));
      }
      if (providerSessionId === null) return;
      if (runtimeRequest.kind === "user_input" && resolvedNodeStatus === "completed") {
        const thread = yield* projectionStore
          .getThread(command.threadId)
          .pipe(mapDispatchError(command));
        if (thread.snoozedUntil != null) {
          yield* emitEvent({
            type: "thread.unsnoozed",
            threadId: command.threadId,
            providerInstanceId: thread.providerInstanceId,
            occurredAt: now,
            payload: { ...thread, snoozedUntil: null, snoozedAt: null, updatedAt: now },
          });
        }
      }
      yield* Ref.update(effects, (existing) => [
        ...existing,
        {
          id: `effect:${command.commandId}:runtime-request.respond:${command.requestId}`,
          commandId: command.commandId,
          threadId: command.threadId,
          request: {
            type: "runtime-request.respond",
            providerSessionId,
            requestId: command.requestId,
            ...(command.decision === undefined ? {} : { decision: command.decision }),
            ...(command.feedback === undefined ? {} : { feedback: command.feedback }),
            ...(answers === undefined ? {} : { answers }),
          },
        } satisfies PendingOrchestrationEffectV2,
      ]);
    },
  );

  // Full access still lets a provider ask about its own protected checks. Nobody watches a
  // scheduled run to answer, and the wait would hold the run and the task's next occurrences.
  /**
   * Whether a scheduled task started the run, itself or through the delegated tasks above it. A
   * run a person started in a client is theirs, whatever started the work before it.
   */
  const startedBySchedule = Effect.fnUntraced(function* (
    projection: Pick<OrchestrationV2ThreadProjection, "thread" | "runs" | "messages">,
    run: OrchestrationV2Run,
  ) {
    let current = projection;
    let currentRun = run;
    while (true) {
      const source = continuationSource(currentRun, current);
      const origin = current.messages.find((message) => message.id === source.userMessageId);
      if (origin?.scheduledTaskId !== undefined) return true;
      if (origin?.creationSource === "web" || origin?.creationSource === "mobile") return false;
      const { lineage, forkedFrom } = current.thread;
      if (lineage.relationshipToParent !== "subagent" || lineage.parentThreadId === null) {
        return false;
      }
      // A chat that took follow-ups has a task per run; its first run's task is the one it forked from.
      const taskId =
        source.delegatedTaskId ?? (forkedFrom?.type === "node" ? forkedFrom.nodeId : undefined);
      if (taskId === undefined) return false;
      const parent = yield* projectionStore.getThreadRecords(
        lineage.parentThreadId,
        ["runs", "messages", "subagents"],
        { subagentIds: [taskId] },
      );
      const parentRunId = parent.subagents.find((task) => task.id === taskId)?.runId;
      const parentRun = parent.runs.find((candidate) => candidate.id === parentRunId);
      if (parentRun === undefined) return false;
      current = parent;
      currentRun = parentRun;
    }
  });

  const dispatchRuntimeRequestDeclineUnattended = Effect.fn(
    "Orchestrator.dispatchRuntimeRequestDeclineUnattended",
  )(function* (
    command: Extract<
      OrchestrationV2InternalCommand,
      { readonly type: "runtime-request.decline-unattended" }
    >,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
  ) {
    const { request, node } = yield* projectionStore
      .getRuntimeResponseContext(command.threadId, command.requestId)
      .pipe(mapDispatchError(command));
    if (
      request?.status !== "pending" ||
      request.responseCapability.type !== "live" ||
      !isProviderApprovalKind(request.kind) ||
      node?.runId == null
    ) {
      return;
    }
    const runId = node.runId;
    const projection = yield* projectionStore
      .getThreadRecords(command.threadId, ["runs", "messages"])
      .pipe(mapDispatchError(command));
    const run = projection.runs.find((candidate) => candidate.id === runId);
    if (projection.thread.runtimeMode !== "full-access" || run === undefined) return;
    if (!(yield* startedBySchedule(projection, run).pipe(mapDispatchError(command)))) return;
    yield* dispatchRuntimeRequestRespond(
      {
        type: "runtime-request.respond",
        commandId: command.commandId,
        threadId: command.threadId,
        requestId: command.requestId,
        decision: "decline",
        ...(request.responseCapability.supportsFeedback === true
          ? { feedback: UNATTENDED_DECLINE_FEEDBACK }
          : {}),
      },
      events,
      effects,
      "agent",
    );
  });

  /**
   * Respond resolves the request before delivery, and a failed delivery cannot
   * tell whether the provider is still waiting, so the answer stays recorded and
   * the timeline shows the failure instead of a run spinning with no question.
   */
  const dispatchRuntimeRequestDeliveryFail = Effect.fn(
    "Orchestrator.dispatchRuntimeRequestDeliveryFail",
  )(function* (
    command: Extract<
      OrchestrationV2InternalCommand,
      { readonly type: "runtime-request.delivery.fail" }
    >,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    const thread = yield* projectionStore
      .getThread(command.threadId)
      .pipe(mapDispatchError(command));
    if (thread.deletedAt !== null) return;
    const node = (yield* projectionStore
      .getRuntimeResponseContext(command.threadId, command.requestId)
      .pipe(mapDispatchError(command))).node;
    if (node === undefined) return;
    const now = yield* DateTime.now;
    yield* emit(
      events,
      command,
    )({
      type: "turn-item.updated",
      threadId: command.threadId,
      ...(node.runId === null ? {} : { runId: node.runId }),
      nodeId: node.id,
      providerInstanceId: thread.providerInstanceId,
      occurredAt: now,
      payload: {
        id: TurnItemId.make(`turn-item:runtime-request-delivery-failure:${command.requestId}`),
        threadId: command.threadId,
        runId: node.runId,
        nodeId: node.id,
        providerThreadId: node.providerThreadId,
        providerTurnId: node.providerTurnId,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: yield* nextTurnItemOrdinal({ thread }),
        status: "failed",
        title: "Answer delivery not confirmed",
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "error",
        failure: {
          class: "transport_error",
          message: RUNTIME_REQUEST_DELIVERY_FAILED_MESSAGE,
          code: null,
          retryable: null,
        },
      },
    });
  });

  const dispatchThreadUserInputDismiss = Effect.fn("Orchestrator.dispatchThreadUserInputDismiss")(
    function* (
      command: Extract<OrchestrationV2Command, { readonly type: "thread.user-input.dismiss" }>,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
      effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
    ) {
      const request = yield* projectionStore
        .getRuntimeRequest(command.threadId, command.requestId)
        .pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
          ),
        );
      if (request === undefined || request.status !== "pending") {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "This question has already been answered.",
        });
      }
      if (request.kind !== "user_input" || request.responseCapability.type !== "message") {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "This question needs an answer. Answer it or stop the turn.",
        });
      }
      yield* dispatchRuntimeRequestRespond(
        {
          type: "runtime-request.respond",
          commandId: command.commandId,
          threadId: command.threadId,
          requestId: command.requestId,
          decision: "cancel",
        },
        events,
        effects,
      );
    },
  );

  const dispatchQueuedMessagePromoteToSteer = Effect.fn(
    "Orchestrator.dispatchQueuedMessagePromoteToSteer",
  )(function* (
    command: Extract<OrchestrationV2Command, { readonly type: "queued-message.promote-to-steer" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
  ) {
    const projection = yield* loadProjectionForCommand(
      command,
      [
        "runs",
        "nodes",
        "attempts",
        "messages",
        "providerThreads",
        "providerTurns",
        "providerSessions",
        "turnItems",
        "runtimeRequests",
        "subagents",
      ],
      // User messages measure a restart's model switch. Steering reads root and live nodes only.
      { turnItemTypes: ["user_message"], messageRoles: ["user"], omitSettledLeafNodes: true },
    );
    if (projection.thread.archivedAt !== null || projection.thread.deletedAt !== null) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Thread ${command.threadId} is not active.`,
      });
    }
    const queuedRun = projection.runs.find((candidate) => candidate.id === command.queuedRunId);
    if (queuedRun === undefined || queuedRun.status !== "queued") {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Queued run ${command.queuedRunId} is not queued.`,
      });
    }
    const queuedRootNode =
      queuedRun.rootNodeId === null
        ? undefined
        : projection.nodes.find((candidate) => candidate.id === queuedRun.rootNodeId);
    const queuedAttempt =
      queuedRun.activeAttemptId === null
        ? undefined
        : projection.attempts.find((candidate) => candidate.id === queuedRun.activeAttemptId);
    const queuedMessage = projection.messages.find(
      (candidate) => candidate.id === queuedRun.userMessageId,
    );
    if (
      queuedRootNode === undefined ||
      queuedAttempt === undefined ||
      queuedMessage === undefined
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Queued run ${queuedRun.id} is missing message or execution state.`,
      });
    }
    if (
      queuedMessage.delegatedCompletion !== undefined ||
      queuedMessage.notification !== undefined
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: "Automatic completion deliveries cannot be promoted to Steer.",
      });
    }

    const now = yield* DateTime.now;
    const emitEvent = emit(events, command);
    // A scheduled delivery steers on the thread's current pick, so /goal must suit that provider.
    const modelSelection = queuedRunModelSelection(projection, queuedRun);
    const parsedGoalCommand = parseGoalCommand(queuedMessage);
    const goalCommand =
      parsedGoalCommand === null ||
      (yield* goalDriverFor(command, modelSelection.instanceId)) === undefined
        ? null
        : parsedGoalCommand;
    const target = projection.runs.find((run) => run.id === command.targetRunId);
    if (target !== undefined && queuedRun.readOnlyGuestShare && !target.readOnlyGuestShare) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: "Read-only guest work must run in a separate read-only turn.",
      });
    }
    // Promoting an owner's own input can redirect it. Guests and automated work retain their source.
    const ownerMessage =
      typedByPersonInClient(queuedMessage) &&
      queuedMessage.context?.guest === undefined &&
      (queuedRun.demandId === undefined ||
        queuedRun.demandId === originalDemandId("message", command.threadId, queuedMessage.id));
    if (
      target !== undefined &&
      !ownerMessage &&
      !sameKnownDemand(queuedRun.demandId, target.demandId)
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: "This message has a different accounting owner and must run as a separate turn.",
      });
    }
    const targetMessage = projection.messages.find(
      (message) => message.id === target?.userMessageId,
    );
    // A compacting turn cannot take steering input, so steering skips the compaction instead.
    if (
      target !== undefined &&
      targetMessage !== undefined &&
      isCompactionCommandMessage(targetMessage)
    ) {
      if (goalCommand !== null) {
        yield* ensureGoalCommandSupported(command, queuedMessage, modelSelection.instanceId);
      }
      yield* emitEvent({
        type: "run.updated",
        threadId: command.threadId,
        runId: queuedRun.id,
        nodeId: queuedRootNode.id,
        providerInstanceId: queuedRun.providerInstanceId,
        occurredAt: now,
        payload: { ...queuedRun, queuePosition: 1 },
      });
      const stops =
        isLiveRun(target) && !(yield* stopReachedRun(command, command.threadId, target.id));
      return yield* stopRunForQueuedCommand({
        command,
        events,
        effects,
        projection,
        queuedRunId: queuedRun.id,
        targetRunId: stops ? target.id : undefined,
        reason: "Skipped compaction to send a queued message",
        now,
      });
    }
    // Skipping compaction starts the message as its own turn; steering would join the current one.
    if (queuedRun.freshContext === true) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: "A message that starts a fresh session can't steer the current turn.",
      });
    }
    // Steering joins a turn that was not asked for this message's result, so it would be lost.
    if (queuedRun.outputSchema !== undefined) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: "A message that asks for a result can't steer the current turn.",
      });
    }
    // A steered command replaces the turn's task, so promoting one only moves it first.
    if (goalCommand !== null || isSlashCommand(queuedMessage)) {
      if (goalCommand !== null) {
        yield* ensureGoalCommandSupported(command, queuedMessage, modelSelection.instanceId);
      }
      const goal = projection.providerThreads.find(
        (candidate) => candidate.id === target?.providerThreadId,
      )?.goal;
      yield* emitEvent({
        type: "run.updated",
        threadId: command.threadId,
        runId: queuedRun.id,
        nodeId: queuedRootNode.id,
        providerInstanceId: queuedRun.providerInstanceId,
        occurredAt: now,
        payload: { ...queuedRun, queuePosition: 1 },
      });
      const stops =
        goalCommand !== null &&
        target !== undefined &&
        isLiveRun(target) &&
        goalCommandStopsActiveRun(goalCommand, goal?.status ?? null) &&
        (targetMessage === undefined || !isNativeMaintenanceCommand(targetMessage)) &&
        !(yield* stopReachedRun(command, command.threadId, target.id));
      return yield* stopRunForQueuedCommand({
        command,
        events,
        effects,
        projection,
        queuedRunId: queuedRun.id,
        targetRunId: stops ? target.id : undefined,
        reason: "Stopped to apply /goal",
        now,
      });
    }
    if (
      (target?.status === "preparing" ||
        target?.status === "starting" ||
        (target?.status === "running" &&
          !projection.providerTurns.some(
            (turn) => turn.runAttemptId === target.activeAttemptId && turn.status === "running",
          ))) &&
      !(yield* stopReachedRun(command, command.threadId, target.id))
    ) {
      if (yield* limitForbidsParkedSteer) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "The current turn is not running yet. Try again once it is.",
        });
      }
      yield* ensureSteeringMessage(command, queuedMessage);
      const adapter = yield* providerAdapters
        .get(target.providerInstanceId)
        .pipe(mapDispatchError(command));
      const capabilities = yield* adapter.getCapabilities().pipe(mapDispatchError(command));
      yield* commandPolicy
        .decideSteeringExecution({
          commandId: command.commandId,
          threadId: command.threadId,
          providerInstanceId: target.providerInstanceId,
          capabilities,
        })
        .pipe(mapDispatchError(command));
      yield* emitEvent({
        type: "run.updated",
        threadId: command.threadId,
        runId: queuedRun.id,
        nodeId: queuedRootNode.id,
        providerInstanceId: queuedRun.providerInstanceId,
        occurredAt: now,
        payload: { ...queuedRun, steerWhenReadyRunId: target.id },
      });
      return;
    }
    yield* emitEvent({
      type: "run.updated",
      threadId: command.threadId,
      runId: queuedRun.id,
      nodeId: queuedRootNode.id,
      providerInstanceId: queuedRun.providerInstanceId,
      occurredAt: now,
      payload: {
        ...queuedRun,
        status: "cancelled",
        queuePosition: null,
        completedAt: now,
      },
    });
    yield* emitEvent({
      type: "run-attempt.updated",
      threadId: command.threadId,
      runId: queuedRun.id,
      nodeId: queuedRootNode.id,
      providerInstanceId: queuedRun.providerInstanceId,
      occurredAt: now,
      payload: {
        ...queuedAttempt,
        status: "cancelled",
        completedAt: now,
      },
    });
    yield* emitEvent({
      type: "node.updated",
      threadId: command.threadId,
      runId: queuedRun.id,
      nodeId: queuedRootNode.id,
      providerInstanceId: queuedRun.providerInstanceId,
      occurredAt: now,
      payload: {
        ...queuedRootNode,
        status: "cancelled",
        completedAt: now,
      },
    });

    yield* dispatchSteerIntoRun({
      command,
      events,
      effects,
      projection,
      modelSelection,
      targetRunId: command.targetRunId,
      messageId: queuedMessage.id,
      text: queuedMessage.text,
      attachments: queuedMessage.attachments,
      ...(queuedMessage.context ? { context: queuedMessage.context } : {}),
      createdBy: queuedMessage.createdBy,
      creationSource: queuedMessage.creationSource,
      ...(queuedMessage.scheduledTaskId === undefined
        ? {}
        : { scheduledTaskId: queuedMessage.scheduledTaskId }),
      ...(queuedMessage.senderThreadId === undefined
        ? {}
        : { senderThreadId: queuedMessage.senderThreadId }),
      ...(queuedMessage.linkedSender === undefined
        ? {}
        : { linkedSender: queuedMessage.linkedSender }),
      ...(queuedMessage.idleCompaction === undefined
        ? {}
        : { idleCompaction: queuedMessage.idleCompaction }),
      ...(isRecoveryRun(queuedRun, projection) ? { recoveryOrigin: true as const } : {}),
      forceRestart: false,
      restartReason: "steering_restart",
    });
  });

  const dispatchQueuedRunReorder = Effect.fn("Orchestrator.dispatchQueuedRunReorder")(function* (
    command: Extract<OrchestrationV2Command, { readonly type: "queued-run.reorder" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    const projection = yield* loadProjectionForCommand(command, ["runs", "messages"], {
      messageRoles: ["user"],
    });
    const queuedRuns = queuedRunsInDeliveryOrder(projection);
    const moving = queuedRuns.find((run) => run.id === command.runId);
    if (moving === undefined) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Run ${command.runId} is not queued.`,
      });
    }
    const movingMessage = projection.messages.find(
      (candidate) => candidate.id === moving.userMessageId,
    );
    if (
      movingMessage?.delegatedCompletion !== undefined ||
      movingMessage?.notification !== undefined
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: "Automatic completion deliveries cannot be reordered.",
      });
    }
    const automaticRuns = queuedRuns.filter((run) => isAutomaticCompletionRun(projection, run));
    if (
      command.beforeRunId !== null &&
      automaticRuns.some((run) => run.id === command.beforeRunId)
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: "Queued messages cannot be reordered ahead of automatic completion delivery.",
      });
    }
    const reorderableRuns = queuedRuns.filter((run) => !isAutomaticCompletionRun(projection, run));
    const withoutMoving = reorderableRuns.filter((run) => run.id !== command.runId);
    const beforeIndex =
      command.beforeRunId === null
        ? withoutMoving.length
        : withoutMoving.findIndex((run) => run.id === command.beforeRunId);
    if (beforeIndex === -1) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Queue target ${command.beforeRunId} is not queued.`,
      });
    }
    const reordered = [
      ...automaticRuns,
      ...withoutMoving.slice(0, beforeIndex),
      moving,
      ...withoutMoving.slice(beforeIndex),
    ];
    const now = yield* DateTime.now;
    const emitEvent = emit(events, command);
    yield* Effect.forEach(
      reordered,
      (run, index) =>
        Effect.gen(function* () {
          const queuePosition = index + 1;
          if (run.queuePosition === queuePosition) {
            return;
          }
          yield* emitEvent({
            type: "run.updated",
            threadId: command.threadId,
            runId: run.id,
            ...(run.rootNodeId === null ? {} : { nodeId: run.rootNodeId }),
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: {
              ...run,
              queuePosition,
            },
          });
        }),
      { concurrency: 1 },
    );
  });

  const dispatchQueuedRunCancel = Effect.fn("Orchestrator.dispatchQueuedRunCancel")(function* (
    command: Extract<OrchestrationV2Command, { readonly type: "queued-run.cancel" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    // Settling disposes a cancelled wake's whole cohort, so a sibling's late result cannot unsettle it.
    disposes: "wake" | "cohort" = "wake",
  ) {
    const projection = yield* loadProjectionForCommand(
      command,
      ["runs", "messages", "nodes", "attempts", "subagents", "turnItems"],
      // Cancelling reads the queued run's own message and root node, never a settled leaf.
      {
        turnItemTypes: [],
        messageRoles: ["user"],
        messageRunIds: [command.runId],
        omitSettledLeafNodes: true,
      },
    );
    const queuedRun = projection.runs.find((candidate) => candidate.id === command.runId);
    if (queuedRun === undefined || queuedRun.status !== "queued") {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Run ${command.runId} is not queued.`,
      });
    }
    const queuedMessage = projection.messages.find(
      (candidate) => candidate.id === queuedRun.userMessageId,
    );
    const now = yield* DateTime.now;
    if (queuedMessage?.delegatedCompletion !== undefined) {
      yield* disposeDelegatedCompletionCohort({
        command,
        events,
        projection,
        parentRunId: queuedMessage.delegatedCompletion.parentRunId,
        disposition: "disposed",
        now,
        cancelQueuedDelivery: false,
        ...(disposes === "wake"
          ? { interruptedWakeTaskIds: queuedMessage.delegatedCompletion.taskIds }
          : {}),
      });
    }
    yield* emitQueuedRunCancellation({
      command,
      events,
      projection,
      run: queuedRun,
      now,
    });
    const emitEvent = emit(events, command);
    const guest = queuedMessage?.context?.guest;
    if (guest !== undefined) {
      const thread = guestShareAfterCancelledSend(projection.thread, guest, now);
      if (thread !== projection.thread) {
        yield* emitEvent({
          type: "thread.guest-share-updated",
          threadId: command.threadId,
          providerInstanceId: thread.providerInstanceId,
          occurredAt: now,
          payload: thread,
        });
      }
      // A guest interacted with this thread, and a same-command settle would overwrite guestShare.
      return false;
    }
    if (command.settleIfUnstarted !== true) return false;
    const currentThread = projection.thread;
    const hasOtherNonCancelledRun = projection.runs.some(
      (run) => run.id !== queuedRun.id && run.status !== "cancelled",
    );
    const hasExecutedRun = projection.runs.some(
      (run) => run.startedAt !== null || (run.status !== "queued" && run.status !== "cancelled"),
    );
    const hasPendingSubagent = projection.subagents.some(
      (task) =>
        ["pending", "running", "waiting"].includes(task.status) ||
        (["completed", "failed", "cancelled", "interrupted"].includes(task.status) &&
          (task.completionDelivery?.state === "pending" ||
            task.completionDelivery?.state === "claimed")),
    );
    const hasPendingGuest = pendingGuestMessageCount(currentThread.guestShare) > 0;
    const hasWatchedPullRequest = (currentThread.pullRequests ?? []).some(
      (link) => link.watch !== undefined,
    );
    // Cheap checks first so long or non-qualifying threads never load extra messages or turn items.
    if (
      currentThread.archivedAt !== null ||
      currentThread.settledOverride !== null ||
      currentThread.pinnedAt != null ||
      currentThread.autoSettleDisabledAt != null ||
      currentThread.delegatedFrom != null ||
      currentThread.lineage.parentThreadId !== null ||
      currentThread.rollbackFailure != null ||
      hasOtherNonCancelledRun ||
      hasExecutedRun ||
      hasPendingSubagent ||
      hasPendingGuest ||
      hasWatchedPullRequest
    ) {
      return false;
    }
    const extra = yield* loadProjectionForCommand(
      command,
      ["messages", "turnItems", "runtimeRequests", "plans"],
      { messageRoles: ["user"] },
    );
    const hasPersonWrittenMessage = extra.messages.some((message) =>
      typedByPersonInClient(message),
    );
    const openingMessage = extra.messages.find((message) => message.idleCompaction === undefined);
    const startedByScheduledTask =
      openingMessage !== undefined &&
      (openingMessage.scheduledTaskId !== undefined ||
        openingMessage.id.startsWith("scheduled-task-message:"));
    const agentStarted = currentThread.launchedFrom !== undefined || startedByScheduledTask;
    if (!agentStarted || hasPersonWrittenMessage || extra.turnItems.length !== 0) {
      return false;
    }
    const hasPendingRuntimeRequest = extra.runtimeRequests.some(
      (request) => request.status === "pending",
    );
    const hasActiveProposedPlan = extra.plans.some(
      (plan) => plan.kind === "proposed_plan" && plan.status === "active",
    );
    return !hasPendingRuntimeRequest && !hasActiveProposedPlan;
  });

  const dispatchRunOutputSubmit = Effect.fn("Orchestrator.dispatchRunOutputSubmit")(function* (
    command: Extract<OrchestrationV2InternalCommand, { readonly type: "run.output.submit" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    const projection = yield* projectionStore
      .getThreadRecords(command.threadId, ["runs"])
      .pipe(mapDispatchError(command));
    const run = projection.runs.find((candidate) => candidate.id === command.runId);
    if (run?.outputSchema === undefined) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Run ${command.runId} was not asked for a result.`,
      });
    }
    // The service picks the active run, but the run can end before this command is its turn. A
    // turn that completed without its result still owes it, and a later turn may give it.
    const owes = run.status === "completed" && run.output === undefined;
    if (!isActiveRun(run) && !owes) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Run ${command.runId} is ${run.status} and takes no result.`,
      });
    }
    // A stopped run stays active until its provider settles; what it submits then is not kept.
    if (yield* stopReachedRun(command, command.threadId, run.id)) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Run ${command.runId} was stopped and takes no result.`,
      });
    }
    if (run.activeAttemptId !== command.attemptId) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Run ${command.runId} restarted while its result was checked. Submit it again.`,
      });
    }
    const now = yield* DateTime.now;
    yield* emit(
      events,
      command,
    )({
      type: "run.output-submitted",
      threadId: command.threadId,
      runId: run.id,
      ...(run.rootNodeId === null ? {} : { nodeId: run.rootNodeId }),
      providerInstanceId: run.providerInstanceId,
      occurredAt: now,
      payload: {
        runId: run.id,
        output: {
          value: command.value,
          submittedAt: DateTime.formatIso(now),
          ...(run.activeAttemptId === null ? {} : { attemptId: run.activeAttemptId }),
        },
      },
    });
  });

  const dispatchQueuedRunEdit = Effect.fn("Orchestrator.dispatchQueuedRunEdit")(function* (
    command: Extract<OrchestrationV2ServerCommand, { readonly type: "queued-run.edit" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
  ) {
    if (command.text.trim().length === 0) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Queued run ${command.runId} cannot be edited to an empty message.`,
      });
    }
    const projection = yield* loadProjectionForCommand(command, ["runs", "messages", "turnItems"], {
      turnItemTypes: ["user_message"],
      messageRoles: ["user"],
    });
    const queuedRun = projection.runs.find((candidate) => candidate.id === command.runId);
    if (queuedRun === undefined || queuedRun.status !== "queued") {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Run ${command.runId} is not queued.`,
      });
    }
    const queuedMessage = projection.messages.find(
      (candidate) => candidate.id === queuedRun.userMessageId,
    );
    if (queuedMessage === undefined) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Queued run ${queuedRun.id} has no user message.`,
      });
    }
    if (
      queuedMessage.delegatedCompletion !== undefined ||
      queuedMessage.notification !== undefined
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: "Automatic completion deliveries cannot be edited.",
      });
    }
    // The agent text and the shown text of a guest message must stay the guest's words.
    if (queuedMessage.context?.guest !== undefined) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: "A guest's message cannot be edited. Cancel it instead.",
      });
    }
    const editedSelection =
      command.modelSelection === undefined
        ? undefined
        : resolveStartedAutoSelection(projection, command.modelSelection);
    const modelSelection = editedSelection ?? queuedRunModelSelection(projection, queuedRun);
    yield* ensureGoalCommandSupported(
      command,
      { text: command.text, attachments: command.attachments ?? queuedMessage.attachments },
      modelSelection.instanceId,
    );
    const editProblem =
      queuedRun.outputSchema === undefined
        ? null
        : outputRequestProblem(queuedRun.outputSchema, {
            text: command.text,
            attachments: command.attachments ?? queuedMessage.attachments,
          });
    if (editProblem !== null) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: editProblem,
      });
    }
    const queuedTurnItem = projection.turnItems.find(
      (candidate) => candidate.type === "user_message" && candidate.messageId === queuedMessage.id,
    );

    const now = yield* DateTime.now;
    const emitEvent = emit(events, command);
    let updatedRun =
      editedSelection === undefined
        ? queuedRun
        : (() => {
            const clearsAutoRoute =
              queuedRun.autoRoute !== undefined &&
              (command.modelSelection?.quotaAwareAuto !== true ||
                !modelSelectionsEqual(queuedRun.autoRoute.selection, editedSelection));
            const { autoRoute: _superseded, ...baseRun } = queuedRun;
            return {
              ...(clearsAutoRoute ? baseRun : queuedRun),
              modelSelection: editedSelection,
              providerInstanceId: editedSelection.instanceId,
            };
          })();
    if (
      updatedRun.steerWhenReadyRunId !== undefined &&
      (isSlashCommand({
        text: command.text,
        attachments: command.attachments ?? queuedMessage.attachments,
      }) ||
        (yield* limitForbidsParkedSteer))
    ) {
      const { steerWhenReadyRunId: _, ...queued } = updatedRun;
      updatedRun = queued;
    }
    if (updatedRun !== queuedRun) {
      yield* emitEvent({
        type: "run.updated",
        threadId: command.threadId,
        runId: queuedRun.id,
        ...(queuedRun.rootNodeId === null ? {} : { nodeId: queuedRun.rootNodeId }),
        providerInstanceId: updatedRun.providerInstanceId,
        occurredAt: now,
        payload: updatedRun,
      });
    }
    const editedAttachments =
      command.attachments === undefined ? {} : { attachments: command.attachments };
    const { followsThreadSelection: _followsThreadSelection, ...pinnedMessage } = queuedMessage;
    const editor = command.editedBy ?? {};
    yield* emitEvent({
      type: "message.updated",
      threadId: command.threadId,
      runId: queuedRun.id,
      ...(queuedRun.rootNodeId === null ? {} : { nodeId: queuedRun.rootNodeId }),
      providerInstanceId: queuedRun.providerInstanceId,
      occurredAt: now,
      payload: withoutGuestAttribution({
        ...(command.modelSelection === undefined ? queuedMessage : pinnedMessage),
        text: command.text,
        ...editedAttachments,
        ...(command.context ? { context: command.context } : {}),
        ...editor,
        updatedAt: now,
      }),
    });
    if (queuedTurnItem !== undefined && queuedTurnItem.type === "user_message") {
      yield* emitEvent({
        type: "turn-item.updated",
        threadId: command.threadId,
        runId: queuedRun.id,
        ...(queuedRun.rootNodeId === null ? {} : { nodeId: queuedRun.rootNodeId }),
        providerInstanceId: queuedRun.providerInstanceId,
        occurredAt: now,
        payload: withoutGuestAttribution({
          ...queuedTurnItem,
          text: command.text,
          ...editedAttachments,
          ...(command.context ? { context: command.context } : {}),
          ...editor,
          updatedAt: now,
        }),
      });
    }
    // Thread deletion only cleans files the thread still references.
    const keptAttachmentIds = new Set(
      (command.attachments ?? queuedMessage.attachments).map((attachment) => attachment.id),
    );
    const droppedAttachmentIds = queuedMessage.attachments
      .map((attachment) => attachment.id)
      .filter((id) => !keptAttachmentIds.has(id));
    if (droppedAttachmentIds.length > 0) {
      yield* Ref.update(effects, (existing) => [
        ...existing,
        {
          id: `effect:${command.commandId}:attachment.cleanup`,
          commandId: command.commandId,
          threadId: command.threadId,
          request: {
            type: "attachment.cleanup",
            attachmentIds: droppedAttachmentIds,
            skipReferenced: true,
          },
        } satisfies PendingOrchestrationEffectV2,
      ]);
    }
  });

  const subagentCount = (threadId: ThreadId) =>
    projectionStore
      .getSubagentCount(threadId)
      .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));

  /**
   * A review task's round in its parent thread. Reviewers started before the latest round has a
   * completed review join it; a new part (the change re-planned or split) starts at round 1, and
   * reviewers of that part named with the same reason before it is answered join it.
   */
  const reviewRound = Effect.fn("orchestrationV2.reviewRound")(function* (command: {
    readonly commandId: CommandId;
    readonly parentThreadId: ThreadId;
    readonly review?: OrchestrationV2DelegatedReviewRequest | undefined;
  }) {
    if (command.review === undefined) return undefined;
    const threadId = command.parentThreadId;
    const latest = yield* projectionStore
      .getLatestReviewRound(threadId)
      .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
    const reason = command.review.newPartReason;
    const joins =
      latest !== null &&
      !latest.answered &&
      (reason === undefined || (latest.round === 1 && latest.newPartReason === reason));
    const place =
      latest === null
        ? { part: 1, round: 1 }
        : joins
          ? { part: latest.part, round: latest.round }
          : reason === undefined
            ? { part: latest.part, round: latest.round + 1 }
            : { part: latest.part + 1, round: 1 };
    if (latest !== null && place.round > DELEGATED_REVIEW_ROUND_LIMIT) {
      return yield* new OrchestratorReviewRoundLimitError({
        commandId: command.commandId,
        threadId,
        part: latest.part,
        rounds: latest.round,
      });
    }
    return {
      ...place,
      ...(reason === undefined ? {} : { newPartReason: reason }),
      ...(command.review.head === undefined ? {} : { head: command.review.head }),
      ...(command.review.worktree === undefined ? {} : { worktree: command.review.worktree }),
      ...(command.review.pushWatch === undefined ? {} : { pushWatch: command.review.pushWatch }),
    };
  });

  const loadProjectionForCommand = <K extends ProjectionRecordField>(
    command: OrchestrationV2ServerCommand,
    fields: ReadonlyArray<K>,
    filter?: ProjectionRecordFilter,
  ) =>
    projectionStore
      .getThreadRecords(commandThreadId(command), fields, filter)
      .pipe(
        Effect.mapError(
          (cause) => new OrchestratorProjectionError({ threadId: commandThreadId(command), cause }),
        ),
      );

  /**
   * Splits queued runs into automatic ones (from agents, scheduled tasks, notifications and
   * delegated results) and messages a person sent.
   */
  const partitionQueuedRuns = Effect.fn("orchestrationV2.partitionQueuedRuns")(function* (
    command: OrchestrationV2Command,
    runs: ReadonlyArray<OrchestrationV2Run>,
  ) {
    const queued = runs.filter((run) => run.status === "queued");
    const { messages } =
      queued.length === 0
        ? { messages: [] }
        : yield* loadProjectionForCommand(command, ["messages"], {
            messageIds: queued.map((run) => run.userMessageId),
          });
    const automaticMessageIds = new Set(
      messages
        .filter(
          (message) =>
            message.role === "user" &&
            (message.createdBy !== "user" ||
              message.scheduledTaskId !== undefined ||
              message.notification !== undefined ||
              message.delegatedCompletion !== undefined),
        )
        .map((message) => message.id),
    );
    return {
      automatic: queued.filter((run) => automaticMessageIds.has(run.userMessageId)),
      sent: queued.filter((run) => !automaticMessageIds.has(run.userMessageId)),
    };
  });

  const preparedRunState = (
    command: Extract<
      OrchestrationV2Command,
      {
        readonly type:
          | "prepared-run.release"
          | "prepared-run.progress"
          | "prepared-run.fail"
          | "prepared-run.retry";
      }
    >,
    projection: Pick<
      OrchestrationV2ThreadProjection,
      "runs" | "attempts" | "nodes" | "providerThreads" | "turnItems"
    >,
  ) => {
    const run = projection.runs.find((candidate) => candidate.id === command.runId);
    const attempt = projection.attempts.find((candidate) => candidate.id === run?.activeAttemptId);
    const rootNode = projection.nodes.find((candidate) => candidate.id === run?.rootNodeId);
    const providerThread = projection.providerThreads.find(
      (candidate) => candidate.id === run?.providerThreadId,
    );
    const preparationItem = projection.turnItems.find(
      (
        candidate,
      ): candidate is Extract<OrchestrationV2TurnItem, { readonly type: "command_execution" }> =>
        candidate.runId === command.runId &&
        candidate.type === "command_execution" &&
        candidate.input === WORKSPACE_PREPARATION_INPUT,
    );
    if (
      run?.status !== (command.type === "prepared-run.retry" ? "failed" : "preparing") ||
      attempt === undefined ||
      rootNode === undefined ||
      providerThread === undefined ||
      preparationItem === undefined
    ) {
      return null;
    }
    return { run, attempt, rootNode, providerThread, preparationItem } as const;
  };

  const dispatchPreparedRunProgress = Effect.fn("Orchestrator.dispatchPreparedRunProgress")(
    function* (
      command: Extract<OrchestrationV2Command, { readonly type: "prepared-run.progress" }>,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    ) {
      const projection = yield* loadProjectionForCommand(
        command,
        ["runs", "attempts", "nodes", "providerThreads", "turnItems"],
        { turnItemTypes: ["command_execution"], turnItemRunId: command.runId },
      );
      const state = preparedRunState(command, projection);
      if (state === null) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Run ${command.runId} is not awaiting workspace preparation.`,
        });
      }
      const now = yield* DateTime.now;
      yield* emit(
        events,
        command,
      )({
        type: "turn-item.updated",
        threadId: command.threadId,
        runId: state.run.id,
        nodeId: state.rootNode.id,
        providerInstanceId: state.run.providerInstanceId,
        occurredAt: now,
        payload: {
          ...state.preparationItem,
          title: command.phase === "worktree" ? "Preparing worktree" : "Starting setup script",
          updatedAt: now,
        },
      });
    },
  );

  const dispatchPreparedRunRelease = Effect.fn("Orchestrator.dispatchPreparedRunRelease")(
    function* (
      command: Extract<OrchestrationV2Command, { readonly type: "prepared-run.release" }>,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
      effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
    ) {
      const projection = yield* loadProjectionForCommand(
        command,
        ["runs", "attempts", "nodes", "providerThreads", "turnItems"],
        { turnItemTypes: ["command_execution"], turnItemRunId: command.runId },
      );
      const state = preparedRunState(command, projection);
      if (state === null) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Run ${command.runId} is not awaiting workspace preparation.`,
        });
      }
      const now = yield* DateTime.now;
      const resolvedRuntimePolicy = yield* runtimePolicy
        .resolve({ thread: projection.thread, modelSelection: state.run.modelSelection })
        .pipe(mapDispatchError(command));
      const checkpointScope = yield* checkpointService
        .prepareRootRunScope({
          threadId: command.threadId,
          runId: state.run.id,
          rootNodeId: state.rootNode.id,
          providerThreadId: state.providerThread.id,
          cwd: resolvedRuntimePolicy.cwd ?? projection.thread.worktreePath ?? process.cwd(),
          createdAt: now,
        })
        .pipe(mapDispatchError(command));
      const emitEvent = emit(events, command);
      yield* emitEvent({
        type: "checkpoint-scope.created",
        threadId: command.threadId,
        runId: state.run.id,
        nodeId: state.rootNode.id,
        providerInstanceId: state.run.providerInstanceId,
        occurredAt: now,
        payload: checkpointScope,
      });
      yield* emitEvent({
        type: "node.updated",
        threadId: command.threadId,
        runId: state.run.id,
        nodeId: state.rootNode.id,
        providerInstanceId: state.run.providerInstanceId,
        occurredAt: now,
        payload: { ...state.rootNode, checkpointScopeId: checkpointScope.id },
      });
      yield* emitEvent({
        type: "turn-item.updated",
        threadId: command.threadId,
        runId: state.run.id,
        nodeId: state.rootNode.id,
        providerInstanceId: state.run.providerInstanceId,
        occurredAt: now,
        payload: {
          ...state.preparationItem,
          status: "completed",
          title: "Workspace ready",
          output: "Workspace preparation completed.",
          exitCode: 0,
          completedAt: now,
          updatedAt: now,
        },
      });
      yield* emitEvent({
        type: "run.updated",
        threadId: command.threadId,
        runId: state.run.id,
        nodeId: state.rootNode.id,
        providerInstanceId: state.run.providerInstanceId,
        occurredAt: now,
        payload: { ...state.run, status: "starting" },
      });
      // A run waiting for memory keeps its ready workspace and starts once its turn comes.
      if (!orchestrationV2RunAwaitsMemory(state.run)) {
        yield* addRunStartEffect(command, { id: state.run.id, status: "starting" }, effects);
      }
    },
  );

  const dispatchPreparedRunFail = Effect.fn("Orchestrator.dispatchPreparedRunFail")(function* (
    command: Extract<OrchestrationV2Command, { readonly type: "prepared-run.fail" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    const projection = yield* loadProjectionForCommand(
      command,
      ["runs", "attempts", "nodes", "providerThreads", "turnItems"],
      { turnItemTypes: ["command_execution"], turnItemRunId: command.runId },
    );
    const state = preparedRunState(command, projection);
    if (state === null) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Run ${command.runId} is not awaiting workspace preparation.`,
      });
    }
    const now = yield* DateTime.now;
    const emitEvent = emit(events, command);
    yield* emitEvent({
      type: "run-attempt.updated",
      threadId: command.threadId,
      runId: state.run.id,
      nodeId: state.rootNode.id,
      providerInstanceId: state.run.providerInstanceId,
      occurredAt: now,
      payload: { ...state.attempt, status: "failed", completedAt: now },
    });
    yield* emitEvent({
      type: "node.updated",
      threadId: command.threadId,
      runId: state.run.id,
      nodeId: state.rootNode.id,
      providerInstanceId: state.run.providerInstanceId,
      occurredAt: now,
      payload: { ...state.rootNode, status: "failed", completedAt: now },
    });
    yield* emitEvent({
      type: "turn-item.updated",
      threadId: command.threadId,
      runId: state.run.id,
      nodeId: state.rootNode.id,
      providerInstanceId: state.run.providerInstanceId,
      occurredAt: now,
      payload: {
        ...state.preparationItem,
        status: "failed",
        title: "Workspace preparation failed",
        output: command.failure.message,
        exitCode: 1,
        completedAt: now,
        updatedAt: now,
      },
    });
    yield* emitEvent({
      type: "turn-item.updated",
      threadId: command.threadId,
      runId: state.run.id,
      nodeId: state.rootNode.id,
      providerInstanceId: state.run.providerInstanceId,
      occurredAt: now,
      payload: {
        id: idAllocator.derive.turnItemFromProviderItem({
          driver: state.providerThread.driver,
          nativeItemId: `workspace-preparation-failure:${state.run.id}`,
        }),
        threadId: command.threadId,
        runId: state.run.id,
        nodeId: state.rootNode.id,
        providerThreadId: state.providerThread.id,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: yield* nextTurnItemOrdinal(projection),
        status: "failed",
        title: "Workspace preparation failed",
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "error",
        failure: {
          ...command.failure,
          code: ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
        },
      },
    });
    yield* emitEvent({
      type: "run.updated",
      threadId: command.threadId,
      runId: state.run.id,
      nodeId: state.rootNode.id,
      providerInstanceId: state.run.providerInstanceId,
      occurredAt: now,
      payload: { ...state.run, status: "failed", completedAt: now },
    });
  });

  const cutByRestart = (
    run: OrchestrationV2Run,
    turnItems: ReadonlyArray<Pick<OrchestrationV2TurnItem, "id">>,
  ) => {
    const noticeId = idAllocator.derive.runSignalTurnItem({
      runId: run.id,
      signal: "server-recovery",
    });
    return turnItems.some((item) => item.id === noticeId);
  };

  /** Starts a run from where it stands: its workspace preparation, or its provider turn. */
  const addRunStartEffect = (
    command: { readonly commandId: CommandId; readonly threadId: ThreadId },
    run: Pick<OrchestrationV2Run, "id" | "status">,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
  ) => {
    const request =
      run.status === "preparing"
        ? ({ type: "workspace.prepare", runId: run.id } as const)
        : ({ type: "provider-turn.start", runId: run.id } as const);
    return Ref.update(effects, (existing) => [
      ...existing,
      {
        id: `effect:${command.commandId}:${request.type}:${run.id}`,
        commandId: command.commandId,
        threadId: command.threadId,
        request,
      } satisfies PendingOrchestrationEffectV2,
    ]);
  };

  /** An automatic start's turn has come: it starts now, and stays marked as admitted until it runs. */
  const startMemoryHeldRun = Effect.fn("Orchestrator.startMemoryHeldRun")(function* (
    command: Extract<
      OrchestrationV2ServerCommand,
      { readonly type: "run.memory-admit" | "message.dispatch" }
    >,
    run: OrchestrationV2Run,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
  ) {
    const now = yield* DateTime.now;
    const admitted: OrchestrationV2Run = {
      ...run,
      memoryAdmission: { waitingSince: run.memoryAdmission?.waitingSince ?? now, admittedAt: now },
    };
    yield* emit(
      events,
      command,
    )<RunUpdatedEvent>({
      type: "run.updated",
      threadId: command.threadId,
      runId: run.id,
      providerInstanceId: run.providerInstanceId,
      occurredAt: now,
      payload: admitted,
    });
    yield* addRunStartEffect(command, admitted, effects);
  });

  const dispatchRunMemoryAdmit = Effect.fn("Orchestrator.dispatchRunMemoryAdmit")(function* (
    command: Extract<OrchestrationV2ServerCommand, { readonly type: "run.memory-admit" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
  ) {
    const { runs } = yield* loadProjectionForCommand(command, ["runs"], {
      runIds: [command.runId],
    });
    if (yield* isUpdateDraining) return;
    const run = runs.find((candidate) => candidate.id === command.runId);
    // A person's message or Stop may have got to it first.
    if (run === undefined || !orchestrationV2RunAwaitsMemory(run)) return;
    yield* startMemoryHeldRun(command, run, events, effects);
  });

  /**
   * Lets the repo-cap queue wake one held send. Failure or missing-worktree holds take over here;
   * if a restart-cut run is still waiting to revive, it revives first under the admitted slot and
   * lifts queueHeldByRepoCap on the held sends so they follow in order; otherwise
   * startNextQueuedRun lifts queueHeldByRepoCap atomically under tryAdmitStartRef.
   */
  const dispatchRunRepoCapAdmit = Effect.fn("Orchestrator.dispatchRunRepoCapAdmit")(function* (
    command: Extract<OrchestrationV2ServerCommand, { readonly type: "run.repo-cap-admit" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
  ): Effect.fn.Return<"admit" | "draining" | "busy" | "skip", OrchestratorV2Error> {
    if (yield* isUpdateDraining) return "draining";
    const projection = yield* readCommandProjection(command.threadId);
    const run = projection.runs.find((candidate) => candidate.id === command.runId);
    // A person's Send or Stop, or a delete, may have got to it first.
    if (run === undefined || run.status !== "queued" || run.queueHeldByRepoCap !== true) {
      return "skip";
    }
    if (projection.thread.archivedAt !== null || projection.thread.deletedAt !== null) {
      return "skip";
    }
    // A concurrent run already owns this thread's slot; its completion will wake the queue.
    if (projection.runs.some(isActiveRun)) {
      return "busy";
    }
    const repoCapHeld = projection.runs.filter(
      (candidate) => candidate.status === "queued" && candidate.queueHeldByRepoCap === true,
    );
    const latest = latestExecutedRun(projection.runs);
    const unsettledFailure =
      latest !== null &&
      latest.status === "failed" &&
      !matchesSettledFailure(lastSettledFailureRunByThread.get(command.threadId), latest) &&
      repoCapHeld.some((candidate) => runPredatedOrAccompanied(candidate, latest));
    const takeover = worktreeSetupPending(projection)
      ? { owner: undefined }
      : unsettledFailure
        ? yield* repoCapHoldTakeover(projection, latest, repoCapHeld).pipe(
            mapDispatchError(command),
          )
        : undefined;
    if (takeover !== undefined) {
      const now = yield* DateTime.now;
      for (const heldRun of repoCapHeld) {
        yield* emit(
          events,
          command,
        )<RunUpdatedEvent>({
          type: "run.updated",
          threadId: command.threadId,
          runId: heldRun.id,
          providerInstanceId: heldRun.providerInstanceId,
          occurredAt: now,
          payload: withFailureQueueHold(heldRun, takeover.owner),
        });
      }
      return "skip";
    }
    if (isRuntimeModeAbove(projection.thread.runtimeMode, runtimeModeCeiling?.maxRuntimeMode)) {
      return "skip";
    }
    if (
      yield* reviveLatestRestartCutRun(
        command,
        { runs: projection.runs, waitsForMemory: true },
        events,
        effects,
      )
    ) {
      const now = yield* DateTime.now;
      for (const heldRun of repoCapHeld) {
        yield* emit(
          events,
          command,
        )<RunUpdatedEvent>({
          type: "run.updated",
          threadId: command.threadId,
          runId: heldRun.id,
          providerInstanceId: heldRun.providerInstanceId,
          occurredAt: now,
          payload: withQueueHold(heldRun, false),
        });
      }
      return "skip";
    }
    return "admit";
  });

  const dispatchRunMemoryWait = Effect.fn("Orchestrator.dispatchRunMemoryWait")(function* (
    command: Extract<OrchestrationV2ServerCommand, { readonly type: "run.memory-wait" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    const projection = yield* loadProjectionForCommand(command, ["runs", "turnItems"], {
      runIds: [command.runId],
      turnItemRunIds: [command.runId],
      turnItemTypes: ["system_notice"],
    });
    const run = projection.runs.find((candidate) => candidate.id === command.runId);
    if (run === undefined || run.rootNodeId === null || !orchestrationV2RunAwaitsMemory(run))
      return;
    // One notice per wait: the run's latest notice already says it.
    const latestNotice = projection.turnItems
      .filter((item) => item.runId === run.id)
      .reduce<OrchestrationV2TurnItem | undefined>(
        (latest, item) => (latest === undefined || item.ordinal > latest.ordinal ? item : latest),
        undefined,
      );
    if (latestNotice !== undefined && isMemoryWaitNoticeId(latestNotice.id)) return;
    const now = yield* DateTime.now;
    yield* emit(
      events,
      command,
    )({
      type: "turn-item.updated",
      threadId: command.threadId,
      runId: run.id,
      nodeId: run.rootNodeId,
      providerInstanceId: run.providerInstanceId,
      occurredAt: now,
      payload: {
        id: memoryWaitNoticeId(run.id, now),
        type: "system_notice",
        threadId: command.threadId,
        runId: run.id,
        nodeId: run.rootNodeId,
        providerThreadId: run.providerThreadId,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: yield* nextTurnItemOrdinal(projection),
        status: "completed",
        title: "Waiting for memory",
        message: `This automatic start is waiting for free memory: ${command.shortage}. It starts by itself once there is room, one chat at a time. Send a message to start it now.`,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
      },
    });
  });

  // The provider never saw the message, so the run itself starts again: same message, model and
  // workspace (prepared again if that never finished), and the person's timeline gains no copy of
  // their message. Returns why it cannot, changing nothing then.
  // The run starts over: its attempt and root node go back to pending, then it prepares or starts.
  const rerunFromStart = Effect.fn("Orchestrator.rerunFromStart")(function* (
    command: RevivingCommand,
    rerun: {
      readonly run: OrchestrationV2Run;
      readonly attempt: OrchestrationV2RunAttempt;
      readonly rootNode: OrchestrationV2ExecutionNode;
      readonly status: "preparing" | "starting";
      readonly at: DateTime.Utc;
      // Only a start a person makes, or one asked for by hand, skips the memory admission.
      readonly waitsForMemory: boolean;
    },
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
  ) {
    const { run, attempt, rootNode, status, waitsForMemory } = rerun;
    const emitEvent = emit(events, command);
    const scope = {
      threadId: command.threadId,
      runId: run.id,
      nodeId: rootNode.id,
      providerInstanceId: run.providerInstanceId,
      occurredAt: rerun.at,
    };
    yield* emitEvent({
      ...scope,
      type: "run-attempt.updated",
      payload: { ...attempt, status: "pending", startedAt: null, completedAt: null },
    });
    yield* emitEvent({
      ...scope,
      type: "node.updated",
      payload: { ...rootNode, status: "pending", startedAt: null, completedAt: null },
    });
    const rerunRun: OrchestrationV2Run = {
      ...(waitsForMemory ? waitingForMemoryAgain(run, rerun.at) : withoutMemoryAdmission(run)),
      status,
      queuePosition: null,
      startedAt: null,
      completedAt: null,
    };
    yield* emitEvent<RunUpdatedEvent>({
      ...scope,
      type: "run.updated",
      payload: rerunRun,
      reopensTerminalRun: true,
    });
    if (!waitsForMemory) yield* addRunStartEffect(command, rerunRun, effects);
  });

  const reviveRestartCutRun = Effect.fn("Orchestrator.reviveRestartCutRun")(function* (
    command: RevivingCommand,
    projection: RerunProjection,
    revival: { readonly run: OrchestrationV2Run; readonly waitsForMemory: boolean },
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
  ) {
    const { run, waitsForMemory } = revival;
    const attempt = projection.attempts.find((candidate) => candidate.id === run.activeAttemptId);
    const rootNode = projection.nodes.find((candidate) => candidate.id === run.rootNodeId);
    const runItems = projection.turnItems.filter((item) => item.runId === run.id);
    const preparationItem = runItems.find(
      (
        candidate,
      ): candidate is Extract<OrchestrationV2TurnItem, { readonly type: "command_execution" }> =>
        candidate.type === "command_execution" && candidate.input === WORKSPACE_PREPARATION_INPUT,
    );
    const prepare =
      run.workspacePreparation !== undefined &&
      preparationItem !== undefined &&
      preparationItem.status !== "completed";
    // Delegated recovery offers a cut completion again under a new generation; reviving the
    // original run as well would deliver it twice.
    const { messages } = yield* loadProjectionForCommand(command, ["messages"], {
      messageIds: [run.userMessageId],
    });
    const notices = restartRetryNotices(run.id, runItems);
    const delivery = restartRetryDelivery(run, notices);
    // A /goal goes to the provider verbatim, without the note, and replaying it resets the goal.
    const replaysGoalBlindly =
      delivery === "unconfirmed" && messages.some((message) => parseGoalCommand(message) !== null);
    if (
      attempt === undefined ||
      rootNode === undefined ||
      run.restartContinuationOfRunId !== undefined ||
      messages.some((message) => message.delegatedCompletion !== undefined) ||
      replaysGoalBlindly ||
      !cutByRestart(run, runItems) ||
      runItems.some(
        (item) =>
          item.type === "run_interrupt_request" || item.id === skippedRecoveryItemId(run.id),
      ) ||
      !canRerunUndelivered(projection, run) ||
      (!prepare && rootNode.checkpointScopeId === null)
    ) {
      return `Run ${run.id} was not cut by a restart before its agent received it.`;
    }
    if (threadMovedOnFrom(run, projection.runs)) {
      return "The thread moved on after the restart.";
    }
    const now = yield* DateTime.now;
    const emitEvent = emit(events, command);
    const scope = {
      threadId: command.threadId,
      runId: run.id,
      nodeId: rootNode.id,
      providerInstanceId: run.providerInstanceId,
      occurredAt: now,
    };
    const notice =
      delivery === "unsent"
        ? "T3.CodeShip restarted before the agent received this message, so it sent it again."
        : "T3.CodeShip restarted while sending this message, so it sent it again and told the agent it may have it already.";
    yield* emitEvent({
      ...scope,
      type: "turn-item.updated",
      payload: {
        id: restartRetryNoticeId(run.id, notices.length + 1, delivery),
        type: "system_notice",
        threadId: command.threadId,
        runId: run.id,
        nodeId: rootNode.id,
        providerThreadId: run.providerThreadId,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: yield* nextTurnItemOrdinal(projection),
        status: "completed",
        title: "Message sent again",
        message: notice,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
      },
    });
    if (prepare) {
      yield* emitEvent({
        ...scope,
        type: "turn-item.updated",
        payload: {
          ...withoutPreparationResult(preparationItem),
          status: "running",
          title: WORKSPACE_PREPARATION_INPUT,
          completedAt: null,
          updatedAt: now,
        },
      });
    }
    yield* rerunFromStart(
      command,
      {
        run,
        attempt,
        rootNode,
        status: prepare ? "preparing" : "starting",
        at: now,
        waitsForMemory,
      },
      events,
      effects,
    );
    return undefined;
  });

  /** Before later work starts, the latest run goes again if a restart kept its message back. */
  const reviveLatestRestartCutRun = Effect.fn("Orchestrator.reviveLatestRestartCutRun")(function* (
    command: RevivingCommand,
    latest: { readonly runs: ReadonlyArray<OrchestrationV2Run>; readonly waitsForMemory: boolean },
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
  ) {
    const { runs, waitsForMemory } = latest;
    // Cancelled runs nothing has run after since; a removed queued message is one too.
    const candidates = runs.filter(
      (run) => run.status === "cancelled" && !supersededRun(run, runs),
    );
    if (candidates.length === 0) return false;
    const projection = yield* loadProjectionForCommand(
      command,
      ["runs", "attempts", "nodes", "providerThreads", "providerTurns", "turnItems"],
      {
        turnItemTypes: ["command_execution", "system_notice", "run_interrupt_request"],
        turnItemRunIds: candidates.map((run) => run.id),
      },
    );
    const cut = candidates
      .filter((run) => cutByRestart(run, projection.turnItems))
      .reduce<OrchestrationV2Run | undefined>(
        (found, run) => (found === undefined || runRanAfter(run, found) ? run : found),
        undefined,
      );
    return (
      cut !== undefined &&
      (yield* reviveRestartCutRun(
        command,
        projection,
        { run: cut, waitsForMemory },
        events,
        effects,
      )) === undefined
    );
  });

  const dispatchRestartCutRunRetry = Effect.fn("Orchestrator.dispatchRestartCutRunRetry")(
    function* (
      command: Extract<OrchestrationV2Command, { readonly type: "prepared-run.retry" }>,
      projection: RerunProjection,
      run: OrchestrationV2Run,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
      effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
    ) {
      // A snooze can commit after the restart chose to send the run again; the person's own send still revives it.
      if (
        command.automatic === true &&
        restartHeldBySnooze(projection.thread, yield* DateTime.now)
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "The thread was snoozed.",
        });
      }
      const waitsForMemory = command.automatic === true || (yield* isUpdateDraining);
      const declined = yield* reviveRestartCutRun(
        command,
        projection,
        { run, waitsForMemory },
        events,
        effects,
      );
      if (declined !== undefined) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: declined,
        });
      }
    },
  );

  // Messages held when this run failed follow it again. A hold from a later run (a stop, say) is
  // not this failure's to release.
  const releaseFailureHolds = Effect.fn("Orchestrator.releaseFailureHolds")(function* (
    command: Extract<OrchestrationV2Command, { readonly type: "prepared-run.retry" }>,
    runs: ReadonlyArray<OrchestrationV2Run>,
    now: DateTime.Utc,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    if (latestExecutedRun(runs)?.id !== command.runId) return;
    const draining = yield* isUpdateDraining;
    const emitEvent = emit(events, command);
    for (const run of runs) {
      if (run.status === "queued" && run.queueReleasedForFailure?.runId === command.runId) {
        const { queueReleasedForFailure: _release, ...rest } = run;
        yield* emitEvent({
          type: "run.updated",
          threadId: command.threadId,
          runId: run.id,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: rest,
        });
        continue;
      }
      // The repo-cap queue alone starts a send held by the cap; a failed run's retry is not a slot.
      if (
        run.status !== "queued" ||
        run.queueHeld !== true ||
        run.queueHeldByRepoCap === true ||
        (command.automatic === true && run.queueHeldByFailure !== command.runId)
      )
        continue;
      yield* emitEvent({
        type: "run.updated",
        threadId: command.threadId,
        runId: run.id,
        providerInstanceId: run.providerInstanceId,
        occurredAt: now,
        payload: draining
          ? { ...withQueueHold(run, false), queueHeldByUpdateDrain: true }
          : withQueueHold(run, false),
      });
    }
  });

  // The provider failed to start before it took the message, for a reason waiting fixes (a sleep,
  // a lost connection), so the same run starts again with the same message.
  const dispatchUndeliveredRunRetry = Effect.fn("Orchestrator.dispatchUndeliveredRunRetry")(
    function* (
      command: Extract<OrchestrationV2Command, { readonly type: "prepared-run.retry" }>,
      projection: RerunProjection,
      run: OrchestrationV2Run,
      failureItem: Extract<OrchestrationV2TurnItem, { readonly type: "error" }>,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
      effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
    ) {
      const attempt = projection.attempts.find((candidate) => candidate.id === run.activeAttemptId);
      const rootNode = projection.nodes.find((candidate) => candidate.id === run.rootNodeId);
      const decline = (cause: string) =>
        new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause,
        });
      if (
        attempt === undefined ||
        rootNode === undefined ||
        rootNode.checkpointScopeId === null ||
        !canRerunUndelivered(projection, run)
      ) {
        return yield* decline(`Run ${run.id} has no undelivered message to retry.`);
      }
      if (threadMovedOnFrom(run, projection.runs)) {
        return yield* decline("The thread moved on after the failure.");
      }
      const now = yield* DateTime.now;
      yield* emit(
        events,
        command,
      )({
        threadId: command.threadId,
        runId: run.id,
        nodeId: rootNode.id,
        providerInstanceId: run.providerInstanceId,
        occurredAt: now,
        type: "turn-item.updated",
        payload: { ...failureItem, status: "cancelled", updatedAt: now },
      });
      const waitsForMemory = command.automatic === true || (yield* isUpdateDraining);
      yield* rerunFromStart(
        command,
        {
          run,
          attempt,
          rootNode,
          status: "starting",
          at: now,
          waitsForMemory,
        },
        events,
        effects,
      );
      yield* releaseFailureHolds(command, projection.runs, now, events);
    },
  );

  const dispatchPreparedRunRetry = Effect.fn("Orchestrator.dispatchPreparedRunRetry")(function* (
    command: Extract<OrchestrationV2Command, { readonly type: "prepared-run.retry" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
  ) {
    const projection = yield* loadProjectionForCommand(
      command,
      ["runs", "attempts", "nodes", "providerThreads", "providerTurns", "turnItems"],
      {
        turnItemTypes: ["command_execution", "error", "system_notice", "run_interrupt_request"],
        turnItemRunId: command.runId,
      },
    );
    const target = projection.runs.find((candidate) => candidate.id === command.runId);
    if (target?.status === "cancelled") {
      return yield* dispatchRestartCutRunRetry(command, projection, target, events, effects);
    }
    const undeliveredItem = projection.turnItems.find(
      (candidate): candidate is Extract<OrchestrationV2TurnItem, { readonly type: "error" }> =>
        candidate.type === "error" &&
        candidate.status === "failed" &&
        candidate.nodeId === target?.rootNodeId &&
        candidate.failure.code === ORCHESTRATION_V2_PROMPT_NOT_SENT_FAILURE_CODE,
    );
    if (target?.status === "failed" && undeliveredItem !== undefined) {
      return yield* dispatchUndeliveredRunRetry(
        command,
        projection,
        target,
        undeliveredItem,
        events,
        effects,
      );
    }
    const state = preparedRunState(command, projection);
    const failureItem = projection.turnItems.find(
      (candidate): candidate is Extract<OrchestrationV2TurnItem, { readonly type: "error" }> =>
        candidate.type === "error" &&
        candidate.status === "failed" &&
        candidate.failure.code === ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
    );
    if (
      state === null ||
      state.run.workspacePreparation === undefined ||
      failureItem === undefined ||
      projection.thread.archivedAt !== null ||
      projection.thread.deletedAt !== null
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Run ${command.runId} has no failed workspace preparation to retry.`,
      });
    }
    if (projection.runs.some((run) => run.id !== state.run.id && isActiveRun(run))) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: "Another run is active on this thread.",
      });
    }
    const now = yield* DateTime.now;
    const emitEvent = emit(events, command);
    const scope = {
      threadId: command.threadId,
      runId: state.run.id,
      nodeId: state.rootNode.id,
      providerInstanceId: state.run.providerInstanceId,
      occurredAt: now,
    };
    yield* emitEvent({
      ...scope,
      type: "turn-item.updated",
      payload: { ...failureItem, status: "cancelled", updatedAt: now },
    });
    yield* emitEvent({
      ...scope,
      type: "turn-item.updated",
      payload: {
        ...withoutPreparationResult(state.preparationItem),
        status: "running",
        title: WORKSPACE_PREPARATION_INPUT,
        completedAt: null,
        updatedAt: now,
      },
    });
    yield* emitEvent({
      ...scope,
      type: "run-attempt.updated",
      payload: { ...state.attempt, status: "pending", completedAt: null },
    });
    yield* emitEvent({
      ...scope,
      type: "node.updated",
      payload: { ...state.rootNode, status: "pending", completedAt: null },
    });
    const waitsForMemory = command.automatic === true || (yield* isUpdateDraining);
    yield* emitEvent<RunUpdatedEvent>({
      ...scope,
      type: "run.updated",
      payload: {
        ...(waitsForMemory
          ? waitingForMemoryAgain(state.run, now)
          : withoutMemoryAdmission(state.run)),
        status: "preparing",
        completedAt: null,
      },
      reopensTerminalRun: true,
    });
    yield* releaseFailureHolds(command, projection.runs, now, events);
  });

  // Ends each native subagent's record, its own thread's runless root turns, and the
  // subagents it started there, which a provider can record on that thread rather than its parent's.
  const endNativeSubagentTrees = Effect.fn("Orchestrator.endNativeSubagentTrees")(
    function* (input: {
      readonly command: Extract<
        OrchestrationV2ServerCommand,
        { readonly type: "run.interrupt" | "thread.background-work.settle" | "thread.stop" }
      >;
      readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
      readonly dying: ReadonlyArray<DyingNativeSubagent>;
      readonly childThreadIds: Set<ThreadId>;
      readonly now: DateTime.Utc;
    }) {
      const allocateEventId = () => idAllocator.allocate.event();
      const dying = [...input.dying];
      const { childThreadIds } = input;
      for (const { projection, subagent } of dying) {
        const ended = yield* endOrphanedNativeSubagent({
          projection,
          subagentId: subagent.subagentId,
          status: "interrupted",
          now: input.now,
          emitted: yield* Ref.get(input.events),
          allocateEventId,
        }).pipe(mapDispatchError(input.command));
        yield* Ref.update(input.events, (events) => [...events, ...ended]);
        const childThreadId = subagent.childThreadId;
        if (
          subagent.origin !== "provider_native" ||
          childThreadId === null ||
          childThreadIds.has(childThreadId)
        ) {
          continue;
        }
        childThreadIds.add(childThreadId);
        const child = yield* projectionStore
          .getThreadRecords(childThreadId, ["nodes", "providerTurns", "subagents", "turnItems"], {
            // Runless items are the subagent's; any run there is the user's own.
            turnItemRunIds: [null],
            turnItemStatuses: ["pending", "running", "waiting"],
          })
          .pipe(
            Effect.catchTags({ ProjectionStoreThreadNotFoundError: () => Effect.succeed(null) }),
            mapDispatchError(input.command),
          );
        if (child === null) continue;
        const childEnded = yield* endRunlessRootTurns({
          threadId: childThreadId,
          providerInstanceId: subagent.providerInstanceId,
          projection: child,
          status: "interrupted",
          now: input.now,
          emitted: yield* Ref.get(input.events),
          allocateEventId,
        }).pipe(mapDispatchError(input.command));
        yield* Ref.update(input.events, (events) => [...events, ...childEnded]);
        for (const nested of child.turnItems) {
          if (nested.type === "subagent") dying.push({ projection: child, subagent: nested });
        }
        for (const nested of child.subagents) {
          if (nested.origin === "provider_native" && nested.runId === null) {
            dying.push({ projection: child, subagent: nativeSubagentRef(nested) });
          }
        }
      }
    },
  );

  const settleBackgroundWork = Effect.fn("Orchestrator.settleBackgroundWork")(function* (input: {
    readonly command: Extract<
      OrchestrationV2ServerCommand,
      { readonly type: "run.interrupt" | "thread.background-work.settle" }
    >;
    readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
    readonly projection: Pick<
      OrchestrationV2ThreadProjection,
      "runs" | "nodes" | "subagents" | "turnItems" | "providerThreads"
    >;
    readonly stoppedProviderThreadId: OrchestrationV2ProviderThread["id"] | null;
    readonly throughRunOrdinal: number;
    readonly now: DateTime.Utc;
  }) {
    const emitEvent = emit(input.events, input.command);
    const runOrdinals = new Map(input.projection.runs.map((run) => [run.id, run.ordinal]));
    const childThreadIds = new Set<ThreadId>();
    const liveness = new Map<string, boolean>();
    const hasLiveSession = Effect.fn("Orchestrator.hasLiveSession")(function* (
      providerThreadId: OrchestrationV2ProviderThread["id"],
    ) {
      const known = liveness.get(providerThreadId);
      if (known !== undefined) return known;
      const sessionId = input.projection.providerThreads.find(
        (candidate) => candidate.id === providerThreadId,
      )?.providerSessionId;
      const live =
        sessionId !== null &&
        sessionId !== undefined &&
        Option.isSome(
          yield* providerSessions.get(sessionId).pipe(Effect.orElseSucceed(() => Option.none())),
        );
      liveness.set(providerThreadId, live);
      return live;
    });
    const stillReportsBackgroundWork = Effect.fnUntraced(function* (
      providerThread: OrchestrationV2ProviderThread,
    ) {
      if (providerThread.providerSessionId == null) return false;
      const session = yield* providerSessions
        .get(providerThread.providerSessionId)
        .pipe(Effect.orElseSucceed(() => Option.none()));
      if (Option.isNone(session) || session.value.hasPendingBackgroundWorkForThread === undefined) {
        return false;
      }
      return yield* (
        session.value
          .hasPendingBackgroundWorkForThread(providerThread)
          // A failed probe cannot confirm that the work ended.
          .pipe(Effect.catchCause(() => Effect.succeed(true)))
      );
    });
    for (const item of pendingBackgroundTurnItems({
      turnItems: input.projection.turnItems,
      runs: input.projection.runs,
    })) {
      const itemRunOrdinal = item.runId === null ? undefined : runOrdinals.get(item.runId);
      if (itemRunOrdinal !== undefined && itemRunOrdinal > input.throughRunOrdinal) continue;
      const providerThreadId = item.providerThreadId ?? null;
      if (
        providerThreadId !== null &&
        providerThreadId !== input.stoppedProviderThreadId &&
        (yield* hasLiveSession(providerThreadId))
      ) {
        continue;
      }
      const run = input.projection.runs.find((candidate) => candidate.id === item.runId);
      yield* emitEvent({
        type: "turn-item.updated",
        threadId: input.command.threadId,
        ...(item.runId === null ? {} : { runId: item.runId }),
        ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
        ...(run === undefined ? {} : { providerInstanceId: run.providerInstanceId }),
        occurredAt: input.now,
        payload: {
          ...item,
          status: "interrupted",
          completedAt: input.now,
          updatedAt: input.now,
        },
      });
      if (item.type !== "subagent") continue;
      // A native subagent died with the process too.
      yield* endNativeSubagentTrees({
        command: input.command,
        events: input.events,
        dying: [{ projection: input.projection, subagent: item }],
        childThreadIds,
        now: input.now,
      });
    }
    for (const providerThread of input.projection.providerThreads) {
      if ((providerThread.pendingBackgroundTasks?.length ?? 0) === 0) continue;
      if (providerThread.id === input.stoppedProviderThreadId) {
        // A refused newer start can take ownership and reject the stopped
        // turn's roster clear. Reconcile it without hiding surviving work.
        if (yield* stillReportsBackgroundWork(providerThread)) continue;
      } else if (yield* hasLiveSession(providerThread.id)) {
        continue;
      }
      yield* emitEvent({
        type: "provider-thread.updated",
        threadId: input.command.threadId,
        driver: providerThread.driver,
        providerInstanceId: providerThread.providerInstanceId,
        occurredAt: input.now,
        payload: {
          ...providerThread,
          status:
            providerThread.status === "active" &&
            providerThread.lastRunOrdinal !== null &&
            providerThread.lastRunOrdinal <= input.throughRunOrdinal
              ? "idle"
              : providerThread.status,
          pendingBackgroundTasks: [],
          updatedAt: input.now,
        },
      });
    }
  });

  const runInterruptReason = Effect.fnUntraced(function* (
    command: Extract<
      OrchestrationV2ServerCommand,
      { readonly type: "run.interrupt" | "thread.background-work.settle" }
    >,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    runId: RunId,
  ) {
    const isRequest = (
      item: OrchestrationV2TurnItem,
    ): item is Extract<OrchestrationV2TurnItem, { readonly type: "run_interrupt_request" }> =>
      item.runId === runId && item.type === "run_interrupt_request";
    const pending = (yield* Ref.get(events))
      .flatMap((event) => (event.type === "turn-item.updated" ? [event.payload] : []))
      .findLast(isRequest);
    if (pending !== undefined) return pending.message;
    const { turnItems } = yield* projectionStore
      .getThreadRecords(command.threadId, ["turnItems"], {
        turnItemTypes: ["run_interrupt_request"],
        turnItemRunIds: [runId],
      })
      .pipe(mapDispatchError(command));
    return turnItems.find(isRequest)?.message;
  });

  // A successful Stop may have no terminal event to ingest: the session or
  // native turn already died, or its final write failed when storage filled.
  const settleInterruptedRun = Effect.fn("Orchestrator.settleInterruptedRun")(function* (input: {
    readonly command: Extract<
      OrchestrationV2ServerCommand,
      { readonly type: "run.interrupt" | "thread.background-work.settle" }
    >;
    readonly projection: Pick<
      OrchestrationV2ThreadProjection,
      | "runs"
      | "attempts"
      | "nodes"
      | "subagents"
      | "runtimeRequests"
      | "messages"
      | "turnItems"
      | "providerThreads"
    >;
    readonly providerTurn: OrchestrationV2ProviderTurn;
    readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
    readonly effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>;
    readonly now: DateTime.Utc;
  }) {
    const attempt = input.projection.attempts.find(
      (candidate) => candidate.id === input.providerTurn.runAttemptId,
    );
    const run = input.projection.runs.find((candidate) => candidate.id === attempt?.runId);
    const rootNode = input.projection.nodes.find((candidate) => candidate.id === run?.rootNodeId);
    if (
      attempt === undefined ||
      run === undefined ||
      rootNode === undefined ||
      run.activeAttemptId !== attempt.id ||
      run.status !== "running" ||
      attempt.status === "pending"
    )
      return;
    const emitEvent = emit(input.events, input.command);
    const base = {
      threadId: input.command.threadId,
      runId: run.id,
      nodeId: rootNode.id,
      providerInstanceId: run.providerInstanceId,
      occurredAt: input.now,
    };
    if (input.providerTurn.status === "running") {
      yield* emitEvent({
        ...base,
        type: "provider-turn.updated",
        payload: {
          ...input.providerTurn,
          status: "interrupted",
          completedAt: input.now,
        },
      });
    }
    // An attempt that already ended keeps its status; only its run was left running.
    if (attempt.status === "running") {
      yield* emitEvent({
        ...base,
        type: "run-attempt.updated",
        payload: {
          ...attempt,
          status: "interrupted",
          completedAt: input.now,
        },
      });
    }
    const providerThread = input.projection.providerThreads.find(
      (candidate) => candidate.id === input.providerTurn.providerThreadId,
    );
    if (providerThread?.status === "active" && providerThread.lastRunOrdinal === run.ordinal) {
      yield* emitEvent({
        ...base,
        type: "provider-thread.updated",
        payload: { ...providerThread, status: "idle", updatedAt: input.now },
      });
    }
    for (const message of input.projection.messages) {
      if (message.runId !== run.id || !message.streaming) continue;
      yield* emitEvent({
        ...base,
        ...(message.nodeId === null ? {} : { nodeId: message.nodeId }),
        type: "message.updated",
        payload: { ...message, streaming: false, updatedAt: input.now },
      });
    }
    const delegatedNodeIds = new Set(
      input.projection.subagents
        .filter((subagent) => subagent.origin === "app_owned")
        .map((subagent) => subagent.id),
    );
    // Callers load only tool and message items; the request cards close with the requests below.
    const requestCards = yield* projectionStore
      .getThreadRecords(run.threadId, ["turnItems"], {
        turnItemTypes: ["approval_request", "user_input_request"],
        turnItemRunIds: [run.id],
        turnItemStatuses: ["waiting"],
      })
      .pipe(mapDispatchError(input.command));
    const cascaded = yield* RunExecutionService.cascadeTerminalizeRunOwnedSubagents({
      run,
      status: "interrupted",
      completedAt: input.now,
      allocateEventId: () => idAllocator.allocate.event(),
      open: {
        subagents: new Map(
          input.projection.subagents
            .filter((task) => task.runId === run.id && task.origin !== "app_owned")
            .map((task) => [task.id, task]),
        ),
        nodes: new Map(
          input.projection.nodes
            .filter((node) => node.runId === run.id && !delegatedNodeIds.has(node.id))
            .map((node) => [node.id, node]),
        ),
        turnItems: new Map(),
        childTurnItems: new Map(
          [
            ...input.projection.turnItems.filter(
              (item) =>
                item.runId === run.id &&
                (item.type === "assistant_message" || item.type === "reasoning"),
            ),
            ...requestCards.turnItems,
          ].map((item) => [item.id, item]),
        ),
        linkedChildThreadIds: new Set([run.threadId]),
      },
    }).pipe(mapDispatchError(input.command));
    yield* Ref.update(input.events, (events) => [...events, ...cascaded]);
    for (const request of input.projection.runtimeRequests) {
      if (
        request.status !== "pending" ||
        !input.projection.nodes.some((node) => node.id === request.nodeId && node.runId === run.id)
      )
        continue;
      yield* emitEvent({
        ...base,
        nodeId: request.nodeId,
        type: "runtime-request.updated",
        payload: {
          ...request,
          status: "cancelled",
          resolvedAt: input.now,
          responseCapability: { type: "not_resumable", reason: "The run was interrupted." },
        },
      });
    }
    if (providerThread !== undefined) {
      yield* emitEvent({
        ...base,
        type: "turn-item.updated",
        payload: makeInterruptResultTurnItem({
          idAllocator,
          run,
          rootNode,
          providerThread,
          reason:
            (input.command.type === "thread.background-work.settle"
              ? input.command.reason
              : undefined) ?? (yield* runInterruptReason(input.command, input.events, run.id)),
          completedAt: input.now,
        }),
      });
    }
    yield* emitEvent({
      ...base,
      type: "run.updated",
      payload: {
        ...run,
        status: "interrupted",
        completedAt: input.now,
      },
    });
    const scopeId = rootNode.checkpointScopeId;
    if (scopeId !== null) {
      yield* Ref.update(input.effects, (effects) => [
        ...effects,
        {
          id: `effect:checkpoint.capture:${run.id}`,
          commandId: CommandId.make(`command:effect:checkpoint.capture:${run.id}`),
          threadId: input.command.threadId,
          request: {
            type: "checkpoint.capture",
            runId: run.id,
            scopeId,
          },
        } satisfies PendingOrchestrationEffectV2,
      ]);
    }
  });

  /** Late tool calls and restart continuations must not outlive Stop. */
  const stopReachedRun = (
    command: OrchestrationV2ServerCommand,
    threadId: ThreadId,
    runId: RunId,
  ) => projectionStore.hasRunInterruptRequest(threadId, runId).pipe(mapDispatchError(command));

  const markStoppedRun = Effect.fnUntraced(function* (input: {
    readonly command: Extract<
      OrchestrationV2ServerCommand,
      { readonly type: "run.interrupt" | "thread.stop" }
    >;
    readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
    readonly thread: OrchestrationV2AppThread;
    readonly run: OrchestrationV2Run;
    readonly now: DateTime.Utc;
  }) {
    const { command, events, thread, run, now } = input;
    if (run.rootNodeId === null) return;
    const pendingItems = (yield* Ref.get(events)).flatMap((event) =>
      event.type === "turn-item.updated" ? [event.payload] : [],
    );
    if (
      pendingItems.some((item) => item.runId === run.id && item.type === "run_interrupt_request") ||
      (yield* stopReachedRun(command, thread.id, run.id))
    ) {
      return;
    }
    yield* emit(
      events,
      command,
    )({
      type: "turn-item.updated",
      threadId: thread.id,
      runId: run.id,
      nodeId: run.rootNodeId,
      providerInstanceId: run.providerInstanceId,
      occurredAt: now,
      payload: {
        id: idAllocator.derive.runSignalTurnItem({ runId: run.id, signal: "interrupt-request" }),
        threadId: thread.id,
        runId: run.id,
        nodeId: run.rootNodeId,
        providerThreadId: run.providerThreadId,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: yield* nextTurnItemOrdinal({ thread, turnItems: pendingItems }),
        status: "completed",
        title: "Interrupt requested",
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "run_interrupt_request",
        message: command.reason ?? UNATTRIBUTED_STOP_REASON,
      },
    });
  });

  const stopPendingRestartContinuation = Effect.fnUntraced(function* (input: {
    readonly command: Extract<
      OrchestrationV2ServerCommand,
      { readonly type: "run.interrupt" | "thread.stop" }
    >;
    readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
    readonly thread: OrchestrationV2AppThread;
    readonly run: OrchestrationV2Run | undefined;
    readonly now: DateTime.Utc;
  }) {
    const { command, events, thread, run, now } = input;
    if (
      run === undefined ||
      !(yield* awaitsRestartContinuation(run).pipe(mapDispatchError(command)))
    )
      return;
    const emitEvent = emit(events, command);
    const notice = yield* projectionStore
      .getTurnItem({
        threadId: thread.id,
        itemId: idAllocator.derive.runSignalTurnItem({
          runId: run.id,
          signal: "workspace-routing-retry",
        }),
      })
      .pipe(mapDispatchError(command));
    if (notice?.type === "system_notice") {
      yield* emitEvent({
        type: "turn-item.updated",
        threadId: thread.id,
        runId: run.id,
        providerInstanceId: run.providerInstanceId,
        occurredAt: now,
        payload: {
          ...notice,
          title: "Workspace routing retry cancelled",
          message: "Stopped retrying workspace routing.",
          updatedAt: now,
        },
      });
    }
    // A linked waiter observes the outbox cancellation. The local delegate reactor observes run updates.
    yield* emitEvent({
      type: "run.updated",
      threadId: thread.id,
      runId: run.id,
      providerInstanceId: run.providerInstanceId,
      occurredAt: now,
      payload: run,
    });
    return {
      effectTypes: ["provider-runtime.continue"],
      reason: "Restart continuation stopped.",
    } satisfies {
      readonly effectTypes: ReadonlyArray<OrchestrationEffectRequestV2["type"]>;
      readonly reason: string;
    };
  });

  const holdStoppedThread = Effect.fn("Orchestrator.holdStoppedThread")(function* (input: {
    readonly command: Extract<
      OrchestrationV2ServerCommand,
      { readonly type: "run.interrupt" | "thread.stop" }
    >;
    readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
    readonly projection: Pick<OrchestrationV2ThreadProjection, "thread" | "runs" | "subagents">;
    readonly cohortRunIds: ReadonlyArray<RunId>;
    readonly now: DateTime.Utc;
  }) {
    const emitEvent = emit(input.events, input.command);
    const { runs, subagents } = input.projection;
    let { thread } = input.projection;
    let recovery = thread.limitRecovery;
    const latest = latestExecutedRun(runs);
    if (latest?.status === "failed") {
      const { turnItems } = yield* projectionStore
        .getThreadRecords(thread.id, ["turnItems"], {
          turnItemTypes: ["error"],
          turnItemRunIds: [latest.id],
        })
        .pipe(mapDispatchError(input.command));
      const failure = latestRootProviderFailure(latest, turnItems);
      if (
        failure?.class === "usage_limit" &&
        failure.resetAt != null &&
        Number.isFinite(Date.parse(failure.resetAt)) &&
        (recovery?.runId !== latest.id || recovery.resetAt !== failure.resetAt)
      ) {
        recovery = {
          runId: latest.id,
          resetAt: failure.resetAt,
          autoResume: false,
          snooze: false,
        };
      }
    }
    // A Stop declines auto-resume even when an automatic arm already left it off.
    if (
      recovery &&
      (recovery !== thread.limitRecovery || !limitRecoveryDeclined(recovery, recovery.runId))
    ) {
      thread = {
        ...thread,
        limitRecovery: {
          runId: recovery.runId,
          resetAt: recovery.resetAt,
          autoResume: false,
          ...(recovery.snooze === undefined ? {} : { snooze: recovery.snooze }),
          requestId: input.command.commandId,
        },
        updatedAt: input.now,
      };
      yield* emitEvent({
        type: "thread.metadata-updated",
        threadId: thread.id,
        occurredAt: input.now,
        payload: thread,
      });
    }
    const queuedRuns = runs.filter((run) => run.status === "queued");
    const queuedMessages =
      queuedRuns.length === 0
        ? []
        : (yield* projectionStore
            .getThreadRecords(thread.id, ["messages"], {
              messageIds: queuedRuns.map((run) => run.userMessageId),
            })
            .pipe(
              Effect.mapError(
                (cause) => new OrchestratorProjectionError({ threadId: thread.id, cause }),
              ),
            )).messages;
    const bufferedMessageIds = new Set(
      queuedMessages.filter(isBufferedProviderNotification).map((message) => message.id),
    );
    for (const run of runs) {
      // A resumed queue can have a lower ordinal than a pending continuation source.
      // Stop must reach those sources even when interrupting the resumed run succeeds.
      if (
        (run.status === "cancelled" ||
          (run.status === "failed" && run.restartContinuationOfRunId !== undefined)) &&
        (yield* awaitsRestartContinuation(run).pipe(mapDispatchError(input.command)))
      ) {
        yield* markStoppedRun({ ...input, thread, run });
      }
      if (run.status !== "queued") continue;
      if (bufferedMessageIds.has(run.userMessageId)) {
        yield* dispatchQueuedRunCancel(
          {
            type: "queued-run.cancel",
            commandId: input.command.commandId,
            threadId: thread.id,
            runId: run.id,
          },
          input.events,
        );
        continue;
      }
      // Stop makes a restart's hold the user's, so a later run cannot release it. Wakes were
      // cancelled above: Stop's runtime restart ends the turns they came from.
      if (
        run.queueHeld === true &&
        run.queueHeldByRestart !== true &&
        run.queueHeldByRepoCap !== true &&
        run.queueHeldByFailure === undefined
      )
        continue;
      yield* emitEvent({
        type: "run.updated",
        threadId: thread.id,
        runId: run.id,
        providerInstanceId: run.providerInstanceId,
        occurredAt: input.now,
        payload: withQueueHold(run, true),
      });
    }
    const pullRequests = thread.pullRequests ?? [];
    if (pullRequests.some((link) => link.watch !== undefined)) {
      yield* emitEvent({
        type: "thread.pull-request-synced",
        threadId: thread.id,
        providerInstanceId: thread.providerInstanceId,
        occurredAt: input.now,
        payload: {
          ...thread,
          pullRequests: pullRequests.map((link) => withPullRequestWatch(link, undefined)),
        },
      });
    }
    const cohortRunIds = new Set(input.cohortRunIds);
    for (const run of runs) {
      if (run.delegatedCompletion?.delivery != null) cohortRunIds.add(run.id);
    }
    for (const task of subagents) {
      const delivery = task.completionDelivery?.state;
      if (
        task.origin === "app_owned" &&
        task.runId !== null &&
        delivery !== "acknowledged" &&
        delivery !== "delivered" &&
        delivery !== "disposed"
      ) {
        cohortRunIds.add(task.runId);
      }
    }
    // Each disposal reads the events the ones before it wrote.
    for (const parentRunId of cohortRunIds) {
      yield* disposeDelegatedCompletionCohort({
        command: input.command,
        events: input.events,
        projection: yield* getProjectionWithPendingEvents(thread.id, input.events),
        parentRunId,
        disposition: "stopped",
        now: input.now,
      });
    }
    yield* closePendingLinkRequests({ ...input, threadId: thread.id });
  });

  const dispatchInterruptUnresponsive = Effect.fn("Orchestrator.dispatchInterruptUnresponsive")(
    function* (
      command: Extract<
        OrchestrationV2InternalCommand,
        { readonly type: "thread.interrupt.unresponsive" }
      >,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    ) {
      const { providerTurn } = yield* projectionStore
        .getProviderControlContext(command.threadId, {
          providerThreadId: command.providerThreadId,
          providerTurnId: command.providerTurnId,
        })
        .pipe(mapDispatchError(command));
      const { runs } = yield* projectionStore
        .getThreadRecords(command.threadId, ["runs"])
        .pipe(mapDispatchError(command));
      const run = runs.find(
        (candidate) =>
          providerTurn !== undefined && candidate.activeAttemptId === providerTurn.runAttemptId,
      );
      // A settled run still counts: Stop may have targeted its background work.
      if (run === undefined) return;
      const { turnItems } = yield* projectionStore
        .getThreadRecords(command.threadId, ["turnItems"], {
          turnItemTypes: ["run_interrupt_request", "run_interrupt_result"],
          turnItemRunIds: [run.id],
        })
        .pipe(mapDispatchError(command));
      // A provider that stopped late already wrote the result; it needs no Force stop.
      if (turnItems.some((item) => item.type === "run_interrupt_result")) return;
      const request = turnItems.find((item) => item.type === "run_interrupt_request");
      if (request?.type !== "run_interrupt_request" || request.unresponsiveAt !== undefined) return;
      const now = yield* DateTime.now;
      yield* emit(
        events,
        command,
      )({
        type: "turn-item.updated",
        threadId: command.threadId,
        runId: run.id,
        ...(request.nodeId === null ? {} : { nodeId: request.nodeId }),
        providerInstanceId: run.providerInstanceId,
        occurredAt: now,
        payload: { ...request, unresponsiveAt: now, updatedAt: now },
      });
    },
  );

  const dispatchBackgroundWorkSettle = Effect.fn("Orchestrator.dispatchBackgroundWorkSettle")(
    function* (
      command: Extract<
        OrchestrationV2InternalCommand,
        { readonly type: "thread.background-work.settle" }
      >,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
      effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
    ) {
      const [projection, stopped] = yield* Effect.all([
        projectionStore.getThreadRecords(
          command.threadId,
          [
            "runs",
            "attempts",
            "nodes",
            "subagents",
            "runtimeRequests",
            "turnItems",
            "providerThreads",
          ],
          {
            turnItemTypes: [
              "command_execution",
              "dynamic_tool",
              "subagent",
              "assistant_message",
              "reasoning",
            ],
            turnItemStatuses: ["pending", "running", "waiting"],
          },
        ),
        projectionStore.getProviderControlContext(command.threadId, {
          providerThreadId: command.providerThreadId,
          providerTurnId: command.providerTurnId,
        }),
      ]).pipe(
        Effect.mapError(
          (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
        ),
      );
      if (command.subagent !== undefined) {
        const outcome = command.subagent.outcome;
        const subagent = projection.subagents.find((task) => task.id === command.subagent?.id);
        if (
          subagent?.origin !== "provider_native" ||
          !["pending", "running", "waiting"].includes(subagent.status) ||
          (subagent.startedAt !== null &&
            DateTime.toEpochMillis(subagent.startedAt) >
              DateTime.toEpochMillis(command.subagent.stoppedAt))
        )
          return;
        const now = yield* DateTime.now;
        const allocateEventId = () => idAllocator.allocate.event();
        const ended = yield* endOrphanedNativeSubagent({
          projection,
          subagentId: subagent.id,
          result: outcome.result,
          status: outcome.status,
          completedAt: outcome.completedAt,
          now,
          emitted: yield* Ref.get(events),
          allocateEventId,
        }).pipe(mapDispatchError(command));
        yield* Ref.update(events, (current) => [...current, ...ended]);
        if (subagent.childThreadId !== null) {
          const child = yield* projectionStore
            .getThreadRecords(subagent.childThreadId, ["nodes", "providerTurns", "turnItems"], {
              turnItemRunIds: [null],
              turnItemStatuses: ["pending", "running", "waiting"],
            })
            .pipe(
              Effect.catchTags({ ProjectionStoreThreadNotFoundError: () => Effect.succeed(null) }),
              mapDispatchError(command),
            );
          if (child !== null) {
            const childEnded = yield* endRunlessRootTurns({
              threadId: subagent.childThreadId,
              providerInstanceId: subagent.providerInstanceId,
              projection: child,
              status: outcome.status,
              completedAt: outcome.completedAt,
              now,
              emitted: yield* Ref.get(events),
              allocateEventId,
            }).pipe(mapDispatchError(command));
            yield* Ref.update(events, (current) => [...current, ...childEnded]);
          }
        }
        return;
      }
      const stoppedRunId = projection.attempts.find(
        (attempt) => attempt.id === stopped.providerTurn?.runAttemptId,
      )?.runId;
      const stoppedRun = projection.runs.find((run) => run.id === stoppedRunId);
      if (
        stoppedRun === undefined ||
        (["preparing", "starting", "running"].includes(stoppedRun.status) &&
          stoppedRun.activeAttemptId !== stopped.providerTurn?.runAttemptId)
      )
        return;
      const now = yield* DateTime.now;
      if (stopped.providerTurn !== undefined && stoppedRun.status === "running") {
        const output = yield* projectionStore
          .getThreadRecords(command.threadId, ["messages"], {
            messageRunIds: [stoppedRun.id],
            messageRoles: ["assistant"],
          })
          .pipe(mapDispatchError(command));
        yield* settleInterruptedRun({
          command,
          projection: { ...projection, messages: output.messages },
          providerTurn: stopped.providerTurn,
          events,
          effects,
          now,
        });
      }
      // A new turn may have started since Stop; its work is not this Stop's.
      if (
        projection.runs.some(
          (run) =>
            run.id !== stoppedRun.id &&
            (run.status === "preparing" || run.status === "starting" || run.status === "running"),
        )
      ) {
        return;
      }
      yield* settleBackgroundWork({
        command,
        events,
        projection,
        stoppedProviderThreadId: command.providerThreadId,
        throughRunOrdinal: stoppedRun.ordinal,
        now,
      });
    },
  );

  const dispatchSubagentStop = Effect.fn("Orchestrator.dispatchSubagentStop")(function* (
    command: Extract<OrchestrationV2Command, { readonly type: "subagent.stop" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
  ) {
    const projection = yield* loadProjectionForCommand(command, [
      "runs",
      "subagents",
      "providerThreads",
      "providerTurns",
    ]);
    const run = projection.runs.find((candidate) => candidate.id === command.runId);
    const subagent = projection.subagents.find((candidate) => candidate.id === command.subagentId);
    // User Stop cancels app-owned tasks with no bound child run unless they are the child's
    // original task, regardless of other child work. Bound runs keep their settlement path
    // because results may still arrive; the client's next child stop interrupts the run.
    // Rewrite ended tasks so clients with stale copies see them end.
    if (
      subagent?.origin === "app_owned" &&
      subagent.childThreadId !== null &&
      subagent.runId === command.runId
    ) {
      const childThreadId = subagent.childThreadId;
      const child = yield* projectionStore.getThreadRecords(childThreadId, ["runs"]).pipe(
        Effect.catchTags({ ProjectionStoreThreadNotFoundError: () => Effect.succeed(null) }),
        Effect.mapError(
          (cause) => new OrchestratorProjectionError({ threadId: childThreadId, cause }),
        ),
      );
      const active = isOrchestrationV2WorkActive(subagent.status);
      if (
        active &&
        child !== null &&
        ((child.thread.forkedFrom?.type === "node" &&
          child.thread.forkedFrom.nodeId === subagent.id) ||
          child.runs.some((run) => run.delegatedTaskId === subagent.id))
      )
        return;
      const records = yield* loadProjectionForCommand(command, ["nodes", "turnItems"], {
        turnItemTypes: ["subagent"],
        turnItemRunIds: [subagent.runId],
        omitSettledLeafNodes: true,
      });
      const now = yield* DateTime.now;
      return yield* writeAppOwnedTask({
        command,
        events,
        task: active ? cancelledAppOwnedTask(subagent, now) : subagent,
        nodes: records.nodes,
        turnItems: records.turnItems,
        now,
      });
    }
    if (
      subagent === undefined ||
      subagent.runId !== command.runId ||
      subagent.origin !== "provider_native" ||
      subagent.driver !== "claudeAgent" ||
      subagent.nativeTaskRef?.strength !== "strong" ||
      subagent.nativeTaskRef.nativeId === null
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: "The requested native subagent cannot be stopped on this run.",
      });
    }
    if (!["pending", "running", "waiting"].includes(subagent.status)) return;
    const providerThread = projection.providerThreads.find(
      (candidate) => candidate.id === run?.providerThreadId,
    );
    const providerTurn = projection.providerTurns.findLast(
      (candidate) => candidate.providerThreadId === providerThread?.id,
    );
    if (
      providerThread?.providerSessionId == null ||
      providerTurn === undefined ||
      providerThread.driver !== subagent.driver ||
      providerThread.providerInstanceId !== subagent.providerInstanceId
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: "The requested native subagent has no owning provider session.",
      });
    }
    const providerSessionId = providerThread.providerSessionId;
    const nativeTaskId = subagent.nativeTaskRef.nativeId;
    const now = yield* DateTime.now;
    yield* emit(
      events,
      command,
    )({
      type: "subagent.updated",
      threadId: command.threadId,
      runId: command.runId,
      nodeId: subagent.id,
      providerInstanceId: subagent.providerInstanceId,
      occurredAt: now,
      payload: { ...subagent, updatedAt: now },
    });
    yield* Ref.update(effects, (existing) => [
      ...existing,
      {
        id: `effect:${command.commandId}:subagent.stop:${subagent.id}`,
        commandId: command.commandId,
        threadId: command.threadId,
        request: {
          type: "provider-turn.interrupt",
          providerSessionId,
          providerThreadId: providerThread.id,
          providerTurnId: providerTurn.id,
          subagent: { id: subagent.id, nativeTaskId },
        },
      } satisfies PendingOrchestrationEffectV2,
    ]);
    return;
  });

  const dispatchRunInterrupt = Effect.fn("Orchestrator.dispatchRunInterrupt")(function* (
    command: Extract<OrchestrationV2Command, { readonly type: "run.interrupt" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
  ) {
    const projection = yield* loadProjectionForCommand(
      command,
      [
        "runs",
        "nodes",
        "providerThreads",
        "providerTurns",
        "messages",
        "attempts",
        "turnItems",
        "subagents",
        "runtimeRequests",
      ],
      // Thread-wide, like the Waiting strip: a settled thread's background
      // work can belong to an earlier run than the one Stop targets.
      {
        turnItemTypes: [
          "command_execution",
          "dynamic_tool",
          "subagent",
          "assistant_message",
          "reasoning",
        ],
        turnItemStatuses: ["pending", "running", "waiting"],
        // Stop reads root nodes and ends open ones; a settled leaf has nothing left to end.
        omitSettledLeafNodes: true,
      },
    );
    const run = projection.runs.find((candidate) => candidate.id === command.runId);
    const rootNode =
      run?.rootNodeId === null
        ? undefined
        : projection.nodes.find((candidate) => candidate.id === run?.rootNodeId);
    const providerThread =
      run?.providerThreadId === null
        ? undefined
        : projection.providerThreads.find((candidate) => candidate.id === run?.providerThreadId);
    const hasBackgroundWork =
      run?.id === projection.runs.findLast((candidate) => candidate.status !== "queued")?.id &&
      derivePendingBackgroundWork({
        latestRun: run,
        providerThreads: projection.providerThreads,
        turnItems: projection.turnItems,
        activeProviderThreadId: projection.thread.activeProviderThreadId,
        runs: projection.runs,
      }).length > 0;
    // A failed start has no provider turn. Background work still belongs
    // to the provider thread, so Stop reaches its latest accepted turn.
    const providerTurn =
      projection.providerTurns.findLast(
        (candidate) =>
          candidate.runAttemptId === run?.activeAttemptId &&
          (run?.status === "running" || candidate.status === "running" || hasBackgroundWork),
      ) ??
      (hasBackgroundWork
        ? projection.providerTurns.findLast(
            (candidate) => candidate.providerThreadId === run?.providerThreadId,
          )
        : undefined);
    const now = yield* DateTime.now;
    const continuationCancellation =
      run?.status === "failed" && latestExecutedRun(projection.runs)?.id === run.id
        ? yield* stopPendingRestartContinuation({
            command,
            events,
            thread: projection.thread,
            run,
            now,
          })
        : undefined;
    if (providerTurn === undefined && continuationCancellation !== undefined && run !== undefined) {
      yield* markStoppedRun({ command, events, thread: projection.thread, run, now });
      if (command.holdQueue === true)
        yield* holdStoppedThread({ command, events, projection, cohortRunIds: [run.id], now });
      return continuationCancellation;
    }
    if (run === undefined || rootNode === undefined || providerThread === undefined) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Run ${command.runId} is not interruptible.`,
      });
    }
    const completionMessage = projection.messages.find(
      (candidate) => candidate.id === run.userMessageId,
    );
    const completionCohortRunId = completionMessage?.delegatedCompletion?.parentRunId ?? run.id;
    const stopRemainingWork = () =>
      command.holdQueue === true
        ? holdStoppedThread({
            command,
            events,
            projection,
            cohortRunIds: [completionCohortRunId],
            now,
          })
        : Effect.gen(function* () {
            for (const parentRunId of new Set([completionCohortRunId, run.id])) {
              yield* disposeDelegatedCompletionCohort({
                command,
                events,
                projection: yield* getProjectionWithPendingEvents(command.threadId, events),
                parentRunId,
                disposition: "stopped",
                now,
                ...(parentRunId !== run.id && completionMessage?.delegatedCompletion !== undefined
                  ? { interruptedWakeTaskIds: completionMessage.delegatedCompletion.taskIds }
                  : {}),
              });
            }
          });

    const emitEvent = emit(events, command);
    const interruptRequestItem: OrchestrationV2TurnItem = {
      id: idAllocator.derive.runSignalTurnItem({
        runId: run.id,
        signal: "interrupt-request",
      }),
      threadId: command.threadId,
      runId: run.id,
      nodeId: rootNode.id,
      providerThreadId: providerThread.id,
      providerTurnId: providerTurn?.id ?? null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: yield* nextTurnItemOrdinal(projection),
      status: "completed",
      title: "Interrupt requested",
      startedAt: now,
      completedAt: now,
      updatedAt: now,
      type: "run_interrupt_request",
      message: command.reason ?? UNATTRIBUTED_STOP_REASON,
    };

    const otherProviderInterrupts: Array<PendingOrchestrationEffectV2> = [];
    if (hasBackgroundWork || command.holdQueue === true) {
      const runOrdinals = new Map(
        projection.runs.map((candidate) => [candidate.id, candidate.ordinal]),
      );
      const runOrdinalOf = (item: (typeof projection.turnItems)[number]) =>
        item.runId === null ? -1 : (runOrdinals.get(item.runId) ?? -1);
      // Interrupt each provider thread at its latest pending turn so settlement covers all its work.
      // Use the item's provider turn: native subagent items name the child thread but the parent turn,
      // and interrupting the parent turn reaches the subagent.
      const latestTurnByProviderThread = new Map<
        OrchestrationV2ProviderThread["id"],
        { readonly turn: (typeof projection.providerTurns)[number]; readonly runOrdinal: number }
      >();
      for (const item of pendingBackgroundTurnItems({
        turnItems: projection.turnItems,
        runs: projection.runs,
      })) {
        const turn = projection.providerTurns.find(
          (candidate) => candidate.id === item.providerTurnId,
        );
        if (turn === undefined || turn.providerThreadId === providerThread.id) continue;
        const runOrdinal = runOrdinalOf(item);
        const latest = latestTurnByProviderThread.get(turn.providerThreadId);
        if (latest === undefined || runOrdinal > latest.runOrdinal) {
          latestTurnByProviderThread.set(turn.providerThreadId, { turn, runOrdinal });
        }
      }
      for (const { turn } of latestTurnByProviderThread.values()) {
        const owner = projection.providerThreads.find(
          (candidate) => candidate.id === turn.providerThreadId,
        );
        if (owner === undefined || owner.providerSessionId === null) continue;
        const ownerSession = yield* providerSessions
          .get(owner.providerSessionId)
          .pipe(Effect.orElseSucceed(() => Option.none()));
        if (Option.isNone(ownerSession)) continue;
        otherProviderInterrupts.push({
          id: `effect:${command.commandId}:provider-turn.interrupt:${turn.id}`,
          commandId: command.commandId,
          threadId: command.threadId,
          request: {
            type: "provider-turn.interrupt",
            providerSessionId: owner.providerSessionId,
            providerThreadId: owner.id,
            providerTurnId: turn.id,
          },
        });
      }
    }

    if (
      providerTurn === undefined &&
      (run.status === "preparing" || run.status === "starting" || run.status === "running")
    ) {
      const attempt = projection.attempts.find((candidate) => candidate.id === run.activeAttemptId);
      if (attempt === undefined) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Run ${command.runId} has no active attempt to interrupt.`,
        });
      }
      const interruptResultItem: OrchestrationV2TurnItem = {
        id: idAllocator.derive.runSignalTurnItem({
          runId: run.id,
          signal: "interrupt-result",
        }),
        threadId: command.threadId,
        runId: run.id,
        nodeId: rootNode.id,
        providerThreadId: providerThread.id,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: interruptRequestItem.id,
        ordinal: interruptRequestItem.ordinal + 1,
        status: "interrupted",
        title: "Interrupted",
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "run_interrupt_result",
        message: "Run interrupted before provider start",
      };
      yield* emitEvent({
        type: "turn-item.updated",
        threadId: command.threadId,
        runId: run.id,
        nodeId: rootNode.id,
        providerInstanceId: run.providerInstanceId,
        occurredAt: now,
        payload: interruptRequestItem,
      });
      yield* emitEvent({
        type: "turn-item.updated",
        threadId: command.threadId,
        runId: run.id,
        nodeId: rootNode.id,
        providerInstanceId: run.providerInstanceId,
        occurredAt: now,
        payload: interruptResultItem,
      });
      const preparationItem = projection.turnItems.find(
        (
          candidate,
        ): candidate is Extract<OrchestrationV2TurnItem, { readonly type: "command_execution" }> =>
          candidate.runId === run.id &&
          candidate.type === "command_execution" &&
          candidate.input === WORKSPACE_PREPARATION_INPUT &&
          candidate.status === "running",
      );
      if (preparationItem !== undefined) {
        yield* emitEvent({
          type: "turn-item.updated",
          threadId: command.threadId,
          runId: run.id,
          nodeId: rootNode.id,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: {
            ...preparationItem,
            status: "interrupted",
            title: "Workspace preparation interrupted",
            output: command.reason ?? "Interrupted before provider start",
            completedAt: now,
            updatedAt: now,
          },
        });
      }
      yield* emitEvent({
        type: "run-attempt.updated",
        threadId: command.threadId,
        runId: run.id,
        nodeId: rootNode.id,
        providerInstanceId: run.providerInstanceId,
        occurredAt: now,
        payload: { ...attempt, status: "interrupted", completedAt: now },
      });
      yield* emitEvent({
        type: "node.updated",
        threadId: command.threadId,
        runId: run.id,
        nodeId: rootNode.id,
        providerInstanceId: run.providerInstanceId,
        occurredAt: now,
        payload: { ...rootNode, status: "interrupted", completedAt: now },
      });
      yield* emitEvent({
        type: "run.updated",
        threadId: command.threadId,
        runId: run.id,
        nodeId: rootNode.id,
        providerInstanceId: run.providerInstanceId,
        occurredAt: now,
        payload: { ...run, status: "interrupted", completedAt: now },
      });
      // Stop cancels a pending restart, so it must end the turn that restart could not stop.
      const supersededTurn = projection.providerTurns.findLast(
        (candidate) =>
          candidate.status === "running" &&
          projection.attempts.some(
            (attempt) => attempt.id === candidate.runAttemptId && attempt.runId === run.id,
          ),
      );
      const supersededOwner =
        supersededTurn === undefined
          ? undefined
          : projection.providerThreads.find(
              (candidate) => candidate.id === supersededTurn.providerThreadId,
            );
      if (
        supersededTurn !== undefined &&
        supersededOwner !== undefined &&
        supersededOwner.providerSessionId !== null &&
        Option.isSome(
          yield* providerSessions
            .get(supersededOwner.providerSessionId)
            .pipe(Effect.orElseSucceed(() => Option.none())),
        )
      ) {
        const id = `effect:${command.commandId}:provider-turn.interrupt:${supersededTurn.id}`;
        if (!otherProviderInterrupts.some((effect) => effect.id === id)) {
          otherProviderInterrupts.push({
            id,
            commandId: command.commandId,
            threadId: command.threadId,
            request: {
              type: "provider-turn.interrupt",
              providerSessionId: supersededOwner.providerSessionId,
              providerThreadId: supersededOwner.id,
              providerTurnId: supersededTurn.id,
            },
          });
        }
      }
      yield* stopRemainingWork();
      yield* Ref.update(effects, (existing) => [...existing, ...otherProviderInterrupts]);
      return {
        effectTypes: ["provider-turn.start", "provider-turn.restart"],
        reason: `Run ${run.id} was interrupted before its provider turn started.`,
      } satisfies {
        readonly effectTypes: ReadonlyArray<OrchestrationEffectRequestV2["type"]>;
        readonly reason: string;
      };
    }

    if (providerTurn === undefined) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Run ${command.runId} is not interruptible.`,
      });
    }
    const sessionOption =
      providerThread.providerSessionId === null
        ? Option.none()
        : yield* providerSessions.get(providerThread.providerSessionId).pipe(
            Effect.mapError(
              (cause) =>
                new OrchestratorProviderAdapterError({
                  commandId: command.commandId,
                  providerInstanceId: run.providerInstanceId,
                  cause,
                }),
            ),
          );
    if (Option.isNone(sessionOption)) {
      yield* emitEvent({
        type: "turn-item.updated",
        threadId: command.threadId,
        runId: run.id,
        nodeId: rootNode.id,
        providerInstanceId: run.providerInstanceId,
        occurredAt: now,
        payload: interruptRequestItem,
      });
      yield* stopRemainingWork();
      yield* settleInterruptedRun({ command, projection, providerTurn, events, effects, now });
      yield* settleBackgroundWork({
        command,
        events,
        projection,
        stoppedProviderThreadId: providerThread.id,
        throughRunOrdinal: run.ordinal,
        now,
      });
      yield* Ref.update(effects, (existing) => [...existing, ...otherProviderInterrupts]);
      return continuationCancellation;
    }
    if (providerThread.providerSessionId === null) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Provider thread ${providerThread.id} has no active provider session.`,
      });
    }
    const providerSessionId = providerThread.providerSessionId;
    yield* mapDispatchError(command)(
      commandPolicy.ensureInterrupt({
        commandId: command.commandId,
        threadId: command.threadId,
        providerInstanceId: run.providerInstanceId,
        capabilities: sessionOption.value.providerSession.capabilities,
      }),
    );

    yield* emitEvent({
      type: "turn-item.updated",
      threadId: command.threadId,
      runId: run.id,
      nodeId: rootNode.id,
      providerInstanceId: run.providerInstanceId,
      occurredAt: now,
      payload: interruptRequestItem,
    });
    yield* stopRemainingWork();
    yield* Ref.update(effects, (existing) => [
      ...existing,
      {
        id: `effect:${command.commandId}:provider-turn.interrupt:${providerTurn.id}`,
        commandId: command.commandId,
        threadId: command.threadId,
        request: {
          type: "provider-turn.interrupt",
          providerSessionId,
          providerThreadId: providerThread.id,
          providerTurnId: providerTurn.id,
        },
      } satisfies PendingOrchestrationEffectV2,
      ...otherProviderInterrupts,
    ]);
    return continuationCancellation;
  });

  /** Writes a parent's app-owned task, and sets its node and turn items to the task's status. */
  const writeAppOwnedTask = Effect.fn("Orchestrator.writeAppOwnedTask")(function* (input: {
    readonly command: Extract<
      OrchestrationV2ServerCommand,
      { readonly type: "run.interrupt" | "thread.stop" | "subagent.stop" }
    >;
    readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
    readonly task: OrchestrationV2Subagent;
    readonly nodes: ReadonlyArray<OrchestrationV2ExecutionNode>;
    readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
    readonly now: DateTime.Utc;
  }) {
    const { command, task, now } = input;
    const emitEvent = emit(input.events, command);
    yield* emitEvent({
      type: "subagent.updated",
      threadId: command.threadId,
      nodeId: task.id,
      occurredAt: now,
      payload: task,
    });
    const node = input.nodes.find((candidate) => candidate.id === task.id);
    if (node !== undefined)
      yield* emitEvent({
        type: "node.updated",
        threadId: command.threadId,
        nodeId: node.id,
        occurredAt: now,
        payload: { ...node, status: task.status, completedAt: task.completedAt },
      });
    for (const item of input.turnItems) {
      if (item.type !== "subagent" || item.subagentId !== task.id) continue;
      yield* emitEvent({
        type: "turn-item.updated",
        threadId: command.threadId,
        nodeId: task.id,
        occurredAt: now,
        payload: { ...item, status: task.status, completedAt: task.completedAt, updatedAt: now },
      });
    }
  });

  const cancelIdleOrphans = Effect.fn("Orchestrator.cancelIdleOrphans")(
    function* (input: {
      readonly command: Extract<
        OrchestrationV2ServerCommand,
        { readonly type: "run.interrupt" | "thread.stop" }
      >;
      readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
      readonly projection: Pick<OrchestrationV2ThreadProjection, "subagents" | "turnItems">;
    }) {
      const { command, events, projection } = input;
      const pending = yield* Ref.get(events);
      const children = new Map<
        ThreadId,
        ProjectionRecords<"runs" | "providerThreads" | "runtimeRequests" | "turnItems"> | null
      >();
      const idleChildren = new Map<ThreadId, boolean>();
      let nodes: ReadonlyArray<OrchestrationV2ExecutionNode> | undefined;
      for (const recorded of projection.subagents) {
        const updated = pending.findLast(
          (event) => event.type === "subagent.updated" && event.payload.id === recorded.id,
        );
        const task = updated?.type === "subagent.updated" ? updated.payload : recorded;
        if (
          task.origin !== "app_owned" ||
          task.childThreadId === null ||
          !isOrchestrationV2WorkActive(task.status)
        )
          continue;
        const childThreadId = task.childThreadId;
        const child = children.has(childThreadId)
          ? (children.get(childThreadId) ?? null)
          : yield* projectionStore
              .getThreadRecords(
                childThreadId,
                ["runs", "providerThreads", "runtimeRequests", "turnItems"],
                {
                  turnItemTypes: ["command_execution", "dynamic_tool", "subagent"],
                  turnItemStatuses: ["pending", "running", "waiting"],
                },
              )
              .pipe(
                Effect.catchTags({
                  ProjectionStoreThreadNotFoundError: () => Effect.succeed(null),
                }),
                Effect.mapError(
                  (cause) => new OrchestratorProjectionError({ threadId: childThreadId, cause }),
                ),
              );
        children.set(childThreadId, child);
        if (child === null) continue;
        if (
          child.thread.lineage.parentThreadId !== command.threadId ||
          child.thread.lineage.relationshipToParent !== "subagent" ||
          (child.thread.forkedFrom?.type === "node" &&
            child.thread.forkedFrom.nodeId === task.id) ||
          child.runs.some((run) => run.delegatedTaskId === task.id)
        )
          continue;
        const idle =
          idleChildren.get(task.childThreadId) ??
          (!child.runs.some((run) => run.status === "queued" || isActiveRun(run)) &&
            !child.providerThreads.some(
              (thread) =>
                thread.status === "active" || (thread.pendingBackgroundTasks?.length ?? 0) > 0,
            ) &&
            !child.runtimeRequests.some((request) => request.status === "pending") &&
            child.turnItems.length === 0 &&
            Option.isNone(yield* Effect.findFirst(child.runs, awaitsRestartContinuation)));
        idleChildren.set(task.childThreadId, idle);
        if (!idle) continue;
        // Stop can cancel an idle orphan without guessing which completed run owned its result.
        const now = yield* DateTime.now;
        nodes ??= (yield* projectionStore.getThreadRecords(command.threadId, ["nodes"])).nodes;
        yield* writeAppOwnedTask({
          command,
          events,
          task: cancelledAppOwnedTask(task, now),
          nodes,
          turnItems: projection.turnItems,
          now,
        });
      }
    },
    (effect, input) =>
      effect.pipe(
        Effect.mapError((cause) =>
          isOrchestratorProjectionError(cause)
            ? cause
            : new OrchestratorProjectionError({ threadId: input.command.threadId, cause }),
        ),
      ),
  );

  /** Puts a queued command first and, given a target, stops the run in its way. */
  const stopRunForQueuedCommand = Effect.fn("Orchestrator.stopRunForQueuedCommand")(
    function* (input: {
      readonly command: Extract<
        OrchestrationV2Command,
        { readonly type: "message.dispatch" | "queued-message.promote-to-steer" }
      >;
      readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
      readonly effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>;
      readonly projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">;
      readonly queuedRunId: RunId;
      readonly targetRunId: RunId | undefined;
      readonly reason: string;
      readonly now: DateTime.Utc;
    }) {
      const { command, events, effects, projection, now, targetRunId } = input;
      const others = queuedRunsInDeliveryOrder(projection).filter(
        (run) => run.id !== input.queuedRunId && !isAutomaticCompletionRun(projection, run),
      );
      for (const [index, run] of others.entries()) {
        const queuePosition = index + 2;
        if (run.queuePosition === queuePosition) continue;
        yield* emit(
          events,
          command,
        )({
          type: "run.updated",
          threadId: command.threadId,
          runId: run.id,
          ...(run.rootNodeId === null ? {} : { nodeId: run.rootNodeId }),
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: { ...run, queuePosition },
        });
      }
      if (targetRunId === undefined) return undefined;
      const interruptEvents = yield* Ref.make<Array<OrchestrationV2DomainEvent>>([]);
      const interruptEffects = yield* Ref.make<Array<PendingOrchestrationEffectV2>>([]);
      const interrupted = yield* Effect.exit(
        dispatchRunInterrupt(
          {
            type: "run.interrupt",
            commandId: command.commandId,
            threadId: command.threadId,
            runId: targetRunId,
            reason: input.reason,
          },
          interruptEvents,
          interruptEffects,
        ),
      );
      // A failed interrupt may have written part of its events, so they are kept apart.
      // The queued command then waits for the turn to end.
      if (Exit.isFailure(interrupted)) {
        yield* Effect.logWarning("queued command could not stop the running turn", {
          threadId: command.threadId,
          runId: targetRunId,
          cause: interrupted.cause,
        });
        return undefined;
      }
      const written = yield* Ref.get(interruptEvents);
      const enqueued = yield* Ref.get(interruptEffects);
      yield* Ref.update(events, (existing) => [...existing, ...written]);
      yield* Ref.update(effects, (existing) => [...existing, ...enqueued]);
      // Like Stop: a run stopped before its provider started also abandons that start.
      return interrupted.value;
    },
  );

  const dispatchThreadStop = Effect.fn("Orchestrator.dispatchThreadStop")(function* (
    command: Extract<OrchestrationV2ServerCommand, { readonly type: "thread.stop" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
  ) {
    const projection = yield* projectionStore
      .getThreadRecords(command.threadId, ["runs", "providerThreads", "turnItems", "subagents"], {
        turnItemTypes: ["command_execution", "dynamic_tool", "subagent"],
        turnItemStatuses: ["pending", "running", "waiting"],
      })
      .pipe(
        Effect.mapError(
          (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
        ),
      );
    if (projection.thread.deletedAt !== null) return undefined;
    // Queued after the interrupt, since a thread's effects run in order.
    const stopDelegatedTasks =
      command.stopDelegatedTasks === false || !projection.subagents.some(isAppOwnedTaskWork)
        ? Effect.void
        : Ref.update(effects, (existing) => [...existing, delegatedTasksStopEffect(command)]);
    const latestRun = projection.runs.findLast((run) => run.status !== "queued");
    const target =
      projection.runs.findLast(
        (run) =>
          run.status === "preparing" || run.status === "starting" || run.status === "running",
      ) ??
      (derivePendingBackgroundWork({
        latestRun,
        providerThreads: projection.providerThreads,
        turnItems: projection.turnItems,
        activeProviderThreadId: projection.thread.activeProviderThreadId,
        runs: projection.runs,
      }).length > 0
        ? latestRun
        : undefined);
    if (target !== undefined) {
      const interruptEvents = yield* Ref.make<Array<OrchestrationV2DomainEvent>>([]);
      const interruptEffects = yield* Ref.make<Array<PendingOrchestrationEffectV2>>([]);
      const interrupted = yield* Effect.exit(
        dispatchRunInterrupt(
          {
            type: "run.interrupt",
            commandId: command.commandId,
            threadId: command.threadId,
            runId: target.id,
            holdQueue: true,
            ...(command.reason === undefined ? {} : { reason: command.reason }),
          },
          interruptEvents,
          interruptEffects,
        ),
      );
      // A failed interrupt may have written part of its events, so they are kept apart.
      if (Exit.isSuccess(interrupted)) {
        const written = yield* Ref.get(interruptEvents);
        const enqueued = yield* Ref.get(interruptEffects);
        yield* Ref.update(events, (existing) => [...existing, ...written]);
        yield* Ref.update(effects, (existing) => [...existing, ...enqueued]);
        yield* cancelIdleOrphans({ command, events, projection });
        yield* stopDelegatedTasks;
        return interrupted.value;
      }
      yield* Effect.logWarning("thread.stop could not interrupt the running turn", {
        threadId: command.threadId,
        runId: target.id,
        cause: interrupted.cause,
      });
    }
    const now = yield* DateTime.now;
    // Record that Stop reached the turn it could not interrupt and the thread's last executed
    // run, so a late tool call from their agent starts nothing.
    const executed = latestExecutedRun(projection.runs);
    const reached = new Map<RunId, OrchestrationV2Run>();
    if (target !== undefined) reached.set(target.id, target);
    if (executed !== null && !hasLiveRun({ runs: [executed] })) reached.set(executed.id, executed);
    for (const run of reached.values()) {
      yield* markStoppedRun({ command, events, thread: projection.thread, run, now });
    }
    // Record and item are written together, so an active record without a live item lost its end.
    const staleNative = (target === undefined ? projection.subagents : []).filter(
      (subagent) =>
        subagent.origin === "provider_native" &&
        subagent.runId !== null &&
        isOrchestrationV2WorkActive(subagent.status) &&
        !projection.turnItems.some(
          (item) => item.type === "subagent" && item.subagentId === subagent.id,
        ),
    );
    if (staleNative.length > 0) {
      const { nodes } = yield* projectionStore
        .getThreadRecords(command.threadId, ["nodes"])
        .pipe(mapDispatchError(command));
      const threadProjection = {
        nodes,
        subagents: projection.subagents,
        turnItems: projection.turnItems,
      };
      yield* endNativeSubagentTrees({
        command,
        events,
        dying: staleNative.map((subagent) => ({
          projection: threadProjection,
          subagent: nativeSubagentRef(subagent),
        })),
        childThreadIds: new Set(),
        now,
      });
    }
    yield* holdStoppedThread({ command, events, projection, cohortRunIds: [], now });
    yield* cancelIdleOrphans({ command, events, projection });
    yield* stopDelegatedTasks;
    return yield* stopPendingRestartContinuation({
      command,
      events,
      thread: projection.thread,
      run: executed ?? undefined,
      now,
    });
  });

  const dispatchCheckpointRollback = Effect.fn("Orchestrator.dispatchCheckpointRollback")(
    function* (
      command: Extract<OrchestrationV2Command, { readonly type: "checkpoint.rollback" }>,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
      effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
    ) {
      const projection = yield* loadProjectionForCommand(
        command,
        ["providerThreads", "checkpoints", "checkpointScopes", "runs", "providerTurns", "attempts"],
        { turnItemTypes: [], messageRoles: ["user"] },
      );
      if (projection.thread.deletedAt !== null) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Thread ${command.threadId} is deleted.`,
        });
      }
      const providerThread = projection.providerThreads.find(
        (candidate) => candidate.id === projection.thread.activeProviderThreadId,
      );
      if (providerThread === undefined) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "No active provider thread exists for rollback.",
        });
      }
      if (providerThread.providerSessionId === null) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Provider thread ${providerThread.id} has no provider session.`,
        });
      }

      const modelSelection = projection.thread.modelSelection;
      const capabilities = yield* providerAdapters.get(modelSelection.instanceId).pipe(
        Effect.flatMap((adapter) => adapter.getCapabilities()),
        Effect.mapError(
          (cause) =>
            new OrchestratorProviderAdapterError({
              commandId: command.commandId,
              providerInstanceId: modelSelection.instanceId,
              cause,
            }),
        ),
      );
      yield* mapDispatchError(command)(
        commandPolicy.ensureRollback({
          commandId: command.commandId,
          threadId: command.threadId,
          providerInstanceId: modelSelection.instanceId,
          capabilities,
        }),
      );

      const targetCheckpoint = projection.checkpoints.find(
        (candidate) => candidate.id === command.checkpointId,
      );
      if (targetCheckpoint === undefined) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Checkpoint ${command.checkpointId} was not found.`,
        });
      }
      const worktreePath = projection.thread.worktreePath;
      const taskFolder =
        command.restoreFiles === false || worktreePath === null
          ? null
          : yield* taskFolderStore.findContaining(worktreePath).pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestratorDispatchError({
                    commandId: command.commandId,
                    commandType: command.type,
                    cause,
                  }),
              ),
            );
      // A task folder's linked project folder has no snapshot; its repositories can still restore.
      const restoresRepositories =
        taskFolder !== null &&
        !taskFolder.projectIsWorktree &&
        projection.checkpointScopes.some(
          (scope) =>
            typeof scope.repositoryPath === "string" &&
            repositoryRewindCheckpoint(
              projection.checkpoints.filter((candidate) => candidate.scopeId === scope.id),
              targetCheckpoint.appRunOrdinal ?? 0,
            ) !== null,
        );
      // Missing or failed snapshots otherwise support conversation rewind only.
      if (
        targetCheckpoint.status !== "ready" &&
        !(targetCheckpoint.status === "error" && command.restoreFiles === false) &&
        !(
          targetCheckpoint.status === "missing" &&
          (command.restoreFiles === false || restoresRepositories)
        )
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Checkpoint ${command.checkpointId} is ${targetCheckpoint.status} and cannot be restored.`,
        });
      }
      const targetScope = projection.checkpointScopes.find(
        (candidate) => candidate.id === targetCheckpoint.scopeId,
      );
      if (targetScope === undefined) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Checkpoint scope ${targetCheckpoint.scopeId} was not found.`,
        });
      }
      if (targetScope.id !== command.scopeId) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Checkpoint ${command.checkpointId} belongs to scope ${targetScope.id}, not ${command.scopeId}.`,
        });
      }
      // A repository's checkpoints follow the thread's; they are not a place to rewind to.
      if (typeof targetScope.repositoryPath === "string") {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Checkpoint ${command.checkpointId} belongs to a tracked repository; roll back to the thread's own checkpoint instead.`,
        });
      }
      if (command.restoreFiles !== false) {
        const isolated = yield* isCheckpointRestoreIsolated(
          projection.thread,
          targetScope,
          taskFolder,
          {
            projects,
            path,
            fileSystem,
            projections: projectionStore,
          },
        ).pipe(
          Effect.mapError(
            (cause) =>
              new OrchestratorDispatchError({
                commandId: command.commandId,
                commandType: command.type,
                cause,
              }),
          ),
        );
        if (!isolated)
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: SHARED_WORKSPACE_RESTORE_MESSAGE,
          });
      }

      const targetOrdinal = targetCheckpoint.appRunOrdinal ?? 0;
      if (targetOrdinal > 0) {
        const targetRun = projection.runs.find((run) => run.ordinal === targetOrdinal);
        const targetProviderTurn =
          targetRun === undefined ? undefined : providerTurnForRun(projection, targetRun);
        if (
          targetRun === undefined ||
          targetRun.status === "rolled_back" ||
          targetProviderTurn === undefined
        ) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: `Cannot roll back to checkpoint ${targetCheckpoint.id}: its provider turn is unavailable.`,
          });
        }
        if (targetProviderTurn.providerThreadId !== providerThread.id) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: `Cannot roll back provider thread ${providerThread.id} to checkpoint ${targetCheckpoint.id}: target provider turn ${targetProviderTurn.id} belongs to provider thread ${targetProviderTurn.providerThreadId}.`,
          });
        }
      }

      const now = yield* DateTime.now;
      yield* emit(
        events,
        command,
      )({
        type: "thread.metadata-updated",
        threadId: command.threadId,
        providerInstanceId: projection.thread.providerInstanceId,
        occurredAt: now,
        payload: {
          ...projection.thread,
          rollbackRequestId: command.commandId,
          rollbackFailure: null,
          rollbackUnrestored: null,
          updatedAt: now,
        },
      });
      yield* emit(
        events,
        command,
      )({
        type: "checkpoint.rollback-requested",
        threadId: command.threadId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: {
          scopeId: targetScope.id,
          checkpointId: targetCheckpoint.id,
          requestedAt: now,
        },
      });
      yield* Ref.update(effects, (existing) => [
        ...existing,
        {
          id: `effect:${command.commandId}:provider-thread.rollback:${providerThread.id}:${targetCheckpoint.id}`,
          commandId: command.commandId,
          threadId: command.threadId,
          request: {
            type: "provider-thread.rollback",
            ...(command.restoreFiles === undefined ? {} : { restoreFiles: command.restoreFiles }),
            providerThreadId: providerThread.id,
            checkpointId: targetCheckpoint.id,
            scopeId: targetScope.id,
          },
        } satisfies PendingOrchestrationEffectV2,
      ]);
    },
  );

  const dispatchCheckpointRollbackFail = Effect.fn("Orchestrator.dispatchCheckpointRollbackFail")(
    function* (
      command: Extract<
        OrchestrationV2InternalCommand,
        { readonly type: "checkpoint.rollback.fail" }
      >,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    ) {
      const thread = yield* projectionStore
        .getThread(command.threadId)
        .pipe(mapDispatchError(command));
      if (thread.deletedAt !== null) return;
      if (thread.rollbackRequestId !== command.requestId) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Rollback ${command.requestId} is no longer the thread's current rollback.`,
        });
      }
      const now = yield* DateTime.now;
      yield* emit(
        events,
        command,
      )({
        type: "thread.metadata-updated",
        threadId: command.threadId,
        providerInstanceId: thread.providerInstanceId,
        occurredAt: now,
        payload: {
          ...thread,
          rollbackFailure: { requestId: command.requestId, message: command.message },
          updatedAt: now,
        },
      });
    },
  );

  /**
   * Thread lineage and fork origin are immutable, so this
   * is safe to read without holding either thread's dispatch lock.
   */
  const appOwnedSubagentParentThreadId = Effect.fn("Orchestrator.appOwnedSubagentParentThreadId")(
    function* (childThreadId: ThreadId) {
      const childThread = yield* projectionStore.getThread(childThreadId);
      const lineage = childThread.lineage;
      return lineage.relationshipToParent === "subagent" &&
        lineage.parentThreadId !== null &&
        childThread.forkedFrom?.type === "node"
        ? lineage.parentThreadId
        : undefined;
    },
  );

  const awaitsRestartContinuation = (run: OrchestrationV2Run) =>
    effectOutbox
      .get(EffectOutbox.restartContinuationEffectId(run.id))
      .pipe(
        Effect.map(
          Option.exists((effect) => effect.status === "pending" || effect.status === "running"),
        ),
      );

  const childAwaitsRestartContinuation = (
    runs: ReadonlyArray<OrchestrationV2Run>,
    resultRun: OrchestrationV2Run,
    settledContinuationOf?: RunId,
  ) =>
    Effect.forEach(
      runs.filter(
        (run) =>
          run.id !== settledContinuationOf &&
          (run.id === resultRun.id || runRanAfter(run, resultRun)),
      ),
      awaitsRestartContinuation,
    ).pipe(Effect.map((pending) => pending.includes(true)));

  const planDelegatedCompletionDelivery = Effect.fn(
    "orchestrationV2.planDelegatedCompletionDelivery",
  )(function* (input: {
    readonly parentProjection: Pick<
      OrchestrationV2ThreadProjection,
      "thread" | "messages" | "runs" | "subagents"
    >;
    readonly parentRun: OrchestrationV2Run | undefined;
    readonly task: OrchestrationV2Subagent;
    readonly updatedTask: OrchestrationV2Subagent;
    readonly now: DateTime.Utc;
  }) {
    const taskDelivery = input.updatedTask.completionDelivery;
    if (
      taskDelivery?.state === "acknowledged" ||
      taskDelivery?.state === "delivered" ||
      taskDelivery?.state === "disposed"
    ) {
      return {
        task: input.updatedTask,
        cohortUpdate: undefined,
        message: undefined,
        offer: false,
      };
    }
    const cohort = input.parentRun?.delegatedCompletion;
    if (
      input.parentRun === undefined ||
      input.parentProjection.thread.archivedAt !== null ||
      input.parentProjection.thread.deletedAt !== null ||
      (cohort !== undefined && cohort.disposition !== "open")
    ) {
      return {
        task: {
          ...input.updatedTask,
          completionDelivery: {
            state: "disposed" as const,
            observedByRunId: null,
          },
        },
        cohortUpdate: undefined,
        message: undefined,
        offer: false,
      };
    }
    // settled_only relies on a blocking wait that ends with the spawning turn; later results need another delivery path.
    if (
      (input.task.completionWake ?? "settled_only") === "settled_only" &&
      hasLiveRun({ runs: [input.parentRun] })
    ) {
      return {
        task: input.updatedTask,
        cohortUpdate: undefined,
        message: undefined,
        offer: false,
      };
    }

    const delivery = cohort?.delivery ?? null;
    const deliveryRun = completionDeliveryRun(input.parentProjection, delivery);
    if (delivery !== null) {
      if (deliveryRun?.status === "queued" && deliveryRun.userMessageId === delivery.messageId) {
        const taskIds = Array.from(new Set([...delivery.taskIds, input.task.id]));
        const message = completionDeliveryMessage(input.parentProjection, delivery);
        const nextCohort = {
          ...cohort!,
          delivery: {
            ...delivery,
            taskIds,
          },
        };
        return {
          task: {
            ...input.updatedTask,
            completionDelivery: {
              state: "claimed" as const,
              observedByRunId: null,
            },
          },
          cohortUpdate: { run: input.parentRun, cohort: nextCohort },
          message:
            message === undefined
              ? undefined
              : {
                  ...message,
                  text: delegatedCompletionWakeDetail(
                    taskIds,
                    input.parentProjection.subagents.map((task) =>
                      task.id === input.updatedTask.id ? input.updatedTask : task,
                    ),
                  ),
                  delegatedCompletion: {
                    parentRunId: input.parentRun.id,
                    generation: delivery.generation,
                    taskIds,
                  },
                  updatedAt: input.now,
                },
          offer: false,
        };
      }
      if (deliveryRun !== undefined) {
        // The terminal-run listener reserves successor wakes; keep racing siblings pending to avoid competing deliveries.
        return {
          task: {
            ...input.updatedTask,
            completionDelivery: {
              state: "pending" as const,
              observedByRunId: null,
            },
          },
          cohortUpdate: undefined,
          message: undefined,
          offer: false,
        };
      }
      const taskIds = Array.from(new Set([...delivery.taskIds, input.task.id]));
      const nextCohort = {
        ...cohort!,
        delivery: {
          ...delivery,
          taskIds,
        },
      };
      return {
        task: {
          ...input.updatedTask,
          completionDelivery: {
            state: "claimed" as const,
            observedByRunId: null,
          },
        },
        cohortUpdate: { run: input.parentRun, cohort: nextCohort },
        message: undefined,
        offer: true,
      };
    }

    const generation = cohort?.nextGeneration ?? 1;
    const messageId = yield* mapDelegatedCompletionError(
      idAllocator.allocate.message({
        threadId: input.parentRun.threadId,
        ordinal:
          (yield* mapDelegatedCompletionError(
            projectionStore.getMessageCount(input.parentRun.threadId),
          )) + 1,
      }),
    );
    const nextCohort = {
      ...cohort,
      disposition: "open" as const,
      nextGeneration: generation + 1,
      delivery: {
        generation,
        messageId,
        taskIds: [input.task.id],
      },
    };
    return {
      task: {
        ...input.updatedTask,
        completionDelivery: {
          state: "claimed" as const,
          observedByRunId: null,
        },
      },
      cohortUpdate: { run: input.parentRun, cohort: nextCohort },
      message: undefined,
      offer: true,
    };
  });

  // A finished delegate otherwise keeps its provider process until the idle timeout. Callers hold
  // the parent lock; the child lock orders this after any follow-up that started a run meanwhile.
  const releaseFinishedDelegateSessions = Effect.fn("Orchestrator.releaseFinishedDelegateSessions")(
    function* (childThreadId: ThreadId, resultRunId: RunId, taskId: NodeId) {
      yield* threadDispatch.withLock(
        childThreadId,
        Effect.gen(function* () {
          const { controls: child, progress } = yield* readDelegatedChildControls(childThreadId, [
            taskId,
          ]);
          // Unawaited background tasks still allow a result but die with the process; the idle
          // timer keeps their process pinned.
          if (
            progress.state !== "result_available" ||
            child.providerThreads.some((thread) => (thread.pendingBackgroundTasks ?? []).length > 0)
          )
            return;
          const { providerSessions } = yield* projectionStore.getThreadRecords(childThreadId, [
            "providerSessions",
          ]);
          for (const session of providerSessions) {
            // Shared processes unload their threads themselves; only a per-thread process lingers.
            if (
              session.status === "stopped" ||
              session.status === "error" ||
              session.capabilities.sessions.supportsMultipleProviderThreadsPerSession
            )
              continue;
            yield* dispatchWithReceiptEffect({
              type: "provider-session.detach",
              commandId: CommandId.make(
                `command:system:delegated-task-release:${resultRunId}:${session.id}`,
              ),
              threadId: childThreadId,
              providerSessionId: session.id,
              reason: "Delegated task finished.",
            });
          }
        }),
      );
    },
    Effect.catchCause((cause) =>
      Effect.logWarning("Failed to release a finished delegate's provider session", { cause }),
    ),
  );

  const readAllDelegatedChildControls = (childThreadId: ThreadId) =>
    projectionStore.getThreadRecords(
      childThreadId,
      ["runs", "messages", "subagents", "providerThreads"],
      { messageRoles: ["user"], delegatedTaskMessagesOnly: true },
    );

  const readDelegatedChildControls = Effect.fn("Orchestrator.readDelegatedChildControls")(
    function* (childThreadId: ThreadId, taskIds: ReadonlyArray<NodeId>) {
      // Progress tells a held wake from a held message the user wrote by the run's message.
      const withHeldMessages = Effect.fn("Orchestrator.readHeldRunMessages")(function* <
        A extends Omit<DelegatedChildControls, "runsFloor">,
      >(read: A) {
        const heldRunIds = read.runs.flatMap((run) =>
          run.status === "queued" && run.queueHeld === true ? [run.id] : [],
        );
        if (heldRunIds.length === 0) return read;
        const { messages } = yield* projectionStore.getThreadRecords(childThreadId, ["messages"], {
          messageRoles: ["user"],
          messageRunIds: heldRunIds,
        });
        return { ...read, messages: [...read.messages, ...messages] };
      });
      const controls: DelegatedChildControls = yield* withHeldMessages(
        yield* projectionStore.getDelegatedChildControls(childThreadId, {
          taskIds,
          windowSize: DELEGATED_CHILD_RUN_WINDOW,
        }),
      );
      const progress = delegatedTaskProgress(controls);
      // The latest result may have ended before the runs read above; then read them all.
      if (
        controls.runsFloor !== undefined &&
        (progress.resultRun === undefined || !ranSince(progress.resultRun, controls.runsFloor))
      ) {
        const all = yield* withHeldMessages(yield* readAllDelegatedChildControls(childThreadId));
        return { controls: all, progress: delegatedTaskProgress(all) };
      }
      return { controls, progress };
    },
  );

  /**
   * Callers must hold the parent thread's dispatch lock: wake-policy updates the same
   * subagent row with full-row payloads, so unserialized writers clobber policy or terminal status.
   */
  const finalizeAppOwnedSubagentTask = Effect.fn("Orchestrator.finalizeAppOwnedSubagentTask")(
    function* (
      childControls: DelegatedChildControls,
      options: {
        readonly settledContinuationOf?: RunId;
        readonly syncRunId?: RunId;
        readonly task: OrchestrationV2Subagent;
        readonly resultRun?: OrchestrationV2Run;
      },
    ) {
      const childThreadId = childControls.thread.id;
      const forkedFrom = childControls.thread.forkedFrom;
      if (
        childControls.thread.lineage.relationshipToParent !== "subagent" ||
        childControls.thread.lineage.parentThreadId === null ||
        forkedFrom?.type !== "node"
      ) {
        return;
      }
      const taskRuns = delegatedTaskRuns(childControls, options.task.id);
      const childRun =
        taskRuns.length === 0
          ? options.task.id === forkedFrom.nodeId
            ? options.resultRun
            : undefined
          : delegatedTaskResultRun(taskRuns);
      if (childRun === undefined) return;
      let outcome = runOutcome(childRun);
      let terminalStatus = delegatedTaskTerminalStatus(outcome);
      if (terminalStatus === null) {
        if (childRun.delegatedTaskId === undefined || childRun.id !== options.syncRunId) return;
        const task = options.task;
        const status: OrchestrationV2Subagent["status"] =
          childRun.status === "queued"
            ? childRun.queueHeld === true
              ? "idle"
              : "pending"
            : childRun.status === "waiting"
              ? "waiting"
              : "running";
        if (task.result !== null || task.status === status) return;
        const parent = yield* projectionStore.getThreadRecords(
          childControls.thread.lineage.parentThreadId,
          ["nodes", "turnItems"],
          { nodeIds: [task.id], turnItemNodeIds: [task.id], turnItemTypes: ["subagent"] },
        );
        const now = yield* DateTime.now;
        const scope = {
          threadId: parent.thread.id,
          ...(task.runId === null ? {} : { runId: task.runId }),
          nodeId: task.id,
          providerInstanceId: task.providerInstanceId,
          occurredAt: now,
        };
        const node = parent.nodes.find((row) => row.id === task.id);
        const item = parent.turnItems.find(
          (row) => row.type === "subagent" && row.subagentId === task.id,
        );
        yield* writeSystemEvents([
          {
            ...scope,
            type: "subagent.updated",
            payload: { ...task, status, completedAt: null, updatedAt: now },
          },
          ...(node === undefined
            ? []
            : [
                {
                  ...scope,
                  type: "node.updated" as const,
                  payload: { ...node, status, completedAt: null },
                },
              ]),
          ...(item === undefined
            ? []
            : [
                {
                  ...scope,
                  type: "turn-item.updated" as const,
                  payload: { ...item, status, completedAt: null, updatedAt: now },
                },
              ]),
        ]);
        return;
      }
      // A follow-up ends with the work it awaits, as the original task does. A cancelled task
      // does not wait for the background work its cancel is stopping.
      if (
        delegatedTaskAwaitsWork(
          taskRuns,
          options.task.cancelledRunId === undefined
            ? childControls
            : { subagents: childControls.subagents, providerThreads: [] },
        )
      )
        return;
      if (
        yield* childAwaitsRestartContinuation(
          taskRuns.length === 0 ? childControls.runs : taskRuns,
          childRun,
          options?.settledContinuationOf,
        )
      ) {
        return;
      }

      // A run queued behind the report can end the task without saying anything.
      const reportFrom = { ...childRun, status: outcome };
      let reportRuns = delegatedTaskReportRuns(childControls, reportFrom);
      if (!reportRunsRead(childControls, reportFrom, reportRuns)) {
        reportRuns = delegatedTaskReportRuns(
          yield* readAllDelegatedChildControls(childThreadId),
          reportFrom,
        );
      }
      const resultRunIds = [childRun.id, ...reportRuns.map((run) => run.id)];
      const childResult = yield* projectionStore.getThreadRecords(
        childThreadId,
        ["messages", "turnItems", "providerTurns", "attempts"],
        {
          messageRoles: ["assistant"],
          messageRunIds: resultRunIds,
          turnItemRunIds: resultRunIds,
          turnItemTypes: [...SUBAGENT_RESULT_TURN_ITEM_TYPES, "run_interrupt_request"],
          providerTurnAttemptIds: [childRun, ...reportRuns].flatMap(
            (run) => run.activeAttemptId ?? [],
          ),
          attemptIds: childRun.activeAttemptId === null ? [] : [childRun.activeAttemptId],
        },
      );
      // A steered run's attempt can point at a provider turn that another attempt started.
      const attemptTurnId = childResult.attempts[0]?.providerTurnId;
      const steeredTurns =
        attemptTurnId == null ||
        childResult.providerTurns.some((turn) => turn.runAttemptId === childRun.activeAttemptId)
          ? []
          : (yield* projectionStore.getThreadRecords(childThreadId, ["providerTurns"], {
              providerTurnIds: [attemptTurnId],
            })).providerTurns;
      const childProjection = {
        ...childControls,
        runs: reportRuns,
        messages: childResult.messages,
        turnItems: childResult.turnItems,
        providerTurns: [...childResult.providerTurns, ...steeredTurns],
        attempts: childResult.attempts,
      };
      const parentThreadId = childControls.thread.lineage.parentThreadId;
      // The task's node and turn item share its id.
      const parentTask = yield* projectionStore.getThreadRecords(
        parentThreadId,
        ["subagents", "nodes", "turnItems"],
        {
          subagentIds: [options.task.id],
          nodeIds: [options.task.id],
          turnItemNodeIds: [options.task.id],
          turnItemTypes: ["subagent"],
        },
      );
      const task = parentTask.subagents.find(
        (candidate) =>
          candidate.id === options.task.id &&
          candidate.origin === "app_owned" &&
          candidate.childThreadId === childThreadId,
      );
      if (task === undefined) {
        return;
      }
      // A cancelled task's completed run ends it interrupted, as does one whose provider turn its
      // parent's Stop interrupted to kill background work. Stop's marker on an idle run names no
      // provider turn and interrupted nothing.
      const cancelled = task.cancelledRunId === childRun.id;
      const stopped =
        task.completionDelivery?.state === "disposed" &&
        childResult.turnItems.some(
          (item) =>
            item.runId === childRun.id &&
            item.type === "run_interrupt_request" &&
            item.providerTurnId !== null,
        );
      if ((cancelled || stopped) && terminalStatus === "completed")
        outcome = terminalStatus = "interrupted";
      // Every result the child sent is among its own transfers, far fewer than the parent's.
      const childTransfers = yield* projectionStore.getThreadRecords(childThreadId, [
        "contextTransfers",
      ]);
      const existingResultTransfer = childTransfers.contextTransfers.find(
        (transfer) =>
          transfer.type === "subagent_result" &&
          transfer.sourceThreadId === childThreadId &&
          transfer.targetThreadId === parentThreadId &&
          (transfer.sourcePoint.runId === childRun.id ||
            (options.task.id === forkedFrom.nodeId && transfer.sourcePoint.runId === undefined)),
      );
      if (existingResultTransfer !== undefined) {
        return;
      }

      const now = yield* DateTime.now;
      const result = subagentResultForRun(childProjection, { ...childRun, status: outcome });
      const resultText = isCodexWorkspaceRoutingFailure(
        latestRootProviderFailure(childRun, childProjection.turnItems),
      )
        ? `${result.text}\n\nResume the child with continuationOfRunId: ${childRun.id}`
        : result.text;
      const { parentRun, ...parentProjection } = yield* readDelegatedCompletionPlanRecords(
        parentThreadId,
        task,
      );
      const parentNode = parentTask.nodes.find((candidate) => candidate.id === task.id);
      const parentTurnItem = parentTask.turnItems.find(
        (candidate) => candidate.type === "subagent" && candidate.subagentId === task.id,
      );
      const executedModel = latestProviderTurnForAttempt(
        childProjection.providerTurns,
        childRun.activeAttemptId,
      )?.model;
      const ended: OrchestrationV2Subagent = {
        ...task,
        providerThreadId: childRun.providerThreadId,
        status: terminalStatus,
        result: resultText,
        ...((task.completionDelivery?.state === "disposed" ||
          task.completionDelivery?.state === "acknowledged") &&
        task.completionDelivery.observedByRunId !== null &&
        task.result !== resultText
          ? { completionDelivery: { state: task.completionDelivery.state, observedByRunId: null } }
          : {}),
        completedAt: now,
        updatedAt: now,
        // The cancelling parent gets no wake, and the task records the run it settled from.
        ...(cancelled
          ? {
              cancelledRunId: childRun.id,
              completionDelivery: { state: "disposed" as const, observedByRunId: null },
            }
          : {}),
      };
      const thread =
        task.review?.subject === undefined
          ? { messages: [], runs: [], attempts: [], runtimeRequests: [] }
          : yield* projectionStore.getThreadRecords(
              childThreadId,
              ["messages", "runs", "attempts", "runtimeRequests"],
              { messageRoles: ["user", "system"] },
            );
      const updatedTask = withReviewOutcome(
        ended,
        openingTurnOf({
          // This command's own run changes are not stored yet.
          thread: { ...thread, runs: [...thread.runs, ...childControls.runs, childRun] },
          isInstruction: (message) => message.text === task.prompt,
          output: childRun.output,
          // The run that answered, which a failover can move off the account the task asked for.
          reviewer: {
            driver:
              childProjection.providerThreads.find(
                (thread) => thread.id === childRun.providerThreadId,
              )?.driver ?? task.driver,
            providerInstanceId: childRun.providerInstanceId,
            model: childRun.modelSelection.model,
            ...(executedModel === undefined ? {} : { executedModel }),
          },
        }),
      );
      const completionPlan = yield* planDelegatedCompletionDelivery({
        parentProjection,
        parentRun,
        task,
        updatedTask,
        now,
      });
      const resultTransferId = yield* idAllocator.allocate.contextTransfer({
        sourceThreadId: childThreadId,
        targetThreadId: parentThreadId,
        type: "subagent_result",
      });
      const resultTransfer: OrchestrationV2ContextTransfer = {
        id: resultTransferId,
        type: "subagent_result",
        sourceThreadId: childThreadId,
        targetThreadId: parentThreadId,
        sourcePoint: {
          ...contextSourcePointForRun(childProjection, childRun),
          ...(result.turnItemId === null ? {} : { turnItemId: result.turnItemId }),
        },
        basePoint: null,
        sourceProviderInstanceId: childRun.providerInstanceId,
        targetProviderInstanceId:
          parentRun?.providerInstanceId ?? parentProjection.thread.providerInstanceId,
        targetRunId: parentRun?.id ?? null,
        status: "consumed",
        resolution: null,
        createdBy: "system",
        error: null,
        createdAt: now,
        updatedAt: now,
        consumedAt: now,
      };

      const completionEvents: ReadonlyArray<Omit<OrchestrationV2DomainEvent, "id">> = [
        {
          type: "subagent.updated",
          threadId: parentThreadId,
          ...(task.runId === null ? {} : { runId: task.runId }),
          nodeId: task.id,
          driver: task.driver,
          occurredAt: now,
          payload: completionPlan.task,
        },
        ...delegatedCompletionPlanEvents(
          parentThreadId,
          completionPlan,
          parentProjection.thread.providerInstanceId,
          now,
        ),
        ...(parentNode === undefined
          ? []
          : [
              {
                type: "node.updated" as const,
                threadId: parentThreadId,
                ...(parentNode.runId === null ? {} : { runId: parentNode.runId }),
                nodeId: parentNode.id,
                driver: task.driver,
                occurredAt: now,
                payload: {
                  ...parentNode,
                  status: terminalStatus,
                  providerThreadId: childRun.providerThreadId,
                  completedAt: now,
                },
              },
            ]),
        ...(parentTurnItem === undefined
          ? []
          : [
              {
                type: "turn-item.updated" as const,
                threadId: parentThreadId,
                ...(parentTurnItem.runId === null ? {} : { runId: parentTurnItem.runId }),
                ...(parentTurnItem.nodeId === null ? {} : { nodeId: parentTurnItem.nodeId }),
                driver: task.driver,
                occurredAt: now,
                payload: {
                  ...parentTurnItem,
                  status: terminalStatus,
                  result: resultText,
                  completedAt: now,
                  updatedAt: now,
                },
              },
            ]),
        {
          type: "context-transfer.created",
          threadId: parentThreadId,
          ...(parentRun === undefined ? {} : { runId: parentRun.id }),
          providerInstanceId: childRun.providerInstanceId,
          occurredAt: now,
          payload: resultTransfer,
        },
      ];
      yield* writeSystemEvents(completionEvents);
      yield* releaseFinishedDelegateSessions(childThreadId, childRun.id, task.id);

      if (completionPlan.offer && completionPlan.cohortUpdate !== undefined) {
        yield* offerDelegatedCompletionDelivery(parentThreadId, completionPlan.cohortUpdate.run.id);
      }
    },
  );

  // A waiting run has ended its turn, so its task waits only on the work it left.
  const progressAfterTurn = (child: Parameters<typeof delegatedTaskProgress>[0]) =>
    delegatedTaskProgress({
      ...child,
      runs: child.runs.map((run) =>
        run.status === "waiting" ? { ...run, status: "completed" as const } : run,
      ),
    });

  const finalizeAppOwnedSubagent = Effect.fn("Orchestrator.finalizeAppOwnedSubagent")(function* (
    childThreadId: ThreadId,
    options?: { readonly settledContinuationOf?: RunId; readonly syncRunId?: RunId },
  ) {
    const child = yield* projectionStore.getThreadRecords(childThreadId, ["contextTransfers"]);
    const parentThreadId = child.thread.lineage.parentThreadId;
    const forkedFrom = child.thread.forkedFrom;
    if (
      child.thread.lineage.relationshipToParent !== "subagent" ||
      parentThreadId === null ||
      forkedFrom?.type !== "node"
    )
      return;
    // Each task of this child names it, so the parent's other tasks stay unread.
    const parent = yield* projectionStore.getThreadRecords(parentThreadId, ["subagents"], {
      subagentChildThreadIds: [childThreadId],
    });
    const resultSent = child.contextTransfers.some(
      (transfer) =>
        transfer.type === "subagent_result" &&
        transfer.sourceThreadId === childThreadId &&
        transfer.targetThreadId === parentThreadId,
    );
    const openTasks = parent.subagents.filter(
      (task) =>
        task.origin === "app_owned" &&
        task.childThreadId === childThreadId &&
        !(task.result !== null && resultSent),
    );
    const { controls: childControls, progress } = yield* readDelegatedChildControls(
      childThreadId,
      openTasks.map((task) => task.id),
    );
    const cancelAwaitsWork = progress.state === "working" && !progress.onlyAwaitsUserRun;
    for (const task of openTasks) {
      // A cancelled task does not wait for the work its cancel is stopping.
      const cancelled = task.cancelledRunId !== undefined;
      if (
        task.id === forkedFrom.nodeId &&
        (cancelled ? cancelAwaitsWork : progress.state !== "result_available")
      )
        continue;
      yield* finalizeAppOwnedSubagentTask(childControls, {
        ...options,
        task,
        ...(progress.resultRun === undefined ? {} : { resultRun: progress.resultRun }),
      });
    }

    // Only the run a cancelled task settled from ends with it. The row read above has no
    // such run yet when this call settled the task, from the same result run.
    const { resultRun } = progress;
    const resultTaskId = resultRun?.delegatedTaskId ?? forkedFrom.nodeId;
    const resultTask = parent.subagents.find((task) => task.id === resultTaskId);
    const taskCancelled =
      resultTask?.cancelledRunId !== undefined && resultTask.cancelledRunId === resultRun?.id;
    if (
      resultRun === undefined ||
      (taskCancelled ? cancelAwaitsWork : progress.state !== "result_available")
    )
      return;
    const status = delegatedTaskTerminalStatus(runOutcome(resultRun));
    if (status !== "interrupted" && status !== "cancelled" && !taskCancelled) return;
    if (
      yield* childAwaitsRestartContinuation(
        childControls.runs,
        resultRun,
        options?.settledContinuationOf,
      )
    )
      return;
    // Callers hold the parent lock; dismiss takes the child lock, as follow-up intake does.
    const { runtimeRequests } = yield* projectionStore.getThreadRecords(childThreadId, [
      "runtimeRequests",
    ]);
    const pendingQuestions = runtimeRequests.filter(
      (request) =>
        request.status === "pending" &&
        request.kind === "user_input" &&
        request.responseCapability.type === "message",
    );
    if (pendingQuestions.length === 0) return;
    const { nodes } = yield* projectionStore.getThreadRecords(childThreadId, ["nodes"]);
    const resultRunIds = new Set<RunId>();
    let run: OrchestrationV2Run | undefined = resultRun;
    while (run !== undefined && !resultRunIds.has(run.id)) {
      resultRunIds.add(run.id);
      const previousRunId: RunId | undefined = run.restartContinuationOfRunId;
      run =
        previousRunId === undefined
          ? undefined
          : (childControls.runs.find((candidate) => candidate.id === previousRunId) ??
            (yield* projectionStore.getRun(childThreadId, previousRunId)));
    }
    for (const request of pendingQuestions) {
      if (
        nodes.some(
          (node) =>
            node.id === request.nodeId && node.runId !== null && resultRunIds.has(node.runId),
        )
      ) {
        yield* dispatchWithReceipt({
          type: "thread.user-input.dismiss",
          commandId: CommandId.make(`command:system:delegated-task-question:${request.id}`),
          threadId: childThreadId,
          requestId: request.id,
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Failed to dismiss task question", {
              requestId: request.id,
              cause,
            }),
          ),
        );
      }
    }
  });

  const finalizeDelegatedCompletionDelivery = Effect.fn(
    "Orchestrator.finalizeDelegatedCompletionDelivery",
  )(function* (threadId: ThreadId, runId: RunId) {
    // Ordinary turns do not own a delegated delivery. Read just their input
    // before loading the cohort state needed to settle an actual delivery.
    const message = yield* projectionStore.getRunMessage(threadId, runId);
    if (message?.delegatedCompletion === undefined) return;
    const projection = yield* projectionStore.getThreadRecords(
      threadId,
      ["runs", "messages", "subagents"],
      {
        runIds: [runId, message.delegatedCompletion.parentRunId],
        messageIds: [message.id],
        subagentRunIds: [message.delegatedCompletion.parentRunId],
      },
    );
    const deliveryRun = projection.runs.find((candidate) => candidate.id === runId);
    const deliveryMessage =
      deliveryRun === undefined
        ? undefined
        : projection.messages.find((candidate) => candidate.id === deliveryRun.userMessageId);
    const messageOwnership = deliveryMessage?.delegatedCompletion;
    if (deliveryRun === undefined || messageOwnership === undefined) {
      return;
    }
    const parentRun = projection.runs.find(
      (candidate) => candidate.id === messageOwnership.parentRunId,
    );
    const cohort = parentRun?.delegatedCompletion;
    const delivery = cohort?.delivery;
    if (
      parentRun === undefined ||
      cohort === undefined ||
      delivery === null ||
      delivery === undefined ||
      delivery.messageId !== deliveryRun.userMessageId ||
      delivery.generation !== messageOwnership.generation
    ) {
      return;
    }

    const now = yield* DateTime.now;
    const nextTaskStates = new Map<
      OrchestrationV2Subagent["id"],
      OrchestrationV2Subagent["completionDelivery"]
    >();
    for (const task of projection.subagents) {
      if (
        task.origin !== "app_owned" ||
        task.runId !== parentRun.id ||
        !delivery.taskIds.includes(task.id) ||
        task.completionDelivery?.state !== "claimed"
      ) {
        continue;
      }
      nextTaskStates.set(task.id, {
        state: deliveryRun.status === "cancelled" ? "pending" : "delivered",
        observedByRunId: null,
      });
    }
    const pendingTaskIds = projection.subagents
      .filter(
        (task) =>
          task.origin === "app_owned" &&
          task.runId === parentRun.id &&
          isTerminalDelegatedTaskStatus(task.status) &&
          (task.completionDelivery?.state === "pending" ||
            nextTaskStates.get(task.id)?.state === "pending"),
      )
      .map((task) => task.id);
    const canReserveFollowUp =
      cohort.disposition === "open" &&
      projection.thread.archivedAt === null &&
      projection.thread.deletedAt === null &&
      pendingTaskIds.length > 0;
    const nextDelivery = canReserveFollowUp
      ? {
          generation: cohort.nextGeneration,
          messageId: yield* mapDelegatedCompletionError(
            idAllocator.allocate.message({
              threadId,
              ordinal:
                (yield* mapDelegatedCompletionError(
                  projectionStore.getMessageCount(projection.thread.id),
                )) + 1,
            }),
          ),
          taskIds: pendingTaskIds,
        }
      : null;
    if (nextDelivery !== null) {
      for (const taskId of pendingTaskIds) {
        nextTaskStates.set(taskId, {
          state: "claimed",
          observedByRunId: null,
        });
      }
    }
    const taskEvents = projection.subagents.flatMap((task) => {
      const completionDelivery = nextTaskStates.get(task.id);
      if (completionDelivery === undefined) {
        return [];
      }
      return [
        {
          type: "subagent.updated" as const,
          threadId,
          ...(task.runId === null ? {} : { runId: task.runId }),
          nodeId: task.id,
          driver: task.driver,
          providerInstanceId: task.providerInstanceId,
          occurredAt: now,
          payload: {
            ...task,
            completionDelivery,
            updatedAt: now,
          },
        },
      ];
    });
    yield* writeSystemEvents([
      ...taskEvents,
      delegatedCompletionUpdated(
        parentRun,
        {
          ...cohort,
          nextGeneration: nextDelivery === null ? cohort.nextGeneration : cohort.nextGeneration + 1,
          delivery: nextDelivery,
        },
        now,
      ),
    ]);
    if (nextDelivery !== null) {
      yield* offerDelegatedCompletionDelivery(threadId, parentRun.id);
    }
  });

  const dispatchNotificationAccepted = Effect.fn("orchestrationV2.notificationAccepted")(function* (
    command: Extract<OrchestrationV2Command, { type: "notification.delivery.accept" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    const projection = yield* getProjectionWithPendingEvents(command.threadId, events);
    const now = yield* DateTime.now;
    const parentRunId = yield* acceptDelegatedCompletionDelivery({
      command,
      events,
      projection,
      messageId: command.messageId,
      now,
    });
    if (parentRunId === undefined) {
      yield* emit(
        events,
        command,
      )({
        type: "thread.metadata-updated",
        threadId: command.threadId,
        occurredAt: now,
        payload: projection.thread,
      });
    }
  });

  const dispatchUnsupported = (command: OrchestrationV2ServerCommand) =>
    Effect.fail(
      new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
      }),
    );

  const dispatchOnce = Effect.fn("orchestrationV2.dispatch.once")(function* (
    command: OrchestrationV2ServerCommand,
    sideChatIds: ReadonlyArray<ThreadId>,
  ): Effect.fn.Return<
    {
      readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
      readonly effects: ReadonlyArray<PendingOrchestrationEffectV2>;
      readonly cancelUnsettledEffects?: {
        readonly effectTypes: ReadonlyArray<OrchestrationEffectRequestV2["type"]>;
        readonly reason: string;
      };
      readonly repoCapAdmitOutcome?: "admit" | "draining" | "busy";
    },
    OrchestratorV2Error
  > {
    yield* Effect.annotateCurrentSpan({
      "orchestration_v2.command_id": command.commandId,
      "orchestration_v2.command_type": command.type,
      "orchestration_v2.thread_id": commandThreadId(command),
    });

    const events = yield* Ref.make<Array<OrchestrationV2DomainEvent>>([]);
    const effects = yield* Ref.make<Array<PendingOrchestrationEffectV2>>([]);
    let cancelUnsettledEffects:
      | {
          readonly effectTypes: ReadonlyArray<OrchestrationEffectRequestV2["type"]>;
          readonly reason: string;
        }
      | undefined;
    let repoCapAdmitOutcome: "admit" | "draining" | "busy" | undefined;
    switch (command.type) {
      case "thread.create": {
        yield* dispatchThreadCreate(command, events);
        const initialMessage = threadCreateInitialMessage(command);
        if (initialMessage !== undefined) {
          cancelUnsettledEffects = yield* dispatchMessage(
            withoutGuestAttribution(initialMessage),
            events,
            effects,
          );
        }
        break;
      }
      case "thread.visit":
        yield* dispatchThreadVisit(command, events);
        break;
      case "thread.auto-settle": {
        // Recheck live state; changes and explicit overrides take precedence over the sweep snapshot.
        const thread = yield* projectionStore
          .getThread(command.threadId)
          .pipe(
            Effect.mapError(
              (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
            ),
          );
        if (
          thread.settledOverride !== null ||
          DateTime.toEpochMillis(thread.updatedAt) > DateTime.toEpochMillis(command.snapshotAt)
        ) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: `Thread ${command.threadId} changed before automatic settlement.`,
          });
        }
        // A native subagent resumes on its parent's run without touching its own thread.
        if (thread.lineage.relationshipToParent === "subagent") {
          const [candidate] = yield* projectionStore
            .getSettlementCandidates(command.threadId)
            .pipe(
              Effect.mapError(
                (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
              ),
            );
          if (!autoSettleParentHolds(candidate, command)) {
            return yield* new OrchestratorDispatchError({
              commandId: command.commandId,
              commandType: command.type,
              cause: `Thread ${command.threadId}'s parent changed before automatic settlement.`,
            });
          }
        }
        // The completion reaction starts or holds the queue just after a run ends; settling
        // first would cancel an automatic wake it was about to start.
        const { runs } = yield* loadProjectionForCommand(command, ["runs"]);
        const endedAt = latestExecutedRun(runs)?.completedAt;
        if (
          endedAt != null &&
          runs.some((run) => run.status === "queued") &&
          Math.abs(DateTime.toEpochMillis(yield* DateTime.now) - DateTime.toEpochMillis(endedAt)) <
            QUEUED_TURN_START_GRACE_MS
        ) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: `Thread ${command.threadId} has a queued run that may still start.`,
          });
        }
        yield* dispatchThreadMutation(
          {
            type: "thread.settle",
            commandId: command.commandId,
            threadId: command.threadId,
            ...(command.settledAt === undefined ? {} : { settledAt: command.settledAt }),
          },
          events,
          effects,
          { autoSettledReason: command.settledReason },
        );
        break;
      }
      case "thread.delete": {
        const now = yield* DateTime.now;
        const planDeletion = Effect.fn("Orchestrator.planDeletion")(function* (
          deletion: typeof command,
        ) {
          const projection = yield* projectionStore
            .getThreadRecords(deletion.threadId, [
              "runs",
              "attempts",
              "nodes",
              "runtimeRequests",
              "subagents",
              "providerSessions",
            ])
            .pipe(
              Effect.mapError(
                (cause) => new OrchestratorProjectionError({ threadId: deletion.threadId, cause }),
              ),
            );
          return yield* mapDispatchError(command)(
            planThreadDeletion({
              command: deletion,
              projection,
              attachmentIds: yield* projectionStore
                .getThreadAttachmentIds(deletion.threadId)
                .pipe(mapDispatchError(command)),
              now,
              idAllocator,
            }),
          );
        });
        // Checked under the thread lock: a message sent since the client looked keeps the thread.
        if (command.onlyIfUnused === true) {
          const usage = yield* projectionStore
            .getThreadRecords(command.threadId, ["runs", "messages"])
            .pipe(
              Effect.mapError(
                (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
              ),
            );
          if (usage.runs.length > 0 || usage.messages.length > 0) {
            return { events: [], effects: [] };
          }
        }
        // The dispatch wrapper holds each side chat's lock, so none can commit after this plan.
        const plans = [
          yield* planDeletion(command),
          ...(yield* Effect.forEach(sideChatIds, (threadId) =>
            planDeletion({
              ...command,
              commandId: CommandId.make(`${command.commandId}:side-chat:${threadId}`),
              threadId,
            }),
          )),
        ];
        return {
          events: plans.flatMap((plan) => plan.events),
          effects: plans.flatMap((plan) => plan.effects),
          // A continuation would hold off the purge, and a late title would bring text back.
          cancelUnsettledEffects: {
            effectTypes: ["provider-runtime.continue", "thread-title.generate"],
            reason: "Thread deleted.",
          },
        };
      }
      case "thread.archive":
      case "thread.unarchive": {
        const parentArchivedAt = (yield* findThread(command.threadId))?.archivedAt ?? null;
        yield* dispatchThreadMutation(command, events, effects);
        // Unarchive restores the side chats this parent's archive took, not ones archived before it.
        for (const threadId of sideChatIds) {
          const sideChatArchivedAt = (yield* findThread(threadId))?.archivedAt ?? null;
          const follows =
            command.type === "thread.archive"
              ? sideChatArchivedAt === null
              : sideChatArchivedAt !== null &&
                parentArchivedAt !== null &&
                DateTime.toEpochMillis(sideChatArchivedAt) >=
                  DateTime.toEpochMillis(parentArchivedAt);
          if (!follows) continue;
          // Archive refuses a side chat still waiting on delegated tasks, so it stays active.
          if (command.type === "thread.archive") {
            const { subagents } = yield* projectionStore
              .getThreadRecords(threadId, ["subagents"])
              .pipe(mapDispatchError(command));
            if (hasRunningDelegatedTasks(subagents)) continue;
          }
          yield* dispatchThreadMutation(
            {
              ...command,
              commandId: CommandId.make(`${command.commandId}:side-chat:${threadId}`),
              threadId,
            },
            events,
            effects,
            { cascadeSideChat: true },
          );
        }
        break;
      }
      case "thread.settle":
      case "thread.unsettle":
      case "thread.snooze":
      case "thread.unsnooze":
      case "thread.auto-settle.set":
      case "thread.later.set":
      case "thread.pin":
      case "thread.unpin":
      case "thread.pin.reorder":
      case "thread.active.reorder":
      case "thread.tag.set":
      case "thread.notification-level.set":
      case "thread.color.set":
      case "thread.folder.set":
      case "thread.artifact.hide":
      case "thread.mark-unread":
      case "thread.limit-recovery.arm":
      case "thread.organize-after-run.set":
      case "thread.pull-request.link":
      case "thread.pull-request.unlink":
      case "thread.pull-request-link.sync":
      case "thread.issue.link":
      case "thread.issue.unlink":
      case "thread.pull-request.watch":
      case "thread.pull-request.sync":
      case "thread.title.regeneration.complete":
      case "thread.runtime-mode.set":
      case "thread.interaction-mode.set":
      case "thread.model-selection.set":
      case "provider.switch":
        yield* dispatchThreadMutation(command, events, effects);
        break;
      case "thread.metadata.update": {
        const continuation = metadataUpdateContinuation(command);
        if (continuation !== undefined) yield* refuseNativeSubagentMessage(command);
        yield* dispatchThreadMutation(command, events, effects);
        if (continuation !== undefined) {
          cancelUnsettledEffects = yield* dispatchMessage(continuation, events, effects);
          yield* recordSubagentFollowup(continuation, events).pipe(mapDispatchError(command));
        }
        break;
      }
      case "thread.pull-request-watch.checks-reopen":
        yield* dispatchThreadMutation(command, events, effects);
        break;
      case "thread.pull-request-watch.sync":
        yield* dispatchPullRequestWatchSync(command, events, effects);
        break;
      case "thread.message.star":
        yield* dispatchMessageStar(command, events);
        break;
      case "thread.guest-share.open":
      case "thread.guest-share.redeem":
      case "thread.guest-share.close":
      case "thread.guest-message.submit":
      case "thread.guest-message.dismiss":
        yield* dispatchGuestShare(command, events, effects);
        break;
      case "provider-session.detach":
      case "provider-session.detach-idle":
        yield* dispatchProviderSessionDetach(command, events, effects);
        break;
      case "run.memory-admit":
        yield* dispatchRunMemoryAdmit(command, events, effects);
        break;
      case "run.memory-wait":
        yield* dispatchRunMemoryWait(command, events);
        break;
      case "run.repo-cap-admit": {
        const outcome = yield* dispatchRunRepoCapAdmit(command, events, effects);
        repoCapAdmitOutcome = outcome === "skip" ? undefined : outcome;
        break;
      }
      case "thread.project.adopt-folder":
        yield* dispatchThreadProjectAdoptFolder(command, events);
        break;
      case "message.dispatch": {
        const thread = yield* refuseNativeSubagentMessage(command);
        const guestSend =
          command.guestMessageId === undefined
            ? undefined
            : yield* emitGuestMessageSent(command, command.guestMessageId, thread, events);
        const dispatched =
          guestSend === undefined
            ? withoutGuestAttribution(command)
            : {
                ...command,
                text: guestSend.text,
                context: { version: 1 as const, records: [], guest: guestSend.guest },
              };
        cancelUnsettledEffects = yield* dispatchMessage(dispatched, events, effects);
        yield* recordSubagentFollowup(dispatched, events).pipe(mapDispatchError(command));
        break;
      }
      case "notification.delivery.accept":
        yield* dispatchNotificationAccepted(command, events);
        break;
      case "prepared-run.release":
        yield* dispatchPreparedRunRelease(command, events, effects);
        break;
      case "prepared-run.progress":
        yield* dispatchPreparedRunProgress(command, events);
        break;
      case "prepared-run.fail":
        yield* dispatchPreparedRunFail(command, events);
        break;
      case "prepared-run.retry": {
        if (command.automatic === true) {
          const projection = yield* loadProjectionForCommand(
            command,
            ["runs", "messages", "turnItems"],
            { turnItemRunIds: [command.runId], turnItemTypes: ["error"] },
          );
          const skipped = yield* skipStaleRecovery(
            command,
            command.runId,
            projection,
            events,
            effects,
          );
          if (skipped !== null) {
            cancelUnsettledEffects = skipped.cancelUnsettledEffects;
            break;
          }
          // A Stop can commit after the network worker chose to retry the setup.
          if (yield* stopReachedRun(command, command.threadId, command.runId)) {
            return yield* new OrchestratorDispatchError({
              commandId: command.commandId,
              commandType: command.type,
              cause: "The thread was stopped.",
            });
          }
          const target = projection.runs.find((run) => run.id === command.runId);
          const failure = latestRootProviderFailure(target ?? null, projection.turnItems);
          if (
            target?.status === "failed" &&
            !isUndeliveredFailure(failure) &&
            (failure?.class === "transport_error" || isProviderOverloadFailure(failure))
          ) {
            cancelUnsettledEffects = yield* dispatchMessage(
              {
                type: "message.dispatch",
                commandId: command.commandId,
                threadId: command.threadId,
                messageId: MessageId.make(command.commandId),
                manualContinuationOfRunId: target.id,
                automaticContinuationOfRunId: target.id,
                text: CONTINUE_PROMPT,
                attachments: [],
                dispatchMode: { type: "start_immediately" },
                createdBy: "user",
                creationSource: "server",
              },
              events,
              effects,
            );
            yield* releaseFailureHolds(command, projection.runs, yield* DateTime.now, events);
            break;
          }
        }
        yield* dispatchPreparedRunRetry(command, events, effects);
        break;
      }
      case "runtime-request.respond":
        yield* dispatchRuntimeRequestRespond(command, events, effects);
        break;
      case "thread.user-input.dismiss":
        yield* dispatchThreadUserInputDismiss(command, events, effects);
        break;
      case "subagent.stop":
        yield* dispatchSubagentStop(command, events, effects);
        break;
      case "run.interrupt":
        cancelUnsettledEffects = yield* dispatchRunInterrupt(command, events, effects);
        if (command.holdQueue === true) {
          // Stop must still commit when a child can't be read, so a failed repair's
          // partial events are dropped.
          const repairEvents = yield* Ref.make(yield* Ref.get(events));
          const repaired = yield* Effect.exit(
            loadProjectionForCommand(command, ["subagents", "turnItems"], {
              turnItemTypes: ["subagent"],
              turnItemStatuses: ["pending", "running", "waiting"],
            }).pipe(
              Effect.flatMap((projection) =>
                cancelIdleOrphans({ command, events: repairEvents, projection }),
              ),
            ),
          );
          if (Exit.isSuccess(repaired)) yield* Ref.set(events, yield* Ref.get(repairEvents));
          else
            yield* Effect.logWarning("Stop could not cancel orphaned delegated follow-ups", {
              threadId: command.threadId,
              cause: repaired.cause,
            });
          yield* Ref.update(effects, (existing) => [
            ...existing,
            delegatedTasksStopEffect(command),
          ]);
        }
        break;
      case "thread.stop":
        cancelUnsettledEffects = yield* dispatchThreadStop(command, events, effects);
        break;
      case "queued-message.promote-to-steer":
        cancelUnsettledEffects = yield* dispatchQueuedMessagePromoteToSteer(
          command,
          events,
          effects,
        );
        break;
      case "queued-run.start":
      case "queue.resume": {
        const projection = yield* loadProjectionForCommand(
          command,
          ["runs", "turnItems", "providerSessions", "messages"],
          { turnItemTypes: ["error"], messageRoles: ["user"] },
        );
        if (projection.thread.archivedAt !== null || projection.thread.deletedAt !== null) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: `Thread ${command.threadId} is not active.`,
          });
        }
        if (command.respectRepoCapHold === true) {
          const latest = latestExecutedRun(projection.runs);
          if (
            latest !== null &&
            (isDelegatedAppThread(projection.thread) ||
              latest.status === "failed" ||
              latest.status === "interrupted")
          ) {
            const skipped = yield* skipStaleRecovery(
              command,
              latest.id,
              projection,
              events,
              effects,
            );
            if (skipped !== null) {
              cancelUnsettledEffects = skipped.cancelUnsettledEffects;
              break;
            }
          }
          const waitingCount = projection.runs.filter(
            (run) => run.status === "queued" && run.queueHeldByRepoCap === true,
          ).length;
          if (waitingCount > 0) {
            return yield* new OrchestratorRepoCapQueueHeldError({
              commandId: command.commandId,
              threadId: command.threadId,
              waitingCount,
            });
          }
        }
        const selectedRunId = command.type === "queued-run.start" ? command.runId : undefined;
        const selectedRun =
          selectedRunId === undefined
            ? undefined
            : projection.runs.find((run) => run.id === selectedRunId && run.status === "queued");
        if (selectedRunId !== undefined) {
          const selectedMessage = projection.messages.find(
            (message) => message.id === selectedRun?.userMessageId,
          );
          if (
            selectedRun === undefined ||
            selectedMessage === undefined ||
            selectedMessage.delegatedCompletion !== undefined ||
            selectedMessage.notification !== undefined ||
            projection.runs.some(isActiveRun)
          ) {
            return yield* new OrchestratorDispatchError({
              commandId: command.commandId,
              commandType: command.type,
              cause: "A queued user message can only be sent now while the thread is stopped.",
            });
          }
        }
        const nextRun = selectedRun ?? queuedRunsInDeliveryOrder(projection)[0];
        if (
          usageLimitHoldsQueue(
            projection,
            nextRun === undefined
              ? projection.thread.providerInstanceId
              : queuedRunModelSelection(projection, nextRun).instanceId,
          )
        ) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: "Continue the limited thread before resuming its queue.",
          });
        }
        if (worktreeSetupPending(projection)) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: "Retry worktree setup or choose a workspace before resuming the queue.",
          });
        }
        const now = yield* DateTime.now;
        const queued = projection.runs.filter((run) => run.status === "queued");
        const draining = yield* isUpdateDraining;
        // Resuming the queue or Send now is a start asked for by hand; during an update drain,
        // release manual holds but keep the queue held by update drain and skip reviving cut runs.
        const revived = draining
          ? false
          : yield* reviveLatestRestartCutRun(
              command,
              { runs: projection.runs, waitsForMemory: false },
              events,
              effects,
            );
        // The revived message goes first; the one Send now picked still goes right after it.
        const sendNowOrder =
          revived && selectedRun !== undefined
            ? [
                selectedRun,
                ...queuedRunsInDeliveryOrder(projection).filter((run) => run.id !== selectedRun.id),
              ]
            : undefined;
        const latestFailure = latestExecutedRun(projection.runs);
        for (const run of queued) {
          const position = sendNowOrder?.findIndex((other) => other.id === run.id);
          const unheld = releaseQueueByUser(run, latestFailure, draining);
          yield* emit(
            events,
            command,
          )({
            type: "run.updated",
            threadId: command.threadId,
            runId: run.id,
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: position === undefined ? unheld : { ...unheld, queuePosition: position + 1 },
          });
        }
        if (queued.length === 0) {
          yield* emit(
            events,
            command,
          )({
            type: "thread.metadata-updated",
            threadId: command.threadId,
            occurredAt: now,
            payload: projection.thread,
          });
        }
        break;
      }
      case "queued-run.reorder":
        yield* dispatchQueuedRunReorder(command, events);
        break;
      case "queued-run.cancel": {
        const settleAsCancelledBeforeStart = yield* dispatchQueuedRunCancel(command, events);
        if (settleAsCancelledBeforeStart) {
          yield* dispatchThreadMutation(
            {
              type: "thread.settle",
              commandId: command.commandId,
              threadId: command.threadId,
            },
            events,
            effects,
            { autoSettledReason: "cancelled_before_start", cancelledRunId: command.runId },
          );
        }
        break;
      }
      case "queued-run.edit":
        yield* dispatchQueuedRunEdit(command, events, effects);
        break;
      case "run.output.submit":
        yield* dispatchRunOutputSubmit(command, events);
        break;
      case "checkpoint.rollback":
        yield* dispatchCheckpointRollback(command, events, effects);
        break;
      case "checkpoint.rollback.fail":
        yield* dispatchCheckpointRollbackFail(command, events);
        break;
      case "runtime-request.delivery.fail":
        yield* dispatchRuntimeRequestDeliveryFail(command, events);
        break;
      case "runtime-request.decline-unattended":
        yield* dispatchRuntimeRequestDeclineUnattended(command, events, effects);
        break;
      case "thread.background-work.settle":
        yield* dispatchBackgroundWorkSettle(command, events, effects);
        break;
      case "thread.interrupt.unresponsive":
        yield* dispatchInterruptUnresponsive(command, events);
        break;
      case "thread.fork":
        yield* dispatchThreadFork(command, events);
        break;
      case "thread.merge_back":
        yield* dispatchThreadMergeBack(command, events);
        break;
      case "delegated_task.request":
        yield* dispatchDelegatedTaskRequest(command, events, effects);
        break;
      case "delegated_task.remote.request":
        yield* dispatchRemoteDelegatedTaskRequest(command, events);
        break;
      case "delegated_task.remote.complete":
        yield* dispatchRemoteDelegatedTaskComplete(command, events);
        break;
      case "delegated_task.remote.stop":
        yield* dispatchRemoteDelegatedTaskStop(command, events);
        break;
      case "delegated_task.remote.attach-run":
        yield* dispatchRemoteDelegatedTaskAttachRun(command, events);
        break;
      case "delegated_task.command.request":
        yield* dispatchCommandTaskRequest(command, events);
        break;
      case "delegated_task.command.start":
        yield* dispatchCommandTaskStart(command, events);
        break;
      case "delegated_task.command.complete":
        yield* dispatchCommandTaskComplete(command, events);
        break;
      case "delegated_task.wake-policy":
        yield* dispatchDelegatedTaskWakePolicy(command, events);
        break;
      case "delegated_task.completion-delivery.acknowledge":
      case "delegated_task.completion-delivery.dispose":
        yield* dispatchDelegatedTaskCompletionDeliveryResolution(command, events);
        break;
      case "delegated_task.completion-delivery.observe":
      case "delegated_task.completion-delivery.observe-disposed":
        yield* dispatchTaskResultObservation(command, events);
        break;
      case "thread.created.record":
        yield* dispatchCreatedThreadRecord(command, events);
        break;
      case "secret_request.record":
        yield* dispatchSecretRequestRecord(command, events);
        break;
      case "feedback_request.record":
        yield* dispatchFeedbackRequestRecord(command, events);
        break;
      case "link_request.record":
        yield* dispatchLinkRequestRecord(command, events, effects);
        break;
      case "user_input_request.record":
        yield* dispatchUserInputRequestRecord(command, events);
        break;
      default:
        return yield* dispatchUnsupported(command);
    }
    return {
      events: yield* Ref.get(events),
      effects: yield* Ref.get(effects),
      ...(cancelUnsettledEffects === undefined ? {} : { cancelUnsettledEffects }),
      ...(repoCapAdmitOutcome === undefined ? {} : { repoCapAdmitOutcome }),
    };
  });

  const readCommandEvents: OrchestratorV2Shape["readCommandEvents"] = (command) =>
    eventSink.readByCommandId({ commandId: command.commandId }).pipe(
      Stream.runCollect,
      Effect.map((events) => Array.from(events)),
      Effect.mapError(
        (cause) =>
          new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause,
          }),
      ),
    );

  const admitDispatchedQueue = Effect.fn("Orchestrator.admitDispatchedQueue")(function* (
    command: OrchestrationV2ServerCommand,
    storedEvents: ReadonlyArray<OrchestrationV2StoredEvent>,
  ) {
    if (command.type === "message.dispatch" && command.steerFollowUpOfRunId !== undefined) return;
    const threadId = commandThreadId(command);
    if (
      !storedEvents.some(
        ({ event }) =>
          event.threadId === threadId &&
          event.type === "run.created" &&
          event.payload.status === "queued",
      )
    )
      return;

    yield* mapDispatchError(command)(
      startNextQueuedRun(threadId, {
        latestRunEnded: true,
        userStarted: command.type === "message.dispatch" && typedByPersonInClient(command),
      }),
    );
  });

  // A stale recovery also writes queued runs to preserve pending user messages.
  // Its receipt must never authorize a start, including when the command is replayed.
  const queueStartAccepted = (storedEvents: ReadonlyArray<OrchestrationV2StoredEvent>) =>
    storedEvents.some(({ event }) => event.type === "run.updated") &&
    !storedEvents.some(
      ({ event }) =>
        event.type === "turn-item.updated" &&
        event.payload.runId !== null &&
        event.payload.id === skippedRecoveryItemId(event.payload.runId),
    );

  const replayCommandReceipt = Effect.fn("orchestrationV2.dispatch.replayReceipt")(function* (
    command: OrchestrationV2ServerCommand,
    receipt: CommandReceiptV2,
    knownEvents?: ReadonlyArray<OrchestrationV2StoredEvent>,
  ) {
    if (receipt.status === "rejected") {
      return yield* replayRejectedCommand(command, receipt);
    }
    const dispatchThreadId = commandThreadId(command);
    // Receipts only prove execution for the thread they were recorded against.
    if (receipt.threadId !== dispatchThreadId) {
      return yield* new OrchestratorCommandIdConflictError({
        commandId: command.commandId,
        commandType: command.type,
        receiptThreadId: receipt.threadId,
        commandThreadId: dispatchThreadId,
      });
    }
    const storedEvents = knownEvents ?? (yield* readCommandEvents(command));
    if (
      (command.type === "queue.resume" || command.type === "queued-run.start") &&
      queueStartAccepted(storedEvents)
    ) {
      yield* mapDispatchError(command)(
        startNextQueuedRun(command.threadId, {
          userStarted: true,
          ...(command.type === "queued-run.start" ? { queuedRunId: command.runId } : {}),
        }),
      );
    }
    yield* admitDispatchedQueue(command, storedEvents);
    return {
      sequence: receipt.resultSequence,
      storedEvents,
      replayed: true,
    } satisfies OrchestratorV2DispatchResult;
  });

  /** `sideChatIds` are the live side chats a delete, archive, or unarchive cascades to, read under their locks. */
  const dispatchWithReceiptEffect = Effect.fn("orchestrationV2.dispatch.withReceipt")(function* (
    command: OrchestrationV2ServerCommand,
    sideChatIds: ReadonlyArray<ThreadId> = [],
    cancelledTask?: OrchestrationV2Subagent,
  ): Effect.fn.Return<OrchestratorV2DispatchResult, OrchestratorV2Error> {
    yield* Effect.annotateCurrentSpan({
      "orchestration_v2.command_id": command.commandId,
      "orchestration_v2.command_type": command.type,
      "orchestration_v2.thread_id": commandThreadId(command),
    });

    const existingReceipt = yield* commandReceipts
      .getByCommandId(command.commandId)
      .pipe(mapDispatchError(command));
    if (Option.isSome(existingReceipt)) {
      return yield* replayCommandReceipt(command, existingReceipt.value);
    }

    // Recheck under the lock; the user may have raised modes since sender preflight.
    const limit = yield* DispatchModeLimit;
    if (limit !== undefined) {
      // Fork and merge-back sources are unlocked; validate the modes copied by their dispatch.
      const threadId = commandThreadId(command);
      const shell = yield* projectionStore
        .getThreadShell(threadId)
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
      if (shell !== null) yield* refuseAboveDispatchModeLimit(command, threadId, shell);
      if (
        limit.validateSettlement !== undefined &&
        (command.type !== "thread.settle" ||
          shell === null ||
          !(yield* limit.validateSettlement(shell)))
      ) {
        return yield* new OrchestratorCommandRejectedError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "The settlement proposal expired or its target or access changed.",
        });
      }
    }

    // A send that beats the run-end reaction places the ended run's unread steers first.
    // A client send admits the queue after commit, once all the holds it released are visible.
    // A continuation resumes its run ahead of the queue, as does a steer follow-up taking its place.
    if (
      command.type === "message.dispatch" &&
      command.restartContinuationOfRunId === undefined &&
      command.manualContinuationOfRunId === undefined &&
      command.automaticContinuationOfRunId === undefined &&
      command.usageLimitContinuationOfRunId === undefined &&
      command.steerFollowUpOfRunId === undefined &&
      (command.dispatchMode.type === "start_immediately" ||
        command.dispatchMode.type === "queue_after_active" ||
        command.dispatchMode.type === "defer_start")
    ) {
      yield* mapDispatchError(command)(
        requeueUnreadSteers(command.threadId).pipe(
          Effect.andThen(
            typedByPersonInClient(command)
              ? Effect.void
              : startNextQueuedRun(command.threadId, { latestRunEnded: true }),
          ),
        ),
      );
    }

    const committedOrResult = yield* Effect.scoped(
      Effect.gen(function* () {
        const admitted = yield* tryAdmitStartRef(updateDrain, commandStartedBy(command));
        const decision = yield* dispatchOnce(command, sideChatIds).pipe(
          Effect.provideService(UpdateDrainAdmission, admitted),
          Effect.tap((planned) => refuseAboveRuntimeModeCeiling(command, planned.events)),
          Effect.filterOrFail(
            (planned) =>
              planned.events.length > 0 ||
              isUnobservedAcknowledgement(command) ||
              command.type === "thread.background-work.settle" ||
              // A stale visit changes no read state.
              command.type === "thread.visit" ||
              // A read can answer a watch again before a push's reopen lands; nothing is left to clear.
              command.type === "thread.pull-request-watch.checks-reopen" ||
              command.type === "thread.interrupt.unresponsive" ||
              // Someone may have answered, or the run is attended.
              command.type === "runtime-request.decline-unattended" ||
              command.type === "thread.stop" ||
              command.type === "subagent.stop" ||
              // A report the task already holds, or a stop a newer one superseded, is done; its
              // sender then fails only on a write that did not happen.
              command.type === "delegated_task.remote.complete" ||
              command.type === "delegated_task.remote.attach-run" ||
              command.type === "thread.message.star" ||
              (command.type === "message.dispatch" &&
                idleCompactionOf({ ...command, role: "user" }) !== undefined) ||
              // Another reader or a run settlement can overtake a result observation.
              command.type === "delegated_task.completion-delivery.observe" ||
              command.type === "delegated_task.completion-delivery.observe-disposed" ||
              // Closing a share again, or after it ended, is not an error.
              command.type === "thread.guest-share.close" ||
              command.type === "provider-session.detach-idle" ||
              // A person's message or Stop got to the waiting run first.
              command.type === "run.memory-admit" ||
              command.type === "run.memory-wait" ||
              // A person's Send or Stop, or a delete, got to the held run first.
              command.type === "run.repo-cap-admit" ||
              (command.type === "thread.delete" && command.onlyIfUnused === true),
            (_planned) =>
              new OrchestratorDispatchError({
                commandId: command.commandId,
                commandType: command.type,
                cause: "Command produced no domain events.",
              }),
          ),
          Effect.result,
        );

        if (Result.isFailure(decision)) {
          const cause = decision.failure;
          // A refusal based on current thread state, modes or a review round must allow a retry when they change.
          if (
            cause._tag === "OrchestratorSendTargetUnavailableError" ||
            cause._tag === "OrchestratorThreadAboveModeLimitError" ||
            cause._tag === "OrchestratorRuntimeModeAboveCeilingError" ||
            cause._tag === "OrchestratorContinuationSnoozedError" ||
            cause._tag === "OrchestratorRecoveryDeferredError" ||
            cause._tag === "OrchestratorReviewRoundLimitError" ||
            cause._tag === "OrchestratorRepoCapAdmissionRequiredError" ||
            cause._tag === "OrchestratorRepoCapQueueHeldError" ||
            (command.type === "message.dispatch" &&
              command.expectedHeldAttemptId !== undefined &&
              isStaleDispatchError(cause))
          ) {
            return yield* cause;
          }
          // Resolving a turn's policy refuses the same way, from inside the decision.
          const ceiling = runtimePolicyCeilingCause(cause);
          if (ceiling !== undefined) {
            const { threadId, runtimeMode, maxRuntimeMode, organization } = ceiling;
            return yield* new OrchestratorRuntimeModeAboveCeilingError({
              commandId: command.commandId,
              threadId,
              refused: "turn",
              runtimeMode,
              maxRuntimeMode,
              organization,
            });
          }
          const rejectedAt = yield* DateTime.now;
          const { receipt, inserted } = yield* eventSink
            .commitRejectedCommand({
              commandId: command.commandId,
              threadId: commandThreadId(command),
              commandType: command.type,
              rejectedAt,
              error:
                cause._tag === "OrchestratorMessageStarError" &&
                command.type === "thread.message.star"
                  ? encodeMessageStarReceiptError({
                      messageId: command.messageId,
                      starred: command.starred,
                      reason: cause.reason,
                    })
                  : cause instanceof Error
                    ? cause.message
                    : String(cause),
            })
            .pipe(mapDispatchError(command));
          if (!inserted) {
            return {
              _tag: "replay" as const,
              result: yield* replayCommandReceipt(command, receipt),
            };
          }
          if (command.type === "queued-run.edit" && cause._tag === "OrchestratorDispatchError") {
            return yield* new OrchestratorCommandRejectedError({
              commandId: cause.commandId,
              commandType: cause.commandType,
              cause: cause.cause,
            });
          }
          return yield* cause;
        }

        const plan = decision.success;
        if (plan.events.length === 0 && plan.effects.length === 0 && cancelledTask === undefined) {
          // A settle that ended nothing still records its receipt: a replayed Stop
          // effect then finds it instead of settling work that appeared since.
          const { resultSequence, inserted } = yield* Effect.gen(function* () {
            const sequence = yield* eventSink.latestSequence({
              threadId: commandThreadId(command),
            });
            const inserted = yield* commandReceipts.insertIfAbsent({
              commandId: command.commandId,
              threadId: commandThreadId(command),
              commandType: command.type,
              acceptedAt: yield* DateTime.now,
              resultSequence: sequence,
              status: "accepted",
              error: null,
            });
            return { resultSequence: sequence, inserted };
          }).pipe(mapDispatchError(command));
          if (!inserted) {
            const winner = yield* commandReceipts.getByCommandId(command.commandId).pipe(
              Effect.flatMap(
                Option.match({
                  onNone: () => Effect.fail(`Command ${command.commandId} has no thread receipt.`),
                  onSome: Effect.succeed,
                }),
              ),
              mapDispatchError(command),
            );
            return {
              _tag: "replay" as const,
              result: yield* replayCommandReceipt(command, winner),
            };
          }
          return {
            _tag: "noop" as const,
            repoCapAdmitOutcome: plan.repoCapAdmitOutcome,
            result: { sequence: resultSequence, storedEvents: [] },
          };
        }
        const acceptedAt = plan.events.at(-1)?.occurredAt ?? (yield* DateTime.now);
        const committed = yield* eventSink
          .commitCommand({
            commandId: command.commandId,
            threadId: commandThreadId(command),
            commandType: command.type,
            acceptedAt,
            events:
              cancelledTask === undefined
                ? plan.events
                : [
                    ...plan.events,
                    yield* makeSystemEvent({
                      type: "subagent.updated",
                      threadId: cancelledTask.threadId,
                      nodeId: cancelledTask.id,
                      occurredAt: cancelledTask.updatedAt,
                      payload: cancelledTask,
                    }).pipe(mapDispatchError(command)),
                  ],
            effects: plan.effects,
            ...(plan.cancelUnsettledEffects === undefined
              ? {}
              : { cancelUnsettledEffects: plan.cancelUnsettledEffects }),
            ...(command.type === "thread.auto-settle"
              ? {
                  autoSettleGuard: {
                    snapshotAt: command.snapshotAt,
                    ...(command.parentResultKey === undefined
                      ? {}
                      : { parentResultKey: command.parentResultKey }),
                    ...(command.parentResultAt === undefined
                      ? {}
                      : { parentResultAt: command.parentResultAt }),
                    ...(command.settledReason === "agent_started_complete"
                      ? { agentStarted: true as const }
                      : {}),
                    ...(command.settledReason === "cancelled_before_start"
                      ? { cancelledBeforeStart: true as const }
                      : {}),
                    ...(command.settledReason === "parked" ? { parked: true as const } : {}),
                    ...(command.checkoutRemoved === true ? { checkoutRemoved: true as const } : {}),
                    ...(command.sharedWorktree === undefined
                      ? {}
                      : { sharedWorktree: command.sharedWorktree }),
                  },
                }
              : {}),
          })
          .pipe(mapDispatchError(command));

        if (committed.rejectedByGuard === true) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause:
              committed.receipt.error ??
              `Thread ${commandThreadId(command)} changed before automatic settlement.`,
          });
        }
        if (committed.committed && committed.receipt.status === "rejected") {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: committed.receipt.error,
          });
        }
        if (!committed.committed) {
          return {
            _tag: "replay" as const,
            result: yield* replayCommandReceipt(command, committed.receipt, committed.storedEvents),
          };
        }
        return { _tag: "committed" as const, committed };
      }),
    );
    if (committedOrResult._tag === "replay") {
      return committedOrResult.result;
    }
    if (committedOrResult._tag === "noop") {
      if (command.type === "run.repo-cap-admit") {
        if (committedOrResult.repoCapAdmitOutcome === "draining") {
          return { ...committedOrResult.result, deferredByUpdateDrain: true };
        }
        if (committedOrResult.repoCapAdmitOutcome === "busy") {
          return { ...committedOrResult.result, repoCapAdmitted: true };
        }
        if (committedOrResult.repoCapAdmitOutcome === "admit") {
          let deferredByUpdateDrain = false;
          let repoCapAdmitted = false;
          yield* mapDispatchError(command)(
            startNextQueuedRun(command.threadId, {
              userStarted: false,
              admitRepoCapRun: true,
              queuedRunId: command.runId,
              onUpdateDrainRefused: () => {
                deferredByUpdateDrain = true;
              },
              onAdmitted: () => {
                repoCapAdmitted = true;
              },
            }),
          );
          if (deferredByUpdateDrain) {
            return { ...committedOrResult.result, deferredByUpdateDrain: true };
          }
          if (repoCapAdmitted) {
            return { ...committedOrResult.result, repoCapAdmitted: true };
          }
        }
      }
      return committedOrResult.result;
    }
    const { committed } = committedOrResult;
    for (const stored of committed.storedEvents) {
      if (
        stored.event.type === "thread.deleted" ||
        stored.event.type === "thread.archived" ||
        (stored.event.type === "run.updated" && stored.event.reopensTerminalRun === true)
      ) {
        lastSettledFailureRunByThread.delete(stored.event.threadId);
      }
    }
    if (
      command.type === "message.dispatch" &&
      committed.storedEvents.some(
        (stored) =>
          stored.event.type === "run.created" && stored.event.payload.queueHeldByRepoCap === true,
      )
    ) {
      const { thread, runs } = yield* projectionStore
        .getThreadRecords(command.threadId, ["runs"])
        .pipe(mapDispatchError(command));
      const repoCapHeld = runs.filter(
        (candidate) => candidate.status === "queued" && candidate.queueHeldByRepoCap === true,
      );
      const latest = latestExecutedRun(runs);
      if (
        latest !== null &&
        latest.status === "failed" &&
        !worktreeSetupPending({ thread, runs }) &&
        repoCapHeld.length === 1 &&
        repoCapHeld[0]!.ordinal > latest.ordinal
      ) {
        lastSettledFailureRunByThread.set(command.threadId, settledFailureOf(latest));
      }
    }
    if (
      ((command.type === "queue.resume" || command.type === "queued-run.start") &&
        queueStartAccepted(committed.storedEvents)) ||
      (command.type === "thread.runtime-mode.set" && runtimeModeCeiling !== undefined)
    ) {
      yield* mapDispatchError(command)(
        startNextQueuedRun(command.threadId, {
          userStarted: command.type !== "thread.runtime-mode.set",
          ...(command.type === "queued-run.start" ? { queuedRunId: command.runId } : {}),
        }),
      );
    }
    if (
      command.type === "notification.delivery.accept" ||
      // A steer restart that settled a wake can reserve the next one for its siblings.
      ((command.type === "message.dispatch" ||
        command.type === "queued-message.promote-to-steer") &&
        committed.storedEvents.some(
          ({ event }) =>
            event.type === "subagent.updated" &&
            event.payload.completionDelivery?.state === "claimed",
        ))
    ) {
      yield* mapDispatchError(command)(offerDelegatedCompletionDeliveries(command.threadId));
    }
    if (
      command.type === "delegated_task.wake-policy" ||
      command.type === "delegated_task.remote.complete" ||
      command.type === "delegated_task.command.complete" ||
      isUnobservedAcknowledgement(command)
    ) {
      yield* mapDispatchError(command)(offerDelegatedCompletionDeliveries(command.parentThreadId));
    }

    yield* admitDispatchedQueue(command, committed.storedEvents);

    if (command.type === "message.dispatch" && command.steerFollowUpOfRunId !== undefined) {
      yield* mapDispatchError(command)(
        startNextQueuedRun(command.threadId, { latestRunEnded: true }),
      );
    }

    return {
      sequence: committed.receipt.resultSequence,
      storedEvents: committed.storedEvents,
      ...(command.type === "run.repo-cap-admit" ? { repoCapAdmitted: true as const } : {}),
    } satisfies OrchestratorV2DispatchResult;
  }, withCommandMetrics);

  // Follow-up intake and Stop serialize on the parent before taking the child lock.
  const withSubagentParentLock = <A, E, R>(threadId: ThreadId, dispatch: Effect.Effect<A, E, R>) =>
    appOwnedSubagentParentThreadId(threadId).pipe(
      Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })),
      Effect.flatMap((parentThreadId) =>
        parentThreadId === undefined ? dispatch : threadDispatch.withLock(parentThreadId, dispatch),
      ),
    );

  // dispatchWithReceiptEffect owns the dispatch span; this wrapper selects the thread locks.
  const dispatchWithReceipt = Effect.fnUntraced(function* (command: OrchestrationV2ServerCommand) {
    // The latest stable run is the one with a checkpoint. Wait for a just-completed run's capture,
    // outside the locks its commit takes, so a fork right after a turn starts from that turn.
    if (
      (command.type === "thread.fork" || command.type === "thread.merge_back") &&
      command.sourcePoint.type === "latest_stable"
    ) {
      yield* awaitLatestRunCapture(command.sourceThreadId);
    }
    const dispatch = threadDispatch.withLock(
      commandThreadId(command),
      dispatchWithReceiptEffect(command),
    );
    if (
      (command.type === "thread.create" || command.type === "thread.metadata.update") &&
      command.worktreePath
    )
      return yield* withWorkspaceProcessStart(dispatch, [command.worktreePath]);
    // A fork holds its source's lock, so a source deletion and its fork never interleave. It takes
    // both locks at once: either thread can be created or deleted before it gets them, so no
    // earlier read decides which it needs, and no lock order between them holds.
    if (command.type === "thread.fork") {
      const forkDispatch = threadDispatch.withLocks(
        [command.sourceThreadId, command.targetThreadId],
        dispatchWithReceiptEffect(command),
      );
      if (command.sideChat !== true) {
        const source = yield* findThread(command.sourceThreadId);
        if (source?.worktreePath)
          return yield* withWorkspaceProcessStart(forkDispatch, [source.worktreePath]);
      }
      return yield* forkDispatch;
    }
    if (
      command.type === "thread.delete" ||
      command.type === "thread.archive" ||
      command.type === "thread.unarchive"
    ) {
      const underCascadeLocks = <A, E, R>(
        run: (sideChatIds: ReadonlyArray<ThreadId>) => Effect.Effect<A, E, R>,
      ) =>
        threadDispatch.withLock(
          command.threadId,
          liveSideChatIds(command.threadId).pipe(
            Effect.flatMap((sideChatIds) =>
              sideChatIds.reduce(
                (locked, sideChatId) => threadDispatch.withLock(sideChatId, locked),
                run(sideChatIds),
              ),
            ),
          ),
        );
      const cascade = underCascadeLocks((sideChatIds) =>
        dispatchWithReceiptEffect(command, sideChatIds),
      );
      if (command.type === "thread.delete") return yield* threadDispatch.withDeletionLock(cascade);
      if (command.type === "thread.archive") return yield* cascade;
      // Unarchiving puts every chat it restores back into its checkout, as binding one does. Those
      // checkouts are admitted outside the thread locks, which a park committing there needs, so
      // they are read again under the locks and admitted anew when a chat has moved meanwhile.
      const checkoutsOf = (sideChatIds: ReadonlyArray<ThreadId>) =>
        Effect.forEach([command.threadId, ...sideChatIds], findThread).pipe(
          Effect.map((threads) =>
            threads.flatMap((thread) => (thread?.worktreePath ? [thread.worktreePath] : [])),
          ),
        );
      for (;;) {
        const admitted = yield* checkoutsOf(yield* liveSideChatIds(command.threadId));
        const attempt = underCascadeLocks((sideChatIds) =>
          checkoutsOf(sideChatIds).pipe(
            Effect.flatMap((checkouts) =>
              checkouts.every((checkout) => admitted.includes(checkout))
                ? dispatchWithReceiptEffect(command, sideChatIds).pipe(Effect.asSome)
                : Effect.succeedNone,
            ),
          ),
        );
        // No paths would admit a use of every checkout.
        const dispatched = yield* admitted.length === 0
          ? attempt
          : withWorkspaceProcessStart(attempt, admitted);
        if (Option.isSome(dispatched)) return dispatched.value;
      }
    }
    // Taken before the lineage read, so a message whose read yields keeps its
    // place ahead of later messages to the same thread.
    const message =
      command.type === "thread.metadata.update" ? metadataUpdateContinuation(command) : command;
    if (message?.type === "message.dispatch")
      return yield* messageIntake.withLock(
        message.threadId,
        mayStartSubagentFollowup(message)
          ? withSubagentParentLock(message.threadId, dispatch)
          : dispatch,
      );
    // The parent's task result is part of this decision: taking the parent's lock before the
    // child's serializes command writers, while autoSettleGuard rechecks inside the commit tx.
    if (command.type === "thread.auto-settle") {
      const child = yield* findThread(command.threadId);
      const parentThreadId =
        child?.lineage.relationshipToParent === "subagent" ? child.lineage.parentThreadId : null;
      return yield* parentThreadId === null || parentThreadId === command.threadId
        ? dispatch
        : threadDispatch.withLock(parentThreadId, dispatch);
    }
    // Answering a message-mode question can also start a follow-up.
    return yield* command.type === "runtime-request.respond"
      ? withSubagentParentLock(command.threadId, dispatch)
      : dispatch;
  });

  const parentTaskSyncRetries = yield* FiberSet.make();
  const syncDelegatedParentTask = Effect.fn("Orchestrator.syncDelegatedParentTask")(function* (
    childThreadId: ThreadId,
    options: { readonly syncRunId: RunId | undefined; readonly retry: boolean },
  ) {
    const parentThreadId = yield* appOwnedSubagentParentThreadId(childThreadId);
    if (parentThreadId === undefined) return;
    const finalize = finalizeAppOwnedSubagent(
      childThreadId,
      options.syncRunId === undefined ? undefined : { syncRunId: options.syncRunId },
    );
    yield* threadDispatch.withLock(
      parentThreadId,
      // A failed attempt may have committed the result before offering its wake.
      options.retry
        ? offerChildTaskDeliveries(parentThreadId, childThreadId).pipe(Effect.andThen(finalize))
        : finalize,
    );
  });
  // Only these reactions tell a parent about its child before a restart; a dropped one leaves its task running.
  const updateDelegatedParentTask = Effect.fn("Orchestrator.updateDelegatedParentTask")(function* (
    childThreadId: ThreadId,
    syncRunId?: RunId,
  ) {
    const context = {
      threadId: childThreadId,
      ...(syncRunId === undefined ? {} : { runId: syncRunId }),
    };
    yield* syncDelegatedParentTask(childThreadId, { syncRunId, retry: false }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Retrying a delegated task update for its parent", {
          ...context,
          cause,
        }).pipe(
          Effect.andThen(
            syncDelegatedParentTask(childThreadId, { syncRunId, retry: true }).pipe(
              Effect.retry({ schedule: parentTaskSyncRetry }),
              Effect.delay("1 second"),
              Effect.catchCause((cause) =>
                Effect.logWarning("Failed to update a delegated task for its parent", {
                  ...context,
                  cause,
                }),
              ),
              FiberSet.run(parentTaskSyncRetries),
            ),
          ),
        ),
      ),
    );
  });
  const handleRunUpdate = Effect.fn("Orchestrator.handleRunUpdate")(
    function* (stored: OrchestrationV2StoredEvent) {
      if (stored.event.type !== "run.updated") return;
      const threadId = stored.event.threadId;
      const run = stored.event.payload;
      // Final checkpoint-capture failure commits the uncaptured run.updated just before the
      // worker marks the effect failed; wait for that settle so awaitsCheckpointCapture clears.
      if (
        delegatedTaskTerminalStatus(run.status) !== null &&
        String(stored.commandId) === `command:effect:checkpoint.capture:${run.id}:uncaptured`
      ) {
        yield* effectOutbox.awaitSettled(`effect:checkpoint.capture:${run.id}`).pipe(Effect.ignore);
      }
      // Take parent and child locks sequentially, never nested: delegation holds the parent
      // while writing child events, so nesting parent inside child would invert the order.
      // The keyed semaphores are neither reentrant nor deadlock-aware.
      if (
        delegatedTaskTerminalStatus(run.status) !== null &&
        !(yield* awaitsCheckpointCapture(run))
      ) {
        // Before the parent hears of the failure: a pending continuation keeps the task open.
        if (run.status === "failed" && run.restartContinuationOfRunId !== undefined) {
          yield* threadDispatch.withLock(threadId, retryContinuationStart(threadId, run.id)).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Failed to schedule a restart continuation retry", {
                threadId,
                runId: run.id,
                cause,
              }),
            ),
          );
        }
        yield* threadDispatch
          .withLock(threadId, finalizeDelegatedCompletionDelivery(threadId, run.id))
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Failed to settle a delegated completion delivery", {
                threadId,
                runId: run.id,
                cause,
              }),
            ),
          );
        yield* threadDispatch
          .withLock(
            threadId,
            (run.status === "completed"
              ? clearSettledFailureOnCompletion(threadId, run).pipe(
                  Effect.andThen(releaseUnattendedHolds(threadId, run.id)),
                )
              : run.status === "failed"
                ? adoptRestartHolds(threadId, run).pipe(
                    Effect.andThen(adoptRepoCapHoldsOnFailure(threadId, run)),
                  )
                : run.status === "interrupted" && run.workspacePreparation?.type === "worktree"
                  ? adoptRepoCapHoldsOnFailure(threadId, run)
                  : Effect.void
            ).pipe(
              Effect.andThen(
                requeueUnreadSteers(threadId, [run.id]).pipe(
                  Effect.catchCause((cause) =>
                    Effect.logWarning("Failed to read unread steers", { threadId, cause }),
                  ),
                ),
              ),
              Effect.andThen(
                startNextQueuedRun(threadId, {
                  endedRunId: run.id,
                  ...(run.status === "failed" ? { failedRunId: run.id } : {}),
                }),
              ),
            ),
          )
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Failed to start the next queued V2 run", { threadId, cause }),
            ),
          );
      }
      yield* updateDelegatedParentTask(threadId, run.id);
    },
    (effect, stored) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Failed to react to V2 run update", {
            threadId: stored.event.threadId,
            sequence: stored.sequence,
            cause,
          }),
        ),
      ),
  );

  // One thread's reactions run in event order; a reaction waiting on one thread's lock must
  // not hold up another thread's.
  const threadReactions = yield* KeyedLock.makeRunner<ThreadId>();

  // Projections already contain historical terminals; replaying them delays startup queue promotion with database size.
  const terminalEventsAfterSequence = yield* eventSink.latestSequence().pipe(Effect.orDie);
  // Filter run updates before buffering so blocked queue promotion does not retain unrelated tool bodies.
  yield* eventSink
    .stream({ afterSequence: terminalEventsAfterSequence, eventType: "run.updated" })
    .pipe(
      Stream.filter(
        (stored) =>
          stored.event.type === "run.updated" &&
          (!String(stored.commandId).startsWith("command:runtime-reconcile:") ||
            (stored.event.payload.delegatedTaskId !== undefined &&
              stored.event.payload.status === "queued" &&
              stored.event.payload.queueHeld === true)) &&
          ((stored.event.payload.delegatedTaskId !== undefined &&
            (stored.event.payload.status === "queued" ||
              stored.event.payload.status === "starting" ||
              stored.event.payload.status === "waiting")) ||
            stored.event.payload.status === "completed" ||
            stored.event.payload.status === "interrupted" ||
            stored.event.payload.status === "failed" ||
            stored.event.payload.status === "cancelled" ||
            stored.event.payload.status === "rolled_back"),
      ),
      Stream.runForEach((stored) =>
        threadReactions.run(stored.event.threadId, handleRunUpdate(stored)),
      ),
      Effect.forkScoped,
    );

  yield* eventSink
    .stream({ afterSequence: terminalEventsAfterSequence, eventType: "provider-turn.updated" })
    .pipe(
      Stream.filter(
        (stored) =>
          stored.event.type === "provider-turn.updated" &&
          stored.event.payload.status === "running",
      ),
      Stream.runForEach(
        Effect.fn("Orchestrator.deliverDeferredSteers")(
          function* (stored) {
            if (stored.event.type !== "provider-turn.updated") return;
            const threadId = stored.event.threadId;
            const turn = stored.event.payload;
            const projection = yield* projectionStore.getThreadRecords(threadId, ["runs"], {
              runStatuses: ["queued", "running"],
            });
            const run = projection.runs.find(
              (candidate) =>
                candidate.activeAttemptId === turn.runAttemptId && candidate.status === "running",
            );
            if (run === undefined) return;
            const pending = projection.runs
              .filter(
                (queued) => queued.status === "queued" && queued.steerWhenReadyRunId === run.id,
              )
              .toSorted(
                (left, right) =>
                  (left.queuePosition ?? left.ordinal) - (right.queuePosition ?? right.ordinal),
              );
            for (const queued of pending) {
              yield* dispatchWithReceiptEffect({
                type: "queued-message.promote-to-steer",
                commandId: CommandId.make(
                  `command:deferred-steer:${queued.id}:${run.id}:${turn.runAttemptId}`,
                ),
                threadId,
                queuedRunId: queued.id,
                targetRunId: run.id,
              }).pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("Failed to deliver a deferred steer", {
                    threadId,
                    runId: queued.id,
                    cause,
                  }),
                ),
              );
            }
          },
          (effect, stored) => threadDispatch.withLock(stored.event.threadId, effect),
          Effect.catchCause((cause) =>
            Effect.logWarning("Failed to deliver deferred steering", { cause }),
          ),
          (effect, stored) => threadReactions.run(stored.event.threadId, effect),
        ),
      ),
      Effect.forkScoped,
    );

  // A child whose run ends while its background tasks or its own subagents still run has no
  // result yet. When that work settles there is no run update to finalize it, so these events
  // do it. A roster counts when a task seen holding leaves it, since that may be one follow-up's.
  const holdingTaskIdsByProviderThread = new Map<string, ReadonlySet<string>>();
  const settlesChildWork = (stored: OrchestrationV2StoredEvent) => {
    const { event } = stored;
    if (event.type === "subagent.updated")
      return !isOrchestrationV2WorkActive(event.payload.status);
    if (event.type !== "provider-thread.updated") return false;
    const holding = new Set(
      (event.payload.pendingBackgroundTasks ?? [])
        .filter((task) => backgroundWorkHoldsCompletion([task]))
        .map((task) => task.taskId),
    );
    const previous = holdingTaskIdsByProviderThread.get(event.payload.id);
    if (holding.size > 0) holdingTaskIdsByProviderThread.set(event.payload.id, holding);
    else holdingTaskIdsByProviderThread.delete(event.payload.id);
    return previous !== undefined && [...previous].some((taskId) => !holding.has(taskId));
  };
  yield* Stream.merge(
    eventSink.stream({
      afterSequence: terminalEventsAfterSequence,
      eventType: "provider-thread.updated",
    }),
    eventSink.stream({ afterSequence: terminalEventsAfterSequence, eventType: "subagent.updated" }),
  ).pipe(
    Stream.filter(settlesChildWork),
    Stream.runForEach((stored) =>
      threadReactions.run(stored.event.threadId, updateDelegatedParentTask(stored.event.threadId)),
    ),
    Effect.forkScoped,
  );

  const recoverDelegatedTasks = Effect.gen(function* () {
    yield* projectionStore.getRecoveryThreadIds("subagent-results").pipe(
      Effect.tap((threadIds) =>
        Effect.annotateCurrentSpan("recovery.subagentResultThreads", threadIds.length),
      ),
      Effect.flatMap((threadIds) =>
        Effect.forEach(
          threadIds,
          (threadId) =>
            Effect.gen(function* () {
              const thread = yield* projectionStore.getThreadShell(threadId);
              const parentThreadId = thread?.lineage.parentThreadId;
              if (parentThreadId === undefined || parentThreadId === null) return;
              yield* threadDispatch.withLock(parentThreadId, finalizeAppOwnedSubagent(threadId));
            }).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("Failed to recover terminal app-owned subagent", {
                  childThreadId: threadId,
                  cause,
                }),
              ),
            ),
          { concurrency: 8, discard: true },
        ),
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning("Failed to inspect app-owned subagents during recovery", {
          cause,
        }),
      ),
    );
    yield* projectionStore.getRecoveryThreadIds("delegated-completions").pipe(
      Effect.tap((threadIds) =>
        Effect.annotateCurrentSpan("recovery.delegatedCompletionThreads", threadIds.length),
      ),
      Effect.flatMap((threadIds) =>
        Effect.forEach(
          threadIds,
          (threadId) =>
            threadDispatch
              .withLock(
                threadId,
                Effect.gen(function* () {
                  const projection = yield* projectionStore.getThreadRecords(threadId, ["runs"]);
                  // Only the current delivery's run can settle its cohort; revisiting historical delivery runs repeatedly reloads the thread.
                  const openDeliveryMessageIds = new Set(
                    projection.runs.flatMap((run) =>
                      run.delegatedCompletion?.delivery == null
                        ? []
                        : [run.delegatedCompletion.delivery.messageId],
                    ),
                  );
                  const terminalDeliveryRunIds = projection.runs
                    .filter(
                      (run) =>
                        delegatedTaskTerminalStatus(run.status) !== null &&
                        openDeliveryMessageIds.has(run.userMessageId),
                    )
                    .map((run) => run.id);
                  for (const runId of terminalDeliveryRunIds) {
                    yield* finalizeDelegatedCompletionDelivery(threadId, runId);
                  }
                  const refreshed =
                    terminalDeliveryRunIds.length === 0
                      ? projection
                      : yield* projectionStore.getThreadRecords(threadId, ["runs"]);
                  for (const run of refreshed.runs) {
                    if (
                      run.delegatedCompletion?.delivery !== null &&
                      run.delegatedCompletion !== undefined
                    ) {
                      yield* offerDelegatedCompletionDelivery(threadId, run.id);
                    }
                  }
                }),
              )
              .pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("Failed to recover delegated completion delivery", {
                    threadId,
                    cause,
                  }),
                ),
              ),
          { concurrency: 8, discard: true },
        ),
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning("Failed to inspect delegated completion delivery during recovery", {
          cause,
        }),
      ),
    );
    // Recovery leaves a steer the provider had not read pending, and no run update follows it.
    yield* projectionStore.getRecoveryThreadIds("unread-steers").pipe(
      Effect.flatMap((threadIds) =>
        Effect.forEach(
          threadIds,
          (threadId) =>
            threadDispatch.withLock(threadId, requeueUnreadSteers(threadId)).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("Failed to requeue an unread steer during recovery", {
                  threadId,
                  cause,
                }),
              ),
            ),
          { discard: true },
        ),
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning("Failed to inspect unread steers during recovery", { cause }),
      ),
    );
  });

  yield* watchDrainingRef(updateDrain).pipe(
    Stream.zipWithPrevious,
    Stream.filter(([previous, current]) => Option.isSome(previous) && previous.value && !current),
    Stream.runForEach(() =>
      recoverDelegatedTasks.pipe(
        Effect.andThen(resumeQueuedRuns),
        Effect.asVoid,
        Effect.catchCause((cause) =>
          Effect.logWarning("Failed to release work held by update drain", { cause }),
        ),
      ),
    ),
    Effect.forkScoped,
  );
  // A manual drain can end inside an automatic one, which still holds automatic starts only.
  yield* watchHoldingPeopleRef(updateDrain).pipe(
    Stream.zipWithPrevious,
    Stream.filter(([previous, current]) => Option.isSome(previous) && previous.value && !current),
    Stream.runForEach(() =>
      Effect.gen(function* () {
        if (yield* isDrainingRef(updateDrain)) yield* resumeQueuedRuns;
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Failed to release people's messages held by update drain", { cause }),
        ),
      ),
    ),
    Effect.forkScoped,
  );

  const delegatedTaskResultPending = Effect.fn("Orchestrator.delegatedTaskResultPending")(
    function* (childThreadId: ThreadId, taskId?: NodeId) {
      const child = yield* projectionStore.getThreadRecords(
        childThreadId,
        ["runs", "messages", "subagents", "providerThreads", "providerTurns", "attempts"],
        { messageRoles: ["user"] },
      );
      if (taskId !== undefined) {
        const runs = delegatedTaskRuns(child, taskId);
        const run = delegatedTaskResultRun(runs);
        if (
          run === undefined ||
          delegatedTaskTerminalStatus(run.status) === null ||
          delegatedTaskAwaitsWork(runs, child)
        )
          return true;
        return yield* childAwaitsRestartContinuation(runs, run);
      }
      const progress = delegatedTaskProgress(child);
      if (progress.state !== "result_available") return true;
      if (progress.resultRun === undefined) return false;
      return yield* childAwaitsRestartContinuation(child.runs, progress.resultRun);
    },
    (effect, childThreadId, _taskId?) =>
      effect.pipe(
        Effect.mapError(
          (cause) => new OrchestratorProjectionError({ threadId: childThreadId, cause }),
        ),
      ),
  );

  const recoverDelegatedTask = Effect.fn("Orchestrator.recoverDelegatedTask")(
    function* (
      threadId: ThreadId,
      options?: { readonly sourceRunId?: RunId; readonly completedRunId?: RunId },
    ) {
      const completedRunId = options?.completedRunId;
      if (completedRunId !== undefined) {
        yield* threadDispatch.withLock(
          threadId,
          Effect.gen(function* () {
            const message = yield* projectionStore.getRunMessage(threadId, completedRunId);
            if (message?.delegatedCompletion === undefined) return;
            // A prior attempt may have committed the next generation before offering its wake.
            yield* offerDelegatedCompletionDelivery(
              threadId,
              message.delegatedCompletion.parentRunId,
            );
            yield* finalizeDelegatedCompletionDelivery(threadId, completedRunId);
          }),
        );
      }
      const sourceRunId = options?.sourceRunId;
      const parentThreadId = yield* appOwnedSubagentParentThreadId(threadId);
      if (parentThreadId === undefined) return;
      if (
        sourceRunId === undefined &&
        !(yield* projectionStore.hasPendingDelegatedCompletion(threadId))
      )
        return;
      yield* threadDispatch.withLock(
        parentThreadId,
        offerChildTaskDeliveries(parentThreadId, threadId).pipe(
          Effect.andThen(
            finalizeAppOwnedSubagent(
              threadId,
              sourceRunId === undefined ? undefined : { settledContinuationOf: sourceRunId },
            ),
          ),
        ),
      );
    },
    (effect, threadId, _options) =>
      effect.pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause }))),
  );

  const cancelDelegatedTask: OrchestratorV2Shape["cancelDelegatedTask"] = Effect.fn(
    "Orchestrator.cancelDelegatedTask",
  )(function* (input) {
    const { command } = input;
    return yield* threadDispatch.withLock(
      input.parentThreadId,
      Effect.gen(function* () {
        const { subagents } = yield* projectionStore
          .getThreadRecords(input.parentThreadId, ["subagents"], { subagentIds: [input.taskId] })
          .pipe(mapDispatchError(command));
        const task = subagents.find(
          (candidate) =>
            candidate.id === input.taskId &&
            candidate.origin === "app_owned" &&
            candidate.childThreadId === command.threadId &&
            isOrchestrationV2WorkActive(candidate.status),
        );
        const child = yield* projectionStore
          .getThreadRecords(
            command.threadId,
            ["runs", "messages", "subagents", "providerThreads"],
            { messageRoles: ["user"] },
          )
          .pipe(mapDispatchError(command));
        const followUpRun = child.runs
          .filter((run) => run.delegatedTaskId === input.taskId)
          .toSorted((a, b) => b.ordinal - a.ordinal)[0];
        const unsettled =
          followUpRun === undefined
            ? child.thread.forkedFrom?.type === "node" &&
              child.thread.forkedFrom.nodeId === input.taskId &&
              progressAfterTurn(child).state !== "result_available"
            : delegatedTaskTerminalStatus(runOutcome(followUpRun)) === null ||
              delegatedTaskAwaitsWork(delegatedTaskRuns(child, input.taskId), child);
        yield* threadDispatch.withLock(
          command.threadId,
          Effect.gen(function* () {
            // Hold intake closed until descendants stop and this thread's Stop commits.
            yield* input.stopDescendants((command) =>
              commandThreadId(command) === input.command.threadId
                ? dispatchWithReceiptEffect(command)
                : dispatchWithReceipt(command),
            );
            const child = yield* projectionStore
              .getThreadRecords(
                command.threadId,
                ["runs", "messages", "subagents", "providerThreads"],
                { messageRoles: ["user"] },
              )
              .pipe(mapDispatchError(command));
            const followUpRun = child.runs
              .filter((run) => run.delegatedTaskId === input.taskId)
              .toSorted((a, b) => b.ordinal - a.ordinal)[0];
            const monitorRunIds = new Set(
              child.messages
                .filter((message) => message.notification?.source.kind === "monitor")
                .map((message) => message.runId),
            );
            const activeRun = child.runs
              .filter((run) => isLiveRun(run) && !monitorRunIds.has(run.id))
              .toSorted((a, b) => b.ordinal - a.ordinal)[0];
            const cancelledRun = followUpRun ?? activeRun ?? progressAfterTurn(child).resultRun;
            const now = yield* DateTime.now;
            const cancelledTask =
              task !== undefined && unsettled && cancelledRun !== undefined
                ? { ...task, cancelledRunId: cancelledRun.id, updatedAt: now }
                : undefined;
            // The marker, Stop receipt and interrupt outbox commit together under both locks.
            yield* dispatchWithReceiptEffect(command, [], cancelledTask);
          }),
        );
        yield* finalizeAppOwnedSubagent(command.threadId).pipe(mapDispatchError(command));
      }),
    );
  });

  const shellProjectionError = (cause: unknown) =>
    new OrchestratorProjectionError({ threadId: ThreadId.make("thread:shell"), cause });

  return OrchestratorV2.of({
    resumeQueuedRuns,
    recoverDelegatedTasks,
    recoverDelegatedTask,
    cancelDelegatedTask,
    delegatedTaskResultPending,
    restartContinuationPending: Effect.fn("OrchestratorV2.restartContinuationPending")(
      function (run) {
        return awaitsRestartContinuation(run).pipe(Effect.orElseSucceed(() => false));
      },
    ),
    awaitRestartContinuation: Effect.fn("OrchestratorV2.awaitRestartContinuation")(function (run) {
      return effectOutbox
        .awaitSettled(EffectOutbox.restartContinuationEffectId(run.id))
        .pipe(Effect.ignore);
    }),
    dispatch: dispatchWithReceipt,
    autoArmLimitRecovery: Effect.fn("OrchestratorV2.autoArmLimitRecovery")(function (input) {
      return threadDispatch.withLock(
        input.threadId,
        Effect.gen(function* () {
          const thread = yield* projectionStore
            .getThread(input.threadId)
            .pipe(
              Effect.mapError(
                (cause) => new OrchestratorProjectionError({ threadId: input.threadId, cause }),
              ),
            );
          // Stop or an explicit recovery choice can commit after the sweep reads its candidate.
          if (
            thread.limitRecovery?.runId === input.limitRecovery.runId &&
            thread.limitRecovery.resetAt === input.limitRecovery.resetAt
          )
            return;
          // A snooze the user set stays theirs: hiding the stop until its reset must not replace it.
          const userSnoozed = snoozeHoldsStop(
            thread,
            thread.limitRecovery?.runId ?? input.limitRecovery.runId,
            DateTime.toEpochMillis(yield* DateTime.now),
          );
          const command = {
            type: "thread.limit-recovery.arm",
            ...input,
            ...(userSnoozed ? { limitRecovery: { ...input.limitRecovery, snooze: false } } : {}),
          } as const;
          // A Stop that reached the run before its limit failure landed had nothing to disarm.
          const stopped = yield* stopReachedRun(command, input.threadId, input.limitRecovery.runId);
          yield* dispatchWithReceiptEffect(
            stopped
              ? {
                  ...command,
                  limitRecovery: { ...input.limitRecovery, autoResume: false, snooze: false },
                }
              : command,
          );
        }),
      );
    }),
    searchThreadStream: (input) =>
      projectionStore
        .searchThreadStream(input)
        .pipe(
          Stream.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: input.threadId, cause }),
          ),
        ),
    searchThread: Effect.fn("OrchestratorV2.searchThread")(function (input) {
      return projectionStore
        .searchThread(input)
        .pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: input.threadId, cause }),
          ),
        );
    }),
    getThreadHistoryPage: Effect.fn("OrchestratorV2.getThreadHistoryPage")(
      function (threadId, cursor, throughEntryId, conversationOnly, workMode) {
        return projectionStore
          .getThreadHistoryPage(threadId, cursor, throughEntryId, conversationOnly, workMode)
          .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
      },
    ),
    getTimelinePage: Effect.fn("OrchestratorV2.getTimelinePage")(function (threadId, options) {
      return projectionStore
        .getTimelinePage(threadId, options)
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
    }),
    getMessageCount: Effect.fn("OrchestratorV2.getMessageCount")(function (threadId) {
      return projectionStore
        .getMessageCount(threadId)
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
    }),
    getRunCount: Effect.fn("OrchestratorV2.getRunCount")(function (threadId) {
      return projectionStore
        .getRunCount(threadId)
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
    }),
    getMessagesById: Effect.fn("OrchestratorV2.getMessagesById")(function (threadId, messageIds) {
      return projectionStore
        .getMessagesById(threadId, messageIds)
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
    }),
    getTranscriptByteFloor: Effect.fn("OrchestratorV2.getTranscriptByteFloor")(
      function (threadId, limit) {
        return projectionStore
          .getTranscriptByteFloor(threadId, limit)
          .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
      },
    ),
    getTurnItem: Effect.fn("OrchestratorV2.getTurnItem")(function (input) {
      return projectionStore
        .getTurnItem(input)
        .pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: input.threadId, cause }),
          ),
        );
    }),
    getThreadRecords: Effect.fn("OrchestratorV2.getThreadRecords")(
      function (threadId, fields, filter) {
        return projectionStore
          .getThreadRecords(threadId, fields, filter)
          .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
      },
    ),
    listAppOwnedChildThreadIds: Effect.fn("OrchestratorV2.listAppOwnedChildThreadIds")(
      function (threadId) {
        return projectionStore
          .listAppOwnedChildThreadIds(threadId)
          .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
      },
    ),
    listReviewRecords: Effect.fn("OrchestratorV2.listReviewRecords")(function (input) {
      return projectionStore.listReviewRecords(input).pipe(Effect.mapError(shellProjectionError));
    }),
    getThreadProjection: Effect.fn("OrchestratorV2.getThreadProjection")(function (threadId) {
      return projectionStore
        .getThreadProjection(threadId)
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
    }),
    getCheckpointContext: Effect.fn("OrchestratorV2.getCheckpointContext")(function (threadId) {
      return projectionStore
        .getCheckpointContext(threadId)
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
    }),
    getThreadSnapshot: Effect.fn("OrchestratorV2.getThreadSnapshot")(function (threadId) {
      return projectionStore
        .getThreadSnapshot(threadId)
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
    }),
    getThreadSnapshotWindow: Effect.fn("OrchestratorV2.getThreadSnapshotWindow")(
      function (threadId, options) {
        return projectionStore
          .getThreadSnapshotWindow(threadId, options)
          .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
      },
    ),
    getPullRequestSnapshot: Effect.fn("OrchestratorV2.getPullRequestSnapshot")(function (options) {
      return projectionStore
        .getPullRequestSnapshot(options)
        .pipe(Effect.mapError(shellProjectionError));
    }),
    getAgentAwarenessSnapshot: Effect.fn("OrchestratorV2.getAgentAwarenessSnapshot")(
      function (threadId) {
        return projectionStore
          .getAgentAwarenessSnapshot(threadId)
          .pipe(Effect.mapError(shellProjectionError));
      },
    ),
    getShellSnapshot: Effect.fn("OrchestratorV2.getShellSnapshot")(function (options) {
      return projectionStore.getShellSnapshot(options).pipe(Effect.mapError(shellProjectionError));
    }),
    listActiveSubagentThreadIds: Effect.fn("OrchestratorV2.listActiveSubagentThreadIds")(
      function () {
        return projectionStore
          .listActiveSubagentThreadIds()
          .pipe(Effect.mapError(shellProjectionError));
      },
    ),
    listActiveReviewTasks: Effect.fn("OrchestratorV2.listActiveReviewTasks")(function () {
      return projectionStore.listActiveReviewTasks().pipe(Effect.mapError(shellProjectionError));
    }),
    listThreadsOrganizingAfterRun: Effect.fn("OrchestratorV2.listThreadsOrganizingAfterRun")(
      function () {
        return projectionStore
          .listThreadsOrganizingAfterRun()
          .pipe(Effect.mapError(shellProjectionError));
      },
    ),
    countThreads: Effect.fn("OrchestratorV2.countThreads")(function () {
      return projectionStore.countThreads().pipe(Effect.mapError(shellProjectionError));
    }),
    listActiveShellIndex: Effect.fn("OrchestratorV2.listActiveShellIndex")(function () {
      return projectionStore.listActiveShellIndex().pipe(Effect.mapError(shellProjectionError));
    }),
    listActiveThreads: Effect.fn("OrchestratorV2.listActiveThreads")(function (projectId) {
      return projectionStore
        .listActiveThreads(projectId)
        .pipe(Effect.mapError(shellProjectionError));
    }),
    listOlderSettledThreads: Effect.fn("OrchestratorV2.listOlderSettledThreads")(function (query) {
      return projectionStore
        .listOlderSettledThreads(query)
        .pipe(Effect.mapError(shellProjectionError));
    }),
    readShellSnapshot: Effect.fn("OrchestratorV2.readShellSnapshot")(function (options) {
      return projectionStore
        .readShellSnapshot(options)
        .pipe(
          Effect.mapError(shellProjectionError),
          Effect.map(Effect.mapError(shellProjectionError)),
        );
    }),
    getThreadShell: Effect.fn("OrchestratorV2.getThreadShell")(function (threadId) {
      return projectionStore
        .getThreadShell(threadId)
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
    }),
    findGuestShareThreadId: Effect.fn("OrchestratorV2.findGuestShareThreadId")(function (shareId) {
      return projectionStore
        .findGuestShareThreadId(shareId)
        .pipe(Effect.mapError(shellProjectionError));
    }),
    getThreadLinkMetadata: Effect.fn("OrchestratorV2.getThreadLinkMetadata")(function (threadIds) {
      return projectionStore
        .getThreadLinkMetadata(threadIds)
        .pipe(Effect.mapError(shellProjectionError));
    }),
    getThreadTitles: Effect.fn("OrchestratorV2.getThreadTitles")(function (threadIds) {
      return projectionStore.getThreadTitles(threadIds).pipe(Effect.mapError(shellProjectionError));
    }),
    readCommandEvents,
    getThreadEventSequence: Effect.fn("OrchestratorV2.getThreadEventSequence")(function (threadId) {
      return eventSink
        .latestSequence({ threadId })
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
    }),
    streamStoredEvents: eventSink.stream().pipe(
      Stream.mapError(
        (cause) =>
          new OrchestratorDomainEventStreamError({
            cause,
          }),
      ),
    ),
    streamStoredEventsFrom: (input) =>
      eventSink.stream({ ...input, bounded: true }).pipe(
        Stream.mapError(
          (cause) =>
            new OrchestratorDomainEventStreamError({
              cause,
            }),
        ),
      ),
    // Start at the latest sequence; awareness needs no historical replay.
    streamDomainEvents: Stream.unwrap(
      eventSink
        .latestSequence()
        .pipe(Effect.map((latest) => eventSink.stream({ afterSequence: latest }))),
    ).pipe(
      Stream.map((stored) => stored.event),
      Stream.mapError(
        (cause) =>
          new OrchestratorDomainEventStreamError({
            cause,
          }),
      ),
    ),
  });
});

export const layer: Layer.Layer<
  OrchestratorV2,
  never,
  | CheckpointServiceV2
  | FileSystem.FileSystem
  | Path.Path
  | CommandPolicyV2
  | CommandReceiptStoreV2
  | ContextHandoffServiceV2
  | EffectOutbox.EffectOutboxV2
  | EventSinkV2
  | IdAllocator.IdAllocatorV2
  | ProjectStore.ProjectStoreV2
  | ProviderAdapterRegistryV2
  | ProviderSessionManagerV2
  | ProviderSwitchServiceV2
  | ProjectionStoreV2
  | RuntimePolicyV2
  | ServerSettings.ServerSettingsService
  | TaskFolderStore.TaskFolderStore
  | ThreadForkServiceV2
> = Layer.effect(OrchestratorV2, makeOrchestrator()).pipe(
  // Layers memoize by reference, so this is the tracker ThreadLaunchService holds workspaces in.
  Layer.provide(Layer.merge(ThreadCommandExecutor.layer, WorktreeSetupTracker.layer)),
);
