import { CommandId, MessageId, type RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  type OrchestrationV2Command,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  THREAD_IN_USE_ERROR_CODE,
  WORKSPACE_MISSING_ERROR_CODE,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { isProviderAvailable, type ServerProvider } from "@t3tools/contracts/server";
import {
  resolveProjectProviderInstanceEnabled,
  type ServerSettings as ServerSettingsValue,
} from "@t3tools/contracts/settings";
import {
  latestExecutedRun,
  latestRootProviderFailure,
} from "@t3tools/shared/orchestrationV2ThreadError";
import {
  availableAccountSelection,
  exhaustedUsageWindow,
  resumesLimitedThreads,
} from "@t3tools/shared/usageLimits";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as DueHint from "../scheduling/DueHint.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import { AccountFallback } from "./CommandPolicy.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import { routineSpan } from "@t3tools/shared/observability";
import { limitRecoveryCommand, snoozedByUser } from "./usageLimitRecovery.ts";

// Only limits hit this recently move accounts, so turning the setting on never wakes old threads.
const ACCOUNT_SWITCH_WINDOW_MS = 10 * 60 * 1000;
// Usage reports lag a new run, so a login takes at most one continuation per interval.
const ACCOUNT_ASSIGNMENT_INTERVAL_MS = 5_000;
// An account that could not run a continuation (an expired sign-in) is left out for a while.
const UNUSABLE_ACCOUNT_MS = 60 * 60 * 1000;

const SWITCH_ID_PREFIX = "limit-switch:";
// Codex and Claude name a rejected sign-in differently.
const REJECTED_SIGN_IN_CODES: ReadonlySet<string | null | undefined> = new Set([
  "unauthorized",
  "api_error_401",
]);
const isAccountSwitchRun = (run: Pick<OrchestrationV2Run, "userMessageId">) =>
  run.userMessageId.startsWith(SWITCH_ID_PREFIX);

interface AccountSwitchInput {
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly settings: ServerSettingsValue;
  readonly nowMs: number;
  readonly excludedInstances: ReadonlySet<ProviderInstanceId>;
}

function justRanOut(thread: ProjectionStore.LimitRecoveryRow, nowMs: number) {
  return (
    nowMs - DateTime.toEpochMillis(thread.latestRunCompletedAt ?? thread.updatedAt) <
    ACCOUNT_SWITCH_WINDOW_MS
  );
}

/** Armed to resume by itself, so an account that frees up before its own reset may take it. */
function waitsForReset(thread: ProjectionStore.LimitRecoveryRow) {
  return (
    thread.limitRecovery?.autoResume === true && thread.limitRecovery.runId === thread.latestRunId
  );
}

/** The failure proves the thread's account is out, whatever model the thread picks now. */
function provesAccountSpent(thread: ProjectionStore.LimitRecoveryRow, nowMs: number) {
  return (
    thread.status === "failed" &&
    thread.lastErrorClass === "usage_limit" &&
    thread.archivedAt === null &&
    thread.settledOverride !== "settled" &&
    thread.pendingRuntimeRequest === null &&
    (justRanOut(thread, nowMs) || waitsForReset(thread)) &&
    (thread.usageLimitResetAt == null || Date.parse(thread.usageLimitResetAt) > nowMs)
  );
}

function canSwitchAccount(thread: ProjectionStore.LimitRecoveryRow, nowMs: number) {
  // A model picked since the failure is no longer the run being continued.
  return (
    thread.latestRunModel === thread.modelSelection.model &&
    // Cancelling auto-resume on the thread also keeps it from moving.
    !(
      thread.limitRecovery?.runId === thread.latestRunId &&
      thread.limitRecovery?.autoResume === false
    ) &&
    !snoozedByUser(thread, nowMs) &&
    provesAccountSpent(thread, nowMs)
  );
}

/** Keep a recent failure open for a possible switch only while a same-model account might recover. */
export function hasPotentialSameModelAccount(
  thread: ProjectionStore.LimitRecoveryRow,
  providers: ReadonlyArray<ServerProvider>,
  nowMs: number,
): boolean {
  const source = providers.find(
    (provider) => provider.instanceId === thread.modelSelection.instanceId,
  );
  if (!source) return true;
  const selectedModel = thread.modelSelection.model;
  const sourceModel =
    source.models.find(
      (model) => model.slug === selectedModel || model.aliases?.includes(selectedModel),
    )?.slug ?? selectedModel;
  return providers.some(
    (provider) =>
      provider.instanceId !== source.instanceId &&
      provider.driver === source.driver &&
      provider.enabled &&
      provider.installed &&
      isProviderAvailable(provider) &&
      provider.auth.status !== "unauthenticated" &&
      // An API key reports no usage, so no switch can choose it.
      provider.usageLimits?.unavailable?.reason !== "unsupported" &&
      provider.models.some((model) => model.slug === sourceModel) &&
      !exhaustedUsageWindow(provider, nowMs, sourceModel),
  );
}

/** Continues a thread that just hit a usage limit on another account with usage left. */
export function limitSwitchCommand(
  thread: ProjectionStore.LimitRecoveryRow,
  input: AccountSwitchInput,
) {
  if (!thread.latestRunId || !canSwitchAccount(thread, input.nowMs)) return null;
  const next = availableAccountSelection({
    selection: thread.modelSelection,
    providers: input.providers,
    excludedInstances: input.excludedInstances,
    sameModelOnly: true,
    now: input.nowMs,
    settings: input.settings,
    projectId: thread.projectId,
    exhausted: true,
  });
  return next === null ? null : accountSwitchCommand(thread.id, thread.latestRunId, next);
}

/**
 * Where a continuation goes when the account it moved to could not run it: the next account
 * with usage left, else back to the one that hit the limit, whose reset it can wait for.
 * Null leaves the run failed.
 */
function failedSwitchCommand(
  projection: Pick<OrchestrationV2ThreadProjection, "thread" | "runs" | "turnItems">,
  runId: RunId,
  input: AccountSwitchInput,
) {
  const { thread, runs } = projection;
  const run = runs.find((candidate) => candidate.id === runId);
  if (run === undefined || !isAccountSwitchRun(run) || latestExecutedRun(runs)?.id !== run.id) {
    return null;
  }
  const failure = latestRootProviderFailure(run, projection.turnItems);
  if (
    failure === null ||
    // The usual recovery handles another limit.
    failure.class === "usage_limit" ||
    // These block the conversation on every account.
    failure.code === WORKSPACE_MISSING_ERROR_CODE ||
    failure.code === THREAD_IN_USE_ERROR_CODE ||
    // Once a turn is running, only a rejected sign-in is the account's fault.
    (run.startedAt !== null && !REJECTED_SIGN_IN_CODES.has(failure.code))
  ) {
    return null;
  }
  let limited = run;
  while (isAccountSwitchRun(limited)) {
    const sourceId = limited.manualContinuationOfRunId;
    const source = runs.find((candidate) => candidate.id === sourceId);
    if (source === undefined || source.ordinal >= limited.ordinal) return null;
    limited = source;
  }
  const origin = limited.modelSelection;
  // It already went back to the limited account, and that failed too.
  if (origin.instanceId === run.modelSelection.instanceId) return null;
  const next = availableAccountSelection({
    selection: run.modelSelection,
    providers: input.providers,
    excludedInstances: new Set([...input.excludedInstances, origin.instanceId]),
    sameModelOnly: true,
    now: input.nowMs,
    settings: input.settings,
    projectId: thread.projectId,
    exhausted: true,
  });
  return accountSwitchCommand(thread.id, run.id, next ?? origin);
}

function accountSwitchCommand(threadId: ThreadId, runId: RunId, modelSelection: ModelSelection) {
  const id = `${SWITCH_ID_PREFIX}${threadId}:${runId}`;
  return {
    type: "message.dispatch",
    commandId: CommandId.make(id),
    messageId: MessageId.make(id),
    threadId,
    manualContinuationOfRunId: runId,
    modelSelection,
    text: "Continue where you left off.",
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "agent",
    creationSource: "server",
  } satisfies OrchestrationV2Command;
}

// Events that can make a thread a candidate or change its command; streaming items cannot.
const affectsLimitRecovery = (event: OrchestrationV2DomainEvent) =>
  event.type.startsWith("thread.") ||
  event.type === "run.created" ||
  event.type === "run.updated" ||
  event.type === "runtime-request.updated" ||
  event.type.startsWith("provider-session.") ||
  (event.type === "turn-item.updated" && event.payload.type === "error");

/** When the next spent account reopens. A waiting thread may move to it. */
function nextAccountResetMs(providers: ReadonlyArray<ServerProvider>, nowMs: number) {
  return Math.min(
    ...providers.flatMap((provider) =>
      (provider.usageLimits?.windows ?? []).flatMap((window) => {
        const resetMs = Date.parse(window.resetsAt ?? "");
        return (window.usedPercent ?? 0) >= 100 && resetMs > nowMs ? [resetMs] : [];
      }),
    ),
  );
}

const makeSweep = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const registry = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
  // A stale snapshot must not bounce a continuation straight back to the failed login.
  const limited = new Map<
    ProviderInstanceId,
    { readonly until: number; readonly model: string | null }
  >();
  // A rejected switch is not retried every tick; the thread falls back to waiting for the reset.
  const attemptedSwitches = new Map<string, number>();
  const assigned = new Map<ProviderInstanceId, number>();
  const failedSwitches = new Map<ThreadId, OrchestrationV2Run>();
  let threadsWaiting = false;
  const due = DueHint.make();
  const runFailed = yield* Queue.sliding<void>(1);
  yield* forkParked(
    Stream.runForEach(orchestrator.streamReactorEvents("withTurnItems"), (event) =>
      Effect.gen(function* () {
        if (!affectsLimitRecovery(event)) return;
        yield* due.invalidate;
        if (event.type !== "run.updated" || event.payload.status !== "failed") return;
        if (isAccountSwitchRun(event.payload)) {
          failedSwitches.set(event.payload.threadId, event.payload);
        }
        yield* Queue.offer(runFailed, undefined);
      }),
    ),
  );
  yield* forkParked(Stream.runForEach(settings.streamChanges, () => due.invalidate));
  if (Option.isSome(registry)) {
    yield* forkParked(
      Stream.runForEach(registry.value.streamChanges, () =>
        threadsWaiting ? due.invalidate : Effect.void,
      ),
    );
  }
  /** False when the orchestrator refused, usually because the user acted first. */
  const switchAccount = (
    command: ReturnType<typeof accountSwitchCommand>,
    threadSelection: ModelSelection,
    nowMs: number,
  ) => {
    attemptedSwitches.set(command.commandId, nowMs + ACCOUNT_SWITCH_WINDOW_MS);
    assigned.set(command.modelSelection.instanceId, nowMs + ACCOUNT_ASSIGNMENT_INTERVAL_MS);
    return threads.dispatch(command).pipe(
      Effect.provideService(AccountFallback, {
        commandId: command.commandId,
        threadSelection,
        requestedSelection: undefined,
      }),
      Effect.as(true),
      Effect.catchCause((cause) =>
        Effect.logWarning("orchestration-v2.limit-recovery.account-switch-failed", {
          threadId: command.threadId,
          cause,
        }).pipe(Effect.as(false)),
      ),
    );
  };
  const sweep = Effect.fn("UsageLimitRecoveryWorker.sweep", { attributes: routineSpan })(
    function* () {
      const now = yield* DateTime.now;
      const nowMs = DateTime.toEpochMillis(now);
      if (yield* due.isIdle(nowMs)) return;
      const readVersion = yield* due.version;
      const preferences = yield* settings.getSettings;
      const switchAccounts = preferences.fallbackToAvailableAccounts && Option.isSome(registry);
      const autoResume = resumesLimitedThreads(preferences);
      const candidates = yield* projections.getLimitRecoveryCandidates({
        now,
        autoResume,
        snooze: preferences.snoozeLimitedThreads,
        ...(switchAccounts
          ? {
              switchAccountsSince: DateTime.makeUnsafe(nowMs - ACCOUNT_SWITCH_WINDOW_MS),
              includePendingResumes: true,
            }
          : {}),
      });
      if (!switchAccounts) failedSwitches.clear();
      const providers =
        switchAccounts && candidates.length + failedSwitches.size > 0
          ? yield* registry.value.getProviders
          : [];
      for (const map of [attemptedSwitches, assigned]) {
        for (const [id, expiry] of map) if (expiry <= nowMs) map.delete(id);
      }
      // Once an account's usage report shows the limit, the report also says which models it
      // leaves usable and when that changes.
      const reportShowsLimit = (instanceId: ProviderInstanceId, model: string) =>
        exhaustedUsageWindow(
          providers.find((provider) => provider.instanceId === instanceId),
          nowMs,
          model,
        ) !== undefined;
      for (const [id, { until, model }] of limited) {
        if (until <= nowMs || (model !== null && reportShowsLimit(id, model))) limited.delete(id);
      }
      // A sweep shares one usage snapshot. Give each login at most one continuation
      // before reading usage again, even if several instances share that login.
      const excludedInstances = new Set([...limited.keys(), ...assigned.keys()]);
      // Another candidate's account just ran out too, even if the snapshot has not caught up.
      for (const thread of switchAccounts ? candidates : []) {
        if (
          provesAccountSpent(thread, nowMs) &&
          !reportShowsLimit(thread.modelSelection.instanceId, thread.latestRunModel)
        ) {
          excludedInstances.add(thread.modelSelection.instanceId);
        }
      }
      let acted = false;
      for (const [threadId, run] of failedSwitches) {
        const projection = yield* threads
          .getThreadProjection(threadId)
          .pipe(Effect.orElseSucceed(() => null));
        const failedAt = DateTime.toEpochMillis(run.completedAt ?? run.requestedAt);
        const retryable = nowMs - failedAt < ACCOUNT_SWITCH_WINDOW_MS;
        // The read can fail for a moment, or for good when the thread is gone.
        if (projection === null && retryable) {
          acted = true;
          continue;
        }
        const command =
          projection &&
          failedSwitchCommand(projection, run.id, {
            providers,
            settings: preferences,
            nowMs,
            excludedInstances,
          });
        if (command === null) {
          failedSwitches.delete(threadId);
          continue;
        }
        acted = true;
        limited.set(run.modelSelection.instanceId, {
          until: nowMs + UNUSABLE_ACCOUNT_MS,
          model: null,
        });
        excludedInstances.add(run.modelSelection.instanceId);
        excludedInstances.add(command.modelSelection.instanceId);
        const switched = yield* switchAccount(command, run.modelSelection, nowMs);
        // Nothing else finds this failure again, so a dispatch that failed stays for the next sweep.
        if (!switched && retryable) assigned.delete(command.modelSelection.instanceId);
        // Meanwhile the new run can have failed too.
        else if (failedSwitches.get(threadId) === run) failedSwitches.delete(threadId);
      }
      for (const thread of candidates) {
        const switchCommand = switchAccounts
          ? limitSwitchCommand(thread, {
              providers,
              settings: preferences,
              nowMs,
              excludedInstances,
            })
          : null;
        if (
          switchCommand !== null &&
          !attemptedSwitches.has(switchCommand.commandId) &&
          // An earlier dispatch in this sweep can outlast the window or the reset.
          canSwitchAccount(thread, DateTime.toEpochMillis(yield* DateTime.now))
        ) {
          excludedInstances.add(switchCommand.modelSelection.instanceId);
          acted = true;
          const resetMs = Date.parse(thread.usageLimitResetAt ?? "");
          if (yield* switchAccount(switchCommand, thread.modelSelection, nowMs)) {
            limited.set(thread.modelSelection.instanceId, {
              until:
                resetMs > nowMs
                  ? resetMs
                  : DateTime.toEpochMillis(thread.latestRunCompletedAt ?? thread.updatedAt) +
                    ACCOUNT_SWITCH_WINDOW_MS,
              model: thread.latestRunModel,
            });
          }
          continue;
        }
        // A busy login or a missing usage report can clear on the next sweep. Arming
        // now could snooze the thread past its entire switching window.
        if (
          switchAccounts &&
          switchCommand === null &&
          !waitsForReset(thread) &&
          canSwitchAccount(thread, nowMs) &&
          // Accounts known to be out, unusable or off for the project cannot help.
          hasPotentialSameModelAccount(
            thread,
            providers.filter(
              (provider) =>
                provider.instanceId === thread.modelSelection.instanceId ||
                (!limited.has(provider.instanceId) &&
                  resolveProjectProviderInstanceEnabled(
                    preferences,
                    thread.projectId,
                    provider.instanceId,
                  )),
            ),
            nowMs,
          )
        ) {
          acted = true;
          continue;
        }
        const command = limitRecoveryCommand(
          thread,
          autoResume,
          nowMs,
          preferences.snoozeLimitedThreads,
        );
        if (command === null) continue;
        acted = true;
        yield* Effect.gen(function* () {
          if (command.type === "thread.metadata.update" && command.limitRecovery != null) {
            yield* orchestrator.autoArmLimitRecovery({
              commandId: command.commandId,
              threadId: command.threadId,
              limitRecovery: command.limitRecovery,
            });
          } else {
            yield* threads.dispatch(command);
          }
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("orchestration-v2.limit-recovery.dispatch-failed", {
              threadId: thread.id,
              cause,
            }),
          ),
        );
      }
      // A sweep that acted, or failed to, re-checks on the next tick.
      if (acted) return;
      const wakeAt = yield* projections.getLimitRecoveryWakeAt(now);
      threadsWaiting = candidates.length > 0;
      yield* due.record(
        readVersion,
        Math.min(
          wakeAt ?? Infinity,
          nextAccountResetMs(providers, nowMs),
          // A waiting thread may take an account once these hold it back no longer.
          ...(threadsWaiting
            ? [...assigned.values(), ...Array.from(limited.values(), ({ until }) => until)]
            : []),
        ),
        nowMs,
      );
    },
  );
  const permit = yield* Semaphore.make(1);
  const exclusiveSweep = permit.withPermits(1)(Effect.suspend(() => sweep()));
  // A limit moves the thread right away instead of on the next scheduler tick.
  yield* forkParked(
    Queue.take(runFailed).pipe(
      Effect.andThen(settings.getSettings),
      Effect.flatMap((current) =>
        current.fallbackToAvailableAccounts ? exclusiveSweep : Effect.void,
      ),
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("orchestration-v2.limit-recovery.sweep-failed", { cause }),
      ),
      Effect.forever,
    ),
  );
  return exclusiveSweep;
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sweep = yield* makeSweep;
    const scheduler = yield* Scheduler.Scheduler;
    yield* scheduler.register("usage-limit-recovery", sweep);
  }),
);
