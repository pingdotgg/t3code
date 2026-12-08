import {
  CommandId,
  isProviderAvailable,
  MessageId,
  type OrchestrationV2Command,
  type OrchestrationV2DomainEvent,
  type ServerProvider,
  type UsageLimitSourceSnapshot,
} from "@t3tools/contracts";
import { resolveServerBackgroundActivitySettings } from "@t3tools/shared/backgroundActivitySettings";
import { routineSpan } from "@t3tools/shared/observability";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as DueHint from "../scheduling/DueHint.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as UsageLimitSources from "../usage/UsageLimitSources.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import { findClearedUsageAt, type UsageLimitClearanceContext } from "./UsageLimitClearance.ts";

export { type UsageLimitClearanceContext } from "./UsageLimitClearance.ts";

export const MAX_OVERDUE_ARM_MS = 24 * 60 * 60 * 1000;

const providerUsageKey = (providers: ReadonlyArray<ServerProvider>) =>
  JSON.stringify(
    providers.map((provider) => [
      provider.instanceId,
      provider.driver,
      provider.enabled,
      provider.installed,
      isProviderAvailable(provider),
      provider.status,
      provider.auth.endpoint ?? null,
      provider.usageLimits?.checkedAt ?? null,
      provider.usageLimits?.unavailable?.reason ?? null,
      provider.usageLimits?.windows.map((window) => [
        window.id,
        window.usedPercent,
        window.checkedAt ?? null,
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
          account.usageLimits.windows.map((window) => [
            window.id,
            window.usedPercent,
            window.checkedAt ?? null,
          ]),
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

function deliveryRequestToken(requestId: string | undefined): string {
  if (requestId === undefined) return "legacy";
  // Rotating requestId after suppression stores the prior commandId; hash rotated IDs into a
  // bounded generation token so repeated clear-to-exhausted cycles cannot grow IDs without bound.
  if (!requestId.startsWith("limit-resume-early:") && !requestId.startsWith("limit-resume:")) {
    return requestId;
  }
  const genMatch = /:g(\d+)-[0-9a-f]{16}$/.exec(requestId);
  const nextGen = genMatch ? Number(genMatch[1]) + 1 : 1;
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < requestId.length; i++) {
    const code = requestId.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ code, 0x85ebca6b) >>> 0;
  }
  return `g${nextGen}-${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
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
    if (!revisingWaitForReset && nowMs - resetMs > MAX_OVERDUE_ARM_MS) return null;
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
  const deliveryIdentity = `${identity}:${deliveryRequestToken(recovery.requestId)}`;
  // Early continuations use a separate command/message identity so an early rejection before run start
  // cannot leave a rejected receipt that blocks the scheduled reset-time delivery.
  const deliveryPrefix = usageLimitClearedAt === undefined ? "limit-resume" : "limit-resume-early";
  return {
    type: "message.dispatch",
    commandId: CommandId.make(`${deliveryPrefix}:${deliveryIdentity}`),
    messageId: MessageId.make(`${deliveryPrefix}:${deliveryIdentity}`),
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
    const preferences = yield* settings.getSettings;
    const candidates = yield* projections.getLimitRecoveryCandidates({
      now,
      autoResume: preferences.autoResumeLimitedThreads,
      snooze: preferences.snoozeLimitedThreads,
      includeEarlyArmed: true,
    });
    const readClearance = () =>
      Effect.all([providers.getProviders, usageLimitSources.current]).pipe(
        Effect.map(([currentProviders, currentSources]): UsageLimitClearanceContext => ({
          providers: currentProviders,
          usageLimitSources: currentSources,
        })),
      );
    let clearance: UsageLimitClearanceContext | undefined;
    let acted = false;
    const waitingEarly: Array<ProjectionStore.ProjectionLimitRecoveryCandidate> = [];
    for (const thread of candidates) {
      // Re-read current usage after the SQL query and before each dispatch so a reading superseded
      // in flight cannot trigger an early retry.
      clearance = yield* readClearance();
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
    let nextRefreshAt = Infinity;
    if (waitingEarly.length === 0) {
      if (!acted) {
        yield* Ref.set(lastRefreshByTargetRef, new Map());
      }
    } else {
      const { providers: currentProviders, usageLimitSources: currentSources = [] } =
        clearance ?? (yield* readClearance());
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

    // A sweep that acted, or failed to, re-checks on the next tick without starving waiting refreshes.
    if (acted) return;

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
