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
// Shorter than the interval, so a report that never settles cannot hold up the next one.
const REPORT_TIMEOUT_MS = 15_000;
// Matches server MAX_LEASE_TTL_MS (120s), leaving 45s headroom over REPORT_INTERVAL_MS.
const LEASE_TTL_MS = 120_000;
// Unchanged re-sends within 25s skip while keeping worst-case renewal (25s + 75s) under 120s.
const UNCHANGED_SKIP_WINDOW_NANOS = 25_000_000_000n;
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

interface InFlightReport extends ReportStateKey {
  readonly attemptSeq: number;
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

/** The app's lifecycle state as the platform reports it (`active`, `inactive`, `background`). */
export interface AppStateSource {
  readonly current: () => string | null | undefined;
  readonly onChange: (listener: (state: string) => void) => () => void;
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
      const inFlightByEnvironment = new Map<EnvironmentId, InFlightReport>();
      const latestAttemptSeqByEnvironment = new Map<EnvironmentId, number>();
      const reassertEpochByEnvironment = new Map<EnvironmentId, number>();
      const stateWatchers = new Map<EnvironmentId, Fiber.Fiber<void, never>>();
      let appState = options.appState.current();
      let lifecycleVersion = 0;
      let nextAttemptSeq = 0;

      const resetEnvironmentTracking = (environmentId: EnvironmentId) => {
        lastSentByEnvironment.delete(environmentId);
        inFlightByEnvironment.delete(environmentId);
        latestAttemptSeqByEnvironment.delete(environmentId);
        reassertEpochByEnvironment.delete(environmentId);
      };

      const pruneDisabledEnvironments = (enabledIds: ReadonlySet<EnvironmentId>) => {
        for (const environmentId of lastSentByEnvironment.keys()) {
          if (!enabledIds.has(environmentId)) {
            resetEnvironmentTracking(environmentId);
          }
        }
        for (const environmentId of inFlightByEnvironment.keys()) {
          if (!enabledIds.has(environmentId)) {
            resetEnvironmentTracking(environmentId);
          }
        }
        for (const environmentId of latestAttemptSeqByEnvironment.keys()) {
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

      const readGeneration = (environmentId: EnvironmentId): Effect.Effect<number | undefined> =>
        typeof registry.state === "function"
          ? registry.state(environmentId).pipe(
              Effect.map((state) => (state.phase === "connected" ? state.generation : undefined)),
              Effect.timeout(`${REPORT_TIMEOUT_MS} millis`),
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
                  if (lastSentByEnvironment.get(environmentId)?.generation !== state.generation) {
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

      const report = Effect.gen(function* () {
        const entries = yield* SubscriptionRef.get(registry.entries);
        const enabledEntries = [...entries.entries()].filter(([, entry]) => entry.enabled);
        const enabledIds = new Set(enabledEntries.map(([environmentId]) => environmentId));
        pruneDisabledEnvironments(enabledIds);
        if (enabledEntries.length === 0) return;
        const clientId = yield* getClientId;
        const observedAtMs = yield* Clock.currentTimeMillis;
        const observedAtNanos = yield* Clock.monotonicTimeNanos;
        yield* Effect.forEach(
          enabledEntries,
          ([environmentId, entry]) =>
            Effect.gen(function* () {
              const generation = yield* readGeneration(environmentId);
              const attemptLifecycleVersion = lifecycleVersion;
              const attemptReassertEpoch = reassertEpochByEnvironment.get(environmentId) ?? 0;
              const currentAppState = appState;
              const foreground = isForeground(currentAppState);
              const payload: ClientActivityReportInput = {
                environmentId,
                clientId,
                clientKind: options.clientKind,
                visible: foreground,
                focused: foreground,
                recentlyInteracted: foreground,
                appState: normalizeAppState(currentAppState),
                scopes: [...BASELINE_SCOPES, ...retainedScopes(environmentId)],
                ttlMs: LEASE_TTL_MS,
                observedAt: DateTime.makeUnsafe(observedAtMs),
              };
              const fingerprint = reportFingerprint(payload);
              const previous = lastSentByEnvironment.get(environmentId);
              const unchanged =
                previous !== undefined &&
                previous.entry === entry &&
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
                inFlight.entry === entry &&
                inFlight.generation === generation &&
                inFlight.lifecycleVersion === attemptLifecycleVersion &&
                inFlight.reassertEpoch === attemptReassertEpoch &&
                inFlight.fingerprint === fingerprint;
              if (sameInFlight) {
                return;
              }
              const attemptSeq = ++nextAttemptSeq;
              latestAttemptSeqByEnvironment.set(environmentId, attemptSeq);
              lastSentByEnvironment.delete(environmentId);
              inFlightByEnvironment.set(environmentId, {
                attemptSeq,
                entry,
                generation,
                lifecycleVersion: attemptLifecycleVersion,
                reassertEpoch: attemptReassertEpoch,
                fingerprint,
              });
              yield* Effect.suspend(() =>
                registry.run(
                  environmentId,
                  request(WS_METHODS.serverReportClientActivity, payload),
                ),
              ).pipe(
                // Not `ignore`: tearing down an environment mid-request interrupts its report,
                // and an interrupt leaking out here would end the reporting loop for good.
                // The timeout covers a live connection that never answers, which would stall it.
                Effect.timeout(`${REPORT_TIMEOUT_MS} millis`),
                Effect.onExit((exit) =>
                  Effect.sync(() => {
                    if (inFlightByEnvironment.get(environmentId)?.attemptSeq === attemptSeq) {
                      inFlightByEnvironment.delete(environmentId);
                    }
                    if (Exit.isFailure(exit)) {
                      if (latestAttemptSeqByEnvironment.get(environmentId) === attemptSeq) {
                        lastSentByEnvironment.delete(environmentId);
                      }
                      return;
                    }
                    const latestSeq = latestAttemptSeqByEnvironment.get(environmentId);
                    if (latestSeq === undefined) return;
                    const currentReassertEpoch = reassertEpochByEnvironment.get(environmentId) ?? 0;
                    if (
                      latestSeq === attemptSeq &&
                      lifecycleVersion === attemptLifecycleVersion &&
                      currentReassertEpoch === attemptReassertEpoch
                    ) {
                      lastSentByEnvironment.set(environmentId, {
                        entry,
                        generation,
                        lifecycleVersion: attemptLifecycleVersion,
                        reassertEpoch: attemptReassertEpoch,
                        fingerprint,
                        sentAtNanos: observedAtNanos,
                      });
                      return;
                    }
                    // A superseded report settled after a newer one started; re-assert current
                    // state so a late out-of-order server write cannot stick until the next heartbeat.
                    const latestSent = lastSentByEnvironment.get(environmentId);
                    const alreadyConfirmedCurrent =
                      latestSent !== undefined &&
                      latestSent.entry === entry &&
                      latestSent.generation === generation &&
                      latestSent.lifecycleVersion === lifecycleVersion &&
                      latestSent.reassertEpoch === currentReassertEpoch &&
                      latestSent.fingerprint === fingerprint;
                    if (latestSeq !== attemptSeq && !alreadyConfirmedCurrent) {
                      reassertEpochByEnvironment.set(environmentId, currentReassertEpoch + 1);
                      scheduleCurrentStateReport();
                    }
                  }),
                ),
                Effect.ignoreCause,
                Effect.forkIn(layerScope),
              );
            }),
          { concurrency: "unbounded", discard: true },
        );
      }).pipe(Effect.withSpan("client.backgroundActivity.report"));

      yield* Effect.acquireRelease(
        Effect.sync(() => {
          const removeScopeListener = onRetainedScopesChange(scheduleCurrentStateReport);
          const removeAppStateListener = options.appState.onChange((nextState) => {
            const changed = isForeground(appState) !== isForeground(nextState);
            appState = nextState;
            if (!changed) return;
            lifecycleVersion += 1;
            scheduleCurrentStateReport();
          });
          return () => {
            removeScopeListener();
            removeAppStateListener();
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
