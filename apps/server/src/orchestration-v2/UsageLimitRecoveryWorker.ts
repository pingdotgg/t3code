import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { resolveServerBackgroundActivitySettings } from "@t3tools/shared/backgroundActivitySettings";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as DueHint from "../scheduling/DueHint.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import {
  cancelledTurnItemWork,
  restartCancelledBackgroundWorkNote,
} from "./RestartBackgroundNote.ts";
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

/** Claude's own subagents have no run to resume, so the parent's resume must name them. */
const stoppedSubagentsNote = Effect.fn("UsageLimitRecoveryWorker.stoppedSubagentsNote")(function* (
  projections: ProjectionStore.ProjectionStoreV2Shape,
  threadId: ThreadId,
  limitedRunId: RunId,
) {
  const { runs, turnItems } = yield* projections.getThreadRecords(threadId, ["runs", "turnItems"], {
    turnItemTypes: ["subagent"],
    turnItemStatuses: ["failed"],
  });
  // A background subagent keeps the run that launched it, so match on when it failed instead.
  const previousRunEndedAt = runs.reduce(
    (latest, run) =>
      run.id === limitedRunId || run.startedAt === null || run.completedAt === null
        ? latest
        : Math.max(latest, DateTime.toEpochMillis(run.completedAt)),
    0,
  );
  const work = turnItems.flatMap((item) =>
    item.type === "subagent" &&
    item.status === "failed" &&
    item.origin === "provider_native" &&
    item.driver === "claudeAgent" &&
    item.completedAt !== null &&
    DateTime.toEpochMillis(item.completedAt) >= previousRunEndedAt
      ? (cancelledTurnItemWork(item) ?? [])
      : [],
  );
  return work.length === 0 ? null : restartCancelledBackgroundWorkNote(work, "usage_limit");
});

const makeSweep = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const registry = yield* ProviderRegistry.ProviderRegistry;
  const scope = yield* Effect.scope;
  // Null while no thread waits for a reset, so provider updates cost nothing then.
  let refills: ReturnType<typeof makeRefillTracker> | null = null;
  // Early tries per thread, read only while its latest one stands refused ahead of the same reset.
  const earlyTries = new Map<ThreadId, number>();
  let refillsSeen = 0;
  // The refill each thread last tried to resume on. One held back, as by a snooze, tries later.
  const refillsTried = new Map<ThreadId, number>();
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
  // Idle accounts report no usage, so the worker asks while threads wait on them.
  const rereads = new Map<ProviderInstanceId, { atMs: number; running: boolean }>();
  // The latest failure per instance whose threads could still resume early.
  let waitingSince = new Map<ProviderInstanceId, number>();
  let minIntervalMs = 0;
  let nextAt = Infinity;
  const rereadAt = (instanceId: ProviderInstanceId, sinceMs: number, nowMs: number) => {
    const attempt = rereads.get(instanceId);
    return attempt?.running || refills === null
      ? Infinity
      : refills.rereadAt(instanceId, sinceMs, attempt?.atMs ?? -Infinity, minIntervalMs, nowMs);
  };
  const observe = Effect.fnUntraced(function* (providers: ReadonlyArray<ServerProvider>) {
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    if (refills?.observe(providers, nowMs)) {
      refillsSeen++;
      yield* due.invalidate;
    } else if (
      waitingSince.entries().some(([id, sinceMs]) => rereadAt(id, sinceMs, nowMs) < nextAt)
    )
      yield* due.invalidate;
  });
  yield* forkParked(Stream.runForEach(registry.streamChanges, observe));
  const reread = Effect.fnUntraced(function* (instanceId: ProviderInstanceId, atMs: number) {
    const attempt = { atMs, running: true };
    rereads.set(instanceId, attempt);
    yield* registry.refreshUsageLimits(instanceId).pipe(
      Effect.ignoreCause({ log: true }),
      Effect.andThen(Effect.flatMap(registry.getProviders, observe)),
      Effect.ensuring(
        Effect.suspend(() => {
          attempt.running = false;
          return due.invalidate;
        }),
      ),
      Effect.forkIn(scope),
    );
  });
  return Effect.fn("UsageLimitRecoveryWorker.sweep", { attributes: routineSpan })(function* () {
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    if (yield* due.isIdle(nowMs)) return;
    const readVersion = yield* due.version;
    const refill = refillsSeen;
    const preferences = yield* settings.getSettings;
    const candidates = yield* projections.getLimitRecoveryCandidates({
      now,
      includePendingResumes: true,
      autoResume: preferences.autoResumeLimitedThreads,
      snooze: preferences.snoozeLimitedThreads,
    });
    let acted = false;
    const waiting = new Map<ProviderInstanceId, number>();
    for (const thread of candidates) {
      const tries =
        thread.refusedContinuationOfRunId === undefined ? 0 : (earlyTries.get(thread.id) ?? 0);
      // Another refusal without a reset would lose the one this thread still waits for.
      const mayResumeEarly = !thread.refusedWithoutReset && tries < MAX_EARLY_TRIES;
      const commandFor = (refilled: boolean, candidate = thread) =>
        limitRecoveryCommand(
          candidate,
          preferences.autoResumeLimitedThreads,
          nowMs,
          preferences.snoozeLimitedThreads,
          refilled,
        );
      const command = commandFor(
        refill > (refillsTried.get(thread.id) ?? 0) &&
          mayResumeEarly &&
          refills?.hasRefilled(thread, nowMs) === true,
      );
      if (command === null) {
        const { providerInstanceId, latestRunCompletedAt, snoozedUntil } = thread;
        // Reads go on through a snooze that ends before the reset, so its refill is not missed.
        const wakesEarly =
          snoozedUntil != null &&
          DateTime.toEpochMillis(snoozedUntil) < Date.parse(thread.usageLimitResetAt ?? "");
        if (
          mayResumeEarly &&
          latestRunCompletedAt != null &&
          commandFor(true, wakesEarly ? { ...thread, snoozedUntil: null } : thread)?.type ===
            "message.dispatch"
        )
          waiting.set(
            providerInstanceId,
            Math.max(
              waiting.get(providerInstanceId) ?? -Infinity,
              DateTime.toEpochMillis(latestRunCompletedAt),
            ),
          );
        continue;
      }
      // A failed early send waits for the reset or another refill instead of repeating every tick.
      const early =
        command.type === "message.dispatch" && Date.parse(thread.usageLimitResetAt ?? "") > nowMs;
      acted ||= !early;
      if (early) refillsTried.set(thread.id, refill);
      yield* Effect.gen(function* () {
        if (command.type === "thread.metadata.update" && command.limitRecovery != null) {
          yield* orchestrator.autoArmLimitRecovery({
            commandId: command.commandId,
            threadId: command.threadId,
            limitRecovery: command.limitRecovery,
          });
        } else {
          // The resume matters more than the note, so a failed read only drops the note.
          const note =
            command.type === "message.dispatch" && thread.latestRunId !== null
              ? yield* stoppedSubagentsNote(projections, thread.id, thread.latestRunId).pipe(
                  Effect.catch((cause) =>
                    Effect.logWarning("orchestration-v2.limit-recovery.subagents-unread", {
                      threadId: thread.id,
                      cause,
                    }).pipe(Effect.as(null)),
                  ),
                )
              : null;
          yield* threads.dispatch(
            command.type === "message.dispatch" && note !== null
              ? { ...command, text: `${note}\n\n${command.text}` }
              : command,
          );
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
    waitingSince = waiting;
    minIntervalMs = Duration.toMillis(
      resolveServerBackgroundActivitySettings(preferences).providerHealthRefreshInterval,
    );
    if (waiting.size > 0) yield* followRefills;
    let rereadDueAt = Infinity;
    for (const [instanceId, attempt] of rereads)
      if (!attempt.running && !waiting.has(instanceId)) rereads.delete(instanceId);
    for (const [instanceId, sinceMs] of waiting) {
      const at = rereadAt(instanceId, sinceMs, nowMs);
      if (at <= nowMs) yield* reread(instanceId, nowMs);
      else rereadDueAt = Math.min(rereadDueAt, at);
    }
    // A sweep that acted, or failed to, re-checks on the next tick.
    if (acted) return;
    const wakeAt = yield* projections.getLimitRecoveryWakeAt(now);
    if (wakeAt !== null) yield* followRefills;
    // A thread that began waiting during this sweep keeps its readings.
    else if ((yield* due.version) === readVersion) refills = null;
    nextAt = Math.min(wakeAt ?? Infinity, rereadDueAt);
    yield* due.record(readVersion, nextAt, nowMs);
  });
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sweep = yield* makeSweep;
    const scheduler = yield* Scheduler.Scheduler;
    yield* scheduler.register("usage-limit-recovery", sweep());
  }),
);
