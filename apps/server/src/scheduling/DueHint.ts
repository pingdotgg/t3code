import * as Effect from "effect/Effect";

// Backstop for a write path that forgets to invalidate: every hint, even "nothing due", expires.
const DUE_HINT_MAX_AGE_MS = 10 * 60 * 1_000;

export interface DueHint {
  readonly invalidate: Effect.Effect<void>;
  readonly version: Effect.Effect<number>;
  readonly isIdle: (nowMs: number) => Effect.Effect<boolean>;
  readonly record: (readVersion: number, dueAtMs: number, nowMs: number) => Effect.Effect<void>;
  /** Next epoch-ms timestamp to check, at most the max age after the last check, or `null` if unknown. */
  readonly nextDueAtMs: Effect.Effect<number | null>;
  readonly onInvalidate: (listener: () => void) => () => void;
  readonly onRecord: (listener: () => void) => () => void;
}

/**
 * Remembers when a poller next has work so idle scheduler ticks skip SQL and sleep until due.
 * `invalidate` after every write that can move work earlier; a tick records
 * only if no write happened since it read `version`.
 */
export const make = (): DueHint => {
  let version = 0;
  let hint: { readonly dueAtMs: number; readonly checkedAtMs: number } | null = null;
  const invalidateListeners = new Set<() => void>();
  const recordListeners = new Set<() => void>();
  const notify = (listeners: ReadonlySet<() => void>) => {
    for (const listener of listeners) {
      try {
        listener();
      } catch {}
    }
  };
  return {
    invalidate: Effect.sync(() => {
      version++;
      hint = null;
      notify(invalidateListeners);
    }),
    version: Effect.sync(() => version),
    isIdle: (nowMs: number) =>
      Effect.sync(
        () =>
          hint !== null && hint.dueAtMs > nowMs && nowMs - hint.checkedAtMs < DUE_HINT_MAX_AGE_MS,
      ),
    record: (readVersion: number, dueAtMs: number, nowMs: number) =>
      Effect.sync(() => {
        if (readVersion === version) {
          hint = { dueAtMs, checkedAtMs: nowMs };
          notify(recordListeners);
        }
      }),
    nextDueAtMs: Effect.sync(() =>
      hint === null ? null : Math.min(hint.dueAtMs, hint.checkedAtMs + DUE_HINT_MAX_AGE_MS),
    ),
    onInvalidate: (listener) => {
      invalidateListeners.add(listener);
      return () => {
        invalidateListeners.delete(listener);
      };
    },
    onRecord: (listener) => {
      recordListeners.add(listener);
      return () => {
        recordListeners.delete(listener);
      };
    },
  };
};
