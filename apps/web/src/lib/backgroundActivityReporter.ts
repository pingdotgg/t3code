import { EnvironmentRegistry } from "@t3tools/client-runtime/connection";
import {
  EnvironmentRpcSubscriptionObserver,
  request,
  type EnvironmentRpcSubscriptionObservation,
} from "@t3tools/client-runtime/rpc";
import type { BackgroundScope, ClientActivityReportInput } from "@t3tools/contracts/background";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { useThreadPopoutStore, type ThreadPopout } from "../threadPopoutStore";
import { isPageInView, subscribePageInView } from "./documentActivity";
import { randomUUID } from "./utils";

const CLIENT_ID_STORAGE_KEY = "t3.backgroundActivity.clientId";
const REPORT_INTERVAL_MS = 75_000;
// Capped tightly so a stalled lookup cannot push renewals past the 120s lease.
const STATE_LOOKUP_TIMEOUT_MS = 2_000;
// Shorter than the interval, so a report that never settles cannot hold up the next one.
const REPORT_TIMEOUT_MS = 15_000;
// Bounded retry delay keeping worst-case renewal + retry dispatch under the 120s lease.
const RETRY_DELAY_MS = 2_000;
// Matches server MAX_LEASE_TTL_MS (120s), leaving 45s headroom over REPORT_INTERVAL_MS.
const LEASE_TTL_MS = 120_000;
// Unchanged re-sends within 15s skip. Worst-case renewal + retry dispatch (15s skip + 75s cadence
// + 2s lookup + 15s RPC timeout + 2s retry delay + 2s retry lookup = 111s < 120s) fits the lease.
const UNCHANGED_SKIP_WINDOW_NANOS = 15_000_000_000n;
const RECENT_INTERACTION_WINDOW_MS = LEASE_TTL_MS;
const BASELINE_SCOPES: ReadonlyArray<BackgroundScope> = [{ type: "provider-status" }];

interface ReportStateKey {
  readonly entry: unknown;
  readonly generation: number | undefined;
  readonly reassertEpoch: number;
  readonly fingerprint: string;
}

interface LastSentReport extends ReportStateKey {
  readonly sentAtNanos: bigint;
}

interface ReportAttempt extends ReportStateKey {
  readonly attemptSeq: number;
  readonly isRetry: boolean;
}

interface PendingStateLookup {
  readonly entry: unknown;
  isRetry: boolean;
  fiber: Fiber.Fiber<void, never> | undefined;
  cancelled: boolean;
}

interface PendingRetry {
  readonly attemptSeq: number;
  fiber: Fiber.Fiber<void, never> | undefined;
  cancelled: boolean;
}

interface RetainedScope {
  readonly environmentId: EnvironmentId;
  readonly scope: BackgroundScope;
  refCount: number;
}

const retainedScopes = new Map<string, RetainedScope>();
const retainedScopeListeners = new Set<() => void>();

function notifyRetainedScopesChanged(): void {
  for (const listener of retainedScopeListeners) {
    try {
      listener();
    } catch {}
  }
}

function stableScopeKey(environmentId: EnvironmentId, scope: BackgroundScope): string {
  switch (scope.type) {
    case "server-config":
    case "diagnostics":
      return JSON.stringify([environmentId, scope.type]);
    case "provider-status":
      return JSON.stringify([environmentId, scope.type, scope.instanceId ?? null]);
    case "vcs-status":
    case "git-refs":
      return JSON.stringify([environmentId, scope.type, scope.cwd]);
    case "thread":
      return JSON.stringify([environmentId, scope.type, scope.threadId]);
  }
}

function getClientId(): string {
  try {
    const existing = window.localStorage.getItem(CLIENT_ID_STORAGE_KEY);
    if (existing) return existing;
    const next = randomUUID();
    window.localStorage.setItem(CLIENT_ID_STORAGE_KEY, next);
    return next;
  } catch {
    return "ephemeral-browser-client";
  }
}

function resolveClientKind(): ClientActivityReportInput["clientKind"] {
  return window.desktopBridge ? "desktop-renderer" : "web";
}

function wasRecentlyInteracted(lastInteractionAtMs: number, observedAtMs: number): boolean {
  return (
    lastInteractionAtMs <= observedAtMs &&
    observedAtMs - lastInteractionAtMs <= RECENT_INTERACTION_WINDOW_MS
  );
}

function readViewFlag(view: Window, read: (view: Window) => boolean): boolean {
  try {
    return !view.closed && read(view);
  } catch {
    return false;
  }
}

function createActivityReport(
  environmentId: EnvironmentId,
  lastInteractionAtMs: number,
  observedAtMs: number,
  views: ReadonlyArray<Window>,
): ClientActivityReportInput {
  const scopes = [...BASELINE_SCOPES];
  const matchedKeys: string[] = [];
  for (const [key, entry] of retainedScopes) {
    if (entry.environmentId === environmentId) {
      matchedKeys.push(key);
    }
  }
  matchedKeys.sort();
  for (const key of matchedKeys) {
    const entry = retainedScopes.get(key);
    if (entry !== undefined) {
      scopes.push(entry.scope);
    }
  }
  const visible = views.some((view) => readViewFlag(view, isPageInView));
  return {
    environmentId,
    clientId: getClientId(),
    clientKind: resolveClientKind(),
    visible,
    focused: views.some((view) => readViewFlag(view, (v) => v.document.hasFocus())),
    recentlyInteracted: wasRecentlyInteracted(lastInteractionAtMs, observedAtMs),
    appState: visible ? "active" : "background",
    scopes,
    ttlMs: LEASE_TTL_MS,
    observedAt: DateTime.makeUnsafe(observedAtMs),
  };
}

function reportFingerprint(report: ClientActivityReportInput): string {
  return JSON.stringify([
    report.clientId,
    report.clientKind,
    report.visible,
    report.focused,
    report.recentlyInteracted,
    report.appState,
    report.scopes,
  ]);
}

function scopeForSubscription(
  observation: EnvironmentRpcSubscriptionObservation,
): BackgroundScope | null {
  if (observation.method === WS_METHODS.subscribeResourceTelemetry) {
    return { type: "diagnostics" };
  }
  if (observation.method !== WS_METHODS.subscribeVcsStatus) {
    return null;
  }
  const input = observation.input as { readonly cwd?: unknown; readonly includeRemote?: unknown };
  if (input.includeRemote === false) return null;
  return typeof input.cwd === "string" ? { type: "vcs-status", cwd: input.cwd } : null;
}

function retainBackgroundScope(environmentId: EnvironmentId, scope: BackgroundScope): () => void {
  const key = stableScopeKey(environmentId, scope);
  const existing = retainedScopes.get(key);
  if (existing) {
    existing.refCount += 1;
  } else {
    retainedScopes.set(key, { environmentId, scope, refCount: 1 });
    notifyRetainedScopesChanged();
  }

  return () => {
    const current = retainedScopes.get(key);
    if (!current) return;
    current.refCount -= 1;
    if (current.refCount <= 0) {
      retainedScopes.delete(key);
      notifyRetainedScopesChanged();
    }
  };
}

export function observeBackgroundActivitySubscription(
  observation: EnvironmentRpcSubscriptionObservation,
): Effect.Effect<Effect.Effect<void>> {
  const scope = scopeForSubscription(observation);
  if (scope === null) {
    return Effect.succeed(Effect.void);
  }
  return Effect.sync(() => {
    const release = retainBackgroundScope(observation.environmentId as EnvironmentId, scope);
    return Effect.sync(release);
  });
}

export function retainedBackgroundScopes(
  environmentId: EnvironmentId,
): ReadonlyArray<BackgroundScope> {
  return Array.from(retainedScopes.values(), (entry) =>
    entry.environmentId === environmentId ? entry.scope : null,
  ).filter((scope): scope is BackgroundScope => scope !== null);
}

export const layerObserver = Layer.succeed(
  EnvironmentRpcSubscriptionObserver,
  EnvironmentRpcSubscriptionObserver.of({
    observe: observeBackgroundActivitySubscription,
  }),
);

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    if (typeof window === "undefined" || typeof document === "undefined") {
      return;
    }

    const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
    const clock = yield* Clock.Clock;
    const layerScope = yield* Effect.scope;
    const reportRequests = yield* Queue.sliding<void>(1);
    const requestReport = () => Queue.offerUnsafe(reportRequests, undefined);
    const lastSentByEnvironment = new Map<EnvironmentId, LastSentReport>();
    const inFlightByEnvironment = new Map<EnvironmentId, ReportAttempt>();
    const latestAttemptByEnvironment = new Map<EnvironmentId, ReportAttempt>();
    const reassertEpochByEnvironment = new Map<EnvironmentId, number>();
    const lastObservedGenerationByEnvironment = new Map<EnvironmentId, number>();
    const lookupInFlightByEnvironment = new Map<EnvironmentId, PendingStateLookup>();
    const pendingRetryByEnvironment = new Map<EnvironmentId, PendingRetry>();
    const stateWatchers = new Map<EnvironmentId, Fiber.Fiber<void, never>>();
    const popoutCleanups = new Map<Window, () => void>();
    const hiddenPopouts = new WeakSet<Window>();
    let nextAttemptSeq = 0;
    let disposed = false;
    let stopWatchingView = () => {};
    let stopWatchingPopouts = () => {};

    const activeViews = (): ReadonlyArray<Window> => [window, ...popoutCleanups.keys()];
    const isAnyViewInView = () => activeViews().some((v) => readViewFlag(v, isPageInView));

    const cancelPendingLookup = (environmentId: EnvironmentId) => {
      const pending = lookupInFlightByEnvironment.get(environmentId);
      if (pending === undefined) return;
      pending.cancelled = true;
      lookupInFlightByEnvironment.delete(environmentId);
      pending.fiber?.interruptUnsafe();
    };

    const cancelPendingRetry = (environmentId: EnvironmentId) => {
      const pending = pendingRetryByEnvironment.get(environmentId);
      if (pending === undefined) return;
      pending.cancelled = true;
      pendingRetryByEnvironment.delete(environmentId);
      pending.fiber?.interruptUnsafe();
    };

    const cancelAllPendingRetries = () => {
      for (const environmentId of pendingRetryByEnvironment.keys()) {
        cancelPendingRetry(environmentId);
      }
    };

    const resetEnvironmentTracking = (environmentId: EnvironmentId) => {
      cancelPendingLookup(environmentId);
      cancelPendingRetry(environmentId);
      lastSentByEnvironment.delete(environmentId);
      inFlightByEnvironment.delete(environmentId);
      latestAttemptByEnvironment.delete(environmentId);
      reassertEpochByEnvironment.delete(environmentId);
      lastObservedGenerationByEnvironment.delete(environmentId);
    };

    const pruneDisabledEnvironments = (enabledIds: ReadonlySet<EnvironmentId>) => {
      const trackedIds = new Set<EnvironmentId>([
        ...lastSentByEnvironment.keys(),
        ...inFlightByEnvironment.keys(),
        ...latestAttemptByEnvironment.keys(),
        ...reassertEpochByEnvironment.keys(),
        ...lastObservedGenerationByEnvironment.keys(),
        ...lookupInFlightByEnvironment.keys(),
        ...pendingRetryByEnvironment.keys(),
      ]);
      for (const environmentId of trackedIds) {
        if (!enabledIds.has(environmentId)) {
          resetEnvironmentTracking(environmentId);
        }
      }
    };

    const readConnectionState = (environmentId: EnvironmentId) =>
      typeof registry.state === "function"
        ? registry.state(environmentId).pipe(
            Effect.timeout(`${STATE_LOOKUP_TIMEOUT_MS} millis`),
            Effect.orElseSucceed(() => undefined),
          )
        : Effect.undefined;
    const handleOnline = () => {
      for (const environmentId of lookupInFlightByEnvironment.keys()) {
        cancelPendingLookup(environmentId);
      }
      cancelAllPendingRetries();
      lastSentByEnvironment.clear();
      inFlightByEnvironment.clear();
      requestReport();
    };
    const handleVisibilityChange = () => {
      if (!isAnyViewInView()) {
        cancelAllPendingRetries();
      }
      requestReport();
    };
    let lastInteractionAtMs = clock.currentTimeMillisUnsafe();
    const recordInteraction = () => {
      const observedAtMs = clock.currentTimeMillisUnsafe();
      const wasRecent = wasRecentlyInteracted(lastInteractionAtMs, observedAtMs);
      lastInteractionAtMs = observedAtMs;
      if (!wasRecent) {
        requestReport();
      }
    };
    const passiveListenerOptions = { passive: true } as const;

    const attachPopout = (popoutWin: Window): boolean => {
      const cleanups: Array<() => void> = [];
      const detach = () => {
        for (const cleanup of cleanups) {
          try {
            cleanup();
          } catch {}
        }
      };
      const listen = (event: string, listener: () => void, options?: AddEventListenerOptions) => {
        popoutWin.addEventListener(event, listener, options);
        cleanups.push(() => popoutWin.removeEventListener(event, listener));
      };
      try {
        // Distinct callback per pop-out so unsubscribing never drops main from pageListeners.
        cleanups.push(subscribePageInView(() => handleVisibilityChange(), popoutWin));
        listen("focus", requestReport);
        listen("blur", requestReport);
        listen("pointermove", recordInteraction);
        listen("keydown", recordInteraction);
        listen("wheel", recordInteraction, passiveListenerOptions);
        listen("touchstart", recordInteraction, passiveListenerOptions);
        listen("pagehide", () => {
          hiddenPopouts.add(popoutWin);
          if (popoutCleanups.delete(popoutWin)) detach();
          handleVisibilityChange();
        });
      } catch {
        detach();
        return false;
      }
      popoutCleanups.set(popoutWin, detach);
      return true;
    };

    const syncPopouts = (popouts: ReadonlyArray<ThreadPopout>, notify = true) => {
      if (disposed) return;
      const openWindows = new Set<Window>();
      for (const { window: win } of popouts) {
        if (win !== window && !hiddenPopouts.has(win) && readViewFlag(win, () => true)) {
          openWindows.add(win);
        }
      }
      let changed = false;
      for (const [popoutWin, cleanup] of popoutCleanups) {
        if (openWindows.has(popoutWin)) continue;
        popoutCleanups.delete(popoutWin);
        cleanup();
        changed = true;
      }
      for (const popoutWin of openWindows) {
        if (!popoutCleanups.has(popoutWin) && attachPopout(popoutWin)) changed = true;
      }
      if (changed && notify) handleVisibilityChange();
    };

    const syncStateWatchers = Effect.fn("BackgroundActivityReporter.syncStateWatchers")(function* (
      entries: ReadonlyMap<EnvironmentId, { readonly enabled: boolean }>,
    ) {
      const enabledIds = new Set(
        [...entries.entries()]
          .filter(([, entry]) => entry.enabled)
          .map(([environmentId]) => environmentId),
      );
      pruneDisabledEnvironments(enabledIds);
      for (const [environmentId, fiber] of stateWatchers) {
        if (!enabledIds.has(environmentId)) {
          stateWatchers.delete(environmentId);
          resetEnvironmentTracking(environmentId);
          yield* Fiber.interrupt(fiber);
        }
      }
      if (typeof registry.stateChanges !== "function") return;
      for (const environmentId of enabledIds) {
        if (stateWatchers.has(environmentId)) continue;
        const fiber = yield* registry.stateChanges(environmentId).pipe(
          Stream.runForEach((state) =>
            Effect.sync(() => {
              if (state.phase === "connected") {
                const previousGeneration =
                  lastObservedGenerationByEnvironment.get(environmentId) ??
                  lastSentByEnvironment.get(environmentId)?.generation ??
                  latestAttemptByEnvironment.get(environmentId)?.generation;
                lastObservedGenerationByEnvironment.set(environmentId, state.generation);
                if (previousGeneration !== undefined && previousGeneration !== state.generation) {
                  cancelPendingLookup(environmentId);
                }
                if (lastSentByEnvironment.get(environmentId)?.generation !== state.generation) {
                  cancelPendingRetry(environmentId);
                  lastSentByEnvironment.delete(environmentId);
                  requestReport();
                }
              } else {
                resetEnvironmentTracking(environmentId);
              }
            }),
          ),
          Effect.ignoreCause,
          Effect.forkIn(layerScope),
        );
        stateWatchers.set(environmentId, fiber);
      }
    });

    const scheduleRetry = Effect.fn("BackgroundActivityReporter.scheduleRetry")(function* (
      environmentId: EnvironmentId,
      entry: unknown,
      attemptSeq: number,
    ): Effect.fn.Return<void> {
      if (disposed) return;
      cancelPendingRetry(environmentId);
      const retryRecord: PendingRetry = { attemptSeq, fiber: undefined, cancelled: false };
      pendingRetryByEnvironment.set(environmentId, retryRecord);
      const retryFiber = yield* Effect.sleep(`${RETRY_DELAY_MS} millis`).pipe(
        Effect.andThen(
          Effect.gen(function* () {
            if (
              disposed ||
              retryRecord.cancelled ||
              pendingRetryByEnvironment.get(environmentId) !== retryRecord ||
              latestAttemptByEnvironment.get(environmentId)?.attemptSeq !== attemptSeq ||
              !isAnyViewInView()
            ) {
              return;
            }
            pendingRetryByEnvironment.delete(environmentId);
            const currentEntries = yield* SubscriptionRef.get(registry.entries);
            const currentEntry = currentEntries.get(environmentId);
            if (currentEntry !== entry || !currentEntry?.enabled) {
              return;
            }
            yield* forkEnvironmentReport(environmentId, currentEntry, { isRetry: true });
          }),
        ),
        Effect.onInterrupt(() =>
          Effect.sync(() => {
            if (pendingRetryByEnvironment.get(environmentId) === retryRecord) {
              pendingRetryByEnvironment.delete(environmentId);
            }
          }),
        ),
        Effect.ignoreCause,
        Effect.forkIn(layerScope),
      );
      if (retryRecord.cancelled) {
        retryFiber.interruptUnsafe();
      } else if (pendingRetryByEnvironment.get(environmentId) === retryRecord) {
        retryRecord.fiber = retryFiber;
      }
    });

    const forkEnvironmentReport = Effect.fn("BackgroundActivityReporter.forkEnvironmentReport")(
      function* (
        environmentId: EnvironmentId,
        entry: unknown,
        reportOptions?: { readonly isRetry?: boolean },
      ): Effect.fn.Return<void> {
        const isRetry = reportOptions?.isRetry === true;
        const existingLookup = lookupInFlightByEnvironment.get(environmentId);
        if (existingLookup !== undefined) {
          if (existingLookup.entry === entry) {
            if (!isRetry) {
              existingLookup.isRetry = false;
            }
            return;
          }
          cancelPendingLookup(environmentId);
        }
        const lookupRecord: PendingStateLookup = {
          entry,
          isRetry,
          fiber: undefined,
          cancelled: false,
        };
        lookupInFlightByEnvironment.set(environmentId, lookupRecord);
        const fiber = yield* Effect.gen(function* () {
          const state = yield* readConnectionState(environmentId).pipe(
            Effect.onInterrupt(() =>
              Effect.sync(() => {
                if (lookupInFlightByEnvironment.get(environmentId) === lookupRecord) {
                  lookupInFlightByEnvironment.delete(environmentId);
                }
              }),
            ),
          );
          if (
            disposed ||
            lookupRecord.cancelled ||
            lookupInFlightByEnvironment.get(environmentId) !== lookupRecord
          ) {
            return;
          }
          lookupInFlightByEnvironment.delete(environmentId);
          // A timed-out lookup (undefined) still reports so lease renewal is never blocked.
          if (state !== undefined && state.phase !== "connected") return;
          const generation = state?.generation;

          // Re-read current state after the lookup so a slow lookup never sends stale data.
          const currentEntries = yield* SubscriptionRef.get(registry.entries);
          const currentEntry = currentEntries.get(environmentId);
          if (currentEntry !== entry || !currentEntry?.enabled) {
            return;
          }
          const attemptIsRetry = lookupRecord.isRetry;
          const attemptReassertEpoch = reassertEpochByEnvironment.get(environmentId) ?? 0;
          const observedAtMs = yield* Clock.currentTimeMillis;
          const observedAtNanos = yield* Clock.monotonicTimeNanos;
          const payload = createActivityReport(
            environmentId,
            lastInteractionAtMs,
            observedAtMs,
            activeViews(),
          );
          if (attemptIsRetry && !payload.visible) {
            return;
          }
          const fingerprint = reportFingerprint(payload);
          const previous = lastSentByEnvironment.get(environmentId);
          const unchanged =
            previous !== undefined &&
            previous.entry === currentEntry &&
            previous.generation === generation &&
            previous.reassertEpoch === attemptReassertEpoch &&
            previous.fingerprint === fingerprint;
          if (
            unchanged &&
            observedAtNanos >= previous.sentAtNanos &&
            observedAtNanos - previous.sentAtNanos < UNCHANGED_SKIP_WINDOW_NANOS
          ) {
            return;
          }
          const inFlight = inFlightByEnvironment.get(environmentId);
          const sameInFlight =
            inFlight !== undefined &&
            inFlight.entry === currentEntry &&
            inFlight.generation === generation &&
            inFlight.reassertEpoch === attemptReassertEpoch &&
            inFlight.fingerprint === fingerprint;
          if (sameInFlight) {
            return;
          }
          cancelPendingRetry(environmentId);
          const attemptSeq = ++nextAttemptSeq;
          const attempt: ReportAttempt = {
            attemptSeq,
            entry: currentEntry,
            generation,
            reassertEpoch: attemptReassertEpoch,
            fingerprint,
            isRetry: attemptIsRetry,
          };
          latestAttemptByEnvironment.set(environmentId, attempt);
          // Invalidate the cached fingerprint as soon as a new report goes on the wire so a
          // failed, timed-out, or superseded attempt cannot suppress a quick state restore.
          lastSentByEnvironment.delete(environmentId);
          inFlightByEnvironment.set(environmentId, attempt);
          yield* Effect.suspend(() =>
            registry.run(environmentId, request(WS_METHODS.serverReportClientActivity, payload)),
          ).pipe(
            // Not `ignore`: tearing down an environment mid-request interrupts its report,
            // and an interrupt leaking out here would end the reporting loop for good.
            // The timeout covers a live connection that never answers, which would stall it.
            Effect.timeout(`${REPORT_TIMEOUT_MS} millis`),
            Effect.onExit((exit) =>
              Effect.gen(function* () {
                if (inFlightByEnvironment.get(environmentId)?.attemptSeq === attemptSeq) {
                  inFlightByEnvironment.delete(environmentId);
                }
                const latest = latestAttemptByEnvironment.get(environmentId);
                if (latest === undefined) return;
                const currentReassertEpoch = reassertEpochByEnvironment.get(environmentId) ?? 0;
                if (latest.attemptSeq !== attemptSeq) {
                  // A superseded report with other state may have landed last on the server, even
                  // when it timed out here, so re-assert current state once. Same-state reports
                  // cannot overwrite anything, and re-asserting them would chain forever on slow acks.
                  const couldOverwriteLatest =
                    latest.entry !== currentEntry ||
                    latest.generation !== generation ||
                    latest.fingerprint !== fingerprint;
                  if (couldOverwriteLatest) {
                    reassertEpochByEnvironment.set(environmentId, currentReassertEpoch + 1);
                    requestReport();
                  }
                  return;
                }
                if (Exit.isFailure(exit)) {
                  lastSentByEnvironment.delete(environmentId);
                  if (!attemptIsRetry && payload.visible && !disposed && isAnyViewInView()) {
                    yield* scheduleRetry(environmentId, currentEntry, attemptSeq);
                  }
                  return;
                }
                if (currentReassertEpoch === attemptReassertEpoch) {
                  cancelPendingRetry(environmentId);
                  lastSentByEnvironment.set(environmentId, {
                    entry: currentEntry,
                    generation,
                    reassertEpoch: attemptReassertEpoch,
                    fingerprint,
                    sentAtNanos: observedAtNanos,
                  });
                }
              }),
            ),
          );
        }).pipe(Effect.ignoreCause, Effect.forkIn(layerScope));
        if (lookupRecord.cancelled) {
          fiber.interruptUnsafe();
        } else if (lookupInFlightByEnvironment.get(environmentId) === lookupRecord) {
          lookupRecord.fiber = fiber;
        }
      },
    );

    const report = Effect.gen(function* () {
      const entries = yield* SubscriptionRef.get(registry.entries);
      const enabledEntries = [...entries.entries()].filter(([, entry]) => entry.enabled);
      const enabledIds = new Set(enabledEntries.map(([environmentId]) => environmentId));
      pruneDisabledEnvironments(enabledIds);
      if (enabledEntries.length === 0) return;
      for (const [environmentId, entry] of enabledEntries) {
        yield* forkEnvironmentReport(environmentId, entry);
      }
    }).pipe(Effect.withSpan("web.backgroundActivity.report"));

    yield* Effect.acquireRelease(
      Effect.sync(() => {
        retainedScopeListeners.add(requestReport);
        stopWatchingView = subscribePageInView(handleVisibilityChange, window);
        stopWatchingPopouts = useThreadPopoutStore.subscribe((state) => syncPopouts(state.popouts));
        syncPopouts(useThreadPopoutStore.getState().popouts, false);
        window.addEventListener("focus", requestReport);
        window.addEventListener("blur", requestReport);
        window.addEventListener("online", handleOnline);
        window.addEventListener("pointermove", recordInteraction);
        window.addEventListener("keydown", recordInteraction);
        window.addEventListener("wheel", recordInteraction, passiveListenerOptions);
        window.addEventListener("touchstart", recordInteraction, passiveListenerOptions);
      }),
      () =>
        Effect.sync(() => {
          disposed = true;
          cancelAllPendingRetries();
          for (const environmentId of lookupInFlightByEnvironment.keys()) {
            cancelPendingLookup(environmentId);
          }
          retainedScopeListeners.delete(requestReport);
          stopWatchingView();
          stopWatchingPopouts();
          for (const cleanup of popoutCleanups.values()) cleanup();
          popoutCleanups.clear();
          window.removeEventListener("focus", requestReport);
          window.removeEventListener("blur", requestReport);
          window.removeEventListener("online", handleOnline);
          window.removeEventListener("pointermove", recordInteraction);
          window.removeEventListener("keydown", recordInteraction);
          window.removeEventListener("wheel", recordInteraction);
          window.removeEventListener("touchstart", recordInteraction);
        }),
    );

    yield* syncStateWatchers(yield* SubscriptionRef.get(registry.entries));
    yield* SubscriptionRef.changes(registry.entries).pipe(
      Stream.runForEach((entries) =>
        syncStateWatchers(entries).pipe(Effect.andThen(Effect.sync(requestReport))),
      ),
      Effect.forkScoped,
    );
    yield* Stream.fromQueue(reportRequests).pipe(
      Stream.debounce("250 millis"),
      Stream.runForEach(() => report),
      Effect.forkScoped,
    );
    yield* Effect.sync(requestReport).pipe(
      Effect.repeat(Schedule.spaced(`${REPORT_INTERVAL_MS} millis`)),
      Effect.forkScoped,
    );
  }),
);
