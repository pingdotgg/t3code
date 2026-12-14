import {
  CommandId,
  NodeId,
  type ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { PROVIDER_SEND_TURN_MAX_INPUT_CHARS } from "@t3tools/contracts/chatAttachment";
import {
  appendAutoRouteRefusal,
  AUTH_REFRESH_FAILED_FAILURE_CODE,
  isCompactionCommandMessage,
  isDeliveredProviderTurn,
  isListedThreadLineage,
  latestProviderTurnForAttempt,
  type OrchestrationV2AppThread,
  isDelegatedAppThread,
  type OrchestrationV2ContextHandoff,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ExecutionNode,
  OrchestrationV2ProviderFailure,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ReviewSubject,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  parseGoalCommand,
  withMessageSenderNote,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { isProviderInstanceBackgroundAllowed } from "@t3tools/contracts/settings";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import { AccountRouting, creditRefusalMessage } from "./AccountRouting.ts";
import { ownedQuotaRoute, readQuotaCoordinatorBrief } from "./autoCoordinatorAccount.ts";
import {
  AutoQuotaFundingUnverified,
  verifyInitializedAutoRoute,
  retryRefusedAutoRun,
} from "./autoQuotaRetry.ts";
import { AutoQuotaRouting } from "./AutoQuotaRouting.ts";
import { McpProviderSessions } from "@t3tools/provider-core/server/McpProviderSessions";

import { classifyCodexManagedError } from "../provider/CodexManagedErrors.ts";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import { AUTH_REFRESH_FAILURE_COOLDOWN_MS } from "@t3tools/shared/usageLimits";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { projectComposerContextForProvider } from "@t3tools/shared/composerContextReferences";
import { expandAssistantCitationsForProvider } from "@t3tools/shared/assistantCitations";
import {
  AwakeSinceWake,
  type AwakeWait,
  timeoutAwakeOrElse,
  watchWait,
} from "@t3tools/shared/AwakeTime";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Deferred from "effect/Deferred";
import * as NodeOS from "node:os";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";
import { STALL_LOG_NOTE } from "../observability/EventLoopMonitor.ts";
import {
  CLAUDE_PROVIDER,
  CLAUDE_QUERY_ENDED_BEFORE_TURN_DETAIL,
} from "./Adapters/ClaudeAdapterV2.ts";
import { familyHookOperation } from "../vcs/familyWorktreeCheckout.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import { windowsRemovalStages } from "../vcs/worktreeRemoval.ts";
import {
  observeWorkspaceStarts,
  withTurnStartReservation,
  withWorkspaceLease,
  workspacePathOverlaps,
} from "../workspace/workspaceLease.ts";
import {
  releasedWorktree,
  releaseReceiptPath,
  rememberWorktreeBackup,
} from "../workspace/worktreeRelease.ts";
import {
  WorktreeOwnershipStore,
  WorktreeReleaseReceiptError,
  getWorkspaceInDatabase,
  releaseDigest,
  setReleaseStageInDatabase,
  type ReleaseStage,
  type WorkspaceState,
} from "../workspace/WorktreeOwnershipStore.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as ProviderAuthService from "../provider/ProviderAuthService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ProviderSkills from "../provider/ProviderSkills.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as WorkspaceGuard from "../workspace/WorkspaceGuardService.ts";
import { WorktreeRecreateError } from "../workspace/WorkspaceGuardService.ts";
import {
  codexWorkspaceRoutingReplyFailure,
  isCodexWorkspaceRoutingFailure,
} from "../provider/CodexWorkspaceRouting.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import { latestRootProviderFailure } from "@t3tools/shared/orchestrationV2ThreadError";
import * as EventSink from "./EventSink.ts";
import * as ProviderUsageAnalytics from "../telemetry/ProviderUsageAnalytics.ts";
import * as ContextHandoffService from "./ContextHandoffService.ts";
import { canForkBusySourceNatively, isActiveRun, typedByPersonInClient } from "./CommandPolicy.ts";
import { contextBoundaryOrdinal, isScheduledFreshRun } from "./contextBoundary.ts";
import { originalDemandId } from "./demandId.ts";
import {
  DEFAULT_HANDOFF_TOKEN_CAP,
  handoffTokenCapConfig,
  handoffBudget,
  attachmentTokenAllowance,
  estimateTextTokens,
  contextUsageForHandoff,
  historicalMessage,
  latestNativeContextUsage,
} from "@t3tools/provider-core/server/handoffBudget";
import {
  deliverContextHandoffs,
  isSlashCommandMessage,
  withInlineContext,
} from "./ContextHandoffDelivery.ts";
import { isProviderCommand, outputInstructions } from "./runOutput.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProjectionStore from "./ProjectionStore.ts";
import { unsentManualContinuationSource } from "@t3tools/shared/orchestrationV2ManualContinuation";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import {
  ContextHandoffBackgroundWorkError,
  isConfirmedPreSendOptionOrModelRejection,
  knownProviderFailureMessage,
  makeProviderFailure,
  promptNotSentFailure,
  providerErrorClass,
  providerFailureDiagnostic,
  providerFailureExplained,
} from "@t3tools/provider-core/server/failure";
import * as RunExecutionService from "./RunExecutionService.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";
import {
  conversationProviderThreadIds,
  isRestartNoteContinuation,
  pendingRestartCancelledBackgroundWork,
  promptBackgroundWorkNote,
  RESTART_RESEND_NOTE,
  restartRetryNotices,
  cohortWasStopped,
  pendingStoppedDelegatedTasks,
  stoppedDelegatedTasksNote,
} from "./RestartBackgroundNote.ts";
import { CONTINUE_PROMPT } from "./RestartContinuation.ts";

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

class WorktreeRecreateBlockedError extends Schema.TaggedError<WorktreeRecreateBlockedError>()(
  "WorktreeRecreateBlockedError",
  { worktreePath: Schema.String, reason: Schema.Literals(["occupied", "removal", "project"]) },
) {
  override get message(): string {
    if (this.reason === "removal")
      return `Worktree removal was interrupted at ${this.worktreePath}. The existing checkout must be inspected before this thread can start.`;
    if (this.reason === "project")
      return `Could not verify the project for the released worktree at ${this.worktreePath}.`;
    return `The released worktree path ${this.worktreePath} is already occupied. Inspect its Git registration and preserve local files before resuming this thread.`;
  }
}

class WorktreeRecreateNoBaseError extends Schema.TaggedError<WorktreeRecreateNoBaseError>()(
  "WorktreeRecreateNoBaseError",
  { worktreePath: Schema.String, branch: Schema.NullOr(Schema.String) },
) {
  override get message(): string {
    return this.branch === null
      ? `Could not recreate the worktree at ${this.worktreePath}: the project workspace has no commit to start it from.`
      : `Could not recreate branch '${this.branch}' at ${this.worktreePath}: the project workspace has no commit to start it from.`;
  }
}

class ReviewCheckoutError extends Schema.TaggedError<ReviewCheckoutError>()("ReviewCheckoutError", {
  required: Schema.String,
  found: Schema.NullOr(Schema.String),
}) {
  override get message(): string {
    const found = this.found === null ? "has no checkout of its own" : `is at ${this.found}`;
    return `This review is pinned to commit ${this.required}, but the reviewer ${found}.`;
  }
}

class ExplicitReviewCheckoutError extends Schema.TaggedError<ExplicitReviewCheckoutError>()(
  "ExplicitReviewCheckoutError",
  { problem: Schema.String },
) {
  override get message(): string {
    return this.problem;
  }
}

class ReadOnlyWorktreeRecoveryError extends Schema.TaggedError<ReadOnlyWorktreeRecoveryError>()(
  "ReadOnlyWorktreeRecoveryError",
  {},
) {
  override get message(): string {
    return "This workspace needs recovery before it can run read-only. With the read-only guest link closed, the owner can send a new message to recover it.";
  }
}

class RecoveredWorktreeSetupError extends Schema.TaggedError<RecoveredWorktreeSetupError>()(
  "RecoveredWorktreeSetupError",
  {
    detail: Schema.String,
    disposition: Schema.optional(Schema.Literals(["retryable", "cancelled"])),
  },
) {
  override get message(): string {
    return this.detail;
  }
}

// A provider that never answers would keep its run starting and hold an effect worker forever.
const PROVIDER_START_STEP_TIMEOUT_MINUTES = 5;
// A resume replays the whole transcript, so a large chat on a loaded host needs longer than a
// small one: 5 minutes plus 1 per MB of history, scaled by the host's load per CPU (a starved
// host replays slower) and doubled after each earlier resume timeout.
const RESUME_TIMEOUT_MINUTES_PER_MB = 1;
const RESUME_TIMEOUT_MAX_MINUTES = 60;
const RESUME_STEP = "resume the conversation";
const RESUME_TIMEOUT_MESSAGE_PREFIX = `The provider did not ${RESUME_STEP} within `;

export const resumeTimeoutMinutes = (input: {
  readonly transcriptBytes: number;
  readonly priorTimeouts: number;
  readonly loadPerCpu: number;
}) =>
  Math.min(
    RESUME_TIMEOUT_MAX_MINUTES,
    Math.floor(
      (PROVIDER_START_STEP_TIMEOUT_MINUTES +
        (input.transcriptBytes / 1_000_000) * RESUME_TIMEOUT_MINUTES_PER_MB) *
        Math.max(1, input.loadPerCpu) *
        2 ** input.priorTimeouts,
    ),
  );

/** One-minute load average per CPU. Tests replace it; Windows reports 0. */
export class HostLoadPerCpu extends Context.Reference<Effect.Effect<number>>(
  "t3/orchestration-v2/HostLoadPerCpu",
  { defaultValue: () => Effect.sync(() => NodeOS.loadavg()[0]! / NodeOS.availableParallelism()) },
) {}

class ProviderStartStepTimeoutError extends Schema.TaggedError<ProviderStartStepTimeoutError>()(
  "ProviderStartStepTimeoutError",
  { step: Schema.String, slept: Schema.Boolean, stalled: Schema.Boolean, minutes: Schema.Number },
) {
  override get message(): string {
    const missed = `The provider did not ${this.step} within ${this.minutes} minutes`;
    if (this.stalled) return `${missed} while the server stalled. ${STALL_LOG_NOTE}`;
    return this.slept ? `${missed} after the computer slept.` : `${missed}.`;
  }
}

const withStartStepTimeout =
  (step: string, minutes: number = PROVIDER_START_STEP_TIMEOUT_MINUTES) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      timeoutAwakeOrElse({
        duration: Duration.minutes(minutes),
        orElse: (wait) =>
          Effect.fail(new ProviderStartStepTimeoutError({ step, ...wait, minutes })),
      }),
    );

export function abandonedProviderTurns(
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

const CUT_TURN_SETTLED = "cut-turn-settled";

/**
 * The previous run's cancelled or interrupted turn when no adapter said whether it kept the
 * request. A Stop settles a cancelled turn as it ends; a restart cancels the turn with no adapter
 * left to tell, and an interrupted turn the adapter only remembered in memory is lost with its session.
 */
function unsettledStoppedProviderTurn(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "providerTurns">,
  run: Pick<OrchestrationV2Run, "ordinal">,
  providerThread: Pick<OrchestrationV2ProviderThread, "id" | "nativeThreadRef">,
) {
  const previous = projection.runs.reduce<OrchestrationV2Run | undefined>(
    (latest, candidate) =>
      candidate.ordinal < run.ordinal &&
      candidate.providerThreadId === providerThread.id &&
      candidate.startedAt !== null &&
      (latest === undefined || candidate.ordinal > latest.ordinal)
        ? candidate
        : latest,
    undefined,
  );
  if (
    (previous?.status !== "cancelled" && previous?.status !== "interrupted") ||
    previous.activeAttemptId === null
  )
    return undefined;
  const turn = projection.providerTurns.findLast(
    (candidate) =>
      candidate.runAttemptId === previous.activeAttemptId &&
      candidate.providerThreadId === providerThread.id,
  );
  const nativeTurnId = turn?.nativeTurnRef?.nativeId;
  if (
    turn === undefined ||
    nativeTurnId == null ||
    (turn.status !== "cancelled" && turn.status !== "interrupted") ||
    turn.promptDropped === true ||
    (turn.nativeThreadRef !== undefined &&
      turn.nativeThreadRef.nativeId !== providerThread.nativeThreadRef?.nativeId)
  )
    return undefined;
  return { run: previous, turn, nativeTurnId };
}

export const isProviderTurnStartError = Schema.is(ProviderTurnStartError);
const isRecoveredWorktreeSetupError = Schema.is(RecoveredWorktreeSetupError);
const isProviderStartStepTimeoutError = Schema.is(ProviderStartStepTimeoutError);
const isProviderAdapterProtocolError = Schema.is(ProviderAdapter.ProviderAdapterProtocolError);
const isProviderAdapterOpenSessionError = Schema.is(
  ProviderAdapter.ProviderAdapterOpenSessionError,
);
const isProviderFailure = Schema.is(OrchestrationV2ProviderFailure);

/** Cap transparent in-run usage-limit retries so a broken fleet never loops. */
const MAX_IN_RUN_USAGE_LIMIT_FAILOVERS = 2;

function usageLimitFailureFromError(error: unknown): OrchestrationV2ProviderFailure | undefined {
  const classified = makeProviderFailure({ cause: error, class: "provider_error" });
  if (classified.class === "usage_limit") {
    return classified;
  }
  const seen = new Set<unknown>();
  for (
    let cause: unknown = error;
    Predicate.isObject(cause) && !seen.has(cause);
    cause = Predicate.hasProperty(cause, "cause") ? cause.cause : undefined
  ) {
    seen.add(cause);
    if (isProviderFailure(cause) && cause.class === "usage_limit") {
      return cause;
    }
    if (
      Predicate.hasProperty(cause, "failure") &&
      isProviderFailure(cause.failure) &&
      cause.failure.class === "usage_limit"
    ) {
      return cause.failure;
    }
  }
  return undefined;
}

// Claude refuses these before it reads the prompt, and no wait changes them: replacing a process
// running background work, unreadable launch arguments or settings, managed settings that would
// override the chat's Ultracode, or unreviewed Consumer Terms.
const CLAUDE_SETUP_REFUSAL_TAGS = [
  "ClaudeBackgroundWorkBlocksQueryReplacementError",
  "ClaudeAppendSystemPromptFileError",
  "ClaudeAppendSystemPromptMissingValueError",
  "ClaudeUltracodeOverriddenError",
  "ClaudeSettingsLaunchArgError",
  "ClaudeProjectConfigRootError",
  "ClaudeSettingsResolveError",
  "ClaudeTermsReviewRequiredError",
] as const;

/** Claude refuses these before it reads the prompt; MCP registration that never answers is one too. */
const PROMPT_REFUSAL_TAGS = [
  ...CLAUDE_SETUP_REFUSAL_TAGS,
  "ClaudeMcpRegistrationTimeoutError",
] as const;

/** Refusals the user has to act on first: a setup, workspace, model or request a retry gets again. */
const SETUP_REFUSAL_TAGS = [
  ...CLAUDE_SETUP_REFUSAL_TAGS,
  "ProviderSetupError",
  "ProviderWorkspaceMissingError",
  "RuntimePolicyAboveCeilingError",
  "RuntimePolicyReadOnlyUnsupportedError",
  "WorktreeRecreateNoBaseError",
  "WorktreeRecreateBlockedError",
  "WorkspaceMissingDiagnostic",
  "WorktreeReleaseReceiptError",
  "AcpModelSelectionError",
  "CursorModelUnavailableError",
  "ContextHandoffBudgetError",
  "ContextHandoffBackgroundWorkError",
  "ReviewAssignmentRefusedError",
] as const;

function causedBy(error: unknown, matches: (cause: object) => boolean): boolean {
  const seen = new Set<unknown>();
  for (let cause = error; Predicate.isObject(cause) && !seen.has(cause); cause = cause.cause) {
    seen.add(cause);
    if (matches(cause)) return true;
  }
  return false;
}

/**
 * The provider refused the start before the prompt reached it, by its own report. A Claude query
 * that ends before the turn attaches (such as a rejected resume point) never received it either.
 */
const refusedBeforePrompt = (error: unknown): boolean =>
  causedBy(
    error,
    (cause) =>
      PROMPT_REFUSAL_TAGS.some((tag) => Predicate.isTagged(cause, tag)) ||
      (ProviderAdapter.isTurnStartError(cause) && cause.refusedBeforePrompt === true) ||
      (ProviderAdapter.isTurnStartError(cause) && cause.beforePrompt === true) ||
      (isProviderAdapterProtocolError(cause) &&
        cause.driver === CLAUDE_PROVIDER &&
        cause.detail === CLAUDE_QUERY_ENDED_BEFORE_TURN_DETAIL),
  );

// A busy machine can hold the worker that reads another account's settings past its deadline even
// after its own retry. That says nothing about the settings, so waiting fixes it.
const isClaudeSettingsTimeout = (cause: object) =>
  Predicate.isTagged(cause, "ClaudeSettingsResolveError") &&
  Predicate.hasProperty(cause, "kind") &&
  cause.kind === "timeout";

// A setup step that failed on the way to its service, such as a lost connection, says so.
const isRetryableSetupError = (cause: object) =>
  Predicate.isTagged(cause, "ProviderSetupError") &&
  Predicate.hasProperty(cause, "retryable") &&
  cause.retryable === true;

/** A sign-in, an account the provider turns away (HTTP 401 or 403), or a setup refusal: no retry fixes it. */
const refusedUntilChanged = (error: unknown): boolean =>
  causedBy(
    error,
    (cause) =>
      (isProviderAdapterOpenSessionError(cause) &&
        (cause.requiresSignIn === true ||
          cause.failure?.code === AUTH_REFRESH_FAILED_FAILURE_CODE)) ||
      (SETUP_REFUSAL_TAGS.some((tag) => Predicate.isTagged(cause, tag)) &&
        !isClaudeSettingsTimeout(cause) &&
        !isRetryableSetupError(cause)) ||
      (Predicate.hasProperty(cause, "status") && (cause.status === 401 || cause.status === 403)),
  );

// Starts fail for a while after a wake, as the network, DNS and sign-ins come back.
const AFTER_WAKE_START_MS = 2 * 60_000;

interface StartWait extends AwakeWait {
  /** The start began within AFTER_WAKE_START_MS of awake time after the machine woke. */
  readonly afterWake: boolean;
}

// Explained, yet what a wake breaks: MCP servers still reconnecting do not register in time.
const isAfterWakeTimeout = (cause: object) =>
  Predicate.isTagged(cause, "ClaudeMcpRegistrationTimeoutError");

const isAcpCatalogUnavailableError = (cause: object) =>
  Predicate.isTagged(cause, "AcpCatalogUnavailableError");

/**
 * The agent never got the message, so a sleep, stall, lost connection or timeout (provider
 * deadlines expire meanwhile) retries it, and so does an unexplained failure right after a wake,
 * unless the provider refused it for a reason only the user can change.
 */
function unstartedTurnFailure(
  error: unknown,
  wait: StartWait | undefined,
  shown?: { readonly message: string; readonly explained: boolean },
): OrchestrationV2ProviderFailure {
  const explained = shown?.explained === true || providerFailureExplained(error);
  const waitingFixes =
    !refusedUntilChanged(error) &&
    (wait?.slept === true ||
      wait?.stalled === true ||
      (wait?.afterWake === true && (!explained || causedBy(error, isAfterWakeTimeout))) ||
      isProviderStartStepTimeoutError(error) ||
      causedBy(error, isClaudeSettingsTimeout) ||
      causedBy(error, isAcpCatalogUnavailableError) ||
      [shown?.message, providerFailureDiagnostic(error)].some(
        (text) => providerErrorClass(text) === "transport_error",
      ));
  return waitingFixes
    ? promptNotSentFailure(shown?.message, error)
    : makeProviderFailure({ cause: error, message: shown?.message, class: "provider_error" });
}

function routingStartFailure(error: unknown, run: OrchestrationV2Run) {
  if (refusedUntilChanged(error)) return;
  const failure = codexWorkspaceRoutingReplyFailure(error);
  if (!isCodexWorkspaceRoutingFailure(failure ?? null)) return failure;
  // A continuation already has native history. A fresh prompt still needs to be sent.
  return run.restartContinuationOfRunId !== undefined || run.manualContinuationOfRunId !== undefined
    ? failure
    : promptNotSentFailure(failure?.message);
}

interface UnstartedRunContext {
  readonly projection: Effect.Success<
    ReturnType<ProjectionStore.ProjectionStoreV2["Service"]["getTurnStartContext"]>
  >;
  readonly run: OrchestrationV2Run;
  readonly attempt: OrchestrationV2RunAttempt | undefined;
  readonly rootNode: OrchestrationV2ExecutionNode | undefined;
}

// The provider may have acted on a request it never answered, so a retry could duplicate it.
const OUTCOME_UNKNOWN_TAGS = ["CodexAppServerUnresponsiveError"] as const;

const outcomeUnknown = (error: unknown): boolean =>
  OUTCOME_UNKNOWN_TAGS.some((tag) => Predicate.isTagged(error, tag)) ||
  (Predicate.hasProperty(error, "cause") && outcomeUnknown(error.cause));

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
    (projection.thread.forkedFrom?.type === "run" && projection.thread.lineage.sideChat !== true) ||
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
  "T3.CodeShip could not start this turn. Send the message again; if it keeps failing, check the server logs.";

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
  }) => Effect.Effect<void, ProviderTurnStartError>;
  /**
   * Continues a running run whose provider process a session host kept alive through a planned
   * update. Fails, writing nothing, when the run or its process cannot be taken over; the caller
   * then ends the process with `abandonAdoption` and recovers the run as after any restart.
   * The process's output stays held until `releaseAdoptedOutput`.
   */
  readonly adopt: (input: {
    readonly threadId: ThreadId;
    readonly runId: RunId;
  }) => Effect.Effect<void, ProviderTurnStartError>;
  /**
   * Lets a taken-over process send its output, once every run it was working on is adopted.
   * True once what its host kept was replayed; false when it was not, or the session is gone.
   */
  readonly releaseAdoptedOutput: (providerSessionId: ProviderSessionId) => Effect.Effect<boolean>;
  /**
   * Ends a session whose takeover failed the way a server shutdown does: its process ends and
   * runs it adopted stay running for restart recovery.
   */
  readonly abandonAdoption: (providerSessionId: ProviderSessionId) => Effect.Effect<void>;
  /** Ends a run still `starting` as failed with the cause; a no-op once it left `starting`. */
  readonly failStartingRun: (input: {
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly attemptId: RunAttemptId;
    readonly rootNodeId: NodeId;
    /** The last start attempt's failure; a provider's error names the reason in the run's error. */
    readonly cause?: unknown;
  }) => Effect.Effect<void, ProviderTurnStartError | ProviderTurnStartRunStateMissingError>;
}

export class ProviderTurnStartServiceV2 extends Context.Service<
  ProviderTurnStartServiceV2,
  ProviderTurnStartServiceV2Shape
>()("t3/orchestration-v2/ProviderTurnStartService/ProviderTurnStartServiceV2") {}

const PREPAID_CREDITS_REFUSED_CODE = "prepaid_credits_not_allowed";

export const layer: Layer.Layer<
  ProviderTurnStartServiceV2,
  never,
  | EventSink.EventSinkV2
  | ContextHandoffService.ContextHandoffServiceV2
  | IdAllocator.IdAllocatorV2
  | FileSystem.FileSystem
  | Path.Path
  | ServerConfig.ServerConfig
  | ServerSettings.ServerSettingsService
  | ProviderSkills.ProviderSkills
  | GitWorkflowService.GitWorkflowService
  | ProjectService.ProjectService
  | ProjectSetupScriptRunner.ProjectSetupScriptRunner
  | WorktreeSetupTracker.WorktreeSetupTracker
  | ProviderAuthService.ProviderAuthService
  | ProjectionStore.ProjectionStoreV2
  | ProviderSessionManager.ProviderSessionManagerV2
  | RunExecutionService.RunExecutionServiceV2
  | RuntimePolicy.RuntimePolicyV2
  | TurnItemPositionStore.TurnItemPositionStoreV2
  | WorkspaceGuard.WorkspaceGuard
  | TerminalManager.TerminalManager
> = Layer.effect(
  ProviderTurnStartServiceV2,
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const turnAnalytics = yield* ProviderUsageAnalytics.ProviderTurnAnalytics;
    const contextHandoffService = yield* ContextHandoffService.ContextHandoffServiceV2;
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const projects = yield* ProjectService.ProjectService;
    const setupScripts = yield* ProjectSetupScriptRunner.ProjectSetupScriptRunner;
    const config = yield* ServerConfig.ServerConfig;
    const ownershipStore = yield* Effect.serviceOption(WorktreeOwnershipStore);
    const getWorkspaceRow = (canonical: string) =>
      Option.isSome(ownershipStore)
        ? ownershipStore.value.getWorkspace(canonical)
        : getWorkspaceInDatabase(config.dbPath, canonical);
    const updateReleaseStage = (input: {
      readonly worktreePath: string;
      readonly state: WorkspaceState;
      readonly releaseStage: ReleaseStage | null;
      readonly requestJson?: string | null | undefined;
      readonly holdReason?: string | null | undefined;
      readonly expectedRequestJson?: string | undefined;
    }) =>
      Option.isSome(ownershipStore)
        ? ownershipStore.value.setReleaseStage(input)
        : setReleaseStageInDatabase(config.dbPath, input);
    const setupTracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
    const serviceScope = yield* Effect.scope;
    const activeSetups = new Map<string, Deferred.Deferred<void, RecoveredWorktreeSetupError>>();
    const providerAuth = yield* ProviderAuthService.ProviderAuthService;
    const providerSkills = yield* ProviderSkills.ProviderSkills;
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
    const planRoutingRecovery = Effect.fn("ProviderTurnStartService.planRoutingRecovery")(
      function* (
        thread: Pick<OrchestrationV2AppThread, "lineage" | "delegatedFrom">,
        run: OrchestrationV2Run,
        failure: OrchestrationV2ProviderFailure,
        now: DateTime.Utc,
      ) {
        if (!isDelegatedAppThread(thread) || !isCodexWorkspaceRoutingFailure(failure)) return;
        const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
        if (settings?.retryThreadsAfterNetworkErrors !== true) return;
        const delays = [60_000, 300_000, 1_500_000];
        let attempt = 1;
        let previousRunId = run.restartContinuationOfRunId;
        while (previousRunId !== undefined && attempt <= delays.length) {
          const prior = yield* projectionStore.getThreadRecords(
            run.threadId,
            ["runs", "turnItems"],
            {
              runIds: [previousRunId],
              turnItemRunIds: [previousRunId],
              turnItemTypes: ["error"],
            },
          );
          const previous = prior.runs[0];
          if (
            previous === undefined ||
            !isCodexWorkspaceRoutingFailure(latestRootProviderFailure(previous, prior.turnItems))
          )
            break;
          attempt++;
          previousRunId = previous.restartContinuationOfRunId;
        }
        const delayMs = delays[attempt - 1];
        if (delayMs === undefined) return;
        yield* Effect.logInfo("orchestration-v2.codex-workspace-routing-recovery", {
          runId: run.id,
          attempt,
          retryDelayMs: delayMs,
          cause: failure.detail ?? failure.code,
        });
        const availableAt = DateTime.add(now, { milliseconds: delayMs });
        const notice = {
          id: idAllocator.derive.runSignalTurnItem({
            runId: run.id,
            signal: "workspace-routing-retry",
          }),
          type: "system_notice",
          threadId: run.threadId,
          runId: run.id,
          nodeId: run.rootNodeId,
          providerThreadId: run.providerThreadId,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: run.ordinal * 100 + 99,
          status: "completed",
          title: "Workspace routing retry scheduled",
          message: `Retrying workspace routing at ${DateTime.formatIso(availableAt)}`,
          startedAt: now,
          completedAt: now,
          updatedAt: now,
        } satisfies OrchestrationV2TurnItem;
        return {
          events: [
            {
              id: yield* idAllocator.allocate.event({ threadId: run.threadId }),
              type: "turn-item.updated",
              threadId: run.threadId,
              runId: run.id,
              ...(run.rootNodeId === null ? {} : { nodeId: run.rootNodeId }),
              providerInstanceId: run.providerInstanceId,
              occurredAt: now,
              payload: notice,
            } satisfies OrchestrationV2DomainEvent,
          ],
          effects: [
            EffectOutbox.restartContinuationEffect({
              commandId: CommandId.make(`command:restart-continuation-retry:${run.id}`),
              threadId: run.threadId,
              sourceRunId: run.id,
              // A routing wait does not consume the process-loss budget.
              processLossCount: 0,
              availableAt,
            }),
          ],
        };
      },
      (effect, _thread, run) =>
        effect.pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Could not read the previous workspace routing failure", {
              runId: run.id,
              cause: cause._tag,
            }).pipe(Effect.as(undefined)),
          ),
        ),
    );
    const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
    const gitWorkflow = yield* GitWorkflowService.GitWorkflowService;
    const terminals = yield* TerminalManager.TerminalManager;
    const runExecution = yield* RunExecutionService.RunExecutionServiceV2;
    const runtimePolicy = yield* RuntimePolicy.RuntimePolicyV2;
    const mcpSessions = yield* Effect.serviceOption(McpProviderSessions);
    const providerRegistry = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
    const providerAdapters = yield* Effect.serviceOption(
      ProviderAdapterRegistry.ProviderAdapterRegistryV2,
    );
    const accountRouting = yield* Effect.serviceOption(AccountRouting);
    const quotaRouting = yield* Effect.serviceOption(AutoQuotaRouting);
    const awakeSinceWake = yield* AwakeSinceWake;
    const MAX_TRACKED_FAILOVER_RUNS = 256;
    interface RunFailoverState {
      readonly triedInstanceIds: Set<ProviderInstanceId>;
      failoverRetries: number;
      initialUsageLimitFailure?: {
        readonly signal: string;
        readonly title: string;
        readonly error: Error;
      };
    }
    const runFailoverStates = new Map<RunId, RunFailoverState>();
    const getRunFailoverState = (
      runId: RunId,
      initialInstanceId: ProviderInstanceId,
    ): RunFailoverState => {
      let state = runFailoverStates.get(runId);
      if (state === undefined) {
        if (runFailoverStates.size >= MAX_TRACKED_FAILOVER_RUNS) {
          const oldestRunId = runFailoverStates.keys().next().value;
          if (oldestRunId !== undefined) runFailoverStates.delete(oldestRunId);
        }
        state = {
          triedInstanceIds: new Set<ProviderInstanceId>([initialInstanceId]),
          failoverRetries: 0,
        };
        runFailoverStates.set(runId, state);
      } else {
        state.triedInstanceIds.add(initialInstanceId);
      }
      return state;
    };

    const settleUnstartedRun = Effect.fn("orchestrationV2.providerTurnStart.settleBeforeStart")(
      function* (
        context: UnstartedRunContext,
        input: {
          readonly signal: string;
          readonly status: "completed" | "failed" | "cancelled";
          readonly now: DateTime.Utc;
          readonly startedAt?: DateTime.Utc;
          readonly providerInstanceId: OrchestrationV2Run["providerInstanceId"];
          readonly itemProviderThreadId: OrchestrationV2Run["providerThreadId"];
          readonly item:
            | Pick<
                Extract<OrchestrationV2TurnItem, { type: "error" }>,
                "type" | "title" | "failure"
              >
            | Pick<
                Extract<OrchestrationV2TurnItem, { type: "command_execution" }>,
                "type" | "title" | "input" | "output" | "exitCode"
              >;
          readonly providerThreadUpdate?: OrchestrationV2ProviderThread;
        },
      ) {
        const { projection, run, attempt, rootNode } = context;
        const { now, status } = input;
        const nodeId = rootNode?.id ?? run.rootNodeId;
        const started = input.startedAt === undefined ? {} : { startedAt: input.startedAt };
        const item: OrchestrationV2TurnItem = {
          id: idAllocator.derive.runSignalTurnItem({ runId: run.id, signal: input.signal }),
          threadId: projection.thread.id,
          runId: run.id,
          nodeId,
          providerThreadId: input.itemProviderThreadId,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal:
            Math.max(
              0,
              ...projection.turnItems
                .filter((candidate) => candidate.runId === run.id)
                .map((candidate) => candidate.ordinal),
            ) + 1,
          status,
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          ...input.item,
        };
        const eventPayloads = [
          { type: "turn-item.updated", payload: item },
          { type: "run.updated", payload: { ...run, status, ...started, completedAt: now } },
          ...(attempt === undefined
            ? []
            : [
                {
                  type: "run-attempt.updated" as const,
                  payload: { ...attempt, status, ...started, completedAt: now },
                },
              ]),
          ...(rootNode === undefined
            ? []
            : [
                {
                  type: "node.updated" as const,
                  payload: { ...rootNode, status, ...started, completedAt: now },
                },
              ]),
          ...(input.providerThreadUpdate === undefined
            ? []
            : [{ type: "provider-thread.updated" as const, payload: input.providerThreadUpdate }]),
        ] as const;
        const events = yield* Effect.forEach(eventPayloads, (event) =>
          Effect.gen(function* () {
            return {
              ...event,
              id: yield* idAllocator.allocate.event(),
              threadId: projection.thread.id,
              runId: run.id,
              ...(nodeId === null ? {} : { nodeId }),
              providerInstanceId: input.providerInstanceId,
              occurredAt: now,
            } satisfies OrchestrationV2DomainEvent;
          }),
        );
        const recovery =
          item.type === "error" && status === "failed"
            ? yield* planRoutingRecovery(projection.thread, run, item.failure, now)
            : undefined;
        const written = yield* eventSink.writeIfRunCurrent({
          threadId: projection.thread.id,
          runId: run.id,
          activeAttemptId: run.activeAttemptId,
          expectedStatus: "starting",
          events: [...events, ...(recovery?.events ?? [])],
          effects: recovery?.effects ?? [],
        });
        // A steering restart that cannot start still ends a run whose earlier turns counted.
        runFailoverStates.delete(run.id);
        if (written.committed) {
          yield* turnAnalytics.runSettled({
            runId: run.id,
            status,
            completedAt: now,
            childrenRunning: false,
          });
        }
      },
    );
    const settleUnstartedRunFailure = Effect.fn("ProviderTurnStartService.settleStartFailure")(
      function* (
        context: UnstartedRunContext,
        failed: {
          readonly signal: string;
          readonly title: string;
          readonly error: Error;
          readonly message?: string;
          readonly wait?: StartWait;
        },
      ) {
        const nestedCause = "cause" in failed.error ? failed.error.cause : undefined;
        const providerMessage =
          failed.message ??
          knownProviderFailureMessage(failed.error) ??
          (nestedCause instanceof Error
            ? nestedCause.message
            : typeof nestedCause === "string"
              ? nestedCause
              : failed.error.message);
        // A provider's own deadline that the stall expired names only the timeout.
        const message =
          failed.wait?.stalled === true && !providerMessage.includes(STALL_LOG_NOTE)
            ? `${providerMessage}${/[.!?]$/.test(providerMessage) ? "" : "."} The server stalled while this turn started. ${STALL_LOG_NOTE}`
            : providerMessage;
        const failure =
          routingStartFailure(failed.error, context.run) ??
          unstartedTurnFailure(failed.error, failed.wait, {
            message,
            explained: failed.message !== undefined,
          });
        yield* Effect.logError("orchestration-v2.provider-turn-start.failed", {
          runId: context.run.id,
          providerInstanceId: context.run.providerInstanceId,
          class: failure.class,
          code: failure.code,
          cause: providerFailureDiagnostic(failed.error),
        });
        yield* settleUnstartedRun(context, {
          signal: failed.signal,
          status: "failed",
          now: yield* DateTime.now,
          providerInstanceId: context.run.providerInstanceId,
          itemProviderThreadId: context.run.providerThreadId,
          item: { type: "error", title: failed.title, failure },
        });
      },
    );
    const workspaceGuard = yield* WorkspaceGuard.WorkspaceGuard;
    // Recovery notices wait here for the run's prompt, past the setup-script restart.
    const recoveryNotices = new Map<ThreadId, string>();
    const turnItemPositions = yield* TurnItemPositionStore.TurnItemPositionStoreV2;

    const resolveRecreateBase = Effect.fn("ProviderTurnStartService.resolveRecreateBase")(
      function* (cwd: string, remoteName: string | null) {
        const currentBranch = yield* gitWorkflow.currentBranch(cwd);
        if (currentBranch !== null) {
          const refName = `refs/heads/${currentBranch}`;
          if (yield* gitWorkflow.hasCommit({ cwd, refName })) {
            return { refName, baseRefName: refName };
          }
        }
        const remoteHead = `refs/remotes/${remoteName}/HEAD`;
        if (remoteName !== null && (yield* gitWorkflow.hasCommit({ cwd, refName: remoteHead }))) {
          const { commitSha } = yield* gitWorkflow.resolveRemoteTrackingCommit({
            cwd,
            refName: "HEAD",
            fallbackRemoteName: remoteName,
          });
          // Start from the commit so the thread branch does not track the default branch.
          return { refName: commitSha, baseRefName: remoteHead };
        }
        if (yield* gitWorkflow.hasCommit({ cwd, refName: "HEAD" })) {
          return { refName: "HEAD", baseRefName: undefined };
        }
        return null;
      },
    );

    const setupRecoveredWorktree = Effect.fn("ProviderTurnStartService.setupRecoveredWorktree")(
      function* (input: {
        readonly threadId: ThreadId;
        readonly projectId: string;
        readonly cwd: string;
        readonly worktreePath: string;
        readonly canonical: string;
        readonly branch: string;
        readonly contents: string;
      }) {
        const { threadId, worktreePath, canonical, contents } = input;
        const retrySetup = `Checkout ${worktreePath}, branch ${input.branch}. Fix the setup action or turn off its worktree trigger in Settings → Projects → Actions, then send a follow-up.`;
        const currentSetupMatches = getWorkspaceRow(canonical).pipe(
          Effect.map((row) => row?.releaseStage === "setup" && row.requestJson === contents),
          Effect.mapError((cause) => new RecoveredWorktreeSetupError({ detail: cause.message })),
        );
        const ready = yield* withWorkspaceLease(
          worktreePath,
          Effect.gen(function* () {
            const active = activeSetups.get(contents);
            if (active) return active;
            // Another family member may have finished setup while this turn released its startup lease.
            if (!(yield* currentSetupMatches)) return;
            const ready = yield* Deferred.make<void, RecoveredWorktreeSetupError>();
            activeSetups.set(contents, ready);
            let cancelSetup = Effect.void;
            const setup = Effect.gen(function* () {
              yield* setupTracker.begin({
                threadId,
                branch: input.branch,
                baseRef: null,
                stages: ["setup-script", "agent"],
                fiber: yield* Effect.fiber,
              });
              yield* setupTracker.update(threadId, (snapshot) => ({ ...snapshot, worktreePath }));
              const script = yield* WorktreeSetupTracker.runTrackedSetupScript(
                setupTracker,
                setupScripts,
                {
                  threadId,
                  projectId: input.projectId,
                  projectCwd: input.cwd,
                  worktreePath,
                },
                true,
              ).pipe(
                Effect.tap((script) =>
                  Effect.sync(() => {
                    cancelSetup = script?.cancel ?? Effect.void;
                  }),
                ),
                Effect.uninterruptible,
              );
              if (script) {
                if (script.async) {
                  yield* setupTracker.stageStatus(threadId, "agent", "done");
                  yield* Deferred.succeed(ready, undefined);
                }
                const result = yield* script.completion ?? Effect.succeed(null);
                if (result?.exitCode !== 0)
                  return yield* new RecoveredWorktreeSetupError({
                    detail: `${script.scriptName} exited with ${result?.exitCode ?? "no exit code"}. See the command and output in Worktree setup. ${retrySetup}`,
                    ...(result?.exitCode == null ? { disposition: "retryable" as const } : {}),
                  });
              }
              yield* withWorkspaceLease(
                worktreePath,
                Effect.gen(function* () {
                  yield* setupTracker.markUncancellable(threadId);
                  if (yield* currentSetupMatches) {
                    yield* updateReleaseStage({
                      worktreePath: canonical,
                      state: "active",
                      releaseStage: null,
                      requestJson: null,
                      holdReason: null,
                      expectedRequestJson: contents,
                    });
                  }
                  if (!script?.async) yield* setupTracker.stageStatus(threadId, "agent", "done");
                  yield* setupTracker.finish(threadId, "done");
                  yield* Deferred.succeed(ready, undefined);
                }).pipe(Effect.uninterruptible),
              );
            }).pipe(
              Effect.catchCause((cause) => {
                if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;
                const failure = Cause.squash(cause);
                const error = isRecoveredWorktreeSetupError(failure)
                  ? failure
                  : new RecoveredWorktreeSetupError({
                      detail: `${failure instanceof Error ? failure.message : String(failure)} ${retrySetup}`,
                      disposition: "retryable",
                    });
                return setupTracker
                  .finish(threadId, "failed", error.message)
                  .pipe(Effect.andThen(Deferred.fail(ready, error)));
              }),
              Effect.onInterrupt(() =>
                cancelSetup.pipe(
                  Effect.andThen(setupTracker.finish(threadId, "cancelled")),
                  Effect.andThen(
                    Deferred.fail(
                      ready,
                      new RecoveredWorktreeSetupError({
                        detail: "Worktree setup cancelled.",
                        disposition: "cancelled",
                      }),
                    ),
                  ),
                ),
              ),
              Effect.ensuring(
                Effect.sync(() => {
                  activeSetups.delete(contents);
                }),
              ),
            );
            yield* Effect.forkIn(setup, serviceScope, { uninterruptible: false });
            return ready;
          }).pipe(Effect.uninterruptible),
        ).pipe(
          Effect.mapError((cause) =>
            isRecoveredWorktreeSetupError(cause)
              ? cause
              : new RecoveredWorktreeSetupError({
                  detail: cause.message,
                  disposition: "retryable",
                }),
          ),
        );
        if (ready) yield* Deferred.await(ready);
      },
    );

    const recreateMissingWorktree = Effect.fn("ProviderTurnStartService.recreateMissingWorktree")(
      function* (input: {
        readonly thread: OrchestrationV2AppThread;
        readonly worktreePath: string;
        readonly branch: string | null;
        readonly readOnly: boolean;
        readonly followUpAt: number | undefined;
      }) {
        const { branch } = input;
        const exists = yield* fileSystem.exists(input.worktreePath);
        const canonical = yield* releaseReceiptPath(input.worktreePath);
        const directory = path.join(config.stateDir, ServerConfig.WORKTREE_RELEASE_DIRECTORY);
        const lookup = projects
          .getById(input.thread.projectId)
          .pipe(Effect.map(Option.getOrUndefined));
        let released = yield* releasedWorktree(
          canonical,
          input.thread,
          projectionStore.getThreadShell,
          exists,
          Effect.fnUntraced(function* (identity: string) {
            const project = yield* lookup;
            if (!project)
              return yield* new WorktreeRecreateBlockedError({
                worktreePath: canonical,
                reason: "project",
              });
            if (branch === null)
              return yield* new WorktreeRecreateBlockedError({
                worktreePath: canonical,
                reason: "occupied",
              });
            yield* gitWorkflow
              .recoverInterruptedWorktree(canonical, project.workspaceRoot, branch, {
                replacementOf: identity,
              })
              .pipe(
                Effect.mapError(
                  () =>
                    new WorktreeRecreateBlockedError({
                      worktreePath: canonical,
                      reason: "occupied",
                    }),
                ),
              );
          }),
          config.dbPath,
        );
        // WorkspaceGuard owns every checkout without a release record.
        if (!released) return "unreserved" as const;
        const worktreePath = released.request.family ? canonical : input.worktreePath;
        if (input.readOnly) return yield* new ReadOnlyWorktreeRecoveryError();
        // Recover a verified setup plan or finish a stage Git has already unregistered.
        if (!exists && released?.stage === "releasing" && (yield* HostProcess.isWindows)) {
          const stages: string[] = [];
          for (const candidate of windowsRemovalStages(canonical, released.request.identity)) {
            if (yield* fileSystem.exists(candidate)) stages.push(candidate);
          }
          if (stages.length > 0) {
            const blocked = new WorktreeRecreateBlockedError({ worktreePath, reason: "removal" });
            const project = yield* lookup;
            if (!project) return yield* blocked;
            const releasing = released;
            const finished = yield* Effect.scoped(
              Effect.gen(function* () {
                const begins: Array<Effect.Effect<string | null>> = [];
                for (const stage of stages) {
                  begins.push(yield* observeWorkspaceStarts(stage));
                }
                const activePaths = [
                  ...(yield* terminals.activeWorkspaces),
                  ...(yield* providerSessions.occupiedWorkspaces),
                  ...(yield* projectionStore
                    .listActiveCommandCwds()
                    .pipe(Effect.mapError(() => blocked))),
                ];
                for (const stage of stages) {
                  for (const activePath of activePaths) {
                    if (yield* workspacePathOverlaps(stage, activePath)) {
                      return yield* blocked;
                    }
                  }
                }
                for (const begin of begins) {
                  const admissionHold = yield* begin;
                  if (admissionHold !== null) return yield* blocked;
                }
                const currentBefore = yield* getWorkspaceRow(canonical);
                if (
                  currentBefore?.releaseStage !== "releasing" ||
                  currentBefore.requestJson !== releasing.contents
                )
                  return yield* blocked;
                return yield* gitWorkflow
                  .finishStagedWindowsRemoval(
                    project.workspaceRoot,
                    releasing.request,
                    releasing.contents,
                  )
                  .pipe(Effect.mapError(() => blocked));
              }),
            );
            if (!finished) return yield* blocked;
            const promoted = yield* updateReleaseStage({
              worktreePath: canonical,
              state: "released",
              releaseStage: "released",
              holdReason: null,
              expectedRequestJson: released.contents,
            });
            if (!promoted) return yield* blocked;
            released = { ...released, stage: "released" };
          }
        }
        if (
          exists &&
          ((yield* fileSystem.realPath(canonical)) !== canonical ||
            (yield* fileSystem.stat(worktreePath)).type !== "Directory")
        )
          return yield* new WorktreeRecreateBlockedError({ worktreePath, reason: "occupied" });
        if (
          exists &&
          released?.stage === "released" &&
          (yield* fileSystem.readDirectory(worktreePath)).length
        )
          return yield* new WorktreeRecreateBlockedError({ worktreePath, reason: "occupied" });

        const project = yield* lookup;
        if (!project)
          return yield* new WorktreeRecreateBlockedError({ worktreePath, reason: "project" });
        const cwd = project.workspaceRoot;
        if (branch === null) {
          yield* Effect.logWarning("provider turn start recovering worktree", {
            threadId: input.thread.id,
            worktreePath,
            branch,
          });
          yield* gitWorkflow.pruneWorktrees({ cwd });
          const primaryRemoteName = yield* gitWorkflow
            .resolvePrimaryRemoteName(cwd)
            .pipe(Effect.orElseSucceed(() => null));
          const base = yield* resolveRecreateBase(cwd, primaryRemoteName);
          if (base === null) {
            return yield* new WorktreeRecreateNoBaseError({ worktreePath, branch: null });
          }
          // Detached checkout avoids colliding with the project's checked-out branch.
          const { commitSha } = yield* gitWorkflow.resolveCommit({ cwd, revision: base.refName });
          yield* gitWorkflow.createWorktree({ cwd, refName: commitSha, path: worktreePath });
          return { plainRecreated: { project, worktreePath } } as const;
        }
        const retryHook = input.followUpAt === undefined ? {} : { followUpAt: input.followUpAt };
        const prepareSetup = Effect.fnUntraced(function* (current: NonNullable<typeof released>) {
          if (current.stage !== "setup") {
            yield* updateReleaseStage({
              worktreePath: canonical,
              state: "active",
              releaseStage: "setup",
              requestJson: current.contents,
              holdReason: null,
              expectedRequestJson: current.contents,
            });
          }
          yield* rememberWorktreeBackup(current.request, config.dbPath);
          return {
            threadId: input.thread.id,
            projectId: input.thread.projectId,
            cwd,
            worktreePath,
            canonical,
            branch,
            contents: current.contents,
          };
        });
        if (exists && released?.stage === "setup") {
          const current = yield* gitWorkflow.currentBranch(canonical);
          if (current !== branch)
            return yield* new RecoveredWorktreeSetupError({
              detail: `Recovered checkout ${worktreePath} requires branch ${branch}, and currently has ${current ?? "detached HEAD"}. Preserve your changes and return to ${branch}, then send a follow-up.`,
            });
          yield* gitWorkflow.recoverInterruptedWorktree(canonical, cwd, branch, { setup: true });
          return yield* prepareSetup(released);
        }
        if (exists && released?.stage === "releasing") {
          // Removal and turn start share this lease. An intact original may accept the new turn.
          yield* gitWorkflow
            .recoverInterruptedWorktree(canonical, cwd, branch, {
              original: { ...released.request, backupDirectory: directory },
            })
            .pipe(
              Effect.mapError(
                () => new WorktreeRecreateBlockedError({ worktreePath, reason: "removal" }),
              ),
            );
          if (released.request.savedFiles) {
            yield* rememberWorktreeBackup(released.request, config.dbPath);
          }
          yield* updateReleaseStage({
            worktreePath: canonical,
            state: "active",
            releaseStage: null,
            requestJson: null,
            holdReason: null,
            expectedRequestJson: released.contents,
          });
          return;
        }
        yield* Effect.logWarning("provider turn start recovering worktree", {
          threadId: input.thread.id,
          worktreePath,
          branch,
        });
        if (exists && released?.stage === "restoring") {
          if (yield* fileSystem.exists(path.join(worktreePath, ".git"))) {
            yield* gitWorkflow.recoverInterruptedWorktree(worktreePath, cwd, branch, retryHook);
            return yield* prepareSetup(released);
          }
          if ((yield* fileSystem.readDirectory(worktreePath)).length)
            return yield* new WorktreeRecreateBlockedError({ worktreePath, reason: "occupied" });
        }
        yield* gitWorkflow.pruneWorktrees({ cwd });
        const localBranchNames = yield* gitWorkflow.listLocalBranchNames(cwd);
        const primaryRemoteName = gitWorkflow
          .resolvePrimaryRemoteName(cwd)
          .pipe(Effect.orElseSucceed(() => null));
        const base = yield* resolveRecreateBase(cwd, yield* primaryRemoteName);
        if (!base) return yield* new WorktreeRecreateNoBaseError({ worktreePath, branch });
        // The family stage verifies Git registration and files before its setup stage is published.
        // A singleton may already owe setup if Git added its checkout just before interruption.
        if (released.request.family) {
          if (released.stage !== "restoring") {
            yield* updateReleaseStage({
              worktreePath: canonical,
              state: "released",
              releaseStage: "restoring",
              expectedRequestJson: released.contents,
            });
          }
        }
        const singletonSetup = released.request.family ? undefined : yield* prepareSetup(released);
        const restoreOptions = {
          releasedBranch: {
            previousHead: released.request.head,
            ...(released.request.branchBase
              ? {
                  recordedBase: {
                    ...released.request.branchBase,
                    receiptHash: releaseDigest(released.contents),
                  },
                }
              : {}),
            baseRef: base.refName,
            durableRefs: [released.request.durableRef, ...(released.request.alsoDurable ?? [])],
          },
          ...(released.request.family ? { releasedFamily: true, ...retryHook } : {}),
        };
        if (localBranchNames.includes(branch)) {
          yield* gitWorkflow.createWorktree(
            { cwd, refName: branch, path: worktreePath },
            restoreOptions,
          );
        } else {
          yield* gitWorkflow.createWorktree(
            {
              cwd,
              refName: base.refName,
              newRefName: branch,
              path: worktreePath,
              ...(base.baseRefName ? { baseRefName: base.baseRefName } : {}),
            },
            restoreOptions,
          );
        }
        if (released.request.family) {
          yield* gitWorkflow.recoverInterruptedWorktree(worktreePath, cwd, branch, retryHook);
          return yield* prepareSetup(released);
        }
        return singletonSetup;
      },
    );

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
          projectionStore.getRuntimeRecoveryProjection(input.threadId).pipe(
            Effect.map((current) =>
              RunExecutionService.selectInheritedBackgroundTurnItems({
                threadId: input.threadId,
                currentProviderThreadId: input.providerThreadId,
                currentRunOrdinal: input.runOrdinal,
                runs: current.runs,
                turnItems: current.turnItems,
              }),
            ),
            Effect.catchCause(() => Effect.succeed(input.inheritedBackgroundTurnItems)),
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
          projectionStore.getRuntimeRecoveryProjection(input.threadId).pipe(
            Effect.map((current) => current.thread.worktreePath !== input.worktreePath),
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
        loadRunInterruptReason: () =>
          projectionStore
            .getThreadRecords(input.threadId, ["turnItems"], {
              turnItemTypes: ["run_interrupt_request"],
              turnItemRunIds: [input.runId],
            })
            .pipe(
              Effect.map(({ turnItems }) => {
                const request = turnItems.find((item) => item.type === "run_interrupt_request");
                return request?.type === "run_interrupt_request" ? request.message : undefined;
              }),
              Effect.catchCause(() => Effect.undefined),
            ),
      };
    };

    const settleRunBeforeStart = Effect.fn("orchestrationV2.providerTurnStart.settleBeforeStart")(
      function* (input: {
        readonly run: OrchestrationV2Run;
        readonly rootNode: OrchestrationV2ExecutionNode;
        readonly attempt: OrchestrationV2RunAttempt;
        readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
        readonly signal: string;
        readonly status: "completed" | "failed";
        readonly now: DateTime.Utc;
        readonly startedAt?: DateTime.Utc;
        readonly providerInstanceId: OrchestrationV2Run["providerInstanceId"];
        readonly itemProviderThreadId: OrchestrationV2ProviderThread["id"] | null;
        readonly item:
          | Pick<Extract<OrchestrationV2TurnItem, { type: "error" }>, "type" | "title" | "failure">
          | Pick<
              Extract<OrchestrationV2TurnItem, { type: "command_execution" }>,
              "type" | "title" | "input" | "output" | "exitCode"
            >;
        readonly providerThreadUpdate?: OrchestrationV2ProviderThread;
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
          status,
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          ...input.item,
        };
        const eventPayloads = [
          { type: "turn-item.updated", payload: item },
          { type: "run.updated", payload: { ...run, status, ...started, completedAt: now } },
          {
            type: "run-attempt.updated",
            payload: { ...attempt, status, ...started, completedAt: now },
          },
          {
            type: "node.updated",
            payload: { ...rootNode, status, ...started, completedAt: now },
          },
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
              id: yield* idAllocator.allocate.event(),
              threadId: run.threadId,
              runId,
              nodeId: rootNode.id,
              providerInstanceId: input.providerInstanceId,
              occurredAt: now,
            } satisfies OrchestrationV2DomainEvent;
          }),
        );
        const written = yield* eventSink.writeIfRunCurrent({
          threadId: run.threadId,
          runId,
          activeAttemptId: attempt.id,
          expectedStatus: "starting",
          events,
        });
        // A steering restart that cannot start still ends a run whose earlier turns counted.
        runFailoverStates.delete(run.id);
        if (written.committed) {
          yield* turnAnalytics.runSettled({
            runId,
            status,
            completedAt: now,
            childrenRunning: false,
          });
        }
      },
    );

    const start = Effect.fn("orchestrationV2.providerTurnStart.start")(function* (
      input: {
        readonly threadId: ThreadId;
        readonly runId: RunId;
        readonly willRetry?: boolean;
        readonly waitDuringStart: Effect.Effect<StartWait>;
        readonly readySetupContents: string | undefined;
      },
      captureStartingRun: (run: OrchestrationV2Run) => void,
    ) {
      const { runId } = input;
      // The effect worker retries a failed start; a refusal settles now, since a retry gets it again.
      const retriesLater = (failure: unknown) =>
        input.willRetry === true && !refusedUntilChanged(failure);
      const projection = yield* projectionStore.getTurnStartContext(input.threadId, runId);
      const run = projection.runs.find((candidate) => candidate.id === runId);
      if (run === undefined) {
        return yield* new ProviderTurnStartError({ runId, cause: `Run ${runId} was not found.` });
      }
      if (run.status !== "starting") {
        runFailoverStates.delete(runId);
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
      const isPendingForRun = (handoff: OrchestrationV2ContextHandoff, anyProviderThread = false) =>
        handoff.status === "ready" &&
        (handoff.targetRunId === run.id ||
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
                    projection.messages.some(
                      (message) =>
                        message.id === source.userMessageId && isSlashCommandMessage(message),
                    ))),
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
      // Carried forward until a provider turn accepts them, also after a provider switch. A fresh
      // session starts without them, and an unscheduled fresh run retires them. A schedule's fresh
      // run is a side conversation, so the thread's next turn still gets them.
      const carriedSideChatHandoffs = projection.contextHandoffs.filter(
        (handoff) =>
          isSideChatHandoff(handoff) &&
          handoff.delivery === undefined &&
          isPendingForRun(handoff, true),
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
        carriedSideChatHandoffs.length > 0 &&
        run.freshContext === true &&
        !isScheduledFreshRun(run, projection.turnItems)
      ) {
        const updatedAt = yield* DateTime.now;
        const retired = yield* eventSink.writeIfRunCurrent({
          threadId: run.threadId,
          runId,
          activeAttemptId: attempt.id,
          expectedStatus: "starting",
          events: yield* Effect.forEach(carriedSideChatHandoffs, (handoff) =>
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
      const unstarted = { projection, run, attempt, rootNode };
      const providerSessionId = providerThread.providerSessionId;
      let activeProviderSessionId: ProviderSessionId = providerSessionId;
      const settleRunBeforeStart = (settled: Parameters<typeof settleUnstartedRun>[1]) =>
        settleUnstartedRun(unstarted, settled);
      if (run.modelSelection.quotaAwareAuto === true) {
        return yield* settleRunBeforeStart({
          signal: "auto-route-unresolved",
          status: "failed",
          now: yield* DateTime.now,
          providerInstanceId: run.providerInstanceId,
          itemProviderThreadId: providerThread.id,
          item: {
            type: "error",
            title: "Auto could not select a provider",
            failure: makeProviderFailure({
              class: "validation_error",
              code: "auto_route_unresolved",
              message:
                "This server could not resolve the Auto selection. Choose a provider or retry on a server that supports quota-aware Auto.",
            }),
          },
        });
      }
      const isBackgroundRun =
        message.scheduledTaskId !== undefined ||
        projection.thread.delegatedFrom !== undefined ||
        projection.thread.lineage?.relationshipToParent === "subagent" ||
        run.delegatedTaskId !== undefined ||
        (message.createdBy === "agent" && message.creationSource !== "provider");
      if (
        isBackgroundRun &&
        !isProviderInstanceBackgroundAllowed(
          yield* serverSettings.getSettings.pipe(Effect.orDie),
          run.providerInstanceId,
        )
      ) {
        return yield* settleRunBeforeStart({
          signal: "background-disallowed",
          status: "failed",
          now: yield* DateTime.now,
          providerInstanceId: run.providerInstanceId,
          itemProviderThreadId: providerThread.id,
          item: {
            type: "error",
            title: "Provider account is reserved for interactive chats",
            failure: makeProviderFailure({
              class: "validation_error",
              code: "provider_instance_background_disallowed",
              message: `Provider instance "${run.providerInstanceId}" is reserved for interactive chats only (background runs disabled).`,
            }),
          },
        });
      }
      // A process that sent nothing for a whole start step has stopped answering, and the retry
      // would wait on it again. One still sending events for other turns stays.
      const releaseSilentSession = (error: Error) =>
        isProviderStartStepTimeoutError(error)
          ? providerSessions
              .releaseIfSilent({
                providerSessionId: activeProviderSessionId,
                silentForMs: Duration.toMillis(Duration.minutes(error.minutes)),
                detail: `The provider sent nothing for ${error.minutes} minutes while a turn waited on it, so it was stopped. The next turn starts a new one.`,
              })
              .pipe(
                Effect.catchCause((cause) =>
                  Effect.logError(
                    "orchestration-v2.provider-turn-start.silent-session-release-failed",
                    {
                      providerSessionId: activeProviderSessionId,
                      cause,
                    },
                  ),
                ),
              )
          : Effect.void;
      const settleStartFailure = (
        failed: Parameters<typeof settleUnstartedRunFailure>[1],
        refused = false,
      ) =>
        Effect.flatMap(input.waitDuringStart, (wait) =>
          releaseSilentSession(failed.error).pipe(
            Effect.andThen(
              settleUnstartedRunFailure(
                refused && run.autoRoute
                  ? {
                      ...unstarted,
                      run: {
                        ...run,
                        autoRouteRefusals: appendAutoRouteRefusal(run, run.autoRoute),
                      },
                    }
                  : unstarted,
                { ...failed, wait },
              ),
            ),
          ),
        );
      if (
        expandAssistantCitationsForProvider(providerMessage.text).length >
        PROVIDER_SEND_TURN_MAX_INPUT_CHARS
      ) {
        yield* settleRunBeforeStart({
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
          yield* settleRunBeforeStart({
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
      // Codex spends prepaid credits by itself once plan usage is used up, so every path that
      // starts a turn stops here unless the user allowed this thread's work to spend them.
      const creditRefusal = Option.isNone(accountRouting)
        ? null
        : yield* accountRouting.value.creditRefusal({
            threadId: projection.thread.id,
            instanceId: run.providerInstanceId,
            model: run.modelSelection.model,
          });
      if (creditRefusal !== null) {
        const now = yield* DateTime.now;
        yield* settleRunBeforeStart({
          signal: "prepaid-credits-refused",
          status: "failed",
          now,
          startedAt: now,
          providerInstanceId: run.providerInstanceId,
          itemProviderThreadId: providerThread.id,
          item: {
            type: "error",
            title: "Prepaid credits not allowed",
            // Not a usage limit: that would hold the account for the threads allowed to spend.
            failure: makeProviderFailure({
              class: "permission_error",
              code: PREPAID_CREDITS_REFUSED_CODE,
              message: creditRefusalMessage(creditRefusal),
            }),
          },
          providerThreadUpdate: {
            ...providerThread,
            status: providerThread.nativeThreadRef === null ? "not_loaded" : "idle",
            updatedAt: now,
          },
        });
        return;
      }
      // Side chats inherit parent permissions by default.
      const basePolicyThread = projection.thread;
      const resolvedPolicy = yield* runtimePolicy
        .resolve({
          thread: basePolicyThread,
          modelSelection: run.modelSelection,
          run,
        })
        .pipe(Effect.result);
      if (resolvedPolicy._tag === "Failure") {
        const error = resolvedPolicy.failure;
        if (error._tag === "RuntimePolicyResolveError") return yield* error;
        yield* settleStartFailure(
          error._tag === "RuntimePolicyAboveCeilingError"
            ? {
                signal: "runtime-mode-above-ceiling",
                title: "Thread mode is above the policy limit",
                error,
                message: error.message,
              }
            : {
                signal: "read-only-guest-link-unsupported",
                title: "Provider cannot run read-only",
                error,
                message: error.message,
              },
        );
        return;
      }
      const resolvedRuntimePolicy = resolvedPolicy.success;
      const { worktreePath, branch } = projection.thread;
      const runPlainWorktreeSetup = (recreated: {
        readonly project: NonNullable<
          Parameters<
            ProjectSetupScriptRunner.ProjectSetupScriptRunner["Service"]["runForThread"]
          >[0]["project"]
        >;
        readonly worktreePath: string;
      }) => ({
        worktreeSetup: Effect.gen(function* () {
          const setupResult = yield* Effect.result(
            Effect.gen(function* () {
              const setup = yield* setupScripts.runForThread({
                threadId: projection.thread.id,
                projectId: recreated.project.id,
                projectCwd: recreated.project.workspaceRoot,
                worktreePath: recreated.worktreePath,
                project: recreated.project,
                observeCompletion: {},
              });
              if (setup.status !== "started" || !setup.completion) return;
              if (setup.async) {
                yield* setup.completion.pipe(Effect.forkDetach);
              } else {
                const { exitCode } = yield* setup.completion;
                if (exitCode !== 0)
                  return yield* new WorktreeSetupScriptFailedError({
                    worktreePath: recreated.worktreePath,
                    exitCode,
                  });
              }
            }),
          );
          if (setupResult._tag === "Failure") {
            yield* settleStartFailure({
              signal: "worktree-setup-failure",
              title: "Couldn't set up restored workspace",
              error: setupResult.failure,
              message: setupResult.failure.message,
            });
            return;
          }
          yield* startWithWorkspaceLease(input);
        }),
      });
      let plainRecreated: WorkspaceGuard.RecoveredWorktree | undefined;
      if (worktreePath !== null) {
        const { thread, runs } = yield* projectionStore.getThreadRecords(
          projection.thread.id,
          ["runs"],
          { runIds: [run.id] },
        );
        const current = runs.find((candidate) => candidate.id === run.id);
        if (current?.activeAttemptId !== attempt.id || current.status !== "starting") return;
        const { sandboxPolicy } = resolvedRuntimePolicy;
        const readOnly =
          RuntimePolicy.isReadOnlyGuestRun(thread, current) ||
          (Predicate.hasProperty(sandboxPolicy, "type") && sandboxPolicy.type === "readOnly");
        const followUpAt =
          typedByPersonInClient(message) &&
          message.role === "user" &&
          message.context?.guest === undefined &&
          !message.delegatedCompletion &&
          !message.idleCompaction &&
          !message.notification &&
          !message.senderThreadId &&
          !current.automaticContinuationOfRunId &&
          !current.restartContinuationOfRunId &&
          (current.demandId === undefined ||
            current.demandId === originalDemandId("message", thread.id, message.id))
            ? DateTime.toEpochMillis(message.createdAt)
            : undefined;
        const failRecovery = Effect.fn("ProviderTurnStartService.failRecovery")(function* (
          error:
            | WorktreeRecreateNoBaseError
            | WorktreeRecreateError
            | WorktreeRecreateBlockedError
            | WorktreeReleaseReceiptError
            | RecoveredWorktreeSetupError
            | ReadOnlyWorktreeRecoveryError
            | WorkspaceGuard.WorktreeRecoveryError,
        ) {
          if (
            error._tag === "ReadOnlyWorktreeRecoveryError" ||
            (error._tag === "WorkspaceMissingDiagnostic" && error.reason === "read_only")
          ) {
            yield* settleRunBeforeStart({
              signal: "read-only-worktree-recovery",
              status: "failed",
              now: yield* DateTime.now,
              providerInstanceId: run.providerInstanceId,
              itemProviderThreadId: run.providerThreadId,
              item: {
                type: "error",
                title: "Workspace needs recovery",
                failure: makeProviderFailure({
                  class: "permission_error",
                  message: new ReadOnlyWorktreeRecoveryError().message,
                }),
              },
            });
            return;
          }
          const setupFailed = error._tag === "RecoveredWorktreeSetupError";
          if (retriesLater(error) && (!setupFailed || error.disposition === "retryable"))
            return yield* error;
          if (setupFailed && error.disposition === "cancelled") {
            yield* settleRunBeforeStart({
              signal: "worktree-setup-cancelled",
              status: "cancelled",
              now: yield* DateTime.now,
              providerInstanceId: run.providerInstanceId,
              itemProviderThreadId: run.providerThreadId,
              item: {
                type: "error",
                title: "Worktree setup cancelled",
                failure: makeProviderFailure({
                  cause: error,
                  message: error.message,
                  class: "provider_error",
                }),
              },
            });
            return;
          }
          yield* settleStartFailure({
            signal: setupFailed ? "worktree-setup-failure" : "worktree-recreate-failure",
            title: setupFailed
              ? "Couldn't set up recovered thread workspace"
              : "Couldn't recreate thread workspace",
            error,
            message: error.message,
          });
        });
        const guarded = yield* Effect.result(
          workspaceGuard.ensure(projection.thread, {
            entryPoint: "turn-start",
            readOnly,
            explicitRetry: followUpAt !== undefined,
          }),
        );
        if (guarded._tag === "Failure") {
          yield* failRecovery(guarded.failure);
          return;
        }
        if (guarded.success._tag === "recovered") {
          plainRecreated = guarded.success;
        } else if (guarded.success._tag === "reserved") {
          const recreateResult = yield* Effect.result(
            recreateMissingWorktree({
              thread: projection.thread,
              worktreePath,
              branch,
              readOnly,
              followUpAt,
            }).pipe(
              Effect.mapError((cause) => {
                if (cause._tag === "GitCommandError" && cause.operation === familyHookOperation)
                  return new RecoveredWorktreeSetupError({ detail: cause.detail });
                return cause._tag === "WorktreeRecreateNoBaseError" ||
                  cause._tag === "RecoveredWorktreeSetupError" ||
                  cause._tag === "WorktreeReleaseReceiptError" ||
                  cause._tag === "WorktreeRecreateBlockedError" ||
                  cause._tag === "ReadOnlyWorktreeRecoveryError"
                  ? cause
                  : new WorktreeRecreateError({ worktreePath, branch, cause });
              }),
            ),
          );
          if (recreateResult._tag === "Failure") {
            yield* failRecovery(recreateResult.failure);
            return;
          }
          const recreatedOutcome = recreateResult.success;
          if (
            recreatedOutcome &&
            recreatedOutcome !== "unreserved" &&
            "contents" in recreatedOutcome
          ) {
            if (recreatedOutcome.contents !== input.readySetupContents) {
              return {
                receiptContents: recreatedOutcome.contents,
                ready: setupRecoveredWorktree(recreatedOutcome).pipe(
                  Effect.as(true),
                  Effect.catch((cause) => failRecovery(cause).pipe(Effect.as(false))),
                ),
              };
            }
          } else if (
            recreatedOutcome &&
            recreatedOutcome !== "unreserved" &&
            "plainRecreated" in recreatedOutcome
          ) {
            plainRecreated = { ...recreatedOutcome.plainRecreated, notice: undefined };
          } else if (recreatedOutcome === "unreserved") {
            const unreservedGuarded = yield* Effect.result(
              workspaceGuard.ensure(projection.thread, {
                entryPoint: "turn-start",
                readOnly,
                explicitRetry: followUpAt !== undefined,
                overrideUnheldRelease: true,
              }),
            );
            if (unreservedGuarded._tag === "Failure") {
              yield* failRecovery(unreservedGuarded.failure);
              return;
            }
            if (unreservedGuarded.success._tag === "recovered") {
              plainRecreated = unreservedGuarded.success;
            }
          }
        }
      }
      const recreatedBeforeDispatch = yield* workspaceGuard.takeRecreated(projection.thread.id);
      const recreated =
        plainRecreated ??
        (recreatedBeforeDispatch?.worktreePath === projection.thread.worktreePath
          ? recreatedBeforeDispatch
          : undefined);
      if (recreated?.notice !== undefined)
        recoveryNotices.set(projection.thread.id, recreated.notice);
      if (recreated !== undefined) {
        // Opening the setup terminal takes its own workspace lease.
        return runPlainWorktreeSetup(recreated);
      }
      // Every start passes here, whatever prepared, released or recreated the checkout.
      const { lineage, forkedFrom, delegatedFrom } = projection.thread;
      const parentTask =
        lineage.relationshipToParent === "subagent" &&
        lineage.parentThreadId !== null &&
        forkedFrom?.type === "node"
          ? { threadId: lineage.parentThreadId, id: run.delegatedTaskId ?? forkedFrom.nodeId }
          : undefined;
      // A review delegated here from a linked environment names its pinned commit itself.
      const linkedReviewHead = delegatedFrom?.reviewHead;
      if (
        run.outputSchema !== undefined &&
        (linkedReviewHead !== undefined || parentTask !== undefined)
      ) {
        const verified = yield* Effect.result(
          Effect.gen(function* () {
            const subject: OrchestrationV2ReviewSubject | undefined =
              linkedReviewHead !== undefined
                ? { head: linkedReviewHead }
                : parentTask === undefined
                  ? undefined
                  : (yield* projectionStore.getThreadRecords(parentTask.threadId, ["subagents"], {
                      subagentIds: [parentTask.id],
                    })).subagents.find((task) => task.id === parentTask.id)?.review?.subject;
            if (subject === undefined) return;
            const required = subject.head;
            if (subject.path !== undefined) {
              if (!subject.pinnedWorktree) {
                const problem = yield* workspaceGuard.reviewCheckoutProblem({
                  path: subject.path,
                  head: required,
                });
                if (problem !== null) return yield* new ExplicitReviewCheckoutError({ problem });
                return;
              }
              const target = yield* gitWorkflow.resolveCommit({
                cwd: subject.path,
                revision: "HEAD",
              });
              if (target.commitSha !== required) {
                return yield* new ExplicitReviewCheckoutError({
                  problem: `The review target HEAD moved from ${required}.`,
                });
              }
            }
            const cwd = projection.thread.worktreePath;
            const found =
              cwd === null
                ? null
                : (yield* gitWorkflow.resolveCommit({ cwd, revision: "HEAD" })).commitSha;
            if (found !== required) return yield* new ReviewCheckoutError({ required, found });
          }),
        );
        if (verified._tag === "Failure") {
          if (retriesLater(verified.failure)) return yield* verified.failure;
          yield* settleStartFailure({
            signal: "review-checkout-mismatch",
            title: "Review checkout is not at the pinned commit",
            error: verified.failure,
            message: verified.failure.message,
          });
          return;
        }
      }
      const selectInheritedBackgroundItems = (
        current: ProjectionStore.ProjectionRuntimeRecoveryState,
      ): ReturnType<typeof RunExecutionService.selectInheritedBackgroundTurnItems> =>
        RunExecutionService.selectInheritedBackgroundTurnItems({
          threadId: current.thread.id,
          currentProviderThreadId: providerThread.id,
          currentRunOrdinal: run.ordinal,
          runs: current.runs,
          turnItems: current.turnItems,
        });
      const recoveryResult = yield* Effect.result(
        projectionStore.getRuntimeRecoveryProjection(projection.thread.id),
      );
      if (recoveryResult._tag === "Failure") {
        if (input.willRetry === true) return yield* recoveryResult.failure;
        yield* settleStartFailure({
          signal: "runtime-recovery-read-failure",
          title: "Couldn't read thread state",
          error: recoveryResult.failure,
        });
        return;
      }
      const inheritedBackgroundTurnItems = selectInheritedBackgroundItems(recoveryResult.success);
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

      if (!(yield* isCurrentAttemptInStatus("starting"))) return;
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
            if (retriesLater(recovered.failure)) return yield* recovered.failure;
            yield* settleStartFailure({
              signal: "provider-turn-recovery-failure",
              title: "Provider turn recovery failed",
              error: recovered.failure,
            });
            return;
          }
        }
        const abandonedRuns = new Map(
          abandonedTurns.map(({ run: failedRun }) => [failedRun.id, failedRun] as const),
        );
        const { turnItems: openTurnItems } = yield* projectionStore.getThreadRecords(
          projection.thread.id,
          ["turnItems"],
          {
            turnItemRunIds: [...abandonedRuns.keys()],
            turnItemTypes: RunExecutionService.toolTurnItemTypes,
            turnItemStatuses: ["pending", "running", "waiting"],
          },
        );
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
          events: [
            ...repairEvents,
            // Its runtime is gone, so nothing else would record the end of its open tool calls.
            ...(yield* Effect.forEach(
              openTurnItems.flatMap((item) => {
                const failedRun = item.runId === null ? undefined : abandonedRuns.get(item.runId);
                return failedRun !== undefined && RunExecutionService.isOpenToolTurnItem(item)
                  ? [{ item, failedRun }]
                  : [];
              }),
              ({ item, failedRun }) =>
                Effect.map(idAllocator.allocate.event(), (id) =>
                  RunExecutionService.abandonedTurnItemEvent({
                    id,
                    item,
                    providerInstanceId: failedRun.providerInstanceId,
                    completedAt,
                  }),
                ),
            )),
          ],
        });
        if (!repaired.committed) return;
        const repairedTurns = new Map(
          repairEvents.map((event) => [event.payload.id, event.payload]),
        );
        providerTurns = providerTurns.map((turn) => repairedTurns.get(turn.id) ?? turn);
      }
      // Opening a session does not prompt the provider, so the workspace is still unchanged.
      const baseline = yield* runExecution.forkBaseline({
        appThread: projection.thread,
        run,
        checkpointScope,
      });
      const failoverState = getRunFailoverState(run.id, run.providerInstanceId);
      let activeRun: OrchestrationV2Run = run;
      let activeAttempt: OrchestrationV2RunAttempt = attempt;
      let activeProviderThread: OrchestrationV2ProviderThread = providerThread;
      let activeRuntimePolicy = resolvedRuntimePolicy;
      let activeCanResumeNatively = false;
      // The account was chosen because no handoff could carry the history, only native resume.
      let activeRequiresNativeResume = false;
      let openedAlternateSessionId: ProviderSessionId | null = null;

      const catchNonInterrupt =
        <E, A2, R2>(onCause: (cause: Cause.Cause<E>) => Effect.Effect<A2, never, R2>) =>
        <A, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A | A2, never, R | R2> =>
          effect.pipe(
            Effect.catchCauseIf((cause) => !Cause.hasInterruptsOnly(cause), onCause),
            Effect.orDie,
          );

      const detachSupersededSession = (sessionId: ProviderSessionId, detail: string) =>
        Effect.suspend(() =>
          providerSessions.detach({
            providerSessionId: sessionId,
            threadId: projection.thread.id,
            detail,
            revokeMcpCredential: false,
          }),
        ).pipe(
          catchNonInterrupt((cause) =>
            Effect.logWarning(
              "orchestration-v2.provider-turn-start.detach-failover-session-failed",
              {
                threadId: projection.thread.id,
                runId: run.id,
                providerSessionId: sessionId,
                cause,
              },
            ),
          ),
        );

      const detachOpenedAlternateSession = (detail: string) =>
        Effect.suspend(() => {
          const sessionId = openedAlternateSessionId;
          if (sessionId === null) return Effect.void;
          openedAlternateSessionId = null;
          return detachSupersededSession(sessionId, detail);
        });

      const refreshFailedAccountInBackground = (instanceId: ProviderInstanceId) =>
        Option.isSome(providerRegistry)
          ? Effect.suspend(() => providerRegistry.value.refreshInstance(instanceId)).pipe(
              catchNonInterrupt((cause) =>
                Effect.logWarning(
                  "orchestration-v2.provider-turn-start.refresh-refused-account-failed",
                  {
                    threadId: projection.thread.id,
                    runId: run.id,
                    providerInstanceId: instanceId,
                    cause,
                  },
                ),
              ),
              Effect.forkDetach,
            )
          : Effect.void;

      const recordSilentUsageLimitRefusal = Effect.fn(
        "ProviderTurnStartService.recordSilentUsageLimitRefusal",
      )(
        function* (instanceId: ProviderInstanceId, usageLimit: OrchestrationV2ProviderFailure) {
          const refusedAt = yield* DateTime.now;
          yield* projectionStore.recordUsageLimitRefusal({
            providerInstanceId: instanceId,
            refusedAt,
            resetAt: usageLimit.resetAt ?? null,
            code: usageLimit.code ?? null,
            modelScope: usageLimit.modelScope ?? null,
          });
        },
        (effect, instanceId) =>
          effect.pipe(
            catchNonInterrupt((cause) =>
              Effect.logWarning(
                "orchestration-v2.provider-turn-start.record-usage-limit-refusal-failed",
                {
                  threadId: projection.thread.id,
                  runId: run.id,
                  providerInstanceId: instanceId,
                  cause,
                },
              ),
            ),
          ),
      );

      const getAdapterMetadata = (instanceId: ProviderInstanceId) =>
        Option.isNone(providerAdapters)
          ? Effect.succeedNone
          : providerAdapters.value.getMetadata !== undefined
            ? providerAdapters.value.getMetadata(instanceId).pipe(
                Effect.asSome,
                catchNonInterrupt(() => Effect.succeedNone),
              )
            : providerAdapters.value.get(instanceId).pipe(
                Effect.flatMap((adapter) =>
                  adapter.getCapabilities().pipe(
                    Effect.map((capabilities) => ({
                      driver: adapter.driver,
                      continuationKey: undefined as string | undefined,
                      enabled: true,
                      capabilities,
                    })),
                  ),
                ),
                Effect.asSome,
                catchNonInterrupt(() => Effect.succeedNone),
              );

      const selectNextFailoverCandidate = Effect.fn(
        "ProviderTurnStartService.selectNextFailoverCandidate",
      )(function* (selectInput: {
        readonly failedInstanceId: ProviderInstanceId;
        readonly detachPreviousSession: boolean;
        readonly requireNativeResume: boolean;
        readonly reasonCode: string | null | undefined;
      }) {
        if (Option.isNone(accountRouting)) return false;
        if (failoverState.failoverRetries >= MAX_IN_RUN_USAGE_LIMIT_FAILOVERS) return false;
        if (!(yield* isCurrentAttemptInStatus("starting"))) return false;

        const candidates = yield* Effect.suspend(() =>
          accountRouting.value.accountsWithRoom({
            driver: providerThread.driver,
            projectId: projection.thread.projectId,
            model: run.modelSelection.model,
            background: true,
            requesterThreadId: projection.thread.id,
            ...(resolvedRuntimePolicy.cwd === null ? {} : { cwd: resolvedRuntimePolicy.cwd }),
          }),
        ).pipe(
          catchNonInterrupt((cause) =>
            Effect.logWarning(
              "orchestration-v2.provider-turn-start.failover-candidates-read-failed",
              {
                threadId: projection.thread.id,
                runId: run.id,
                cause,
              },
            ).pipe(Effect.as([])),
          ),
        );

        const sourceMetadata = Option.getOrUndefined(
          yield* getAdapterMetadata(providerThread.providerInstanceId),
        );

        for (const candidate of candidates) {
          if (failoverState.triedInstanceIds.has(candidate.instanceId)) continue;

          const targetMetadata = Option.getOrUndefined(
            yield* getAdapterMetadata(candidate.instanceId),
          );
          const canResumeAcrossInstances =
            providerThread.nativeThreadRef !== null &&
            sourceMetadata !== undefined &&
            targetMetadata !== undefined &&
            sourceMetadata.continuationKey !== undefined &&
            targetMetadata.continuationKey !== undefined &&
            sourceMetadata.driver === targetMetadata.driver &&
            sourceMetadata.continuationKey === targetMetadata.continuationKey;
          if (selectInput.requireNativeResume && !canResumeAcrossInstances) {
            failoverState.triedInstanceIds.add(candidate.instanceId);
            continue;
          }

          const candidateCreditRefusal = yield* Effect.suspend(() =>
            accountRouting.value.creditRefusal({
              threadId: projection.thread.id,
              instanceId: candidate.instanceId,
              model: candidate.model,
            }),
          ).pipe(
            catchNonInterrupt((cause) =>
              Effect.logWarning(
                "orchestration-v2.provider-turn-start.usage-limit-failover-credit-check-failed",
                {
                  threadId: projection.thread.id,
                  runId: run.id,
                  providerInstanceId: candidate.instanceId,
                  cause,
                },
              ).pipe(Effect.as({ credits: "unverified" as const })),
            ),
          );
          if (candidateCreditRefusal !== null) {
            failoverState.triedInstanceIds.add(candidate.instanceId);
            continue;
          }

          const existingTargetProviderThread = canResumeAcrossInstances
            ? undefined
            : projection.providerThreads.find(
                (candidateThread) =>
                  candidateThread.ownerNodeId === null &&
                  candidateThread.providerInstanceId === candidate.instanceId &&
                  candidateThread.nativeThreadRef === null,
              );
          const supportsMultipleThreads =
            targetMetadata?.capabilities.sessions.supportsMultipleProviderThreadsPerSession ===
            true;
          const nextProviderSessionId =
            (!canResumeAcrossInstances && existingTargetProviderThread?.providerSessionId != null
              ? existingTargetProviderThread.providerSessionId
              : undefined) ??
            (supportsMultipleThreads
              ? idAllocator.derive.providerSession({ providerInstanceId: candidate.instanceId })
              : yield* idAllocator.allocate.providerSession({
                  providerInstanceId: candidate.instanceId,
                  threadId: projection.thread.id,
                }));

          const nowFailover = yield* DateTime.now;
          const targetDriver = targetMetadata?.driver ?? providerThread.driver;
          const nextProviderThread: OrchestrationV2ProviderThread = canResumeAcrossInstances
            ? {
                ...providerThread,
                driver: targetDriver,
                providerInstanceId: candidate.instanceId,
                providerSessionId: nextProviderSessionId,
                status: "not_loaded",
                updatedAt: nowFailover,
              }
            : existingTargetProviderThread !== undefined
              ? {
                  ...existingTargetProviderThread,
                  driver: targetDriver,
                  providerInstanceId: candidate.instanceId,
                  providerSessionId: nextProviderSessionId,
                  status: "not_loaded",
                  updatedAt: nowFailover,
                }
              : {
                  id: idAllocator.derive.providerThread({
                    driver: targetDriver,
                    nativeThreadId: `pending:${run.id}:failover:${candidate.instanceId}`,
                  }),
                  driver: targetDriver,
                  providerInstanceId: candidate.instanceId,
                  providerSessionId: nextProviderSessionId,
                  appThreadId: projection.thread.id,
                  ownerNodeId: null,
                  nativeThreadRef: null,
                  nativeConversationHeadRef: null,
                  status: "not_loaded",
                  firstRunOrdinal: run.ordinal,
                  lastRunOrdinal: run.ordinal,
                  handoffIds: [],
                  forkedFrom: null,
                  createdAt: nowFailover,
                  updatedAt: nowFailover,
                };

          const nextModelSelection: OrchestrationV2Run["modelSelection"] = {
            ...run.modelSelection,
            instanceId: candidate.instanceId,
            model: candidate.model,
          };
          const nextRun: OrchestrationV2Run = {
            ...run,
            providerInstanceId: candidate.instanceId,
            providerThreadId: nextProviderThread.id,
            modelSelection: nextModelSelection,
          };
          const nextPolicy = yield* runtimePolicy
            .resolve({
              thread: {
                ...basePolicyThread,
                providerInstanceId: candidate.instanceId,
                modelSelection: nextModelSelection,
              },
              modelSelection: nextModelSelection,
              run: nextRun,
            })
            .pipe(Effect.result);
          if (nextPolicy._tag === "Failure") {
            failoverState.triedInstanceIds.add(candidate.instanceId);
            continue;
          }

          if (selectInput.detachPreviousSession) {
            const previousSessionId = activeProviderSessionId;
            if (openedAlternateSessionId === previousSessionId) {
              openedAlternateSessionId = null;
            }
            yield* detachSupersededSession(
              previousSessionId,
              `Switched account after immediate usage-limit refusal on ${selectInput.failedInstanceId}.`,
            );
          }

          failoverState.triedInstanceIds.add(candidate.instanceId);
          failoverState.failoverRetries += 1;
          activeRun = nextRun;
          activeAttempt = {
            ...attempt,
            providerInstanceId: candidate.instanceId,
            providerThreadId: nextProviderThread.id,
          };
          activeProviderSessionId = nextProviderSessionId;
          activeProviderThread = nextProviderThread;
          activeRuntimePolicy = nextPolicy.success;
          activeCanResumeNatively = canResumeAcrossInstances;
          activeRequiresNativeResume = selectInput.requireNativeResume;

          yield* Effect.logInfo("orchestration-v2.provider-turn-start.usage-limit-failover", {
            threadId: projection.thread.id,
            runId: run.id,
            fromProviderInstanceId: selectInput.failedInstanceId,
            toProviderInstanceId: candidate.instanceId,
            model: candidate.model,
            attempt: failoverState.failoverRetries,
            code: selectInput.reasonCode,
            canResumeNatively: canResumeAcrossInstances,
          });
          return true;
        }

        return false;
      });

      const tryFailoverOnUsageLimit = Effect.fn("ProviderTurnStartService.tryFailoverOnUsageLimit")(
        function* (failoverInput: {
          readonly signal: string;
          readonly title: string;
          readonly error: Error;
          readonly detachPreviousSession: boolean;
        }) {
          const usageLimit = usageLimitFailureFromError(failoverInput.error);
          if (usageLimit === undefined) return false;
          // A restricted reviewer's evidence binds one native account; another account is another run.
          if (projection.thread.reviewAssignment !== undefined) return false;

          const failedInstanceId = activeRun.providerInstanceId;
          failoverState.triedInstanceIds.add(failedInstanceId);

          if (Option.isNone(accountRouting)) return false;
          const settings = yield* serverSettings.getSettings.pipe(
            catchNonInterrupt((cause) =>
              Effect.logWarning(
                "orchestration-v2.provider-turn-start.failover-settings-read-failed",
                {
                  threadId: projection.thread.id,
                  runId: run.id,
                  cause,
                },
              ).pipe(Effect.as(null)),
            ),
          );
          if (settings?.failoverLimitedThreads !== true) return false;

          // Preserve account A's exact usage_limit error so exhausted failovers or alternate-account
          // errors settle cleanly on account A instead of blaming an alternate account.
          if (failoverState.initialUsageLimitFailure === undefined) {
            failoverState.initialUsageLimitFailure = {
              signal: failoverInput.signal,
              title: failoverInput.title,
              error: failoverInput.error,
            };
          }

          // Refresh the refusing account in the background so future routing sees its limit promptly.
          yield* refreshFailedAccountInBackground(failedInstanceId);

          // Alternate accounts that refuse with usage_limit never emit a visible error turn item
          // (settlement blames the initial account), so durably record their refusal immediately.
          if (failedInstanceId !== run.providerInstanceId) {
            yield* recordSilentUsageLimitRefusal(failedInstanceId, usageLimit);
          }

          const switched = yield* selectNextFailoverCandidate({
            failedInstanceId,
            detachPreviousSession: failoverInput.detachPreviousSession,
            requireNativeResume: false,
            reasonCode: usageLimit.code,
          });
          if (switched) {
            if (failedInstanceId === run.providerInstanceId) {
              yield* recordSilentUsageLimitRefusal(failedInstanceId, usageLimit);
            }
            return true;
          }

          return false;
        },
      );

      const settleWithInitialUsageLimitOr = (
        fallback: Parameters<typeof settleStartFailure>[0],
        refused = false,
      ) => settleStartFailure(failoverState.initialUsageLimitFailure ?? fallback, refused);

      const currentRoute = run.autoRoute;
      const initializedCwd = resolvedRuntimePolicy.cwd;
      const retryAutoStart =
        currentRoute === undefined ||
        Option.isNone(quotaRouting) ||
        Option.isNone(providerAdapters) ||
        run.restartContinuationOfRunId !== undefined ||
        providerThread.forkedFrom != null ||
        nativeForkTransfer !== undefined ||
        (attempt.reason !== "initial" && attempt.reason !== "retry") ||
        projection.attempts.some((candidate) => candidate.providerTurnId !== null) ||
        projection.providerTurns.length > 0 ||
        !initializedCwd
          ? undefined
          : Effect.fn("ProviderTurnStartService.retryRefusedAutoStart")(
              function* (
                phase: Pick<
                  Parameters<typeof retryRefusedAutoRun>[0],
                  "run" | "attempt" | "root" | "previousThread"
                >,
              ) {
                const parentId = projection.thread.lineage.parentThreadId;
                const delegated = currentRoute.workClass === "delegated";
                const taskId =
                  run.delegatedTaskId ??
                  (projection.thread.lineage.relationshipToParent === "subagent" &&
                  projection.thread.forkedFrom?.type === "node" &&
                  run.ordinal === 1
                    ? projection.thread.forkedFrom.nodeId
                    : undefined);
                const owner =
                  delegated && parentId !== null && taskId !== undefined
                    ? (yield* projectionStore.getThreadRecords(parentId, ["subagents"], {
                        subagentIds: [taskId],
                      })).subagents.find(
                        (task) =>
                          task.id === taskId &&
                          task.childThreadId === projection.thread.id &&
                          task.origin === "app_owned" &&
                          !task.remoteChild &&
                          task.runId !== null &&
                          task.status !== "cancelled" &&
                          task.status !== "completed" &&
                          task.status !== "failed" &&
                          task.status !== "interrupted",
                      )
                    : undefined;
                if (delegated && owner === undefined) return false;
                return yield* retryRefusedAutoRun({
                  ...phase,
                  ...(owner === undefined ? {} : { parentTask: owner }),
                  thread: projection.thread,
                  cwd: initializedCwd,
                  runtimeMode: resolvedRuntimePolicy.runtimeMode,
                  ...(owner?.workflowParticipation === undefined
                    ? {}
                    : {
                        workflow: owner.workflowParticipation,
                        declarationTaskId: owner.workflowParticipation.declaredBy ?? owner.id,
                      }),
                  ...(owner?.workflowRole === undefined ? {} : { role: owner.workflowRole }),
                  routes: quotaRouting.value,
                  adapters: providerAdapters.value,
                  sink: eventSink,
                  ids: idAllocator,
                });
              },
              Effect.catchCause((cause) =>
                Effect.logError("orchestration-v2.auto-retry-failed", { runId, cause }).pipe(
                  Effect.as(false),
                ),
              ),
            );

      const startAttempt = Effect.fn("ProviderTurnStartService.startAttempt")(function* () {
        const quotaOwnerRoute = ownedQuotaRoute(
          projection.thread.autoRouteOwnerRunId,
          activeRun,
          projection.runs,
        );
        const expectedRoute =
          activeRun.autoRoute !== undefined &&
          modelSelectionsEqual(activeRun.autoRoute.selection, activeRun.modelSelection)
            ? activeRun.autoRoute
            : quotaOwnerRoute;
        const expectedExecutionProfile =
          expectedRoute === null
            ? {}
            : {
                expectedExecutionProfile: {
                  instanceId: expectedRoute.selection.instanceId,
                  model: expectedRoute.selection.model,
                  options: expectedRoute.selection.options ?? [],
                },
              };
        const existingSessionProjection = projection.providerSessions.find(
          (candidate) => candidate.id === activeProviderSessionId,
        );
        const recoverSetupRefusal = Effect.fn("ProviderTurnStartService.recoverSetupRefusal")(
          function* (error: Error) {
            if (
              !retryAutoStart ||
              activeRun.providerInstanceId !== run.providerInstanceId ||
              activeProviderThread.nativeThreadRef !== null ||
              existingSessionProjection !== undefined
            )
              return "unproven" as const;
            const localRefusal =
              causedBy(
                error,
                (cause) =>
                  PROMPT_REFUSAL_TAGS.some((tag) => Predicate.isTagged(cause, tag)) ||
                  Predicate.isTagged(cause, "AcpModelSelectionError") ||
                  Predicate.isTagged(cause, "AcpCatalogUnavailableError") ||
                  Predicate.isTagged(cause, "CursorModelUnavailableError") ||
                  (Predicate.isTagged(cause, "ProviderSetupError") &&
                    "instanceId" in cause &&
                    cause.instanceId === run.providerInstanceId) ||
                  (ProviderAdapter.isTurnStartError(cause) &&
                    cause.beforePrompt === true &&
                    cause.runId === run.id &&
                    cause.providerThreadId === providerThread.id),
              ) || isConfirmedPreSendOptionOrModelRejection(error);
            if (!localRefusal) return "unproven" as const;
            const usageLimit = usageLimitFailureFromError(error);
            if (usageLimit !== undefined) {
              yield* refreshFailedAccountInBackground(activeRun.providerInstanceId);
              yield* recordSilentUsageLimitRefusal(activeRun.providerInstanceId, usageLimit);
            }
            return (yield* retryAutoStart({
              run,
              attempt,
              root: rootNode,
              previousThread: providerThread,
            }))
              ? ("replaced" as const)
              : ("refused" as const);
          },
        );
        // Only a session that was already running can hold output it buffered for a wake.
        const sessionWasLive = yield* providerSessions.isLive(activeProviderSessionId);
        const brokenNativeThread = activeProviderThread.status === "error";
        // Opened without the broken native id, a session that was not live starts fresh.
        const opensFreshSession =
          brokenNativeThread && activeProviderThread.nativeThreadRef !== null && !sessionWasLive;
        const sessionResult = yield* Effect.result(
          providerSessions
            .open({
              threadId: projection.thread.id,
              providerSessionId: activeProviderSessionId,
              modelSelection: activeRun.modelSelection,
              runtimePolicy: activeRuntimePolicy,
              ...(existingSessionProjection === undefined
                ? {}
                : { resumeFromSession: existingSessionProjection }),
              ...(activeProviderThread.nativeThreadRef?.nativeId == null || brokenNativeThread
                ? {}
                : { initialNativeThreadId: activeProviderThread.nativeThreadRef.nativeId }),
              ...(activeProviderThread.nativeMetadata?.itemIdentityVersion === undefined
                ? {}
                : {
                    initialProviderItemIdentityVersion:
                      activeProviderThread.nativeMetadata.itemIdentityVersion,
                  }),
              ...(activeProviderThread.pinnedSystemInstructions == null
                ? {}
                : {
                    initialPinnedSystemInstructions: activeProviderThread.pinnedSystemInstructions,
                  }),
            })
            .pipe(withStartStepTimeout("open its session")),
        );
        if (sessionResult._tag === "Failure") {
          const failure = sessionResult.failure;
          // Cool down the account that failed to open, whichever way the run then settles: a run
          // already moved off a limited account settles with that account's error instead.
          if (
            makeProviderFailure({ cause: failure, class: "provider_error" }).code ===
            AUTH_REFRESH_FAILED_FAILURE_CODE
          ) {
            const now = yield* DateTime.now;
            yield* recordSilentUsageLimitRefusal(activeRun.providerInstanceId, {
              class: "provider_error",
              code: AUTH_REFRESH_FAILED_FAILURE_CODE,
              message: "",
              retryable: true,
              resetAt: DateTime.formatIso(
                DateTime.add(now, { milliseconds: AUTH_REFRESH_FAILURE_COOLDOWN_MS }),
              ),
            });
          }
          const refusal = yield* recoverSetupRefusal(failure);
          if (refusal === "replaced") return { _tag: "stop" as const };
          const unproven =
            refusal === "unproven" && failure._tag !== "ProviderStartStepTimeoutError";
          if (
            unproven &&
            (yield* tryFailoverOnUsageLimit({
              signal: "provider-session-open-failure",
              title: "Provider session failed to open",
              error: failure,
              detachPreviousSession: false,
            }))
          ) {
            return { _tag: "retry_failover" as const };
          }
          // Auto had no other route, but a setup step that passes can still open this one.
          const passes =
            unproven || (refusal === "refused" && causedBy(failure, isRetryableSetupError));
          if (
            passes &&
            failoverState.initialUsageLimitFailure === undefined &&
            retriesLater(failure)
          ) {
            return yield* failure;
          }
          yield* settleWithInitialUsageLimitOr(
            {
              signal: "provider-session-open-failure",
              title: "Provider session failed to open",
              error: failure,
            },
            refusal === "refused",
          );
          return { _tag: "stop" as const };
        }
        const session = sessionResult.success;
        if (activeProviderSessionId !== providerSessionId) {
          openedAlternateSessionId = activeProviderSessionId;
        }
        if (!(yield* isCurrentAttemptInStatus("starting"))) {
          yield* detachOpenedAlternateSession("Detaching failover session for superseded run.");
          runFailoverStates.delete(runId);
          return { _tag: "stop" as const };
        }
        const cutTurn = unsettledStoppedProviderTurn(
          { runs: projection.runs, providerTurns },
          activeRun,
          activeProviderThread,
        );
        if (
          cutTurn !== undefined &&
          session.nativeTurnKept !== undefined &&
          !(yield* (
            session
              .nativeTurnKept({
                providerThread: activeProviderThread,
                nativeTurnId: cutTurn.nativeTurnId,
              })
              // As when the turn ends: an unknown answer resends the request rather than losing it.
              .pipe(Effect.orElseSucceed(() => false))
          ))
        ) {
          // Settle it as a Stop would: mark the request dropped and take back its inline context, so
          // this turn resends both. Starting again reads the settled state.
          const occurredAt = yield* DateTime.now;
          const allocateEventId = () =>
            idAllocator.allocate.event({ threadId: projection.thread.id });
          // Its attempt starts before it delivers anything, so later inline deliveries are its own,
          // including handoffs carried from an earlier run that they still target.
          const cutStartedAt =
            projection.attempts.find((candidate) => candidate.id === cutTurn.run.activeAttemptId)
              ?.startedAt ?? cutTurn.run.startedAt;
          const settled = yield* eventSink.writeIfRunCurrent({
            threadId: projection.thread.id,
            runId: run.id,
            activeAttemptId: attempt.id,
            expectedStatus: "starting",
            events: [
              {
                id: yield* allocateEventId(),
                type: "provider-turn.updated" as const,
                threadId: projection.thread.id,
                runId: cutTurn.run.id,
                nodeId: cutTurn.turn.nodeId,
                providerInstanceId: cutTurn.run.providerInstanceId,
                occurredAt,
                payload: { ...cutTurn.turn, promptDropped: true as const },
              },
              ...(yield* Effect.forEach(
                projection.contextHandoffs.filter(
                  (handoff) =>
                    handoff.delivery?.status === "inline" &&
                    handoff.delivery.nativeThreadId ===
                      activeProviderThread.nativeThreadRef?.nativeId &&
                    (handoff.targetRunId === cutTurn.run.id ||
                      (cutStartedAt !== null &&
                        DateTime.isGreaterThanOrEqualTo(handoff.updatedAt, cutStartedAt))),
                ),
                ({ delivery: _delivery, ...handoff }) =>
                  Effect.map(allocateEventId(), (id) => ({
                    id,
                    type: "context-handoff.updated" as const,
                    threadId: projection.thread.id,
                    runId: cutTurn.run.id,
                    providerInstanceId: cutTurn.run.providerInstanceId,
                    occurredAt,
                    payload: { ...handoff, updatedAt: occurredAt },
                  })),
              )),
            ],
          });
          if (!settled.committed) {
            yield* detachOpenedAlternateSession("Detaching failover session for superseded run.");
            runFailoverStates.delete(runId);
            return { _tag: "stop" as const };
          }
          // The restarted start captures the same baseline; never let the two write at once.
          yield* baseline;
          return { _tag: "cut_turn_settled" as const };
        }
        type ProviderThreadLoadOutcome =
          | {
              readonly _tag: "loaded";
              readonly providerThread: OrchestrationV2ProviderThread;
            }
          | { readonly _tag: "retry_failover" }
          | { readonly _tag: "stop" };
        const loadFromProvider = Effect.fn("ProviderTurnStartService.loadFromProvider")(function* (
          load: Effect.Effect<
            OrchestrationV2ProviderThread,
            ProviderAdapter.ProviderAdapterV2Error | ProviderStartStepTimeoutError
          >,
        ): Effect.fn.Return<
          ProviderThreadLoadOutcome,
          | ProviderAdapter.ProviderAdapterV2Error
          | ProviderTurnStartError
          | EventSink.EventSinkWriteError
          | EventSink.EventSinkStreamError
          | IdAllocator.IdAllocatorV2AllocationError
          | ProjectionStore.ProjectionStoreV2Error
        > {
          const loaded = yield* Effect.result(
            load.pipe(withStartStepTimeout("load the conversation")),
          );
          if (loaded._tag === "Success") {
            return { _tag: "loaded" as const, providerThread: loaded.success };
          }
          const refusal = yield* recoverSetupRefusal(loaded.failure);
          if (refusal === "replaced") return { _tag: "stop" as const };
          if (refusal === "unproven" && loaded.failure._tag !== "ProviderStartStepTimeoutError") {
            if (
              yield* tryFailoverOnUsageLimit({
                signal: "provider-thread-load-failure",
                title: "Provider turn failed to start",
                error: loaded.failure,
                detachPreviousSession: true,
              })
            ) {
              return { _tag: "retry_failover" as const };
            }
            if (
              failoverState.initialUsageLimitFailure === undefined &&
              retriesLater(loaded.failure) &&
              !outcomeUnknown(loaded.failure)
            ) {
              yield* detachOpenedAlternateSession(
                "Detaching failover session before retrying start.",
              );
              return yield* loaded.failure;
            }
          }
          yield* detachOpenedAlternateSession("Detaching failover session after start failure.");
          yield* settleWithInitialUsageLimitOr(
            {
              signal: "provider-thread-load-failure",
              title: "Provider turn failed to start",
              error: loaded.failure,
            },
            refusal === "refused",
          );
          return { _tag: "stop" as const };
        });
        let effectiveHandoffs = handoffs;
        let resumeFellBack = false;
        let refusedByAlternate = false;
        // Restricted reviews and read-only guest turns never expand host skills into the prompt.
        const expandedText = yield* Effect.result(
          providerMessage.createdBy === "user" &&
            projection.thread.reviewAssignment === undefined &&
            !activeRuntimePolicy.readOnlyGuestShare
            ? providerSkills.expandSkillMentions({
                text: providerMessage.text,
                instanceId: activeRun.providerInstanceId,
                cwd: activeRuntimePolicy.cwd,
                settings: resolveProjectSettings(
                  yield* serverSettings.getSettings,
                  projection.thread.projectId,
                ).settings,
              })
            : Effect.succeed(providerMessage.text),
        );
        if (expandedText._tag === "Failure") {
          yield* detachOpenedAlternateSession(
            "Detaching failover session after shared skill load failure.",
          );
          if (
            failoverState.initialUsageLimitFailure === undefined &&
            retriesLater(expandedText.failure)
          ) {
            return yield* expandedText.failure;
          }
          yield* settleWithInitialUsageLimitOr({
            signal: "shared-skill-load-failure",
            title: "Shared skill could not be loaded",
            error: expandedText.failure,
            message: expandedText.failure.message,
          });
          return { _tag: "stop" as const };
        }
        const messageText = withMessageSenderNote(
          providerMessage,
          projectComposerContextForProvider({
            text: expandedText.success,
            records: providerMessage.context?.records ?? [],
          }),
        );
        const slashCommand = isSlashCommandMessage(providerMessage);
        const goalDriver =
          session.driver === "codex" ||
          session.driver === "claudeAgent" ||
          session.providerSession.capabilities.turns.supportsNativeGoals === true;
        const goalCommand = goalDriver && parseGoalCommand(providerMessage) !== null;
        // Part of the user text, so every way a turn starts carries it, after the user's own words.
        const userText =
          run.outputSchema === undefined || goalCommand || isProviderCommand(providerMessage)
            ? messageText
            : `${messageText}\n\n${outputInstructions(run.outputSchema)}`;
        // A session that was closing while this one opened may have recorded what it stopped since
        // this turn's first read.
        const { runs: currentRuns } = yield* projectionStore.getThreadRecords(input.threadId, [
          "runs",
        ]);
        // Text a continuation carries beyond the bare resume prompt, such as the ids of delegated
        // tasks its cut turn started, reaches the agent only when the turn is sent as a prompt.
        const noteContinuation =
          (run.restartContinuationOfRunId !== undefined &&
            message.text !== CONTINUE_PROMPT &&
            !isCompactionCommandMessage(message)) ||
          isRestartNoteContinuation(
            run,
            currentRuns,
            projection.providerTurns,
            projection.attempts,
          );
        // A wake may drain output its session buffered instead of sending this text, and a
        // continuation without a note may resume natively: neither is sure to tell the agent.
        const sendsNoPrompt =
          (sessionWasLive &&
            message.createdBy === "agent" &&
            message.creationSource === "provider") ||
          (run.restartContinuationOfRunId !== undefined && !noteContinuation);
        const owedBackgroundWork = sendsNoPrompt
          ? []
          : pendingRestartCancelledBackgroundWork({
              runs: currentRuns,
              providerTurns: projection.providerTurns,
              compactionMessageIds: () =>
                new Set(
                  projection.messages
                    .filter(
                      (candidate) =>
                        isSlashCommandMessage(candidate) ||
                        isCompactionCommandMessage(candidate) ||
                        (goalDriver && parseGoalCommand(candidate) !== null),
                    )
                    .map((candidate) => candidate.id),
                ),
              run,
              attempts: projection.attempts,
              conversation: conversationProviderThreadIds(
                providerThread,
                projection.providerThreads,
              ),
            });
        const backgroundWorkNote = promptBackgroundWorkNote(
          owedBackgroundWork,
          noteContinuation ? message.text : "",
        );
        let compactionMessageIdSet: ReadonlySet<string> | undefined;
        const compactionMessageIds = () =>
          (compactionMessageIdSet ??= new Set(
            projection.messages.filter(isSlashCommandMessage).map((candidate) => candidate.id),
          ));
        // The turn start context omits settled tasks, so read them only after a Stop disposed some.
        // A failed read fails the start: a turn that ran without the note would count as telling it.
        const stoppedRunIds = projection.runs
          .filter(
            (source) =>
              source.providerThreadId === run.providerThreadId && cohortWasStopped(source),
          )
          .map((source) => source.id);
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
        const recoveryNotice = recoveryNotices.get(projection.thread.id);
        recoveryNotices.delete(projection.thread.id);
        const restartNote = [
          recoveryNotice ?? "",
          backgroundWorkNote.text,
          stoppedTasks.length === 0 ? "" : stoppedDelegatedTasksNote(stoppedTasks),
          restartRetryNotices(run.id, projection.turnItems).at(-1)?.delivery === "unconfirmed"
            ? RESTART_RESEND_NOTE
            : "",
        ]
          .filter((part) => part !== "")
          .join("\n\n");
        // Every top-level Auto turn carries the brief; adapters also restore it after native compaction.
        const autoBriefed =
          quotaOwnerRoute !== null &&
          !goalCommand &&
          !userText.trimStart().startsWith("/") &&
          isListedThreadLineage(projection.thread.lineage) &&
          projection.thread.delegatedFrom === undefined;
        const tokenCap = yield* handoffTokenCapConfig.pipe(
          Effect.orElseSucceed(() => DEFAULT_HANDOFF_TOKEN_CAP),
        );
        const handoffContextForThread = (loadedProviderThread: OrchestrationV2ProviderThread) => {
          const measuredContext = latestNativeContextUsage(projection, activeProviderThread);
          const previousSelection =
            measuredContext?.modelSelection ??
            projection.runs.findLast(
              (source) =>
                source.ordinal < run.ordinal &&
                source.startedAt !== null &&
                source.providerThreadId === activeProviderThread.id,
            )?.modelSelection;
          const sameSelection =
            previousSelection === undefined ||
            modelSelectionsEqual(previousSelection, activeRun.modelSelection);
          const sameNativeThread =
            activeProviderThread.nativeThreadRef !== null &&
            loadedProviderThread.nativeThreadRef?.nativeId ===
              activeProviderThread.nativeThreadRef.nativeId;
          const threadUsage =
            loadedProviderThread.contextUsage ?? activeProviderThread.contextUsage;
          const previousUsage = measuredContext
            ? { ...threadUsage, ...measuredContext.usage }
            : threadUsage;
          const reuseTelemetry =
            sameSelection ||
            (previousSelection !== undefined &&
              session.canReuseContextUsage?.(previousSelection, activeRun.modelSelection) === true);
          const knownModelWindow = session.getModelContextWindow?.(
            activeRun.modelSelection,
            activeRuntimePolicy.cwd,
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
              handoff.toProviderThreadId === activeProviderThread.id &&
              handoff.delivery?.nativeThreadId === loadedProviderThread.nativeThreadRef?.nativeId &&
              handoff.delivery?.status !== "pending",
          );
          const deliveredItemIds = new Set(
            settledHandoffs.flatMap((handoff) => handoff.delivery?.itemIds ?? []),
          );
          const coveredItemIds = new Set([
            ...deliveredItemIds,
            ...settledHandoffs.flatMap((handoff) => handoff.delivery?.omittedItemIds ?? []),
          ]);
          const deliveredAttemptIds = new Set(
            projection.providerTurns
              .filter(isDeliveredProviderTurn)
              .map((turn) => turn.runAttemptId),
          );
          const droppedAttemptIds = new Set(
            projection.providerTurns
              .filter((turn) => !isDeliveredProviderTurn(turn))
              .map((turn) => turn.runAttemptId),
          );
          const acceptedAttempts = projection.attempts.filter(
            (source) =>
              source.providerThreadId === activeProviderThread.id &&
              deliveredAttemptIds.has(source.id),
          );
          const nativeInputRunIds = new Set(
            acceptedAttempts
              .filter(
                (source) =>
                  source.nativeThreadId !== undefined &&
                  source.nativeThreadId === loadedProviderThread.nativeThreadRef?.nativeId,
              )
              .map((source) => source.runId),
          );
          const legacyInputRunIds = new Set(
            acceptedAttempts
              .filter((source) => source.nativeThreadId === undefined)
              .map((source) => source.runId),
          );
          const legacyRecoveredRunIds = new Set(
            projection.runs
              .filter(
                (source) =>
                  source.providerThreadId === activeProviderThread.id &&
                  settledHandoffs.some(
                    (handoff) =>
                      handoff.strategy === "full_thread_summary" &&
                      handoff.fromProviderThreadIds.includes(activeProviderThread.id) &&
                      source.ordinal >= handoff.coveredRunOrdinals.from &&
                      source.ordinal <= handoff.coveredRunOrdinals.to,
                  ),
              )
              .map((source) => source.id),
          );
          // Row identity survives recovery; only accepted native input and delivered history occupy the new session.
          const nativeContextEstimate = Effect.gen(function* () {
            return sameNativeThread
              ? (yield* projectionStore.getTurnStartHistory(input.threadId)).reduce((sum, item) => {
                  const acceptedNatively =
                    item.providerThreadId === activeProviderThread.id &&
                    item.runId !== null &&
                    (nativeInputRunIds.has(item.runId) ||
                      (legacyInputRunIds.has(item.runId) &&
                        !coveredItemIds.has(item.id) &&
                        !legacyRecoveredRunIds.has(item.runId)));
                  if (
                    item.runId === run.id ||
                    (!acceptedNatively && !deliveredItemIds.has(item.id))
                  )
                    return sum;
                  const historical = historicalMessage(item);
                  const nativeAttachments =
                    item.type === "user_message" && acceptedNatively
                      ? attachmentTokenAllowance(item.attachments)
                      : 0;
                  return (
                    sum +
                    (historical === null ? 0 : estimateTextTokens(historical.text)) +
                    nativeAttachments
                  );
                }, 0)
              : 0;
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
              source.providerThreadId === activeProviderThread.id &&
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
            missedRuns,
            missedRunIds,
            budget: Effect.gen(function* () {
              return handoffBudget({
                tokenCap,
                modelContextWindow,
                userText: restartNote === "" ? userText : `${restartNote}\n\n${userText}`,
                attachments: providerMessage.attachments,
                providerThread: budgetProviderThread,
                nativeContextEstimate:
                  budgetProviderThread.contextUsage?.usedTokens === undefined
                    ? yield* nativeContextEstimate
                    : 0,
              });
            }),
          };
        };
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
            const handoffs =
              missedItems.length === 0 || resumeFellBack
                ? []
                : [
                    yield* contextHandoffService.prepareProviderHandoff({
                      threadId: projection.thread.id,
                      targetRunId: run.id,
                      transferId: null,
                      fromProviderThreadIds: [activeProviderThread.id],
                      toProviderThreadId: activeProviderThread.id,
                      fromProviderInstanceId: activeRun.providerInstanceId,
                      toProviderInstanceId: activeRun.providerInstanceId,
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
            const messagesById = new Map(
              projection.messages.map((message) => [message.id, message]),
            );
            let lastPromptOrdinal = 0;
            for (const attempt of acceptedAttempts) {
              if (missedRunIds.has(attempt.runId)) continue;
              const source = runsById.get(attempt.runId);
              if (source === undefined) continue;
              const message = messagesById.get(source.userMessageId);
              if (message !== undefined && isSlashCommandMessage(message)) continue;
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
            const handoff = yield* contextHandoffService.prepareProviderHandoff({
              threadId: projection.thread.id,
              targetRunId: run.id,
              transferId,
              fromProviderThreadIds: [providerThread.id],
              toProviderThreadId: activeProviderThread.id,
              fromProviderInstanceId: providerThread.providerInstanceId,
              toProviderInstanceId: activeRun.providerInstanceId,
              coveredRunOrdinals: { from, to: Math.max(from, run.ordinal - 1) },
              strategy: "full_thread_summary",
              runs: projection.runs,
              items: [
                ...(boundary === 0
                  ? yield* ContextHandoffService.readInheritedHandoffItems(
                      projectionStore,
                      projection.thread,
                    )
                  : []),
                ...history.filter((item) =>
                  item.runId === null
                    ? boundary === 0
                    : projection.runs.some(
                        (source) =>
                          source.id === item.runId &&
                          source.ordinal >= boundary &&
                          source.ordinal < run.ordinal &&
                          source.status !== "rolled_back",
                      ),
                ),
              ],
              createdAt,
            });
            return { handoff, transferId, createdAt };
          },
        );
        const recoveryHandoff = yield* Effect.cached(prepareRecoveryHandoff());
        const withRecoveryHandoff = (handoff: OrchestrationV2ContextHandoff) => {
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
        const loadResult: ProviderThreadLoadOutcome = yield* Effect.gen(function* () {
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
              sourceProviderThread.providerInstanceId === activeRun.providerInstanceId &&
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
              const forked = yield* Effect.result(
                session
                  .forkThread({
                    sourceProviderThread,
                    sourceProviderTurns: sourceProjection.providerTurns.filter(
                      (turn) =>
                        turn.runAttemptId === null || !rolledBackAttemptIds.has(turn.runAttemptId),
                    ),
                    targetThreadId: projection.thread.id,
                    modelSelection: activeRun.modelSelection,
                    runtimePolicy: activeRuntimePolicy,
                    ...(sourceProviderTurn === undefined
                      ? {}
                      : { providerTurnId: sourceProviderTurn.id }),
                  })
                  .pipe(withStartStepTimeout("load the conversation")),
              );
              if (forked._tag === "Success") {
                return { _tag: "loaded" as const, providerThread: forked.success };
              }
              // A fork copies native history, so a refused one carries the context portably.
              if (ProviderAdapter.refusesHistoryFromAnotherAccount(forked.failure)) {
                yield* Effect.logWarning("Forking provider context through a handoff", {
                  driver: session.driver,
                  providerThreadId: activeProviderThread.id,
                  runId,
                  reason: "history_from_another_account",
                  errorTag: forked.failure._tag,
                });
              } else {
                if (
                  yield* tryFailoverOnUsageLimit({
                    signal: "provider-thread-load-failure",
                    title: "Provider turn failed to start",
                    error: forked.failure,
                    detachPreviousSession: true,
                  })
                ) {
                  return { _tag: "retry_failover" as const };
                }
                if (
                  failoverState.initialUsageLimitFailure === undefined &&
                  input.willRetry === true
                ) {
                  return yield* forked.failure;
                }
                if (!(yield* isCurrentAttemptInStatus("starting"))) {
                  yield* detachOpenedAlternateSession(
                    "Detaching failover session for superseded run.",
                  );
                  runFailoverStates.delete(runId);
                  return { _tag: "stop" as const };
                }
                // Retries are spent (e.g. the source's native session is gone): start fresh with portable history.
                yield* Effect.logWarning("Starting a native fork in a fresh native session", {
                  driver: session.driver,
                  providerThreadId: activeProviderThread.id,
                  sourceProviderThreadId: sourceProviderThread.id,
                  runId,
                  errorTag: forked.failure._tag,
                });
                nativeForkFailure = makeProviderFailure({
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
              toProviderThreadId: activeProviderThread.id,
              fromProviderInstanceId: sourceRun.providerInstanceId,
              toProviderInstanceId: activeRun.providerInstanceId,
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
                ...expectedExecutionProfile,
                threadId: projection.thread.id,
                title: projection.thread.title,
                modelSelection: activeRun.modelSelection,
                runtimePolicy: activeRuntimePolicy,
                providerSessionId: activeProviderSessionId,
                existingProviderThread: nativeForkFailed
                  ? { ...activeProviderThread, nativeThreadRef: null, forkedFrom: null }
                  : { ...activeProviderThread, forkedFrom: null },
                // The failed fork may have left the adapter's session half-switched.
                ...(nativeForkFailed ? { forceNewNativeThread: true } : {}),
              }),
            );
            if (loaded._tag !== "loaded") return loaded;
            portableForkFallback = handoff;
            effectiveHandoffs = [handoff, ...effectiveHandoffs];
            yield* eventSink.write({
              events: [
                {
                  id: yield* idAllocator.allocate.event(),
                  type: "context-handoff.updated",
                  threadId: projection.thread.id,
                  runId: run.id,
                  providerInstanceId: activeRun.providerInstanceId,
                  occurredAt: createdAt,
                  payload: handoff,
                },
                {
                  id: yield* idAllocator.allocate.event(),
                  type: "context-transfer.updated",
                  threadId: projection.thread.id,
                  runId: run.id,
                  providerInstanceId: activeRun.providerInstanceId,
                  occurredAt: createdAt,
                  payload: {
                    ...nativeForkTransfer,
                    targetProviderInstanceId: activeRun.providerInstanceId,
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
                        id: yield* idAllocator.allocate.event(),
                        type: "turn-item.updated" as const,
                        threadId: projection.thread.id,
                        runId: run.id,
                        providerInstanceId: activeRun.providerInstanceId,
                        occurredAt: createdAt,
                        payload: {
                          id: idAllocator.derive.runSignalTurnItem({
                            runId,
                            signal: "native-fork-fallback",
                          }),
                          threadId: projection.thread.id,
                          runId,
                          nodeId: rootNode.id,
                          providerThreadId: activeProviderThread.id,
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
          if (activeProviderThread.nativeThreadRef === null) {
            // Pass the stored provider row for adoption; adapter-minted duplicates make activeProviderThreadId flap.
            return yield* loadFromProvider(
              session.ensureThread({
                ...expectedExecutionProfile,
                threadId: projection.thread.id,
                title: projection.thread.title,
                modelSelection: activeRun.modelSelection,
                runtimePolicy: activeRuntimePolicy,
                providerSessionId: activeProviderSessionId,
                existingProviderThread: activeProviderThread,
              }),
            );
          }
          const uncertainDelivery = projection.contextHandoffs.some(
            (handoff) =>
              handoff.toProviderThreadId === activeProviderThread.id &&
              handoff.delivery?.nativeThreadId === activeProviderThread.nativeThreadRef?.nativeId &&
              handoff.delivery?.status === "pending",
          );
          const rejectedHistory = yield* Effect.gen(function* () {
            if (session.driver !== "codex") return false;
            const acceptedAttemptIds = new Set(
              projection.providerTurns
                .filter(isDeliveredProviderTurn)
                .map((turn) => turn.runAttemptId),
            );
            const previous = projection.runs.findLast(
              (source) =>
                source.providerThreadId === activeProviderThread.id &&
                source.ordinal < run.ordinal &&
                source.activeAttemptId !== null &&
                acceptedAttemptIds.has(source.activeAttemptId),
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
              if (previousAttempt.nativeThreadId !== activeProviderThread.nativeThreadRef?.nativeId)
                return false;
            } else if (
              projection.contextHandoffs.some(
                (handoff) =>
                  handoff.toProviderThreadId === activeProviderThread.id &&
                  handoff.strategy === "full_thread_summary" &&
                  handoff.delivery?.nativeThreadId ===
                    activeProviderThread.nativeThreadRef?.nativeId &&
                  handoff.coveredRunOrdinals.to >= previous.ordinal,
              )
            )
              return false;
            // The native resume RPC can succeed while persisted input still rejects every turn.
            return (yield* projectionStore.getTurnStartHistory(input.threadId, [previous.id])).some(
              (item) =>
                item.type === "error" &&
                item.nodeId === previous.rootNodeId &&
                (item.failure.code === "invalid_encrypted_content" ||
                  classifyCodexManagedError(item.failure.message)?.code ===
                    "invalid_encrypted_content"),
            );
          });
          // A fresh session would orphan background work still running on the native thread.
          const hasPendingWork = (thread: OrchestrationV2ProviderThread) =>
            session.hasPendingBackgroundWorkForThread?.(thread, { includeSubagents: true }) ??
            session.hasPendingBackgroundWork ??
            Effect.succeed(false);
          const failForPendingWork = loadFromProvider(
            Effect.fail(
              new ProviderAdapter.ProviderAdapterTurnStartError({
                driver: session.driver,
                threadId: projection.thread.id,
                providerThreadId: activeProviderThread.id,
                runId,
                cause: new ContextHandoffBackgroundWorkError(),
              }),
            ),
          );
          if (rejectedHistory && (yield* hasPendingWork(activeProviderThread))) {
            return yield* failForPendingWork;
          }
          // A provider that cannot truncate rolls back into a fresh native session holding none of the kept turns.
          const nativeSessionLacksKeptTurns =
            !session.providerSession.capabilities.checkpointing.providerCanRollbackConversation &&
            nativeSessionMissesKeptTurns(projection, activeProviderThread, activeRun);
          // Dispatch prepares no import handoff for a session import: its history is in the native session.
          const importedNativeSession =
            projection.thread.historyOrigin === "v1_import" &&
            !projection.providerTurns.some(
              (turn) =>
                turn.providerThreadId === activeProviderThread.id && isDeliveredProviderTurn(turn),
            ) &&
            !projection.contextHandoffs.some(
              (handoff) =>
                handoff.toProviderThreadId === activeProviderThread.id &&
                handoff.strategy === "manual_context",
            );
          const resumed = yield* Effect.result(
            uncertainDelivery || nativeSessionLacksKeptTurns || rejectedHistory
              ? Effect.fail(
                  new ProviderAdapter.ProviderAdapterTurnStartError({
                    driver: session.driver,
                    threadId: projection.thread.id,
                    providerThreadId: activeProviderThread.id,
                    runId,
                    cause: uncertainDelivery
                      ? "Uncertain native history injection"
                      : nativeSessionLacksKeptTurns
                        ? "Native session holds none of the kept conversation"
                        : "Rejected native history",
                  }),
                )
              : Effect.gen(function* () {
                  const transcriptBytes = projection.messages.reduce(
                    (sum, candidate) => sum + Buffer.byteLength(candidate.text),
                    0,
                  );
                  const priorTimeouts = projection.turnItems.filter(
                    (item) =>
                      item.type === "error" &&
                      item.failure.message.startsWith(RESUME_TIMEOUT_MESSAGE_PREFIX),
                  ).length;
                  const loadPerCpu = yield* yield* HostLoadPerCpu;
                  const resume = session.resumeThread({
                    ...expectedExecutionProfile,
                    providerThread: activeProviderThread,
                    threadId: projection.thread.id,
                    modelSelection: activeRun.modelSelection,
                    runtimePolicy: activeRuntimePolicy,
                    importedNativeSession,
                  });
                  // This server's session on another account can still hold the writer lock, as
                  // after a usage-limit failover, so it is asked to let go before one retry.
                  return yield* resume.pipe(
                    Effect.catchTags({
                      ProviderAdapterThreadInUseError: (inUse) =>
                        providerSessions
                          .releaseProviderThreadElsewhere({
                            providerSessionId: session.providerSessionId,
                            threadId: projection.thread.id,
                            providerThread: activeProviderThread,
                          })
                          .pipe(
                            Effect.flatMap((released) => (released ? resume : Effect.fail(inUse))),
                          ),
                    }),
                    withStartStepTimeout(
                      RESUME_STEP,
                      resumeTimeoutMinutes({
                        transcriptBytes,
                        priorTimeouts,
                        loadPerCpu,
                      }),
                    ),
                  );
                }),
          );
          if (resumed._tag === "Success") {
            const context = handoffContextForThread(resumed.success);
            context.budget = yield* Effect.cached(context.budget);
            resumedHandoffContext = context;
            resumedRetryHandoff = yield* prepareRetryHandoff(context);
            const fits = yield* deliverContextHandoffs({
              handoffs: [...handoffs, ...resumedRetryHandoff.handoffs],
              providerThread: { ...resumed.success, id: activeProviderThread.id },
              budget: context.budget,
              deferInline: slashCommand,
              alreadyDeliveredItemIds: context.deliveredItemIds,
              persist: () => Effect.void,
            }).pipe(
              Effect.as(true),
              Effect.catchTags({ ContextHandoffBudgetError: () => Effect.succeed(false) }),
            );
            if (fits) return { _tag: "loaded" as const, providerThread: resumed.success };
            const freshThread = { ...resumed.success, nativeThreadRef: null };
            const freshContext = handoffContextForThread(freshThread);
            const { handoff } = yield* recoveryHandoff;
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
            if (!fitsFresh) return { _tag: "loaded" as const, providerThread: resumed.success };
            if (yield* hasPendingWork(resumed.success)) return yield* failForPendingWork;
          }
          // An immediate usage-limit refusal on resume switches accounts instead of retrying the same one.
          if (
            resumed._tag === "Failure" &&
            resumed.failure._tag !== "ProviderStartStepTimeoutError" &&
            (yield* tryFailoverOnUsageLimit({
              signal: "provider-thread-load-failure",
              title: "Provider turn failed to start",
              error: resumed.failure,
              detachPreviousSession: true,
            }))
          ) {
            return { _tag: "retry_failover" as const };
          }
          // History this account may not replay continues in a fresh session with a handoff.
          const refusedHistory =
            resumed._tag === "Failure" &&
            ProviderAdapter.refusesHistoryFromAnotherAccount(resumed.failure);
          // If an alternate account fails to resume after failover, do not blame it or run blank.
          if (
            resumed._tag === "Failure" &&
            failoverState.initialUsageLimitFailure !== undefined &&
            (!refusedHistory || activeRequiresNativeResume)
          ) {
            yield* detachOpenedAlternateSession("Detaching failover session after resume failure.");
            yield* settleWithInitialUsageLimitOr({
              signal: "provider-thread-load-failure",
              title: "Provider turn failed to start",
              error: resumed.failure,
            });
            return { _tag: "stop" as const };
          }
          // A provider that stalls on a resume would stall a fresh thread too.
          if (
            resumed._tag === "Failure" &&
            resumed.failure._tag === "ProviderStartStepTimeoutError"
          ) {
            yield* settleStartFailure({
              signal: "provider-thread-load-failure",
              title: "Provider turn failed to start",
              error: resumed.failure,
            });
            return { _tag: "stop" as const };
          }
          resumedHandoffContext = undefined;
          resumedRetryHandoff = undefined;
          if (!(yield* isCurrentAttemptInStatus("starting"))) {
            yield* detachOpenedAlternateSession("Detaching failover session for superseded run.");
            runFailoverStates.delete(runId);
            return { _tag: "stop" as const };
          }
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
            providerThreadId: activeProviderThread.id,
            runId,
            reason: uncertainDelivery
              ? "uncertain_history_delivery"
              : nativeSessionLacksKeptTurns
                ? "native_session_lacks_kept_turns"
                : rejectedHistory
                  ? "rejected_native_history"
                  : refusedHistory
                    ? "history_from_another_account"
                    : resumed._tag === "Success"
                      ? "handoff_budget_exhausted"
                      : "resume_failed",
            errorTag:
              resumed._tag === "Failure" ? resumed.failure._tag : "ContextHandoffBudgetError",
          });
          const replacement = yield* loadFromProvider(
            session.ensureThread({
              ...expectedExecutionProfile,
              threadId: projection.thread.id,
              title: projection.thread.title,
              modelSelection: activeRun.modelSelection,
              runtimePolicy: activeRuntimePolicy,
              providerSessionId: activeProviderSessionId,
              // Clear the native ref to force a fresh session while preserving row identity.
              existingProviderThread: { ...activeProviderThread, nativeThreadRef: null },
              // A fresh session that never loaded the broken history needs no replacement.
              ...(opensFreshSession && resumed._tag === "Failure"
                ? {}
                : { forceNewNativeThread: true }),
            }),
          );
          if (replacement._tag !== "loaded") return replacement;
          if (
            replacement.providerThread.nativeThreadRef?.nativeId != null &&
            replacement.providerThread.nativeThreadRef.driver ===
              activeProviderThread.nativeThreadRef?.driver &&
            replacement.providerThread.nativeThreadRef.nativeId ===
              activeProviderThread.nativeThreadRef.nativeId
          ) {
            // Never retried. Forget the load first, or the next turn would skip resume and start on
            // the reused session without this error or the recovery handoff.
            yield* providerSessions.forgetLoadedProviderThread({
              providerSessionId: session.providerSessionId,
              threadId: projection.thread.id,
              providerThread: replacement.providerThread,
              modelSelection: activeRun.modelSelection,
              runtimePolicy: activeRuntimePolicy,
            });
            yield* detachOpenedAlternateSession("Detaching failover session after start failure.");
            yield* settleWithInitialUsageLimitOr({
              signal: "provider-thread-load-failure",
              title: "Provider turn failed to start",
              error: new ProviderAdapter.ProviderAdapterProtocolError({
                driver: session.driver,
                detail:
                  "the provider returned its existing session when asked for a fresh one, so the conversation context could not be moved to a new session",
              }),
            });
            return { _tag: "stop" as const };
          }
          // An account switch saves its handoff with the run, once the check below proved it fits.
          if (refusedHistory && failoverState.initialUsageLimitFailure !== undefined) {
            refusedByAlternate = true;
            resumeFellBack = true;
            return replacement;
          }
          const { handoff, transferId, createdAt } = yield* recoveryHandoff;
          const previousRun = projection.runs.findLast(
            (candidate) =>
              candidate.providerThreadId === activeProviderThread.id &&
              candidate.ordinal < run.ordinal &&
              candidate.startedAt !== null,
          );
          // Stable per run so a retried start reuses the reserved run-start position.
          const handoffTurnItemId = idAllocator.derive.runSignalTurnItem({
            runId,
            signal: "resume-fallback-handoff",
          });
          const handoffTurnItem: OrchestrationV2TurnItem = {
            id: handoffTurnItemId,
            threadId: projection.thread.id,
            runId,
            nodeId: rootNode.id,
            providerThreadId: activeProviderThread.id,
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
            toProviderInstanceId: activeRun.providerInstanceId,
            fromModelSelections: previousRun === undefined ? [] : [previousRun.modelSelection],
            toModel: activeRun.modelSelection.model,
            strategy: handoff.strategy,
            summary: handoff.summaryText,
          };
          const replacementWrite = yield* eventSink.writeIfRunCurrent({
            threadId: projection.thread.id,
            runId: run.id,
            activeAttemptId: attempt.id,
            expectedStatus: "starting",
            events: [
              {
                id: yield* idAllocator.allocate.event(),
                type: "context-handoff.updated",
                threadId: projection.thread.id,
                runId: run.id,
                providerInstanceId: activeRun.providerInstanceId,
                occurredAt: createdAt,
                payload: handoff,
              },
              {
                id: yield* idAllocator.allocate.event(),
                type: "context-transfer.updated",
                threadId: projection.thread.id,
                runId: run.id,
                providerInstanceId: activeRun.providerInstanceId,
                occurredAt: createdAt,
                payload: {
                  id: transferId,
                  type: "provider_handoff",
                  sourceThreadId: projection.thread.id,
                  targetThreadId: projection.thread.id,
                  sourcePoint: { threadId: projection.thread.id },
                  basePoint: null,
                  sourceProviderInstanceId: providerThread.providerInstanceId,
                  targetProviderInstanceId: activeRun.providerInstanceId,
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
            ],
          });
          if (!replacementWrite.committed) {
            yield* detachOpenedAlternateSession("Detaching failover session for superseded run.");
            runFailoverStates.delete(runId);
            return { _tag: "stop" as const };
          }
          effectiveHandoffs = withRecoveryHandoff(handoff);
          resumeFellBack = true;
          recoveryTurnItem = handoffTurnItem;
          return replacement;
        });
        if (loadResult._tag !== "loaded") return loadResult;
        const loadedProviderThread = loadResult.providerThread;
        if (!(yield* isCurrentAttemptInStatus("starting"))) {
          yield* detachOpenedAlternateSession("Detaching failover session for superseded run.");
          runFailoverStates.delete(runId);
          return { _tag: "stop" as const };
        }
        let failoverHandoff: Effect.Success<typeof recoveryHandoff> | undefined;
        let handoffContext = resumedHandoffContext ?? handoffContextForThread(loadedProviderThread);
        if (
          refusedByAlternate ||
          (activeRun.providerInstanceId !== run.providerInstanceId &&
            !activeCanResumeNatively &&
            !resumeFellBack &&
            portableForkFallback === undefined &&
            providerThread.nativeThreadRef !== null &&
            projection.runs.some(
              (source) =>
                source.ordinal < run.ordinal && source.providerThreadId === providerThread.id,
            ))
        ) {
          const preparedFailoverHandoff = yield* Effect.result(recoveryHandoff);
          let handoffFits = false;
          let handoffFailureReason: "handoff_preparation_failed" | "handoff_budget_exceeded" =
            "handoff_preparation_failed";
          let handoffFailureCause: unknown =
            preparedFailoverHandoff._tag === "Failure"
              ? preparedFailoverHandoff.failure
              : undefined;
          if (preparedFailoverHandoff._tag === "Success") {
            handoffContext.budget = yield* Effect.cached(handoffContext.budget);
            const budgetCheck = yield* Effect.result(
              deliverContextHandoffs({
                handoffs: withRecoveryHandoff(preparedFailoverHandoff.success.handoff),
                providerThread: { ...loadedProviderThread, id: activeProviderThread.id },
                budget: handoffContext.budget,
                alreadyDeliveredItemIds: handoffContext.deliveredItemIds,
                persist: () => Effect.void,
              }).pipe(
                Effect.as(true),
                Effect.catchTags({ ContextHandoffBudgetError: () => Effect.succeed(false) }),
              ),
            );
            if (budgetCheck._tag === "Success" && budgetCheck.success) {
              handoffFits = true;
            } else {
              handoffFailureReason =
                budgetCheck._tag === "Success"
                  ? "handoff_budget_exceeded"
                  : "handoff_preparation_failed";
              handoffFailureCause =
                budgetCheck._tag === "Failure" ? budgetCheck.failure : "ContextHandoffBudgetError";
            }
          }
          if (preparedFailoverHandoff._tag === "Success" && handoffFits) {
            failoverHandoff = preparedFailoverHandoff.success;
            effectiveHandoffs = withRecoveryHandoff(failoverHandoff.handoff);
            resumeFellBack = true;
          } else {
            yield* Effect.logWarning(
              "orchestration-v2.provider-turn-start.usage-limit-failover-handoff-failed",
              {
                threadId: projection.thread.id,
                runId: run.id,
                fromProviderInstanceId: providerThread.providerInstanceId,
                toProviderInstanceId: activeRun.providerInstanceId,
                reason: handoffFailureReason,
                cause: handoffFailureCause,
              },
            );
            const failedHandoffInstanceId = activeRun.providerInstanceId;
            yield* detachOpenedAlternateSession(
              `Detaching failover session on ${failedHandoffInstanceId} after recovery handoff could not carry conversation history.`,
            );
            if (
              yield* selectNextFailoverCandidate({
                failedInstanceId: failedHandoffInstanceId,
                detachPreviousSession: false,
                requireNativeResume: true,
                reasonCode: handoffFailureReason,
              })
            ) {
              return { _tag: "retry_failover" as const };
            }
            yield* settleWithInitialUsageLimitOr({
              signal: "provider-thread-load-failure",
              title: "Provider turn failed to start",
              error: new ProviderTurnStartError({
                runId: run.id,
                cause: handoffFailureCause,
              }),
            });
            return { _tag: "stop" as const };
          }
        }
        const retryHandoff = resumedRetryHandoff ?? (yield* prepareRetryHandoff(handoffContext));
        const carriesPendingContext =
          effectiveHandoffs.length > 0 ||
          retryHandoff.handoffs.length > 0 ||
          retryHandoff.attachments.length > 0 ||
          sideChatHandoff !== undefined ||
          restartNote !== "" ||
          noteContinuation;
        // Automatic recovery also carries the manual guard to ensure the stopped run is still latest.
        if (
          manualResume &&
          run.automaticContinuationOfRunId === undefined &&
          unsentResumeMessage === undefined &&
          session.resumeTurn === undefined &&
          !carriesPendingContext
        ) {
          yield* detachOpenedAlternateSession("Detaching failover session after resume failure.");
          yield* settleWithInitialUsageLimitOr({
            signal: "resume-unsupported",
            title: "Native resume is unavailable",
            error: new ProviderAdapter.ProviderResumeUnsupportedError({
              driver: session.driver,
              providerThreadId: activeProviderThread.id,
            }),
          });
          return { _tag: "stop" as const };
        }
        return {
          _tag: "ready" as const,
          session,
          loadedProviderThread,
          userText,
          slashCommand,
          goalCommand,
          noteContinuation,
          backgroundWorkNote,
          restartNote,
          autoBriefed,
          expectedRoute,
          expectedExecutionProfile,
          effectiveHandoffs,
          portableForkFallback,
          failoverHandoff,
          recoveryTurnItem,
          handoffContext,
          retryHandoff,
        };
      });

      const committed = yield* Effect.gen(function* () {
        let ready:
          | Extract<Effect.Success<ReturnType<typeof startAttempt>>, { readonly _tag: "ready" }>
          | undefined;
        while (ready === undefined) {
          const outcome = yield* startAttempt();
          if (outcome._tag === "cut_turn_settled") return CUT_TURN_SETTLED;
          if (outcome._tag === "stop") return undefined;
          if (outcome._tag === "ready") {
            ready = outcome;
          }
        }

        const {
          session,
          loadedProviderThread,
          userText,
          slashCommand,
          noteContinuation,
          backgroundWorkNote,
          restartNote,
          autoBriefed,
          expectedRoute,
          expectedExecutionProfile,
          effectiveHandoffs,
          portableForkFallback,
          failoverHandoff,
          recoveryTurnItem,
          handoffContext,
          retryHandoff,
        } = ready;
        const now = yield* DateTime.now;
        const { handoffUsage } = handoffContext;
        const failedOver = activeRun.providerInstanceId !== run.providerInstanceId;
        let latestThread = projection.thread;
        if (failedOver) {
          latestThread = yield* projectionStore.getThreadRecords(projection.thread.id, []).pipe(
            Effect.map((records) => records.thread),
            catchNonInterrupt((cause) =>
              Effect.logWarning("orchestration-v2.provider-turn-start.latest-thread-read-failed", {
                threadId: projection.thread.id,
                runId: run.id,
                cause,
              }).pipe(Effect.as(projection.thread)),
            ),
          );
        }
        const selectionUnchanged =
          failedOver &&
          latestThread.modelSelection !== undefined &&
          projection.thread.modelSelection !== undefined &&
          modelSelectionsEqual(latestThread.modelSelection, projection.thread.modelSelection);
        const runningThread = failedOver
          ? {
              ...latestThread,
              activeProviderThreadId: activeProviderThread.id,
              ...(selectionUnchanged
                ? {
                    providerInstanceId: activeRun.providerInstanceId,
                    modelSelection: activeRun.modelSelection,
                  }
                : latestThread.providerInstanceId === projection.thread.providerInstanceId
                  ? { providerInstanceId: activeRun.providerInstanceId }
                  : {}),
              updatedAt: now,
            }
          : projection.thread;
        const { starredMessageIds: _starredMessageIds, ...runningThreadEventPayload } =
          runningThread;
        const addedHandoffIds = [
          ...(portableForkFallback === undefined ? [] : [portableForkFallback.id]),
          ...(failoverHandoff === undefined ? [] : [failoverHandoff.handoff.id]),
        ];
        const runningProviderThread: OrchestrationV2ProviderThread = {
          ...loadedProviderThread,
          contextUsage: handoffUsage,
          id: activeProviderThread.id,
          driver: session.driver,
          providerInstanceId: activeRun.providerInstanceId,
          providerSessionId: activeProviderSessionId,
          appThreadId: projection.thread.id,
          ownerNodeId: activeProviderThread.ownerNodeId,
          firstRunOrdinal: activeProviderThread.firstRunOrdinal ?? activeRun.ordinal,
          lastRunOrdinal: activeRun.ordinal,
          handoffIds:
            addedHandoffIds.length === 0
              ? activeProviderThread.handoffIds
              : [...activeProviderThread.handoffIds, ...addedHandoffIds],
          forkedFrom:
            portableForkFallback === undefined && !failedOver
              ? activeProviderThread.forkedFrom
              : null,
          status: "active",
          createdAt: activeProviderThread.createdAt,
          updatedAt: now,
        };
        const runningRun: OrchestrationV2Run = {
          ...activeRun,
          providerThreadId: runningProviderThread.id,
          status: "running",
          startedAt: activeRun.startedAt ?? now,
        };
        const runningAttempt: OrchestrationV2RunAttempt = {
          ...activeAttempt,
          providerThreadId: runningProviderThread.id,
          ...(runningProviderThread.nativeThreadRef?.nativeId == null
            ? {}
            : { nativeThreadId: runningProviderThread.nativeThreadRef.nativeId }),
          // Recorded with the start: only a completed turn of this attempt proves the agent read it.
          backgroundWorkNote: backgroundWorkNote.told,
          status: "running",
          startedAt: now,
          startedModes: {
            runtimeMode: runningThread.runtimeMode,
            interactionMode: runningThread.interactionMode,
          },
        };
        const runningRootNode: OrchestrationV2ExecutionNode = {
          ...rootNode,
          providerThreadId: runningProviderThread.id,
          status: "running",
          startedAt: now,
        };
        const events: Array<OrchestrationV2DomainEvent> = [
          ...(failedOver
            ? [
                {
                  id: yield* idAllocator.allocate.event(),
                  type: "thread.provider-switched" as const,
                  threadId: projection.thread.id,
                  providerInstanceId: activeRun.providerInstanceId,
                  occurredAt: now,
                  payload: runningThreadEventPayload,
                },
              ]
            : []),
          ...(failoverHandoff === undefined
            ? []
            : [
                {
                  id: yield* idAllocator.allocate.event(),
                  type: "context-handoff.updated" as const,
                  threadId: projection.thread.id,
                  runId: run.id,
                  providerInstanceId: activeRun.providerInstanceId,
                  occurredAt: failoverHandoff.createdAt,
                  payload: failoverHandoff.handoff,
                },
                {
                  id: yield* idAllocator.allocate.event(),
                  type: "context-transfer.updated" as const,
                  threadId: projection.thread.id,
                  runId: run.id,
                  providerInstanceId: activeRun.providerInstanceId,
                  occurredAt: failoverHandoff.createdAt,
                  payload: {
                    id: failoverHandoff.transferId,
                    type: "provider_handoff" as const,
                    sourceThreadId: projection.thread.id,
                    targetThreadId: projection.thread.id,
                    sourcePoint: { threadId: projection.thread.id },
                    basePoint: null,
                    sourceProviderInstanceId: providerThread.providerInstanceId,
                    targetProviderInstanceId: activeRun.providerInstanceId,
                    targetRunId: run.id,
                    status: "resolved_portable" as const,
                    resolution: {
                      strategy: "portable_context" as const,
                      contextHandoffId: failoverHandoff.handoff.id,
                    },
                    createdBy: "system" as const,
                    error: null,
                    createdAt: failoverHandoff.createdAt,
                    updatedAt: failoverHandoff.createdAt,
                    consumedAt: null,
                  },
                },
              ]),
          {
            id: yield* idAllocator.allocate.event(),
            type: "provider-session.updated",
            threadId: projection.thread.id,
            driver: session.driver,
            providerInstanceId: activeRun.providerInstanceId,
            occurredAt: now,
            payload: session.providerSession,
          },
          {
            id: yield* idAllocator.allocate.event(),
            type: "provider-thread.updated",
            threadId: projection.thread.id,
            driver: session.driver,
            providerInstanceId: activeRun.providerInstanceId,
            occurredAt: now,
            payload: runningProviderThread,
          },
          ...(nativeForkTransfer === undefined ||
          portableForkFallback !== undefined ||
          runningProviderThread.nativeThreadRef === null
            ? []
            : [
                {
                  id: yield* idAllocator.allocate.event(),
                  type: "context-transfer.updated" as const,
                  threadId: projection.thread.id,
                  runId: run.id,
                  driver: session.driver,
                  providerInstanceId: activeRun.providerInstanceId,
                  occurredAt: now,
                  payload: {
                    ...nativeForkTransfer,
                    targetProviderInstanceId: activeRun.providerInstanceId,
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
                  id: yield* idAllocator.allocate.event(),
                  type: "turn-item.updated" as const,
                  threadId: projection.thread.id,
                  runId: run.id,
                  providerInstanceId: activeRun.providerInstanceId,
                  occurredAt: now,
                  payload: recoveryTurnItem,
                },
              ]),
          {
            id: yield* idAllocator.allocate.event(),
            type: "run.updated",
            threadId: projection.thread.id,
            runId: run.id,
            nodeId: rootNode.id,
            providerInstanceId: activeRun.providerInstanceId,
            occurredAt: now,
            payload: runningRun,
          },
          {
            id: yield* idAllocator.allocate.event(),
            type: "run-attempt.updated",
            threadId: projection.thread.id,
            runId: run.id,
            nodeId: rootNode.id,
            providerInstanceId: activeRun.providerInstanceId,
            occurredAt: now,
            payload: runningAttempt,
          },
          {
            id: yield* idAllocator.allocate.event(),
            type: "node.updated",
            threadId: projection.thread.id,
            runId: run.id,
            nodeId: rootNode.id,
            providerInstanceId: activeRun.providerInstanceId,
            occurredAt: now,
            payload: runningRootNode,
          },
        ];
        const runningWrite = yield* eventSink.writeIfRunCurrent({
          threadId: projection.thread.id,
          runId: run.id,
          activeAttemptId: attempt.id,
          expectedStatus: "starting",
          events,
        });
        if (!runningWrite.committed) {
          runFailoverStates.delete(runId);
          return undefined;
        }
        openedAlternateSessionId = null;
        runFailoverStates.delete(runId);
        const activeRunControls =
          runningProviderThread.id === providerThread.id
            ? runControls
            : makeRunControls({
                threadId: projection.thread.id,
                runId: run.id,
                attemptId: attempt.id,
                providerThreadId: runningProviderThread.id,
                runOrdinal: run.ordinal,
                worktreePath: projection.thread.worktreePath,
                inheritedBackgroundTurnItems,
              });
        return {
          session,
          userText,
          slashCommand,
          noteContinuation,
          restartNote,
          autoBriefed,
          expectedRoute,
          expectedExecutionProfile,
          effectiveHandoffs,
          handoffContext,
          retryHandoff,
          runningThread,
          runningProviderThread,
          runningRun,
          runningAttempt,
          runningRootNode,
          activeRunControls,
        };
      }).pipe(
        Effect.onExit(() =>
          detachOpenedAlternateSession("Detaching uncommitted failover session."),
        ),
      );
      if (committed === undefined) {
        return;
      }
      if (committed === CUT_TURN_SETTLED) {
        return CUT_TURN_SETTLED;
      }

      const {
        session,
        userText,
        slashCommand,
        noteContinuation,
        restartNote,
        autoBriefed,
        expectedRoute,
        expectedExecutionProfile,
        effectiveHandoffs,
        handoffContext,
        retryHandoff,
        runningThread,
        runningProviderThread,
        runningRun,
        runningAttempt,
        runningRootNode,
        activeRunControls,
      } = committed;
      const {
        sameNativeThread,
        deliveredItemIds,
        acceptedAttempts,
        nativeInputRunIds,
        legacyInputRunIds,
        budget,
      } = handoffContext;
      // Delegated (app_owned) children run their own runs; routing them here ingests their items twice.
      const routableSubagents = projection.subagents.filter(
        (subagent) =>
          subagent.origin === "provider_native" &&
          RunExecutionService.canRouteRelatedSubagent(subagent.status),
      );
      const persistHandoff = Effect.fn("ProviderTurnStartService.persist")(function* (
        handoff: OrchestrationV2ContextHandoff,
      ) {
        const updatedAt = yield* DateTime.now;
        yield* eventSink.write({
          events: [
            {
              id: yield* idAllocator.allocate.event(),
              type: "context-handoff.updated",
              threadId: projection.thread.id,
              runId: run.id,
              providerInstanceId: activeRun.providerInstanceId,
              occurredAt: updatedAt,
              payload: { ...handoff, updatedAt },
            },
          ],
        });
      });
      let inlineDeliveredHandoffs: ReadonlyArray<OrchestrationV2ContextHandoff> = [];
      let promptDroppedOnTerminal = false;
      const inlineDeliveryLock = yield* Semaphore.make(1);
      const retryHandoffIds = new Set(retryHandoff.handoffs.map((handoff) => handoff.id));
      const prepareTurn = Effect.fn("ProviderTurnStartService.prepareTurn")(
        function* (turnInput: ProviderAdapter.ProviderAdapterV2TurnInput, compact: boolean) {
          const delivery = yield* deliverContextHandoffs({
            handoffs: [...effectiveHandoffs, ...retryHandoff.handoffs],
            deferInline: compact || slashCommand,
            providerThread: runningProviderThread,
            budget,
            alreadyDeliveredItemIds: deliveredItemIds,
            ...(session.injectHistory === undefined
              ? {}
              : {
                  inject: (history: ProviderAdapter.ProviderAdapterV2HistoricalContext) =>
                    session.injectHistory!({
                      providerThread: runningProviderThread,
                      ...history,
                    }),
                }),
            persist: persistHandoff,
          });
          // Like history, the side chat context waits for a turn that sends a prompt.
          const sideChatContext =
            sideChatHandoff === undefined || compact || slashCommand
              ? ""
              : sideChatHandoff.summaryText;
          const selection = turnInput.modelSelection;
          let autoBrief: string | null = null;
          const canBrief =
            autoBriefed &&
            !compact &&
            Option.isSome(mcpSessions) &&
            (yield* mcpSessions.value.read(projection.thread.id))?.capabilities?.has(
              "orchestration",
            ) === true;
          if (canBrief) {
            autoBrief = yield* readQuotaCoordinatorBrief({
              routing: Option.getOrNull(accountRouting),
              projectId: projection.thread.projectId,
              requesterThreadId: projection.thread.id,
              cwd: activeRuntimePolicy.cwd,
              registered: new Set(
                Option.isNone(providerAdapters) ? [] : yield* providerAdapters.value.list(),
              ),
              runtimeMode: activeRuntimePolicy.runtimeMode,
              driver: session.driver,
              selection,
            });
          }
          // Record inline handoffs before startTurn so an immediate dropped terminal can restore them.
          inlineDeliveredHandoffs = [
            ...delivery.inlineHandoffs.map((handoff) =>
              retryHandoffIds.has(handoff.id)
                ? { ...handoff, status: "superseded" as const }
                : handoff,
            ),
            ...(sideChatContext === "" || sideChatHandoff === undefined ? [] : [sideChatHandoff]),
          ];
          const context = [delivery.context, sideChatContext, restartNote]
            .filter((part) => part !== "")
            .join("\n\n");
          const { restartContinuationOfRunId: _resumedRunId, ...promptedInput } = turnInput;
          const startInput = {
            ...(noteContinuation ? promptedInput : turnInput),
            ...(autoBrief === null ? {} : { autoModeInstructions: autoBrief }),
          };
          // Inline context needs a prompt to carry it, so a resume with context sends one instead.
          const { resume: _resume, ...contextInput } = startInput;
          const missedAttachments =
            compact || slashCommand
              ? []
              : retryHandoff.attachments.filter(
                  (missed) =>
                    !turnInput.message.attachments.some((current) => current.id === missed.id),
                );
          // Like pending history, pending images need a prompt; native resume carries none.
          const prompted =
            context !== "" ||
            missedAttachments.length > 0 ||
            (turnInput.resume === true &&
              run.automaticContinuationOfRunId !== undefined &&
              session.resumeTurn === undefined);
          // A resume that must be prompted still needs a request, or the agent has nothing to do.
          const requestText =
            turnInput.resume && prompted && userText === "" ? RESUME_PROMPT : userText;
          const text = slashCommand ? userText : withInlineContext(context, requestText);
          const unsent = delivery.unsent.pipe(
            Effect.catchCause(() =>
              Effect.logWarning("Failed to restore unsent context handoffs", { runId: run.id }),
            ),
          );
          const nativeThreadId = runningProviderThread.nativeThreadRef?.nativeId;
          return {
            turnInput: {
              ...(prompted ? contextInput : startInput),
              ...expectedExecutionProfile,
              ...(expectedRoute === null
                ? {}
                : {
                    verifyAutoFunding: (Option.isNone(providerRegistry) ||
                    Option.isNone(accountRouting) ||
                    Option.isNone(providerAdapters)
                      ? Effect.fail(
                          new AutoQuotaFundingUnverified({
                            message: "Auto could not recheck provider funding.",
                          }),
                        )
                      : providerAdapters.value.list().pipe(
                          Effect.flatMap((registered) =>
                            verifyInitializedAutoRoute({
                              registered: new Set(registered),
                              decision: expectedRoute,
                              threadId: projection.thread.id,
                              projectId: projection.thread.projectId,
                              cwd: turnInput.runtimePolicy.cwd,
                              accounts: accountRouting.value,
                              registry: providerRegistry.value,
                            }),
                          ),
                        )
                    ).pipe(
                      Effect.mapError((cause) =>
                        ProviderAdapter.executionProfileRefusal(session.driver, turnInput, cause),
                      ),
                    ),
                  }),
              message: {
                ...turnInput.message,
                text,
                ...(missedAttachments.length === 0
                  ? {}
                  : { attachments: [...missedAttachments, ...turnInput.message.attachments] }),
              },
              ...(text === userText ? {} : { inlineContextLength: text.length - userText.length }),
            },
            // Failed delivery bookkeeping must not stop live ingestion.
            // The provider took the launch even when a terminal dropped its inline prompt.
            accepted: inlineDeliveryLock.withPermits(1)(
              Effect.suspend(() =>
                promptDroppedOnTerminal
                  ? Effect.void
                  : Effect.forEach(
                      [
                        delivery.delivered,
                        ...(sideChatContext === "" ||
                        sideChatHandoff === undefined ||
                        nativeThreadId == null
                          ? []
                          : [
                              persistHandoff({
                                ...sideChatHandoff,
                                toProviderThreadId: runningProviderThread.id,
                                delivery: {
                                  nativeThreadId,
                                  status: "inline" as const,
                                  itemIds: [],
                                },
                              }),
                            ]),
                      ],
                      (record) =>
                        record.pipe(
                          Effect.catchCause(() =>
                            Effect.logWarning(
                              "Failed to record accepted context handoff delivery",
                              {
                                runId: run.id,
                                deliveryStatus: "pending",
                              },
                            ),
                          ),
                        ),
                      { discard: true },
                    ),
              ),
            ),
            // Clear pending handoff markers for a prompt never sent so the next turn retains the native session.
            notAccepted: (error) =>
              error === undefined || refusedBeforePrompt(error) ? unsent : Effect.void,
          } satisfies RunExecutionService.RunExecutionServiceV2PreparedTurn;
        },
        Effect.mapError((cause) =>
          cause._tag === "ProviderAdapterTurnStartError"
            ? cause
            : new ProviderAdapter.ProviderAdapterTurnStartError({
                driver: session.driver,
                threadId: projection.thread.id,
                providerThreadId: runningProviderThread.id,
                runId: run.id,
                cause,
              }),
        ),
      );
      return runExecution.startRootRun({
        ...(retryAutoStart === undefined || runningRun.providerInstanceId !== run.providerInstanceId
          ? {}
          : {
              retryRefusedAutoStart: () =>
                retryAutoStart({
                  run: runningRun,
                  attempt: runningAttempt,
                  root: runningRootNode,
                  previousThread: runningProviderThread,
                }),
            }),
        commandId: CommandId.make(`command:effect:provider-turn.start:${run.id}`),
        appThread: runningThread,
        planFailureRecovery: (failure, now) =>
          planRoutingRecovery(runningThread, runningRun, failure, now),
        providerSessionId: activeProviderSessionId,
        session,
        prepareTurn,
        run: runningRun,
        rootNode: runningRootNode,
        checkpointScope,
        providerThread: runningProviderThread,
        attempt: runningAttempt,
        attemptId: attempt.id,
        baseline,
        loadInheritedBackgroundTurnItems: activeRunControls.loadInheritedBackgroundTurnItems,
        relatedThreadIds: routableSubagents.flatMap((subagent) =>
          subagent.childThreadId === null ? [] : [subagent.childThreadId],
        ),
        relatedProviderThreadIds: routableSubagents.flatMap((subagent) =>
          subagent.providerThreadId === null ? [] : [subagent.providerThreadId],
        ),
        providerTurnOrdinal:
          Math.max(
            0,
            ...projection.providerTurns
              .filter((turn) => turn.providerThreadId === runningProviderThread.id)
              .map((turn) => turn.ordinal),
          ) + 1,
        resume: manualResume && unsentResumeMessage === undefined,
        nativeThreadHasTurns:
          nativeInputRunIds.size > 0 ||
          (legacyInputRunIds.size > 0 &&
            sameNativeThread &&
            !acceptedAttempts.some((source) => source.nativeThreadId !== undefined)),
        shouldStartProviderTurn: activeRunControls.shouldStartProviderTurn,
        shouldFinalizeRun: activeRunControls.shouldFinalizeRun,
        hasUnpairedRunInterruptRequest: activeRunControls.hasUnpairedRunInterruptRequest,
        loadRunInterruptReason: activeRunControls.loadRunInterruptReason,
        hasWorkspaceMoved: activeRunControls.hasWorkspaceMoved,
        loadDroppedInlineHandoffs: () =>
          inlineDeliveryLock.withPermits(1)(
            Effect.sync(() => {
              promptDroppedOnTerminal = true;
              return inlineDeliveredHandoffs;
            }),
          ),
        loadUnsettledWork: activeRunControls.loadUnsettledWork,
        message: {
          messageId: message.id,
          text: userText,
          attachments: providerMessage.attachments,
          createdBy: message.createdBy,
          creationSource: message.creationSource,
          ...(message.scheduledTaskId === undefined
            ? {}
            : { scheduledTaskId: message.scheduledTaskId }),
          ...(message.senderThreadId === undefined
            ? {}
            : { senderThreadId: message.senderThreadId }),
        },
        modelSelection: activeRun.modelSelection,
        runtimePolicy: activeRuntimePolicy,
        // Only a start the adapter knows stopped before the prompt can be resent without running it twice.
        startFailure: (error) => {
          const routing = routingStartFailure(error, runningRun);
          if (routing !== undefined) return Effect.succeed(routing);
          return refusedBeforePrompt(error)
            ? Effect.map(input.waitDuringStart, (wait) => unstartedTurnFailure(error, wait))
            : Effect.succeed(makeProviderFailure({ cause: error, class: "provider_error" }));
        },
      });
    });

    const adopt = Effect.fn("ProviderTurnStartService.adopt")(
      function* (input: { readonly threadId: ThreadId; readonly runId: RunId }) {
        const notAdoptable = (cause: string) =>
          new ProviderTurnStartError({ runId: input.runId, cause });
        const projection = yield* projectionStore.getTurnStartContext(input.threadId, input.runId);
        const run = projection.runs.find((candidate) => candidate.id === input.runId);
        if (run === undefined || run.status !== "running") {
          return yield* notAdoptable(`Run ${input.runId} is not running.`);
        }
        const rootNode = projection.nodes.find((candidate) => candidate.id === run.rootNodeId);
        const attempt = projection.attempts.find(
          (candidate) => candidate.id === run.activeAttemptId,
        );
        const providerThread = projection.providerThreads.find(
          (candidate) => candidate.id === run.providerThreadId,
        );
        const message = projection.messages.find((candidate) => candidate.id === run.userMessageId);
        const checkpointScope = projection.checkpointScopes.find(
          (candidate) => candidate.id === rootNode?.checkpointScopeId,
        );
        if (
          rootNode === undefined ||
          attempt === undefined ||
          providerThread === undefined ||
          providerThread.providerSessionId === null ||
          message === undefined ||
          checkpointScope === undefined
        ) {
          return yield* notAdoptable(`Run ${run.id} is missing its execution projection state.`);
        }
        const providerTurn = projection.providerTurns
          .filter(
            (turn) =>
              turn.runAttemptId === attempt.id &&
              turn.providerThreadId === providerThread.id &&
              turn.status === "running",
          )
          .toSorted((left, right) => left.ordinal - right.ordinal)
          .at(-1);
        if (providerTurn?.nativeTurnRef == null) {
          return yield* notAdoptable(`Run ${run.id} has no running provider turn to take over.`);
        }
        const providerSessionId = providerThread.providerSessionId;
        const runtimePolicyResolved = yield* runtimePolicy
          .resolve({ thread: projection.thread, modelSelection: run.modelSelection, run })
          .pipe(Effect.mapError((cause) => new ProviderTurnStartError({ runId: run.id, cause })));
        const inheritedBackgroundTurnItems = yield* projectionStore
          .getRuntimeRecoveryProjection(projection.thread.id)
          .pipe(
            Effect.map((current) =>
              RunExecutionService.selectInheritedBackgroundTurnItems({
                threadId: current.thread.id,
                currentProviderThreadId: providerThread.id,
                currentRunOrdinal: run.ordinal,
                runs: current.runs,
                turnItems: current.turnItems,
              }),
            ),
          );
        const runControls = makeRunControls({
          threadId: projection.thread.id,
          runId: run.id,
          attemptId: attempt.id,
          providerThreadId: providerThread.id,
          runOrdinal: run.ordinal,
          worktreePath: projection.thread.worktreePath,
          inheritedBackgroundTurnItems,
        });
        const existingSessionProjection = projection.providerSessions.find(
          (candidate) => candidate.id === providerSessionId,
        );
        const session = yield* providerSessions
          .open({
            threadId: projection.thread.id,
            providerSessionId,
            modelSelection: run.modelSelection,
            runtimePolicy: runtimePolicyResolved,
            ...(existingSessionProjection === undefined
              ? {}
              : { resumeFromSession: existingSessionProjection }),
            ...(providerThread.nativeThreadRef?.nativeId == null
              ? {}
              : { initialNativeThreadId: providerThread.nativeThreadRef.nativeId }),
            ...(providerThread.nativeMetadata?.itemIdentityVersion === undefined
              ? {}
              : {
                  initialProviderItemIdentityVersion:
                    providerThread.nativeMetadata.itemIdentityVersion,
                }),
            adoptRunningProcess: true,
          })
          .pipe(Effect.mapError((cause) => new ProviderTurnStartError({ runId: run.id, cause })));
        if (session.adoptTurn === undefined) {
          yield* providerSessions.close(providerSessionId).pipe(
            Effect.ignore({
              log: "Error",
              message: "Could not close a provider session that cannot take over its turn.",
            }),
          );
          return yield* notAdoptable(`Provider ${session.driver} cannot take over a running turn.`);
        }
        const routableSubagents = projection.subagents.filter((subagent) =>
          RunExecutionService.canRouteRelatedSubagent(subagent.status),
        );
        const pendingRequests = yield* projectionStore.getPendingProviderTurnRequests(
          input.threadId,
          providerTurn.id,
        );
        yield* runExecution
          .startRootRun({
            commandId: CommandId.make(`command:effect:provider-turn.adopt:${run.id}`),
            appThread: projection.thread,
            planFailureRecovery: (failure, now) =>
              planRoutingRecovery(projection.thread, run, failure, now),
            providerSessionId,
            session,
            run,
            rootNode,
            checkpointScope,
            providerThread,
            attempt,
            attemptId: attempt.id,
            loadInheritedBackgroundTurnItems: runControls.loadInheritedBackgroundTurnItems,
            relatedThreadIds: routableSubagents.flatMap((subagent) =>
              subagent.childThreadId === null ? [] : [subagent.childThreadId],
            ),
            relatedProviderThreadIds: routableSubagents.flatMap((subagent) =>
              subagent.providerThreadId === null ? [] : [subagent.providerThreadId],
            ),
            providerTurnOrdinal: providerTurn.ordinal,
            shouldStartProviderTurn: runControls.shouldStartProviderTurn,
            shouldFinalizeRun: runControls.shouldFinalizeRun,
            hasUnpairedRunInterruptRequest: runControls.hasUnpairedRunInterruptRequest,
            loadRunInterruptReason: runControls.loadRunInterruptReason,
            message: {
              messageId: message.id,
              text: message.text,
              attachments: message.attachments,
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
            runtimePolicy: runtimePolicyResolved,
            startFailure: (error) =>
              Effect.succeed(makeProviderFailure({ cause: error, class: "provider_error" })),
            adoptRunningTurn: {
              providerTurn,
              turnItems: projection.turnItems.filter(
                (item) => item.providerTurnId === providerTurn.id,
              ),
              runtimeRequests: pendingRequests,
              runProviderTurns: projection.providerTurns.filter(
                (turn) =>
                  turn.runAttemptId === attempt.id && turn.providerThreadId === providerThread.id,
              ),
              runTurnItems: projection.turnItems,
            },
          })
          .pipe(Effect.mapError((cause) => new ProviderTurnStartError({ runId: run.id, cause })));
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
          const cwd =
            thread.worktreePath ??
            (yield* projects
              .getById(thread.projectId, { includeDeleted: true })
              .pipe(Effect.map((project) => Option.getOrUndefined(project)?.workspaceRoot)));
          // Settling a turn a restart cut off changes what a start reads, so it starts once more.
          const sinceWake = yield* awakeSinceWake;
          const afterWake = sinceWake !== undefined && sinceWake < AFTER_WAKE_START_MS;
          const waitDuringStart = Effect.map(yield* watchWait, (wait): StartWait => ({
            ...wait,
            afterWake,
          }));
          let readySetupContents: string | undefined;
          while (true) {
            const startOnce = start(
              { ...input, readySetupContents, waitDuringStart },
              captureStartingRun,
            );
            const startSettled = startOnce.pipe(
              Effect.filterOrElse(
                (started) => started !== CUT_TURN_SETTLED,
                () => startOnce,
              ),
              Effect.map((started) => (started === CUT_TURN_SETTLED ? undefined : started)),
            );
            const providerTurn = yield* cwd === undefined
              ? startSettled
              : withTurnStartReservation(
                  fileSystem,
                  path,
                  path.resolve(cwd),
                  thread.worktreePath === null
                    ? startSettled
                    : withWorkspaceLease(path.resolve(thread.worktreePath), startSettled),
                );
            if (providerTurn === undefined) return;
            if ("ready" in providerTurn) {
              // Setup opens a terminal, which acquires the workspace lease itself.
              if (!(yield* providerTurn.ready)) return;
              readySetupContents = providerTurn.receiptContents;
              continue;
            }
            if ("worktreeSetup" in providerTurn) {
              yield* providerTurn.worktreeSetup;
              return;
            }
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
            return;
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
      adopt,
      releaseAdoptedOutput: Effect.fn("ProviderTurnStartService.releaseAdoptedOutput")(function* (
        providerSessionId: ProviderSessionId,
      ) {
        const session = yield* providerSessions
          .get(providerSessionId)
          .pipe(
            Effect.catch((cause) =>
              Effect.logError("Could not read a taken-over provider session", cause).pipe(
                Effect.as(Option.none()),
              ),
            ),
          );
        const release = Option.getOrUndefined(session)?.releaseAdoptedOutput;
        if (release === undefined) return false;
        return yield* release;
      }),
      abandonAdoption: Effect.fn("ProviderTurnStartServiceV2.abandonAdoption")(
        (providerSessionId: ProviderSessionId) =>
          // Like a server shutdown, so adopted runs are left to restart recovery, not failed.
          providerSessions
            .release({
              providerSessionId,
              reason: "server_shutdown",
              detail: "The provider process could not be taken over after the update.",
            })
            .pipe(
              Effect.ignore({
                log: "Error",
                message: "Could not close a provider session whose takeover failed.",
              }),
            ),
      ),
      start: startWithWorkspaceLease,
      failStartingRun: Effect.fn("ProviderTurnStartService.failStartingRun")(
        function* ({ threadId, runId, attemptId, rootNodeId, cause }) {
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
          // A provider's error names the reason; our own start bookkeeping errors mean nothing to
          // a user, so they get the generic message below and stay in the server logs.
          if (cause instanceof Error && !isProviderTurnStartError(cause)) {
            return yield* settleUnstartedRunFailure(
              { projection, run, attempt, rootNode },
              {
                signal: "provider-turn-start-failure",
                title: "Provider turn failed to start",
                error: cause,
              },
            );
          }
          yield* settleRunBeforeStart({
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
              failure: makeProviderFailure({ message: START_GAVE_UP_MESSAGE }),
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
