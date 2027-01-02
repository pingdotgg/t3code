import {
  CommandId,
  RunId,
  RunAttemptId,
  NodeId,
  ThreadId,
  type CheckpointId,
  type MessageId,
  type ProviderTurnId,
} from "@t3tools/contracts/baseSchemas";
import { PROVIDER_SEND_TURN_MAX_INPUT_CHARS } from "@t3tools/contracts/chatAttachment";
import {
  WORKSPACE_MISSING_ERROR_CODE,
  missingWorkspaceMessage,
  findProviderHandoffAtRewindBoundary,
  latestProviderTurnForAttempt,
  idleCompactionOf,
  isCompactionCommandMessage,
  isDelegatedAppThread,
  isDeliveredProviderTurn,
  parseGoalCommand,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ContextHandoff,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  RUN_STOPPED_BY_USER_REASON,
} from "@t3tools/contracts/orchestrationV2";
import {
  classifyCodexManagedError,
  isCodexRejectedAudioInput,
} from "../provider/CodexManagedErrors.ts";
import { INDEFINITE_SNOOZE_UNTIL } from "@t3tools/contracts/settings";
import { runRanAfter } from "@t3tools/shared/orchestrationV2ThreadError";
import { DEFAULT_VARIANT_CHOICE_ID, modelSelectionsEqual } from "@t3tools/shared/model";
import { resolveT3McpToolId } from "@t3tools/shared/t3McpToolPresentation";
import { projectComposerContextForProvider } from "@t3tools/shared/composerContextReferences";
import { expandAssistantCitationsForProvider } from "@t3tools/shared/assistantCitations";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Fiber from "effect/Fiber";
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
import { withTurnStartLeases, withTurnStartReservation } from "../workspace/workspaceLease.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import type * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as ProviderAuthService from "../provider/ProviderAuthService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  makeFindRemovedWorktree,
  makeRestoreMissingWorktree,
  ThreadWorktreeRestore,
} from "../workspace/restoreMissingWorktree.ts";
import type * as TaskFolders from "../workspace/TaskFolders.ts";
import * as DelegateLaunches from "./DelegateLaunches.ts";
import * as EventSink from "./EventSink.ts";
import {
  markMovesTold,
  captainBrief,
  makeReadCaptainInstructions,
  readCompactedAt,
  readUntoldMoves,
  withCaptainNote,
  withUntoldMoves,
} from "./captain.ts";
import { withMessageReferences } from "./NotificationMailbox.ts";
import {
  backgroundCompactionApplyReason,
  backgroundCompactionMatches,
  backgroundCompactionTokenCounts,
  providerThreadUsageByRun,
  type PreparedBackgroundCompaction,
} from "./BackgroundCompaction.ts";
import * as BackgroundCompactionService from "./BackgroundCompactionService.ts";
import * as ProviderUsageAnalytics from "../telemetry/ProviderUsageAnalytics.ts";
import * as ContextHandoffService from "./ContextHandoffService.ts";
import {
  canForkBusySourceNatively,
  canForkLiveConversation,
  isActiveRun,
} from "./CommandPolicy.ts";
import { contextBoundaryOrdinal, isScheduledFreshRun } from "./contextBoundary.ts";
import {
  DEFAULT_HANDOFF_TOKEN_CAP,
  handoffTokenCapConfig,
  handoffBudget,
  handoffWindow,
  attachmentTokenAllowance,
  estimateTextTokens,
  compactionSinceUsage,
  contextUsageForHandoff,
  historicalMessage,
  latestNativeContextUsage,
} from "@t3tools/provider-core/server/handoffBudget";
import {
  defersInlineContext,
  deliverContextHandoffs,
  groupedCommandName,
  isSlashCommandMessage,
  scheduledResponseContext,
  withInlineContext,
} from "./ContextHandoffDelivery.ts";
import { isProviderCommand, outputInstructions } from "./runOutput.ts";
import { canSuggestPrompt } from "@t3tools/provider-core/server/promptSuggestion";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { joinWaitingSteers, restartSteerPrompt } from "./restartSteerPrompt.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { unsentManualContinuationSource } from "@t3tools/shared/orchestrationV2ManualContinuation";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import {
  ContextHandoffBackgroundWorkError,
  knownProviderFailureMessage,
  makeProviderFailure,
} from "@t3tools/provider-core/server/failure";
import { SNOOZED_WAKE_NOTE } from "./pullRequestWatch.ts";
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
  restoreDroppedRestartNotes,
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

/**
 * Running turns of attempts that can no longer own one. A run can move to another provider and back,
 * so its current provider thread does not say where its earlier attempts ran.
 */
function abandonedProviderTurns(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "attempts" | "providerTurns">,
  providerThreadId: OrchestrationV2ProviderThread["id"],
) {
  const runs = new Map(projection.runs.map((run) => [run.id, run]));
  const attempts = new Map<string | null, OrchestrationV2RunAttempt>(
    projection.attempts.map((attempt) => [attempt.id, attempt]),
  );
  return projection.providerTurns.flatMap((turn) => {
    if (turn.providerThreadId !== providerThreadId || turn.status !== "running") return [];
    const attempt = attempts.get(turn.runAttemptId);
    if (attempt === undefined) return [];
    const run = runs.get(attempt.runId);
    return run !== undefined &&
      (run.activeAttemptId !== attempt.id || NON_COMPLETING_TERMINAL_RUN_STATUSES.has(run.status))
      ? [{ turn, attempt }]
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

const CUT_TURN_SETTLED = "cut-turn-settled" as const;
const EARLIER_TURN_ENDED = "earlier-turn-ended" as const;
const RETRY_ADMISSION = "retry-admission" as const;
const NATIVE_FORK_PENDING = "native-fork-pending" as const;

/**
 * Runs a start's native fork in the caller's scope. Copying a long conversation takes minutes and
 * does not touch the checkout, so a slow one outlives the start, which gives up its checkout lease
 * and picks the same copy up when it starts again.
 */
const makeNativeFork = Effect.fnUntraced(function* (
  holdForTurnStart: ProviderSessionManager.ProviderSessionManagerV2Shape["holdForTurnStart"],
) {
  type Session = ProviderAdapter.ProviderAdapterSessionRuntime;
  type Fork = ReturnType<Session["forkThread"]>;
  const scope = yield* Effect.scope;
  let current:
    | {
        readonly session: Session;
        readonly result: Deferred.Deferred<Effect.Success<Fork>, Effect.Error<Fork>>;
        readonly fiber: Fiber.Fiber<unknown, unknown>;
      }
    | undefined;
  return {
    isFor: (session: Session) => current?.session === session,
    /** None while the copy is still being made. */
    run: Effect.fnUntraced(function* (
      session: Session,
      hold: Parameters<typeof holdForTurnStart>[0],
      fork: Fork,
    ) {
      if (current?.session !== session) {
        if (current !== undefined) yield* Fiber.interrupt(current.fiber);
        const result = yield* Deferred.make<Effect.Success<Fork>, Effect.Error<Fork>>();
        // The session must not be released as idle before the start picks the copy up.
        const fiber = yield* holdForTurnStart(
          hold,
          fork.pipe(
            Effect.onExit((exit) => Deferred.done(result, exit)),
            Effect.andThen(Effect.never),
          ),
        ).pipe(Effect.forkIn(scope));
        current = { session, result, fiber };
      }
      const { result, fiber } = current;
      const settled = yield* Deferred.await(result).pipe(
        Effect.result,
        Effect.timeoutOption("5 seconds"),
      );
      if (Option.isSome(settled)) yield* Fiber.interrupt(fiber);
      return settled;
    }),
    settled: Effect.suspend(() =>
      current === undefined ? Effect.void : Deferred.await(current.result).pipe(Effect.exit),
    ),
  };
});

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
  options: { readonly canRewindNatively: boolean; readonly allowPendingFreshSession?: boolean },
): boolean => {
  const nativeId = providerThread.nativeThreadRef?.nativeId;
  if (nativeId === undefined && options.allowPendingFreshSession !== true) return false;
  const acceptedAttemptIds = new Set(
    projection.providerTurns.filter(isDeliveredProviderTurn).map((turn) => turn.runAttemptId),
  );
  const accepted = projection.attempts.filter((attempt) => acceptedAttemptIds.has(attempt.id));
  const runsById = new Map(projection.runs.map((source) => [source.id, source]));
  const ordinalOf = (attempt: OrchestrationV2RunAttempt) =>
    runsById.get(attempt.runId)?.ordinal ?? 0;
  const ranHere = accepted
    .filter((attempt) => attempt.providerThreadId === providerThread.id)
    .toSorted((a, b) => ordinalOf(a) - ordinalOf(b) || a.attemptOrdinal - b.attemptOrdinal);
  const newest = ranHere.at(-1);
  if (newest === undefined) return false;
  if (options.canRewindNatively) {
    // A native rewind keeps the turns, unless their session was lost: the current one then only had
    // a summary of them, which the rewind removed.
    const kept = ranHere.findLast(
      (attempt) => runsById.get(attempt.runId)?.status !== "rolled_back",
    );
    if (
      kept === undefined ||
      !ContextHandoffService.ranInLostSession(
        kept,
        ordinalOf(kept),
        nativeId,
        projection.contextHandoffs,
      ) ||
      // A summary whose own prompt never arrived is still sent with this one.
      projection.contextHandoffs.some(
        (handoff) =>
          handoff.toProviderThreadId === providerThread.id &&
          handoff.delivery === undefined &&
          ContextHandoffService.isRecoverySummary(handoff) &&
          handoff.coveredRunOrdinals.to >= ordinalOf(kept) &&
          runsById.get(handoff.targetRunId)?.status !== "rolled_back",
      )
    )
      return false;
  }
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
        nativeId !== undefined &&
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
    readonly resetAt?: string;
    /** Owner of a native thread that was never released; the next start releases it again. */
    readonly unreleasedProviderThread?: OrchestrationV2ProviderThread;
  }) => Effect.Effect<void, ProviderTurnStartError | ProviderTurnStartRunStateMissingError>;
}

export class ProviderTurnStartServiceV2 extends Context.Service<
  ProviderTurnStartServiceV2,
  ProviderTurnStartServiceV2Shape
>()("t3/orchestration-v2/ProviderTurnStartService/ProviderTurnStartServiceV2") {}

export const layer: Layer.Layer<
  ProviderTurnStartServiceV2,
  never,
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
    const launches = yield* DelegateLaunches.DelegateLaunches;
    const eventSink = yield* EventSink.EventSinkV2;
    const turnAnalytics = yield* ProviderUsageAnalytics.ProviderTurnAnalytics;
    const contextHandoffService = yield* ContextHandoffService.ContextHandoffServiceV2;
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    const fileSystem = yield* FileSystem.FileSystem;
    const gitWorkflow = yield* GitWorkflowService.GitWorkflowService;
    const path = yield* Path.Path;
    const projects = yield* ProjectStore.ProjectStoreV2;
    const setupScripts = yield* ProjectSetupScriptRunner.ProjectSetupScriptRunner;
    // Optional so the orchestration core keeps running without the provider registry in tests.
    const providerRegistry = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
    const providerAuth = yield* ProviderAuthService.ProviderAuthService;
    const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
    const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
    const runExecution = yield* RunExecutionService.RunExecutionServiceV2;
    const runtimePolicy = yield* RuntimePolicy.RuntimePolicyV2;
    const worktreeRestore = yield* ThreadWorktreeRestore;
    const restoreMissingWorktree = yield* makeRestoreMissingWorktree(
      worktreeRestore.markSetupPending,
    );
    const findRemovedWorktree = yield* makeFindRemovedWorktree();
    const turnItemPositions = yield* TurnItemPositionStore.TurnItemPositionStoreV2;
    const backgroundCompactions = yield* BackgroundCompactionService.BackgroundCompactions;
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    const readCaptainInstructions = yield* makeReadCaptainInstructions;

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
        loadPendingBackgroundTasks: (
          fallback: OrchestrationV2ProviderThread["pendingBackgroundTasks"],
        ) =>
          projectionStore
            // Without the filter this also reads the provider thread of every subagent the thread ever had.
            .getThreadRecords(input.threadId, ["providerThreads"], {
              providerThreadIds: [input.providerThreadId],
            })
            .pipe(
              Effect.map(
                ({ providerThreads }) =>
                  providerThreads.find((stored) => stored.id === input.providerThreadId)
                    ?.pendingBackgroundTasks,
              ),
              Effect.catchCause((cause) =>
                Effect.logWarning("Failed to read stored background tasks before a turn start.", {
                  threadId: input.threadId,
                  cause,
                }).pipe(Effect.as(fallback)),
              ),
            ),
        readLatestProviderTurnOrdinal: (turn: {
          readonly threadId: ThreadId;
          readonly providerThreadId: OrchestrationV2ProviderThread["id"];
        }) =>
          projectionStore
            .getThreadRecords(turn.threadId, ["providerTurns"], {
              providerTurnThreadIds: [turn.providerThreadId],
              latestProviderTurnOnly: true,
            })
            .pipe(
              Effect.map((records) => records.providerTurns[0]?.ordinal ?? 0),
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
        loadWorktreeHandoffTool: Effect.fn("ProviderTurnStartService.loadWorktreeHandoffTool")(
          function* (providerTurnId: ProviderTurnId) {
            const { thread, turnItems } = yield* projectionStore.getThreadRecords(
              input.threadId,
              ["turnItems"],
              {
                turnItemRunId: input.runId,
                turnItemTypes: ["dynamic_tool"],
                turnItemStatuses: ["pending", "running", "waiting", "interrupted", "cancelled"],
              },
            );
            if (thread.worktreePath === null) return;
            const item = turnItems.findLast(
              (candidate) =>
                candidate.type === "dynamic_tool" &&
                candidate.providerThreadId === input.providerThreadId &&
                (candidate.providerTurnId === null ||
                  candidate.providerTurnId === providerTurnId) &&
                candidate.toolNonExecutionKind !== "declined" &&
                resolveT3McpToolId(candidate.toolName) === "t3_worktree_handoff" &&
                (!Predicate.hasProperty(candidate.input, "branch") ||
                  candidate.input.branch === thread.branch),
            );
            if (item === undefined) return;
            const node =
              item.nodeId === null
                ? undefined
                : (yield* projectionStore.getThreadRecords(input.threadId, ["nodes"], {
                    nodeIds: [item.nodeId],
                  })).nodes.find((candidate) => candidate.kind === "tool_call");
            return { item, node };
          },
          Effect.catch((cause) =>
            Effect.logWarning("Failed to load the worktree handoff tool.", {
              runId: input.runId,
              cause,
            }).pipe(Effect.as(undefined)),
          ),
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
        loadOpenStreamedSteps: Effect.fn("ProviderTurnStartService.loadOpenStreamedSteps")(
          function* (providerTurnId: ProviderTurnId) {
            const stored = yield* projectionStore.getThreadRecords(
              input.threadId,
              ["messages", "nodes", "turnItems"],
              {
                messageRunIds: [input.runId],
                messageRoles: ["assistant"],
                nodeRunId: input.runId,
                turnItemRunIds: [input.runId],
                turnItemTypes: ["assistant_message", "reasoning", "compaction"],
                turnItemStatuses: ["pending", "running", "waiting"],
              },
            );
            const turnItems = stored.turnItems.filter(
              (item) => item.providerTurnId === providerTurnId,
            );
            const messageIds = new Set(
              turnItems.flatMap((item) =>
                item.type === "assistant_message" ? [item.messageId] : [],
              ),
            );
            // Compactions have no node kind of their own: some share the root node, others get a
            // tool or system node with the same native item.
            const compactions = new Map(
              turnItems.flatMap((item) =>
                item.type === "compaction" && item.nodeId !== null && item.nativeItemRef !== null
                  ? [[item.nodeId, item.nativeItemRef.nativeId] as const]
                  : [],
              ),
            );
            return {
              turnItems,
              messages: stored.messages.filter(
                (message) => message.streaming && messageIds.has(message.id),
              ),
              nodes: stored.nodes.filter(
                (node) =>
                  node.providerTurnId === providerTurnId &&
                  (node.kind === "assistant_message" ||
                    node.kind === "reasoning" ||
                    (node.nativeItemRef !== null &&
                      compactions.get(node.id) === node.nativeItemRef.nativeId)),
              ),
            };
          },
        ),
        loadRunInterruptReason: () =>
          projectionStore
            .getThreadRecords(input.threadId, ["turnItems", "providerTurns", "runtimeRequests"], {
              turnItemTypes: ["run_interrupt_request"],
              turnItemStatuses: ["completed"],
              turnItemRunIds: [input.runId],
              providerTurnAttemptId: input.attemptId,
              runtimeRequestStatuses: ["resolved"],
            })
            .pipe(
              Effect.flatMap(({ turnItems, providerTurns, runtimeRequests }) => {
                const request = turnItems.find((item) => item.type === "run_interrupt_request");
                if (request?.type === "run_interrupt_request") {
                  return Effect.succeed(request.message);
                }
                const cancelled = runtimeRequests.findLast(
                  ({ providerTurnId, decision, kind }) =>
                    decision === "cancel" &&
                    kind !== "mcp-elicitation" &&
                    kind !== "user_input" &&
                    providerTurns.some((turn) => turn.id === providerTurnId),
                );
                const cancelledAt = cancelled?.resolvedAt;
                if (cancelled === undefined || !cancelledAt) return Effect.undefined;
                // Cancel ends most approvals' turn, but Codex goes on after a permission request.
                // A step started since then means something else ended the turn.
                return projectionStore
                  .getThreadRecords(input.threadId, ["turnItems"], {
                    turnItemRunIds: [input.runId],
                  })
                  .pipe(
                    Effect.map(({ turnItems: steps }) =>
                      steps.some(
                        ({ providerTurnId, type, startedAt }) =>
                          providerTurnId === cancelled.providerTurnId &&
                          type !== "system_notice" &&
                          startedAt !== null &&
                          DateTime.isGreaterThan(startedAt, cancelledAt),
                      )
                        ? undefined
                        : RUN_STOPPED_BY_USER_REASON,
                    ),
                  );
              }),
              // A missed Stop request leaves a `closeSessionOnStop` session open.
              Effect.retry({ times: 2 }),
              Effect.catchCause(() => Effect.undefined),
            ),
        // Some adapters store a refusal without its decision, so anything short of a clear yes counts.
        hasUnacceptedRequest: (providerTurnId: ProviderTurnId) =>
          projectionStore.getThreadRecords(input.threadId, ["runtimeRequests"]).pipe(
            Effect.map(({ runtimeRequests }) =>
              runtimeRequests.some(
                (request) =>
                  request.providerTurnId === providerTurnId &&
                  request.answers === undefined &&
                  (request.decision === undefined ||
                    request.decision === "decline" ||
                    request.decision === "cancel"),
              ),
            ),
            Effect.catchCause(() => Effect.succeed(true)),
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
      let deliver: typeof startWithHandoffs | undefined = startWithHandoffs;
      const start = (
        input: Parameters<ProviderAdapter.ProviderAdapterSessionRuntime["startTurn"]>[0],
        compact = false,
      ) =>
        Effect.suspend(() => {
          if (deliver !== undefined) return deliver(input, compact);
          return compact && session.compactThread !== undefined
            ? session.compactThread(input)
            : session.startTurn(input);
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              deliver = undefined;
            }),
          ),
        );
      return {
        ...session,
        startTurn: (input: Parameters<typeof session.startTurn>[0]) => start(input),
        // Pending context can prompt a resume, so even a session without native resume takes one.
        resumeTurn: (input: ProviderAdapter.ProviderAdapterResumeTurnInput) =>
          session.resumeTurn === undefined && deliver === undefined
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
        readonly status: "completed" | "failed" | "starting";
        readonly now: DateTime.Utc;
        readonly startedAt?: DateTime.Utc;
        readonly providerInstanceId: OrchestrationV2Run["providerInstanceId"];
        readonly itemProviderThreadId: OrchestrationV2ProviderThread["id"] | null;
        readonly item:
          | Pick<Extract<OrchestrationV2TurnItem, { type: "error" }>, "type" | "title" | "failure">
          | Pick<
              Extract<OrchestrationV2TurnItem, { type: "compaction" }>,
              "type" | "title" | "driver" | "summary" | "beforeTokenCount" | "afterTokenCount"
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
          expectedStatus: "starting",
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

    /** Joined steers stay queued until the provider takes the prompt, so a failed start loses none. */
    const settleJoinedSteers = Effect.fn("ProviderTurnStartService.settleJoinedSteers")(function* (
      run: OrchestrationV2Run,
      steers: Effect.Success<ReturnType<typeof joinWaitingSteers>>["steers"],
    ) {
      const { threadId, providerInstanceId } = run;
      const { runs, attempts, nodes, messages } = yield* projectionStore.getThreadRecords(
        threadId,
        ["runs", "attempts", "nodes", "messages"],
        {
          runStatuses: ["queued"],
          attemptIds: steers.flatMap(({ queued }) => queued.activeAttemptId ?? []),
          nodeIds: steers.flatMap(({ queued }) => queued.rootNodeId ?? []),
          messageIds: steers.map(({ message }) => message.id),
        },
      );
      const now = yield* DateTime.now;
      const settled = { status: "cancelled" as const, completedAt: now };
      const events: Array<OrchestrationV2DomainEvent> = [];
      for (const steer of steers) {
        const queued = runs.find(
          (candidate) =>
            candidate.id === steer.queued.id && candidate.steerWhenReadyRunId === run.id,
        );
        const attempt = attempts.find((candidate) => candidate.id === queued?.activeAttemptId);
        const node = nodes.find((candidate) => candidate.id === queued?.rootNodeId);
        // One edited while the prompt was in flight stays queued and is steered in as edited.
        const message = messages.find(
          (candidate) =>
            candidate.id === steer.message.id &&
            DateTime.Equivalence(candidate.updatedAt, steer.message.updatedAt),
        );
        if (!queued || !attempt || !node || !message) continue;
        const delivered = {
          ...Struct.omit(message, ["followsThreadSelection"]),
          runId: run.id,
          nodeId: run.rootNodeId,
          updatedAt: now,
        };
        const item: OrchestrationV2TurnItem = {
          ...Struct.omit(delivered, ["role", "streaming", "createdAt"]),
          id: idAllocator.derive.userTurnItem({ messageId: message.id }),
          providerThreadId: run.providerThreadId,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          // The write places it after the run's other items.
          ordinal: 0,
          status: "completed",
          title: null,
          startedAt: now,
          completedAt: now,
          type: "user_message",
          messageId: message.id,
          inputIntent: "promoted_queued_to_steer",
        };
        const cancelled = {
          ...Struct.omit(queued, ["steerWhenReadyRunId"]),
          ...settled,
          queuePosition: null,
        };
        for (const update of [
          { type: "run.updated", runId: queued.id, payload: cancelled },
          { type: "run-attempt.updated", runId: queued.id, payload: { ...attempt, ...settled } },
          { type: "node.updated", runId: queued.id, payload: { ...node, ...settled } },
          { type: "message.updated", runId: run.id, payload: delivered },
          { type: "turn-item.updated", runId: run.id, payload: item },
        ] as const)
          events.push({
            ...update,
            id: yield* idAllocator.allocate.event({ threadId }),
            threadId,
            providerInstanceId,
            occurredAt: now,
          });
      }
      if (events.length > 0) yield* eventSink.write({ events });
    });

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
      readonly blocked: Effect.Effect<boolean>;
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
      const usageByRun = matches
        ? providerThreadUsageByRun(
            { ...input.projection, turnItems: compactions },
            providerThread.id,
            run.ordinal,
          )
        : [];
      const reason = matches
        ? backgroundCompactionApplyReason({
            compaction,
            message: input.message,
            usageByRun,
            sessionThreshold: input.sessionThreshold,
          })
        : null;
      // Kept for a later turn only while it still fits the session and nothing asked to compact.
      if (reason === null && matches && input.message !== "compaction") return "unused" as const;
      // Taking the copy now would drop it, and the next turn would pay for another.
      if (reason === "compaction_due" && (yield* input.blocked)) return "unused" as const;
      // Keep the copy visible to invalidation until the write. The taker owns all cleanup.
      let committed = false;
      let blocked = false;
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
        if (applied.nativeThreadRef.nativeId === sourceNativeId) {
          blocked = true;
          return "unused" as const;
        }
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
          ...backgroundCompactionTokenCounts(compaction, usageByRun.at(-1)),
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
        Effect.fnUntraced(function* (taken) {
          if (!taken || committed) return;
          if (blocked && (yield* backgroundCompactions.restore(compaction))) return;
          yield* backgroundCompactions.release(compaction);
          yield* input.discard?.(compaction.prepared) ?? Effect.void;
        }),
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
      sharedPaths: ReadonlySet<string> | undefined,
      nativeFork: Effect.Success<ReturnType<typeof makeNativeFork>>,
    ) {
      const { runId, threadId } = input;
      let projection = yield* projectionStore.getTurnStartContext(input.threadId, runId);
      const run = projection.runs.find((candidate) => candidate.id === runId);
      if (run === undefined) {
        return yield* new ProviderTurnStartError({ runId, cause: `Run ${runId} was not found.` });
      }
      if (projection.thread.deletedAt != null || run.status !== "starting") {
        return;
      }
      const resolvePolicy = runtimePolicy
        .resolve({ thread: projection.thread, modelSelection: run.modelSelection })
        .pipe(Effect.result);
      // A project can gain folders while queued. Check the actual grants before any startup
      // writes and use that same policy so a removed folder stays revoked.
      const sharedPolicy = sharedPaths ? yield* resolvePolicy : undefined;
      if (sharedPaths && sharedPolicy?._tag === "Success") {
        const { cwd, workspace } = sharedPolicy.success;
        const policyPaths = workspace?.folders.map((folder) => folder.path) ?? [];
        if (cwd !== null) policyPaths.push(cwd);
        if (policyPaths.some((folder) => !sharedPaths.has(folder))) {
          return { retryCheckout: { thread: projection.thread, policyPaths } };
        }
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
      const deliveredAttemptIds = new Set<RunAttemptId | null>();
      const deferredAttemptIds = new Set<RunAttemptId | null>();
      for (const turn of projection.providerTurns) {
        if (isDeliveredProviderTurn(turn)) deliveredAttemptIds.add(turn.runAttemptId);
        if (turn.contextDeferred === true) deferredAttemptIds.add(turn.runAttemptId);
      }
      const commandMessageIds = new Set(
        projection.messages.filter(isSlashCommandMessage).map((candidate) => candidate.id),
      );
      if (deferredAttemptIds.size > 0) {
        for (const source of projection.runs) {
          if (deferredAttemptIds.has(source.activeAttemptId))
            commandMessageIds.add(source.userMessageId);
        }
      }
      const deferringMessageIds = new Set([
        ...commandMessageIds,
        ...projection.messages.filter(defersInlineContext).map((candidate) => candidate.id),
      ]);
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
      const switchHandoff =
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
      const isOwnSummary = (handoff: OrchestrationV2ContextHandoff) =>
        handoff.strategy === "full_thread_summary" &&
        handoff.toProviderThreadId === providerThread?.id &&
        handoff.fromProviderThreadIds.length > 0 &&
        handoff.fromProviderThreadIds.every((id) => id === providerThread?.id);
      const nativeThreadId = providerThread?.nativeThreadRef?.nativeId;
      // The session has the turns of an unsent summary when it ran them itself (the server stopped
      // before saving the replacement) or took a later summary. Sending it would repeat them.
      const isHeldByNativeSession = (handoff: OrchestrationV2ContextHandoff) =>
        nativeThreadId != null &&
        handoff.delivery === undefined &&
        isOwnSummary(handoff) &&
        (projection.attempts.some(
          (source) =>
            // The handoff's own run started without the turns it summarizes.
            source.runId !== handoff.targetRunId &&
            source.providerThreadId === providerThread?.id &&
            source.nativeThreadId === nativeThreadId &&
            source.startedAt !== null &&
            DateTime.isLessThan(source.startedAt, handoff.createdAt) &&
            deliveredAttemptIds.has(source.id),
        ) ||
          projection.contextHandoffs.some(
            (later) =>
              isOwnSummary(later) &&
              later.delivery?.nativeThreadId === nativeThreadId &&
              later.delivery.status !== "pending" &&
              later.coveredRunOrdinals.to >= handoff.coveredRunOrdinals.to,
          ));
      // A prompt stopped after its offer can leave the mark on a session that was since replaced.
      const missedByNativeSession = (handoff: OrchestrationV2ContextHandoff) =>
        handoff.delivery === undefined ||
        (handoff.delivery.status === "pending" &&
          handoff.delivery.nativeThreadId !== nativeThreadId);
      const staleHandoffs: OrchestrationV2ContextHandoff[] = [];
      let firstHandoff =
        switchHandoff !== undefined &&
        (switchHandoff.delivery === undefined || switchHandoff.delivery.status === "pending") &&
        projection.runs.some(
          (source) => source.id === switchHandoff.targetRunId && source.status === "rolled_back",
        )
          ? switchHandoff
          : undefined;
      if (firstHandoff === undefined && run.freshContext !== true && providerThread !== undefined) {
        for (let i = projection.contextHandoffs.length - 1; i >= 0; i--) {
          const handoff = projection.contextHandoffs[i]!;
          if (
            !missedByNativeSession(handoff) ||
            handoff.status !== "ready" ||
            handoff.history === undefined ||
            !isOwnSummary(handoff) ||
            isHeldByNativeSession(handoff) ||
            handoff.coveredRunOrdinals.from < contextBoundary
          )
            continue;
          const target = projection.runs.find((source) => source.id === handoff.targetRunId);
          if (
            target?.status !== "rolled_back" &&
            !(target?.status === "completed" && deferringMessageIds.has(target.userMessageId))
          )
            continue;
          // Stopped before the replacement session was saved, the thread still points at the one
          // that ran the summarized turns. It needs no summary, or a new one if it is lost again.
          if (
            projection.attempts.some(
              (attempt) =>
                attempt.nativeThreadId !== undefined &&
                attempt.nativeThreadId === nativeThreadId &&
                deliveredAttemptIds.has(attempt.id) &&
                projection.runs.some(
                  (source) => source.id === attempt.runId && source.ordinal < target.ordinal,
                ),
            )
          )
            continue;
          if (target.status === "rolled_back" && staleHandoffs.length === 0) firstHandoff = handoff;
          staleHandoffs.push(handoff);
        }
      }
      const keptAcceptedAfterFirstHandoff =
        firstHandoff !== undefined ? keptAcceptedRunsAfter(firstHandoff.coveredRunOrdinals.to) : [];
      const rewoundHandoff = keptAcceptedAfterFirstHandoff.length === 0 ? firstHandoff : undefined;
      // Turn start did not load wake-ups that ran since a summary still marked for a replaced session.
      const keptWakeUps = yield* projectionStore.getProviderWakeUpIds(
        input.threadId,
        keptAcceptedAfterFirstHandoff.map((source) => source.userMessageId),
      );
      // Slash commands and provider wake-ups defer inline delivery, so keep the rewound handoff pending until a prompt consumes it.
      const deferredRewoundHandoff =
        firstHandoff !== undefined &&
        missedByNativeSession(firstHandoff) &&
        keptAcceptedAfterFirstHandoff.every(
          ({ userMessageId }) =>
            deferringMessageIds.has(userMessageId) || keptWakeUps.has(userMessageId),
        )
          ? firstHandoff
          : undefined;
      // A server stopped before the prompt went out queues the run again, and the session it had
      // opened resumes without the unsent history. A later rewind can discard turns that history
      // quotes, but a range from another thread (a fork source, a merge-back) numbers other runs.
      const isUnsent = (handoff: OrchestrationV2ContextHandoff) =>
        handoff.delivery === undefined &&
        !(
          handoff.fromProviderThreadIds.some((id) =>
            projection.providerThreads.some((candidate) => candidate.id === id),
          ) &&
          projection.runs.some(
            (source) =>
              source.status === "rolled_back" &&
              source.completedAt !== null &&
              DateTime.isGreaterThan(source.completedAt, handoff.createdAt) &&
              source.ordinal >= handoff.coveredRunOrdinals.from &&
              source.ordinal <= handoff.coveredRunOrdinals.to,
          )
        );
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
                    // Slash commands and provider wake-ups defer history to the next turn.
                    deferringMessageIds.has(source.userMessageId)) ||
                  (source.status === "queued" && isUnsent(handoff))),
            )));
      const isSideChatHandoff = (handoff: OrchestrationV2ContextHandoff) =>
        projection.thread.lineage.sideChat === true &&
        ContextHandoffService.isSideChatContextHandoff(handoff);
      const handoffs = projection.contextHandoffs.filter(
        (handoff) =>
          !isSideChatHandoff(handoff) &&
          !isHeldByNativeSession(handoff) &&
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
      const retireHandoffs = Effect.fnUntraced(function* (
        retired: ReadonlyArray<OrchestrationV2ContextHandoff>,
      ) {
        const updatedAt = yield* DateTime.now;
        return yield* eventSink.writeIfRunCurrent({
          threadId: run.threadId,
          runId,
          activeAttemptId: attempt.id,
          expectedStatus: "starting",
          events: yield* Effect.forEach(retired, (handoff) =>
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
      });
      if (
        activeSideChatHandoffs.length > 0 &&
        run.freshContext === true &&
        !isScheduledFreshRun(run, projection.turnItems)
      ) {
        if (!(yield* retireHandoffs(activeSideChatHandoffs)).committed) return;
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
        providerMessage.attachments.length === 0 &&
        providerMessage.text.trimStart().startsWith("/")
      ) {
        const isEmptyCompaction =
          providerMessage.text.trim().toLowerCase() === "/compact" && !projection.hasConversation;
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
      // Compacting only rewrites the conversation. A worktree removed after its work landed stays
      // removed; the next message recreates it. Automatic compactions restore it as before, so
      // a finished thread never gets this error without anyone asking to compact.
      if (
        isCompactionCommandMessage(providerMessage) &&
        idleCompactionOf(providerMessage) === undefined &&
        Option.isSome(yield* findRemovedWorktree(projection.thread))
      ) {
        const now = yield* DateTime.now;
        yield* writeBeforeStart({
          run,
          rootNode,
          attempt,
          turnItems: projection.turnItems,
          signal: "removed-worktree-compaction",
          status: "failed",
          now,
          startedAt: now,
          providerInstanceId: run.providerInstanceId,
          itemProviderThreadId: providerThread.id,
          item: {
            type: "error",
            title: "Cannot compact without the thread's worktree",
            failure: makeProviderFailure({
              class: "validation_error",
              message:
                "This thread's worktree was removed. Send a message to recreate it before compacting.",
            }),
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
      const recreateResult = yield* Effect.result(restoreMissingWorktree(projection.thread));
      if (recreateResult._tag === "Failure") {
        if (input.willRetry === true) return yield* recreateResult.failure;
        const { worktreePath } = projection.thread;
        // Git can refuse the checkout, e.g. while the branch is checked out in the project folder.
        // A folder still missing gets the same recovery as one the provider finds missing.
        // Not when a failed restore kept its copy: moving that away is what brings the folder back.
        const stillMissing =
          worktreePath !== null &&
          !("keptFolder" in recreateResult.failure && recreateResult.failure.keptFolder) &&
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
                      // A composer may have scanned the worktree before the script linked its skills.
                      yield* setup.completion.pipe(
                        Effect.andThen(() =>
                          Option.isSome(providerRegistry)
                            ? providerRegistry.value.rescanWorkspace(worktreePath)
                            : Effect.void,
                        ),
                        Effect.forkDetach,
                      );
                    } else {
                      const { exitCode } = yield* setup.completion;
                      if (Option.isSome(providerRegistry)) {
                        yield* providerRegistry.value.rescanWorkspace(worktreePath);
                      }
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

      const resolvedPolicy = sharedPolicy ?? (yield* resolvePolicy);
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
      // running when the agent ignored Stop or an interrupt timed out. So can an attempt
      // a steering restart superseded, however its run ended. The session cannot be
      // reused until those turns stop.
      const abandonedTurns = abandonedProviderTurns(projection, providerThread.id);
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
        const repairEvents = yield* Effect.forEach(abandonedTurns, ({ turn, attempt: abandoned }) =>
          Effect.gen(function* () {
            return {
              id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
              type: "provider-turn.updated" as const,
              threadId: projection.thread.id,
              runId: abandoned.runId,
              nodeId: turn.nodeId,
              providerInstanceId: abandoned.providerInstanceId,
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
          keepEndedProviderTurns: true,
          events: repairEvents,
        });
        if (!repaired.committed) return;
        // The provider reported how a turn ended while this start waited for it to stop. That can
        // change what this start must send, so read the stored outcome.
        if (repaired.storedEvents.length < repairEvents.length) return EARLIER_TURN_ENDED;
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
      // A restarted run may already have edited the checkout. Even if its initial capture
      // timed out, keep the previous checkpoint as the fallback instead of snapshotting those edits.
      const baseline =
        run.startedAt !== null
          ? Effect.void
          : yield* runExecution.forkBaseline({
              appThread: projection.thread,
              run,
              checkpointScope,
              sourceOrdinalWithinScope,
              // A task folder needs the original repository paths, which the adapter omits.
              ...(projection.thread.worktreePath === null
                ? { folders: resolvedRuntimePolicy.workspace?.folders ?? [] }
                : {}),
            });
      const brokenNativeThread = providerThread.status === "error";
      const initialNativeThreadId = brokenNativeThread
        ? undefined
        : providerThread.nativeThreadRef?.nativeId;
      const fullTurnRecords = yield* Effect.cached(
        projection.omittedCompletedRuns
          ? projectionStore.getThreadRecords(threadId, ["runs", "attempts", "providerTurns"])
          : Effect.succeed({
              runs: projection.runs,
              attempts: projection.attempts,
              providerTurns: projection.providerTurns,
            }),
      );
      const deliveredHere = (turn: OrchestrationV2ThreadProjection["providerTurns"][number]) =>
        turn.providerThreadId === providerThread.id && isDeliveredProviderTurn(turn);
      const hasDeliveredTurn = projection.providerTurns.some(deliveredHere);
      const keepsDeliveredTurn = (
        records: Pick<OrchestrationV2ThreadProjection, "runs" | "attempts" | "providerTurns">,
      ) => {
        const rolledBackRunIds = new Set(
          records.runs.filter((source) => source.status === "rolled_back").map(({ id }) => id),
        );
        const rolledBackAttemptIds = new Set(
          records.attempts.filter(({ runId }) => rolledBackRunIds.has(runId)).map(({ id }) => id),
        );
        return records.providerTurns.some(
          (turn) =>
            deliveredHere(turn) &&
            (turn.runAttemptId === null || !rolledBackAttemptIds.has(turn.runAttemptId)),
        );
      };
      const importedProviderThreadId =
        initialNativeThreadId == null
          ? undefined
          : idAllocator.derive.providerThread({
              driver: providerThread.driver,
              providerInstanceId: providerThread.providerInstanceId,
              nativeThreadId: initialNativeThreadId,
            });
      // An imported session whose history was never copied and that ran no turn here: T3 holds
      // nothing to carry into a fresh session, so a reply there would start an unrelated conversation.
      const requireExistingSession =
        importedProviderThreadId !== undefined &&
        providerThread.forkedFrom === null &&
        (providerThread.id === importedProviderThreadId ||
          providerThread.id ===
            IdAllocator.deriveReimportedProviderThread(
              importedProviderThreadId,
              projection.thread.id,
            )) &&
        projection.thread.historyOrigin !== "v1_import" &&
        !hasDeliveredTurn &&
        // The start window holds only some completed runs, so it can leave out an older delivered turn.
        !(yield* fullTurnRecords).providerTurns.some(deliveredHere);
      // Opened without the broken native id, a session that was not live starts fresh.
      const opensFreshSession =
        brokenNativeThread &&
        providerThread.nativeThreadRef !== null &&
        !(yield* providerSessions.isLive(providerSessionId));
      const sessionResult = yield* Effect.result(
        providerSessions.open({
          threadId: projection.thread.id,
          initialTurnAllowsPromptSuggestions: canSuggestPrompt({
            appThread: projection.thread,
            message,
            resume: manualResume,
            restartContinuationOfRunId: run.restartContinuationOfRunId,
          }),
          providerSessionId,
          modelSelection: run.modelSelection,
          runtimePolicy: resolvedRuntimePolicy,
          expectedDriver: providerThread.nativeThreadRef?.driver ?? providerThread.driver,
          ...(existingSessionProjection === undefined
            ? {}
            : { resumeFromSession: existingSessionProjection }),
          ...(initialNativeThreadId == null ? {} : { initialNativeThreadId }),
          ...(requireExistingSession ? { requireExistingSession } : {}),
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
      const canRewindNatively =
        session.providerSession.capabilities.checkpointing.providerCanRollbackConversation;
      // A compaction carries no inline history, so with a full summary still pending the native
      // session holds none of the conversation: compacting it would summarize nothing.
      if (
        session.injectHistory === undefined &&
        providerMessage.attachments.length === 0 &&
        providerMessage.text.trim().toLowerCase() === "/compact" &&
        (handoffs.some(
          (handoff) =>
            handoff.strategy === "full_thread_summary" &&
            (providerThread.nativeThreadRef === null ||
              handoff.delivery?.nativeThreadId !== providerThread.nativeThreadRef.nativeId ||
              handoff.delivery.status === "pending"),
        ) ||
          (providerThread.nativeThreadRef === null &&
            nativeSessionMissesKeptTurns(projection, providerThread, run, {
              canRewindNatively,
              allowPendingFreshSession: true,
            })))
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
        const { restored: restoredNotes, missing: missingWork } = restoreDroppedRestartNotes({
          run,
          runs: projection.runs,
          droppedRunIds: new Set(droppedCutTurns.map((dropped) => dropped.run.id)),
          providerTurns: projection.providerTurns,
          attempts: projection.attempts,
        });
        // A steer or compaction replaces the server's message with one whose text is not ours to edit.
        const restoredMessage =
          missingWork.length === 0 || message.notification === undefined
            ? undefined
            : {
                text: `${restartCancelledBackgroundWorkNote(missingWork)}\n\n${message.text}`,
                notification: message.notification,
              };
        const notification = projection.turnItems.find(
          (item) =>
            item.type === "notification" &&
            item.id === idAllocator.derive.userTurnItem({ messageId: message.id }),
        );
        const settled = yield* eventSink.writeIfRunCurrent({
          threadId: projection.thread.id,
          runId: run.id,
          activeAttemptId: attempt.id,
          expectedStatus: "starting",
          whileProviderTurnsStopped: droppedCutTurns.map((dropped) => dropped.turn.id),
          events: [
            ...(yield* Effect.forEach(restoredNotes, ({ run: source, work }) =>
              Effect.map(allocateEventId(), (id) => ({
                id,
                type: "run.background-work-cancelled" as const,
                threadId: projection.thread.id,
                runId: source.id,
                providerInstanceId: source.providerInstanceId,
                occurredAt,
                payload: { runId: source.id, restartCancelledBackgroundWork: work },
              })),
            )),
            ...(restoredMessage === undefined
              ? []
              : [
                  {
                    id: yield* allocateEventId(),
                    type: "message.updated" as const,
                    threadId: projection.thread.id,
                    runId: run.id,
                    providerInstanceId: run.providerInstanceId,
                    occurredAt,
                    payload: {
                      ...message,
                      text: restoredMessage.text,
                      notification: {
                        ...restoredMessage.notification,
                        detail: restoredMessage.text,
                      },
                      updatedAt: occurredAt,
                    },
                  },
                ]),
            ...(restoredMessage === undefined || notification?.type !== "notification"
              ? []
              : [
                  {
                    id: yield* allocateEventId(),
                    type: "turn-item.updated" as const,
                    threadId: projection.thread.id,
                    runId: run.id,
                    nodeId: notification.nodeId ?? undefined,
                    providerInstanceId: run.providerInstanceId,
                    occurredAt,
                    payload: {
                      ...notification,
                      detail: restoredMessage.text,
                      updatedAt: occurredAt,
                    },
                  },
                ]),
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
        if (!settled.committed && !(yield* isCurrentAttemptInStatus("starting"))) return;
        // The restarted start captures the same baseline; never let the two write at once.
        yield* baseline;
        // Refused for a current run: the provider reported how a turn ended during the check, so
        // read the stored outcome.
        if (!settled.committed) return EARLIER_TURN_ENDED;
        return CUT_TURN_SETTLED;
      }
      // Left ready, a skipped summary makes every later start read the whole thread, and a
      // compaction that moves the session would send it again.
      const heldHandoffs = projection.contextHandoffs.filter(
        (handoff) => handoff.status === "ready" && isHeldByNativeSession(handoff),
      );
      if (heldHandoffs.length > 0 && !(yield* retireHandoffs(heldHandoffs)).committed) return;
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
          blocked: session.preparedCompactionBlocked?.(providerThread) ?? Effect.succeed(false),
          message: isCompactionCommandMessage(providerMessage)
            ? "compaction"
            : isSlashCommandMessage(providerMessage)
              ? "other_slash"
              : "normal",
          run,
          rootNode,
          attempt,
          providerThread,
          projection: { ...projection, ...(yield* fullTurnRecords) },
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
      let resumeFellBack = false;
      const slashCommand = isSlashCommandMessage(providerMessage);
      const deferInline = defersInlineContext(providerMessage);
      const goalDriver =
        session.driver === "codex" ||
        session.driver === "claudeAgent" ||
        session.providerSession.capabilities.turns.supportsNativeGoals === true;
      const goalCommand = goalDriver && parseGoalCommand(providerMessage) !== null;
      const followUp = resumeSource ?? run;
      const opensThread =
        followUp.ordinal === 1 &&
        !projection.attempts.some(
          (candidate) => candidate.runId === followUp.id && candidate.reason === "steering_restart",
        );
      const promptMessage = withMessageReferences(providerMessage, session, opensThread);
      // Keep the item ID in the handoff so the next turn knows the retry delivered it.
      const historyWithPromptReference = (
        items: ReadonlyArray<ProjectionStore.ProviderSwitchHistoryItem>,
      ) =>
        promptMessage.text === providerMessage.text
          ? items
          : items.map((item) =>
              "type" in item &&
              item.type === "user_message" &&
              item.messageId === providerMessage.id
                ? { ...item, text: promptMessage.text }
                : item,
            );
      const { promptText, promptAttachments, carriedSteerMessageIds } = yield* restartSteerPrompt({
        attempt,
        attempts: projection.attempts,
        providerMessage: promptMessage,
        manualResume,
        session,
      }).pipe(Effect.provideService(ProjectionStore.ProjectionStoreV2, projectionStore));
      // Part of the user text, so every way a turn starts carries it, after the user's own words.
      const plainText = goalCommand || isProviderCommand(providerMessage);
      const askedText =
        run.outputSchema === undefined || plainText
          ? promptText
          : `${promptText}\n\n${outputInstructions(run.outputSchema)}`;
      // Added here, not to the stored wake: the snooze can start or end while the wake is queued.
      const wakeSource = providerMessage.notification?.source;
      const wokenText =
        wakeSource?.kind === "monitor" &&
        wakeSource.pullRequest !== undefined &&
        projection.thread.snoozedUntil != null &&
        DateTime.formatIso(projection.thread.snoozedUntil) === INDEFINITE_SNOOZE_UNTIL
          ? `${askedText}\n\n${SNOOZED_WAKE_NOTE}`
          : askedText;
      const untoldMoves =
        projection.thread.captain == null || plainText
          ? []
          : yield* readUntoldMoves(projectionStore, threadId);
      const captainInstructions =
        projection.thread.captain == null ? null : yield* readCaptainInstructions();
      const notedText =
        projection.thread.captain == null || plainText
          ? wokenText
          : withUntoldMoves(
              withCaptainNote(
                manualResume && wokenText === "" ? RESUME_PROMPT : wokenText,
                providerMessage,
                captainInstructions,
              ),
              untoldMoves,
            );
      const compactedAt =
        projection.thread.captain == null
          ? null
          : yield* readCompactedAt(projectionStore, threadId, providerThread.id);
      const briefedAt = yield* DateTime.now;
      const briefFor = (target: Pick<OrchestrationV2ProviderThread, "id" | "nativeThreadRef">) =>
        slashCommand
          ? ""
          : captainBrief(
              projection.thread,
              projection.attempts.flatMap((source) => {
                const heardIn = projection.runs.find((candidate) => candidate.id === source.runId);
                return heardIn === undefined ||
                  !deliveredAttemptIds.has(source.id) ||
                  heardIn.ordinal > run.ordinal ||
                  heardIn.status === "rolled_back" ||
                  commandMessageIds.has(heardIn.userMessageId)
                  ? []
                  : [
                      {
                        startedAt: source.startedAt ?? heardIn.requestedAt,
                        sameConversation:
                          source.providerThreadId === target.id &&
                          (source.nativeThreadId === undefined ||
                            source.nativeThreadId === target.nativeThreadRef?.nativeId),
                      },
                    ];
              }),
              compactedAt,
              briefedAt,
              captainInstructions,
            );
      const brief = briefFor(providerThread);
      const userText = brief === "" ? notedText : `${notedText}\n\n${brief}`;
      // A scheduled side session can leave the last visible answer outside the conversation we resume.
      // An undelivered send stays in the retry handoff until a prompt reaches the provider.
      const earlierRuns = projection.runs.filter((source) => source.ordinal < followUp.ordinal);
      let firstSend = followUp;
      const unsentRuns: Array<typeof run> = [];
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
        unsentRuns.push(previous);
        previous = earlierRuns.pop();
      }
      const eligibleReply = (reply: typeof message) =>
        reply.createdBy === "user" &&
        reply.scheduledTaskId === undefined &&
        reply.notification === undefined &&
        !reply.context?.records.some((record) => record.kind === "response") &&
        !isSlashCommandMessage(reply);
      let scheduledContext = "";
      // An answered question continued a scheduled session, whose reply the conversation never saw.
      const continuedScheduledSession = (continued: typeof run) => {
        const session = projection.providerThreads.find(
          (candidate) => candidate.id === continued.providerThreadId,
        );
        const first = projection.runs.find(
          (candidate) => candidate.ordinal === session?.firstRunOrdinal,
        );
        return first !== undefined && isScheduledFreshRun(first, projection.turnItems);
      };
      let previousIsScheduled = false;
      if (
        previous !== undefined &&
        previous.ordinal === firstSend.ordinal - 1 &&
        previous.status === "completed" &&
        previous.providerThreadId !== providerThread.id &&
        // An answer continuing the session that asked replies to its question, not to this report.
        providerMessage.askingProviderThreadId !== providerThread.id &&
        previous.completedAt !== null &&
        DateTime.isGreaterThanOrEqualTo(firstSend.requestedAt, previous.completedAt) &&
        !run.freshContext &&
        !followUp.freshContext &&
        (!manualResume ||
          (unsentResumeMessage !== undefined && !deliveredRunIds().has(followUp.id))) &&
        attempt.reason !== "steering_restart" &&
        eligibleReply(providerMessage) &&
        (previous.freshContext === true ||
          (previousIsScheduled = continuedScheduledSession(previous)))
      ) {
        // Let read failures stop the turn. Sending a bare confirmation could approve an older offer.
        const { turnItems } = yield* projectionStore.getThreadRecords(threadId, ["turnItems"], {
          turnItemRunIds: [previous.id],
          turnItemTypes: ["user_message", "assistant_message", "user_input_request"],
        });
        // The retry handoff carries every unsent message, so each may be the reply to this report.
        const replies = [
          providerMessage,
          ...(yield* Effect.forEach(unsentRuns, (unsent) =>
            projectionStore.getRunMessage(threadId, unsent.id),
          )),
        ];
        const original = replies.at(-1);
        if (
          original &&
          eligibleReply(original) &&
          (previousIsScheduled || isScheduledFreshRun(previous, turnItems))
        ) {
          const answer = turnItems.findLast(
            (item) =>
              item.type === "assistant_message" &&
              item.providerThreadId === previous.providerThreadId,
          );
          // Beside this report, a "yes" to a question another run asked could pass for approving it.
          const repliesToReport = replies.some(
            (reply) =>
              reply !== undefined &&
              eligibleReply(reply) &&
              (!reply.id.startsWith("async-answer:") ||
                reply.askingProviderThreadId === previous.providerThreadId ||
                turnItems.some(
                  (item) =>
                    item.type === "user_input_request" &&
                    reply.id === `async-answer:${item.requestId}`,
                )),
          );
          if (
            repliesToReport &&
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
      const compactionMessageIds = () => commandMessageIds;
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
      const interruptedTasks =
        stoppedRunIds.length === 0 || compactionMessageIds().has(run.userMessageId)
          ? []
          : (yield* projectionStore.getThreadRecords(projection.thread.id, ["subagents"], {
              subagentRunIds: stoppedRunIds,
              subagentStatuses: ["interrupted"],
            })).subagents;
      const pendingTasks = (
        records: Pick<OrchestrationV2ThreadProjection, "runs" | "attempts" | "providerTurns">,
      ) =>
        pendingStoppedDelegatedTasks({
          ...records,
          providerThreadId: run.providerThreadId,
          compactionMessageIds: compactionMessageIds(),
          subagents: interruptedTasks,
        });
      // A held queue can complete last even though an earlier completion was requested later.
      const candidates = interruptedTasks.length === 0 ? [] : pendingTasks(projection);
      const stoppedTasks =
        candidates.length > 0 && projection.omittedCompletedRuns
          ? pendingTasks(yield* fullTurnRecords)
          : candidates;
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
      const handoffContextForThread = (loadedProviderThread: OrchestrationV2ProviderThread) => {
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
        const settledHandoffs = projection.contextHandoffs.filter(
          (handoff) =>
            handoff.toProviderThreadId === providerThread.id &&
            handoff.delivery?.nativeThreadId === loadedProviderThread.nativeThreadRef?.nativeId &&
            handoff.delivery?.status !== "pending",
        );
        const deliveredItemIds = new Set(
          settledHandoffs.flatMap((handoff) => handoff.delivery?.itemIds ?? []),
        );
        const coveredItemIds = new Set([
          ...deliveredItemIds,
          ...settledHandoffs.flatMap((handoff) => [
            ...(handoff.history?.omittedItemIds ?? []),
            ...(handoff.delivery?.omittedItemIds ?? []),
          ]),
        ]);
        const coveredRuns = settledHandoffs.flatMap(
          (handoff) => handoff.history?.omittedRuns ?? [],
        );
        const isCovered = (item: Pick<OrchestrationV2TurnItem, "id" | "runId" | "ordinal">) =>
          coveredItemIds.has(item.id) ||
          coveredRuns.some((run) => run.runId === item.runId && item.ordinal <= run.throughOrdinal);
        const droppedAttemptIds = new Set(
          projection.providerTurns
            .filter((turn) => !isDeliveredProviderTurn(turn))
            .map((turn) => turn.runAttemptId),
        );
        const acceptedAttempts = projection.attempts.filter(
          (source) =>
            source.providerThreadId === providerThread.id && deliveredAttemptIds.has(source.id),
        );
        // Without telemetry a handoff's budget includes every native input accepted since /compact.
        const nativeContextEstimate = Effect.fnUntraced(function* (
          budgetProviderThread: OrchestrationV2ProviderThread,
          compactedBy: OrchestrationV2Run | undefined,
        ) {
          if (!sameNativeThread) return 0;
          if (compactedBy !== undefined) {
            // The projection always holds the last completed run, so it shows whether any ran since.
            const ranSince = new Set(
              projection.runs
                .filter((source) => runRanAfter(source, compactedBy))
                .map((source) => source.id),
            );
            if (
              !acceptedAttempts.some(
                (source) => source.runId !== run.id && ranSince.has(source.runId),
              ) &&
              !settledHandoffs.some((handoff) =>
                ranSince.has(handoff.delivery?.runId ?? handoff.targetRunId),
              )
            )
              return 0;
          }
          const records = yield* fullTurnRecords;
          const delivered = new Set(
            records.providerTurns.filter(isDeliveredProviderTurn).map((turn) => turn.runAttemptId),
          );
          const compactedRunIds = new Set(
            compactedBy === undefined
              ? []
              : records.runs
                  .filter((source) => !runRanAfter(source, compactedBy))
                  .map((source) => source.id),
          );
          const accepted = records.attempts.filter(
            (source) =>
              source.providerThreadId === providerThread.id &&
              delivered.has(source.id) &&
              !compactedRunIds.has(source.runId),
          );
          const nativeHandoffItemIds =
            compactedBy === undefined
              ? deliveredItemIds
              : new Set(
                  settledHandoffs
                    .filter(
                      (handoff) =>
                        !compactedRunIds.has(handoff.delivery?.runId ?? handoff.targetRunId),
                    )
                    .flatMap((handoff) => handoff.delivery?.itemIds ?? []),
                );
          const nativeInputRunIds = new Set(
            accepted
              .filter(
                (source) =>
                  source.nativeThreadId !== undefined &&
                  source.nativeThreadId === loadedProviderThread.nativeThreadRef?.nativeId,
              )
              .map((source) => source.runId),
          );
          const legacyInputRunIds = new Set(
            accepted
              .filter((source) => source.nativeThreadId === undefined)
              .map((source) => source.runId),
          );
          const legacyRecoveredRunIds = new Set(
            records.runs
              .filter(
                (source) =>
                  source.providerThreadId === providerThread.id &&
                  settledHandoffs.some(
                    (handoff) =>
                      handoff.strategy === "full_thread_summary" &&
                      handoff.fromProviderThreadIds.includes(providerThread.id) &&
                      source.ordinal >= handoff.coveredRunOrdinals.from &&
                      source.ordinal <= handoff.coveredRunOrdinals.to,
                  ),
              )
              .map((source) => source.id),
          );
          const rolledBackRunIds = new Set(
            records.runs
              .filter((source) => source.status === "rolled_back")
              .map((source) => source.id),
          );
          return yield* projectionStore.sumTurnStartHistory(
            input.threadId,
            (item) => {
              const acceptedNatively =
                item.providerThreadId === providerThread.id &&
                item.runId !== null &&
                (nativeInputRunIds.has(item.runId) ||
                  (legacyInputRunIds.has(item.runId) &&
                    !isCovered(item) &&
                    !legacyRecoveredRunIds.has(item.runId) &&
                    !rolledBackRunIds.has(item.runId)));
              if (
                item.runId === run.id ||
                (!acceptedNatively && !nativeHandoffItemIds.has(item.id))
              )
                return 0;
              const historical = historicalMessage(item);
              const nativeAttachments =
                item.type === "user_message" && acceptedNatively
                  ? attachmentTokenAllowance(item.attachments)
                  : 0;
              return (
                (historical === null ? 0 : estimateTextTokens(historical.text)) + nativeAttachments
              );
            },
            handoffWindow({ providerThread: budgetProviderThread, modelContextWindow }),
          );
        });
        const modelContextWindow =
          knownModelWindow ??
          (handoffUsage !== null || reuseTelemetry ? previousUsage?.maxTokens : undefined);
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
          isCovered,
          acceptedAttempts,
          missedRuns,
          missedRunIds,
          budget: Effect.gen(function* () {
            // Adapters that report usage on the provider thread reset it there when they compact.
            const compactedBy =
              handoffUsage === null || measuredContext === undefined
                ? undefined
                : compactionSinceUsage(projection, providerThread.id, measuredContext.reportedAt);
            const budgetProviderThread = {
              ...loadedProviderThread,
              contextUsage: compactedBy === undefined ? handoffUsage : null,
            };
            return handoffBudget({
              tokenCap,
              modelContextWindow,
              userText: turnContext === "" ? userText : `${turnContext}\n\n${userText}`,
              attachments: promptAttachments,
              providerThread: budgetProviderThread,
              nativeContextEstimate:
                budgetProviderThread.contextUsage?.usedTokens === undefined
                  ? yield* nativeContextEstimate(budgetProviderThread, compactedBy)
                  : 0,
            });
          }),
        };
      };
      const prepareRetryHandoff = Effect.fn("ProviderTurnStartService.prepareRetryHandoff")(
        function* (context: ReturnType<typeof handoffContextForThread>) {
          const { missedRunIds, isCovered, missedRuns, acceptedAttempts } = context;
          const missedHistory =
            missedRunIds.size === 0
              ? []
              : (yield* projectionStore.getProviderSwitchHistory(input.threadId, [
                  ...missedRunIds,
                ])).flatMap((item) => ("skipped" in item ? [] : [item]));
          const missedItems = missedHistory.filter(
            (item) => !isCovered(item) && ("unread" in item || historicalMessage(item) !== null),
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
                    items: historyWithPromptReference(missedItems),
                    runs: projection.runs,
                    createdAt: yield* DateTime.now,
                  }),
                ];
          // History delivery (inline or injected) is text only, so missed images ride on prompts
          // until a later run's is accepted. Slash commands and wake-ups carry none. A missed run's
          // own accepted attempt predates its unsent steering input, so it does not count.
          const promptsAfter = (
            ordinal: number,
            runs: ReadonlyArray<OrchestrationV2Run>,
            accepted: ReadonlySet<RunId>,
          ) =>
            runs.filter(
              (source) =>
                source.ordinal > ordinal &&
                accepted.has(source.id) &&
                !missedRunIds.has(source.id) &&
                !deferringMessageIds.has(source.userMessageId),
            );
          const ordinals = new Map(missedRuns.map((source) => [source.id, source.ordinal]));
          const files = missedHistory.flatMap((item) => {
            if (!("type" in item) || item.type !== "user_message" || item.runId === null) return [];
            const ordinal = ordinals.get(item.runId);
            return ordinal === undefined || item.attachments.length === 0
              ? []
              : [{ ordinal, attachments: item.attachments }];
          });
          if (files.length === 0) return { handoffs, attachments: [] };
          const firstFile = Math.min(...files.map((file) => file.ordinal));
          let prompts = promptsAfter(
            firstFile,
            projection.runs,
            new Set(acceptedAttempts.map((source) => source.runId)),
          );
          const latest = prompts.at(-1);
          const latestWakeUp =
            latest === undefined
              ? 0
              : (yield* projectionStore.getProviderWakeUpIds(input.threadId, [
                  latest.userMessageId,
                ])).size;
          // The bounded turn start records can omit a prompt that took the files before the wake-up.
          if (latestWakeUp > 0) {
            const records = yield* fullTurnRecords;
            const prompted = new Set(
              records.providerTurns
                .filter((turn) => isDeliveredProviderTurn(turn) && turn.contextDeferred !== true)
                .map((turn) => turn.runAttemptId),
            );
            const candidates = promptsAfter(
              firstFile,
              records.runs,
              new Set(
                records.attempts
                  .filter(
                    (source) =>
                      source.providerThreadId === providerThread.id && prompted.has(source.id),
                  )
                  .map((source) => source.runId),
              ),
            );
            const wakeUps = yield* projectionStore.getProviderWakeUpIds(
              input.threadId,
              candidates.map((source) => source.userMessageId),
            );
            prompts = candidates.filter((source) => !wakeUps.has(source.userMessageId));
          }
          const lastPromptOrdinal = Math.max(0, ...prompts.map((source) => source.ordinal));
          const attachments = files
            .filter((file) => file.ordinal > lastPromptOrdinal)
            .flatMap((file) => file.attachments);
          return { handoffs, attachments };
        },
      );
      const handoffRuns = yield* Effect.cached(
        projection.omittedCompletedRuns
          ? projectionStore
              .getThreadRecords(threadId, ["runs"])
              .pipe(Effect.map((records) => records.runs))
          : Effect.succeed(projection.runs),
      );
      const prepareRecoveryHandoff = Effect.fn("ProviderTurnStartService.prepareRecoveryHandoff")(
        function* (before = run.ordinal) {
          const runs = yield* handoffRuns;
          const { turnItems: prompts } = yield* projectionStore.getThreadRecords(
            input.threadId,
            ["turnItems"],
            { turnItemTypes: ["user_message"] },
          );
          const boundary = contextBoundaryOrdinal({ runs, turnItems: prompts });
          const from = Math.max(1, boundary);
          // One kept-run predicate feeds both the stored range and the item filter below, so
          // coverage cannot claim a run the filter excludes. Seeding at `from` preserves
          // `to >= from` when no kept run exists.
          const isIncludedRun = (source: OrchestrationV2Run) =>
            source.ordinal >= boundary &&
            source.ordinal < before &&
            ContextHandoffService.isHandoffSourceRun(source);
          const includedRunIds = new Set<OrchestrationV2Run["id"]>();
          let to = from;
          for (const source of runs) {
            if (!isIncludedRun(source)) continue;
            includedRunIds.add(source.id);
            to = Math.max(to, source.ordinal);
          }
          const history = (yield* projectionStore.getProviderSwitchHistory(input.threadId, [
            ...includedRunIds,
            ...(boundary === 0 ? [null] : []),
          ])).flatMap((item) => ("skipped" in item ? [] : [item]));
          const visible = new Set<ProjectionStore.HandoffHistoryItem>(
            ContextHandoffService.visibleConversationItems(
              { runs, attempts: projection.attempts },
              history.flatMap((item) => ("unread" in item ? [] : [item])),
            ),
          );
          const items = [
            ...(boundary === 0
              ? yield* ContextHandoffService.readInheritedHandoffItems(
                  projectionStore,
                  projection.thread,
                )
              : []),
            ...historyWithPromptReference(
              history.filter((item) => "unread" in item || visible.has(item)),
            ),
          ];
          // Rolling back every earlier run (editing the only message) leaves nothing to carry
          // over: the fresh session needs no summary, and an empty one shows as a handoff.
          if (items.length === 0) return undefined;
          const transferId = yield* idAllocator.allocate.contextTransfer({
            sourceThreadId: projection.thread.id,
            targetThreadId: projection.thread.id,
            type: "provider_resume_fallback",
          });
          const createdAt = yield* DateTime.now;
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
            runs,
            items,
            createdAt,
          });
          return { handoff, transferId, createdAt };
        },
      );
      // A summary can hold turns rewound since, or a held prompt saved by an older version.
      for (const prior of staleHandoffs) {
        const staleIndex = handoffs.indexOf(prior);
        if (staleIndex < 0) continue;
        const rebuilt = yield* prepareRecoveryHandoff(
          Math.min(run.ordinal, prior.coveredRunOrdinals.to + 1),
        );
        if (rebuilt === undefined) handoffs.splice(staleIndex, 1);
        else
          handoffs[staleIndex] = {
            ...prior,
            history: rebuilt.handoff.history,
            summaryText: rebuilt.handoff.summaryText,
          };
      }
      let effectiveHandoffs = handoffs;
      const recoveryHandoff = yield* Effect.cached(prepareRecoveryHandoff());
      const withRecoveryHandoff = (handoff: OrchestrationV2ContextHandoff | undefined) => {
        if (handoff === undefined || handoff === rewoundHandoff) return effectiveHandoffs;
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
      let recoveryTurnItem: OrchestrationV2TurnItem | undefined;
      // A session with no prompts, or only rewound ones, has nothing to recover; its stopped
      // messages still go along.
      const hadConversation = Effect.fnUntraced(function* (through = Infinity) {
        const records = yield* fullTurnRecords;
        const excludedRunIds = new Set(
          records.runs
            .filter((source) => source.status === "rolled_back" || source.ordinal > through)
            .map(({ id }) => id),
        );
        const excludedAttemptIds = new Set<RunAttemptId | null>(
          records.attempts.filter(({ runId }) => excludedRunIds.has(runId)).map(({ id }) => id),
        );
        return (
          providerThread.forkedFrom !== null ||
          projection.thread.historyOrigin === "v1_import" ||
          records.providerTurns.some(
            (turn) => deliveredHere(turn) && !excludedAttemptIds.has(turn.runAttemptId),
          )
        );
      });
      const recoveryDivider = Effect.fnUntraced(function* (
        handoff: OrchestrationV2ContextHandoff,
        source: OrchestrationV2Run | undefined,
      ) {
        // Stable per run so a retried start reuses the reserved run-start position.
        const handoffTurnItemId = idAllocator.derive.runSignalTurnItem({
          runId,
          signal: "resume-fallback-handoff",
        });
        return {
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
          startedAt: handoff.createdAt,
          completedAt: handoff.createdAt,
          updatedAt: handoff.createdAt,
          type: "handoff",
          contextHandoffId: handoff.id,
          fromProviderThreadIds: handoff.fromProviderThreadIds,
          toProviderThreadId: handoff.toProviderThreadId,
          fromProviderInstanceIds: [providerThread.providerInstanceId],
          toProviderInstanceId: run.providerInstanceId,
          fromModelSelections: source === undefined ? [] : [source.modelSelection],
          toModel: run.modelSelection.model,
          strategy: handoff.strategy,
          summary: handoff.summaryText,
        } satisfies OrchestrationV2TurnItem;
      });
      // The summary handoff, its transfer and the item showing it, for a turn moved to a fresh session.
      const recoveryRecords = Effect.fn("ProviderTurnStartService.recoveryRecords")(function* () {
        if (rewoundHandoff !== undefined)
          return { handoff: rewoundHandoff, turnItem: undefined, events: [] };
        const recovery = yield* recoveryHandoff;
        if (recovery === undefined) return { handoff: undefined, turnItem: undefined, events: [] };
        const { handoff, transferId, createdAt } = recovery;
        const previousRun = (yield* handoffRuns).findLast(
          (candidate) =>
            candidate.providerThreadId === providerThread.id &&
            candidate.ordinal < run.ordinal &&
            candidate.status !== "rolled_back" &&
            candidate.startedAt !== null,
        );
        const handoffTurnItem = yield* recoveryDivider(handoff, previousRun);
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
        ];
        return {
          handoff,
          turnItem: (yield* hadConversation()) ? handoffTurnItem : undefined,
          events,
        };
      });
      // A fresh session would orphan background work still running on the native thread.
      const hasPendingWork = (thread: OrchestrationV2ProviderThread) =>
        session.hasPendingBackgroundWorkForThread?.(thread, { includeSubagents: true }) ??
        session.hasPendingBackgroundWork ??
        Effect.succeed(false);
      const forkFallbackNotice = Effect.fnUntraced(function* (
        notice: { readonly title: string; readonly message: string },
        at: DateTime.Utc,
      ) {
        return {
          id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
          type: "turn-item.updated" as const,
          threadId: projection.thread.id,
          runId: run.id,
          providerInstanceId: run.providerInstanceId,
          occurredAt: at,
          payload: {
            id: idAllocator.derive.runSignalTurnItem({ runId, signal: "native-fork-fallback" }),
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
            startedAt: at,
            completedAt: at,
            updatedAt: at,
            type: "system_notice" as const,
            ...notice,
          },
        };
      });
      let forkedLiveSource = false;
      /**
       * Copies the parent's running turn into a side chat opened during it, so the side chat sees its
       * tool results. The summary dispatch saved is delivered either way, so any doubt means no copy.
       */
      const forkLiveSource = Effect.gen(function* () {
        const source = providerThread.forkedFrom;
        const sourceThreadId = projection.thread.lineage.parentThreadId;
        if (
          source?.runAttemptId === undefined ||
          sourceThreadId === null ||
          // The side chat already went on without the copy, perhaps on another provider.
          projection.providerTurns.length > 0
        ) {
          return undefined;
        }
        const forkError = (cause: unknown) =>
          new ProviderAdapter.ProviderAdapterForkThreadError({
            driver: session.driver,
            providerThreadId: source.providerThreadId,
            cause,
          });
        // The parent may be restarted, cleared, rewound or continued before or during the copy.
        const readLiveSource = projectionStore
          .getThreadRecords(sourceThreadId, ["runs", "providerThreads"], {
            latestStartedRunOnly: true,
            providerThreadIds: [source.providerThreadId],
          })
          .pipe(
            Effect.mapError(forkError),
            Effect.flatMap(({ thread, runs: [liveRun], providerThreads: [liveThread] }) =>
              liveThread !== undefined &&
              liveRun !== undefined &&
              liveRun.activeAttemptId === source.runAttemptId &&
              canForkLiveConversation(
                session.providerSession.capabilities,
                thread,
                liveRun,
                liveThread,
                run.modelSelection,
              )
                ? Effect.succeed(liveThread)
                : Effect.fail(forkError("The parent's conversation cannot be copied.")),
            ),
          );
        // Claude can move a running turn to a new session, and a steer can use up more attachments.
        const nativeHistory = (thread: OrchestrationV2ProviderThread) => [
          thread.nativeThreadRef?.nativeId,
          thread.nativeMetadata?.claudeAttachmentBudget,
        ];
        const settledFork = yield* nativeFork.run(
          session,
          {
            providerSessionId,
            providerThreadId: providerThread.id,
            runOrdinal: run.ordinal,
          },
          // Both checks run with the copy, which can outlast this start and be picked up by the next.
          Effect.gen(function* () {
            const before = yield* readLiveSource;
            const forked = yield* session
              .forkThread({
                sourceProviderThread: before,
                sourceProviderTurns: [],
                targetThreadId: projection.thread.id,
                modelSelection: run.modelSelection,
                runtimePolicy: resolvedRuntimePolicy,
              })
              .pipe(
                Effect.timeoutOrElse({
                  duration: "2 minutes",
                  orElse: () => Effect.fail(forkError("The provider did not answer in time.")),
                }),
              );
            const after = yield* readLiveSource;
            if (!Equal.equals(nativeHistory(after), nativeHistory(before))) {
              return yield* forkError("The parent's conversation changed during the copy.");
            }
            return forked;
          }),
        );
        if (Option.isNone(settledFork)) return NATIVE_FORK_PENDING;
        const forked = settledFork.value;
        if (forked._tag === "Failure") {
          yield* Effect.logWarning("Starting a side chat without its parent's live conversation", {
            driver: session.driver,
            providerThreadId: providerThread.id,
            sourceProviderThreadId: source.providerThreadId,
            runId,
            errorTag: forked.failure._tag,
          });
          return undefined;
        }
        forkedLiveSource = true;
        return forked.success;
      });
      const loadProviderThread = Effect.gen(function* () {
        if (nativeForkTransfer !== undefined) {
          const sourceRunId = nativeForkTransfer.sourcePoint.runId;
          const sourceProjection = yield* projectionStore.getThreadRecords(
            nativeForkTransfer.sourceThreadId,
            ["runs", "providerThreads", "attempts", "providerTurns"],
            sourceRunId === undefined
              ? { runIds: [], providerThreadIds: [], attemptIds: [], providerTurnIds: [] }
              : { forkSource: { point: { type: "run", runId: sourceRunId }, withLaterWork: true } },
          );
          const sourceRun = sourceProjection.runs.find((candidate) => candidate.id === sourceRunId);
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
            nativeFork.isFor(session) ||
            ((sourceRun.status === "completed" || sourceRun.status === "waiting") &&
              (!sourceBusy ||
                canForkBusySourceNatively(
                  session.providerSession.capabilities,
                  sourceProviderTurn?.nativeTurnRef != null,
                )))
          ) {
            const sourceMessage = (yield* projectionStore.getThreadRecords(
              nativeForkTransfer.sourceThreadId,
              ["messages"],
              { messageIds: [sourceRun.userMessageId] },
            )).messages.find((message) => message.id === sourceRun.userMessageId);
            const settledFork = yield* nativeFork.run(
              session,
              {
                providerSessionId,
                providerThreadId: providerThread.id,
                runOrdinal: run.ordinal,
              },
              session.forkThread({
                sourceBusy,
                sourceAdvanced:
                  sourceProjection.thread.projectId === projection.thread.projectId &&
                  sourceProjection.thread.worktreePath === projection.thread.worktreePath
                    ? Effect.succeed(false)
                    : projectionStore
                        .getThreadRecords(nativeForkTransfer.sourceThreadId, ["runs"])
                        .pipe(
                          Effect.map(({ runs }) =>
                            runs.some(
                              (later) =>
                                later.ordinal > sourceRun.ordinal &&
                                later.providerThreadId === sourceProviderThread.id &&
                                later.status !== "rolled_back" &&
                                (later.startedAt !== null || isActiveRun(later)),
                            ),
                          ),
                          Effect.orElseSucceed(() => true),
                        ),
                sourceProviderThread,
                sourceRunHasAssistantMessage: projectionStore
                  .getThreadRecords(nativeForkTransfer.sourceThreadId, ["messages"], {
                    messageRunIds: [sourceRun.id],
                    messageRoles: ["assistant"],
                    recentMessageLimit: 1,
                  })
                  .pipe(
                    Effect.map(({ messages }) => messages.length > 0),
                    Effect.orElseSucceed(() => true),
                  ),
                readEarlierTurn: Effect.fn("ProviderTurnStartService.readEarlierTurn")(
                  function* (turn) {
                    const { attempts } = yield* projectionStore.getThreadRecords(
                      nativeForkTransfer.sourceThreadId,
                      ["attempts"],
                      { attemptIds: turn.runAttemptId === null ? [] : [turn.runAttemptId] },
                    );
                    const earlierRunId = attempts[0]?.runId;
                    if (earlierRunId === undefined) return { messages: [], previous: undefined };
                    const { messages, providerTurns } = yield* projectionStore.getThreadRecords(
                      nativeForkTransfer.sourceThreadId,
                      ["messages", "providerTurns"],
                      {
                        messageRunIds: [earlierRunId],
                        forkSource: {
                          point: { type: "run", runId: earlierRunId },
                          withEarlierTurn: true,
                        },
                      },
                    );
                    return {
                      messages,
                      previous: providerTurns.findLast(({ ordinal }) => ordinal < turn.ordinal),
                    };
                  },
                  Effect.orElseSucceed(() => ({ messages: [], previous: undefined })),
                ),
                sourceProviderTurns: sourceProjection.providerTurns,
                targetThreadId: projection.thread.id,
                modelSelection: run.modelSelection,
                runtimePolicy: resolvedRuntimePolicy,
                ...(sourceProviderTurn === undefined
                  ? {}
                  : { providerTurnId: sourceProviderTurn.id }),
                ...(sourceMessage === undefined ? {} : { message: sourceMessage }),
              }),
            );
            if (Option.isNone(settledFork)) return NATIVE_FORK_PENDING;
            const forked = settledFork.value;
            if (forked._tag === "Success") return forked.success;
            if (input.willRetry === true) return yield* forked.failure;
            if (!(yield* isCurrentAttemptInStatus("starting"))) return undefined;
            // Retries are spent (e.g. the source's native session is gone): start fresh with portable history.
            yield* Effect.logWarning("Starting a native fork in a fresh native session", {
              driver: session.driver,
              providerThreadId: providerThread.id,
              sourceProviderThreadId: sourceProviderThread.id,
              runId,
              errorTag: forked.failure._tag,
            });
            nativeForkFailure = makeProviderFailure({
              cause: forked.failure,
              message: startFailureMessage(forked.failure),
              class: "provider_error",
            }).message;
          }
          const nativeForkFailed = nativeForkFailure !== undefined;
          const history = yield* ContextHandoffService.readForkHistoryItems(
            projectionStore,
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
              history,
              history.items,
            ),
            strategy: "full_thread_summary",
            items: history.items,
            runs: history.runs,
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
                    yield* forkFallbackNotice(
                      {
                        title: "Native fork failed",
                        message: `Could not fork the source conversation natively (${nativeForkFailure}). Started a fresh session with its history.`,
                      },
                      createdAt,
                    ),
                  ]),
            ],
          });
          return loaded;
        }
        if (providerThread.nativeThreadRef === null) {
          const liveFork = yield* forkLiveSource;
          if (liveFork !== undefined) return liveFork;
          const rewoundPastLostSession =
            canRewindNatively &&
            nativeSessionMissesKeptTurns(projection, providerThread, run, {
              canRewindNatively,
              allowPendingFreshSession: true,
            });
          // Pass the stored provider row for adoption; adapter-minted duplicates make activeProviderThreadId flap.
          const loaded = yield* loadFromProvider(
            session.ensureThread({
              threadId: projection.thread.id,
              title: projection.thread.title,
              modelSelection: run.modelSelection,
              runtimePolicy: resolvedRuntimePolicy,
              providerSessionId,
              existingProviderThread: providerThread,
              // A failed or dropped live fork may have left the adapter's session half-switched.
              ...(rewoundPastLostSession || nativeFork.isFor(session)
                ? { forceNewNativeThread: true }
                : {}),
            }),
          );
          if (loaded === undefined) return undefined;
          // A rewind that keeps no native turns clears nativeThreadRef; replay kept turns into the fresh session.
          const nativeSessionLacksKeptTurns =
            rewoundHandoff === undefined &&
            // A truncating provider can return the fresh session under a row id of its own.
            (canRewindNatively
              ? rewoundPastLostSession
              : nativeSessionMissesKeptTurns(projection, loaded, run, { canRewindNatively }));
          if (nativeSessionLacksKeptTurns) {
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
          }
          return loaded;
        }
        const uncertainDelivery = projection.contextHandoffs.some(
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
        // A rewind can leave a native session that holds none of the kept turns.
        const nativeSessionLacksKeptTurns =
          rewoundHandoff === undefined &&
          nativeSessionMissesKeptTurns(projection, providerThread, run, { canRewindNatively });
        // Dispatch prepares no import handoff for a session import: its history is in the native session.
        const importedNativeSession =
          projection.thread.historyOrigin === "v1_import" &&
          !hasDeliveredTurn &&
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
                hasDeliveredHistory:
                  keepsDeliveredTurn(projection) || keepsDeliveredTurn(yield* fullTurnRecords),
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
            handoffs: [...handoffs, ...resumedRetryHandoff.handoffs],
            providerThread: { ...resumed.success, id: providerThread.id },
            budget: context.budget,
            deferInline,
            alreadyDeliveredItemIds: context.deliveredItemIds,
            persist: () => Effect.void,
          }).pipe(
            Effect.as(true),
            Effect.catchTags({ ContextHandoffBudgetError: () => Effect.succeed(false) }),
          );
          if (fits) return resumed.success;
          const freshThread = { ...resumed.success, nativeThreadRef: null };
          const freshContext = handoffContextForThread(freshThread);
          const handoff = rewoundHandoff ?? (yield* recoveryHandoff)?.handoff;
          const fitsFresh = yield* deliverContextHandoffs({
            handoffs: withRecoveryHandoff(handoff),
            providerThread: freshThread,
            budget: freshContext.budget,
            alreadyDeliveredItemIds: freshContext.deliveredItemIds,
            persist: () => Effect.void,
          }).pipe(
            Effect.as(true),
            Effect.catchTags({ ContextHandoffBudgetError: () => Effect.succeed(false) }),
          );
          if (!fitsFresh) return resumed.success;
          if (yield* hasPendingWork(resumed.success)) return yield* failForPendingWork;
        }
        resumedHandoffContext = undefined;
        resumedRetryHandoff = undefined;
        if (!(yield* isCurrentAttemptInStatus("starting"))) return undefined;
        // Another client is still writing to the native thread, the provider may have resumed it
        // without answering, or it is an import with nothing to carry over. A fresh session would
        // split the conversation.
        if (
          resumed._tag === "Failure" &&
          (resumed.failure._tag === "ProviderAdapterThreadInUseError" ||
            requireExistingSession ||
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
      if (loadedProviderThread === NATIVE_FORK_PENDING) {
        // The repeated start captures the same baseline; never let the two write at once.
        yield* baseline;
        return NATIVE_FORK_PENDING;
      }
      if (!(yield* isCurrentAttemptInStatus("starting"))) {
        return;
      }
      const now = yield* DateTime.now;
      const handoffContext = resumedHandoffContext ?? handoffContextForThread(loadedProviderThread);
      const { sameNativeThread, handoffUsage, deliveredItemIds, acceptedAttempts, budget } =
        handoffContext;
      const retryHandoff = resumedRetryHandoff ?? (yield* prepareRetryHandoff(handoffContext));
      // A provider switch hands history over as text only, so files from a request another
      // provider thread never answered (e.g. a voice note that hit a usage limit) ride on this
      // prompt.
      const deliveryRuns = effectiveHandoffs.length === 0 ? [] : yield* handoffRuns;
      const switched = effectiveHandoffs.flatMap((handoff) => {
        if (
          handoff.threadId !== projection.thread.id ||
          handoff.toProviderThreadId !== providerThread.id
        )
          return [];
        // Merge-back ranges number another thread's runs, so only this thread's provider
        // threads count. The destination's own answers still end what is owed.
        const covered = deliveryRuns.filter(
          (source) =>
            source.ordinal >= handoff.coveredRunOrdinals.from &&
            source.ordinal <= handoff.coveredRunOrdinals.to &&
            source.ordinal < run.ordinal &&
            source.providerThreadId !== null &&
            (source.providerThreadId === providerThread.id ||
              handoff.fromProviderThreadIds.includes(source.providerThreadId)),
        );
        const missed = covered.filter(
          (source) =>
            source.providerThreadId !== providerThread.id &&
            (source.status === "failed" || source.status === "interrupted"),
        );
        const [firstMissed] = missed;
        if (firstMissed === undefined) return [];
        const answers = covered.filter(
          (source) =>
            source.status === "completed" &&
            source.ordinal > firstMissed.ordinal &&
            !deferringMessageIds.has(source.userMessageId),
        );
        return [{ missed, answers }];
      });
      // A wake-up before the switch answered nothing either, and turn start did not load it.
      const switchedWakeUps = yield* projectionStore.getProviderWakeUpIds(
        input.threadId,
        switched.flatMap(({ answers }) => answers.map((source) => source.userMessageId)),
      );
      const unansweredRunIds = new Set(
        switched.flatMap(({ missed, answers }) => {
          const lastAnswered = Math.max(
            0,
            ...answers
              .filter((source) => !switchedWakeUps.has(source.userMessageId))
              .map((source) => source.ordinal),
          );
          return missed
            .filter((source) => source.ordinal > lastAnswered)
            .map((source) => source.id);
        }),
      );
      const handedOffAttachments =
        unansweredRunIds.size === 0
          ? []
          : (yield* projectionStore.getTurnStartHistory(input.threadId, [...unansweredRunIds]))
              .filter(
                (item) =>
                  item.type === "user_message" &&
                  item.runId !== null &&
                  unansweredRunIds.has(item.runId),
              )
              .flatMap((item) => (item.type === "user_message" ? item.attachments : []));
      const pendingAttachments = (retry: typeof retryHandoff) =>
        [...retry.attachments, ...handedOffAttachments].filter(
          (attachment, index, all) =>
            all.findIndex((other) => other.id === attachment.id) === index,
        );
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
      // A native resume sends no text, so it cannot tell a captain what it has yet to hear.
      const resumesUntold =
        manualResume &&
        projection.thread.captain != null &&
        (untoldMoves.length > 0 || brief !== "");
      const carriesPendingContext =
        resumesUntold ||
        effectiveHandoffs.length > 0 ||
        retryHandoff.handoffs.length > 0 ||
        pendingAttachments(retryHandoff).length > 0 ||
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
      const { rollbackKeptBackgroundWork: _superseded, ...currentProviderThread } =
        loadedProviderThread;
      const runningProviderThread: OrchestrationV2ProviderThread = {
        ...currentProviderThread,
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
        forkedFrom:
          portableForkFallback !== undefined
            ? null
            : providerThread.forkedFrom?.runAttemptId === undefined
              ? providerThread.forkedFrom
              : // Only the first start may fork live.
                forkedLiveSource
                ? { providerThreadId: providerThread.forkedFrom.providerThreadId }
                : null,
        status: "active",
        createdAt: providerThread.createdAt,
        updatedAt: now,
      };
      // A side chat opened before its parent finished a turn, in the session this start created.
      const startsFromSummaryOnly =
        sideChatHandoff !== undefined &&
        providerThread.nativeThreadRef === null &&
        !forkedLiveSource &&
        projection.contextTransfers.some(
          (transfer) =>
            transfer.id === sideChatHandoff.transferId && transfer.sourcePoint.runId === undefined,
        );
      const runningRun: OrchestrationV2Run = {
        ...run,
        // A summary with nothing left to send was dropped above.
        ...(rewoundHandoff !== undefined &&
        effectiveHandoffs.some((handoff) => handoff.id === rewoundHandoff.id)
          ? { contextHandoffId: rewoundHandoff.id }
          : {}),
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
        ...(startsFromSummaryOnly
          ? [
              yield* forkFallbackNotice(
                {
                  title: "Side chat started from a summary",
                  message:
                    "The main thread's conversation could not be copied, so this side chat started with only a summary of it. Earlier tool results may be missing.",
                },
                now,
              ),
            ]
          : []),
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
          // The thread can have moved to a captain since this start read its run.
          payload: Struct.omit(runningRun, ["delegatedTaskId"]),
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
      const moveHandoff = Effect.fnUntraced(function* (handoff: OrchestrationV2ContextHandoff) {
        const isSwitch = handoff.id === switchHandoff?.id;
        const moved: OrchestrationV2DomainEvent[] = [];
        const prior = yield* projectionStore.getTurnItem({
          threadId,
          itemId: idAllocator.derive.runSignalTurnItem({
            runId: handoff.targetRunId,
            signal: isSwitch ? `context-handoff:${handoff.id}` : "resume-fallback-handoff",
          }),
        });
        const saved =
          prior?.type === "handoff" && prior.contextHandoffId === handoff.id ? prior : undefined;
        if (
          isSwitch ? saved !== undefined : yield* hadConversation(handoff.coveredRunOrdinals.to)
        ) {
          const prompt = projection.turnItems.find(
            (item) => item.type === "user_message" && item.messageId === message.id,
          );
          // Older dividers could name a discarded run. The summary predates any deferred commands.
          const source = isSwitch
            ? undefined
            : deliveryRuns.findLast(
                (candidate) =>
                  candidate.providerThreadId === providerThread.id &&
                  candidate.ordinal <= handoff.coveredRunOrdinals.to &&
                  candidate.status !== "rolled_back" &&
                  candidate.startedAt !== null,
              );
          // A start stopped before its session was saved never stored a divider.
          const divider = saved ?? (yield* recoveryDivider(handoff, source));
          const items: OrchestrationV2TurnItem[] = [
            {
              ...divider,
              ...(source && { fromModelSelections: [source.modelSelection] }),
              summary: handoff.summaryText,
              runId,
              nodeId: rootNode.id,
              providerThreadId: providerThread.id,
              toProviderThreadId: providerThread.id,
              toModel: run.modelSelection.model,
              ordinal: yield* turnItemPositions.allocate({
                threadId,
                turnItemId: divider.id,
                runId,
                runOrdinal: run.ordinal,
                placement: "run_start",
              }),
              updatedAt: now,
            },
          ];
          if (prompt?.type === "user_message" && prompt.modelSwitch !== undefined) {
            const { modelSwitch, ...userItem } = prompt;
            const { from, to } = modelSwitch;
            const [fromOptions, toOptions] = [from, to].map(({ options }) =>
              options?.filter(
                ({ id, value }) => id !== "variant" || value !== DEFAULT_VARIANT_CHOICE_ID,
              ),
            );
            if (
              from.model !== to.model &&
              (isSwitch ||
                (source?.modelSelection.model === from.model &&
                  modelSelectionsEqual(
                    { ...from, model: to.model, options: fromOptions ?? [] },
                    { ...to, options: toOptions ?? [] },
                  )))
            ) {
              items.push(userItem);
            }
          }
          for (const item of items) {
            moved.push({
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
        return moved;
      });
      if (rewoundHandoff !== undefined && rewoundHandoff === switchHandoff) {
        events.push(...(yield* moveHandoff(rewoundHandoff)));
      }
      const runningWrite = yield* eventSink.writeIfRunCurrent({
        threadId: projection.thread.id,
        runId: run.id,
        activeAttemptId: attempt.id,
        expectedStatus: "starting",
        loadedFromBackgroundTasks: providerThread.pendingBackgroundTasks ?? [],
        events,
      });
      if (!runningWrite.committed) {
        return;
      }
      // The write merged in what an older run stored since this run read the thread.
      const [pendingBackgroundTasks] = runningWrite.storedEvents.flatMap(({ event }) =>
        event.type === "provider-thread.updated" ? [event.payload.pendingBackgroundTasks] : [],
      );
      // Delegated (app_owned) children run their own runs; getTurnStartContext selects only routable provider-native routes.
      const { routableSubagents } = projection;
      const persistHandoff = Effect.fn("ProviderTurnStartService.persist")(function* (
        handoff: OrchestrationV2ContextHandoff,
        firstWrite = false,
      ) {
        const updatedAt = yield* DateTime.now;
        const { history: _history, ...record } = handoff;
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
              payload: firstWrite
                ? { ...handoff, updatedAt }
                : { ...record, summaryText: "", bodyOmitted: true, updatedAt },
            },
            ...(handoff.id === deferredRewoundHandoff?.id &&
            handoff.id !== switchHandoff?.id &&
            recoveryTurnItem === undefined &&
            (handoff.delivery?.status === "inline" || handoff.delivery?.status === "injected")
              ? yield* moveHandoff(handoff)
              : []),
          ],
        });
      });
      const isCachedCommand = Effect.fnUntraced(function* (name: string) {
        if (Option.isNone(providerRegistry)) return false;
        const provider = (yield* providerRegistry.value.getProviders).find(
          (candidate) => candidate.instanceId === run.providerInstanceId,
        );
        const workspace = provider?.workspaceSnapshots?.find(
          (snapshot) => snapshot.cwd === resolvedRuntimePolicy.cwd,
        );
        const commands = workspace?.slashCommands ?? provider?.slashCommands ?? [];
        return commands.some((command) => command.name === name);
      });
      let inlineDeliveredHandoffs: ReadonlyArray<OrchestrationV2ContextHandoff> = [];
      let promptDroppedOnTerminal = false;
      const inlineDeliveryLock = yield* Semaphore.make(1);
      // A turn recovered in a fresh native session delivers to that session instead.
      let deliveryTarget = {
        providerThread: runningProviderThread,
        budget,
        deliveredItemIds,
        retryHandoff,
      };
      const startWithHandoffs = Effect.fn("ProviderTurnStartService.startWithHandoffs")(
        function* (turnInput: Parameters<typeof session.startTurn>[0], compact = false) {
          const { providerThread: targetThread, retryHandoff } = deliveryTarget;
          const retryHandoffIds = new Set(retryHandoff.handoffs.map((handoff) => handoff.id));
          // Delivery is what first stores a retry handoff or a rebuilt summary; every other one is already stored.
          const unstoredHandoffIds = new Set(retryHandoffIds);
          for (const handoff of staleHandoffs) unstoredHandoffIds.add(handoff.id);
          const delivery = yield* deliverContextHandoffs({
            handoffs: [...effectiveHandoffs, ...retryHandoff.handoffs],
            deferInline: compact || deferInline,
            providerThread: targetThread,
            runId: run.id,
            budget: deliveryTarget.budget,
            alreadyDeliveredItemIds: deliveryTarget.deliveredItemIds,
            // Injected history would settle the handoff without the files that wait for a prompt.
            ...(session.injectHistory === undefined || (deferInline && !slashCommand)
              ? {}
              : {
                  inject: (history: ProviderAdapter.ProviderAdapterHistoricalContext) =>
                    session.injectHistory!({
                      providerThread: targetThread,
                      ...history,
                    }),
                }),
            persist: (handoff) =>
              persistHandoff(handoff, unstoredHandoffIds.has(handoff.id)).pipe(
                Effect.tap(() => Effect.sync(() => unstoredHandoffIds.delete(handoff.id))),
              ),
          });
          if (!(yield* isCurrentAttemptInStatus("running"))) return;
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
            activeSideChatHandoff !== undefined && (compact || deferInline);
          // Like history, the side chat context waits for a turn that sends a prompt.
          const sideChatContext =
            activeSideChatHandoff === undefined || deferSideChatContext
              ? ""
              : activeSideChatHandoff.summaryText;
          // Record inline handoffs before startTurn so an immediate dropped terminal can restore them.
          inlineDeliveredHandoffs = [
            ...delivery.inlineHandoffs.map((handoff) =>
              retryHandoffIds.has(handoff.id)
                ? { ...handoff, status: "superseded" as const }
                : handoff,
            ),
            ...(pendingSideChatHandoff === undefined ? [] : [pendingSideChatHandoff]),
          ];
          // A session replaced on the way here has not heard the brief that the lost one had.
          const lostBrief = compact || brief !== "" ? "" : briefFor(targetThread);
          const context = [delivery.context, sideChatContext, turnContext, lostBrief]
            .filter((part) => part !== "")
            .join("\n\n");
          const { restartContinuationOfRunId: _resumedRunId, ...promptedInput } = turnInput;
          const startInput = noteContinuation ? promptedInput : turnInput;
          const { resume: _resume, ...contextInput } = startInput;
          const { message: resumeMessage, resume: _resumeIntent, ...resumeInput } = startInput;
          const missedAttachments =
            compact || deferInline
              ? []
              : pendingAttachments(retryHandoff).filter(
                  (missed) =>
                    !turnInput.message.attachments.some((current) => current.id === missed.id),
                );
          // Like pending history, pending images need a prompt; native resume carries none.
          const prompted = resumesUntold || context !== "" || missedAttachments.length > 0;
          // A resume that must be prompted still needs a request, or the agent has nothing to do.
          // A resume has no text of its own; any other start may have steers joined to it.
          const ownText = turnInput.resume ? userText : turnInput.message.text;
          const requestText =
            turnInput.resume && prompted && ownText === "" ? RESUME_PROMPT : ownText;
          const text = slashCommand ? ownText : withInlineContext(context, requestText);
          let ranBareCommand = false;
          // A command may ignore its arguments, so anything added to the user's words (a file, a
          // joined steer, context) needs the full prompt.
          const commandName =
            prompted &&
            !turnInput.resume &&
            !compact &&
            turnInput.message.attachments.length === 0 &&
            ownText === providerMessage.text
              ? groupedCommandName(ownText)
              : undefined;
          // The cached list only spares a path the adapter's live lookup, which has the final say.
          const bareCommand =
            commandName !== undefined && (yield* isCachedCommand(commandName))
              ? {
                  text: ownText,
                  onSend: Effect.sync(() => {
                    ranBareCommand = true;
                    inlineDeliveredHandoffs =
                      pendingSideChatHandoff === undefined ? [] : [pendingSideChatHandoff];
                  }),
                }
              : undefined;
          let offerRecorded = false;
          const onPromptOffer = Effect.suspend(() => {
            // An adapter can send the same prompt again, also after its delivery was recorded.
            if (offerRecorded) return Effect.void;
            return inlineDeliveryLock.withPermits(1)(
              Effect.suspend(() => (promptDroppedOnTerminal ? Effect.void : delivery.offered)).pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    offerRecorded = true;
                  }),
                ),
                // Sent without this mark, a lost acceptance would send the history twice.
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterTurnStartError({
                      driver: session.driver,
                      threadId: projection.thread.id,
                      providerThreadId: targetThread.id,
                      runId: run.id,
                      cause,
                      refusedBeforePrompt: true,
                    }),
                ),
              ),
            );
          });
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
                      : { attachments: [...missedAttachments, ...turnInput.message.attachments] }),
                  },
                  ...(text === ownText
                    ? {}
                    : { inlineContextLength: text.length - ownText.length }),
                  ...(delivery.inlineHandoffs.length === 0 ? {} : { onPromptOffer }),
                  ...(bareCommand === undefined ? {} : { bareCommand }),
                });
          yield* operation.pipe(
            // Clear pending handoff markers for refused prompts so the next turn retains the native session.
            Effect.tapError((error) =>
              refusedBeforePrompt(error) || nativeSessionLoadFailed(error)
                ? Effect.all(
                    [
                      delivery.unsent,
                      ...(redeliveredSideChatHandoff === undefined
                        ? []
                        : [persistHandoff(redeliveredSideChatHandoff)]),
                    ],
                    { discard: true },
                  ).pipe(
                    Effect.catchCause(() =>
                      Effect.logWarning("Failed to restore unsent context handoffs", {
                        runId: run.id,
                      }),
                    ),
                  )
                : Effect.void,
            ),
          );
          // Serialize acceptance writes against dropped-terminal restoration so neither overwrites the other.
          yield* inlineDeliveryLock.withPermits(1)(
            Effect.gen(function* () {
              if (promptDroppedOnTerminal) return;
              // After provider acceptance, failed delivery bookkeeping must not stop live ingestion.
              const nativeThreadId = targetThread.nativeThreadRef?.nativeId;
              yield* Effect.forEach(
                [
                  ...(ranBareCommand ? [] : [delivery.delivered]),
                  ...((deferSideChatContext || ranBareCommand) &&
                  redeliveredSideChatHandoff !== undefined
                    ? [persistHandoff(redeliveredSideChatHandoff)]
                    : sideChatContext === "" ||
                        ranBareCommand ||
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
            requireExistingSession ||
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
            replacement.nativeThreadRef.nativeId === runningProviderThread.nativeThreadRef?.nativeId
          )
            return undefined;
          const freshContext = handoffContextForThread(replacement);
          const { nativeMetadata: _lostMetadata, ...running } = turnInput.providerThread;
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
          recoveryTurnItem = turnItem;
          effectiveHandoffs = withRecoveryHandoff(handoff);
          deliveryTarget = {
            providerThread: recoveredThread,
            budget: freshContext.budget,
            deliveredItemIds: freshContext.deliveredItemIds,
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
      const deliverySession = carriesPendingContext
        ? makeDeliverySession(session, startWithHandoffs)
        : session;
      const recordTold = markMovesTold(projectionStore, providerMessage, untoldMoves).pipe(
        Effect.flatMap((events) =>
          events.length === 0 ? Effect.void : eventSink.write({ events }),
        ),
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not record what a captain was told", { threadId, cause }),
        ),
      );
      // Read last, so a steer edited or cancelled during startup is not sent as it was.
      const alone = { steers: [], promptText: userText, attachments: promptAttachments };
      const prompt =
        attempt.reason === "initial" &&
        !manualResume &&
        run.outputSchema === undefined &&
        run.restartContinuationOfRunId === undefined
          ? yield* joinWaitingSteers({
              run,
              providerMessage,
              promptText: userText,
              attachments: promptAttachments,
              session,
            }).pipe(
              Effect.provideService(ProjectionStore.ProjectionStoreV2, projectionStore),
              // The run is already running; left queued, they are steered in once its turn starts.
              Effect.orElseSucceed(() => alone),
            )
          : alone;
      const launch = runExecution.startRootRun({
        commandId: CommandId.make(`command:effect:provider-turn.start:${run.id}`),
        appThread: projection.thread,
        providerSessionId,
        session: deliverySession,
        run: runningRun,
        rootNode: runningRootNode,
        checkpointScope,
        providerThread: { ...runningProviderThread, pendingBackgroundTasks },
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
        ...(!pendingBackgroundTasks?.length
          ? {}
          : {
              loadPendingBackgroundTasks: () =>
                runControls.loadPendingBackgroundTasks(pendingBackgroundTasks),
            }),
        relatedThreadIds: routableSubagents.flatMap((subagent) =>
          subagent.childThreadId === null ? [] : [subagent.childThreadId],
        ),
        relatedProviderThreadIds: routableSubagents.flatMap((subagent) =>
          subagent.providerThreadId === null ? [] : [subagent.providerThreadId],
        ),
        providerTurnOrdinal: nextProviderTurnOrdinal(projection, providerThread.id, attempt.id),
        resume: manualResume && unsentResumeMessage === undefined,
        nativeThreadHasTurns:
          acceptedAttempts.some(
            (source) =>
              source.nativeThreadId !== undefined &&
              source.nativeThreadId === loadedProviderThread.nativeThreadRef?.nativeId,
          ) ||
          (acceptedAttempts.length > 0 &&
            sameNativeThread &&
            !acceptedAttempts.some((source) => source.nativeThreadId !== undefined)),
        readLatestProviderTurnOrdinal: runControls.readLatestProviderTurnOrdinal,
        shouldStartProviderTurn: runControls.shouldStartProviderTurn,
        shouldFinalizeRun: runControls.shouldFinalizeRun,
        hasUnpairedRunInterruptRequest: runControls.hasUnpairedRunInterruptRequest,
        loadRunInterruptReason: runControls.loadRunInterruptReason,
        hasUnacceptedRequest: runControls.hasUnacceptedRequest,
        hasWorkspaceMoved: runControls.hasWorkspaceMoved,
        loadWorktreeHandoffTool: runControls.loadWorktreeHandoffTool,
        loadDroppedInlineHandoffs: () =>
          inlineDeliveryLock.withPermits(1)(
            Effect.sync(() => {
              promptDroppedOnTerminal = true;
              return inlineDeliveredHandoffs;
            }),
          ),
        loadUnsettledWork: runControls.loadUnsettledWork,
        loadOpenStreamedSteps: runControls.loadOpenStreamedSteps,
        ...(prompt.steers.length === 0 && untoldMoves.length === 0
          ? {}
          : {
              onPromptAccepted: Effect.andThen(
                prompt.steers.length === 0 ? Effect.void : settleJoinedSteers(run, prompt.steers),
                recordTold,
              ),
            }),
        message: {
          messageId: message.id,
          text: prompt.promptText,
          attachments: prompt.attachments,
          ...(carriedSteerMessageIds.length === 0 ? {} : { carriedSteerMessageIds }),
          createdBy: message.createdBy,
          creationSource: message.creationSource,
          ...(message.scheduledTaskId === undefined
            ? {}
            : { scheduledTaskId: message.scheduledTaskId }),
          ...(message.senderThreadId === undefined
            ? {}
            : { senderThreadId: message.senderThreadId }),
        },
        modelSelection: run.modelSelection,
        runtimePolicy: resolvedRuntimePolicy,
      });
      return launch.pipe(
        Effect.ensuring(
          Effect.sync(() => {
            // Provider startup and its one native-session retry are done. Event consumers
            // can outlive the turn and only need the handoffs that were actually offered.
            projection = { ...projection, contextHandoffs: [] };
          }),
        ),
      );
    });

    const sharedCheckoutRoots = Effect.fn("ProviderTurnStartService.sharedCheckoutRoots")(
      function* (project: ProjectStore.ProjectRow, policyPaths: ReadonlyArray<string>) {
        // The stored list only predicts which leases to take. Under them, start resolves
        // the live workspace and retries with any new paths before it writes anything.
        const paths = new Set([project.workspaceRoot, ...policyPaths]);
        for (const folder of project.trackedFolders) {
          if (!folder.discovered) paths.add(folder.path);
        }
        const roots = yield* Effect.forEach(
          paths,
          (folder) => {
            const cwd = path.resolve(folder);
            return gitWorkflow.repositoryRoot(cwd).pipe(
              Effect.orElseSucceed(() => null),
              Effect.map((root) => root ?? cwd),
            );
          },
          { concurrency: 8 },
        );
        // Discovered folders are repository roots. Don't run Git in a possibly stale path.
        for (const folder of project.trackedFolders) {
          if (paths.has(folder.path)) continue;
          paths.add(folder.path);
          roots.push(folder.path);
        }
        return { paths, roots };
      },
    );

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
          let { thread } = yield* projectionStore.getThreadRecords(input.threadId, []);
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
              captureStartingRun(run);
              admission = yield* launches.acquire(
                run.providerInstanceId,
                thread.delegatedFrom?.threadId ?? thread.lineage.parentThreadId ?? thread.id,
                run.activeAttemptId,
                {
                  ...input.launchSlot,
                  cwd: runtimePolicy
                    .resolve({
                      thread,
                      modelSelection: run.modelSelection,
                      includeWorkspace: false,
                    })
                    .pipe(
                      Effect.map((policy) => policy.cwd),
                      Effect.orElseSucceed(() => null),
                    ),
                },
                run.modelSelection.model,
                thread.worktreePath === null ? undefined : path.resolve(thread.worktreePath),
              );
            }
          }
          const admissionValid = admission?.valid;
          let policyPaths: ReadonlyArray<string> = [];
          const nativeFork = yield* makeNativeFork(providerSessions.holdForTurnStart);
          const withLease = Effect.gen(function* () {
            const project =
              thread.worktreePath === null
                ? yield* projects
                    .get(thread.projectId, { includeDeleted: true })
                    .pipe(Effect.map(Option.getOrUndefined))
                : undefined;
            const cwd = thread.worktreePath ?? project?.workspaceRoot;
            const shared = project ? yield* sharedCheckoutRoots(project, policyPaths) : undefined;
            const startAttempt = start(
              input,
              captureStartingRun,
              admissionValid,
              shared?.paths,
              nativeFork,
            );
            // These outcomes change what a start reads, so it starts again. Each repeat settles a
            // stopped turn, follows an earlier turn's reported end or uses up a prepared
            // compaction, so the thread's turns bound it.
            const startSettled = Effect.gen(function* () {
              let started = yield* startAttempt;
              while (started === EARLIER_TURN_ENDED || started === CUT_TURN_SETTLED) {
                started = yield* startAttempt;
              }
              return started;
            });
            if (cwd === undefined) return yield* startSettled;
            const resolvedCwd = path.resolve(cwd);
            return yield* withTurnStartReservation(
              fileSystem,
              path,
              resolvedCwd,
              withTurnStartLeases(shared?.roots ?? [resolvedCwd], startSettled),
            );
          });
          // Keep the checkout's queue position across setup, without holding the git lease.
          let providerTurn = yield* withLease;
          while (
            providerTurn === RETRY_ADMISSION ||
            providerTurn === NATIVE_FORK_PENDING ||
            (providerTurn && ("retryCheckout" in providerTurn || "worktreeSetup" in providerTurn))
          ) {
            if (providerTurn === RETRY_ADMISSION) {
              if (!admission) return;
              yield* admission.retry;
            } else if (providerTurn === NATIVE_FORK_PENDING) {
              yield* nativeFork.settled;
              thread = (yield* projectionStore.getThreadRecords(input.threadId, [])).thread;
            } else if (providerTurn.retryCheckout !== undefined) {
              thread = providerTurn.retryCheckout.thread;
              // A policy override can name a cwd outside the project. Lease it on retry, but
              // resolve grants again under the new leases in case a folder was removed.
              policyPaths = providerTurn.retryCheckout.policyPaths;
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
          Effect.catchTags({
            DelegateQuotaExceeded: ({ resetAt }) => {
              if (startingRun?.activeAttemptId == null || startingRun.rootNodeId == null)
                return Effect.fail(
                  new ProviderTurnStartRunStateMissingError({ runId: input.runId }),
                );
              return service.failStartingRun({
                threadId: input.threadId,
                runId: input.runId,
                attemptId: startingRun.activeAttemptId,
                rootNodeId: startingRun.rootNodeId,
                resetAt,
              });
            },
          }),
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
    const service: ProviderTurnStartServiceV2Shape = ProviderTurnStartServiceV2.of({
      start: startWithWorkspaceLease,
      failStartingRun: Effect.fn("ProviderTurnStartService.failStartingRun")(
        function* ({
          threadId,
          runId,
          attemptId,
          rootNodeId,
          message,
          resetAt,
          unreleasedProviderThread,
        }) {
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
          const now = yield* DateTime.now;
          const providerThread =
            unreleasedProviderThread === undefined
              ? undefined
              : projection.providerThreads.find(
                  (candidate) => candidate.id === unreleasedProviderThread.id,
                );
          yield* writeBeforeStart({
            run,
            rootNode,
            attempt,
            turnItems: projection.turnItems,
            signal: "provider-turn-start-failure",
            status: "failed",
            now,
            ...(unreleasedProviderThread === undefined || providerThread === undefined
              ? {}
              : {
                  providerThreadUpdate: {
                    ...providerThread,
                    providerInstanceId: unreleasedProviderThread.providerInstanceId,
                    providerSessionId: unreleasedProviderThread.providerSessionId,
                    updatedAt: now,
                  },
                }),
            providerInstanceId: run.providerInstanceId,
            itemProviderThreadId: run.providerThreadId,
            item: {
              type: "error",
              title: "Turn failed to start",
              failure: resetAt
                ? makeProviderFailure({
                    class: "usage_limit",
                    message: `Provider usage limit reached. Try again at ${resetAt}.`,
                    resetAt,
                  })
                : makeProviderFailure({ message: message ?? START_GAVE_UP_MESSAGE }),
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
    return service;
  }),
);
