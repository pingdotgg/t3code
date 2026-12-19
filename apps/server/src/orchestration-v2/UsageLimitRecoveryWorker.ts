import type {
  OrchestrationV2DomainEvent,
  ProviderInstanceId,
  ServerProvider,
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

function failoverProviderSignature(providers: ReadonlyArray<ServerProvider>): string {
  return providers
    .map((provider) => {
      const windows =
        provider.usageLimits?.windows
          .map((window) => `${window.id}:${window.usedPercent}:${window.resetsAt ?? ""}`)
          .join(",") ?? "";
      return `${provider.instanceId}|${provider.enabled ? 1 : 0}|${provider.installed ? 1 : 0}|${provider.availability ?? ""}|${provider.status}|${provider.auth.status}|${windows}`;
    })
    .join(";");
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
  let settingsRevision = 0;

  yield* forkParked(
    Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
      affectsLimitRecovery(event) ? due.invalidate : Effect.void,
    ),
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
    const providerSignature = failoverEnabled ? failoverProviderSignature(providers) : "";
    const suppressionStamp = `${settingsRevision}:${providerSignature}`;

    let acted = false;
    for (const thread of candidates) {
      if (Option.isSome(quotaPool) && thread.latestRunId !== null) {
        yield* quotaPool.value.recordUsageLimit({
          instanceId: thread.providerInstanceId,
          ...(thread.usageLimitResetAt === undefined
            ? {}
            : { resetAtIso: thread.usageLimitResetAt }),
          nowMs,
        });
      }

      if (failoverEnabled && thread.latestRunId !== null && providers.length > 0) {
        const failedAtMs = DateTime.toEpochMillis(thread.latestRunCompletedAt ?? thread.updatedAt);
        const suppressionKey = `${thread.id}:${thread.latestRunId}`;
        if (
          failedAtMs >= failoverFailedSinceMs &&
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
              return "none" as const;
            }
            const cooldownInstanceIds = Option.isSome(quotaPool)
              ? yield* quotaPool.value.getCooldownInstanceIds(nowMs)
              : new Set<ProviderInstanceId>();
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
              return "none" as const;
            }
            const hadSideEffects = Option.isSome(quotaPool)
              ? yield* quotaPool.value
                  .hasExecutedSideEffects(failedRun.id)
                  .pipe(Effect.orElseSucceed(() => false))
              : false;
            const command = limitFailoverCommand({
              threadId: thread.id,
              failedRunId: failedRun.id,
              targetSelection: chosen.selection,
              fromLabel: providerDisplayLabel(providers, failedRun.providerInstanceId),
              toLabel: providerDisplayLabel(providers, chosen.selection.instanceId),
              hadSideEffects,
            });
            yield* threads.dispatch(command);
            return "dispatched" as const;
          }).pipe(
            Effect.catchCause((cause) => {
              suppressedFailovers.set(suppressionKey, suppressionStamp);
              return Effect.logWarning("orchestration-v2.limit-failover.dispatch-failed", {
                threadId: thread.id,
                cause,
              }).pipe(Effect.as("failed" as const));
            }),
          );
          if (failoverOutcome === "dispatched") {
            acted = true;
            continue;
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
          if (
            !preferences.accountRotation.enabled &&
            Option.isSome(quotaPool) &&
            thread.latestRunId !== null
          ) {
            const providerConfig = preferences.providerInstances[thread.providerInstanceId];
            if (
              providerConfig !== undefined &&
              preferences.providerQuotaPools[providerConfig.driver]?.enabled === true
            ) {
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
    yield* due.record(readVersion, wakeAt ?? Infinity, nowMs);
  });
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sweep = yield* makeSweep;
    const scheduler = yield* Scheduler.Scheduler;
    yield* scheduler.register("usage-limit-recovery", sweep());
  }),
);
