import type {
  OrchestrationV2DomainEvent,
  ProviderInstanceId,
  RunId,
  ServerProvider,
  ThreadId,
} from "@t3tools/contracts";
import { chooseUsageLimitFailoverSelection } from "@t3tools/shared/accountRotation";
import { routineSpan } from "@t3tools/shared/observability";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ProviderQuotaPoolService from "../quotaPool/ProviderQuotaPoolService.ts";
import * as DueHint from "../scheduling/DueHint.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import {
  LIMIT_FAILOVER_WINDOW_MS,
  limitFailoverCommand,
  limitRecoveryCommand,
  usageLimitFailoverChainState,
} from "./usageLimitRecovery.ts";

// Events that can make a thread a candidate or change its command; streaming items cannot.
const affectsLimitRecovery = (event: OrchestrationV2DomainEvent) =>
  event.type.startsWith("thread.") ||
  event.type === "run.created" ||
  event.type === "run.updated" ||
  event.type === "runtime-request.updated" ||
  event.type.startsWith("provider-session.") ||
  (event.type === "turn-item.updated" && event.payload.type === "error");

function failoverProviderSignature(
  providers: ReadonlyArray<ServerProvider>,
  cooldownInstanceIds: ReadonlySet<ProviderInstanceId>,
  nowMs: number,
): string {
  return providers
    .map((provider) => {
      const cooling = cooldownInstanceIds.has(provider.instanceId) ? 1 : 0;
      const windows =
        provider.usageLimits?.windows
          .map((window) => {
            const parsedReset = window.resetsAt ? Date.parse(window.resetsAt) : Number.NaN;
            const active = Number.isFinite(parsedReset) && parsedReset > nowMs ? 1 : 0;
            return `${window.id}:${window.usedPercent}:${window.resetsAt ?? ""}:${active}`;
          })
          .join(",") ?? "";
      return `${provider.instanceId}|${provider.enabled ? 1 : 0}|${provider.installed ? 1 : 0}|${provider.availability ?? ""}|${provider.status}|${provider.auth.status}|${cooling}|${windows}`;
    })
    .join(";");
}

function isManuallySnoozedForFailover(
  thread: ProjectionStore.ProjectionLimitRecoveryCandidate,
  nowMs: number,
): boolean {
  if (thread.snoozedUntil == null) return false;
  if (DateTime.toEpochMillis(thread.snoozedUntil) <= nowMs) return false;
  const recovery = thread.limitRecovery;
  const ownedByRecovery =
    recovery?.runId === thread.latestRunId &&
    recovery.snooze === true &&
    DateTime.formatIso(thread.snoozedUntil) === recovery.resetAt;
  return !ownedByRecovery;
}

function computeNextProviderRecoveryWakeMs(
  providers: ReadonlyArray<ServerProvider>,
  nextCooldownExpiryMs: number | null,
  nowMs: number,
  maxWindowEndMs: number,
): number | null {
  let earliest: number | null = null;
  const consider = (candidate: number | null | undefined) => {
    if (candidate == null || !Number.isFinite(candidate)) return;
    if (candidate <= nowMs || candidate > maxWindowEndMs) return;
    if (earliest === null || candidate < earliest) earliest = candidate;
  };
  consider(nextCooldownExpiryMs);
  for (const provider of providers) {
    for (const window of provider.usageLimits?.windows ?? []) {
      if (window.usedPercent < 100 || !window.resetsAt) continue;
      consider(Date.parse(window.resetsAt));
    }
  }
  return earliest;
}

function providerDisplayLabel(
  providers: ReadonlyArray<ServerProvider>,
  instanceId: ProviderInstanceId,
): string {
  const provider = providers.find((entry) => entry.instanceId === instanceId);
  return provider?.displayName?.trim() || instanceId;
}

const makeSweep = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const quotaPool = yield* Effect.serviceOption(ProviderQuotaPoolService.ProviderQuotaPoolService);
  const providerRegistry = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
  const due = DueHint.make();
  const suppressedFailovers = new Map<string, string>();
  const permanentlySettledFailovers = new Set<string>();
  const markPermanentlySettled = (threadId: ThreadId, runId: RunId) => {
    const key = `${threadId}:${runId}`;
    permanentlySettledFailovers.delete(key);
    permanentlySettledFailovers.add(key);
    if (permanentlySettledFailovers.size > 1_000) {
      const oldest = permanentlySettledFailovers.values().next().value;
      if (oldest !== undefined) permanentlySettledFailovers.delete(oldest);
    }
  };
  const failoverAttempts = new Map<string, number>();
  const waitingDelegatedFailovers = new Map<ThreadId, RunId>();
  let settingsRevision = 0;

  yield* forkParked(
    Stream.runForEach(orchestrator.streamReactorEvents("withTurnItems"), (event) => {
      if (!affectsLimitRecovery(event)) return Effect.void;
      if (
        event.type === "thread.unsnoozed" ||
        event.type === "thread.unarchived" ||
        event.type === "runtime-request.updated"
      ) {
        const prefix = `${event.threadId}:`;
        for (const key of suppressedFailovers.keys()) {
          if (key.startsWith(prefix)) suppressedFailovers.delete(key);
        }
      }
      return due.invalidate;
    }),
  );
  yield* forkParked(
    Stream.runForEach(settings.streamChanges, () =>
      Effect.sync(() => {
        settingsRevision += 1;
        suppressedFailovers.clear();
      }).pipe(Effect.andThen(due.invalidate)),
    ),
  );
  if (Option.isSome(providerRegistry)) {
    yield* forkParked(
      Stream.runForEach(providerRegistry.value.streamChanges, () => due.invalidate),
    );
  }

  return Effect.fn("UsageLimitRecoveryWorker.sweep", { attributes: routineSpan })(function* () {
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    if (yield* due.isIdle(nowMs)) return;
    const readVersion = yield* due.version;
    const preferences = yield* settings.getSettings;
    const failoverEnabled =
      preferences.accountRotation.enabled && preferences.accountRotation.autoSwitchOnUsageLimit;
    const failoverFailedSinceMs = nowMs - LIMIT_FAILOVER_WINDOW_MS;
    const candidates = yield* projections.getLimitRecoveryCandidates({
      now,
      autoResume: preferences.autoResumeLimitedThreads,
      snooze: preferences.snoozeLimitedThreads,
      ...(failoverEnabled
        ? { failoverFailedSince: DateTime.makeUnsafe(failoverFailedSinceMs) }
        : {}),
    });
    const providers =
      candidates.length > 0 && failoverEnabled && Option.isSome(providerRegistry)
        ? yield* providerRegistry.value.getProviders
        : [];

    // Release any delegated subagent previously held for failover if rotation was disabled
    // or its failover window ended before another sweep could deliver the terminal failure.
    if (waitingDelegatedFailovers.size > 0) {
      const candidateById = new Map(candidates.map((row) => [row.id, row]));
      for (const [threadId, runId] of waitingDelegatedFailovers) {
        const current = candidateById.get(threadId);
        const stillEligible =
          failoverEnabled &&
          current !== undefined &&
          current.latestRunId === runId &&
          DateTime.toEpochMillis(current.latestRunCompletedAt ?? current.updatedAt) >=
            failoverFailedSinceMs;
        if (!stillEligible) {
          waitingDelegatedFailovers.delete(threadId);
          markPermanentlySettled(threadId, runId);
          yield* orchestrator.settleUsageLimitFailover({ threadId, runId }).pipe(Effect.ignore);
        }
      }
    }

    // Batch-record cooldowns for every failed candidate before picking any replacement,
    // so simultaneous failures cannot switch onto each other when usage snapshots lag.
    if (Option.isSome(quotaPool)) {
      for (const thread of candidates) {
        if (thread.latestRunId === null) continue;
        const failedAtMs = DateTime.toEpochMillis(thread.latestRunCompletedAt ?? thread.updatedAt);
        yield* quotaPool.value.recordUsageLimit({
          instanceId: thread.providerInstanceId,
          ...(thread.usageLimitResetAt === undefined
            ? {}
            : { resetAtIso: thread.usageLimitResetAt }),
          failedAtMs,
          nowMs,
        });
      }
    }

    const cooldownInstanceIds =
      candidates.length > 0 && failoverEnabled && Option.isSome(quotaPool)
        ? yield* quotaPool.value.getCooldownInstanceIds(nowMs)
        : new Set<ProviderInstanceId>();
    const nextCooldownExpiryMs =
      candidates.length > 0 && failoverEnabled && Option.isSome(quotaPool)
        ? yield* quotaPool.value.getNextCooldownExpiryMs(nowMs)
        : null;
    const providerSignature = failoverEnabled
      ? failoverProviderSignature(providers, cooldownInstanceIds, nowMs)
      : "";
    const suppressionStamp = `${settingsRevision}:${providerSignature}`;

    let acted = false;
    let nextFailoverWakeMs: number | null = null;
    const recordFailoverWake = (candidateMs: number | null) => {
      if (candidateMs === null || candidateMs <= nowMs) return;
      if (nextFailoverWakeMs === null || candidateMs < nextFailoverWakeMs) {
        nextFailoverWakeMs = candidateMs;
      }
    };

    for (const thread of candidates) {
      if (failoverEnabled && thread.latestRunId !== null && providers.length > 0) {
        const failedAtMs = DateTime.toEpochMillis(thread.latestRunCompletedAt ?? thread.updatedAt);
        const windowEndMs = failedAtMs + LIMIT_FAILOVER_WINDOW_MS;
        const suppressionKey = `${thread.id}:${thread.latestRunId}`;
        if (failedAtMs >= failoverFailedSinceMs) {
          if (isManuallySnoozedForFailover(thread, nowMs)) {
            const snoozeMs = DateTime.toEpochMillis(thread.snoozedUntil!);
            if (snoozeMs <= windowEndMs) recordFailoverWake(snoozeMs);
            if (thread.lineage.relationshipToParent === "subagent") {
              waitingDelegatedFailovers.set(thread.id, thread.latestRunId);
            }
            // Never fall through to ordinary recovery arming, which would overwrite manual snooze.
            continue;
          } else if (
            !permanentlySettledFailovers.has(suppressionKey) &&
            suppressedFailovers.get(suppressionKey) !== suppressionStamp
          ) {
            const failoverOutcome = yield* Effect.gen(function* () {
              const detail = yield* projections
                .getThreadProjection(thread.id)
                .pipe(Effect.orElseSucceed(() => null));
              const failedRun = detail?.runs.find((run) => run.id === thread.latestRunId);
              if (!detail || !failedRun) return "none" as const;
              const chain = usageLimitFailoverChainState(detail.runs, failedRun.id);
              if (chain.switchCount >= preferences.accountRotation.maxAutoSwitchesPerChain) {
                suppressedFailovers.set(suppressionKey, suppressionStamp);
                waitingDelegatedFailovers.delete(thread.id);
                if (thread.lineage.relationshipToParent === "subagent") {
                  markPermanentlySettled(thread.id, failedRun.id);
                  yield* orchestrator
                    .settleUsageLimitFailover({
                      threadId: thread.id,
                      runId: failedRun.id,
                    })
                    .pipe(Effect.ignore);
                }
                return "none" as const;
              }
              const activeRunsByInstance = Option.isSome(quotaPool)
                ? yield* quotaPool.value.getActiveRunCounts()
                : undefined;
              const chosen = chooseUsageLimitFailoverSelection({
                currentSelection: failedRun.modelSelection,
                config: preferences.accountRotation,
                providers,
                settings: preferences,
                projectId: thread.projectId,
                fallbackModelSelection: preferences.fallbackModelSelection,
                attemptedInstanceIds: chain.attemptedInstanceIds,
                cooldownInstanceIds,
                ...(activeRunsByInstance === undefined ? {} : { activeRunsByInstance }),
                now: nowMs,
              });
              if (chosen === null) {
                suppressedFailovers.set(suppressionKey, suppressionStamp);
                const recoveryWakeMs = computeNextProviderRecoveryWakeMs(
                  providers,
                  nextCooldownExpiryMs,
                  nowMs,
                  windowEndMs,
                );
                if (recoveryWakeMs !== null) {
                  recordFailoverWake(recoveryWakeMs);
                  if (thread.lineage.relationshipToParent === "subagent") {
                    waitingDelegatedFailovers.set(thread.id, failedRun.id);
                  }
                } else {
                  waitingDelegatedFailovers.delete(thread.id);
                  if (thread.lineage.relationshipToParent === "subagent") {
                    markPermanentlySettled(thread.id, failedRun.id);
                    yield* orchestrator
                      .settleUsageLimitFailover({
                        threadId: thread.id,
                        runId: failedRun.id,
                      })
                      .pipe(Effect.ignore);
                  }
                }
                return "none" as const;
              }
              const hadSideEffects = Option.isSome(quotaPool)
                ? yield* quotaPool.value
                    .hasExecutedSideEffects(failedRun.id, { includeFailed: true })
                    .pipe(Effect.orElseSucceed(() => true))
                : false;
              const attempt = failoverAttempts.get(suppressionKey) ?? 0;
              const command = limitFailoverCommand({
                threadId: thread.id,
                failedRunId: failedRun.id,
                targetSelection: chosen.selection,
                fromLabel: providerDisplayLabel(providers, failedRun.providerInstanceId),
                toLabel: providerDisplayLabel(providers, chosen.selection.instanceId),
                hadSideEffects,
                attempt,
                nonce: nowMs,
              });
              yield* threads.dispatch(command);
              waitingDelegatedFailovers.delete(thread.id);
              return "dispatched" as const;
            }).pipe(
              Effect.catchCause((cause) => {
                const nextAttempt = (failoverAttempts.get(suppressionKey) ?? 0) + 1;
                failoverAttempts.set(suppressionKey, nextAttempt);
                suppressedFailovers.set(suppressionKey, suppressionStamp);
                const transient = String(cause).includes(
                  "temporarily blocked from usage-limit failover",
                );
                return Effect.logWarning("orchestration-v2.limit-failover.dispatch-failed", {
                  threadId: thread.id,
                  cause,
                }).pipe(
                  Effect.andThen(
                    !transient &&
                      thread.lineage.relationshipToParent === "subagent" &&
                      thread.latestRunId !== null
                      ? Effect.sync(() => {
                          waitingDelegatedFailovers.delete(thread.id);
                          markPermanentlySettled(thread.id, thread.latestRunId!);
                        }).pipe(
                          Effect.andThen(
                            orchestrator
                              .settleUsageLimitFailover({
                                threadId: thread.id,
                                runId: thread.latestRunId,
                              })
                              .pipe(Effect.ignore),
                          ),
                        )
                      : Effect.void,
                  ),
                  Effect.as("failed" as const),
                );
              }),
            );
            if (failoverOutcome === "dispatched") {
              acted = true;
              continue;
            }
          } else {
            // Preserve the next cooldown/window wake deadline across unrelated invalidations.
            recordFailoverWake(
              computeNextProviderRecoveryWakeMs(
                providers,
                nextCooldownExpiryMs,
                nowMs,
                windowEndMs,
              ),
            );
          }
        }
      }

      const command = limitRecoveryCommand(
        thread,
        preferences.autoResumeLimitedThreads,
        nowMs,
        preferences.snoozeLimitedThreads,
      );
      if (command === null) continue;
      acted = true;
      yield* Effect.gen(function* () {
        if (command.type === "thread.metadata.update" && command.limitRecovery != null) {
          let effectiveLimitRecovery = command.limitRecovery;
          if (!failoverEnabled && Option.isSome(quotaPool) && thread.latestRunId !== null) {
            const providerConfig = preferences.providerInstances[thread.providerInstanceId];
            if (providerConfig !== undefined) {
              const decision = yield* quotaPool.value
                .selectFailoverInstance({
                  provider: providerConfig.driver,
                  failedInstanceId: thread.providerInstanceId,
                  failedRunId: thread.latestRunId,
                  ...(thread.usageLimitResetAt === undefined
                    ? {}
                    : { resetAtIso: thread.usageLimitResetAt }),
                  nowMs,
                })
                .pipe(Effect.orElseSucceed(() => null));
              if (decision?.action === "park_for_owner") {
                if (decision.reason === "side_effects_executed") {
                  effectiveLimitRecovery = { ...effectiveLimitRecovery, autoResume: false };
                }
                yield* Effect.logInfo("orchestration-v2.limit-recovery.parked-side-effects", {
                  threadId: thread.id,
                  runId: thread.latestRunId,
                  reason: decision.reason,
                });
              }
            }
          }
          yield* orchestrator.autoArmLimitRecovery({
            commandId: command.commandId,
            threadId: thread.id,
            limitRecovery: effectiveLimitRecovery,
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
    const combinedWakeAt = Math.min(wakeAt ?? Infinity, nextFailoverWakeMs ?? Infinity);
    yield* due.record(readVersion, combinedWakeAt, nowMs);
  });
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sweep = yield* makeSweep;
    const scheduler = yield* Scheduler.Scheduler;
    yield* scheduler.register("usage-limit-recovery", sweep());
  }),
);
