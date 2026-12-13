import type { OrchestrationV2DomainEvent } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as DueHint from "../scheduling/DueHint.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProviderQuotaPoolService from "../quotaPool/ProviderQuotaPoolService.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import { routineSpan } from "@t3tools/shared/observability";
import { limitRecoveryCommand } from "./usageLimitRecovery.ts";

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
  const quotaPool = yield* Effect.serviceOption(ProviderQuotaPoolService.ProviderQuotaPoolService);
  const due = DueHint.make();
  yield* forkParked(
    Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
      affectsLimitRecovery(event) ? due.invalidate : Effect.void,
    ),
  );
  yield* forkParked(Stream.runForEach(settings.streamChanges, () => due.invalidate));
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
    });
    let acted = false;
    for (const thread of candidates) {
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
          if (Option.isSome(quotaPool) && thread.latestRunId !== null) {
            const detail = yield* projections
              .getThreadProjection(thread.id)
              .pipe(Effect.orElseSucceed(() => null));
            const failedRun = detail?.runs.find((run) => run.id === thread.latestRunId);
            if (failedRun !== undefined) {
              yield* quotaPool.value.recordUsageLimit({
                instanceId: failedRun.providerInstanceId,
                ...(thread.usageLimitResetAt === undefined
                  ? {}
                  : { resetAtIso: thread.usageLimitResetAt }),
                nowMs,
              });
              const providerConfig = preferences.providerInstances[failedRun.providerInstanceId];
              if (providerConfig !== undefined) {
                const decision = yield* quotaPool.value
                  .selectFailoverInstance({
                    provider: providerConfig.driver,
                    failedInstanceId: failedRun.providerInstanceId,
                    failedRunId: failedRun.id,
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
                    runId: failedRun.id,
                    reason: decision.reason,
                  });
                }
              }
            }
          }
          yield* orchestrator.autoArmLimitRecovery({
            commandId: command.commandId,
            threadId: command.threadId,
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
