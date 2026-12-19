import {
  type BackgroundScope,
  type ClientActivityReportInput,
  type EnvironmentId,
  WS_METHODS,
} from "@t3tools/contracts";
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

import * as EnvironmentRegistry from "../connection/registry.ts";
import {
  EnvironmentRpcSubscriptionObserver,
  type EnvironmentRpcSubscriptionObservation,
  request,
} from "./client.ts";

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
const BASELINE_SCOPES: ReadonlyArray<BackgroundScope> = [{ type: "provider-status" }];

interface ReportStateKey {
  readonly entry: unknown;
  readonly generation: number | undefined;
  readonly lifecycleVersion: number;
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

function reportFingerprint(report: ClientActivityReportInput): string {
  return JSON.stringify([
    report.clientId,
    report.clientKind,
    report.visible,
    report.focused,
    report.recentlyInteracted,
    report.appState,
    report.lowPowerMode,
    report.scopes,
  ]);
}

/** The app's lifecycle state as the platform reports it (`active`, `inactive`, `background`). */
export interface AppStateSource {
  readonly current: () => string | null | undefined;
  readonly onChange: (listener: (state: string) => void) => () => void;
}

/** Whether the OS power-saving mode is on (iOS Low Power Mode, Android Battery Saver). */
export interface LowPowerModeSource {
  /** `undefined` until the platform has answered. */
  readonly current: () => boolean | undefined;
  readonly onChange: (listener: (enabled: boolean) => void) => () => void;
}

function normalizeAppState(
  state: string | null | undefined,
): NonNullable<ClientActivityReportInput["appState"]> {
  if (state === "active" || state === "inactive" || state === "background") return state;
  return "unknown";
}

// Control Center, alerts, and the app switcher leave the app on screen as `inactive`.
function isForeground(state: string | null | undefined): boolean {
  return state === "active" || state === "inactive";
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

function scopeForSubscription(
  observation: EnvironmentRpcSubscriptionObservation,
): BackgroundScope | null {
  if (observation.method === WS_METHODS.subscribeResourceTelemetry) {
    return { type: "diagnostics" };
  }
  if (observation.method !== WS_METHODS.subscribeVcsStatus) return null;
  const input = observation.input as { readonly cwd?: unknown; readonly includeRemote?: unknown };
  if (input.includeRemote === false) return null;
  return typeof input.cwd === "string" ? { type: "vcs-status", cwd: input.cwd } : null;
}

/**
 * A mobile client's background-work leases: while the app is in the foreground it tells each
 * environment it is watching (provider status, plus the VCS status and diagnostics it subscribes
 * to), so the server keeps that work running for it and stops when the app leaves.
 */
export function makeBackgroundActivity<R>(options: {
  readonly clientKind: ClientActivityReportInput["clientKind"];
  readonly clientId: Effect.Effect<string, never, R>;
  readonly appState: AppStateSource;
  readonly lowPowerMode?: LowPowerModeSource;
}) {
  interface RetainedScope {
    readonly environmentId: EnvironmentId;
    readonly scope: BackgroundScope;
    refCount: number;
  }
  const retained = new Map<string, RetainedScope>();
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) {
      try {
        listener();
      } catch {}
    }
  };

  const retainedScopes = (environmentId: EnvironmentId): ReadonlyArray<BackgroundScope> => {
    const matchedKeys: string[] = [];
    for (const [key, entry] of retained) {
      if (entry.environmentId === environmentId) {
        matchedKeys.push(key);
      }
    }
    matchedKeys.sort();
    const scopes: BackgroundScope[] = [];
    for (const key of matchedKeys) {
      const entry = retained.get(key);
      if (entry !== undefined) {
        scopes.push(entry.scope);
      }
    }
    return scopes;
  };

  const onRetainedScopesChange = (listener: () => void): (() => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };

  const observeSubscription = (
    observation: EnvironmentRpcSubscriptionObservation,
  ): Effect.Effect<Effect.Effect<void>> => {
    const scope = scopeForSubscription(observation);
    if (scope === null) return Effect.succeed(Effect.void);
    return Effect.sync(() => {
      const environmentId = observation.environmentId as EnvironmentId;
      const key = stableScopeKey(environmentId, scope);
      const current = retained.get(key);
      if (current) {
        current.refCount += 1;
      } else {
        retained.set(key, { environmentId, scope, refCount: 1 });
        notify();
      }
      return Effect.sync(() => {
        const entry = retained.get(key);
        if (!entry) return;
        entry.refCount -= 1;
        if (entry.refCount <= 0) {
          retained.delete(key);
          notify();
        }
      });
    });
  };

  const layerObserver = Layer.succeed(
    EnvironmentRpcSubscriptionObserver,
    EnvironmentRpcSubscriptionObserver.of({ observe: observeSubscription }),
  );

  const layerReporter = Layer.effectDiscard(
    Effect.gen(function* () {
      const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
      const layerScope = yield* Effect.scope;
      const getClientId = yield* Effect.cached(options.clientId);
      const reportRequests = yield* Queue.sliding<void>(1);
      const requestReport = () => Queue.offerUnsafe(reportRequests, undefined);
      // Android pauses JS timers in the background, so a debounced report would wait for the
      // next foreground, and hosts would keep treating this device as visible until its lease ends.
      const backgroundReports = yield* Queue.sliding<void>(1);
      const lastSentByEnvironment = new Map<EnvironmentId, LastSentReport>();
      const inFlightByEnvironment = new Map<EnvironmentId, ReportAttempt>();
      const latestAttemptByEnvironment = new Map<EnvironmentId, ReportAttempt>();
      const reassertEpochByEnvironment = new Map<EnvironmentId, number>();
      const lastObservedGenerationByEnvironment = new Map<EnvironmentId, number>();
      const lookupInFlightByEnvironment = new Map<EnvironmentId, PendingStateLookup>();
      const pendingRetryByEnvironment = new Map<EnvironmentId, PendingRetry>();
      const stateWatchers = new Map<EnvironmentId, Fiber.Fiber<void, never>>();
      let appState = options.appState.current();
      let lowPowerMode = options.lowPowerMode?.current();
      let lifecycleVersion = 0;
      let nextAttemptSeq = 0;
      let disposed = false;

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

      const scheduleCurrentStateReport = () => {
        if (!isForeground(appState)) {
          Queue.offerUnsafe(backgroundReports, undefined);
        } else {
          requestReport();
        }
      };

      const readConnectionState = (environmentId: EnvironmentId) =>
        typeof registry.state === "function"
          ? registry.state(environmentId).pipe(
              Effect.timeout(`${STATE_LOOKUP_TIMEOUT_MS} millis`),
              Effect.orElseSucceed(() => undefined),
            )
          : Effect.undefined;

      const syncStateWatchers = Effect.fn("BackgroundActivity.syncStateWatchers")(function* (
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
                    scheduleCurrentStateReport();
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

      const scheduleRetry = Effect.fn("BackgroundActivity.scheduleRetry")(function* (
        environmentId: EnvironmentId,
        entry: unknown,
        clientId: string,
        attemptSeq: number,
        attemptLifecycleVersion: number,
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
                !isForeground(appState) ||
                lifecycleVersion !== attemptLifecycleVersion
              ) {
                return;
              }
              pendingRetryByEnvironment.delete(environmentId);
              const currentEntries = yield* SubscriptionRef.get(registry.entries);
              const currentEntry = currentEntries.get(environmentId);
              if (currentEntry !== entry || !currentEntry?.enabled) {
                return;
              }
              yield* forkEnvironmentReport(environmentId, currentEntry, clientId, {
                isRetry: true,
              });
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

      const forkEnvironmentReport = Effect.fn("BackgroundActivity.forkEnvironmentReport")(
        function* (
          environmentId: EnvironmentId,
          entry: unknown,
          clientId: string,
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
            const attemptLifecycleVersion = lifecycleVersion;
            const attemptReassertEpoch = reassertEpochByEnvironment.get(environmentId) ?? 0;
            const currentAppState = appState;
            const foreground = isForeground(currentAppState);
            if (attemptIsRetry && !foreground) {
              return;
            }
            const observedAtMs = yield* Clock.currentTimeMillis;
            const observedAtNanos = yield* Clock.monotonicTimeNanos;
            const payload: ClientActivityReportInput = {
              environmentId,
              clientId,
              clientKind: options.clientKind,
              visible: foreground,
              focused: foreground,
              recentlyInteracted: foreground,
              appState: normalizeAppState(currentAppState),
              ...(lowPowerMode !== undefined
                ? { lowPowerMode: lowPowerMode ? ("true" as const) : ("false" as const) }
                : {}),
              scopes: [...BASELINE_SCOPES, ...retainedScopes(environmentId)],
              ttlMs: LEASE_TTL_MS,
              observedAt: DateTime.makeUnsafe(observedAtMs),
            };
            const fingerprint = reportFingerprint(payload);
            const previous = lastSentByEnvironment.get(environmentId);
            const unchanged =
              previous !== undefined &&
              previous.entry === currentEntry &&
              previous.generation === generation &&
              previous.lifecycleVersion === attemptLifecycleVersion &&
              previous.reassertEpoch === attemptReassertEpoch &&
              previous.fingerprint === fingerprint;
            if (
              unchanged &&
              (!foreground ||
                (observedAtNanos >= previous.sentAtNanos &&
                  observedAtNanos - previous.sentAtNanos < UNCHANGED_SKIP_WINDOW_NANOS))
            ) {
              return;
            }
            const inFlight = inFlightByEnvironment.get(environmentId);
            const sameInFlight =
              inFlight !== undefined &&
              inFlight.entry === currentEntry &&
              inFlight.generation === generation &&
              inFlight.lifecycleVersion === attemptLifecycleVersion &&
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
              lifecycleVersion: attemptLifecycleVersion,
              reassertEpoch: attemptReassertEpoch,
              fingerprint,
              isRetry: attemptIsRetry,
            };
            latestAttemptByEnvironment.set(environmentId, attempt);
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
                      scheduleCurrentStateReport();
                    }
                    return;
                  }
                  if (Exit.isFailure(exit)) {
                    lastSentByEnvironment.delete(environmentId);
                    if (
                      !attemptIsRetry &&
                      foreground &&
                      !disposed &&
                      isForeground(appState) &&
                      lifecycleVersion === attemptLifecycleVersion
                    ) {
                      yield* scheduleRetry(
                        environmentId,
                        currentEntry,
                        clientId,
                        attemptSeq,
                        attemptLifecycleVersion,
                      );
                    }
                    return;
                  }
                  if (
                    lifecycleVersion === attemptLifecycleVersion &&
                    currentReassertEpoch === attemptReassertEpoch
                  ) {
                    cancelPendingRetry(environmentId);
                    lastSentByEnvironment.set(environmentId, {
                      entry: currentEntry,
                      generation,
                      lifecycleVersion: attemptLifecycleVersion,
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
        const clientId = yield* getClientId;
        for (const [environmentId, entry] of enabledEntries) {
          yield* forkEnvironmentReport(environmentId, entry, clientId);
        }
      }).pipe(Effect.withSpan("client.backgroundActivity.report"));

      yield* Effect.acquireRelease(
        Effect.sync(() => {
          const removeScopeListener = onRetainedScopesChange(scheduleCurrentStateReport);
          const removeAppStateListener = options.appState.onChange((nextState) => {
            const changed = isForeground(appState) !== isForeground(nextState);
            appState = nextState;
            if (!changed) return;
            lifecycleVersion += 1;
            if (!isForeground(nextState)) {
              cancelAllPendingRetries();
            }
            scheduleCurrentStateReport();
          });
          const removeLowPowerModeListener = options.lowPowerMode?.onChange((enabled) => {
            if (enabled === lowPowerMode) return;
            lowPowerMode = enabled;
            scheduleCurrentStateReport();
          });
          return () => {
            disposed = true;
            cancelAllPendingRetries();
            for (const environmentId of lookupInFlightByEnvironment.keys()) {
              cancelPendingLookup(environmentId);
            }
            removeScopeListener();
            removeAppStateListener();
            removeLowPowerModeListener?.();
          };
        }),
        (remove) => Effect.sync(remove),
      );
      yield* syncStateWatchers(yield* SubscriptionRef.get(registry.entries));
      yield* SubscriptionRef.changes(registry.entries).pipe(
        Stream.runForEach((entries) =>
          syncStateWatchers(entries).pipe(Effect.andThen(Effect.sync(scheduleCurrentStateReport))),
        ),
        Effect.forkScoped,
      );
      yield* Stream.fromQueue(reportRequests).pipe(
        Stream.debounce("250 millis"),
        Stream.runForEach(() => (isForeground(appState) ? report : Effect.void)),
        Effect.forkScoped,
      );
      yield* Stream.fromQueue(backgroundReports).pipe(
        Stream.runForEach(() => (!isForeground(appState) ? report : Effect.void)),
        Effect.forkScoped,
      );
      yield* Effect.sync(() => {
        if (isForeground(appState)) requestReport();
      }).pipe(Effect.repeat(Schedule.spaced(`${REPORT_INTERVAL_MS} millis`)), Effect.forkScoped);
    }),
  );

  return {
    layerObserver,
    layerReporter,
    observeSubscription,
    retainedScopes,
    onRetainedScopesChange,
  };
}
