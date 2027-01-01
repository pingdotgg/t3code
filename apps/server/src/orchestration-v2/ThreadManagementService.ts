import {
  CommandId,
  MessageId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  type NodeId,
  type ProviderSessionId,
  type ScheduledTaskId,
  type TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { canonicalJsonDigest } from "@t3tools/contracts/canonicalDigest";
import {
  type ChatAttachment,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
} from "@t3tools/contracts/chatAttachment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  type OrchestrationV2ShellThreadStatus,
  type OrchestrationV2SearchThreadInput,
  type OrchestrationV2SearchThreadResult,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2StopWorkflowInput,
  type OrchestrationV2ForceStopThreadInput,
  type OrchestrationV2ForceStopThreadResult,
  type OrchestrationV2Actor,
  type OrchestrationV2Command,
  type OrchestrationV2GetTurnItemResult,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2CreationSource,
  type OrchestrationV2LinkedSender,
  type OrchestrationV2ThreadReference,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadShellSnapshot,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadTranscript,
  type OrchestrationV2TurnItem,
  isCompactionCommandMessage,
  isDelegatedAppThread,
  isListedThreadLineage,
  isOrchestrationV2WorkActive,
  OrchestrationV2StopWorkflowError,
  OrchestrationV2ForceStopThreadError,
  latestProviderTurnForAttempt,
  type OrchestrationV2StopResume,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { resolveProjectProviderInstanceEnabled } from "@t3tools/contracts/settings";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import {
  delegatedTaskProgress,
  delegatedTaskReportRuns,
} from "@t3tools/provider-core/server/subagentProjection";
import { AgentScope } from "@t3tools/shared/AgentScope";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import { routineSpan } from "@t3tools/shared/observability";
import { delegatedTaskLifecycle } from "@t3tools/shared/orchestrationV2DelegatedTaskLifecycle";
import { unsentManualContinuationSource } from "@t3tools/shared/orchestrationV2ManualContinuation";
import {
  derivePendingBackgroundWork,
  turnItemUpdateCanEndBackgroundWork,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import {
  latestExecutedRun,
  latestUnheldRun,
  runRanAfter,
} from "@t3tools/shared/orchestrationV2ThreadError";
import { threadTranscriptHeader } from "@t3tools/shared/threadTranscript";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as RcMap from "effect/RcMap";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as HistoryReads from "../diagnostics/HistoryReads.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServerSettings from "../serverSettings.ts";
import { threadPullRequestsOf } from "../sourceControl/threadPullRequests.ts";
import { ThreadWorktreeRestore } from "../workspace/restoreMissingWorktree.ts";
import * as CommandOutputHub from "./CommandOutputHub.ts";
import {
  isDirectUserMessage,
  providerTurnCapabilities,
  steerArrivesTooLate,
} from "./CommandPolicy.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import { DispatchModeLimit, exceededDispatchModeLimit } from "./DispatchModeLimit.ts";
import * as Orchestrator from "./Orchestrator.ts";
import type {
  ActiveThreadListEntry,
  ProjectionRecordField,
  ProjectionRecordFilter,
  ProjectionRecords,
  ShellSnapshotOptions,
} from "./ProjectionStore.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import {
  answeringRestartContinuation,
  cancelledBeforeStart,
  isRestartNoteSource,
  neverStarted,
  otherLostWorkOwners,
  restartContinuedRunIds,
} from "./RestartBackgroundNote.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import { isToolOutputExpired, projectTurnItemForDetail } from "./WireProjection.ts";
import { makeAccountRouting } from "./accountRouting.ts";
import { localAgentRunsEnabled, makeLocalRunRefusal } from "./cloudOnlyHost.ts";
import { contextBoundaryOrdinal } from "./contextBoundary.ts";
import * as LegacyV1ThreadImporter from "./legacy/LegacyV1ThreadImporter.ts";
import { checkOutput, outputRequestProblem, wasCutOwingOutput } from "./runOutput.ts";
import { projectedRowEncodedBytes } from "./threadHistoryPaging.ts";

/** The run without lost work of runs the wait is not for, which is only recorded on it. */
function withOwnLostWork(
  run: OrchestrationV2Run,
  owns: (runId: RunId) => boolean,
): OrchestrationV2Run {
  const lost = run.restartCancelledBackgroundWork;
  return lost === undefined
    ? run
    : {
        ...run,
        restartCancelledBackgroundWork: lost.filter((work) => owns(work.runId ?? run.id)),
      };
}

/** A wake for the provider's own background work, not one of T3 Code's notices. */
function reportsBackgroundWork(
  message: Pick<OrchestrationV2ConversationMessage, "creationSource" | "notification">,
): boolean {
  const kind = message.notification?.source.kind;
  // Pull request watches are monitors too, but only a provider's own wake is created by it.
  return (
    message.creationSource === "provider" ||
    kind === "command" ||
    kind === "subagent" ||
    kind === "background_task"
  );
}

export type ThreadManagementSendMode = "auto" | "queue" | "steer" | "restart";

export interface ThreadManagementProvenance {
  readonly createdBy: OrchestrationV2Actor;
  readonly creationSource: OrchestrationV2CreationSource;
}

export function withCreationProvenance(
  command: OrchestrationV2Command,
  provenance: ThreadManagementProvenance,
): OrchestrationV2Command {
  switch (command.type) {
    case "thread.create": {
      // Only the server can supply these fields when launching a thread.
      const {
        linkOrigin: _linkOrigin,
        delegatedFrom: _delegatedFrom,
        launchedFrom: _launchedFrom,
        initialMessage: _initialMessage,
        reviewPullRequest: _reviewPullRequest,
        workflowRun: _workflowRun,
        ...rest
      } = command;
      return { ...rest, ...provenance };
    }
    case "message.dispatch":
    case "runtime-request.respond":
    case "thread.fork":
    case "thread.merge_back":
    case "delegated_task.request":
      return { ...command, ...provenance };
    default:
      return command;
  }
}

function existingThreadIdsForCommand(
  command: OrchestrationV2ServerCommand,
): ReadonlyArray<ThreadId> {
  switch (command.type) {
    case "thread.create":
      return [];
    // Read-state commands only rewrite the thread payload's visited/unread
    // watermark and open stats; they never touch messages, so they do not need the imported
    // v1 transcript hydrated first. Visits fire on every thread-activity bump
    // while a thread is open, so keeping them off the import path matters.
    case "thread.visit":
    case "thread.mark-unread":
      return [];
    case "thread.fork":
      return [command.sourceThreadId];
    case "thread.merge_back":
      return command.sourceThreadId === command.targetThreadId
        ? [command.sourceThreadId]
        : [command.sourceThreadId, command.targetThreadId];
    case "delegated_task.request":
    case "delegated_task.wake-policy":
    case "delegated_task.completion-delivery.acknowledge":
    case "delegated_task.completion-delivery.dispose":
    case "delegated_task.remote.request":
    case "delegated_task.remote.complete":
    case "delegated_task.remote.start":
    case "delegated_task.remote.stop":
    case "delegated_task.resume":
      return [command.parentThreadId];
    case "thread.created.record":
      return command.parentThreadId === command.targetThreadId
        ? [command.parentThreadId]
        : [command.parentThreadId, command.targetThreadId];
    default:
      return [command.threadId];
  }
}

export type ThreadManagementTerminalRunStatus = Extract<
  OrchestrationV2Run["status"],
  "completed" | "failed" | "cancelled" | "interrupted" | "rolled_back"
>;

export interface ThreadManagementSendInput {
  readonly projectId: ProjectId;
  readonly commandId: CommandId;
  readonly threadId: ThreadId;
  readonly messageId: MessageId;
  readonly scheduledTaskId?: ScheduledTaskId;
  readonly senderThreadId?: ThreadId;
  readonly linkedSender?: OrchestrationV2LinkedSender;
  readonly text: string;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly modelSelection?: ModelSelection;
  readonly mode: ThreadManagementSendMode;
  /** Start a new provider session; the orchestrator queues it instead of steering. */
  readonly freshContext?: boolean;
  /** Ask the run for a result as data matching this JSON Schema; it is queued, never steered. */
  readonly outputSchema?: Readonly<Record<string, Schema.Json>>;
  readonly createdBy: OrchestrationV2Actor;
  readonly creationSource: OrchestrationV2CreationSource;
}

export interface ThreadManagementSendResult {
  readonly dispatch: Orchestrator.OrchestratorV2DispatchResult;
  readonly message: OrchestrationV2ConversationMessage;
  readonly run: OrchestrationV2Run;
  readonly turnItem: Extract<OrchestrationV2TurnItem, { readonly type: "user_message" }> | null;
  readonly delivery: "started" | "queued" | "steered" | "restarted";
  /** With `steered`: whether the provider has read the message yet. */
  readonly read?: boolean;
}

export interface ThreadManagementWaitInput {
  readonly questionCursor?: string;
  readonly projectId: ProjectId;
  readonly threadId: ThreadId;
  readonly runId?: RunId;
  readonly timeoutMs: number;
  /**
   * Also wait until the thread's own delegated work settles: an ended run
   * still owes the thread's answer while a child, a background task or a
   * completion delivery will wake it again, as a delegated task's result does.
   */
  readonly untilDelegatedWorkSettled?: boolean;
  /**
   * Also wait until the run has the result it was asked for. A turn may end without one while
   * its agent waits to be woken, and submit it from a later turn.
   */
  readonly untilOutput?: boolean;
  /** Return as soon as the run leaves the queue: it started, or Send now moved its message. */
  readonly untilStarted?: boolean;
  /** Gives up the wait early, as its timeout does. */
  readonly giveUp?: Effect.Effect<void>;
}

export interface ThreadManagementWaitResult {
  readonly pendingQuestionRequestIds?: ReadonlyArray<RuntimeRequestId>;
  readonly threadId: ThreadId;
  readonly run: OrchestrationV2Run | null;
  readonly timedOut: boolean;
  /** With `untilDelegatedWorkSettled`, once settled: the run with the thread's final answer. */
  readonly resultRun?: OrchestrationV2Run;
}

export interface ThreadManagementInterruptInput {
  readonly projectId: ProjectId;
  readonly commandId: CommandId;
  readonly threadId: ThreadId;
  readonly runId?: RunId;
  /** Target the current restart continuation of the named run. */
  readonly followRestart?: boolean;
  readonly reason?: string;
  /** The thread whose agent asked for the stop. */
  readonly stoppedBy?: OrchestrationV2ThreadReference;
}

export type ThreadManagementInterruptResult =
  | {
      readonly type: "interrupt_requested";
      readonly run: OrchestrationV2Run;
      readonly dispatch: Orchestrator.OrchestratorV2DispatchResult;
    }
  | { readonly type: "no_active_run" }
  | {
      readonly type: "already_terminal";
      readonly run: OrchestrationV2Run & { readonly status: ThreadManagementTerminalRunStatus };
    };

export class ThreadManagementThreadNotFoundError extends Schema.TaggedError<ThreadManagementThreadNotFoundError>()(
  "ThreadManagementThreadNotFoundError",
  {
    projectId: ProjectId,
    threadId: ThreadId,
  },
) {
  override get message(): string {
    return `Thread ${this.threadId} was not found in project ${this.projectId}.`;
  }
}

export class ThreadTranscriptTooLargeError extends Schema.TaggedError<ThreadTranscriptTooLargeError>()(
  "ThreadTranscriptTooLargeError",
  { threadId: ThreadId },
) {
  override get message(): string {
    return "The thread transcript exceeds the file attachment limit.";
  }
}

export class ThreadManagementRunNotFoundError extends Schema.TaggedError<ThreadManagementRunNotFoundError>()(
  "ThreadManagementRunNotFoundError",
  {
    threadId: ThreadId,
    runId: RunId,
  },
) {
  override get message(): string {
    return `Run ${this.runId} does not belong to thread ${this.threadId}.`;
  }
}

export class ThreadManagementThreadArchivedError extends Schema.TaggedError<ThreadManagementThreadArchivedError>()(
  "ThreadManagementThreadArchivedError",
  {
    threadId: ThreadId,
  },
) {
  override get message(): string {
    return `Thread ${this.threadId} is archived and cannot receive messages.`;
  }
}

export class ThreadManagementNoSteerableRunError extends Schema.TaggedError<ThreadManagementNoSteerableRunError>()(
  "ThreadManagementNoSteerableRunError",
  {
    threadId: ThreadId,
  },
) {
  override get message(): string {
    return `Thread ${this.threadId} has no running turn that can be restarted.`;
  }
}

export class ThreadManagementRunOutputRejectedError extends Schema.TaggedError<ThreadManagementRunOutputRejectedError>()(
  "ThreadManagementRunOutputRejectedError",
  {
    threadId: ThreadId,
    /** One of a few fixed sentences. What a submission got wrong is in `cause`. */
    problem: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.problem;
  }
}

export class ThreadManagementThreadNotInterruptibleError extends Schema.TaggedError<ThreadManagementThreadNotInterruptibleError>()(
  "ThreadManagementThreadNotInterruptibleError",
  {
    threadId: ThreadId,
    runId: RunId,
  },
) {
  override get message(): string {
    return `Run ${this.runId} is not currently interruptible.`;
  }
}

export class ThreadManagementProjectionLoadError extends Schema.TaggedError<ThreadManagementProjectionLoadError>()(
  "ThreadManagementProjectionLoadError",
  {
    projectId: ProjectId,
    threadId: ThreadId,
    afterDispatch: Schema.optionalKey(Schema.Literal(true)),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Unable to load thread ${this.threadId} in project ${this.projectId}.`;
  }
}

export class ThreadManagementProjectThreadsListError extends Schema.TaggedError<ThreadManagementProjectThreadsListError>()(
  "ThreadManagementProjectThreadsListError",
  {
    projectId: Schema.optional(ProjectId),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return this.projectId === undefined
      ? "Unable to list threads."
      : `Unable to list threads in project ${this.projectId}.`;
  }
}

export class ThreadManagementDurableRunProjectionError extends Schema.TaggedError<ThreadManagementDurableRunProjectionError>()(
  "ThreadManagementDurableRunProjectionError",
  {
    threadId: ThreadId,
    messageId: MessageId,
  },
) {
  override get message(): string {
    return `Message ${this.messageId} was accepted on thread ${this.threadId} without a durable run projection.`;
  }
}

export class ThreadManagementWorktreeRestoreError extends Schema.TaggedError<ThreadManagementWorktreeRestoreError>()(
  "ThreadManagementWorktreeRestoreError",
  {
    threadId: ThreadId,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    const detail = this.cause instanceof Error ? ` ${this.cause.message}` : "";
    return `Couldn't recreate the missing workspace of thread ${this.threadId}, so the message was not sent.${detail}`;
  }
}

export class ThreadManagementProviderInstanceDisabledError extends Schema.TaggedError<ThreadManagementProviderInstanceDisabledError>()(
  "ThreadManagementProviderInstanceDisabledError",
  {
    projectId: ProjectId,
    instanceId: ProviderInstanceId,
  },
) {
  override get message(): string {
    return `Provider instance "${this.instanceId}" is disabled for project ${this.projectId}.`;
  }
}

export class ThreadManagementBackgroundWaitError extends Schema.TaggedError<ThreadManagementBackgroundWaitError>()(
  "ThreadManagementBackgroundWaitError",
  {
    threadId: ThreadId,
    reason: Schema.Literals([
      "unsupported",
      "user_action_unsupported",
      "unavailable",
      "failed",
      "unmatched",
      "delegated",
    ]),
    /** For `delegated`: named IDs of delegate_task or subagent runs, which wake the thread on their own. */
    delegated: Schema.optional(Schema.Array(Schema.String)),
    /** For `unmatched`: commands started beside the wait, when more than one did. */
    candidates: Schema.optional(Schema.Array(Schema.String)),
    /** For `unmatched`: what does run here, so the agent can pass the right ID. */
    running: Schema.optional(
      Schema.Array(
        Schema.Struct({ taskId: Schema.String, description: Schema.optional(Schema.String) }),
      ),
    ),
    unmatchedKind: Schema.optional(
      Schema.Literals(["finished", "never_listed", "foreground_subagent"]),
    ),
    awaited: Schema.optional(Schema.Boolean),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "unsupported":
        return "This provider cannot mark background work as awaited.";
      case "user_action_unsupported":
        return "This provider keeps the thread Working while it waits, so it cannot show that the wait needs the user. Nothing was marked. Tell the user in your message what they must do, then call again without `needsUserAction`.";
      case "unavailable":
        return "This thread has no live provider session.";
      case "failed":
        if (this.awaited === false) {
          return "T3 did not record this change: the session was too busy to answer. Call `t3_background_wait` again with the same input.";
        }
        return "T3 did not record this change: the session was too busy to answer. Until a wait is recorded, this thread shows as done while the work still runs. Call `t3_background_wait` again with the same IDs before you end your turn, more than once if needed.";
      case "delegated":
        return `${(this.delegated ?? []).join(", ")}: a delegate_task or subagent run, whose end wakes this thread on its own, so it needs no wait. Pass only background command IDs.`;
      case "unmatched": {
        if (this.unmatchedKind === "foreground_subagent") {
          return "T3 recorded this wait, but it cannot wake you: Claude Code stops these tasks as soon as the subagent that started them ends its turn. If you are that subagent, do not end your turn yet. Wait for them within this turn, read their output, then report.";
        }
        const described = (taskId: string, description: string | undefined) =>
          `${taskId}${description === undefined ? "" : ` (${description.slice(0, 80)})`}`;
        const running = (this.running ?? []).map(({ taskId, description }) =>
          described(taskId, description),
        );
        const candidates = (this.candidates ?? []).map((taskId) =>
          described(taskId, this.running?.find((task) => task.taskId === taskId)?.description),
        );
        return `None of these IDs is running background work on this thread, so this request registers no wait for them. ${
          candidates.length > 1
            ? `These started beside this wait: ${candidates.join(", ")}. Pass the one you mean.`
            : running.length === 0
              ? "Nothing runs in the background here."
              : `Running here: ${running.join(", ")}. Pass those IDs.`
        } Pass the ID a start's result prints, in a call after that result, not beside the start. Subagent, Agent tool, Workflow and delegate_task runs need no wait.`;
      }
    }
  }
}

export const ThreadManagementError = Schema.Union([
  ThreadManagementThreadNotFoundError,
  ThreadManagementRunNotFoundError,
  ThreadManagementThreadArchivedError,
  ThreadManagementNoSteerableRunError,
  ThreadManagementRunOutputRejectedError,
  ThreadManagementThreadNotInterruptibleError,
  ThreadManagementProjectionLoadError,
  ThreadManagementProjectThreadsListError,
  ThreadManagementDurableRunProjectionError,
  ThreadManagementProviderInstanceDisabledError,
  ThreadManagementWorktreeRestoreError,
]);
export type ThreadManagementError = typeof ThreadManagementError.Type;

type ThreadManagementFailure = ThreadManagementError | Orchestrator.OrchestratorV2Error;

export interface ThreadManagementServiceShape {
  readonly searchThreadStream: (
    input: OrchestrationV2SearchThreadInput,
  ) => Stream.Stream<OrchestrationV2SearchThreadResult, Orchestrator.OrchestratorV2Error>;
  readonly searchThread: (
    input: OrchestrationV2SearchThreadInput,
  ) => Effect.Effect<OrchestrationV2SearchThreadResult, Orchestrator.OrchestratorV2Error>;
  readonly ensureLegacyTranscript: (
    threadId: ThreadId,
  ) => Effect.Effect<void, LegacyV1ThreadImporter.LegacyV1ThreadImportError>;
  readonly dispatch: (
    command:
      | OrchestrationV2ServerCommand
      | Orchestrator.QueuedRunEditCommand
      | Orchestrator.ThreadGroupSetCommand,
  ) => Effect.Effect<
    Orchestrator.OrchestratorV2DispatchResult,
    Orchestrator.OrchestratorV2Error | ThreadManagementProviderInstanceDisabledError
  >;
  readonly getThreadHistoryPage: (
    ...args: [
      ...Parameters<Orchestrator.OrchestratorV2["Service"]["getThreadHistoryPage"]>,
      throughStart?: boolean,
    ]
  ) => ReturnType<Orchestrator.OrchestratorV2["Service"]["getThreadHistoryPage"]>;
  readonly getTimelinePage: Orchestrator.OrchestratorV2["Service"]["getTimelinePage"];
  readonly getMessageCount: Orchestrator.OrchestratorV2["Service"]["getMessageCount"];
  readonly getRunCount: Orchestrator.OrchestratorV2["Service"]["getRunCount"];
  readonly getMessagesById: Orchestrator.OrchestratorV2["Service"]["getMessagesById"];
  readonly getTurnItem: (input: {
    readonly threadId: ThreadId;
    readonly itemId: TurnItemId;
  }) => Effect.Effect<OrchestrationV2GetTurnItemResult, Orchestrator.OrchestratorV2Error>;
  readonly getThreadRecords: Orchestrator.OrchestratorV2["Service"]["getThreadRecords"];
  readonly getWorkspaceMoveBlocker: Orchestrator.OrchestratorV2["Service"]["getWorkspaceMoveBlocker"];
  readonly hasUnsettledCheckpointCapture: Orchestrator.OrchestratorV2["Service"]["hasUnsettledCheckpointCapture"];
  readonly getNestedThreadIds: Orchestrator.OrchestratorV2["Service"]["getNestedThreadIds"];
  readonly hasUnreadSteer: Orchestrator.OrchestratorV2["Service"]["hasUnreadSteer"];
  readonly awaitActiveSteerDelivery: Orchestrator.OrchestratorV2["Service"]["awaitActiveSteerDelivery"];
  /**
   * Ends once a person steers the thread's turn, or at once while their last steer is unread. A
   * tool that only waits races this, as the agent reads the message after the tool returns.
   */
  readonly awaitUserSteer: (threadId: ThreadId) => Effect.Effect<void>;
  readonly getThreadProjection: (
    threadId: ThreadId,
  ) => Effect.Effect<OrchestrationV2ThreadProjection, Orchestrator.OrchestratorV2Error>;
  readonly getCheckpointContext: Orchestrator.OrchestratorV2["Service"]["getCheckpointContext"];
  readonly getThreadSnapshot: Orchestrator.OrchestratorV2["Service"]["getThreadSnapshot"];
  readonly getThreadTranscript: (
    threadId: ThreadId,
  ) => Effect.Effect<
    OrchestrationV2ThreadTranscript,
    Orchestrator.OrchestratorV2Error | ThreadTranscriptTooLargeError,
    ServerEnvironment.ServerEnvironmentIdentity
  >;
  readonly getThreadSnapshotWindow: Orchestrator.OrchestratorV2["Service"]["getThreadSnapshotWindow"];
  readonly getProjectThreadRecords: <K extends ProjectionRecordField>(
    input: { readonly projectId: ProjectId; readonly threadId: ThreadId },
    fields: ReadonlyArray<K>,
    filter?: ProjectionRecordFilter,
  ) => Effect.Effect<
    ProjectionRecords<K>,
    ThreadManagementProjectionLoadError | ThreadManagementThreadNotFoundError
  >;
  readonly getAgentAwarenessSnapshot: Orchestrator.OrchestratorV2["Service"]["getAgentAwarenessSnapshot"];
  readonly getShellSnapshot: (
    options?: Pick<
      ShellSnapshotOptions,
      | "location"
      | "projectId"
      | "unsettledOnly"
      | "activityCandidatesOnly"
      | "worktreePath"
      | "threadIds"
      | "groupId"
    >,
  ) => Effect.Effect<OrchestrationV2ThreadShellSnapshot, Orchestrator.OrchestratorV2Error>;
  readonly listActiveSubagentThreadIds: Orchestrator.OrchestratorV2["Service"]["listActiveSubagentThreadIds"];
  readonly countThreads: Orchestrator.OrchestratorV2["Service"]["countThreads"];
  readonly listActiveShellIndex: Orchestrator.OrchestratorV2["Service"]["listActiveShellIndex"];
  readonly listActiveThreadPage: Orchestrator.OrchestratorV2["Service"]["listActiveThreadPage"];
  readonly listOlderSettledThreads: Orchestrator.OrchestratorV2["Service"]["listOlderSettledThreads"];
  readonly readShellSnapshot: (
    options?: Pick<ShellSnapshotOptions, "location" | "familyOf" | "worktreePath" | "threadIds">,
  ) => Effect.Effect<
    Effect.Effect<OrchestrationV2ThreadShellSnapshot, Orchestrator.OrchestratorV2Error>,
    Orchestrator.OrchestratorV2Error
  >;
  readonly getThreadShell: Orchestrator.OrchestratorV2["Service"]["getThreadShell"];
  readonly listAppOwnedChildThreadIds: Orchestrator.OrchestratorV2["Service"]["listAppOwnedChildThreadIds"];
  readonly findAppOwnedTaskThreadId: Orchestrator.OrchestratorV2["Service"]["findAppOwnedTaskThreadId"];
  readonly getThreadLinkMetadata: Orchestrator.OrchestratorV2["Service"]["getThreadLinkMetadata"];
  readonly getThreadTitles: Orchestrator.OrchestratorV2["Service"]["getThreadTitles"];
  /** Omit `projectId` to list every project's threads. Side chats and workflow steps are never listed. */
  readonly listProjectThreads: (input: {
    readonly threadId?: ThreadId | undefined;
    readonly projectId?: ProjectId | undefined;
    readonly includeSubagents: boolean;
    readonly excludeLocalSubagents?: boolean;
    readonly liveCandidatesOnly?: boolean;
    /** Lists archived threads instead of active ones. */
    readonly archived?: boolean;
    /** Reads `knownStatus` and leaves out threads known to have another status. */
    readonly statuses?: ReadonlyArray<OrchestrationV2ShellThreadStatus> | undefined;
  }) => Effect.Effect<ReadonlyArray<ActiveThreadListEntry>, ThreadManagementError>;
  readonly sendToThread: (
    input: ThreadManagementSendInput,
  ) => Effect.Effect<ThreadManagementSendResult, ThreadManagementFailure>;
  /**
   * Send now for a scheduled task's or an agent's queued run: moves its message into the running
   * turn only when it steers that turn as is. False, or a refused dispatch, leaves the message queued.
   */
  readonly steerQueuedRun: (input: {
    readonly threadId: ThreadId;
    readonly commandId: CommandId;
    readonly queuedRunId: RunId;
  }) => Effect.Effect<
    boolean,
    Orchestrator.OrchestratorV2Error | ThreadManagementProviderInstanceDisabledError
  >;
  /** Stores what the thread's running turn returns, once it fits the schema that turn declared. */
  readonly submitRunOutput: (input: {
    readonly threadId: ThreadId;
    readonly commandId: CommandId;
    readonly json: string;
  }) => Effect.Effect<{ readonly runId: RunId }, ThreadManagementFailure>;
  readonly assertProviderInstanceEnabled: (input: {
    readonly projectId: ProjectId;
    readonly commandId: CommandId;
    readonly instanceId: ProviderInstanceId;
  }) => Effect.Effect<void, ThreadManagementProviderInstanceDisabledError>;
  readonly isProviderInstanceEnabledForProject: (input: {
    readonly projectId: ProjectId;
    readonly instanceId: ProviderInstanceId;
  }) => Effect.Effect<boolean>;
  /** Receipt replays start no work; skip enablement checks with the same command id so settings cannot reject accepted retries. */
  readonly hasReceipt: (commandId: CommandId) => Effect.Effect<boolean>;
  /** Only accepted commands made a message and a run; dispatch replays a rejected one. */
  readonly hasAcceptedReceipt: (commandId: CommandId) => Effect.Effect<boolean>;
  readonly waitForThread: (
    input: ThreadManagementWaitInput,
  ) => Effect.Effect<ThreadManagementWaitResult, ThreadManagementError>;
  /** Waits for the agent's run and automatic follow-ups before settling or archiving.
   * A new user turn or an unsuccessful ending leaves the thread active. */
  readonly closeAfterRun: (input: {
    readonly action: "settle" | "archive";
    readonly projectId: ProjectId;
    readonly threadId: ThreadId;
    readonly runId: RunId;
  }) => Effect.Effect<void, ThreadManagementFailure>;
  /** Settles or archives a thread; from its own running agent, only once the turn ends. */
  readonly closeThread: (input: {
    readonly action: "settle" | "archive";
    readonly threadId: ThreadId;
    readonly commandId: CommandId;
    readonly byOwnAgent: boolean;
  }) => Effect.Effect<
    | { readonly sequence: number }
    | { readonly settlesWhenTurnEnds: true }
    | { readonly archivesWhenTurnEnds: true },
    Orchestrator.OrchestratorV2Error | ThreadManagementProviderInstanceDisabledError
  >;
  readonly interruptThread: (
    input: ThreadManagementInterruptInput,
  ) => Effect.Effect<ThreadManagementInterruptResult, ThreadManagementFailure>;
  readonly stopWorkflow: (
    input: OrchestrationV2StopWorkflowInput,
  ) => Effect.Effect<void, OrchestrationV2StopWorkflowError>;
  /**
   * Kills the thread's agent for a provider that no longer responds, then ends
   * its turn as interrupted. Never kills a process other working threads share.
   */
  readonly forceStopThread: (
    input: OrchestrationV2ForceStopThreadInput,
  ) => Effect.Effect<OrchestrationV2ForceStopThreadResult, OrchestrationV2ForceStopThreadError>;
  readonly awaitBackgroundTasks: (input: {
    readonly threadId: ThreadId;
    readonly taskIds: ReadonlyArray<string>;
    readonly awaited: boolean;
    /** Only a person can end the awaited work; ignored when unmarking. */
    readonly needsUserAction?: boolean;
  }) => Effect.Effect<
    Omit<ProviderAdapter.ProviderAdapterBackgroundWait, "running" | "candidates"> & {
      readonly unmatched: ReadonlyArray<string>;
    },
    ThreadManagementBackgroundWaitError
  >;
  readonly stopDelegatedTasks: (input: {
    readonly remoteDispatch?: Orchestrator.OrchestratorV2["Service"]["dispatch"];
    readonly threadId: ThreadId;
    readonly commandId: CommandId;
    readonly reason?: string | undefined;
    readonly stoppedBy?: OrchestrationV2ThreadReference | undefined;
  }) => Effect.Effect<
    void,
    Orchestrator.OrchestratorV2Error | ThreadManagementProviderInstanceDisabledError
  >;
  /**
   * Undoes a Stop on a thread: resumes each delegated task the Stop ended, deepest first, so its
   * result reaches its parent again, then the thread's own cut-short turn and held queue.
   */
  readonly resumeStoppedThread: (input: {
    readonly threadId: ThreadId;
    readonly commandId: CommandId;
    readonly modelSelection?: ModelSelection | undefined;
  }) => Effect.Effect<
    void,
    Orchestrator.OrchestratorV2Error | ThreadManagementProviderInstanceDisabledError
  >;
  readonly getThreadEventSequence: Orchestrator.OrchestratorV2["Service"]["getThreadEventSequence"];
  readonly recoverDelegatedTask: Orchestrator.OrchestratorV2["Service"]["recoverDelegatedTask"];
  readonly cancelDelegatedTask: Orchestrator.OrchestratorV2["Service"]["cancelDelegatedTask"];
  readonly delegatedTaskResultPending: Orchestrator.OrchestratorV2["Service"]["delegatedTaskResultPending"];
  readonly delegatedWaitState: Orchestrator.OrchestratorV2["Service"]["delegatedWaitState"];
  readonly recoveredQuestionPending: Orchestrator.OrchestratorV2["Service"]["recoveredQuestionPending"];
  readonly streamStoredEvents: Orchestrator.OrchestratorV2["Service"]["streamStoredEvents"];
  readonly streamStoredEventsFrom: Orchestrator.OrchestratorV2["Service"]["streamStoredEventsFrom"];
  readonly streamDomainEvents: Orchestrator.OrchestratorV2["Service"]["streamDomainEvents"];
  readonly streamDomainEventsFrom: Orchestrator.OrchestratorV2["Service"]["streamDomainEventsFrom"];
  readonly streamReactorEvents: Orchestrator.OrchestratorV2["Service"]["streamReactorEvents"];
}

export class ThreadManagementService extends Context.Service<
  ThreadManagementService,
  ThreadManagementServiceShape
>()("t3/orchestration-v2/ThreadManagementService") {}

export const ACTIVE_RUN_STATUSES = [
  "preparing",
  "starting",
  "running",
  "waiting",
] as const satisfies ReadonlyArray<OrchestrationV2Run["status"]>;

export function isActiveRun(run: OrchestrationV2Run): boolean {
  return (ACTIVE_RUN_STATUSES as ReadonlyArray<OrchestrationV2Run["status"]>).includes(run.status);
}

export function isTerminalRunStatus(
  status: OrchestrationV2Run["status"],
): status is ThreadManagementTerminalRunStatus {
  return (
    status === "completed" ||
    status === "failed" ||
    status === "cancelled" ||
    status === "interrupted" ||
    status === "rolled_back"
  );
}

function latestRun(
  projection: Pick<OrchestrationV2ThreadProjection, "runs">,
): OrchestrationV2Run | undefined {
  return projection.runs.toSorted((left, right) => right.ordinal - left.ordinal)[0];
}

export function latestActiveRun(
  projection: Pick<OrchestrationV2ThreadProjection, "runs">,
): OrchestrationV2Run | undefined {
  return projection.runs
    .filter(isActiveRun)
    .toSorted((left, right) => right.ordinal - left.ordinal)[0];
}

function latestSteerableRun(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "providerTurns">,
): OrchestrationV2Run | undefined {
  return projection.runs
    .filter(
      (run) =>
        run.status === "running" &&
        run.activeAttemptId !== null &&
        projection.providerTurns.some(
          (turn) => turn.runAttemptId === run.activeAttemptId && turn.status === "running",
        ),
    )
    .toSorted((left, right) => right.ordinal - left.ordinal)[0];
}

const WAIT_RUN_WINDOW = 25;
const waitWindowDecides = (
  runs: ReadonlyArray<OrchestrationV2Run>,
  targetRunId: RunId | undefined,
) => {
  if (runs.length < WAIT_RUN_WINDOW) return true;
  if (targetRunId !== undefined) {
    const target = runs.find((run) => run.id === targetRunId);
    return target !== undefined && target.status !== "cancelled";
  }
  const latest = latestUnheldRun(runs);
  return (
    latest !== null &&
    latest.status !== "cancelled" &&
    runs.filter((run) => run.ordinal > latest.ordinal).length < WAIT_RUN_WINDOW
  );
};
const AFTER_RUN_WAIT_MS = 24 * 60 * 60 * 1_000;
const UNREAD_STEER_ENDS_WAITS_MS = 60_000;
const STEER_DELIVERY_WAIT_MS = 500;
const FORCE_STOP_REASON = "Force stopped by user";
const FORCE_STOP_RELEASE_WAIT = "10 seconds";
const isForceStopThreadError = Schema.is(OrchestrationV2ForceStopThreadError);
const isRuntimeRequestId = Schema.is(RuntimeRequestId);

const make = Effect.gen(function* () {
  const observe = yield* HistoryReads.HistoryReads;
  const threadDispatch = yield* ThreadCommandExecutor.ThreadCommandExecutor;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const commandOutput = yield* CommandOutputHub.CommandOutputHub;
  const withLiveRows = (rows: ReadonlyArray<OrchestrationV2ProjectedTurnItem>) =>
    Effect.forEach(rows, (row) =>
      commandOutput
        .withLiveOutput(row.item)
        .pipe(Effect.map((item) => (item === row.item ? row : { ...row, item }))),
    );
  const layerScope = yield* Effect.scope;
  const pendingCloses = yield* FiberMap.make<string>();
  const agentScope = yield* AgentScope;
  const legacyImporter = yield* LegacyV1ThreadImporter.LegacyV1ThreadImporter;
  const runsLocally = yield* localAgentRunsEnabled;
  const refuseLocalRun = yield* makeLocalRunRefusal;
  const routeAccount = yield* makeAccountRouting;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
  const worktreeRestore = yield* ThreadWorktreeRestore;

  const assertProviderInstanceEnabled: ThreadManagementServiceShape["assertProviderInstanceEnabled"] =
    (input) =>
      receipts.getByCommandId(input.commandId).pipe(
        Effect.orElseSucceed(() => Option.none()),
        Effect.flatMap((receipt) =>
          Option.isSome(receipt)
            ? Effect.void
            : serverSettings.getSettings.pipe(
                Effect.orDie,
                Effect.flatMap((current) =>
                  resolveProjectProviderInstanceEnabled(current, input.projectId, input.instanceId)
                    ? Effect.void
                    : new ThreadManagementProviderInstanceDisabledError({
                        projectId: input.projectId,
                        instanceId: input.instanceId,
                      }),
                ),
              ),
        ),
      );

  const isProviderInstanceEnabledForProject: ThreadManagementServiceShape["isProviderInstanceEnabledForProject"] =
    (input) =>
      serverSettings.getSettings.pipe(
        Effect.orDie,
        Effect.map((current) =>
          resolveProjectProviderInstanceEnabled(current, input.projectId, input.instanceId),
        ),
      );

  const hasReceipt: ThreadManagementServiceShape["hasReceipt"] = (commandId) =>
    receipts.getByCommandId(commandId).pipe(
      Effect.orElseSucceed(() => Option.none()),
      Effect.map(Option.isSome),
    );

  const hasAcceptedReceipt: ThreadManagementServiceShape["hasAcceptedReceipt"] = (commandId) =>
    receipts.getByCommandId(commandId).pipe(
      Effect.map((receipt) => Option.isSome(receipt) && receipt.value.status === "accepted"),
      Effect.orElseSucceed(() => false),
    );

  const ensureLegacyTranscript = Effect.fn(
    "orchestrationV2.threadManagement.ensureLegacyTranscript",
    { attributes: routineSpan },
  )(function* (threadId: ThreadId) {
    yield* legacyImporter.ensureTranscript(threadId).pipe(
      Effect.tapError((cause) =>
        Effect.logWarning("Unable to hydrate migrated v1 thread transcript", {
          threadId,
          cause,
        }),
      ),
    );
  });

  const ensureProjectionTranscript = (threadId: ThreadId) =>
    ensureLegacyTranscript(threadId).pipe(
      Effect.mapError(
        (cause) =>
          new Orchestrator.OrchestratorProjectionError({
            threadId,
            cause,
          }),
      ),
    );

  const ensureCommandTranscripts = Effect.fn(
    "orchestrationV2.threadManagement.ensureCommandTranscripts",
  )(function* (command: OrchestrationV2ServerCommand) {
    yield* Effect.forEach(
      existingThreadIdsForCommand(command),
      (threadId) => ensureLegacyTranscript(threadId),
      { discard: true },
    ).pipe(
      Effect.mapError(
        (cause) =>
          new Orchestrator.OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause,
          }),
      ),
    );
  });

  const getThreadProjection: ThreadManagementServiceShape["getThreadProjection"] = (threadId) =>
    ensureProjectionTranscript(threadId).pipe(
      Effect.andThen(orchestrator.getThreadProjection(threadId)),
    );

  const getCheckpointContext: ThreadManagementServiceShape["getCheckpointContext"] = (threadId) =>
    ensureProjectionTranscript(threadId).pipe(
      Effect.andThen(orchestrator.getCheckpointContext(threadId)),
    );

  const getThreadSnapshot: ThreadManagementServiceShape["getThreadSnapshot"] = (threadId) =>
    ensureProjectionTranscript(threadId).pipe(
      Effect.andThen(orchestrator.getThreadSnapshot(threadId)),
      Effect.map((snapshot) => {
        observe?.("snapshot", snapshot.projection.visibleTurnItems);
        return snapshot;
      }),
    );
  // Full-thread exports can otherwise hold every SQLite reader and stall ordinary thread opens.
  const transcriptExportPermits = yield* Semaphore.make(2);
  const getThreadTranscript = Effect.fn("orchestrationV2.threadManagement.getThreadTranscript")(
    function* (threadId: ThreadId) {
      yield* ensureProjectionTranscript(threadId);
      const byteFloor = yield* orchestrator.getTranscriptByteFloor(
        threadId,
        PROVIDER_SEND_TURN_MAX_FILE_BYTES,
      );
      if (byteFloor > PROVIDER_SEND_TURN_MAX_FILE_BYTES) {
        return yield* new ThreadTranscriptTooLargeError({ threadId });
      }
      const { projection } = yield* orchestrator.getThreadSnapshot(threadId);
      const environment = yield* ServerEnvironment.ServerEnvironmentIdentity;
      const transcript = {
        threadId: projection.thread.id,
        title: projection.thread.title,
        updatedAt: projection.updatedAt,
        items: yield* withLiveRows(projection.visibleTurnItems),
      };
      let sizeBytes = Buffer.byteLength(
        threadTranscriptHeader(yield* environment.getEnvironmentId, transcript),
        "utf8",
      );
      if (sizeBytes > PROVIDER_SEND_TURN_MAX_FILE_BYTES) {
        return yield* new ThreadTranscriptTooLargeError({ threadId });
      }
      for (const row of transcript.items) {
        sizeBytes += projectedRowEncodedBytes(row) + 1;
        if (sizeBytes > PROVIDER_SEND_TURN_MAX_FILE_BYTES) {
          return yield* new ThreadTranscriptTooLargeError({ threadId });
        }
      }
      observe?.("export", transcript.items);
      return transcript;
    },
    transcriptExportPermits.withPermits(1),
  );
  const getThreadSnapshotWindow: ThreadManagementServiceShape["getThreadSnapshotWindow"] = (
    threadId,
    options,
  ) =>
    ensureProjectionTranscript(threadId).pipe(
      Effect.andThen(orchestrator.getThreadSnapshotWindow(threadId, options)),
      Effect.map((snapshot) => {
        observe?.("window", snapshot.projection.visibleTurnItems);
        return snapshot;
      }),
    );

  const trustedGuestThread = (
    command: Extract<
      OrchestrationV2ServerCommand,
      { readonly type: "thread.guest-message.submit" }
    >,
  ) =>
    orchestrator
      .getThreadRecords(command.threadId, [])
      .pipe(
        Effect.map(({ thread }) =>
          thread.guestShare?.id === command.shareId && thread.guestShare.permission === "trusted"
            ? thread
            : undefined,
        ),
      );

  const guardLocalRun = (command: OrchestrationV2ServerCommand) => {
    if (runsLocally) return Effect.void;
    switch (command.type) {
      case "thread.guest-message.send-direct":
        return refuseLocalRun({ commandId: command.commandId, type: "message.dispatch" });
      case "thread.guest-share.act":
        return command.action.type === "approval.respond" ||
          command.action.type === "user_input.respond"
          ? refuseLocalRun({ commandId: command.commandId, type: "runtime-request.respond" })
          : Effect.void;
      case "thread.guest-message.submit":
        return trustedGuestThread(command).pipe(
          Effect.flatMap((thread) =>
            thread === undefined
              ? Effect.void
              : refuseLocalRun({ commandId: command.commandId, type: "message.dispatch" }),
          ),
        );
      default:
        return refuseLocalRun(command);
    }
  };

  const assertDispatchTargetEnabled = (command: OrchestrationV2ServerCommand) => {
    switch (command.type) {
      case "thread.metadata.update":
        return command.continuation === undefined
          ? Effect.void
          : orchestrator.getThreadRecords(command.threadId, []).pipe(
              Effect.flatMap((projection) =>
                assertProviderInstanceEnabled({
                  projectId: projection.thread.projectId,
                  commandId: command.commandId,
                  instanceId: projection.thread.modelSelection.instanceId,
                }),
              ),
            );
      case "message.dispatch":
      case "thread.guest-message.send-direct":
        return orchestrator.getThreadRecords(command.threadId, []).pipe(
          Effect.flatMap((projection) =>
            assertProviderInstanceEnabled({
              projectId: projection.thread.projectId,
              commandId: command.commandId,
              instanceId: (command.modelSelection ?? projection.thread.modelSelection).instanceId,
            }),
          ),
        );
      case "thread.guest-message.submit":
        return trustedGuestThread(command).pipe(
          Effect.flatMap((thread) =>
            thread === undefined
              ? Effect.void
              : assertProviderInstanceEnabled({
                  projectId: thread.projectId,
                  commandId: command.commandId,
                  instanceId: (command.modelSelection ?? thread.modelSelection).instanceId,
                }),
          ),
        );
      case "delegated_task.request":
        return orchestrator.getThreadRecords(command.parentThreadId, []).pipe(
          Effect.flatMap((parent) =>
            assertProviderInstanceEnabled({
              projectId: command.projectId ?? parent.thread.projectId,
              commandId: command.commandId,
              instanceId: command.modelSelection.instanceId,
            }),
          ),
        );
      case "prepared-run.release":
      case "prepared-run.retry":
        return orchestrator
          .getThreadRecords(command.threadId, ["runs"], { runIds: [command.runId] })
          .pipe(
            Effect.flatMap((projection) => {
              const run = projection.runs.find((candidate) => candidate.id === command.runId);
              return run === undefined
                ? Effect.void
                : assertProviderInstanceEnabled({
                    projectId: projection.thread.projectId,
                    commandId: command.commandId,
                    instanceId: run.providerInstanceId,
                  });
            }),
          );
      default:
        return Effect.void;
    }
  };

  // A steer joins the turn running on its account. One that reaches its run after the turn ended
  // starts a new turn in the orchestrator, as does a restart of a run that failed on a spent account.
  const startsTurn = Effect.fn("orchestrationV2.threadManagement.startsTurn")(function* (
    command: Extract<
      OrchestrationV2ServerCommand,
      { readonly type: "message.dispatch" | "thread.guest-message.send-direct" }
    >,
  ) {
    const mode = command.dispatchMode;
    if (mode.type === "queue_after_active" || mode.type === "start_immediately") return true;
    if (mode.type === "defer_start") return false;
    const { runs } = yield* orchestrator.getThreadRecords(command.threadId, ["runs"], {
      runIds: [mode.targetRunId],
    });
    const target = runs.find((run) => run.id === mode.targetRunId);
    if (target === undefined || target.activeAttemptId === null) {
      return steerArrivesTooLate(mode.type, target, undefined);
    }
    const { providerTurns } = yield* orchestrator.getThreadRecords(
      command.threadId,
      ["providerTurns"],
      { providerTurnAttemptIds: [target.activeAttemptId] },
    );
    const turn = latestProviderTurnForAttempt(
      providerTurns.filter((candidate) => candidate.nodeId === target.rootNodeId),
      target.activeAttemptId,
    );
    return steerArrivesTooLate(mode.type, target, turn);
  });

  // A replayed command keeps the account its first attempt was accepted with.
  const routeCommandAccount = Effect.fn("orchestrationV2.threadManagement.routeCommandAccount")(
    function* (command: OrchestrationV2ServerCommand) {
      switch (command.type) {
        case "thread.create": {
          if (yield* hasReceipt(command.commandId)) return command;
          const modelSelection = yield* routeAccount({
            projectId: command.projectId,
            selection: command.modelSelection,
            allowConfiguredFallbacks: command.modelFallbackDisabled !== true,
          });
          return { ...command, modelSelection };
        }
        case "message.dispatch":
        case "thread.guest-message.send-direct": {
          if (
            (command.modelSelection === undefined && !(yield* startsTurn(command))) ||
            (yield* hasReceipt(command.commandId))
          )
            return command;
          const { thread } = yield* orchestrator.getThreadRecords(command.threadId, []);
          // Wakes, scheduled checks and agents' messages name no selection; they still leave a
          // spent account, or they fail on it at once, again on every wake until it resets.
          const modelSelection = yield* routeAccount({
            projectId: thread.projectId,
            selection: command.modelSelection ?? thread.modelSelection,
            current: thread.modelSelection.instanceId,
            allowConfiguredFallbacks: thread.modelFallbackDisabled !== true,
          });
          return command.modelSelection === undefined &&
            modelSelectionsEqual(modelSelection, thread.modelSelection)
            ? command
            : { ...command, modelSelection };
        }
        case "thread.guest-message.submit": {
          if (yield* hasReceipt(command.commandId)) return command;
          const thread = yield* trustedGuestThread(command);
          if (thread === undefined) return command;
          const modelSelection = yield* routeAccount({
            projectId: thread.projectId,
            selection: command.modelSelection ?? thread.modelSelection,
            current: thread.modelSelection.instanceId,
            allowConfiguredFallbacks: thread.modelFallbackDisabled !== true,
          });
          return command.modelSelection === undefined &&
            modelSelection.instanceId === thread.modelSelection.instanceId
            ? command
            : { ...command, modelSelection };
        }
        case "delegated_task.request": {
          if (yield* hasReceipt(command.commandId)) return command;
          const { thread } = yield* orchestrator.getThreadRecords(command.parentThreadId, []);
          // A cross-family review never falls back onto the family it checks, parent included.
          const modelSelection = yield* routeAccount({
            projectId: command.projectId ?? thread.projectId,
            selection: command.modelSelection,
            allowConfiguredFallbacks: true,
            ...(command.excludeFallbackFamily === undefined
              ? { fallback: thread.modelSelection }
              : { excludeModelFamilies: new Set([command.excludeFallbackFamily]) }),
          });
          return { ...command, modelSelection };
        }
        default:
          return command;
      }
    },
  );

  const dispatch: ThreadManagementServiceShape["dispatch"] = (command) => {
    const result = guardLocalRun(command).pipe(
      Effect.andThen(ensureCommandTranscripts(command)),
      Effect.andThen(routeCommandAccount(command)),
      Effect.flatMap((routed) =>
        assertDispatchTargetEnabled(routed).pipe(Effect.andThen(orchestrator.dispatch(routed))),
      ),
    );
    if (!observe || command.type !== "thread.visit" || !command.opened) return result;
    return result.pipe(
      Effect.map((response) => {
        if (!response.replayed) observe("open", command.threadId);
        return response;
      }),
    );
  };

  const getProjectThreadRecords: ThreadManagementServiceShape["getProjectThreadRecords"] = (
    input,
    fields,
    filter,
  ) =>
    ensureProjectionTranscript(input.threadId).pipe(
      Effect.andThen(orchestrator.getThreadRecords(input.threadId, fields, filter)),
      Effect.mapError(
        (cause) =>
          new ThreadManagementProjectionLoadError({
            projectId: input.projectId,
            threadId: input.threadId,
            cause,
          }),
      ),
      Effect.filterOrFail(
        (projection) =>
          projection.thread.projectId === input.projectId && projection.thread.deletedAt === null,
        (_projection) =>
          new ThreadManagementThreadNotFoundError({
            projectId: input.projectId,
            threadId: input.threadId,
          }),
      ),
    );

  const listProjectThreads: ThreadManagementServiceShape["listProjectThreads"] = (input) =>
    orchestrator
      .listActiveThreads(
        input.projectId,
        input.liveCandidatesOnly,
        input.threadId,
        input.archived,
        input.statuses,
      )
      .pipe(
        Effect.mapError(
          (cause) =>
            new ThreadManagementProjectThreadsListError({
              projectId: input.projectId,
              cause,
            }),
        ),
        Effect.map((threads) =>
          threads
            .filter((thread) =>
              input.includeSubagents
                ? thread.lineage.sideChat !== true &&
                  thread.lineage.workflowStep !== true &&
                  (!input.excludeLocalSubagents ||
                    thread.lineage.relationshipToParent !== "subagent")
                : isListedThreadLineage(thread.lineage) && !isDelegatedAppThread(thread),
            )
            .toSorted(
              (left, right) =>
                DateTime.toEpochMillis(right.updatedAt) - DateTime.toEpochMillis(left.updatedAt) ||
                right.id.localeCompare(left.id),
            ),
        ),
      );

  const sendToThread: ThreadManagementServiceShape["sendToThread"] = Effect.fn(
    "ThreadManagementService.sendToThread",
  )(function* (input) {
    // A fresh send, or one that asks for a result, never joins a running turn.
    const startsNewTurn = input.freshContext === true || input.outputSchema !== undefined;
    const mode =
      startsNewTurn && (input.mode === "steer" || input.mode === "restart") ? "queue" : input.mode;
    const target =
      mode === "queue"
        ? { ...(yield* getProjectThreadRecords(input, [])), runs: [], providerTurns: [] }
        : yield* getProjectThreadRecords(input, ["runs", "providerTurns"], {
            runStatuses: ["running"],
            runningProviderTurnsOnly: true,
          });
    if (target.thread.archivedAt !== null) {
      return yield* new ThreadManagementThreadArchivedError({
        threadId: input.threadId,
      });
    }
    const schemaProblem =
      input.outputSchema === undefined ? null : outputRequestProblem(input.outputSchema, input);
    if (schemaProblem !== null) {
      return yield* new ThreadManagementRunOutputRejectedError({
        threadId: input.threadId,
        problem: schemaProblem,
      });
    }
    const steerableRun = mode === "queue" ? undefined : latestSteerableRun(target);
    const explicitSteer = mode === "steer" || mode === "restart";
    // A command receipt outlives its target turn. Dispatch validates and replays it.
    const replaysWithoutTarget =
      explicitSteer && steerableRun === undefined && (yield* hasReceipt(input.commandId));
    if (mode === "restart" && steerableRun === undefined && !replaysWithoutTarget) {
      return yield* new ThreadManagementNoSteerableRunError({ threadId: input.threadId });
    }
    // With nothing to steer, a steer starts or queues a turn as `auto` does. The intent lets
    // dispatch do the same under the thread lock when the turn ends after this check.
    const deliveryIntent = mode === "steer" && steerableRun === undefined ? "auto" : mode;

    let dispatchMode: Extract<
      OrchestrationV2Command,
      { readonly type: "message.dispatch" }
    >["dispatchMode"];
    if (!startsNewTurn && (explicitSteer || mode === "auto") && steerableRun !== undefined) {
      dispatchMode = {
        type: mode === "restart" ? "restart_active" : "steer_active",
        targetRunId: steerableRun.id,
      };
    } else {
      dispatchMode = {
        type:
          mode === "queue" || (startsNewTurn && steerableRun !== undefined)
            ? "queue_after_active"
            : "start_immediately",
      };
    }

    // Turn start would fail on its own after the send reported success; a replay keeps its answer.
    // A live steer, a receipt replay without a target turn and a compaction need no workspace.
    if (
      !replaysWithoutTarget &&
      dispatchMode.type !== "steer_active" &&
      !isCompactionCommandMessage({
        role: "user",
        text: input.text,
        attachments: input.attachments,
      })
    ) {
      yield* worktreeRestore
        .restore(target.thread)
        .pipe(
          Effect.catch((cause) =>
            hasReceipt(input.commandId).pipe(
              Effect.flatMap((replay) =>
                replay
                  ? Effect.void
                  : Effect.fail(
                      new ThreadManagementWorktreeRestoreError({ threadId: input.threadId, cause }),
                    ),
              ),
            ),
          ),
        );
    }

    const dispatched = yield* dispatch({
      type: "message.dispatch",
      commandId: input.commandId,
      threadId: input.threadId,
      messageId: input.messageId,
      ...(input.scheduledTaskId === undefined ? {} : { scheduledTaskId: input.scheduledTaskId }),
      ...(input.senderThreadId === undefined ? {} : { senderThreadId: input.senderThreadId }),
      ...(input.linkedSender === undefined ? {} : { linkedSender: input.linkedSender }),
      text: input.text,
      attachments: input.attachments,
      ...(input.modelSelection === undefined ? {} : { modelSelection: input.modelSelection }),
      ...(input.freshContext ? { freshContext: true } : {}),
      ...(input.outputSchema === undefined ? {} : { outputSchema: input.outputSchema }),
      dispatchMode,
      ...(deliveryIntent === "auto" || deliveryIntent === "steer" ? { deliveryIntent } : {}),
      ...(mode === "queue" ? { explicitQueue: true as const } : {}),
      createdBy: input.createdBy,
      creationSource: input.creationSource,
    });
    const projection = yield* getProjectThreadRecords(input, ["runs", "messages", "turnItems"], {
      messageIds: [input.messageId],
      runForMessageId: input.messageId,
      firstUserMessageItemForMessageId: input.messageId,
    }).pipe(
      Effect.mapError((error) =>
        error._tag === "ThreadManagementProjectionLoadError"
          ? new ThreadManagementProjectionLoadError({
              projectId: input.projectId,
              threadId: input.threadId,
              afterDispatch: true,
              cause: error,
            })
          : error,
      ),
    );
    const message = projection.messages.find((candidate) => candidate.id === input.messageId);
    const run =
      message?.runId === null || message?.runId === undefined
        ? undefined
        : projection.runs.find((candidate) => candidate.id === message.runId);
    const turnItem =
      projection.turnItems.find(
        (
          candidate,
        ): candidate is Extract<OrchestrationV2TurnItem, { readonly type: "user_message" }> =>
          candidate.type === "user_message" && candidate.messageId === input.messageId,
      ) ?? null;
    if (
      message === undefined ||
      run === undefined ||
      (turnItem === null && run.status !== "queued")
    ) {
      return yield* new ThreadManagementDurableRunProjectionError({
        threadId: input.threadId,
        messageId: input.messageId,
      });
    }
    // A provider without interrupt-and-restart stops the turn and runs the
    // restart as the next turn. Read from this command's own events, so a replay agrees.
    const restartedAsNextTurn =
      mode === "restart" &&
      dispatched.storedEvents.some(
        ({ event }) =>
          event.type === "turn-item.updated" &&
          event.payload.type === "run_interrupt_request" &&
          event.payload.runId !== run.id,
      );
    const delivery: ThreadManagementSendResult["delivery"] = restartedAsNextTurn
      ? "restarted"
      : turnItem === null || turnItem.inputIntent === "queued_turn"
        ? "queued"
        : turnItem.inputIntent === "turn_start"
          ? "started"
          : mode === "restart"
            ? "restarted"
            : "steered";
    // Dispatch writes a steer as completed at once; only a provider's later completion is a read.
    const read =
      delivery !== "steered" || turnItem === null
        ? undefined
        : turnItem.status === "completed" &&
          turnItem.startedAt !== null &&
          turnItem.completedAt !== null &&
          DateTime.toEpochMillis(turnItem.completedAt) > DateTime.toEpochMillis(turnItem.startedAt);
    return {
      dispatch: dispatched,
      message,
      run,
      turnItem,
      delivery,
      ...(read === undefined ? {} : { read }),
    };
  });

  const steerQueuedRun: ThreadManagementServiceShape["steerQueuedRun"] = Effect.fn(
    "ThreadManagementService.steerQueuedRun",
  )(function* (input) {
    const target = yield* orchestrator.getThreadRecords(
      input.threadId,
      ["runs", "providerTurns", "runtimeRequests", "providerThreads", "providerSessions"],
      {
        runStatuses: ["running"],
        runningProviderTurnsOnly: true,
        runtimeRequestStatuses: ["pending"],
      },
    );
    const steerableRun = latestSteerableRun(target);
    // Early exits only; the orchestrator decides again under the thread lock.
    if (steerableRun === undefined) return false;
    const turns = providerTurnCapabilities(target, steerableRun);
    if (
      turns?.supportsActiveSteering !== true ||
      turns.activeSteeringInterruptsTools === true ||
      target.runtimeRequests.some((request) => request.status === "pending") ||
      !(yield* isProviderInstanceEnabledForProject({
        projectId: target.thread.projectId,
        instanceId: steerableRun.providerInstanceId,
      }))
    ) {
      return false;
    }
    yield* dispatch({
      type: "queued-message.promote-to-steer",
      commandId: input.commandId,
      threadId: input.threadId,
      queuedRunId: input.queuedRunId,
      targetRunId: steerableRun.id,
      unattended: true,
    });
    return true;
  });

  const submitRunOutput: ThreadManagementServiceShape["submitRunOutput"] = Effect.fn(
    "ThreadManagementService.submitRunOutput",
  )(function* (input) {
    const records = yield* orchestrator.getThreadRecords(input.threadId, ["runs"]);
    // A retry of a submission already taken answers for the run it went to, which a run asked for
    // a result since may have followed. Replaying the receipt ignores the command's run and value.
    const receipt = yield* receipts
      .getByCommandId(input.commandId)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    const anyRun = records.runs[0];
    if (Option.isSome(receipt) && receipt.value.status === "accepted" && anyRun !== undefined) {
      const replayed = yield* orchestrator.dispatch({
        type: "run.output.submit",
        commandId: input.commandId,
        threadId: input.threadId,
        runId: anyRun.id,
        value: null,
      });
      const runId = replayed.storedEvents.find(({ event }) => event.type === "run.output-submitted")
        ?.event.runId;
      if (runId !== undefined) return { runId };
    }
    const active = latestActiveRun(records);
    // A turn that ended without its result still owes it: the agent may have ended it to wait
    // for something, and answer from the turn that woke it. Only the newest started run asked for
    // one can owe it, and only while the agent's conversation still reaches it.
    const asked = records.runs
      .filter(
        (candidate) =>
          candidate.outputSchema !== undefined &&
          candidate.status !== "queued" &&
          !cancelledBeforeStart(candidate),
      )
      .toSorted((left, right) => right.ordinal - left.ordinal)[0];
    const owing = asked?.status === "completed" && asked.output === undefined ? asked : undefined;
    const forgotten =
      owing !== undefined &&
      records.runs.some((later) => later.freshContext === true && later.ordinal > owing.ordinal) &&
      contextBoundaryOrdinal(
        yield* orchestrator.getThreadRecords(input.threadId, ["runs", "turnItems"], {
          turnItemTypes: ["user_message"],
        }),
      ) > owing.ordinal;
    const owed = forgotten ? undefined : owing;
    const run = active?.outputSchema !== undefined ? active : owed;
    if (active === undefined || run?.outputSchema === undefined) {
      return yield* new ThreadManagementRunOutputRejectedError({
        threadId: input.threadId,
        problem: "This turn was not asked for a result. Reply in your message instead.",
      });
    }
    const checked = yield* checkOutput(run.outputSchema, input.json);
    if (Result.isFailure(checked)) {
      return yield* new ThreadManagementRunOutputRejectedError({
        threadId: input.threadId,
        problem: checked.failure.problem,
        ...(checked.failure.cause === undefined ? {} : { cause: checked.failure.cause }),
      });
    }
    yield* dispatch({
      type: "run.output.submit",
      commandId: input.commandId,
      threadId: input.threadId,
      runId: run.id,
      value: checked.success,
    });
    return { runId: run.id };
  });

  const readDelegatedWorkRecords = (
    input: Pick<ThreadManagementWaitInput, "projectId" | "threadId">,
  ) =>
    getProjectThreadRecords(
      input,
      ["runs", "messages", "subagents", "providerThreads", "runtimeRequests"],
      {
        messageRoles: ["user"],
        monitorNotificationsOnly: true,
        runtimeRequestStatuses: ["pending"],
        omitSettledSubagents: true,
        providerThreadsWithPendingBackgroundTasksOnly: true,
      },
    );
  // Remote follow-ups can wait on different runs of one thread, and an update rechecks them all.
  // Checks that queue behind a read share the next one. It starts after each of them asked, so it
  // is as fresh as a read of their own.
  const delegatedWorkReads = yield* RcMap.make({
    lookup: (_thread: Pick<ThreadManagementWaitInput, "projectId" | "threadId">) =>
      Effect.sync(() => ({
        lock: Semaphore.makeUnsafe(1),
        started: 0,
        latest: undefined as
          | {
              readonly read: number;
              readonly records: Effect.Success<ReturnType<typeof readDelegatedWorkRecords>>;
            }
          | undefined,
      })),
  });
  const readDelegatedWork = Effect.fnUntraced(function* (input: ThreadManagementWaitInput) {
    const shared = yield* RcMap.get(delegatedWorkReads, {
      projectId: input.projectId,
      threadId: input.threadId,
    });
    const startedBefore = shared.started;
    return yield* shared.lock.withPermit(
      Effect.gen(function* () {
        if (shared.latest === undefined || shared.latest.read <= startedBefore) {
          // Lets the other checks that the same update woke queue behind this one.
          yield* Effect.yieldNow;
          const read = ++shared.started;
          shared.latest = { read, records: yield* readDelegatedWorkRecords(input) };
        }
        return shared.latest.records;
      }),
    );
  }, Effect.scoped);

  const waitForThread: ThreadManagementServiceShape["waitForThread"] = Effect.fn(
    "ThreadManagementService.waitForThread",
  )(function* (input) {
    const loadError = (cause: unknown) =>
      new ThreadManagementProjectionLoadError({
        projectId: input.projectId,
        threadId: input.threadId,
        cause,
      });
    // Taken before the first read, so a run update between that read and
    // the subscription below still replays.
    const afterSequence = yield* orchestrator
      .getThreadEventSequence(input.threadId)
      .pipe(Effect.mapError(loadError));
    const readRunsWith = (runIds: ReadonlyArray<RunId> | undefined) =>
      getProjectThreadRecords(
        input,
        ["runs"],
        runIds === undefined ? undefined : { runIds, includeRestartContinuations: true },
      ).pipe(Effect.map(({ runs }) => runs));
    const messageRunId = (messageId: MessageId) =>
      getProjectThreadRecords(input, ["messages"], { messageIds: [messageId] }).pipe(
        Effect.map(({ messages }) => messages[0]?.runId),
      );
    // Usually the newest runs decide a wait on the thread's latest run. Read all of them when an
    // unread run could rank above the pick, or could have taken over a cancelled run's message.
    const readLatestRuns = (targetRunId?: RunId) =>
      getProjectThreadRecords(input, ["runs"], {
        latestRunLimit: WAIT_RUN_WINDOW,
        runStatuses: [...ACTIVE_RUN_STATUSES, "queued"],
      }).pipe(
        Effect.flatMap(({ runs }) =>
          waitWindowDecides(runs, targetRunId) ? Effect.succeed(runs) : readRunsWith(undefined),
        ),
      );
    const readRuns = (targetRunId?: RunId) =>
      input.runId === undefined ? readLatestRuns(targetRunId) : readRunsWith([input.runId]);
    const runs = yield* readRuns();
    const selectedRun =
      input.runId === undefined
        ? (latestUnheldRun(runs) ?? undefined)
        : runs.find((candidate) => candidate.id === input.runId);
    if (input.runId !== undefined && selectedRun === undefined) {
      return yield* new ThreadManagementRunNotFoundError({
        threadId: input.threadId,
        runId: input.runId,
      });
    }
    if (selectedRun === undefined) {
      return { threadId: input.threadId, run: null, timedOut: false };
    }
    // A declined continuation emits no event. When one blocker settles we
    // recheck all the work and subscribe to the next one.
    const continuations = yield* Queue.sliding<OrchestrationV2Run>(1);
    const watchContinuation = (run: OrchestrationV2Run) => {
      Queue.offerUnsafe(continuations, run);
    };
    const runInterrupts = yield* Queue.sliding<OrchestrationV2Run>(1);
    const watchRunInterrupt = (run: OrchestrationV2Run) => {
      Queue.offerUnsafe(runInterrupts, run);
    };
    // Stop discards an unread steer after its run ended, and a delivery effect settles without an
    // event. Watched only while a steer blocks the wait, as turn items stream constantly.
    const steerDeliveries = yield* Queue.sliding<{
      readonly runId: RunId;
      readonly afterSequence: number;
    }>(1);
    let watchedSteerRunId: RunId | undefined;
    // A restart cuts a run and continues it as a new run, and a queued message can
    // join another run's turn. Follow that chain, so a cut or joined run is not the
    // answer while the run that carries it on is pending.
    // Runs per matching event and is already covered by the waitForThread span.
    let targetRunId = selectedRun.id;
    // Set once the wait depends on the answer to a cut run's question.
    let followsAnswers = false;
    // Work counts from the run that answers, so sends queued after it are left out.
    // Refreshed on each read: a queued run gets a later ordinal when it starts behind a newer one.
    let anchorRun = selectedRun;
    const untilDelegatedWorkSettled = input.untilDelegatedWorkSettled === true;
    /** The runs, with their continuations, that the answers to a cut run's questions started. */
    const readAnswerRuns = Effect.fnUntraced(function* (cut: OrchestrationV2Run) {
      const { turnItems } = yield* getProjectThreadRecords(input, ["turnItems"], {
        turnItemRunIds: [cut.id],
        turnItemTypes: ["user_input_request"],
        turnItemStatuses: ["completed"],
      });
      const messageIds = turnItems.flatMap((item) =>
        item.type === "user_input_request"
          ? [MessageId.make(`async-answer:${item.requestId}`)]
          : [],
      );
      if (messageIds.length === 0) return undefined;
      const { messages } = yield* getProjectThreadRecords(input, ["messages"], { messageIds });
      const runIds = messages.flatMap(({ runId }) =>
        runId === null || runId === cut.id ? [] : [runId],
      );
      if (runIds.length === 0) return undefined;
      const runs = yield* readRunsWith(runIds);
      const answers = runs.filter(
        (run) => messageIds.includes(run.userMessageId) && run.outputSchema !== undefined,
      );
      const answer = answers.find((run) => run.output !== undefined) ?? answers.at(-1);
      return answer === undefined ? undefined : { runs, answer };
    });
    const owesOutput = (run: OrchestrationV2Run) =>
      input.untilOutput === true &&
      run.status === "completed" &&
      run.outputSchema !== undefined &&
      run.output === undefined;
    // A restart links the rerun of an earlier run's lost work to the thread's latest run, so only
    // the rerun's source tells whose result it owes. It answers once it has ended with that result.
    const rerunWithOutput = Effect.fnUntraced(function* (followed: ReadonlySet<RunId>) {
      const { runs: reruns } = yield* getProjectThreadRecords(input, ["runs"], {
        restartContinuationsOnly: true,
      });
      for (const rerun of reruns.toReversed()) {
        if (rerun.output === undefined || !isTerminalRunStatus(rerun.status)) continue;
        let current = rerun;
        while (current.restartContinuationOfRunId !== undefined) {
          const source = (yield* readRunsById([current.restartContinuationOfRunId]))[0];
          if (source === undefined) break;
          const owner = yield* lostWorkOwner(source);
          if (followed.has(owner.id)) return rerun;
          if (owner.ordinal >= current.ordinal) break;
          current = owner;
        }
      }
      return undefined;
    });
    const readRunsById = (runIds: ReadonlyArray<RunId>) =>
      getProjectThreadRecords(input, ["runs"], { runIds }).pipe(Effect.map(({ runs }) => runs));
    // The run whose result a rerun of `source` inherits, as the orchestrator picks it.
    const lostWorkOwner = Effect.fnUntraced(function* (source: OrchestrationV2Run) {
      const ownerIds = otherLostWorkOwners(source);
      if (ownerIds.length === 0) return source;
      const { providerTurns } = yield* getProjectThreadRecords(input, ["providerTurns"], {
        providerTurnAttemptIds: source.activeAttemptId === null ? [] : [source.activeAttemptId],
      });
      if (!isRestartNoteSource(source, providerTurns)) return source;
      const owners = yield* readRunsById(ownerIds);
      return owners.toSorted((a, b) => b.ordinal - a.ordinal)[0] ?? source;
    });
    const outcome = Effect.fnUntraced(function* (runs: ReadonlyArray<OrchestrationV2Run>) {
      const requestedId = input.runId ?? targetRunId;
      const found = runs.find((candidate) => candidate.id === requestedId);
      if (found === undefined) {
        return yield* new ThreadManagementRunNotFoundError({
          threadId: input.threadId,
          runId: requestedId,
        });
      }
      let current = found;
      let chain = runs;
      if (input.runId === undefined && found.status === "cancelled") {
        current = latestUnheldRun(runs.filter((run) => run.ordinal <= found.ordinal)) ?? found;
      } else if (found.status === "cancelled") {
        // Send now cancels the queued run. Its message can move again if the turn
        // declines it or ends without reading it, so follow the message on each read.
        const movedTo = found.joinedRunId ?? (yield* messageRunId(found.userMessageId));
        if (movedTo != null && movedTo !== found.id) {
          chain = yield* readRunsWith([movedTo]);
          current = chain.find((run) => run.id === movedTo) ?? found;
        }
      }
      // A queued wake may become blocked while this wait is already in progress.
      // Keep explicit run targets and user messages, just as delegated progress does.
      if (input.runId === undefined && untilDelegatedWorkSettled && current.status === "queued") {
        // The latest execution for the queued provider can predate the wait window.
        const { providerInstanceId } = current;
        if (
          runs.length >= WAIT_RUN_WINDOW &&
          !latestExecutedRun(runs.filter((run) => run.providerInstanceId === providerInstanceId))
        )
          chain = yield* readRunsWith(undefined);
        const { limitedRunIds } = yield* orchestrator
          .delegatedWaitState(input.threadId, { runs: chain, subagents: [] })
          .pipe(Effect.mapError(loadError));
        if (limitedRunIds.has(current.id)) {
          current =
            latestUnheldRun(
              chain.filter((run) => run.ordinal <= current.ordinal && !limitedRunIds.has(run.id)),
            ) ?? current;
        }
      }
      targetRunId = current.id;
      anchorRun = current;
      // A named wait follows only the continuations that carry on that run's own work.
      const followed = new Set([current.id]);
      const follows = (source: OrchestrationV2Run) =>
        input.runId === undefined ||
        restartContinuedRunIds(source).some((runId) => followed.has(runId));
      let latest =
        input.runId === undefined ? answeringRestartContinuation(chain, current) : current;
      let questionPending = false;
      while (input.runId !== undefined) {
        const next = follows(latest)
          ? chain.find((candidate) => candidate.restartContinuationOfRunId === latest.id)
          : undefined;
        if (next !== undefined && !followed.has(next.id)) {
          followed.add(next.id);
          latest = next;
          continue;
        }
        if (!wasCutOwingOutput(latest)) break;
        // The answer to its open question starts the run that gives the result. Checked before
        // looking for that run, so an answer committed in between is still found.
        followsAnswers = true;
        questionPending = yield* orchestrator
          .recoveredQuestionPending(input.threadId, latest)
          .pipe(Effect.mapError(loadError));
        const answered = yield* readAnswerRuns(latest);
        if (answered === undefined || followed.has(answered.answer.id)) break;
        questionPending = false;
        chain = answered.runs;
        latest = answered.answer;
        followed.add(latest.id);
      }
      if (questionPending) watchRunInterrupt(latest);
      if (input.runId !== undefined && owesOutput(latest)) {
        latest = (yield* rerunWithOutput(followed)) ?? latest;
        followed.add(latest.id);
      }
      const terminal = isTerminalRunStatus(latest.status);
      const continuationPending =
        terminal && follows(latest) && (yield* orchestrator.restartContinuationPending(latest));
      const pending = questionPending || continuationPending;
      const run =
        input.runId === undefined
          ? latest
          : withOwnLostWork(latest, (runId) => followed.has(runId));
      if (continuationPending) watchContinuation(run);
      // The turn can end before an unread steer is requeued. Check ownership last so
      // a requeue committed during the delivery check cannot pass for a read steer.
      if (
        terminal &&
        (input.untilStarted !== true || untilDelegatedWorkSettled) &&
        input.runId !== undefined &&
        found.joinedRunId === undefined &&
        anchorRun.userMessageId !== selectedRun.userMessageId
      ) {
        const messageId = selectedRun.userMessageId;
        const afterSequence = yield* orchestrator
          .getThreadEventSequence(input.threadId)
          .pipe(Effect.mapError(loadError));
        const unread = yield* orchestrator
          .hasUnreadSteer(input.threadId, messageId)
          .pipe(Effect.mapError(loadError));
        if (unread && watchedSteerRunId !== anchorRun.id) {
          watchedSteerRunId = anchorRun.id;
          Queue.offerUnsafe(steerDeliveries, { runId: anchorRun.id, afterSequence });
        }
        if (unread || (yield* messageRunId(messageId)) !== anchorRun.id) {
          return { run, held: true, settled: false };
        }
      }
      return {
        run,
        held: false,
        settled:
          (terminal && !pending && !owesOutput(run)) ||
          (input.untilStarted === true && run.status !== "queued"),
      };
    });
    const delegatedWorkResult = Effect.fnUntraced(function* (
      run: OrchestrationV2Run,
      all: Effect.Success<ReturnType<typeof readDelegatedWork>>,
    ) {
      // A named run removed before it started has no work; another run's reply is not its answer.
      if (input.runId !== undefined && neverStarted(run)) return { resultRun: run, runs: [] };
      // A run's work is its own tasks and the wakes they lead to, not what a message sent to the
      // thread after it started: that would hold it until the whole queue drains. A later run
      // counts when it continues a counted run or wakes for one. Notifications without a source
      // run still count when they start a run on their own.
      const laterRuns = all.runs
        .filter((run) => input.runId !== undefined && run.ordinal > anchorRun.ordinal)
        .toSorted((a, b) => a.ordinal - b.ordinal);
      const laterMessages =
        laterRuns.length === 0
          ? []
          : (yield* getProjectThreadRecords(input, ["messages"], {
              messageRoles: ["user"],
              messageRunIds: laterRuns.map((run) => run.id),
            })).messages;
      // Clients choose message ids, so the suffix may not be a request id.
      const answerRequestIds = laterMessages
        .filter((message) => message.id.startsWith("async-answer:"))
        .map((message) => message.id.slice("async-answer:".length))
        .filter(isRuntimeRequestId);
      const answeredRunByMessageId = new Map<string, RunId>();
      if (answerRequestIds.length > 0) {
        const { turnItems } = yield* getProjectThreadRecords(input, ["turnItems"], {
          turnItemRequestIds: answerRequestIds,
          turnItemTypes: ["user_input_request"],
          turnItemStatuses: ["completed"],
        });
        const nodeIdsWithoutRun = turnItems.flatMap((item) =>
          item.type === "user_input_request" && item.runId === null && item.nodeId !== null
            ? [item.nodeId]
            : [],
        );
        const nodeRunById =
          nodeIdsWithoutRun.length === 0
            ? new Map<NodeId, RunId>()
            : new Map(
                (yield* getProjectThreadRecords(input, ["nodes"], {
                  nodeIds: nodeIdsWithoutRun,
                })).nodes.flatMap((node) =>
                  node.runId === null ? [] : [[node.id, node.runId] as const],
                ),
              );
        for (const item of turnItems) {
          if (item.type !== "user_input_request") continue;
          const runId =
            item.runId ?? (item.nodeId === null ? undefined : nodeRunById.get(item.nodeId));
          if (runId !== undefined)
            answeredRunByMessageId.set(`async-answer:${item.requestId}`, runId);
        }
      }
      const messagesByRun = Map.groupBy(laterMessages, (message) => message.runId);
      const runsById = new Map(all.runs.map((run) => [run.id, run]));
      const dropped = new Set<RunId>();
      const continuesKeptWork = (source: OrchestrationV2Run) =>
        restartContinuedRunIds(source).some((runId) => !dropped.has(runId));
      // Work an earlier run left open is that run's, unless the answering run continues it.
      if (input.runId !== undefined) {
        const continued = new Set([anchorRun.id]);
        for (const runId of continued) {
          const sourceId = runsById.get(runId)?.restartContinuationOfRunId;
          const source = sourceId === undefined ? undefined : runsById.get(sourceId);
          if (source === undefined) continue;
          for (const ownerId of restartContinuedRunIds(source)) continued.add(ownerId);
        }
        for (const run of all.runs) {
          if (run.ordinal < anchorRun.ordinal && !continued.has(run.id)) dropped.add(run.id);
        }
      }
      // Background wakes name no source run. After a restart reran only other runs' work, they
      // report that work until a run of this wait starts more.
      let wakesAreOthers = false;
      for (const run of laterRuns) {
        if (run.restartContinuationOfRunId !== undefined) {
          const source = runsById.get(run.restartContinuationOfRunId);
          wakesAreOthers =
            source === undefined
              ? dropped.has(run.restartContinuationOfRunId)
              : !continuesKeptWork(source);
          if (wakesAreOthers) dropped.add(run.id);
          continue;
        }
        const own = messagesByRun.get(run.id) ?? [];
        const wakes = own.flatMap((message) => {
          if (message.delegatedCompletion !== undefined) {
            return [message.delegatedCompletion.parentRunId];
          }
          const sourceRunId = message.notification?.sourceRunId;
          if (sourceRunId !== undefined) return [sourceRunId];
          const answeredRunId = answeredRunByMessageId.get(message.id);
          return answeredRunId === undefined ? [] : [answeredRunId];
        });
        if (wakes.some((parentRunId) => !dropped.has(parentRunId))) {
          wakesAreOthers = false;
          continue;
        }
        if (
          wakes.length > 0 ||
          own.some((message) => message.notification === undefined) ||
          (wakesAreOthers && own.some(reportsBackgroundWork))
        )
          dropped.add(run.id);
      }
      const kept = (runId: RunId | null | undefined) => runId == null || !dropped.has(runId);
      const records = {
        ...all,
        runs: all.runs.filter((run) => kept(run.id)).map((run) => withOwnLostWork(run, kept)),
        // A held answer keeps the wait open, and only its message tells it from a held wake.
        messages: [...all.messages, ...laterMessages].filter((message) => kept(message.runId)),
        subagents: all.subagents.filter((task) => kept(task.runId)),
        providerThreads: all.providerThreads.map((thread) => ({
          ...thread,
          pendingBackgroundTasks: thread.pendingBackgroundTasks?.filter((task) => kept(task.runId)),
        })),
      };
      const isWake = Effect.fnUntraced(function* (run: OrchestrationV2Run) {
        // A named wait already read the messages of every run that can be a wake.
        const own =
          input.runId === undefined
            ? (yield* getProjectThreadRecords(input, ["messages"], {
                messageRoles: ["user"],
                messageRunIds: [run.id],
              })).messages
            : (messagesByRun.get(run.id) ?? []);
        // A message steered into the wake asks something of it.
        return (
          own.length > 0 &&
          own.every(
            (message) =>
              message.notification !== undefined || message.delegatedCompletion !== undefined,
          )
        );
      });
      const hasReport = Effect.fnUntraced(function* (run: OrchestrationV2Run) {
        if (run.output !== undefined) return true;
        const { turnItems } = yield* getProjectThreadRecords(input, ["turnItems"], {
          turnItemTypes: ["assistant_message"],
          turnItemRunIds: [run.id],
        });
        return turnItems.some(
          (item) => item.type === "assistant_message" && item.text.trim().length > 0,
        );
      });
      // Callers read only the named run, so a wake that ended without a reply names the run that
      // reported before it. Looking back stops at a turn that was asked something and said nothing.
      const reportingRun = Effect.fnUntraced(function* (last: OrchestrationV2Run) {
        if (last.status !== "completed" || !(yield* isWake(last)) || (yield* hasReport(last)))
          return last;
        for (const earlier of delegatedTaskReportRuns(records, last)) {
          if (yield* hasReport(earlier)) return earlier;
          if (!(yield* isWake(earlier))) break;
        }
        return last;
      });
      const { limitedRunIds, subagents } = yield* orchestrator
        .delegatedWaitState(input.threadId, { runs: all.runs, subagents: records.subagents })
        .pipe(Effect.mapError(loadError));
      const progress = delegatedTaskProgress({ ...records, subagents }, { limitedRunIds });
      // A thread rolled back past all its work, with nothing left running, has no answer to wait for.
      if (
        progress.resultRun === undefined &&
        records.runs.every((run) => isTerminalRunStatus(run.status))
      ) {
        return { resultRun: latestRun(records), runs: records.runs };
      }
      if (progress.state !== "result_available" || progress.resultRun === undefined)
        return { resultRun: undefined, runs: records.runs };
      // The thread-wide check would count the runs left out above, so check the kept runs from
      // the result on, as that check does.
      const resultRun = progress.resultRun;
      if (
        yield* orchestrator
          .recoveredQuestionPending(input.threadId, resultRun, all.runtimeRequests)
          .pipe(Effect.mapError(loadError))
      ) {
        watchRunInterrupt(resultRun);
        return { resultRun: undefined, runs: records.runs };
      }
      if (dropped.size === 0) {
        const pending = yield* orchestrator
          .delegatedTaskResultPending(input.threadId, undefined, watchContinuation)
          .pipe(Effect.mapError(loadError));
        return {
          resultRun: pending ? undefined : yield* reportingRun(resultRun),
          runs: records.runs,
        };
      }
      const pending = yield* Effect.findFirst(
        all.runs.filter(
          (run) =>
            continuesKeptWork(run) &&
            (dropped.has(run.id) || run.id === resultRun.id || runRanAfter(run, resultRun)),
        ),
        orchestrator.restartContinuationPending,
      );
      if (Option.isSome(pending)) watchContinuation(pending.value);
      return {
        resultRun: Option.isSome(pending) ? undefined : yield* reportingRun(resultRun),
        runs: records.runs,
      };
    });
    // A live question holds its run, so it counts while that run works. A message question's answer
    // can start a run of its own, so it also counts after the run that asked it ended.
    const openQuestions = Effect.fnUntraced(function* (
      runs: ReadonlyArray<OrchestrationV2Run>,
      runtimeRequests: Effect.Success<ReturnType<typeof readDelegatedWork>>["runtimeRequests"],
    ) {
      const active = runs.filter(
        (run) => !isTerminalRunStatus(run.status) && run.status !== "queued",
      );
      const questions = runtimeRequests.filter((request) => request.kind === "user_input");
      const ids: RuntimeRequestId[] = [];
      if (questions.length > 0) {
        const { nodes } = yield* getProjectThreadRecords(input, ["nodes"], {
          nodeIds: questions.map((question) => question.nodeId),
        });
        for (const { id, nodeId, responseCapability } of questions) {
          const { type } = responseCapability;
          const asking = type === "message" ? runs : type === "live" ? active : [];
          const node = nodes.find((candidate) => candidate.id === nodeId);
          if (asking.some((run) => run.id === node?.runId)) ids.push(id);
        }
      }
      return ids.toSorted();
    });
    const evaluate = Effect.fn("orchestrationV2.threadManagement.evaluate")(function* (
      runs: ReadonlyArray<OrchestrationV2Run>,
    ) {
      const current = yield* outcome(runs);
      const work =
        current.settled && untilDelegatedWorkSettled ? yield* readDelegatedWork(input) : undefined;
      // Only the runs whose work holds this wait open can ask its caller a question.
      const delegated =
        work === undefined ? undefined : yield* delegatedWorkResult(current.run, work);
      if (input.questionCursor !== undefined && !current.held) {
        // A question answered after the result was read still counts as open. Otherwise no task
        // would follow the run its answer started.
        const requests =
          current.run.status === "queued"
            ? []
            : (
                work ??
                (yield* getProjectThreadRecords(input, ["runtimeRequests"], {
                  runtimeRequestStatuses: ["pending"],
                }))
              ).runtimeRequests;
        const asking = delegated?.runs ?? [current.run];
        const pendingQuestionRequestIds = yield* openQuestions(asking, requests);
        const resultRun = delegated?.resultRun;
        if (canonicalJsonDigest(pendingQuestionRequestIds) !== input.questionCursor) {
          return { ...current, settled: true, resultRun, pendingQuestionRequestIds };
        }
      }
      if (!delegated) return { ...current, resultRun: undefined };
      return {
        ...current,
        settled: delegated.resultRun !== undefined,
        resultRun: delegated.resultRun,
      };
    });
    const settledResult = (current: Effect.Success<ReturnType<typeof evaluate>>) => ({
      threadId: input.threadId,
      run: current.run,
      timedOut: !current.settled,
      ...("pendingQuestionRequestIds" in current
        ? { pendingQuestionRequestIds: current.pendingQuestionRequestIds }
        : {}),
      ...(current.resultRun === undefined ? {} : { resultRun: current.resultRun }),
    });
    const initial = yield* evaluate(runs);
    if (initial.settled) return settledResult(initial);

    const steerDeliverySettled = Stream.fromQueue(steerDeliveries).pipe(
      Stream.switchMap(({ runId, afterSequence }) => {
        const messageId = selectedRun.userMessageId;
        return Stream.merge(
          Stream.fromEffect(
            orchestrator.awaitActiveSteerDelivery(input.threadId, { messageId, runId }),
          ),
          orchestrator
            .streamStoredEventsFrom({
              threadId: input.threadId,
              afterSequence,
              eventType: "turn-item.updated",
            })
            .pipe(
              Stream.mapError(loadError),
              Stream.filter(
                ({ event }) =>
                  event.type === "turn-item.updated" &&
                  event.payload.type === "user_message" &&
                  event.payload.messageId === messageId,
              ),
            ),
        );
      }),
    );
    const wait = Stream.merge(
      Stream.mergeAll(
        (
          [
            "run.updated",
            "thread.deleted",
            ...(input.questionCursor === undefined && !untilDelegatedWorkSettled && !followsAnswers
              ? []
              : (["runtime-request.updated"] as const)),
            ...(input.untilOutput === true ? (["run.output-submitted"] as const) : []),
            // A newly queued delivery or a change to its parent's resume choice
            // can settle a delegated wait without a run status change.
            ...(untilDelegatedWorkSettled
              ? ([
                  "run.created",
                  "thread.metadata-updated",
                  "thread.settled",
                  "thread.archived",
                  "subagent.updated",
                  "provider-thread.updated",
                ] as const)
              : []),
          ] as const
        ).map((eventType) =>
          orchestrator.streamStoredEventsFrom({
            threadId: input.threadId,
            afterSequence,
            eventType,
          }),
        ),
        { concurrency: "unbounded" },
      ).pipe(
        Stream.mapError(loadError),
        Stream.filter(
          (stored) =>
            untilDelegatedWorkSettled ||
            stored.event.type !== "run.updated" ||
            stored.event.payload.id === targetRunId ||
            (followsAnswers && stored.event.payload.userMessageId.startsWith("async-answer:")) ||
            (input.runId !== undefined &&
              stored.event.payload.userMessageId === selectedRun.userMessageId) ||
            (input.runId === undefined && stored.event.payload.ordinal < selectedRun.ordinal) ||
            stored.event.payload.restartContinuationOfRunId !== undefined ||
            isTerminalRunStatus(stored.event.payload.status),
        ),
      ),
      Stream.merge(
        Stream.fromQueue(continuations).pipe(
          Stream.switchMap((run) => Stream.fromEffect(orchestrator.awaitRestartContinuation(run))),
        ),
        Stream.fromQueue(runInterrupts).pipe(
          Stream.switchMap((run) =>
            Stream.fromEffect(orchestrator.awaitRunInterrupt(input.threadId, run.id)),
          ),
        ),
      ),
    ).pipe(
      Stream.merge(steerDeliverySettled),
      Stream.mapEffect(() => readRuns(targetRunId).pipe(Effect.flatMap(evaluate))),
      Stream.filter((current) => current.settled),
      Stream.runHead,
      Effect.timeoutOption(Duration.millis(Math.max(1, input.timeoutMs))),
      Effect.raceFirst(Effect.as(input.giveUp ?? Effect.never, Option.none())),
    );
    const waited = Option.flatten(yield* wait);
    if (Option.isSome(waited)) return settledResult(waited.value);
    // The run may have reached a terminal status while the timeout was
    // winning the race; the final projection read decides what actually
    // happened, so only a still-active run counts as timed out.
    return settledResult(yield* readRuns(targetRunId).pipe(Effect.flatMap(evaluate)));
  });

  const awaitUserSteer: ThreadManagementServiceShape["awaitUserSteer"] = Effect.fn(
    "ThreadManagementService.awaitUserSteer",
  )(
    function* (threadId) {
      // Taken before the read, so a steer sent in between still arrives below.
      const afterSequence = yield* orchestrator.getThreadEventSequence(threadId);
      const { runs } = yield* orchestrator.getThreadRecords(threadId, ["runs"], {
        runStatuses: ACTIVE_RUN_STATUSES,
      });
      const isUserSteer = (
        item: OrchestrationV2TurnItem,
      ): item is Extract<OrchestrationV2TurnItem, { readonly type: "user_message" }> =>
        item.type === "user_message" &&
        (item.inputIntent === "steer" || item.inputIntent === "promoted_queued_to_steer") &&
        isDirectUserMessage(item) &&
        // A live question got its answer directly, and the record of it sits under the question. An
        // answer sent as a message steers the turn like any other.
        (!item.messageId.startsWith("async-answer:") ||
          runs.some((run) => run.rootNodeId === item.nodeId));
      const { turnItems } = yield* orchestrator.getThreadRecords(threadId, ["turnItems"], {
        turnItemTypes: ["user_message"],
        turnItemRunIds: runs.map((run) => run.id),
      });
      const known = turnItems.filter(isUserSteer);
      const now = yield* Clock.currentTimeMillis;
      let unread = false;
      for (const { messageId, startedAt } of known) {
        // A CLI that never reports reading a steer would otherwise end every wait at once.
        if (
          startedAt !== null &&
          now - DateTime.toEpochMillis(startedAt) < UNREAD_STEER_ENDS_WAITS_MS
        ) {
          unread ||= yield* orchestrator.hasUnreadSteer(threadId, messageId);
        }
      }
      if (!unread) {
        const knownIds = new Set(known.map((item) => item.id));
        yield* orchestrator
          .streamStoredEventsFrom({ threadId, afterSequence, eventType: "turn-item.updated" })
          .pipe(
            Stream.filter(
              ({ event }) =>
                event.type === "turn-item.updated" &&
                isUserSteer(event.payload) &&
                !knownIds.has(event.payload.id),
            ),
            Stream.runHead,
          );
      }
      // The provider must have the message before the tool returns, or its agent goes on without
      // it. Bounded, as some providers take a steer only once the tool has returned.
      yield* orchestrator
        .awaitActiveSteerDelivery(threadId)
        .pipe(Effect.timeoutOption(STEER_DELIVERY_WAIT_MS));
    },
    // Without the watch, a wait still ends on its own.
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.logWarning("orchestration-v2.user-steer-watch-failed", { cause }).pipe(
            Effect.andThen(Effect.never),
          ),
    ),
  );

  const closeAfterRun: ThreadManagementServiceShape["closeAfterRun"] = Effect.fn(
    "orchestrationV2.threadManagement.closeAfterRun",
  )(function* (input) {
    const requestedAt = yield* DateTime.now;
    const requestedSequence = yield* orchestrator.getThreadEventSequence(input.threadId);
    const { run } = yield* waitForThread({ ...input, timeoutMs: AFTER_RUN_WAIT_MS });
    if (run?.status !== "completed") return;
    // Closing now would cancel a restart's rerun of an earlier run's work, which the wait skips.
    if (yield* orchestrator.restartContinuationPending(run))
      yield* orchestrator.awaitRestartContinuation(run);
    // A message steered into this run and read after the request supersedes it.
    const { turnItems } = yield* getProjectThreadRecords(input, ["turnItems"], {
      turnItemRunIds: [run.id],
      turnItemTypes: ["user_message"],
    });
    if (
      turnItems.some(
        (item) =>
          item.type === "user_message" &&
          (item.inputIntent === "steer" || item.inputIntent === "promoted_queued_to_steer") &&
          item.completedAt !== null &&
          !DateTime.isLessThan(DateTime.makeUnsafe(item.completedAt), requestedAt),
      )
    )
      return;
    const afterSequence = yield* orchestrator.getThreadEventSequence(input.threadId);
    const tryAction = Effect.gen(function* () {
      const sequence = yield* orchestrator.getThreadEventSequence(input.threadId);
      const records = yield* getProjectThreadRecords(input, ["runs"]);
      // An explicit unsettle after the request cancels it, even on an active thread. A new run's
      // dispatch also emits thread.unsettled, but clears the override instead of pinning it active.
      const unsettled = yield* orchestrator
        .streamStoredEventsFrom({
          threadId: input.threadId,
          afterSequence: requestedSequence,
          throughSequence: sequence,
          eventType: "thread.unsettled",
        })
        .pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "thread.unsettled" &&
              stored.event.payload.settledOverride === "active",
          ),
          Stream.runHead,
        );
      if (Option.isSome(unsettled)) return true;
      // Both actions end every watch; one the agent started after asking must outlive it.
      if (
        threadPullRequestsOf(records.thread).some(
          (link) =>
            link.watch !== undefined &&
            !DateTime.isLessThan(DateTime.makeUnsafe(link.watch.startedAt), requestedAt),
        )
      )
        return true;
      // A message removed from the queue, or moved into this turn by Send now, leaves a run that
      // never started. It did nothing, so it does not supersede the request.
      const following = records.runs.filter(
        (candidate) => candidate.ordinal > run.ordinal && !cancelledBeforeStart(candidate),
      );
      if (following.length > 0) {
        const { messages } = yield* getProjectThreadRecords(input, ["messages"], {
          messageRunIds: following.map((candidate) => candidate.id),
          messageRoles: ["user"],
        });
        const automaticMessageIds = new Set(
          messages
            .filter(
              (message) =>
                message.role === "user" &&
                (message.notification !== undefined || message.delegatedCompletion !== undefined),
            )
            .map((message) => message.id),
        );
        if (
          messages.some((message) => !automaticMessageIds.has(message.id)) ||
          following.some((candidate) => !automaticMessageIds.has(candidate.userMessageId))
        ) {
          return true;
        }
        if (
          following.some(
            (candidate) => candidate.status !== "queued" && !isTerminalRunStatus(candidate.status),
          )
        )
          return false;
        // A wake cancelled before it started (its result was already read in-turn) did nothing.
        if (
          following.some(
            (candidate) =>
              candidate.status !== "queued" &&
              candidate.status !== "completed" &&
              !cancelledBeforeStart(candidate),
          )
        )
          return true;
      }
      const latest = latestRun(records);
      if (latest === undefined) return true;
      return yield* orchestrator
        .closeThreadIfUnchanged({
          action: input.action,
          commandId: CommandId.make(`server:${input.action}-after-run:${input.runId}:${sequence}`),
          threadId: input.threadId,
          expectedLatestRunId: latest.id,
          requestedAt,
          requestedSequence,
        })
        .pipe(
          Effect.as(true),
          // A notification can start between the projection read and the guarded dispatch.
          Effect.catchTags({
            OrchestratorDispatchError: () => Effect.succeed(false),
            OrchestratorCommandPreviouslyRejectedError: () => Effect.succeed(false),
          }),
        );
    });
    // Work that ends by itself can still owe a follow-up turn, which archiving now would drop.
    // Stop drops those, so only after it does an ended item leave nothing to wait for.
    let stopRequested = false;
    yield* Stream.fromEffect(tryAction).pipe(
      Stream.concat(
        Stream.mergeAll(
          // Background work can end without another run, and nothing else archives the thread later.
          (input.action === "archive"
            ? (["run.updated", "provider-thread.updated", "turn-item.updated"] as const)
            : (["run.updated"] as const)
          ).map((eventType) =>
            orchestrator.streamStoredEventsFrom({
              threadId: input.threadId,
              afterSequence,
              eventType,
            }),
          ),
          { concurrency: "unbounded" },
        ).pipe(
          Stream.filter(({ event }) => {
            if (event.type !== "turn-item.updated") return true;
            if (event.payload.type === "run_interrupt_request") stopRequested = true;
            return stopRequested && turnItemUpdateCanEndBackgroundWork(event.payload);
          }),
          Stream.mapEffect(() => tryAction),
        ),
      ),
      Stream.filter((done) => done),
      Stream.runHead,
      Effect.timeoutOption(Duration.millis(AFTER_RUN_WAIT_MS)),
    );
  });

  const closeThread: ThreadManagementServiceShape["closeThread"] = Effect.fn(
    "orchestrationV2.threadManagement.closeThread",
  )(function* (input) {
    const shell = input.byOwnAgent ? yield* orchestrator.getThreadShell(input.threadId) : null;
    if (shell != null && shell.activeRunId !== null) {
      // Whatever cancels this request also cancels an older one, so only the newest waits.
      yield* closeAfterRun({
        action: input.action,
        projectId: shell.projectId,
        threadId: shell.id,
        runId: shell.activeRunId,
      }).pipe(
        Effect.ignoreCause({ log: true }),
        FiberMap.run(pendingCloses, `${input.action}:${shell.id}`),
      );
      return input.action === "archive"
        ? ({ archivesWhenTurnEnds: true } as const)
        : ({ settlesWhenTurnEnds: true } as const);
    }
    const result = yield* dispatch({
      type: `thread.${input.action}`,
      commandId: input.commandId,
      threadId: input.threadId,
    });
    return { sequence: result.sequence };
  });

  const interruptThread: ThreadManagementServiceShape["interruptThread"] = Effect.fn(
    "ThreadManagementService.interruptThread",
  )(function* (input) {
    const explicitRun =
      input.runId === undefined
        ? undefined
        : (yield* getProjectThreadRecords(input, ["runs"], { runIds: [input.runId] })).runs[0];
    if (input.runId !== undefined && explicitRun === undefined) {
      return yield* new ThreadManagementRunNotFoundError({
        threadId: input.threadId,
        runId: input.runId,
      });
    }
    if (input.followRestart === true && explicitRun !== undefined) {
      const result = yield* orchestrator.interruptRunFollowingRestart({
        type: "run.interrupt",
        threadId: input.threadId,
        commandId: input.commandId,
        runId: explicitRun.id,
        ...(input.reason === undefined ? {} : { reason: input.reason }),
        ...(input.stoppedBy === undefined ? {} : { stoppedBy: input.stoppedBy }),
      });
      if (result.dispatch !== undefined) {
        return { type: "interrupt_requested", run: result.run, dispatch: result.dispatch } as const;
      }
      if (!isTerminalRunStatus(result.run.status)) {
        return yield* new ThreadManagementThreadNotInterruptibleError({
          threadId: input.threadId,
          runId: result.run.id,
        });
      }
      return {
        type: "already_terminal",
        run: { ...result.run, status: result.run.status },
      } as const;
    }
    if (explicitRun !== undefined && isTerminalRunStatus(explicitRun.status)) {
      return {
        type: "already_terminal",
        run: explicitRun as OrchestrationV2Run & {
          readonly status: ThreadManagementTerminalRunStatus;
        },
      } as const;
    }
    const requestStop = (
      run: OrchestrationV2Run,
      command: Parameters<typeof orchestrator.dispatch>[0],
    ) =>
      orchestrator.dispatch(command).pipe(
        Effect.map((dispatch) => ({ type: "interrupt_requested", run, dispatch }) as const),
        Effect.catchTags({
          // The run can end between the read above and the dispatch, which then refuses it.
          OrchestratorDispatchError: Effect.fnUntraced(function* (error) {
            const { runs } = yield* getProjectThreadRecords(input, ["runs"], { runIds: [run.id] });
            const current = runs.find((candidate) => candidate.id === run.id);
            if (current === undefined || !isTerminalRunStatus(current.status)) return yield* error;
            return {
              type: "already_terminal",
              run: { ...current, status: current.status },
            } as const;
          }),
        }),
      );
    if (explicitRun?.status === "queued") {
      return yield* requestStop(explicitRun, {
        type: "queued-run.cancel",
        commandId: input.commandId,
        threadId: input.threadId,
        runId: explicitRun.id,
      });
    }
    const interruptibleRun = latestActiveRun(
      yield* getProjectThreadRecords(input, ["runs"], { runStatuses: ACTIVE_RUN_STATUSES }),
    );
    if (explicitRun !== undefined && interruptibleRun?.id !== explicitRun.id) {
      // The named run may have finished between the two reads.
      const { runs } = yield* getProjectThreadRecords(input, ["runs"], {
        runIds: [explicitRun.id],
      });
      const current = runs[0];
      if (current !== undefined && isTerminalRunStatus(current.status)) {
        return { type: "already_terminal", run: { ...current, status: current.status } } as const;
      }
      return yield* new ThreadManagementThreadNotInterruptibleError({
        threadId: input.threadId,
        runId: explicitRun.id,
      });
    }
    if (interruptibleRun === undefined) return { type: "no_active_run" } as const;
    return yield* requestStop(interruptibleRun, {
      type: "run.interrupt",
      commandId: input.commandId,
      threadId: input.threadId,
      runId: interruptibleRun.id,
      ...(input.reason === undefined ? {} : { reason: input.reason }),
      ...(input.stoppedBy === undefined ? {} : { stoppedBy: input.stoppedBy }),
    });
  });

  const forceStopThread: ThreadManagementServiceShape["forceStopThread"] = Effect.fn(
    "ThreadManagementService.forceStopThread",
  )(
    function* (input) {
      // Under the thread lock no new run can be created between the check and the kill. The
      // settlement below dispatches, which takes that lock itself, so it runs after release.
      const { providerThreads, providerTurn, target, killed } = yield* threadDispatch.withLock(
        input.threadId,
        Effect.gen(function* () {
          const records = yield* orchestrator.getThreadRecords(
            input.threadId,
            ["runs", "providerThreads"],
            { stopRunIds: [] },
          );
          const limit = yield* DispatchModeLimit;
          const exceeded =
            limit === undefined ? undefined : exceededDispatchModeLimit(limit, records.thread);
          if (limit !== undefined && exceeded !== undefined) {
            if (limit.refused !== undefined) {
              yield* Ref.set(limit.refused, {
                threadId: input.threadId,
                runtimeMode: records.thread.runtimeMode,
                interactionMode: records.thread.interactionMode,
                mode: exceeded,
              });
            }
            return yield* new OrchestrationV2ForceStopThreadError({ threadId: input.threadId });
          }
          // The run Force stop acts on: the active one, else the latest that started. Queued
          // follow-ups never ran, so they neither count as targets nor supersede the request.
          const target =
            latestActiveRun(records) ??
            records.runs
              .filter((run) => run.status !== "queued")
              .reduce<OrchestrationV2Run | undefined>(
                (current, run) =>
                  current === undefined || run.ordinal > current.ordinal ? run : current,
                undefined,
              );
          if (input.runId !== undefined && input.runId !== target?.id) {
            return yield* new OrchestrationV2ForceStopThreadError({
              threadId: input.threadId,
              reason: "superseded",
            });
          }
          const providerTurn =
            target === undefined
              ? undefined
              : (yield* orchestrator.getThreadRecords(input.threadId, ["providerTurns"], {
                  providerTurnAttemptId: target.activeAttemptId,
                })).providerTurns.findLast(
                  (turn) => !isActiveRun(target) || turn.status === "running",
                );
          // Shared scopes are never tracked per thread, so this only kills the thread's own agent.
          const killed = yield* agentScope.kill(input.threadId);
          return { providerThreads: records.providerThreads, providerTurn, target, killed };
        }),
      );
      const sessionIds = new Set(
        providerThreads.flatMap((providerThread) =>
          providerThread.appThreadId === input.threadId && providerThread.providerSessionId !== null
            ? [providerThread.providerSessionId]
            : [],
        ),
      );
      // A run that already ended may still hold background work; settling it is a no-op otherwise.
      const run = target;
      if (run !== undefined) {
        const active = isActiveRun(run);
        const commandId = CommandId.make(
          `server:force-stop:${run.id}:${yield* Clock.currentTimeMillis}`,
        );
        yield* providerTurn === undefined && !active
          ? Effect.void
          : providerTurn === undefined
            ? orchestrator.dispatch({
                type: "run.interrupt",
                commandId,
                threadId: input.threadId,
                runId: run.id,
                reason: FORCE_STOP_REASON,
                allowAlreadySettled: true,
              })
            : orchestrator.dispatch({
                type: "thread.background-work.settle",
                commandId,
                threadId: input.threadId,
                providerThreadId: providerTurn.providerThreadId,
                providerTurnId: providerTurn.id,
                reason: FORCE_STOP_REASON,
              });
      }
      const ownProviderThreadIds = providerThreads.flatMap((providerThread) =>
        providerThread.appThreadId === input.threadId ? [providerThread.id] : [],
      );
      // Settling the target can promote a queued follow-up onto the same session; that run is
      // not Force stop's to end. Only a newer run bound to a provider thread on this session
      // counts. The run-end reaction promotes after the settlement commits, so an unheld queued
      // run counts too. An unreadable thread counts as one, so its sessions are kept.
      const throughRunOrdinal = target?.ordinal ?? 0;
      const laterRunOnSession = (providerSessionId: ProviderSessionId) =>
        orchestrator
          .getThreadRecords(input.threadId, ["runs", "providerThreads"], {
            runStatuses: [...ACTIVE_RUN_STATUSES, "queued"],
          })
          .pipe(
            Effect.map(({ runs, providerThreads }) => {
              const onSession = new Set(
                providerThreads.flatMap((providerThread) =>
                  providerThread.providerSessionId === providerSessionId ? [providerThread.id] : [],
                ),
              );
              return runs.some(
                (run) =>
                  run.ordinal > throughRunOrdinal &&
                  (isActiveRun(run) || (run.status === "queued" && run.queueHeld !== true)) &&
                  run.providerThreadId !== null &&
                  onSession.has(run.providerThreadId),
              );
            }),
            Effect.orElseSucceed(() => true),
          );
      const detach = (providerSessionId: ProviderSessionId) =>
        sessions
          .detach({ providerSessionId, threadId: input.threadId, detail: FORCE_STOP_REASON })
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestration-v2.force-stop-detach-failed", {
                threadId: input.threadId,
                cause,
              }),
            ),
            Effect.forkIn(layerScope),
          );
      let shared = false;
      const sharedWith = new Set<ThreadId>();
      const releases: Array<{
        readonly providerSessionId: ProviderSessionId;
        readonly fiber: Fiber.Fiber<boolean, ProviderSessionManager.ProviderSessionManagerV2Error>;
      }> = [];
      for (const providerSessionId of sessionIds) {
        if (!(yield* sessions.isLive(providerSessionId))) continue;
        // Decided just before teardown, so the reply matches what happens to the process.
        const others = yield* sessions.otherWorkingThreads({
          providerSessionId,
          threadId: input.threadId,
        });
        for (const threadId of others) sharedWith.add(threadId);
        if (others.length > 0) {
          shared = true;
          yield* detach(providerSessionId);
          continue;
        }
        // The session manager re-checks atomically with turn starts and keeps a session a
        // sibling began using in the meantime.
        const fiber = yield* sessions
          .releaseUnlessBusy({
            providerSessionId,
            ownProviderThreadIds,
            throughRunOrdinal,
            // A promoted follow-up may not have marked its turn busy yet.
            keepIf: laterRunOnSession(providerSessionId),
            retireProcess: true,
            reason: "manual_shutdown",
            detail: FORCE_STOP_REASON,
          })
          .pipe(Effect.forkIn(layerScope));
        releases.push({ providerSessionId, fiber });
      }
      // Teardown waits on the provider's own exit paths; past this bound it keeps going on its own.
      let releasing = false;
      for (const release of releases) {
        const released = yield* Fiber.join(release.fiber).pipe(
          Effect.timeoutOption(FORCE_STOP_RELEASE_WAIT),
        );
        if (Option.isNone(released)) {
          releasing = true;
        } else if (!released.value && !(yield* laterRunOnSession(release.providerSessionId))) {
          shared = true;
          yield* detach(release.providerSessionId);
        }
      }
      return {
        outcome: killed ? "killed" : shared ? "shared" : releasing ? "releasing" : "released",
        sharedWithThreadIds: [...sharedWith],
      } as const;
    },
    (effect, input) =>
      effect.pipe(
        Effect.mapError((cause) =>
          isForceStopThreadError(cause)
            ? cause
            : new OrchestrationV2ForceStopThreadError({ threadId: input.threadId, cause }),
        ),
      ),
  );

  const stopWorkflow: ThreadManagementServiceShape["stopWorkflow"] = Effect.fn(
    "ThreadManagementService.stopWorkflow",
  )(
    function* (input) {
      const readUnavailable = <A, E>(effect: Effect.Effect<A, E>) =>
        effect.pipe(
          Effect.mapError(
            (cause) =>
              new OrchestrationV2StopWorkflowError({ ...input, reason: "unavailable", cause }),
          ),
        );
      const records = yield* readUnavailable(
        orchestrator.getThreadRecords(input.threadId, ["subagents"], {
          subagentIds: [input.subagentId],
        }),
      );
      if (records.thread.deletedAt !== null) {
        return yield* new OrchestrationV2StopWorkflowError({ ...input, reason: "unavailable" });
      }
      // Check mode limits under the lock so users cannot raise modes between validation and Stop.
      const limit = yield* DispatchModeLimit;
      const exceeded =
        limit === undefined ? undefined : exceededDispatchModeLimit(limit, records.thread);
      if (limit !== undefined && exceeded !== undefined) {
        if (limit.refused !== undefined) {
          yield* Ref.set(limit.refused, {
            threadId: input.threadId,
            runtimeMode: records.thread.runtimeMode,
            interactionMode: records.thread.interactionMode,
            mode: exceeded,
          });
        }
        return yield* new OrchestrationV2StopWorkflowError({ ...input, reason: "unavailable" });
      }
      const task = records.subagents.find((candidate) => candidate.id === input.subagentId);
      if (
        task === undefined ||
        task.threadId !== input.threadId ||
        task.workflow === undefined ||
        task.status !== "running"
      ) {
        return yield* new OrchestrationV2StopWorkflowError({ ...input, reason: "not-running" });
      }
      if (task.origin !== "provider_native" || task.driver !== "claudeAgent") {
        return yield* new OrchestrationV2StopWorkflowError({ ...input, reason: "unsupported" });
      }
      const runs =
        task.providerThreadId === null && task.runId !== null
          ? (yield* readUnavailable(
              orchestrator.getThreadRecords(input.threadId, ["runs"], { runIds: [task.runId] }),
            )).runs
          : [];
      const providerThreadId = task.providerThreadId ?? runs[0]?.providerThreadId;
      const providerThreads =
        providerThreadId == null
          ? []
          : (yield* readUnavailable(
              orchestrator.getThreadRecords(input.threadId, ["providerThreads"], {
                providerThreadIds: [providerThreadId],
              }),
            )).providerThreads;
      const providerThread = providerThreads.find(
        (candidate) =>
          candidate.id === providerThreadId &&
          candidate.appThreadId === input.threadId &&
          candidate.providerInstanceId === task.providerInstanceId &&
          candidate.driver === task.driver,
      );
      const taskId = task.nativeTaskRef?.nativeId;
      if (providerThread?.providerSessionId == null || taskId == null || taskId.length === 0) {
        return yield* new OrchestrationV2StopWorkflowError({ ...input, reason: "unavailable" });
      }
      const runtime = yield* sessions
        .get(providerThread.providerSessionId)
        .pipe(
          Effect.mapError(
            (cause) =>
              new OrchestrationV2StopWorkflowError({ ...input, reason: "unavailable", cause }),
          ),
        );
      if (Option.isNone(runtime)) {
        return yield* new OrchestrationV2StopWorkflowError({ ...input, reason: "unavailable" });
      }
      if (runtime.value.stopTask === undefined) {
        return yield* new OrchestrationV2StopWorkflowError({ ...input, reason: "unsupported" });
      }
      // Bounded so a provider that never answers cannot hold the thread lock.
      yield* runtime.value.stopTask({ providerThread, taskId }).pipe(
        Effect.timeout("15 seconds"),
        Effect.mapError(
          (cause) =>
            new OrchestrationV2StopWorkflowError({
              ...input,
              reason: "stop-failed",
              cause,
            }),
        ),
      );
    },
    (effect, input) => effect.pipe((effect) => threadDispatch.withLock(input.threadId, effect)),
  );

  const awaitBackgroundTasks: ThreadManagementServiceShape["awaitBackgroundTasks"] = Effect.fn(
    "ThreadManagementService.awaitBackgroundTasks",
  )(function* (input) {
    const unavailable = (cause?: unknown) =>
      new ThreadManagementBackgroundWaitError({
        threadId: input.threadId,
        reason: "unavailable",
        ...(cause === undefined ? {} : { cause }),
      });
    const {
      thread: { activeProviderThreadId },
    } = yield* orchestrator.getThreadRecords(input.threadId, []).pipe(Effect.mapError(unavailable));
    // Without the filter this also reads the provider thread of every subagent the thread ever had.
    const records = yield* orchestrator
      .getThreadRecords(input.threadId, ["providerThreads", "subagents"], {
        providerThreadIds: activeProviderThreadId === null ? [] : [activeProviderThreadId],
      })
      .pipe(Effect.mapError(unavailable));
    const subagentIds = new Set(
      records.subagents.flatMap((subagent) => [
        subagent.id,
        ...(subagent.childThreadId === null ? [] : [subagent.childThreadId]),
        ...(subagent.nativeTaskRef?.nativeId == null ? [] : [subagent.nativeTaskRef.nativeId]),
      ]),
    );
    const delegated = input.taskIds.filter((taskId) => subagentIds.has(taskId));
    if (input.awaited && delegated.length > 0) {
      return yield* new ThreadManagementBackgroundWaitError({
        threadId: input.threadId,
        reason: "delegated",
        delegated,
      });
    }
    const providerThread = records.providerThreads.find(
      (candidate) =>
        candidate.id === records.thread.activeProviderThreadId &&
        candidate.appThreadId === input.threadId,
    );
    if (records.thread.deletedAt !== null || providerThread?.providerSessionId == null) {
      return yield* unavailable();
    }
    const runtime = yield* sessions
      .get(providerThread.providerSessionId)
      .pipe(Effect.mapError(unavailable));
    if (Option.isNone(runtime)) {
      return yield* unavailable();
    }
    if (runtime.value.awaitBackgroundTasks === undefined) {
      return yield* new ThreadManagementBackgroundWaitError({
        threadId: input.threadId,
        reason: "unsupported",
      });
    }
    const needsUserAction = input.awaited && input.needsUserAction === true;
    if (needsUserAction && runtime.value.holdsTurnForBackgroundWait === true) {
      return yield* new ThreadManagementBackgroundWaitError({
        threadId: input.threadId,
        reason: "user_action_unsupported",
      });
    }
    const {
      matched,
      unmatchedKind,
      finished = [],
      adopted = [],
      candidates,
      running,
    } = yield* runtime.value
      .awaitBackgroundTasks({
        providerThread,
        taskIds: input.taskIds,
        awaited: input.awaited,
        needsUserAction,
      })
      .pipe(
        Effect.timeout(
          (input.awaited ? runtime.value.backgroundWaitTimeoutMs : undefined) ?? 15_000,
        ),
        Effect.mapError(
          (cause) =>
            new ThreadManagementBackgroundWaitError({
              threadId: input.threadId,
              reason: "failed",
              awaited: input.awaited,
              cause,
            }),
        ),
      );
    if (input.awaited && matched.length === 0 && finished.length === 0 && adopted.length === 0) {
      return yield* new ThreadManagementBackgroundWaitError({
        threadId: input.threadId,
        reason: "unmatched",
        ...(candidates === undefined ? {} : { candidates }),
        ...(running === undefined
          ? {}
          : {
              running: running.map(({ taskId, description }) => ({
                taskId,
                ...(description === undefined ? {} : { description }),
              })),
            }),
        ...(unmatchedKind === undefined ? {} : { unmatchedKind }),
      });
    }
    const known = new Set([...matched, ...finished.map(({ taskId }) => taskId)]);
    return {
      matched,
      unmatched: input.taskIds.filter((taskId) => !known.has(taskId)),
      ...(finished.length === 0 ? {} : { finished }),
      ...(adopted.length === 0 ? {} : { adopted }),
    };
  });

  // Mirrors what Orchestrator's thread.stop would change; a clause missing here leaves that work running.
  const childNeedsStop = (
    child: ProjectionRecords<"runs" | "providerThreads" | "turnItems" | "subagents">,
  ): boolean => {
    if (child.thread.deletedAt !== null) return false;
    const latestRun = child.runs.findLast((run) => run.status !== "queued");
    const hasStoppableRun = child.runs.some(
      (run) =>
        run.status === "preparing" ||
        run.status === "starting" ||
        run.status === "running" ||
        run.status === "queued" ||
        run.delegatedCompletion?.delivery != null,
    );
    const hasPendingRecovery =
      latestRun !== undefined &&
      (latestRun.status === "cancelled" ||
        (latestRun.status === "failed" &&
          (latestRun.restartContinuationOfRunId !== undefined ||
            child.thread.limitRecovery?.runId !== latestRun.id ||
            child.thread.limitRecovery.autoResume !== false)));
    const hasPendingSubagent = child.subagents.some(
      (task) =>
        (task.origin === "provider_native" &&
          task.runId !== null &&
          isOrchestrationV2WorkActive(task.status)) ||
        (task.origin === "app_owned" &&
          (isOrchestrationV2WorkActive(task.status) ||
            (task.runId !== null &&
              task.completionDelivery?.state !== "acknowledged" &&
              task.completionDelivery?.state !== "delivered" &&
              task.completionDelivery?.state !== "disposed"))),
    );
    return (
      hasStoppableRun ||
      hasPendingRecovery ||
      child.thread.limitRecovery?.autoResume === true ||
      (child.thread.pullRequests ?? []).some((link) => link.watch !== undefined) ||
      derivePendingBackgroundWork({
        latestRun,
        providerThreads: child.providerThreads,
        turnItems: child.turnItems,
        activeProviderThreadId: child.thread.activeProviderThreadId,
        runs: child.runs,
      }).length > 0 ||
      child.turnItems.some(
        (item) => item.type === "link_request" && item.linkStatus === "pending",
      ) ||
      hasPendingSubagent
    );
  };

  type StopDelegatedTasksInput = Parameters<ThreadManagementServiceShape["stopDelegatedTasks"]>[0];
  type StopDelegatedTasksError = Effect.Error<
    ReturnType<ThreadManagementServiceShape["stopDelegatedTasks"]>
  >;

  /** Stops the work still running below a thread, and lists the finished remote tasks it passes. */
  const stopRunningDelegatedTasks: (
    input: StopDelegatedTasksInput,
    walk: {
      readonly failures: Array<StopDelegatedTasksError>;
      readonly finishedRemoteTasks: Array<StopDelegatedTasksInput & { readonly taskId: NodeId }>;
    },
  ) => Effect.Effect<void, StopDelegatedTasksError> = Effect.fn(
    "ThreadManagementService.stopRunningDelegatedTasks",
  )(function* (input, walk) {
    const { failures } = walk;
    const { subagents } = yield* orchestrator.getThreadRecords(input.threadId, ["subagents"]);
    const activeChildThreadIds = new Set(
      subagents.flatMap((task) =>
        task.origin === "app_owned" &&
        task.childThreadId !== null &&
        isOrchestrationV2WorkActive(task.status)
          ? [task.childThreadId]
          : [],
      ),
    );
    // A coordinator can have thousands of finished children; checking each one costs several reads.
    const idleChildThreadIds = new Set(
      subagents.some(
        (task) =>
          task.origin === "app_owned" &&
          task.childThreadId !== null &&
          !activeChildThreadIds.has(task.childThreadId),
      )
        ? yield* orchestrator.listIdleAppOwnedChildThreadIds(input.threadId)
        : [],
    );
    const stoppedChildThreadIds = new Set<ThreadId>();
    for (const task of subagents) {
      if (task.origin !== "app_owned") continue;
      if (task.childThreadId === null) {
        // A task in a linked environment ends here; its follower then stops it there.
        // One with its result keeps it, but its thread there may run follow-up work.
        if (task.remoteChild === undefined) continue;
        if (task.result !== null) {
          walk.finishedRemoteTasks.push({ ...input, taskId: task.id });
          continue;
        }
        yield* (input.remoteDispatch ?? dispatch)({
          type: "delegated_task.remote.complete",
          commandId: CommandId.make(`${input.commandId}:stop:${task.id}`),
          parentThreadId: input.threadId,
          taskId: task.id,
          status: "interrupted",
          result:
            input.reason === undefined
              ? "Stopped with its parent."
              : `Stopped with its parent: ${input.reason}`,
        }).pipe(
          Effect.catch((error) =>
            Effect.logWarning("Unable to stop a delegated task", {
              parentThreadId: input.threadId,
              taskId: task.id,
              error,
            }).pipe(Effect.andThen(Effect.sync(() => failures.push(error)))),
          ),
        );
        continue;
      }
      const threadId = task.childThreadId;
      // Follow-up tasks reuse a child thread; walk its subtree only once.
      if (stoppedChildThreadIds.has(threadId)) continue;
      stoppedChildThreadIds.add(threadId);
      if (idleChildThreadIds.has(threadId) && !activeChildThreadIds.has(threadId)) continue;
      yield* Effect.gen(function* () {
        let shouldStop = activeChildThreadIds.has(threadId);
        let hasAppOwnedChildren = true;
        if (!shouldStop) {
          const child = yield* orchestrator.getThreadRecords(
            threadId,
            ["runs", "providerThreads", "turnItems", "subagents"],
            {
              turnItemTypes: ["command_execution", "dynamic_tool", "subagent", "link_request"],
              turnItemStatuses: ["pending", "running", "waiting"],
              stopRunIds: [],
            },
          );
          // Open work of a rolled-back run doesn't count, so load the runs these items belong to.
          const loadedRunIds = new Set(child.runs.map((run) => run.id));
          const itemRunIds = child.turnItems.flatMap((item) =>
            item.runId === null || loadedRunIds.has(item.runId) ? [] : [item.runId],
          );
          const { runs: itemRuns } =
            itemRunIds.length === 0
              ? { runs: [] }
              : yield* orchestrator.getThreadRecords(threadId, ["runs"], { runIds: itemRunIds });
          shouldStop = childNeedsStop({ ...child, runs: [...itemRuns, ...child.runs] });
          hasAppOwnedChildren = child.subagents.some(
            (childTask) => childTask.origin === "app_owned",
          );
        }
        if (shouldStop) {
          yield* dispatch({
            type: "thread.stop",
            commandId: CommandId.make(`${input.commandId}:stop:${threadId}`),
            threadId,
            stopDelegatedTasks: false,
            ...(input.reason === undefined ? {} : { reason: input.reason }),
            ...(input.stoppedBy === undefined ? {} : { stoppedBy: input.stoppedBy }),
          });
        }
        if (hasAppOwnedChildren) {
          yield* stopRunningDelegatedTasks(
            {
              threadId,
              commandId: input.commandId,
              reason: input.reason,
              stoppedBy: input.stoppedBy,
            },
            walk,
          );
        }
      }).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Unable to stop a delegated task", {
            parentThreadId: input.threadId,
            threadId,
            error,
          }).pipe(Effect.andThen(Effect.sync(() => failures.push(error)))),
        ),
      );
    }
  });

  const stopDelegatedTasks: ThreadManagementServiceShape["stopDelegatedTasks"] = Effect.fn(
    "ThreadManagementService.stopDelegatedTasks",
  )(function* (input) {
    const walk: Parameters<typeof stopRunningDelegatedTasks>[1] = {
      failures: [],
      finishedRemoteTasks: [],
    };
    yield* stopRunningDelegatedTasks(input, walk);
    // A coordinator can have thousands of these, enough to use up the time a Stop has, so they
    // come after everything still running. Each shares its command id with the stop it would get
    // while running: a retry then replays that one instead of stopping newer work there.
    for (const { taskId, threadId, commandId, remoteDispatch } of walk.finishedRemoteTasks) {
      yield* (remoteDispatch ?? dispatch)({
        type: "delegated_task.remote.stop",
        commandId: CommandId.make(`${commandId}:stop:${taskId}`),
        parentThreadId: threadId,
        taskId,
      }).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Unable to stop a finished remote task", {
            parentThreadId: threadId,
            taskId,
            error,
          }).pipe(Effect.andThen(Effect.sync(() => walk.failures.push(error)))),
        ),
      );
    }
    if (walk.failures[0] !== undefined) return yield* walk.failures[0];
  });

  // A run a Stop cut short continues as Resume does from a client: natively, or by resending the
  // message the provider never received. A provider that can do neither is left for its user.
  const continueStoppedThread = Effect.fn("ThreadManagementService.continueStoppedThread")(
    function* (input: {
      readonly threadId: ThreadId;
      readonly commandId: CommandId;
      readonly modelSelection?: ModelSelection | undefined;
      readonly stopResume: OrchestrationV2StopResume;
    }) {
      const records = yield* orchestrator.getThreadRecords(input.threadId, [
        "runs",
        "attempts",
        "providerTurns",
        "providerThreads",
        "providerSessions",
        "runtimeRequests",
      ]);
      if (records.thread.archivedAt !== null || records.thread.deletedAt !== null) return;
      const latest = latestExecutedRun(records.runs);
      const sessionId = records.providerThreads.find(
        (providerThread) => providerThread.id === latest?.providerThreadId,
      )?.providerSessionId;
      const session =
        sessionId == null
          ? records.providerSessions.findLast(
              (candidate) => candidate.providerInstanceId === latest?.providerInstanceId,
            )
          : records.providerSessions.find((candidate) => candidate.id === sessionId);
      if (
        latest?.status === "interrupted" &&
        !records.runtimeRequests.some((request) => request.status === "pending") &&
        (session?.capabilities.turns.supportsNativeResume !== false ||
          unsentManualContinuationSource({ manualContinuationOfRunId: latest.id }, records) !==
            undefined)
      ) {
        yield* dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`${input.commandId}:continue:${input.threadId}`),
          threadId: input.threadId,
          messageId: MessageId.make(`message:${input.commandId}:continue:${input.threadId}`),
          text: "",
          attachments: [],
          manualContinuationOfRunId: latest.id,
          stopResume: input.stopResume,
          ...(input.modelSelection === undefined ? {} : { modelSelection: input.modelSelection }),
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "server",
        }).pipe(
          // The task is reopened below whether or not its child continues.
          Effect.catch((error) =>
            Effect.logWarning("Resume could not continue a stopped thread", {
              threadId: input.threadId,
              error,
            }),
          ),
        );
      }
      if (
        records.runs.some((run) => run.status === "queued" && run.queueHeld === true) &&
        !(yield* orchestrator.resumeSuperseded(input.stopResume.commandId))
      ) {
        yield* dispatch({
          type: "queue.resume",
          commandId: CommandId.make(`${input.commandId}:queue:${input.threadId}`),
          threadId: input.threadId,
        }).pipe(
          Effect.catch((error) =>
            Effect.logWarning("Resume could not release a stopped thread's queue", {
              threadId: input.threadId,
              error,
            }),
          ),
        );
      }
    },
  );

  const resumeStoppedThread: ThreadManagementServiceShape["resumeStoppedThread"] = Effect.fn(
    "ThreadManagementService.resumeStoppedThread",
  )(function* (input) {
    // A later Stop on the Resume's thread cancels its walk, so the walk stops where it is.
    if (yield* orchestrator.resumeSuperseded(input.commandId)) return;
    const failures: Array<
      Orchestrator.OrchestratorV2Error | ThreadManagementProviderInstanceDisabledError
    > = [];
    const visited = new Set<ThreadId>([input.threadId]);
    const resumeTasks: (
      threadId: ThreadId,
    ) => Effect.Effect<
      void,
      Orchestrator.OrchestratorV2Error | ThreadManagementProviderInstanceDisabledError
    > = Effect.fn("ThreadManagementService.resumeStoppedTasks")(function* (threadId: ThreadId) {
      const { subagents } = yield* orchestrator.getThreadRecords(threadId, ["subagents"]);
      for (const task of subagents) {
        if (task.origin !== "app_owned" || delegatedTaskLifecycle(task) !== "stopped") continue;
        if (yield* orchestrator.resumeSuperseded(input.commandId)) return;
        // Each step acts only while the task still carries the Stop this walk saw.
        const stoppedBy = task.stoppedBy!;
        const childThreadId = task.childThreadId;
        if (childThreadId !== null && !visited.has(childThreadId)) {
          visited.add(childThreadId);
          // Deepest first, so a child's turn starts with its own tasks owed to it again.
          yield* resumeTasks(childThreadId).pipe(
            Effect.andThen(
              continueStoppedThread({
                threadId: childThreadId,
                commandId: input.commandId,
                stopResume: {
                  commandId: input.commandId,
                  task: { parentThreadId: threadId, taskId: task.id, stoppedBy },
                },
              }),
            ),
            Effect.catch((error) =>
              Effect.logWarning("Resume could not resume a stopped delegated task's thread", {
                threadId: childThreadId,
                error,
              }).pipe(Effect.andThen(Effect.sync(() => failures.push(error)))),
            ),
          );
        }
        // A child that continued its cut-short run reopened the task already.
        yield* dispatch({
          type: "delegated_task.resume",
          commandId: CommandId.make(`${input.commandId}:resume:${task.id}`),
          parentThreadId: threadId,
          taskId: task.id,
          resumeCommandId: input.commandId,
          stoppedBy,
        }).pipe(
          Effect.catch((error) =>
            Effect.logWarning("Resume could not reopen a stopped delegated task", {
              parentThreadId: threadId,
              taskId: task.id,
              error,
            }).pipe(Effect.andThen(Effect.sync(() => failures.push(error)))),
          ),
        );
      }
    });
    yield* resumeTasks(input.threadId);
    if (yield* orchestrator.resumeSuperseded(input.commandId)) return;
    yield* continueStoppedThread({ ...input, stopResume: { commandId: input.commandId } });
    if (failures[0] !== undefined) return yield* failures[0];
  });

  return ThreadManagementService.of({
    ensureLegacyTranscript,
    searchThreadStream: (input) =>
      Stream.unwrap(
        ensureProjectionTranscript(input.threadId).pipe(
          Effect.as(orchestrator.searchThreadStream(input)),
        ),
      ),
    searchThread: Effect.fn("ThreadManagementService.searchThread")(function (input) {
      return ensureProjectionTranscript(input.threadId).pipe(
        Effect.andThen(orchestrator.searchThread(input)),
      );
    }),
    dispatch,
    getThreadHistoryPage: Effect.fn("ThreadManagementService.getThreadHistoryPage")(
      function* (threadId, cursor, throughEntryId, conversationOnly, workMode, throughStart) {
        yield* ensureProjectionTranscript(threadId);
        const firstItemId =
          throughStart && workMode !== "work"
            ? (yield* orchestrator.getTimelinePage(threadId, {
                limit: 1,
                view: conversationOnly ? "messages" : "activity",
              })).items[0]?.sourceItemId
            : undefined;
        const page = yield* orchestrator.getThreadHistoryPage(
          threadId,
          cursor,
          firstItemId ?? throughEntryId,
          conversationOnly,
          workMode,
        );
        observe?.(workMode === "work" ? "work" : "history", page.items);
        return page;
      },
    ),
    getTimelinePage: Effect.fn("ThreadManagementService.getTimelinePage")(
      function (threadId, options) {
        return ensureProjectionTranscript(threadId).pipe(
          Effect.andThen(orchestrator.getTimelinePage(threadId, options)),
          Effect.flatMap((page) =>
            withLiveRows(page.items).pipe(Effect.map((items) => ({ ...page, items }))),
          ),
        );
      },
    ),
    getMessageCount: Effect.fn("ThreadManagementService.getMessageCount")(function (threadId) {
      return ensureProjectionTranscript(threadId).pipe(
        Effect.andThen(orchestrator.getMessageCount(threadId)),
      );
    }),
    getRunCount: Effect.fn("ThreadManagementService.getRunCount")(function (threadId) {
      return ensureProjectionTranscript(threadId).pipe(
        Effect.andThen(orchestrator.getRunCount(threadId)),
      );
    }),
    getMessagesById: Effect.fn("ThreadManagementService.getMessagesById")(
      function (threadId, messageIds) {
        return ensureProjectionTranscript(threadId).pipe(
          Effect.andThen(orchestrator.getMessagesById(threadId, messageIds)),
        );
      },
    ),
    getTurnItem: Effect.fn("ThreadManagementService.getTurnItem")(function (input) {
      return ensureProjectionTranscript(input.threadId).pipe(
        Effect.andThen(orchestrator.getTurnItem(input)),
        Effect.flatMap((item) =>
          item === null ? Effect.succeed(null) : commandOutput.withLiveOutput(item),
        ),
        Effect.map((item) => {
          const detail =
            item === null || isToolOutputExpired(item) ? null : projectTurnItemForDetail(item);
          observe?.("detail", detail === null ? [] : [detail]);
          return { item: detail };
        }),
      );
    }),
    getThreadRecords: Effect.fn("ThreadManagementService.getThreadRecords")(
      function (threadId, fields, filter) {
        return ensureProjectionTranscript(threadId).pipe(
          Effect.andThen(orchestrator.getThreadRecords(threadId, fields, filter)),
        );
      },
    ),
    getWorkspaceMoveBlocker: orchestrator.getWorkspaceMoveBlocker,
    hasUnsettledCheckpointCapture: orchestrator.hasUnsettledCheckpointCapture,
    getNestedThreadIds: orchestrator.getNestedThreadIds,
    hasUnreadSteer: orchestrator.hasUnreadSteer,
    awaitActiveSteerDelivery: orchestrator.awaitActiveSteerDelivery,
    awaitUserSteer,
    getThreadProjection,
    getCheckpointContext,
    getThreadSnapshot,
    getThreadTranscript,
    getThreadSnapshotWindow,
    getProjectThreadRecords,
    getAgentAwarenessSnapshot: orchestrator.getAgentAwarenessSnapshot,
    getShellSnapshot: orchestrator.getShellSnapshot,
    listActiveSubagentThreadIds: orchestrator.listActiveSubagentThreadIds,
    countThreads: orchestrator.countThreads,
    listActiveShellIndex: orchestrator.listActiveShellIndex,
    listActiveThreadPage: orchestrator.listActiveThreadPage,
    listOlderSettledThreads: orchestrator.listOlderSettledThreads,
    readShellSnapshot: orchestrator.readShellSnapshot,
    getThreadShell: orchestrator.getThreadShell,
    findAppOwnedTaskThreadId: orchestrator.findAppOwnedTaskThreadId,
    listAppOwnedChildThreadIds: Effect.fn("ThreadManagementService.listAppOwnedChildThreadIds")(
      function (threadId) {
        return ensureProjectionTranscript(threadId).pipe(
          Effect.andThen(orchestrator.listAppOwnedChildThreadIds(threadId)),
        );
      },
    ),
    getThreadTitles: orchestrator.getThreadTitles,
    getThreadLinkMetadata: orchestrator.getThreadLinkMetadata,
    listProjectThreads,
    sendToThread,
    steerQueuedRun,
    submitRunOutput,
    assertProviderInstanceEnabled,
    isProviderInstanceEnabledForProject,
    hasReceipt,
    hasAcceptedReceipt,
    waitForThread,
    closeAfterRun,
    closeThread,
    interruptThread,
    stopDelegatedTasks,
    resumeStoppedThread,
    stopWorkflow,
    forceStopThread,
    awaitBackgroundTasks,
    getThreadEventSequence: orchestrator.getThreadEventSequence,
    recoverDelegatedTask: orchestrator.recoverDelegatedTask,
    cancelDelegatedTask: orchestrator.cancelDelegatedTask,
    delegatedTaskResultPending: orchestrator.delegatedTaskResultPending,
    delegatedWaitState: orchestrator.delegatedWaitState,
    recoveredQuestionPending: orchestrator.recoveredQuestionPending,
    streamStoredEvents: orchestrator.streamStoredEvents,
    streamStoredEventsFrom: orchestrator.streamStoredEventsFrom,
    streamDomainEvents: orchestrator.streamDomainEvents,
    streamDomainEventsFrom: orchestrator.streamDomainEventsFrom,
    streamReactorEvents: orchestrator.streamReactorEvents,
  });
});

const layerThreadWorktreeRestoreNoop = Layer.succeed(ThreadWorktreeRestore, {
  restore: Effect.fn("ThreadWorktreeRestore.restore")(function () {
    return Effect.void;
  }),
  restoreLeased: Effect.fn("ThreadWorktreeRestore.restoreLeased")(function () {
    return Effect.void;
  }),
  markSetupPending: Effect.fn("ThreadWorktreeRestore.markSetupPending")(function () {
    return Effect.void;
  }),
  pendingSetup: Effect.fn("ThreadWorktreeRestore.pendingSetup")(function () {
    return Effect.undefined;
  }),
  setupDone: Effect.fn("ThreadWorktreeRestore.setupDone")(function () {
    return Effect.void;
  }),
  runSetupOnce: Effect.fn("ThreadWorktreeRestore.runSetupOnce")(function* <A, E, R>(
    _worktreePath: string,
    setup: Effect.Effect<A, E, R>,
    _options: { readonly recreated: boolean },
  ) {
    return yield* setup;
  }),
});

const layerCommandOutputPassThrough = Layer.mock(CommandOutputHub.CommandOutputHub)({
  withLiveOutput: Effect.succeed,
});

const layerLegacyV1ThreadImporterNoop = Layer.succeed(
  LegacyV1ThreadImporter.LegacyV1ThreadImporter,
  LegacyV1ThreadImporter.LegacyV1ThreadImporter.of({
    pendingThreadCount: Effect.succeed(0),
    reconcileShells: Effect.succeed({ importedThreadCount: 0, importedMessageCount: 0 }),
    ensureTranscript: Effect.fn("LegacyV1ThreadImporter.ensureTranscript")(function () {
      return Effect.succeed({ importedThreadCount: 0, importedMessageCount: 0 });
    }),
    importPendingTranscripts: Effect.succeed({ importedThreadCount: 0, importedMessageCount: 0 }),
  }),
);

export const layer: Layer.Layer<
  ThreadManagementService,
  never,
  | Orchestrator.OrchestratorV2
  | ProviderSessionManager.ProviderSessionManagerV2
  | ServerSettings.ServerSettingsService
  | CommandReceiptStore.CommandReceiptStoreV2
> = Layer.effect(ThreadManagementService, make).pipe(
  Layer.provide(layerCommandOutputPassThrough),
  Layer.provide(layerLegacyV1ThreadImporterNoop),
  Layer.provide(layerThreadWorktreeRestoreNoop),
  Layer.provide(ThreadCommandExecutor.layer),
);

export const layerWithLegacyImporter: Layer.Layer<
  ThreadManagementService,
  never,
  | LegacyV1ThreadImporter.LegacyV1ThreadImporter
  | ThreadWorktreeRestore
  | Orchestrator.OrchestratorV2
  | ProviderSessionManager.ProviderSessionManagerV2
  | ServerSettings.ServerSettingsService
  | CommandReceiptStore.CommandReceiptStoreV2
  | CommandOutputHub.CommandOutputHub
> = Layer.effect(ThreadManagementService, make).pipe(Layer.provide(ThreadCommandExecutor.layer));
