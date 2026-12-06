import { EnvironmentRegistry } from "@t3tools/client-runtime/connection";
import {
  EnvironmentRpcSubscriptionObserver,
  request,
  type EnvironmentRpcSubscriptionObservation,
} from "@t3tools/client-runtime/rpc";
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

import { randomUUID } from "./utils";

const CLIENT_ID_STORAGE_KEY = "t3.backgroundActivity.clientId";
const REPORT_INTERVAL_MS = 75_000;
// Shorter than the interval, so a report that never settles cannot hold up the next one.
const REPORT_TIMEOUT_MS = 15_000;
// Matches server MAX_LEASE_TTL_MS (120s), leaving 45s headroom over REPORT_INTERVAL_MS.
const LEASE_TTL_MS = 120_000;
// Unchanged re-sends within 25s skip while keeping worst-case renewal (25s + 75s) under 120s.
const UNCHANGED_SKIP_WINDOW_NANOS = 25_000_000_000n;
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

interface InFlightReport extends ReportStateKey {
  readonly attemptSeq: number;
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

function createActivityReport(
  environmentId: EnvironmentId,
  lastInteractionAtMs: number,
  observedAtMs: number,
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
  return {
    environmentId,
    clientId: getClientId(),
    clientKind: resolveClientKind(),
    visible: document.visibilityState === "visible",
    focused: document.hasFocus(),
    recentlyInteracted: wasRecentlyInteracted(lastInteractionAtMs, observedAtMs),
    appState: document.visibilityState === "visible" ? "active" : "background",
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
    const inFlightByEnvironment = new Map<EnvironmentId, InFlightReport>();
    const latestAttemptSeqByEnvironment = new Map<EnvironmentId, number>();
    const reassertEpochByEnvironment = new Map<EnvironmentId, number>();
    const stateWatchers = new Map<EnvironmentId, Fiber.Fiber<void, never>>();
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

    const readGeneration = (environmentId: EnvironmentId): Effect.Effect<number | undefined> =>
      typeof registry.state === "function"
        ? registry.state(environmentId).pipe(
            Effect.map((state) => (state.phase === "connected" ? state.generation : undefined)),
            Effect.timeout(`${REPORT_TIMEOUT_MS} millis`),
            Effect.orElseSucceed(() => undefined),
          )
        : Effect.undefined;
    const handleOnline = () => {
      lastSentByEnvironment.clear();
      inFlightByEnvironment.clear();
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
                if (lastSentByEnvironment.get(environmentId)?.generation !== state.generation) {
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

    const report = Effect.gen(function* () {
      const observedAtMs = yield* Clock.currentTimeMillis;
      const observedAtNanos = yield* Clock.monotonicTimeNanos;
      const entries = yield* SubscriptionRef.get(registry.entries);
      const enabledEntries = [...entries.entries()].filter(([, entry]) => entry.enabled);
      const enabledIds = new Set(enabledEntries.map(([environmentId]) => environmentId));
      pruneDisabledEnvironments(enabledIds);
      if (enabledEntries.length === 0) return;
      yield* Effect.forEach(
        enabledEntries,
        ([environmentId, entry]) =>
          Effect.gen(function* () {
            const generation = yield* readGeneration(environmentId);
            const attemptReassertEpoch = reassertEpochByEnvironment.get(environmentId) ?? 0;
            const payload = createActivityReport(environmentId, lastInteractionAtMs, observedAtMs);
            const fingerprint = reportFingerprint(payload);
            const previous = lastSentByEnvironment.get(environmentId);
            const unchanged =
              previous !== undefined &&
              previous.entry === entry &&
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
              inFlight.entry === entry &&
              inFlight.generation === generation &&
              inFlight.reassertEpoch === attemptReassertEpoch &&
              inFlight.fingerprint === fingerprint;
            if (sameInFlight) {
              return;
            }
            const attemptSeq = ++nextAttemptSeq;
            latestAttemptSeqByEnvironment.set(environmentId, attemptSeq);
            // Invalidate the cached fingerprint as soon as a new report goes on the wire so a
            // failed, timed-out, or superseded attempt cannot suppress a quick state restore.
            lastSentByEnvironment.delete(environmentId);
            inFlightByEnvironment.set(environmentId, {
              attemptSeq,
              entry,
              generation,
              reassertEpoch: attemptReassertEpoch,
              fingerprint,
            });
            yield* Effect.suspend(() =>
              registry.run(environmentId, request(WS_METHODS.serverReportClientActivity, payload)),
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
                  if (latestSeq === attemptSeq && currentReassertEpoch === attemptReassertEpoch) {
                    lastSentByEnvironment.set(environmentId, {
                      entry,
                      generation,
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
                    latestSent.reassertEpoch === currentReassertEpoch &&
                    latestSent.fingerprint === fingerprint;
                  if (latestSeq !== attemptSeq && !alreadyConfirmedCurrent) {
                    reassertEpochByEnvironment.set(environmentId, currentReassertEpoch + 1);
                    requestReport();
                  }
                }),
              ),
              Effect.ignoreCause,
              Effect.forkIn(layerScope),
            );
          }),
        { concurrency: "unbounded", discard: true },
      );
    }).pipe(Effect.withSpan("web.backgroundActivity.report"));

    yield* Effect.acquireRelease(
      Effect.sync(() => {
        retainedScopeListeners.add(requestReport);
        document.addEventListener("visibilitychange", requestReport);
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
          retainedScopeListeners.delete(requestReport);
          document.removeEventListener("visibilitychange", requestReport);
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
