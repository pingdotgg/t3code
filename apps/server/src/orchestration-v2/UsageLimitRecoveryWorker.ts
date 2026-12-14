import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { CommandId, MessageId, type RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  AUTH_REFRESH_FAILED_FAILURE_CODE,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ServerCommand,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  isProviderInstanceBackgroundAllowed,
  type ServerSettings as ServerSettingsValue,
} from "@t3tools/contracts/settings";
import { limitRecoveryDeclined, snoozeHoldsStop } from "@t3tools/shared/orchestrationV2ThreadError";
import { resolveSelectableModel } from "@t3tools/shared/model";
import { canAccountRun } from "@t3tools/shared/serverSettings";
import { AUTH_REFRESH_FAILURE_COOLDOWN_MS, usageHoldMs } from "@t3tools/shared/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as ProviderMcp from "../provider/ProviderMcp.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as DueHint from "../scheduling/DueHint.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  AccountRouting,
  type AccountRoutingContext,
  type AccountEligibility,
  accountsWithRoom,
  autoLimitFailoverTarget,
  MIN_FAILOVER_WAIT_MS,
  hasActiveAuthRefreshCooldown,
  type McpSignIns,
  nextAutoFailoverRoomAt,
  nextScheduledFallbackFailoverRoomAt,
  readMcpSignIns,
  runLiftsScope,
  modelWithRoom,
  nextAccountRoomAt,
  recoveryRoomAt,
  routeAccount,
  scheduledFallbackFailoverTarget,
} from "./AccountRouting.ts";
import {
  boundedCandidates,
  type DispatchRecorder,
  evidenceKey,
  makeDispatchRecorder,
  recordStopDecision,
  recordDispatchFailure,
} from "./StopDecisionEvidence.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import { hashUnit } from "./NetworkRecoveryPlan.ts";
import { CONTINUE_PROMPT } from "./RestartContinuation.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import { routineSpan } from "@t3tools/shared/observability";

export const MAX_OVERDUE_ARM_MS = 24 * 60 * 60 * 1000;

// No event announces a lift (Try again, or a run that got an answer), so a resume waiting on one
// checks again this often.
const LIFT_RECHECK_MS = 60_000;

// A resume that hits a usage limit again waits this much longer past the reset each time, so a
// provider that keeps reporting a near reset cannot be hammered. The cap bounds the wait.
const RESUME_BACKOFF_BASE_MS = 30_000;
const RESUME_BACKOFF_CAP_MS = 30 * 60_000;

/**
 * Full-jitter backoff after `failures` resumes in a row hit a limit again, derived from the stop so
 * every sweep reads the same instant: a random draw would move the due time each tick.
 */
export function resumeBackoffMs(failures: number, seed: string): number {
  if (failures <= 0) return 0;
  const ceiling = Math.min(RESUME_BACKOFF_CAP_MS, RESUME_BACKOFF_BASE_MS * 2 ** (failures - 1));
  return Math.floor(hashUnit(seed) * ceiling);
}

/** The first instant the reset-time resume may run: the reset, plus the backoff its failed resumes earned. */
export function limitResumeNotBeforeMs(
  thread: Pick<
    ProjectionStore.ProjectionLimitRecoveryCandidate,
    "id" | "latestRunId" | "usageLimitResetAt" | "latestRunResumeDepth"
  >,
): number {
  const resetMs = Date.parse(thread.usageLimitResetAt ?? "");
  return (
    resetMs +
    resumeBackoffMs(
      thread.latestRunResumeDepth ?? 0,
      `${thread.id}:${thread.latestRunId}:${thread.usageLimitResetAt}`,
    )
  );
}

type ArmCommand = Extract<
  OrchestrationV2ServerCommand,
  { readonly type: "thread.limit-recovery.arm" }
>;
type DispatchCommand = Extract<OrchestrationV2ServerCommand, { readonly type: "message.dispatch" }>;

/** Where the thread's next turn runs, and when it has room there (see `recoveryRoomAt`). */
export interface LimitRecoveryTarget {
  readonly selection: ModelSelection;
  readonly roomAtMs: number;
}

export function limitRecoveryCommand(
  thread: ProjectionStore.ProjectionLimitRecoveryCandidate,
  autoResume: boolean,
  nowMs: number,
  snooze = false,
  target: LimitRecoveryTarget | null = null,
): ArmCommand | DispatchCommand | null {
  if (
    thread.status !== "failed" ||
    thread.lastErrorClass !== "usage_limit" ||
    !thread.latestRunId ||
    !thread.usageLimitResetAt ||
    thread.archivedAt !== null ||
    thread.settledOverride === "settled" ||
    thread.pendingRuntimeRequest !== null
  )
    return null;
  const resetMs = Date.parse(thread.usageLimitResetAt);
  // An already-expired window reported with a fresh failure cannot start a retry loop.
  if (
    !Number.isFinite(resetMs) ||
    resetMs <= DateTime.toEpochMillis(thread.latestRunCompletedAt ?? thread.updatedAt)
  )
    return null;
  const identity = `${thread.id}:${thread.latestRunId}:${resetMs}`;
  const recovery = thread.limitRecovery;
  if (recovery?.runId !== thread.latestRunId || recovery.resetAt !== thread.usageLimitResetAt) {
    if (nowMs - resetMs > MAX_OVERDUE_ARM_MS) return null;
    if (!autoResume && (!snooze || resetMs <= nowMs)) return null;
    return {
      type: "thread.limit-recovery.arm",
      commandId: CommandId.make(`limit-arm:${identity}`),
      threadId: thread.id,
      limitRecovery: {
        runId: thread.latestRunId,
        resetAt: thread.usageLimitResetAt,
        // Settings never turn auto-resume off on the person's behalf; leaving it out keeps it unset.
        ...(autoResume ? { autoResume } : {}),
        snooze: snooze && resetMs > nowMs,
      },
    };
  }
  // Before the reset, the next turn may still run where it has room: on a model or account the
  // limit does not hold, or where it stopped once the hold there lifted.
  const early = resetMs > nowMs ? target : null;
  if (
    !recovery.autoResume ||
    // The resume refuses a thread moved to another account since its stop.
    (thread.latestRunProviderInstanceId != null &&
      thread.latestRunProviderInstanceId !== thread.providerInstanceId) ||
    (resetMs > nowMs && (early === null || early.roomAtMs > nowMs)) ||
    // Resumes that hit the limit again back off past the reset instead of retrying on it.
    (early === null && nowMs < limitResumeNotBeforeMs(thread)) ||
    (thread.snoozedUntil != null && DateTime.toEpochMillis(thread.snoozedUntil) > nowMs)
  )
    return null;
  // The target is part of an early resume's id, so a refused one does not block the reset's.
  const deliveryIdentity = `${identity}:${recovery.requestId ?? "legacy"}${
    early === null ? "" : `:${early.selection.instanceId}:${early.selection.model}`
  }`;
  return {
    type: "message.dispatch",
    commandId: CommandId.make(`limit-resume:${deliveryIdentity}`),
    messageId: MessageId.make(`limit-resume:${deliveryIdentity}`),
    threadId: thread.id,
    ...(early === null ? {} : { modelSelection: early.selection }),
    usageLimitContinuationOfRunId: thread.latestRunId,
    ...(recovery.requestId === undefined
      ? {}
      : { usageLimitRecoveryRequestId: recovery.requestId }),
    text: "Continue where you left off.",
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "agent",
    creationSource: "server",
  };
}

type FailoverInput = AccountRoutingContext &
  McpSignIns & {
    readonly settings: Pick<ServerSettingsValue, "redeemUsageResets">;
    readonly thread: ProjectionStore.ProjectionLimitRecoveryCandidate;
  };

/**
 * Where a limited thread's next turn runs, and when it has room there. Null when that account
 * cannot run it.
 */
export function limitRecoveryTarget({
  thread,
  ...input
}: FailoverInput): LimitRecoveryTarget | null {
  if (thread.latestRunProviderInstanceId == null || thread.latestRunModel == null) return null;
  const selection = routeAccount({
    ...input,
    selection: thread.modelSelection,
    projectId: thread.projectId,
    currentInstanceId: thread.providerInstanceId,
  });
  // Another account is account switching's move, so a reset minutes away is waited out here too.
  if (
    selection.instanceId !== thread.latestRunProviderInstanceId &&
    (!isProviderInstanceBackgroundAllowed(input.settings, selection.instanceId) ||
      !(Date.parse(thread.usageLimitResetAt ?? "") > input.nowMs + MIN_FAILOVER_WAIT_MS))
  )
    return null;
  const roomAtMs = recoveryRoomAt({
    ...input,
    selection,
    projectId: thread.projectId,
    stopped: { instanceId: thread.latestRunProviderInstanceId, model: thread.latestRunModel },
  });
  return roomAtMs === null ? null : { selection, roomAtMs };
}

/**
 * The run of a thread a usage limit stopped, or its provider holds until the reset, while the
 * thread still waits on the account that ran it; null when nothing may continue it automatically.
 */
function waitingRunId(
  thread: ProjectionStore.ProjectionLimitRecoveryCandidate,
  nowMs: number,
): RunId | null {
  if (
    (thread.status !== "failed" &&
      (thread.status !== "running" || thread.heldAttemptId === undefined)) ||
    thread.lastErrorClass !== "usage_limit" ||
    thread.archivedAt !== null ||
    thread.settledOverride === "settled" ||
    thread.pendingRuntimeRequest !== null ||
    // A Stop or turning auto-resume off keeps the thread until the person continues it.
    thread.latestRunId === null ||
    thread.latestRunStopRequested === true ||
    limitRecoveryDeclined(thread.limitRecovery, thread.latestRunId) ||
    thread.latestRunProviderInstanceId !== thread.providerInstanceId ||
    snoozeHoldsStop(thread, thread.latestRunId, nowMs)
  )
    return null;
  return thread.latestRunId;
}

const LIMIT_RESET_RESUME = "limit-reset-resume";

/**
 * Continues a limited thread's run, restarting it when its provider holds it, optionally on another
 * account.
 */
function continueLimitedRun(
  kind: "limit-failover" | typeof LIMIT_RESET_RESUME,
  thread: ProjectionStore.ProjectionLimitRecoveryCandidate,
  runId: RunId,
  target?: ModelSelection,
): DispatchCommand {
  const heldAttemptId = thread.status === "running" ? thread.heldAttemptId : undefined;
  // A held run keeps its id across restarts, so its attempt tells each hold apart. The target is
  // part of the id so a refused switch does not block trying another account.
  const stoppedModel = thread.latestRunModel ?? thread.modelSelection.model;
  const sameAccountModelSwitch =
    target !== undefined &&
    target.instanceId === thread.providerInstanceId &&
    target.model !== stoppedModel
      ? target.model
      : undefined;
  const identity = [thread.id, runId, heldAttemptId, target?.instanceId, sameAccountModelSwitch]
    .filter((part) => part !== undefined)
    .join(":");
  return {
    type: "message.dispatch",
    commandId: CommandId.make(`${kind}:${identity}`),
    messageId: MessageId.make(`${kind}:${identity}`),
    threadId: thread.id,
    automaticContinuationOfRunId: runId,
    // A stopped run reuses the manual resume guard: it must still be the thread's latest.
    ...(heldAttemptId === undefined
      ? { manualContinuationOfRunId: runId }
      : { expectedHeldAttemptId: heldAttemptId }),
    ...(target === undefined ? {} : { modelSelection: target }),
    text: "Continue where you left off.",
    attachments: [],
    dispatchMode:
      heldAttemptId === undefined
        ? { type: "start_immediately" }
        : { type: "restart_active", targetRunId: runId },
    createdBy: "user",
    creationSource: "server",
  };
}

/** The search for another account of `current`'s driver that could run the thread's next turn. */
function otherAccountSearch<Input extends AccountRoutingContext & McpSignIns>(
  input: Input,
  thread: Pick<ProjectionStore.ProjectionSignedOutCandidate, "projectId" | "modelSelection">,
  current: Input["providers"][number],
) {
  return {
    ...input,
    background: true,
    driver: current.driver,
    projectId: thread.projectId,
    model: thread.modelSelection.model,
    exceptInstanceId: current.instanceId,
  };
}

function isNullResetZeroWorkFailoverCandidate(
  thread: Pick<
    ProjectionStore.ProjectionLimitRecoveryCandidate,
    "status" | "lastErrorClass" | "usageLimitResetAt" | "latestRunWorkDone"
  >,
): boolean {
  return (
    thread.status === "failed" &&
    thread.lastErrorClass === "usage_limit" &&
    thread.usageLimitResetAt == null &&
    thread.latestRunWorkDone === false
  );
}

function scheduledFallbacksFor(
  thread: Pick<
    ProjectionStore.ProjectionLimitRecoveryCandidate,
    "latestRunWorkDone" | "scheduledTaskFallbackModelSelections"
  >,
): ReadonlyArray<ModelSelection> | undefined {
  return thread.latestRunWorkDone === false && thread.scheduledTaskFallbackModelSelections?.length
    ? thread.scheduledTaskFallbackModelSelections
    : undefined;
}

/** The search for another account of its driver that a limited thread could move to, or null when it stays. */
function failoverSearch({ thread, ...input }: FailoverInput) {
  const runId = waitingRunId(thread, input.nowMs);
  if (runId === null) return null;
  const current = input.providers.find(
    (provider) => provider.instanceId === thread.providerInstanceId,
  );
  if (current === undefined) return null;
  const limitEndMs =
    thread.usageLimitResetAt != null
      ? Date.parse(thread.usageLimitResetAt)
      : isNullResetZeroWorkFailoverCandidate(thread)
        ? DateTime.toEpochMillis(thread.latestRunCompletedAt ?? thread.updatedAt) +
          usageHoldMs(current.usageLimits)
        : NaN;
  // A reset minutes away is cheaper to wait out; an expired hold or reset is not failover's job.
  if (!(limitEndMs > input.nowMs + MIN_FAILOVER_WAIT_MS)) return null;
  return {
    ...otherAccountSearch(input, thread, current),
    ...(scheduledFallbacksFor(thread) !== undefined ? { preferEarliestReset: true } : {}),
    runId,
  };
}

function isAutoThread(
  thread: Pick<
    ProjectionStore.ProjectionLimitRecoveryCandidate,
    "modelSelection" | "autoRouteOwnerRunId"
  >,
): boolean {
  return thread.modelSelection.quotaAwareAuto === true || thread.autoRouteOwnerRunId !== undefined;
}

/**
 * Moves a thread stopped by a usage limit, or held by its provider until the reset, to the first
 * account of its driver with plan usage left, else (for an Auto thread) another Auto-eligible
 * model or provider with plan usage, else (for a zero-work scheduled task run) its saved
 * `fallbackModelSelections`, else prepaid credits.
 */
export function limitFailoverCommand(input: FailoverInput): DispatchCommand | null {
  return limitFailoverDecision(input).command;
}

export function limitFailoverDecision(input: FailoverInput, switching = true) {
  const search = switching ? failoverSearch(input) : null;
  const candidateReasons = new Map<string, AccountEligibility | "source_account">();
  const observe = (instanceId: ProviderInstanceId, reason: AccountEligibility) => {
    candidateReasons.set(
      evidenceKey(instanceId),
      instanceId === input.thread.providerInstanceId ? "source_account" : reason,
    );
  };
  const observeFallback = (instanceId: ProviderInstanceId, reason: AccountEligibility) => {
    if (instanceId === input.thread.providerInstanceId) return;
    const id = evidenceKey(instanceId);
    const existing = candidateReasons.get(id);
    if (
      existing === undefined ||
      existing === "driver_pinned" ||
      reason === "eligible" ||
      (existing === "account_unavailable" && reason === "usage_limited")
    ) {
      candidateReasons.set(id, reason);
    }
  };
  const sameProvider =
    search === null
      ? undefined
      : accountsWithRoom(search, observe).find(
          (account) => account.instanceId !== search.exceptInstanceId,
        );
  const autoThread = isAutoThread(input.thread);
  const scheduledFallbacks = scheduledFallbacksFor(input.thread);
  const target: ModelSelection | undefined =
    search === null
      ? undefined
      : autoThread
        ? autoLimitFailoverTarget(
            {
              ...input,
              projectId: input.thread.projectId,
              selection: input.thread.modelSelection,
              ...(input.thread.runtimeMode === undefined
                ? {}
                : { runtimeMode: input.thread.runtimeMode }),
              ...(scheduledFallbacks === undefined
                ? {}
                : { fallbackModelSelections: scheduledFallbacks }),
              routingConstraints: input.thread.routingConstraints,
            },
            sameProvider,
          )
        : scheduledFallbacks !== undefined
          ? scheduledFallbackFailoverTarget(
              {
                ...input,
                projectId: input.thread.projectId,
                selection: input.thread.modelSelection,
                ...(input.thread.runtimeMode === undefined
                  ? {}
                  : { runtimeMode: input.thread.runtimeMode }),
                fallbackModelSelections: scheduledFallbacks,
              },
              sameProvider,
              observeFallback,
            )
          : sameProvider === undefined
            ? undefined
            : {
                ...input.thread.modelSelection,
                instanceId: sameProvider.instanceId,
                model: sameProvider.model,
              };
  const candidates = Array.from(candidateReasons, ([id, reason]) => ({ id, reason }));
  const command =
    search === null || target === undefined
      ? null
      : continueLimitedRun("limit-failover", input.thread, search.runId, target);
  const reason = !switching
    ? "switching_disabled"
    : search === null
      ? "search_not_applicable"
      : target !== undefined
        ? "selected"
        : "no_eligible_account";
  return {
    command,
    evidence: {
      reason,
      ...boundedCandidates(candidates, target ? evidenceKey(target.instanceId) : null),
      selected: target === undefined ? null : evidenceKey(target.instanceId),
    },
  };
}

/** The waiting thread's own account and run, when this machine redeems banked usage resets. */
function resetCreditAccount({ thread, ...input }: FailoverInput) {
  const runId = waitingRunId(thread, input.nowMs);
  if (runId === null || !input.settings.redeemUsageResets) return null;
  const provider = input.providers.find(
    (candidate) => candidate.instanceId === thread.providerInstanceId,
  );
  return provider === undefined ? null : { provider, runId };
}

/**
 * Continues a limited thread on its own account once that account has room again before the
 * reset, as after a redeemed banked reset, when this machine redeems them. A reset-credit resume
 * that hits a usage limit again on the same account and model without doing work stops here, so a
 * model-locked account cannot loop.
 */
export function resetCreditResumeCommand(input: FailoverInput): DispatchCommand | null {
  const { thread } = input;
  const account = resetCreditAccount(input);
  if (account === null) return null;
  const model = modelWithRoom(account.provider, {
    ...input,
    projectId: thread.projectId,
    model: thread.modelSelection.model,
  });
  if (model === null) return null;
  if (
    !thread.latestRunWorkDone &&
    thread.latestRunUserMessageId?.startsWith(`${LIMIT_RESET_RESUME}:`)
  ) {
    const latestRunModel =
      thread.latestRunModel == null
        ? null
        : (resolveSelectableModel(
            account.provider.driver,
            thread.latestRunModel,
            account.provider.models,
          ) ?? thread.latestRunModel);
    if (latestRunModel === null || latestRunModel === model) return null;
  }
  return continueLimitedRun(LIMIT_RESET_RESUME, thread, account.runId);
}

// A stop older than this is left to the person, as a lost connection's is.
const MAX_SIGNED_OUT_FAILURE_AGE_MS = 24 * 60 * 60 * 1000;
/** Cap pre-work OAuth refresh failover chains so a fleet-wide outage cannot bounce indefinitely. */
const MAX_AUTH_REFRESH_FAILOVERS = 2;

type SignedOutInput = AccountRoutingContext &
  McpSignIns & {
    readonly thread: ProjectionStore.ProjectionSignedOutCandidate;
  };

function isAuthRefreshFailure(
  thread: Pick<ProjectionStore.ProjectionSignedOutCandidate, "failureCode">,
): boolean {
  return thread.failureCode === AUTH_REFRESH_FAILED_FAILURE_CODE;
}

/** Whether the thread still waits on the account whose login its latest run's failure rejected. */
function waitsOnSignedOutAccount(thread: SignedOutInput["thread"], nowMs: number): boolean {
  return (
    thread.archivedAt === null &&
    thread.settledOverride !== "settled" &&
    thread.latestRunProviderInstanceId === thread.providerInstanceId &&
    !snoozeHoldsStop(thread, thread.latestRunId, nowMs)
  );
}

/**
 * The search for another account a thread stopped by a rejected login or a transient OAuth refresh
 * failure could move to, or null when it stays: only before the agent did any work, which a new
 * account would repeat. A rejected login moves while the account reads signed out; a transient
 * OAuth refresh failure moves during its short cooldown without marking the account signed out.
 */
function signedOutSearch({ thread, ...input }: SignedOutInput) {
  if (thread.workDone || !waitsOnSignedOutAccount(thread, input.nowMs)) return null;
  const current = input.providers.find(
    (provider) => provider.instanceId === thread.providerInstanceId,
  );
  if (current === undefined) return null;
  if (isAuthRefreshFailure(thread)) {
    if (thread.authRefreshFailovers >= MAX_AUTH_REFRESH_FAILOVERS) {
      return null;
    }
    const completedAtMs = DateTime.toEpochMillis(thread.latestRunCompletedAt);
    const withinCooldown =
      input.nowMs - completedAtMs <= AUTH_REFRESH_FAILURE_COOLDOWN_MS ||
      hasActiveAuthRefreshCooldown(current, input.recordedLimits, input.nowMs);
    if (!withinCooldown) return null;
    return {
      ...otherAccountSearch(input, thread, current),
      preferEarliestReset: thread.scheduled === true,
    };
  }
  return current.auth.status !== "unauthenticated"
    ? null
    : {
        ...otherAccountSearch(input, thread, current),
        preferEarliestReset: thread.scheduled === true,
      };
}

/**
 * The fallback search of a signed-out thread that may fail over: a refresh failure, or a run with
 * scheduled-task fallbacks, can move to them or the workspace's saved fallback. The stopped account
 * is left out whatever the model, since its login is what failed.
 */
function signedOutFallbackInput(input: SignedOutInput) {
  const { thread } = input;
  const search = signedOutSearch(input);
  if (
    search === null ||
    (!isAuthRefreshFailure(thread) && (thread.fallbackModelSelections?.length ?? 0) === 0)
  )
    return null;
  const fallbackModelSelections = [
    ...(thread.fallbackModelSelections ?? []),
    ...(input.settings.fallbackModelSelection == null
      ? []
      : [input.settings.fallbackModelSelection]),
  ];
  if (fallbackModelSelections.length === 0) return null;
  return {
    ...input,
    providers: input.providers.filter(
      (provider) => provider.instanceId !== search.exceptInstanceId,
    ),
    projectId: thread.projectId,
    selection: thread.modelSelection,
    ...(thread.runtimeMode === undefined ? {} : { runtimeMode: thread.runtimeMode }),
    fallbackModelSelections,
  };
}

/**
 * Moves a thread whose run a rejected login or transient OAuth refresh failure stopped before the
 * agent did any work to another account of its driver that can run it, or to a configured fallback
 * selection (as scheduled-fallback failover chooses: plan usage before prepaid credits). The agent
 * never saw the message, so it is sent again with the run's fresh-session choice.
 */
export function signedOutFailoverCommand(input: SignedOutInput): DispatchCommand | null {
  const { thread } = input;
  const search = signedOutSearch(input);
  if (search === null) return null;
  const sameProvider = accountsWithRoom(search).find(
    (account) => account.instanceId !== search.exceptInstanceId,
  );
  const fallbackInput = signedOutFallbackInput(input);
  const modelSelection =
    fallbackInput === null
      ? sameProvider === undefined
        ? undefined
        : {
            ...thread.modelSelection,
            instanceId: sameProvider.instanceId,
            model: sameProvider.model,
          }
      : scheduledFallbackFailoverTarget(fallbackInput, sameProvider);
  if (modelSelection === undefined) return null;
  const authRefresh = isAuthRefreshFailure(thread);
  const id = authRefresh
    ? `${ProjectionStore.AUTH_REFRESH_FAILOVER_MESSAGE_PREFIX}${thread.authRefreshFailovers + 1}:${thread.id}:${thread.latestRunId}:${modelSelection.instanceId}`
    : `signed-out-failover:${thread.id}:${thread.latestRunId}:${modelSelection.instanceId}`;
  return {
    type: "message.dispatch",
    commandId: CommandId.make(id),
    messageId: MessageId.make(id),
    threadId: thread.id,
    automaticContinuationOfRunId: thread.latestRunId,
    manualContinuationOfRunId: thread.latestRunId,
    modelSelection,
    ...thread.message,
    ...(thread.freshContext ? { freshContext: true } : {}),
    dispatchMode: { type: "start_immediately" },
    createdBy: "user",
    creationSource: "server",
  };
}

const SIGNED_IN_RESUME = "signed-in-resume";

type SignedInResumeInput = SignedOutInput & {
  readonly settings: Pick<ServerSettingsValue, "autoResumeLimitedThreads">;
};

/**
 * Continues a thread a rejected login stopped once a later check reads its account signed in,
 * resending a message the agent did no work on, since it may never have reached the agent. A
 * resume rejected before any work stays for the person: a check cannot see every rejected login.
 */
export function signedInResumeCommand({
  thread,
  ...input
}: SignedInResumeInput): DispatchCommand | null {
  if (
    !input.settings.autoResumeLimitedThreads ||
    !waitsOnSignedOutAccount(thread, input.nowMs) ||
    (!thread.workDone && thread.latestRunUserMessageId.startsWith(`${SIGNED_IN_RESUME}:`))
  )
    return null;
  const account = input.providers.find(
    (provider) => provider.instanceId === thread.providerInstanceId,
  );
  if (
    account === undefined ||
    !canAccountRun(account, input.settings, thread.projectId) ||
    !(Date.parse(account.checkedAt) > DateTime.toEpochMillis(thread.latestRunCompletedAt))
  )
    return null;
  if (
    isAuthRefreshFailure(thread) &&
    (hasActiveAuthRefreshCooldown(account, input.recordedLimits, input.nowMs) ||
      input.nowMs - DateTime.toEpochMillis(thread.latestRunCompletedAt) <
        AUTH_REFRESH_FAILURE_COOLDOWN_MS)
  ) {
    return null;
  }
  const id = `${SIGNED_IN_RESUME}:${thread.id}:${thread.latestRunId}`;
  return {
    type: "message.dispatch",
    commandId: CommandId.make(id),
    messageId: MessageId.make(id),
    threadId: thread.id,
    automaticContinuationOfRunId: thread.latestRunId,
    manualContinuationOfRunId: thread.latestRunId,
    ...(thread.workDone
      ? { text: CONTINUE_PROMPT, attachments: [] }
      : { ...thread.message, ...(thread.freshContext ? { freshContext: true } : {}) }),
    dispatchMode: { type: "start_immediately" },
    createdBy: "user",
    creationSource: "server",
  };
}

// Events that can make a thread a candidate or change its command; streaming items cannot.
const affectsLimitRecovery = (event: OrchestrationV2DomainEvent) =>
  event.type.startsWith("thread.") ||
  event.type === "run.created" ||
  event.type === "run.updated" ||
  event.type === "runtime-request.updated" ||
  event.type.startsWith("provider-session.") ||
  (event.type === "turn-item.updated" && event.payload.type === "error");

const makeSweep = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const mcp = yield* ProviderMcp.ProviderMcp;
  const accountRouting = yield* AccountRouting;
  const due = DueHint.make();
  yield* forkParked(
    Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
      affectsLimitRecovery(event) ? due.invalidate : Effect.void,
    ),
  );
  yield* forkParked(Stream.runForEach(settings.streamChanges, () => due.invalidate));
  // An account signing in, regaining room, being enabled or having a banked reset redeemed can
  // take a waiting thread.
  yield* forkParked(
    Stream.runForEach(providerRegistry.streamChanges, () =>
      settings.getSettings.pipe(
        Effect.flatMap((current) =>
          current.failoverLimitedThreads ||
          current.autoResumeLimitedThreads ||
          current.redeemUsageResets
            ? due.invalidate
            : Effect.void,
        ),
      ),
    ),
  );
  // Decisions already written, so a stop that looks the same every tick takes no write lock.
  const recentDecisions = new Set<string>();
  return Effect.fn("UsageLimitRecoveryWorker.sweep", { attributes: routineSpan })(function* () {
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    // A lift records no event, so the threads that wait on it are read again here.
    if (yield* accountRouting.releaseAllowedHolds) yield* due.invalidate;
    if (yield* due.isIdle(nowMs)) return;
    const readVersion = yield* due.version;
    const preferences = yield* settings.getSettings;
    const switching = preferences.failoverLimitedThreads;
    const resetting = preferences.redeemUsageResets;
    const resuming = preferences.autoResumeLimitedThreads;
    const candidates = yield* projections
      .getLimitRecoveryCandidates({
        now,
        autoResume: resuming,
        snooze: preferences.snoozeLimitedThreads,
        waiting: switching || resetting,
        observeStops: true,
      })
      .pipe(NodeSqliteClient.inBackground);
    const signedOut =
      switching || resuming
        ? yield* projections
            .getSignedOutCandidates({ now, maxAgeMs: MAX_SIGNED_OUT_FAILURE_AGE_MS })
            .pipe(NodeSqliteClient.inBackground)
        : [];
    const canEvaluateCandidate = (thread: ProjectionStore.ProjectionLimitRecoveryCandidate) =>
      !thread.observationOnly || (switching && isNullResetZeroWorkFailoverCandidate(thread));
    const providers =
      candidates.some(canEvaluateCandidate) || signedOut.length > 0
        ? yield* providerRegistry.getProviders
        : null;
    const routing =
      providers === null
        ? null
        : {
            settings: preferences,
            providers,
            recordedLimits: yield* projections
              .getUsageLimitedProviderInstances(now, runLiftsScope(providers))
              .pipe(NodeSqliteClient.inBackground),
            // A sweep must not start providers, so only the MCP state already loaded counts.
            mcpSignInsNeeded: yield* readMcpSignIns(mcp, {
              settings: preferences,
              providers,
              nowMs,
              mode: "loaded",
            }),
            nowMs,
          };
    // Each stopped thread is the requester its prepaid credits are judged for, as at dispatch.
    const routings = new Map(
      routing === null
        ? []
        : yield* Effect.forEach(
            [...signedOut, ...candidates.filter(canEvaluateCandidate)],
            (thread) =>
              accountRouting
                .creditAccess(thread.id)
                .pipe(
                  Effect.map((creditAccess) => [thread.id, { ...routing, creditAccess }] as const),
                ),
          ),
    );
    const routingFor = (thread: { readonly id: ThreadId }) => routings.get(thread.id) ?? null;
    const failoverFor = (thread: { readonly id: ThreadId }) =>
      switching ? routingFor(thread) : null;
    let acted = false;
    let targetRoomAt = Infinity;
    const dispatchContinuation = (
      command: DispatchCommand,
      failureMessage: string,
      recorder?: DispatchRecorder,
    ) =>
      (recorder ? threads.dispatch(command, recorder) : threads.dispatch(command)).pipe(
        Effect.as("dispatched" as const),
        // This exact command was refused on an earlier tick; warning again every tick adds nothing.
        // A snooze the person set meanwhile holds it until the thread wakes.
        Effect.catchTags({
          OrchestratorCommandPreviouslyRejectedError: () => Effect.succeed("refused" as const),
          ThreadManagementProviderInstanceDisabledError: () => Effect.succeed("refused" as const),
          OrchestratorContinuationSnoozedError: () => Effect.succeed("refused" as const),
          OrchestratorRecoveryLimitReachedError: () => Effect.succeed("refused" as const),
          OrchestratorRecoveryDeferredError: (error) =>
            Effect.sync(() => {
              const notBeforeMs =
                error.notBeforeAt === undefined ? NaN : Date.parse(error.notBeforeAt);
              const nextAt =
                Number.isFinite(notBeforeMs) && notBeforeMs > nowMs
                  ? notBeforeMs
                  : nowMs + LIFT_RECHECK_MS;
              targetRoomAt = Math.min(targetRoomAt, nextAt);
              return "refused" as const;
            }),
        }),
        Effect.catchIf(Orchestrator.isStaleDispatchError, () => Effect.succeed("refused" as const)),
        Effect.catchCause((cause) =>
          Effect.logWarning(failureMessage, { threadId: command.threadId, cause }).pipe(
            Effect.as("failed" as const),
          ),
        ),
      );
    for (const thread of signedOut) {
      // Moving needs the account still signed out, resuming it signed in, so at most one applies.
      const failover = failoverFor(thread);
      const routed = routingFor(thread);
      const command =
        (failover === null ? null : signedOutFailoverCommand({ ...failover, thread })) ??
        (routed === null ? null : signedInResumeCommand({ ...routed, thread }));
      if (command === null) {
        if (isAuthRefreshFailure(thread) && resuming && waitsOnSignedOutAccount(thread, nowMs)) {
          const cooldownEnd =
            DateTime.toEpochMillis(thread.latestRunCompletedAt) + AUTH_REFRESH_FAILURE_COOLDOWN_MS;
          if (cooldownEnd > nowMs) targetRoomAt = Math.min(targetRoomAt, cooldownEnd);
        }
        continue;
      }
      const outcome = yield* dispatchContinuation(
        command,
        "orchestration-v2.signed-out-recovery.dispatch-failed",
      );
      if (outcome !== "refused") acted = true;
    }
    for (const thread of candidates) {
      const routed = routingFor(thread);
      if (thread.latestRunId === null) continue;
      if (!canEvaluateCandidate(thread)) {
        yield* recordStopDecision(
          {
            source: thread.latestRunId,
            heldAttempt: undefined,
            command: null,
            nowMs,
            evidence: {
              reason: switching ? "no_actionable_reset" : "switching_disabled",
              candidates: [],
              omitted: 0,
              selected: null,
            },
          },
          { recent: recentDecisions },
        );
        continue;
      }
      if (routed === null) continue;
      // Another account with room comes first: it costs no banked credit.
      const decision = limitFailoverDecision({ ...routed, thread }, switching);
      const continuation = decision.command ?? resetCreditResumeCommand({ ...routed, thread });
      const source = thread.latestRunId;
      const fallbackEvidence =
        thread.observationOnly && decision.evidence.reason === "search_not_applicable"
          ? {
              reason: "no_actionable_reset" as const,
              candidates: [],
              omitted: 0,
              selected: null,
            }
          : decision.evidence;
      const record = (command: DispatchCommand | null, evidence = fallbackEvidence) =>
        recordStopDecision(
          { source, heldAttempt: thread.heldAttemptId, command, evidence, nowMs },
          { recent: recentDecisions },
        );
      const dispatchRecorded = Effect.fnUntraced(function* (
        command: DispatchCommand,
        evidence: typeof decision.evidence,
        message: string,
      ) {
        const sql = yield* SqlClient.SqlClient;
        const recorder = makeDispatchRecorder(
          { source, heldAttempt: thread.heldAttemptId, command, evidence, nowMs },
          sql,
        );
        const outcome = yield* dispatchContinuation(command, message, recorder);
        // Thread management routes before recording; a dispatch that failed earlier still leaves one.
        const decisionKey = recorder.decisionKey() ?? (yield* record(command, evidence));
        if (outcome !== "dispatched" && decisionKey !== undefined)
          yield* recordDispatchFailure(decisionKey, outcome);
        return outcome;
      });
      const resetEvidence = (
        command: DispatchCommand,
        reason: "reset_credit_room" | "reset_elapsed" | "early_resume_room",
      ) => {
        const selected =
          reason === "reset_elapsed"
            ? null
            : evidenceKey(command.modelSelection?.instanceId ?? thread.providerInstanceId);
        return {
          reason,
          selected,
          candidates: selected === null ? [] : [{ id: selected, reason: "eligible" as const }],
          omitted: 0,
          failover: decision.evidence,
        };
      };
      if (continuation !== null) {
        const outcome = yield* dispatchRecorded(
          continuation,
          decision.command === null
            ? resetEvidence(continuation, "reset_credit_room")
            : decision.evidence,
          "orchestration-v2.limit-continuation.dispatch-failed",
        );
        // A refused command stays refused, so only a dispatch or a failed attempt re-checks next tick.
        if (outcome !== "refused") acted = true;
        if (outcome === "dispatched") continue;
        // A refused or failed one falls through, so the stop still arms its reset-time resume.
      }
      const target = limitRecoveryTarget({ ...routed, thread });
      const recover = (room: LimitRecoveryTarget | null) =>
        limitRecoveryCommand(
          thread,
          preferences.autoResumeLimitedThreads,
          nowMs,
          preferences.snoozeLimitedThreads,
          room,
        );
      const command = recover(target);
      if (continuation === null && command?.type !== "message.dispatch") yield* record(null);
      if (command === null) {
        // The backoff past a reset has no event to end it, so the sweep wakes for it.
        if (
          waitingRunId(thread, nowMs) !== null &&
          thread.limitRecovery?.autoResume &&
          Date.parse(thread.usageLimitResetAt ?? "") <= nowMs &&
          limitResumeNotBeforeMs(thread) > nowMs
        )
          targetRoomAt = Math.min(targetRoomAt, limitResumeNotBeforeMs(thread));
        // A resume that waits only for room on its target checks again when that room comes.
        if (
          target !== null &&
          target.roomAtMs > nowMs &&
          recover({ ...target, roomAtMs: nowMs }) !== null
        )
          targetRoomAt = Math.min(
            targetRoomAt,
            Number.isFinite(target.roomAtMs) ? target.roomAtMs : nowMs + LIFT_RECHECK_MS,
          );
        if (switching && isAutoThread(thread) && waitingRunId(thread, nowMs) !== null) {
          const nextAutoRoom = nextAutoFailoverRoomAt({
            ...routed,
            projectId: thread.projectId,
            selection: thread.modelSelection,
            ...(thread.runtimeMode === undefined ? {} : { runtimeMode: thread.runtimeMode }),
            routingConstraints: thread.routingConstraints,
          });
          if (nextAutoRoom !== null && nextAutoRoom > nowMs) {
            targetRoomAt = Math.min(targetRoomAt, nextAutoRoom);
          }
        }
        const scheduledFallbacks = scheduledFallbacksFor(thread);
        if (switching && scheduledFallbacks !== undefined && waitingRunId(thread, nowMs) !== null) {
          const nextFallbackRoom = nextScheduledFallbackFailoverRoomAt({
            ...routed,
            projectId: thread.projectId,
            selection: thread.modelSelection,
            ...(thread.runtimeMode === undefined ? {} : { runtimeMode: thread.runtimeMode }),
            fallbackModelSelections: scheduledFallbacks,
          });
          if (nextFallbackRoom !== null && nextFallbackRoom > nowMs) {
            targetRoomAt = Math.min(targetRoomAt, nextFallbackRoom);
          }
        }
        continue;
      }
      if (command.type === "thread.limit-recovery.arm") {
        acted = true;
        yield* orchestrator.autoArmLimitRecovery(command).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("orchestration-v2.limit-recovery.dispatch-failed", {
              threadId: thread.id,
              cause,
            }),
          ),
        );
      } else {
        const outcome = yield* dispatchRecorded(
          command,
          resetEvidence(
            command,
            command.modelSelection === undefined ? "reset_elapsed" : "early_resume_room",
          ),
          "orchestration-v2.limit-recovery.dispatch-failed",
        );
        if (outcome !== "refused") acted = true;
      }
    }
    // A sweep that acted, or failed to, re-checks on the next tick.
    if (acted) return;
    const wakeAt = yield* projections
      .getLimitRecoveryWakeAt(now, { waiting: switching || resetting })
      .pipe(NodeSqliteClient.inBackground);
    // A waiting or signed-out thread can move to another account the moment its limit ends.
    const searches = [
      ...candidates.map((thread) => {
        const failover = failoverFor(thread);
        return failover === null ? null : failoverSearch({ ...failover, thread });
      }),
      ...signedOut.map((thread) => {
        const failover = failoverFor(thread);
        return failover === null ? null : signedOutSearch({ ...failover, thread });
      }),
    ];
    // A signed-out thread that falls back to another provider moves once a fallback account frees.
    const fallbackRoomAts = signedOut.map((thread) => {
      const failover = failoverFor(thread);
      const fallbackInput =
        failover === null ? null : signedOutFallbackInput({ ...failover, thread });
      return fallbackInput === null ? null : nextScheduledFallbackFailoverRoomAt(fallbackInput);
    });
    const accountRoomAt = Math.min(
      ...[
        ...searches.map((search) => (search === null ? null : nextAccountRoomAt(search))),
        ...fallbackRoomAts,
      ].flatMap((at) => (at === null ? [] : [at])),
    );
    yield* due.record(
      readVersion,
      Math.min(wakeAt ?? Infinity, accountRoomAt, targetRoomAt),
      nowMs,
    );
  });
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sweep = yield* makeSweep;
    const scheduler = yield* Scheduler.Scheduler;
    yield* scheduler.register("usage-limit-recovery", sweep());
  }),
);
