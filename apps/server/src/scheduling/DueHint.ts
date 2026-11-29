import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";

// Finite deadlines recheck periodically in case the wall clock changes.
const DUE_HINT_MAX_AGE_MS = 10 * 60 * 1_000;

/**
 * Remembers when a source next has work and wakes its scheduler after mutations.
 * `invalidate` after every write that can move work earlier. A source records
 * only if no write happened since it read `version`.
 */
export const make = () => {
  let version = 0;
  let changed = Deferred.makeUnsafe<void>();
  let hint: { readonly dueAtMs: number; readonly checkedAtMs: number } | null = null;
  return {
    invalidate: Effect.sync(() => {
      version++;
      hint = null;
      Deferred.doneUnsafe(changed, Effect.void);
    }),
    version: Effect.sync(() => version),
    isIdle: (nowMs: number) =>
      Effect.sync(
        () =>
          hint !== null && hint.dueAtMs > nowMs && nowMs - hint.checkedAtMs < DUE_HINT_MAX_AGE_MS,
      ),
    record: (readVersion: number, dueAtMs: number, nowMs: number) =>
      Effect.sync(() => {
        if (readVersion === version) hint = { dueAtMs, checkedAtMs: nowMs };
      }),
    wait: Effect.suspend(() => {
      const signal = changed;
      const deadline = hint;
      const timer =
        deadline?.dueAtMs === Infinity
          ? Effect.never
          : Clock.currentTimeMillis.pipe(
              Effect.flatMap((now) => {
                const remaining =
                  deadline === null
                    ? 0
                    : Math.min(deadline.dueAtMs, deadline.checkedAtMs + DUE_HINT_MAX_AGE_MS) - now;
                // An expired hint after failed work retains the normal retry delay.
                return Effect.sleep(
                  remaining > 0 ? Math.min(remaining, DUE_HINT_MAX_AGE_MS) : 5_000,
                );
              }),
            );
      return Effect.raceFirst(Deferred.await(signal), timer).pipe(
        Effect.andThen(
          Effect.sync(() => {
            changed = Deferred.makeUnsafe<void>();
          }),
        ),
      );
    }),
  };
};
