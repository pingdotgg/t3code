import {
  type BackgroundScope,
  type ClientActivityReportInput,
  type EnvironmentId,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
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

const REPORT_INTERVAL_MS = 25_000;
// Shorter than the interval, so a report that never settles cannot hold up the next one.
const REPORT_TIMEOUT_MS = 15_000;
const LEASE_TTL_MS = 45_000;
const BASELINE_SCOPES: ReadonlyArray<BackgroundScope> = [{ type: "provider-status" }];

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

  const retainedScopes = (environmentId: EnvironmentId): ReadonlyArray<BackgroundScope> =>
    Array.from(retained.values(), (entry) =>
      entry.environmentId === environmentId ? entry.scope : null,
    ).filter((scope): scope is BackgroundScope => scope !== null);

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
      const getClientId = yield* Effect.cached(options.clientId);
      const reportRequests = yield* Queue.sliding<void>(1);
      const requestReport = () => Queue.offerUnsafe(reportRequests, undefined);
      // Android pauses JS timers in the background, so a debounced report would wait for the
      // next foreground, and hosts would keep treating this device as visible until its lease ends.
      const backgroundReports = yield* Queue.sliding<void>(1);
      let appState = options.appState.current();

      const report = Effect.gen(function* () {
        const entries = yield* SubscriptionRef.get(registry.entries);
        const enabledIds = [...entries.entries()]
          .filter(([, entry]) => entry.enabled)
          .map(([environmentId]) => environmentId);
        if (enabledIds.length === 0) return;
        const clientId = yield* getClientId;
        const observedAtMs = yield* Clock.currentTimeMillis;
        const foreground = isForeground(appState);
        yield* Effect.forEach(
          enabledIds,
          (environmentId) =>
            registry
              .run(
                environmentId,
                request(WS_METHODS.serverReportClientActivity, {
                  environmentId: environmentId as EnvironmentId,
                  clientId,
                  clientKind: options.clientKind,
                  visible: foreground,
                  focused: foreground,
                  recentlyInteracted: foreground,
                  appState: normalizeAppState(appState),
                  scopes: [...BASELINE_SCOPES, ...retainedScopes(environmentId as EnvironmentId)],
                  ttlMs: LEASE_TTL_MS,
                  observedAt: DateTime.makeUnsafe(observedAtMs),
                }),
              )
              // Not `ignore`: tearing down an environment mid-request interrupts its report,
              // and an interrupt leaking out here would end the reporting loop for good.
              // The timeout covers a live connection that never answers, which would stall it.
              .pipe(Effect.timeout(`${REPORT_TIMEOUT_MS} millis`), Effect.ignoreCause),
          { concurrency: "unbounded", discard: true },
        );
      }).pipe(Effect.withSpan("client.backgroundActivity.report"));

      yield* Effect.acquireRelease(
        Effect.sync(() => {
          const removeScopeListener = onRetainedScopesChange(requestReport);
          const removeAppStateListener = options.appState.onChange((nextState) => {
            const changed = isForeground(appState) !== isForeground(nextState);
            appState = nextState;
            if (!changed) return;
            if (nextState === "background") {
              Queue.offerUnsafe(backgroundReports, undefined);
            } else {
              requestReport();
            }
          });
          return () => {
            removeScopeListener();
            removeAppStateListener();
          };
        }),
        (remove) => Effect.sync(remove),
      );
      yield* SubscriptionRef.changes(registry.entries).pipe(
        Stream.runForEach(() => Effect.sync(requestReport)),
        Effect.forkScoped,
      );
      yield* Stream.fromQueue(reportRequests).pipe(
        Stream.debounce("250 millis"),
        Stream.runForEach(() => report),
        Effect.forkScoped,
      );
      yield* Stream.fromQueue(backgroundReports).pipe(
        Stream.runForEach(() => report),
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
