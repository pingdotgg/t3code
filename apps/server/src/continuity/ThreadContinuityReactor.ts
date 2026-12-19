import type { OrchestrationV2DomainEvent, RunId, ThreadId } from "@t3tools/contracts";
import { routineSpan } from "@t3tools/shared/observability";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as DueHint from "../scheduling/DueHint.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ThreadContinuityService from "./ThreadContinuityService.ts";

const isTerminalRunStatus = (status: string): boolean =>
  status === "completed" ||
  status === "failed" ||
  status === "interrupted" ||
  status === "cancelled" ||
  status === "rolled_back";

const affectsContinuity = (event: OrchestrationV2DomainEvent): boolean =>
  event.type === "thread.archived" ||
  event.type === "thread.unarchived" ||
  event.type === "thread.deleted" ||
  (event.type === "run.updated" && isTerminalRunStatus(event.payload.status)) ||
  event.type === "runtime-request.updated" ||
  (event.type === "turn-item.updated" &&
    ((event.payload.type === "run_interrupt_request" && event.payload.status === "completed") ||
      event.payload.type === "secret_request"));

const makeSweep = Effect.gen(function* () {
  const continuity = yield* ThreadContinuityService.ThreadContinuityService;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const due = DueHint.make();

  yield* forkParked(
    Stream.runForEach(orchestrator.streamDomainEvents, (event) => {
      if (
        event.type === "turn-item.updated" &&
        event.payload.type === "run_interrupt_request" &&
        event.payload.status === "completed"
      ) {
        return continuity
          .handleStopEvent(
            event.threadId as ThreadId,
            (event.payload.runId ?? null) as RunId | null,
            { terminal: false },
          )
          .pipe(
            Effect.andThen(due.invalidate),
            Effect.catchCause((cause) =>
              Effect.logWarning("continuity.stop-event-failed", { cause }),
            ),
          );
      }
      if (
        event.type === "run.updated" &&
        (event.payload.status === "interrupted" || event.payload.status === "cancelled")
      ) {
        return continuity
          .handleStopEvent(event.threadId as ThreadId, event.payload.id, { terminal: true })
          .pipe(
            Effect.andThen(due.invalidate),
            Effect.catchCause((cause) =>
              Effect.logWarning("continuity.stop-event-failed", { cause }),
            ),
          );
      }
      if (
        event.type === "run.updated" &&
        (event.payload.status === "completed" ||
          event.payload.status === "failed" ||
          event.payload.status === "rolled_back")
      ) {
        return continuity
          .handleRunTerminal(event.threadId as ThreadId, event.payload.id, event.payload.status)
          .pipe(
            Effect.andThen(due.invalidate),
            Effect.catchCause((cause) =>
              Effect.logWarning("continuity.terminal-event-failed", { cause }),
            ),
          );
      }
      return affectsContinuity(event) ? due.invalidate : Effect.void;
    }),
  );

  yield* forkParked(Stream.runForEach(settings.streamChanges, () => due.invalidate));

  return Effect.fn("ThreadContinuityReactor.sweep", { attributes: routineSpan })(function* () {
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const interrupted = yield* continuity
      .enforceActiveTimeouts()
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("continuity.timeout-sweep-failed", { cause }).pipe(Effect.as(0)),
        ),
      );
    if (interrupted === 0 && (yield* due.isIdle(nowMs))) return;
    const readVersion = yield* due.version;

    const currentSettings = yield* settings.getSettings.pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("continuity.settings-read-failed", { cause }).pipe(Effect.as(null)),
      ),
    );
    const dryRun = currentSettings === null || currentSettings.threadContinuity.mode !== "pilot";
    const evaluated = yield* continuity
      .evaluateAll({ dryRun })
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("continuity.evaluate-sweep-failed", { cause }).pipe(Effect.as(null)),
        ),
      );
    if (evaluated === null || evaluated.admittedCount > 0) return;
    // Wait until a domain or settings event invalidates the hint (backstop refreshes every 10 min).
    yield* due.record(readVersion, Number.POSITIVE_INFINITY, nowMs);
  });
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sweep = yield* makeSweep;
    const scheduler = yield* Scheduler.Scheduler;
    yield* scheduler.register("thread-continuity", sweep());
  }),
);
