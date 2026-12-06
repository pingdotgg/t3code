import {
  makeThreadTriageOutboxStore,
  ThreadTriageOutboxStorageError,
  type ThreadTriageOutboxHoldLock,
} from "@t3tools/client-runtime/platform";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

const KEY = "t3code:thread-triage-outbox";
const HOLDS_KEY = "t3code:thread-triage-outbox:holds";
const HOLD_LOCK_PREFIX = "t3code:thread-triage-hold:";
const FALLBACK_HOLD_LEASE_MS = 30_000;

function makeBrowserHoldLock(): ThreadTriageOutboxHoldLock {
  const activeTokens = new Set<string>();
  const withinFallbackLease = (suspendedAt: DateTime.Utc) =>
    Clock.currentTimeMillis.pipe(
      Effect.map((now) => now - DateTime.toEpochMillis(suspendedAt) < FALLBACK_HOLD_LEASE_MS),
    );
  const locksApi = () =>
    typeof navigator !== "undefined" && navigator.locks !== undefined ? navigator.locks : undefined;

  return {
    acquire: (token) =>
      Effect.callback<() => void>((resume) => {
        activeTokens.add(token);
        let released = false;
        let resumed = false;
        let releaseLock: (() => void) | undefined;
        const release = () => {
          if (released) return;
          released = true;
          activeTokens.delete(token);
          releaseLock?.();
        };
        const finish = () => {
          if (resumed) return;
          resumed = true;
          resume(Effect.succeed(release));
        };
        const locks = locksApi();
        if (locks === undefined) {
          finish();
          return Effect.sync(release);
        }
        try {
          void locks
            .request(`${HOLD_LOCK_PREFIX}${token}`, { mode: "exclusive" }, () => {
              if (released) return;
              return new Promise<void>((resolve) => {
                releaseLock = resolve;
                finish();
              });
            })
            .catch(() => {
              finish();
            });
        } catch {
          finish();
        }
        return Effect.sync(release);
      }),
    isHeld: Effect.fn("BrowserThreadTriageOutboxStore.isHeld")(function* (hold) {
      if (activeTokens.has(hold.token)) return true;
      const locks = locksApi();
      if (locks === undefined) return yield* withinFallbackLease(hold.suspendedAt);
      return yield* Effect.tryPromise({
        try: () =>
          locks.request(
            `${HOLD_LOCK_PREFIX}${hold.token}`,
            { mode: "exclusive", ifAvailable: true },
            (lock) => lock === null,
          ),
        catch: (cause) => new ThreadTriageOutboxStorageError({ cause }),
      }).pipe(Effect.catch(() => withinFallbackLease(hold.suspendedAt)));
    }),
  };
}

/** In localStorage, so tabs share it and clearing the environment cache keeps unsynced changes. */
export const browserThreadTriageOutboxStore = makeThreadTriageOutboxStore(
  (next) =>
    Effect.try({
      try: () => {
        const value = next(window.localStorage.getItem(KEY));
        if (value !== null) window.localStorage.setItem(KEY, value);
      },
      catch: (cause) => new ThreadTriageOutboxStorageError({ cause }),
    }),
  {
    holds: {
      read: () => window.localStorage.getItem(HOLDS_KEY),
      write: (value) => {
        if (value === null) window.localStorage.removeItem(HOLDS_KEY);
        else window.localStorage.setItem(HOLDS_KEY, value);
      },
    },
    holdLock: makeBrowserHoldLock(),
  },
);
