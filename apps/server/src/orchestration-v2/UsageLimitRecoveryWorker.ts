import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as DueHint from "../scheduling/DueHint.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import { routineSpan } from "@t3tools/shared/observability";
import { limitRecoveryCommand, makeRefillTracker } from "./usageLimitRecovery.ts";

// Events that can make a thread a candidate or change its command; streaming items cannot.
const affectsLimitRecovery = (event: OrchestrationV2DomainEvent) =>
  event.type.startsWith("thread.") ||
  event.type === "run.created" ||
  event.type === "run.updated" ||
  event.type === "runtime-request.updated" ||
  event.type.startsWith("provider-session.") ||
  (event.type === "turn-item.updated" && event.payload.type === "error");

// Followed from here on: a window can be used up and refill before the next sweep.
const startsLimitWait = (event: OrchestrationV2DomainEvent) =>
  (event.type === "turn-item.updated" &&
    event.payload.type === "error" &&
    event.payload.failure.class === "usage_limit") ||
  (event.type === "thread.metadata-updated" && event.payload.limitRecovery?.autoResume === true);

// A reading can clear before the provider accepts work again, but must not start a retry loop.
const MAX_EARLY_TRIES = 3;

const makeSweep = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const registry = yield* ProviderRegistry.ProviderRegistry;
  // Null while no thread waits for a reset, so provider updates cost nothing then.
  let refills: ReturnType<typeof makeRefillTracker> | null = null;
  // Early tries per thread, read only while its latest one stands refused ahead of the same reset.
  const earlyTries = new Map<ThreadId, number>();
  let refillsSeen = 0;
  let refillsHandled = 0;
  const due = DueHint.make();
  const followRefills = Effect.gen(function* () {
    if (refills !== null) return;
    const tracker = makeRefillTracker();
    refills = tracker;
    tracker.observe(yield* registry.getProviders, DateTime.toEpochMillis(yield* DateTime.now));
  });
  yield* forkParked(
    Stream.runForEach(orchestrator.streamReactorEvents("withTurnItems"), (event) =>
      affectsLimitRecovery(event)
        ? Effect.andThen(due.invalidate, startsLimitWait(event) ? followRefills : Effect.void)
        : Effect.void,
    ),
  );
  yield* forkParked(Stream.runForEach(settings.streamChanges, () => due.invalidate));
  yield* forkParked(
    Stream.runForEach(registry.streamChanges, (providers) =>
      Effect.gen(function* () {
        if (!refills?.observe(providers, DateTime.toEpochMillis(yield* DateTime.now))) return;
        refillsSeen++;
        yield* due.invalidate;
      }),
    ),
  );
  return Effect.fn("UsageLimitRecoveryWorker.sweep", { attributes: routineSpan })(function* () {
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    if (yield* due.isIdle(nowMs)) return;
    const readVersion = yield* due.version;
    const refill = refillsSeen;
    const checkRefills = refill > refillsHandled;
    const preferences = yield* settings.getSettings;
    const candidates = yield* projections.getLimitRecoveryCandidates({
      now,
      includePendingResumes: checkRefills,
      autoResume: preferences.autoResumeLimitedThreads,
      snooze: preferences.snoozeLimitedThreads,
    });
    let acted = false;
    for (const thread of candidates) {
      const tries =
        thread.refusedContinuationOfRunId === undefined ? 0 : (earlyTries.get(thread.id) ?? 0);
      // Another refusal without a reset would lose the one this thread still waits for.
      const refilled =
        checkRefills &&
        refills !== null &&
        !thread.refusedWithoutReset &&
        tries < MAX_EARLY_TRIES &&
        refills.hasRefilled(thread, nowMs);
      const command = limitRecoveryCommand(
        thread,
        preferences.autoResumeLimitedThreads,
        nowMs,
        preferences.snoozeLimitedThreads,
        refilled,
      );
      if (command === null) continue;
      // A failed early send waits for the reset or another refill instead of repeating every tick.
      const early =
        command.type === "message.dispatch" && Date.parse(thread.usageLimitResetAt ?? "") > nowMs;
      acted ||= !early;
      yield* Effect.gen(function* () {
        if (command.type === "thread.metadata.update" && command.limitRecovery != null) {
          yield* orchestrator.autoArmLimitRecovery({
            commandId: command.commandId,
            threadId: command.threadId,
            limitRecovery: command.limitRecovery,
          });
        } else {
          yield* threads.dispatch(command);
          if (early) earlyTries.set(thread.id, tries + 1);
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
    refillsHandled = refill;
    const wakeAt = yield* projections.getLimitRecoveryWakeAt(now);
    if (wakeAt !== null) yield* followRefills;
    // A thread that began waiting during this sweep keeps its readings.
    else if ((yield* due.version) === readVersion) refills = null;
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
