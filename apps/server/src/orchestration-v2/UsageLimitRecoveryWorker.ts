import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import * as DueHint from "../scheduling/DueHint.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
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
  const due = DueHint.make();
  // Nothing indexes completed runs, so threads whose run lost a subagent to a limit wait here until armed.
  const limitedByRun = new Set<ThreadId>();
  const recover = Effect.fn("UsageLimitRecoveryWorker.recover", { attributes: routineSpan })(
    function* (now: DateTime.Utc, threadId?: ThreadId) {
      const nowMs = DateTime.toEpochMillis(now);
      const preferences = yield* settings.getSettings;
      const candidates = yield* projections.getLimitRecoveryCandidates({
        now,
        autoResume: preferences.autoResumeLimitedThreads,
        snooze: preferences.snoozeLimitedThreads,
        ...(threadId === undefined ? {} : { threadId }),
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
      return acted;
    },
  );
  yield* forkParked(
    Stream.runForEach(orchestrator.streamReactorEvents("withTurnItems"), (event) =>
      Effect.gen(function* () {
        if (
          event.type === "run.updated" &&
          event.payload.status === "completed" &&
          event.payload.limitedSubagents?.resetAt != null
        ) {
          limitedByRun.add(event.threadId);
          // Arm now: a restart before the next sweep would lose the thread.
          yield* recover(yield* DateTime.now, event.threadId).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestration-v2.limit-recovery.arm-failed", {
                threadId: event.threadId,
                cause,
              }),
            ),
          );
        }
        if (affectsLimitRecovery(event)) yield* due.invalidate;
      }),
    ),
  );
  yield* forkParked(Stream.runForEach(settings.streamChanges, () => due.invalidate));
  return Effect.fn("UsageLimitRecoveryWorker.sweep", { attributes: routineSpan })(function* () {
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    if (yield* due.isIdle(nowMs)) return;
    const readVersion = yield* due.version;
    // A sweep that acted, or failed to, re-checks on the next tick.
    let acted = yield* recover(now);
    for (const threadId of limitedByRun) {
      if (yield* recover(now, threadId)) acted = true;
      else limitedByRun.delete(threadId);
    }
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
