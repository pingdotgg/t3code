import {
  makeThreadTriageOutboxStore,
  type SuspendedThreadTriage,
  ThreadTriageOutboxStorageError,
  type ThreadTriageOutboxHoldLock,
} from "@t3tools/client-runtime/platform";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

const KEY = "t3code:thread-triage-outbox";
const HOLD_RECORD_PREFIX = "t3code:thread-triage-outbox:hold:";
const STORAGE_LOCK = "t3code:thread-triage-outbox:storage";
const HOLD_LOCK_PREFIX = "t3code:thread-triage-hold:";
const HOLD_LEASE_PREFIX = "t3code:thread-triage-hold-lease:";
const HOLD_PROBE_PREFIX = "t3code:thread-triage-hold-probe:";
const HOLD_PROBE_CHANNEL = "t3code:thread-triage-hold-probe";
// Chrome throttles background `setInterval` to once per minute after 5 minutes hidden, so the
// fallback lease exceeds 2x that cadence and expired leases probe live tabs before replaying.
const FALLBACK_HOLD_LEASE_MS = 150_000;
const FALLBACK_HOLD_HEARTBEAT_MS = 15_000;
const FALLBACK_HOLD_PROBE_MS = 250;
const WEB_LOCK_RECHECK_MS = 2_000;

let probeSequence = 0;

type FallbackLeaseStatus =
  | { readonly _tag: "unloaded" }
  | { readonly _tag: "active"; readonly remainingMs: number }
  | { readonly _tag: "expired" };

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

function markFallbackLeaseUnloaded(token: string) {
  try {
    window.localStorage.setItem(`${HOLD_LEASE_PREFIX}${token}`, "0");
  } catch {
    // Ignore storage errors on best-effort fallback lease unload signal.
  }
}

function clearFallbackLease(token: string) {
  try {
    window.localStorage.removeItem(`${HOLD_LEASE_PREFIX}${token}`);
  } catch {
    // Ignore storage errors on best-effort fallback lease cleanup.
  }
}

function readFallbackLeaseStatus(hold: SuspendedThreadTriage, now: number): FallbackLeaseStatus {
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
  if (expiresAt === 0) return { _tag: "unloaded" };
  const effectiveExpiry =
    expiresAt ?? DateTime.toEpochMillis(hold.suspendedAt) + FALLBACK_HOLD_LEASE_MS;
  const remainingMs = effectiveExpiry - now;
  return remainingMs > 0 ? { _tag: "active", remainingMs } : { _tag: "expired" };
}

export function makeBrowserHoldLock(): ThreadTriageOutboxHoldLock {
  const activeTokens = new Set<string>();
  const fallbackTokens = new Set<string>();
  let responderChannel: BroadcastChannel | undefined;
  let responderStorageListener: ((event: StorageEvent) => void) | undefined;

  const stopResponderIfIdle = () => {
    if (fallbackTokens.size > 0) return;
    if (
      responderStorageListener !== undefined &&
      typeof window !== "undefined" &&
      typeof window.removeEventListener === "function"
    ) {
      window.removeEventListener("storage", responderStorageListener);
      responderStorageListener = undefined;
    }
    if (responderChannel !== undefined) {
      try {
        responderChannel.close();
      } catch {
        // Ignore BroadcastChannel close errors.
      }
      responderChannel = undefined;
    }
  };

  const ensureResponder = () => {
    if (typeof window === "undefined") return;
    if (responderChannel === undefined && typeof BroadcastChannel !== "undefined") {
      try {
        const channel = new BroadcastChannel(HOLD_PROBE_CHANNEL);
        channel.addEventListener("message", (event: MessageEvent<unknown>) => {
          const data = event.data as {
            readonly type?: unknown;
            readonly token?: unknown;
          } | null;
          if (
            data?.type === "probe" &&
            typeof data.token === "string" &&
            fallbackTokens.has(data.token)
          ) {
            writeFallbackLease(data.token, Date.now());
            try {
              // oxlint-disable-next-line unicorn/require-post-message-target-origin -- BroadcastChannel is scoped to the origin
              channel.postMessage({ type: "alive", token: data.token });
            } catch {
              // Ignore BroadcastChannel post errors.
            }
          }
        });
        responderChannel = channel;
      } catch {
        // Fall back to storage-event responder below.
      }
    }
    if (responderStorageListener === undefined && typeof window.addEventListener === "function") {
      responderStorageListener = (event) => {
        if (!event.key?.startsWith(HOLD_PROBE_PREFIX) || event.newValue === null) return;
        const token = event.key.slice(HOLD_PROBE_PREFIX.length);
        if (!fallbackTokens.has(token)) return;
        writeFallbackLease(token, Date.now());
        try {
          // oxlint-disable-next-line unicorn/require-post-message-target-origin -- BroadcastChannel is scoped to the origin
          responderChannel?.postMessage({ type: "alive", token });
        } catch {
          // Ignore BroadcastChannel post errors.
        }
      };
      window.addEventListener("storage", responderStorageListener);
    }
  };

  const waitForProbeAck = (hold: SuspendedThreadTriage, now: number) =>
    Effect.callback<void>((resume) => {
      if (typeof window === "undefined") {
        return Effect.void;
      }
      const probeKey = `${HOLD_PROBE_PREFIX}${hold.token}`;
      const leaseKey = `${HOLD_LEASE_PREFIX}${hold.token}`;
      let settled = false;
      let channel: BroadcastChannel | undefined;

      const cleanup = () => {
        if (typeof window.removeEventListener === "function") {
          window.removeEventListener("storage", onStorage);
        }
        try {
          channel?.close();
        } catch {
          // Ignore BroadcastChannel close errors.
        }
        channel = undefined;
        try {
          window.localStorage.removeItem(probeKey);
        } catch {
          // Ignore probe key cleanup errors.
        }
      };

      const finish = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resume(Effect.void);
      };

      const onStorage = (event: StorageEvent) => {
        if (event.key !== leaseKey || event.newValue === null) return;
        const expiresAt = Number(event.newValue);
        if (Number.isFinite(expiresAt) && expiresAt > now) {
          finish();
        }
      };

      if (typeof window.addEventListener === "function") {
        window.addEventListener("storage", onStorage);
      }
      if (typeof BroadcastChannel !== "undefined") {
        try {
          channel = new BroadcastChannel(HOLD_PROBE_CHANNEL);
          channel.addEventListener("message", (event: MessageEvent<unknown>) => {
            const data = event.data as {
              readonly type?: unknown;
              readonly token?: unknown;
            } | null;
            if (data?.type === "alive" && data.token === hold.token) {
              finish();
            }
          });
          // oxlint-disable-next-line unicorn/require-post-message-target-origin -- BroadcastChannel is scoped to the origin
          channel.postMessage({ type: "probe", token: hold.token });
        } catch {
          // Fall back to storage-event probe below.
        }
      }
      try {
        window.localStorage.setItem(probeKey, `${now}:${++probeSequence}`);
      } catch {
        // Ignore storage write errors on best-effort probe.
      }
      return Effect.sync(() => {
        settled = true;
        cleanup();
      });
    });

  const probeFallbackHoldOwner = Effect.fn("BrowserThreadTriageOutboxStore.probeFallbackHoldOwner")(
    function* (hold: SuspendedThreadTriage, now: number) {
      if (typeof window === "undefined") return false;
      const acked = yield* waitForProbeAck(hold, now).pipe(
        Effect.as(true),
        Effect.timeoutOption(Duration.millis(FALLBACK_HOLD_PROBE_MS)),
      );
      if (Option.isSome(acked)) return true;
      const afterNow = yield* Clock.currentTimeMillis;
      return readFallbackLeaseStatus(hold, afterNow)._tag === "active";
    },
  );

  const isFallbackHeld = Effect.fn("BrowserThreadTriageOutboxStore.isFallbackHeld")(function* (
    hold: SuspendedThreadTriage,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const status = readFallbackLeaseStatus(hold, now);
    if (status._tag === "active") return true;
    if (status._tag === "unloaded") return false;
    return yield* probeFallbackHoldOwner(hold, now);
  });

  const fallbackLeaseRecheckDelayMs = Effect.fn(
    "BrowserThreadTriageOutboxStore.fallbackLeaseRecheckDelayMs",
  )(function* (hold: SuspendedThreadTriage) {
    const now = yield* Clock.currentTimeMillis;
    const status = readFallbackLeaseStatus(hold, now);
    if (status._tag === "active") return status.remainingMs;
    if (status._tag === "unloaded") return 0;
    if (yield* probeFallbackHoldOwner(hold, now)) {
      const afterNow = yield* Clock.currentTimeMillis;
      const refreshed = readFallbackLeaseStatus(hold, afterNow);
      return refreshed._tag === "active" ? refreshed.remainingMs : WEB_LOCK_RECHECK_MS;
    }
    return 0;
  });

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
          let renewListener: (() => void) | undefined;

          const startFallbackLease = () => {
            if (released || heartbeat !== undefined) return;
            fallbackTokens.add(token);
            ensureResponder();
            writeFallbackLease(token, initialNow);
            heartbeat = setInterval(() => {
              if (!released) writeFallbackLease(token, Date.now());
            }, FALLBACK_HOLD_HEARTBEAT_MS);
            if (
              typeof document !== "undefined" &&
              typeof document.addEventListener === "function"
            ) {
              renewListener = () => {
                if (!released) writeFallbackLease(token, Date.now());
              };
              document.addEventListener("visibilitychange", renewListener);
              document.addEventListener("freeze", renewListener);
              document.addEventListener("resume", renewListener);
            }
            if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
              pageHideListener = (event) => {
                if (released) return;
                if (event.persisted) writeFallbackLease(token, Date.now());
                else markFallbackLeaseUnloaded(token);
              };
              window.addEventListener("pagehide", pageHideListener);
            }
          };

          const release = () => {
            if (released) return;
            released = true;
            activeTokens.delete(token);
            fallbackTokens.delete(token);
            stopResponderIfIdle();
            if (heartbeat !== undefined) {
              clearInterval(heartbeat);
              heartbeat = undefined;
            }
            if (
              renewListener !== undefined &&
              typeof document !== "undefined" &&
              typeof document.removeEventListener === "function"
            ) {
              document.removeEventListener("visibilitychange", renewListener);
              document.removeEventListener("freeze", renewListener);
              document.removeEventListener("resume", renewListener);
              renewListener = undefined;
            }
            if (
              pageHideListener !== undefined &&
              typeof window !== "undefined" &&
              typeof window.removeEventListener === "function"
            ) {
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
      if (locks === undefined) return yield* isFallbackHeld(hold);
      return yield* Effect.tryPromise({
        try: () =>
          locks.request(
            `${HOLD_LOCK_PREFIX}${hold.token}`,
            { mode: "exclusive", ifAvailable: true },
            (lock) => lock === null,
          ),
        catch: (cause) => new ThreadTriageOutboxStorageError({ cause }),
      }).pipe(Effect.catch(() => isFallbackHeld(hold)));
    }),
    nextRecheckDelayMs: Effect.fn("BrowserThreadTriageOutboxStore.nextRecheckDelayMs")(
      function* (hold) {
        if (activeTokens.has(hold.token)) return undefined;
        const locks = locksApi();
        if (locks === undefined) return yield* fallbackLeaseRecheckDelayMs(hold);
        return yield* Effect.tryPromise({
          try: () =>
            locks.request(
              `${HOLD_LOCK_PREFIX}${hold.token}`,
              { mode: "exclusive", ifAvailable: true },
              (lock) => (lock === null ? WEB_LOCK_RECHECK_MS : 0),
            ),
          catch: (cause) => new ThreadTriageOutboxStorageError({ cause }),
        }).pipe(Effect.catch(() => fallbackLeaseRecheckDelayMs(hold)));
      },
    ),
    cleanup: clearFallbackLease,
  };
}

/** In localStorage, so tabs share it and clearing the environment cache keeps unsynced changes. */
export function makeBrowserThreadTriageOutboxStore() {
  return makeThreadTriageOutboxStore(
    (next) =>
      Effect.try({
        try: () => {
          const value = next(window.localStorage.getItem(KEY));
          if (value !== null) window.localStorage.setItem(KEY, value);
        },
        catch: (cause) => new ThreadTriageOutboxStorageError({ cause }),
      }),
    {
      // Per-token hold keys prevent concurrent plain-HTTP tabs (without Web Locks) from
      // overwriting each other's holds and keep older `{ entries }`-only tabs from erasing them.
      holds: {
        list: () => {
          const keys: Array<string> = [];
          for (let index = 0; index < window.localStorage.length; index += 1) {
            const key = window.localStorage.key(index);
            if (key !== null && key.startsWith(HOLD_RECORD_PREFIX)) {
              keys.push(key);
            }
          }
          const records: Array<string> = [];
          for (const key of keys) {
            const raw = window.localStorage.getItem(key);
            if (raw !== null) records.push(raw);
          }
          return records;
        },
        put: (token, value) => {
          window.localStorage.setItem(`${HOLD_RECORD_PREFIX}${token}`, value);
        },
        remove: (token) => {
          window.localStorage.removeItem(`${HOLD_RECORD_PREFIX}${token}`);
        },
      },
      holdLock: makeBrowserHoldLock(),
      withStorageLock: withBrowserStorageLock,
    },
  );
}

export const browserThreadTriageOutboxStore = makeBrowserThreadTriageOutboxStore();
