import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

// Like ACP's inactivity check, treat a timer that overruns a short slice by
// more than ten seconds as host sleep. Keep time already spent awake.
const SLICE_MS = 30_000;
const SLEEP_TOLERANCE_MS = 10_000;

export function makeProviderRetryBudget(start: DateTime.Utc, durationMs: number) {
  let last = DateTime.toEpochMillis(start);
  let remaining = durationMs;
  const remainingMs = (now: DateTime.Utc) => {
    const elapsed = DateTime.toEpochMillis(now) - last;
    if (elapsed > Math.min(remaining, SLICE_MS) + SLEEP_TOLERANCE_MS) return remaining;
    return Math.max(0, remaining - Math.max(0, elapsed));
  };
  const wait = Effect.gen(function* () {
    while (remaining > 0) {
      yield* Effect.sleep(Math.min(remaining, SLICE_MS));
      const now = yield* DateTime.now;
      remaining = remainingMs(now);
      last = DateTime.toEpochMillis(now);
    }
  });
  return { remainingMs, wait };
}
