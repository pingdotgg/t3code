import {
  CommandId,
  isProviderAvailable,
  MessageId,
  type OrchestrationV2Command,
  type OrchestrationV2DomainEvent,
  type ProviderDriverKind,
  type ServerProvider,
  type ServerProviderUsageLimits,
  type ServerProviderUsageWindow,
  type UsageLimitSourceSnapshot,
} from "@t3tools/contracts";
import { resolveServerBackgroundActivitySettings } from "@t3tools/shared/backgroundActivitySettings";
import { routineSpan } from "@t3tools/shared/observability";
import { hubRoutes } from "@t3tools/shared/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import { windowLimitsModel } from "../provider/claudeUsageLimits.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as DueHint from "../scheduling/DueHint.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as UsageLimitSources from "../usage/UsageLimitSources.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

export const MAX_OVERDUE_ARM_MS = 24 * 60 * 60 * 1000;

export interface UsageLimitClearanceContext {
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly usageLimitSources?: ReadonlyArray<UsageLimitSourceSnapshot>;
}

function windowAppliesToModel(
  driver: ProviderDriverKind,
  window: Pick<ServerProviderUsageWindow, "id" | "modelIds" | "providerIds">,
  model: string,
): boolean {
  if (window.modelIds !== undefined && !window.modelIds.includes(model)) return false;
  if (window.providerIds !== undefined && !window.providerIds.includes(model.split("/")[0] ?? "")) {
    return false;
  }
  if (driver === "claudeAgent" && !windowLimitsModel(window, model)) return false;
  if (driver === "opencode" && window.id.startsWith("go_") && !model.startsWith("opencode-go/")) {
    return false;
  }
  return true;
}

function limitsBlockModel(
  driver: ProviderDriverKind,
  applicable: ReadonlyArray<
    Pick<ServerProviderUsageWindow, "id" | "usedPercent" | "modelIds" | "providerIds">
  >,
  model: string,
): boolean {
  if (applicable.length === 0) return true;
  if (driver === "cursor") {
    const api = applicable.find((window) => window.id === "apiPercentUsed");
    const auto = applicable.find((window) => window.id === "autoPercentUsed");
    if (api !== undefined || auto !== undefined) {
      if (/^(auto|default|grok|composer)/.test(model)) {
        const autoClear = auto !== undefined && auto.usedPercent < 100;
        const apiClear = api !== undefined && api.usedPercent < 100;
        return !autoClear && !apiClear;
      }
      return api === undefined || api.usedPercent >= 100;
    }
    return applicable.some((window) => window.usedPercent >= 100);
  }
  const exhausted = applicable.filter((window) => window.usedPercent >= 100);
  if (exhausted.length === 0) return false;
  switch (driver) {
    case "codex": {
      // Seat-based plans spend credits only past their plan windows, so the credit cap blocks only plans without them.
      const hasPlanWindows = applicable.some(
        (window) => window.id === "primary" || window.id === "secondary",
      );
      return exhausted.some((window) => window.id !== "individual" || !hasPlanWindows);
    }
    case "claudeAgent": {
      const hasPlanWindows = applicable.some(
        (window) => window.id === "five_hour" || window.id === "seven_day",
      );
      return exhausted.some((window) => window.id !== "monthly_spend" || !hasPlanWindows);
    }
    default:
      return true;
  }
}

function clearedReadingAt(
  driver: ProviderDriverKind,
  limits: ServerProviderUsageLimits | undefined,
  model: string,
  failedAtMs: number,
): string | null {
  if (!limits || limits.unavailable || limits.windows.length === 0) return null;
  const checkedMs = Date.parse(limits.checkedAt);
  if (!Number.isFinite(checkedMs) || checkedMs <= failedAtMs) return null;
  const applicable = limits.windows.filter((window) => windowAppliesToModel(driver, window, model));
  if (applicable.length === 0) return null;
  return limitsBlockModel(driver, applicable, model) ? null : limits.checkedAt;
}

function findClearedUsageAt(
  thread: Pick<
    ProjectionStore.ProjectionLimitRecoveryCandidate,
    "providerInstanceId" | "modelSelection"
  >,
  clearance: UsageLimitClearanceContext,
  failedAtMs: number,
): string | null {
  const provider = clearance.providers.find(
    (candidate) => candidate.instanceId === thread.providerInstanceId,
  );
  if (!provider || !provider.enabled || !provider.installed || !isProviderAvailable(provider)) {
    return null;
  }
  const model = thread.modelSelection.model;
  const sources = clearance.usageLimitSources ?? [];
  const endpoint = provider.auth.endpoint;
  if (endpoint !== undefined) {
    const hubSources = sources.filter(
      (source) => source.kind === "cliproxy" && source.origin === endpoint,
    );
    if (hubSources.length > 0) {
      const routes = hubRoutes(hubSources, provider.driver, model);
      let freshest: string | null = null;
      for (const account of hubSources.flatMap((source) => source.accounts).filter(routes)) {
        const clearedAt = clearedReadingAt(account.driver, account.usageLimits, model, failedAtMs);
        if (
          clearedAt !== null &&
          (freshest === null || Date.parse(clearedAt) > Date.parse(freshest))
        ) {
          freshest = clearedAt;
        }
      }
      return freshest;
    }
  }
  return clearedReadingAt(provider.driver, provider.usageLimits, model, failedAtMs);
}

const providerUsageKey = (providers: ReadonlyArray<ServerProvider>) =>
  JSON.stringify(
    providers.map((provider) => [
      provider.instanceId,
      provider.driver,
      provider.enabled,
      provider.installed,
      provider.status,
      provider.auth.endpoint ?? null,
      provider.usageLimits?.checkedAt ?? null,
      provider.usageLimits?.unavailable?.reason ?? null,
      provider.usageLimits?.windows.map((window) => [
        window.id,
        window.usedPercent,
        window.modelIds ?? null,
        window.providerIds ?? null,
      ]) ?? null,
    ]),
  );

const usageSourcesKey = (sources: ReadonlyArray<UsageLimitSourceSnapshot>) =>
  JSON.stringify(
    sources
      .filter((source) => source.kind === "cliproxy")
      .map((source) => [
        source.id,
        source.origin ?? null,
        source.checkedAt,
        source.error ?? null,
        source.accounts.map((account) => [
          account.id,
          account.driver,
          account.models ?? null,
          account.usageLimits.checkedAt,
          account.usageLimits.unavailable?.reason ?? null,
          account.usageLimits.windows.map((window) => [window.id, window.usedPercent]),
        ]),
      ]),
  );

function isWaitingForEarlyClearance(
  thread: ProjectionStore.ProjectionLimitRecoveryCandidate,
  nowMs: number,
): boolean {
  if (
    thread.status !== "failed" ||
    thread.lastErrorClass !== "usage_limit" ||
    !thread.latestRunId ||
    !thread.usageLimitResetAt ||
    thread.archivedAt !== null ||
    thread.settledOverride === "settled" ||
    thread.pendingRuntimeRequest !== null
  )
    return false;
  const resetMs = Date.parse(thread.usageLimitResetAt);
  const recovery = thread.limitRecovery;
  if (
    !Number.isFinite(resetMs) ||
    resetMs <= nowMs ||
    recovery?.runId !== thread.latestRunId ||
    Date.parse(recovery.resetAt) !== resetMs ||
    !recovery.autoResume ||
    recovery.waitForReset === true
  )
    return false;
  const snoozeMs = thread.snoozedUntil == null ? null : DateTime.toEpochMillis(thread.snoozedUntil);
  const snoozed = snoozeMs !== null && snoozeMs > nowMs;
  const limitOwnedSnooze = recovery.snooze === true && snoozeMs !== null && snoozeMs === resetMs;
  return !snoozed || limitOwnedSnooze;
}

export function limitRecoveryCommand(
  thread: ProjectionStore.ProjectionLimitRecoveryCandidate,
  autoResume: boolean,
  nowMs: number,
  snooze = false,
  clearance?: UsageLimitClearanceContext,
): OrchestrationV2Command | null {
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
  const failedAtMs = DateTime.toEpochMillis(thread.latestRunCompletedAt ?? thread.updatedAt);
  const resetMs = Date.parse(thread.usageLimitResetAt);
  // An already-expired window reported with a fresh failure cannot start a retry loop.
  if (!Number.isFinite(resetMs) || resetMs <= failedAtMs) return null;
  const identity = `${thread.id}:${thread.latestRunId}:${resetMs}`;
  const recovery = thread.limitRecovery;
  const recoveryResetMs = recovery ? Date.parse(recovery.resetAt) : Number.NaN;
  const matchesRecovery =
    recovery?.runId === thread.latestRunId &&
    Number.isFinite(recoveryResetMs) &&
    recoveryResetMs === resetMs;
  if (!matchesRecovery) {
    // A repeat failure on an early retry can report a slightly shifted or later reset time;
    // preserve the thread's armed recovery choice even when global defaults are off.
    const revisingWaitForReset =
      recovery?.runId === thread.latestRunId && recovery.waitForReset === true;
    const targetAutoResume = revisingWaitForReset ? recovery.autoResume : autoResume;
    const targetSnooze = revisingWaitForReset ? recovery.snooze === true : snooze;
    if (nowMs - resetMs > MAX_OVERDUE_ARM_MS) return null;
    if (!targetAutoResume && (!targetSnooze || resetMs <= nowMs)) return null;
    return {
      type: "thread.metadata.update",
      commandId: CommandId.make(`limit-arm:${identity}`),
      threadId: thread.id,
      limitRecovery: {
        runId: thread.latestRunId,
        resetAt: thread.usageLimitResetAt,
        autoResume: targetAutoResume,
        snooze: targetSnooze && resetMs > nowMs,
      },
    };
  }
  if (!recovery.autoResume) return null;
  const snoozeMs = thread.snoozedUntil == null ? null : DateTime.toEpochMillis(thread.snoozedUntil);
  const snoozed = snoozeMs !== null && snoozeMs > nowMs;
  const limitOwnedSnooze = recovery.snooze === true && snoozeMs !== null && snoozeMs === resetMs;
  let usageLimitClearedAt: string | undefined;
  if (resetMs > nowMs) {
    if (recovery.waitForReset === true) return null;
    if (snoozed && !limitOwnedSnooze) return null;
    const clearedAt = clearance ? findClearedUsageAt(thread, clearance, failedAtMs) : null;
    if (clearedAt === null) return null;
    usageLimitClearedAt = clearedAt;
  } else if (snoozed) {
    return null;
  }
  const deliveryIdentity = `${identity}:${recovery.requestId ?? "legacy"}`;
  return {
    type: "message.dispatch",
    commandId: CommandId.make(`limit-resume:${deliveryIdentity}`),
    messageId: MessageId.make(`limit-resume:${deliveryIdentity}`),
    threadId: thread.id,
    usageLimitContinuationOfRunId: thread.latestRunId,
    ...(recovery.requestId === undefined
      ? {}
      : { usageLimitRecoveryRequestId: recovery.requestId }),
    ...(usageLimitClearedAt === undefined ? {} : { usageLimitClearedAt }),
    text: "Continue where you left off.",
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "agent",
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
  const scope = yield* Effect.scope;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const usageLimitSources = yield* UsageLimitSources.UsageLimitSources;
  const backgroundPolicy = yield* BackgroundPolicy.BackgroundPolicy;
  const lastRefreshByTargetRef = yield* Ref.make<ReadonlyMap<string, number>>(new Map());
  const due = DueHint.make();
  yield* forkParked(
    Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
      affectsLimitRecovery(event) ? due.invalidate : Effect.void,
    ),
  );
  yield* forkParked(Stream.runForEach(settings.streamChanges, () => due.invalidate));
  yield* forkParked(
    providers.streamChanges.pipe(
      Stream.map(providerUsageKey),
      Stream.changes,
      Stream.runForEach(() => due.invalidate),
    ),
  );
  yield* forkParked(
    usageLimitSources.streamChanges.pipe(
      Stream.map(usageSourcesKey),
      Stream.changes,
      Stream.runForEach(() => due.invalidate),
    ),
  );
  return Effect.fn("UsageLimitRecoveryWorker.sweep", { attributes: routineSpan })(function* () {
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    if (yield* due.isIdle(nowMs)) return;
    const readVersion = yield* due.version;
    const [preferences, currentProviders, currentSources] = yield* Effect.all([
      settings.getSettings,
      providers.getProviders,
      usageLimitSources.current,
    ]);
    const clearance: UsageLimitClearanceContext = {
      providers: currentProviders,
      usageLimitSources: currentSources,
    };
    const candidates = yield* projections.getLimitRecoveryCandidates({
      now,
      autoResume: preferences.autoResumeLimitedThreads,
      snooze: preferences.snoozeLimitedThreads,
      includeEarlyArmed: true,
    });
    let acted = false;
    const waitingEarly: Array<ProjectionStore.ProjectionLimitRecoveryCandidate> = [];
    for (const thread of candidates) {
      const command = limitRecoveryCommand(
        thread,
        preferences.autoResumeLimitedThreads,
        nowMs,
        preferences.snoozeLimitedThreads,
        clearance,
      );
      if (command === null) {
        if (isWaitingForEarlyClearance(thread, nowMs)) {
          waitingEarly.push(thread);
        }
        continue;
      }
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

    let nextRefreshAt = Infinity;
    if (waitingEarly.length === 0) {
      yield* Ref.set(lastRefreshByTargetRef, new Map());
    } else {
      const intervalMs = Duration.toMillis(
        resolveServerBackgroundActivitySettings(preferences).providerHealthRefreshInterval,
      );
      if (intervalMs > 0) {
        // Unattended servers have no foreground client lease, so poll only targets with armed waiting threads.
        const canRunHostWork = yield* backgroundPolicy.shouldRunHostWork;
        if (!canRunHostWork) {
          nextRefreshAt = nowMs + intervalMs;
        } else {
          const targets = new Map<
            string,
            { readonly checkedMs: number; readonly refresh: Effect.Effect<void> }
          >();
          for (const thread of waitingEarly) {
            const provider = currentProviders.find(
              (candidate) => candidate.instanceId === thread.providerInstanceId,
            );
            if (
              !provider ||
              !provider.enabled ||
              !provider.installed ||
              !isProviderAvailable(provider)
            ) {
              continue;
            }
            const endpoint = provider.auth.endpoint;
            const hubSources =
              endpoint === undefined
                ? []
                : currentSources.filter(
                    (source) => source.kind === "cliproxy" && source.origin === endpoint,
                  );
            if (hubSources.length > 0) {
              const parsedTimes = hubSources
                .map((source) => Date.parse(source.checkedAt))
                .filter(Number.isFinite);
              const checkedMs = parsedTimes.length > 0 ? Math.min(...parsedTimes) : 0;
              const existing = targets.get("hub");
              if (!existing || checkedMs < existing.checkedMs) {
                targets.set("hub", { checkedMs, refresh: usageLimitSources.refresh });
              }
            } else {
              const key = `provider:${provider.instanceId}`;
              if (!targets.has(key)) {
                const parsed = provider.usageLimits
                  ? Date.parse(provider.usageLimits.checkedAt)
                  : Number.NaN;
                targets.set(key, {
                  checkedMs: Number.isFinite(parsed) ? parsed : 0,
                  refresh: providers.refreshUsageLimits(provider.instanceId),
                });
              }
            }
          }
          const lastRefreshes = yield* Ref.get(lastRefreshByTargetRef);
          const nextRefreshes = new Map<string, number>();
          const dueRefreshes: Array<Effect.Effect<void>> = [];
          for (const [key, target] of targets) {
            const previous = lastRefreshes.get(key) ?? 0;
            const baseline = Math.max(previous, target.checkedMs);
            const dueAt = baseline + intervalMs;
            if (nowMs >= dueAt) {
              nextRefreshes.set(key, nowMs);
              dueRefreshes.push(target.refresh);
              nextRefreshAt = Math.min(nextRefreshAt, nowMs + intervalMs);
            } else {
              if (previous > 0) nextRefreshes.set(key, previous);
              nextRefreshAt = Math.min(nextRefreshAt, dueAt);
            }
          }
          yield* Ref.set(lastRefreshByTargetRef, nextRefreshes);
          // Providers and hubs enforce their own request timeouts; fork so slow probes do not stall the sweep.
          for (const refresh of dueRefreshes) {
            yield* refresh.pipe(Effect.ignoreCause({ log: true }), Effect.forkIn(scope));
          }
        }
      }
    }

    const wakeAt = yield* projections.getLimitRecoveryWakeAt(now);
    yield* due.record(readVersion, Math.min(wakeAt ?? Infinity, nextRefreshAt), nowMs);
  });
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sweep = yield* makeSweep;
    const scheduler = yield* Scheduler.Scheduler;
    yield* scheduler.register("usage-limit-recovery", sweep());
  }),
);
