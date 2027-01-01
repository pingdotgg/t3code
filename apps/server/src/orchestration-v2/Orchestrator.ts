import { graphemeSegmenter } from "@t3tools/shared/graphemes";

import {
  type GuestShareId,
  type ProjectId,
  type GuestMessageId,
  NodeId,
  type ProviderSessionId,
  type ProviderThreadId,
  type RunAttemptId,
  CommandId,
  MessageId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import {
  type ChatAttachment,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
} from "@t3tools/contracts/chatAttachment";
import type { GuestShareListResult } from "@t3tools/contracts/guestShare";
import { threadIssueKeysEqual } from "@t3tools/contracts/issue";
import { managedRuntimeModeCeilingMessage } from "@t3tools/contracts/managedPolicy";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  type OrchestrationV2ThreadLinkMetadata,
  type OrchestrationV2SearchThreadInput,
  type OrchestrationV2SearchThreadResult,
  type OrchestrationV2ThreadHistoryPage,
  type ThreadGroup,
  type OrchestrationV2InternalCommand,
  type OrchestrationV2LimitRecoveryUpdate,
  type OrchestrationV2Notification,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2AppThread,
  type OrchestrationV2ContextHandoff,
  type OrchestrationV2ContextSourcePoint,
  type OrchestrationV2ContextTransfer,
  type OrchestrationV2ContextTransferResolution,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DelegatedCompletionCohort,
  type OrchestrationV2DelegatedCompletionDelivery,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2RemoteTaskChild,
  type OrchestrationV2ModelSwitch,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2ShellThreadStatus,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2ThreadShellSnapshot,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  isListedThreadLineage,
  sameThreadGroup,
  ORCHESTRATION_V2_HANDOFF_BLOCKING_RUN_STATUSES,
  ORCHESTRATION_V2_BACKGROUND_WORK_RUNNING_CODE,
  ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
  idleCompactionOf,
  isCompactionCommandMessage,
  latestResultCompletedAt,
  isDeliveredProviderTurn,
  isDelegatedAppThread,
  isOrchestrationV2WorkActive,
  isProviderNativeSubagentThread,
  OrchestrationV2Command,
  latestProviderTurnForAttempt,
  liveQuestionRequestIds,
  canStopNativeSubagent,
  isIntermediateCheckpointBaseline,
  repositoryRewindCheckpoint,
  parseGoalCommand,
  orchestrationV2RunWorkStartedAt,
  RUN_STOPPED_BY_USER_REASON,
  WORKSPACE_MISSING_ERROR_CODE,
  isNativeMaintenanceCommand,
} from "@t3tools/contracts/orchestrationV2";
import { orchestratorMcpQuestionBlocksSend } from "@t3tools/contracts/orchestratorMcp";
import { ProviderInstanceId, ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import {
  ProviderInteractionMode,
  isRuntimeModeAbove,
  RuntimeMode,
} from "@t3tools/contracts/providerPolicy";
import {
  type ServerSettings as ServerSettingsValue,
  resolveProviderInstanceEnabled,
  resolveProjectProviderInstanceEnabled,
} from "@t3tools/contracts/settings";
import {
  type ThreadPullRequestLink,
  type ThreadPullRequestKey,
  type ThreadPullRequestWatch,
  type PullRequestWatchUntil,
  ThreadLinkedPullRequest,
} from "@t3tools/contracts/threadPullRequest";
import {
  isRefusedContinuationRetry,
  latestExecutedRun,
  latestRootProviderFailure,
  orchestrationV2WorktreePending,
  runRanAfter,
  usageLimitBlockedRun,
  usageLimitContinuationChain,
  usageLimitRecoveryResetAt,
} from "@t3tools/shared/orchestrationV2ThreadError";
import { canonicalizeGitCafePullRequestUrl } from "@t3tools/source-control-definitions/registry";
import { threadPullRequestsOf } from "../sourceControl/threadPullRequests.ts";
import {
  normalizeThreadPullRequestKey,
  threadPullRequestKeyOf,
  visibleThreadPullRequests,
  threadPullRequestKeysEqual,
  legacyThreadPullRequestKey,
} from "../sourceControl/threadPullRequests.ts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { Quiescence } from "@t3tools/shared/Quiescence";
import { threadToolOverridesEqual } from "@t3tools/shared/agentTools";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import { countProjectMonogramGraphemes } from "@t3tools/shared/projectMonogram";
import { expandAssistantCitationsForProvider } from "@t3tools/shared/assistantCitations";
import { modelSwitchSince } from "./modelSwitch.ts";
import {
  contextBoundaryOrdinal,
  isScheduledFreshRun,
  providerThreadsRetiredByCompaction,
  scheduledRunTaskId,
  turnItemsSinceContextBoundary,
} from "./contextBoundary.ts";
import { isPlaceholderThreadTitle } from "./placeholderThreadTitle.ts";
import {
  combinePullRequestWatchWakes,
  pullRequestWatchChecksRunning,
  combineQueuedCheckNotice,
  type PullRequestWatchWake,
} from "./pullRequestWatch.ts";
import { outputRequestProblem, wasCutOwingOutput } from "./runOutput.ts";
import {
  BACKGROUND_WORK_REFUSALS,
  SKILL_REQUIRES_NEW_TURN,
  userFacingDispatchErrorMessage,
} from "./UserFacingErrors.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import { ServerActivation, withoutParentSpan } from "../serverActivation.ts";
import { recordThreadOpen } from "@t3tools/shared/paletteSearch";
import { isSlashCommand } from "@t3tools/shared/composerTrigger";
import {
  collectComposerContextReferences,
  isAttachmentOnlyBootstrapPrompt,
  projectComposerContextForProvider,
  replaceComposerContextReferences,
} from "@t3tools/shared/composerContextReferences";
import { voiceMessageDuration } from "@t3tools/shared/speech";
import {
  backgroundWorkHoldsCompletion,
  backgroundWorkNeedsUserAction,
  derivePendingBackgroundWork,
  hasPendingBackgroundSubagent,
  awaitsPullRequest,
  isPullRequestWatchTask,
  pendingBackgroundTurnItems,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FiberMap from "effect/FiberMap";
import * as FiberSet from "effect/FiberSet";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ProjectStore from "./ProjectStore.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import { openQuestionsText, remoteQuestionMessagePrefix } from "../peer/remoteQuestion.ts";
import {
  isCheckpointRestoreIsolated,
  SHARED_WORKSPACE_RESTORE_MESSAGE,
} from "./CheckpointRestoreSafety.ts";
import { CheckpointServiceV2 } from "./CheckpointService.ts";
import {
  CanRememberProjectApproval,
  CommandPolicyV2,
  followUpOwnerRun,
  goalCommandStopsActiveRun,
  isActiveRun,
  isDirectUserMessage,
  providerSwitchWaitsForTurn,
  providerTurnCapabilities,
  resolveMessageDispatch,
  resolveMessageDispatchIntent,
  unattendedSteerAllowed,
} from "./CommandPolicy.ts";
import { CommandReceiptStoreV2, type CommandReceiptV2 } from "./CommandReceiptStore.ts";
import { idleCompactionWindow, isStaleReturnCompaction } from "./IdleCompaction.ts";
import {
  ContextHandoffServiceV2,
  isHandoffSourceRun,
  readForkHistoryItems,
  readInheritedHandoffItems,
  readSideChatDigest,
  visibleConversationItems,
  visibleDeltaRunOrdinals,
} from "./ContextHandoffService.ts";
import { notificationTurnItem } from "@t3tools/provider-core/server/notification";
import {
  cancelledBeforeStart,
  carriesAwaitedWorkOf,
  continuationFailedBeforePrompt,
  continuationStartRetryDelayMs,
  delegatedDeliveryStartRetry,
  delegatedTaskAwaitsWork,
  delegatedTaskResultRun,
  delegatedTaskRuns,
  isQuietFollowup,
  parentJoinedFollowup,
  isRestartContinuationSource,
  isRestartNoteSource,
  latestRestartContinuation,
  otherLostWorkOwners,
  restartContinuationBlockReason,
  runOutcome,
} from "./RestartBackgroundNote.ts";
import {
  isBufferedProviderNotification,
  isDelegatedResultItem,
  isLaunchCompletion,
  refusedMessageNotice,
  isUnreadSteer,
  isUndeliveredMailboxSteer,
} from "./NotificationMailbox.ts";
import { EventSinkV2, type ReactorEventStream, type RunFieldUpdates } from "./EventSink.ts";
import {
  decideGuestMessageSend,
  guestShareAfterCancelledSend,
  releasedGuestAttachmentIds,
  withoutGuestAttribution,
  decideGuestShareCommand,
  type GuestShareCommand,
} from "./GuestShareDecider.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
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
  emptyProjection,
  isSnoozed,
  threadShellFromProjection,
  ProjectionStoreReadError,
  ProjectionStoreThreadNotFoundError,
  ProjectionStoreV2,
  type ProjectionRecordField,
  type ProjectionTimelinePage,
  type ProjectionTimelinePageOptions,
  type ProjectionRecordFilter,
  type ProjectionRecords,
  type ProjectionCheckpointContext,
  type OlderSettledThreadsListing,
  type ActiveShellIndexEntry,
  type ActiveThreadListEntry,
  type ActiveThreadPage,
  type ActiveThreadPageQuery,
  type OlderSettledThreadsQuery,
  type ShellSnapshotOptions,
  isQuietRunForShell,
  isSilentRunForShell,
  SAME_RESET_MS,
} from "./ProjectionStore.ts";
import {
  ProviderAdapterRegistryLookupError,
  ProviderAdapterRegistryV2,
} from "./ProviderAdapterRegistry.ts";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as RunExecutionService from "./RunExecutionService.ts";
import { makeInterruptResultTurnItem } from "./runInterruptResult.ts";
import { BackgroundCompactions } from "./BackgroundCompactionService.ts";
import { ProviderSessionManagerV2 } from "./ProviderSessionManager.ts";
import { ProviderSwitchServiceV2 } from "./ProviderSwitchService.ts";
import {
  isAutomaticCompletionRun,
  lastQueuePosition,
  moveQueuedRun,
  queuedRunsInDeliveryOrder,
  steerQueuePosition,
} from "./QueuedRunOrder.ts";
import {
  isRuntimePolicyAboveCeilingError,
  RuntimePolicyResolveError,
  RuntimePolicyV2,
} from "./RuntimePolicy.ts";
import {
  endOrphanedNativeSubagent,
  endRunlessRootTurns,
  makeSubagentChildThread,
  SUBAGENT_RESULT_TURN_ITEM_TYPES,
  subagentResultForRun,
  delegatedTaskProgress,
  delegatedTaskReportRuns,
  monitorUpdateRunIds,
  subagentTitleDetail,
} from "@t3tools/provider-core/server/subagentProjection";
import {
  forkableSourceRunStatusError,
  isForkableSourceRunStatus,
  ThreadForkServiceV2,
} from "./ThreadForkService.ts";
import {
  canBeCaptain,
  captainRoleNotice,
  captainSaidNotice,
  captainThreadNotice,
  holdsClaim,
  isCaptainHere,
  isRunBy,
  originalTaskId,
  readLastRunEnd,
  readRunsForCaptain,
  readUntoldMoves,
} from "./captain.ts";
import { hasReleasableDelegationClaim } from "./remoteDelegatedTask.ts";
import { canShareGroup, newGroupFor } from "./threadGroups.ts";
import { planThreadDeletion } from "./ThreadDeletion.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ServerSettings from "../serverSettings.ts";
import {
  explicitLimitResume,
  limitRecoveryCommand,
  MAX_OVERDUE_ARM_MS,
} from "./usageLimitRecovery.ts";

const isMessageQuestionAnswer = Schema.is(
  Schema.Union([TrimmedNonEmptyString, Schema.NonEmptyArray(TrimmedNonEmptyString)]),
);

/** Option values are exact, so a blank or padded one is still an answer when it names an option. */
function isQuestionAnswered(
  question: { readonly options: ReadonlyArray<{ readonly value?: string | undefined }> },
  answer: unknown,
  hasAttachments: boolean,
): answer is string | ReadonlyArray<string> {
  // Clients send "" for an attachment-only answer.
  if (answer === "" && hasAttachments) return false;
  return (
    isMessageQuestionAnswer(answer) ||
    (typeof answer === "string" && question.options.some((option) => option.value === answer))
  );
}

function formatQuestionReplyText(
  question: {
    readonly options: ReadonlyArray<{
      readonly label: string;
      readonly value?: string | undefined;
    }>;
  },
  answer: string | ReadonlyArray<string>,
): string {
  const resolve = (entry: string) =>
    question.options.find((option) => option.value === entry)?.label ?? entry;
  return (typeof answer === "string" ? resolve(answer) : answer.map(resolve).join(", ")).trim();
}

export class OrchestratorDispatchError extends Schema.TaggedError<OrchestratorDispatchError>()(
  "OrchestratorDispatchError",
  {
    commandId: CommandId,
    commandType: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to dispatch orchestration command ${this.commandType} (${this.commandId}).`;
  }
}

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

export class OrchestratorSubagentThreadReadOnlyError extends Schema.TaggedError<OrchestratorSubagentThreadReadOnlyError>()(
  "OrchestratorSubagentThreadReadOnlyError",
  { commandId: CommandId, threadId: ThreadId },
) {
  override get message(): string {
    return "This subagent is run by its provider and cannot take messages. Message the parent thread instead.";
  }
}

/** The thread is moving, or has moved, to a linked environment and takes no new turns here. */
export class OrchestratorThreadMovedError extends Schema.TaggedError<OrchestratorThreadMovedError>()(
  "OrchestratorThreadMovedError",
  {
    commandId: CommandId,
    threadId: ThreadId,
    label: Schema.String,
    state: Schema.Literals(["departing", "departed"]),
  },
) {
  override get message(): string {
    return this.state === "departed"
      ? `This thread moved to ${this.label}. Continue it there.`
      : `This thread is moving to ${this.label}.`;
  }
}

const isMovingOrMoved = ({ handoff }: Pick<OrchestrationV2AppThread, "handoff">) =>
  handoff?.state === "departing" || handoff?.state === "departed";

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

export class OrchestratorProviderSelectionBusyError extends Schema.TaggedError<OrchestratorProviderSelectionBusyError>()(
  "OrchestratorProviderSelectionBusyError",
  { commandId: CommandId, threadId: ThreadId },
) {
  override get message(): string {
    return `Thread ${this.threadId} has an active turn. Wait for it to finish, then retry the provider selection change.`;
  }
}

/** An agent's steer into a turn that waits on a live question, which the message never reaches. */
export class OrchestratorSteerBlockedByQuestionError extends Schema.TaggedError<OrchestratorSteerBlockedByQuestionError>()(
  "OrchestratorSteerBlockedByQuestionError",
  { commandId: CommandId, threadId: ThreadId, requestIds: Schema.Array(RuntimeRequestId) },
) {
  override get message(): string {
    return orchestratorMcpQuestionBlocksSend(this.threadId, this.requestIds);
  }
}

const isOrchestratorDispatchError = Schema.is(OrchestratorDispatchError);

/** The ceiling refusal under however many dispatch errors wrapped it on the way out. */
function runtimePolicyCeilingCause(error: unknown) {
  let current = error;
  while (isOrchestratorDispatchError(current)) current = current.cause;
  return isRuntimePolicyAboveCeilingError(current) ? current : undefined;
}

const isProjectionStoreReadError = Schema.is(ProjectionStoreReadError);
const isProjectionStoreThreadNotFoundError = Schema.is(ProjectionStoreThreadNotFoundError);
const isProjectStoreError = Schema.is(ProjectStore.ProjectStoreV2Error);
const isProviderAdapterLookupError = Schema.is(ProviderAdapterRegistryLookupError);
const isRuntimePolicyResolveError = Schema.is(RuntimePolicyResolveError);
const isOrchestratorProviderAdapterError = Schema.is(OrchestratorProviderAdapterError);
const isOrchestratorThreadMovedError = Schema.is(OrchestratorThreadMovedError);

/** Planning could not read its state, which says nothing about the command itself. */
function isPlanningReadFailure(error: unknown) {
  let current = error;
  while (isOrchestratorDispatchError(current)) current = current.cause;
  return isOrchestratorProjectionError(current)
    ? !isProjectionStoreThreadNotFoundError(current.cause)
    : isProjectionStoreReadError(current);
}

/** A due usage-limit resume retries under one ID, so only a lasting refusal may consume it. */
function isTemporaryResumeFailure(error: unknown) {
  let current = error;
  while (
    isOrchestratorDispatchError(current) ||
    isOrchestratorProviderAdapterError(current) ||
    isRuntimePolicyResolveError(current)
  ) {
    current = current.cause;
  }
  return (
    isPlanningReadFailure(current) ||
    isProjectStoreError(current) ||
    // An instance is unregistered while its secrets load after a start.
    isProviderAdapterLookupError(current) ||
    // A failed move leaves the thread here.
    (isOrchestratorThreadMovedError(current) && current.state === "departing")
  );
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
  OrchestratorThreadAlreadyExistsError,
  OrchestratorCommandRejectedError,
  OrchestratorProjectionError,
  OrchestratorDomainEventStreamError,
  OrchestratorProviderAdapterError,
  OrchestratorCommandPreviouslyRejectedError,
  OrchestratorCommandIdConflictError,
  OrchestratorSubagentThreadReadOnlyError,
  OrchestratorThreadMovedError,
  OrchestratorThreadAboveModeLimitError,
  OrchestratorProviderSelectionBusyError,
  OrchestratorRuntimeModeAboveCeilingError,
  OrchestratorSteerBlockedByQuestionError,
]);
export type OrchestratorV2Error = typeof OrchestratorV2Error.Type;

type RunInterruptCommand = Extract<OrchestrationV2Command, { readonly type: "run.interrupt" }> & {
  readonly allowAlreadySettled?: true;
};
export type QueuedRunEditCommand = Extract<
  OrchestrationV2Command,
  { readonly type: "queued-run.edit" }
> & {
  /** An agent rewords the text without seeing what its links carry, so omitted ones are kept. */
  readonly keepContextLinks?: true;
};
export type ThreadGroupSetCommand = Extract<
  OrchestrationV2Command,
  { readonly type: "thread.group.set" }
> & {
  /** Rejected when another thread is in `expectedGroup` as the change commits. */
  readonly onlyIfAlone?: true;
};
type DispatchCommand =
  | Exclude<
      OrchestrationV2ServerCommand,
      {
        readonly type:
          | "run.interrupt"
          | "queued-run.edit"
          | "thread.metadata.update"
          | "thread.group.set";
      }
    >
  | (Extract<OrchestrationV2ServerCommand, { readonly type: "thread.metadata.update" }> & {
      readonly automaticLimitRecovery?: true;
    })
  | RunInterruptCommand
  | QueuedRunEditCommand
  | ThreadGroupSetCommand;

/** Chips that are words of the sentence. Rewording it may drop them, unlike something attached. */
const SENTENCE_CHIP_KINDS = new Set(["mention", "skill", "environment"]);

/** Only context linked from the text reaches the provider, so links an edit left out go to its end. */
function withQueuedContextLinks(
  { text, attachments }: QueuedRunEditCommand,
  queued: OrchestrationV2ConversationMessage,
) {
  const attached = new Set(
    queued.context?.records
      .filter((record) => !SENTENCE_CHIP_KINDS.has(record.kind))
      .map((record) => record.contextId),
  );
  // Added words would change a command or become its arguments.
  if (
    attached.size === 0 ||
    isSlashCommand({ text, attachments: attachments ?? queued.attachments })
  )
    return text;
  for (const { contextId } of collectComposerContextReferences(text)) attached.delete(contextId);
  const missing = collectComposerContextReferences(queued.text).filter(({ contextId }) =>
    attached.delete(contextId),
  );
  return missing.length === 0 ? text : `${text}\n\n${missing.map((ref) => ref.source).join(" ")}`;
}

export interface OrchestratorV2DispatchResult {
  readonly sequence: number;
  readonly storedEvents: ReadonlyArray<OrchestrationV2StoredEvent>;
  /** The command id was already accepted; analytics skip it. */
  readonly replayed?: true;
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
    onPendingContinuation?: (run: OrchestrationV2Run) => void,
  ) => Effect.Effect<boolean, OrchestratorProjectionError>;
  /** Queued runs and child results that still count towards a delegated wait. */
  readonly delegatedWaitState: (
    threadId: ThreadId,
    records: Pick<DelegatedChildControls, "runs" | "subagents">,
  ) => Effect.Effect<
    {
      limitedRunIds: ReadonlySet<RunId>;
      subagents: DelegatedChildControls["subagents"];
    },
    OrchestratorProjectionError
  >;
  readonly interruptRunFollowingRestart: (
    command: Extract<OrchestrationV2Command, { readonly type: "run.interrupt" }>,
  ) => Effect.Effect<
    { readonly run: OrchestrationV2Run; readonly dispatch?: OrchestratorV2DispatchResult },
    OrchestratorV2Error
  >;
  readonly recoveredQuestionPending: (
    threadId: ThreadId,
    run: OrchestrationV2Run,
    pendingRuntimeRequests?: ReadonlyArray<OrchestrationV2RuntimeRequest>,
  ) => Effect.Effect<boolean, OrchestratorProjectionError>;
  /** Stop on a restart-cancelled run with a recovered question emits no run or request update. */
  readonly awaitRunInterrupt: (threadId: ThreadId, runId: RunId) => Effect.Effect<void>;
  readonly restartContinuationPending: (run: OrchestrationV2Run) => Effect.Effect<boolean>;
  /** Declined continuations emit no thread event; this still wakes waiters. */
  readonly awaitRestartContinuation: (run: OrchestrationV2Run) => Effect.Effect<void>;
  readonly dispatch: (
    command: DispatchCommand,
  ) => Effect.Effect<OrchestratorV2DispatchResult, OrchestratorV2Error>;
  readonly autoArmLimitRecovery: (input: {
    readonly commandId: CommandId;
    readonly threadId: ThreadId;
    readonly limitRecovery: OrchestrationV2LimitRecoveryUpdate;
  }) => Effect.Effect<void, OrchestratorV2Error>;
  /** Recheck explicit unsettle and new PR watches under the thread lock before settling or archiving. */
  readonly closeThreadIfUnchanged: (input: {
    readonly action: "settle" | "archive";
    readonly commandId: CommandId;
    readonly threadId: ThreadId;
    readonly expectedLatestRunId: RunId;
    readonly requestedAt: DateTime.Utc;
    readonly requestedSequence: number;
  }) => Effect.Effect<"applied" | "superseded", OrchestratorV2Error>;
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
    workMode?: "deferred" | "deferred-turns" | "work" | "detached" | "detached-turns",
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
  readonly getWorkspaceMoveBlocker: (
    records: Pick<OrchestrationV2ThreadProjection, "thread" | "runs" | "runtimeRequests">,
  ) => Effect.Effect<"unfinished-work" | "checkpoint-capture" | null, OrchestratorProjectionError>;
  readonly hasUnsettledCheckpointCapture: (
    threadId: ThreadId,
  ) => Effect.Effect<boolean, OrchestratorProjectionError>;
  /** The undeleted side chats and subagents that follow a thread to another project, parents first. */
  readonly getThreadIdsMovingWith: (
    threadId: ThreadId,
  ) => Effect.Effect<ReadonlyArray<ThreadId>, OrchestratorProjectionError>;
  readonly hasUnreadSteer: (
    threadId: ThreadId,
    messageId: MessageId,
  ) => Effect.Effect<boolean, OrchestratorProjectionError>;
  /** Wait for all in-flight steers, or one message and the checkpoint blocking its requeue. */
  readonly awaitActiveSteerDelivery: (
    threadId: ThreadId,
    delivery?: { readonly messageId: MessageId; readonly runId: RunId },
  ) => Effect.Effect<void>;
  readonly listAppOwnedChildThreadIds: (
    threadId: ThreadId,
  ) => Effect.Effect<ReadonlyArray<ThreadId>, OrchestratorV2Error>;
  readonly listIdleAppOwnedChildThreadIds: (
    threadId: ThreadId,
  ) => Effect.Effect<ReadonlyArray<ThreadId>, OrchestratorV2Error>;
  readonly findAppOwnedTaskThreadId: (
    taskId: NodeId,
  ) => Effect.Effect<ThreadId | null, OrchestratorV2Error>;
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
    Effect.Success<ReturnType<ProjectionStoreV2["Service"]["getThreadSnapshotWindow"]>>,
    OrchestratorV2Error
  >;
  readonly getPullRequestSnapshot: (
    options: Parameters<ProjectionStoreV2["Service"]["getPullRequestSnapshot"]>[0],
  ) => Effect.Effect<
    Effect.Success<ReturnType<ProjectionStoreV2["Service"]["getPullRequestSnapshot"]>>,
    OrchestratorV2Error
  >;
  readonly hasOtherProjectFolderRun: (
    input: Parameters<ProjectionStoreV2["Service"]["hasOtherProjectFolderRun"]>[0],
  ) => Effect.Effect<boolean, OrchestratorV2Error>;
  readonly getAgentAwarenessSnapshot: (
    threadId?: ThreadId,
    options?: Parameters<ProjectionStoreV2["Service"]["getAgentAwarenessSnapshot"]>[1],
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
  readonly countThreads: () => Effect.Effect<number, OrchestratorV2Error>;
  readonly listActiveShellIndex: () => Effect.Effect<
    ReadonlyArray<ActiveShellIndexEntry>,
    OrchestratorV2Error
  >;
  readonly listActiveThreads: (
    projectId?: ProjectId,
    liveCandidatesOnly?: boolean,
    threadId?: ThreadId,
    archived?: boolean,
    statuses?: ReadonlyArray<OrchestrationV2ShellThreadStatus>,
  ) => Effect.Effect<ReadonlyArray<ActiveThreadListEntry>, OrchestratorV2Error>;
  readonly listActiveThreadPage: (
    query: ActiveThreadPageQuery,
  ) => Effect.Effect<ActiveThreadPage, OrchestratorV2Error>;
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
  readonly listGuestShares: () => Effect.Effect<
    GuestShareListResult["shares"],
    OrchestratorV2Error
  >;
  /** Titles of the given threads that exist, archived ones included. */
  readonly getThreadLinkMetadata: (
    threadIds: ReadonlyArray<ThreadId>,
  ) => Effect.Effect<Record<ThreadId, OrchestrationV2ThreadLinkMetadata>, OrchestratorV2Error>;
  readonly getThreadTitles: (
    threadIds: ReadonlyArray<ThreadId>,
  ) => Effect.Effect<Record<ThreadId, string>, OrchestratorV2Error>;
  readonly getThreadEventSequence: (
    threadId: ThreadId,
  ) => Effect.Effect<number, OrchestratorV2Error>;
  readonly streamStoredEvents: Stream.Stream<OrchestrationV2StoredEvent, OrchestratorV2Error>;
  /** Events arrive projected for the wire and shared by every subscriber; never mutate them. */
  readonly streamStoredEventsFrom: (input?: {
    /** Internal waits that only use durable events can replay from disk after eviction. */
    readonly lifecycleOnly?: true;
    readonly liveOnly?: Effect.Effect<void>;
    readonly threadId?: ThreadId;
    readonly afterSequence?: number;
    readonly throughSequence?: number;
    readonly eventType?: OrchestrationV2DomainEvent["type"];
  }) => Stream.Stream<OrchestrationV2StoredEvent, OrchestratorV2Error>;
  readonly streamDomainEvents: Stream.Stream<OrchestrationV2DomainEvent, OrchestratorV2Error>;
  /** Unbounded like `streamDomainEvents`, replaying from `afterSequence` first. */
  readonly streamDomainEventsFrom: (
    afterSequence: number,
  ) => Stream.Stream<OrchestrationV2DomainEvent, OrchestratorV2Error>;
  /** `streamDomainEvents` for background reactors, without the streaming progress they skip. */
  readonly streamReactorEvents: (
    reactor: ReactorEventStream,
    afterSequence?: number,
  ) => Stream.Stream<OrchestrationV2DomainEvent, OrchestratorV2Error>;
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

const threadPullRequestLinksEqual = Schema.toEquivalence(Schema.NullOr(ThreadLinkedPullRequest));

/** The only records `threadHasUnfinishedWork` looks for. */
export const UNFINISHED_WORK_RECORD_FILTER = {
  runStatuses: ORCHESTRATION_V2_HANDOFF_BLOCKING_RUN_STATUSES,
  runtimeRequestStatuses: ["pending"],
} as const satisfies ProjectionRecordFilter;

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
    case "thread.pin":
    case "thread.unpin":
    case "thread.pin.reorder":
    case "thread.active.reorder":
    case "thread.tag.set":
    case "thread.group.set":
    case "thread.captain.set":
    case "thread.captain.assign":
    case "thread.tool-overrides.set":
    case "thread.visit":
    case "thread.mark-unread":
    case "thread.metadata.update":
    case "thread.pull-request.merge-settlement":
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
    case "thread.workspace.move":
    case "thread.project.adopt-folder":
    case "thread.runtime-mode.set":
    case "thread.interaction-mode.set":
    case "thread.model-selection.set":
    case "provider-session.detach":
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
    case "thread.user-input.dismiss":
    case "checkpoint.rollback":
    case "checkpoint.rollback.fail":
    case "thread.background-work.settle":
    case "thread.interrupt.unresponsive":
    case "thread.stop":
    case "thread.handoff.update":
    case "thread.link-origin.adopt":
    case "thread.delegated-from.release":
    case "thread.captain-claim.set":
    case "thread.linked-thread.set":
    case "provider.switch":
      return command.threadId;
    case "delegated_task.request":
    case "delegated_task.remote.request":
    case "delegated_task.remote.complete":
    case "delegated_task.remote.start":
    case "delegated_task.remote.stop":
    case "delegated_task.wake-policy":
    case "delegated_task.completion-delivery.acknowledge":
    case "delegated_task.completion-delivery.dispose":
    case "thread.created.record":
      return command.parentThreadId;
    case "captain_question.record":
    case "captain_status.record":
    case "secret_request.record":
    case "link_request.record":
    case "feedback_request.record":
    case "handoff_request.record":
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
// A fork or side chat starts with a title its first message replaces, unless it was renamed or an
// agent named the fork.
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

const WORKSPACE_PREPARATION_INPUT = "Preparing workspace";
/** How long automatic settlement waits for a queued turn to start. */
export const QUEUED_TURN_START_GRACE_MS = 2 * 60 * 1_000;
const RUNTIME_REQUEST_DELIVERY_FAILED_MESSAGE =
  "T3 Code could not confirm that your answer reached the agent. If the run stays stuck, stop it and try again.";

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
  const continuation = command.continuation;
  if (continuation === undefined) return;
  return {
    type: "message.dispatch",
    commandId: command.commandId,
    threadId: command.threadId,
    messageId: continuation.messageId,
    attachments: [],
    dispatchMode: { type: "queue_after_active" },
    createdBy: "agent",
    text: "Handoff succeeded. You're in the new worktree. If work remains, continue here. Otherwise, confirm the move and stop.",
    creationSource: "server",
    senderThreadId: command.threadId,
    notification: {
      source: { kind: "system" },
      outcome: "updated",
      summary: "Resumed thread",
      sourceRunId: continuation.resumeRunId,
    },
  };
}

// A later command for the first message would leave the new thread committed with no run,
// and every client would show it idle until that command landed.
function threadCreateInitialMessage(
  command: Extract<OrchestrationV2Command, { readonly type: "thread.create" }>,
): Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }> | undefined {
  if (command.initialMessage === undefined) return undefined;
  const { workspaceStrategy, ...message } = command.initialMessage;
  return {
    ...message,
    type: "message.dispatch",
    commandId: command.commandId,
    threadId: command.threadId,
    modelSelection: command.modelSelection,
    dispatchMode:
      workspaceStrategy === undefined
        ? { type: "start_immediately" }
        : { type: "defer_start", workspaceStrategy },
    createdBy: command.createdBy,
    creationSource: command.creationSource,
  };
}

// Wakes can start follow-up work.
// Dispatch takes the parent's lock for follow-ups because intake writes the parent.
function mayStartSubagentFollowup(
  command: Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>,
): boolean {
  if (command.restartContinuationOfRunId !== undefined) return false;
  if (isCompactionCommandMessage({ role: "user", ...command })) return false;
  return (
    command.notification !== undefined ||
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
  // Only the agent sets these, so a read in flight keeps what the watch has now.
  const watch = withWatchOptions(
    existing?.requestedAt === undefined
      ? command.watch
      : { ...command.watch, requestedAt: existing.requestedAt },
    existing?.until ?? "checks",
    existing?.wakeOnBehind ?? false,
  );
  // A push cleared the answer while this read was in flight, so its answer is the old head's.
  if (command.checksPendingBefore === undefined || existing?.checksPending !== undefined) {
    return watch;
  }
  return withoutChecksAnswer(watch);
}

function withWatchOptions(
  watch: ThreadPullRequestWatch,
  until: PullRequestWatchUntil = watch.until ?? "checks",
  wakeOnBehind: boolean = watch.wakeOnBehind ?? false,
): ThreadPullRequestWatch {
  if (until === (watch.until ?? "checks") && wakeOnBehind === (watch.wakeOnBehind ?? false))
    return watch;
  const { until: _until, wakeOnBehind: _wake, behind, ...rest } = watch;
  return {
    ...rest,
    ...(until === "merged" && { until }),
    ...(wakeOnBehind && { wakeOnBehind, behind }),
  };
}

const withoutChecksAnswer = (
  watch: ThreadPullRequestWatch,
  pushedAt?: string,
): ThreadPullRequestWatch => {
  const { checksPending: _answer, ...rest } = watch;
  return {
    ...rest,
    ...(pullRequestWatchChecksRunning(watch) && { checksExpected: true }),
    ...(pushedAt !== undefined && { pushedAt }),
  };
};

/**
 * Links stored before a forge's key canonicalization widened (a TanStack Source companion
 * repository) can name one pull request twice. One link stands for all of them in the first
 * one's place: a visible one if any is, keeping a watch any of them holds.
 */
export function foldDuplicatesInto(
  existing: ThreadPullRequestLink,
  links: ReadonlyArray<ThreadPullRequestLink>,
): {
  readonly existing: ThreadPullRequestLink;
  readonly links: ReadonlyArray<ThreadPullRequestLink>;
} {
  const duplicates = links.filter(
    (link) => link !== existing && threadPullRequestKeysEqual(link, existing),
  );
  if (duplicates.length === 0) return { existing, links };
  const group = [existing, ...duplicates];
  const kept = group.find((link) => link.source !== "stack-dismissed") ?? existing;
  const watch = kept.watch ?? group.find((link) => link.watch !== undefined)?.watch;
  const survivor = watch === kept.watch ? kept : withPullRequestWatch(kept, watch);
  return {
    existing: survivor,
    links: links.flatMap((link) =>
      link === existing ? [survivor] : duplicates.includes(link) ? [] : [link],
    ),
  };
}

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
const QUEUED_TURN_STEER_WINDOW_MS = 5 * 60_000;
const DEFERRED_STEER_COMMAND_PREFIX = "command:deferred-steer:";

function fromSameAgent(
  message: OrchestrationV2ConversationMessage,
  sender: Pick<OrchestrationV2ConversationMessage, "linkedSender" | "senderThreadId">,
): boolean {
  // Automatic wakes and completions are not messages the agent sent.
  if (
    message.createdBy !== "agent" ||
    message.notification !== undefined ||
    message.delegatedCompletion !== undefined
  ) {
    return false;
  }
  return sender.linkedSender !== undefined
    ? message.linkedSender?.environmentId === sender.linkedSender.environmentId &&
        message.linkedSender.threadId === sender.linkedSender.threadId
    : message.linkedSender === undefined && message.senderThreadId === sender.senderThreadId;
}

function delegatedCompletionWakeDetail(
  taskIds: ReadonlyArray<string>,
  tasks: ReadonlyArray<OrchestrationV2Subagent>,
): string {
  let remainingBytes = DELEGATED_RESULT_INLINE_BYTES;
  const results = taskIds
    .map((taskId) => {
      const task = tasks.find((candidate) => candidate.id === taskId);
      // A follow-up gets a fresh task id; the child thread links it to the task delegate_task returned.
      const thread = task?.childThreadId == null ? "" : ` in child thread ${task.childThreadId}`;
      const title = task?.title?.replace(/\s+/g, " ").trim();
      const label =
        task === undefined
          ? `Delegated task ${taskId} reached a terminal state`
          : `Delegated task ${title ? `"${title}" ` : ""}[${task.status}]${thread} (…${taskId.slice(-4)})`;
      if (task?.result != null) {
        const detail = `${label}:\n${task.result}`;
        const bytes = Buffer.byteLength(detail);
        if (bytes <= remainingBytes) {
          remainingBytes -= bytes;
          return detail;
        }
      }
      return `${label}. Use task_status with taskId ${taskId} to read the result.`;
    })
    .join("\n\n");
  return openQuestionsText(tasks.filter((task) => taskIds.includes(task.id))) + results;
}

// Startup recovery settles whatever is still missed after this window.
const parentTaskSyncRetry = Schedule.exponential("1 second").pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.seconds(30))),
  ),
  Schedule.upTo({ duration: Duration.hours(1) }),
);

function isTerminalDelegatedTaskStatus(status: OrchestrationV2Subagent["status"]): boolean {
  return (
    status === "completed" ||
    status === "failed" ||
    status === "cancelled" ||
    status === "interrupted"
  );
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
 * Whether releasing a held message could start it in the project checkout. It cannot while setup
 * is still preparing: the message waits behind that run, and a failed setup holds it again.
 */
function worktreeSetupBlocksQueue(
  projection: Pick<OrchestrationV2ThreadProjection, "thread" | "runs">,
): boolean {
  return (
    !projection.runs.some((run) => run.status === "preparing") &&
    orchestrationV2WorktreePending(projection.thread.worktreePath, projection.runs)
  );
}

function nextQueuedRun(
  projection: Pick<OrchestrationV2ThreadProjection, "thread" | "runs" | "messages">,
): OrchestrationV2Run | undefined {
  return queuedRunsInDeliveryOrder(projection).find(
    (run) => run.queueHeld !== true && !pullRequestWatchWakeAwaitsRead(projection, run),
  );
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

function queuedRunModelSelection(
  projection: Pick<OrchestrationV2ThreadProjection, "thread" | "messages">,
  run: OrchestrationV2Run,
): ModelSelection {
  const message = projection.messages.find((candidate) => candidate.id === run.userMessageId);
  return followsCurrentConversation(message)
    ? projection.thread.modelSelection
    : run.modelSelection;
}

/** The selection the thread will be on once every queued run has started. */
function queueTailModelSelection(
  projection: Pick<OrchestrationV2ThreadProjection, "thread" | "runs" | "messages">,
): ModelSelection {
  return (
    queuedRunsInDeliveryOrder(projection).findLast(
      (run) =>
        !followsCurrentConversation(
          projection.messages.find((message) => message.id === run.userMessageId),
        ),
    )?.modelSelection ?? projection.thread.modelSelection
  );
}

function instanceDisabledForProject(
  settings: Pick<ServerSettingsValue, "providerInstances" | "projectSettingsOverrides">,
  projectId: ProjectId,
  providerInstanceId: ProviderInstanceId,
): boolean {
  const projectOverride =
    settings.projectSettingsOverrides[projectId]?.providerInstances?.[providerInstanceId]?.enabled;
  if (projectOverride !== undefined) return !projectOverride;
  const machineInstance = Object.hasOwn(settings.providerInstances, providerInstanceId)
    ? settings.providerInstances[providerInstanceId]
    : undefined;
  return machineInstance !== undefined && !resolveProviderInstanceEnabled(machineInstance);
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

/**
 * A push cleared the answer of every watch this wake names, and none has read its new head yet. The
 * wake waits for those reads, which start the queue again; later queued work goes ahead of it. A
 * wake with any current news, such as another pull request's comments, does not wait.
 */
function pullRequestWatchWakeAwaitsRead(
  projection: Pick<OrchestrationV2ThreadProjection, "thread" | "messages">,
  run: OrchestrationV2Run,
): boolean {
  // Sections already stale are dropped when the wake starts, so only the others decide.
  const stamps = monitorPullRequestStamps(
    projection.messages.find((message) => message.id === run.userMessageId)?.notification?.source,
  ).filter((stamp) => !isStalePullRequestWatchStamp(projection, stamp));
  return (
    stamps.length > 0 &&
    stamps.every(
      (stamp) =>
        // A wake with remarks has no head, since a push does not make its news stale.
        stamp.headSha !== null &&
        stamp.watchEnded !== true &&
        threadPullRequestsOf(projection.thread).some(
          (link) =>
            link.source !== "stack-dismissed" &&
            threadPullRequestKeysEqual(link, stamp) &&
            link.watch?.startedAt === stamp.watchStartedAt &&
            link.watch.checksPending === undefined,
        ),
    )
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

/**
 * A queued wake moved from an ended watch to the one that resumes it, or undefined when it has no
 * news from the ended watch. A final notice stays behind: the new watch supersedes it.
 */
function resumedPullRequestWatchWake(
  message: OrchestrationV2ConversationMessage,
  key: ThreadPullRequestKey,
  endedStartedAt: ThreadPullRequestWatch["startedAt"],
  startedAt: ThreadPullRequestWatch["startedAt"],
): OrchestrationV2ConversationMessage | undefined {
  const { notification } = message;
  if (notification?.source.kind !== "monitor") return undefined;
  const { source } = notification;
  const resumes = (stamp: MonitorPullRequestStamp) =>
    stamp.watchEnded !== true &&
    stamp.watchStartedAt === endedStartedAt &&
    threadPullRequestKeysEqual(stamp, key);
  if (source.pullRequest === undefined || !monitorPullRequestStamps(source).some(resumes)) {
    return undefined;
  }
  const resumed = (stamp: MonitorPullRequestStamp) =>
    resumes(stamp) ? { ...stamp, watchStartedAt: startedAt } : stamp;
  return {
    ...message,
    notification: {
      ...notification,
      source: {
        ...source,
        pullRequest: resumed(source.pullRequest),
        ...(source.otherPullRequests && {
          otherPullRequests: source.otherPullRequests.map(resumed),
        }),
      },
    },
  };
}

function queuedRunCancellationEvents(
  projection: Pick<OrchestrationV2ThreadProjection, "nodes" | "attempts">,
  run: OrchestrationV2Run,
  now: DateTime.Utc,
  // A run dropped on an idle thread never ran: given the previous turn's end, that turn stays latest.
  endedAt?: DateTime.Utc | null,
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
      payload: { ...run, status: "cancelled", queuePosition: null, completedAt: endedAt ?? now },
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
    .filter((run) => run.status !== "queued" && !cancelledBeforeStart(run))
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

export const DELEGATED_CHILD_RUN_WINDOW = 20;

type DelegatedChildControls = ProjectionRecords<
  "runs" | "messages" | "subagents" | "providerThreads" | "turnItems"
> & {
  /** Set when `runs` holds only what ran since this run, plus older unfinished and task runs. */
  readonly runsFloor?: OrchestrationV2Run | undefined;
};

/**
 * Callers pass the task's latest work run. A cancel also covers it when the run the cancel stopped
 * can never be a result: it ended before starting, or it completed as a monitor acknowledgement.
 */
function cancelCoversRun(
  controls: Pick<DelegatedChildControls, "runs" | "messages">,
  cancelledRunId: RunId | undefined,
  run: OrchestrationV2Run,
): boolean {
  if (cancelledRunId === run.id) return true;
  if (cancelledRunId === undefined) return false;
  const cancelled = controls.runs.find((candidate) => candidate.id === cancelledRunId);
  if (cancelled === undefined || cancelled.completedAt === null) return false;
  const neverResult =
    cancelled.startedAt === null ||
    (cancelled.status === "completed" &&
      monitorUpdateRunIds(controls.messages, [cancelled]).has(cancelled.id));
  return neverResult && runRanAfter(cancelled, run);
}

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
  const monitorRuns = monitorUpdateRunIds(controls.messages, controls.runs);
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

function providerTurnForRun(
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

function shouldPrepareLegacyImportHandoff(input: {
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

/** The private session of a fresh-session schedule run, which never saw the thread's conversation. */
function startedByScheduledFreshRun(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "turnItems">,
  providerThread: OrchestrationV2ProviderThread,
): boolean {
  const { runs, turnItems } = projection;
  return runs.some(
    (run) =>
      run.ordinal === providerThread.firstRunOrdinal &&
      (isScheduledFreshRun(run, turnItems) ||
        // A fresh-session schedule that launched the thread sent its first run without freshContext;
        // once another run continued that session, it is the thread's conversation.
        (run.ordinal === 1 &&
          providerThread.lastRunOrdinal === run.ordinal &&
          runs.some(
            (other) =>
              other.status !== "queued" &&
              !cancelledBeforeStart(other) &&
              isScheduledFreshRun(other, turnItems) &&
              scheduledRunTaskId(other, turnItems) === scheduledRunTaskId(run, turnItems),
          ))),
  );
}

/** The provider thread a message continues: the active one, unless a fresh-session schedule run started it or it predates the latest fresh start. */
function conversationProviderThread(
  projection: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "providerThreads" | "runs" | "turnItems"
  >,
): OrchestrationV2ProviderThread | undefined {
  const active = projection.providerThreads.find(
    (candidate) => candidate.id === projection.thread.activeProviderThreadId,
  );
  if (active === undefined) return active;
  const boundary = contextBoundaryOrdinal(projection);
  // A pre-clear session that is still alive (background work) can become active again on its updates.
  if (
    !startedByScheduledFreshRun(projection, active) &&
    !providerThreadPredatesBoundary(active, boundary)
  ) {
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
          !startedByScheduledFreshRun(projection, candidate),
      )
      .toSorted((left, right) => (right.lastRunOrdinal ?? 0) - (left.lastRunOrdinal ?? 0))[0] ??
    active
  );
}

/** The session that asked a question, when a fresh scheduled run started it: only it knows what the answer is about. */
function askingScheduledSession(
  projection: Pick<OrchestrationV2ThreadProjection, "providerThreads" | "runs" | "turnItems">,
  askingProviderThreadId: ProviderThreadId | undefined,
): OrchestrationV2ProviderThread | undefined {
  if (askingProviderThreadId === undefined) return undefined;
  const asking = projection.providerThreads.find(
    (candidate) => candidate.id === askingProviderThreadId,
  );
  return asking !== undefined &&
    startedByScheduledFreshRun(projection, asking) &&
    !providerThreadPredatesBoundary(asking, contextBoundaryOrdinal(projection))
    ? asking
    : undefined;
}

/**
 * Wakes and fresh starts act on the active session; a message continues the conversation. A
 * delegated task's completion goes back to the session its dispatching run ran on, and a resumed
 * run stays on its own.
 */
function dispatchProviderThread(
  projection: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "providerThreads" | "runs" | "turnItems"
  >,
  message: Pick<
    OrchestrationV2ConversationMessage,
    "notification" | "delegatedCompletion" | "askingProviderThreadId"
  > &
    Pick<OrchestrationV2Run, "manualContinuationOfRunId" | "usageLimitContinuationOfRunId">,
  freshContext: boolean,
): OrchestrationV2ProviderThread | undefined {
  if (freshContext || message.notification !== undefined) {
    return projection.providerThreads.find(
      (candidate) => candidate.id === projection.thread.activeProviderThreadId,
    );
  }
  const asking = askingScheduledSession(projection, message.askingProviderThreadId);
  if (asking !== undefined) return asking;
  const parentRunId =
    message.delegatedCompletion?.parentRunId ??
    message.manualContinuationOfRunId ??
    message.usageLimitContinuationOfRunId;
  const parentProviderThreadId =
    parentRunId === undefined
      ? undefined
      : projection.runs.find((run) => run.id === parentRunId)?.providerThreadId;
  const parentProviderThread = projection.providerThreads.find(
    (candidate) => candidate.id === parentProviderThreadId,
  );
  return parentProviderThread !== undefined &&
    !providerThreadPredatesBoundary(parentProviderThread, contextBoundaryOrdinal(projection))
    ? parentProviderThread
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
  retiredByCompaction: ReadonlySet<ProviderThreadId>,
): ReadonlyArray<OrchestrationV2ProviderThread> {
  const boundary = contextBoundaryOrdinal(projection);
  return projection.providerThreads
    .filter(
      (providerThread) =>
        providerThread.providerInstanceId === providerInstanceId &&
        providerThread.appThreadId === projection.thread.id &&
        providerThread.ownerNodeId === null &&
        !providerThreadPredatesBoundary(providerThread, boundary) &&
        !retiredByCompaction.has(providerThread.id) &&
        !startedByScheduledFreshRun(projection, providerThread),
    )
    .toSorted(
      (left, right) =>
        (right.lastRunOrdinal ?? 0) - (left.lastRunOrdinal ?? 0) ||
        DateTime.toEpochMillis(right.updatedAt) - DateTime.toEpochMillis(left.updatedAt),
    );
}

/** Each source model once, ordered by last use, so the model that ran last sits next to the target. */
function handoffSourceModelSelections(
  runs: ReadonlyArray<OrchestrationV2Run>,
): ReadonlyArray<ModelSelection> {
  const selections = new Map<string, ModelSelection>();
  for (const { modelSelection } of runs) {
    const key = `${modelSelection.instanceId}\0${modelSelection.model}`;
    // Setting an existing key would keep its first position.
    selections.delete(key);
    selections.set(key, modelSelection);
  }
  return Array.from(selections.values());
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
    "subagentId" | "origin" | "childThreadId" | "providerInstanceId" | "nativeItemRef"
  >;
};

const nativeSubagentRef = (subagent: OrchestrationV2Subagent): DyingNativeSubagent["subagent"] => ({
  subagentId: subagent.id,
  origin: subagent.origin,
  childThreadId: subagent.childThreadId,
  providerInstanceId: subagent.providerInstanceId,
  nativeItemRef: subagent.nativeTaskRef,
});

const hasRunningDelegatedTasks = (subagents: ReadonlyArray<OrchestrationV2Subagent>) =>
  subagents.some(
    (task) =>
      task.origin === "app_owned" &&
      task.childThreadId !== null &&
      isOrchestrationV2WorkActive(task.status),
  );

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
  const backgroundCompactions = yield* BackgroundCompactions;
  const providerSwitchService = yield* ProviderSwitchServiceV2;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const runtimePolicy = yield* RuntimePolicyV2;
  // Dispatch records the checkpoint root. ProviderTurnStartService discovers the live folders after commit.
  const resolveCheckpointCwd = (thread: OrchestrationV2AppThread, modelSelection: ModelSelection) =>
    runtimePolicy
      .resolve({ thread, modelSelection, includeWorkspace: false })
      .pipe(Effect.map((policy) => policy.cwd));
  const threadForkService = yield* ThreadForkServiceV2;
  const threadDispatch = yield* ThreadCommandExecutor.ThreadCommandExecutor;
  // Usage snapshots repeat the running turn. Once the queue is empty, only parking
  // another steer under the thread lock can give this attempt something to deliver.
  const checkedSteers = new Map<
    ThreadId,
    NonNullable<OrchestrationV2ProviderTurn["runAttemptId"]>
  >();
  const messageIntake = yield* KeyedLock.make<ThreadId>();
  const nativeImportLocks = yield* KeyedLock.make<ProviderThreadId>();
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
    return driver === "codex" || driver === "claudeAgent" || driver === "cursor"
      ? driver
      : undefined;
  });

  /** The goal command `message` is for this provider, or null when it is an ordinary prompt. */
  const goalCommandFor = (
    command: Pick<OrchestrationV2ServerCommand, "commandId" | "type">,
    message: Parameters<typeof parseGoalCommand>[0],
    providerInstanceId: ProviderInstanceId,
  ) =>
    parseGoalCommand(message) === null
      ? Effect.succeed(null)
      : goalDriverFor(command, providerInstanceId).pipe(
          Effect.map((driver) => (driver === undefined ? null : parseGoalCommand(message, driver))),
        );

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

  // A goal starts turn after turn, while a captain ends its turn and waits for its threads.
  const refuseCaptainGoal = (
    command: Pick<OrchestrationV2ServerCommand, "commandId" | "type">,
    thread: Pick<OrchestrationV2AppThread, "captain">,
    goal: NonNullable<ReturnType<typeof parseGoalCommand>>,
  ) =>
    thread.captain != null && (goal.type === "set" || goal.type === "resume")
      ? Effect.fail(
          new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause:
              "A captain does not run goals. Tell it what you want in a normal message instead.",
          }),
        )
      : Effect.void;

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
    readonly adapter: ProviderAdapter.ProviderAdapter["Service"];
    readonly providerInstanceId: ProviderInstanceId;
    readonly threadId: ThreadId;
  }) =>
    input.adapter.getCapabilities().pipe(
      Effect.flatMap((capabilities) =>
        capabilities.sessions.supportsMultipleProviderThreadsPerSession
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
      const eventId = yield* mapDispatchError(command)(
        idAllocator.allocate.event({
          threadId: event.threadId,
          commandId: command.commandId,
        }),
      );
      return {
        ...event,
        id: eventId,
      } as Event;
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
    options?: { readonly includeDetachedCommands?: boolean },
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
    if (options?.includeDetachedCommands && runtime.hasRunningDetachedCommand !== undefined) {
      probes.push(runtime.hasRunningDetachedCommand);
    }
    for (const probe of probes) {
      // A failed probe cannot confirm that the work ended.
      if (yield* probe.pipe(Effect.catchCause(() => Effect.succeed(true)))) return true;
    }
    return false;
  });

  // A delegate can deliver its result while a silent command still runs in the provider.
  // Allow one idle interval after the provider drops the wait. A command blocked on
  // stdin may never exit, so settlement sweeps must not renew the deadline.
  const delegateCommandHoldsSettlement = Effect.fnUntraced(function* (
    thread: OrchestrationV2AppThread,
    projection: Pick<OrchestrationV2ThreadProjection, "providerThreads" | "turnItems">,
  ) {
    if (!isDelegatedAppThread(thread) || isProviderNativeSubagentThread(thread)) return false;
    const owner = projection.providerThreads.find((t) => t.id === thread.activeProviderThreadId);
    if (owner?.providerSessionId == null) return false;
    const running = projection.turnItems.some(
      (item) =>
        item.type === "command_execution" &&
        item.status === "running" &&
        item.providerThreadId === owner.id,
    );
    if (!running) return false;
    const runtime = Option.getOrUndefined(
      yield* providerSessions.get(owner.providerSessionId, { touchActivity: false }),
    );
    if (
      runtime?.backgroundTasksEndWithProcess !== true ||
      runtime.providerSession.capabilities.sessions.supportsMultipleProviderThreadsPerSession ||
      runtime.idleTimeoutMs === undefined ||
      runtime.hasRunningDetachedCommand === undefined
    )
      return false;
    const deadline = DateTime.toEpochMillis(owner.updatedAt) + runtime.idleTimeoutMs;
    if (DateTime.toEpochMillis(yield* DateTime.now) >= deadline) return false;
    return yield* runtime.hasRunningDetachedCommand.pipe(
      Effect.catchCause(() => Effect.succeed(true)),
    );
  });

  // Runs in every command transaction, so it leaves out execution nodes; see readRootNode.
  const readCommandProjection = (
    threadId: ThreadId,
    recent?: ProjectionRecordFilter["recentCommandRuns"],
  ) =>
    projectionStore
      .getThreadRecords(
        threadId,
        [
          "runs",
          "attempts",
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
          // Commands here read only undelivered or active tasks; a dispatcher thread keeps
          // thousands of delivered ones, each carrying its full prompt.
          omitSettledSubagents: true,
          // No command reads the provider thread of a settled task's child.
          omitSettledSubagentRecords: true,
          // Commands act on pending forks and merge-backs only; consumed ones stay unread.
          contextTransferStatuses: ["pending"],
          ...(recent === undefined ? {} : { recentCommandRuns: recent }),
        },
      )
      .pipe(
        Effect.flatMap((records) =>
          Effect.map(
            holdRunAwaitingCapture(records.runs),
            (runs): Omit<OrchestrationV2ThreadProjection, "nodes"> => ({
              ...records,
              runs,
              checkpoints: [],
              plans: [],
              contextHandoffs: [],
              visibleTurnItems: [],
              updatedAt: records.thread.updatedAt,
            }),
          ),
        ),
        Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })),
      );

  const readRootNode = Effect.fn("Orchestrator.readRootNode")(function* (
    threadId: ThreadId,
    rootNodeId: NodeId | null,
    loaded: ReadonlyArray<OrchestrationV2ExecutionNode> = [],
  ) {
    if (rootNodeId === null) return undefined;
    const node = loaded.find((candidate) => candidate.id === rootNodeId);
    if (node !== undefined) return node;
    const { nodes } = yield* projectionStore
      .getThreadRecords(threadId, ["nodes"], { nodeIds: [rootNodeId] })
      .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
    return nodes[0];
  });

  // Commands decide as if the latest run were still `waiting` until its turn-end capture commits:
  // the capture keeps the thread's effect lane, and steers and queued turns must line up behind it.
  const holdRunAwaitingCapture = Effect.fn("Orchestrator.holdRunAwaitingCapture")(function* (
    runs: ReadonlyArray<OrchestrationV2Run>,
  ) {
    const latest = latestStartedRun(runs);
    if (latest === undefined || !(yield* awaitsCheckpointCapture(latest))) return runs;
    return runs.map((run) =>
      run.id === latest.id ? { ...run, status: "waiting" as const, completedAt: null } : run,
    );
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

  const readProviderSwitchItems = (threadId: ThreadId, runIds: ReadonlyArray<RunId>) =>
    projectionStore
      .getProviderSwitchHistory(threadId, runIds)
      .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));

  const readHandoffItems = (threadId: ThreadId, runIds?: ReadonlyArray<RunId | null>) =>
    projectionStore
      .getHandoffItems(threadId, runIds)
      .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));

  const readBoundedHandoffItems = (threadId: ThreadId, runIds?: ReadonlyArray<RunId>) =>
    projectionStore
      .getBoundedHandoffItems(threadId, runIds)
      .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));

  // Only a thread that ran on several instances can hold a session another one compacted past;
  // provider-switching dispatches reload full history before reading it.
  const readProviderThreadsRetiredByCompaction = (
    projection: Pick<
      OrchestrationV2ThreadProjection,
      "thread" | "providerThreads" | "runs" | "turnItems"
    >,
  ): Effect.Effect<ReadonlySet<ProviderThreadId>, OrchestratorProjectionError> =>
    new Set(
      projection.providerThreads.flatMap((providerThread) =>
        providerThread.appThreadId === projection.thread.id && providerThread.ownerNodeId === null
          ? [providerThread.providerInstanceId]
          : [],
      ),
    ).size < 2
      ? Effect.succeed(new Set())
      : projectionStore
          .getThreadRecords(projection.thread.id, ["turnItems"], {
            turnItemTypes: ["compaction"],
            turnItemStatuses: ["completed"],
          })
          .pipe(
            Effect.map((records) =>
              providerThreadsRetiredByCompaction(projection, records.turnItems),
            ),
            Effect.mapError(
              (cause) => new OrchestratorProjectionError({ threadId: projection.thread.id, cause }),
            ),
          );

  const readInheritedItems = (thread: OrchestrationV2AppThread) =>
    readInheritedHandoffItems(projectionStore, thread).pipe(
      Effect.mapError((cause) => new OrchestratorProjectionError({ threadId: thread.id, cause })),
    );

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

  /**
   * What goes with a thread: its side chats and the subagents working for it, nested ones too.
   * Found by lineage, not the parent's subagent records, which a provider can report after the
   * child. Parents come before their children.
   */
  const liveFamilyIds = Effect.fn("Orchestrator.liveFamilyIds")(function* (threadId: ThreadId) {
    const sideChatIds = yield* liveSideChatIds(threadId);
    const nested = yield* projectionStore
      .listLiveNestedThreads(threadId)
      .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
    const visited = new Set([threadId, ...sideChatIds]);
    const queue = [threadId, ...sideChatIds];
    for (let index = 0; index < queue.length; index += 1) {
      for (const child of nested) {
        if (child.parentThreadId !== queue[index] || visited.has(child.threadId)) continue;
        visited.add(child.threadId);
        queue.push(child.threadId);
      }
    }
    return queue.slice(1);
  });

  /** What a move to another project cascades to. The threads a captain runs are on their own. */
  const threadIdsMovingWith = Effect.fn("Orchestrator.threadIdsMovingWith")(
    function* (threadId: ThreadId) {
      const { captain } = yield* projectionStore.getThread(threadId);
      return yield* captain == null ? liveFamilyIds(threadId) : liveSideChatIds(threadId);
    },
    (effect, threadId) =>
      effect.pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause }))),
  );

  const getProjectionWithPendingEvents =
    /* This helper runs for individual orchestration events; the enclosing operation owns the span. */
    Effect.fnUntraced(function* (
      threadId: ThreadId,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
      recent?: ProjectionRecordFilter["recentCommandRuns"],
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
        // Only pending node events reach `nodes`; stored nodes are not loaded. Do not read `nodes` or
        // threadShellFromProjection's activityRunStatus from this; use readRootNode.
        projection = { ...(yield* readCommandProjection(threadId, recent)), nodes: [] };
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

  const makeSystemEvent =
    /* This helper runs for individual orchestration events; the enclosing operation owns the span. */
    Effect.fnUntraced(function* <Event extends OrchestrationV2DomainEvent>(
      event: Omit<Event, "id">,
    ) {
      const eventId = yield* idAllocator.allocate.event({
        threadId: event.threadId,
      });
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
      options: { readonly updateDelegatedCompletionOnly?: boolean } = {},
    ) {
      const withIds = yield* Effect.forEach(events, (event) => makeSystemEvent(event));
      yield* eventSink.writeWithEffects({ events: withIds, effects, ...options });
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

  /** Parent run and wake message events that commit a planDelegatedCompletionDelivery result. */
  const delegatedCompletionPlanEvents = (
    threadId: ThreadId,
    plan: {
      readonly parentRun: OrchestrationV2Run | undefined;
      readonly message: OrchestrationV2ThreadProjection["messages"][number] | undefined;
    },
    threadProviderInstanceId: ProviderInstanceId,
    occurredAt: DateTime.Utc,
  ): ReadonlyArray<Omit<OrchestrationV2DomainEvent, "id">> => [
    ...(plan.parentRun === undefined
      ? []
      : [
          {
            type: "run.updated" as const,
            threadId,
            runId: plan.parentRun.id,
            ...(plan.parentRun.rootNodeId === null ? {} : { nodeId: plan.parentRun.rootNodeId }),
            providerInstanceId: plan.parentRun.providerInstanceId,
            occurredAt,
            payload: plan.parentRun,
          },
        ]),
    ...(plan.message === undefined
      ? []
      : [
          {
            type: "message.updated" as const,
            threadId,
            ...(plan.message.runId === null ? {} : { runId: plan.message.runId }),
            ...(plan.message.nodeId === null ? {} : { nodeId: plan.message.nodeId }),
            providerInstanceId: plan.parentRun?.providerInstanceId ?? threadProviderInstanceId,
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
      // Before dispatch the reservation only needs task IDs. Dispatch reads the results
      // when it builds the wake message.
      if (deliveryRunId == null) return { thread, parentRun, runs: [], messages, subagents: [] };
      const { runs, subagents } = yield* projectionStore.getThreadRecords(
        parentThreadId,
        ["runs", "subagents"],
        {
          runIds: [deliveryRunId],
          subagentIds: [...delivery.taskIds, task.id],
        },
      );
      return { thread, parentRun, runs, messages, subagents };
    });

  // Per thread and parent run: tasks out of retries because the provider would not cancel its
  // background work, and whether that work was seen running. Not stored: startup recovery offers
  // reserved wakes again.
  const heldDelegatedWakes = new Map<
    ThreadId,
    ReadonlyMap<
      RunId,
      { readonly taskIds: ReadonlySet<OrchestrationV2Subagent["id"]>; readonly workSeen: boolean }
    >
  >();

  const offerDelegatedCompletionDelivery =
    /* This helper runs for individual orchestration events; the enclosing operation owns the span. */
    Effect.fnUntraced(function* (threadId: ThreadId, parentRunId: RunId, delayMs?: number) {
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
      // Only a repeat waits: a result that joined since is tried now and carries the held ones.
      const held = heldDelegatedWakes.get(threadId)?.get(parentRunId);
      if (held !== undefined && delivery.taskIds.every((id) => held.taskIds.has(id))) return;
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
      yield* continuationRequests.offer({
        threadId,
        providerThreadId: providerThread.id,
        driver: providerThread.driver,
        detail: null,
        delivery: "message_text",
        ...(delayMs === undefined ? {} : { delayMs }),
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
      const projection = yield* projectionStore.getThreadRecords(threadId, ["runs"], {
        delegatedDeliveriesOnly: true,
      });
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
                ordinal: cohort.nextGeneration,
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
    yield* emitEvent({
      type: "run.updated",
      threadId,
      runId: parentRun.id,
      providerInstanceId: parentRun.providerInstanceId,
      occurredAt: now,
      payload: {
        ...parentRun,
        delegatedCompletion: {
          ...cohort,
          nextGeneration: cohort.nextGeneration + (nextDelivery === null ? 0 : 1),
          delivery: nextDelivery,
        },
      },
    });
    return parentRun.id;
  });

  const emitQueuedRunCancellation = Effect.fn("Orchestrator.emitQueuedRunCancellation")(
    function* (input: {
      readonly command: OrchestrationV2ServerCommand;
      readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
      readonly projection: Pick<OrchestrationV2ThreadProjection, "nodes" | "attempts">;
      readonly run: OrchestrationV2Run;
      readonly now: DateTime.Utc;
      readonly endedAt?: DateTime.Utc | null | undefined;
    }) {
      const emitEvent = emit(input.events, input.command);
      for (const event of queuedRunCancellationEvents(
        input.projection,
        input.run,
        input.now,
        input.endedAt,
      )) {
        yield* emitEvent(event);
      }
    },
  );

  const holdQueuedRuns = Effect.fn("Orchestrator.holdQueuedRuns")(function* (
    threadId: ThreadId,
    runs: ReadonlyArray<OrchestrationV2Run>,
  ) {
    const now = yield* DateTime.now;
    yield* writeSystemEvents(
      runs.map((run) => ({
        type: "run.updated" as const,
        threadId,
        runId: run.id,
        providerInstanceId: run.providerInstanceId,
        occurredAt: now,
        payload: { ...run, queueHeld: true },
      })),
    );
  });

  const failQueuedRunStart = Effect.fn("Orchestrator.failQueuedRunStart")(function* (
    threadId: ThreadId,
    cause: unknown,
    queuedRunId?: RunId,
  ) {
    const projection = yield* projectionStore.getThreadRecords(
      threadId,
      ["runs", "nodes", "attempts", "providerThreads", "turnItems", "messages"],
      { turnItemTypes: ["user_message"], messageRoles: ["user"] },
    );
    const queuedRun =
      queuedRunId === undefined
        ? nextQueuedRun(projection)
        : projection.runs.find((run) => run.id === queuedRunId && run.status === "queued");
    if (queuedRun === undefined) return;
    // Failing this run would make it the latest one and hide the unresolved setup from later messages.
    if (worktreeSetupBlocksQueue(projection)) {
      yield* holdQueuedRuns(
        threadId,
        projection.runs.filter((run) => run.status === "queued"),
      );
      return;
    }
    // A steer that fell back to the queue keeps its user item, hidden while the
    // run is queued. Republish it before the failure so clients whose bounded
    // snapshot omitted it can show the prompt beside the error.
    const retainedUserItems = projection.turnItems.flatMap((item) =>
      item.type === "user_message" && item.runId === queuedRun.id ? [item] : [],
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
      ...retainedUserItems.map((item) => {
        const failedItem = {
          ...item,
          status: "failed" as const,
          completedAt: now,
          updatedAt: now,
        };
        const retainedMessage = projection.messages.find(
          (candidate) => candidate.id === item.messageId,
        );
        return {
          type: "turn-item.updated" as const,
          threadId,
          runId: queuedRun.id,
          ...(rootNode === undefined ? {} : { nodeId: rootNode.id }),
          providerInstanceId: queuedRun.providerInstanceId,
          occurredAt: now,
          payload:
            retainedMessage?.notification !== undefined
              ? notificationTurnItem(failedItem, retainedMessage, [])
              : failedItem,
        };
      }),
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
        payload: { ...queuedRun, status: "failed", queuePosition: null, completedAt: now },
      },
    ]);
  });

  const isStaleQuestionWake = Effect.fn("Orchestrator.isStaleQuestionWake")(function* (
    projection: Pick<OrchestrationV2ThreadProjection, "thread" | "subagents">,
    messageId: MessageId,
    notification: OrchestrationV2ThreadProjection["messages"][number]["notification"],
  ) {
    // Another message told the captain of its moved threads already, or the moves were undone.
    if (messageId.startsWith("message:captain-moved:")) {
      const threadId = projection.thread.id;
      const untold = yield* readUntoldMoves(projectionStore, threadId).pipe(
        Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })),
      );
      return untold.every(({ captainThread }) => captainThread.said !== undefined);
    }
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
    if (["completed", "failed", "cancelled", "interrupted"].includes(task.status)) return true;
    // The linked task's follower withdraws its wake when the request closes there.
    if (childThreadId === null) return task.remoteChild === undefined;
    const child = yield* projectionStore
      .getThreadRecords(childThreadId, ["runtimeRequests"], { runtimeRequestStatuses: ["pending"] })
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

  // The shell hides idle compactions, so a notice that ends with one would outlast the turn shown.
  const withdrawnNoticeEnd = Effect.fn("Orchestrator.withdrawnNoticeEnd")(function* (
    threadId: ThreadId,
  ) {
    return yield* readLastRunEnd(projectionStore, threadId).pipe(
      Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })),
    );
  });

  const cancelStaleQuestionWakes = Effect.fn("Orchestrator.cancelStaleQuestionWakes")(function* (
    projection: Omit<OrchestrationV2ThreadProjection, "nodes">,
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
      const rootNode = yield* readRootNode(projection.thread.id, run.rootNodeId);
      yield* emitQueuedRunCancellation({
        command: {
          type: "queued-run.cancel",
          commandId: CommandId.make(`command:system:stale-question:${run.id}`),
          threadId: projection.thread.id,
          runId: run.id,
        },
        events,
        projection: { ...projection, nodes: rootNode === undefined ? [] : [rootNode] },
        run,
        now: yield* DateTime.now,
        endedAt: yield* withdrawnNoticeEnd(projection.thread.id),
      });
    }
    const cancellations = yield* Ref.get(events);
    if (cancellations.length === 0) return false;
    yield* writeSystemEvents(cancellations);
    return true;
  });

  const changesProviderThread = (
    thread: OrchestrationV2AppThread,
    next: OrchestrationV2ProviderThread,
  ) =>
    next.id !== thread.activeProviderThreadId ||
    next.providerInstanceId !== thread.modelSelection.instanceId;

  // The request id survives completion. Check the effect under the command lock, including retries.
  const pendingRollback = Effect.fn("Orchestrator.pendingRollback")(function* (
    thread: OrchestrationV2AppThread,
  ) {
    if (thread.rollbackRequestId === undefined) return;
    const effects = yield* effectOutbox.listByCommandId(thread.rollbackRequestId);
    return effects.find((effect) => effect.status === "pending" || effect.status === "running");
  });

  // Queue positions only order messages within their lane. Keep Send now ahead of older
  // notifications until the rewind waiter has reacquired the thread lock.
  const rewindStarts = new Map<ThreadId, { runId: RunId; selected: boolean }>();

  /**
   * Only the newest completed or failed run is checked, so every run that can end with nothing to
   * show (a scheduled run, an idle compaction or a captain's) notes the last result as it starts. Behind an
   * active run the queued start notes it instead, once that run has ended.
   */
  const threadWithLastResult = Effect.fn("Orchestrator.threadWithLastResult")(function* (
    {
      thread,
      runs,
      messages,
    }: Pick<OrchestrationV2ThreadProjection, "thread" | "runs" | "messages">,
    message: Pick<OrchestrationV2ConversationMessage, "scheduledTaskId" | "idleCompaction">,
  ) {
    const previous = runs.findLast((run) => run.status === "completed" || run.status === "failed");
    if (
      (thread.captain == null &&
        message.scheduledTaskId === undefined &&
        message.idleCompaction === undefined) ||
      previous === undefined ||
      previous.completedAt === null ||
      runs.some(isActiveRun)
    ) {
      return thread;
    }
    // Settling put earlier results away, and the first message after it reopens the thread. One
    // reopened by hand ("active") shows its latest result as Done again, so a check keeps that one.
    const putAway =
      thread.settledOverride === "settled" ||
      (thread.settledOverride === null &&
        thread.unsettledAt != null &&
        DateTime.isLessThanOrEqualTo(previous.completedAt, thread.unsettledAt));
    if (putAway) return thread;
    // Outside a captain only a check or an idle compaction can end quiet, so other runs need no read.
    const prompt = messages.find((candidate) => candidate.id === previous.userMessageId);
    if (
      thread.captain == null &&
      prompt !== undefined &&
      prompt.scheduledTaskId === undefined &&
      idleCompactionOf(prompt) === undefined
    ) {
      return { ...thread, lastResultAt: previous.completedAt };
    }
    const records = yield* projectionStore
      .getThreadRecords(thread.id, ["messages", "turnItems"], {
        messageRunIds: [previous.id],
        turnItemRunIds: [previous.id],
        turnItemTypes: ["dynamic_tool", "compaction"],
        turnItemStatuses: ["completed", "failed"],
      })
      .pipe(
        Effect.mapError((cause) => new OrchestratorProjectionError({ threadId: thread.id, cause })),
      );
    return isSilentRunForShell(previous, records) || isQuietRunForShell(previous, records)
      ? thread
      : { ...thread, lastResultAt: previous.completedAt };
  });

  const startNextQueuedRunOnce = Effect.fn("Orchestrator.startNextQueuedRun")(
    function* (
      threadId: ThreadId,
      options?: {
        readonly failedRunId?: RunId;
        readonly endedRunId?: RunId;
        readonly queuedRunId?: RunId;
        /** Treat the latest executed run as the one that just ended, as its run-end handler would. */
        readonly latestRunEnded?: boolean;
        readonly userStarted?: boolean;
      },
    ) {
      if (!(yield* projectionStore.canStartQueuedRun(threadId))) return;
      const recentRuns: ProjectionRecordFilter["recentCommandRuns"] = {
        omitOlderCompletedRuns: true,
        keepRunIds: [options?.failedRunId, options?.endedRunId, options?.queuedRunId].flatMap(
          (runId) => (runId === undefined ? [] : [runId]),
        ),
      };
      let projection = yield* readCommandProjection(threadId, recentRuns);
      if (
        projection.thread.archivedAt !== null ||
        projection.thread.deletedAt !== null ||
        // A thread waiting to move, moving or moved starts nothing more here.
        (projection.thread.handoff !== undefined && projection.thread.handoff.state !== "failed") ||
        projection.runs.some(isActiveRun)
      ) {
        return;
      }

      if (yield* cancelStaleQuestionWakes(projection)) {
        projection = yield* readCommandProjection(threadId, recentRuns);
      }
      const deferred = rewindStarts.get(threadId);
      if (
        deferred?.selected &&
        options?.queuedRunId === undefined &&
        projection.runs.some((run) => run.id === deferred.runId && run.status === "queued")
      ) {
        return;
      }
      let storedQueuedRun =
        options?.queuedRunId === undefined
          ? nextQueuedRun(projection)
          : projection.runs.find(
              (run) => run.id === options.queuedRunId && run.status === "queued",
            );
      while (
        storedQueuedRun !== undefined &&
        isStalePullRequestWatchWake(projection, storedQueuedRun)
      ) {
        const wakeNode = yield* readRootNode(threadId, storedQueuedRun.rootNodeId);
        yield* writeSystemEvents(
          queuedRunCancellationEvents(
            { ...projection, nodes: wakeNode === undefined ? [] : [wakeNode] },
            storedQueuedRun,
            yield* DateTime.now,
            yield* withdrawnNoticeEnd(threadId),
          ),
        );
        projection = yield* readCommandProjection(threadId, recentRuns);
        storedQueuedRun = nextQueuedRun(projection);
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
            ...(storedQueuedRun.rootNodeId === null ? {} : { nodeId: storedQueuedRun.rootNodeId }),
            providerInstanceId: storedQueuedRun.providerInstanceId,
            occurredAt: now,
            payload: { ...currentWake, updatedAt: now },
          },
        ]);
        const runId = storedQueuedRun.id;
        projection = yield* readCommandProjection(threadId, recentRuns);
        storedQueuedRun = projection.runs.find((run) => run.id === runId);
      }
      if (storedQueuedRun === undefined) {
        return;
      }
      const queuedMessage = projection.messages.find(
        (candidate) => candidate.id === storedQueuedRun.userMessageId,
      );
      const modelSelection = queuedRunModelSelection(projection, storedQueuedRun);
      const queuedRun = {
        ...storedQueuedRun,
        modelSelection,
        providerInstanceId: modelSelection.instanceId,
      };
      // A limited provider would fail and consume every waiting message.
      if (
        usageLimitHoldsQueue(
          projection,
          queuedRun.providerInstanceId,
          options?.userStarted === true ? undefined : yield* DateTime.now,
        )
      ) {
        return;
      }
      // Waits without a hold: lowering the thread's mode starts the queue again.
      if (isRuntimeModeAbove(projection.thread.runtimeMode, runtimeModeCeiling?.maxRuntimeMode)) {
        return;
      }
      // Failed worktree creation would run queued work in the project checkout; wait for the user.
      const failedRun = latestExecutedRun(projection.runs);
      const endedRunId = options?.latestRunEnded === true ? failedRun?.id : options?.endedRunId;
      const failedRunId =
        options?.latestRunEnded === true && failedRun?.status === "failed"
          ? failedRun.id
          : options?.failedRunId;
      const failureClass =
        failedRun && failedRunId !== undefined && failedRun.id === failedRunId
          ? latestRootProviderFailure(failedRun, projection.turnItems)?.class
          : undefined;
      // The run that just ended may be a removed waiting message, not the failed setup.
      const worktreeMissing = worktreeSetupBlocksQueue(projection);
      const settings = yield* serverSettings.getSettings.pipe(Effect.orDie);
      const instanceDisabled = instanceDisabledForProject(
        settings,
        projection.thread.projectId,
        queuedRun.providerInstanceId,
      );
      const providerFailed =
        failureClass !== undefined &&
        failureClass !== "validation_error" &&
        failedRun?.providerInstanceId === queuedRun.providerInstanceId;
      if (worktreeMissing || instanceDisabled || providerFailed) {
        // Holding the next fresh occurrence blocks every later tick of the same task.
        const failedTaskId =
          failedRun !== null &&
          (failureClass === "provider_error" || failureClass === "transport_error")
            ? scheduledRunTaskId(failedRun, projection.turnItems)
            : undefined;
        const unheld =
          worktreeMissing || instanceDisabled
            ? []
            : queuedRunsInDeliveryOrder(projection).filter((run) => {
                const message = projection.messages.find(
                  (candidate) => candidate.id === run.userMessageId,
                );
                return (
                  run.queueHeld !== true &&
                  message !== undefined &&
                  (isBufferedProviderNotification(message) ||
                    (run.freshContext === true &&
                      failedTaskId !== undefined &&
                      message.scheduledTaskId === failedTaskId))
                );
              });
        yield* holdQueuedRuns(
          threadId,
          projection.runs.filter((run) => run.status === "queued" && !unheld.includes(run)),
        );
        return unheld.length > 0;
      }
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

      const rootNode = yield* readRootNode(threadId, rootNodeId);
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
        {
          ...queuedMessage,
          manualContinuationOfRunId: queuedRun.manualContinuationOfRunId,
          usageLimitContinuationOfRunId: queuedRun.usageLimitContinuationOfRunId,
        },
        freshContext,
      );
      const contextBoundary = freshContext ? ordinal : contextBoundaryOrdinal(projection);
      // Read at delivery: another instance may have compacted since this run reserved its session.
      const retiredByCompaction = yield* readProviderThreadsRetiredByCompaction(projection);
      // A run queued before a fresh run started is bound to the conversation that run left behind.
      const followsLatestContext =
        !freshContext &&
        (followsCurrent ||
          storedProviderThread.providerInstanceId !== queuedRun.providerInstanceId ||
          providerThreadPredatesBoundary(storedProviderThread, contextBoundary) ||
          retiredByCompaction.has(storedProviderThread.id) ||
          // A scheduled run took the row this message was bound to, and the conversation is elsewhere.
          (queuedMessage.notification === undefined &&
            activeProviderThread !== undefined &&
            activeProviderThread.id !== storedProviderThread.id &&
            startedByScheduledFreshRun(projection, storedProviderThread) &&
            !startedByScheduledFreshRun(projection, activeProviderThread)));
      const targetProviderThread = followsLatestContext
        ? activeProviderThread?.providerInstanceId === queuedRun.providerInstanceId &&
          !providerThreadPredatesBoundary(activeProviderThread, contextBoundary)
          ? activeProviderThread
          : rootProviderThreadsForProvider(
              projection,
              queuedRun.providerInstanceId,
              retiredByCompaction,
            )[0]
        : freshContext &&
            // The reserved row belongs to the instance the run queued on, which may have changed.
            (storedProviderThread.providerInstanceId !== queuedRun.providerInstanceId ||
              storedProviderThread.firstRunOrdinal !== null ||
              storedProviderThread.nativeThreadRef !== null)
          ? undefined
          : storedProviderThread;
      const queuedProviderThread: OrchestrationV2ProviderThread = targetProviderThread ?? {
        id: idAllocator.derive.providerThread({
          driver: targetAdapter.driver,
          // The queue reserved `pending:<run>` for this run; another run may have taken it. An edit
          // that moved the run to another instance of the same driver must not replace that row.
          nativeThreadId: freshContext
            ? `pending:${queuedRun.id}:fresh`
            : storedProviderThread.providerInstanceId === queuedRun.providerInstanceId
              ? `pending:${queuedRun.id}`
              : `pending:${queuedRun.id}:${queuedRun.providerInstanceId}`,
        }),
        driver: targetAdapter.driver,
        providerInstanceId: queuedRun.providerInstanceId,
        providerSessionId: null,
        appThreadId: threadId,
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
      };
      const rollback = changesProviderThread(projection.thread, queuedProviderThread)
        ? yield* pendingRollback(projection.thread)
        : undefined;
      if (rollback !== undefined) {
        const start = { runId: queuedRun.id, selected: options?.queuedRunId !== undefined };
        // Wait outside the lock the rewind needs. Even if the wait fails, starting rechecks the outbox.
        yield* threadReactions.run(
          threadId,
          quiescence.waiting(effectOutbox.awaitSettled(rollback.id)).pipe(
            Effect.retry({ schedule: Schedule.exponential("100 millis"), times: 3 }),
            Effect.ignore({ log: "Warn" }),
            Effect.andThen((): Effect.Effect<void, unknown> =>
              threadDispatch.withLock(
                threadId,
                Effect.suspend(() => {
                  if (rewindStarts.get(threadId) !== start) return Effect.void;
                  rewindStarts.delete(threadId);
                  return startNextQueuedRun(threadId, options).pipe(Effect.asVoid);
                }),
              ),
            ),
            Effect.catch((cause) =>
              Effect.logWarning("Failed to resume queue after rewind", { threadId, cause }),
            ),
          ),
        );
        rewindStarts.set(threadId, start);
        return;
      }
      const selectionChanged = !modelSelectionsEqual(
        projection.thread.modelSelection,
        queuedRun.modelSelection,
      );
      const activeProviderDiffers =
        activeProviderThread !== undefined &&
        activeProviderThread.providerInstanceId !== queuedRun.providerInstanceId;
      // The picker may already have moved ahead of the native conversation.
      const switchFromActiveProvider = followsCurrent && activeProviderDiffers;
      // Another provider is handed what ran since it last saw the thread, so a provider switch
      // reads the whole history before planning the handoff.
      if (
        activeProviderDiffers ||
        (selectionChanged &&
          projection.thread.modelSelection.instanceId !== queuedRun.providerInstanceId)
      ) {
        projection = yield* readCommandProjection(threadId);
      }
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
      // A busy session left behind by a user's fresh run would wake on its background work and
      // take turns outside the new conversation, so it ends; its release reports that work.
      const endsBusySessions = freshContext && queuedMessage.scheduledTaskId === undefined;
      const busySessionIds = new Set<ProviderSessionId>();
      for (const session of endsBusySessions ? [] : releasableSessions) {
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
              payload: { ...run, queueHeld: true },
            })),
        );
        return;
      }
      const sessionsToDetach = releasableSessions.filter(
        (session) => !busySessionIds.has(session.id),
      );
      const canResumeAcrossInstances =
        !freshContext &&
        switchPlan?.instanceChanged === true &&
        switchPlan.transition.type === "restart_and_resume" &&
        activeProviderThread !== undefined &&
        activeProviderThread.nativeThreadRef !== null;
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
      const latestCompletedRun = projection.runs.findLast((run) => run.status === "completed");
      const latestHandoffRun = projection.runs.findLast(isHandoffSourceRun);
      const targetLastCompletedRun = lastDeliveredRunForProviderThread(
        projection,
        queuedProviderThread.id,
      );
      const coveredRuns =
        freshContext ||
        canResumeAcrossInstances ||
        latestHandoffRun === undefined ||
        // A schedule's private run can be the latest one here while the conversation is elsewhere.
        (!activeProviderDiffers &&
          latestHandoffRun.providerInstanceId === queuedRun.providerInstanceId)
          ? []
          : projection.runs.filter(
              (run) =>
                isHandoffSourceRun(run) &&
                run.ordinal >= contextBoundary &&
                run.ordinal > (targetLastCompletedRun?.ordinal ?? 0) &&
                run.ordinal <= latestHandoffRun.ordinal,
            );
      const needsFullContext = deliveryProviderThread.nativeThreadRef === null;
      const inheritedItems =
        !freshContext &&
        !canResumeAcrossInstances &&
        needsFullContext &&
        contextBoundary === 0 &&
        (coveredRuns.length > 0 ||
          (activeProviderDiffers && pendingForkTransferForThread(projection) === undefined))
          ? yield* readInheritedItems(projection.thread)
          : [];
      const hasHandoffHistory = coveredRuns.length > 0 || inheritedItems.length > 0;
      const fromProviderInstanceId =
        coveredRuns.length > 0
          ? latestHandoffRun?.providerInstanceId
          : activeProviderThread?.providerInstanceId;
      const legacyImportItems =
        projection.thread.historyOrigin === "v1_import" && contextBoundary === 0
          ? yield* readHandoffItems(threadId, [null])
          : [];
      const handoffStrategy = needsFullContext
        ? ("full_thread_summary" as const)
        : ("delta_since_target_last_seen" as const);
      const transferId =
        !hasHandoffHistory || fromProviderInstanceId === undefined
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
      const handoff =
        transferId === null || fromProviderInstanceId === undefined
          ? null
          : yield* contextHandoffService
              .prepareProviderHandoff({
                threadId,
                targetRunId: queuedRun.id,
                transferId,
                fromProviderThreadIds:
                  coveredRuns.length > 0
                    ? Array.from(
                        new Set(
                          coveredRuns.flatMap((run) =>
                            run.providerThreadId === null ? [] : [run.providerThreadId],
                          ),
                        ),
                      )
                    : activeProviderThread === undefined
                      ? []
                      : [activeProviderThread.id],
                toProviderThreadId: queuedProviderThread.id,
                fromProviderInstanceId,
                toProviderInstanceId: queuedRun.providerInstanceId,
                coveredRunOrdinals:
                  coveredRuns.length > 0
                    ? {
                        from: coveredRuns[0]!.ordinal,
                        to: coveredRuns.at(-1)!.ordinal,
                      }
                    : { from: 1, to: 1 },
                runs: projection.runs,
                strategy: handoffStrategy,
                items: [
                  ...inheritedItems,
                  ...(needsFullContext && latestCompletedRun !== undefined
                    ? legacyImportItems
                    : []),
                  ...(coveredRuns.length === 0
                    ? []
                    : yield* readProviderSwitchItems(
                        threadId,
                        coveredRuns.map((run) => run.id),
                      )),
                ],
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
              );
      const legacyImportRecoveryHandoff =
        latestCompletedRun === undefined && needsFullContext && legacyImportItems.length > 0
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
      const activeHandoff = handoff ?? legacyImportRecoveryHandoff;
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
          : yield* resolveCheckpointCwd(projection.thread, queuedRun.modelSelection).pipe(
              Effect.map((cwd) => cwd ?? projection.thread.worktreePath ?? process.cwd()),
              mapQueuedStartError,
            );
      // The thread may have moved between worktree and checkout while this message waited.
      const reusableCheckpointScope =
        storedCheckpointScope?.cwd === executionCwd ? storedCheckpointScope : undefined;
      const checkpointScope =
        reusableCheckpointScope ??
        (yield* checkpointService
          .prepareRootRunScope({
            threadId,
            runId: queuedRun.id,
            rootNodeId: rootNode.id,
            providerThreadId: queuedProviderThread.id,
            cwd: executionCwd,
            createdAt: now,
          })
          .pipe(mapQueuedStartError));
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
          appendContextHandoffId(queuedProviderThread.handoffIds, handoff?.id ?? null),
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
            turnItemStatuses: ["completed"],
            turnItemRunIds: [endedRunId],
          })
          .pipe(
            Effect.map(({ turnItems }) => turnItems.length > 0),
            Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })),
          ))
          ? "explicit-queue"
          : "automatic-queue";
      const startingRun: OrchestrationV2Run = {
        ...queuedRun,
        providerThreadId: queuedProviderThread.id,
        ordinal,
        status: "starting",
        queuePosition: null,
        startedAt: null,
        contextHandoffId: activeHandoff?.id ?? null,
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
              title: handoff === null ? "Imported context" : "Provider handoff",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              type: "handoff",
              contextHandoffId: activeHandoff.id,
              fromProviderThreadIds: activeHandoff.fromProviderThreadIds,
              toProviderThreadId: activeHandoff.toProviderThreadId,
              fromProviderInstanceIds: Array.from(
                new Set(
                  coveredRuns.length > 0
                    ? coveredRuns.map((run) => run.providerInstanceId)
                    : handoff !== null && fromProviderInstanceId !== undefined
                      ? [fromProviderInstanceId]
                      : [],
                ),
              ),
              toProviderInstanceId: queuedRun.providerInstanceId,
              fromModelSelections: handoffSourceModelSelections(coveredRuns),
              toModel: queuedRun.modelSelection.model,
              strategy: activeHandoff.strategy,
              summary: activeHandoff.summaryText,
            };
      const executionIdentityEvents: ReadonlyArray<Omit<OrchestrationV2DomainEvent, "id">> =
        reusableCheckpointScope === undefined ||
        storedProviderThread.id !== queuedProviderThread.id ||
        attempt.providerInstanceId !== queuedRun.providerInstanceId
          ? [
              {
                type: "checkpoint-scope.created",
                threadId,
                runId: queuedRun.id,
                nodeId: rootNodeId,
                providerInstanceId: queuedRun.providerInstanceId,
                occurredAt: now,
                payload: { ...checkpointScope, providerThreadId: queuedProviderThread.id },
              },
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
                  checkpointScopeId: checkpointScope.id,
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
      const thread = yield* threadWithLastResult(projection, queuedMessage);
      yield* writeSystemEvents(
        [
          ...(thread === projection.thread
            ? []
            : [
                {
                  type: "thread.metadata-updated" as const,
                  threadId,
                  providerInstanceId: thread.providerInstanceId,
                  occurredAt: now,
                  payload: thread,
                },
              ]),
          ...(selectionChanged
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
                    ...thread,
                    providerInstanceId: queuedRun.providerInstanceId,
                    modelSelection: queuedRun.modelSelection,
                    updatedAt: now,
                  },
                },
              ]
            : []),
          ...(handoff === null || transferId === null || fromProviderInstanceId === undefined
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
                    sourcePoint:
                      coveredRuns.length > 0 && latestHandoffRun !== undefined
                        ? contextSourcePointForRun(projection, latestHandoffRun)
                        : { threadId },
                    basePoint:
                      needsFullContext || targetLastCompletedRun === undefined
                        ? null
                        : contextSourcePointForRun(projection, targetLastCompletedRun),
                    sourceProviderInstanceId: fromProviderInstanceId,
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
              ...(canResumeAcrossInstances && activeProviderThread.providerSessionId === session.id
                ? { handoffProviderThread: activeProviderThread, handoffRunId: queuedRun.id }
                : {}),
            },
          })),
          {
            // A restart can return this run to the queue after its previous start effect was cancelled.
            id: `effect:${commandId}:provider-turn.start:${queuedRun.id}:${yield* idAllocator.allocate.event({ threadId, commandId })}`,
            commandId,
            threadId,
            request: { type: "provider-turn.start", runId: queuedRun.id },
          },
        ],
      );
    },
    (effect, threadId, options?) =>
      effect.pipe(
        Effect.catch((cause) => failQueuedRunStart(threadId, cause, options?.queuedRunId)),
      ),
  );

  // A second pass starts the first run exempt from the provider failure hold.
  const startNextQueuedRun = (...args: Parameters<typeof startNextQueuedRunOnce>) =>
    startNextQueuedRunOnce(...args).pipe(
      Effect.flatMap((runLeftUnheld) =>
        runLeftUnheld === true ? startNextQueuedRunOnce(args[0]) : Effect.void,
      ),
    );

  const readContinuationStartRetry = Effect.fnUntraced(function* (
    threadId: ThreadId,
    runId: RunId,
  ) {
    const projection = yield* projectionStore.getThreadRecords(
      threadId,
      ["runs", "providerTurns", "turnItems"],
      { turnItemTypes: ["error"], turnItemRunIds: [runId] },
    );
    const run = projection.runs.find((candidate) => candidate.id === runId);
    if (run === undefined) return;
    const delayMs = continuationStartRetryDelayMs(run, projection);
    if (delayMs !== undefined) return { run, delayMs };
  });

  // Under load a resumed provider can time out before taking the prompt; the restart still owes the turn.
  // Returns whether a retry is scheduled.
  const retryContinuationStart = Effect.fn("Orchestrator.retryContinuationStart")(function* (
    threadId: ThreadId,
    runId: RunId,
  ) {
    if (yield* projectionStore.hasRunInterruptRequest(threadId, runId)) return false;
    const retry = yield* readContinuationStartRetry(threadId, runId);
    if (retry === undefined) return false;
    const { run, delayMs } = retry;
    const commandId = CommandId.make(`command:restart-continuation-retry:${run.id}`);
    // A start retry is not a crash: carry the crash budget and waiting runs forward unchanged.
    const previous =
      run.restartContinuationOfRunId === undefined
        ? undefined
        : Option.getOrUndefined(
            yield* effectOutbox.get(
              `effect:restart-continuation:${run.restartContinuationOfRunId}`,
            ),
          )?.request;
    const { processLossCount, unheldQueuedRunIds } =
      previous?.type === "provider-runtime.continue" ? previous : {};
    yield* writeSystemEvents(
      [],
      [
        {
          id: `effect:restart-continuation:${run.id}`,
          commandId,
          threadId,
          request: {
            type: "provider-runtime.continue",
            sourceRunId: run.id,
            ...(processLossCount === undefined ? {} : { processLossCount }),
            ...(unheldQueuedRunIds === undefined ? {} : { unheldQueuedRunIds }),
          },
          availableAt: DateTime.add(yield* DateTime.now, { milliseconds: delayMs }),
        },
      ],
    );
    return true;
  });

  /**
   * A restart continuation loads its provider thread before its turn starts, and the provider
   * can keep work running for that turn. This stops that work once a Stop or a failure ended the
   * run with no retry to come. A server shutdown leaves the run active, and the next start
   * continues it.
   */
  const endRestartLoad = Effect.fn("Orchestrator.endRestartLoad")(
    function* (threadId: ThreadId, runId: RunId) {
      const run = yield* projectionStore.getRun(threadId, runId);
      if (
        run?.restartContinuationOfRunId === undefined ||
        (run.status !== "interrupted" && run.status !== "failed")
      )
        return;
      const { providerThreads } = yield* projectionStore.getThreadRecords(threadId, [
        "providerThreads",
      ]);
      const providerThread = providerThreads.find(
        (candidate) => candidate.id === run.providerThreadId,
      );
      if (providerThread?.providerSessionId == null) return;
      const session = yield* providerSessions.get(providerThread.providerSessionId);
      if (Option.isNone(session) || session.value.endRestartLoad === undefined) return;
      // A retry that ended before its start left the load with the run it retries.
      yield* (
        session.value.retryRestartLoad?.({
          providerThread,
          runId: run.restartContinuationOfRunId,
          retryRunId: runId,
        }) ?? Effect.void
      );
      yield* session.value.endRestartLoad({ providerThread, runId });
    },
    Effect.catchCause((cause) => Effect.logWarning("Failed to end a restart load", { cause })),
  );

  const runsHeldByCompactionRestart = Effect.fn("Orchestrator.runsHeldByCompactionRestart")(
    function* (threadId: ThreadId, completed: OrchestrationV2Run) {
      const request = Option.getOrUndefined(
        yield* effectOutbox.get(
          `effect:restart-continuation:${completed.restartContinuationOfRunId}`,
        ),
      )?.request;
      const waiting =
        request?.type === "provider-runtime.continue" ? (request.unheldQueuedRunIds ?? []) : [];
      if (waiting.length === 0) return [];
      const { messages, turnItems } = yield* projectionStore.getThreadRecords(
        threadId,
        ["messages", "turnItems"],
        {
          messageIds: [completed.userMessageId],
          turnItemTypes: ["compaction"],
          turnItemRunIds: [completed.id],
        },
      );
      // Claude can complete the turn even when the compaction failed.
      return messages.some(isCompactionCommandMessage) &&
        turnItems.every((item) => item.status === "completed")
        ? waiting
        : [];
    },
  );

  // A hold waits for a person to review what they queued. Nobody reviews messages from agents,
  // the server or scheduled tasks, so a later completed run releases those unless it was stopped.
  // A retried compaction also releases the messages that only its restart held.
  const releaseCompletedRunHolds = Effect.fn("Orchestrator.releaseCompletedRunHolds")(function* (
    threadId: ThreadId,
    completed: OrchestrationV2Run,
  ) {
    const held = yield* projectionStore.getHeldQueuedRuns(threadId);
    if (held.length === 0) return;
    const projection = yield* projectionStore.getThreadRecords(
      threadId,
      ["runs", "messages", "turnItems"],
      {
        messageIds: held.map((run) => run.userMessageId),
        turnItemTypes: ["run_interrupt_request"],
        turnItemStatuses: ["completed"],
        turnItemRunIds: [completed.id],
      },
    );
    // Only the newest run completing shows the thread moved past the hold; a late or
    // bookkeeping update to an older run, overtaken by a failure or Stop, does not.
    if (latestExecutedRun(projection.runs)?.id !== completed.id || projection.turnItems.length > 0)
      return;
    const { messages } = projection;
    const unattended = new Set(
      messages
        .filter((message) => message.createdBy !== "user" || message.scheduledTaskId !== undefined)
        .map((message) => message.id),
    );
    const heldByRestart =
      completed.restartContinuationOfRunId === undefined
        ? []
        : yield* runsHeldByCompactionRestart(threadId, completed);
    const now = yield* DateTime.now;
    const released = held.filter(
      (run) => unattended.has(run.userMessageId) || heldByRestart.includes(run.id),
    );
    if (released.length === 0) return;
    yield* writeSystemEvents(
      released.map((run) => ({
        type: "run.updated" as const,
        threadId,
        runId: run.id,
        providerInstanceId: run.providerInstanceId,
        occurredAt: now,
        payload: { ...run, queueHeld: false },
      })),
    );
  });

  // The title model cannot hear a voice message, so a thread opened by one is named from metadata
  // alone. Once the first reply shows what was asked, title the thread again from the conversation.
  const retitleVoiceThread = Effect.fn("Orchestrator.retitleVoiceThread")(function* (
    threadId: ThreadId,
    run: OrchestrationV2Run,
  ) {
    if (run.status !== "completed" || run.ordinal !== 1) return;
    const commandId = CommandId.make(`command:voice-thread-title:${run.id}`);
    const effect = pendingThreadTitleGenerationEffect(commandId, threadId, { type: "regenerate" });
    if (Option.isSome(yield* effectOutbox.get(effect.id))) return;
    const { thread, messages } = yield* projectionStore.getThreadRecords(threadId, ["messages"], {
      messageIds: [run.userMessageId],
    });
    const message = messages[0];
    if (
      message === undefined ||
      message.attachments.length === 0 ||
      !message.attachments.every((attachment) => voiceMessageDuration(attachment) !== null)
    )
      return;
    // The composer puts an inline chip for each recording in the text; only those count as empty.
    const voiceIds = new Set(message.attachments.map((attachment) => attachment.id));
    const voiceChips = new Set(
      (message.context?.records ?? []).flatMap((record) =>
        record.kind === "file" && "attachmentId" in record && voiceIds.has(record.attachmentId)
          ? [record.contextId]
          : [],
      ),
    );
    const prose = replaceComposerContextReferences(message.text, (reference) =>
      reference.kind === "file" && voiceChips.has(reference.contextId) ? "" : reference.source,
    ).trim();
    if (
      (prose.length > 0 && !isAttachmentOnlyBootstrapPrompt(prose)) ||
      // false: title generation settled the seed; a pending request: one is on its way.
      // Anything else was chosen by the user or a launch and stays.
      !(thread.titleRenamed === false || thread.titleRegeneration != null)
    )
      return;
    const now = yield* DateTime.now;
    yield* writeSystemEvents(
      [
        {
          type: "thread.metadata-updated",
          threadId,
          providerInstanceId: thread.providerInstanceId,
          occurredAt: now,
          payload: {
            ...thread,
            titleRegeneration: { requestId: commandId, startedAt: now },
            updatedAt: now,
          },
        },
      ],
      [effect],
    );
  });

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

  const hasUnsettledCheckpointCapture = Effect.fn("Orchestrator.hasUnsettledCheckpointCapture")(
    (threadId: ThreadId) =>
      effectOutbox
        .hasUnsettledCheckpointCapture(threadId)
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause }))),
  );

  const getWorkspaceMoveBlocker: OrchestratorV2Shape["getWorkspaceMoveBlocker"] = Effect.fn(
    "Orchestrator.getWorkspaceMoveBlocker",
  )(function* (records) {
    if (threadHasUnfinishedWork(records)) return "unfinished-work" as const;
    // A launch without a message has no run, but its setup can still bind a worktree or fail.
    if (yield* worktreeSetupTracker.workspaceIsHeld(records.thread.id)) {
      return "unfinished-work" as const;
    }
    return (yield* hasUnsettledCheckpointCapture(records.thread.id))
      ? ("checkpoint-capture" as const)
      : null;
  });

  const awaitLatestRunCapture = Effect.fn("Orchestrator.awaitLatestRunCapture")(
    function* (threadId: ThreadId) {
      const { runs } = yield* projectionStore.getThreadRecords(threadId, ["runs"], {
        latestStartedRunOnly: true,
      });
      const latest = latestStartedRun(runs);
      if (latest === undefined || !(yield* awaitsCheckpointCapture(latest))) return;
      yield* effectOutbox.awaitSettled(`effect:checkpoint.capture:${latest.id}`);
    },
    (effect) => Effect.ignore(effect),
  );

  const awaitActiveSteerDelivery = Effect.fn("Orchestrator.awaitActiveSteerDelivery")(
    function* (
      threadId: ThreadId,
      delivery?: { readonly messageId: MessageId; readonly runId: RunId },
    ) {
      const effectIds = yield* effectOutbox.listUnsettledSteerEffectIds(
        threadId,
        delivery?.messageId,
      );
      yield* Effect.forEach(effectIds, effectOutbox.awaitSettled, { discard: true });
      // requeueUnreadSteers cannot move an unread prompt until its host checkpoint settles.
      if (delivery !== undefined) {
        yield* effectOutbox.awaitSettled(`effect:checkpoint.capture:${delivery.runId}`);
      }
    },
    (effect) => Effect.ignore(effect),
  );

  // A launch without a message prepares its worktree with no run to queue behind. A message
  // waits for it, outside the thread lock the bind needs, rather than start in the checkout.
  const awaitLaunchWorktree = Effect.fn("Orchestrator.awaitLaunchWorktree")(
    function* (threadId: ThreadId) {
      if (!(yield* worktreeSetupTracker.workspaceIsHeld(threadId))) return;
      const { thread, runs } = yield* projectionStore.getThreadRecords(threadId, ["runs"]);
      if (thread.worktreePath !== null || runs.some(isActiveRun)) return;
      yield* worktreeSetupTracker.awaitWorkspaceRelease(threadId);
    },
    (effect) => Effect.ignore(effect),
  );

  const ensureLaunchWorktree = Effect.fn("Orchestrator.ensureLaunchWorktree")(function* (
    command: Extract<DispatchCommand, { readonly type: "message.dispatch" }>,
  ) {
    yield* awaitLaunchWorktree(command.threadId);
    const failure = yield* worktreeSetupTracker.workspaceFailure(command.threadId);
    if (failure === null) return;
    const { thread } = yield* projectionStore
      .getThreadRecords(command.threadId, [])
      .pipe(
        Effect.mapError(
          (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
        ),
      );
    if (thread.worktreePath !== null) return;
    return yield* new OrchestratorCommandRejectedError({
      commandId: command.commandId,
      commandType: command.type,
      cause: `This thread's worktree could not be created, so it will not run in the project's own checkout. Launch a new thread to try again. ${failure}`,
    });
  });

  const recordedAsRead = Effect.fnUntraced(
    function* (
      threadId: ThreadId,
      run: OrchestrationV2Run,
      item: OrchestrationV2TurnItem,
      messageId: MessageId,
    ) {
      // The item names the turn of the latest steer; the outbox lookup returns the first one.
      const { providerTurnId } = item;
      if (providerTurnId === null) return false;
      const adapter = yield* providerAdapters.get(run.providerInstanceId);
      if (adapter.readSteers === undefined) return false;
      const { thread, providerThreads } = yield* projectionStore.getThreadRecords(threadId, [
        "providerThreads",
      ]);
      const providerThread = providerThreads.find(({ id }) => id === item.providerThreadId);
      if (providerThread === undefined) return false;
      const read = yield* adapter.readSteers({
        cwd: thread.worktreePath,
        providerThread,
        steers: [{ providerTurnId, messageId }],
      });
      return read.includes(messageId);
    },
    Effect.orElseSucceed(() => false),
  );

  const stoppedSteerEvents = (
    run: OrchestrationV2Run,
    item: Extract<OrchestrationV2TurnItem, { readonly type: "user_message" }>,
    now: DateTime.Utc,
  ) => {
    const base = {
      type: "turn-item.updated" as const,
      threadId: run.threadId,
      runId: run.id,
      ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
      providerInstanceId: run.providerInstanceId,
      occurredAt: now,
    };
    return [
      {
        ...base,
        payload: { ...item, status: "cancelled" as const, completedAt: now, updatedAt: now },
      },
      {
        ...base,
        payload: {
          id: idAllocator.derive.runSignalTurnItem({
            runId: run.id,
            signal: `unread-steer:${item.messageId}`,
          }),
          threadId: run.threadId,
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
          message: `The agent did not confirm reading your steer before Stop. It may not have been delivered. Resend it if needed: "${item.text}"`,
          startedAt: now,
          completedAt: now,
          updatedAt: now,
        },
      },
    ];
  };

  const sentSteer = Effect.fn("Orchestrator.sentSteer")(function* (
    threadId: ThreadId,
    messageId: MessageId,
  ) {
    const item = yield* projectionStore.getTurnItem({
      threadId,
      itemId: idAllocator.derive.userTurnItem({ messageId }),
    });
    return item?.type === "user_message" &&
      (item.inputIntent === "steer" || item.inputIntent === "promoted_queued_to_steer") &&
      (item.status === "pending" || item.status === "completed")
      ? item
      : undefined;
  });

  const settleUnansweredSteers = Effect.fn("Orchestrator.settleUnansweredSteers")(
    function* (effectIds: ReadonlyArray<string>) {
      for (const effectId of effectIds) {
        const effect = Option.getOrUndefined(yield* effectOutbox.get(effectId));
        if (effect?.request.type !== "provider-turn.steer") continue;
        const steer = yield* sentSteer(effect.threadId, effect.request.messageId);
        // requeueUnreadSteers settles a pending steer. A later completion time is the provider's
        // own report that it read the steer.
        if (
          steer === undefined ||
          steer.runId === null ||
          steer.completedAt === null ||
          steer.startedAt === null ||
          !DateTime.Equivalence(steer.completedAt, steer.startedAt)
        )
          continue;
        const run = yield* projectionStore.getRun(effect.threadId, steer.runId);
        if (run === undefined) continue;
        yield* writeSystemEvents(stoppedSteerEvents(run, steer, yield* DateTime.now));
      }
    },
    // Stop has committed, so a failed notice must not fail it.
    (settled) =>
      settled.pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("Failed to settle steers the provider never answered", { cause }),
        ),
      ),
  );

  const requeueUnreadSteers = Effect.fn("Orchestrator.requeueUnreadSteers")(function* (
    threadId: ThreadId,
    runIds?: ReadonlyArray<RunId>,
  ) {
    const { turnItems } = yield* projectionStore.getThreadRecords(threadId, ["turnItems"], {
      turnItemTypes: ["user_message", "notification"],
      turnItemStatuses: ["pending"],
      ...(runIds === undefined ? {} : { turnItemRunIds: runIds }),
    });
    const unread = turnItems.filter(isUnreadSteer);
    if (unread.length === 0) return;
    // Notification items keep the message's derived item id but omit the message id.
    const projection = yield* projectionStore.getThreadRecords(
      threadId,
      ["runs", "messages"],
      unread.some((item) => item.type === "notification")
        ? { messageRunIds: unread.flatMap((item) => item.runId ?? []), messageRoles: ["user"] }
        : {
            messageIds: unread.flatMap((item) =>
              item.type === "user_message" ? [item.messageId] : [],
            ),
          },
    );
    const byItem = new Map(
      projection.messages.map((message) => [
        idAllocator.derive.userTurnItem({ messageId: message.id }),
        message,
      ]),
    );
    const firstSteers = yield* effectOutbox.firstSteers(
      threadId,
      unread.flatMap((item) => byItem.get(item.id)?.id ?? []),
    );
    const placed = [];
    for (const item of unread) {
      const run = projection.runs.find((candidate) => candidate.id === item.runId);
      const message = byItem.get(item.id);
      if (
        run === undefined ||
        message === undefined ||
        message.runId !== run.id ||
        isActiveRun(run) ||
        (yield* awaitsCheckpointCapture(run))
      ) {
        continue;
      }
      // A restart can lose the acknowledgement of a steer the provider read.
      if (run.status === "cancelled" && (yield* recordedAsRead(threadId, run, item, message.id))) {
        const now = yield* DateTime.now;
        yield* writeSystemEvents([
          {
            type: "turn-item.updated",
            threadId,
            runId: run.id,
            ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: { ...item, status: "completed" as const, completedAt: now, updatedAt: now },
          },
        ]);
        continue;
      }
      // Stop drops user steers. An unread launch result joins the held queue instead.
      if (
        item.type === "user_message" &&
        (yield* projectionStore.hasRunInterruptRequest(threadId, run.id))
      ) {
        yield* writeSystemEvents(stoppedSteerEvents(run, item, yield* DateTime.now));
        continue;
      }
      // The message's first steer effect recorded which runs were queued before it was sent.
      const firstSteer = firstSteers.get(message.id);
      const steer =
        firstSteer?.request.type === "provider-turn.steer" ? firstSteer.request : undefined;
      const afterRunOrdinal =
        steer?.steerFollowUpAfterRunOrdinal ??
        Math.max(...projection.runs.map((candidate) => candidate.ordinal));
      const queuePosition =
        projection.runs.findLast((candidate) => candidate.userMessageId === message.id)
          ?.queuePosition ?? steerQueuePosition(afterRunOrdinal, item.ordinal);
      placed.push({ run, message, steer, afterRunOrdinal, queuePosition });
    }
    // Each requeue starts the queue once it commits, so earlier places go first.
    placed.sort((left, right) => left.queuePosition - right.queuePosition);
    for (const { run, message, steer, afterRunOrdinal } of placed) {
      const followUp = {
        type: "message.dispatch",
        commandId: CommandId.make(`command:unread-steer:${run.id}:${message.id}`),
        threadId,
        messageId: message.id,
        steerFollowUpOfRunId: run.id,
        steerFollowUpAfterRunOrdinal: afterRunOrdinal,
        ...(message.followsThreadSelection === true || isLaunchCompletion(message)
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
      } as const;
      yield* dispatchWithReceiptEffect(followUp).pipe(
        // Older servers recorded planning failures permanently. Only a confirmed
        // rejection may switch IDs, and recovery must reuse the same retry ID.
        Effect.catchTags({
          OrchestratorCommandPreviouslyRejectedError: () =>
            dispatchWithReceiptEffect({
              ...followUp,
              commandId: CommandId.make(`command:unread-steer-retry:${run.id}:${message.id}`),
            }),
        }),
        Effect.retry({ times: 1, while: (cause) => cause._tag === "OrchestratorProjectionError" }),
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
      const resumedThread = yield* Effect.gen(function* () {
        if (!(yield* projectionStore.canStartQueuedRun(threadId))) return false;
        yield* threadDispatch.withLock(threadId, startNextQueuedRun(threadId));
        return true;
      }).pipe(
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
    // Resolving a shared answer ends this task's eligibility to take over a
    // cancelled wake. Keep it disposed so it cannot become a second owner.
    const resolution =
      command.type === "delegated_task.completion-delivery.acknowledge" &&
      task.completionDelivery?.state !== "disposed"
        ? { state: "acknowledged" as const, observedByRunId: command.observedByRunId }
        : { state: "disposed" as const, observedByRunId: null };
    const now = yield* DateTime.now;
    const emitEvent = emit(events, command);
    const {
      runs: [parentRun],
    } = yield* loadProjectionForCommand(command, ["runs"], {
      runIds: task.runId === null ? [] : [task.runId],
    });
    // A late wait can arrive after finalization held the result for its still-live spawning run.
    if (isUnobservedAcknowledgement(command)) {
      if (
        !isTerminalDelegatedTaskStatus(task.status) ||
        task.completionDelivery?.state !== "pending"
      )
        return;
      if (parentRun !== undefined && isLiveRun(parentRun)) return;
      const { parentRun: planParentRun, ...records } = yield* readDelegatedCompletionPlanRecords(
        command.parentThreadId,
        task,
      ).pipe(
        Effect.mapError(
          (cause) => new OrchestratorProjectionError({ threadId: command.parentThreadId, cause }),
        ),
      );
      const plan = yield* planDelegatedCompletionDelivery({
        parentProjection: records,
        parentRun: planParentRun,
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
      return plan.parentRun?.id;
    }
    // task_status and t3_thread_read use distinct command IDs, so two
    // valid observations can race after their read preflight. Re-emit the
    // existing task row so the second dispatch is a successful idempotent
    // no-op rather than "already acknowledged/disposed" or empty-events.
    if (
      task.completionDelivery?.state === resolution.state &&
      !task.completionDelivery.sharedRemoteResult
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
      completionDelivery: resolution,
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

    const handoff = projection.thread.handoff;
    if (
      command.type === "delegated_task.completion-delivery.dispose" &&
      handoff?.state === "departed" &&
      parentRun?.delegatedCompletion?.delivery?.taskIds.includes(task.id)
    ) {
      yield* emitEvent({
        type: "turn-item.updated",
        threadId: command.parentThreadId,
        runId: parentRun.id,
        providerInstanceId: parentRun.providerInstanceId,
        occurredAt: now,
        payload: {
          id: idAllocator.derive.runSignalTurnItem({
            runId: parentRun.id,
            signal: `result-not-sent:${task.id}`,
          }),
          threadId: command.parentThreadId,
          runId: parentRun.id,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: yield* nextTurnItemOrdinal(projection),
          type: "system_notice",
          status: "completed",
          title: `Result may not have reached ${handoff.label}`,
          message: `The result of "${task.title ?? "a delegated task"}" may not have reached ${handoff.label}. It is kept in this copy.`,
          startedAt: now,
          completedAt: now,
          updatedAt: now,
        },
      });
    }

    return parentRun === undefined
      ? undefined
      : yield* removeFromDelivery({
          command,
          events,
          parentThreadId: command.parentThreadId,
          parentRun,
          taskIds: new Set([task.id]),
          now,
        });
  });

  /** Takes tasks out of the wake their owner is still due. One left with nothing is cancelled. */
  const removeFromDelivery = Effect.fn("Orchestrator.removeFromDelivery")(function* (input: {
    readonly command: OrchestrationV2ServerCommand;
    readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
    readonly parentThreadId: ThreadId;
    readonly parentRun: OrchestrationV2Run;
    readonly taskIds: ReadonlySet<NodeId>;
    readonly now: DateTime.Utc;
  }) {
    const { command, events, now, parentRun, parentThreadId } = input;
    const emitEvent = emit(events, command);
    const load = <K extends ProjectionRecordField>(
      fields: ReadonlyArray<K>,
      filter: ProjectionRecordFilter,
    ) =>
      projectionStore
        .getThreadRecords(parentThreadId, fields, filter)
        .pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: parentThreadId, cause }),
          ),
        );
    const cohort = parentRun.delegatedCompletion;
    const delivery = cohort?.delivery;
    if (cohort === undefined || delivery === null || delivery === undefined) return;
    if (!delivery.taskIds.some((taskId) => input.taskIds.has(taskId))) return;

    const { messages } = yield* load(["messages"], {
      messageRoles: ["user"],
      messageIds: [delivery.messageId],
    });
    const deliveryRunId = completionDeliveryMessage({ messages }, delivery)?.runId ?? null;
    const { runs } = yield* load(["runs"], {
      runIds: deliveryRunId === null ? [] : [deliveryRunId],
    });
    const deliveryProjection = { messages, runs };
    const remainingTaskIds = delivery.taskIds.filter((taskId) => !input.taskIds.has(taskId));
    const deliveryRun = completionDeliveryRun(deliveryProjection, delivery);
    // A steered wake sits in another message's run, whose end never settles this delivery. Once its
    // last task is resolved, free it here so a sibling's result can still reach the parent.
    if (
      remainingTaskIds.length === 0 &&
      deliveryRun !== undefined &&
      deliveryRun.userMessageId !== delivery.messageId
    ) {
      const { thread, subagents } = yield* load(["subagents"], {
        subagentRunIds: [parentRun.id],
        omitSettledSubagents: true,
      });
      const releasedRunId = yield* acceptDelegatedCompletionDelivery({
        command,
        events,
        projection: {
          thread,
          messages,
          runs: [parentRun],
          subagents: subagents.filter((row) => !input.taskIds.has(row.id)),
        },
        messageId: delivery.messageId,
        now,
      });
      if (releasedRunId !== undefined) return releasedRunId;
    }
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
    yield* emitEvent({
      type: "run.updated",
      threadId: parentThreadId,
      runId: parentRun.id,
      ...(parentRun.rootNodeId === null ? {} : { nodeId: parentRun.rootNodeId }),
      providerInstanceId: parentRun.providerInstanceId,
      occurredAt: now,
      payload: {
        ...parentRun,
        delegatedCompletion: updatedCohort,
      },
    });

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
                  ...(yield* load(["nodes"], rootNodeFilter)),
                }
              : yield* load(["nodes", "attempts"], rootNodeFilter),
          run: deliveryRun,
          now,
        });
        return parentRun.id;
      }
      const message = completionDeliveryMessage(deliveryProjection, delivery);
      if (message !== undefined) {
        const { subagents: remainingTasks } = yield* load(["subagents"], {
          subagentIds: remainingTaskIds,
        });
        yield* emitEvent({
          type: "message.updated",
          threadId: parentThreadId,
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
    return parentRun.id;
  });

  /** Drops results a thread owes no more to the run that waits for them. Its command has the span. */
  const dropDelegatedResults = Effect.fnUntraced(function* (input: {
    readonly command: OrchestrationV2ServerCommand;
    readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
    readonly parentThreadId: ThreadId;
    readonly parentRunId: RunId;
    readonly tasks: ReadonlyArray<OrchestrationV2Subagent>;
    readonly now: DateTime.Utc;
  }) {
    const { command, events, now, parentThreadId } = input;
    for (const task of input.tasks) {
      yield* emit(
        events,
        command,
      )({
        type: "subagent.updated",
        threadId: parentThreadId,
        runId: input.parentRunId,
        nodeId: task.id,
        cleanup: true,
        occurredAt: now,
        payload: {
          ...task,
          completionDelivery: { state: "disposed", observedByRunId: null },
          updatedAt: now,
        },
      });
    }
    const { runs } = yield* projectionStore
      .getThreadRecords(parentThreadId, ["runs"], { runIds: [input.parentRunId] })
      .pipe(mapDispatchError(command));
    const [parentRun] = runs;
    if (parentRun === undefined) return undefined;
    return yield* removeFromDelivery({
      command,
      events,
      parentThreadId,
      parentRun,
      taskIds: new Set(input.tasks.map((task) => task.id)),
      now,
    });
  });

  const emitRemoteTaskCompletion = Effect.fn("Orchestrator.emitRemoteTaskCompletion")(function* (
    command: OrchestrationV2ServerCommand,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    task: OrchestrationV2Subagent,
    now: DateTime.Utc,
    interruptedParentRunId?: RunId,
  ) {
    const emitEvent = emit(events, command);
    let completed = task;
    let deliveryEvents: ReturnType<typeof delegatedCompletionPlanEvents> = [];
    // The interrupted wake's terminal event reserves pending results in its own run.
    // A sibling from another run needs its own delivery in this same transaction.
    if (task.completionDelivery?.state !== "disposed" && task.runId !== interruptedParentRunId) {
      const { parentRun, ...records } = yield* readDelegatedCompletionPlanRecords(
        task.threadId,
        task,
      ).pipe(mapDispatchError(command));
      // Several cancelled answers can move to the same run. Extend its latest plan.
      const pending = yield* Ref.get(events);
      const projection =
        pending.length === 0
          ? undefined
          : pending.reduce<OrchestrationV2ThreadProjection>(applyToProjection, {
              ...emptyProjection({ payload: records.thread, occurredAt: now }),
              ...records,
              runs: parentRun === undefined ? records.runs : [parentRun, ...records.runs],
            });
      const plan = yield* planDelegatedCompletionDelivery({
        parentProjection: projection ?? records,
        parentRun: projection?.runs.find((run) => run.id === task.runId) ?? parentRun,
        task,
        updatedTask: task,
        now,
      }).pipe(mapDispatchError(command));
      completed = plan.task;
      deliveryEvents = delegatedCompletionPlanEvents(
        task.threadId,
        plan,
        records.thread.providerInstanceId,
        now,
      );
    }
    yield* emitEvent({
      type: "subagent.updated",
      threadId: task.threadId,
      ...(task.runId === null ? {} : { runId: task.runId }),
      nodeId: task.id,
      driver: task.driver,
      occurredAt: now,
      payload: completed,
    });
    for (const event of deliveryEvents) yield* emitEvent(event);
    return completed.completionDelivery?.state !== "disposed";
  });

  type CompletionRecords = Pick<OrchestrationV2ThreadProjection, "runs" | "subagents">;
  type CompletionDisposal =
    | { readonly cancelQueuedDelivery: false; readonly projection: CompletionRecords }
    | {
        readonly cancelQueuedDelivery?: true;
        readonly projection: CompletionRecords &
          Pick<OrchestrationV2ThreadProjection, "messages" | "nodes" | "attempts">;
      };

  const disposeDelegatedCompletionCohort = Effect.fn(
    "Orchestrator.disposeDelegatedCompletionCohort",
  )(function* (
    input: CompletionDisposal & {
      readonly command: OrchestrationV2ServerCommand;
      readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
      readonly parentRunId: RunId;
      readonly disposition: "stopped" | "disposed";
      readonly now: DateTime.Utc;
      // An interrupted or cancelled wake disposes only the results it carried. The cohort stays
      // open, and its delivery stays the wake's, so the wake's terminal reserves any sibling's result.
      readonly interruptedWakeTaskIds?: ReadonlyArray<NodeId>;
    },
  ) {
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
    // A turn interrupt leaves other runs waiting for their answers. Stop ends every wait.
    const interruptedRunId =
      input.command.type === "run.interrupt" && !input.command.holdQueue
        ? input.command.runId
        : undefined;
    const keptTaskIds = new Set<NodeId>();
    if (
      cohort?.disposition === "open" &&
      (wakeTaskIds !== undefined || interruptedRunId === parentRun.id)
    ) {
      const interrupted = wakeTaskIds && new Set(wakeTaskIds);
      for (const task of tasks) {
        const state = task.completionDelivery?.state;
        if (interrupted && !interrupted.has(task.id)) {
          if (state === undefined || state === "pending" || state === "claimed") {
            keptTaskIds.add(task.id);
          }
          continue;
        }
        if (
          state !== "claimed" ||
          task.remoteChild === undefined ||
          task.remoteResultRunId === undefined
        )
          continue;
        const { subagents } = yield* loadProjectionForCommand(input.command, ["subagents"], {
          subagentRemoteResult: {
            environmentId: task.remoteChild.environmentId,
            threadId: task.remoteChild.threadId,
            runId: task.remoteResultRunId,
            shared: true,
          },
        });
        for (const sibling of subagents) {
          if (interrupted?.has(sibling.id) || sibling.runId === interruptedRunId) continue;
          const transferred = yield* emitRemoteTaskCompletion(
            input.command,
            input.events,
            {
              ...sibling,
              completionDelivery: { state: "pending", observedByRunId: null },
              updatedAt: input.now,
            },
            input.now,
            input.parentRunId,
          );
          if (!transferred) continue;
          if (sibling.runId === input.parentRunId) keptTaskIds.add(sibling.id);
          break;
        }
      }
    }
    const keepOpen = keptTaskIds.size > 0;
    const nextCohort = keepOpen
      ? cohort!
      : ({
          disposition: cohort?.disposition === "disposed" ? "disposed" : input.disposition,
          nextGeneration: cohort?.nextGeneration ?? 1,
          delivery: null,
        } as const);
    yield* emitEvent({
      type: "run.updated",
      threadId: parentRun.threadId,
      runId: parentRun.id,
      ...(parentRun.rootNodeId === null ? {} : { nodeId: parentRun.rootNodeId }),
      providerInstanceId: parentRun.providerInstanceId,
      occurredAt: input.now,
      payload: {
        ...parentRun,
        delegatedCompletion: nextCohort,
      },
    });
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
    if (keepOpen || input.cancelQueuedDelivery === false) return;
    const deliveryRun = completionDeliveryRun(input.projection, cohort?.delivery);
    if (deliveryRun?.status === "queued") {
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
    readonly projection: CompletionRecords;
    readonly now: DateTime.Utc;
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
          cancelQueuedDelivery: false,
        }),
      { concurrency: 1, discard: true },
    );

  const nativeImportProviderThreadId = (
    instanceId: ProviderInstanceId,
    ref: { readonly driver: ProviderDriverKind; readonly nativeId: string },
  ) =>
    idAllocator.derive.providerThread({
      driver: ref.driver,
      providerInstanceId: instanceId,
      nativeThreadId: ref.nativeId,
    });

  const ensureCaptainsOn = Effect.fn("orchestrationV2.ensureCaptainsOn")(function* (
    command: Pick<OrchestrationV2ServerCommand, "commandId" | "type">,
  ) {
    if ((yield* serverSettings.getSettings.pipe(Effect.orDie)).captainsEnabled) return;
    return yield* new OrchestratorDispatchError({
      commandId: command.commandId,
      commandType: command.type,
      cause: "T3 Captains is off on this machine.",
    });
  });

  const groupWakeTime = Effect.fnUntraced(function* (
    command: OrchestrationV2Command,
    filter: { readonly groupId: string } | { readonly threadIds: ReadonlyArray<ThreadId> },
    now: DateTime.Utc,
  ) {
    // Only listed members count: older subagents still carry their parent's group, and
    // nothing snoozes them, a side chat or a workflow step.
    const members = (yield* projectionStore
      .getShellSnapshot({ location: "active", unsettledOnly: true, ...filter })
      .pipe(mapDispatchError(command))).threads.filter((member) =>
      isListedThreadLineage(member.lineage),
    );
    const nowMs = DateTime.toEpochMillis(now);
    if (members.length === 0 || !members.every((member) => isSnoozed(member, nowMs))) return null;
    return members.reduce(
      (latest, member) => DateTime.max(latest, member.snoozedUntil!),
      members[0]!.snoozedUntil!,
    );
  });

  const dispatchThreadCreate = Effect.fn("orchestrationV2.dispatch.threadCreate")(function* (
    command: Extract<OrchestrationV2Command, { readonly type: "thread.create" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    launcher: OrchestrationV2AppThread | undefined,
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

    if (command.captain === true) yield* ensureCaptainsOn(command);

    const now = yield* DateTime.now;
    const emitEvent = emit(events, command);
    // Clients hide groups while the setting is off. A thread one still asks to group starts ungrouped.
    const threadGroupsEnabled =
      (command.group !== undefined || launcher !== undefined) &&
      (yield* serverSettings.getSettings.pipe(Effect.orDie)).threadGroupsEnabled;
    // A thread an agent launches joins its launcher's group, and an ungrouped launcher joins a new
    // one with it.
    const madeGroup =
      threadGroupsEnabled && launcher !== undefined && !launcher.group
        ? newGroupFor(launcher)
        : undefined;
    const group = threadGroupsEnabled ? (command.group ?? launcher?.group ?? madeGroup) : undefined;
    // An awake launcher keeps its group awake, so an ordinary launch reads no other member.
    const launcherIsAwake =
      launcher !== undefined &&
      launcher.archivedAt === null &&
      launcher.settledOverride !== "settled" &&
      launcher.settledAt === null &&
      (launcher.snoozedUntil == null || DateTime.isLessThanOrEqualTo(launcher.snoozedUntil, now));
    const snoozedUntil =
      launcher !== undefined && group !== undefined && !launcherIsAwake
        ? yield* groupWakeTime(
            command,
            madeGroup === undefined ? { groupId: group.id } : { threadIds: [launcher.id] },
            now,
          )
        : null;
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
      ...(command.toolOverrides === undefined ? {} : { toolOverrides: command.toolOverrides }),
      ...(group === undefined ? {} : { group }),
      ...(command.captain === true ? { captain: { promotedAt: DateTime.formatIso(now) } } : {}),
      activeProviderThreadId: null,
      pullRequests:
        command.reviewPullRequest === undefined
          ? []
          : [
              {
                ...command.reviewPullRequest,
                source: "agent",
                reviewTarget: true,
                linkedAt: DateTime.formatIso(now),
                snapshot: null,
                stack: null,
              },
            ],
      ...(command.linkOrigin === undefined ? {} : { linkOrigin: command.linkOrigin }),
      // Only stamped work names a remote parent, so a client cannot claim one.
      ...(command.linkOrigin !== undefined && command.delegatedFrom !== undefined
        ? { delegatedFrom: command.delegatedFrom }
        : command.launchedFrom === undefined
          ? {}
          : { launchedFrom: command.launchedFrom }),
      ...(command.workflowRun === undefined ? {} : { workflowRun: command.workflowRun }),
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
      snoozedUntil,
      snoozedAt: snoozedUntil === null ? null : now,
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
    if (launcher !== undefined && madeGroup !== undefined) {
      yield* emitEvent({
        type: "thread.tags-updated",
        threadId: launcher.id,
        providerInstanceId: launcher.providerInstanceId,
        occurredAt: now,
        payload: { ...launcher, group: madeGroup },
      });
    }
    if (command.importedNativeThread !== undefined) {
      const providerThreadId = nativeImportProviderThreadId(
        command.modelSelection.instanceId,
        command.importedNativeThread.ref,
      );
      // Deleted threads retain provider records referenced by their runs.
      const retained = yield* projectionStore
        .hasProviderThread(command.threadId, providerThreadId)
        .pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
          ),
        );
      yield* emitEvent({
        type: "provider-thread.updated",
        threadId: command.threadId,
        driver: command.importedNativeThread.ref.driver,
        providerInstanceId: command.modelSelection.instanceId,
        occurredAt: now,
        payload: {
          id: retained
            ? IdAllocator.deriveReimportedProviderThread(providerThreadId, command.threadId)
            : providerThreadId,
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
        thread.handoff?.state === "departing" ||
        thread.handoff?.state === "departed" ||
        isProviderNativeSubagentThread(thread);
      // An idle thread dispatches immediately, bypassing queued-wake validation.
      const outdated = entries.map(
        ({ entry, link }) =>
          wake?.notification.source.kind === "monitor" &&
          entry.watch !== null &&
          pullRequestSnapshotEndsWatch(link?.snapshot ?? null, entry.startedAt),
      );
      // A push or rerun during the read makes its news on checks and conflicts the replaced head's,
      // and an idle thread would start it at once. The read after the push reports it instead.
      const raced = entries.some(
        ({ entry, link }) =>
          entry.watch !== null &&
          entry.includesRemarks !== true &&
          entry.checksPendingBefore !== undefined &&
          link?.watch?.checksPending === undefined,
      );
      if (
        entries.some(
          ({ entry, link }) =>
            link?.watch?.startedAt !== entry.startedAt ||
            (entry.watch !== null && entry.pushedAtBefore !== link.watch.pushedAt),
        ) ||
        (wake && (inactive || raced)) ||
        // One wake cannot drop the news of just some of its pull requests; the sender splits it.
        (entries.length > 1 && outdated.some(Boolean))
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause:
            "The pull request watch ended, its thread settled or a push replaced its head while it was read.",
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
      const message = {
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
                  ...wake.notification.source,
                  pullRequest: stamps[0]!,
                  ...(stamps.length > 1 ? { otherPullRequests: stamps.slice(1) } : {}),
                }
              : wake.notification.source,
        },
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      } satisfies Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>;
      yield* dispatchMessage(message, events, effects);
      // A turn it starts reports to the parent like any other.
      yield* recordSubagentFollowup(message, events).pipe(mapDispatchError(command));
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
    const projection = yield* projectionStore
      .getThreadRecords(command.threadId, [])
      .pipe(
        Effect.mapError(
          (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
        ),
      );
    const thread = projection.thread;
    const now = yield* DateTime.now;
    const decided =
      thread.deletedAt !== null
        ? Result.fail(`Thread ${command.threadId} is deleted.`)
        : decideGuestShareCommand({
            thread,
            command,
            now,
          });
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

  const ensureProviderCanChange = Effect.fn("Orchestrator.ensureProviderCanChange")(function* (
    command: Pick<OrchestrationV2ServerCommand, "commandId" | "type">,
    thread: OrchestrationV2AppThread,
  ) {
    if (yield* pendingRollback(thread).pipe(mapDispatchError(command))) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: "Wait for the thread to finish rewinding before changing providers.",
      });
    }
  });

  /** A resumed watch counts the ended one's news as told, so what still waits must reach the agent. */
  const resumeQueuedPullRequestWakes = Effect.fn("Orchestrator.resumeQueuedPullRequestWakes")(
    function* (
      command: Extract<OrchestrationV2Command, { readonly type: "thread.pull-request.watch" }>,
      before: OrchestrationV2AppThread,
      after: OrchestrationV2AppThread,
      now: DateTime.Utc,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    ) {
      const key = normalizeThreadPullRequestKey(command);
      const previous = threadPullRequestsOf(before).find((link) =>
        threadPullRequestKeysEqual(link, key),
      );
      const watch = threadPullRequestsOf(after).find((link) =>
        threadPullRequestKeysEqual(link, key),
      )?.watch;
      const ended = previous?.endedWatch;
      if (previous?.watch !== undefined || ended === undefined || watch === undefined) return;
      const { runs } = yield* loadProjectionForCommand(command, ["runs"], {
        runStatuses: ["queued"],
      });
      if (runs.length === 0) return;
      const { messages } = yield* loadProjectionForCommand(command, ["messages"], {
        messageIds: runs.map((run) => run.userMessageId),
        messageRoles: ["user"],
      });
      for (const message of messages) {
        const wake = resumedPullRequestWatchWake(message, key, ended.startedAt, watch.startedAt);
        if (wake === undefined) continue;
        yield* emit(
          events,
          command,
        )({
          type: "message.updated",
          threadId: command.threadId,
          ...(wake.runId !== null && { runId: wake.runId }),
          ...(wake.nodeId !== null && { nodeId: wake.nodeId }),
          occurredAt: now,
          payload: { ...wake, updatedAt: now },
        });
      }
    },
  );

  /** The threads of a captain that only wait for a pull request: nothing runs in them. */
  const captainThreadsAwaitingPullRequests = Effect.fn(
    "Orchestrator.captainThreadsAwaitingPullRequests",
  )(function* (captain: OrchestrationV2AppThread) {
    if (captain.captain == null) return [];
    const { subagents } = yield* projectionStore.getThreadRecords(captain.id, ["subagents"], {
      omitSettledSubagents: true,
    });
    const childIds = new Set(
      subagents.flatMap((task) =>
        task.origin === "app_owned" && isOrchestrationV2WorkActive(task.status)
          ? (task.childThreadId ?? [])
          : [],
      ),
    );
    return yield* Effect.filter([...childIds], (childId) =>
      projectionStore
        .getThreadRecords(childId, ["runs", "subagents"], {
          runStatuses: ["queued", "preparing", "starting", "running", "waiting"],
          omitSettledSubagents: true,
        })
        .pipe(
          Effect.map(
            ({ thread, runs, subagents }) =>
              runs.length === 0 &&
              !hasRunningDelegatedTasks(subagents) &&
              awaitsPullRequest(thread.pullRequests),
          ),
        ),
    );
  });

  const dispatchThreadMutation = Effect.fn("orchestrationV2.dispatch.threadMutation")(function* (
    command: Extract<
      DispatchCommand,
      {
        readonly type:
          | "thread.archive"
          | "thread.unarchive"
          | "thread.settle"
          | "thread.unsettle"
          | "thread.snooze"
          | "thread.unsnooze"
          | "thread.auto-settle.set"
          | "thread.pin"
          | "thread.unpin"
          | "thread.pin.reorder"
          | "thread.tag.set"
          | "thread.group.set"
          | "thread.captain.set"
          | "thread.tool-overrides.set"
          | "thread.active.reorder"
          | "thread.mark-unread"
          | "thread.metadata.update"
          | "thread.workspace.move"
          | "thread.pull-request.merge-settlement"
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
    origin: "direct" | "side-chat" | "auto-settle" | "parent-move" = "direct",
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
    const watcher =
      command.type === "thread.pull-request.watch" && command.watching
        ? ((yield* captainRunning(thread)) ?? thread)
        : null;
    if (
      watcher !== null &&
      [watcher, thread].some(
        ({ settledOverride, settledAt, archivedAt }) =>
          settledOverride === "settled" || settledAt !== null || archivedAt !== null,
      )
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Thread ${command.threadId} is settled or archived and cannot watch pull requests.`,
      });
    }
    // Child tasks report to their parent, which owns PR monitoring; child watches would cause unrelated wakes.
    // A captain leaves its threads to see their own pull requests through.
    if (
      command.type === "thread.pull-request.watch" &&
      command.watching &&
      thread.lineage.relationshipToParent === "subagent" &&
      thread.lineage.parentThreadId !== null &&
      (yield* findThread(thread.lineage.parentThreadId))?.captain == null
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
        .getThreadRecords(command.threadId, ["runs"], {
          runStatuses: [],
          includeLatestExecutedRun: true,
        })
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
    if (command.type === "thread.captain.set") {
      const refuse = (cause: string) =>
        new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause,
        });
      if (command.captain === (thread.captain != null)) {
        return yield* refuse(
          command.captain ? "This thread is already a captain." : "This thread is not a captain.",
        );
      }
      // Turning the setting off never strands a captain: it can still go back to a normal thread.
      if (command.captain) yield* ensureCaptainsOn(command);
      if (command.captain && !canBeCaptain(thread)) {
        return yield* refuse("A subagent, side chat or workflow step cannot be a captain.");
      }
      if (thread.archivedAt !== null) {
        return yield* refuse("Unarchive the thread first.");
      }
    }
    if (command.type === "thread.group.set") {
      // Older clients drop the icon, so the membership check reads only id and name.
      const sameGroup = (group: ThreadGroup | null | undefined) =>
        group?.id === thread.group?.id && group?.name === thread.group?.name;
      // Clients hide groups while the setting is off. This refuses one that still writes.
      if (!(yield* serverSettings.getSettings.pipe(Effect.orDie)).threadGroupsEnabled) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "Thread groups is off on this machine. Turn it on in its Settings → Labs.",
        });
      }
      if (command.expectedGroup !== undefined && !sameGroup(command.expectedGroup)) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "The thread group changed. Review its membership and try again.",
        });
      }
      if (
        command.group?.icon?.kind === "monogram" &&
        countProjectMonogramGraphemes(command.group.icon.text, graphemeSegmenter()) > 2
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "Group monograms must contain at most two characters.",
        });
      }
      if (sameThreadGroup(command.group, thread.group)) return;
    }
    if (
      command.type === "thread.metadata.update" &&
      command.expectedWorktreePath !== undefined &&
      command.expectedWorktreePath !== thread.worktreePath
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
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
        cause: `Thread ${command.threadId} branch changed before the metadata update could be applied.`,
      });
    }
    if (command.type === "thread.metadata.update" && command.expectedEmpty === true) {
      const runCount = yield* projectionStore
        .getRunCount(command.threadId)
        .pipe(mapDispatchError(command));
      const messageCount = yield* projectionStore
        .getMessageCount(command.threadId)
        .pipe(mapDispatchError(command));
      if (messageCount > 0 || runCount > 0)
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Thread ${command.threadId} is no longer empty.`,
        });
    }
    if (command.type === "thread.archive" && thread.archivedAt !== null) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Thread ${command.threadId} is already archived.`,
      });
    }
    const archive =
      command.type === "thread.archive"
        ? yield* loadProjectionForCommand(
            command,
            ["runs", "attempts", "nodes", "runtimeRequests", "subagents", "turnItems"],
            {
              archiveWorkOnly: true,
              omitSettledSubagents: true,
              runtimeRequestStatuses: ["pending"],
              turnItemTypes: ["command_execution", "approval_request", "user_input_request"],
              turnItemStatuses: ["pending", "running", "waiting"],
            },
          )
        : undefined;
    // Archiving a captain ends the watches of its threads, so waiting on one does not hold it.
    const awaiting = archive
      ? yield* captainThreadsAwaitingPullRequests(thread).pipe(mapDispatchError(command))
      : [];
    if (
      archive &&
      hasRunningDelegatedTasks(
        archive.subagents.filter(
          (task) => task.childThreadId === null || !awaiting.includes(task.childThreadId),
        ),
      )
    ) {
      if (origin === "side-chat") return;
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Thread ${command.threadId} has running delegated tasks. Wait for them or cancel them before archiving.`,
      });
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
    // A captain works on while settled, so nothing it does holds it open or ends with settling.
    const settlesCaptain =
      command.type === "thread.settle" && origin !== "auto-settle" && thread.captain != null;
    let captainAtWork = false;
    if (command.type === "thread.settle") {
      const projection = yield* loadProjectionForCommand(
        command,
        ["runs", "runtimeRequests", "providerThreads", "turnItems"],
        {
          // Background work ignores rolled-back runs, so it has to see them.
          runStatuses: ["preparing", "starting", "running", "waiting", "queued", "rolled_back"],
          latestRunLimit: 1,
          runtimeRequestStatuses: ["pending"],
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
      const queuedRuns = projection.runs.filter((run) => run.status === "queued");
      // The newest run is loaded above. Queued runs can sit on top of the one that ran last.
      const latestStartedRun =
        projection.runs.at(-1)?.status === "queued"
          ? (yield* loadProjectionForCommand(command, ["runs"], {
              latestRunLimit: queuedRuns.length + 1,
            })).runs.findLast((run) => run.status !== "queued")
          : projection.runs.at(-1);
      const queuedMessages = yield* projectionStore
        .getMessagesById(
          command.threadId,
          queuedRuns.map((run) => run.userMessageId),
        )
        .pipe(mapDispatchError(command));
      const automaticMessageIds = new Set(
        [...queuedMessages.values()]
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
      const automaticQueuedRuns = projection.runs.filter(
        (run) => run.status === "queued" && automaticMessageIds.has(run.userMessageId),
      );
      const runningRunExists = projection.runs.some((run) =>
        ["preparing", "starting", "running", "waiting"].includes(run.status),
      );
      const queuedMessageExists = projection.runs.some(
        (run) => run.status === "queued" && !automaticQueuedRuns.includes(run),
      );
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
            latestRun: latestStartedRun,
            providerThreads: projection.providerThreads,
            turnItems: projection.turnItems.filter(
              (item) => item.type !== "subagent" || item.origin !== "app_owned",
            ),
            activeProviderThreadId: projection.thread.activeProviderThreadId,
            runs: projection.runs,
          }),
        );
      captainAtWork =
        settlesCaptain &&
        (blockingRequestExists ||
          runningRunExists ||
          queuedRuns.length > 0 ||
          awaitedSessionWorkExists);
      const blocker = settlesCaptain
        ? null
        : blockingRequestExists
          ? "This thread is waiting on an approval or question. Answer it before settling."
          : runningRunExists
            ? "This thread is still running. Stop it before settling."
            : queuedMessageExists
              ? "This thread has a queued message. Send it or remove it from the queue before settling."
              : awaitedSessionWorkExists
                ? "This thread is still running background agents or commands, and settling would end them. Wait for them to finish, open the thread to stop them, or snooze it instead."
                : null;
      if (blocker !== null) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: blocker,
        });
      }

      if (
        origin === "auto-settle" &&
        (yield* delegateCommandHoldsSettlement(thread, projection).pipe(mapDispatchError(command)))
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "The delegate still has a running background command.",
        });
      }

      for (const request of pendingRequests) {
        if (settlesCaptain && request.responseCapability.type === "not_resumable") continue;
        yield* dispatchRuntimeRequestRespond(
          {
            type: "runtime-request.respond",
            commandId: command.commandId,
            threadId: command.threadId,
            requestId: request.id,
            // Cancelling a live request would also interrupt the captain's turn.
            decision: request.responseCapability.type === "live" ? "decline" : "cancel",
          },
          events,
          effects,
        );
      }
      for (const run of settlesCaptain ? [] : automaticQueuedRuns) {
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

    let workspaceChanged = false;
    if (command.type === "thread.workspace.move") {
      yield* refuseMovedThread(command, thread.handoff);
      const reject = (cause: string) =>
        new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause,
        });
      if (
        thread.projectId !== command.expectedProjectId ||
        thread.worktreePath !== command.expectedWorktreePath
      ) {
        return yield* reject("The thread's workspace changed. Try again.");
      }
      // Side chats and subagents cannot move alone, only with the thread they belong to.
      const follows = origin === "parent-move";
      if (
        !follows &&
        thread.lineage.sideChat &&
        command.projectId !== thread.projectId &&
        !command.recoverToScratch
      ) {
        return yield* reject("Side chats cannot change projects.");
      }
      if (
        !follows &&
        (thread.archivedAt !== null || thread.lineage.relationshipToParent === "subagent")
      ) {
        return yield* reject(
          "Only active threads outside a subagent session can change workspace.",
        );
      }
      if (thread.handoff?.state === "pending") {
        return yield* reject("Cancel the current machine move before changing workspace.");
      }
      // A delegate given its own worktree checkpoints that repository, so it cannot leave it.
      if (
        follows &&
        thread.lineage.relationshipToParent === "subagent" &&
        thread.worktreePath !== null &&
        (yield* loadProjectionForCommand(command, ["runs"])).runs.some(
          (run) => run.workspacePreparation?.type === "worktree",
        )
      ) {
        return yield* reject(
          `"${thread.title}" is a subagent with its own checkout, so this thread cannot change projects.`,
        );
      }
      const records = yield* loadProjectionForCommand(
        command,
        ["runs", "runtimeRequests"],
        UNFINISHED_WORK_RECORD_FILTER,
      );
      const blocker = yield* getWorkspaceMoveBlocker(records);
      if (blocker !== null) {
        return yield* reject(
          blocker === "unfinished-work"
            ? follows
              ? `"${thread.title}" is still working. Finish or stop it first.`
              : "Finish or stop the thread's current work before moving it."
            : follows
              ? `"${thread.title}" is still saving a checkpoint. Try again after it finishes.`
              : "This thread is still saving a checkpoint. Try again after it finishes.",
        );
      }
      const target = yield* projects.get(command.projectId).pipe(mapDispatchError(command));
      if (
        Option.isNone(target) ||
        target.value.deletedAt !== null ||
        target.value.archivedAt != null
      ) {
        return yield* reject("The destination project is unavailable.");
      }
      const cwd = command.worktreePath ?? target.value.workspaceRoot;
      if (
        !(yield* fileSystem.stat(cwd).pipe(
          Effect.map((stat) => stat.type === "Directory"),
          Effect.orElseSucceed(() => false),
        ))
      ) {
        return yield* reject(`The destination directory is unavailable: ${cwd}`);
      }
      workspaceChanged =
        command.projectId !== thread.projectId || command.worktreePath !== thread.worktreePath;
    } else if (command.type === "thread.metadata.update") {
      workspaceChanged =
        command.worktreePath !== undefined && command.worktreePath !== thread.worktreePath;
    }
    // A repaired project folder keeps the thread's path fields, but live sessions still run in the old folder.
    const workspaceSessionsDetach = workspaceChanged || command.type === "thread.workspace.move";
    const toolOverridesChanged =
      command.type === "thread.tool-overrides.set" &&
      !threadToolOverridesEqual(command.toolOverrides, thread.toolOverrides);
    // A captain's session has its own tools, so a change replaces the session like a tool switch.
    const toolsChanged = toolOverridesChanged || command.type === "thread.captain.set";
    const needsProviderState =
      toolsChanged ||
      command.type === "thread.runtime-mode.set" ||
      command.type === "thread.model-selection.set" ||
      command.type === "provider.switch" ||
      command.type === "thread.archive" ||
      command.type === "thread.settle" ||
      workspaceSessionsDetach;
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
    let providerSwitchPlan = null;
    if (command.type === "thread.model-selection.set" || command.type === "provider.switch") {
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
        yield* ensureProviderCanChange(command, thread);
        const projection = yield* loadProjectionForCommand(command, ["runs"], {
          runStatuses: ["preparing", "starting", "running", "waiting"],
        });
        if (projection.runs.some(isActiveRun)) {
          return yield* new OrchestratorProviderSelectionBusyError({
            commandId: command.commandId,
            threadId: command.threadId,
          });
        }
      }
      providerSwitchPlan = plan;
    }

    // Archive and settle stop idle background work; serialized commands prevent starts racing detach.
    // Settlement rejects active or blocked runs, except a captain's, which go on in their session.
    const detachSessionIds = new Set(
      command.type === "thread.archive" || (command.type === "thread.settle" && !captainAtWork)
        ? (providerContext?.providerSessions ?? []).map((session) => session.id)
        : workspaceSessionsDetach
          ? (providerContext?.providerSessions ?? []).map((session) => session.id)
          : command.type === "thread.runtime-mode.set"
            ? (providerContext?.providerSessions ?? [])
                .filter(
                  (session) => !session.capabilities.sessions.supportsRuntimeModeSwitchInSession,
                )
                .map((session) => session.id)
            : toolsChanged
              ? (providerContext?.providerSessions ?? []).map((session) => session.id)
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
      // Detaching ends a started turn, which may never report completion. Only a workspace
      // handoff (compare-and-set or continuation) ends its own caller's turn on purpose.
      const activeTurnBlocks =
        command.type === "thread.runtime-mode.set"
          ? "change the runtime mode"
          : command.type === "thread.metadata.update" &&
              command.expectedWorktreePath === undefined &&
              command.continuation === undefined
            ? "switch worktrees"
            : undefined;
      // A thread can keep another provider's idle session bound; only the active run's own matters.
      if (
        activeTurnBlocks !== undefined &&
        (yield* loadProjectionForCommand(command, ["runs"], {
          runStatuses: ["starting", "running"],
        })).runs.some(
          (run) =>
            (run.status === "starting" || run.status === "running") &&
            (command.type !== "thread.runtime-mode.set" ||
              liveSessions.some(
                (session) => session.providerInstanceId === run.providerInstanceId,
              )),
        )
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Thread ${command.threadId} has an active turn. Stop the current turn to ${activeTurnBlocks}.`,
        });
      }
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
              origin === "parent-move"
                ? `"${thread.title}" is still running background agents or commands. Wait for them to finish, or stop them, then try again.`
                : BACKGROUND_WORK_REFUSALS.sessionChange,
          });
        }
      }
    }

    const now = yield* DateTime.now;
    if (toolsChanged) {
      const projection = yield* loadProjectionForCommand(
        command,
        ["runs", "runtimeRequests"],
        UNFINISHED_WORK_RECORD_FILTER,
      );
      // A session's tools are fixed when it opens, and replacing it would end the run. A question a
      // captain left open holds no run, and closes with the role.
      const blocking =
        command.type === "thread.captain.set" && !command.captain
          ? {
              ...projection,
              runtimeRequests: projection.runtimeRequests.filter(
                (request) =>
                  request.kind !== "user_input" || request.responseCapability.type !== "message",
              ),
            }
          : projection;
      if (threadHasUnfinishedWork(blocking)) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause:
            command.type === "thread.captain.set"
              ? "Wait for the thread's current turn to finish, or stop it, then try again."
              : "Tools can change once the thread's current work finishes.",
        });
      }
    }
    let explicitResume = false;
    let workflowRetries = false;
    if (command.type === "thread.metadata.update" && command.limitRecovery != null) {
      const projection = yield* loadProjectionForCommand(
        command,
        ["runs", "runtimeRequests", "turnItems"],
        { turnItemTypes: ["error"] },
      );
      const run = usageLimitBlockedRun(projection.runs, projection.turnItems, null);
      const resetAt = usageLimitRecoveryResetAt(run, projection.runs, projection.turnItems);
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
        resetAt !== command.limitRecovery.resetAt ||
        projection.runtimeRequests.some((request) => request.status === "pending")
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "The provider limit changed before recovery could be configured.",
        });
      }
      const previous = thread.limitRecovery;
      if (command.limitRecovery.autoResume !== undefined && !command.automaticLimitRecovery) {
        explicitResume = command.limitRecovery.autoResume;
      } else if (previous?.autoResume === true) {
        // A refused retry keeps the choice; a limit with a later reset is a new one.
        const carries =
          (previous.runId === run.id && previous.resetAt === resetAt) ||
          (previous.runId === run.usageLimitContinuationOfRunId &&
            // An early try refused ahead of its reset still waits for the same one.
            (isRefusedContinuationRetry(run, resetAt) ||
              Math.abs(resetMs - Date.parse(previous.resetAt)) < SAME_RESET_MS));
        explicitResume = carries && explicitLimitResume(previous, projection.runs);
      }
      if (thread.lineage.workflowStep && command.automaticLimitRecovery && !explicitResume) {
        // The workflow owns the retry; a snooze is a separate preference.
        if (!command.limitRecovery.snooze && !previous?.autoResume) return;
        workflowRetries = true;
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
      const projection = yield* loadSnoozeRecords(command);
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
      const blocker = yield* snoozeBlocker(command, projection);
      if (blocker !== null) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Thread ${command.threadId} ${blocker} and cannot be snoozed.`,
        });
      }
      snoozedUntil = parsedSnoozedUntil.value;
    }
    let groupSnoozedUntil: DateTime.Utc | null = null;
    if (
      command.type === "thread.group.set" &&
      command.group !== null &&
      command.group.id !== thread.group?.id &&
      thread.archivedAt === null &&
      thread.pinnedAt == null &&
      thread.settledOverride !== "settled" &&
      thread.settledAt === null &&
      (thread.snoozedUntil == null || DateTime.isLessThanOrEqualTo(thread.snoozedUntil, now))
    ) {
      const wakeTime = yield* groupWakeTime(command, { groupId: command.group.id }, now);
      if (wakeTime !== null) {
        const projection = yield* loadSnoozeRecords(command);
        const shell = yield* projectionStore
          .getThreadShell(command.threadId)
          .pipe(mapDispatchError(command));
        // Unlike a snooze the user picks, a join never hides a card, a guest message or a failure.
        const needsUser =
          shell === null ||
          shell.pendingRuntimeRequest !== null ||
          (shell.pendingGuestMessageCount ?? 0) > 0 ||
          backgroundWorkNeedsUserAction(shell.pendingBackgroundTasks ?? []) ||
          shell.status === "failed";
        if (!needsUser && (yield* snoozeBlocker(command, projection)) === null) {
          groupSnoozedUntil = wakeTime;
        }
      }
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
      const latestResultAt = shell === null ? null : latestResultCompletedAt(shell);
      if (latestResultAt === null) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Thread ${command.threadId} has no completed run to mark unread.`,
        });
      }
      markUnreadVisitedAt = DateTime.subtract(latestResultAt, { milliseconds: 1 });
    }
    const updatedThread: OrchestrationV2AppThread = (() => {
      switch (command.type) {
        case "thread.archive":
          return {
            ...thread,
            archivedAt: now,
            titleRegeneration: null,
            guestShare: null,
            pullRequests: thread.pullRequests?.map((link) => withPullRequestWatch(link, undefined)),
            updatedAt: now,
          };
        case "thread.unarchive": {
          const recovery = thread.limitRecovery;
          // Reopening a thread long after its resume was due must not start the agent. A snooze
          // that outlasts the reset delays the resume until it ends.
          const stale =
            recovery?.autoResume === true &&
            DateTime.toEpochMillis(now) -
              Math.max(
                Date.parse(recovery.resetAt),
                thread.snoozedUntil == null ? 0 : DateTime.toEpochMillis(thread.snoozedUntil),
              ) >
              MAX_OVERDUE_ARM_MS;
          return {
            ...thread,
            archivedAt: null,
            ...(stale ? { limitRecovery: { ...recovery, autoResume: false } } : {}),
            updatedAt: now,
          };
        }
        case "thread.settle": {
          const wasPinned = thread.pinnedAt != null;
          const alreadySettled =
            thread.settledOverride === "settled" && thread.settledAt !== null && !wasPinned;
          return {
            ...thread,
            settledOverride: "settled",
            settledAt: alreadySettled ? thread.settledAt : (command.settledAt ?? now),
            lastResultAt: null,
            // Settled threads refuse recovery, so an armed resume would stay hidden until un-settled.
            limitRecovery: thread.limitRecovery
              ? { ...thread.limitRecovery, autoResume: false, snooze: false }
              : thread.limitRecovery,
            pullRequests: thread.pullRequests?.map((link) => withPullRequestWatch(link, undefined)),
            // A settled group origin keeps anchoring its group by its reopen time, unless a later
            // drag placed it instead: then the reopen time would lift the group above that drop.
            unsettledAt: thread.activeOrderKey == null ? (thread.unsettledAt ?? null) : null,
            pinnedAt: null,
            pinOrderKey: null,
            activeOrderKey: null,
            activeOrderAt: null,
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
            updatedAt: alreadyPinnedActive ? thread.updatedAt : now,
          };
        }
        case "thread.snooze": {
          // Re-snoozing acknowledges the latest wake even at the same time; commandId deduplicates retries.
          return {
            ...thread,
            snoozedUntil,
            limitRecovery: thread.limitRecovery ? { ...thread.limitRecovery, snooze: false } : null,
            snoozedAt: now,
            updatedAt: now,
          };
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
            snoozedUntil: null,
            snoozedAt: null,
            lastSnoozeWakeAt: thread.snoozedUntil == null ? thread.lastSnoozeWakeAt : now,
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
            activeOrderAt: now,
            updatedAt: thread.updatedAt,
          };
        }
        case "thread.tool-overrides.set":
          return { ...thread, toolOverrides: command.toolOverrides };
        case "thread.captain.set":
          return {
            ...thread,
            captain: command.captain ? { promotedAt: DateTime.formatIso(now) } : null,
            captainEndedAt: command.captain ? null : DateTime.formatIso(now),
            updatedAt: now,
          };
        case "thread.group.set":
          return groupSnoozedUntil === null
            ? { ...thread, group: command.group }
            : {
                ...thread,
                group: command.group,
                snoozedUntil: groupSnoozedUntil,
                limitRecovery: thread.limitRecovery
                  ? { ...thread.limitRecovery, snooze: false }
                  : null,
                snoozedAt: now,
                updatedAt: now,
              };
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
        case "thread.workspace.move":
          return {
            ...thread,
            projectId: command.projectId,
            worktreePath: command.worktreePath,
            ...(workspaceChanged ? { branch: null, branchPullRequest: null, updatedAt: now } : {}),
          };
        case "thread.metadata.update": {
          const previousRecovery =
            thread.limitRecovery?.runId === command.limitRecovery?.runId &&
            thread.limitRecovery?.resetAt === command.limitRecovery?.resetAt
              ? thread.limitRecovery
              : null;
          const limitRecovery =
            command.limitRecovery === undefined
              ? thread.limitRecovery
              : command.limitRecovery === null
                ? null
                : {
                    ...command.limitRecovery,
                    autoResume:
                      !workflowRetries &&
                      (command.limitRecovery.autoResume ??
                        previousRecovery?.autoResume ??
                        explicitResume),
                    explicitResume,
                    snooze: command.limitRecovery.snooze ?? previousRecovery?.snooze ?? false,
                    requestId: command.commandId,
                  };
          return {
            ...thread,
            ...(command.title === undefined ? {} : { title: command.title, titleRenamed: true }),
            ...(command.limitRecovery === undefined ? {} : { limitRecovery }),
            ...(command.limitRecovery !== undefined &&
            limitRecovery?.snooze === true &&
            Date.parse(limitRecovery.resetAt) > DateTime.toEpochMillis(now)
              ? {
                  snoozedUntil: DateTime.makeUnsafe(limitRecovery.resetAt),
                  // Recovery updates acknowledge the same stopped run; their timestamps must not trigger fresh failure wakes.
                  snoozedAt: now,
                }
              : command.limitRecovery !== undefined &&
                  thread.limitRecovery?.snooze &&
                  thread.snoozedUntil != null &&
                  DateTime.toEpochMillis(thread.snoozedUntil) ===
                    Date.parse(thread.limitRecovery.resetAt)
                ? { snoozedUntil: null, snoozedAt: null, lastSnoozeWakeAt: now }
                : {}),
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
        case "thread.pull-request.merge-settlement": {
          const settleOnMerge = { ...thread.settleOnMerge };
          const keys = command.pullRequests.map(threadPullRequestKeyOf);
          if (command.settleThread === null) {
            const stale = keys.filter((key) => settleOnMerge[key] === true);
            if (stale.length === 0) return thread;
            for (const key of stale) delete settleOnMerge[key];
          } else {
            for (const key of keys) settleOnMerge[key] = command.settleThread;
          }
          return { ...thread, settleOnMerge, updatedAt: now };
        }
        case "thread.pull-request.link":
        case "thread.pull-request.unlink":
        case "thread.pull-request-link.sync": {
          // A sync's url is the host's address for the link it names, not part of that key.
          const key = normalizeThreadPullRequestKey(
            command.type === "thread.pull-request-link.sync"
              ? { host: command.host, repository: command.repository, number: command.number }
              : command,
          );
          const links = threadPullRequestsOf(thread);
          const existing = links.find((link) => threadPullRequestKeysEqual(link, key));
          let pullRequests = links;
          if (command.type === "thread.pull-request.link") {
            const undismisses =
              existing?.source === "stack-dismissed" &&
              command.source !== "stack" &&
              command.source !== "stack-dismissed";
            if (existing && !undismisses) return thread;
            // A synced link carries the host's URL, whose path can give another key for the
            // same pull request (a forge served under a subpath).
            const url = canonicalizeGitCafePullRequestUrl(command.url);
            if (
              !existing &&
              links.some((link) => link.source !== "stack-dismissed" && link.url === url)
            )
              return thread;
            const link = existing
              ? {
                  ...existing,
                  source: command.source,
                  // Restoring a dismissed link links it anew; settlement and sync read linkedAt.
                  linkedAt: DateTime.formatIso(now),
                  url,
                  ...(command.repositoryWebUrl !== undefined && {
                    repositoryWebUrl: command.repositoryWebUrl,
                  }),
                }
              : {
                  ...key,
                  url,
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
            // Every unlinked PR leaves a tombstone so stack sync, tracked-repository discovery,
            // and the branch fallback do not bring it back. Snapshot and stack are cleared so
            // dismissed entries stay small and never surface stale state.
            const folded = foldDuplicatesInto(existing, links);
            pullRequests = folded.links.map((link) =>
              link !== folded.existing
                ? link
                : {
                    ...withPullRequestWatch(link, undefined),
                    source: "stack-dismissed" as const,
                    snapshot: null,
                    stack: null,
                    reviewTarget: undefined,
                  },
            );
          } else {
            if (!existing) return thread;
            const folded = foldDuplicatesInto(existing, links);
            pullRequests = folded.links.map((link) =>
              link === folded.existing
                ? {
                    ...link,
                    // An older spelling of the key (a Source companion) takes the canonical one.
                    host: key.host,
                    repository: key.repository,
                    ...(command.url !== undefined && {
                      url: canonicalizeGitCafePullRequestUrl(command.url),
                    }),
                    snapshot: command.snapshot,
                    stack: command.stack,
                  }
                : link,
            );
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
            return {
              ...thread,
              issues: links.filter((link) => !threadIssueKeysEqual(link, command)),
              updatedAt: now,
            };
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
          const pushedAt = command.afterPush ? DateTime.formatIso(now) : undefined;
          let changed = false;
          const pullRequests = linked.map((link) => {
            if (!link.watch || (!command.afterPush && link.watch.checksPending === undefined)) {
              return link;
            }
            changed = true;
            return { ...link, watch: withoutChecksAnswer(link.watch, pushedAt) };
          });
          return changed ? { ...thread, pullRequests } : thread;
        }
        case "thread.pull-request.watch":
        case "thread.pull-request-watch.sync": {
          const key = normalizeThreadPullRequestKey(command);
          const startedAt = DateTime.formatIso(now);
          const linked = threadPullRequestsOf(thread);
          const visible = (link: ThreadPullRequestLink) =>
            link.source !== "stack-dismissed" && threadPullRequestKeysEqual(link, key);
          const dismissed = linked.find((link) => threadPullRequestKeysEqual(link, key));
          const current = linked.find(visible);
          if (
            command.type === "thread.pull-request.watch" &&
            command.watching &&
            command.expectedEndedWatch !== undefined &&
            current !== undefined &&
            current.watch === undefined &&
            (current.endedWatch?.startedAt ?? null) !== command.expectedEndedWatch
          ) {
            return thread;
          }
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
                : withWatchOptions(
                    (existing.watch && { ...existing.watch, requestedAt: startedAt }) ?? {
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
                        failedAttemptIds: existing.endedWatch.failedAttemptIds,
                        passed: existing.endedWatch.passed,
                        passedChecks: existing.endedWatch.passedChecks,
                        conflicting: existing.endedWatch.conflicting,
                        rebaseRequired: existing.endedWatch.rebaseRequired,
                        reportedPreMergeFailures: existing.endedWatch.reportedPreMergeFailures,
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
                      // CI pending with no failure yet at the start may fail before the first
                      // read. A caller's fresh read beats the link's last sync; a finished-checks
                      // answer kept from the last watch may be an older head's.
                      ...((command.type === "thread.pull-request.watch" &&
                      command.checksPending !== undefined
                        ? command.checksPending
                        : existing.snapshot?.checksState === "pending" ||
                          existing.endedWatch?.checksPending === true) && { checksPending: true }),
                      // A caller that read the host says what it found; the clients' watch buttons
                      // only know the link's last sync.
                      ...(command.type === "thread.pull-request.watch" &&
                        (command.checksUnknown ??
                          (command.checksPending === undefined &&
                            existing.snapshot?.checksState == null)) && { checksUnknown: true }),
                      ...(existing.endedWatch?.checksAwaitedSince !== undefined && {
                        checksAwaitedSince: existing.endedWatch.checksAwaitedSince,
                      }),
                      ...(existing.endedWatch?.checksExpected && { checksExpected: true }),
                      // Hosts can stamp remarks to the second, so one made just after the start can
                      // carry an earlier time than the start itself.
                      remarksThrough: DateTime.formatIso(DateTime.startOf(now, "second")),
                      remarkIds: [],
                      wakes: 0,
                    },
                    command.until,
                    command.wakeOnBehind,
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
                  ? thread.titleRenamed === true
                    ? {}
                    : { titleRenamed: false }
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
        case "provider.switch":
          return {
            ...thread,
            providerInstanceId: command.modelSelection.instanceId,
            modelSelection: command.modelSelection,
            updatedAt: now,
          };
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
    if (
      command.type === "thread.pull-request-link.sync" ||
      command.type === "thread.pull-request-watch.sync"
    ) {
      if (updatedThread === thread) return;
      const link = threadPullRequestsOf(updatedThread).find((candidate) =>
        threadPullRequestKeysEqual(candidate, {
          host: command.host,
          repository: command.repository,
          number: command.number,
        }),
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
    if (
      (command.type === "thread.pull-request.watch" ||
        command.type === "thread.pull-request.merge-settlement") &&
      updatedThread === thread
    )
      return;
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
        // Like a tag, a group is organization and not activity. Older clients decode this event.
        case "thread.group.set":
          return "thread.tags-updated" as const;
        case "thread.captain.set":
        case "thread.tool-overrides.set":
          return "thread.tool-overrides-updated" as const;
        case "thread.mark-unread":
          return "thread.marked-unread" as const;
        case "thread.workspace.move":
        case "thread.metadata.update":
        case "thread.title.regeneration.complete":
          return "thread.metadata-updated" as const;
        case "thread.pull-request.merge-settlement":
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
    if (command.type === "thread.pull-request.watch" && command.watching) {
      yield* resumeQueuedPullRequestWakes(command, thread, updatedThread, now, events);
    }
    // Archiving ends the guest share, so its waiting files go too.
    yield* releaseGuestAttachments(command, thread.guestShare, updatedThread.guestShare, effects);

    if (command.type === "thread.captain.set") {
      yield* emit(
        events,
        command,
      )({
        type: "turn-item.updated",
        threadId: command.threadId,
        providerInstanceId: updatedThread.providerInstanceId,
        occurredAt: now,
        payload: captainRoleNotice(command, now),
      });
    }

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

    let abandonedEffects: Effect.Success<ReturnType<typeof dispatchRunInterrupt>>;
    if (command.type === "thread.archive" && archive) {
      const emitEvent = emit(events, command);
      const interruptedRuns = new Map<RunId, OrchestrationV2Run>();
      const interruptedTasks = new Map<NodeId, OrchestrationV2Subagent>();
      const liveRun = archive.runs.findLast(
        (run) => run.status === "starting" || run.status === "running",
      );
      if (liveRun !== undefined) {
        // Ends the run the way Stop does, ahead of the detach below: a detach alone leaves the
        // run active, and its plain interrupt does not reach a provider's background work.
        const interruptEvents = yield* Ref.make<Array<OrchestrationV2DomainEvent>>([]);
        const interruptEffects = yield* Ref.make<Array<PendingOrchestrationEffectV2>>([]);
        const interrupted = yield* Effect.exit(
          dispatchRunInterrupt(
            {
              type: "run.interrupt",
              commandId: command.commandId,
              threadId: command.threadId,
              runId: liveRun.id,
              reason: "Thread archived.",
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
          abandonedEffects = interrupted.value;
          for (const event of written) {
            if (event.type === "run.updated") interruptedRuns.set(event.payload.id, event.payload);
            if (event.type === "subagent.updated")
              interruptedTasks.set(event.payload.id, event.payload);
          }
        } else {
          yield* Effect.logWarning("thread.archive could not interrupt the running turn", {
            threadId: command.threadId,
            runId: liveRun.id,
            cause: interrupted.cause,
          });
        }
      }
      const runsToCancel = archive.runs.filter(
        (run) => run.status === "queued" || run.status === "preparing",
      );
      const cancelledRuns = new Map<RunId, OrchestrationV2Run>();
      for (const run of runsToCancel) {
        const cancelled = {
          ...run,
          status: "cancelled" as const,
          queuePosition: null,
          completedAt: now,
        };
        cancelledRuns.set(run.id, cancelled);
        yield* emitEvent({
          type: "run.updated",
          threadId: command.threadId,
          runId: run.id,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: cancelled,
        });
      }
      for (const run of runsToCancel) {
        if (run.status !== "preparing") continue;
        const preparationItem = archive.turnItems.find(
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
      for (const attempt of archive.attempts) {
        const run = cancelledRuns.get(attempt.runId);
        if (run === undefined || (attempt.status !== "pending" && attempt.status !== "running"))
          continue;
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
      for (const node of archive.nodes) {
        const run = node.runId === null ? undefined : cancelledRuns.get(node.runId);
        if (run === undefined || !isOrchestrationV2WorkActive(node.status)) continue;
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
      const pendingRequests = archive.runtimeRequests;
      if (pendingRequests.length > 0) {
        const pendingRequestIds = new Set(pendingRequests.map((request) => request.id));
        const pendingRequestNodeIds = new Set(pendingRequests.map((request) => request.nodeId));
        for (const request of pendingRequests) {
          yield* emitEvent({
            type: "runtime-request.updated",
            threadId: command.threadId,
            nodeId: request.nodeId,
            occurredAt: now,
            payload: {
              ...request,
              status: "cancelled",
              responseCapability: { type: "not_resumable", reason: "The thread was archived." },
              resolvedAt: now,
            },
          });
        }
        for (const node of archive.nodes.filter(
          (candidate) =>
            pendingRequestNodeIds.has(candidate.id) &&
            (candidate.runId === null || !cancelledRuns.has(candidate.runId)) &&
            isOrchestrationV2WorkActive(candidate.status),
        )) {
          yield* emitEvent({
            type: "node.updated",
            threadId: command.threadId,
            ...(node.runId === null ? {} : { runId: node.runId }),
            nodeId: node.id,
            occurredAt: now,
            payload: { ...node, status: "cancelled", completedAt: now },
          });
        }
        for (const item of archive.turnItems) {
          if (
            (item.type !== "approval_request" && item.type !== "user_input_request") ||
            !pendingRequestIds.has(item.requestId) ||
            !["pending", "running", "waiting"].includes(item.status)
          ) {
            continue;
          }
          yield* emitEvent({
            type: "turn-item.updated",
            threadId: command.threadId,
            ...(item.runId === null ? {} : { runId: item.runId }),
            ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
            occurredAt: now,
            payload: { ...item, status: "cancelled", completedAt: now, updatedAt: now },
          });
        }
      }
      // A moving or moved thread still owes its results to the copy that continues.
      if (!isMovingOrMoved(thread)) {
        // Disposal emits whole runs and tasks. Reuse what this command already wrote so it cannot
        // put a run back in the queue or undo the interrupt.
        const runs = yield* holdRunAwaitingCapture(archive.runs);
        yield* disposeAllDelegatedCompletionCohorts({
          command,
          events,
          projection: {
            runs: runs.map(
              (run) => cancelledRuns.get(run.id) ?? interruptedRuns.get(run.id) ?? run,
            ),
            subagents: archive.subagents.map((task) => interruptedTasks.get(task.id) ?? task),
          },
          now,
        });
      }
    }
    if (command.type === "thread.archive" || command.type === "thread.settle") {
      yield* closePendingLinkRequests({ command, events, threadId: command.threadId, now });
    }

    if (liveSessions.length > 0) {
      yield* Effect.forEach(
        liveSessions,
        (session) =>
          Effect.gen(function* () {
            // Delegates auto-settle as soon as the parent receives their result. Keep the
            // copy available until idle expiry, just as when releasing the finished task.
            if (
              origin === "auto-settle" &&
              isDelegatedAppThread(thread) &&
              !isProviderNativeSubagentThread(thread) &&
              (yield* backgroundCompactions.forFollowUp(session.id, thread.activeProviderThreadId))
            )
              return;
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
                      : workspaceSessionsDetach
                        ? "Workspace changed."
                        : command.type === "thread.runtime-mode.set"
                          ? "Runtime mode changed."
                          : toolsChanged
                            ? "Tools changed."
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
                      : workspaceSessionsDetach
                        ? "Workspace changed."
                        : command.type === "thread.runtime-mode.set"
                          ? "Runtime mode changed."
                          : toolsChanged
                            ? "Tools changed."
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
    return abandonedEffects;
  });

  const dispatchProviderSessionDetach = Effect.fn("orchestrationV2.dispatch.providerSessionDetach")(
    function* (
      command: Extract<OrchestrationV2Command, { readonly type: "provider-session.detach" }>,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
      effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
    ) {
      const projection = yield* projectionStore
        .getThreadRecords(command.threadId, ["providerSessions"])
        .pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
          ),
        );
      const session = projection.providerSessions.find(
        (candidate) => candidate.id === command.providerSessionId,
      );
      if (session === undefined) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Provider session ${command.providerSessionId} does not belong to thread ${command.threadId}.`,
        });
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
      .getThreadRecords(
        command.threadId,
        ["runs", "runtimeRequests"],
        UNFINISHED_WORK_RECORD_FILTER,
      )
      .pipe(
        Effect.mapError(
          (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
        ),
      );
    const thread = projection.thread;
    if (thread.deletedAt !== null) return yield* reject("is deleted.");
    if (thread.lineage.sideChat) return yield* reject("is a side chat and cannot change projects.");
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
      .getThreadRecords(
        command.sourceThreadId,
        ["runs", "checkpoints", "providerThreads", "providerTurns", "attempts"],
        {
          forkSource: { point: command.sourcePoint },
          checkpointIds:
            command.sourcePoint.type === "checkpoint" ? [command.sourcePoint.checkpointId] : [],
          ...(command.sideChat === true ? { includeLatestExecutedRun: true } : {}),
        },
      )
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
    const sourceRun = runForSourcePoint(sourceProjection, command.sourcePoint);
    const sourceDeleted = sourceProjection.thread.deletedAt !== null;
    // A live fork still shows its deleted source's responses, so they can be forked from there.
    if (
      sourceDeleted &&
      (command.sideChat === true ||
        sourceRun === null ||
        !(yield* projectionStore
          .isRunShownByLiveFork(command.sourceThreadId, sourceRun.id)
          .pipe(
            Effect.mapError(
              (cause) =>
                new OrchestratorProjectionError({ threadId: command.sourceThreadId, cause }),
            ),
          )))
    ) {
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
    // A fork the user sees as its own thread stays with its source's group, and an ungrouped
    // source joins a new one with it. A side chat does not, nor does a fork of a thread that is
    // deleted or listed under another, whose group may be stale. The source's lock is held here.
    const groupsFork =
      command.sideChat !== true &&
      !sourceDeleted &&
      canShareGroup(sourceProjection.thread) &&
      (yield* serverSettings.getSettings.pipe(Effect.orDie)).threadGroupsEnabled;
    const sourceGroup = sourceProjection.thread.group ?? undefined;
    const madeGroup =
      groupsFork && sourceGroup === undefined ? newGroupFor(sourceProjection.thread) : undefined;
    const group = groupsFork ? (sourceGroup ?? madeGroup) : undefined;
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
        ...(group === undefined ? {} : { group }),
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
    if (madeGroup !== undefined) {
      yield* emitEvent({
        type: "thread.tags-updated",
        threadId: sourceProjection.thread.id,
        providerInstanceId: sourceProjection.thread.providerInstanceId,
        occurredAt: now,
        payload: { ...sourceProjection.thread, group: madeGroup },
      });
    }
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

  // A message no provider turn can accept is refused before it is stored, so its sender can shorten it.
  const ensureWithinTurnInputLimit = Effect.fn("Orchestrator.ensureWithinTurnInputLimit")(
    function* (
      command: Extract<
        OrchestrationV2Command,
        { readonly type: "message.dispatch" | "queued-message.promote-to-steer" }
      >,
      text: string,
    ) {
      const length = expandAssistantCitationsForProvider(text).length;
      if (length > PROVIDER_SEND_TURN_MAX_INPUT_CHARS) {
        return yield* new OrchestratorCommandRejectedError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Message exceeds ${PROVIDER_SEND_TURN_MAX_INPUT_CHARS.toLocaleString("en-US")} characters after expanding quotes (it has ${length.toLocaleString("en-US")}). Shorten it and try again.`,
        });
      }
    },
  );

  const ensureSteeringMessage = Effect.fn("Orchestrator.ensureSteeringMessage")(function* (
    command: Extract<
      OrchestrationV2Command,
      { readonly type: "message.dispatch" | "queued-message.promote-to-steer" }
    >,
    message: Pick<OrchestrationV2ConversationMessage, "text" | "attachments" | "context">,
  ) {
    yield* ensureWithinTurnInputLimit(command, message.text);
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

  const dismissPendingSecretRequests = Effect.fn("Orchestrator.dismissPendingSecretRequests")(
    function* (input: {
      readonly command: Extract<
        OrchestrationV2Command,
        { readonly type: "message.dispatch" | "queued-message.promote-to-steer" | "run.interrupt" }
      >;
      readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
      readonly run: OrchestrationV2Run;
      readonly now: DateTime.Utc;
    }) {
      const pending = yield* projectionStore
        .getThreadRecords(input.command.threadId, ["turnItems"], {
          turnItemTypes: ["secret_request"],
          turnItemRunId: input.run.id,
          turnItemStatuses: ["waiting"],
        })
        .pipe(mapDispatchError(input.command));
      const emitEvent = emit(input.events, input.command);
      for (const item of pending.turnItems) {
        if (item.type !== "secret_request" || item.secretStatus !== "pending") continue;
        yield* emitEvent({
          type: "turn-item.updated",
          threadId: input.command.threadId,
          runId: input.run.id,
          ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
          providerInstanceId: input.run.providerInstanceId,
          occurredAt: input.now,
          payload: {
            ...item,
            status: "cancelled",
            secretStatus: "cancelled",
            completedAt: input.now,
            updatedAt: input.now,
          },
        });
      }
    },
  );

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
      | "runtimeRequests"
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
    readonly askingProviderThreadId?: OrchestrationV2ConversationMessage["askingProviderThreadId"];
    readonly notification?: OrchestrationV2ConversationMessage["notification"];
    readonly forceRestart: boolean;
    readonly stopRuledOut?: boolean;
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
    if (
      input.stopRuledOut !== true &&
      (yield* stopReachedRun(input.command, input.command.threadId, targetRun.id))
    ) {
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
          ...(input.askingProviderThreadId === undefined
            ? {}
            : { askingProviderThreadId: input.askingProviderThreadId }),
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
        const awaitingReceipt =
          messageInput.providerTurnId !== null &&
          (isLaunchCompletion(message)
            ? session.reportsSteerAcceptance || session.reportsLaunchNoticeReads
            : session.reportsSteerAcceptance && message.notification === undefined);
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
          status: awaitingReceipt ? "pending" : "completed",
          title: null,
          startedAt: now,
          completedAt: awaitingReceipt ? null : now,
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
      // An agent's steer never reaches a live question the turn waits on; queued promotions still steer.
      if (input.command.type === "message.dispatch" && input.creationSource === "mcp") {
        const requestIds = liveQuestionRequestIds({
          runtimeRequests: input.projection.runtimeRequests,
          providerTurns: [providerTurn],
        });
        if (requestIds.length > 0) {
          return yield* new OrchestratorSteerBlockedByQuestionError({
            commandId: input.command.commandId,
            threadId: input.command.threadId,
            requestIds,
          });
        }
      }
      const instanceChanged =
        input.projection.thread.providerInstanceId !== input.modelSelection.instanceId;
      // Only a user's steer carries the picker's selection; the adapter applies it to the live turn.
      const steerCarriesSelection =
        input.delegatedCompletion === undefined && input.notification === undefined;
      if (
        steerCarriesSelection &&
        (instanceChanged ||
          !modelSelectionsEqual(input.projection.thread.modelSelection, input.modelSelection))
      ) {
        yield* emitEvent({
          type: instanceChanged ? "thread.provider-switched" : "thread.model-selection-updated",
          threadId: input.command.threadId,
          providerInstanceId: input.modelSelection.instanceId,
          occurredAt: now,
          payload: {
            ...input.projection.thread,
            providerInstanceId: input.modelSelection.instanceId,
            modelSelection: input.modelSelection,
            updatedAt: now,
          },
        });
      }
      // User steers unblock a waiting `request_secret` call; background wakes and scheduled runs leave the card open.
      if (
        steerCarriesSelection &&
        input.createdBy === "user" &&
        input.scheduledTaskId === undefined
      ) {
        yield* dismissPendingSecretRequests({
          command: input.command,
          events: input.events,
          run: targetRun,
          now,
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
    const currentRootNode = yield* readRootNode(
      input.command.threadId,
      rootNodeId,
      input.projection.nodes,
    );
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
          readonly handoffProviderThread?: OrchestrationV2ProviderThread;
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
      const existingTargetProviderThread = rootProviderThreadsForProvider(
        input.projection,
        input.modelSelection.instanceId,
        yield* readProviderThreadsRetiredByCompaction(input.projection),
      ).find((candidate) => candidate.id !== providerThread.id);
      const targetProviderSessionId =
        existingTargetProviderThread?.providerSessionId ??
        (yield* mapDispatchError(input.command)(
          providerSessionIdFor({
            adapter: targetAdapter,
            providerInstanceId: input.modelSelection.instanceId,
            threadId: input.command.threadId,
          }),
        ));
      const targetProviderThreadBase: OrchestrationV2ProviderThread =
        existingTargetProviderThread === undefined
          ? {
              id: idAllocator.derive.pendingProviderThread({
                driver: targetAdapter.driver,
                attemptId: nextAttemptId,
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
      const contextBoundary = contextBoundaryOrdinal(input.projection);
      const localItems = yield* readBoundedHandoffItems(
        input.command.threadId,
        contextBoundary === 0
          ? undefined
          : input.projection.runs
              .filter((run) => run.ordinal >= contextBoundary)
              .map((run) => run.id),
      );
      restartHandoff = yield* contextHandoffService
        .prepareProviderHandoff({
          threadId: input.command.threadId,
          targetRunId: targetRun.id,
          transferId,
          fromProviderThreadIds: [providerThread.id],
          toProviderThreadId: targetProviderThreadBase.id,
          fromProviderInstanceId: targetRun.providerInstanceId,
          toProviderInstanceId: input.modelSelection.instanceId,
          coveredRunOrdinals: { from: Math.max(1, contextBoundary), to: targetRun.ordinal },
          strategy: "full_thread_summary",
          items:
            contextBoundary === 0 &&
            targetProviderThreadBase.nativeThreadRef === null &&
            input.projection.thread.forkedFrom?.type === "run"
              ? [...(yield* readInheritedItems(input.projection.thread)), ...localItems]
              : localItems,
          runs: input.projection.runs,
          createdAt: now,
        })
        .pipe(mapDispatchError(input.command));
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
        // The projection names the replacement by the time the old session detaches.
        ...(canResumeAcrossInstances ? { handoffProviderThread: providerThread } : {}),
      };
    }
    const checkpointCwd = yield* resolveCheckpointCwd(
      input.projection.thread,
      input.modelSelection,
    ).pipe(mapDispatchError(input.command));
    const checkpointScope = yield* checkpointService
      .prepareRootRunScope({
        threadId: input.command.threadId,
        runId: targetRun.id,
        rootNodeId: nextRootNodeId,
        providerThreadId: restartProviderThread.id,
        cwd: checkpointCwd ?? input.projection.thread.worktreePath ?? session.providerSession.cwd,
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
      reason: "steering_restart",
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
    if (selectionChanged) {
      yield* emitEvent({
        type: providerInstanceChanged
          ? "thread.provider-switched"
          : "thread.model-selection-updated",
        threadId: input.command.threadId,
        providerInstanceId: input.modelSelection.instanceId,
        occurredAt: now,
        payload: {
          ...input.projection.thread,
          providerInstanceId: input.modelSelection.instanceId,
          modelSelection: input.modelSelection,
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
          fromModelSelections: handoffSourceModelSelections(coveredRuns),
          toModel: input.modelSelection.model,
          strategy: restartHandoff.strategy,
          summary: restartHandoff.summaryText,
        },
      });
    }
    yield* dismissPendingSecretRequests({
      command: input.command,
      events: input.events,
      run: targetRun,
      now,
    });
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
          ...(restartSessionTransition === null
            ? {}
            : { sessionTransition: restartSessionTransition }),
        },
      } satisfies PendingOrchestrationEffectV2,
    ]);
  });

  // Providers own native subagent conversations; messages cannot target them, and adapters ask questions on the parent.
  const refuseNativeSubagentMessage = Effect.fnUntraced(function* (
    command: Pick<OrchestrationV2Command, "commandId"> & { readonly threadId: ThreadId },
  ) {
    const thread = yield* projectionStore
      .getThread(command.threadId)
      .pipe(
        Effect.mapError(
          (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
        ),
      );
    if (isProviderNativeSubagentThread(thread)) {
      return yield* new OrchestratorSubagentThreadReadOnlyError({
        commandId: command.commandId,
        threadId: command.threadId,
      });
    }
    return thread;
  });

  const refuseMovedThread = Effect.fnUntraced(function* (
    command: { readonly commandId: CommandId; readonly threadId: ThreadId },
    handoff: OrchestrationV2ThreadProjection["thread"]["handoff"],
  ) {
    if (handoff?.state === "departing" || handoff?.state === "departed") {
      return yield* new OrchestratorThreadMovedError({
        commandId: command.commandId,
        threadId: command.threadId,
        label: handoff.label,
        state: handoff.state,
      });
    }
  });

  /** The run a restart continuation reports for: one that started the lost work its source awaited. */
  const lostWorkOwner = Effect.fnUntraced(function* (
    source: OrchestrationV2Run,
    providerTurns: OrchestrationV2ThreadProjection["providerTurns"],
  ) {
    // A source cut mid-turn still owes its own report.
    if (!isRestartNoteSource(source, providerTurns)) return source;
    const runIds = otherLostWorkOwners(source);
    if (runIds.length === 0) return source;
    // The dispatch projection can omit older completed runs.
    const { runs } = yield* projectionStore.getThreadRecords(source.threadId, ["runs"], { runIds });
    return runs.toSorted((a, b) => b.ordinal - a.ordinal)[0] ?? source;
  });

  /**
   * Whether another run owes the cut run's result, so an answer joins it: a restart continuation,
   * or a live run that an earlier answer started. A continuation that is only pending does not
   * count, as the answer's run supersedes it.
   */
  const cutRunIsCarriedOn = Effect.fn("Orchestrator.cutRunIsCarriedOn")(function* (
    recentRuns: ReadonlyArray<OrchestrationV2Run>,
    cut: OrchestrationV2Run,
  ) {
    const { runs, turnItems } = yield* projectionStore.getThreadRecords(
      cut.threadId,
      ["runs", "turnItems"],
      {
        runIds: [cut.id],
        includeRestartContinuations: true,
        turnItemRunIds: [cut.id],
        turnItemTypes: ["user_input_request"],
        turnItemStatuses: ["completed"],
      },
    );
    if (runs.some((run) => run.restartContinuationOfRunId === cut.id)) return true;
    const answerIds = new Set<string>(
      turnItems.flatMap((item) =>
        item.type === "user_input_request" ? [`async-answer:${item.requestId}`] : [],
      ),
    );
    return recentRuns.some((run) => {
      if (run.outputSchema === undefined || !answerIds.has(run.userMessageId)) return false;
      const latest = latestRestartContinuation(recentRuns, run);
      return latest.status === "queued" || isActiveRun(latest);
    });
  });

  const dispatchMessage = Effect.fn("Orchestrator.dispatchMessage")(function* (
    command: Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
    options?: {
      readonly preserveQueueHold?: boolean;
      /** The message creates its thread, which may start snoozed with its group. */
      readonly createsThread?: boolean;
      readonly askingProviderThreadId?: ProviderThreadId | undefined;
      /** The run that asked the question this message answers. */
      readonly answeredRunId?: RunId | undefined;
    },
  ) {
    yield* ensureWithinTurnInputLimit(command, command.text);
    const keepRunIds = [
      command.manualContinuationOfRunId,
      command.restartContinuationOfRunId,
      command.usageLimitContinuationOfRunId,
      command.steerFollowUpOfRunId,
      command.delegatedCompletion?.parentRunId,
      ...(command.dispatchMode.type === "steer_active" ||
      command.dispatchMode.type === "restart_active"
        ? [command.dispatchMode.targetRunId]
        : []),
    ].flatMap((runId) => (runId === undefined ? [] : [runId]));
    // The timer's busy check looks for a delegated result's message under any old run.
    const readsWholeThread = command.idleCompaction === "beforeCacheExpires";
    let projection = yield* getProjectionWithPendingEvents(
      command.threadId,
      events,
      readsWholeThread
        ? undefined
        : {
            keepRunIds,
            keepMessageId: command.messageId,
            omitOlderCompletedRuns: "dispatch",
          },
    );
    // An answer declined as a steer comes back as a follow-up of its stored message.
    const askedOn =
      options?.askingProviderThreadId ??
      (command.steerFollowUpOfRunId === undefined
        ? undefined
        : projection.messages.find((message) => message.id === command.messageId)
            ?.askingProviderThreadId);
    const askingSession = askingScheduledSession(projection, askedOn);
    const askingProviderThreadId = askingSession?.id;
    const launchNotice = isLaunchCompletion(command);
    let stoppedFollowUp = false;
    if (command.steerFollowUpOfRunId !== undefined) {
      const source = projection.runs.find((run) => run.id === command.steerFollowUpOfRunId);
      stoppedFollowUp =
        source !== undefined && (yield* stopReachedRun(command, command.threadId, source.id));
      if (
        source === undefined ||
        command.dispatchMode.type !== "queue_after_active" ||
        !projection.messages.some(
          (message) => message.id === command.messageId && message.runId === source.id,
        ) ||
        projection.thread.archivedAt !== null ||
        projection.thread.deletedAt !== null ||
        (stoppedFollowUp && !launchNotice)
      ) {
        if (source !== undefined && stoppedFollowUp && !launchNotice) {
          const steer = yield* sentSteer(command.threadId, command.messageId).pipe(
            mapDispatchError(command),
          );
          if (steer?.runId === source.id) {
            yield* Effect.forEach(
              stoppedSteerEvents(source, steer, yield* DateTime.now),
              emit(events, command),
              { discard: true },
            );
          }
        }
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
    const destination = command.modelSelection ?? projection.thread.modelSelection;
    const queuedDestination =
      command.modelSelection === undefined ? queueTailModelSelection(projection) : destination;
    // The client chose this /compact from its own copy of the thread, which can be behind while
    // it syncs. The message it sends next goes out as it is. A /compact retried after a restart
    // already passed this check, and that message now waits behind it.
    if (
      command.restartContinuationOfRunId === undefined &&
      command.idleCompaction === "onReturn" &&
      isStaleReturnCompaction(projection, DateTime.toEpochMillis(yield* DateTime.now))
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
    // A provider switch or a steer changing models can create a new native thread.
    // Its handoff reaches back to the last delivery on that thread.
    if (
      !readsWholeThread &&
      (projection.contextTransfers.some(
        (transfer) =>
          transfer.targetThreadId === command.threadId &&
          (transfer.type === "fork" || transfer.type === "merge_back"),
      ) ||
        [
          askingSession ??
            dispatchProviderThread(projection, command, command.freshContext === true),
          projection.providerThreads.find(
            (candidate) => candidate.id === projection.thread.activeProviderThreadId,
          ),
        ].some(
          (provider) =>
            provider !== undefined &&
            (provider.providerInstanceId !== destination.instanceId ||
              provider.providerInstanceId !== queuedDestination.instanceId),
        ) ||
        (command.notification === undefined &&
          command.delegatedCompletion === undefined &&
          projection.runs.some(
            (run) => isActiveRun(run) && !modelSelectionsEqual(run.modelSelection, destination),
          )))
    ) {
      projection = yield* getProjectionWithPendingEvents(command.threadId, events);
    }
    if (command.manualContinuationOfRunId !== undefined) {
      const source = projection.runs.find((run) => run.id === command.manualContinuationOfRunId);
      const failure = latestRootProviderFailure(source ?? null, projection.turnItems);
      if (
        command.dispatchMode.type !== "start_immediately" ||
        source === undefined ||
        (source.status !== "interrupted" &&
          failure?.class !== "usage_limit" &&
          failure?.code !== WORKSPACE_MISSING_ERROR_CODE) ||
        latestExecutedRun(projection.runs)?.id !== source.id ||
        projection.thread.archivedAt !== null ||
        projection.thread.deletedAt !== null ||
        projection.runtimeRequests.some((request) => request.status === "pending")
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "This thread can no longer be resumed from that run.",
        });
      }
    }
    if (command.usageLimitContinuationOfRunId !== undefined) {
      const run = usageLimitBlockedRun(projection.runs, projection.turnItems, null);
      const recovery = projection.thread.limitRecovery;
      const now = yield* DateTime.now;
      if (
        run?.id !== command.usageLimitContinuationOfRunId ||
        threadShellFromProjection(projection).lastErrorClass !== "usage_limit" ||
        !recovery?.autoResume ||
        recovery.requestId !== command.usageLimitRecoveryRequestId ||
        recovery.runId !== run.id ||
        recovery.resetAt !==
          usageLimitRecoveryResetAt(run, projection.runs, projection.turnItems) ||
        projection.thread.archivedAt !== null ||
        projection.thread.deletedAt !== null ||
        projection.thread.settledOverride === "settled" ||
        projection.thread.providerInstanceId !== run.providerInstanceId ||
        projection.runtimeRequests.some((request) => request.status === "pending") ||
        (!recovery.snooze &&
          projection.thread.snoozedUntil != null &&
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
            (projection.thread.archivedAt !== null ||
              projection.thread.providerInstanceId !== run?.providerInstanceId ||
              projection.runtimeRequests.some((request) => request.status === "pending") ||
              (projection.thread.snoozedUntil != null &&
                DateTime.toEpochMillis(projection.thread.snoozedUntil) >
                  DateTime.toEpochMillis(now)))
              ? { limitRecovery: { ...recovery, requestId: command.commandId } }
              : {}),
          },
        });
        return;
      }
      if (!explicitLimitResume(recovery, projection.runs)) {
        // A parent may close between scheduling the retry and dispatching it.
        let owner = projection.thread;
        const visited = new Set<ThreadId>();
        let abandoned = owner.lineage.workflowStep === true;
        while (
          !abandoned &&
          owner.lineage.relationshipToParent === "subagent" &&
          owner.lineage.parentThreadId !== null &&
          !visited.has(owner.id)
        ) {
          visited.add(owner.id);
          const parent = yield* findThread(owner.lineage.parentThreadId);
          if (!parent) break;
          owner = parent;
          abandoned =
            parent.settledOverride === "settled" ||
            parent.archivedAt != null ||
            parent.deletedAt != null;
        }
        if (abandoned) {
          yield* emit(
            events,
            command,
          )({
            type: "thread.metadata-updated",
            threadId: command.threadId,
            occurredAt: now,
            payload: {
              ...projection.thread,
              limitRecovery: { ...recovery, autoResume: false, snooze: false },
              updatedAt: now,
            },
          });
          return;
        }
      }
    }

    if (command.restartContinuationOfRunId !== undefined) {
      const source = projection.runs.find((run) => run.id === command.restartContinuationOfRunId);
      const now = yield* DateTime.now;
      if (
        !source ||
        !(
          isRestartContinuationSource(source, projection.providerTurns) ||
          continuationFailedBeforePrompt(source, projection.providerTurns)
        ) ||
        projection.thread.providerInstanceId !== source.providerInstanceId ||
        projection.runs.some(
          (run) =>
            run.id !== source.id &&
            run.status !== "queued" &&
            !cancelledBeforeStart(run) &&
            runRanAfter(run, source),
        ) ||
        restartContinuationBlockReason(
          {
            ...projection,
            // readCommandProjection omits secret_request items, so read this source run's directly.
            turnItems: (yield* projectionStore
              .getThreadRecords(command.threadId, ["turnItems"], {
                turnItemTypes: ["secret_request"],
                turnItemRunId: source.id,
              })
              .pipe(mapDispatchError(command))).turnItems,
          },
          source,
          now,
          isRestartNoteSource(source, projection.providerTurns),
        ) !== undefined ||
        (yield* stopReachedRun(command, command.threadId, source.id)) ||
        (yield* stopReachedRun(
          command,
          command.threadId,
          (yield* lostWorkOwner(source, projection.providerTurns).pipe(mapDispatchError(command)))
            .id,
        ))
      ) {
        // Preserve the current row so stale automatic deliveries receive an
        // accepted receipt without changing work or repeatedly retrying.
        yield* emit(
          events,
          command,
        )({
          type: "thread.metadata-updated",
          threadId: command.threadId,
          occurredAt: now,
          payload: projection.thread,
        });
        return;
      }
    }

    // Eligibility came from an earlier snapshot, so a Snooze, Settle, selection change, cache expiry
    // or new work since then drops the /compact. After a fresh-session schedule run it would
    // continue the thread's conversation instead: a cold session, or a handoff to an empty one.
    // A restarted /compact has its own check in continueRestartedRun.
    if (
      command.restartContinuationOfRunId === undefined &&
      command.idleCompaction === "beforeCacheExpires" &&
      (idleCompactionWindow(projection, DateTime.toEpochMillis(yield* DateTime.now)) === null ||
        conversationProviderThread(projection)?.id !== projection.thread.activeProviderThreadId ||
        projection.runs.some(
          (run) =>
            run.status === "queued" ||
            isActiveRun(run) ||
            (run.delegatedCompletion?.disposition === "open" &&
              run.delegatedCompletion.delivery !== null &&
              !projection.messages.some(
                (message) => message.id === run.delegatedCompletion?.delivery?.messageId,
              )),
        ))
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

    if (projection.thread.deletedAt !== null || projection.thread.archivedAt !== null) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause:
          projection.thread.deletedAt !== null
            ? `Thread ${command.threadId} is deleted.`
            : `Thread ${command.threadId} is archived.`,
      });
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
    const threadBeforeRun = yield* threadWithLastResult(projection, command);
    if (threadBeforeRun !== projection.thread) {
      const event = yield* emit(
        events,
        command,
      )({
        type: "thread.metadata-updated",
        threadId: command.threadId,
        providerInstanceId: threadBeforeRun.providerInstanceId,
        occurredAt: yield* DateTime.now,
        payload: threadBeforeRun,
      });
      projection = applyToProjection(projection, event);
    }

    // Ordinary steers follow their target. A delegated wake belongs to the task that
    // spawned the work, which delegatedTaskRuns traces through its delivery message.
    const taskSourceRunId =
      command.restartContinuationOfRunId ??
      (command.delegatedCompletion === undefined ? command.steerFollowUpOfRunId : undefined);
    const taskSourceRun = projection.runs.find((run) =>
      taskSourceRunId === undefined
        ? command.senderThreadId === command.threadId && isActiveRun(run)
        : run.id === taskSourceRunId,
    );
    const taskOwnerRun =
      command.restartContinuationOfRunId === undefined || taskSourceRun === undefined
        ? taskSourceRun
        : yield* lostWorkOwner(taskSourceRun, projection.providerTurns).pipe(
            mapDispatchError(command),
          );
    const continuedTaskId = taskOwnerRun?.delegatedTaskId;

    // Queuing a result cannot reopen a settled thread or replace the run a resume targets.
    // Nothing would release any other result, and its limit may have lifted early.
    // A settled captain hears its results without reopening.
    const limited =
      command.delegatedCompletion !== undefined &&
      pendingMergeBackTransfersForThread(projection).length === 0
        ? usageLimitBlockedRun(projection.runs, projection.turnItems, null)
        : null;
    const limitedRun =
      limited &&
      limited.providerInstanceId ===
        (command.modelSelection ?? projection.thread.modelSelection).instanceId &&
      ((projection.thread.settledOverride === "settled" && projection.thread.captain == null) ||
        (yield* resumesAfterUsageLimit(command.threadId, limited.id).pipe(
          mapDispatchError(command),
        )))
        ? limited
        : undefined;
    // A captain works out of sight, so only the user's own message reopens a settled one here.
    // CaptainReplyReactor reopens it once it has something for the user.
    const settledCaptainWake =
      projection.thread.captain != null &&
      projection.thread.settledOverride === "settled" &&
      (command.createdBy !== "user" ||
        command.scheduledTaskId !== undefined ||
        // Sent before the captain was settled; its turn ended before it could read it.
        command.steerFollowUpOfRunId !== undefined);
    // Idle compaction gives the agent no turn in which to keep its thread open again.
    if (
      projection.thread.settledOverride !== null &&
      !settledCaptainWake &&
      limitedRun === undefined &&
      command.idleCompaction !== "beforeCacheExpires"
    ) {
      const now = yield* DateTime.now;
      const thread: OrchestrationV2AppThread = {
        ...projection.thread,
        settledOverride: null,
        settledAt: null,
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
      options?.createsThread === true ||
      command.restartContinuationOfRunId !== undefined ||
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
    // The recent runs can hold only a `/compact` while an older prompt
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
      !hasTitleSetBeforeFirstMessage(projection.thread, command.titleSeed) &&
      !(yield* projectionStore.hasMessages(command.threadId).pipe(mapDispatchError(command)));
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
    let modelSelection = command.modelSelection ?? projection.thread.modelSelection;
    // Native goal commands must not steer an existing turn.
    const goalCommand = yield* goalCommandFor(command, command, modelSelection.instanceId);
    if (goalCommand !== null) yield* refuseCaptainGoal(command, projection.thread, goalCommand);
    const sentByUserFromClient =
      command.steerFollowUpOfRunId === undefined && isDirectUserMessage(command);
    // A client can queue during setup or still see an idle thread when a captain starts.
    // Both are ordinary sends unless the caller explicitly requested a separate turn.
    const deliveryIntent =
      goalCommand === null &&
      projection.thread.captain != null &&
      command.createdBy === "user" &&
      command.explicitQueue !== true &&
      (command.dispatchMode.type === "queue_after_active" ||
        (command.dispatchMode.type === "start_immediately" &&
          command.deliveryIntent === undefined &&
          sentByUserFromClient &&
          !automaticWake &&
          command.manualContinuationOfRunId === undefined))
        ? ("auto" as const)
        : command.deliveryIntent;
    // Defer delivery until the provider can take input, keeping auto's Stop and ordering checks.
    const captainMessage =
      projection.thread.captain != null &&
      deliveryIntent === "auto" &&
      (sentByUserFromClient ||
        command.senderThreadId !== undefined ||
        command.linkedSender !== undefined);
    let deferCaptainMessage = false;
    if (captainMessage) {
      const active = projection.runs.findLast(isActiveRun);
      if (
        active !== undefined &&
        active.status !== "waiting" &&
        !projection.providerTurns.some(
          (turn) => turn.runAttemptId === active.activeAttemptId && turn.status !== "pending",
        )
      ) {
        const turns =
          providerTurnCapabilities(projection, active) ??
          (yield* providerAdapters.get(active.providerInstanceId).pipe(
            Effect.flatMap((adapter) => adapter.getCapabilities()),
            mapDispatchError(command),
          )).turns;
        deferCaptainMessage = turns.supportsActiveSteering;
      }
    }
    const dispatchIntent = deferCaptainMessage ? "steer" : deliveryIntent;
    // A goal command keeps the run it was sent at; the goal handling below queues it.
    let dispatchMode =
      goalCommand === null
        ? resolveMessageDispatch(projection, {
            ...command,
            ...(dispatchIntent === undefined ? {} : { deliveryIntent: dispatchIntent }),
          })
        : resolveMessageDispatchIntent(projection, command.dispatchMode, command.deliveryIntent);
    if (dispatchMode.type === "steer_active" && askingProviderThreadId !== undefined) {
      const targetRunId = dispatchMode.targetRunId;
      // A turn on another session cannot take the answer, so it waits for its own turn.
      if (
        projection.runs.find((run) => run.id === targetRunId)?.providerThreadId !==
        askingProviderThreadId
      ) {
        dispatchMode = { type: "queue_after_active" };
      }
    }
    if (dispatchMode.type === "steer_active" || dispatchMode.type === "restart_active") {
      const targetRunId = dispatchMode.targetRunId;
      const target = projection.runs.find((run) => run.id === targetRunId);
      const turn = latestProviderTurnForAttempt(
        projection.providerTurns.filter((candidate) => candidate.nodeId === target?.rootNodeId),
        target?.activeAttemptId,
      );
      // The client may still show a running turn while its completion is being
      // projected. Preserve the submission as a new turn when steering is too late.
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
    // Stop leaves the run reading as running until its provider stops. A plain send, user
    // composer steer or async answer in that window queues behind the stopped queue, or the
    // agent never receives it. Like any user send it releases the hold, except an answer.
    // Target-run and agent steers still fail below.
    let runWithoutStop: RunId | undefined;
    if (
      (deliveryIntent === "auto" ||
        options?.preserveQueueHold ||
        (command.deliveryIntent === "steer" &&
          command.dispatchMode.type !== "steer_active" &&
          sentByUserFromClient)) &&
      (dispatchMode.type === "steer_active" || dispatchMode.type === "restart_active")
    ) {
      if (yield* stopReachedRun(command, command.threadId, dispatchMode.targetRunId)) {
        dispatchMode = { type: "queue_after_active" };
      } else {
        runWithoutStop = dispatchMode.targetRunId;
      }
    }
    // The provider can be running before its startup messages drain. Join that batch
    // in order. A message waiting for its own turn still blocks its sender below.
    const captainTurn =
      captainMessage && dispatchMode.type === "steer_active" ? dispatchMode.targetRunId : undefined;
    const joinsCaptainTurn = (run: OrchestrationV2Run) =>
      captainTurn !== undefined &&
      run.status === "queued" &&
      run.steerWhenReadyRunId === captainTurn;
    if (captainTurn !== undefined && projection.runs.some(joinsCaptainTurn)) {
      deferCaptainMessage = true;
    }
    // An agent's automatic send must not overtake its own earlier message still queued
    // (e.g. behind /compact), or the agent receives them out of send order. A message it
    // explicitly queued as a later turn is no such barrier until it has waited too long:
    // then no agent's auto send steers, so steady steers cannot keep the active run alive.
    if (
      command.deliveryIntent === "auto" &&
      command.createdBy === "agent" &&
      (dispatchMode.type === "steer_active" || dispatchMode.type === "restart_active")
    ) {
      const pendingRuns = projection.runs.filter(
        (run) => run.status === "queued" && run.queueHeld !== true,
      );
      const now = DateTime.toEpochMillis(yield* DateTime.now);
      const queuedRuns = pendingRuns.filter(
        (run) => run.explicitQueue !== true && !joinsCaptainTurn(run),
      );
      if (
        pendingRuns.some(
          (run) =>
            run.steerWhenReadyRunId === undefined &&
            now - DateTime.toEpochMillis(run.requestedAt) >= QUEUED_TURN_STEER_WINDOW_MS,
        )
      ) {
        dispatchMode = { type: "queue_after_active" };
      } else if (queuedRuns.length > 0) {
        const queuedMessages = yield* projectionStore
          .getMessagesById(
            command.threadId,
            queuedRuns.map((run) => run.userMessageId),
          )
          .pipe(mapDispatchError(command));
        if ([...queuedMessages.values()].some((message) => fromSameAgent(message, command))) {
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
    // A scheduled steer-or-start send never stops, restarts or skips the turn it would join.
    // Decided under the thread lock, so a request or model switch since the scheduler's read counts.
    const unattended = command.scheduledTaskId !== undefined && command.deliveryIntent === "auto";
    if (
      unattended &&
      (dispatchMode.type === "steer_active" || dispatchMode.type === "restart_active") &&
      !unattendedSteerAllowed(
        projection,
        dispatchMode.targetRunId,
        modelSelection,
        command.attachments.length > 0,
      )
    ) {
      dispatchMode = { type: "queue_after_active" };
    }
    const freshContext = command.freshContext === true;
    // A result is asked of one whole turn, so a send that declares one never joins a running turn.
    // A run that continues one cut short still owes that run's result.
    const answeredRun =
      options?.answeredRunId === undefined
        ? undefined
        : projection.runs.find((run) => run.id === options.answeredRunId);
    const answersCutRun =
      answeredRun !== undefined &&
      wasCutOwingOutput(answeredRun) &&
      !(yield* stopReachedRun(command, command.threadId, answeredRun.id)) &&
      !(yield* cutRunIsCarriedOn(projection.runs, answeredRun).pipe(mapDispatchError(command)));
    const continuedRunId =
      command.usageLimitContinuationOfRunId ??
      command.manualContinuationOfRunId ??
      (answersCutRun ? answeredRun.id : undefined);
    const continuedRun =
      command.restartContinuationOfRunId !== undefined
        ? taskOwnerRun
        : continuedRunId === undefined
          ? undefined
          : projection.runs.find((run) => run.id === continuedRunId);
    const outputSchema = command.outputSchema ?? continuedRun?.outputSchema;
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
      (freshContext || command.outputSchema !== undefined || answersCutRun) &&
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
          !unattended &&
          isLiveRun(target) &&
          goalCommandStopsActiveRun(goalCommand, goal?.status ?? null) &&
          (targetMessage === undefined || !isNativeMaintenanceCommand(targetMessage)) &&
          !(yield* stopReachedRun(command, command.threadId, target.id))
        ) {
          queuedRunStop = { runId: target.id, reason: "Stopped to apply /goal" };
        }
        dispatchMode = { type: "queue_after_active" };
      }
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
        (target.id === runWithoutStop ||
          !(yield* stopReachedRun(command, command.threadId, target.id)))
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
    // Deliver background results under the thread lock. Never interrupt or restart a turn for one.
    const noticeKind = command.notification?.source.kind;
    const goalNotice =
      command.creationSource === "server" &&
      (noticeKind === "command" ||
        (command.notification?.source.kind === "monitor" &&
          command.notification.source.pullRequest !== undefined &&
          !command.notification.source.failureBatch));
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
        : noticeKind === "delegated_task" || launchNotice || goalNotice)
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
        activeTurn !== undefined &&
        providerThread?.providerSessionId != null &&
        (!goalNotice || providerThread.goal?.status === "active") &&
        (!launchNotice ||
          unattendedSteerAllowed(
            projection,
            active.id,
            active.modelSelection,
            command.attachments.length > 0,
          )) &&
        (activeMessage === undefined || !isNativeMaintenanceCommand(activeMessage))
      ) {
        const session = yield* providerSessions
          .get(providerThread.providerSessionId)
          .pipe(Effect.orElseSucceed(() => Option.none()));
        if (
          Option.isSome(session) &&
          session.value.providerSession.capabilities.turns.supportsActiveSteering &&
          session.value.providerSession.capabilities.turns.activeSteeringInterruptsTools !== true &&
          // Only a steer receipt proves the model read a launch notice; elsewhere it queues.
          (!launchNotice ||
            session.value.reportsSteerAcceptance ||
            session.value.reportsLaunchNoticeReads) &&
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
            (deferCaptainMessage ||
              !projection.providerTurns.some(
                (turn) => turn.runAttemptId === target.activeAttemptId && turn.status === "running",
              )))) &&
        (target.id === runWithoutStop ||
          !(yield* stopReachedRun(command, command.threadId, target.id)))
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
        askingProviderThreadId,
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
        forceRestart: dispatchMode.type === "restart_active",
        stopRuledOut: dispatchMode.targetRunId === runWithoutStop,
      });
      return;
    }

    // The session was checked above; the projection may have been read again since.
    const activeProviderThread =
      askingProviderThreadId === undefined
        ? dispatchProviderThread(projection, { ...command, delegatedCompletion }, freshContext)
        : projection.providerThreads.find((candidate) => candidate.id === askingProviderThreadId);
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
    // A launch without a message prepares its worktree with no run to queue behind; a message
    // now would start in the project checkout and lose its turn when the worktree is bound, or
    // start in the bound worktree before its blocking setup script finishes.
    if (
      activeRun === undefined &&
      worktreeMissingRun === undefined &&
      (dispatchMode.type === "queue_after_active" || dispatchMode.type === "start_immediately") &&
      (yield* worktreeSetupTracker.workspaceIsHeld(command.threadId))
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Thread ${command.threadId} is still preparing its worktree. Send the message once its worktree is set up.`,
      });
    }
    // A steer whose run already ended still keeps its place in the queue.
    const steerFollowUpSource =
      command.steerFollowUpOfRunId === undefined
        ? undefined
        : projection.runs.find((run) => run.id === command.steerFollowUpOfRunId);
    const deferred = rewindStarts.get(command.threadId);
    const deferredRun =
      deferred === undefined || command.restartContinuationOfRunId !== undefined
        ? undefined
        : projection.runs.find((run) => run.id === deferred.runId && run.status === "queued");
    const pendingMergeBackTransfers = pendingMergeBackTransfersForThread(projection);
    const queueBehindRun =
      activeRun ?? worktreeMissingRun ?? steerFollowUpSource ?? deferredRun ?? limitedRun;
    const startsOrQueuesRun =
      dispatchMode.type === "defer_start" ||
      dispatchMode.type === "start_immediately" ||
      dispatchMode.type === "queue_after_active";
    const shouldQueue = queueBehindRun !== undefined && startsOrQueuesRun;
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
      const tail = queueTailModelSelection(projection);
      // A queued run can name an instance removed from settings since; it fails when it starts.
      modelSelection = (yield* providerAdapters.list()).includes(tail.instanceId)
        ? tail
        : projection.thread.modelSelection;
    }
    yield* ensureGoalCommandSupported(command, command, modelSelection.instanceId);
    // A client send resumes a held queue. Answering a question leaves it paused.
    // Provider failure or usage limits re-hold the queue.
    const worktreeSetupUnresolved = worktreeSetupBlocksQueue(projection);
    const heldRunsToRelease =
      sentByUserFromClient &&
      !options?.preserveQueueHold &&
      startsOrQueuesRun &&
      !worktreeSetupUnresolved
        ? projection.runs.filter((run) => run.status === "queued" && run.queueHeld === true)
        : [];
    const releasedAt = yield* DateTime.now;
    for (const held of heldRunsToRelease) {
      yield* emit(
        events,
        command,
      )({
        type: "run.updated",
        threadId: command.threadId,
        runId: held.id,
        providerInstanceId: held.providerInstanceId,
        occurredAt: releasedAt,
        payload: { ...held, queueHeld: false },
      });
    }
    if (shouldQueue) {
      if (pendingMergeBackTransfers.length > 0) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Thread ${command.threadId} has a pending merge-back transfer; queued merge-back consumption is not implemented yet.`,
        });
      }
      if (notification?.source.kind === "monitor") {
        const combined = combineQueuedCheckNotice(projection, { text: dispatchText, notification });
        if (
          combined &&
          expandAssistantCitationsForProvider(combined.text).length <=
            PROVIDER_SEND_TURN_MAX_INPUT_CHARS
        ) {
          const now = yield* DateTime.now;
          yield* emit(
            events,
            command,
          )({
            type: "message.updated",
            threadId: command.threadId,
            ...(combined.runId !== null && { runId: combined.runId }),
            ...(combined.nodeId !== null && { nodeId: combined.nodeId }),
            occurredAt: now,
            payload: { ...combined, updatedAt: now },
          });
          return;
        }
      }
      const queueProviderThread =
        activeProviderThread ??
        projection.providerThreads.find(
          (candidate) => candidate.id === queueBehindRun.providerThreadId,
        );
      if (queueProviderThread === undefined) {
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
        : modelSelection.instanceId === queueProviderThread.providerInstanceId
          ? queueProviderThread
          : rootProviderThreadsForProvider(
              projection,
              modelSelection.instanceId,
              yield* readProviderThreadsRetiredByCompaction(projection),
            )[0];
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
      const queuedProviderThread: OrchestrationV2ProviderThread = targetProviderThread ?? {
        // Queue delivery can re-derive this reservation after an upgrade or downgrade.
        id: idAllocator.derive.providerThread({
          driver: queuedAdapter.driver,
          nativeThreadId: `pending:${runId}`,
        }),
        driver: queuedAdapter.driver,
        providerInstanceId: modelSelection.instanceId,
        providerSessionId: null,
        appThreadId: command.threadId,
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
      };
      const attemptId = idAllocator.derive.runAttempt({ runId, attemptOrdinal: 1 });
      const rootNodeId = idAllocator.derive.rootNode({ runId });
      const checkpointScope =
        queueBehindRun.status === "preparing" || worktreeMissingRun !== undefined
          ? null
          : yield* resolveCheckpointCwd(projection.thread, modelSelection).pipe(
              Effect.flatMap((cwd) =>
                checkpointService.prepareRootRunScope({
                  threadId: command.threadId,
                  runId,
                  rootNodeId,
                  providerThreadId: queuedProviderThread.id,
                  cwd:
                    cwd ??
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
      // Card answers and fresh task occurrences must not inherit another message's hold.
      // Stop on the active turn still holds answers, scheduled runs and buffered wakes.
      const skipsInheritedHold =
        !worktreeSetupUnresolved &&
        activeRun !== undefined &&
        queueIsHeld &&
        ((sentByUserFromClient && options?.preserveQueueHold) ||
          (command.createdBy === "agent" && command.creationSource === "provider") ||
          (freshContext &&
            command.scheduledTaskId !== undefined &&
            command.scheduledTaskId === scheduledRunTaskId(activeRun, projection.turnItems))) &&
        !(yield* stopReachedRun(command, command.threadId, activeRun.id));
      const existingItem =
        projection.turnItems.find(
          (item) => item.type === "user_message" && item.messageId === command.messageId,
        ) ??
        (command.steerFollowUpOfRunId === undefined
          ? undefined
          : yield* projectionStore
              .getTurnItem({
                threadId: command.threadId,
                itemId: idAllocator.derive.userTurnItem({ messageId: command.messageId }),
              })
              .pipe(mapDispatchError(command)));
      const promotedRun =
        command.steerFollowUpOfRunId === undefined
          ? undefined
          : projection.runs.findLast((candidate) => candidate.userMessageId === command.messageId);
      const run: OrchestrationV2Run = {
        id: runId,
        threadId: command.threadId,
        ordinal,
        providerInstanceId: modelSelection.instanceId,
        modelSelection,
        providerThreadId: queuedProviderThread.id,
        userMessageId: command.messageId,
        rootNodeId,
        activeAttemptId: attemptId,
        status: "queued",
        ...(command.explicitQueue === true ? { explicitQueue: true as const } : {}),
        ...(steerWhenReadyRunId === undefined ? {} : { steerWhenReadyRunId }),
        // A restart cancels its run; nobody knows whether the provider read the steer, so a person decides.
        ...(worktreeMissingRun !== undefined ||
        // Released once a later run completes or the user sends a message.
        queueBehindRun === limitedRun ||
        stoppedFollowUp ||
        steerFollowUpSource?.status === "cancelled" ||
        (heldRunsToRelease.length === 0 &&
          queueIsHeld &&
          !skipsInheritedHold &&
          // Send now released this message; the other messages' hold is not its own.
          promotedRun?.queueHeld !== false &&
          queuedRunStop?.skipsHeldQueue !== true)
          ? { queueHeld: true }
          : {}),
        queuePosition:
          promotedRun?.queuePosition ??
          (command.steerFollowUpAfterRunOrdinal === undefined
            ? lastQueuePosition(ordinal)
            : steerQueuePosition(command.steerFollowUpAfterRunOrdinal, existingItem?.ordinal ?? 0)),
        requestedAt: promotedRun?.requestedAt ?? now,
        startedAt: null,
        completedAt: null,
        checkpointId: null,
        contextHandoffId: null,
        ...(command.sourcePlanRef === undefined ? {} : { sourcePlanRef: command.sourcePlanRef }),
        ...(command.restartContinuationOfRunId === undefined
          ? {}
          : { restartContinuationOfRunId: command.restartContinuationOfRunId }),
        ...(command.manualContinuationOfRunId === undefined
          ? {}
          : { manualContinuationOfRunId: command.manualContinuationOfRunId }),
        ...(command.usageLimitContinuationOfRunId === undefined
          ? {}
          : { usageLimitContinuationOfRunId: command.usageLimitContinuationOfRunId }),
        ...(continuedTaskId === undefined ? {} : { delegatedTaskId: continuedTaskId }),
        ...(freshContext ? { freshContext: true } : {}),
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
        ...(askingProviderThreadId === undefined ? {} : { askingProviderThreadId }),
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
      } else if (
        existingItem?.type === "notification" &&
        existingItem.runId === command.steerFollowUpOfRunId
      ) {
        yield* emitEvent({
          type: "turn-item.updated",
          threadId: command.threadId,
          runId,
          nodeId: rootNodeId,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: now,
          payload: {
            id: existingItem.id,
            threadId: command.threadId,
            runId,
            nodeId: rootNodeId,
            providerThreadId: queuedProviderThread.id,
            providerTurnId: null,
            nativeItemRef: existingItem.nativeItemRef,
            parentItemId: existingItem.parentItemId,
            ordinal: existingItem.ordinal,
            status: "pending",
            title: existingItem.title,
            startedAt: null,
            completedAt: null,
            updatedAt: now,
            createdBy: command.createdBy,
            creationSource: command.creationSource,
            ...(command.scheduledTaskId === undefined
              ? {}
              : { scheduledTaskId: command.scheduledTaskId }),
            ...(command.senderThreadId === undefined
              ? {}
              : { senderThreadId: command.senderThreadId }),
            ...(command.linkedSender === undefined ? {} : { linkedSender: command.linkedSender }),
            ...(command.idleCompaction === undefined
              ? {}
              : { idleCompaction: command.idleCompaction }),
            type: "user_message",
            messageId: command.messageId,
            inputIntent: "queued_turn",
            text: dispatchText,
            attachments: command.attachments,
            ...(command.context ? { context: command.context } : {}),
          },
        });
      }
      if (queuedRunStop !== undefined) {
        return yield* stopRunForQueuedCommand({
          command,
          events,
          effects,
          projection: yield* getProjectionWithPendingEvents(command.threadId, events),
          queuedRun: run,
          targetRunId: queuedRunStop.runId,
          reason: queuedRunStop.reason,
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
    if (
      !modelSelectionsEqual(projection.thread.modelSelection, modelSelection) ||
      projection.thread.providerInstanceId !== modelSelection.instanceId
    ) {
      yield* emit(
        events,
        command,
      )({
        type:
          projection.thread.providerInstanceId === modelSelection.instanceId
            ? "thread.model-selection-updated"
            : "thread.provider-switched",
        threadId: command.threadId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: {
          ...projection.thread,
          providerInstanceId: modelSelection.instanceId,
          modelSelection,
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
    const ordinal = nextRunOrdinal(projection);
    const runId = idAllocator.derive.run({ threadId: command.threadId, ordinal });
    const attemptId = idAllocator.derive.runAttempt({ runId, attemptOrdinal: 1 });
    const rootNodeId = idAllocator.derive.rootNode({ runId });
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
      if (yield* sessionHasBackgroundWork(detaching, projection.providerThreads)) {
        // A schedule has nobody to wait or press Stop; like a queued fresh start, leave it running.
        if (freshContext && command.scheduledTaskId !== undefined) continue;
        // A handoff starts its own session, so the busy one stays up, as for a queued handoff.
        if (!freshContext && providerSwitchPlan?.transition.type !== "restart_and_resume") {
          continue;
        }
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: freshContext
            ? BACKGROUND_WORK_REFUSALS.freshSession
            : BACKGROUND_WORK_REFUSALS.providerSwitch,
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
          }),
        ));
      const providerThreadId =
        reusableProviderThread?.id ??
        idAllocator.derive.pendingProviderThread({ driver: adapter.driver, attemptId });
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
      if (changesProviderThread(projection.thread, providerThread)) {
        yield* ensureProviderCanChange(command, projection.thread);
      }
      const checkpointScope =
        dispatchMode.type === "defer_start"
          ? null
          : yield* resolveCheckpointCwd(projection.thread, modelSelection).pipe(
              mapDispatchError(command),
              Effect.flatMap((cwd) =>
                checkpointService.prepareRootRunScope({
                  threadId: command.threadId,
                  runId,
                  rootNodeId,
                  providerThreadId,
                  cwd: cwd ?? projection.thread.worktreePath ?? process.cwd(),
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
        providerThreadId,
        userMessageId: command.messageId,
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
        ...(command.restartContinuationOfRunId === undefined
          ? {}
          : { restartContinuationOfRunId: command.restartContinuationOfRunId }),
        ...(command.manualContinuationOfRunId === undefined
          ? {}
          : { manualContinuationOfRunId: command.manualContinuationOfRunId }),
        ...(command.usageLimitContinuationOfRunId === undefined
          ? {}
          : { usageLimitContinuationOfRunId: command.usageLimitContinuationOfRunId }),
        ...(dispatchMode.type === "defer_start" && dispatchMode.workspaceStrategy !== undefined
          ? { workspacePreparation: dispatchMode.workspaceStrategy }
          : {}),
        ...(continuedTaskId === undefined ? {} : { delegatedTaskId: continuedTaskId }),
        ...wakeWorkStartedAt(projection, command),
        ...(freshContext ? { freshContext: true } : {}),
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
        ...(askingProviderThreadId === undefined ? {} : { askingProviderThreadId }),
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
      const pendingEffect = {
        id: `effect:${command.commandId}:provider-turn.start:${runId}`,
        commandId: command.commandId,
        threadId: command.threadId,
        request: { type: "provider-turn.start", runId },
      } satisfies PendingOrchestrationEffectV2;
      if (dispatchMode.type !== "defer_start") {
        yield* Ref.update(effects, (existing) => [...existing, pendingEffect]);
      }
      return;
    }
    // The first side-chat send takes a one-time digest of the parent's progress.
    const sideChatFork =
      pendingForkTransfer !== undefined && projection.thread.lineage.sideChat === true;
    if (sideChatFork)
      yield* eventSink
        .flushProviderEvents([pendingForkTransfer.sourceThreadId])
        .pipe(mapDispatchError(command));
    const sourceProjection =
      pendingForkTransfer === undefined
        ? null
        : yield* projectionStore
            .getThreadRecords(
              pendingForkTransfer.sourceThreadId,
              ["runs", "attempts", "providerThreads", "providerTurns", "providerSessions"],
              pendingForkTransfer.sourcePoint.runId === undefined
                ? { supersededAttemptsOnly: true, providerThreadIds: [], providerTurnIds: [] }
                : {
                    forkSource: {
                      point: { type: "run", runId: pendingForkTransfer.sourcePoint.runId },
                      withLaterWork: true,
                    },
                  },
            )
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
    const targetProviderThread =
      isProviderSwitch && !canResumeAcrossInstances
        ? rootProviderThreadsForProvider(
            projection,
            modelSelection.instanceId,
            yield* readProviderThreadsRetiredByCompaction(projection),
          )[0]
        : activeProviderThread;
    const providerSessionId =
      (canResumeAcrossInstances ? undefined : targetProviderThread?.providerSessionId) ??
      (yield* mapDispatchError(command)(
        providerSessionIdFor({
          adapter,
          providerInstanceId: modelSelection.instanceId,
          threadId: command.threadId,
        }),
      ));
    const existingProviderSession = projection.providerSessions.find(
      (candidate) => candidate.id === providerSessionId,
    );
    const checkpointCwd = yield* resolveCheckpointCwd(projection.thread, modelSelection).pipe(
      mapDispatchError(command),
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
    const sourceProviderTurn = sourceProjection?.providerTurns.find(
      (turn) => turn.id === sourceProviderTurnId,
    );
    // A fork from the provider thread's newest turn forks the session head, which every native fork supports.
    const rolledBackRunIds = new Set(
      sourceRunsAfterFork.filter((run) => run.status === "rolled_back").map((run) => run.id),
    );
    const forkFromSpecificTurn =
      sourceProviderTurn === undefined
        ? sourceRunsAfterFork.length > 0
        : (sourceProjection?.providerTurns.some(
            (turn) =>
              turn.providerThreadId === sourceProviderTurn.providerThreadId &&
              turn.ordinal > sourceProviderTurn.ordinal &&
              !sourceProjection.attempts.some(
                (attempt) =>
                  attempt.id === turn.runAttemptId && rolledBackRunIds.has(attempt.runId),
              ),
          ) ?? false);
    // Agents can advertise native forks only when a session negotiates them.
    const forkCapabilities =
      sourceProjection?.providerSessions.find(
        (session) =>
          session.id === sourceProviderThread?.providerSessionId &&
          session.providerInstanceId === modelSelection.instanceId,
      )?.capabilities ?? capabilities;
    // Without truncation, rolling back a later run swaps in an empty native session.
    const sourceSessionLostForkHistory =
      !forkCapabilities.checkpointing.providerCanRollbackConversation &&
      sourceRunsAfterFork.some((run) => run.status === "rolled_back");
    const forkExecution =
      pendingForkTransfer === undefined || sourceRun === null
        ? null
        : yield* mapDispatchError(command)(
            commandPolicy.decideForkExecution({
              commandId: command.commandId,
              threadId: command.threadId,
              providerInstanceId: modelSelection.instanceId,
              capabilities: forkCapabilities,
              sameProvider:
                pendingForkTransfer.sourceProviderInstanceId === modelSelection.instanceId,
              hasStrongNativeSource:
                sourceProviderThread?.nativeThreadRef?.strength === "strong" &&
                !sourceSessionLostForkHistory,
              hasNativeTurnBoundary: sourceProviderTurn?.nativeTurnRef != null,
              sourceRunStatus: sourceRun.status,
              fromSpecificTurn: forkFromSpecificTurn,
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
          capabilities: forkCapabilities,
          fromSpecificTurn: forkFromSpecificTurn,
        }),
      );
    }

    const ensuredProviderThread: OrchestrationV2ProviderThread =
      targetProviderThread === undefined
        ? {
            id: idAllocator.derive.pendingProviderThread({ driver: adapter.driver, attemptId }),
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
    if (changesProviderThread(projection.thread, ensuredProviderThread)) {
      yield* ensureProviderCanChange(command, projection.thread);
    }
    const portableForkHistory =
      !requiresPortableFork || sourceProjection === null || sourceRun === null
        ? { runs: [], items: [] }
        : yield* readForkHistoryItems(projectionStore, sourceRun, projection.thread).pipe(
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
              targetRunId: runId,
              transferId: pendingForkTransfer.id,
              fromProviderThreadIds:
                sourceProviderThread === undefined ? [] : [sourceProviderThread.id],
              toProviderThreadId: ensuredProviderThread.id,
              fromProviderInstanceId: sourceRun.providerInstanceId,
              toProviderInstanceId: modelSelection.instanceId,
              coveredRunOrdinals: visibleDeltaRunOrdinals(
                portableForkHistory,
                portableForkHistory.items,
              ),
              strategy: "full_thread_summary",
              items: portableForkHistory.items,
              runs: portableForkHistory.runs,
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
      ...sourceRunsAfterFork
        .filter((run) => run.status !== "queued" && run.status !== "rolled_back")
        .map((run) => run.id),
      ...(sourceRun === null && sourceProjection?.thread.historyOrigin === "v1_import"
        ? [null]
        : []),
    ];
    const sideChatInheritedItems =
      sideChatWithoutSource && sourceProjection !== null
        ? yield* readInheritedHandoffItems(
            // The digest's lines are short enough to fit more tool rows than a handoff does.
            { ...projectionStore, getBoundedHandoffItems: projectionStore.getHandoffItems },
            sourceProjection.thread,
          ).pipe(
            Effect.mapError(
              (cause) =>
                new OrchestratorProjectionError({ threadId: sourceProjection.thread.id, cause }),
            ),
          )
        : [];
    const sideChatDigest =
      !sideChatFork || sourceProjection === null
        ? []
        : yield* readSideChatDigest(
            projectionStore,
            sourceProjection,
            sideChatParentRunIds,
            requiresPortableFork ? sourceRun?.id : undefined,
          ).pipe(
            Effect.mapError(
              (cause) =>
                new OrchestratorProjectionError({ threadId: sourceProjection.thread.id, cause }),
            ),
          );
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
              coveredRunOrdinals: visibleDeltaRunOrdinals(sourceProjection, [
                ...sideChatInheritedItems,
                ...sideChatDigest,
              ]),
              parentItems: [
                ...sideChatInheritedItems.flatMap((item) => ("unread" in item ? [] : [item])),
                ...sideChatDigest.map(({ line }) => line),
              ],
              createdAt: now,
            })
            .pipe(mapDispatchError(command));
    const requiresFullProviderSwitchContext =
      isProviderSwitch && pendingMergeBackTransfer !== undefined;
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
    const providerSwitchInheritedItems =
      isProviderSwitch &&
      !canResumeAcrossInstances &&
      providerSwitchNeedsFullContext &&
      contextBoundary === 0 &&
      (providerSwitchCoveredRuns.length > 0 || pendingForkTransfer === undefined)
        ? yield* readInheritedItems(projection.thread)
        : [];
    const hasProviderSwitchHistory =
      providerSwitchCoveredRuns.length > 0 || providerSwitchInheritedItems.length > 0;
    const providerSwitchFromProviderInstanceId =
      providerSwitchCoveredRuns.length > 0
        ? latestHandoffRun?.providerInstanceId
        : activeProviderThread?.providerInstanceId;
    const providerSwitchItems = !hasProviderSwitchHistory
      ? []
      : [
          ...providerSwitchInheritedItems,
          ...(latestCompletedRun !== undefined && providerSwitchNeedsFullContext
            ? legacyImportItems
            : []),
          ...(providerSwitchCoveredRuns.length === 0
            ? []
            : yield* readProviderSwitchItems(
                command.threadId,
                providerSwitchCoveredRuns.map((run) => run.id),
              )),
        ];
    const providerSwitchTransferId =
      !hasProviderSwitchHistory || providerSwitchFromProviderInstanceId === undefined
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
      providerSwitchTransferId === null || providerSwitchFromProviderInstanceId === undefined
        ? null
        : yield* contextHandoffService
            .prepareProviderHandoff({
              threadId: command.threadId,
              targetRunId: runId,
              transferId: providerSwitchTransferId,
              fromProviderThreadIds:
                providerSwitchCoveredRuns.length > 0
                  ? Array.from(
                      new Set(
                        providerSwitchCoveredRuns.flatMap((run) =>
                          run.providerThreadId === null ? [] : [run.providerThreadId],
                        ),
                      ),
                    )
                  : activeProviderThread === undefined
                    ? []
                    : [activeProviderThread.id],
              toProviderThreadId: ensuredProviderThread.id,
              fromProviderInstanceId: providerSwitchFromProviderInstanceId,
              toProviderInstanceId: modelSelection.instanceId,
              coveredRunOrdinals:
                providerSwitchCoveredRuns.length > 0
                  ? {
                      from: providerSwitchCoveredRuns[0]!.ordinal,
                      to: providerSwitchCoveredRuns.at(-1)!.ordinal,
                    }
                  : { from: 1, to: 1 },
              strategy: providerSwitchNeedsFullContext
                ? "full_thread_summary"
                : "delta_since_target_last_seen",
              items: providerSwitchItems,
              runs: projection.runs,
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
    const legacyImportRecoveryHandoff =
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
    let mergeBackDeltaItems: ReturnType<typeof visibleConversationItems> = [];
    if (mergeBackSourceProjection !== null && mergeBackSourceRun !== null) {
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
      mergeBackDeltaItems = visibleConversationItems(mergeBackSourceProjection, turnItems);
    }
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
          checkpointCwd ??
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
      providerThreadId: providerThread.id,
      userMessageId: command.messageId,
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
      ...(command.restartContinuationOfRunId === undefined
        ? {}
        : { restartContinuationOfRunId: command.restartContinuationOfRunId }),
      ...(command.manualContinuationOfRunId === undefined
        ? {}
        : { manualContinuationOfRunId: command.manualContinuationOfRunId }),
      ...(command.usageLimitContinuationOfRunId === undefined
        ? {}
        : { usageLimitContinuationOfRunId: command.usageLimitContinuationOfRunId }),
      ...(continuedTaskId === undefined ? {} : { delegatedTaskId: continuedTaskId }),
      ...wakeWorkStartedAt(projection, command),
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
      ...(askingProviderThreadId === undefined ? {} : { askingProviderThreadId }),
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
      (sideChatFork ? null : portableForkHandoff) ??
      providerSwitchHandoff ??
      mergeBackHandoff ??
      legacyImportRecoveryHandoff;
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
    const handoffFromModelSelections = handoffSourceModelSelections(handoffSourceRuns);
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
              new Set(
                handoffSourceRuns.length > 0
                  ? handoffSourceRuns.map((run) => run.providerInstanceId)
                  : providerSwitchHandoff !== null &&
                      providerSwitchFromProviderInstanceId !== undefined
                    ? [providerSwitchFromProviderInstanceId]
                    : [],
              ),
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
      providerSwitchFromProviderInstanceId !== undefined
    ) {
      const transfer: OrchestrationV2ContextTransfer = {
        id: providerSwitchTransferId,
        type: "provider_handoff",
        sourceThreadId: command.threadId,
        targetThreadId: command.threadId,
        sourcePoint:
          providerSwitchCoveredRuns.length > 0 && latestHandoffRun !== undefined
            ? contextSourcePointForRun(projection, latestHandoffRun)
            : { threadId: command.threadId },
        basePoint:
          requiresFullProviderSwitchContext || targetLastCompletedRun === undefined
            ? null
            : contextSourcePointForRun(projection, targetLastCompletedRun),
        sourceProviderInstanceId: providerSwitchFromProviderInstanceId,
        targetProviderInstanceId: modelSelection.instanceId,
        targetRunId: runId,
        status: "consumed",
        resolution: {
          strategy:
            providerSwitchHandoff.strategy === "full_thread_summary"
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
            ...(canResumeAcrossInstances && activeProviderThread.providerSessionId === session.id
              ? { handoffProviderThread: activeProviderThread, handoffRunId: runId }
              : {}),
          },
        } satisfies PendingOrchestrationEffectV2,
      ]);
    }
    const pendingEffect = {
      id: `effect:${command.commandId}:provider-turn.start:${runId}`,
      commandId: command.commandId,
      threadId: command.threadId,
      request: { type: "provider-turn.start", runId },
    } satisfies PendingOrchestrationEffectV2;
    yield* Ref.update(effects, (existing) => [...existing, pendingEffect]);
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

  const dispatchDelegatedTaskRequest = Effect.fn("orchestrationV2.dispatch.delegatedTaskRequest")(
    function* (
      command: Extract<OrchestrationV2Command, { readonly type: "delegated_task.request" }>,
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
      const childThreadId = idAllocator.derive.delegatedTaskThread({
        commandId: command.commandId,
      });
      const childMessageId = idAllocator.derive.delegatedTaskMessage({
        commandId: command.commandId,
      });
      const taskTurnItemId = idAllocator.derive.delegatedTaskTurnItem({
        commandId: command.commandId,
      });
      const taskTitle = subagentTitleDetail(command.task, command.title);
      const otherProjectId =
        command.projectId === parentProjection.thread.projectId ? undefined : command.projectId;
      let sourceThread = parentProjection.thread;
      if (otherProjectId !== undefined) {
        const destination = yield* projects.get(otherProjectId).pipe(mapDispatchError(command));
        if (Option.isNone(destination) || destination.value.deletedAt !== null) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: `Project ${otherProjectId} was not found.`,
          });
        }
        // The parent's checkout and the work in its repository mean nothing in another project.
        const {
          settleOnMerge: _settleOnMerge,
          movedSubagentBranches: _movedSubagentBranches,
          ...rest
        } = sourceThread;
        sourceThread = {
          ...rest,
          projectId: otherProjectId,
          branch: null,
          worktreePath: null,
          branchPullRequest: null,
        };
      }
      const subagentThread = makeSubagentChildThread({
        parentThread: sourceThread,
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
      const childThread: OrchestrationV2AppThread = {
        ...subagentThread,
        runtimeMode: command.runtimeMode,
        interactionMode: command.interactionMode,
        ...(otherProjectId === undefined
          ? {}
          : { lineage: { ...subagentThread.lineage, ownProject: true } }),
        ...(command.workspaceStrategy === undefined ? {} : { branch: null, worktreePath: null }),
        ...(otherProjectId !== undefined && command.workspaceStrategy?.type === "existing_worktree"
          ? { worktreePath: command.workspaceStrategy.worktreePath }
          : {}),
      };
      const task: OrchestrationV2Subagent = {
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
        ...(command.completionWake === undefined ? {} : { completionWake: command.completionWake }),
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

      const childMessageCommand = {
        type: "message.dispatch",
        createdBy: command.createdBy,
        creationSource: command.creationSource,
        commandId: command.commandId,
        threadId: childThreadId,
        senderThreadId: command.parentThreadId,
        messageId: childMessageId,
        text: command.task,
        attachments: [],
        modelSelection: command.modelSelection,
        dispatchMode:
          command.workspaceStrategy === undefined
            ? { type: "start_immediately" }
            : { type: "defer_start", workspaceStrategy: command.workspaceStrategy },
      } satisfies Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>;
      yield* dispatchMessage(childMessageCommand, events, effects);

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

  /**
   * Stop disposed the results owed at the time; a follow-up the parent or user starts after it
   * is owed a wake again, while a peer follow-up leaves the stopped cohort closed.
   */
  const reopenStoppedCohort = Effect.fnUntraced(function* (
    command: OrchestrationV2ServerCommand,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    owner: OrchestrationV2Run | null,
    now: DateTime.Utc,
  ) {
    if (owner?.delegatedCompletion?.disposition !== "stopped") return;
    // Re-read the owner so a terminal update since the caller read it is kept.
    const current = (yield* projectionStore
      .getThreadRecords(owner.threadId, ["runs"], { runIds: [owner.id] })
      .pipe(mapDispatchError(command))).runs[0];
    if (current?.delegatedCompletion?.disposition !== "stopped") return;
    yield* emit(
      events,
      command,
    )({
      type: "run.updated",
      threadId: owner.threadId,
      runId: current.id,
      ...(current.rootNodeId === null ? {} : { nodeId: current.rootNodeId }),
      providerInstanceId: current.providerInstanceId,
      occurredAt: now,
      payload: {
        ...current,
        delegatedCompletion: {
          ...current.delegatedCompletion,
          disposition: "open",
          reopenedAfterStop: true,
        },
      },
    });
  });

  /** The task, node and turn item of work that runs in a linked environment. */
  const emitRemoteTask = Effect.fnUntraced(function* (input: {
    readonly command: OrchestrationV2ServerCommand;
    readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
    /** Names the task, so a retry records nothing new. */
    readonly key: CommandId;
    readonly parentThreadId: ThreadId;
    /** Null for a captain that has not run yet; the run it has by the end owns the wake. */
    readonly owner: OrchestrationV2Run | null;
    /** Null for the owner's root. */
    readonly parentNodeId: NodeId | null;
    readonly ordinal: number;
    readonly prompt: string;
    readonly title: string | null;
    readonly driver: OrchestrationV2Subagent["driver"];
    readonly modelSelection: ModelSelection;
    readonly remoteChild: OrchestrationV2RemoteTaskChild;
    readonly createdBy: OrchestrationV2Subagent["createdBy"];
    readonly completionWake: OrchestrationV2Subagent["completionWake"];
    readonly status: "pending" | "running";
    readonly now: DateTime.Utc;
  }) {
    const { command, driver, modelSelection, now, owner, parentThreadId, prompt, status } = input;
    const taskNodeId = idAllocator.derive.delegatedTaskNode({ commandId: input.key });
    const providerTurnId =
      owner?.rootNodeId == null
        ? null
        : (providerTurnForRun(
            yield* projectionStore
              .getRunProviderRecords(parentThreadId, owner.id, owner.rootNodeId)
              .pipe(
                Effect.mapError(
                  (cause) => new OrchestratorProjectionError({ threadId: parentThreadId, cause }),
                ),
              ),
            owner,
          )?.id ?? null);
    const runId = owner?.id ?? null;
    const parentNodeId = input.parentNodeId ?? owner?.rootNodeId ?? null;
    const common = {
      threadId: parentThreadId,
      ...(runId === null ? {} : { runId }),
      nodeId: taskNodeId,
      driver,
      providerInstanceId: modelSelection.instanceId,
      occurredAt: now,
    };
    const emitEvent = emit(input.events, command);
    yield* emitEvent({
      ...common,
      type: "node.updated",
      payload: {
        id: taskNodeId,
        threadId: parentThreadId,
        runId,
        parentNodeId,
        rootNodeId: owner?.rootNodeId ?? taskNodeId,
        kind: "subagent",
        status,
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
        threadId: parentThreadId,
        runId,
        parentNodeId: parentNodeId ?? taskNodeId,
        origin: "app_owned",
        createdBy: input.createdBy,
        driver,
        providerInstanceId: modelSelection.instanceId,
        providerThreadId: null,
        childThreadId: null,
        remoteChild: input.remoteChild,
        nativeTaskRef: null,
        prompt,
        title: input.title,
        model: modelSelection.model,
        modelSelection,
        ...(input.completionWake === undefined ? {} : { completionWake: input.completionWake }),
        status,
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
        id: idAllocator.derive.delegatedTaskTurnItem({ commandId: input.key }),
        threadId: parentThreadId,
        runId,
        nodeId: taskNodeId,
        providerThreadId: owner?.providerThreadId ?? null,
        providerTurnId,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: input.ordinal,
        status,
        title: input.title ?? subagentTitleDetail(prompt, undefined),
        startedAt: now,
        completedAt: null,
        updatedAt: now,
        type: "subagent",
        subagentId: taskNodeId,
        origin: "app_owned",
        driver,
        providerInstanceId: modelSelection.instanceId,
        childThreadId: null,
        remoteChild: input.remoteChild,
        prompt,
        result: null,
      },
    });
  });

  /**
   * Records work a child thread does for its parent: the parent lists it and hears how it ends. A
   * parent that has not run yet owns no wake until it does. Untraced: its command has the span.
   */
  const emitChildTask = Effect.fnUntraced(function* (input: {
    readonly command: OrchestrationV2ServerCommand;
    readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
    readonly child: OrchestrationV2AppThread;
    readonly parent: Pick<OrchestrationV2ThreadProjection, "thread">;
    readonly owner: OrchestrationV2Run | null;
    /** The child's runs that do this work, the one that shows its state first. */
    readonly runs: Arr.NonEmptyReadonlyArray<OrchestrationV2Run>;
    readonly createdBy: OrchestrationV2Subagent["createdBy"];
    readonly prompt: string;
    /** False for work another agent asked for: the parent lists it but is not woken for it. */
    readonly wakes?: boolean;
    readonly now: DateTime.Utc;
  }) {
    const { child, command, now, owner } = input;
    const [run] = input.runs;
    const startedAt = run.startedAt ?? now;
    const parentThreadId = input.parent.thread.id;
    const adapter = yield* providerAdapters
      .get(run.providerInstanceId)
      .pipe(mapDispatchError(command));
    const taskId = idAllocator.derive.delegatedTaskNode({ commandId: command.commandId });
    const ownerNodeId = owner?.rootNodeId ?? taskId;
    const scope = {
      threadId: parentThreadId,
      ...(owner === null ? {} : { runId: owner.id }),
      nodeId: taskId,
      occurredAt: now,
    };
    const task: OrchestrationV2Subagent = {
      id: taskId,
      threadId: parentThreadId,
      runId: owner?.id ?? null,
      parentNodeId: ownerNodeId,
      origin: "app_owned",
      createdBy: input.createdBy,
      driver: adapter.driver,
      providerInstanceId: run.providerInstanceId,
      providerThreadId: run.providerThreadId,
      childThreadId: child.id,
      nativeTaskRef: null,
      model: run.modelSelection.model,
      modelSelection: run.modelSelection,
      prompt: input.prompt,
      title: child.title,
      completionWake: input.wakes === false ? undefined : "always",
      completionDelivery: { state: "pending", observedByRunId: null },
      status:
        run.status === "queued"
          ? run.queueHeld === true
            ? "idle"
            : "pending"
          : run.status === "waiting"
            ? "waiting"
            : "running",
      result: null,
      startedAt,
      completedAt: null,
      updatedAt: now,
    };
    const node: OrchestrationV2ExecutionNode = {
      id: taskId,
      threadId: parentThreadId,
      runId: task.runId,
      parentNodeId: owner?.rootNodeId ?? null,
      rootNodeId: ownerNodeId,
      kind: "subagent",
      status: task.status,
      countsForRun: false,
      providerThreadId: run.providerThreadId,
      providerTurnId: null,
      nativeItemRef: null,
      runtimeRequestId: null,
      checkpointScopeId: null,
      startedAt,
      completedAt: null,
    };
    const providerTurnId =
      owner?.rootNodeId == null
        ? null
        : (providerTurnForRun(
            yield* projectionStore
              .getRunProviderRecords(parentThreadId, owner.id, owner.rootNodeId)
              .pipe(mapDispatchError(command)),
            owner,
          )?.id ?? null);
    const turnItem: OrchestrationV2TurnItem = {
      id: idAllocator.derive.delegatedTaskTurnItem({ commandId: command.commandId }),
      threadId: parentThreadId,
      runId: task.runId,
      nodeId: taskId,
      providerThreadId: owner?.providerThreadId ?? null,
      providerTurnId,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: yield* nextTurnItemOrdinal(input.parent),
      status: task.status,
      title: child.title,
      startedAt,
      completedAt: null,
      updatedAt: now,
      type: "subagent",
      subagentId: taskId,
      origin: "app_owned",
      driver: task.driver,
      providerInstanceId: task.providerInstanceId,
      childThreadId: child.id,
      prompt: input.prompt,
      result: null,
    };
    const emitEvent = emit(input.events, command);
    if (input.wakes !== false) yield* reopenStoppedCohort(command, input.events, owner, now);
    for (const bound of input.runs) {
      yield* emitEvent({
        type: "run.updated",
        threadId: child.id,
        runId: bound.id,
        occurredAt: now,
        payload: { ...bound, delegatedTaskId: taskId },
      });
    }
    yield* emitEvent({ ...scope, type: "node.updated", payload: node });
    yield* emitEvent({ ...scope, type: "subagent.updated", payload: task });
    yield* emitEvent({ ...scope, type: "turn-item.updated", payload: turnItem });
  });

  const recordSubagentFollowup = Effect.fnUntraced(function* (
    command: Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    answeredRunId?: RunId,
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
    // A run the child queues for itself continues its current task; sends from another agent
    // (a peer or linked thread) are tracked quietly for the parent without waking it.
    if (
      child.lineage.relationshipToParent !== "subagent" ||
      parentThreadId === null ||
      (command.notification === undefined &&
        command.createdBy !== "user" &&
        command.usageLimitContinuationOfRunId === undefined &&
        command.senderThreadId === child.id)
    )
      return;
    const startedByPeer =
      command.notification === undefined &&
      command.createdBy !== "user" &&
      command.usageLimitContinuationOfRunId === undefined &&
      (command.linkedSender !== undefined ||
        (command.senderThreadId !== undefined && command.senderThreadId !== parentThreadId));
    const run =
      pending
        .flatMap((event) =>
          (event.type === "run.created" || event.type === "run.updated") &&
          event.payload.id === message.runId
            ? [event.payload]
            : [],
        )
        .at(-1) ?? (yield* projectionStore.getRun(command.threadId, message.runId));
    if (run === undefined || run.delegatedTaskId !== undefined) return;
    // An answer to a recovered question continues the task of the run that asked it.
    const answeredTaskId =
      answeredRunId === undefined
        ? undefined
        : (yield* projectionStore.getRun(command.threadId, answeredRunId))?.delegatedTaskId;
    const takenOver = child.takenOver != null;
    // A schedule reports in its own thread, or to the captain that took the thread over.
    if (command.scheduledTaskId !== undefined && !takenOver) return;
    const firstTaskId = originalTaskId(child);
    const parent = yield* projectionStore
      .getThreadRecords(parentThreadId, ["runs", "subagents"], {
        // Every run followUpOwnerRun can pick, so a long parent's history stays unread.
        runStatuses: ["preparing", "starting", "running", "waiting"],
        includeLatestExecutedRun: true,
        subagentIds: [
          ...(firstTaskId === undefined ? [] : [firstTaskId]),
          ...(answeredTaskId === undefined ? [] : [answeredTaskId]),
        ],
      })
      .pipe(mapDispatchError(command));
    const original = parent.subagents.find(
      (task) =>
        task.origin === "app_owned" && task.childThreadId === child.id && task.id === firstTaskId,
    );
    // Work a thread did before it was taken over was never a task of its captain.
    if (!takenOver && (original === undefined || original.result === null)) return;
    // A follow-up that a child run names always ends with a result, so one still missing its
    // result has an open status and this filter skips nothing a wake can join.
    const { subagents: followupTasks } =
      command.notification === undefined || answeredRunId !== undefined
        ? parent
        : yield* projectionStore
            .getThreadRecords(parentThreadId, ["subagents"], {
              subagentChildThreadIds: [child.id],
              subagentStatuses: ["idle", "pending", "running", "waiting"],
            })
            .pipe(mapDispatchError(command));
    const openFollowups = followupTasks.filter(
      (task) =>
        task.origin === "app_owned" &&
        task.childThreadId === child.id &&
        task.cancelledRunId === undefined &&
        task.result === null,
    );
    // A wake continues the follow-up whose run started the held work, else the latest, while it
    // is open, as it continues the original task.
    let latestFollowupId = answeredTaskId;
    if (answeredRunId === undefined && openFollowups.length > 0) {
      const records = yield* projectionStore
        .getThreadRecords(command.threadId, ["runs", "providerThreads"])
        .pipe(mapDispatchError(command));
      const workRunIds = new Set(
        records.providerThreads.flatMap((thread) =>
          (thread.pendingBackgroundTasks ?? []).flatMap((task) =>
            task.runId !== undefined && backgroundWorkHoldsCompletion([task]) ? [task.runId] : [],
          ),
        ),
      );
      const followups = records.runs
        .filter((row) => row.id !== run.id && row.delegatedTaskId !== undefined)
        .toSorted((a, b) => b.ordinal - a.ordinal);
      latestFollowupId = (followups.find((row) => workRunIds.has(row.id)) ?? followups[0])
        ?.delegatedTaskId;
    }
    const openFollowup = openFollowups.find((task) => task.id === latestFollowupId);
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
    // A monitor update only reports progress on work that is still open. A captain that was told its
    // pull request is ready has to hear what a later review made of it.
    if (
      command.notification?.source.kind === "monitor" &&
      command.notification.outcome === "updated" &&
      (parent.thread.captain == null || command.notification.source.pullRequest === undefined)
    )
      return;
    const owner = followUpOwnerRun(parent.runs);
    if (!takenOver && (owner === null || owner.rootNodeId === null)) return;
    yield* emitChildTask({
      command,
      events,
      child,
      parent,
      owner,
      runs: [run],
      createdBy: command.createdBy,
      prompt: command.text,
      wakes: !startedByPeer,
      now: message.createdAt,
    });
  });

  // The captain helpers from here to `captainRunning` are untraced: each is a step of the command
  // that calls it, whose span covers them.

  /**
   * Moves a thread, and the threads that work for it, to another place in the tree. `nestedIds` are
   * those threads, whose locks the caller holds.
   */
  const emitThreadLineage = Effect.fnUntraced(function* (input: {
    readonly command: OrchestrationV2ServerCommand;
    readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
    readonly thread: OrchestrationV2AppThread;
    readonly nestedIds: ReadonlyArray<ThreadId>;
    readonly now: DateTime.Utc;
  }) {
    const { command, now, thread } = input;
    const { rootThreadId } = thread.lineage;
    const nested = yield* Effect.forEach(input.nestedIds, (threadId) =>
      projectionStore.getThread(threadId).pipe(mapDispatchError(command)),
    );
    for (const payload of [
      thread,
      ...nested.map((child) => ({ ...child, lineage: { ...child.lineage, rootThreadId } })),
    ]) {
      yield* emit(
        input.events,
        command,
      )({
        type: "thread.metadata-updated",
        threadId: payload.id,
        providerInstanceId: payload.providerInstanceId,
        occurredAt: now,
        payload: { ...payload, updatedAt: now },
      });
    }
  });

  /** A thread once no captain runs it: back where it was, else on its own. */
  const withoutCaptain = (
    { takenOver, ...rest }: OrchestrationV2AppThread,
    now: DateTime.Utc,
  ): OrchestrationV2AppThread => {
    const { delegatedFrom, ...unclaimed } = rest;
    const thread =
      delegatedFrom?.claimId === undefined
        ? rest
        : { ...unclaimed, captainReleasedAt: DateTime.formatIso(now) };
    // What settled while the captain had it would come back out of the user's sight.
    const settledSince =
      thread.settledOverride === "settled" &&
      (takenOver == null ||
        thread.settledAt === null ||
        DateTime.toEpochMillis(thread.settledAt) >= Date.parse(takenOver.at));
    return {
      ...thread,
      takenOver: null,
      lineage: takenOver?.lineage ?? {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: thread.id,
      },
      ...(settledSince
        ? { settledOverride: "active" as const, settledAt: null, unsettledAt: now }
        : {}),
    };
  };

  /** The threads of `threadIds` a captain took over, each with the ones that work for it. */
  const takenOverThreads = Effect.fnUntraced(function* (
    command: OrchestrationV2ServerCommand,
    threadIds: ReadonlyArray<ThreadId>,
  ) {
    const threads = yield* Effect.forEach(threadIds, (threadId) =>
      projectionStore.getThread(threadId).pipe(mapDispatchError(command)),
    );
    return threads.flatMap((thread) => {
      if (thread.takenOver == null) return [];
      const nestedIds: Array<ThreadId> = [];
      // Parents come before their children.
      for (const { id, lineage } of threads) {
        const parentId = lineage.parentThreadId;
        if (parentId !== null && (parentId === thread.id || nestedIds.includes(parentId))) {
          nestedIds.push(id);
        }
      }
      return [{ thread, nestedIds }];
    });
  });

  /** Gives back every thread the captain took over, before it stops being one. */
  const giveBackTakenOverThreads = Effect.fnUntraced(function* (
    command: OrchestrationV2ServerCommand,
    familyIds: ReadonlyArray<ThreadId>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    const now = yield* DateTime.now;
    const released = yield* takenOverThreads(command, familyIds);
    for (const { thread, nestedIds } of released) {
      yield* emitThreadLineage({
        command,
        events,
        thread: withoutCaptain(thread, now),
        nestedIds,
        now,
      });
    }
    return new Set(released.flatMap(({ thread, nestedIds }) => [thread.id, ...nestedIds]));
  });

  /**
   * Ends what a captain still waits for or has yet to hear from these threads, and from those on
   * other machines it ran under `claimIds`. Their work goes on. All of them go in one call: one wake
   * can carry the results of several, and each call rewrites it from what is stored.
   */
  const dropCaptainTasks = Effect.fnUntraced(function* (
    command: OrchestrationV2ServerCommand,
    captainThreadId: ThreadId,
    given: {
      readonly childThreadIds?: ReadonlyArray<ThreadId>;
      readonly claimIds?: ReadonlyArray<string>;
    },
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    const { childThreadIds = [], claimIds = [] } = given;
    const local =
      childThreadIds.length === 0
        ? []
        : (yield* projectionStore
            .getThreadRecords(captainThreadId, ["subagents"], {
              subagentChildThreadIds: childThreadIds,
            })
            .pipe(mapDispatchError(command))).subagents;
    const linked =
      claimIds.length === 0
        ? []
        : (yield* projectionStore
            .getThreadRecords(captainThreadId, ["subagents"], { omitSettledSubagents: true })
            .pipe(mapDispatchError(command))).subagents.filter(
            ({ remoteChild }) =>
              remoteChild?.claimId !== undefined && claimIds.includes(remoteChild.claimId),
          );
    const subagents = [...local, ...linked];
    const updates = new Map<RunId, "delegatedCompletion">();
    const owed = subagents.filter(
      (task) =>
        task.origin === "app_owned" &&
        (task.completedAt === null ||
          task.completionDelivery?.state === "pending" ||
          task.completionDelivery?.state === "claimed"),
    );
    if (owed.length === 0) return updates;
    const now = yield* DateTime.now;
    const open = owed.filter((task) => task.completedAt === null);
    if (open.length > 0) {
      const taskIds = open.map((task) => task.id);
      const { nodes, turnItems } = yield* projectionStore
        .getThreadRecords(captainThreadId, ["nodes", "turnItems"], {
          nodeIds: taskIds,
          turnItemNodeIds: taskIds,
          turnItemTypes: ["subagent"],
        })
        .pipe(mapDispatchError(command));
      for (const task of open) {
        const cancelled = cancelledAppOwnedTask(task, now);
        yield* writeAppOwnedTask({
          command,
          events,
          // A linked task's follower ends on its result, and must not stop the thread there.
          task:
            task.remoteChild === undefined
              ? cancelled
              : {
                  ...cancelled,
                  result: "Given back to the user.",
                  remoteChild: { ...task.remoteChild, stoppedThere: true },
                },
          nodes,
          turnItems,
          now,
        });
      }
    }
    const unheard = Map.groupBy(
      owed.filter((task) => task.completedAt !== null),
      (task) => task.runId,
    );
    for (const [parentRunId, tasks] of unheard) {
      if (parentRunId === null) continue;
      const updated = yield* dropDelegatedResults({
        command,
        events,
        parentThreadId: captainThreadId,
        parentRunId,
        tasks,
        now,
      });
      if (updated !== undefined) updates.set(updated, "delegatedCompletion");
    }
    return updates;
  });

  /** Ends every takeover of a thread that stops being a captain here, and what it waits for. */
  const giveBackAll = Effect.fnUntraced(function* (
    command: Extract<OrchestrationV2ServerCommand, { readonly threadId: ThreadId }>,
    familyIds: ReadonlyArray<ThreadId>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    const captain = yield* findThread(command.threadId);
    const givenBack = yield* giveBackTakenOverThreads(command, familyIds, events);
    return yield* dropCaptainTasks(
      command,
      command.threadId,
      {
        childThreadIds: [...givenBack],
        claimIds: (captain?.linkedThreads ?? []).map(({ claimId }) => claimId),
      },
      events,
    );
  });

  /**
   * Marks a thread's move in the captain's chat. Undoing a move its agent has not heard of takes
   * the marker of that move away instead, so nobody hears of either. A thread that did more work
   * before it came back is news all the same.
   */
  const emitCaptainThreadNotice = Effect.fnUntraced(function* (
    command: Extract<
      OrchestrationV2ServerCommand,
      { readonly type: "thread.captain.assign" | "thread.linked-thread.set" }
    >,
    captainThreadId: ThreadId,
    thread: Parameters<typeof captainThreadNotice>[2] & {
      readonly releasedAt?: string | undefined;
    },
    taken: boolean,
    now: DateTime.Utc,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    const { turnItems } = yield* projectionStore
      .getThreadRecords(captainThreadId, ["turnItems"], { turnItemTypes: ["system_notice"] })
      .pipe(mapDispatchError(command));
    const last = turnItems.findLast(
      (item) =>
        item.type === "system_notice" &&
        item.captainThread?.threadId === thread.id &&
        item.captainThread.environmentId === thread.environmentId &&
        item.captainThread.said === undefined &&
        item.status !== "cancelled",
    );
    const untold =
      last?.type === "system_notice" &&
      last.captainThread?.told === false &&
      last.captainThread.taken !== taken
        ? last
        : undefined;
    // A captain that takes the thread itself counts as told, and "Gave back" must not outlast that.
    const worked = Effect.fnUntraced(function* (givenBack: NonNullable<typeof untold>) {
      if (!taken || command.byCaptain) return false;
      // Only times by the clock of the thread's machine compare.
      if (thread.environmentId !== undefined) {
        if (thread.workedUntil == null) return false;
        // Without a link the user freed the thread on its own machine, which noted when.
        const before = givenBack.captainThread?.workedUntil;
        const since = before === undefined ? thread.releasedAt : before;
        return (
          since !== undefined &&
          (since === null || Date.parse(thread.workedUntil) > Date.parse(since))
        );
      }
      const workedUntil = yield* withdrawnNoticeEnd(thread.id);
      return workedUntil != null && DateTime.isGreaterThan(workedUntil, givenBack.updatedAt);
    });
    yield* emit(
      events,
      command,
    )({
      type: "turn-item.updated",
      threadId: captainThreadId,
      occurredAt: now,
      payload:
        untold && !(yield* worked(untold))
          ? { ...untold, status: "cancelled", updatedAt: now }
          : captainThreadNotice(command, captainThreadId, thread, taken, now),
    });
  });

  /** A captain that goes away stops waiting for the threads that only wait for a pull request. */
  const dropAwaitedPullRequests = Effect.fnUntraced(function* (
    command: Extract<OrchestrationV2ServerCommand, { readonly threadId: ThreadId }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    const captain = yield* findThread(command.threadId);
    if (captain?.captain == null) return undefined;
    const awaiting = yield* captainThreadsAwaitingPullRequests(captain).pipe(
      mapDispatchError(command),
    );
    return yield* dropCaptainTasks(command, captain.id, { childThreadIds: awaiting }, events);
  });

  /** The captain that runs a thread, directly or through one of its threads. */
  const captainRunning = Effect.fnUntraced(function* (thread: OrchestrationV2AppThread) {
    const seen = new Set<ThreadId>();
    let { lineage } = thread;
    while (
      lineage.relationshipToParent === "subagent" &&
      lineage.parentThreadId !== null &&
      !seen.has(lineage.parentThreadId)
    ) {
      seen.add(lineage.parentThreadId);
      const parent = yield* findThread(lineage.parentThreadId);
      if (parent === null || parent.deletedAt !== null) return null;
      if (parent.captain != null) return parent;
      lineage = parent.lineage;
    }
    return null;
  });

  /** Whether a captain, here or in a linked environment, can take this thread over. */
  const refuseTakeover = (thread: OrchestrationV2AppThread): string | undefined =>
    thread.archivedAt !== null
      ? "Unarchive the thread first."
      : thread.captain != null
        ? "A captain cannot run another captain."
        : !canBeCaptain(thread)
          ? "A subagent, side chat or workflow step cannot move to a captain."
          : thread.handoff != null
            ? "This thread is moving, or has moved, to another machine."
            : undefined;

  const dispatchCaptainClaim = Effect.fn("orchestrationV2.dispatch.captainClaim")(function* (
    command: Extract<OrchestrationV2InternalCommand, { readonly type: "thread.captain-claim.set" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    const { captain, claimId } = command;
    const thread = yield* projectionStore
      .getThread(command.threadId)
      .pipe(mapDispatchError(command));
    const now = yield* DateTime.now;
    const refused =
      thread.deletedAt !== null
        ? "The thread is deleted."
        : captain !== null
          ? refuseTakeover(thread)
          : thread.delegatedFrom?.claimId !== claimId
            ? "Another captain runs this thread now."
            : undefined;
    if (refused !== undefined) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: refused,
      });
    }
    yield* emitThreadLineage({
      command,
      events,
      thread:
        captain === null
          ? withoutCaptain(thread, now)
          : {
              ...thread,
              delegatedFrom: { ...captain, claimId },
              takenOver: { at: DateTime.formatIso(now), lineage: thread.lineage },
            },
      nestedIds: [],
      now,
    });
  });

  const dispatchLinkedThreadSet = Effect.fn("orchestrationV2.dispatch.linkedThreadSet")(function* (
    command: Extract<OrchestrationV2InternalCommand, { readonly type: "thread.linked-thread.set" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ): Effect.fn.Return<RunFieldUpdates | undefined, OrchestratorV2Error> {
    const { change } = command;
    const captain = yield* projectionStore
      .getThread(command.threadId)
      .pipe(mapDispatchError(command));
    const claims = captain.linkedThreads ?? [];
    const now = yield* DateTime.now;
    const added = change.type === "add" ? change.linked : undefined;
    if (added !== undefined) {
      yield* ensureCaptainsOn(command);
      if (!isCaptainHere(captain) || captain.deletedAt !== null || captain.archivedAt !== null) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "The other thread is not a captain.",
        });
      }
    }
    // Taken again, a thread the user freed unseen replaces what is left of the last time.
    const gone = claims.filter((claim) =>
      change.type === "add"
        ? claim.environmentId === change.linked.environmentId &&
          claim.threadId === change.linked.threadId
        : claim.claimId === change.claimId,
    );
    yield* emit(
      events,
      command,
    )({
      type: "thread.tags-updated",
      threadId: captain.id,
      providerInstanceId: captain.providerInstanceId,
      occurredAt: now,
      payload: {
        ...captain,
        linkedThreads: [
          ...claims.filter((claim) => !gone.includes(claim)),
          ...(added === undefined ? [] : [added]),
        ],
      },
    });
    const notify = ({ environmentId, threadId, title }: (typeof claims)[number]) =>
      emitCaptainThreadNotice(
        command,
        captain.id,
        {
          id: threadId,
          environmentId,
          title,
          workedUntil: command.workedUntil,
          releasedAt: command.releasedAt,
        },
        added !== undefined,
        now,
        events,
      );
    const dropped = yield* dropCaptainTasks(
      command,
      captain.id,
      { claimIds: gone.map(({ claimId }) => claimId) },
      events,
    );
    if (change.type === "remove") {
      // One whose role ended has no agent to tell.
      if (isCaptainHere(captain)) yield* Effect.forEach(gone, notify, { discard: true });
      return dropped;
    }
    const { runs, linked } = change;
    const { claimId, modelSelection, title } = linked;
    yield* notify(linked);
    if (runs.length === 0) return dropped;
    const owner = followUpOwnerRun(
      (yield* projectionStore
        .getThreadRecords(captain.id, ["runs"], {
          runStatuses: ["preparing", "starting", "running", "waiting"],
          includeLatestExecutedRun: true,
        })
        .pipe(mapDispatchError(command))).runs,
    );
    yield* reopenStoppedCohort(command, events, owner, now);
    const ordinal = yield* nextTurnItemOrdinal({ thread: captain });
    for (const [index, run] of runs.entries()) {
      yield* emitRemoteTask({
        command,
        events,
        key: CommandId.make(`${command.commandId}:${run.runId}`),
        parentThreadId: captain.id,
        owner,
        parentNodeId: null,
        ordinal: ordinal + index,
        prompt: title,
        title,
        // The driver runs there; this side only labels the task with it.
        driver: ProviderDriverKind.make("remote"),
        modelSelection,
        remoteChild: {
          environmentId: linked.environmentId,
          threadId: linked.threadId,
          label: linked.label,
          title,
          runId: run.runId,
          claimId,
        },
        createdBy: "user",
        completionWake: "always",
        status: run.queued ? "pending" : "running",
        now,
      });
    }
    if (owner !== null) dropped.set(owner.id, "delegatedCompletion");
    return dropped;
  });

  /** `nestedIds` are the threads that work for this one, read under their locks. */
  const dispatchThreadCaptainAssign = Effect.fn("orchestrationV2.dispatch.threadCaptainAssign")(
    function* (
      command: Extract<OrchestrationV2Command, { readonly type: "thread.captain.assign" }>,
      nestedIds: ReadonlyArray<ThreadId>,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    ): Effect.fn.Return<RunFieldUpdates | undefined, OrchestratorV2Error> {
      const refuse = (cause: string) =>
        new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause,
        });
      const thread = yield* projectionStore
        .getThread(command.threadId)
        .pipe(mapDispatchError(command));
      if (thread.deletedAt !== null) return yield* refuse("The thread is deleted.");
      const now = yield* DateTime.now;

      if (command.captainThreadId === null && thread.delegatedFrom?.claimId !== undefined) {
        if (
          command.expectedCaptainThreadId !== undefined &&
          command.expectedCaptainThreadId !== thread.delegatedFrom.threadId
        ) {
          return yield* refuse("Another captain runs this thread now.");
        }
        yield* emitThreadLineage({
          command,
          events,
          thread: withoutCaptain(thread, now),
          nestedIds: [],
          now,
        });
        return undefined;
      }
      if (command.captainThreadId === null) {
        const captainThreadId = thread.lineage.parentThreadId;
        const captain = captainThreadId === null ? null : yield* findThread(captainThreadId);
        if (
          captain?.captain == null ||
          thread.lineage.relationshipToParent !== "subagent" ||
          thread.lineage.workflowStep === true ||
          isProviderNativeSubagentThread(thread)
        ) {
          return yield* refuse("No captain runs this thread.");
        }
        if (
          command.expectedCaptainThreadId !== undefined &&
          command.expectedCaptainThreadId !== captain.id
        ) {
          return yield* refuse("Another captain runs this thread now.");
        }
        yield* emitThreadLineage({
          command,
          events,
          thread: withoutCaptain(thread, now),
          nestedIds,
          now,
        });
        yield* emitCaptainThreadNotice(command, captain.id, thread, false, now, events);
        return yield* dropCaptainTasks(
          command,
          captain.id,
          { childThreadIds: [thread.id] },
          events,
        );
      }

      yield* ensureCaptainsOn(command);
      const captain = yield* findThread(command.captainThreadId);
      if (captain === null || captain.deletedAt !== null || captain.captain == null) {
        return yield* refuse("The other thread is not a captain.");
      }
      if (captain.archivedAt !== null) return yield* refuse("Unarchive the thread first.");
      if (captain.handoff?.state === "departing" || captain.handoff?.state === "departed") {
        return yield* refuse("The captain is moving, or has moved, to another machine.");
      }
      const refused = refuseTakeover(thread);
      if (refused !== undefined) return yield* refuse(refused);
      const child: OrchestrationV2AppThread = {
        ...thread,
        lineage: {
          parentThreadId: captain.id,
          relationshipToParent: "subagent",
          rootThreadId: captain.lineage.rootThreadId,
        },
        takenOver: { at: DateTime.formatIso(now), lineage: thread.lineage },
      };
      yield* emitThreadLineage({ command, events, thread: child, nestedIds, now });
      yield* emitCaptainThreadNotice(command, captain.id, thread, true, now, events);

      const live = yield* readRunsForCaptain(projectionStore, thread.id).pipe(
        mapDispatchError(command),
      );
      if (!Arr.isReadonlyArrayNonEmpty(live)) return undefined;
      const parent = yield* projectionStore
        .getThreadRecords(captain.id, ["runs"], {
          runStatuses: ["preparing", "starting", "running", "waiting"],
          includeLatestExecutedRun: true,
        })
        .pipe(mapDispatchError(command));
      const owner = followUpOwnerRun(parent.runs);
      yield* emitChildTask({
        command,
        events,
        child,
        parent,
        owner,
        runs: live,
        createdBy: "user",
        prompt: thread.title,
        now,
      });
      return new Map<RunId, "delegatedCompletion" | "delegatedTaskId">([
        ...(owner === null ? [] : [[owner.id, "delegatedCompletion"] as const]),
        ...live.map((run) => [run.id, "delegatedTaskId"] as const),
      ]);
    },
  );

  /** Lifts the fence from a thread that was moved here; see the command. */
  const dispatchThreadLinkOriginAdopt = Effect.fn("orchestrationV2.dispatch.threadLinkOriginAdopt")(
    function* (
      command: Extract<
        OrchestrationV2InternalCommand,
        { readonly type: "thread.link-origin.adopt" }
      >,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    ) {
      const { thread } = yield* projectionStore
        .getThreadRecords(command.threadId, [])
        .pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
          ),
        );
      if (thread.deletedAt !== null) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Thread ${thread.id} is deleted.`,
        });
      }
      if (thread.linkOrigin === undefined || thread.linkOrigin.adopted === true) return;
      const now = yield* DateTime.now;
      yield* emit(
        events,
        command,
      )({
        type: "thread.metadata-updated",
        threadId: command.threadId,
        providerInstanceId: thread.providerInstanceId,
        occurredAt: now,
        payload: { ...thread, linkOrigin: { ...thread.linkOrigin, adopted: true }, updatedAt: now },
      });
    },
  );

  /** Makes a thread of its own of one whose claimed parent has no task for it; see the command. */
  const dispatchThreadDelegatedFromRelease = Effect.fn(
    "orchestrationV2.dispatch.threadDelegatedFromRelease",
  )(function* (
    command: Extract<
      OrchestrationV2InternalCommand,
      { readonly type: "thread.delegated-from.release" }
    >,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    // t3_thread_launch gives the message that starts a thread the thread's own id.
    const launchMessageId = MessageId.make(command.threadId);
    const { thread, messages } = yield* projectionStore
      .getThreadRecords(command.threadId, ["messages"], { messageIds: [launchMessageId] })
      .pipe(
        Effect.mapError(
          (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
        ),
      );
    const { delegatedFrom, ...released } = thread;
    if (
      delegatedFrom == null ||
      delegatedFrom.environmentId !== command.environmentId ||
      delegatedFrom.threadId !== command.parentThreadId ||
      !hasReleasableDelegationClaim(thread)
    )
      return;
    const launch = messages.find((message) => message.id === launchMessageId);
    const sender = launch?.linkedSender;
    yield* emit(
      events,
      command,
    )({
      // Like a group change, this is organization and not activity: it keeps `updatedAt`,
      // and unlike a metadata update it announces no old result again.
      type: "thread.tags-updated",
      threadId: command.threadId,
      providerInstanceId: thread.providerInstanceId,
      occurredAt: yield* DateTime.now,
      payload: {
        ...released,
        launchedFrom:
          sender !== undefined
            ? {
                environmentId: sender.environmentId,
                threadId: sender.threadId,
                title: sender.title,
              }
            : launch?.senderThreadId !== undefined
              ? { threadId: launch.senderThreadId }
              : command.sameEnvironment === true
                ? { threadId: delegatedFrom.threadId, title: delegatedFrom.title }
                : delegatedFrom,
      },
    });
  });

  /** Moves a thread through a handoff to a linked environment; see the command. */
  const dispatchThreadHandoffUpdate = Effect.fn("orchestrationV2.dispatch.threadHandoffUpdate")(
    function* (
      command: Extract<OrchestrationV2InternalCommand, { readonly type: "thread.handoff.update" }>,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    ) {
      const projection = yield* projectionStore
        .getThreadRecords(command.threadId, ["runs"], {
          runStatuses: ORCHESTRATION_V2_HANDOFF_BLOCKING_RUN_STATUSES,
        })
        .pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
          ),
        );
      const thread = projection.thread;
      const reject = (cause: string) =>
        new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause,
        });
      if (thread.deletedAt !== null) return yield* reject(`Thread ${thread.id} is deleted.`);
      const current = thread.handoff?.state ?? null;
      if (current !== command.expected) {
        return yield* reject(
          current === null
            ? "This thread is not being moved."
            : `This thread's move is ${current}, not ${command.expected ?? "absent"}.`,
        );
      }
      const next = command.handoff?.state ?? null;
      if (next === "departing" && projection.runs.length > 0) {
        return yield* reject("A thread moves only while no turn runs or waits on it.");
      }
      const now = yield* DateTime.now;
      if (command.acceptRequestId !== undefined) {
        const handoff = command.handoff;
        if (handoff?.state !== "pending" && handoff?.state !== "departing") {
          return yield* reject("A move request can only be accepted when starting a move.");
        }
        const request = yield* projectionStore
          .getTurnItem({ threadId: command.threadId, itemId: command.acceptRequestId })
          .pipe(
            Effect.mapError(
              (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
            ),
          );
        if (request?.type !== "handoff_request" || request.handoffStatus !== "pending") {
          return yield* reject("This request to move the thread was already answered.");
        }
        const run =
          request.runId === null
            ? undefined
            : yield* projectionStore
                .getRun(command.threadId, request.runId)
                .pipe(
                  Effect.mapError(
                    (cause) =>
                      new OrchestratorProjectionError({ threadId: command.threadId, cause }),
                  ),
                );
        if (run === undefined) return yield* reject("The move request's run no longer exists.");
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
          payload: {
            ...request,
            handoffStatus: "accepted",
            status: "completed",
            completedAt: now,
            updatedAt: now,
            acceptedEnvironmentId: handoff.environmentId,
            acceptedLabel: handoff.label,
            acceptedHandoffId: handoff.handoffId,
          },
        });
      }
      // The agent that asked reads its card, not the thread's move.
      const failed = command.handoff?.state === "failed" ? command.handoff : undefined;
      if (failed !== undefined) {
        const { turnItems } = yield* projectionStore
          .getThreadRecords(command.threadId, ["turnItems"], {
            turnItemTypes: ["handoff_request"],
            messageRoles: [],
          })
          .pipe(
            Effect.mapError(
              (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
            ),
          );
        for (const request of turnItems) {
          if (
            request.type !== "handoff_request" ||
            request.handoffStatus !== "accepted" ||
            request.acceptedHandoffId !== failed.handoffId ||
            request.failure !== undefined
          ) {
            continue;
          }
          const run =
            request.runId === null
              ? undefined
              : yield* projectionStore
                  .getRun(command.threadId, request.runId)
                  .pipe(
                    Effect.mapError(
                      (cause) =>
                        new OrchestratorProjectionError({ threadId: command.threadId, cause }),
                    ),
                  );
          if (run === undefined) continue;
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
            payload: {
              ...request,
              failure: failed.lastError,
              updatedAt: now,
            },
          });
        }
      }
      const { handoff: _previous, ...rest } = thread;
      yield* emit(
        events,
        command,
      )({
        type: "thread.metadata-updated",
        threadId: command.threadId,
        providerInstanceId: thread.providerInstanceId,
        occurredAt: now,
        payload: {
          ...rest,
          ...(command.handoff === null ? {} : { handoff: command.handoff }),
          updatedAt: now,
        },
      });
    },
  );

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
      .getThreadRecords(command.parentThreadId, ["runs", "subagents"], {
        runStatuses: ["preparing", "starting", "running", "waiting"],
      })
      .pipe(
        Effect.mapError(
          (cause) => new OrchestratorProjectionError({ threadId: command.parentThreadId, cause }),
        ),
      );
    // A follow-up to a task there binds as one to a child here does.
    const { claimId } = command.remoteChild;
    if (claimId !== undefined && !holdsClaim(parentProjection.thread, claimId)) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: "This captain no longer runs that thread.",
      });
    }
    const followsUp =
      claimId !== undefined ||
      parentProjection.subagents.some(
        (task) =>
          task.remoteChild?.environmentId === command.remoteChild.environmentId &&
          task.remoteChild.threadId === command.remoteChild.threadId,
      );
    // Finding the last run scans the parent's history, so only an idle parent's follow-up does it.
    const parentRuns =
      followsUp && parentProjection.runs.length === 0
        ? (yield* projectionStore
            .getThreadRecords(command.parentThreadId, ["runs"], {
              runStatuses: [],
              includeLatestExecutedRun: true,
            })
            .pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestratorProjectionError({ threadId: command.parentThreadId, cause }),
              ),
            )).runs
        : parentProjection.runs;
    const parentRun = parentRuns.find((candidate) => candidate.id === command.parentRunId);
    if (
      parentRun === undefined ||
      (followsUp ? parentRun.id !== followUpOwnerRun(parentRuns)?.id : !isActiveRun(parentRun)) ||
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
    yield* emitRemoteTask({
      command,
      events,
      key: command.commandId,
      parentThreadId: command.parentThreadId,
      owner: parentRun,
      parentNodeId: command.parentNodeId,
      ordinal: yield* nextTurnItemOrdinal(parentProjection),
      prompt: command.task,
      title: command.title ?? null,
      driver: command.driver,
      modelSelection: command.modelSelection,
      remoteChild: command.remoteChild,
      createdBy: "agent",
      completionWake: command.completionWake,
      status: command.queued === true ? "pending" : "running",
      now: yield* DateTime.now,
    });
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
    const parentProjection = yield* loadProjectionForCommand(
      command,
      ["runs", "subagents", "nodes", "turnItems"],
      {
        runStatuses: ["queued"],
        subagentIds: [command.taskId],
        turnItemTypes: ["subagent"],
        nodeIds: [command.taskId],
        turnItemNodeIds: [command.taskId],
      },
    );
    const task = parentProjection.subagents.find(
      (candidate) => candidate.id === command.taskId && candidate.origin === "app_owned",
    );
    if (task?.remoteChild === undefined) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Delegated task ${command.taskId} is not a remote task of thread ${command.parentThreadId}.`,
      });
    }
    if (
      command.stoppedThere === "stopped" &&
      (command.stopCount ?? 0) !== (task.remoteChild.stopCount ?? 0)
    )
      return;
    const remoteChild =
      command.stoppedThere === undefined
        ? task.remoteChild
        : { ...task.remoteChild, stoppedThere: true };
    // The first result stands; a repeated follower report records nothing, which
    // the dispatcher refuses. A stop there after the result is still recorded, but
    // a run that ended by itself does not settle a stop the task here still owes.
    if (task.result !== null) {
      // A Stop or cancel here that lost the race to the result still owes its stop.
      if (command.stoppedThere === undefined) {
        yield* emitRemoteStopOwed(events, command, task, task.remoteChild);
        return;
      }
      const owesStop =
        task.status === "cancelled" ||
        task.status === "interrupted" ||
        task.remoteChild.stoppedThere === false;
      if (
        task.remoteChild.stoppedThere === true ||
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
    // Cancelling a wake can move delivery to a sibling between the follower's lookup
    // and this commit. Check who owns the answer now, under the parent lock.
    const owner =
      command.remoteResultRunId === undefined
        ? undefined
        : (yield* loadProjectionForCommand(command, ["subagents"], {
            subagentRemoteResult: {
              environmentId: remoteChild.environmentId,
              threadId: remoteChild.threadId,
              runId: command.remoteResultRunId,
            },
          })).subagents[0];
    // The parent already knows about its own confirmed cancel. A cancellation on the
    // peer or a warning that the stop didn't reach it still needs to wake the parent.
    const cancelledHere = command.status === "cancelled" && command.stoppedThere === "stopped";
    const now = yield* DateTime.now;
    // A captain that had not run when it took the thread over has its wake owned by a later run.
    const runId =
      task.runId ??
      (remoteChild.claimId === undefined
        ? null
        : (followUpOwnerRun(
            (yield* loadProjectionForCommand(command, ["runs"], {
              runStatuses: ["preparing", "starting", "running", "waiting"],
              includeLatestExecutedRun: true,
            })).runs,
          )?.id ?? null));
    const updatedTask: OrchestrationV2Subagent = {
      ...(cancelledHere ? cancelledAppOwnedTask(task, now) : task),
      runId,
      remoteChild,
      status: command.status,
      result: command.result,
      ...(command.remoteResultRunId === undefined
        ? {}
        : { remoteResultRunId: command.remoteResultRunId }),
      ...(command.openQuestionRequestIds === undefined
        ? {}
        : { openQuestionRequestIds: command.openQuestionRequestIds }),
      ...(owner !== undefined && task.completionDelivery === undefined
        ? {
            completionDelivery: {
              state: "disposed",
              observedByRunId: null,
              sharedRemoteResult: true,
            },
          }
        : {}),
      ...(command.executedModel === undefined ? {} : { executedModel: command.executedModel }),
      completedAt: now,
      updatedAt: now,
    };
    yield* emitRemoteTaskCompletion(command, events, updatedTask, now);
    const emitEvent = emit(events, command);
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
    const questionPrefix = remoteQuestionMessagePrefix(task.id);
    const queuedQuestionRuns = parentProjection.runs.filter(
      (run) => run.status === "queued" && run.userMessageId?.startsWith(questionPrefix) === true,
    );
    if (queuedQuestionRuns.length > 0) {
      const questionRecords = yield* projectionStore
        .getThreadRecords(command.parentThreadId, ["nodes", "attempts"], {
          nodeIds: queuedQuestionRuns.flatMap((run) =>
            run.rootNodeId === null ? [] : [run.rootNodeId],
          ),
          attemptIds: queuedQuestionRuns.flatMap((run) =>
            run.activeAttemptId === null ? [] : [run.activeAttemptId],
          ),
        })
        .pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: command.parentThreadId, cause }),
          ),
        );
      const endedAt = yield* withdrawnNoticeEnd(command.parentThreadId);
      for (const run of queuedQuestionRuns) {
        yield* emitQueuedRunCancellation({
          command,
          events,
          projection: questionRecords,
          run,
          now,
          endedAt,
        });
      }
    }
    // A turn's end is written outside this lock, so the commit keeps that run's latest state.
    return runId ?? undefined;
  });

  /** Runs a pending remote task: the queued run there that carries it started. */
  const dispatchRemoteDelegatedTaskStart = Effect.fn(
    "orchestrationV2.dispatch.remoteDelegatedTaskStart",
  )(function* (
    command: Extract<
      OrchestrationV2InternalCommand,
      { readonly type: "delegated_task.remote.start" }
    >,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    const parentProjection = yield* projectionStore
      .getThreadRecords(command.parentThreadId, ["subagents", "nodes", "turnItems"], {
        subagentIds: [command.taskId],
        nodeIds: [command.taskId],
        turnItemNodeIds: [command.taskId],
        turnItemTypes: ["subagent"],
      })
      .pipe(
        Effect.mapError(
          (cause) => new OrchestratorProjectionError({ threadId: command.parentThreadId, cause }),
        ),
      );
    const task = parentProjection.subagents.find(
      (candidate) =>
        candidate.id === command.taskId &&
        candidate.origin === "app_owned" &&
        candidate.remoteChild !== undefined &&
        candidate.status === "pending" &&
        candidate.result === null,
    );
    if (task === undefined) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Delegated task ${command.taskId} is not a pending remote task of thread ${command.parentThreadId}.`,
      });
    }
    const now = yield* DateTime.now;
    const emitEvent = emit(events, command);
    yield* emitEvent({
      type: "subagent.updated",
      threadId: command.parentThreadId,
      ...(task.runId === null ? {} : { runId: task.runId }),
      nodeId: task.id,
      driver: task.driver,
      occurredAt: now,
      payload: { ...task, status: "running", updatedAt: now },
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
        payload: { ...node, status: "running" },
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
        payload: { ...item, status: "running", updatedAt: now } as OrchestrationV2TurnItem,
      });
    }
  });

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
      .getThreadRecords(command.parentThreadId, ["subagents"], { subagentIds: [command.taskId] })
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
          ...remoteChild,
          stoppedThere: false,
          stopCount: (remoteChild.stopCount ?? 0) + 1,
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
    const parentThreadId = command.parentThreadId;
    const { thread, subagents } = yield* projectionStore
      .getThreadRecords(parentThreadId, ["subagents"], { subagentIds: [command.taskId] })
      .pipe(
        Effect.mapError(
          (cause) => new OrchestratorProjectionError({ threadId: parentThreadId, cause }),
        ),
      );
    const task = subagents.find((candidate) => candidate.origin === "app_owned");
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
    // Unset or pending means no wake is reserved yet. A claimed task already has one, even if the
    // parent run ended since, so planning it again would duplicate the wake.
    const planRecords =
      command.completionWake === "always" &&
      isTerminalDelegatedTaskStatus(task.status) &&
      (task.completionDelivery === undefined || task.completionDelivery.state === "pending")
        ? yield* readDelegatedCompletionPlanRecords(parentThreadId, task).pipe(
            Effect.mapError(
              (cause) => new OrchestratorProjectionError({ threadId: parentThreadId, cause }),
            ),
          )
        : undefined;
    const completionPlan =
      planRecords?.parentRun !== undefined && planRecords.parentRun.status !== "rolled_back"
        ? yield* planDelegatedCompletionDelivery({
            parentProjection: planRecords,
            parentRun: planRecords.parentRun,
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
    if (completionPlan.parentRun !== undefined) {
      yield* emitEvent({
        type: "run.updated",
        threadId: command.parentThreadId,
        runId: completionPlan.parentRun.id,
        ...(completionPlan.parentRun.rootNodeId === null
          ? {}
          : { nodeId: completionPlan.parentRun.rootNodeId }),
        providerInstanceId: completionPlan.parentRun.providerInstanceId,
        occurredAt: now,
        payload: completionPlan.parentRun,
      });
    }
    if (completionPlan.message !== undefined) {
      yield* emitEvent({
        type: "message.updated",
        threadId: command.parentThreadId,
        ...(completionPlan.message.runId === null ? {} : { runId: completionPlan.message.runId }),
        ...(completionPlan.message.nodeId === null
          ? {}
          : { nodeId: completionPlan.message.nodeId }),
        providerInstanceId:
          completionPlan.parentRun?.providerInstanceId ?? thread.providerInstanceId,
        occurredAt: now,
        payload: completionPlan.message,
      });
    }
    return completionPlan.parentRun?.id;
  });

  const dispatchCreatedThreadRecord = Effect.fn("orchestrationV2.dispatch.createdThreadRecord")(
    function* (
      command: Extract<OrchestrationV2Command, { readonly type: "thread.created.record" }>,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    ) {
      const parentProjection = yield* projectionStore
        .getRunProviderRecords(command.parentThreadId, command.parentRunId, command.parentNodeId)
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
        .getThreadRecords(command.targetThreadId, ["runs"], {
          runIds: command.targetRunId === null ? [] : [command.targetRunId],
        })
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

  /** Like a tag, a captain's status is not activity: it neither moves the thread nor wakes it. */
  const dispatchCaptainStatusRecord = Effect.fn("Orchestrator.dispatchCaptainStatusRecord")(
    function* (
      command: Extract<OrchestrationV2InternalCommand, { readonly type: "captain_status.record" }>,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    ) {
      const { thread, runs } = yield* projectionStore
        .getThreadRecords(command.threadId, ["runs"], {
          runStatuses: ["preparing", "starting", "running", "waiting"],
          includeLatestExecutedRun: true,
        })
        .pipe(mapDispatchError(command));
      const run = runs.find((candidate) => candidate.id === command.runId);
      if (
        thread.captain == null ||
        run === undefined ||
        (command.status === null
          ? // A later run speaks for itself, so an ended one no longer clears what it said.
            latestExecutedRun(runs)?.id !== run.id
          : !isActiveRun(run) ||
            // Stop cleared the status; one set after it would claim work that ended.
            (yield* stopReachedRun(command, command.threadId, run.id)))
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "Cannot set a status without an active captain turn.",
        });
      }
      const { status: _status, ...captain } = thread.captain;
      yield* emit(
        events,
        command,
      )({
        type: "thread.tags-updated",
        threadId: command.threadId,
        providerInstanceId: thread.providerInstanceId,
        occurredAt: yield* DateTime.now,
        payload: {
          ...thread,
          captain: command.status === null ? captain : { ...captain, status: command.status },
        },
      });
    },
  );

  /** Opens a question that waits for the user without holding up the captain's turn. */
  const dispatchCaptainQuestionRecord = Effect.fn("Orchestrator.dispatchCaptainQuestionRecord")(
    function* (
      command: Extract<
        OrchestrationV2InternalCommand,
        { readonly type: "captain_question.record" }
      >,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    ) {
      const projection = yield* projectionStore
        .getThreadRecords(command.threadId, ["runs", "nodes", "attempts", "providerTurns"])
        .pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
          ),
        );
      const run = projection.runs.find((candidate) => candidate.id === command.runId);
      if (
        projection.thread.captain == null ||
        run === undefined ||
        run.rootNodeId === null ||
        !isActiveRun(run) ||
        // Stop has settled what the turn asked; a card recorded after it would never leave.
        (yield* stopReachedRun(command, command.threadId, run.id))
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "Cannot ask the user without an active captain turn.",
        });
      }
      const now = yield* DateTime.now;
      const requestId = RuntimeRequestId.make(`runtime-request:captain:${command.commandId}`);
      const nodeId = NodeId.make(`node:captain-question:${command.commandId}`);
      const providerTurnId = providerTurnForRun(projection, run)?.id ?? null;
      const scope = {
        threadId: command.threadId,
        runId: run.id,
        nodeId,
        providerInstanceId: run.providerInstanceId,
        occurredAt: now,
      };
      const emitEvent = emit(events, command);
      yield* emitEvent({
        ...scope,
        type: "node.updated",
        payload: {
          id: nodeId,
          threadId: command.threadId,
          runId: run.id,
          parentNodeId: run.rootNodeId,
          rootNodeId: run.rootNodeId,
          kind: "user_input_request",
          status: "waiting",
          countsForRun: false,
          providerThreadId: run.providerThreadId,
          providerTurnId,
          nativeItemRef: null,
          runtimeRequestId: requestId,
          checkpointScopeId: null,
          startedAt: now,
          completedAt: null,
        },
      });
      yield* emitEvent({
        ...scope,
        type: "runtime-request.updated",
        payload: {
          id: requestId,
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
        ...scope,
        type: "turn-item.updated",
        payload: {
          id: TurnItemId.make(`turn-item:captain-question:${command.commandId}`),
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
          requestId,
          responseMode: "message",
          questions: [
            {
              id: "question",
              header: "Question",
              question: command.question,
              options: command.choices.map((label) => ({ label, description: label })),
            },
          ],
        },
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

  /** Records or updates the card for a move an agent asked the user to make. */
  const dispatchHandoffRequestRecord = Effect.fn("orchestrationV2.dispatch.handoffRequestRecord")(
    function* (
      command: Extract<OrchestrationV2InternalCommand, { readonly type: "handoff_request.record" }>,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    ) {
      const projection = yield* projectionStore
        .getRunCardRecords(command.threadId, command.runId, command.nodeId, "handoff_request")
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
        (existing.type !== "handoff_request" || existing.runId !== command.runId)
      ) {
        return yield* fail(
          `Turn item ${command.turnItemId} is not a move request of run ${command.runId}.`,
        );
      }
      // An answered card stays answered, so a late close cannot reopen or relabel it.
      if (existing !== undefined && existing.handoffStatus !== "pending") {
        if (command.handoffStatus === "declined") {
          return yield* fail("This request to move the thread was already answered.");
        }
        return;
      }
      if (existing !== undefined && command.handoffStatus === "pending") return;
      if (run === undefined) return yield* fail(`Run ${command.runId} does not exist.`);
      // Only a new card must sit on the run's current root: a steering restart can replace it.
      if (existing === undefined && run.rootNodeId !== command.nodeId) {
        return yield* fail(`Node ${command.nodeId} is not the root of run ${command.runId}.`);
      }
      const nodeId = existing?.nodeId ?? command.nodeId;
      const now = yield* DateTime.now;
      const pending = command.handoffStatus === "pending";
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
            : command.handoffStatus === "accepted"
              ? "completed"
              : "cancelled",
          title: "Move this thread",
          startedAt: existing?.startedAt ?? now,
          completedAt: pending ? null : now,
          updatedAt: now,
          type: "handoff_request",
          ...(command.environmentId === undefined ? {} : { environmentId: command.environmentId }),
          ...(command.label === undefined ? {} : { label: command.label }),
          ...(command.projectId === undefined ? {} : { projectId: command.projectId }),
          ...(command.continuationPrompt === undefined
            ? {}
            : { continuationPrompt: command.continuationPrompt }),
          handoffStatus: command.handoffStatus,
          ...(command.acceptedEnvironmentId === undefined
            ? {}
            : { acceptedEnvironmentId: command.acceptedEnvironmentId }),
          ...(command.acceptedLabel === undefined ? {} : { acceptedLabel: command.acceptedLabel }),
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
          notification: { ...wake.notification, sourceRunId: run.id },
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
   * Closes the link cards still waiting for the user. Their agent stopped
   * waiting long ago, so nobody is woken: stopping, settling or archiving the
   * thread means the user is done with it.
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
      command: Extract<OrchestrationV2Command, { readonly type: "runtime-request.respond" }>,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
      effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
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
      if (
        command.decision === "acceptAlways" &&
        approvalTurnItem?.type === "approval_request" &&
        approvalTurnItem.options?.some(
          (option) => option.decision === "acceptAlways" && option.scope === "project",
        ) &&
        !(yield* CanRememberProjectApproval)
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "Changing project tool approvals requires permission to change settings.",
        });
      }
      // Adapters forward answer keys verbatim, so a key that names no question is lost silently.
      if (
        runtimeRequest.responseCapability.type === "live" &&
        approvalTurnItem?.type === "user_input_request" &&
        answers !== undefined
      ) {
        const questionIds = new Set(approvalTurnItem.questions.map((question) => question.id));
        const unknownKey = Object.keys(answers).find((key) => !questionIds.has(key));
        if (unknownKey !== undefined) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: `No question has the id "${unknownKey}". Key each answer by a question id.`,
          });
        }
      }
      const resolvedNodeStatus =
        command.decision === "decline" || command.decision === "cancel"
          ? ("cancelled" as const)
          : ("completed" as const);
      let answerModel: ModelSelection | undefined;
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
        const { thread, runs } = yield* projectionStore
          .getThreadRecords(command.threadId, ["runs"], {
            runStatuses: command.modelSelection
              ? ["preparing", "starting", "running", "waiting", "queued"]
              : [],
          })
          .pipe(mapDispatchError(command));
        yield* refuseMovedThread(command, thread.handoff);
        if (runs.length === 0) answerModel = command.modelSelection;
        const settings = yield* serverSettings.getSettings.pipe(Effect.orDie);
        if (
          !resolveProjectProviderInstanceEnabled(
            settings,
            thread.projectId,
            answerModel?.instanceId ?? thread.providerInstanceId,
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
          const hasAttachments = !!command.attachmentsByQuestionId?.[question.id]?.length;
          const answered = isQuestionAnswered(question, answer, hasAttachments);
          // Clients send "" for a skipped optional question.
          if (!answered && !hasAttachments) {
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
          replies.push(`${question.question}\n${formatQuestionReplyText(question, answer)}`);
        }
        if (replies.length === 0) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: "Enter an answer before sending.",
          });
        }
      }

      if (
        runtimeRequest.responseCapability.type === "live" &&
        approvalTurnItem?.type === "user_input_request" &&
        resolvedNodeStatus === "completed"
      ) {
        for (const question of approvalTurnItem.questions) {
          const answer = answers?.[question.id];
          const hasAttachments = !!command.attachmentsByQuestionId?.[question.id]?.length;
          if (!isQuestionAnswered(question, answer, hasAttachments)) continue;
          replies.push(`${question.question}\n${formatQuestionReplyText(question, answer)}`);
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
      };
      const emitEvent = emit(events, command);
      const requestNode = context.node;
      // A live answer already reached the agent; clients fold its record into the question card.
      // Without a stamped responder the answer stays only on the question, not as anyone's message.
      const userReply =
        command.feedback !== undefined
          ? {
              messageId: MessageId.make(`approval-feedback:${command.requestId}`),
              text: command.feedback,
              createdBy: "user" as const,
              creationSource: "server" as const,
            }
          : runtimeRequest.responseCapability.type === "live" &&
              replies.length > 0 &&
              command.createdBy !== undefined
            ? {
                messageId: MessageId.make(`async-answer:${command.requestId}`),
                text: replies.join("\n\n"),
                createdBy: command.createdBy,
                creationSource: command.creationSource ?? "server",
              }
            : undefined;
      if (userReply !== undefined) {
        const { messageId } = userReply;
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
            text: userReply.text,
            attachments: [],
            streaming: false,
            createdBy: userReply.createdBy,
            creationSource: userReply.creationSource,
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
            text: userReply.text,
            attachments: [],
            createdBy: userReply.createdBy,
            creationSource: userReply.creationSource,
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
                  ...(command.answeredBy === undefined ? {} : { answeredBy: command.answeredBy }),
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
        const answer = {
          type: "message.dispatch" as const,
          commandId: command.commandId,
          threadId: command.threadId,
          messageId: MessageId.make(`async-answer:${command.requestId}`),
          text: replies.join("\n\n"),
          attachments: Object.values(command.attachmentsByQuestionId ?? {}).flat(),
          createdBy: "user" as const,
          // A person's answer keeps their client so it counts like a typed reply.
          creationSource:
            command.createdBy === "user" ? (command.creationSource ?? "server") : "server",
          ...(answerModel === undefined ? {} : { modelSelection: answerModel }),
          dispatchMode,
        };
        yield* dispatchMessage(answer, events, effects, {
          preserveQueueHold: true,
          askingProviderThreadId: approvalTurnItem?.providerThreadId ?? undefined,
          answeredRunId: requestNode?.runId ?? undefined,
        });
        return yield* recordSubagentFollowup(answer, events, requestNode?.runId ?? undefined).pipe(
          mapDispatchError(answer),
        );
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

  /**
   * What the user writes to a captain instead of an answer settles its open questions: they have
   * read them, and the captain asks again if it still needs to know. The end of the role
   * settles them too.
   */
  const closeCaptainQuestions = Effect.fn("Orchestrator.closeCaptainQuestions")(function* (
    command: Extract<
      OrchestrationV2Command,
      { readonly type: "message.dispatch" | "thread.captain.set" }
    >,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
  ) {
    const { runtimeRequests } = yield* projectionStore
      .getThreadRecords(command.threadId, ["runtimeRequests"], {
        runtimeRequestStatuses: ["pending"],
      })
      .pipe(mapDispatchError(command));
    for (const request of runtimeRequests) {
      if (request.kind !== "user_input" || request.responseCapability.type !== "message") continue;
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
  });

  const ensureQueueProviderAvailable = Effect.fnUntraced(function* (
    command: Extract<
      OrchestrationV2Command,
      { readonly type: "queue.resume" | "queued-run.start" | "queued-message.promote-to-steer" }
    >,
    { thread, runs }: Pick<OrchestrationV2ThreadProjection, "thread" | "runs">,
    instanceId: ProviderInstanceId,
    automaticStartAt?: DateTime.Utc,
  ) {
    // A manual start only honors a usage limit on the latest executed run.
    const latest = latestExecutedRun(
      automaticStartAt === undefined
        ? runs
        : runs.filter((run) => run.providerInstanceId === instanceId),
    );
    if (latest?.status === "failed" && latest.providerInstanceId === instanceId) {
      const failure = yield* loadProjectionForCommand(command, ["turnItems", "providerSessions"], {
        turnItemTypes: ["error"],
        turnItemStatuses: ["failed"],
        turnItemRunId: latest.id,
      });
      if (usageLimitHoldsQueue({ ...failure, runs }, instanceId, automaticStartAt)) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "Continue the limited thread before resuming its queue.",
        });
      }
    }
    if (
      command.type !== "queue.resume" &&
      instanceDisabledForProject(
        yield* serverSettings.getSettings.pipe(Effect.orDie),
        thread.projectId,
        instanceId,
      )
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Provider instance ${instanceId} is disabled for this project. Choose another provider or enable it before sending this message.`,
      });
    }
  });

  const dispatchQueuedMessagePromoteToSteer = Effect.fn(
    "Orchestrator.dispatchQueuedMessagePromoteToSteer",
  )(function* (
    command: Extract<OrchestrationV2Command, { readonly type: "queued-message.promote-to-steer" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
    startsQueuedRun: Ref.Ref<boolean>,
  ) {
    const loadRecords = (recentCommandRuns?: ProjectionRecordFilter["recentCommandRuns"]) =>
      loadProjectionForCommand(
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
        {
          // User messages measure a restart's model switch. Steering reads root and live nodes only.
          turnItemTypes: ["user_message"],
          messageRoles: ["user"],
          omitSettledLeafNodes: true,
          omitSettledSubagents: true,
          ...(recentCommandRuns === undefined ? {} : { recentCommandRuns }),
        },
      );
    let projection = yield* loadRecords({
      keepRunIds: [command.queuedRunId, command.targetRunId],
      omitOlderCompletedRuns: "dispatch",
    });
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
    const goalCommand = yield* goalCommandFor(command, queuedMessage, modelSelection.instanceId);
    const target = projection.runs.find((run) => run.id === command.targetRunId);
    const targetMessage = projection.messages.find(
      (message) => message.id === target?.userMessageId,
    );
    const unattendedRefusal = new OrchestratorDispatchError({
      commandId: command.commandId,
      commandType: command.type,
      cause: "The current turn can't take this message as is, so it stays queued.",
    });
    // Unlike Send now, a scheduled task's promotion never skips, stops, reorders or restarts.
    if (
      command.unattended === true &&
      (parseGoalCommand(queuedMessage) !== null ||
        isSlashCommand(queuedMessage) ||
        !unattendedSteerAllowed(
          projection,
          command.targetRunId,
          modelSelection,
          queuedMessage.attachments.length > 0,
        ))
    ) {
      return yield* unattendedRefusal;
    }
    const restartAttempt = command.restartForSkillAttemptId;
    const staleRestart = () =>
      new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: "The turn or queue changed. Check the queue and try again.",
      });
    if (
      restartAttempt !== undefined &&
      (command.unattended === true ||
        target === undefined ||
        !isLiveRun(target) ||
        queuedRun.queueHeld === true ||
        (targetMessage !== undefined && isCompactionCommandMessage(targetMessage)))
    ) {
      return yield* staleRestart();
    }
    const releaseHold = Effect.gen(function* () {
      if (queuedRun.queueHeld !== true) return queuedRun;
      // Released first in line, a message that cannot start would keep the rest of the queue waiting.
      yield* ensureQueueProviderAvailable(
        command,
        projection,
        modelSelection.instanceId,
        projection.runs.some(isActiveRun) ? now : undefined,
      );
      if (worktreeSetupBlocksQueue(projection)) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "Retry worktree setup or choose a workspace before resuming the queue.",
        });
      }
      return { ...queuedRun, queueHeld: false };
    });
    // The running turn can take a steer whose own provider could not start it, so that one only
    // keeps its hold in case the steer misses the turn.
    const releaseHoldIfStartable = releaseHold.pipe(Effect.orElseSucceed(() => queuedRun));
    // The ended turn's reaction already skipped this message, so nothing else would start it.
    const startsReleased =
      queuedRun.queueHeld === true && target !== undefined && !isLiveRun(target);
    // A compacting turn cannot take steering input, so steering skips the compaction instead.
    if (
      target !== undefined &&
      (startsReleased || (targetMessage !== undefined && isCompactionCommandMessage(targetMessage)))
    ) {
      if (startsReleased) yield* Ref.set(startsQueuedRun, true);
      if (goalCommand !== null) {
        yield* ensureGoalCommandSupported(command, queuedMessage, modelSelection.instanceId);
      }
      const stops =
        isLiveRun(target) && !(yield* stopReachedRun(command, command.threadId, target.id));
      return yield* stopRunForQueuedCommand({
        command,
        events,
        effects,
        projection,
        queuedRun: yield* releaseHold,
        releasesHold: queuedRun.queueHeld === true,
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
    const isCommand = goalCommand !== null || isSlashCommand(queuedMessage);
    // Only the session that asked knows what the answer is about, so on another session it waits
    // for its own turn, like a command.
    const askingSession = askingScheduledSession(projection, queuedMessage.askingProviderThreadId);
    const answerForAnotherSession =
      askingSession !== undefined &&
      target !== undefined &&
      target.providerThreadId !== askingSession.id;
    // The agent would decline this steer and queue it again, so it runs next like a command.
    const needsOwnTurn =
      !isCommand && target !== undefined && isLiveRun(target)
        ? yield* providerAdapters.get(target.providerInstanceId).pipe(
            Effect.flatMap(
              (adapter) =>
                (target.providerThreadId === null
                  ? undefined
                  : adapter.needsOwnTurn?.({
                      text: projectComposerContextForProvider({
                        text: queuedMessage.text,
                        records: queuedMessage.context?.records ?? [],
                      }),
                      providerThreadId: target.providerThreadId,
                    })) ?? Effect.succeed(false),
            ),
            Effect.orElseSucceed(() => false),
          )
        : false;
    // A skill can require its own turn after its sender's next report was already
    // parked. Keep both in queue order without holding back the user or other workers.
    if (
      projection.thread.captain != null &&
      queuedRun.steerWhenReadyRunId === command.targetRunId &&
      command.commandId.startsWith(DEFERRED_STEER_COMMAND_PREFIX)
    ) {
      const hasEarlierReport = () => {
        if (queuedMessage.createdBy !== "agent") return false;
        const earlier = new Set<MessageId>();
        for (const run of projection.runs) {
          if (
            run.status === "queued" &&
            run.ordinal < queuedRun.ordinal &&
            run.queueHeld !== true &&
            run.explicitQueue !== true
          ) {
            earlier.add(run.userMessageId);
          }
        }
        return (
          earlier.size > 0 &&
          projection.messages.some(
            (message) => earlier.has(message.id) && fromSameAgent(message, queuedMessage),
          )
        );
      };
      if (needsOwnTurn || hasEarlierReport()) {
        const { steerWhenReadyRunId: _, ...queued } = queuedRun;
        yield* emitEvent({
          type: "run.updated",
          threadId: command.threadId,
          runId: queued.id,
          nodeId: queuedRootNode.id,
          providerInstanceId: queued.providerInstanceId,
          occurredAt: now,
          payload: queued,
        });
        return;
      }
    }
    if (isCommand || needsOwnTurn || answerForAnotherSession || restartAttempt !== undefined) {
      if (command.unattended === true) return yield* unattendedRefusal;
      if (goalCommand !== null) {
        yield* ensureGoalCommandSupported(command, queuedMessage, modelSelection.instanceId);
      }
      const queue = queuedRunsInDeliveryOrder(projection);
      if (restartAttempt !== undefined) {
        if (
          !needsOwnTurn ||
          answerForAnotherSession ||
          queue[0]?.id !== queuedRun.id ||
          (yield* stopReachedRun(command, command.threadId, command.targetRunId))
        ) {
          return yield* staleRestart();
        }
        yield* ensureQueueProviderAvailable(command, projection, modelSelection.instanceId, now);
        // A plain interrupt drains the queue. Thread Stop would put the skill on hold.
        return yield* dispatchRunInterrupt(
          {
            type: "run.interrupt",
            commandId: command.commandId,
            threadId: command.threadId,
            runId: command.targetRunId,
          },
          events,
          effects,
          { attemptId: restartAttempt, stale: staleRestart },
        );
      }
      const goal = projection.providerThreads.find(
        (candidate) => candidate.id === target?.providerThreadId,
      )?.goal;
      const stops =
        goalCommand !== null &&
        target !== undefined &&
        isLiveRun(target) &&
        goalCommandStopsActiveRun(goalCommand, goal?.status ?? null) &&
        (targetMessage === undefined || !isNativeMaintenanceCommand(targetMessage)) &&
        !(yield* stopReachedRun(command, command.threadId, target.id));
      const alreadyFirst =
        queue.find((run) => !isAutomaticCompletionRun(projection, run))?.id === queuedRun.id;
      if (!stops && alreadyFirst && queuedRun.queueHeld !== true) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: isCommand
            ? "Commands can't be sent into a running turn; it will run next."
            : answerForAnotherSession
              ? "An answer to a scheduled task's question can't join the running turn; it will run next."
              : queue[0]?.id === queuedRun.id
                ? SKILL_REQUIRES_NEW_TURN
                : "This skill will run after earlier queued work finishes.",
        });
      }
      return yield* stopRunForQueuedCommand({
        command,
        events,
        effects,
        projection,
        queuedRun: yield* releaseHold,
        releasesHold: queuedRun.queueHeld === true,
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
        payload: { ...(yield* releaseHoldIfStartable), steerWhenReadyRunId: target.id },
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
        ...(yield* releaseHoldIfStartable),
        status: "cancelled",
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

    // A steer that changes the model can restart on another provider, whose handoff covers every run.
    if (target !== undefined && !modelSelectionsEqual(target.modelSelection, modelSelection)) {
      projection = yield* loadRecords();
    }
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
      ...(askingSession === undefined ? {} : { askingProviderThreadId: askingSession.id }),
      forceRestart: false,
    });
  });

  const dispatchQueuedRunReorder = Effect.fn("Orchestrator.dispatchQueuedRunReorder")(function* (
    command: Extract<OrchestrationV2Command, { readonly type: "queued-run.reorder" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    // Promoted runs are cancelled but keep their place until their steer is answered.
    const { runs } = yield* loadProjectionForCommand(command, ["runs"], {
      runStatuses: ["queued", "cancelled"],
    });
    const { messages } = yield* loadProjectionForCommand(command, ["messages"], {
      messageIds: runs.flatMap((run) => (run.status === "queued" ? [run.userMessageId] : [])),
      messageRoles: ["user"],
    });
    const projection = { runs, messages };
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
    if (reorderableRuns.indexOf(moving) === beforeIndex) {
      return;
    }
    const now = yield* DateTime.now;
    const emitEvent = emit(events, command);
    for (const run of moveQueuedRun(runs, moving, withoutMoving[beforeIndex])) {
      yield* emitEvent({
        type: "run.updated",
        threadId: command.threadId,
        runId: run.id,
        ...(run.rootNodeId === null ? {} : { nodeId: run.rootNodeId }),
        providerInstanceId: run.providerInstanceId,
        occurredAt: now,
        payload: run,
      });
    }
  });

  const checkExpectedParent = (
    command: Extract<
      OrchestrationV2Command,
      { readonly type: "thread.stop" | "queued-run.cancel" }
    >,
    thread: OrchestrationV2AppThread,
  ) =>
    command.expectedParentThreadId === undefined ||
    isRunBy(thread.lineage, command.expectedParentThreadId)
      ? Effect.void
      : Effect.fail(
          new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: "Another thread, or the user, runs this thread now.",
          }),
        );

  const dispatchQueuedRunCancel = Effect.fn("Orchestrator.dispatchQueuedRunCancel")(function* (
    command: Extract<OrchestrationV2Command, { readonly type: "queued-run.cancel" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    // Settling disposes a cancelled wake's whole cohort, so a sibling's late result cannot unsettle it.
    disposes: "wake" | "cohort" = "wake",
  ) {
    const {
      thread: currentThread,
      runs: [queuedRun],
      messages,
    } = yield* loadProjectionForCommand(command, ["runs", "messages"], {
      runIds: [command.runId],
      messageRunIds: [command.runId],
      messageRoles: ["user"],
    });
    yield* checkExpectedParent(command, currentThread);
    if (queuedRun === undefined || queuedRun.status !== "queued") {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Run ${command.runId} is not queued.`,
      });
    }
    const queuedMessage = messages.find((candidate) => candidate.id === queuedRun.userMessageId);
    const parentRunIds =
      queuedMessage?.delegatedCompletion === undefined
        ? []
        : [queuedMessage.delegatedCompletion.parentRunId];
    const projection = yield* loadProjectionForCommand(
      command,
      ["runs", "nodes", "attempts", "subagents"],
      {
        nodeIds: queuedRun.rootNodeId === null ? [] : [queuedRun.rootNodeId],
        attemptIds: queuedRun.activeAttemptId === null ? [] : [queuedRun.activeAttemptId],
        runIds: parentRunIds,
        subagentRunIds: parentRunIds,
      },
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
    const notification = queuedMessage?.notification;
    const withdrawsQuestion =
      notification?.source.kind === "delegated_task" && notification.outcome === "updated";
    // Finding the last run scans the thread's history, so only a withdrawn question does it.
    const endedAt = withdrawsQuestion ? yield* withdrawnNoticeEnd(command.threadId) : undefined;
    yield* emitQueuedRunCancellation({
      command,
      events,
      projection,
      run: queuedRun,
      now,
      endedAt,
    });
    const emitEvent = emit(events, command);
    const guest = queuedMessage?.context?.guest;
    if (guest !== undefined) {
      const thread = guestShareAfterCancelledSend(currentThread, guest, now);
      if (thread !== currentThread) {
        yield* emitEvent({
          type: "thread.guest-share-updated",
          threadId: command.threadId,
          providerInstanceId: thread.providerInstanceId,
          occurredAt: now,
          payload: thread,
        });
      }
    }
    return queuedMessage?.delegatedCompletion?.parentRunId;
  });

  const dispatchRunOutputSubmit = Effect.fn("Orchestrator.dispatchRunOutputSubmit")(function* (
    command: Extract<OrchestrationV2InternalCommand, { readonly type: "run.output.submit" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    const projection = yield* projectionStore
      .getThreadRecords(command.threadId, ["runs"], { runIds: [command.runId] })
      .pipe(mapDispatchError(command));
    if (projection.thread.deletedAt !== null || projection.thread.archivedAt !== null) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause:
          projection.thread.deletedAt !== null
            ? `Thread ${command.threadId} is deleted.`
            : `Thread ${command.threadId} is archived.`,
      });
    }
    const run = projection.runs[0];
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
        output: { value: command.value, submittedAt: DateTime.formatIso(now) },
      },
    });
  });

  const dispatchQueuedRunEdit = Effect.fn("Orchestrator.dispatchQueuedRunEdit")(function* (
    command: QueuedRunEditCommand,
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
    const {
      runs: [queuedRun],
    } = yield* loadProjectionForCommand(command, ["runs"], { runIds: [command.runId] });
    if (queuedRun === undefined || queuedRun.status !== "queued") {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Run ${command.runId} is not queued.`,
      });
    }
    const projection = yield* loadProjectionForCommand(command, ["messages", "turnItems"], {
      messageIds: [queuedRun.userMessageId],
      messageRoles: ["user"],
      firstUserMessageItemForMessageId: queuedRun.userMessageId,
    });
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
    const text = command.keepContextLinks
      ? withQueuedContextLinks(command, queuedMessage)
      : command.text;
    const modelSelection = command.modelSelection ?? queuedRunModelSelection(projection, queuedRun);
    const goalCommand = parseGoalCommand({
      text: command.text,
      attachments: command.attachments ?? queuedMessage.attachments,
    });
    if (
      goalCommand !== null &&
      (yield* goalDriverFor(command, modelSelection.instanceId)) !== undefined
    ) {
      yield* refuseCaptainGoal(command, projection.thread, goalCommand);
    }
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
      command.modelSelection === undefined
        ? queuedRun
        : { ...queuedRun, modelSelection, providerInstanceId: modelSelection.instanceId };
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
    yield* emitEvent({
      type: "message.updated",
      threadId: command.threadId,
      runId: queuedRun.id,
      ...(queuedRun.rootNodeId === null ? {} : { nodeId: queuedRun.rootNodeId }),
      providerInstanceId: queuedRun.providerInstanceId,
      occurredAt: now,
      payload: withoutGuestAttribution({
        ...(command.modelSelection === undefined ? queuedMessage : pinnedMessage),
        text,
        ...editedAttachments,
        ...(command.context ? { context: command.context } : {}),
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
          text,
          ...editedAttachments,
          ...(command.context ? { context: command.context } : {}),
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

  /** The records `snoozeBlocker` reads: queued runs, the last executed run and open requests. */
  const loadSnoozeRecords = (command: OrchestrationV2ServerCommand) =>
    loadProjectionForCommand(command, ["runs", "runtimeRequests"], {
      runStatuses: ["queued"],
      includeLatestExecutedRun: true,
      runtimeRequestStatuses: ["pending"],
    });

  const snoozeBlocker = Effect.fn("orchestrationV2.snoozeBlocker")(function* (
    command: OrchestrationV2ServerCommand,
    projection: Pick<OrchestrationV2ThreadProjection, "runs" | "runtimeRequests">,
  ) {
    if (
      projection.runtimeRequests.some(
        (request) => request.status === "pending" && request.kind !== "user_input",
      )
    ) {
      return "has a pending approval";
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
            message.notification !== undefined ||
            message.delegatedCompletion !== undefined ||
            message.scheduledTaskId !== undefined,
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
      return "has a queued run";
    }
    return null;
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
      run === undefined ||
      (command.type === "prepared-run.retry"
        ? run.status !== "failed" && run.status !== "interrupted"
        : run.status !== "preparing") ||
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
      const checkpointCwd = yield* resolveCheckpointCwd(
        projection.thread,
        state.run.modelSelection,
      ).pipe(mapDispatchError(command));
      const checkpointScope = yield* checkpointService
        .prepareRootRunScope({
          threadId: command.threadId,
          runId: state.run.id,
          rootNodeId: state.rootNode.id,
          providerThreadId: state.providerThread.id,
          cwd: checkpointCwd ?? projection.thread.worktreePath ?? process.cwd(),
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
      yield* Ref.update(effects, (existing) => [
        ...existing,
        {
          id: `effect:${command.commandId}:provider-turn.start:${state.run.id}`,
          commandId: command.commandId,
          threadId: command.threadId,
          request: { type: "provider-turn.start", runId: state.run.id },
        } satisfies PendingOrchestrationEffectV2,
      ]);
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

  const dispatchPreparedRunRetry = Effect.fn("Orchestrator.dispatchPreparedRunRetry")(function* (
    command: Extract<OrchestrationV2Command, { readonly type: "prepared-run.retry" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    const retryStopped = yield* WorktreeSetupTracker.WorkspaceRetryStopped;
    if (yield* retryStopped) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: "Workspace preparation retry was stopped.",
      });
    }
    const projection = yield* loadProjectionForCommand(
      command,
      ["runs", "attempts", "nodes", "providerThreads", "turnItems"],
      {
        turnItemTypes: [
          "command_execution",
          "error",
          "run_interrupt_request",
          "run_interrupt_result",
        ],
        turnItemRunId: command.runId,
      },
    );
    const handoff = projection.thread.handoff;
    if (handoff?.state === "departing" || handoff?.state === "departed") {
      return yield* new OrchestratorThreadMovedError({
        commandId: command.commandId,
        threadId: command.threadId,
        label: handoff.label,
        state: handoff.state,
      });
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
      (state.run.status === "interrupted"
        ? state.run.workspacePreparation.type !== "worktree" ||
          state.run.startedAt !== null ||
          state.preparationItem.status !== "interrupted"
        : failureItem === undefined) ||
      projection.thread.archivedAt !== null ||
      projection.thread.deletedAt !== null
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Run ${command.runId} has no workspace preparation to retry.`,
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
    // Retry reuses the run, so an earlier Stop must stop applying to it.
    for (const item of projection.turnItems) {
      if (
        item !== failureItem &&
        (state.run.status !== "interrupted" ||
          (item.type !== "run_interrupt_request" && item.type !== "run_interrupt_result"))
      )
        continue;
      yield* emitEvent({
        ...scope,
        type: "turn-item.updated",
        payload: { ...item, status: "cancelled", updatedAt: now },
      });
    }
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
    yield* emitEvent({
      ...scope,
      type: "run.updated",
      payload: { ...state.run, status: "preparing", completedAt: null },
    });
    // Messages held by this preparation follow the run again. A later run's hold stays in place.
    const preparationOwnsQueue = latestExecutedRun(projection.runs)?.id === state.run.id;
    for (const run of projection.runs) {
      if (!preparationOwnsQueue || run.status !== "queued" || run.queueHeld !== true) continue;
      yield* emitEvent({
        type: "run.updated",
        threadId: command.threadId,
        runId: run.id,
        providerInstanceId: run.providerInstanceId,
        occurredAt: now,
        payload: { ...run, queueHeld: false },
      });
    }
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
      readonly isTaskRunning?: (nativeTaskId: string) => boolean;
      readonly childThreadIds: Set<ThreadId>;
      readonly now: DateTime.Utc;
    }) {
      const allocateEventId = () =>
        idAllocator.allocate.event({
          threadId: input.command.threadId,
          commandId: input.command.commandId,
        });
      const dying = [...input.dying];
      const { childThreadIds } = input;
      for (const { projection, subagent } of dying) {
        const taskId = subagent.nativeItemRef?.nativeId;
        if (taskId != null && input.isTaskRunning?.(taskId)) continue;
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
    readonly keepDelegatedTasks: boolean;
    readonly now: DateTime.Utc;
  }) {
    const backgroundItems = pendingBackgroundTurnItems(input.projection);
    if (
      backgroundItems.length === 0 &&
      !input.projection.providerThreads.some(
        (thread) => (thread.pendingBackgroundTasks?.length ?? 0) > 0,
      )
    )
      return;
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
    const stoppedThread = input.projection.providerThreads.find(
      (candidate) => candidate.id === input.stoppedProviderThreadId,
    );
    const stoppedSession =
      stoppedThread?.providerSessionId == null
        ? undefined
        : Option.getOrUndefined(
            yield* providerSessions
              .get(stoppedThread.providerSessionId, { touchActivity: false })
              .pipe(Effect.orElseSucceed(() => Option.none())),
          );
    const stillReportsBackgroundWork = (providerThread: OrchestrationV2ProviderThread) =>
      stoppedSession?.hasPendingBackgroundWorkForThread?.(providerThread).pipe(
        // A failed probe cannot confirm that the work ended.
        Effect.catchCause(() => Effect.succeed(true)),
      ) ?? Effect.succeed(false);
    const isTaskRunning =
      stoppedThread === undefined || stoppedSession?.backgroundTaskProbeAfterStop === undefined
        ? undefined
        : yield* stoppedSession
            .backgroundTaskProbeAfterStop(stoppedThread)
            .pipe(Effect.catchCause(() => Effect.succeed(() => true)));
    for (const item of backgroundItems) {
      const itemRunOrdinal = item.runId === null ? undefined : runOrdinals.get(item.runId);
      if (itemRunOrdinal !== undefined && itemRunOrdinal > input.throughRunOrdinal) continue;
      // A delegated task runs in its own thread, so interrupting its parent's turn doesn't end it.
      if (
        input.keepDelegatedTasks &&
        item.type === "subagent" &&
        input.projection.subagents.some(
          (task) =>
            task.id === item.subagentId &&
            task.origin === "app_owned" &&
            isOrchestrationV2WorkActive(task.status),
        )
      )
        continue;
      const providerThreadId = item.providerThreadId ?? null;
      // An interrupt can reach some children and fail to reach others.
      if (
        providerThreadId === input.stoppedProviderThreadId &&
        item.nativeItemRef?.nativeId != null &&
        isTaskRunning?.(item.nativeItemRef.nativeId)
      )
        continue;
      if (providerThreadId !== null && providerThreadId !== input.stoppedProviderThreadId) {
        const providerThread = input.projection.providerThreads.find(
          (candidate) => candidate.id === providerThreadId,
        );
        // A native subagent can share the stopped thread's session, which stays live after Stop.
        const survives =
          providerThread?.providerSessionId != null &&
          providerThread.providerSessionId === stoppedThread?.providerSessionId
            ? yield* stillReportsBackgroundWork(providerThread)
            : yield* hasLiveSession(providerThreadId);
        if (survives) continue;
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
      yield* endNativeSubagentTrees({
        command: input.command,
        events: input.events,
        dying: [{ projection: input.projection, subagent: item }],
        ...(providerThreadId === input.stoppedProviderThreadId && isTaskRunning !== undefined
          ? { isTaskRunning }
          : {}),
        childThreadIds,
        now: input.now,
      });
    }
    for (const providerThread of input.projection.providerThreads) {
      const roster = providerThread.pendingBackgroundTasks ?? [];
      if (roster.length === 0) continue;
      let pendingBackgroundTasks: typeof roster = [];
      if (providerThread.id === input.stoppedProviderThreadId) {
        // A newer start can reject the stopped turn's roster update.
        if (isTaskRunning !== undefined) {
          pendingBackgroundTasks = roster.filter((task) => isTaskRunning(task.taskId));
          if (pendingBackgroundTasks.length === roster.length) continue;
        } else if (yield* stillReportsBackgroundWork(providerThread)) continue;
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
          pendingBackgroundTasks,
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
        turnItemStatuses: ["completed"],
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
      allocateEventId: () =>
        idAllocator.allocate.event({
          threadId: input.command.threadId,
          commandId: input.command.commandId,
        }),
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
    const { delegatedCompletion: _delegatedCompletion, ...runWithoutDelegatedCompletion } = run;
    yield* emitEvent({
      ...base,
      type: "run.updated",
      payload: {
        ...runWithoutDelegatedCompletion,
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
    // A provider that never sent a terminal event may never answer its steers either.
    // Retire them with the interrupted run so its checkpoint and the next send can start.
    return {
      effectTypes: ["provider-turn.steer"],
      reason: `Run ${run.id} was interrupted during steer delivery.`,
    } as const;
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
    readonly cleanup?: true;
  }) {
    const { command, events, thread, run, now } = input;
    if (run.rootNodeId === null || run.providerThreadId === null) return;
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
      ...(input.cleanup === undefined ? {} : { cleanup: input.cleanup }),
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
        message: command.reason ?? RUN_STOPPED_BY_USER_REASON,
        ...(command.stoppedBy === undefined ? {} : { stoppedBy: command.stoppedBy }),
      },
    });
  });

  const disposeStoppedCompletionCohort = Effect.fn("Orchestrator.disposeStoppedCompletionCohort")(
    function* (input: {
      readonly command: Extract<
        OrchestrationV2ServerCommand,
        { readonly type: "run.interrupt" | "thread.stop" }
      >;
      readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
      readonly projection: Pick<OrchestrationV2ThreadProjection, "thread" | "runs" | "subagents">;
      readonly parentRunId: RunId;
      readonly now: DateTime.Utc;
      readonly interruptedWakeTaskIds?: ReadonlyArray<NodeId>;
    }) {
      const { projection, parentRunId, command, events } = input;
      const parentRun =
        projection.runs.find((run) => run.id === parentRunId) ??
        (yield* projectionStore
          .getRun(command.threadId, parentRunId)
          .pipe(mapDispatchError(command)));
      if (
        parentRun === undefined ||
        (parentRun.delegatedCompletion === undefined &&
          !projection.subagents.some(
            (task) => task.origin === "app_owned" && task.runId === parentRunId,
          ))
      ) {
        return;
      }
      const { subagents } = yield* loadProjectionForCommand(command, ["subagents"], {
        subagentRunIds: [parentRunId],
        omitSettledSubagents: true,
      });
      const delivery = parentRun.delegatedCompletion?.delivery;
      const messages =
        delivery == null
          ? []
          : (yield* loadProjectionForCommand(command, ["messages"], {
              messageIds: [delivery.messageId],
              messageRoles: ["user"],
            })).messages;
      const wake = completionDeliveryRun({ runs: projection.runs, messages }, delivery);
      const cancellation =
        wake?.status === "queued"
          ? yield* loadProjectionForCommand(command, ["nodes", "attempts"], {
              nodeIds: wake.rootNodeId === null ? [] : [wake.rootNodeId],
              attemptIds: wake.activeAttemptId === null ? [] : [wake.activeAttemptId],
            })
          : { nodes: [], attempts: [] };
      const base: OrchestrationV2ThreadProjection = {
        ...emptyProjection({
          payload: projection.thread,
          occurredAt: projection.thread.updatedAt,
        }),
        ...cancellation,
        runs: wake === undefined || wake.id === parentRunId ? [parentRun] : [parentRun, wake],
        subagents,
        messages,
      };
      const pending = (yield* Ref.get(events)).filter(
        (event) => event.threadId === command.threadId,
      );
      yield* disposeDelegatedCompletionCohort({
        ...input,
        projection: pending.reduce(applyToProjection, base),
        disposition: "stopped",
      });
    },
  );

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
    // A stopped captain works on nothing, and it cannot say so itself.
    if (thread.captain?.status !== undefined) {
      thread = { ...thread, captain: { promotedAt: thread.captain.promotedAt } };
      yield* emitEvent({
        type: "thread.tags-updated",
        threadId: thread.id,
        occurredAt: input.now,
        payload: thread,
      });
    }
    let recovery = thread.limitRecovery;
    const latest = latestExecutedRun(runs);
    if (latest?.status === "failed") {
      // A refused continuation's retry reads the failures of the runs it continued.
      const { turnItems } = yield* projectionStore
        .getThreadRecords(thread.id, ["turnItems"], {
          turnItemTypes: ["error"],
          turnItemRunIds: usageLimitContinuationChain(latest, runs).map((run) => run.id),
        })
        .pipe(mapDispatchError(input.command));
      const failure = latestRootProviderFailure(latest, turnItems);
      const resetAt =
        usageLimitRecoveryResetAt(latest, runs, turnItems) ??
        (failure?.class === "usage_limit" ? failure.resetAt : null);
      if (
        resetAt != null &&
        Number.isFinite(Date.parse(resetAt)) &&
        (recovery?.runId !== latest.id || recovery.resetAt !== resetAt)
      ) {
        recovery = {
          runId: latest.id,
          resetAt,
          autoResume: false,
          snooze: false,
        };
      }
    }
    if (recovery && (recovery !== thread.limitRecovery || recovery.autoResume)) {
      thread = {
        ...thread,
        limitRecovery: {
          ...recovery,
          autoResume: false,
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
        ((run.status === "cancelled" ||
          (run.status === "failed" && run.restartContinuationOfRunId !== undefined)) &&
          (yield* awaitsRestartContinuation(run).pipe(mapDispatchError(input.command)))) ||
        (yield* awaitsRecoveredQuestion(thread.id, run).pipe(mapDispatchError(input.command)))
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
      if (run.queueHeld === true) continue;
      yield* emitEvent({
        type: "run.updated",
        threadId: thread.id,
        runId: run.id,
        providerInstanceId: run.providerInstanceId,
        occurredAt: input.now,
        payload: { ...run, queueHeld: true },
      });
    }
    const pullRequests = thread.pullRequests ?? [];
    if (pullRequests.some((link) => link.watch !== undefined)) {
      const stoppedAt = DateTime.formatIso(input.now);
      yield* emitEvent({
        type: "thread.pull-request-synced",
        threadId: thread.id,
        providerInstanceId: thread.providerInstanceId,
        occurredAt: input.now,
        payload: {
          ...thread,
          pullRequests: pullRequests.map((link) =>
            link.watch === undefined
              ? link
              : withPullRequestWatch({ ...link, watch: { ...link.watch, stoppedAt } }, undefined),
          ),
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
        delivery !== "acknowledged" &&
        delivery !== "delivered" &&
        delivery !== "disposed"
      ) {
        if (task.runId !== null) {
          cohortRunIds.add(task.runId);
          continue;
        }
        // A thread moved to a captain before its first run is in no run's cohort.
        yield* emitEvent({
          type: "subagent.updated",
          threadId: thread.id,
          nodeId: task.id,
          cleanup: true,
          occurredAt: input.now,
          payload: {
            ...task,
            completionDelivery: { state: "disposed", observedByRunId: null },
            updatedAt: input.now,
          },
        });
      }
    }
    // Each disposal reads the events the ones before it wrote.
    for (const parentRunId of cohortRunIds) {
      yield* disposeStoppedCompletionCohort({
        command: input.command,
        events: input.events,
        projection: input.projection,
        parentRunId,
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
          turnItemStatuses: ["completed", "interrupted"],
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
      const projection = yield* loadProjectionForCommand(
        command,
        ["subagents", "turnItems", "providerThreads"],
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
        const allocateEventId = () =>
          idAllocator.allocate.event({
            threadId: command.threadId,
            commandId: command.commandId,
          });
        const { nodes } = yield* loadProjectionForCommand(command, ["nodes"], {
          nodeIds: [subagent.id],
        });
        const ended = yield* endOrphanedNativeSubagent({
          projection: { ...projection, nodes },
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
      const {
        providerTurns: [providerTurn],
      } = yield* loadProjectionForCommand(command, ["providerTurns"], {
        providerTurnIds: [command.providerTurnId],
      });
      if (providerTurn?.runAttemptId == null) return;
      const { attempts } = yield* loadProjectionForCommand(command, ["attempts"], {
        attemptIds: [providerTurn.runAttemptId],
      });
      const attempt = attempts[0];
      if (attempt === undefined) return;
      const { runs } = yield* loadProjectionForCommand(command, ["runs"], {
        stopRunIds: [
          attempt.runId,
          ...projection.turnItems.flatMap((item) => (item.runId === null ? [] : [item.runId])),
        ],
      });
      const stoppedRun = runs.find((run) => run.id === attempt.runId);
      if (
        stoppedRun === undefined ||
        (isLiveRun(stoppedRun) && stoppedRun.activeAttemptId !== attempt.id)
      )
        return;
      const now = yield* DateTime.now;
      let cancellation;
      if (stoppedRun.status === "running") {
        const settlement = yield* loadProjectionForCommand(
          command,
          ["messages", "nodes", "runtimeRequests"],
          {
            messageRunIds: [stoppedRun.id],
            messageRoles: ["assistant"],
            nodeRunId: stoppedRun.id,
            omitSettledLeafNodes: true,
            runtimeRequestStatuses: ["pending"],
          },
        );
        cancellation = yield* settleInterruptedRun({
          command,
          projection: { ...projection, ...settlement, runs, attempts },
          providerTurn,
          events,
          effects,
          now,
        });
      }
      // A fresh send can claim the thread while Stop is in flight. Its start effect
      // waits behind this interrupt, so it has no provider work of its own yet.
      const waitingForStop = (run: OrchestrationV2Run) =>
        run.status === "starting" && run.startedAt === null && run.ordinal > stoppedRun.ordinal;
      if (runs.some((run) => run.id !== stoppedRun.id && isLiveRun(run) && !waitingForStop(run))) {
        return;
      }
      const { nodes } = yield* loadProjectionForCommand(command, ["nodes"], {
        nodeIds: projection.turnItems.flatMap((item) =>
          item.type === "subagent" ? [item.subagentId] : [],
        ),
      });
      yield* settleBackgroundWork({
        command,
        events,
        projection: { ...projection, runs, nodes },
        stoppedProviderThreadId: command.providerThreadId,
        throughRunOrdinal: stoppedRun.ordinal,
        keepDelegatedTasks: command.keepDelegatedTasks === true,
        now,
      });
      return cancellation;
    },
  );

  const dispatchSubagentStop = Effect.fn("Orchestrator.dispatchSubagentStop")(function* (
    command: Extract<OrchestrationV2Command, { readonly type: "subagent.stop" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
  ) {
    const {
      runs: [run],
      subagents: [subagent],
    } = yield* loadProjectionForCommand(command, ["runs", "subagents"], {
      runIds: [command.runId],
      subagentIds: [command.subagentId],
    });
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
      const projectionError = (cause: unknown) =>
        new OrchestratorProjectionError({ threadId: childThreadId, cause });
      const active = isOrchestrationV2WorkActive(subagent.status);
      const child = active
        ? yield* projectionStore
            .getThreadRecords(childThreadId, [])
            .pipe(
              Effect.catchTags({ ProjectionStoreThreadNotFoundError: () => Effect.succeed(null) }),
              Effect.mapError(projectionError),
            )
        : null;
      if (
        child !== null &&
        (originalTaskId(child.thread) === subagent.id ||
          (yield* projectionStore
            .hasRunForDelegatedTask(childThreadId, subagent.id)
            .pipe(Effect.mapError(projectionError))))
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
      !canStopNativeSubagent(subagent) ||
      subagent.nativeTaskRef?.nativeId == null
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: "The requested native subagent cannot be stopped on this run.",
      });
    }
    if (!["pending", "running", "waiting"].includes(subagent.status)) return;
    const providerThreadIds = run?.providerThreadId == null ? [] : [run.providerThreadId];
    const {
      providerThreads: [providerThread],
      providerTurns: [providerTurn],
    } = yield* loadProjectionForCommand(command, ["providerThreads", "providerTurns"], {
      providerThreadIds,
      providerTurnThreadIds: providerThreadIds,
      latestProviderTurnOnly: true,
    });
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
    command: RunInterruptCommand,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
    skillRestart?: {
      readonly attemptId: RunAttemptId;
      readonly stale: () => OrchestratorDispatchError;
    },
  ) {
    const { turnItems } = yield* loadProjectionForCommand(command, ["turnItems"], {
      turnItemTypes: [
        "command_execution",
        "dynamic_tool",
        "subagent",
        "assistant_message",
        "reasoning",
      ],
      turnItemStatuses: ["pending", "running", "waiting"],
    });
    const records = yield* loadProjectionForCommand(
      command,
      ["runs", "providerThreads", "attempts", "subagents", "runtimeRequests"],
      {
        // Still-open work can belong to an earlier run than the one Stop targets.
        stopRunIds: [
          command.runId,
          ...turnItems.flatMap((item) => (item.runId === null ? [] : [item.runId])),
        ],
        runtimeRequestStatuses: ["pending"],
      },
    );
    const projection = { ...records, turnItems };
    const run = projection.runs.find((candidate) => candidate.id === command.runId);
    // Validate the same snapshot that selects the provider turn to interrupt.
    if (
      skillRestart !== undefined &&
      (run?.activeAttemptId !== skillRestart.attemptId || !isLiveRun(run))
    ) {
      return yield* skillRestart.stale();
    }
    const {
      nodes: [rootNode],
    } = yield* loadProjectionForCommand(command, ["nodes"], {
      nodeIds: run?.rootNodeId == null ? [] : [run.rootNodeId],
    });
    const providerThread =
      run?.providerThreadId === null
        ? undefined
        : projection.providerThreads.find((candidate) => candidate.id === run?.providerThreadId);
    if (run === undefined || rootNode === undefined || providerThread === undefined) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Run ${command.runId} is not interruptible.`,
      });
    }
    const { providerTurns } = yield* loadProjectionForCommand(command, ["providerTurns"], {
      providerTurnAttemptIds: [
        ...(run.activeAttemptId === null ? [] : [run.activeAttemptId]),
        ...projection.attempts
          .filter((attempt) => attempt.runId === run.id)
          .map((attempt) => attempt.id),
      ],
    });
    const hasBackgroundWork =
      run?.id === projection.runs.findLast((candidate) => candidate.status !== "queued")?.id &&
      derivePendingBackgroundWork({
        latestRun: run,
        providerThreads: projection.providerThreads,
        turnItems: projection.turnItems,
        activeProviderThreadId: projection.thread.activeProviderThreadId,
        runs: projection.runs,
      }).length > 0;
    const latestProviderTurn = (providerThreadId: ProviderThreadId) =>
      loadProjectionForCommand(command, ["providerTurns"], {
        providerTurnThreadIds: [providerThreadId],
        latestProviderTurnOnly: true,
      }).pipe(Effect.map(({ providerTurns }) => providerTurns[0]));
    // A failed start has no provider turn. Background work still belongs
    // to the provider thread, so Stop reaches its latest accepted turn.
    const providerTurn =
      providerTurns.findLast(
        (candidate) =>
          candidate.runAttemptId === run.activeAttemptId &&
          (run.status === "running" || candidate.status === "running" || hasBackgroundWork),
      ) ??
      (hasBackgroundWork && skillRestart === undefined
        ? yield* latestProviderTurn(providerThread.id)
        : undefined);
    const now = yield* DateTime.now;
    const {
      messages: [completionMessage],
    } = yield* loadProjectionForCommand(command, ["messages"], {
      messageIds: [run.userMessageId],
    });
    const completionCohortRunId = completionMessage?.delegatedCompletion?.parentRunId ?? run.id;
    const stopRemainingWork = () =>
      (command.holdQueue === true
        ? holdStoppedThread({
            command,
            events,
            projection,
            cohortRunIds: [completionCohortRunId],
            now,
          })
        : Effect.gen(function* () {
            // The run's own waits go first: a reply it hands to the wake's parent keeps that cohort open.
            for (const parentRunId of new Set([run.id, completionCohortRunId])) {
              yield* disposeStoppedCompletionCohort({
                command,
                events,
                projection,
                parentRunId,
                now,
                ...(parentRunId !== run.id && completionMessage?.delegatedCompletion !== undefined
                  ? { interruptedWakeTaskIds: completionMessage.delegatedCompletion.taskIds }
                  : {}),
              });
            }
          })
      ).pipe(
        Effect.andThen(
          dismissPendingSecretRequests({
            command,
            events,
            run,
            now,
          }),
        ),
      );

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
      message: command.reason ?? RUN_STOPPED_BY_USER_REASON,
      ...(command.stoppedBy === undefined ? {} : { stoppedBy: command.stoppedBy }),
    };

    // Stop and Force stop end the thread's work; a plain interrupt ends only the turn.
    const keepDelegatedTasks = command.holdQueue !== true && command.allowAlreadySettled !== true;
    const interruptScope = keepDelegatedTasks ? { keepDelegatedTasks: true as const } : {};
    const additionalInterrupts = new Map<ProviderThreadId, PendingOrchestrationEffectV2>();
    const addInterrupt = Effect.fnUntraced(function* (
      turn: OrchestrationV2ProviderTurn,
      reason: "background" | "superseded",
    ) {
      const owner = projection.providerThreads.find(
        (candidate) => candidate.id === turn.providerThreadId,
      );
      if (owner?.providerSessionId == null) return;
      const session = yield* providerSessions
        .get(owner.providerSessionId)
        .pipe(Effect.orElseSucceed(() => Option.none()));
      if (Option.isNone(session)) return;
      if (reason === "superseded" && turn.status !== "running" && !session.value.closeSessionOnStop)
        return;
      additionalInterrupts.set(owner.id, {
        id: `effect:${command.commandId}:provider-turn.interrupt:${turn.id}`,
        commandId: command.commandId,
        threadId: command.threadId,
        request: {
          type: "provider-turn.interrupt",
          providerSessionId: owner.providerSessionId,
          providerThreadId: owner.id,
          providerTurnId: turn.id,
          ...interruptScope,
        },
      });
    });
    if (hasBackgroundWork || command.holdQueue === true) {
      const runOrdinals = new Map(
        projection.runs.map((candidate) => [candidate.id, candidate.ordinal]),
      );
      const runOrdinalOf = (item: (typeof projection.turnItems)[number]) =>
        item.runId === null ? -1 : (runOrdinals.get(item.runId) ?? -1);
      const backgroundItems = pendingBackgroundTurnItems(projection);
      const { providerTurns: backgroundTurns } = yield* loadProjectionForCommand(
        command,
        ["providerTurns"],
        {
          providerTurnIds: backgroundItems.flatMap((item) =>
            item.providerTurnId === null ? [] : [item.providerTurnId],
          ),
        },
      );
      // Interrupt each provider thread at its latest pending turn so settlement covers all its work.
      // Use the item's provider turn: native subagent items name the child thread but the parent turn,
      // and interrupting the parent turn reaches the subagent.
      const latestTurnByProviderThread = new Map<
        OrchestrationV2ProviderThread["id"],
        { readonly turn: (typeof backgroundTurns)[number]; readonly runOrdinal: number }
      >();
      for (const item of backgroundItems) {
        const turn = backgroundTurns.find((candidate) => candidate.id === item.providerTurnId);
        // During startup there may be no foreground turn to interrupt on the same thread.
        if (turn === undefined || turn.providerThreadId === providerTurn?.providerThreadId)
          continue;
        const runOrdinal = runOrdinalOf(item);
        const latest = latestTurnByProviderThread.get(turn.providerThreadId);
        if (latest === undefined || runOrdinal > latest.runOrdinal) {
          latestTurnByProviderThread.set(turn.providerThreadId, { turn, runOrdinal });
        }
      }
      for (const { turn } of latestTurnByProviderThread.values()) {
        yield* addInterrupt(turn, "background");
      }
    }

    // A nested subagent may appear only in a root provider thread's roster.
    // A handoff can keep the previous provider's background work alive.
    if (command.holdQueue === true) {
      for (const owner of projection.providerThreads) {
        if (
          owner.appThreadId !== command.threadId ||
          owner.ownerNodeId !== null ||
          owner.id === providerTurn?.providerThreadId ||
          owner.providerSessionId === null ||
          additionalInterrupts.has(owner.id) ||
          (owner.pendingBackgroundTasks?.length ?? 0) === 0
        )
          continue;
        const turn = yield* latestProviderTurn(owner.id);
        if (turn !== undefined) yield* addInterrupt(turn, "background");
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
      let supersededTurn = providerTurns.findLast((candidate) => candidate.status === "running");
      if (supersededTurn === undefined && attempt.reason === "steering_restart") {
        // Steering can leave children alive. After a provider switch only attempts are chronological.
        const interruptedByAttempt = new Map(
          providerTurns
            .filter((turn) => turn.status === "interrupted")
            .map((turn) => [turn.runAttemptId, turn]),
        );
        const previous = projection.attempts.findLast(
          (candidate) =>
            candidate.runId === run.id &&
            candidate.attemptOrdinal < attempt.attemptOrdinal &&
            interruptedByAttempt.has(candidate.id),
        );
        if (previous !== undefined) supersededTurn = interruptedByAttempt.get(previous.id);
      }
      // The superseded turn also covers older work on its provider thread.
      if (supersededTurn !== undefined) yield* addInterrupt(supersededTurn, "superseded");
      yield* stopRemainingWork();
      const scopeId = rootNode.checkpointScopeId;
      yield* Ref.update(effects, (existing) => [
        ...existing,
        ...additionalInterrupts.values(),
        ...(scopeId === null
          ? []
          : [
              {
                id: `effect:checkpoint.capture:${run.id}`,
                commandId: CommandId.make(`command:effect:checkpoint.capture:${run.id}`),
                threadId: command.threadId,
                request: { type: "checkpoint.capture", runId: run.id, scopeId },
              } satisfies PendingOrchestrationEffectV2,
            ]),
      ]);
      return {
        effectTypes: ["provider-turn.start", "provider-turn.restart"],
        reason: `Run ${run.id} was interrupted before its provider turn started.`,
      } satisfies {
        readonly effectTypes: ReadonlyArray<OrchestrationEffectRequestV2["type"]>;
        readonly reason: string;
      };
    }

    if (providerTurn === undefined) {
      // Force stop picked this run before it settled; one that ended meanwhile has nothing to stop.
      if (
        command.allowAlreadySettled === true &&
        !hasBackgroundWork &&
        !isActiveRun(run) &&
        run.status !== "queued"
      ) {
        return;
      }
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
      const settlementRun = projection.attempts.find(
        (candidate) => candidate.id === providerTurn.runAttemptId,
      );
      let cancellation;
      if (settlementRun !== undefined) {
        const settlement = yield* loadProjectionForCommand(command, ["nodes", "messages"], {
          nodeRunId: settlementRun.runId,
          messageRunIds: [settlementRun.runId],
          omitSettledLeafNodes: true,
        });
        cancellation = yield* settleInterruptedRun({
          command,
          projection: { ...projection, nodes: settlement.nodes, messages: settlement.messages },
          providerTurn,
          events,
          effects,
          now,
        });
      }
      const { nodes } = yield* loadProjectionForCommand(command, ["nodes"], {
        nodeIds: turnItems.flatMap((item) => (item.type === "subagent" ? [item.subagentId] : [])),
      });
      yield* settleBackgroundWork({
        command,
        events,
        projection: { ...projection, nodes },
        stoppedProviderThreadId: providerThread.id,
        throughRunOrdinal: run.ordinal,
        keepDelegatedTasks,
        now,
      });
      yield* Ref.update(effects, (existing) => [...existing, ...additionalInterrupts.values()]);
      return cancellation;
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
          ...interruptScope,
        },
      } satisfies PendingOrchestrationEffectV2,
      ...additionalInterrupts.values(),
    ]);
    return undefined;
  });

  /** Writes a parent's app-owned task, and sets its node and turn items to the task's status. */
  const writeAppOwnedTask = Effect.fn("Orchestrator.writeAppOwnedTask")(function* (input: {
    readonly command: OrchestrationV2ServerCommand;
    readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
    readonly task: OrchestrationV2Subagent;
    readonly nodes: ReadonlyArray<OrchestrationV2ExecutionNode>;
    readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
    readonly now: DateTime.Utc;
  }) {
    const { command, task, now } = input;
    // Only ever ends a task the parent no longer waits for, so none of this is thread activity.
    const emitEvent = emit(input.events, command);
    yield* emitEvent({
      type: "subagent.updated",
      threadId: task.threadId,
      nodeId: task.id,
      cleanup: true,
      occurredAt: now,
      payload: task,
    });
    const node = input.nodes.find((candidate) => candidate.id === task.id);
    if (node !== undefined)
      yield* emitEvent({
        type: "node.updated",
        threadId: task.threadId,
        nodeId: node.id,
        cleanup: true,
        occurredAt: now,
        payload: { ...node, status: task.status, completedAt: task.completedAt },
      });
    for (const item of input.turnItems) {
      if (item.type !== "subagent" || item.subagentId !== task.id) continue;
      yield* emitEvent({
        type: "turn-item.updated",
        threadId: task.threadId,
        nodeId: task.id,
        cleanup: true,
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
                  runStatuses: ["queued", "preparing", "starting", "running", "waiting"],
                  runtimeRequestStatuses: ["pending"],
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
          originalTaskId(child.thread) === task.id
        )
          continue;
        const idle =
          idleChildren.get(childThreadId) ??
          (child.runs.length === 0 &&
            !child.providerThreads.some(
              (thread) =>
                thread.status === "active" || (thread.pendingBackgroundTasks?.length ?? 0) > 0,
            ) &&
            child.runtimeRequests.length === 0 &&
            child.turnItems.length === 0 &&
            !(yield* effectOutbox.hasPendingRestartContinuation(childThreadId)));
        idleChildren.set(childThreadId, idle);
        if (!idle || (yield* projectionStore.hasRunForDelegatedTask(childThreadId, task.id)))
          continue;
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
      readonly queuedRun: OrchestrationV2Run;
      readonly releasesHold?: boolean;
      readonly targetRunId: RunId | undefined;
      readonly reason: string;
      readonly now: DateTime.Utc;
    }) {
      const { command, events, effects, projection, now, targetRunId } = input;
      // Place the command ahead of every queued run, including promotions currently in flight.
      const moved = moveQueuedRun(projection.runs, input.queuedRun, "first");
      const releasedInPlace =
        input.releasesHold === true && !moved.some((run) => run.id === input.queuedRun.id);
      for (const run of releasedInPlace ? [input.queuedRun, ...moved] : moved) {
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
          payload: run,
        });
      }
      if (targetRunId === undefined) return undefined;
      const stoppedBy =
        command.type !== "message.dispatch"
          ? undefined
          : (command.linkedSender ??
            (command.senderThreadId === undefined
              ? undefined
              : { threadId: command.senderThreadId }));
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
            ...(stoppedBy === undefined ? {} : { stoppedBy }),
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
    const { turnItems } = yield* loadProjectionForCommand(command, ["turnItems"], {
      turnItemTypes: ["command_execution", "dynamic_tool", "subagent"],
      turnItemStatuses: ["pending", "running", "waiting"],
    });
    const records = yield* loadProjectionForCommand(
      command,
      ["runs", "providerThreads", "subagents"],
      {
        stopRunIds: turnItems.flatMap((item) => (item.runId === null ? [] : [item.runId])),
      },
    );
    const projection = { ...records, turnItems };
    if (projection.thread.deletedAt !== null) return undefined;
    yield* checkExpectedParent(command, projection.thread);
    // Queued after the interrupt, since a thread's effects run in order.
    const stopDelegatedTasks =
      command.stopDelegatedTasks === false ||
      // A captain has no record of a thread that was idle when it took it over.
      (projection.thread.captain == null &&
        !projection.subagents.some(
          (task) =>
            task.origin === "app_owned" &&
            (task.childThreadId !== null || task.remoteChild !== undefined),
        ))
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
            ...(command.stoppedBy === undefined ? {} : { stoppedBy: command.stoppedBy }),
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
      // The record still stops a late tool call, but a run that ended with nothing left to
      // continue loses no work to Stop, so the thread's activity time stays.
      const ended =
        run.id !== target?.id &&
        !(yield* awaitsRestartContinuation(run).pipe(mapDispatchError(command))) &&
        !(yield* awaitsRecoveredQuestion(command.threadId, run).pipe(mapDispatchError(command)));
      yield* markStoppedRun({
        command,
        events,
        thread: projection.thread,
        run,
        now,
        ...(ended ? { cleanup: true as const } : {}),
      });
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
        .getThreadRecords(command.threadId, ["nodes"], {
          nodeIds: staleNative.map((subagent) => subagent.id),
        })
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
    return undefined;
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
      if (projection.thread.archivedAt !== null) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Thread ${command.threadId} is archived.`,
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
      const intermediateBaseline = isIntermediateCheckpointBaseline(targetCheckpoint);
      const targetOrdinal = targetCheckpoint.appRunOrdinal ?? targetCheckpoint.ordinalWithinScope;
      if (intermediateBaseline) {
        if (command.restoreFiles !== false) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause:
              "The preceding run has no file checkpoint. Rewind the conversation and keep file changes.",
          });
        }
        const { rewindHandoff } = yield* mapDispatchError(command)(
          projectionStore.getCheckpointRollbackContext(command.threadId, {
            providerThreadId: providerThread.id,
            scopeId: command.scopeId,
            checkpointId: command.checkpointId,
          }),
        );
        if (rewindHandoff?.delivery?.status !== "inline") {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: "The provider conversation cannot be restored to the start of this handoff.",
          });
        }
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
              targetOrdinal,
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

      if (!intermediateBaseline && targetOrdinal > 0) {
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
      // Messages behind a usage limit wait only while the limited run is the latest one, so
      // discarding it would send them while its prompt is being edited. Held here, not when the
      // rewind commits, so a send or Resume during the rewind still releases them.
      const waiting = projection.runs.filter(
        (run) => run.status === "queued" && run.queueHeld !== true,
      );
      // A rewind requested while another is pending takes over that one's holds, so whichever
      // fails last still releases them.
      const replaced =
        projection.thread.rollbackRequestId !== undefined &&
        projection.runs.some((run) => run.status === "queued" && run.queueHeld === true) &&
        (yield* pendingRollback(projection.thread).pipe(mapDispatchError(command))) !== undefined
          ? projection.thread.rollbackRequestId
          : undefined;
      if (replaced !== undefined) {
        const heldByReplaced = new Set<RunId>();
        yield* eventSink.readByCommandId({ commandId: replaced }).pipe(
          Stream.runForEach(({ event }) =>
            Effect.sync(() => {
              if (event.type === "run.updated" && event.payload.queueHeld === true) {
                heldByReplaced.add(event.payload.id);
              }
            }),
          ),
          mapDispatchError(command),
        );
        for (const run of projection.runs) {
          if (run.status !== "queued" || run.queueHeld !== true || !heldByReplaced.has(run.id)) {
            continue;
          }
          yield* emit(
            events,
            command,
          )({
            type: "run.updated",
            threadId: command.threadId,
            runId: run.id,
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: run,
          });
        }
      }
      const latest = latestExecutedRun(projection.runs);
      if (waiting.length > 0 && latest?.status === "failed" && latest.ordinal > targetOrdinal) {
        const failure = yield* loadProjectionForCommand(
          command,
          ["turnItems", "providerSessions"],
          { turnItemTypes: ["error"], turnItemStatuses: ["failed"], turnItemRunId: latest.id },
        );
        if (
          usageLimitHoldsQueue({ ...failure, runs: projection.runs }, latest.providerInstanceId)
        ) {
          for (const run of waiting) {
            yield* emit(
              events,
              command,
            )({
              type: "run.updated",
              threadId: command.threadId,
              runId: run.id,
              providerInstanceId: run.providerInstanceId,
              occurredAt: now,
              payload: { ...run, queueHeld: true },
            });
          }
        }
      }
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
      // The limited run was not discarded, so what the request held waits behind the limit again.
      const held = yield* projectionStore
        .getHeldQueuedRuns(command.threadId)
        .pipe(mapDispatchError(command));
      if (held.length === 0) return;
      const heldByRequest = new Set<RunId>();
      yield* eventSink.readByCommandId({ commandId: command.requestId }).pipe(
        Stream.runForEach(({ event }) =>
          Effect.sync(() => {
            if (event.type === "run.updated" && event.payload.queueHeld === true) {
              heldByRequest.add(event.payload.id);
            }
          }),
        ),
        mapDispatchError(command),
      );
      if (heldByRequest.size === 0) return;
      // Stop skips runs that are already held and records itself on the limited run only once,
      // so any Stop of that run may have been meant for these: they stay paused.
      const { runs } = yield* loadProjectionForCommand(command, ["runs"], {
        runStatuses: [],
        includeLatestExecutedRun: true,
      });
      const limited = latestExecutedRun(runs);
      if (limited !== null && (yield* stopReachedRun(command, command.threadId, limited.id))) {
        return;
      }
      for (const run of held) {
        if (!heldByRequest.has(run.id)) continue;
        yield* emit(
          events,
          command,
        )({
          type: "run.updated",
          threadId: command.threadId,
          runId: run.id,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: { ...run, queueHeld: false },
        });
      }
    },
  );

  const appOwnedSubagentParentThreadId = Effect.fn("Orchestrator.appOwnedSubagentParentThreadId")(
    function* (childThreadId: ThreadId) {
      const childThread = yield* projectionStore.getThread(childThreadId);
      const lineage = childThread.lineage;
      return lineage.relationshipToParent === "subagent" &&
        lineage.parentThreadId !== null &&
        (childThread.takenOver != null || childThread.forkedFrom?.type === "node")
        ? lineage.parentThreadId
        : undefined;
    },
  );

  /**
   * Runs under the lock of the thread that runs this one, or under no lock when none does. Moving
   * a thread to or from a captain takes that captain's lock too, so the parent holds for `use`.
   */
  const withSubagentParent = <A, E, R>(
    childThreadId: ThreadId,
    use: (parentThreadId: ThreadId | undefined) => Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E | OrchestratorProjectionError, R> => {
    const readParent = appOwnedSubagentParentThreadId(childThreadId).pipe(
      Effect.mapError(
        (cause) => new OrchestratorProjectionError({ threadId: childThreadId, cause }),
      ),
    );
    return readParent.pipe(
      Effect.flatMap((parentThreadId) =>
        parentThreadId === undefined
          ? use(undefined)
          : threadDispatch
              .withLock(
                parentThreadId,
                readParent.pipe(
                  Effect.flatMap((current) =>
                    current === parentThreadId ? Effect.asSome(use(current)) : Effect.succeedNone,
                  ),
                ),
              )
              .pipe(
                Effect.flatMap(
                  Option.match({
                    onNone: () => withSubagentParent(childThreadId, use),
                    onSome: Effect.succeed,
                  }),
                ),
              ),
      ),
    );
  };

  const getRestartContinuation = (run: OrchestrationV2Run) =>
    effectOutbox.get(`effect:restart-continuation:${run.id}`);

  const isPendingRestartContinuation = (effect: EffectOutbox.OrchestrationEffectV2) =>
    effect.status === "pending" || effect.status === "running";

  const awaitsRestartContinuation = (run: OrchestrationV2Run) =>
    getRestartContinuation(run).pipe(Effect.map(Option.exists(isPendingRestartContinuation)));

  const restartBlocksAutoSettlement = Effect.fnUntraced(function* (run: OrchestrationV2Run) {
    const continuation = yield* getRestartContinuation(run);
    if (Option.isSome(continuation)) return isPendingRestartContinuation(continuation.value);
    // A failed start and its retry are committed separately. Give the failure reaction
    // the same grace as queued work, without keeping an abandoned failure open forever.
    return (
      run.status === "failed" &&
      run.restartContinuationOfRunId !== undefined &&
      run.completedAt !== null &&
      Math.abs(
        DateTime.toEpochMillis(yield* DateTime.now) - DateTime.toEpochMillis(run.completedAt),
      ) < QUEUED_TURN_START_GRACE_MS &&
      !(yield* projectionStore.hasRunInterruptRequest(run.threadId, run.id)) &&
      (yield* readContinuationStartRetry(run.threadId, run.id)) !== undefined
    );
  });

  const runInterruptWaiters = new Map<RunId, Set<Deferred.Deferred<void>>>();
  const signalRunInterrupt = (runId: RunId) =>
    Effect.suspend(() => {
      const waiters = runInterruptWaiters.get(runId);
      if (waiters === undefined) return Effect.void;
      runInterruptWaiters.delete(runId);
      return Effect.forEach(waiters, (waiter) => Deferred.succeed(waiter, undefined), {
        discard: true,
      });
    });

  const awaitsRecoveredQuestion = Effect.fnUntraced(function* (
    childThreadId: ThreadId,
    resultRun: OrchestrationV2Run,
    taskCancelled = false,
    pendingRuntimeRequests?: ReadonlyArray<OrchestrationV2RuntimeRequest>,
  ) {
    if (taskCancelled || resultRun.status !== "cancelled") return false;
    const runtimeRequests =
      pendingRuntimeRequests ??
      (yield* projectionStore.getThreadRecords(childThreadId, ["runtimeRequests"], {
        runtimeRequestStatuses: ["pending"],
      })).runtimeRequests;
    const questionNodeIds = runtimeRequests.flatMap((request) =>
      request.status === "pending" &&
      request.kind === "user_input" &&
      request.responseCapability.type === "message"
        ? [request.nodeId]
        : [],
    );
    if (questionNodeIds.length === 0) return false;
    if (yield* projectionStore.hasRunInterruptRequest(childThreadId, resultRun.id)) return false;
    const { nodes } = yield* projectionStore.getThreadRecords(childThreadId, ["nodes"], {
      nodeIds: questionNodeIds,
    });
    return nodes.some((node) => node.runId === resultRun.id);
  });

  const childAwaitsFollowUp = (
    child: Pick<DelegatedChildControls, "thread" | "runs" | "turnItems"> & {
      readonly runtimeRequests?: ReadonlyArray<OrchestrationV2RuntimeRequest>;
    },
    runs: ReadonlyArray<OrchestrationV2Run>,
    resultRun: OrchestrationV2Run,
    settledContinuationOf?: RunId,
    onPendingContinuation?: (run: OrchestrationV2Run) => void,
    taskCancelled = false,
  ) => {
    // A background task can settle before the terminal reaction has queued an unread steer.
    // The same snapshot must show either the pending steer or its follow-up run.
    if (child.turnItems.some((item) => item.runId === resultRun.id && isUnreadSteer(item))) {
      return Effect.succeed(true);
    }
    // A pull request it watches wakes it when the checks are done, and that turn has the result.
    if (
      !taskCancelled &&
      resultRun.status === "completed" &&
      isDelegatedAppThread(child.thread) &&
      awaitsPullRequest(child.thread.pullRequests)
    ) {
      return Effect.succeed(true);
    }
    const runIds = new Set(runs.map((run) => run.id));
    return awaitsRecoveredQuestion(
      child.thread.id,
      resultRun,
      taskCancelled,
      child.runtimeRequests,
    ).pipe(
      Effect.flatMap((waiting) =>
        waiting
          ? Effect.succeed(true)
          : Effect.findFirst(
              child.runs.filter(
                (run) =>
                  run.id !== settledContinuationOf &&
                  (runIds.has(run.id)
                    ? run.id === resultRun.id || runRanAfter(run, resultRun)
                    : carriesAwaitedWorkOf(run, (runId) => runIds.has(runId))),
              ),
              awaitsRestartContinuation,
            ).pipe(
              Effect.map((pending) => {
                if (Option.isNone(pending)) return false;
                onPendingContinuation?.(pending.value);
                return true;
              }),
            ),
      ),
    );
  };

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
        parentRun: undefined,
        message: undefined,
        offer: false,
      };
    }
    const cohort = input.parentRun?.delegatedCompletion;
    if (
      input.parentRun === undefined ||
      (input.parentProjection.thread.archivedAt !== null &&
        !isMovingOrMoved(input.parentProjection.thread)) ||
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
        parentRun: undefined,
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
        parentRun: undefined,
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
          parentRun: {
            ...input.parentRun,
            delegatedCompletion: nextCohort,
          },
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
          parentRun: undefined,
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
        parentRun: {
          ...input.parentRun,
          delegatedCompletion: nextCohort,
        },
        message: undefined,
        offer: true,
      };
    }

    const generation = cohort?.nextGeneration ?? 1;
    const messageId = yield* mapDelegatedCompletionError(
      idAllocator.allocate.message({
        threadId: input.parentRun.threadId,
        ordinal: generation,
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
      parentRun: {
        ...input.parentRun,
        delegatedCompletion: nextCohort,
      },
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
            // A resumed Claude subagent or a command past its wait limit can still
            // report after leaving the roster. Leave those processes to idle release.
            if (
              yield* sessionHasBackgroundWork(session, child.providerThreads, {
                includeDetachedCommands: true,
              })
            )
              continue;
            // A follow-up needs this process for its fork or installed summary. Idle expiry still applies.
            if (
              yield* backgroundCompactions.forFollowUp(
                session.id,
                child.thread.activeProviderThreadId,
              )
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

  const readDelegatedWaitState = Effect.fn("Orchestrator.readDelegatedWaitState")(
    function* (
      threadId: ThreadId,
      { runs, subagents }: Pick<DelegatedChildControls, "runs" | "subagents">,
    ) {
      const limitedRunIds = new Set<RunId>();
      const hasClaims = subagents.some((task) => task.completionDelivery?.state === "claimed");
      const waiting = runs.filter(
        (run) => run.status === "queued" && (hasClaims || !run.queueHeld),
      );
      if (!waiting.length) return { limitedRunIds, subagents };
      const failedRunIds = [...Map.groupBy(runs, (run) => run.providerInstanceId).values()].flatMap(
        (instanceRuns) => {
          const latest = latestExecutedRun(instanceRuns);
          return latest?.status === "failed" ? [latest.id] : [];
        },
      );
      const latest = hasClaims ? latestExecutedRun(runs) : null;
      const mayHoldDelivery =
        latest &&
        latest.status !== "completed" &&
        delegatedTaskTerminalStatus(latest.status) !== null;
      if (!failedRunIds.length && !mayHoldDelivery) return { limitedRunIds, subagents };
      const records = yield* projectionStore.getThreadRecords(
        threadId,
        ["messages", "turnItems", "providerSessions"],
        {
          messageRoles: ["user"],
          messageRunIds: waiting.map((run) => run.id),
          turnItemTypes: ["error"],
          turnItemRunIds: failedRunIds,
        },
      );
      const awaitedRunIds = new Set(
        records.messages.flatMap((message) =>
          message.id.startsWith("async-answer:") ||
          (message.createdBy === "user" &&
            message.notification === undefined &&
            message.delegatedCompletion === undefined &&
            message.scheduledTaskId === undefined)
            ? [message.runId]
            : [],
        ),
      );
      const now = yield* DateTime.now;
      const blocked = new Set<RunId>();
      for (const run of waiting) {
        if (run.queueHeld) blocked.add(run.id);
        else if (
          !awaitedRunIds.has(run.id) &&
          usageLimitHoldsQueue(
            { ...records, runs },
            queuedRunModelSelection(records, run).instanceId,
            now,
          )
        ) {
          limitedRunIds.add(run.id);
          blocked.add(run.id);
        }
      }
      // Keep the claims intact for batching and eventual delivery. A local or linked caller
      // should only wait for a blocked result if the thread can resume on its own.
      if (!mayHoldDelivery || !blocked.size) return { limitedRunIds, subagents };
      const queuedTasks = new Set(
        records.messages.flatMap((message) =>
          message.runId !== null && blocked.has(message.runId)
            ? (message.delegatedCompletion?.taskIds ?? [])
            : [],
        ),
      );
      if (!queuedTasks.size || (yield* resumesAfterUsageLimit(threadId, latest.id)))
        return { limitedRunIds, subagents };
      return {
        limitedRunIds,
        subagents: subagents.filter(
          (task) => task.completionDelivery?.state !== "claimed" || !queuedTasks.has(task.id),
        ),
      };
    },
    (effect, threadId) =>
      effect.pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause }))),
  );

  const readAllDelegatedChildControls = (childThreadId: ThreadId) =>
    projectionStore.getThreadRecords(
      childThreadId,
      ["runs", "messages", "subagents", "providerThreads", "turnItems"],
      {
        messageRoles: ["user"],
        delegatedTaskMessagesOnly: true,
        turnItemTypes: ["user_message", "notification"],
        turnItemStatuses: ["pending"],
        omitSettledSubagents: true,
      },
    );

  const readDelegatedChildControls = Effect.fn("Orchestrator.readDelegatedChildControls")(
    function* (
      childThreadId: ThreadId,
      taskIds: ReadonlyArray<NodeId>,
      options?: { readonly unsettled?: boolean },
    ) {
      // Progress tells a held wake from a held message the user wrote by the run's message.
      const withProgress = Effect.fn("Orchestrator.readDelegatedChildProgress")(function* (
        read: DelegatedChildControls,
      ) {
        const { limitedRunIds, subagents } = yield* readDelegatedWaitState(childThreadId, read);
        const heldRunIds = read.runs.flatMap((run) =>
          run.status === "queued" && run.queueHeld === true ? [run.id] : [],
        );
        const { messages } =
          heldRunIds.length === 0
            ? { messages: [] }
            : yield* projectionStore.getThreadRecords(childThreadId, ["messages"], {
                messageRoles: ["user"],
                messageRunIds: heldRunIds,
              });
        const controls = { ...read, subagents, messages: [...read.messages, ...messages] };
        return {
          controls,
          limitedRunIds,
          progress: delegatedTaskProgress(controls, { ...options, limitedRunIds }),
        };
      });
      const recent = yield* withProgress(
        yield* projectionStore.getDelegatedChildControls(childThreadId, {
          taskIds,
          windowSize: DELEGATED_CHILD_RUN_WINDOW,
        }),
      );
      const { controls, progress } = recent;
      // The latest result may have ended before the runs read above; then read them all.
      if (
        controls.runsFloor !== undefined &&
        (progress.resultRun === undefined || !ranSince(progress.resultRun, controls.runsFloor))
      ) {
        return yield* withProgress(yield* readAllDelegatedChildControls(childThreadId));
      }
      return recent;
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
        readonly limitedRunIds: ReadonlySet<RunId>;
        readonly task: OrchestrationV2Subagent;
        readonly resultRun?: OrchestrationV2Run;
      },
    ) {
      const childThreadId = childControls.thread.id;
      const firstTaskId = originalTaskId(childControls.thread);
      if (
        childControls.thread.lineage.relationshipToParent !== "subagent" ||
        childControls.thread.lineage.parentThreadId === null
      ) {
        return;
      }
      const taskRuns = delegatedTaskRuns(childControls, options.task.id);
      const childRun =
        taskRuns.length === 0
          ? options.task.id === firstTaskId
            ? options.resultRun
            : undefined
          : delegatedTaskResultRun(
              taskRuns,
              options.task.cancelledRunId === undefined ? childControls.messages : [],
              options.limitedRunIds,
            );
      if (childRun === undefined) return;
      let outcome = runOutcome(childRun);
      let terminalStatus = delegatedTaskTerminalStatus(outcome);
      if (terminalStatus === null) {
        if (childRun.delegatedTaskId === undefined || childRun.id !== options.syncRunId) return;
        const task = options.task;
        // A held answer continues started work, so the task stays active for Stop and cancel to reach.
        if (childRun.queueHeld === true && taskRuns.some((run) => run.startedAt !== null)) return;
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
        yield* childAwaitsFollowUp(
          childControls,
          taskRuns.length === 0 ? childControls.runs : taskRuns,
          childRun,
          options?.settledContinuationOf,
          undefined,
          cancelCoversRun(childControls, options.task.cancelledRunId, childRun),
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
      const storedTask = parentTask.subagents.find(
        (candidate) =>
          candidate.id === options.task.id &&
          candidate.origin === "app_owned" &&
          candidate.childThreadId === childThreadId,
      );
      if (storedTask === undefined) {
        return;
      }
      // A thread can move to a captain that has not run yet. The run it has had since owns the wake.
      const recordedTask =
        storedTask.runId === null && childControls.thread.takenOver != null
          ? {
              ...storedTask,
              runId:
                followUpOwnerRun(
                  (yield* projectionStore.getThreadRecords(parentThreadId, ["runs"], {
                    runStatuses: ["preparing", "starting", "running", "waiting"],
                    includeLatestExecutedRun: true,
                  })).runs,
                )?.id ?? null,
            }
          : storedTask;
      const joined =
        isQuietFollowup(recordedTask, childControls.thread) &&
        parentJoinedFollowup(
          (yield* projectionStore.getThreadRecords(childThreadId, ["messages"], {
            messageRoles: ["user"],
            messageRunIds: taskRuns.map((run) => run.id),
          })).messages,
          parentThreadId,
        );
      const task: OrchestrationV2Subagent = joined
        ? { ...recordedTask, completionWake: "always" }
        : recordedTask;
      // A cancelled task's completed run ends it interrupted, as does one whose provider turn its
      // parent's Stop interrupted to kill background work. Stop's marker on an idle run names no
      // provider turn and interrupted nothing.
      const cancelled = cancelCoversRun(childControls, task.cancelledRunId, childRun);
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
            (options.task.id === firstTaskId && transfer.sourcePoint.runId === undefined)),
      );
      // Overlapping follow-ups can settle from one merged wake run, so another task's result from
      // that run does not settle an open follow-up.
      if (
        existingResultTransfer !== undefined &&
        (task.id === firstTaskId || task.completedAt !== null)
      ) {
        return;
      }

      const now = yield* DateTime.now;
      const result = subagentResultForRun(childProjection, { ...childRun, status: outcome });
      const { parentRun: ownerRun, ...parentProjection } =
        yield* readDelegatedCompletionPlanRecords(parentThreadId, task);
      // A message that joined after the parent's Stop is owed a wake, as a follow-up it starts is.
      // A Stop made after the task began has already disposed the task's own delivery.
      const parentRun =
        joined &&
        task.completionDelivery?.state === "pending" &&
        ownerRun?.delegatedCompletion?.disposition === "stopped"
          ? {
              ...ownerRun,
              delegatedCompletion: {
                ...ownerRun.delegatedCompletion,
                disposition: "open" as const,
                reopenedAfterStop: true as const,
              },
            }
          : ownerRun;
      const parentNode = parentTask.nodes.find((candidate) => candidate.id === task.id);
      const parentTurnItem = parentTask.turnItems.find(
        (candidate) => candidate.type === "subagent" && candidate.subagentId === task.id,
      );
      // Recovery reissues an unsent usage-limit resume. Retire the old attempt silently
      // without recording a parent cancellation against the retry.
      const recovery = childControls.thread.limitRecovery;
      const retryingResume =
        cancelledBeforeStart(childRun) &&
        recovery?.autoResume === true &&
        childRun.usageLimitContinuationOfRunId === recovery.runId;
      // Work the parent handed out before it was settled still wakes it; a follow-up that began
      // afterwards is not its own, so the result is only recorded. A captain keeps working
      // while settled, so it has to hear what its own follow-ups came to.
      const { captain, settledOverride, settledAt } = parentProjection.thread;
      // Reporting an abandoned retry must not reopen the parent that stopped it.
      const abandonedResume =
        settledOverride === "settled" &&
        recovery?.runId === childRun.id &&
        !recovery.autoResume &&
        !recovery.snooze;
      const followedUpAfterSettle =
        captain == null &&
        task.id !== firstTaskId &&
        settledOverride === "settled" &&
        settledAt !== null &&
        task.startedAt !== null &&
        DateTime.isLessThanOrEqualTo(settledAt, task.startedAt);
      // A schedule's check that found nothing ends quietly, so it wakes no captain either.
      const quietCheck =
        childControls.thread.takenOver != null &&
        isQuietRunForShell(
          childRun,
          yield* projectionStore.getThreadRecords(childThreadId, ["messages", "turnItems"], {
            messageRunIds: [childRun.id],
            turnItemRunIds: [childRun.id],
            turnItemTypes: ["dynamic_tool"],
            turnItemStatuses: ["completed"],
          }),
        );
      const updatedTask: OrchestrationV2Subagent = {
        ...task,
        providerThreadId: childRun.providerThreadId,
        status: terminalStatus,
        result: result.text,
        completedAt: now,
        updatedAt: now,
        // The cancelling parent gets no wake, and the task records the run it settled from.
        ...(cancelled ? { cancelledRunId: childRun.id } : {}),
        ...(cancelled ||
        followedUpAfterSettle ||
        quietCheck ||
        abandonedResume ||
        retryingResume ||
        isQuietFollowup(task, childControls.thread)
          ? { completionDelivery: { state: "disposed" as const, observedByRunId: null } }
          : {}),
      };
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
                  result: result.text,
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
      yield* writeSystemEvents(completionEvents, [], { updateDelegatedCompletionOnly: true });
      yield* releaseFinishedDelegateSessions(childThreadId, childRun.id, task.id);

      if (completionPlan.offer && completionPlan.parentRun !== undefined) {
        yield* offerDelegatedCompletionDelivery(parentThreadId, completionPlan.parentRun.id);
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

  /** Whether usage-limit recovery is armed for the thread's limited run, or its next sweep arms it. */
  const resumesAfterUsageLimit = Effect.fn("Orchestrator.resumesAfterUsageLimit")(function* (
    threadId: ThreadId,
    limitedRunId: RunId,
  ) {
    const settings = yield* serverSettings.getSettings.pipe(Effect.orDie);
    const now = yield* DateTime.now;
    const [candidate] = yield* projectionStore.getLimitRecoveryCandidates({
      threadId,
      now,
      autoResume: settings.autoResumeLimitedThreads,
      snooze: settings.snoozeLimitedThreads,
      includePendingResumes: true,
    });
    if (candidate === undefined) return false;
    const { limitRecovery, lineage } = candidate;
    // The next sweep decides whether an older server's arm stays; most were automatic.
    if (
      lineage.workflowStep &&
      limitRecovery?.autoResume &&
      limitRecovery.explicitResume === undefined
    )
      return false;
    if (
      limitRecovery?.autoResume &&
      limitRecovery.runId === candidate.latestRunId &&
      limitRecovery.resetAt === candidate.usageLimitResetAt
    )
      return true;
    const arm = limitRecoveryCommand(
      candidate,
      settings.autoResumeLimitedThreads,
      DateTime.toEpochMillis(now),
      settings.snoozeLimitedThreads,
    );
    return (
      arm?.type === "thread.metadata.update" &&
      arm.limitRecovery?.autoResume === true &&
      !(yield* projectionStore.hasRunInterruptRequest(threadId, limitedRunId))
    );
  });

  const finalizeAppOwnedSubagent = Effect.fn("Orchestrator.finalizeAppOwnedSubagent")(function* (
    childThreadId: ThreadId,
    options?: { readonly settledContinuationOf?: RunId; readonly syncRunId?: RunId },
  ) {
    const child = yield* projectionStore.getThreadRecords(childThreadId, ["contextTransfers"]);
    const parentThreadId = child.thread.lineage.parentThreadId;
    const firstTaskId = originalTaskId(child.thread);
    if (child.thread.lineage.relationshipToParent !== "subagent" || parentThreadId === null) return;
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
    const {
      controls: childControls,
      progress,
      limitedRunIds,
    } = yield* readDelegatedChildControls(
      childThreadId,
      openTasks.map((task) => task.id),
      {
        unsettled: openTasks.some(
          (task) => task.id === firstTaskId && task.cancelledRunId === undefined,
        ),
      },
    );
    const cancelAwaitsWork = progress.state === "working" && !progress.onlyAwaitsUserRun;
    for (const task of openTasks) {
      // A cancelled task does not wait for the work its cancel is stopping.
      const cancelled = task.cancelledRunId !== undefined;
      // Nor does one its parent stopped wait for a message only the user can release.
      const stoppedWithParent =
        progress.onlyAwaitsUserRun && task.completionDelivery?.state === "disposed";
      if (
        task.id === firstTaskId &&
        (cancelled ? cancelAwaitsWork : progress.state !== "result_available" && !stoppedWithParent)
      )
        continue;
      yield* finalizeAppOwnedSubagentTask(childControls, {
        ...options,
        limitedRunIds,
        task,
        ...(progress.resultRun === undefined ? {} : { resultRun: progress.resultRun }),
      });
    }

    // Only the run a cancelled task settled from ends with it. The row read above has no
    // such run yet when this call settled the task, from the same result run.
    const { resultRun } = progress;
    const resultTaskId = resultRun?.delegatedTaskId ?? firstTaskId;
    const resultTask = parent.subagents.find((task) => task.id === resultTaskId);
    const taskCancelled =
      resultRun !== undefined &&
      cancelCoversRun(childControls, resultTask?.cancelledRunId, resultRun);
    if (
      resultRun === undefined ||
      (taskCancelled ? cancelAwaitsWork : progress.state !== "result_available")
    )
      return;
    const status = delegatedTaskTerminalStatus(runOutcome(resultRun));
    if (status !== "interrupted" && status !== "cancelled" && !taskCancelled) return;
    if (
      yield* childAwaitsFollowUp(
        childControls,
        childControls.runs,
        resultRun,
        options?.settledContinuationOf,
        undefined,
        taskCancelled,
      )
    )
      return;
    // Callers hold the parent lock; dismiss takes the child lock, as follow-up intake does.
    const { runtimeRequests } = yield* projectionStore.getThreadRecords(
      childThreadId,
      ["runtimeRequests"],
      { runtimeRequestStatuses: ["pending"] },
    );
    const pendingQuestions = runtimeRequests.filter(
      (request) => request.kind === "user_input" && request.responseCapability.type === "message",
    );
    if (pendingQuestions.length === 0) return;
    const { nodes } = yield* projectionStore.getThreadRecords(childThreadId, ["nodes"], {
      nodeIds: pendingQuestions.map((request) => request.nodeId),
    });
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

  /** Writes settled task states and, when no wake is outstanding, reserves one for tasks still pending. */
  const settleDelegatedCompletionTasks = Effect.fn("Orchestrator.settleDelegatedCompletionTasks")(
    function* (input: {
      readonly projection: Pick<OrchestrationV2ThreadProjection, "thread" | "subagents">;
      readonly parentRun: OrchestrationV2Run;
      readonly cohort: NonNullable<OrchestrationV2Run["delegatedCompletion"]>;
      readonly nextTaskStates: ReadonlyMap<
        OrchestrationV2Subagent["id"],
        OrchestrationV2Subagent["completionDelivery"]
      >;
      readonly now: DateTime.Utc;
      readonly leadingEvents?: ReadonlyArray<Omit<OrchestrationV2DomainEvent, "id">>;
      readonly retryDelayMs?: number;
    }) {
      const { projection, parentRun, cohort, now } = input;
      const threadId = projection.thread.id;
      const nextTaskStates = new Map(input.nextTaskStates);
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
        cohort.delivery == null &&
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
                ordinal: cohort.nextGeneration,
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
      const updatedParentRun: OrchestrationV2Run = {
        ...parentRun,
        delegatedCompletion: {
          ...cohort,
          nextGeneration: nextDelivery === null ? cohort.nextGeneration : cohort.nextGeneration + 1,
          delivery: nextDelivery ?? cohort.delivery,
        },
      };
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
      yield* writeSystemEvents(
        [
          ...(input.leadingEvents ?? []),
          ...taskEvents,
          {
            type: "run.updated",
            threadId,
            runId: updatedParentRun.id,
            ...(updatedParentRun.rootNodeId === null
              ? {}
              : { nodeId: updatedParentRun.rootNodeId }),
            providerInstanceId: updatedParentRun.providerInstanceId,
            occurredAt: now,
            payload: updatedParentRun,
          },
        ],
        [],
        { updateDelegatedCompletionOnly: true },
      );
      if (nextDelivery !== null) {
        yield* offerDelegatedCompletionDelivery(threadId, parentRun.id, input.retryDelayMs);
      }
    },
  );

  const threadHasBackgroundWork = Effect.fn("Orchestrator.threadHasBackgroundWork")(function* (
    threadId: ThreadId,
  ) {
    const { providerSessions: sessions, providerThreads } = yield* projectionStore.getThreadRecords(
      threadId,
      ["providerSessions", "providerThreads"],
    );
    for (const session of sessions) {
      if (yield* sessionHasBackgroundWork(session, providerThreads)) return true;
    }
    return false;
  });

  /** Offers held wakes once a turn can take them as steers, or the work that blocked them ended. */
  const releaseHeldDelegatedWakes = Effect.fn("Orchestrator.releaseHeldDelegatedWakes")(function* (
    threadId: ThreadId,
    turnRunning: boolean,
  ) {
    const held = heldDelegatedWakes.get(threadId);
    if (held === undefined) return;
    if (!turnRunning) {
      const workSeen = [...held.values()].some((wake) => wake.workSeen);
      if (!workSeen || (yield* threadHasBackgroundWork(threadId))) return;
    }
    heldDelegatedWakes.delete(threadId);
    yield* Effect.forEach(
      held.keys(),
      (parentRunId) => offerDelegatedCompletionDelivery(threadId, parentRunId),
      { discard: true },
    ).pipe(Effect.tapCause(() => Effect.sync(() => heldDelegatedWakes.set(threadId, held))));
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

    const retryPlan =
      (deliveryRun.status === "failed" || deliveryRun.status === "interrupted") &&
      cohort.disposition === "open" &&
      projection.thread.archivedAt === null &&
      projection.thread.deletedAt === null &&
      !(yield* projectionStore.hasRunInterruptRequest(threadId, runId))
        ? delegatedDeliveryStartRetry(
            deliveryRun,
            parentRun.id,
            delivery.taskIds,
            yield* projectionStore.getThreadRecords(
              threadId,
              ["runs", "messages", "providerTurns", "turnItems"],
              {
                messageRoles: ["user"],
                turnItemTypes: ["error"],
                turnItemRunIds: [runId],
              },
            ),
          )
        : undefined;
    const now = yield* DateTime.now;
    const nextTaskStates = new Map<
      OrchestrationV2Subagent["id"],
      OrchestrationV2Subagent["completionDelivery"]
    >();
    const heldTaskIds = heldDelegatedWakes.get(threadId)?.get(parentRun.id)?.taskIds;
    let reopenedForRetry = false;
    for (const task of projection.subagents) {
      if (
        task.origin !== "app_owned" ||
        task.runId !== parentRun.id ||
        !delivery.taskIds.includes(task.id) ||
        task.completionDelivery?.state !== "claimed"
      ) {
        continue;
      }
      // A held task stays with the retries of the result that joined it, whatever failed them.
      const retryTask =
        retryPlan !== undefined &&
        (retryPlan.retryTaskIds.has(task.id) || heldTaskIds?.has(task.id) === true);
      if (retryTask) reopenedForRetry = true;
      nextTaskStates.set(task.id, {
        state: deliveryRun.status === "cancelled" || retryTask ? "pending" : "delivered",
        observedByRunId: null,
      });
    }
    // The timed retries come first: the refusal can clear, such as by a restored setting, while the
    // work still runs.
    if (reopenedForRetry && retryPlan !== undefined && retryPlan.delayMs === undefined) {
      const hold = (workSeen: boolean) =>
        heldDelegatedWakes.set(
          threadId,
          new Map(heldDelegatedWakes.get(threadId)).set(parentRun.id, {
            taskIds: retryPlan.retryTaskIds,
            workSeen,
          }),
        );
      // Held before the probe, so work that ends in between still releases the wake.
      hold(true);
      if (!(yield* threadHasBackgroundWork(threadId))) hold(false);
    }
    yield* settleDelegatedCompletionTasks({
      projection,
      parentRun,
      cohort: { ...cohort, delivery: null },
      nextTaskStates,
      now,
      ...(reopenedForRetry && retryPlan?.delayMs !== undefined
        ? { retryDelayMs: retryPlan.delayMs }
        : {}),
    });
  });

  /**
   * A provider can queue a steered wake and drop it unread after its tasks were accepted
   * (Claude when its process exits). Those tasks go back to pending so another wake delivers them.
   * Stop drops queued wakes on purpose and starts nothing new, as for unread user steers.
   */
  const reopenUnreadDelegatedSteers = Effect.fn("Orchestrator.reopenUnreadDelegatedSteers")(
    function* (threadId: ThreadId, runId: RunId) {
      const { messages } = yield* projectionStore.getThreadRecords(threadId, ["messages"], {
        messageRunIds: [runId],
      });
      const delegated = messages.filter(
        (message) => message.delegatedCompletion !== undefined && message.role === "user",
      );
      if (delegated.length === 0) return;
      const { turnItems } = yield* projectionStore.getThreadRecords(threadId, ["turnItems"], {
        turnItemTypes: ["notification"],
        turnItemStatuses: ["pending"],
        turnItemRunIds: [runId],
      });
      const unread = delegated.flatMap((message) => {
        const itemId = idAllocator.derive.userTurnItem({ messageId: message.id });
        const item = turnItems.find((candidate) => candidate.id === itemId);
        const ownership = message.delegatedCompletion;
        return item === undefined || ownership === undefined ? [] : [{ message, item, ownership }];
      });
      if (unread.length === 0) return;
      const now = yield* DateTime.now;
      const settled = (entries: typeof unread, status: "interrupted" | "cancelled") =>
        entries.map(({ item }) => ({
          type: "turn-item.updated" as const,
          threadId,
          runId,
          ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
          occurredAt: now,
          payload: { ...item, status, completedAt: now, updatedAt: now },
        }));
      // A pending item means its result is still owed, so none may stay pending past this.
      if (yield* projectionStore.hasRunInterruptRequest(threadId, runId)) {
        yield* writeSystemEvents(settled(unread, "cancelled"));
        return;
      }
      for (const parentRunId of new Set(unread.map(({ ownership }) => ownership.parentRunId))) {
        const projection = yield* projectionStore.getThreadRecords(
          threadId,
          ["runs", "subagents"],
          { runIds: [parentRunId], subagentRunIds: [parentRunId] },
        );
        const parentRun = projection.runs.find((run) => run.id === parentRunId);
        const cohort = parentRun?.delegatedCompletion;
        const ofParent = unread.filter(({ ownership }) => ownership.parentRunId === parentRunId);
        if (parentRun === undefined || cohort === undefined || cohort.disposition !== "open") {
          yield* writeSystemEvents(settled(ofParent, "cancelled"));
          continue;
        }
        // An unaccepted wake is still the cohort's delivery and is offered again as it is.
        const unaccepted = ofParent.filter(
          ({ message }) => cohort.delivery?.messageId === message.id,
        );
        if (unaccepted.length > 0) {
          yield* writeSystemEvents(settled(unaccepted, "cancelled"));
          yield* offerDelegatedCompletionDelivery(threadId, parentRunId);
        }
        const accepted = ofParent.filter(
          ({ message }) => cohort.delivery?.messageId !== message.id,
        );
        if (accepted.length === 0) continue;
        const taskIds = new Set(accepted.flatMap(({ ownership }) => ownership.taskIds));
        // The results of a thread the user took back are no news to its former captain.
        const childThreadIds = new Set(yield* projectionStore.listAppOwnedChildThreadIds(threadId));
        const nextTaskStates = new Map(
          projection.subagents
            .filter((task) => task.childThreadId === null || childThreadIds.has(task.childThreadId))
            .filter(
              (task) =>
                task.origin === "app_owned" &&
                task.runId === parentRun.id &&
                taskIds.has(task.id) &&
                task.completionDelivery?.state === "delivered",
            )
            .map((task) => [task.id, { state: "pending" as const, observedByRunId: null }]),
        );
        // Interrupted marks a dropped wake as handed to a new one, so it is reopened only once.
        // It commits with the tasks' reset, so neither can land without the other.
        const markers = settled(accepted, "interrupted");
        if (nextTaskStates.size === 0) {
          yield* writeSystemEvents(markers);
          continue;
        }
        yield* settleDelegatedCompletionTasks({
          projection,
          parentRun,
          cohort,
          nextTaskStates,
          now,
          leadingEvents: markers,
        });
      }
    },
  );

  // The acceptance touches one wake, its parent run and that run's unsettled tasks; the
  // bulk of a long dispatcher thread stays unread. The reads are separate statements, not
  // one transaction: writers to the parent's runs and subagents hold the thread dispatch
  // or subagent-parent lock this command already runs under.
  const readNotificationAcceptance = Effect.fn("Orchestrator.readNotificationAcceptance")(
    function* (threadId: ThreadId, messageId: OrchestrationV2ConversationMessage["id"]) {
      const thread = yield* projectionStore.getThread(threadId);
      const { messages } = yield* projectionStore.getThreadRecords(threadId, ["messages"], {
        messageIds: [messageId],
        messageRoles: ["user"],
      });
      const message = messages.find((row) => row.id === messageId);
      if (message?.delegatedCompletion === undefined) {
        return { thread, runs: [], messages: [], subagents: [] };
      }
      const ownership = message.delegatedCompletion;
      const { runs } = yield* projectionStore.getThreadRecords(threadId, ["runs"], {
        runIds: [ownership.parentRunId],
      });
      const parentRun = runs.find((run) => run.id === ownership.parentRunId);
      if (parentRun === undefined) {
        return { thread, runs: [], messages: [message], subagents: [] };
      }
      // No capture hold: a held run reads `waiting`, which is no more live than `completed`,
      // and the sink keeps only delegatedCompletion from the acceptance's run update.
      const { subagents } = yield* projectionStore.getThreadRecords(threadId, ["subagents"], {
        subagentRunIds: [parentRun.id],
        omitSettledSubagents: true,
      });
      return { thread, runs: [parentRun], messages: [message], subagents };
    },
    (effect, threadId) =>
      effect.pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause }))),
  );

  const dispatchNotificationAccepted = Effect.fn("orchestrationV2.notificationAccepted")(function* (
    command: Extract<OrchestrationV2Command, { type: "notification.delivery.accept" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    const projection = yield* readNotificationAcceptance(command.threadId, command.messageId);
    const now = yield* DateTime.now;
    // A wake whose run ended before this acceptance landed, still unread, stays undelivered
    // so it is offered again; that run's end already passed the reopen of accepted wakes.
    const hostRunId = projection.messages[0]?.runId ?? null;
    const readHost = <A, E>(effect: Effect.Effect<A, E>) =>
      effect.pipe(
        Effect.mapError(
          (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
        ),
      );
    const hostEnded =
      hostRunId !== null &&
      (yield* readHost(
        projectionStore.getThreadRecords(command.threadId, ["runs"], { runIds: [hostRunId] }),
      )).runs.some(
        (run) => run.id === hostRunId && delegatedTaskTerminalStatus(run.status) !== null,
      );
    const unreadAfterEnd =
      hostEnded &&
      (yield* readHost(
        projectionStore.getThreadRecords(command.threadId, ["turnItems"], {
          turnItemRunIds: [hostRunId],
          turnItemTypes: ["notification"],
          turnItemStatuses: ["pending", "cancelled"],
        }),
      )).turnItems.some(
        (item) => item.id === idAllocator.derive.userTurnItem({ messageId: command.messageId }),
      );
    const parentRunId = unreadAfterEnd
      ? undefined
      : yield* acceptDelegatedCompletionDelivery({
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
    return parentRunId;
  });

  const dispatchUnsupported = (command: OrchestrationV2ServerCommand) =>
    Effect.fail(
      new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
      }),
    );

  type PendingRestartStop = Pick<Parameters<typeof markStoppedRun>[0], "thread" | "run">;

  const dispatchOnce = Effect.fn("orchestrationV2.dispatch.once")(function* (
    command: DispatchCommand,
    cascadeIds: ReadonlyArray<ThreadId>,
    pendingRestartStop: PendingRestartStop | undefined,
    launcher: OrchestrationV2AppThread | undefined,
  ): Effect.fn.Return<
    {
      readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
      readonly effects: ReadonlyArray<PendingOrchestrationEffectV2>;
      readonly cancelUnsettledEffects?: {
        readonly threadIds?: ReadonlyArray<ThreadId>;
        readonly effectTypes: ReadonlyArray<OrchestrationEffectRequestV2["type"]>;
        readonly reason: string;
      };
      readonly updateDelegatedCompletionOnlyRunId?: RunId;
      readonly runFieldUpdates?: RunFieldUpdates;
      readonly startsQueuedRun?: boolean;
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
          readonly threadIds?: ReadonlyArray<ThreadId>;
          readonly effectTypes: ReadonlyArray<OrchestrationEffectRequestV2["type"]>;
          readonly reason: string;
        }
      | undefined;
    let updateDelegatedCompletionOnlyRunId: RunId | undefined;
    let runFieldUpdates: RunFieldUpdates | undefined;
    const startsQueuedRun = yield* Ref.make(false);
    switch (command.type) {
      case "thread.create": {
        yield* dispatchThreadCreate(command, events, launcher);
        const initialMessage = threadCreateInitialMessage(command);
        if (initialMessage !== undefined) {
          cancelUnsettledEffects = yield* dispatchMessage(
            withoutGuestAttribution(initialMessage),
            events,
            effects,
            { createsThread: true },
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
          thread.settledOverride === "settled" ||
          (thread.settledOverride === "active" &&
            (command.settledAt === undefined ||
              thread.snoozedUntil == null ||
              DateTime.isLessThanOrEqualTo(thread.snoozedUntil, yield* DateTime.now))) ||
          DateTime.toEpochMillis(thread.updatedAt) > DateTime.toEpochMillis(command.snapshotAt)
        ) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: `Thread ${command.threadId} changed before automatic settlement.`,
          });
        }
        if (
          visibleThreadPullRequests(thread.pullRequests ?? []).some(
            (link) => link.watch !== undefined,
          )
        ) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: "The thread is watching a pull request.",
          });
        }
        const { runs, runtimeRequests } = yield* loadProjectionForCommand(
          command,
          ["runs", "runtimeRequests"],
          {
            runStatuses: ["queued"],
            includeLatestExecutedRun: true,
            runtimeRequestStatuses: ["pending"],
          },
        );
        if (runtimeRequests.length > 0) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: "The thread is waiting for a runtime request.",
          });
        }
        const latest = latestExecutedRun(runs);
        // latestExecutedRun skips a continuation cancelled by another restart before it started.
        const restartChain =
          latest === null
            ? []
            : (yield* loadProjectionForCommand(command, ["runs"], {
                runIds: [latest.id],
                includeRestartContinuations: true,
              })).runs;
        if (
          latest !== null &&
          (yield* restartBlocksAutoSettlement(latestRestartContinuation(restartChain, latest)).pipe(
            mapDispatchError(command),
          ))
        ) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: "The thread is waiting for a restart continuation.",
          });
        }
        if (
          isDelegatedAppThread(thread) &&
          latest?.status === "failed" &&
          latest.providerInstanceId === thread.providerInstanceId
        ) {
          const { turnItems } = yield* loadProjectionForCommand(command, ["turnItems"], {
            turnItemTypes: ["error"],
            turnItemStatuses: ["failed"],
            turnItemRunId: latest.id,
          });
          if (latestRootProviderFailure(latest, turnItems)?.class === "usage_limit") {
            // Arming and settlement share this lock, including commits at the snapshot's timestamp.
            if (
              yield* resumesAfterUsageLimit(thread.id, latest.id).pipe(mapDispatchError(command))
            ) {
              return yield* new OrchestratorDispatchError({
                commandId: command.commandId,
                commandType: command.type,
                cause: "The delegated thread is waiting for usage-limit recovery.",
              });
            }
          }
        }
        // The completion reaction starts or holds the queue just after a run ends; settling
        // first would cancel an automatic wake it was about to start.
        const endedAt = latest?.completedAt;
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
          "auto-settle",
        );
        runFieldUpdates = yield* dropAwaitedPullRequests(command, events);
        break;
      }
      case "thread.delete": {
        const now = yield* DateTime.now;
        const planDeletion = Effect.fn("Orchestrator.planDeletion")(function* (
          deletion: typeof command,
        ) {
          const projection = yield* projectionStore
            .getThreadRecords(
              deletion.threadId,
              [
                "runs",
                "attempts",
                "nodes",
                "providerTurns",
                "runtimeRequests",
                "subagents",
                "providerSessions",
                "providerThreads",
              ],
              // The plan cancels only active runs' work, so finished runs' history stays unread.
              { recentCommandRuns: { keepRunIds: [] }, runtimeRequestStatuses: ["pending"] },
            )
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
          const [runs, messages] = yield* Effect.all([
            projectionStore.getRunCount(command.threadId),
            projectionStore.getMessageCount(command.threadId),
          ]).pipe(
            Effect.mapError(
              (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
            ),
          );
          if (runs > 0 || messages > 0) {
            return { events: [], effects: [] };
          }
        }
        // The dispatch wrapper holds each cascaded thread's lock, so none can commit after this plan.
        const plans = [
          yield* planDeletion(command),
          ...(yield* Effect.forEach(cascadeIds, (threadId) =>
            planDeletion({
              ...command,
              commandId: CommandId.make(`${command.commandId}:cascade:${threadId}`),
              threadId,
            }),
          )),
        ];
        return {
          events: plans.flatMap((plan) => plan.events),
          effects: plans.flatMap((plan) => plan.effects),
          // A continuation would hold off the purge, and a late title would bring text back.
          // A start still opening its session would attach it after the detach above ran.
          cancelUnsettledEffects: {
            threadIds: [command.threadId, ...cascadeIds],
            effectTypes: [
              "provider-runtime.continue",
              "thread-title.generate",
              "provider-turn.start",
              "provider-turn.restart",
              "provider-thread.rollback",
            ],
            reason: "Thread deleted.",
          },
        };
      }
      case "thread.archive":
      case "thread.unarchive": {
        const parent = yield* findThread(command.threadId);
        const parentArchivedAt = parent?.archivedAt ?? null;
        // The effects of the turns this archive stopped, which each thread's interrupt named.
        const abandoned = new Map<ThreadId, ReadonlyArray<OrchestrationEffectRequestV2["type"]>>();
        const own = yield* dispatchThreadMutation(command, events, effects);
        if (own !== undefined) abandoned.set(command.threadId, own.effectTypes);
        if (command.type === "thread.archive") {
          runFieldUpdates = yield* dropAwaitedPullRequests(command, events);
        }
        // Unarchive restores the side chats this parent's archive took, not ones archived before it.
        for (const threadId of cascadeIds) {
          const sideChatArchivedAt = (yield* findThread(threadId))?.archivedAt ?? null;
          const follows =
            command.type === "thread.archive"
              ? sideChatArchivedAt === null
              : sideChatArchivedAt !== null &&
                parentArchivedAt !== null &&
                DateTime.toEpochMillis(sideChatArchivedAt) >=
                  DateTime.toEpochMillis(parentArchivedAt);
          if (!follows) continue;
          const sideChat = yield* dispatchThreadMutation(
            {
              ...command,
              commandId: CommandId.make(`${command.commandId}:side-chat:${threadId}`),
              threadId,
            },
            events,
            effects,
            // A busy side chat stays active without blocking its parent's archive.
            "side-chat",
          );
          if (sideChat !== undefined) abandoned.set(threadId, sideChat.effectTypes);
        }
        if (abandoned.size > 0) {
          cancelUnsettledEffects = {
            threadIds: [...abandoned.keys()],
            effectTypes: [...new Set([...abandoned.values()].flat())],
            reason: "Thread archived.",
          };
        }
        break;
      }
      case "thread.captain.set": {
        if (!command.captain) {
          runFieldUpdates = yield* giveBackAll(command, cascadeIds, events);
        }
        yield* dispatchThreadMutation(command, events, effects);
        if (!command.captain) {
          yield* closeCaptainQuestions(command, events, effects);
          // The next captain it becomes must not hear of threads that left with this role.
          const untold = yield* readUntoldMoves(projectionStore, command.threadId).pipe(
            mapDispatchError(command),
          );
          for (const item of untold) {
            yield* emit(
              events,
              command,
            )({
              type: "turn-item.updated",
              threadId: command.threadId,
              cleanup: true,
              occurredAt: yield* DateTime.now,
              payload: { ...item, captainThread: { ...item.captainThread, told: true } },
            });
          }
        }
        break;
      }
      case "thread.captain.assign":
        runFieldUpdates = yield* dispatchThreadCaptainAssign(command, cascadeIds, events);
        break;
      case "thread.settle": {
        yield* dispatchThreadMutation(command, events, effects);
        runFieldUpdates = yield* dropAwaitedPullRequests(command, events);
        break;
      }
      case "thread.unsettle":
      case "thread.snooze":
      case "thread.unsnooze":
      case "thread.auto-settle.set":
      case "thread.pin":
      case "thread.unpin":
      case "thread.pin.reorder":
      case "thread.active.reorder":
      case "thread.tag.set":
      case "thread.group.set":
      case "thread.tool-overrides.set":
      case "thread.mark-unread":
      case "thread.pull-request.merge-settlement":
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
      case "thread.workspace.move":
        yield* dispatchThreadMutation(command, events, effects);
        // Side chats and subagents follow their parent to another project. Any of them that
        // refuses fails the whole command, so the conversation is never split. A subagent
        // delegated into a project of its own stays there, with everything nested under it.
        const staying = new Set<ThreadId | null>();
        for (const threadId of cascadeIds) {
          const follower = yield* findThread(threadId);
          if (follower === null) continue;
          if (
            follower.lineage.ownProject === true ||
            staying.has(follower.lineage.parentThreadId)
          ) {
            staying.add(threadId);
            continue;
          }
          if (follower.projectId === command.projectId) continue;
          yield* dispatchThreadMutation(
            {
              type: "thread.workspace.move",
              commandId: CommandId.make(`${command.commandId}:follower:${threadId}`),
              threadId,
              projectId: command.projectId,
              worktreePath: command.worktreePath,
              expectedProjectId: follower.projectId,
              expectedWorktreePath: follower.worktreePath,
            },
            events,
            effects,
            "parent-move",
          );
        }
        break;
      case "thread.metadata.update": {
        let continuation = metadataUpdateContinuation(command);
        if (command.continuation !== undefined) {
          const { runs } = yield* loadProjectionForCommand(command, ["runs"], {
            runStatuses: ["preparing", "starting", "running", "waiting"],
          });
          const run = runs[0];
          // A late workspace change would detach the replacement run's session.
          if (run !== undefined && run.id !== command.continuation.resumeRunId) {
            return yield* new OrchestratorDispatchError({
              commandId: command.commandId,
              commandType: command.type,
              cause: "Another run took over the thread during the worktree handoff.",
            });
          }
          const stopped = yield* stopReachedRun(
            command,
            command.threadId,
            command.continuation.resumeRunId,
          );
          if (stopped || run?.status !== "running" || run.providerThreadId === null) {
            continuation = undefined;
          } else if (continuation !== undefined) {
            continuation = {
              ...continuation,
              modelSelection: run.modelSelection,
              ...(run.outputSchema === undefined ? {} : { outputSchema: run.outputSchema }),
            };
          }
        }
        if (continuation !== undefined) {
          const thread = yield* refuseNativeSubagentMessage(command);
          yield* refuseMovedThread(command, thread.handoff);
        }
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
      case "thread.guest-share.open":
      case "thread.guest-share.redeem":
      case "thread.guest-share.close":
      case "thread.guest-message.submit":
      case "thread.guest-message.dismiss":
        yield* dispatchGuestShare(command, events, effects);
        break;
      case "provider-session.detach":
        yield* dispatchProviderSessionDetach(command, events, effects);
        break;
      case "thread.project.adopt-folder":
        yield* dispatchThreadProjectAdoptFolder(command, events);
        break;
      case "message.dispatch": {
        const thread = yield* refuseNativeSubagentMessage(command);
        yield* refuseMovedThread(command, thread.handoff);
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
        // Only what the user writes now to the agent: not a schedule, a guest, a command such as
        // /compact, or an earlier message sent again.
        const written =
          command.createdBy === "user" &&
          command.scheduledTaskId === undefined &&
          command.guestMessageId === undefined &&
          command.steerFollowUpOfRunId === undefined &&
          !isNativeMaintenanceCommand(command);
        if (thread.captain != null && written) {
          yield* closeCaptainQuestions(command, events, effects);
        }
        cancelUnsettledEffects = yield* dispatchMessage(dispatched, events, effects);
        yield* recordSubagentFollowup(dispatched, events).pipe(mapDispatchError(command));
        const runningCaptain = written ? yield* captainRunning(thread) : null;
        if (runningCaptain !== null) {
          const now = yield* DateTime.now;
          yield* emit(
            events,
            command,
          )({
            type: "turn-item.updated",
            threadId: runningCaptain.id,
            occurredAt: now,
            payload: captainSaidNotice(command, runningCaptain.id, thread, now),
          });
        }
        break;
      }
      case "notification.delivery.accept":
        updateDelegatedCompletionOnlyRunId = yield* dispatchNotificationAccepted(command, events);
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
      case "prepared-run.retry":
        yield* dispatchPreparedRunRetry(command, events);
        break;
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
        if (pendingRestartStop !== undefined) {
          yield* markStoppedRun({
            ...pendingRestartStop,
            command,
            events,
            now: yield* DateTime.now,
          });
          break;
        }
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
          startsQueuedRun,
        );
        break;
      case "queued-run.start":
      case "queue.resume": {
        const { thread, runs } = yield* loadProjectionForCommand(command, ["runs"], {
          runStatuses: ["queued", "preparing", "starting", "running", "waiting"],
          includeLatestExecutedRun: true,
        });
        if (thread.archivedAt !== null || thread.deletedAt !== null) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: `Thread ${command.threadId} is not active.`,
          });
        }
        const queued = runs.filter((run) => run.status === "queued");
        const { messages } = yield* loadProjectionForCommand(command, ["messages"], {
          messageIds: queued.map((run) => run.userMessageId),
          messageRoles: ["user"],
        });
        const projection = { thread, runs, messages };
        const selectedRunId = command.type === "queued-run.start" ? command.runId : undefined;
        const selectedRun = queued.find((run) => run.id === selectedRunId);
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
        const nextInstanceId =
          nextRun === undefined
            ? projection.thread.providerInstanceId
            : queuedRunModelSelection(projection, nextRun).instanceId;
        yield* ensureQueueProviderAvailable(command, projection, nextInstanceId);
        if (worktreeSetupBlocksQueue(projection)) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: "Retry worktree setup or choose a workspace before resuming the queue.",
          });
        }
        const now = yield* DateTime.now;
        // A turn-end capture can defer the start; the selected message stays next in line.
        const moved = selectedRun === undefined ? [] : moveQueuedRun(runs, selectedRun, "first");
        for (const run of queued) {
          yield* emit(
            events,
            command,
          )({
            type: "run.updated",
            threadId: command.threadId,
            runId: run.id,
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: { ...(moved.find(({ id }) => id === run.id) ?? run), queueHeld: false },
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
      case "queued-run.cancel":
        updateDelegatedCompletionOnlyRunId = yield* dispatchQueuedRunCancel(command, events);
        break;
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
      case "thread.background-work.settle":
        cancelUnsettledEffects = yield* dispatchBackgroundWorkSettle(command, events, effects);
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
      case "thread.handoff.update":
        yield* dispatchThreadHandoffUpdate(command, events);
        // A captain goes on there without the threads it took over here.
        if (command.handoff?.state === "departed") {
          runFieldUpdates = yield* giveBackAll(command, cascadeIds, events);
        }
        break;
      case "thread.link-origin.adopt":
        yield* dispatchThreadLinkOriginAdopt(command, events);
        break;
      case "thread.delegated-from.release":
        yield* dispatchThreadDelegatedFromRelease(command, events);
        break;
      case "thread.captain-claim.set":
        yield* dispatchCaptainClaim(command, events);
        break;
      case "thread.linked-thread.set":
        runFieldUpdates = yield* dispatchLinkedThreadSet(command, events);
        break;
      case "delegated_task.remote.complete":
        updateDelegatedCompletionOnlyRunId = yield* dispatchRemoteDelegatedTaskComplete(
          command,
          events,
        );
        break;
      case "delegated_task.remote.start":
        yield* dispatchRemoteDelegatedTaskStart(command, events);
        break;
      case "delegated_task.remote.stop":
        yield* dispatchRemoteDelegatedTaskStop(command, events);
        break;
      case "delegated_task.wake-policy":
        updateDelegatedCompletionOnlyRunId = yield* dispatchDelegatedTaskWakePolicy(
          command,
          events,
        );
        break;
      case "delegated_task.completion-delivery.acknowledge":
      case "delegated_task.completion-delivery.dispose":
        updateDelegatedCompletionOnlyRunId =
          yield* dispatchDelegatedTaskCompletionDeliveryResolution(command, events);
        break;
      case "thread.created.record":
        yield* dispatchCreatedThreadRecord(command, events);
        break;
      case "captain_status.record":
        yield* dispatchCaptainStatusRecord(command, events);
        break;
      case "captain_question.record":
        yield* dispatchCaptainQuestionRecord(command, events);
        break;
      case "secret_request.record":
        yield* dispatchSecretRequestRecord(command, events);
        break;
      case "feedback_request.record":
        yield* dispatchFeedbackRequestRecord(command, events);
        break;
      case "handoff_request.record":
        yield* dispatchHandoffRequestRecord(command, events);
        break;
      case "link_request.record":
        yield* dispatchLinkRequestRecord(command, events, effects);
        break;
      default:
        return yield* dispatchUnsupported(command);
    }
    return {
      events: yield* Ref.get(events),
      effects: yield* Ref.get(effects),
      ...(cancelUnsettledEffects === undefined ? {} : { cancelUnsettledEffects }),
      ...(runFieldUpdates === undefined ? {} : { runFieldUpdates }),
      ...(updateDelegatedCompletionOnlyRunId === undefined
        ? {}
        : { updateDelegatedCompletionOnlyRunId }),
      startsQueuedRun: yield* Ref.get(startsQueuedRun),
    };
  });

  const replayCommandReceipt = Effect.fn("orchestrationV2.dispatch.replayReceipt")(function* (
    command: OrchestrationV2ServerCommand,
    receipt: CommandReceiptV2,
  ) {
    if (receipt.status === "rejected") {
      return yield* new OrchestratorCommandPreviouslyRejectedError({
        commandId: command.commandId,
        commandType: command.type,
        detail: receipt.error ?? "Previously rejected.",
      });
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
    const storedEvents = yield* eventSink.readByCommandId({ commandId: command.commandId }).pipe(
      Stream.runCollect,
      Effect.map((events): ReadonlyArray<OrchestrationV2StoredEvent> => Array.from(events)),
      Effect.mapError(
        (cause) =>
          new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause,
          }),
      ),
    );
    if (command.type === "queue.resume" || command.type === "queued-run.start") {
      yield* mapDispatchError(command)(
        startNextQueuedRun(command.threadId, {
          userStarted: true,
          ...(command.type === "queued-run.start" ? { queuedRunId: command.runId } : {}),
        }),
      );
    }
    // Archive refusal receipts outlive their events. A queued continuation already
    // has a message even while the failed run is still the latest executed run.
    if (
      command.type === "message.dispatch" &&
      command.usageLimitContinuationOfRunId !== undefined
    ) {
      const [candidate] = yield* projectionStore
        .getLimitRecoveryCandidates({
          threadId: command.threadId,
          now: yield* DateTime.now,
          autoResume: false,
          snooze: false,
        })
        .pipe(mapDispatchError(command));
      const recovery = candidate?.limitRecovery;
      if (
        recovery?.autoResume &&
        recovery.runId === command.usageLimitContinuationOfRunId &&
        recovery.requestId === command.usageLimitRecoveryRequestId &&
        !(yield* projectionStore
          .getMessagesById(command.threadId, [command.messageId])
          .pipe(mapDispatchError(command))).has(command.messageId)
      ) {
        const rotateCommandId = yield* idAllocator.allocate
          .command({ fixtureName: "usage-limit-recovery", commandName: "rotate-archive" })
          .pipe(mapDispatchError(command));
        yield* dispatchCommandWithReceipt({
          type: "thread.metadata.update",
          commandId: rotateCommandId,
          threadId: command.threadId,
          automaticLimitRecovery: true,
          limitRecovery: {
            runId: recovery.runId,
            resetAt: recovery.resetAt,
            autoResume: true,
            snooze: false,
          },
        }).pipe(Effect.ignore);
      }
    }
    return {
      sequence: receipt.resultSequence,
      storedEvents,
      replayed: true,
    } satisfies OrchestratorV2DispatchResult;
  });

  /**
   * `cascadeIds` are the live threads a command cascades to, read under their locks: side chats and
   * subagents for a delete or a move to or from a captain, what goes along for a move to another
   * project, side chats for an archive or unarchive. `launcher` is the thread whose group a new
   * thread shares; an ungrouped one is read under its lock.
   */
  const dispatchCommandWithReceipt = Effect.fn("orchestrationV2.dispatch.withReceipt")(function* (
    command: DispatchCommand,
    cascadeIds: ReadonlyArray<ThreadId> = [],
    cancelledTask?: OrchestrationV2Subagent,
    pendingRestartStop?: PendingRestartStop,
    launcher?: OrchestrationV2AppThread,
  ): Effect.fn.Return<OrchestratorV2DispatchResult, OrchestratorV2Error> {
    // Work may have arrived while this command waited for its thread locks.
    yield* eventSink
      .flushProviderEvents([...commandReadThreadIds(command), ...cascadeIds])
      .pipe(mapDispatchError(command));
    // Invalidate before planning: a turn may start while this command holds the lock.
    if (
      command.type === "message.dispatch" ||
      command.type === "queued-message.promote-to-steer" ||
      command.type === "thread.delete"
    ) {
      checkedSteers.delete(command.threadId);
    }
    yield* Effect.annotateCurrentSpan({
      "orchestration_v2.command_id": command.commandId,
      "orchestration_v2.command_type": command.type,
      "orchestration_v2.thread_id": commandThreadId(command),
    });

    const existingReceipt = yield* commandReceipts.getByCommandId(command.commandId).pipe(
      Effect.mapError(
        (cause) =>
          new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause,
          }),
      ),
    );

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
    }

    // The run-end release can lag behind a new send; start the queue first so the send waits behind it.
    // A restart continuation resumes the ended run, so it must not be overtaken by the queue.
    // A steer follow-up takes its place first and starts the queue after it commits. A send that
    // beats the run-end reaction places the ended run's unread steers before it starts anything.
    if (
      command.type === "message.dispatch" &&
      command.restartContinuationOfRunId === undefined &&
      command.steerFollowUpOfRunId === undefined &&
      (command.dispatchMode.type === "start_immediately" ||
        command.dispatchMode.type === "queue_after_active" ||
        command.dispatchMode.type === "defer_start")
    ) {
      yield* mapDispatchError(command)(
        requeueUnreadSteers(command.threadId).pipe(
          Effect.andThen(startNextQueuedRun(command.threadId, { latestRunEnded: true })),
        ),
      );
    }

    const plan = yield* dispatchOnce(command, cascadeIds, pendingRestartStop, launcher).pipe(
      Effect.tap((planned) => refuseAboveRuntimeModeCeiling(command, planned.events)),
      Effect.filterOrFail(
        (planned) =>
          planned.events.length > 0 ||
          // A pending restart may already have a stop marker from another command.
          pendingRestartStop !== undefined ||
          isUnobservedAcknowledgement(command) ||
          command.type === "thread.background-work.settle" ||
          // A stale visit changes no read state.
          command.type === "thread.visit" ||
          // A read can answer a watch again before a push's reopen lands; nothing is left to clear.
          command.type === "thread.pull-request-watch.checks-reopen" ||
          // Stopping an unlinked or already-stopped watch, or repeating an active watch, changes nothing.
          command.type === "thread.pull-request.watch" ||
          // Most merges carry no settle choice and have none to clear.
          command.type === "thread.pull-request.merge-settlement" ||
          command.type === "thread.interrupt.unresponsive" ||
          command.type === "thread.stop" ||
          (command.type === "run.interrupt" && command.allowAlreadySettled === true) ||
          command.type === "subagent.stop" ||
          // Closing a share again, or after it ended, is not an error.
          command.type === "thread.guest-share.close" ||
          command.type === "queued-run.reorder" ||
          // A group the thread already has changes nothing; a launch claims its command id this way.
          command.type === "thread.group.set" ||
          // A claim released before, or one that no longer matches, changes nothing.
          command.type === "thread.delegated-from.release" ||
          (command.type === "thread.delete" && command.onlyIfUnused === true),
        (_planned) =>
          new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: "Command produced no domain events.",
          }),
      ),
      Effect.catch((cause) =>
        Effect.gen(function* () {
          // Refusals depend on modes or an open question the user can change; a recorded rejection
          // would block the retry.
          if (
            cause._tag === "OrchestratorThreadAboveModeLimitError" ||
            cause._tag === "OrchestratorRuntimeModeAboveCeilingError" ||
            cause._tag === "OrchestratorSteerBlockedByQuestionError"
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
          // The steer was already accepted. Its pending message drives recovery until
          // a follow-up commits, so a failed plan must not consume its command ID.
          // LaunchNotices retries a notice under the same ID after a failed read.
          if (
            command.type === "message.dispatch" &&
            (command.steerFollowUpOfRunId !== undefined ||
              (isLaunchCompletion(command) && isPlanningReadFailure(cause)) ||
              (command.usageLimitContinuationOfRunId !== undefined &&
                isTemporaryResumeFailure(cause)))
          ) {
            return yield* cause;
          }
          const rejectedAt = yield* DateTime.now;
          const receipt = yield* eventSink
            .commitRejectedCommand({
              commandId: command.commandId,
              threadId: commandThreadId(command),
              commandType: command.type,
              rejectedAt,
              error:
                userFacingDispatchErrorMessage(cause) ??
                (cause instanceof Error ? cause.message : String(cause)),
            })
            .pipe(
              Effect.mapError(
                (receiptCause) =>
                  new OrchestratorDispatchError({
                    commandId: command.commandId,
                    commandType: command.type,
                    cause: receiptCause,
                  }),
              ),
            );
          // Intake can release claimed files on a confirmed rejection. A dispatch error
          // alone can also mean we lost the result after committing the message.
          const mayHaveClaimedFiles =
            command.type === "queued-run.edit" ||
            (command.type === "message.dispatch" && command.attachments.length > 0) ||
            (command.type === "runtime-request.respond" &&
              Object.values(command.attachmentsByQuestionId ?? {}).some(
                (files) => files.length > 0,
              ));
          if (
            mayHaveClaimedFiles &&
            receipt.status === "rejected" &&
            cause._tag === "OrchestratorDispatchError"
          ) {
            return yield* new OrchestratorCommandRejectedError({
              commandId: cause.commandId,
              commandType: cause.commandType,
              cause: cause.cause,
            });
          }
          return yield* cause;
        }),
      ),
    );

    if (plan.events.length === 0 && plan.effects.length === 0 && cancelledTask === undefined) {
      // A settle that ended nothing still records its receipt: a replayed Stop
      // effect then finds it instead of settling work that appeared since.
      const { resultSequence, inserted } = yield* Effect.gen(function* () {
        const sequence = yield* eventSink.latestSequence({ threadId: commandThreadId(command) });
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
      }).pipe(
        Effect.mapError(
          (cause) =>
            new OrchestratorDispatchError({
              commandId: command.commandId,
              commandType: command.type,
              cause,
            }),
        ),
      );
      if (!inserted) {
        const receipt = yield* mapDispatchError(command)(
          commandReceipts.getByCommandId(command.commandId),
        );
        if (Option.isNone(receipt)) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: "Conflicting receipt is not a thread command receipt.",
          });
        }
        return yield* replayCommandReceipt(command, receipt.value);
      }
      // A parent's Stop also ends its task in a child that an earlier Stop left nothing to do in.
      if (command.type === "thread.stop" && command.stopDelegatedTasks === false) {
        yield* threadReactions.run(
          command.threadId,
          parentUpdates.run(command.threadId, updateDelegatedParentTask(command.threadId)),
        );
      }
      return {
        sequence: resultSequence,
        storedEvents: [],
      } satisfies OrchestratorV2DispatchResult;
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
        ...(plan.runFieldUpdates === undefined ? {} : { runFieldUpdates: plan.runFieldUpdates }),
        ...(plan.updateDelegatedCompletionOnlyRunId === undefined
          ? {}
          : { updateDelegatedCompletionOnlyRunId: plan.updateDelegatedCompletionOnlyRunId }),
        ...(command.type === "thread.group.set" && command.onlyIfAlone && command.expectedGroup
          ? { unlessGroupShared: command.expectedGroup.id }
          : {}),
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

    if (committed.receipt.status === "rejected") {
      return yield* new OrchestratorCommandPreviouslyRejectedError({
        commandId: command.commandId,
        commandType: command.type,
        detail: committed.receipt.error ?? "Previously rejected.",
      });
    }
    // A concurrent command with this id for another thread can commit first,
    // under that thread's lock; its receipt is not this command's result.
    if (committed.receipt.threadId !== commandThreadId(command)) {
      return yield* new OrchestratorCommandIdConflictError({
        commandId: command.commandId,
        commandType: command.type,
        receiptThreadId: committed.receipt.threadId,
        commandThreadId: commandThreadId(command),
      });
    }
    // The thread lock is still held, so the run's own reaction sees these steers as cancelled.
    if (
      committed.cancelledEffectIds.length > 0 &&
      plan.cancelUnsettledEffects?.effectTypes.includes("provider-turn.steer")
    ) {
      yield* settleUnansweredSteers(committed.cancelledEffectIds);
    }
    // No run update follows a Stop that reaches a failed restart continuation before its retry
    // or a restart-cancelled run held open by a recovered question.
    if (command.type === "thread.stop" || command.type === "run.interrupt") {
      let stoppedRun = false;
      for (const { event } of committed.storedEvents) {
        if (
          event.type === "turn-item.updated" &&
          event.payload.type === "run_interrupt_request" &&
          event.payload.runId !== null
        ) {
          stoppedRun = true;
          yield* signalRunInterrupt(event.payload.runId);
          // The provider answers outside the thread lock.
          yield* threadReactions.run(
            event.threadId,
            endRestartLoad(event.threadId, event.payload.runId),
          );
        }
      }
      if (stoppedRun) {
        yield* threadReactions.run(
          command.threadId,
          parentUpdates.run(command.threadId, updateDelegatedParentTask(command.threadId)),
        );
      }
    }
    // A delegated thread can stop waiting for a held result without ending another run.
    if (
      (command.type === "thread.metadata.update" &&
        command.limitRecovery !== undefined &&
        command.limitRecovery?.autoResume !== true) ||
      (command.type === "message.dispatch" &&
        command.usageLimitContinuationOfRunId !== undefined &&
        committed.storedEvents.some(
          ({ event }) =>
            event.type === "thread.metadata-updated" &&
            event.payload.limitRecovery?.runId === command.usageLimitContinuationOfRunId &&
            event.payload.limitRecovery?.autoResume === false &&
            event.payload.limitRecovery.requestId === command.usageLimitRecoveryRequestId,
        )) ||
      (command.type === "message.dispatch" &&
        command.delegatedCompletion !== undefined &&
        committed.storedEvents.some(
          ({ event }) => event.type === "run.created" && event.payload.queueHeld === true,
        ))
    ) {
      yield* threadReactions.run(
        command.threadId,
        parentUpdates.run(command.threadId, updateDelegatedParentTask(command.threadId)),
      );
    }
    if (
      command.type === "queue.resume" ||
      command.type === "queued-run.start" ||
      (command.type === "thread.runtime-mode.set" && runtimeModeCeiling !== undefined)
    ) {
      yield* mapDispatchError(command)(
        startNextQueuedRun(command.threadId, {
          userStarted: command.type !== "thread.runtime-mode.set",
          ...(command.type === "queued-run.start" ? { queuedRunId: command.runId } : {}),
        }),
      );
    }
    if (command.type === "queued-message.promote-to-steer" && plan.startsQueuedRun === true) {
      yield* mapDispatchError(command)(
        startNextQueuedRun(command.threadId, {
          userStarted: true,
          queuedRunId: command.queuedRunId,
        }),
      );
    }
    if (
      command.type === "notification.delivery.accept" ||
      // A move that failed while its thread was archived left results to deliver here.
      command.type === "thread.unarchive" ||
      // A restart or cancellation can reserve a new wake for a sibling.
      ((command.type === "message.dispatch" ||
        command.type === "queued-run.cancel" ||
        command.type === "run.interrupt" ||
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
      (command.type === "delegated_task.remote.complete" &&
        committed.storedEvents.some(
          ({ event }) =>
            event.type === "run.updated" && event.payload.delegatedCompletion?.delivery != null,
        )) ||
      // Resolving the last task of a steered wake can reserve a new one for a sibling.
      ((command.type === "delegated_task.completion-delivery.acknowledge" ||
        command.type === "delegated_task.completion-delivery.dispose") &&
        committed.storedEvents.some(
          ({ event }) =>
            event.type === "subagent.updated" &&
            event.payload.completionDelivery?.state === "claimed",
        )) ||
      isUnobservedAcknowledgement(command)
    ) {
      yield* mapDispatchError(command)(offerDelegatedCompletionDeliveries(command.parentThreadId));
    }
    // Taking a thread back can reserve a new wake for a sibling whose result shared the old one.
    if (
      command.type === "thread.captain.assign" ||
      command.type === "thread.captain.set" ||
      command.type === "thread.linked-thread.set"
    ) {
      const claimedBy = new Set(
        committed.storedEvents.flatMap(({ event }) =>
          event.type === "subagent.updated" && event.payload.completionDelivery?.state === "claimed"
            ? [event.threadId]
            : [],
        ),
      );
      for (const threadId of claimedBy) {
        yield* mapDispatchError(command)(offerDelegatedCompletionDeliveries(threadId));
      }
    }

    if (
      (command.type === "message.dispatch" && command.steerFollowUpOfRunId !== undefined) ||
      (command.type === "thread.handoff.update" &&
        command.expected === "pending" &&
        (command.handoff === null || command.handoff.state === "failed"))
    ) {
      yield* mapDispatchError(command)(
        startNextQueuedRun(command.threadId, { latestRunEnded: true }),
      );
    }

    // A read after a push releases the wakes held for it, as does a stopped or unlinked watch. The
    // command has committed, so a failed start must not fail it: the reactor would resend the wake.
    // Like a send, it can beat the run-end reaction, so the ended run's unread steers go first.
    if (
      command.type === "thread.pull-request-watch.sync" ||
      command.type === "thread.pull-request.watch" ||
      command.type === "thread.pull-request.unlink"
    ) {
      yield* requeueUnreadSteers(command.threadId).pipe(
        Effect.andThen(startNextQueuedRun(command.threadId, { latestRunEnded: true })),
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("Failed to start the queue after a pull request watch change", {
                threadId: command.threadId,
                cause,
              }),
        ),
      );
    }

    return {
      sequence: committed.receipt.resultSequence,
      storedEvents: committed.storedEvents,
      ...(committed.committed ? {} : { replayed: true as const }),
    } satisfies OrchestratorV2DispatchResult;
  }, withCommandMetrics);

  // Before releasing the thread lock, an accepted Stop must invalidate waiting retries, and a
  // committed move must drop the launch failure of the workspace it left.
  const dispatchWithReceiptEffect: typeof dispatchCommandWithReceipt = (...args) => {
    const [command] = args;
    const dispatch = dispatchCommandWithReceipt(...args);
    if (command.type !== "thread.stop" && command.type !== "thread.workspace.move") return dispatch;
    return dispatch.pipe(
      Effect.tap((result) => {
        if (result.replayed) return Effect.void;
        if (command.type === "thread.workspace.move") {
          return Effect.forEach(
            new Set(result.storedEvents.map((stored) => stored.event.threadId)),
            (threadId) => worktreeSetupTracker.clearWorkspaceFailure(threadId),
            { discard: true },
          );
        }
        rewindStarts.delete(command.threadId);
        return worktreeSetupTracker.stopWorkspaceRetries(command.threadId);
      }),
      Effect.uninterruptible,
    );
  };

  // Follow-up intake and Stop serialize on the parent before taking the child lock.
  const withSubagentParentLock = <A, R>(
    threadId: ThreadId,
    dispatch: Effect.Effect<A, OrchestratorV2Error, R>,
  ) => withSubagentParent(threadId, () => dispatch);

  /**
   * Runs under the locks of a thread and of all that work for it, parents first. Those can start
   * more threads until their own lock is held, so the family is read again until it is complete.
   */
  const withFamilyLocks = <A, R>(
    threadId: ThreadId,
    use: (familyIds: ReadonlyArray<ThreadId>) => Effect.Effect<A, OrchestratorV2Error, R>,
  ) => {
    const lockRest = (held: ReadonlySet<ThreadId>): Effect.Effect<A, OrchestratorV2Error, R> =>
      liveFamilyIds(threadId).pipe(
        Effect.flatMap((familyIds) => {
          const missing = familyIds.filter((id) => !held.has(id));
          return missing.length === 0
            ? use(familyIds)
            : missing.reduceRight(
                (locked, id) => threadDispatch.withLock(id, locked),
                Effect.suspend(() => lockRest(new Set([...held, ...missing]))),
              );
        }),
      );
    return Effect.suspend(() => threadDispatch.withLock(threadId, lockRest(new Set())));
  };

  // Unlike settle, thread.archive accepts a busy thread and cancels its work, and an archived thread
  // refuses the follow-ups still on their way. An agent's archive of its own thread waits for both.
  const selfArchiveIsHeld = Effect.fn("Orchestrator.selfArchiveIsHeld")(
    function* (threadId: ThreadId, expectedLatestRunId: RunId) {
      const { runs, turnItems } = yield* projectionStore.getThreadRecords(
        threadId,
        ["runs", "turnItems"],
        {
          runStatuses: ["queued", "preparing", "starting", "running", "waiting"],
          includeLatestRun: true,
          turnItemRunIds: [expectedLatestRunId],
          turnItemTypes: ["user_message", "notification"],
          turnItemStatuses: ["pending"],
        },
      );
      if (
        runs.some(
          (run) => isActiveRun(run) || run.status === "queued" || run.id !== expectedLatestRunId,
        ) ||
        // The ended run's reaction still has to requeue these.
        turnItems.some(isUnreadSteer)
      )
        return true;
      const deliveries = yield* projectionStore.getThreadRecords(threadId, ["runs"], {
        delegatedDeliveriesOnly: true,
      });
      if (
        deliveries.runs.some(
          ({ delegatedCompletion }) =>
            delegatedCompletion?.disposition === "open" &&
            (delegatedCompletion.delivery?.taskIds.length ?? 0) > 0,
        )
      )
        return true;
      const shell = yield* projectionStore.getThreadShell(threadId);
      return backgroundWorkHoldsCompletion(
        (shell?.pendingBackgroundTasks ?? []).filter((task) => !isPullRequestWatchTask(task)),
      );
    },
    (effect, threadId) =>
      effect.pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause }))),
  );

  // The caller holds the thread's own lock; this takes the locks of the threads the command cascades to.
  const dispatchCascade = (
    command: Extract<
      DispatchCommand,
      { readonly type: "thread.archive" | "thread.unarchive" | "thread.workspace.move" }
    >,
  ) =>
    // A folder change inside the project cannot split the conversation, so it moves the thread alone.
    (command.type === "thread.workspace.move" && command.projectId === command.expectedProjectId
      ? Effect.succeed<Array<ThreadId>>([])
      : command.type === "thread.workspace.move"
        ? threadIdsMovingWith(command.threadId)
        : liveSideChatIds(command.threadId)
    ).pipe(
      Effect.flatMap((cascadeIds) => {
        const dispatch = dispatchWithReceiptEffect(command, cascadeIds);
        // A nested thread can delegate while the move waits for its lock. Every parent is locked
        // by now, so a family that still matches cannot gain a thread the move would leave behind.
        const locked =
          command.type === "thread.workspace.move" && cascadeIds.length > 0
            ? threadIdsMovingWith(command.threadId).pipe(
                Effect.flatMap((current) =>
                  current.length === cascadeIds.length &&
                  current.every((threadId) => cascadeIds.includes(threadId))
                    ? dispatch
                    : Effect.fail(
                        new OrchestratorDispatchError({
                          commandId: command.commandId,
                          commandType: command.type,
                          cause:
                            "This thread's side chats or subagents changed during the move. Try again.",
                        }),
                      ),
                ),
              )
            : dispatch;
        // reduceRight takes the first id's lock first, so ancestors lock before descendants.
        return cascadeIds.reduceRight(
          (held, cascadeId) => threadDispatch.withLock(cascadeId, held),
          locked,
        );
      }),
    );

  const launcherToGroupWith = Effect.fnUntraced(function* ({
    launchedFrom,
  }: Extract<OrchestrationV2Command, { readonly type: "thread.create" }>) {
    if (
      launchedFrom === undefined ||
      launchedFrom.environmentId !== undefined ||
      !(yield* serverSettings.getSettings.pipe(Effect.orDie)).threadGroupsEnabled
    )
      return undefined;
    const launcher = yield* findThread(launchedFrom.threadId);
    return launcher !== null && launcher.deletedAt === null && canShareGroup(launcher)
      ? launcher
      : undefined;
  });

  /**
   * The threads of an archived or settled captain are out of sight, so their pull requests must not
   * start them again. Each one ends its watches under its own lock, once the captain's has gone.
   */
  const endCaptainThreadWatches = Effect.fn("Orchestrator.endCaptainThreadWatches")(function* (
    command: Pick<OrchestrationV2ServerCommand, "commandId"> & { readonly threadId: ThreadId },
  ) {
    if ((yield* findThread(command.threadId))?.captain == null) return;
    for (const threadId of yield* liveFamilyIds(command.threadId)) {
      const thread = yield* findThread(threadId);
      for (const link of thread?.pullRequests ?? []) {
        if (link.watch === undefined) continue;
        yield* threadDispatch.withLock(
          threadId,
          dispatchWithReceiptEffect({
            type: "thread.pull-request.watch",
            commandId: CommandId.make(
              `${command.commandId}:unwatch:${threadId}:${threadPullRequestKeyOf(link)}`,
            ),
            threadId,
            host: link.host,
            repository: link.repository,
            number: link.number,
            watching: false,
          }),
        );
      }
    }
  });

  const commandReadThreadIds = (command: DispatchCommand) =>
    command.type === "thread.fork" || command.type === "thread.merge_back"
      ? [commandThreadId(command), command.sourceThreadId]
      : [commandThreadId(command)];

  // dispatchCommandWithReceipt owns the dispatch span; this wrapper selects the thread locks.
  const dispatchWithReceipt = Effect.fnUntraced(function* (command: DispatchCommand) {
    yield* eventSink
      .flushProviderEvents(commandReadThreadIds(command))
      .pipe(mapDispatchError(command));
    // The latest stable run is the one with a checkpoint. Wait for a just-completed run's capture,
    // outside the locks its commit takes, so a fork right after a turn starts from that turn.
    if (
      (command.type === "thread.fork" || command.type === "thread.merge_back") &&
      command.sourcePoint.type === "latest_stable"
    ) {
      yield* awaitLatestRunCapture(command.sourceThreadId);
    }
    if (
      command.type === "message.dispatch" &&
      (command.dispatchMode.type === "start_immediately" ||
        command.dispatchMode.type === "queue_after_active")
    ) {
      yield* ensureLaunchWorktree(command);
    }
    const dispatch = threadDispatch.withLock(
      commandThreadId(command),
      dispatchWithReceiptEffect(command),
    );
    if (command.type === "thread.create" && command.importedNativeThread !== undefined) {
      // Separate app thread locks cannot serialize the check and write of a shared provider ID.
      return yield* nativeImportLocks.withLock(
        nativeImportProviderThreadId(
          command.modelSelection.instanceId,
          command.importedNativeThread.ref,
        ),
        dispatch,
      );
    }
    // Creation groups only with the launcher passed here. An ungrouped one joins a new group, which
    // rewrites its row, so it is read again under its lock. Joining its group writes only the child.
    if (command.type === "thread.create" && command.group === undefined) {
      const readLauncher = launcherToGroupWith(command);
      const create = (launcher: OrchestrationV2AppThread | undefined) =>
        threadDispatch.withLock(
          command.threadId,
          dispatchWithReceiptEffect(command, [], undefined, undefined, launcher),
        );
      const launcher = yield* readLauncher;
      return yield* launcher === undefined || launcher.group
        ? create(launcher)
        : threadDispatch.withLock(launcher.id, Effect.flatMap(readLauncher, create));
    }
    // A fork holds its source's lock, so a source deletion and its fork never interleave. A
    // parent's lock comes before its side chats' locks. A side chat fork from a side chat or a
    // fork onto an existing thread would invert that order; dispatch rejects both, so they skip it.
    if (command.type === "thread.fork" && command.sourceThreadId !== command.targetThreadId) {
      const source = yield* findThread(command.sourceThreadId);
      const target = yield* findThread(command.targetThreadId);
      const skipsSourceLock =
        source === null ||
        target !== null ||
        (command.sideChat === true && source.lineage.sideChat === true);
      if (skipsSourceLock) return yield* dispatch;
      const locked = threadDispatch.withLock(command.sourceThreadId, dispatch);
      // A deleted source keeps its files only for its live forks, so none may be deleted meanwhile.
      return yield* command.sideChat === true ? locked : threadDispatch.withDeletionLock(locked);
    }
    if (
      command.type === "thread.archive" ||
      command.type === "thread.unarchive" ||
      command.type === "thread.workspace.move"
    ) {
      const result = yield* threadDispatch.withLock(command.threadId, dispatchCascade(command));
      if (command.type === "thread.archive") yield* endCaptainThreadWatches(command);
      return result;
    }
    if (command.type === "thread.settle" || command.type === "thread.auto-settle") {
      const result = yield* dispatch;
      yield* endCaptainThreadWatches(command);
      return result;
    }
    const dispatchWithFamily = withFamilyLocks(commandThreadId(command), (familyIds) =>
      dispatchWithReceiptEffect(command, familyIds),
    );
    if (
      command.type === "thread.delete" ||
      (command.type === "thread.captain.set" && !command.captain) ||
      (command.type === "thread.handoff.update" && command.handoff?.state === "departed")
    ) {
      return yield* threadDispatch.withDeletionLock(dispatchWithFamily);
    }
    if (command.type === "thread.captain.assign") {
      const { captainThreadId, threadId } = command;
      const assign = Effect.gen(function* () {
        if (captainThreadId === null)
          return yield* withSubagentParentLock(threadId, dispatchWithFamily);
        const [thread, captain] = yield* Effect.all([
          findThread(threadId),
          findThread(captainThreadId),
        ]);
        // Any other pair is refused under one lock. Taking both could invert the order.
        return yield* captain !== null &&
        captain.id !== threadId &&
        canBeCaptain(captain) &&
        thread !== null &&
        thread.captain == null &&
        canBeCaptain(thread)
          ? threadDispatch.withLock(captain.id, dispatchWithFamily)
          : dispatch;
      });
      // Threads move one at a time, and not while a captain or its threads are being deleted.
      const result = yield* threadDispatch.withDeletionLock(
        messageIntake.withLock(threadId, assign),
      );
      // Its run can have ended while it moved, too early to report to the captain.
      if (captainThreadId !== null) yield* updateDelegatedParentTask(threadId);
      return result;
    }
    if (
      command.type === "thread.pull-request.watch" ||
      command.type === "thread.pull-request-watch.sync"
    ) {
      const result = yield* command.type === "thread.pull-request-watch.sync" &&
      command.wake !== undefined
        ? messageIntake.withLock(
            command.threadId,
            withSubagentParentLock(command.threadId, dispatch),
          )
        : dispatch;
      // A watch can end without waking the thread, whose task then has nothing left to wait for.
      yield* updateDelegatedParentTask(command.threadId);
      return result;
    }
    if (command.type === "delegated_task.request" && command.projectId !== undefined)
      return yield* threadDispatch.withProjectLock(command.projectId, dispatch);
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
    // Answering a message-mode question can also start a follow-up.
    return yield* command.type === "runtime-request.respond"
      ? messageIntake.withLock(command.threadId, withSubagentParentLock(command.threadId, dispatch))
      : dispatch;
  });

  const interruptRunFollowingRestart: OrchestratorV2Shape["interruptRunFollowingRestart"] =
    Effect.fn("Orchestrator.interruptRunFollowingRestart")(function* (command) {
      return yield* threadDispatch.withLock(
        command.threadId,
        Effect.gen(function* () {
          // Every run Stop can still act on: active, queued, latest, or owed a continuation.
          const projection = yield* loadProjectionForCommand(command, ["runs"], {
            stopRunIds: [command.runId],
          });
          const source = projection.runs.find((run) => run.id === command.runId);
          if (source === undefined) {
            return yield* new OrchestratorDispatchError({
              commandId: command.commandId,
              commandType: command.type,
              cause: `Run ${command.runId} no longer exists.`,
            });
          }
          const workOwner = Effect.fnUntraced(function* (run: OrchestrationV2Run) {
            if ((run.restartCancelledBackgroundWork?.length ?? 0) === 0) return run;
            const { providerTurns } = yield* loadProjectionForCommand(command, ["providerTurns"], {
              providerTurnAttemptIds: run.activeAttemptId === null ? [] : [run.activeAttemptId],
            });
            return yield* lostWorkOwner(run, providerTurns).pipe(mapDispatchError(command));
          });
          // A continuation names the thread's latest run, which can differ from the run whose work it redoes.
          const continuesSource = Effect.fnUntraced(function* (run: OrchestrationV2Run) {
            let current = run;
            while (current.id !== source.id && current.restartContinuationOfRunId !== undefined) {
              const previous = yield* projectionStore
                .getRun(command.threadId, current.restartContinuationOfRunId)
                .pipe(mapDispatchError(command));
              if (previous === undefined) return false;
              const owner = yield* workOwner(previous);
              if (owner.ordinal >= current.ordinal) return false;
              current = owner;
            }
            return current.id === source.id;
          });
          let latest: OrchestrationV2Run | undefined;
          for (const run of projection.runs.toSorted((a, b) => b.ordinal - a.ordinal)) {
            if (yield* continuesSource(run)) {
              latest ??= run;
              if (run.status === "queued") {
                const dispatch = yield* dispatchWithReceiptEffect({
                  type: "queued-run.cancel",
                  commandId: command.commandId,
                  threadId: command.threadId,
                  runId: run.id,
                });
                return { run, dispatch };
              }
              if (isActiveRun(run)) {
                if (
                  projection.runs.some((other) => other.ordinal > run.ordinal && isActiveRun(other))
                ) {
                  return { run };
                }
                const dispatch = yield* dispatchWithReceiptEffect({ ...command, runId: run.id });
                return { run, dispatch };
              }
            }
            const continuation = yield* getRestartContinuation(run).pipe(mapDispatchError(command));
            // The failure reactor may not have acquired this lock to queue its retry yet.
            const owesContinuation = Option.isSome(continuation)
              ? isPendingRestartContinuation(continuation.value)
              : run.status === "failed" &&
                run.restartContinuationOfRunId !== undefined &&
                (yield* readContinuationStartRetry(command.threadId, run.id).pipe(
                  mapDispatchError(command),
                )) !== undefined;
            if (!owesContinuation) continue;
            // The Stop belongs to the run whose work it ends, not to a finished run that only carries the note.
            const owner = yield* workOwner(run);
            if (!(yield* continuesSource(owner))) continue;
            if (owner.rootNodeId === null || owner.providerThreadId === null) {
              return yield* new OrchestratorDispatchError({
                commandId: command.commandId,
                commandType: command.type,
                cause: `Run ${owner.id} is not interruptible.`,
              });
            }
            const dispatch = yield* dispatchWithReceiptEffect(
              { ...command, runId: owner.id },
              [],
              undefined,
              { thread: projection.thread, run: owner },
            );
            return { run: owner, dispatch };
          }
          return { run: latest ?? source };
        }),
      );
    });

  // The committed child state is the recovery record (recoverDelegatedTasks).
  // Waiting on a busy parent must not block the child's next reaction or steer.
  const parentUpdates = yield* KeyedLock.makeRunner<ThreadId>();
  const parentTaskSyncRetries = yield* FiberSet.make();
  const syncDelegatedParentTask = Effect.fn("Orchestrator.syncDelegatedParentTask")(function* (
    childThreadId: ThreadId,
    options: { readonly syncRunId: RunId | undefined; readonly retry: boolean },
  ) {
    const finalize = finalizeAppOwnedSubagent(
      childThreadId,
      options.syncRunId === undefined ? undefined : { syncRunId: options.syncRunId },
    );
    yield* withSubagentParent(childThreadId, (parentThreadId) => {
      if (parentThreadId === undefined) return Effect.void;
      // A failed attempt may have committed the result before offering its wake.
      return options.retry
        ? offerChildTaskDeliveries(parentThreadId, childThreadId).pipe(Effect.andThen(finalize))
        : finalize;
    });
  });
  // The sending thread was told "steered" or "started" and moved on, so it hears when the run ended
  // without confirming it read the steer, or the provider refused the message to keep its background
  // work. Ids derive from the message, so a repeated reaction sends one notice.
  const notifyUndeliveredMessageSenders = Effect.fn("Orchestrator.notifyUndeliveredMessageSenders")(
    function* (threadId: ThreadId, run: OrchestrationV2Run) {
      // One read for both, so a turn that failed for another reason costs no second query.
      const failed = run.status === "failed";
      const { thread, turnItems } = yield* projectionStore.getThreadRecords(
        threadId,
        ["turnItems"],
        {
          turnItemTypes: failed ? ["user_message", "error"] : ["user_message"],
          turnItemStatuses: failed ? ["cancelled", "failed"] : ["cancelled"],
          turnItemRunIds: [run.id],
        },
      );
      const undelivered = turnItems.flatMap((item) =>
        item.type === "user_message" &&
        item.status === "cancelled" &&
        (item.inputIntent === "steer" || item.inputIntent === "promoted_queued_to_steer")
          ? [item.messageId]
          : [],
      );
      // Only the run's current message: a restarted run also holds ones an earlier attempt delivered.
      const refusedMessageId =
        latestRootProviderFailure(run, turnItems)?.code ===
        ORCHESTRATION_V2_BACKGROUND_WORK_RUNNING_CODE
          ? run.userMessageId
          : undefined;
      if (refusedMessageId !== undefined) undelivered.push(refusedMessageId);
      if (undelivered.length === 0) return;
      const { messages } = yield* projectionStore.getThreadRecords(threadId, ["messages"], {
        messageIds: undelivered,
      });
      for (const message of messages) {
        const senderThreadId = message.senderThreadId;
        if (senderThreadId === undefined || senderThreadId === threadId) continue;
        const refused = message.id === refusedMessageId;
        // A parent hears of its refused follow-up as that task's failed result.
        if (
          refused &&
          run.delegatedTaskId !== undefined &&
          senderThreadId === thread.lineage.parentThreadId
        )
          continue;
        const sender = yield* projectionStore.getThreadShell(senderThreadId);
        if (sender === null || sender.archivedAt !== null) continue;
        const key = `${refused ? "refused-message" : "dropped-steer"}:${threadId}:${message.id}`;
        yield* dispatchWithReceipt({
          type: "message.dispatch",
          commandId: CommandId.make(`server:${key}`),
          threadId: senderThreadId,
          messageId: MessageId.make(`message:${key}`),
          ...(refused
            ? refusedMessageNotice({ threadId }, message.text)
            : {
                text: `Your steer to thread ${threadId} may not have been delivered: Stop ended its turn before the agent confirmed reading it, though the agent may already have acted on it. Read that thread with t3_thread_read before you send it again with t3_thread_send: "${message.text}"`,
                notification: {
                  source: { kind: "system" as const },
                  outcome: "unknown" as const,
                  summary: "Steer delivery not confirmed",
                  threads: [{ threadId }],
                },
              }),
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        });
      }
    },
  );
  // Only these reactions tell a parent about its child before a restart; a dropped one leaves its task running.
  const updateDelegatedParentTask: (
    childThreadId: ThreadId,
    syncRunId?: RunId,
  ) => Effect.Effect<void> = Effect.fn("Orchestrator.updateDelegatedParentTask")(function* (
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
  const activated = (yield* ServerActivation) ?? Effect.void;
  const handleRunUpdate = Effect.fn("Orchestrator.handleRunUpdate")(
    function* (stored: OrchestrationV2StoredEvent, afterCaptureFailure = false) {
      if (stored.event.type !== "run.updated") return;
      const threadId = stored.event.threadId;
      const run = stored.event.payload;
      // Take parent and child locks sequentially, never nested: delegation holds the parent
      // while writing child events, so nesting parent inside child would invert the order.
      // The keyed semaphores are neither reentrant nor deadlock-aware.
      const terminal = delegatedTaskTerminalStatus(run.status) !== null;
      if (terminal) checkedSteers.delete(threadId);
      const awaitingCapture = terminal && (yield* awaitsCheckpointCapture(run));
      if (awaitingCapture) yield* reactAfterFailedCapture(stored);
      if (terminal && !awaitingCapture) {
        // Startup recovery ends by cancelling every unsettled provider start, so a queued run
        // promoted before that would never start.
        yield* activated;
        if (run.restartContinuationOfRunId !== undefined) {
          // Before the parent hears of the failure: a pending continuation keeps the task open.
          const retries =
            run.status === "failed" &&
            (yield* threadDispatch
              .withLock(threadId, retryContinuationStart(threadId, run.id))
              .pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("Failed to schedule a restart continuation retry", {
                    threadId,
                    runId: run.id,
                    cause,
                  }).pipe(Effect.as(false)),
                ),
              ));
          // The retry takes over what the run's load kept running.
          if (!retries) yield* endRestartLoad(threadId, run.id);
        }
        yield* threadDispatch
          .withLock(
            threadId,
            finalizeDelegatedCompletionDelivery(threadId, run.id).pipe(
              Effect.andThen(reopenUnreadDelegatedSteers(threadId, run.id)),
            ),
          )
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Failed to settle a delegated completion delivery", {
                threadId,
                runId: run.id,
                cause,
              }),
            ),
          );
        yield* threadDispatch.withLock(threadId, retitleVoiceThread(threadId, run)).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Failed to retitle a voice thread", {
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
              ? releaseCompletedRunHolds(threadId, run)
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
                Effect.gen(function* () {
                  // A newer run that ended since has its own reaction decide on the queue.
                  if (afterCaptureFailure) {
                    const { runs } = yield* projectionStore.getThreadRecords(threadId, ["runs"], {
                      latestStartedRunOnly: true,
                    });
                    if (latestStartedRun(runs)?.id !== run.id) return;
                  }
                  yield* startNextQueuedRun(threadId, {
                    endedRunId: run.id,
                    ...(run.status === "failed" ? { failedRunId: run.id } : {}),
                  });
                }),
              ),
            ),
          )
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Failed to start the next queued V2 run", { threadId, cause }),
            ),
          );
        // Outside this thread's lock: the notice takes the sender's.
        yield* notifyUndeliveredMessageSenders(threadId, run).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Failed to tell a sender its message was not delivered", {
              threadId,
              cause,
            }),
          ),
        );
      }
      yield* parentUpdates.run(threadId, updateDelegatedParentTask(threadId, run.id));
    },
    (effect, stored, _afterCaptureFailure?: boolean) =>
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

  const quiescence = yield* Quiescence;
  // One thread's reactions run in event order; a reaction waiting on one thread's lock must
  // not hold up another thread's.
  const threadReactions = yield* KeyedLock.makeRunner<ThreadId>();

  // A failed capture writes no run update, so react again once it gives up; a successful one
  // repeats the update itself.
  const failedCaptureWaits = yield* FiberMap.make<RunId>();
  const reactAfterFailedCapture = (stored: OrchestrationV2StoredEvent): Effect.Effect<void> => {
    if (stored.event.type !== "run.updated") return Effect.void;
    const { threadId, payload: run } = stored.event;
    const captureId = `effect:checkpoint.capture:${run.id}`;
    return effectOutbox.awaitSettled(captureId).pipe(
      Effect.andThen(effectOutbox.get(captureId)),
      Effect.flatMap((capture) =>
        Option.exists(capture, (effect) => effect.status === "failed")
          ? threadReactions.run(threadId, handleRunUpdate(stored, true))
          : Effect.void,
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning("Failed to react to a failed checkpoint capture", {
          threadId,
          runId: run.id,
          cause,
        }),
      ),
      FiberMap.run(failedCaptureWaits, run.id, { onlyIfMissing: true }),
      Effect.asVoid,
    );
  };

  // Projections already contain historical terminals; replaying them delays startup queue promotion with database size.
  const terminalEventsAfterSequence = yield* eventSink.latestSequence().pipe(Effect.orDie);
  // Filter run updates before buffering so blocked queue promotion does not retain unrelated tool bodies.
  yield* eventSink
    .stream({ afterSequence: terminalEventsAfterSequence, eventType: "run.updated" })
    .pipe(
      Stream.filter((stored) => {
        if (stored.event.type !== "run.updated") return false;
        const run = stored.event.payload;
        // Stop holds a queued run, delegated or not, which can leave the parent's task settled.
        const held = run.status === "queued" && run.queueHeld === true;
        if (String(stored.commandId).startsWith("command:runtime-reconcile:")) return held;
        return (
          held ||
          (run.delegatedTaskId !== undefined &&
            (run.status === "queued" || run.status === "starting" || run.status === "waiting")) ||
          run.status === "completed" ||
          run.status === "interrupted" ||
          run.status === "failed" ||
          run.status === "cancelled" ||
          run.status === "rolled_back"
        );
      }),
      Stream.runForEach((stored) =>
        threadReactions.run(stored.event.threadId, handleRunUpdate(stored)),
      ),
      withoutParentSpan,
      Effect.forkScoped,
    );

  // Shares the subscriptions below; without a held wake it is one map lookup per update.
  const releaseHeldWakesOnUpdate =
    /* This runs for every provider update; `releaseHeldDelegatedWakes` owns the span. */
    Effect.fnUntraced(function* ({ event }: OrchestrationV2StoredEvent) {
      const { threadId } = event;
      if (!heldDelegatedWakes.has(threadId)) return;
      const turnRunning =
        event.type === "provider-turn.updated" && event.payload.status === "running";
      const rosterEmpty =
        event.type === "provider-thread.updated" &&
        (event.payload.pendingBackgroundTasks?.length ?? 0) === 0;
      if (!turnRunning && !rosterEmpty) return;
      yield* threadReactions.run(
        threadId,
        threadDispatch
          .withLock(threadId, releaseHeldDelegatedWakes(threadId, turnRunning))
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Failed to offer a held delegated completion", { threadId, cause }),
            ),
          ),
      );
    });

  yield* eventSink
    .stream({ afterSequence: terminalEventsAfterSequence, eventType: "provider-turn.updated" })
    .pipe(
      Stream.tap(releaseHeldWakesOnUpdate),
      Stream.filter(
        (stored) =>
          stored.event.type === "provider-turn.updated" &&
          stored.event.payload.status === "running" &&
          checkedSteers.get(stored.event.threadId) !== stored.event.payload.runAttemptId,
      ),
      Stream.runForEach(
        Effect.fn("Orchestrator.deliverDeferredSteers")(
          function* (stored) {
            if (stored.event.type !== "provider-turn.updated") return;
            const threadId = stored.event.threadId;
            const turn = stored.event.payload;
            // An earlier check may have finished while this update waited for the lock.
            if (checkedSteers.get(threadId) === turn.runAttemptId) return;
            // A thread with no projection, like a nested subagent's, has no queued messages.
            const projection = yield* projectionStore
              .getThreadRecords(threadId, ["runs"], { runStatuses: ["queued", "running"] })
              .pipe(
                Effect.catchTags({
                  ProjectionStoreThreadNotFoundError: () => Effect.succeed({ runs: [] }),
                }),
              );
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
            if (pending.length === 0 && turn.runAttemptId !== null)
              checkedSteers.set(threadId, turn.runAttemptId);
            for (const queued of pending) {
              yield* dispatchWithReceiptEffect({
                type: "queued-message.promote-to-steer",
                commandId: CommandId.make(
                  `${DEFERRED_STEER_COMMAND_PREFIX}${queued.id}:${run.id}:${turn.runAttemptId}`,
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
      withoutParentSpan,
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
    if (event.type === "runtime-request.updated")
      return (
        !String(stored.commandId).startsWith("command:runtime-reconcile:") &&
        event.payload.kind === "user_input" &&
        (event.payload.status === "cancelled" ||
          event.payload.status === "expired" ||
          (event.payload.status === "resolved" &&
            (event.payload.decision === "cancel" || event.payload.decision === "decline")))
      );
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
    Stream.merge(
      eventSink.stream({
        afterSequence: terminalEventsAfterSequence,
        eventType: "runtime-request.updated",
      }),
    ),
    Stream.tap(releaseHeldWakesOnUpdate),
    Stream.filter(settlesChildWork),
    Stream.runForEach(({ event: { threadId } }) =>
      // Let the child's terminal reaction requeue unread steers before reporting its result.
      threadReactions.run(
        threadId,
        parentUpdates.run(threadId, updateDelegatedParentTask(threadId)),
      ),
    ),
    withoutParentSpan,
    Effect.forkScoped,
  );

  // Acceptance clears a result's delivery before the provider reads it, so only the pending item
  // records that the parent still needs it.
  const recoverUnreadSteers = Effect.fn("Orchestrator.recoverUnreadSteers")(function* (
    threadId: ThreadId,
  ) {
    yield* requeueUnreadSteers(threadId);
    const { turnItems } = yield* projectionStore.getThreadRecords(threadId, ["turnItems"], {
      turnItemTypes: ["notification"],
      turnItemStatuses: ["pending"],
    });
    const runIds = turnItems.flatMap((item) =>
      isDelegatedResultItem(item) && item.runId !== null ? [item.runId] : [],
    );
    if (runIds.length === 0) return;
    const { runs } = yield* projectionStore.getThreadRecords(threadId, ["runs"], { runIds });
    for (const run of runs) {
      if (delegatedTaskTerminalStatus(run.status) !== null) {
        yield* reopenUnreadDelegatedSteers(threadId, run.id);
      }
    }
  });

  const recoverDelegatedTasks = Effect.gen(function* () {
    // Settle unread steers first. Stop can discard one without another run update to notify the parent.
    yield* projectionStore.getRecoveryThreadIds("unread-steers").pipe(
      Effect.flatMap((threadIds) =>
        Effect.forEach(
          threadIds,
          (threadId) =>
            threadDispatch.withLock(threadId, recoverUnreadSteers(threadId)).pipe(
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
    yield* projectionStore.getRecoveryThreadIds("subagent-results").pipe(
      Effect.tap((threadIds) =>
        Effect.annotateCurrentSpan("recovery.subagentResultThreads", threadIds.length),
      ),
      Effect.flatMap((threadIds) =>
        Effect.forEach(
          threadIds,
          (threadId) =>
            withSubagentParent(threadId, (parentThreadId) =>
              parentThreadId === undefined ? Effect.void : finalizeAppOwnedSubagent(threadId),
            ).pipe(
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
  });

  const delegatedTaskResultPending = Effect.fn("Orchestrator.delegatedTaskResultPending")(
    function* (
      childThreadId: ThreadId,
      taskId?: NodeId,
      onPendingContinuation?: (run: OrchestrationV2Run) => void,
    ) {
      const records = yield* projectionStore.getThreadRecords(
        childThreadId,
        ["runs", "messages", "subagents", "providerThreads", "turnItems", "runtimeRequests"],
        {
          messageRoles: ["user"],
          turnItemTypes: ["user_message", "notification"],
          turnItemStatuses: ["pending"],
          runtimeRequestStatuses: ["pending"],
          omitSettledSubagents: true,
          providerThreadsWithPendingBackgroundTasksOnly: true,
        },
      );
      const { limitedRunIds, subagents } = yield* readDelegatedWaitState(childThreadId, records);
      const child = { ...records, subagents };
      if (taskId !== undefined) {
        const runs = delegatedTaskRuns(child, taskId);
        const run = delegatedTaskResultRun(runs, child.messages, limitedRunIds);
        if (
          run === undefined ||
          delegatedTaskTerminalStatus(run.status) === null ||
          delegatedTaskAwaitsWork(runs, child)
        )
          return true;
        return yield* childAwaitsFollowUp(child, runs, run, undefined, onPendingContinuation);
      }
      const progress = delegatedTaskProgress(child, { limitedRunIds });
      if (progress.state !== "result_available") return true;
      if (progress.resultRun === undefined) return false;
      return yield* childAwaitsFollowUp(
        child,
        child.runs,
        progress.resultRun,
        undefined,
        onPendingContinuation,
      );
    },
    (effect, childThreadId, _taskId?, _onPendingContinuation?) =>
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
      if (sourceRunId !== undefined) {
        // A continuation that made no run leaves no retry to take over its source's restart load.
        const { runs } = yield* projectionStore.getThreadRecords(threadId, ["runs"], {
          runIds: [sourceRunId],
          includeRestartContinuations: true,
        });
        if (!runs.some((run) => run.restartContinuationOfRunId === sourceRunId)) {
          yield* endRestartLoad(threadId, sourceRunId);
        }
      }
      if (
        sourceRunId === undefined &&
        !(yield* projectionStore.hasPendingDelegatedCompletion(threadId))
      )
        return;
      yield* withSubagentParent(threadId, (parentThreadId) =>
        parentThreadId === undefined
          ? Effect.void
          : offerChildTaskDeliveries(parentThreadId, threadId).pipe(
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
            ["runs", "messages", "subagents", "providerThreads", "runtimeRequests"],
            {
              messageRoles: ["user"],
              runtimeRequestStatuses: ["pending"],
              omitSettledSubagents: true,
              providerThreadsWithPendingBackgroundTasksOnly: true,
            },
          )
          .pipe(mapDispatchError(command));
        if (!isRunBy(child.thread.lineage, input.parentThreadId)) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: "You no longer run this thread. The user took it back.",
          });
        }
        const followUpRun = child.runs
          .filter((run) => run.delegatedTaskId === input.taskId)
          .toSorted((a, b) => b.ordinal - a.ordinal)[0];
        const progress = followUpRun === undefined ? progressAfterTurn(child) : undefined;
        const awaitingRun = followUpRun ?? progress?.resultRun;
        const unsettled =
          (awaitingRun !== undefined &&
            (followUpRun !== undefined || originalTaskId(child.thread) === input.taskId) &&
            (yield* awaitsRecoveredQuestion(
              command.threadId,
              awaitingRun,
              false,
              child.runtimeRequests,
            ).pipe(mapDispatchError(command)))) ||
          (followUpRun === undefined
            ? originalTaskId(child.thread) === input.taskId &&
              progress !== undefined &&
              progress.state !== "result_available"
            : delegatedTaskTerminalStatus(runOutcome(followUpRun)) === null ||
              delegatedTaskAwaitsWork(delegatedTaskRuns(child, input.taskId), child));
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
                {
                  messageRoles: ["user"],
                  omitSettledSubagents: true,
                  providerThreadsWithPendingBackgroundTasksOnly: true,
                },
              )
              .pipe(mapDispatchError(command));
            const followUpRun = child.runs
              .filter((run) => run.delegatedTaskId === input.taskId)
              .toSorted((a, b) => b.ordinal - a.ordinal)[0];
            const activeRun = child.runs
              .filter(isLiveRun)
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

  const domainEventsFrom = (afterSequence: number, reactor?: ReactorEventStream) =>
    eventSink.stream(reactor === undefined ? { afterSequence } : { afterSequence, reactor }).pipe(
      Stream.map((stored) => stored.event),
      Stream.mapError((cause) => new OrchestratorDomainEventStreamError({ cause })),
    );
  const streamDomainEventsFrom: OrchestratorV2Shape["streamDomainEventsFrom"] = (afterSequence) =>
    domainEventsFrom(afterSequence);
  const domainEventsFromLatest = (reactor?: ReactorEventStream) =>
    eventSink.stream({ liveOnly: Effect.void, ...(reactor === undefined ? {} : { reactor }) }).pipe(
      Stream.map((stored) => stored.event),
      Stream.mapError((cause) => new OrchestratorDomainEventStreamError({ cause })),
    );

  return OrchestratorV2.of({
    resumeQueuedRuns,
    recoverDelegatedTasks,
    recoverDelegatedTask,
    cancelDelegatedTask,
    delegatedTaskResultPending,
    delegatedWaitState: readDelegatedWaitState,
    interruptRunFollowingRestart,
    recoveredQuestionPending: Effect.fn("OrchestratorV2.recoveredQuestionPending")(
      function (threadId, run, pendingRuntimeRequests) {
        return awaitsRecoveredQuestion(threadId, run, false, pendingRuntimeRequests).pipe(
          Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })),
        );
      },
    ),
    awaitRunInterrupt: Effect.fn("OrchestratorV2.awaitRunInterrupt")(function* (threadId, runId) {
      const signal = yield* Deferred.make<void>();
      const waiters = runInterruptWaiters.get(runId) ?? new Set<Deferred.Deferred<void>>();
      waiters.add(signal);
      runInterruptWaiters.set(runId, waiters);
      return yield* Effect.ensuring(
        Effect.gen(function* () {
          if (
            yield* projectionStore
              .hasRunInterruptRequest(threadId, runId)
              .pipe(Effect.orElseSucceed(() => false))
          ) {
            return;
          }
          yield* Deferred.await(signal);
        }),
        Effect.sync(() => {
          const current = runInterruptWaiters.get(runId);
          if (current === undefined) return;
          current.delete(signal);
          if (current.size === 0) runInterruptWaiters.delete(runId);
        }),
      );
    }),
    restartContinuationPending: Effect.fn("OrchestratorV2.restartContinuationPending")(
      function (run) {
        return awaitsRestartContinuation(run).pipe(Effect.orElseSucceed(() => false));
      },
    ),
    awaitRestartContinuation: Effect.fn("OrchestratorV2.awaitRestartContinuation")(function (run) {
      return effectOutbox.awaitSettled(`effect:restart-continuation:${run.id}`).pipe(Effect.ignore);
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
          // The metadata handler checks a carried choice against the previous failed run.
          if (
            thread.lineage.workflowStep &&
            !thread.limitRecovery?.autoResume &&
            !input.limitRecovery.snooze
          )
            return;
          const legacyWorkflowArm =
            thread.lineage.workflowStep === true &&
            thread.limitRecovery?.autoResume === true &&
            thread.limitRecovery.explicitResume === undefined;
          // Stop or an explicit recovery choice can commit after the sweep reads its candidate.
          if (
            !legacyWorkflowArm &&
            thread.limitRecovery?.runId === input.limitRecovery.runId &&
            thread.limitRecovery.resetAt === input.limitRecovery.resetAt
          )
            return;
          const armCommand = { type: "thread.metadata.update", ...input } as const;
          const snoozedUntilMs =
            thread.snoozedUntil == null ? null : DateTime.toEpochMillis(thread.snoozedUntil);
          // An automatic arm never replaces a snooze the user chose after the run ended, nor
          // shortens an older one. The failure already woke the thread from an older one.
          let keepsSnooze =
            snoozedUntilMs !== null && snoozedUntilMs > Date.parse(input.limitRecovery.resetAt);
          if (
            !keepsSnooze &&
            snoozedUntilMs !== null &&
            snoozedUntilMs > DateTime.toEpochMillis(yield* DateTime.now) &&
            thread.snoozedAt != null &&
            thread.limitRecovery?.snooze !== true
          ) {
            const run = yield* projectionStore
              .getRun(input.threadId, input.limitRecovery.runId)
              .pipe(mapDispatchError(armCommand));
            keepsSnooze =
              run?.completedAt != null &&
              DateTime.toEpochMillis(thread.snoozedAt) >= DateTime.toEpochMillis(run.completedAt);
          }
          let command = {
            ...armCommand,
            automaticLimitRecovery: true,
            limitRecovery: keepsSnooze
              ? { ...input.limitRecovery, snooze: false }
              : input.limitRecovery,
          } as const;
          const receipt = yield* commandReceipts
            .getByCommandId(input.commandId)
            .pipe(mapDispatchError(command));
          // A consumed receipt cannot restore an arm rejected or cleared by earlier settlement.
          if (Option.isSome(receipt)) {
            command = {
              ...command,
              commandId: yield* idAllocator.allocate
                .command({ fixtureName: "usage-limit-recovery", commandName: "retry-arm" })
                .pipe(mapDispatchError(command)),
            };
          }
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
    closeThreadIfUnchanged: Effect.fn("OrchestratorV2.closeThreadIfUnchanged")(function (input) {
      return threadDispatch
        .withLock(
          input.threadId,
          Effect.gen(function* () {
            const latestSequence = yield* eventSink
              .latestSequence({ threadId: input.threadId })
              .pipe(
                Effect.mapError(
                  (cause) => new OrchestratorProjectionError({ threadId: input.threadId, cause }),
                ),
              );
            const unsettled = yield* eventSink
              .stream({
                threadId: input.threadId,
                afterSequence: input.requestedSequence,
                throughSequence: latestSequence,
                eventType: "thread.unsettled",
              })
              .pipe(
                Stream.filter(
                  (stored) =>
                    stored.event.type === "thread.unsettled" &&
                    stored.event.payload.settledOverride === "active",
                ),
                Stream.runHead,
                Effect.mapError((cause) => new OrchestratorDomainEventStreamError({ cause })),
              );
            if (Option.isSome(unsettled)) return "superseded" as const;
            const thread = yield* projectionStore
              .getThread(input.threadId)
              .pipe(
                Effect.mapError(
                  (cause) => new OrchestratorProjectionError({ threadId: input.threadId, cause }),
                ),
              );
            if (
              threadPullRequestsOf(thread).some(
                (link) =>
                  link.watch !== undefined &&
                  !DateTime.isLessThan(
                    DateTime.makeUnsafe(link.watch.startedAt),
                    input.requestedAt,
                  ),
              )
            ) {
              return "superseded" as const;
            }
            if (input.action === "settle") {
              yield* dispatchWithReceiptEffect({
                type: "thread.settle",
                commandId: input.commandId,
                threadId: input.threadId,
                expectedLatestRunId: input.expectedLatestRunId,
              });
              return "applied" as const;
            }
            if (thread.archivedAt !== null) return "superseded" as const;
            if (yield* selfArchiveIsHeld(input.threadId, input.expectedLatestRunId)) {
              return yield* new OrchestratorDispatchError({
                commandId: input.commandId,
                commandType: "thread.archive",
                cause: "The thread still has work to finish before archival.",
              });
            }
            yield* dispatchCascade({
              type: "thread.archive",
              commandId: input.commandId,
              threadId: input.threadId,
            });
            return "applied" as const;
          }),
        )
        .pipe(
          Effect.tap((outcome) =>
            outcome === "applied" ? endCaptainThreadWatches(input) : Effect.void,
          ),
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
    getWorkspaceMoveBlocker,
    hasUnsettledCheckpointCapture,
    getThreadIdsMovingWith: threadIdsMovingWith,
    hasUnreadSteer: Effect.fn("Orchestrator.hasUnreadSteer")(
      function* (threadId: ThreadId, messageId: MessageId) {
        // Some providers only report buffering once delivery starts.
        if ((yield* effectOutbox.listUnsettledSteerEffectIds(threadId, messageId)).length > 0) {
          return true;
        }
        const item = yield* projectionStore.getTurnItem({
          threadId,
          itemId: idAllocator.derive.userTurnItem({ messageId }),
        });
        return item !== null && isUnreadSteer(item);
      },
      (effect, threadId) =>
        effect.pipe(
          Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })),
        ),
    ),
    awaitActiveSteerDelivery,
    listAppOwnedChildThreadIds: Effect.fn("OrchestratorV2.listAppOwnedChildThreadIds")(
      function (threadId) {
        return projectionStore
          .listAppOwnedChildThreadIds(threadId)
          .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
      },
    ),
    listIdleAppOwnedChildThreadIds: Effect.fn("OrchestratorV2.listIdleAppOwnedChildThreadIds")(
      function (threadId) {
        return projectionStore
          .listIdleAppOwnedChildThreadIds(threadId)
          .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
      },
    ),
    findAppOwnedTaskThreadId: Effect.fn("OrchestratorV2.findAppOwnedTaskThreadId")(
      function (taskId) {
        return projectionStore
          .findAppOwnedTaskThreadId(taskId)
          .pipe(Effect.mapError(shellProjectionError));
      },
    ),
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
    hasOtherProjectFolderRun: Effect.fn("OrchestratorV2.hasOtherProjectFolderRun")(
      function (input) {
        return projectionStore
          .hasOtherProjectFolderRun(input)
          .pipe(Effect.mapError(shellProjectionError));
      },
    ),
    getAgentAwarenessSnapshot: Effect.fn("OrchestratorV2.getAgentAwarenessSnapshot")(
      function (threadId, options) {
        return projectionStore
          .getAgentAwarenessSnapshot(threadId, options)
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
    countThreads: Effect.fn("OrchestratorV2.countThreads")(function () {
      return projectionStore.countThreads().pipe(Effect.mapError(shellProjectionError));
    }),
    listActiveShellIndex: Effect.fn("OrchestratorV2.listActiveShellIndex")(function () {
      return projectionStore.listActiveShellIndex().pipe(Effect.mapError(shellProjectionError));
    }),
    listActiveThreads: Effect.fn("OrchestratorV2.listActiveThreads")(
      function (projectId, liveCandidatesOnly, threadId, archived, statuses) {
        return projectionStore
          .listActiveThreads(projectId, liveCandidatesOnly, threadId, archived, statuses)
          .pipe(Effect.mapError(shellProjectionError));
      },
    ),
    listActiveThreadPage: Effect.fn("OrchestratorV2.listActiveThreadPage")(function (query) {
      return projectionStore
        .listActiveThreadPage(query)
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
    listGuestShares: Effect.fn("OrchestratorV2.listGuestShares")(function () {
      return projectionStore.listGuestShares().pipe(Effect.mapError(shellProjectionError));
    }),
    getThreadLinkMetadata: Effect.fn("OrchestratorV2.getThreadLinkMetadata")(function (threadIds) {
      return projectionStore
        .getThreadLinkMetadata(threadIds)
        .pipe(Effect.mapError(shellProjectionError));
    }),
    getThreadTitles: Effect.fn("OrchestratorV2.getThreadTitles")(function (threadIds) {
      return projectionStore.getThreadTitles(threadIds).pipe(Effect.mapError(shellProjectionError));
    }),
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
      eventSink.stream({ ...input, bounded: !input?.lifecycleOnly }).pipe(
        Stream.mapError(
          (cause) =>
            new OrchestratorDomainEventStreamError({
              cause,
            }),
        ),
      ),
    streamDomainEvents: domainEventsFromLatest(),
    streamDomainEventsFrom,
    streamReactorEvents: (reactor, afterSequence) =>
      afterSequence === undefined
        ? domainEventsFromLatest(reactor)
        : domainEventsFrom(afterSequence, reactor),
  });
});

export const layer: Layer.Layer<
  OrchestratorV2,
  never,
  | BackgroundCompactions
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
