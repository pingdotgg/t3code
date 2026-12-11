import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import { forkParked, withoutParentSpan } from "../serverActivation.ts";
import type * as DueHint from "./DueHint.ts";

const DEFAULT_POLL_INTERVAL_MS = 5_000;
// Cap finite sleeps below MISSED_FIXED_TIME_GRACE_MS (10m) so monotonic timers recheck wall-clock
// jumps or host suspend/resume in memory without running SQL queries when nothing is due.
const MAX_FINITE_SLEEP_MS = 5 * 60 * 1_000;

interface RegisteredSource {
  readonly run: Effect.Effect<void>;
  readonly dueHint: DueHint.DueHint | undefined;
  readonly isRunning: () => boolean;
  lastDispatchedDueAtMs: number | null;
}

export class Scheduler extends Context.Service<
  Scheduler,
  {
    readonly register: <E, R>(
      name: string,
      runDueWork: Effect.Effect<void, E, R>,
      dueHint?: DueHint.DueHint,
    ) => Effect.Effect<void, never, R | Scope.Scope>;
  }
>()("t3/scheduling/Scheduler") {}

const make = Effect.gen(function* () {
  const sources = yield* Ref.make(new Map<symbol, RegisteredSource>());
  const wakeup = yield* Queue.sliding<void>(1);
  let loopStarted = false;

  const signalRecompute = () => {
    if (!loopStarted) return;
    Queue.offerUnsafe(wakeup, undefined);
  };

  const register: Scheduler["Service"]["register"] = Effect.fnUntraced(function* <E, R>(
    name: string,
    runDueWork: Effect.Effect<void, E, R>,
    dueHint?: DueHint.DueHint,
  ) {
    const scope = yield* Effect.scope;
    const context = yield* Effect.context<R>();
    const permit = yield* Semaphore.make(1);
    let inFlight = false;
    const run = permit
      .withPermitsIfAvailable(1)(
        Effect.suspend(() => {
          inFlight = true;
          return runDueWork.pipe(
            withoutParentSpan,
            Effect.provideContext(context),
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.void
                : Effect.logWarning("Scheduler source failed", { source: name, cause }),
            ),
            Effect.ensuring(
              Effect.sync(() => {
                inFlight = false;
                if (dueHint !== undefined) {
                  signalRecompute();
                }
              }),
            ),
          );
        }),
      )
      .pipe(Effect.forkIn(scope), Effect.asVoid);
    const id = Symbol(name);
    const entry: RegisteredSource = {
      run,
      dueHint,
      isRunning: () => inFlight,
      lastDispatchedDueAtMs: null,
    };
    const onHintChanged = () => {
      entry.lastDispatchedDueAtMs = null;
      signalRecompute();
    };
    yield* Effect.acquireRelease(
      Effect.gen(function* () {
        const stopInvalidate = dueHint?.onInvalidate(onHintChanged);
        const stopRecord = dueHint?.onRecord(onHintChanged);
        yield* Ref.update(sources, (current) => new Map(current).set(id, entry));
        signalRecompute();
        return () => {
          stopInvalidate?.();
          stopRecord?.();
        };
      }),
      (unsubscribe) =>
        Ref.update(sources, (current) => {
          const next = new Map(current);
          next.delete(id);
          return next;
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              unsubscribe();
              signalRecompute();
            }),
          ),
        ),
    );
    // Due work waits for startup recovery, which would cancel runs it started.
    yield* forkParked(run);
  });

  const tick = Effect.gen(function* () {
    const current = yield* Ref.get(sources);
    const nowMs = yield* Clock.currentTimeMillis;
    yield* Effect.forEach(
      current.values(),
      (entry) =>
        Effect.gen(function* () {
          if (entry.dueHint !== undefined) {
            const dueAtMs = yield* entry.dueHint.nextDueAtMs;
            if (dueAtMs !== null) {
              if (dueAtMs > nowMs) return;
              if (Number.isFinite(dueAtMs)) {
                entry.lastDispatchedDueAtMs = dueAtMs;
              }
            }
          }
          yield* entry.run;
        }),
      { discard: true },
    );
  });

  let nextFallbackTickAtMs: number | null = null;
  const nextWakePlan = Effect.gen(function* () {
    const current = yield* Ref.get(sources);
    if (current.size === 0) {
      nextFallbackTickAtMs = null;
      return { delayMs: Infinity, clamped: false };
    }
    const nowMs = yield* Clock.currentTimeMillis;
    let minRemainingMs = Infinity;
    let needsFallbackPoll = false;
    for (const entry of current.values()) {
      if (entry.dueHint === undefined) {
        needsFallbackPoll = true;
        continue;
      }
      const dueAtMs = yield* entry.dueHint.nextDueAtMs;
      if (dueAtMs === null) {
        needsFallbackPoll = true;
      } else if (dueAtMs !== Infinity) {
        const remainingMs = dueAtMs - nowMs;
        if (remainingMs > 0) {
          minRemainingMs = Math.min(minRemainingMs, remainingMs);
        } else if (!entry.isRunning() && entry.lastDispatchedDueAtMs !== dueAtMs) {
          return { delayMs: 0, clamped: false };
        } else {
          needsFallbackPoll = true;
        }
      }
    }
    if (needsFallbackPoll) {
      // Keep an absolute fallback deadline so frequent wakeup signals cannot starve polling.
      nextFallbackTickAtMs ??= nowMs + DEFAULT_POLL_INTERVAL_MS;
      const fallbackDelayMs = Math.max(0, nextFallbackTickAtMs - nowMs);
      return {
        delayMs: Math.min(minRemainingMs, fallbackDelayMs),
        clamped: false,
      };
    }
    nextFallbackTickAtMs = null;
    if (!Number.isFinite(minRemainingMs)) {
      return { delayMs: Infinity, clamped: false };
    }
    if (minRemainingMs > MAX_FINITE_SLEEP_MS) {
      return { delayMs: MAX_FINITE_SLEEP_MS, clamped: true };
    }
    return { delayMs: minRemainingMs, clamped: false };
  });

  // Sleep until the earliest source's nextDueAt or an invalidate. A hint's due time is at most
  // 10 minutes after its last check, so every source is rechecked at least that often.
  yield* forkParked(
    Effect.gen(function* () {
      loopStarted = true;
      while (true) {
        const { delayMs, clamped } = yield* nextWakePlan;
        if (!Number.isFinite(delayMs)) {
          yield* Queue.take(wakeup);
          continue;
        }
        if (delayMs === 0) {
          nextFallbackTickAtMs = null;
          yield* tick;
          continue;
        }
        const woke = yield* Queue.take(wakeup).pipe(Effect.timeoutOption(Duration.millis(delayMs)));
        if (Option.isNone(woke) && !clamped) {
          nextFallbackTickAtMs = null;
          yield* tick;
        }
      }
    }),
  );
  return Scheduler.of({ register });
});

export const layer = Layer.effect(Scheduler, make);
