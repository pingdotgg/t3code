import * as PstackPack from "../pstack/PstackPack.ts";
import { WORKSPACE_MISSING_ERROR_CODE, missingWorkspaceMessage } from "@t3tools/contracts";
import {
  classifyCodexManagedError,
  isCodexRejectedAudioInput,
} from "../provider/CodexManagedErrors.ts";
import { projectComposerContextForProvider } from "@t3tools/shared/composerContextReferences";
import { expandAssistantCitationsForProvider } from "@t3tools/shared/assistantCitations";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import { deliveredKnowledgeForHistory } from "../project/knowledge/composer.ts";
import * as ProjectKnowledge from "../project/knowledge/ProjectKnowledge.ts";
import { prepareKnowledgeDelivery } from "../project/knowledge/delivery.ts";
import { ConversationSummaryRuntime } from "../project/conversationSummaries/conversationSummarySchedule.ts";
import {
  CommandId,
  ComposerContextId,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  findProviderHandoffAtRewindBoundary,
  latestProviderTurnForAttempt,
  type CheckpointId,
  type MessageId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ContextHandoff,
  type OrchestrationV2ContextRestart,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2HistoricalMessage,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  isCompactionCommandMessage,
  isDelegatedAppThread,
  isDeliveredProviderTurn,
  RunId,
  RunAttemptId,
  NodeId,
  ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Struct from "effect/Struct";
import * as EffectAcpErrors from "effect-acp/errors";

import * as ServerConfig from "../config.ts";
import {
  CLAUDE_PROVIDER,
  CLAUDE_QUERY_ENDED_BEFORE_TURN_DETAIL,
} from "./Adapters/ClaudeAdapterSupport.ts";
import { withTurnStartLease, withTurnStartReservation } from "../workspace/workspaceLease.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import type * as ProjectService from "../project/ProjectService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as ProviderAuthService from "../provider/ProviderAuthService.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  makeRestoreMissingWorktree,
  ThreadWorktreeRestore,
} from "../workspace/restoreMissingWorktree.ts";
import type * as TaskFolders from "../workspace/TaskFolders.ts";
import * as DelegateLaunches from "./DelegateLaunches.ts";
import * as EventSink from "./EventSink.ts";
import {
  backgroundCompactionApplyReason,
  backgroundCompactionMatches,
  providerThreadUsageByRun,
  type PreparedBackgroundCompaction,
} from "./BackgroundCompaction.ts";
import * as BackgroundCompactionService from "./BackgroundCompactionService.ts";
import * as ProviderUsageAnalytics from "../telemetry/ProviderUsageAnalytics.ts";
import * as ContextHandoffService from "./ContextHandoffService.ts";
import {
  allowsNativeMessageCommand,
  canForkBusySourceNatively,
  isActiveRun,
  isNativeMaintenanceCommand,
  isNativeCompactionCommand,
  parseNativeGoalCommand,
} from "./CommandPolicy.ts";
import { contextBoundaryOrdinal, isScheduledFreshRun } from "./contextBoundary.ts";
import {
  DEFAULT_HANDOFF_TOKEN_CAP,
  handoffTokenCapConfig,
  handoffBudget,
  handoffBudgetAssumptions,
  historyCost,
  contextUsageForHandoff,
  historicalMessage,
  latestNativeContextUsage,
  nativeContextHistory,
  REPLACEMENT_HANDOFF_TOKEN_CAP,
} from "@t3tools/provider-core/server/handoffBudget";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { contextRestartDue, contextRestartRefusal } from "./ContextRestart.ts";
import {
  ContextHandoffEvidenceChangedError,
  deliverContextHandoffs,
  formatHistoricalSummary,
  isSlashCommandMessage,
  refreshHistoricalMessageSources,
  scheduledResponseContext,
  withInlineContext,
} from "./ContextHandoffDelivery.ts";
import { isProviderCommand, outputInstructions } from "./runOutput.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import {
  formatMessageWithProvenance,
  liveMessagePurpose,
  messageProvenance,
} from "@t3tools/provider-core/server/messageProvenance";
import { restartSteerPrompt } from "./restartSteerPrompt.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { unsentManualContinuationSource } from "@t3tools/shared/orchestrationV2ManualContinuation";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import {
  ContextHandoffBackgroundWorkError,
  knownProviderFailureMessage,
  makeProviderFailure,
} from "@t3tools/provider-core/server/failure";
import * as RunExecutionService from "./RunExecutionService.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";
import {
  isRestartNoteContinuation,
  pendingRestartCancelledBackgroundWork,
  stoppedRunIdsOnProviderThread,
  pendingStoppedDelegatedTasks,
  pendingStoppedPullRequestWatches,
  previousTurnInterruptedOnFailure,
  SERVER_FAILURE_INTERRUPT_NOTE,
  restartCancelledBackgroundWorkNote,
  stoppedDelegatedTasksNote,
  stoppedPullRequestWatchesNote,
} from "./RestartBackgroundNote.ts";

export class ProviderTurnStartError extends Schema.TaggedError<ProviderTurnStartError>()(
  "ProviderTurnStartError",
  {
    runId: RunId,
    cause: Schema.optional(Schema.Defect()),
    attemptId: Schema.optional(RunAttemptId),
    rootNodeId: Schema.optional(NodeId),
  },
) {}

class WorktreeSetupScriptFailedError extends Schema.TaggedError<WorktreeSetupScriptFailedError>()(
  "WorktreeSetupScriptFailedError",
  { worktreePath: Schema.String, exitCode: Schema.NullOr(Schema.Number) },
) {
  override get message(): string {
    return `Setup script exited with ${this.exitCode ?? "no exit code"} in '${this.worktreePath}'.`;
  }
}

/** Runs that ended without completing: their provider turn may still project as running. */
const NON_COMPLETING_TERMINAL_RUN_STATUSES: ReadonlySet<OrchestrationV2Run["status"]> = new Set([
  "failed",
  "interrupted",
  "cancelled",
  "rolled_back",
]);

function abandonedProviderTurns(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "attempts" | "providerTurns">,
  run: Pick<OrchestrationV2Run, "ordinal">,
  providerThreadId: OrchestrationV2ProviderThread["id"],
) {
  const attemptsByRun = Map.groupBy(projection.attempts, (attempt) => attempt.runId);
  const abandonedRuns = new Map<string | null, OrchestrationV2Run>();
  for (const previous of projection.runs) {
    if (
      previous.ordinal >= run.ordinal ||
      previous.providerThreadId !== providerThreadId ||
      !NON_COMPLETING_TERMINAL_RUN_STATUSES.has(previous.status)
    ) {
      continue;
    }
    if (previous.activeAttemptId !== null) {
      abandonedRuns.set(previous.activeAttemptId, previous);
    }
    for (const attempt of attemptsByRun.get(previous.id) ?? []) {
      abandonedRuns.set(attempt.id, previous);
    }
  }
  return projection.providerTurns.flatMap((turn) => {
    const previous = abandonedRuns.get(turn.runAttemptId);
    return turn.providerThreadId === providerThreadId &&
      turn.status === "running" &&
      previous !== undefined
      ? [{ turn, run: previous }]
      : [];
  });
}

/**
 * A turn sent before Stop can be stored after a later attempt starts. Each started attempt after
 * the newest one with a stored turn may still store one, so it keeps an ordinal of its own.
 */
function nextProviderTurnOrdinal(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "attempts" | "providerTurns">,
  providerThreadId: OrchestrationV2ProviderThread["id"],
  attemptId: OrchestrationV2RunAttempt["id"],
) {
  const turns = projection.providerTurns.filter(
    (turn) => turn.providerThreadId === providerThreadId,
  );
  const storedAttemptIds = new Set(turns.map((turn) => turn.runAttemptId));
  const runOrdinals = new Map(projection.runs.map((run) => [run.id, run.ordinal]));
  const ordinalOf = (attempt: OrchestrationV2RunAttempt) => runOrdinals.get(attempt.runId) ?? 0;
  const started = projection.attempts
    .filter(
      (attempt) =>
        attempt.providerThreadId === providerThreadId &&
        attempt.id !== attemptId &&
        attempt.startedAt !== null,
    )
    .toSorted((a, b) => ordinalOf(a) - ordinalOf(b) || a.attemptOrdinal - b.attemptOrdinal);
  const unstored =
    started.length - 1 - started.findLastIndex((attempt) => storedAttemptIds.has(attempt.id));
  return Math.max(0, ...turns.map((turn) => turn.ordinal)) + 1 + unstored;
}

/**
 * The run whose ready end checkpoint is still the baseline before `run`: the last run, when every
 * run since is a queued message steered into it while it ran, after anything that message did.
 */
export const findBaselineSourceOrdinal = Effect.fn("findBaselineSourceOrdinal")(function* (
  runs: ReadonlyArray<OrchestrationV2Run>,
  run: Pick<OrchestrationV2Run, "ordinal">,
  readPrompt: (messageId: MessageId) => Effect.Effect<OrchestrationV2TurnItem | null>,
  readCheckpoints: (
    id: CheckpointId,
  ) => Effect.Effect<Pick<OrchestrationV2ThreadProjection, "checkpoints">>,
) {
  const owners: Array<RunId | null> = [];
  // Runs come in ordinal order; a missing ordinal is a queued run that started late.
  let index = runs.findLastIndex((candidate) => candidate.ordinal < run.ordinal);
  for (let ordinal = run.ordinal - 1; runs[index]?.ordinal === ordinal; ordinal -= 1, index -= 1) {
    const previous = runs[index]!;
    const prompt =
      previous.status === "cancelled" && previous.checkpointId === null
        ? yield* readPrompt(previous.userMessageId)
        : null;
    if (prompt?.type === "user_message" && prompt.inputIntent === "promoted_queued_to_steer") {
      owners.push(prompt.runId);
      continue;
    }
    const [checkpoint] =
      owners.length > 0 &&
      owners.every((owner) => owner === previous.id) &&
      previous.checkpointId !== null &&
      ["completed", "interrupted", "cancelled"].includes(previous.status)
        ? (yield* readCheckpoints(previous.checkpointId)).checkpoints
        : [];
    return checkpoint?.status === "ready" &&
      checkpoint.runId === previous.id &&
      checkpoint.appRunOrdinal === ordinal
      ? ordinal
      : undefined;
  }
  return undefined;
});

const CUT_TURN_SETTLED = "cut-turn-settled";
const RETRY_ADMISSION = "retry-admission";

/**
 * The latest cancelled or interrupted turn when no adapter said whether it kept the request. Later
 * runs whose request the provider never got are passed over, since a session carries a stopped
 * request into the next turn and anything they carried was lost with them.
 */
function unsettledStoppedProviderTurn(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "providerTurns">,
  run: Pick<OrchestrationV2Run, "ordinal">,
  providerThread: Pick<OrchestrationV2ProviderThread, "id" | "nativeThreadRef">,
) {
  const previousRuns = projection.runs
    .filter(
      (candidate) =>
        candidate.ordinal < run.ordinal &&
        candidate.providerThreadId === providerThread.id &&
        candidate.startedAt !== null,
    )
    .toSorted((left, right) => right.ordinal - left.ordinal);
  for (const previous of previousRuns) {
    const turn =
      previous.activeAttemptId === null
        ? undefined
        : projection.providerTurns.findLast(
            (candidate) =>
              candidate.runAttemptId === previous.activeAttemptId &&
              candidate.providerThreadId === providerThread.id,
          );
    if (turn === undefined || !isDeliveredProviderTurn(turn)) continue;
    const nativeTurnId = turn.nativeTurnRef?.nativeId;
    if (
      (previous.status !== "cancelled" && previous.status !== "interrupted") ||
      nativeTurnId == null ||
      (turn.status !== "cancelled" && turn.status !== "interrupted") ||
      (turn.nativeThreadRef !== undefined &&
        turn.nativeThreadRef.nativeId !== providerThread.nativeThreadRef?.nativeId)
    )
      return undefined;
    return { run: previous, turn, nativeTurnId };
  }
  return undefined;
}

export const isProviderTurnStartError = Schema.is(ProviderTurnStartError);
const isProviderAdapterProtocolError = Schema.is(ProviderAdapter.ProviderAdapterProtocolError);
const isProviderAdapterTurnStartError = Schema.is(ProviderAdapter.ProviderAdapterTurnStartError);
const isProviderAdapterOpenSessionError = Schema.is(
  ProviderAdapter.ProviderAdapterOpenSessionError,
);

/**
 * Claude refuses these before it reads the prompt: replacing a process running background work,
 * launch arguments whose appended system prompt or settings cannot be read, or MCP registration
 * that never answers while the query opens. A query that ends before the turn attaches (such as a
 * rejected resume point) never received the prompt either.
 */
const PROMPT_REFUSAL_TAGS = [
  "ClaudeBackgroundWorkBlocksQueryReplacementError",
  "ClaudeAppendSystemPromptFileError",
  "ClaudeAppendSystemPromptMissingValueError",
  "ClaudeSettingsLaunchArgError",
  "ClaudeMcpRegistrationTimeoutError",
] as const;

const refusedBeforePrompt = (error: unknown): boolean =>
  PROMPT_REFUSAL_TAGS.some((tag) => Predicate.isTagged(error, tag)) ||
  (isProviderAdapterTurnStartError(error) && error.refusedBeforePrompt === true) ||
  (isProviderAdapterProtocolError(error) &&
    error.driver === CLAUDE_PROVIDER &&
    error.detail === CLAUDE_QUERY_ENDED_BEFORE_TURN_DETAIL) ||
  (Predicate.hasProperty(error, "cause") && refusedBeforePrompt(error.cause));

const isNativeSlashCommandMessage = (
  message: Parameters<typeof allowsNativeMessageCommand>[0] & { readonly role: string },
) => allowsNativeMessageCommand(message) && isSlashCommandMessage(message);

// The provider may have acted on a request it never answered, so a retry could duplicate it.
const OUTCOME_UNKNOWN_TAGS = ["CodexAppServerUnresponsiveError"] as const;

const outcomeUnknown = (error: unknown): boolean =>
  OUTCOME_UNKNOWN_TAGS.some((tag) => Predicate.isTagged(error, tag)) ||
  (Predicate.hasProperty(error, "cause") && outcomeUnknown(error.cause));

// An ACP agent that restarted under a loaded thread reloads its session when the turn starts, before
// any prompt. A failed reload is a failed resume that surfaced after the run began.
const NATIVE_SESSION_LOAD_METHODS: ReadonlySet<unknown> = new Set([
  "session/load",
  "session/resume",
]);

const isAcpRequestError = Schema.is(EffectAcpErrors.AcpRequestError);

// A lost connection names no method; startTurn fails before the prompt, so the reload never finished.
const ACP_CONNECTION_LOST_TAGS = [
  "AcpTransportError",
  "AcpProcessExitedError",
  "AcpInputStreamEndedError",
] as const;

const nativeSessionLoadFailed = (error: unknown): boolean =>
  (isAcpRequestError(error) && NATIVE_SESSION_LOAD_METHODS.has(error.method)) ||
  ACP_CONNECTION_LOST_TAGS.some((tag) => Predicate.isTagged(error, tag)) ||
  (Predicate.hasProperty(error, "cause") && nativeSessionLoadFailed(error.cause));

/**
 * Whether a non-truncating provider's native session lost the conversation kept before `run`.
 * Rollback resets it: the newest accepted turn was rolled back (works without legacy-missing
 * native ids) or ran under another native id (rollback of runs the provider never accepted).
 */
const nativeSessionMissesKeptTurns = (
  projection: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "runs" | "attempts" | "providerTurns" | "contextHandoffs"
  >,
  providerThread: OrchestrationV2ProviderThread,
  run: OrchestrationV2Run,
): boolean => {
  const nativeId = providerThread.nativeThreadRef?.nativeId;
  if (nativeId === undefined) return false;
  const acceptedAttemptIds = new Set(
    projection.providerTurns.filter(isDeliveredProviderTurn).map((turn) => turn.runAttemptId),
  );
  const accepted = projection.attempts.filter((attempt) => acceptedAttemptIds.has(attempt.id));
  const runsById = new Map(projection.runs.map((source) => [source.id, source]));
  const ordinalOf = (attempt: OrchestrationV2RunAttempt) =>
    runsById.get(attempt.runId)?.ordinal ?? 0;
  const newest = accepted
    .filter((attempt) => attempt.providerThreadId === providerThread.id)
    .toSorted((a, b) => ordinalOf(a) - ordinalOf(b) || a.attemptOrdinal - b.attemptOrdinal)
    .at(-1);
  if (newest === undefined) return false;
  // Inherited fork history is kept even when every local run was rolled back.
  const keepsHistory =
    projection.thread.forkedFrom?.type === "run" ||
    accepted.some((attempt) => {
      const source = runsById.get(attempt.runId);
      return (
        source !== undefined && source.ordinal < run.ordinal && source.status !== "rolled_back"
      );
    });
  return (
    keepsHistory &&
    (runsById.get(newest.runId)?.status === "rolled_back" ||
      (newest.nativeThreadId !== undefined && newest.nativeThreadId !== nativeId)) &&
    !projection.contextHandoffs.some(
      (handoff) =>
        handoff.toProviderThreadId === providerThread.id &&
        handoff.delivery?.nativeThreadId === nativeId &&
        handoff.delivery.status !== "pending",
    )
  );
};

/** Missing execution records cannot be repaired by retrying a start. */
export class ProviderTurnStartRunStateMissingError extends Schema.TaggedError<ProviderTurnStartRunStateMissingError>()(
  "ProviderTurnStartRunStateMissingError",
  {
    runId: RunId,
  },
) {}

export const isProviderTurnStartRunStateMissingError = Schema.is(
  ProviderTurnStartRunStateMissingError,
);

const RESUME_PROMPT = "Continue where you left off.";

const START_GAVE_UP_MESSAGE =
  "T3 Code could not start this turn. Send the message again; if it keeps failing, check the server logs.";

const startFailureMessage = (error: Error): string => {
  const nestedCause = "cause" in error ? error.cause : undefined;
  return (
    knownProviderFailureMessage(error) ??
    (nestedCause instanceof Error
      ? nestedCause.message
      : typeof nestedCause === "string"
        ? nestedCause
        : error.message)
  );
};

export interface ProviderTurnStartServiceV2Shape {
  readonly start: (input: {
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly willRetry?: boolean;
    readonly launchSlot?: DelegateLaunches.LaunchSlot | undefined;
  }) => Effect.Effect<void, ProviderTurnStartError>;
  readonly failStartingRun: (input: {
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly attemptId: RunAttemptId;
    readonly rootNodeId: NodeId;
    readonly message?: string;
  }) => Effect.Effect<void, ProviderTurnStartError | ProviderTurnStartRunStateMissingError>;
}

export class ProviderTurnStartServiceV2 extends Context.Service<
  ProviderTurnStartServiceV2,
  ProviderTurnStartServiceV2Shape
>()("t3/orchestration-v2/ProviderTurnStartService/ProviderTurnStartServiceV2") {}

export const layer: Layer.Layer<
  ProviderTurnStartServiceV2,
  never,
  | PstackPack.PstackPack
  | BackgroundCompactionService.BackgroundCompactions
  | DelegateLaunches.DelegateLaunches
  | EventSink.EventSinkV2
  | ContextHandoffService.ContextHandoffServiceV2
  | IdAllocator.IdAllocatorV2
  | FileSystem.FileSystem
  | Path.Path
  | ServerConfig.ServerConfig
  | ServerSettings.ServerSettingsService
  | GitWorkflowService.GitWorkflowService
  | ProjectService.ProjectService
  | ManagedProjectFolders.ManagedProjectFolders
  | ProjectKnowledge.ProjectKnowledge
  | ProjectStore.ProjectStoreV2
  | ProjectSetupScriptRunner.ProjectSetupScriptRunner
  | ProviderAuthService.ProviderAuthService
  | ProjectionStore.ProjectionStoreV2
  | ProviderSessionManager.ProviderSessionManagerV2
  | RunExecutionService.RunExecutionServiceV2
  | RuntimePolicy.RuntimePolicyV2
  | TurnItemPositionStore.TurnItemPositionStoreV2
  | TaskFolders.TaskFolders
  | ThreadWorktreeRestore
> = Layer.effect(
  ProviderTurnStartServiceV2,
  Effect.gen(function* () {
    const pstack = yield* PstackPack.PstackPack;
    const launches = yield* DelegateLaunches.DelegateLaunches;
    const eventSink = yield* EventSink.EventSinkV2;
    const turnAnalytics = yield* ProviderUsageAnalytics.ProviderTurnAnalytics;
    const contextHandoffService = yield* ContextHandoffService.ContextHandoffServiceV2;
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const projects = yield* ProjectStore.ProjectStoreV2;
    const managedProjectFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
    const knowledge = yield* ProjectKnowledge.ProjectKnowledge;
    const conversationSummaries = yield* ConversationSummaryRuntime;

    const setupScripts = yield* ProjectSetupScriptRunner.ProjectSetupScriptRunner;
    const providerAuth = yield* ProviderAuthService.ProviderAuthService;
    const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
    const refreshSources = (messages: ReadonlyArray<OrchestrationV2HistoricalMessage>) =>
      refreshHistoricalMessageSources(messages).pipe(
        Effect.provideService(ProjectionStore.ProjectionStoreV2, projectionStore),
      );
    const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
    const runExecution = yield* RunExecutionService.RunExecutionServiceV2;
    const runtimePolicy = yield* RuntimePolicy.RuntimePolicyV2;
    const worktreeRestore = yield* ThreadWorktreeRestore;
    const restoreMissingWorktree = yield* makeRestoreMissingWorktree(
      worktreeRestore.markSetupPending,
    );
    const turnItemPositions = yield* TurnItemPositionStore.TurnItemPositionStoreV2;
    const backgroundCompactions = yield* BackgroundCompactionService.BackgroundCompactions;
    const serverSettings = yield* ServerSettings.ServerSettingsService;

    // Build draining callbacks outside startup scope so they cannot retain full thread history.
    const makeRunControls = (input: {
      readonly threadId: ThreadId;
      readonly runId: RunId;
      readonly attemptId: OrchestrationV2RunAttempt["id"];
      readonly providerThreadId: OrchestrationV2ProviderThread["id"];
      readonly runOrdinal: number;
      readonly worktreePath: string | null;
      readonly inheritedBackgroundTurnItems: ReturnType<
        typeof RunExecutionService.selectInheritedBackgroundTurnItems
      >;
    }) => {
      const isCurrentAttemptIn = (statuses: ReadonlyArray<OrchestrationV2Run["status"]>) =>
        projectionStore
          .getRun(input.threadId, input.runId)
          .pipe(
            Effect.map(
              (run) => run?.activeAttemptId === input.attemptId && statuses.includes(run.status),
            ),
          );
      const isCurrentAttemptInStatus = (expectedStatus: OrchestrationV2Run["status"]) =>
        isCurrentAttemptIn([expectedStatus]);
      return {
        isCurrentAttemptInStatus,
        loadInheritedBackgroundTurnItems: () =>
          projectionStore
            .getInheritedBackgroundTurnItems({
              threadId: input.threadId,
              currentProviderThreadId: input.providerThreadId,
              currentRunOrdinal: input.runOrdinal,
            })
            .pipe(Effect.catchCause(() => Effect.succeed(input.inheritedBackgroundTurnItems))),
        readLatestProviderTurnOrdinal: (turn: {
          readonly threadId: ThreadId;
          readonly providerThreadId: OrchestrationV2ProviderThread["id"];
        }) =>
          projectionStore.getThreadRecords(turn.threadId, ["providerTurns"]).pipe(
            Effect.map((records) =>
              Math.max(
                0,
                ...records.providerTurns
                  .filter((stored) => stored.providerThreadId === turn.providerThreadId)
                  .map((stored) => stored.ordinal),
              ),
            ),
            Effect.catchCause((cause) =>
              Effect.logWarning("Failed to read stored provider turn ordinals.", {
                threadId: turn.threadId,
                cause,
              }).pipe(Effect.as(0)),
            ),
          ),
        shouldStartProviderTurn: () => isCurrentAttemptInStatus("running"),
        shouldFinalizeRun: () => isCurrentAttemptIn(["starting", "running"]),
        hasUnpairedRunInterruptRequest: () =>
          projectionStore
            .hasUnpairedRunInterruptRequest(
              input.threadId,
              idAllocator.derive.runSignalTurnItem({
                runId: input.runId,
                signal: "interrupt-request",
              }),
              idAllocator.derive.runSignalTurnItem({
                runId: input.runId,
                signal: "interrupt-result",
              }),
            )
            .pipe(Effect.catchCause(() => Effect.succeed(false))),
        hasWorkspaceMoved: () =>
          projectionStore.getThread(input.threadId).pipe(
            Effect.map((current) => current.worktreePath !== input.worktreePath),
            Effect.catchCause(() => Effect.succeed(false)),
          ),
        loadUnsettledWork: (threadId: ThreadId, nodeIds: ReadonlyArray<NodeId>) =>
          projectionStore
            .getThreadRecords(threadId, ["subagents", "nodes", "turnItems"], {
              nodeIds,
              subagentIds: nodeIds,
              turnItemStatuses: ["pending", "running", "waiting"],
            })
            .pipe(
              Effect.catchTags({
                ProjectionStoreThreadNotFoundError: () =>
                  Effect.succeed({ subagents: [], nodes: [], turnItems: [] }),
              }),
            ),
        loadRunInterrupt: () =>
          projectionStore
            .getThreadRecords(
              input.threadId,
              ["turnItems", "providerThreads", "providerSessions"],
              {
                turnItemTypes: ["run_interrupt_request"],
                turnItemStatuses: ["completed"],
                turnItemRunIds: [input.runId],
              },
            )
            .pipe(
              Effect.map((records) =>
                RunExecutionService.resolveRunInterrupt(records, input.providerThreadId),
              ),
              Effect.catchCause(() => Effect.undefined),
            ),
        loadRunOpenItems: () =>
          projectionStore
            .getThreadRecords(input.threadId, ["turnItems"], { turnItemRunIds: [input.runId] })
            .pipe(
              Effect.map(({ turnItems }) =>
                turnItems.filter(
                  (item) =>
                    item.status === "running" &&
                    item.type !== "subagent" &&
                    item.providerThreadId === input.providerThreadId,
                ),
              ),
              Effect.orElseSucceed(() => []),
            ),
      };
    };

    const makeDeliverySession = (
      session: ProviderAdapter.ProviderAdapterSessionRuntime,
      startWithHandoffs: (
        input: Parameters<ProviderAdapter.ProviderAdapterSessionRuntime["startTurn"]>[0],
        compact?: boolean,
      ) => ReturnType<ProviderAdapter.ProviderAdapterSessionRuntime["startTurn"]>,
    ) => {
      let deliveredAttemptId: RunAttemptId | undefined;
      const start = (
        input: Parameters<ProviderAdapter.ProviderAdapterSessionRuntime["startTurn"]>[0],
        compact = false,
      ) =>
        Effect.suspend(() => {
          if (deliveredAttemptId === undefined || deliveredAttemptId === input.attemptId) {
            deliveredAttemptId = input.attemptId;
            return startWithHandoffs(input, compact);
          }
          return compact && session.compactThread !== undefined
            ? session.compactThread(input)
            : session.startTurn(input);
        });
      return {
        ...session,
        startTurn: (input: Parameters<typeof session.startTurn>[0]) => start(input),
        // Pending context can prompt a resume, so even a session without native resume takes one.
        resumeTurn: (input: ProviderAdapter.ProviderAdapterResumeTurnInput) =>
          session.resumeTurn === undefined &&
          deliveredAttemptId !== undefined &&
          deliveredAttemptId !== input.attemptId
            ? Effect.fail(
                new ProviderAdapter.ProviderAdapterTurnStartError({
                  driver: session.driver,
                  threadId: input.threadId,
                  providerThreadId: input.providerThread.id,
                  runId: input.runId,
                  cause: new ProviderAdapter.ProviderResumeUnsupportedError({
                    driver: session.driver,
                    providerThreadId: input.providerThread.id,
                  }),
                }),
              )
            : start(ProviderAdapter.resumeTurnInput(input)),
        ...(session.compactThread === undefined
          ? {}
          : {
              compactThread: (input: Parameters<typeof session.startTurn>[0]) => start(input, true),
            }),
      };
    };

    const writeBeforeStart = Effect.fn("orchestrationV2.providerTurnStart.writeBeforeStart")(
      function* (input: {
        readonly run: OrchestrationV2Run;
        readonly rootNode: OrchestrationV2ExecutionNode;
        readonly attempt: OrchestrationV2RunAttempt;
        readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
        readonly signal: string;
        readonly expectedStatus?: "starting" | "running";
        readonly status: "completed" | "failed" | "starting";
        readonly now: DateTime.Utc;
        readonly startedAt?: DateTime.Utc;
        readonly providerInstanceId: OrchestrationV2Run["providerInstanceId"];
        readonly itemProviderThreadId: OrchestrationV2ProviderThread["id"] | null;
        readonly item:
          | Pick<Extract<OrchestrationV2TurnItem, { type: "error" }>, "type" | "title" | "failure">
          | Pick<
              Extract<OrchestrationV2TurnItem, { type: "compaction" }>,
              "type" | "title" | "driver" | "summary"
            >
          | Pick<
              Extract<OrchestrationV2TurnItem, { type: "command_execution" }>,
              "type" | "title" | "input" | "output" | "exitCode"
            >;
        readonly providerThreadUpdate?: OrchestrationV2ProviderThread;
        /** Checked right before the write; false leaves the run as it is. */
        readonly beforeWrite?: Effect.Effect<boolean>;
        readonly additionalEvents?: ReadonlyArray<OrchestrationV2DomainEvent>;
      }) {
        const { run, rootNode, attempt, turnItems, now, status } = input;
        const runId = run.id;
        const started = input.startedAt === undefined ? {} : { startedAt: input.startedAt };
        const item: OrchestrationV2TurnItem = {
          id: idAllocator.derive.runSignalTurnItem({ runId, signal: input.signal }),
          threadId: run.threadId,
          runId,
          nodeId: rootNode.id,
          providerThreadId: input.itemProviderThreadId,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal:
            Math.max(
              0,
              ...turnItems.filter((item) => item.runId === runId).map((item) => item.ordinal),
            ) + 1,
          status: status === "starting" ? "completed" : status,
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          ...input.item,
        };
        const eventPayloads = [
          { type: "turn-item.updated", payload: item },
          ...(status === "starting"
            ? []
            : ([
                { type: "run.updated", payload: { ...run, status, ...started, completedAt: now } },
                {
                  type: "run-attempt.updated",
                  payload: { ...attempt, status, ...started, completedAt: now },
                },
                {
                  type: "node.updated",
                  payload: { ...rootNode, status, ...started, completedAt: now },
                },
              ] as const)),
          ...(input.providerThreadUpdate === undefined
            ? []
            : [
                {
                  type: "provider-thread.updated" as const,
                  payload: input.providerThreadUpdate,
                },
              ]),
        ] as const;
        const events = yield* Effect.forEach(eventPayloads, (event) =>
          Effect.gen(function* () {
            return {
              ...event,
              id: yield* idAllocator.allocate.event({ threadId: run.threadId }),
              threadId: run.threadId,
              runId,
              nodeId: rootNode.id,
              providerInstanceId: input.providerInstanceId,
              occurredAt: now,
            } satisfies OrchestrationV2DomainEvent;
          }),
        );
        if (input.beforeWrite !== undefined && !(yield* input.beforeWrite))
          return "unused" as const;
        const written = yield* eventSink.writeIfRunCurrent({
          threadId: run.threadId,
          runId,
          activeAttemptId: attempt.id,
          expectedStatus: input.expectedStatus ?? "starting",
          events: [...events, ...(input.additionalEvents ?? [])],
        });
        // A steering restart that cannot start still ends a run whose earlier turns counted.
        if (!written.committed) return "stopped" as const;
        if (status === "starting") return "switched" as const;
        yield* launches.finish(attempt.id, false);
        yield* turnAnalytics.runSettled({
          runId,
          status,
          completedAt: now,
          childrenRunning: false,
        });
        return "settled" as const;
      },
    );

    /**
     * Moves the provider thread onto a compaction prepared while it worked. A compaction run then
     * ends without a provider turn; any other run starts again on the compacted session.
     */
    const applyPreparedCompaction = Effect.fn(
      "orchestrationV2.providerTurnStart.applyPreparedCompaction",
    )(function* (input: {
      readonly compaction: PreparedBackgroundCompaction;
      readonly applyPreparedCompaction: NonNullable<
        ProviderAdapter.ProviderAdapterSessionRuntime["applyPreparedCompaction"]
      >;
      readonly discard: ProviderAdapter.ProviderAdapterSessionRuntime["discardPreparedCompaction"];
      readonly sessionThreshold: number | undefined;
      readonly message: "compaction" | "other_slash" | "normal";
      readonly run: OrchestrationV2Run;
      readonly rootNode: OrchestrationV2ExecutionNode;
      readonly attempt: OrchestrationV2RunAttempt;
      readonly providerThread: OrchestrationV2ProviderThread;
      readonly projection: Pick<
        OrchestrationV2ThreadProjection,
        "runs" | "attempts" | "providerTurns" | "turnItems" | "contextHandoffs"
      >;
      readonly driver: OrchestrationV2ProviderThread["driver"];
    }) {
      const { compaction, run, rootNode, attempt, providerThread } = input;
      const logContext = {
        threadId: run.threadId,
        runId: run.id,
        providerThreadId: providerThread.id,
      };
      const enabled = serverSettings.getSettings.pipe(
        Effect.map((settings) => settings.backgroundCompactionEnabled),
        Effect.orElseSucceed(() => false),
      );
      // A delivery still pending on the source is settled by a turn on the source; moving now
      // would leave it there and send its history again. Kept for a later turn.
      const sourceNativeId = providerThread.nativeThreadRef?.nativeId;
      if (
        input.projection.contextHandoffs.some(
          (handoff) =>
            handoff.toProviderThreadId === providerThread.id &&
            handoff.delivery?.status === "pending" &&
            handoff.delivery.nativeThreadId === sourceNativeId,
        )
      ) {
        return "unused" as const;
      }
      const matches =
        backgroundCompactionMatches(compaction, { providerThread, run }) && (yield* enabled);
      // The turn-start projection holds only this run's items; earlier compactions bound growth.
      const compactions = matches
        ? yield* projectionStore
            .getThreadRecords(run.threadId, ["turnItems"], {
              turnItemTypes: ["compaction"],
              turnItemStatuses: ["completed"],
            })
            .pipe(
              Effect.map((records) => records.turnItems),
              Effect.orElseSucceed(() => input.projection.turnItems),
            )
        : [];
      const reason = matches
        ? backgroundCompactionApplyReason({
            compaction,
            message: input.message,
            usageByRun: providerThreadUsageByRun(
              { ...input.projection, turnItems: compactions },
              providerThread.id,
              run.ordinal,
            ),
            sessionThreshold: input.sessionThreshold,
          })
        : null;
      // Kept for a later turn only while it still fits the session and nothing asked to compact.
      if (reason === null && matches && input.message !== "compaction") return "unused" as const;
      // Keep the copy visible to invalidation until the write. The taker owns all cleanup.
      let committed = false;
      const applyTaken = Effect.gen(function* () {
        if (reason === null || reason === "does_not_fit") return "unused" as const;
        const applied = yield* input
          .applyPreparedCompaction({
            providerThread,
            prepared: compaction.prepared,
            modelSelection: compaction.modelSelection,
          })
          .pipe(
            Effect.catchCauseIf(
              (cause) => !Cause.hasInterruptsOnly(cause),
              (cause) =>
                Effect.logWarning("background compaction could not be applied", {
                  ...logContext,
                  cause,
                }).pipe(Effect.as(null)),
            ),
          );
        if (applied?.nativeThreadRef?.nativeId == null) return "unused" as const;
        const now = yield* DateTime.now;
        // Usage measured before the switch counts what the compaction removed.
        const switched: OrchestrationV2ProviderThread = {
          ...applied,
          contextUsage: null,
          updatedAt: now,
        };
        const item = {
          type: "compaction" as const,
          title: "Context compacted",
          driver: input.driver,
        };
        const signal = "background-compaction";
        // The copy holds everything the source session did, so history delivered to the source
        // stays delivered; otherwise a missed run's retry would be sent into the copy again.
        const copyNativeThreadId = applied.nativeThreadRef.nativeId;
        const carriedHandoffs = yield* Effect.forEach(
          input.projection.contextHandoffs.filter(
            (handoff) =>
              handoff.toProviderThreadId === providerThread.id &&
              handoff.delivery !== undefined &&
              handoff.delivery.status !== "pending" &&
              handoff.delivery.nativeThreadId === sourceNativeId,
          ),
          (handoff) =>
            Effect.gen(function* () {
              return {
                id: yield* idAllocator.allocate.event({ threadId: run.threadId }),
                type: "context-handoff.updated" as const,
                threadId: run.threadId,
                runId: run.id,
                providerInstanceId: run.providerInstanceId,
                occurredAt: now,
                payload: {
                  ...handoff,
                  delivery: { ...handoff.delivery!, nativeThreadId: copyNativeThreadId },
                  updatedAt: now,
                },
              } satisfies OrchestrationV2DomainEvent;
            }),
        );
        const command = reason === "compaction_command";
        return yield* writeBeforeStart({
          run,
          rootNode,
          attempt,
          turnItems: input.projection.turnItems,
          signal,
          status: command ? "completed" : "starting",
          now,
          startedAt: now,
          providerInstanceId: run.providerInstanceId,
          itemProviderThreadId: providerThread.id,
          item,
          providerThreadUpdate: command ? { ...switched, status: "idle" } : switched,
          beforeWrite: enabled.pipe(
            Effect.flatMap((on) =>
              on ? backgroundCompactions.release(compaction) : Effect.succeed(false),
            ),
          ),
          additionalEvents: carriedHandoffs,
        }).pipe(
          Effect.tap((outcome) =>
            Effect.sync(() => {
              committed = outcome === "switched" || outcome === "settled";
            }),
          ),
          Effect.uninterruptible,
          Effect.tap((outcome) =>
            Effect.logInfo("background compaction apply", { ...logContext, reason, outcome }),
          ),
        );
      });
      return yield* Effect.acquireUseRelease(
        backgroundCompactions.take(compaction),
        (taken) => (taken ? applyTaken : Effect.succeed("unused" as const)),
        (taken) =>
          !taken || committed
            ? Effect.void
            : backgroundCompactions
                .release(compaction)
                .pipe(Effect.andThen(input.discard?.(compaction.prepared) ?? Effect.void)),
      );
    });

    const start = Effect.fn("orchestrationV2.providerTurnStart.start")(function* (
      input: {
        readonly threadId: ThreadId;
        readonly runId: RunId;
        readonly willRetry?: boolean;
      },
      captureStartingRun: (run: OrchestrationV2Run) => void,
      admissionValid: Effect.Effect<boolean> | undefined,
    ) {
      const { runId, threadId } = input;
      const projection = yield* projectionStore.getTurnStartContext(input.threadId, runId);
      const run = projection.runs.find((candidate) => candidate.id === runId);
      if (run === undefined) {
        return yield* new ProviderTurnStartError({ runId, cause: `Run ${runId} was not found.` });
      }
      if (projection.thread.deletedAt != null || run.status !== "starting") {
        return;
      }
      captureStartingRun(run);
      const rootNode = projection.nodes.find((candidate) => candidate.id === run.rootNodeId);
      const attempt = projection.attempts.find((candidate) => candidate.id === run.activeAttemptId);
      const providerThread = projection.providerThreads.find(
        (candidate) => candidate.id === run.providerThreadId,
      );
      const message = projection.messages.find((candidate) => candidate.id === run.userMessageId);
      const checkpointScope = projection.checkpointScopes.find(
        (candidate) => candidate.id === rootNode?.checkpointScopeId,
      );
      // Older versions also stored subagent replies as history handoffs. Their
      // queued completion messages carry the results without a history budget.
      const subagentResultTransfers = new Set(
        projection.contextTransfers
          .filter((transfer) => transfer.type === "subagent_result")
          .map((transfer) => transfer.id),
      );
      const forkTransferIds = new Set(
        projection.contextTransfers
          .filter(
            (transfer) => transfer.type === "fork" && transfer.targetThreadId === input.threadId,
          )
          .map((transfer) => transfer.id),
      );
      const contextBoundary = contextBoundaryOrdinal(projection);
      // Rewinding a fork to its start can swap in an empty native session, losing the turn that
      // carried the source thread's history. Delivery skips a session that already holds it, and
      // a later fresh-context run starts without it.
      const isForkHistoryOfRewoundRun = (handoff: OrchestrationV2ContextHandoff) =>
        run.freshContext !== true &&
        handoff.transferId != null &&
        forkTransferIds.has(handoff.transferId) &&
        projection.runs.some(
          (source) =>
            source.id === handoff.targetRunId &&
            source.status === "rolled_back" &&
            source.ordinal >= contextBoundary,
        );
      const deliveredAttemptIds = new Set(
        projection.providerTurns.filter(isDeliveredProviderTurn).map((turn) => turn.runAttemptId),
      );
      const slashCommandMessageIds = new Set(
        projection.messages.filter(isNativeSlashCommandMessage).map((candidate) => candidate.id),
      );
      let deliveredRuns: ReadonlySet<RunId> | undefined;
      const deliveredRunIds = () =>
        (deliveredRuns ??= new Set(
          projection.attempts
            .filter((attempt) => deliveredAttemptIds.has(attempt.id))
            .map((attempt) => attempt.runId),
        ));
      const keptAcceptedRunsAfter = (ordinal: number) => {
        return projection.runs.filter(
          (source) =>
            source.providerThreadId === run.providerThreadId &&
            source.ordinal > ordinal &&
            source.ordinal < run.ordinal &&
            source.status !== "rolled_back" &&
            (source.status === "completed" || deliveredRunIds().has(source.id)),
        );
      };
      // A retry delta carries later refused prompts. An accepted prompt and its reply need the full recovery history.
      const firstDestination = providerThread?.firstRunOrdinal;
      const firstHandoff =
        run.freshContext !== true &&
        firstDestination != null &&
        firstDestination > Math.max(1, contextBoundary) &&
        providerThread !== undefined &&
        projection.contextHandoffs.length > 0
          ? findProviderHandoffAtRewindBoundary(
              providerThread,
              projection.runs.find((source) => source.ordinal === firstDestination - 1),
              projection.contextHandoffs,
            )
          : undefined;
      const isRewoundBoundaryHandoff =
        firstHandoff !== undefined &&
        (firstHandoff.delivery === undefined || firstHandoff.delivery.status === "pending") &&
        projection.runs.some(
          (source) => source.id === firstHandoff.targetRunId && source.status === "rolled_back",
        );
      const keptAcceptedAfterFirstHandoff = isRewoundBoundaryHandoff
        ? keptAcceptedRunsAfter(firstHandoff.coveredRunOrdinals.to)
        : [];
      const rewoundHandoff =
        isRewoundBoundaryHandoff && keptAcceptedAfterFirstHandoff.length === 0
          ? firstHandoff
          : undefined;
      // Slash commands defer inline delivery, so keep the rewound handoff pending until a prompt consumes it.
      const deferredRewoundHandoff =
        isRewoundBoundaryHandoff &&
        firstHandoff.delivery === undefined &&
        keptAcceptedAfterFirstHandoff.every((source) =>
          slashCommandMessageIds.has(source.userMessageId),
        )
          ? firstHandoff
          : undefined;
      const isPendingForRun = (handoff: OrchestrationV2ContextHandoff, anyProviderThread = false) =>
        handoff.status === "ready" &&
        (handoff.targetRunId === run.id ||
          handoff === rewoundHandoff ||
          handoff === deferredRewoundHandoff ||
          isForkHistoryOfRewoundRun(handoff) ||
          ((anyProviderThread || handoff.toProviderThreadId === run.providerThreadId) &&
            projection.runs.some(
              (source) =>
                source.id === handoff.targetRunId &&
                // A settled delivery retires history of this thread: the session that took it
                // holds it, and a fresh session starts from a full summary of the thread. That
                // summary lacks another thread's history (a fork source, a merge-back).
                (((source.status === "failed" ||
                  source.status === "interrupted" ||
                  source.status === "cancelled") &&
                  !(
                    (handoff.delivery?.status === "injected" ||
                      handoff.delivery?.status === "inline") &&
                    handoff.fromProviderThreadIds.length > 0 &&
                    handoff.fromProviderThreadIds.every((id) =>
                      projection.providerThreads.some((candidate) => candidate.id === id),
                    )
                  )) ||
                  (source.status === "completed" &&
                    handoff.delivery === undefined &&
                    // Slash command turns defer history to the next turn.
                    slashCommandMessageIds.has(source.userMessageId))),
            )));
      const isSideChatHandoff = (handoff: OrchestrationV2ContextHandoff) =>
        projection.thread.lineage.sideChat === true &&
        ContextHandoffService.isSideChatContextHandoff(handoff);
      const handoffs = projection.contextHandoffs.filter(
        (handoff) =>
          !isSideChatHandoff(handoff) &&
          (handoff.transferId == null || !subagentResultTransfers.has(handoff.transferId)) &&
          isPendingForRun(handoff),
      );
      // Carried forward until a provider turn accepts them, and re-sent when a fresh native
      // session rebuilds full history (provider switch, resume recovery, or rewind). A fresh
      // session starts without them, and an unscheduled fresh run retires them. A schedule's fresh
      // run is a side conversation, so the thread's next turn still gets them.
      const activeSideChatHandoffs = projection.contextHandoffs.filter(
        (handoff) => isSideChatHandoff(handoff) && handoff.status === "ready",
      );
      const carriedSideChatHandoffs = activeSideChatHandoffs.filter(
        (handoff) => handoff.delivery === undefined && isPendingForRun(handoff, true),
      );
      const sideChatHandoff = run.freshContext === true ? undefined : carriedSideChatHandoffs[0];
      const nativeForkTransfer = projection.contextTransfers.find(
        (transfer) =>
          transfer.type === "fork" &&
          transfer.targetThreadId === input.threadId &&
          transfer.targetRunId === run.id &&
          transfer.status === "pending" &&
          transfer.resolution === null,
      );
      if (
        rootNode === undefined ||
        attempt === undefined ||
        providerThread === undefined ||
        providerThread.providerSessionId === null ||
        message === undefined ||
        checkpointScope === undefined
      ) {
        return yield* new ProviderTurnStartError({
          runId,
          cause: `Run ${runId} is missing its execution projection state.`,
        });
      }
      if (
        activeSideChatHandoffs.length > 0 &&
        run.freshContext === true &&
        !isScheduledFreshRun(run, projection.turnItems)
      ) {
        const updatedAt = yield* DateTime.now;
        const retired = yield* eventSink.writeIfRunCurrent({
          threadId: run.threadId,
          runId,
          activeAttemptId: attempt.id,
          expectedStatus: "starting",
          events: yield* Effect.forEach(activeSideChatHandoffs, (handoff) =>
            Effect.map(idAllocator.allocate.event({ threadId: projection.thread.id }), (id) => ({
              id,
              type: "context-handoff.updated" as const,
              threadId: projection.thread.id,
              runId: run.id,
              providerInstanceId: run.providerInstanceId,
              occurredAt: updatedAt,
              payload: { ...handoff, status: "superseded" as const, updatedAt },
            })),
          ),
        });
        if (!retired.committed) return;
      }
      const manualResume =
        run.manualContinuationOfRunId !== undefined && attempt.reason !== "steering_restart";
      const resumeSource = manualResume
        ? unsentManualContinuationSource(run, projection)
        : undefined;
      const unsentResumeMessage =
        resumeSource !== undefined
          ? projection.messages.find((source) => source.id === resumeSource.userMessageId)
          : undefined;
      const providerMessage = unsentResumeMessage ?? message;
      const settleStartFailure = Effect.fn("ProviderTurnStartService.settleStartFailure")(
        function* (failed: {
          readonly signal: string;
          readonly title: string;
          readonly expectedStatus?: "starting" | "running";
          readonly startedAt?: DateTime.Utc;
          readonly error: Error;
          readonly message?: string;
          readonly code?: string;
        }) {
          yield* writeBeforeStart({
            run,
            rootNode,
            attempt,
            turnItems: projection.turnItems,
            signal: failed.signal,
            ...(failed.expectedStatus === undefined
              ? {}
              : { expectedStatus: failed.expectedStatus }),
            ...(failed.startedAt === undefined ? {} : { startedAt: failed.startedAt }),
            status: "failed",
            now: yield* DateTime.now,
            providerInstanceId: run.providerInstanceId,
            itemProviderThreadId: providerThread.id,
            item: {
              type: "error",
              title: failed.title,
              failure: makeProviderFailure({
                cause: failed.error,
                message: failed.message ?? startFailureMessage(failed.error),
                class: "provider_error",
                code: failed.code,
              }),
            },
          });
        },
      );
      if (
        expandAssistantCitationsForProvider(providerMessage.text).length >
        PROVIDER_SEND_TURN_MAX_INPUT_CHARS
      ) {
        yield* writeBeforeStart({
          run,
          rootNode,
          attempt,
          turnItems: projection.turnItems,
          signal: "expanded-input-too-long",
          status: "failed",
          now: yield* DateTime.now,
          providerInstanceId: run.providerInstanceId,
          itemProviderThreadId: providerThread.id,
          item: {
            type: "error",
            title: "Message is too long",
            failure: makeProviderFailure({
              class: "validation_error",
              message: `Message exceeds ${PROVIDER_SEND_TURN_MAX_INPUT_CHARS.toLocaleString("en-US")} characters after expanding quotes. Shorten it and try again.`,
            }),
          },
        });
        return;
      }
      if (
        allowsNativeMessageCommand(providerMessage) &&
        providerMessage.attachments.length === 0 &&
        providerMessage.text.trimStart().startsWith("/")
      ) {
        const isEmptyCompaction =
          isNativeCompactionCommand(providerMessage) && !projection.hasConversation;
        // Preparation may select a new provider; account commands still target the last native session.
        const nativeThreads = new Map(
          projection.providerThreads
            .filter(
              (candidate) => candidate.ownerNodeId === null && candidate.nativeThreadRef !== null,
            )
            .map((candidate) => [candidate.id, candidate]),
        );
        const previousNativeRun = projection.runs.reduce<OrchestrationV2Run | undefined>(
          (previous, candidate) =>
            candidate.ordinal < run.ordinal &&
            candidate.providerThreadId !== null &&
            nativeThreads.has(candidate.providerThreadId) &&
            (previous === undefined || candidate.ordinal > previous.ordinal)
              ? candidate
              : previous,
          undefined,
        );
        const nativeThread = nativeThreads.get(
          previousNativeRun?.providerThreadId ??
            projection.thread.activeProviderThreadId ??
            providerThread.id,
        );
        const authInstanceId = nativeThread?.providerInstanceId ?? run.providerInstanceId;
        const authResult = isEmptyCompaction
          ? null
          : yield* Effect.result(
              providerAuth.tryHandlePromptCommand({
                instanceId: authInstanceId,
                text: projectComposerContextForProvider({
                  text: providerMessage.text,
                  records: providerMessage.context?.records ?? [],
                }),
                hasAttachments: false,
                // A scheduled delivery keeps its task author's createdBy.
                sentByPerson:
                  providerMessage.createdBy === "user" &&
                  providerMessage.scheduledTaskId === undefined,
              }),
            );
        if (isEmptyCompaction || authResult?._tag === "Failure" || authResult?.success) {
          const now = yield* DateTime.now;
          const failure = isEmptyCompaction
            ? makeProviderFailure({
                class: "validation_error",
                message: "Start a conversation before compacting this thread.",
              })
            : authResult?._tag === "Failure"
              ? makeProviderFailure({
                  class: "permission_error",
                  message: authResult.failure.detail,
                })
              : undefined;
          const status = failure === undefined ? "completed" : "failed";
          yield* writeBeforeStart({
            run,
            rootNode,
            attempt,
            turnItems: projection.turnItems,
            signal: isEmptyCompaction ? "empty-compaction" : "provider-sign-out",
            status,
            now,
            startedAt: now,
            providerInstanceId: authInstanceId,
            itemProviderThreadId: nativeThread?.id ?? providerThread.id,
            item:
              failure !== undefined
                ? {
                    type: "error",
                    title: isEmptyCompaction
                      ? "Cannot compact an empty thread"
                      : "Provider sign-out failed",
                    failure,
                  }
                : {
                    type: "command_execution",
                    title: "Provider signed out",
                    input: providerMessage.text.trim(),
                    output: "Provider signed out",
                    exitCode: 0,
                  },
            providerThreadUpdate: {
              ...providerThread,
              status:
                providerThread.status === "error"
                  ? "error"
                  : providerThread.nativeThreadRef === null
                    ? "not_loaded"
                    : "idle",
              updatedAt: now,
            },
          });
          return;
        }
      }
      const recreateResult = yield* Effect.result(restoreMissingWorktree(projection.thread));
      if (recreateResult._tag === "Failure") {
        if (input.willRetry === true) return yield* recreateResult.failure;
        const { worktreePath } = projection.thread;
        // Git can refuse the checkout, e.g. while the branch is checked out in the project folder.
        // A folder still missing gets the same recovery as one the provider finds missing.
        const stillMissing =
          worktreePath !== null &&
          !(yield* fileSystem.exists(worktreePath).pipe(Effect.orElseSucceed(() => true)));
        yield* settleStartFailure({
          signal: "worktree-recreate-failure",
          title: "Couldn't recreate thread workspace",
          error: recreateResult.failure,
          ...(stillMissing
            ? { code: WORKSPACE_MISSING_ERROR_CODE, message: missingWorkspaceMessage(worktreePath) }
            : { message: recreateResult.failure.message }),
        });
        return;
      }
      if (recreateResult.success !== undefined)
        yield* worktreeRestore.markSetupPending(recreateResult.success.worktreePath);
      const recreated =
        recreateResult.success ?? (yield* worktreeRestore.pendingSetup(projection.thread));
      if (recreated !== undefined) {
        const { project, worktreePath } = recreated;
        // Opening the setup terminal takes its own workspace lease.
        return {
          worktreeSetup: Effect.gen(function* () {
            const setupResult = yield* Effect.result(
              worktreeRestore.runSetupOnce(
                worktreePath,
                Effect.gen(function* () {
                  const setup = yield* setupScripts.runForThread({
                    threadId: projection.thread.id,
                    projectId: project.id,
                    projectCwd: project.workspaceRoot,
                    worktreePath,
                    project,
                    observeCompletion: {},
                  });
                  if (setup.status === "started" && setup.completion) {
                    if (setup.async) {
                      yield* setup.completion.pipe(Effect.forkDetach);
                    } else {
                      const { exitCode } = yield* setup.completion;
                      if (exitCode !== 0)
                        return yield* new WorktreeSetupScriptFailedError({
                          worktreePath,
                          exitCode,
                        });
                    }
                  }
                  yield* worktreeRestore.setupDone(worktreePath);
                }),
                { recreated: recreateResult.success !== undefined },
              ),
            );
            if (setupResult._tag === "Failure") {
              yield* settleStartFailure({
                signal: "worktree-setup-failure",
                title: "Couldn't set up restored workspace",
                error: setupResult.failure,
                message: setupResult.failure.message,
              });
              return false;
            }
            return true;
          }),
        };
      }
      const inheritedBackgroundResult = yield* Effect.result(
        projectionStore.getInheritedBackgroundTurnItems({
          threadId: projection.thread.id,
          currentProviderThreadId: providerThread.id,
          currentRunOrdinal: run.ordinal,
        }),
      );
      if (inheritedBackgroundResult._tag === "Failure") {
        if (input.willRetry === true) return yield* inheritedBackgroundResult.failure;
        yield* settleStartFailure({
          signal: "runtime-recovery-read-failure",
          title: "Couldn't read thread state",
          error: inheritedBackgroundResult.failure,
        });
        return;
      }
      const inheritedBackgroundTurnItems = inheritedBackgroundResult.success;
      const providerSessionId = providerThread.providerSessionId;
      const runControls = makeRunControls({
        threadId: projection.thread.id,
        runId: run.id,
        attemptId: attempt.id,
        providerThreadId: providerThread.id,
        runOrdinal: run.ordinal,
        worktreePath: projection.thread.worktreePath,
        inheritedBackgroundTurnItems,
      });
      const { isCurrentAttemptInStatus } = runControls;

      const resolvedPolicy = yield* runtimePolicy
        .resolve({
          thread: projection.thread,
          modelSelection: run.modelSelection,
        })
        .pipe(Effect.result);
      if (resolvedPolicy._tag === "Failure") {
        const error = resolvedPolicy.failure;
        if (error._tag !== "RuntimePolicyAboveCeilingError") return yield* error;
        yield* settleStartFailure({
          signal: "runtime-mode-above-ceiling",
          title: "Thread mode is above the policy limit",
          error,
          message: error.message,
        });
        return;
      }
      const resolvedRuntimePolicy = resolvedPolicy.success;
      if (!(yield* isCurrentAttemptInStatus("starting"))) return;
      const existingSessionProjection = projection.providerSessions.find(
        (candidate) => candidate.id === providerSessionId,
      );
      // A run that ended without completing can leave its provider turn projected as
      // running when the agent ignored Stop or an interrupt timed out. Every attempt
      // of such a run owns a possible abandoned turn, including attempts a steering
      // restart superseded, and the session cannot be reused until those turns stop.
      const abandonedTurns = abandonedProviderTurns(projection, run, providerThread.id);
      const abandonedTurn = abandonedTurns.at(-1)?.turn;
      let providerTurns = projection.providerTurns;
      if (abandonedTurn !== undefined) {
        const liveSession = yield* providerSessions.get(providerSessionId);
        if (Option.isSome(liveSession)) {
          // The run already ended without stopping its provider — a failed start, an
          // ignored Stop, or an interrupt that never confirmed. Recover that exact
          // turn before reusing its native conversation.
          const recovered = yield* Effect.result(
            liveSession.value.interruptTurn({
              providerThread,
              providerTurnId: abandonedTurn.id,
              requestRuntimeRestart: true,
            }),
          );
          if (recovered._tag === "Failure") {
            if (input.willRetry === true) return yield* recovered.failure;
            yield* settleStartFailure({
              signal: "provider-turn-recovery-failure",
              title: "Provider turn recovery failed",
              error: recovered.failure,
            });
            return;
          }
        }
        const completedAt = yield* DateTime.now;
        const repairEvents = yield* Effect.forEach(abandonedTurns, ({ turn, run: abandonedRun }) =>
          Effect.gen(function* () {
            return {
              id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
              type: "provider-turn.updated" as const,
              threadId: projection.thread.id,
              runId: abandonedRun.id,
              nodeId: turn.nodeId,
              providerInstanceId: abandonedRun.providerInstanceId,
              occurredAt: completedAt,
              payload: { ...turn, status: "interrupted" as const, completedAt },
            };
          }),
        );
        const repaired = yield* eventSink.writeIfRunCurrent({
          threadId: projection.thread.id,
          runId: run.id,
          activeAttemptId: attempt.id,
          expectedStatus: "starting",
          events: repairEvents,
        });
        if (!repaired.committed) return;
        const repairedTurns = new Map(
          repairEvents.map((event) => [event.payload.id, event.payload]),
        );
        providerTurns = providerTurns.map((turn) => repairedTurns.get(turn.id) ?? turn);
      }
      if (admissionValid && !(yield* admissionValid)) return RETRY_ADMISSION;
      const sourceOrdinalWithinScope = yield* findBaselineSourceOrdinal(
        projection.runs,
        run,
        (messageId) =>
          projectionStore
            .getTurnItem({ threadId, itemId: idAllocator.derive.userTurnItem({ messageId }) })
            .pipe(Effect.orElseSucceed(() => null)),
        (checkpointId) =>
          projectionStore
            .getThreadRecords(threadId, ["checkpoints"], { checkpointIds: [checkpointId] })
            .pipe(Effect.orElseSucceed(() => ({ checkpoints: [] }))),
      );
      // Opening a session does not prompt the provider, so the workspace is still unchanged.
      const baseline = yield* runExecution.forkBaseline({
        appThread: projection.thread,
        run,
        checkpointScope,
        sourceOrdinalWithinScope,
      });
      const brokenNativeThread = providerThread.status === "error";
      // Opened without the broken native id, a session that was not live starts fresh.
      const opensFreshSession =
        brokenNativeThread &&
        providerThread.nativeThreadRef !== null &&
        !(yield* providerSessions.isLive(providerSessionId));
      const sessionResult = yield* Effect.result(
        providerSessions.open({
          threadId: projection.thread.id,
          providerSessionId,
          modelSelection: run.modelSelection,
          runtimePolicy: resolvedRuntimePolicy,
          expectedDriver: providerThread.nativeThreadRef?.driver ?? providerThread.driver,
          ...(existingSessionProjection === undefined
            ? {}
            : { resumeFromSession: existingSessionProjection }),
          ...(providerThread.nativeMetadata?.continuationKey === undefined
            ? {}
            : {
                expectedContinuationKey: providerThread.nativeMetadata.continuationKey,
              }),
          ...(providerThread.nativeThreadRef?.nativeId == null || brokenNativeThread
            ? {}
            : { initialNativeThreadId: providerThread.nativeThreadRef.nativeId }),
          ...(providerThread.nativeMetadata?.itemIdentityVersion === undefined
            ? {}
            : {
                initialProviderItemIdentityVersion:
                  providerThread.nativeMetadata.itemIdentityVersion,
              }),
        }),
      );
      if (sessionResult._tag === "Failure") {
        const failure = sessionResult.failure;
        const requiresSignIn =
          "cause" in failure &&
          isProviderAdapterOpenSessionError(failure.cause) &&
          failure.cause.requiresSignIn === true;
        const workspaceMissing = failure._tag === "ProviderWorkspaceMissingError";
        if (input.willRetry === true && !requiresSignIn && !workspaceMissing) return yield* failure;
        yield* settleStartFailure({
          signal: "provider-session-open-failure",
          title: "Provider session failed to open",
          error: failure,
          ...(workspaceMissing
            ? { code: WORKSPACE_MISSING_ERROR_CODE, message: failure.message }
            : {}),
        });
        return;
      }
      const session = sessionResult.success;
      if (!(yield* isCurrentAttemptInStatus("starting"))) return;
      // A compaction carries no inline history, so with a full summary still pending the native
      // session holds none of the conversation: compacting it would summarize nothing.
      if (
        session.injectHistory === undefined &&
        providerMessage.attachments.length === 0 &&
        providerMessage.text.trim().toLowerCase() === "/compact" &&
        handoffs.some(
          (handoff) =>
            handoff.strategy === "full_thread_summary" &&
            (providerThread.nativeThreadRef === null ||
              handoff.delivery?.nativeThreadId !== providerThread.nativeThreadRef.nativeId ||
              handoff.delivery.status === "pending"),
        )
      ) {
        const now = yield* DateTime.now;
        yield* writeBeforeStart({
          run,
          rootNode,
          attempt,
          turnItems: projection.turnItems,
          signal: "empty-compaction",
          status: "failed",
          now,
          startedAt: now,
          providerInstanceId: run.providerInstanceId,
          itemProviderThreadId: providerThread.id,
          item: {
            type: "compaction",
            title: "Nothing to compact yet",
            driver: session.driver,
            summary:
              "This thread's earlier conversation reaches the agent with your next message. Send a message before compacting.",
          },
          providerThreadUpdate: {
            ...providerThread,
            status:
              providerThread.status === "error"
                ? "error"
                : providerThread.nativeThreadRef === null
                  ? "not_loaded"
                  : "idle",
            updatedAt: now,
          },
        });
        return;
      }
      const cutTurn = unsettledStoppedProviderTurn(
        { runs: projection.runs, providerTurns },
        run,
        providerThread,
      );
      // A cut turn the provider did not keep may itself have carried an earlier stopped request,
      // which is lost with it, so keep asking back to a turn the provider kept.
      const droppedCutTurns: Array<NonNullable<typeof cutTurn>> = [];
      for (
        let candidate = cutTurn;
        candidate !== undefined &&
        session.nativeTurnKept !== undefined &&
        !(yield* (
          session
            .nativeTurnKept({ providerThread, nativeTurnId: candidate.nativeTurnId })
            // As when the turn ends: an unknown answer resends the request rather than losing it.
            .pipe(Effect.orElseSucceed(() => false))
        ));
        candidate = unsettledStoppedProviderTurn(
          { runs: projection.runs, providerTurns },
          candidate.run,
          providerThread,
        )
      ) {
        droppedCutTurns.push(candidate);
      }
      const earliestCutTurn = droppedCutTurns.at(-1);
      if (earliestCutTurn !== undefined) {
        // Settle them as a Stop would: mark each request dropped and take back their inline
        // context, so this turn resends all of it. Starting again reads the settled state.
        const occurredAt = yield* DateTime.now;
        const allocateEventId = () =>
          idAllocator.allocate.event({ threadId: projection.thread.id });
        // Its attempt starts before it delivers anything, so later inline deliveries are its own,
        // including handoffs carried from an earlier run that they still target.
        const cutStartedAt =
          projection.attempts.find(
            (candidate) => candidate.id === earliestCutTurn.run.activeAttemptId,
          )?.startedAt ?? earliestCutTurn.run.startedAt;
        const settled = yield* eventSink.writeIfRunCurrent({
          threadId: projection.thread.id,
          runId: run.id,
          activeAttemptId: attempt.id,
          expectedStatus: "starting",
          events: [
            ...(yield* Effect.forEach(droppedCutTurns, (dropped) =>
              Effect.map(allocateEventId(), (id) => ({
                id,
                type: "provider-turn.updated" as const,
                threadId: projection.thread.id,
                runId: dropped.run.id,
                nodeId: dropped.turn.nodeId,
                providerInstanceId: dropped.run.providerInstanceId,
                occurredAt,
                payload: { ...dropped.turn, promptDropped: true as const },
              })),
            )),
            ...(yield* Effect.forEach(
              projection.contextHandoffs.filter(
                (handoff) =>
                  handoff.delivery?.status === "inline" &&
                  handoff.delivery.nativeThreadId === providerThread.nativeThreadRef?.nativeId &&
                  (droppedCutTurns.some((dropped) => handoff.targetRunId === dropped.run.id) ||
                    (cutStartedAt !== null &&
                      DateTime.isGreaterThanOrEqualTo(handoff.updatedAt, cutStartedAt))),
              ),
              ({ delivery: _delivery, ...handoff }) => {
                const owner =
                  droppedCutTurns.find((dropped) => handoff.targetRunId === dropped.run.id) ??
                  earliestCutTurn;
                return Effect.map(allocateEventId(), (id) => ({
                  id,
                  type: "context-handoff.updated" as const,
                  threadId: projection.thread.id,
                  runId: owner.run.id,
                  providerInstanceId: owner.run.providerInstanceId,
                  occurredAt,
                  payload: { ...handoff, updatedAt: occurredAt },
                }));
              },
            )),
          ],
        });
        if (!settled.committed) return;
        // The restarted start captures the same baseline; never let the two write at once.
        yield* baseline;
        return CUT_TURN_SETTLED;
      }
      const preparedCompaction =
        session.applyPreparedCompaction === undefined ||
        cutTurn !== undefined ||
        abandonedTurn !== undefined ||
        nativeForkTransfer !== undefined ||
        handoffs.length > 0 ||
        sideChatHandoff !== undefined ||
        manualResume ||
        run.freshContext === true ||
        run.restartContinuationOfRunId !== undefined ||
        attempt.reason === "steering_restart" ||
        providerThread.status === "error" ||
        projection.runs.some(
          (other) =>
            other.id !== run.id &&
            other.providerThreadId === providerThread.id &&
            isActiveRun(other),
        )
          ? undefined
          : yield* backgroundCompactions.ready(providerThread.id);
      if (preparedCompaction !== undefined) {
        const applied = yield* applyPreparedCompaction({
          compaction: preparedCompaction,
          applyPreparedCompaction: session.applyPreparedCompaction!,
          discard: session.discardPreparedCompaction,
          sessionThreshold: yield* (
            session.compactionThreshold?.(preparedCompaction.sourceNativeThreadId) ??
            Effect.undefined
          ),
          message: isCompactionCommandMessage(providerMessage)
            ? "compaction"
            : isSlashCommandMessage(providerMessage)
              ? "other_slash"
              : "normal",
          run,
          rootNode,
          attempt,
          providerThread,
          projection,
          driver: session.driver,
        });
        if (applied === "settled" || applied === "stopped") return;
        if (applied === "switched") {
          yield* baseline;
          return CUT_TURN_SETTLED;
        }
      }
      const loadFromProvider = Effect.fn("ProviderTurnStartService.loadFromProvider")(function* (
        load: Effect.Effect<OrchestrationV2ProviderThread, ProviderAdapter.ProviderAdapterError>,
      ) {
        const loaded = yield* Effect.result(load);
        if (loaded._tag === "Success") return loaded.success;
        if (input.willRetry === true && !outcomeUnknown(loaded.failure)) {
          return yield* loaded.failure;
        }
        yield* settleStartFailure({
          signal: "provider-thread-load-failure",
          title: "Provider turn failed to start",
          error: loaded.failure,
        });
        return undefined;
      });
      let effectiveHandoffs = handoffs;
      let resumeFellBack = false;
      const slashCommand = isNativeSlashCommandMessage(providerMessage);
      const goalDriver =
        session.driver === "codex" ||
        session.driver === "claudeAgent" ||
        session.providerSession.capabilities.turns.supportsNativeGoals === true;
      const goalCommand = goalDriver && parseNativeGoalCommand(providerMessage) !== null;
      const { carriedText, promptAttachments, carriedSteerMessageIds } = yield* restartSteerPrompt({
        attempt,
        attempts: projection.attempts,
        providerMessage,
        manualResume,
        supportsReceipts: session.supportsRestartSteerReceipts?.() === true,
      }).pipe(Effect.provideService(ProjectionStore.ProjectionStoreV2, projectionStore));
      const provenance = messageProvenance(providerMessage);
      const purpose = liveMessagePurpose(providerMessage, projection.thread);
      const renderMessage = (text: string) => {
        const rendered =
          slashCommand || goalCommand
            ? text
            : formatMessageWithProvenance(text, provenance, purpose);
        const prompt = carriedText + rendered;
        return run.outputSchema === undefined ||
          slashCommand ||
          goalCommand ||
          isProviderCommand(providerMessage)
          ? prompt
          : `${prompt}\n\n${outputInstructions(run.outputSchema)}`;
      };
      let userText = renderMessage(
        projectComposerContextForProvider({
          text: providerMessage.text,
          records: providerMessage.context?.records ?? [],
        }),
      );
      // A scheduled side session can leave the last visible answer outside the conversation we resume.
      const followUp = resumeSource ?? run;
      // An undelivered send stays in the retry handoff until a prompt reaches the provider.
      const earlierRuns = projection.runs.filter((source) => source.ordinal < followUp.ordinal);
      let firstSend = followUp;
      let previous = earlierRuns.pop();
      while (
        previous !== undefined &&
        previous.ordinal === firstSend.ordinal - 1 &&
        previous.status === "failed" &&
        !previous.freshContext &&
        previous.providerThreadId === providerThread.id &&
        !deliveredRunIds().has(previous.id)
      ) {
        firstSend = previous;
        previous = earlierRuns.pop();
      }
      const eligibleReply = (reply: typeof message) =>
        reply.createdBy === "user" &&
        reply.scheduledTaskId === undefined &&
        reply.notification === undefined &&
        !reply.context?.records.some((record) => record.kind === "response") &&
        !isSlashCommandMessage(reply);
      let scheduledContext = "";
      if (
        previous?.freshContext === true &&
        previous.ordinal === firstSend.ordinal - 1 &&
        previous.status === "completed" &&
        previous.providerThreadId !== providerThread.id &&
        previous.completedAt !== null &&
        DateTime.isGreaterThanOrEqualTo(firstSend.requestedAt, previous.completedAt) &&
        !run.freshContext &&
        !followUp.freshContext &&
        (!manualResume ||
          (unsentResumeMessage !== undefined && !deliveredRunIds().has(followUp.id))) &&
        attempt.reason !== "steering_restart" &&
        eligibleReply(providerMessage)
      ) {
        // Let read failures stop the turn. Sending a bare confirmation could approve an older offer.
        const { turnItems } = yield* projectionStore.getThreadRecords(threadId, ["turnItems"], {
          turnItemRunIds: [previous.id],
          turnItemTypes: ["user_message", "assistant_message"],
        });
        const original =
          firstSend === followUp
            ? providerMessage
            : yield* projectionStore.getRunMessage(threadId, firstSend.id);
        if (original && eligibleReply(original) && isScheduledFreshRun(previous, turnItems)) {
          const answer = turnItems.findLast(
            (item) =>
              item.type === "assistant_message" &&
              item.providerThreadId === previous.providerThreadId,
          );
          if (
            answer?.type === "assistant_message" &&
            answer.status === "completed" &&
            !answer.streaming &&
            answer.phase !== "commentary" &&
            answer.phase !== "partial_answer"
          ) {
            scheduledContext = scheduledResponseContext(answer.text);
          }
        }
      }
      // The provider turn marks cancellation work delivered; restart continuations use their own text or resume natively.
      const noteContinuation = isRestartNoteContinuation(
        run,
        projection.runs,
        projection.providerTurns,
        projection.attempts,
      );
      let compactionMessageIdSet: ReadonlySet<string> | undefined;
      const compactionMessageIds = () =>
        (compactionMessageIdSet ??= new Set(
          projection.messages.filter(isNativeSlashCommandMessage).map((candidate) => candidate.id),
        ));
      const restartCancelledWork = pendingRestartCancelledBackgroundWork({
        runs: projection.runs,
        providerTurns: projection.providerTurns,
        compactionMessageIds,
        run,
        attempts: projection.attempts,
      });
      // The turn start context omits settled tasks, so read them only after a Stop disposed some.
      // A failed read fails the start: a turn that ran without the note would count as telling it.
      const stoppedRunIds = stoppedRunIdsOnProviderThread(projection.runs, run.providerThreadId);
      const stoppedTasks =
        stoppedRunIds.length === 0 || compactionMessageIds().has(run.userMessageId)
          ? []
          : pendingStoppedDelegatedTasks({
              providerThreadId: run.providerThreadId,
              runs: projection.runs,
              providerTurns: projection.providerTurns,
              attempts: projection.attempts,
              compactionMessageIds: compactionMessageIds(),
              subagents: (yield* projectionStore.getThreadRecords(
                projection.thread.id,
                ["subagents"],
                { subagentRunIds: stoppedRunIds },
              )).subagents,
            });
      const stoppedPullRequestWatches = compactionMessageIds().has(run.userMessageId)
        ? []
        : pendingStoppedPullRequestWatches({
            providerThreadId: run.providerThreadId,
            runs: projection.runs,
            providerTurns: projection.providerTurns,
            attempts: projection.attempts,
            pullRequests: projection.thread.pullRequests,
            compactionMessageIds: compactionMessageIds(),
          });
      const turnContext = [
        !compactionMessageIds().has(run.userMessageId) &&
        previousTurnInterruptedOnFailure({ run, runs: projection.runs, providerTurns })
          ? SERVER_FAILURE_INTERRUPT_NOTE
          : "",
        restartCancelledWork.length === 0
          ? ""
          : restartCancelledBackgroundWorkNote(restartCancelledWork),
        stoppedTasks.length === 0 ? "" : stoppedDelegatedTasksNote(stoppedTasks),
        stoppedPullRequestWatches.length === 0
          ? ""
          : stoppedPullRequestWatchesNote(stoppedPullRequestWatches),
        scheduledContext,
      ]
        .filter((part) => part !== "")
        .join("\n\n");
      const tokenCap = yield* handoffTokenCapConfig.pipe(
        Effect.orElseSucceed(() => DEFAULT_HANDOFF_TOKEN_CAP),
      );
      const handoffContextForThread = (
        loadedProviderThread: OrchestrationV2ProviderThread,
        cap = tokenCap,
      ) => {
        const measuredContext = latestNativeContextUsage(projection, providerThread);
        const previousSelection =
          measuredContext?.modelSelection ??
          projection.runs.findLast(
            (source) =>
              source.ordinal < run.ordinal &&
              source.startedAt !== null &&
              source.providerThreadId === providerThread.id,
          )?.modelSelection;
        const sameSelection =
          previousSelection === undefined ||
          modelSelectionsEqual(previousSelection, run.modelSelection);
        const sameNativeThread =
          loadedProviderThread.nativeThreadRef?.nativeId ===
          providerThread.nativeThreadRef?.nativeId;
        const threadUsage = loadedProviderThread.contextUsage ?? providerThread.contextUsage;
        const previousUsage = measuredContext
          ? { ...threadUsage, ...measuredContext.usage }
          : threadUsage;
        const reuseTelemetry =
          sameSelection ||
          (previousSelection !== undefined &&
            session.canReuseContextUsage?.(previousSelection, run.modelSelection) === true);
        const knownModelWindow = session.getModelContextWindow?.(
          run.modelSelection,
          resolvedRuntimePolicy.cwd,
        );
        const handoffUsage = contextUsageForHandoff({
          sameNativeThread,
          sameSelection,
          reuseTelemetry,
          previousUsage,
          knownModelWindow,
        });
        const {
          deliveredItemIds,
          summarizedItemIds,
          coveredItemIds,
          deliveredAttemptIds,
          acceptedAttempts,
          nativeInputRunIds,
          legacyInputRunIds,
          estimate,
        } = nativeContextHistory(projection, { ...loadedProviderThread, id: providerThread.id });
        const droppedAttemptIds = new Set(
          projection.providerTurns
            .filter((turn) => !isDeliveredProviderTurn(turn))
            .map((turn) => turn.runAttemptId),
        );
        const nativeContextEstimate = Effect.gen(function* () {
          if (!sameNativeThread) return 0;
          const knowledgeEstimate = yield* knowledge.nativeDeliveryEstimate({
            projectId: projection.thread.projectId,
            threadId: projection.thread.id,
            providerInstanceId: loadedProviderThread.providerInstanceId,
            providerThreadId: providerThread.id,
            nativeThreadId: loadedProviderThread.nativeThreadRef?.nativeId ?? null,
          });
          return (
            knowledgeEstimate +
            estimate(
              (yield* projectionStore.getTurnStartHistory(input.threadId)).filter(
                (item) => item.runId !== run.id,
              ),
            )
          );
        });
        const modelContextWindow =
          knownModelWindow ??
          (handoffUsage !== null || reuseTelemetry ? previousUsage?.maxTokens : undefined);
        const budgetProviderThread = {
          ...loadedProviderThread,
          contextUsage: handoffUsage,
        };
        const missedRuns = projection.runs.filter(
          (source) =>
            source.ordinal < run.ordinal &&
            source.providerThreadId === providerThread.id &&
            (source.status === "failed" ||
              source.status === "interrupted" ||
              (source.status === "cancelled" && droppedAttemptIds.has(source.activeAttemptId))) &&
            !deliveredAttemptIds.has(source.activeAttemptId),
        );
        const missedRunIds = new Set(missedRuns.map((source) => source.id));
        return {
          sameNativeThread,
          handoffUsage,
          deliveredItemIds,
          coveredItemIds,
          acceptedAttempts,
          nativeInputRunIds,
          legacyInputRunIds,
          summarizedItemIds,
          modelContextWindow,
          budgetProviderThread,
          nativeContextEstimate,
          missedRuns,
          missedRunIds,
          budget: Effect.gen(function* () {
            return handoffBudget({
              tokenCap: cap,
              modelContextWindow,
              userText: turnContext === "" ? userText : `${turnContext}\n\n${userText}`,
              attachments: promptAttachments,
              providerThread: budgetProviderThread,
              nativeContextEstimate:
                budgetProviderThread.contextUsage?.usedTokens === undefined
                  ? yield* nativeContextEstimate
                  : 0,
            });
          }),
        };
      };
      const summariesFor =
        (handoffs: ReadonlyArray<OrchestrationV2ContextHandoff>, replaysEarlierRuns: boolean) =>
        (itemIds: ReadonlySet<string>) =>
          conversationSummaries.forHandoff({
            projectId: projection.thread.projectId,
            handoffs,
            itemIds,
            // A summary may cite a source this handoff did not carry, for runs the caller names.
            ...(replaysEarlierRuns && run.ordinal > 1
              ? { replayed: { threadId: projection.thread.id, from: 1, to: run.ordinal - 1 } }
              : {}),
          });
      /** The context restart this turn is large enough for, or undefined. */
      const dueContextRestart = Effect.gen(function* () {
        const settings = yield* serverSettings.getSettings.pipe(
          Effect.map(
            (current) => resolveProjectSettings(current, projection.thread.projectId).settings,
          ),
          Effect.orElseSucceed(() => undefined),
        );
        if (settings === undefined) return undefined;
        const measured = latestNativeContextUsage(projection, providerThread);
        const due = contextRestartDue({
          aboveTokens: settings.contextRestartAboveTokens,
          summariesEnabled: settings.enableConversationSummaries,
          driver: session.driver,
          usage: measured && {
            usedTokens: measured.usage.usedTokens,
            firstUsedTokens: measured.firstUsedTokens,
          },
        });
        return typeof due === "string" ? undefined : due;
      });
      const prepareRetryHandoff = Effect.fn("ProviderTurnStartService.prepareRetryHandoff")(
        function* (context: ReturnType<typeof handoffContextForThread>) {
          const { missedRunIds, coveredItemIds, missedRuns, acceptedAttempts } = context;
          const missedHistory =
            missedRunIds.size === 0
              ? []
              : (yield* projectionStore.getTurnStartHistory(input.threadId, [
                  ...missedRunIds,
                ])).filter((item) => item.runId !== null && missedRunIds.has(item.runId));
          const missedItems = missedHistory.filter(
            (item) => !coveredItemIds.has(item.id) && historicalMessage(item) !== null,
          );
          // The resume fallback summary already covers every earlier run in order. A
          // retry copy after it would rank older missed requests as the newest history.
          // A reused rewound handoff ends at the failed predecessor, so later runs still need it.
          const handoffs =
            missedItems.length === 0 || (resumeFellBack && rewoundHandoff === undefined)
              ? []
              : [
                  yield* contextHandoffService.prepareProviderHandoff({
                    threadId: projection.thread.id,
                    targetRunId: run.id,
                    transferId: null,
                    fromProviderThreadIds: [providerThread.id],
                    toProviderThreadId: providerThread.id,
                    fromProviderInstanceId: run.providerInstanceId,
                    toProviderInstanceId: run.providerInstanceId,
                    coveredRunOrdinals: {
                      from: missedRuns[0]!.ordinal,
                      to: missedRuns.at(-1)!.ordinal,
                    },
                    strategy: "delta_since_target_last_seen",
                    items: missedItems,
                    runs: projection.runs,
                    createdAt: yield* DateTime.now,
                  }),
                ];
          // History delivery (inline or injected) is text only, so missed images ride on prompts
          // until a later run's is accepted. Slash command starts carry none. A missed run's
          // own accepted attempt predates its unsent steering input, so it does not count.
          const runsById = new Map(projection.runs.map((source) => [source.id, source]));
          const messagesById = new Map(projection.messages.map((message) => [message.id, message]));
          let lastPromptOrdinal = 0;
          for (const attempt of acceptedAttempts) {
            if (missedRunIds.has(attempt.runId)) continue;
            const source = runsById.get(attempt.runId);
            if (source === undefined) continue;
            const message = messagesById.get(source.userMessageId);
            if (message !== undefined && isNativeSlashCommandMessage(message)) continue;
            lastPromptOrdinal = Math.max(lastPromptOrdinal, source.ordinal);
          }
          const attachments = missedHistory.flatMap((item) =>
            item.type === "user_message" &&
            item.runId !== null &&
            (runsById.get(item.runId)?.ordinal ?? 0) > lastPromptOrdinal
              ? item.attachments
              : [],
          );
          return { handoffs, attachments };
        },
      );
      const prepareRecoveryHandoff = Effect.fn("ProviderTurnStartService.prepareRecoveryHandoff")(
        function* () {
          const transferId = yield* idAllocator.allocate.contextTransfer({
            sourceThreadId: projection.thread.id,
            targetThreadId: projection.thread.id,
            type: "provider_resume_fallback",
          });
          const createdAt = yield* DateTime.now;
          const history = yield* projectionStore.getTurnStartHistory(input.threadId);
          const boundary = contextBoundaryOrdinal({ runs: projection.runs, turnItems: history });
          const from = Math.max(1, boundary);
          // One kept-run predicate feeds both the stored range and the item filter below, so
          // coverage cannot claim a run the filter excludes. Seeding at `from` preserves
          // `to >= from` when no kept run exists.
          const isIncludedRun = (source: OrchestrationV2Run) =>
            source.ordinal >= boundary &&
            source.ordinal < run.ordinal &&
            source.status !== "rolled_back";
          const includedRunIds = new Set<OrchestrationV2Run["id"]>();
          let to = from;
          for (const source of projection.runs) {
            if (!isIncludedRun(source)) continue;
            includedRunIds.add(source.id);
            to = Math.max(to, source.ordinal);
          }
          const handoff = yield* contextHandoffService.prepareProviderHandoff({
            threadId: projection.thread.id,
            targetRunId: run.id,
            transferId,
            fromProviderThreadIds: [providerThread.id],
            toProviderThreadId: providerThread.id,
            fromProviderInstanceId: providerThread.providerInstanceId,
            toProviderInstanceId: run.providerInstanceId,
            coveredRunOrdinals: { from, to },
            strategy: "full_thread_summary",
            tokenCap: REPLACEMENT_HANDOFF_TOKEN_CAP,
            runs: projection.runs,
            items: [
              ...(boundary === 0
                ? yield* ContextHandoffService.readInheritedHandoffItems(
                    projectionStore,
                    projection.thread,
                  )
                : []),
              ...history.filter((item) =>
                item.runId === null ? boundary === 0 : includedRunIds.has(item.runId),
              ),
            ],
            createdAt,
          });
          return { handoff, transferId, createdAt };
        },
      );
      const recoveryHandoff = yield* Effect.cached(prepareRecoveryHandoff());
      const withRecoveryHandoff = (handoff: OrchestrationV2ContextHandoff) => {
        if (handoff === rewoundHandoff) return effectiveHandoffs;
        // Delivery ranks later handoffs as newer history. Pending handoffs from
        // earlier runs predate this summary; handoffs for this run (provider-switch
        // delta, merge-back) are newer and must stay last.
        return [
          ...effectiveHandoffs.filter((candidate) => candidate.targetRunId !== run.id),
          handoff,
          ...effectiveHandoffs.filter((candidate) => candidate.targetRunId === run.id),
        ];
      };
      let resumedRetryHandoff: Effect.Success<ReturnType<typeof prepareRetryHandoff>> | undefined;
      let resumedHandoffContext: ReturnType<typeof handoffContextForThread> | undefined;
      let portableForkFallback: OrchestrationV2ContextHandoff | undefined;
      let contextRestart: OrchestrationV2ContextRestart | undefined;
      let recordForkMemory: Effect.Effect<void> = Effect.void;
      let recoveryTurnItem: OrchestrationV2TurnItem | undefined;
      // The summary handoff, its transfer and the item showing it, for a turn moved to a fresh session.
      const recoveryRecords = Effect.fn("ProviderTurnStartService.recoveryRecords")(function* () {
        if (rewoundHandoff !== undefined)
          return { handoff: rewoundHandoff, turnItem: undefined, events: [] };
        const { handoff, transferId, createdAt } = yield* recoveryHandoff;
        const previousRun = projection.runs.findLast(
          (candidate) =>
            candidate.providerThreadId === providerThread.id &&
            candidate.ordinal < run.ordinal &&
            candidate.startedAt !== null,
        );
        // Stable per run so a retried start reuses the reserved run-start position.
        const handoffTurnItemId = idAllocator.derive.runSignalTurnItem({
          runId,
          signal: "resume-fallback-handoff",
        });
        // A context restart records its own "Restarted from summaries" handoff below.
        const handoffTurnItem: OrchestrationV2TurnItem | undefined =
          contextRestart !== undefined
            ? undefined
            : {
                id: handoffTurnItemId,
                threadId: projection.thread.id,
                runId,
                nodeId: rootNode.id,
                providerThreadId: providerThread.id,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                // The summary is delivered ahead of this run's own handoffs and message.
                ordinal: yield* turnItemPositions.allocate({
                  threadId: projection.thread.id,
                  turnItemId: handoffTurnItemId,
                  runId,
                  runOrdinal: run.ordinal,
                  placement: "run_start",
                }),
                status: "completed",
                title: "Recovered context",
                startedAt: createdAt,
                completedAt: createdAt,
                updatedAt: createdAt,
                type: "handoff",
                contextHandoffId: handoff.id,
                fromProviderThreadIds: handoff.fromProviderThreadIds,
                toProviderThreadId: handoff.toProviderThreadId,
                fromProviderInstanceIds: [providerThread.providerInstanceId],
                toProviderInstanceId: run.providerInstanceId,
                fromModelSelections: previousRun === undefined ? [] : [previousRun.modelSelection],
                toModel: run.modelSelection.model,
                strategy: handoff.strategy,
                summary: handoff.summaryText,
              };
        const events: Array<OrchestrationV2DomainEvent> = [
          {
            id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
            type: "context-handoff.updated",
            threadId: projection.thread.id,
            runId: run.id,
            providerInstanceId: run.providerInstanceId,
            occurredAt: createdAt,
            payload: handoff,
          },
          {
            id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
            type: "context-transfer.updated",
            threadId: projection.thread.id,
            runId: run.id,
            providerInstanceId: run.providerInstanceId,
            occurredAt: createdAt,
            payload: {
              id: transferId,
              type: "provider_handoff",
              sourceThreadId: projection.thread.id,
              targetThreadId: projection.thread.id,
              sourcePoint: { threadId: projection.thread.id },
              basePoint: null,
              sourceProviderInstanceId: providerThread.providerInstanceId,
              targetProviderInstanceId: run.providerInstanceId,
              targetRunId: run.id,
              status: "resolved_portable",
              resolution: { strategy: "portable_context", contextHandoffId: handoff.id },
              createdBy: "system",
              error: null,
              createdAt,
              updatedAt: createdAt,
              consumedAt: null,
            },
          },
          ...(contextRestart === undefined
            ? []
            : [
                {
                  id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
                  type: "turn-item.updated" as const,
                  threadId: projection.thread.id,
                  runId: run.id,
                  nodeId: rootNode.id,
                  providerInstanceId: run.providerInstanceId,
                  occurredAt: createdAt,
                  payload: {
                    id: idAllocator.derive.runSignalTurnItem({
                      runId: run.id,
                      signal: `context-handoff:${handoff.id}`,
                    }),
                    threadId: projection.thread.id,
                    runId: run.id,
                    nodeId: rootNode.id,
                    providerThreadId: providerThread.id,
                    providerTurnId: null,
                    nativeItemRef: null,
                    parentItemId: null,
                    ordinal: run.ordinal * 100 - 1,
                    status: "completed" as const,
                    title: "Restarted from summaries",
                    startedAt: createdAt,
                    completedAt: createdAt,
                    updatedAt: createdAt,
                    type: "handoff" as const,
                    contextHandoffId: handoff.id,
                    fromProviderThreadIds: [providerThread.id],
                    toProviderThreadId: providerThread.id,
                    fromProviderInstanceIds: [providerThread.providerInstanceId],
                    toProviderInstanceId: run.providerInstanceId,
                    toModel: run.modelSelection.model,
                    strategy: handoff.strategy,
                    summary: handoff.summaryText,
                    contextRestart,
                  },
                },
              ]),
        ];
        return { handoff, turnItem: handoffTurnItem, events };
      });
      // A fresh session would orphan background work still running on the native thread.
      const hasPendingWork = (thread: OrchestrationV2ProviderThread) =>
        session.hasPendingBackgroundWorkForThread?.(thread, { includeSubagents: true }) ??
        session.hasPendingBackgroundWork ??
        Effect.succeed(false);
      const loadProviderThread = Effect.gen(function* () {
        if (nativeForkTransfer !== undefined) {
          let sourceProjection = yield* projectionStore.getThreadRecords(
            nativeForkTransfer.sourceThreadId,
            ["runs", "providerThreads", "attempts", "providerTurns"],
          );
          const sourceRun = sourceProjection.runs.find(
            (candidate) => candidate.id === nativeForkTransfer.sourcePoint.runId,
          );
          const sourceProviderThread = sourceProjection.providerThreads.find(
            (candidate) => candidate.id === sourceRun?.providerThreadId,
          );
          const sourceAttempt = sourceProjection.attempts.find(
            (candidate) => candidate.id === sourceRun?.activeAttemptId,
          );
          const sourceProviderTurn =
            latestProviderTurnForAttempt(sourceProjection.providerTurns, sourceAttempt?.id) ??
            sourceProjection.providerTurns.find(
              (candidate) => candidate.id === sourceAttempt?.providerTurnId,
            );
          if (sourceRun === undefined || sourceProviderThread === undefined) {
            return yield* new ProviderTurnStartError({
              runId,
              cause: `Native fork transfer ${nativeForkTransfer.id} has no source provider execution.`,
            });
          }
          // The source may have started a turn after dispatch planned this fork.
          const sourceBusy = sourceProjection.runs.some(
            (candidate) => candidate.ordinal > sourceRun.ordinal && isActiveRun(candidate),
          );
          let nativeForkFailure: string | undefined;
          if (
            (sourceRun.status === "completed" || sourceRun.status === "waiting") &&
            (!sourceBusy ||
              canForkBusySourceNatively(
                session.providerSession.capabilities,
                sourceProviderTurn?.nativeTurnRef != null,
              ))
          ) {
            // Rolled-back turns are no longer in the source conversation, so they cannot bound a fork.
            const rolledBackAttemptIds = new Set(
              sourceProjection.attempts
                .filter((attempt) =>
                  sourceProjection.runs.some(
                    (candidate) =>
                      candidate.id === attempt.runId && candidate.status === "rolled_back",
                  ),
                )
                .map((attempt) => attempt.id),
            );
            const sourceMessage = (yield* projectionStore.getThreadRecords(
              nativeForkTransfer.sourceThreadId,
              ["messages"],
              { messageIds: [sourceRun.userMessageId] },
            )).messages.find((message) => message.id === sourceRun.userMessageId);
            const forked = yield* Effect.result(
              session
                .forkThread({
                  sourceProviderThread,
                  sourceProviderTurns: sourceProjection.providerTurns.filter(
                    (turn) =>
                      turn.runAttemptId === null || !rolledBackAttemptIds.has(turn.runAttemptId),
                  ),
                  targetThreadId: projection.thread.id,
                  modelSelection: run.modelSelection,
                  runtimePolicy: resolvedRuntimePolicy,
                  ...(sourceProviderTurn === undefined
                    ? {}
                    : { providerTurnId: sourceProviderTurn.id }),
                  ...(sourceMessage === undefined ? {} : { message: sourceMessage }),
                })
                .pipe(
                  Effect.asSome,
                  // A home change can invalidate a native fork after dispatch planned it.
                  Effect.catchTags({ ProviderAdapterProtocolError: () => Effect.succeedNone }),
                ),
            );
            if (forked._tag === "Success" && Option.isSome(forked.success)) {
              // A native fork already contains the accepted source attachments through its fork
              // point. Exclude later runs and receipts from replaced native conversations.
              recordForkMemory = Effect.gen(function* () {
                const nativeThreadId = sourceProviderThread.nativeThreadRef?.nativeId;
                if (nativeThreadId === undefined) return;
                const receipts = yield* knowledge.readSentDeliveries({
                  projectId: projection.thread.projectId,
                  threadIds: [sourceProjection.thread.id],
                  runIds: sourceProjection.runs
                    .filter(
                      (candidate) =>
                        candidate.ordinal <= sourceRun.ordinal &&
                        candidate.status !== "rolled_back",
                    )
                    .map((candidate) => candidate.id),
                });
                yield* knowledge.recordViews(
                  projection.thread.projectId,
                  projection.thread.id,
                  receipts
                    .filter(
                      (receipt) =>
                        receipt.providerThreadId === sourceProviderThread.id &&
                        receipt.nativeThreadId === nativeThreadId,
                    )
                    .flatMap((receipt) =>
                      receipt.items.flatMap((item) =>
                        item.context.selections.flatMap((selection) =>
                          selection.kind === "fact" ? [selection.factId] : [],
                        ),
                      ),
                    ),
                );
              }).pipe(
                Effect.catchCause((cause) =>
                  Cause.hasInterrupts(cause)
                    ? Effect.interrupt
                    : Effect.logWarning("Failed to record inherited native-fork project memory", {
                        runId: run.id,
                      }),
                ),
              );
              return forked.success.value;
            }
            if (forked._tag === "Failure") {
              const sourceUnavailable =
                forked.failure._tag === "ProviderAdapterForkThreadError" &&
                forked.failure.sourceUnavailable === true;
              if (input.willRetry === true && !sourceUnavailable) return yield* forked.failure;
              if (!(yield* isCurrentAttemptInStatus("starting"))) return undefined;
              yield* Effect.logWarning("Starting a native fork in a fresh native session", {
                driver: session.driver,
                providerThreadId: providerThread.id,
                sourceProviderThreadId: sourceProviderThread.id,
                runId,
                errorTag: forked.failure._tag,
              });
              nativeForkFailure = sourceUnavailable
                ? "the provider's transcript is not available on this server"
                : makeProviderFailure({
                    cause: forked.failure,
                    message: startFailureMessage(forked.failure),
                    class: "provider_error",
                  }).message;
              sourceProjection = {
                ...sourceProjection,
                ...(yield* projectionStore.getThreadRecords(nativeForkTransfer.sourceThreadId, [
                  "runs",
                  "attempts",
                ])),
              };
            }
          }
          const nativeForkFailed = nativeForkFailure !== undefined;
          const sourceItems = yield* ContextHandoffService.readForkHistoryItems(
            projectionStore,
            sourceProjection,
            sourceRun,
            projection.thread,
          );
          const createdAt = yield* DateTime.now;
          const handoff = yield* contextHandoffService.prepareProviderHandoff({
            threadId: projection.thread.id,
            targetRunId: run.id,
            transferId: nativeForkTransfer.id,
            fromProviderThreadIds: [sourceProviderThread.id],
            toProviderThreadId: providerThread.id,
            fromProviderInstanceId: sourceRun.providerInstanceId,
            toProviderInstanceId: run.providerInstanceId,
            coveredRunOrdinals: ContextHandoffService.visibleDeltaRunOrdinals(
              sourceProjection,
              sourceItems,
            ),
            strategy: "full_thread_summary",
            items: sourceItems,
            runs: sourceProjection.runs,
            createdAt,
          });
          const loaded = yield* loadFromProvider(
            session.ensureThread({
              threadId: projection.thread.id,
              title: projection.thread.title,
              modelSelection: run.modelSelection,
              runtimePolicy: resolvedRuntimePolicy,
              providerSessionId,
              existingProviderThread: nativeForkFailed
                ? { ...providerThread, nativeThreadRef: null, forkedFrom: null }
                : { ...providerThread, forkedFrom: null },
              // The failed fork may have left the adapter's session half-switched.
              ...(nativeForkFailed ? { forceNewNativeThread: true } : {}),
            }),
          );
          if (loaded === undefined) return undefined;
          portableForkFallback = handoff;
          effectiveHandoffs = [handoff, ...effectiveHandoffs];
          yield* eventSink.write({
            events: [
              {
                id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
                type: "context-handoff.updated",
                threadId: projection.thread.id,
                runId: run.id,
                providerInstanceId: run.providerInstanceId,
                occurredAt: createdAt,
                payload: handoff,
              },
              {
                id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
                type: "context-transfer.updated",
                threadId: projection.thread.id,
                runId: run.id,
                providerInstanceId: run.providerInstanceId,
                occurredAt: createdAt,
                payload: {
                  ...nativeForkTransfer,
                  targetProviderInstanceId: run.providerInstanceId,
                  status: "resolved_portable",
                  resolution: { strategy: "portable_context", contextHandoffId: handoff.id },
                  error: null,
                  updatedAt: createdAt,
                },
              },
              ...(nativeForkFailure === undefined
                ? []
                : [
                    {
                      id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
                      type: "turn-item.updated" as const,
                      threadId: projection.thread.id,
                      runId: run.id,
                      providerInstanceId: run.providerInstanceId,
                      occurredAt: createdAt,
                      payload: {
                        id: idAllocator.derive.runSignalTurnItem({
                          runId,
                          signal: "native-fork-fallback",
                        }),
                        threadId: projection.thread.id,
                        runId,
                        nodeId: rootNode.id,
                        providerThreadId: providerThread.id,
                        providerTurnId: null,
                        nativeItemRef: null,
                        parentItemId: null,
                        ordinal:
                          Math.max(
                            0,
                            ...projection.turnItems
                              .filter((item) => item.runId === runId)
                              .map((item) => item.ordinal),
                          ) + 1,
                        status: "completed" as const,
                        title: "Native fork failed",
                        startedAt: createdAt,
                        completedAt: createdAt,
                        updatedAt: createdAt,
                        type: "system_notice" as const,
                        message: `Could not fork the source conversation natively (${nativeForkFailure}). Started a fresh session with its history.`,
                      },
                    },
                  ]),
            ],
          });
          return loaded;
        }
        if (providerThread.nativeThreadRef === null) {
          // Pass the stored provider row for adoption; adapter-minted duplicates make activeProviderThreadId flap.
          return yield* loadFromProvider(
            session.ensureThread({
              threadId: projection.thread.id,
              title: projection.thread.title,
              modelSelection: run.modelSelection,
              runtimePolicy: resolvedRuntimePolicy,
              providerSessionId,
              existingProviderThread: providerThread,
            }),
          );
        }
        const knowledgeTarget = {
          projectId: projection.thread.projectId,
          threadId: projection.thread.id,
          messageId: message.id,
          attemptId: attempt.id,
          providerInstanceId: providerThread.providerInstanceId,
          providerThreadId: providerThread.id,
          nativeThreadId: providerThread.nativeThreadRef.nativeId,
        };
        // Recall adds facts the saved message does not list, so the receipts decide, not its records.
        let uncertainKnowledge = false;
        // Legacy receipts can identify the attempt without a native destination.
        // Quarantine that old attempt before a genuinely fresh conversation starts.
        for (const scope of ["native-conversation", "attempt"] as const) {
          const target = { ...knowledgeTarget, scope };
          if (!(yield* knowledge.readDeliveryState(target)).uncertain) continue;
          yield* knowledge.markDeliveryUncertain(target);
          uncertainKnowledge = true;
          break;
        }
        // A crash after dispatch leaves prepared indistinguishable from an accepted prompt.
        // Like pending handoff injection, recover onto a fresh native conversation.
        const uncertainDelivery =
          uncertainKnowledge ||
          projection.contextHandoffs.some(
            (handoff) =>
              handoff.toProviderThreadId === providerThread.id &&
              handoff.delivery?.nativeThreadId === providerThread.nativeThreadRef?.nativeId &&
              handoff.delivery?.status === "pending",
          );
        const readRejectedHistory = Effect.gen(function* () {
          if (session.driver !== "codex") return false;
          const previous = projection.runs.findLast(
            (source) =>
              source.providerThreadId === providerThread.id &&
              source.ordinal < run.ordinal &&
              source.activeAttemptId !== null &&
              deliveredAttemptIds.has(source.activeAttemptId),
          );
          if (
            previous === undefined ||
            (previous.status !== "failed" &&
              previous.status !== "interrupted" &&
              previous.status !== "cancelled")
          )
            return false;
          const previousAttempt = projection.attempts.find(
            (source) => source.id === previous.activeAttemptId,
          );
          if (previousAttempt === undefined) return false;
          if (previousAttempt.nativeThreadId !== undefined) {
            if (previousAttempt.nativeThreadId !== providerThread.nativeThreadRef?.nativeId)
              return false;
          } else if (
            projection.contextHandoffs.some(
              (handoff) =>
                handoff.toProviderThreadId === providerThread.id &&
                handoff.strategy === "full_thread_summary" &&
                handoff.delivery?.nativeThreadId === providerThread.nativeThreadRef?.nativeId &&
                handoff.coveredRunOrdinals.to >= previous.ordinal,
            )
          )
            return false;
          // The native resume RPC can succeed while persisted input still rejects every turn.
          return (yield* projectionStore.getNodeErrorItems(
            input.threadId,
            previous.id,
            previous.rootNodeId,
          )).some(
            (item) =>
              item.failure.code === "invalid_encrypted_content" ||
              classifyCodexManagedError(item.failure.message)?.code ===
                "invalid_encrypted_content" ||
              isCodexRejectedAudioInput(item.failure),
          );
        });
        const rejectedHistory = yield* readRejectedHistory;
        const failForPendingWork = loadFromProvider(
          Effect.fail(
            new ProviderAdapter.ProviderAdapterTurnStartError({
              driver: session.driver,
              threadId: projection.thread.id,
              providerThreadId: providerThread.id,
              runId,
              cause: new ContextHandoffBackgroundWorkError(),
            }),
          ),
        );
        if (rejectedHistory && (yield* hasPendingWork(providerThread))) {
          return yield* failForPendingWork;
        }
        // A provider that cannot truncate rolls back into a fresh native session holding none of the kept turns.
        const nativeSessionLacksKeptTurns =
          rewoundHandoff === undefined &&
          !session.providerSession.capabilities.checkpointing.providerCanRollbackConversation &&
          nativeSessionMissesKeptTurns(projection, providerThread, run);
        // Dispatch prepares no import handoff for a session import: its history is in the native session.
        const importedNativeSession =
          projection.thread.historyOrigin === "v1_import" &&
          !projection.providerTurns.some(
            (turn) => turn.providerThreadId === providerThread.id && isDeliveredProviderTurn(turn),
          ) &&
          !projection.contextHandoffs.some(
            (handoff) =>
              handoff.toProviderThreadId === providerThread.id &&
              handoff.strategy === "manual_context",
          );
        // The rollback already opened that fresh session; until something reaches it, it can take the recovery handoff.
        const nativeSessionUnprompted =
          nativeSessionLacksKeptTurns &&
          !projection.attempts.some(
            (source) => source.nativeThreadId === providerThread.nativeThreadRef?.nativeId,
          ) &&
          !projection.contextHandoffs.some(
            (handoff) =>
              handoff.delivery?.nativeThreadId === providerThread.nativeThreadRef?.nativeId,
          );
        // The failed start that this run retries can leave the thread loaded, and then no load
        // tells the provider which run its restart load is for.
        if (
          run.restartContinuationOfRunId !== undefined &&
          session.retryRestartLoad !== undefined
        ) {
          yield* session.retryRestartLoad({
            providerThread,
            runId: run.restartContinuationOfRunId,
            retryRunId: run.id,
          });
        }
        const resumed = yield* Effect.result(
          uncertainDelivery ||
            (nativeSessionLacksKeptTurns && !nativeSessionUnprompted) ||
            rejectedHistory
            ? Effect.fail(
                new ProviderAdapter.ProviderAdapterTurnStartError({
                  driver: session.driver,
                  threadId: projection.thread.id,
                  providerThreadId: providerThread.id,
                  runId,
                  cause: uncertainDelivery
                    ? "Uncertain native history injection"
                    : nativeSessionLacksKeptTurns
                      ? "Native session holds none of the kept conversation"
                      : "Rejected native history",
                }),
              )
            : session.resumeThread({
                providerThread,
                threadId: projection.thread.id,
                modelSelection: run.modelSelection,
                runtimePolicy: resolvedRuntimePolicy,
                importedNativeSession,
                ...(run.restartContinuationOfRunId === undefined
                  ? {}
                  : { restartContinuationRunId: run.id }),
              }),
        );
        if (resumed._tag === "Success" && nativeSessionLacksKeptTurns) {
          const {
            handoff,
            turnItem: handoffTurnItem,
            events: recoveryEventList,
          } = yield* recoveryRecords();
          const recoveryWrite = yield* eventSink.writeIfRunCurrent({
            threadId: projection.thread.id,
            runId: run.id,
            activeAttemptId: attempt.id,
            expectedStatus: "starting",
            events: recoveryEventList,
          });
          if (!recoveryWrite.committed) return undefined;
          effectiveHandoffs = withRecoveryHandoff(handoff);
          resumeFellBack = true;
          recoveryTurnItem = handoffTurnItem;
          return resumed.success;
        }
        if (resumed._tag === "Success") {
          const context = handoffContextForThread(resumed.success);
          context.budget = yield* Effect.cached(context.budget);
          resumedHandoffContext = context;
          resumedRetryHandoff = yield* prepareRetryHandoff(context);
          const fits = yield* deliverContextHandoffs({
            refreshSources,
            handoffs: [...handoffs, ...resumedRetryHandoff.handoffs],
            providerThread: { ...resumed.success, id: providerThread.id },
            budget: context.budget,
            deferInline: slashCommand,
            alreadyDeliveredItemIds: context.deliveredItemIds,
            persist: () => Effect.void,
          }).pipe(
            Effect.as(true),
            Effect.catchTags({ ContextHandoffBudgetError: () => Effect.succeed(false) }),
          );
          const restartDue = fits ? yield* dueContextRestart : undefined;
          if (fits && restartDue === undefined) return resumed.success;
          const freshThread = { ...resumed.success, nativeThreadRef: null };
          const freshContext = handoffContextForThread(freshThread, REPLACEMENT_HANDOFF_TOKEN_CAP);
          const handoff = rewoundHandoff ?? (yield* recoveryHandoff).handoff;
          const freshDelivery = yield* deliverContextHandoffs({
            refreshSources,
            handoffs: withRecoveryHandoff(handoff),
            providerThread: freshThread,
            budget: freshContext.budget,
            alreadyDeliveredItemIds: freshContext.deliveredItemIds,
            summaries: summariesFor(withRecoveryHandoff(handoff), true),
            persist: () => Effect.void,
          }).pipe(
            Effect.asSome,
            Effect.catchTags({ ContextHandoffBudgetError: () => Effect.succeedNone }),
          );
          if (Option.isNone(freshDelivery)) return resumed.success;
          const pendingBackgroundWork = yield* hasPendingWork(resumed.success);
          if (restartDue !== undefined) {
            const refusal = contextRestartRefusal({
              controlMessage:
                isNativeMaintenanceCommand(providerMessage) ||
                parseNativeGoalCommand(providerMessage) !== null,
              restartContinuation:
                run.restartContinuationOfRunId !== undefined || turnContext !== "",
              summaryPassPending: yield* conversationSummaries.hasPendingPass({
                threadId: projection.thread.id,
              }),
              pendingBackgroundWork,
              uncoveredItems: freshDelivery.value.uncoveredItems,
            });
            if (refusal !== null) {
              yield* Effect.logDebug("Continuing a large provider conversation", {
                providerThreadId: providerThread.id,
                runId,
                refusal,
              });
              return resumed.success;
            }
            contextRestart = restartDue;
          } else if (pendingBackgroundWork) {
            return yield* failForPendingWork;
          }
        }
        resumedHandoffContext = undefined;
        resumedRetryHandoff = undefined;
        if (!(yield* isCurrentAttemptInStatus("starting"))) return undefined;
        // Another client is still writing to the native thread, or the provider may have
        // resumed it without answering. A fresh session would split the conversation.
        if (
          resumed._tag === "Failure" &&
          (resumed.failure._tag === "ProviderAdapterThreadInUseError" ||
            outcomeUnknown(resumed.failure))
        ) {
          return yield* loadFromProvider(Effect.fail(resumed.failure));
        }

        yield* Effect.logWarning("Recovering provider context in a fresh native session", {
          driver: session.driver,
          providerThreadId: providerThread.id,
          runId,
          reason: uncertainDelivery
            ? "uncertain_history_delivery"
            : contextRestart !== undefined
              ? "context_restart"
              : nativeSessionLacksKeptTurns
                ? "native_session_lacks_kept_turns"
                : rejectedHistory
                  ? "rejected_native_history"
                  : resumed._tag === "Success"
                    ? "handoff_budget_exhausted"
                    : "resume_failed",
          errorTag: resumed._tag === "Failure" ? resumed.failure._tag : "ContextHandoffBudgetError",
        });
        // Until a replacement starts, a retry must not resume or prompt the abandoned native
        // session, even when opening the replacement fails (an initialize timeout).
        if (providerThread.status !== "error") {
          const abandonedAt = yield* DateTime.now;
          const abandoned = yield* eventSink.writeIfRunCurrent({
            threadId: projection.thread.id,
            runId: run.id,
            activeAttemptId: attempt.id,
            expectedStatus: "starting",
            events: [
              {
                id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
                type: "provider-thread.updated",
                threadId: projection.thread.id,
                driver: session.driver,
                providerInstanceId: providerThread.providerInstanceId,
                occurredAt: abandonedAt,
                payload: { ...providerThread, status: "error", updatedAt: abandonedAt },
              },
            ],
          });
          if (!abandoned.committed) return undefined;
        }
        yield* providerSessions.forgetLoadedProviderThread({
          providerSessionId: session.providerSessionId,
          threadId: projection.thread.id,
          providerThread,
          modelSelection: run.modelSelection,
          runtimePolicy: resolvedRuntimePolicy,
        });
        const replacement = yield* loadFromProvider(
          session.ensureThread({
            threadId: projection.thread.id,
            title: projection.thread.title,
            modelSelection: run.modelSelection,
            runtimePolicy: resolvedRuntimePolicy,
            providerSessionId,
            // Clear the native ref to force a fresh session while preserving row identity.
            existingProviderThread: { ...providerThread, nativeThreadRef: null },
            // A fresh session that never loaded the broken history needs no replacement.
            ...(opensFreshSession && resumed._tag === "Failure"
              ? {}
              : { forceNewNativeThread: true }),
          }),
        );
        if (replacement === undefined) return undefined;
        if (
          replacement.nativeThreadRef?.nativeId != null &&
          replacement.nativeThreadRef.driver === providerThread.nativeThreadRef?.driver &&
          replacement.nativeThreadRef.nativeId === providerThread.nativeThreadRef.nativeId
        ) {
          // Never retried. Forget the load first, or the next turn would skip resume and start on
          // the reused session without this error or the recovery handoff.
          yield* providerSessions.forgetLoadedProviderThread({
            providerSessionId: session.providerSessionId,
            threadId: projection.thread.id,
            providerThread: replacement,
            modelSelection: run.modelSelection,
            runtimePolicy: resolvedRuntimePolicy,
          });
          yield* settleStartFailure({
            signal: "provider-thread-load-failure",
            title: "Provider turn failed to start",
            error: new ProviderAdapter.ProviderAdapterProtocolError({
              driver: session.driver,
              detail:
                "the provider returned its existing session when asked for a fresh one, so the conversation context could not be moved to a new session",
            }),
          });
          return undefined;
        }
        const {
          handoff,
          turnItem: handoffTurnItem,
          events: recoveryEventList,
        } = yield* recoveryRecords();
        const replacementWrite = yield* eventSink.writeIfRunCurrent({
          threadId: projection.thread.id,
          runId: run.id,
          activeAttemptId: attempt.id,
          expectedStatus: "starting",
          events: recoveryEventList,
        });
        if (!replacementWrite.committed) return undefined;
        effectiveHandoffs = withRecoveryHandoff(handoff);
        resumeFellBack = true;
        recoveryTurnItem = handoffTurnItem;
        return replacement;
      });
      const loadedProviderThread = yield* loadProviderThread;
      if (loadedProviderThread === undefined) return;
      if (!(yield* isCurrentAttemptInStatus("starting"))) {
        return;
      }
      const now = yield* DateTime.now;
      const handoffContext = resumedHandoffContext ?? handoffContextForThread(loadedProviderThread);
      const {
        sameNativeThread,
        handoffUsage,
        deliveredItemIds,
        acceptedAttempts,
        nativeInputRunIds,
        legacyInputRunIds,
        summarizedItemIds,
        modelContextWindow,
        budgetProviderThread,
        nativeContextEstimate,
      } = handoffContext;
      const retryHandoff = resumedRetryHandoff ?? (yield* prepareRetryHandoff(handoffContext));
      const sideChatHandoffForThread = (targetThread: OrchestrationV2ProviderThread) => {
        if (run.freshContext === true) return undefined;
        if (sideChatHandoff !== undefined) return sideChatHandoff;
        if (contextBoundary > 0) return undefined;
        const hasFullSummary = effectiveHandoffs.some(
          (handoff) => handoff.strategy === "full_thread_summary",
        );
        // Native IDs are only unique within one provider thread.
        const deliveredToTarget = (handoff: OrchestrationV2ContextHandoff) =>
          handoff.toProviderThreadId === targetThread.id &&
          handoff.delivery !== undefined &&
          handoff.delivery.nativeThreadId === targetThread.nativeThreadRef?.nativeId;
        return activeSideChatHandoffs.find(
          (handoff) =>
            (hasFullSummary || isForkHistoryOfRewoundRun(handoff)) && !deliveredToTarget(handoff),
        );
      };
      const carriesPendingContext =
        effectiveHandoffs.length > 0 ||
        retryHandoff.handoffs.length > 0 ||
        retryHandoff.attachments.length > 0 ||
        sideChatHandoffForThread(loadedProviderThread) !== undefined ||
        turnContext !== "" ||
        noteContinuation;
      // Pending context turns the resume into a prompted turn, which needs no native resume.
      if (
        manualResume &&
        unsentResumeMessage === undefined &&
        session.resumeTurn === undefined &&
        !carriesPendingContext
      ) {
        yield* settleStartFailure({
          signal: "resume-unsupported",
          title: "Native resume is unavailable",
          error: new ProviderAdapter.ProviderResumeUnsupportedError({
            driver: session.driver,
            providerThreadId: providerThread.id,
          }),
        });
        return;
      }
      const runningProviderThread: OrchestrationV2ProviderThread = {
        ...loadedProviderThread,
        contextUsage: handoffUsage,
        id: providerThread.id,
        driver: session.driver,
        providerInstanceId: run.providerInstanceId,
        providerSessionId,
        appThreadId: projection.thread.id,
        ownerNodeId: providerThread.ownerNodeId,
        firstRunOrdinal: providerThread.firstRunOrdinal ?? run.ordinal,
        lastRunOrdinal: run.ordinal,
        handoffIds:
          portableForkFallback === undefined
            ? providerThread.handoffIds
            : [...providerThread.handoffIds, portableForkFallback.id],
        forkedFrom: portableForkFallback === undefined ? providerThread.forkedFrom : null,
        status: "active",
        createdAt: providerThread.createdAt,
        updatedAt: now,
      };
      const runningRun: OrchestrationV2Run = {
        ...run,
        ...(rewoundHandoff === undefined ? {} : { contextHandoffId: rewoundHandoff.id }),
        status: "running",
        startedAt: run.startedAt ?? now,
      };
      const runningAttempt: OrchestrationV2RunAttempt = {
        ...attempt,
        ...(runningProviderThread.nativeThreadRef?.nativeId == null
          ? {}
          : { nativeThreadId: runningProviderThread.nativeThreadRef.nativeId }),
        status: "running",
        startedAt: now,
        startedModes: {
          runtimeMode: projection.thread.runtimeMode,
          interactionMode: projection.thread.interactionMode,
        },
      };
      const runningRootNode: OrchestrationV2ExecutionNode = {
        ...rootNode,
        status: "running",
        startedAt: now,
      };
      const events: Array<OrchestrationV2DomainEvent> = [
        {
          id: yield* idAllocator.allocate.event({
            threadId: projection.thread.id,
            providerSessionId,
          }),
          type: "provider-session.updated",
          threadId: projection.thread.id,
          driver: session.driver,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: session.providerSession,
        },
        {
          id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
          type: "provider-thread.updated",
          threadId: projection.thread.id,
          driver: session.driver,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: runningProviderThread,
        },
        ...(nativeForkTransfer === undefined ||
        portableForkFallback !== undefined ||
        runningProviderThread.nativeThreadRef === null
          ? []
          : [
              {
                id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
                type: "context-transfer.updated" as const,
                threadId: projection.thread.id,
                runId: run.id,
                driver: session.driver,
                providerInstanceId: run.providerInstanceId,
                occurredAt: now,
                payload: {
                  ...nativeForkTransfer,
                  targetProviderInstanceId: run.providerInstanceId,
                  targetRunId: run.id,
                  status: "consumed" as const,
                  resolution: {
                    strategy: "native_fork" as const,
                    providerThreadRef: runningProviderThread.nativeThreadRef,
                  },
                  error: null,
                  updatedAt: now,
                  consumedAt: now,
                },
              },
            ]),
        // Shown only once the replacement session commits with the running transition.
        ...(recoveryTurnItem === undefined
          ? []
          : [
              {
                id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
                type: "turn-item.updated" as const,
                threadId: projection.thread.id,
                runId: run.id,
                providerInstanceId: run.providerInstanceId,
                occurredAt: now,
                payload: recoveryTurnItem,
              },
            ]),
        {
          id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
          type: "run.updated",
          threadId: projection.thread.id,
          runId: run.id,
          nodeId: rootNode.id,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: runningRun,
        },
        {
          id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
          type: "run-attempt.updated",
          threadId: projection.thread.id,
          runId: run.id,
          nodeId: rootNode.id,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: runningAttempt,
        },
        {
          id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
          type: "node.updated",
          threadId: projection.thread.id,
          runId: run.id,
          nodeId: rootNode.id,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: runningRootNode,
        },
      ];
      if (rewoundHandoff !== undefined) {
        const prior = yield* projectionStore.getTurnItem({
          threadId,
          itemId: idAllocator.derive.runSignalTurnItem({
            runId: rewoundHandoff.targetRunId,
            signal: `context-handoff:${rewoundHandoff.id}`,
          }),
        });
        if (prior?.type === "handoff") {
          const prompt = projection.turnItems.find(
            (item) => item.type === "user_message" && item.messageId === message.id,
          );
          const items: OrchestrationV2TurnItem[] = [
            {
              ...prior,
              runId,
              nodeId: rootNode.id,
              providerThreadId: providerThread.id,
              toProviderThreadId: providerThread.id,
              toModel: run.modelSelection.model,
              ordinal: yield* turnItemPositions.allocate({
                threadId,
                turnItemId: prior.id,
                runId,
                runOrdinal: run.ordinal,
                placement: "run_start",
              }),
              updatedAt: now,
            },
          ];
          if (prompt?.type === "user_message" && prompt.modelSwitch !== undefined) {
            const { modelSwitch: _shownByHandoff, ...userItem } = prompt;
            items.push(userItem);
          }
          for (const item of items) {
            events.push({
              id: yield* idAllocator.allocate.event({ threadId }),
              type: "turn-item.updated",
              threadId,
              runId,
              occurredAt: now,
              providerInstanceId: run.providerInstanceId,
              payload: item,
            });
          }
        }
      }
      const runningWrite = yield* eventSink.writeIfRunCurrent({
        threadId: projection.thread.id,
        runId: run.id,
        activeAttemptId: attempt.id,
        expectedStatus: "starting",
        events,
      });
      if (!runningWrite.committed) {
        return;
      }
      return yield* Effect.gen(function* () {
        // The fork must belong to this thread before its inherited facts count as seen.
        yield* recordForkMemory;
        // Delegated (app_owned) children run their own runs; getTurnStartContext selects only routable provider-native routes.
        const { routableSubagents } = projection;
        const supportsT3Tools =
          session.supportsT3Tools ?? session.providerSession.capabilities.tools.supportsMcpTools;
        const pstackComposer = yield* pstack.expandComposer(
          {
            projectId: projection.thread.projectId,
            parentModelSelection: projection.thread.modelSelection,
            supportsOrchestrationTools: supportsT3Tools,
            text: providerMessage.text,
            records: providerMessage.context?.records ?? [],
          },
          message,
        );
        const prepareDelivery = (input: Pick<typeof pstackComposer, "text" | "records">) =>
          prepareKnowledgeDelivery({
            target: {
              attemptId: attempt.id,
              runId: run.id,
              threadId: projection.thread.id,
              messageId: message.id,
              projectId: projection.thread.projectId,
              providerInstanceId: run.providerInstanceId,
              providerThreadId: runningProviderThread.id,
              nativeThreadId: runningProviderThread.nativeThreadRef?.nativeId ?? null,
            },
            ...input,
          }).pipe(Effect.provideService(ProjectKnowledge.ProjectKnowledge, knowledge));
        const attachedKnowledgeDelivery = yield* prepareDelivery(pstackComposer);
        let knowledgeDelivery = attachedKnowledgeDelivery;
        let { composer } = knowledgeDelivery;
        if (composer.byteLength > 0 && !(yield* isCurrentAttemptInStatus("running"))) return;
        let initialDeliveryState = yield* knowledgeDelivery.readState;
        userText = renderMessage(initialDeliveryState.sent ? composer.baseText : composer.text);
        const budget = handoffBudgetAssumptions({
          tokenCap,
          modelContextWindow,
          userText:
            turnContext === ""
              ? renderMessage(composer.baseText)
              : `${turnContext}\n\n${renderMessage(composer.baseText)}`,
          attachments: promptAttachments,
          providerThread: budgetProviderThread,
          nativeContextEstimate:
            budgetProviderThread.contextUsage?.usedTokens === undefined
              ? yield* nativeContextEstimate
              : 0,
        });
        let recalledComposer: Pick<typeof pstackComposer, "text" | "records"> | null = null;
        {
          // Recall adds related saved facts to the message, so no one has to pick them by hand.
          // Its text tells the agent to call T3 tools, so a session without them gets none.
          if (supportsT3Tools && !noteContinuation && !initialDeliveryState.sent) {
            const recalled = yield* knowledge.recall({
              projectId: projection.thread.projectId,
              threadId: projection.thread.id,
              requestId: CommandId.make(`memory-recall:${attempt.id}`),
              query: providerMessage.text,
              ...(providerMessage.notification === undefined
                ? {}
                : { notification: providerMessage.notification }),
              ...(providerMessage.delegatedCompletion === undefined
                ? {}
                : { delegatedCompletion: providerMessage.delegatedCompletion }),
              ...(provenance === undefined ? {} : { provenance }),
              scratchProject: yield* managedProjectFolders.isScratchProject(
                projection.thread.projectId,
              ),
              composer: pstackComposer,
              knowledgeAllowance: budget.knowledgeAllowance,
              turn: {
                messageId: providerMessage.id,
                attemptId: attempt.id,
                providerInstanceId: run.providerInstanceId,
                providerThreadId: runningProviderThread.id,
                nativeThreadId: runningProviderThread.nativeThreadRef?.nativeId ?? null,
              },
            });
            switch (recalled._tag) {
              case "Attached": {
                const withRecall = yield* prepareDelivery(recalled.composer).pipe(Effect.option);
                if (Option.isSome(withRecall)) {
                  recalledComposer = recalled.composer;
                  knowledgeDelivery = withRecall.value;
                  composer = knowledgeDelivery.composer;
                  initialDeliveryState = yield* knowledgeDelivery.readState;
                  userText = renderMessage(
                    initialDeliveryState.sent ? composer.baseText : composer.text,
                  );
                }
                break;
              }
              case "Omitted":
                composer.omissions.push({
                  contextId: ComposerContextId.make("recall"),
                  label: "Recalled project memory",
                  reason: "recall_failed",
                });
                break;
              case "Skipped":
                break;
              default:
                recalled satisfies never;
            }
          }
          yield* knowledgeDelivery.checkBudget(budget, initialDeliveryState.sent);
          if (!(yield* isCurrentAttemptInStatus("running"))) return;
        }
        const dropRecall = Effect.fn("ProviderTurnStartService.dropRecall")(function* (
          reason: "recall_failed" | "not_referenced",
        ) {
          const omissions = [
            ...composer.omissions,
            ...composer.items
              .filter(ProjectKnowledge.isRecalledMemory)
              .map(({ contextId, label }) => ({ contextId, label, reason })),
          ];
          knowledgeDelivery = attachedKnowledgeDelivery;
          composer = knowledgeDelivery.composer;
          composer.omissions.push(...omissions);
          recalledComposer = null;
          userText = renderMessage(initialDeliveryState.sent ? composer.baseText : composer.text);
          yield* knowledgeDelivery.revalidate;
          yield* knowledgeDelivery.checkBudget(budget, initialDeliveryState.sent);
        });
        const persistHandoff = Effect.fn("ProviderTurnStartService.persist")(function* (
          handoff: OrchestrationV2ContextHandoff,
        ) {
          const updatedAt = yield* DateTime.now;
          yield* eventSink.write({
            events: [
              {
                id: yield* idAllocator.allocate.event({
                  threadId: projection.thread.id,
                }),
                type: "context-handoff.updated",
                threadId: projection.thread.id,
                runId: run.id,
                providerInstanceId: run.providerInstanceId,
                occurredAt: updatedAt,
                payload: { ...handoff, updatedAt },
              },
            ],
          });
        });
        let inlineDeliveredHandoffs: ReadonlyArray<OrchestrationV2ContextHandoff> = [];
        let promptDroppedOnTerminal = false;
        const inlineDeliveryLock = yield* Semaphore.make(1);
        // A turn recovered in a fresh native session delivers to that session instead.
        let deliveryTarget = {
          providerThread: runningProviderThread,
          budget: Effect.gen(function* () {
            return handoffBudget({
              tokenCap: resumeFellBack ? REPLACEMENT_HANDOFF_TOKEN_CAP : tokenCap,
              modelContextWindow,
              userText: turnContext === "" ? userText : `${turnContext}\n\n${userText}`,
              attachments: promptAttachments,
              providerThread: budgetProviderThread,
              nativeContextEstimate:
                budgetProviderThread.contextUsage?.usedTokens === undefined
                  ? yield* nativeContextEstimate
                  : 0,
            });
          }),
          deliveredItemIds: new Set([...deliveredItemIds, ...summarizedItemIds]),
          retryHandoff,
        };
        const startWithHandoffs = Effect.fn("ProviderTurnStartService.startWithHandoffs")(
          function* (turnInput: Parameters<typeof session.startTurn>[0], compact = false) {
            const { providerThread: targetThread, retryHandoff } = deliveryTarget;
            const retryHandoffIds = new Set(retryHandoff.handoffs.map((handoff) => handoff.id));
            // The wrapper can be retried without rebuilding turn-start context. Read the
            // committed receipt here, before any native history or prompt injection.
            const deliveryState = yield* knowledgeDelivery.readState;
            if (deliveryState.sentThisAttempt) return;
            if (deliveryState.uncertain) {
              return yield* new ProviderAdapter.ProviderAdapterTurnStartError({
                driver: session.driver,
                threadId: projection.thread.id,
                providerThreadId: runningProviderThread.id,
                runId: run.id,
                cause: "Uncertain native history injection",
              });
            }
            let historicalKnowledge:
              | Effect.Success<ReturnType<typeof deliveredKnowledgeForHistory>>
              | undefined;
            const delivery = yield* deliverContextHandoffs({
              refreshSources,
              handoffs: [...effectiveHandoffs, ...retryHandoff.handoffs],
              deferInline: compact || slashCommand,
              providerThread: targetThread,
              runId: run.id,
              budget: deliveryTarget.budget,
              alreadyDeliveredItemIds: deliveryTarget.deliveredItemIds,
              summaries: summariesFor(
                [...effectiveHandoffs, ...retryHandoff.handoffs],
                resumeFellBack,
              ),
              evidence: (messages) =>
                deliveredKnowledgeForHistory({
                  projectId: projection.thread.projectId,
                  messages,
                  userItemId: (messageId) => idAllocator.derive.userTurnItem({ messageId }),
                }).pipe(
                  Effect.map((evidence) => {
                    historicalKnowledge = evidence;
                    return evidence.textByItem;
                  }),
                  Effect.provideService(ProjectKnowledge.ProjectKnowledge, knowledge),
                  // Missing evidence degrades the replay; it must not block the turn.
                  Effect.catchCause((cause) => {
                    if (Cause.hasInterrupts(cause)) return Effect.interrupt;
                    for (const historical of messages) {
                      if (historical.kind !== "user_message") continue;
                      composer.omissions.push({
                        contextId: historical.itemId,
                        label: "Historical project knowledge",
                        reason: "recall_failed",
                      });
                    }
                    return Effect.logWarning(
                      "Failed to read delivered project knowledge for handoff",
                      {
                        runId: run.id,
                      },
                    ).pipe(Effect.as(new Map<string, string>()));
                  }),
                ),
              onDelivered: (messages, summaryFactIds) =>
                knowledge
                  .recordViews(projection.thread.projectId, projection.thread.id, [
                    ...new Set([
                      ...summaryFactIds,
                      ...messages.flatMap(
                        (historical) =>
                          historicalKnowledge?.factIdsByItem.get(historical.itemId) ?? [],
                      ),
                    ]),
                  ])
                  .pipe(
                    Effect.catchCause((cause) =>
                      Cause.hasInterrupts(cause)
                        ? Effect.interrupt
                        : Effect.logWarning("Failed to record delivered project memory", {
                            runId: run.id,
                          }),
                    ),
                  ),
              ...(session.injectHistory === undefined
                ? {}
                : {
                    inject: (history: ProviderAdapter.ProviderAdapterHistoricalContext) =>
                      session.injectHistory!({
                        providerThread: targetThread,
                        ...history,
                      }),
                  }),
              persist: persistHandoff,
            });
            const inheritedFactIds = new Set([
              ...delivery.summaryFactIds,
              ...delivery.messages.flatMap(
                (historical) => historicalKnowledge?.factIdsByItem.get(historical.itemId) ?? [],
              ),
            ]);
            if (recalledComposer !== null && inheritedFactIds.size > 0) {
              let removed = false;
              const records = recalledComposer.records.flatMap((record) => {
                if (
                  record.kind !== "project-knowledge" ||
                  !("knowledge" in record) ||
                  !ProjectKnowledge.isRecalledMemory(record)
                )
                  return [record];
                const selections = record.knowledge.selections.filter(
                  (selection) =>
                    selection.kind !== "fact" || !inheritedFactIds.has(selection.factId),
                );
                removed ||= selections.length !== record.knowledge.selections.length;
                return selections.length === 0
                  ? []
                  : [{ ...record, knowledge: { ...record.knowledge, selections } }];
              });
              if (removed) {
                if (!records.some(ProjectKnowledge.isRecalledMemory)) {
                  yield* dropRecall("not_referenced");
                } else {
                  recalledComposer = { ...recalledComposer, records };
                  const updated = yield* prepareDelivery(recalledComposer).pipe(Effect.option);
                  if (Option.isNone(updated)) {
                    yield* dropRecall("recall_failed");
                  } else {
                    knowledgeDelivery = updated.value;
                    composer = knowledgeDelivery.composer;
                    userText = renderMessage(
                      initialDeliveryState.sent ? composer.baseText : composer.text,
                    );
                    yield* knowledgeDelivery.checkBudget(budget, initialDeliveryState.sent);
                  }
                }
              }
            }
            yield* knowledgeDelivery.revalidate.pipe(
              Effect.catchTags({
                ProjectKnowledgeError: (error) =>
                  recalledComposer === null ? Effect.fail(error) : dropRecall("recall_failed"),
              }),
              Effect.tapError(() => delivery.unsent),
            );
            if (!(yield* isCurrentAttemptInStatus("running"))) return;
            if ((yield* knowledgeDelivery.readState).sentThisAttempt) return;
            yield* knowledgeDelivery
              .record("prepared")
              .pipe(Effect.tapError(() => delivery.unsent));
            yield* Effect.tapError(delivery.revalidate, () => knowledgeDelivery.record("failed"));
            const start = compact ? session.compactThread! : session.startTurn;
            const activeSideChatHandoff = sideChatHandoffForThread(targetThread);
            const pendingSideChatHandoff =
              activeSideChatHandoff === undefined
                ? undefined
                : {
                    ...Struct.omit(activeSideChatHandoff, ["delivery"]),
                    targetRunId: run.id,
                    toProviderThreadId: targetThread.id,
                  };
            // A handoff an earlier session took goes back to pending until this session takes it.
            const redeliveredSideChatHandoff =
              activeSideChatHandoff?.delivery === undefined ? undefined : pendingSideChatHandoff;
            const deferSideChatContext =
              activeSideChatHandoff !== undefined && (compact || slashCommand);
            // Like history, the side chat context waits for a turn that sends a prompt.
            const sideChatContext =
              activeSideChatHandoff === undefined || deferSideChatContext
                ? ""
                : formatHistoricalSummary(activeSideChatHandoff.summaryText);
            // Record inline handoffs before startTurn so an immediate dropped terminal can restore them.
            inlineDeliveredHandoffs = [
              ...delivery.inlineHandoffs.map((handoff) =>
                retryHandoffIds.has(handoff.id)
                  ? { ...handoff, status: "superseded" as const }
                  : handoff,
              ),
              ...(pendingSideChatHandoff === undefined ? [] : [pendingSideChatHandoff]),
            ];
            const context = [delivery.context, sideChatContext, turnContext]
              .filter((part) => part !== "")
              .join("\n\n");
            const { restartContinuationOfRunId: _resumedRunId, ...promptedInput } = turnInput;
            const startInput = noteContinuation ? promptedInput : turnInput;
            const { resume: _resume, ...contextInput } = startInput;
            const { message: resumeMessage, resume: _resumeIntent, ...resumeInput } = startInput;
            const missedAttachments =
              compact || slashCommand
                ? []
                : retryHandoff.attachments.filter(
                    (missed) =>
                      !turnInput.message.attachments.some((current) => current.id === missed.id),
                  );
            // Like pending history, pending images need a prompt; native resume carries none.
            const prompted = context !== "" || missedAttachments.length > 0;
            const requestText =
              turnInput.resume && prompted && userText === "" ? RESUME_PROMPT : userText;
            const text = slashCommand ? userText : withInlineContext(context, requestText);
            const operation =
              turnInput.resume && !prompted
                ? (session.resumeTurn?.({ ...resumeInput, messageId: resumeMessage.messageId }) ??
                  Effect.fail(
                    new ProviderAdapter.ProviderResumeUnsupportedError({
                      driver: session.driver,
                      providerThreadId: providerThread.id,
                    }),
                  ))
                : start({
                    ...(prompted ? contextInput : startInput),
                    message: {
                      ...turnInput.message,
                      text,
                      ...(missedAttachments.length === 0
                        ? {}
                        : {
                            attachments: [...missedAttachments, ...turnInput.message.attachments],
                          }),
                    },
                    ...(text === userText
                      ? {}
                      : { inlineContextLength: text.length - userText.length }),
                  });
            yield* operation.pipe(
              // Clear pending handoff markers for refused prompts so the next turn retains the native session.
              Effect.tapError((error) =>
                refusedBeforePrompt(error) || nativeSessionLoadFailed(error)
                  ? Effect.catchCause(delivery.unsent, () =>
                      Effect.logWarning("Failed to restore unsent context handoffs", {
                        runId: run.id,
                      }),
                    )
                  : Effect.void,
              ),
              Effect.tapError((error) =>
                knowledgeDelivery.settle(
                  refusedBeforePrompt(error) || nativeSessionLoadFailed(error)
                    ? "failed"
                    : "uncertain",
                ),
              ),
            );
            yield* knowledgeDelivery.settle("sent");
            // Acceptance bookkeeping must not overwrite a dropped terminal's restoration.
            yield* inlineDeliveryLock.withPermits(1)(
              Effect.gen(function* () {
                if (promptDroppedOnTerminal) return;
                // After provider acceptance, failed delivery bookkeeping must not stop live ingestion.
                const nativeThreadId = targetThread.nativeThreadRef?.nativeId;
                yield* Effect.forEach(
                  [
                    delivery.delivered,
                    ...(deferSideChatContext && redeliveredSideChatHandoff !== undefined
                      ? [persistHandoff(redeliveredSideChatHandoff)]
                      : sideChatContext === "" ||
                          activeSideChatHandoff === undefined ||
                          nativeThreadId == null
                        ? []
                        : [
                            persistHandoff({
                              ...activeSideChatHandoff,
                              toProviderThreadId: targetThread.id,
                              delivery: {
                                nativeThreadId,
                                status: "inline" as const,
                                runId: run.id,
                                itemIds: [],
                                estimatedTokens: historyCost([], sideChatContext),
                              },
                            }),
                          ]),
                  ],
                  (record) =>
                    record.pipe(
                      Effect.catchCause(() =>
                        Effect.logWarning("Failed to record accepted context handoff delivery", {
                          runId: run.id,
                          deliveryStatus: "pending",
                        }),
                      ),
                    ),
                  { discard: true },
                );
              }),
            );
          },
          Effect.retry({ while: Schema.is(ContextHandoffEvidenceChangedError), times: 1 }),
          Effect.mapError((cause) =>
            cause._tag === "ProviderAdapterTurnStartError"
              ? cause
              : new ProviderAdapter.ProviderAdapterTurnStartError({
                  driver: session.driver,
                  threadId: projection.thread.id,
                  providerThreadId: providerThread.id,
                  runId: run.id,
                  cause,
                }),
          ),
        );
        // The start, not the resume, found the native session gone (resume was skipped for a loaded
        // thread), and nothing was prompted. Recover as a failed resume does, within this run.
        const recoverLostNativeSession = Effect.fn(
          "ProviderTurnStartService.recoverLostNativeSession",
        )(
          function* (
            turnInput: ProviderAdapter.ProviderAdapterTurnInput,
            error: ProviderAdapter.ProviderAdapterError,
          ) {
            if (
              resumeFellBack ||
              !nativeSessionLoadFailed(error) ||
              outcomeUnknown(error) ||
              !(yield* isCurrentAttemptInStatus("running")) ||
              (yield* hasPendingWork(runningProviderThread))
            )
              return undefined;
            yield* Effect.logWarning("Recovering provider context in a fresh native session", {
              driver: session.driver,
              providerThreadId: providerThread.id,
              runId,
              reason: "native_session_lost_on_start",
              errorTag: error._tag,
            });
            const replacement = yield* session.ensureThread({
              threadId: projection.thread.id,
              title: projection.thread.title,
              modelSelection: run.modelSelection,
              runtimePolicy: resolvedRuntimePolicy,
              providerSessionId,
              existingProviderThread: { ...providerThread, nativeThreadRef: null },
              forceNewNativeThread: true,
            });
            if (
              replacement.nativeThreadRef?.nativeId == null ||
              replacement.nativeThreadRef.nativeId ===
                runningProviderThread.nativeThreadRef?.nativeId
            )
              return undefined;
            const freshContext = handoffContextForThread(
              replacement,
              REPLACEMENT_HANDOFF_TOKEN_CAP,
            );
            const { nativeMetadata: _lostMetadata, ...running } = runningProviderThread;
            const recoveredThread: OrchestrationV2ProviderThread = {
              ...running,
              ...(replacement.nativeMetadata === undefined
                ? {}
                : { nativeMetadata: replacement.nativeMetadata }),
              nativeThreadRef: replacement.nativeThreadRef,
              nativeConversationHeadRef: replacement.nativeConversationHeadRef,
              contextUsage: freshContext.handoffUsage,
              updatedAt: yield* DateTime.now,
            };
            const { handoff, turnItem, events: recoveryEventList } = yield* recoveryRecords();
            const recoveryWrite = yield* eventSink.writeIfRunCurrent({
              threadId: projection.thread.id,
              runId: run.id,
              activeAttemptId: attempt.id,
              expectedStatus: "running",
              events: [
                ...recoveryEventList,
                ...(yield* Effect.forEach(
                  [
                    ...(turnItem === undefined
                      ? []
                      : [{ type: "turn-item.updated" as const, payload: turnItem }]),
                    { type: "provider-thread.updated" as const, payload: recoveredThread },
                    {
                      type: "run-attempt.updated" as const,
                      payload: {
                        ...runningAttempt,
                        nativeThreadId: replacement.nativeThreadRef.nativeId,
                      },
                    },
                  ],
                  (event) =>
                    Effect.map(
                      idAllocator.allocate.event({ threadId: projection.thread.id }),
                      (id): OrchestrationV2DomainEvent => ({
                        id,
                        threadId: projection.thread.id,
                        runId: run.id,
                        nodeId: rootNode.id,
                        driver: session.driver,
                        providerInstanceId: run.providerInstanceId,
                        occurredAt: recoveredThread.updatedAt,
                        ...event,
                      }),
                    ),
                )),
              ],
            });
            if (!recoveryWrite.committed) return undefined;
            resumeFellBack = true;
            effectiveHandoffs = withRecoveryHandoff(handoff);
            deliveryTarget = {
              providerThread: recoveredThread,
              budget: freshContext.budget,
              deliveredItemIds: new Set([
                ...freshContext.deliveredItemIds,
                ...freshContext.summarizedItemIds,
              ]),
              retryHandoff: yield* prepareRetryHandoff(freshContext),
            };
            yield* startWithHandoffs({ ...turnInput, providerThread: recoveredThread });
            return recoveredThread;
          },
          Effect.mapError((cause) =>
            cause._tag === "ProviderAdapterTurnStartError"
              ? cause
              : new ProviderAdapter.ProviderAdapterTurnStartError({
                  driver: session.driver,
                  threadId: projection.thread.id,
                  providerThreadId: providerThread.id,
                  runId: run.id,
                  cause,
                }),
          ),
        );
        const deliverySession =
          carriesPendingContext || composer.byteLength > 0 || composer.omissions.length > 0
            ? makeDeliverySession(session, startWithHandoffs)
            : session;
        return runExecution.startRootRun({
          commandId: CommandId.make(`command:effect:provider-turn.start:${run.id}`),
          appThread: projection.thread,
          providerSessionId,
          session: deliverySession,
          run: runningRun,
          rootNode: runningRootNode,
          checkpointScope,
          providerThread: runningProviderThread,
          attempt: runningAttempt,
          attemptId: attempt.id,
          baseline: providerSessions.holdForTurnStart(
            {
              providerSessionId,
              providerThreadId: runningProviderThread.id,
              runOrdinal: runningRun.ordinal,
            },
            baseline,
          ),
          recoverLostNativeSession,
          loadInheritedBackgroundTurnItems: runControls.loadInheritedBackgroundTurnItems,
          relatedThreadIds: routableSubagents.flatMap((subagent) =>
            subagent.childThreadId === null ? [] : [subagent.childThreadId],
          ),
          relatedProviderThreadIds: routableSubagents.flatMap((subagent) =>
            subagent.providerThreadId === null ? [] : [subagent.providerThreadId],
          ),
          providerTurnOrdinal: nextProviderTurnOrdinal(projection, providerThread.id, attempt.id),
          resume: manualResume && unsentResumeMessage === undefined,
          nativeThreadHasTurns:
            nativeInputRunIds.size > 0 ||
            (legacyInputRunIds.size > 0 &&
              sameNativeThread &&
              !acceptedAttempts.some((source) => source.nativeThreadId !== undefined)),
          readLatestProviderTurnOrdinal: runControls.readLatestProviderTurnOrdinal,
          shouldStartProviderTurn: runControls.shouldStartProviderTurn,
          shouldFinalizeRun: runControls.shouldFinalizeRun,
          hasUnpairedRunInterruptRequest: runControls.hasUnpairedRunInterruptRequest,
          loadRunInterrupt: runControls.loadRunInterrupt,
          loadRunOpenItems: runControls.loadRunOpenItems,
          loadUnsettledWork: runControls.loadUnsettledWork,
          hasWorkspaceMoved: runControls.hasWorkspaceMoved,
          loadDroppedInlineHandoffs: () =>
            inlineDeliveryLock.withPermits(1)(
              Effect.sync(() => {
                promptDroppedOnTerminal = true;
                return inlineDeliveredHandoffs;
              }),
            ),
          message: {
            messageId: message.id,
            text: userText,
            attachments: promptAttachments,
            ...(carriedSteerMessageIds.length === 0 ? {} : { carriedSteerMessageIds }),
            createdBy: providerMessage.createdBy,
            creationSource: providerMessage.creationSource,
            ...(providerMessage.scheduledTaskId === undefined
              ? {}
              : { scheduledTaskId: providerMessage.scheduledTaskId }),
            ...(providerMessage.senderThreadId === undefined
              ? {}
              : { senderThreadId: providerMessage.senderThreadId }),
            ...(providerMessage.linkedSender === undefined
              ? {}
              : { linkedSender: providerMessage.linkedSender }),
          },
          modelSelection: run.modelSelection,
          runtimePolicy: resolvedRuntimePolicy,
        });
      }).pipe(
        Effect.catchTags({
          ProjectKnowledgeError: (error) =>
            settleStartFailure({
              signal: "project-knowledge-failed",
              title: "Could not prepare selected memory",
              expectedStatus: "running",
              startedAt: now,
              error,
            }),
        }),
      );
    });

    const startWithWorkspaceLease: ProviderTurnStartServiceV2Shape["start"] = Effect.fn(
      "ProviderTurnStartService.start",
    )(
      function* (input) {
        let startingRun: OrchestrationV2Run | undefined;
        const captureStartingRun = (run: OrchestrationV2Run) => {
          startingRun = run;
        };
        return yield* Effect.gen(function* () {
          // Storage cleanup removes worktrees under the same lease. Only startup
          // holds it; the provider turn runs after it is released.
          const { thread } = yield* projectionStore.getThreadRecords(input.threadId, []);
          let admission;
          if (input.launchSlot && isDelegatedAppThread(thread)) {
            const { runs, messages } = yield* projectionStore.getThreadRecords(
              input.threadId,
              ["runs", "messages"],
              {
                runIds: [input.runId],
                messageRunIds: [input.runId],
                messageRoles: ["user"],
              },
            );
            const run = runs[0];
            if (
              run?.status === "starting" &&
              run.activeAttemptId !== null &&
              messages.some(
                (message) => message.id === run.userMessageId && message.createdBy === "agent",
              )
            ) {
              admission = yield* launches.acquire(
                run.providerInstanceId,
                thread.delegatedFrom?.threadId ?? thread.lineage.parentThreadId ?? thread.id,
                run.activeAttemptId,
                input.launchSlot,
                run.modelSelection.model,
                thread.worktreePath === null ? undefined : path.resolve(thread.worktreePath),
              );
            }
          }
          const cwd =
            thread.worktreePath ??
            (yield* projects
              .get(thread.projectId, { includeDeleted: true })
              .pipe(Effect.map((project) => Option.getOrUndefined(project)?.workspaceRoot)));
          // Settling a turn a restart cut off, or moving to a compacted session, changes what a
          // start reads, so it starts again; each can happen once.
          const startAttempt = start(input, captureStartingRun, admission?.valid);
          const startSettled = startAttempt.pipe(
            Effect.filterOrElse(
              (started) => started !== CUT_TURN_SETTLED,
              () => startAttempt,
            ),
            Effect.filterOrElse(
              (started) => started !== CUT_TURN_SETTLED,
              () => startAttempt,
            ),
            Effect.map((started) => (started === CUT_TURN_SETTLED ? undefined : started)),
          );
          const withLease =
            cwd === undefined
              ? startSettled
              : withTurnStartReservation(
                  fileSystem,
                  path,
                  path.resolve(cwd),
                  thread.worktreePath === null
                    ? startSettled
                    : withTurnStartLease(path.resolve(thread.worktreePath), startSettled),
                );
          // Keep the checkout's queue position across setup, without holding the git lease.
          let providerTurn = yield* withLease;
          while (
            providerTurn === RETRY_ADMISSION ||
            (providerTurn && "worktreeSetup" in providerTurn)
          ) {
            if (providerTurn === RETRY_ADMISSION) {
              if (!admission) return;
              yield* admission.retry;
            } else if (!(yield* providerTurn.worktreeSetup)) return;
            providerTurn = yield* withLease;
          }
          if (providerTurn !== undefined) {
            // Run execution owns finalization after the running write. A later
            // failure must not settle a replacement attempt committed by steering.
            yield* providerTurn.pipe(
              Effect.catchCauseIf(
                (cause) => !Cause.hasInterruptsOnly(cause),
                (cause) =>
                  Effect.logWarning(
                    "Run execution failed after starting",
                    { runId: input.runId },
                    cause,
                  ),
              ),
            );
          }
        }).pipe(
          Effect.scoped,
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterruptsOnly(cause),
            (cause) =>
              Effect.fail(
                new ProviderTurnStartError({
                  runId: input.runId,
                  cause: Cause.squash(cause),
                  ...(startingRun?.activeAttemptId == null || startingRun.rootNodeId == null
                    ? {}
                    : {
                        attemptId: startingRun.activeAttemptId,
                        rootNodeId: startingRun.rootNodeId,
                      }),
                }),
              ),
          ),
        );
      },
      (effect, input) =>
        effect.pipe(
          Effect.mapError((cause) =>
            isProviderTurnStartError(cause)
              ? cause
              : new ProviderTurnStartError({ runId: input.runId, cause }),
          ),
        ),
    );
    return ProviderTurnStartServiceV2.of({
      start: startWithWorkspaceLease,
      failStartingRun: Effect.fn("ProviderTurnStartService.failStartingRun")(
        function* ({ threadId, runId, attemptId, rootNodeId, message }) {
          const projection = yield* projectionStore.getTurnStartContext(threadId, runId);
          const run = projection.runs.find((candidate) => candidate.id === runId);
          if (
            run === undefined ||
            run.status !== "starting" ||
            run.activeAttemptId !== attemptId ||
            run.rootNodeId !== rootNodeId
          )
            return;
          const rootNode = projection.nodes.find((candidate) => candidate.id === run.rootNodeId);
          const attempt = projection.attempts.find(
            (candidate) => candidate.id === run.activeAttemptId,
          );
          if (rootNode === undefined || attempt === undefined) {
            return yield* new ProviderTurnStartRunStateMissingError({ runId });
          }
          yield* writeBeforeStart({
            run,
            rootNode,
            attempt,
            turnItems: projection.turnItems,
            signal: "provider-turn-start-failure",
            status: "failed",
            now: yield* DateTime.now,
            providerInstanceId: run.providerInstanceId,
            itemProviderThreadId: run.providerThreadId,
            item: {
              type: "error",
              title: "Turn failed to start",
              failure: makeProviderFailure({ message: message ?? START_GAVE_UP_MESSAGE }),
            },
          });
        },
        (effect, { runId }) =>
          effect.pipe(
            Effect.mapError((cause) =>
              isProviderTurnStartRunStateMissingError(cause)
                ? cause
                : new ProviderTurnStartError({ runId, cause }),
            ),
          ),
      ),
    });
  }),
);
