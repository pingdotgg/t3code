import {
  makeThreadTriageOutboxStore,
  type SuspendedThreadTriage,
  ThreadTriageOutboxStorageError,
  type ThreadTriageOutboxHoldLock,
} from "@t3tools/client-runtime/platform";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

const KEY = "t3code:thread-triage-outbox";
const HOLDS_KEY = "t3code:thread-triage-outbox:holds";
const STORAGE_LOCK = "t3code:thread-triage-outbox:storage";
const HOLD_LOCK_PREFIX = "t3code:thread-triage-hold:";
const HOLD_LEASE_PREFIX = "t3code:thread-triage-hold-lease:";
const FALLBACK_HOLD_LEASE_MS = 30_000;
const FALLBACK_HOLD_HEARTBEAT_MS = 10_000;

const locksApi = () =>
  typeof navigator !== "undefined" && navigator.locks !== undefined ? navigator.locks : undefined;

const acquireWebLock = (name: string) =>
  Effect.callback<() => void>((resume) => {
    let released = false;
    let resumed = false;
    let releaseLock: (() => void) | undefined;
    const release = () => {
      if (released) return;
      released = true;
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
        .request(name, { mode: "exclusive" }, () => {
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
  });

const withBrowserStorageLock = <A, E>(effect: Effect.Effect<A, E>): Effect.Effect<A, E> =>
  Effect.acquireUseRelease(
    acquireWebLock(STORAGE_LOCK),
    () => effect,
    (release) => Effect.sync(release),
  );

function writeFallbackLease(token: string, now: number) {
  try {
    window.localStorage.setItem(
      `${HOLD_LEASE_PREFIX}${token}`,
      String(now + FALLBACK_HOLD_LEASE_MS),
    );
  } catch {
    // Ignore storage errors on best-effort fallback lease heartbeat.
  }
}

function clearFallbackLease(token: string) {
  try {
    window.localStorage.removeItem(`${HOLD_LEASE_PREFIX}${token}`);
  } catch {
    // Ignore storage errors on best-effort fallback lease cleanup.
  }
}

function makeBrowserHoldLock(): ThreadTriageOutboxHoldLock {
  const activeTokens = new Set<string>();
  const fallbackLeaseRemainingMs = (hold: SuspendedThreadTriage) =>
    Clock.currentTimeMillis.pipe(
      Effect.map((now) => {
        const leaseKey = `${HOLD_LEASE_PREFIX}${hold.token}`;
        let expiresAt: number | undefined;
        try {
          const raw = window.localStorage.getItem(leaseKey);
          if (raw !== null) {
            const parsed = Number(raw);
            if (Number.isFinite(parsed)) expiresAt = parsed;
          }
        } catch {
          // Fall back to suspendedAt when localStorage read fails.
        }
        const effectiveExpiry =
          expiresAt ?? DateTime.toEpochMillis(hold.suspendedAt) + FALLBACK_HOLD_LEASE_MS;
        const remaining = effectiveExpiry - now;
        if (remaining <= 0) {
          if (expiresAt !== undefined) clearFallbackLease(hold.token);
          return undefined;
        }
        return remaining;
      }),
    );

  return {
    acquire: (token) =>
      Effect.flatMap(Clock.currentTimeMillis, (initialNow) =>
        Effect.callback<() => void>((resume) => {
          activeTokens.add(token);
          let released = false;
          let resumed = false;
          let releaseLock: (() => void) | undefined;
          let heartbeat: ReturnType<typeof setInterval> | undefined;
          let pageHideListener: ((event: PageTransitionEvent) => void) | undefined;

          const startFallbackLease = () => {
            if (released || heartbeat !== undefined) return;
            writeFallbackLease(token, initialNow);
            heartbeat = setInterval(() => {
              if (!released) writeFallbackLease(token, Date.now());
            }, FALLBACK_HOLD_HEARTBEAT_MS);
            if (typeof window !== "undefined") {
              pageHideListener = (event) => {
                if (!event.persisted) clearFallbackLease(token);
              };
              window.addEventListener("pagehide", pageHideListener);
            }
          };

          const release = () => {
            if (released) return;
            released = true;
            activeTokens.delete(token);
            if (heartbeat !== undefined) {
              clearInterval(heartbeat);
              heartbeat = undefined;
            }
            if (pageHideListener !== undefined && typeof window !== "undefined") {
              window.removeEventListener("pagehide", pageHideListener);
              pageHideListener = undefined;
            }
            clearFallbackLease(token);
            releaseLock?.();
          };
          const finish = () => {
            if (resumed) return;
            resumed = true;
            resume(Effect.succeed(release));
          };
          const locks = locksApi();
          if (locks === undefined) {
            startFallbackLease();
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
                startFallbackLease();
                finish();
              });
          } catch {
            startFallbackLease();
            finish();
          }
          return Effect.sync(release);
        }),
      ),
    isHeld: Effect.fn("BrowserThreadTriageOutboxStore.isHeld")(function* (hold) {
      if (activeTokens.has(hold.token)) return true;
      const locks = locksApi();
      if (locks === undefined) return (yield* fallbackLeaseRemainingMs(hold)) !== undefined;
      return yield* Effect.tryPromise({
        try: () =>
          locks.request(
            `${HOLD_LOCK_PREFIX}${hold.token}`,
            { mode: "exclusive", ifAvailable: true },
            (lock) => lock === null,
          ),
        catch: (cause) => new ThreadTriageOutboxStorageError({ cause }),
      }).pipe(
        Effect.catch(() =>
          fallbackLeaseRemainingMs(hold).pipe(Effect.map((remaining) => remaining !== undefined)),
        ),
      );
    }),
    nextRecheckDelayMs: Effect.fn("BrowserThreadTriageOutboxStore.nextRecheckDelayMs")(
      function* (hold) {
        if (activeTokens.has(hold.token)) return undefined;
        const locks = locksApi();
        if (locks === undefined) return yield* fallbackLeaseRemainingMs(hold);
        return yield* Effect.tryPromise({
          try: () =>
            locks.request(
              `${HOLD_LOCK_PREFIX}${hold.token}`,
              { mode: "exclusive", ifAvailable: true },
              () => undefined as number | undefined,
            ),
          catch: (cause) => new ThreadTriageOutboxStorageError({ cause }),
        }).pipe(Effect.catch(() => fallbackLeaseRemainingMs(hold)));
      },
    ),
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
    withStorageLock: withBrowserStorageLock,
  },
);
