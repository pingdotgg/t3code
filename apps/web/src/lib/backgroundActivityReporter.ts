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
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { randomUUID } from "./utils";

const CLIENT_ID_STORAGE_KEY = "t3.backgroundActivity.clientId";
const ACTIVITY_CHANNEL_NAME = "t3.backgroundActivity";
const REPORT_INTERVAL_MS = 75_000;
// Shorter than the interval, so a report that never settles cannot hold up the next one.
const REPORT_TIMEOUT_MS = 15_000;
// Matches server MAX_LEASE_TTL_MS (120s), leaving 45s headroom over REPORT_INTERVAL_MS.
const LEASE_TTL_MS = 120_000;
// Unchanged re-sends within 25s skip while keeping worst-case renewal (25s + 75s) under 120s.
const UNCHANGED_SKIP_WINDOW_MS = 25_000;
const RECENT_INTERACTION_WINDOW_MS = LEASE_TTL_MS;
const BASELINE_SCOPES: ReadonlyArray<BackgroundScope> = [{ type: "provider-status" }];

type ActivityChannelMessage =
  | {
      readonly type: "reported";
      readonly peerId: string;
      readonly environmentId: EnvironmentId;
      readonly scopesKey: string;
      readonly sentAtMs: number;
    }
  | {
      readonly type: "released";
      readonly peerId: string;
      readonly environmentId?: EnvironmentId;
    };

interface LastSentReport {
  readonly entry: unknown;
  readonly generation: number | undefined;
  readonly fingerprint: string;
  readonly sentAtMs: number;
}

interface PeerLease {
  readonly scopesKey: string;
  readonly sentAtMs: number;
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

function scopesFingerprint(scopes: ReadonlyArray<BackgroundScope>): string {
  return JSON.stringify(scopes);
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

function isForegroundReport(report: ClientActivityReportInput): boolean {
  return report.visible && (report.focused || report.recentlyInteracted);
}

function parseChannelMessage(data: unknown): ActivityChannelMessage | null {
  if (typeof data !== "object" || data === null) return null;
  const record = data as Record<string, unknown>;
  if (typeof record.peerId !== "string") return null;
  if (record.type === "released") {
    return typeof record.environmentId === "string"
      ? {
          type: "released",
          peerId: record.peerId,
          environmentId: record.environmentId as EnvironmentId,
        }
      : { type: "released", peerId: record.peerId };
  }
  if (
    record.type === "reported" &&
    typeof record.environmentId === "string" &&
    typeof record.scopesKey === "string" &&
    typeof record.sentAtMs === "number"
  ) {
    return {
      type: "reported",
      peerId: record.peerId,
      environmentId: record.environmentId as EnvironmentId,
      scopesKey: record.scopesKey,
      sentAtMs: record.sentAtMs,
    };
  }
  return null;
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
    const peerId = randomUUID();
    const lastSentByEnvironment = new Map<EnvironmentId, LastSentReport>();
    const advertisedForegroundEnvs = new Set<EnvironmentId>();
    const peerLeases = new Map<string, Map<EnvironmentId, PeerLease>>();
    const stateWatchers = new Map<EnvironmentId, Fiber.Fiber<void, never>>();
    let channel: BroadcastChannel | null = null;
    const postChannelMessage = (message: ActivityChannelMessage) => {
      try {
        channel?.postMessage(message);
      } catch {}
    };
    const releaseAdvertisedEnvironment = (environmentId: EnvironmentId) => {
      if (advertisedForegroundEnvs.delete(environmentId)) {
        postChannelMessage({ type: "released", peerId, environmentId });
      }
    };
    const clearPeerLeasesForEnvironment = (environmentId: EnvironmentId) => {
      for (const [remotePeerId, leases] of peerLeases) {
        if (leases.delete(environmentId) && leases.size === 0) {
          peerLeases.delete(remotePeerId);
        }
      }
    };
    const readGeneration = (environmentId: EnvironmentId): Effect.Effect<number | undefined> =>
      typeof registry.state === "function"
        ? registry.state(environmentId).pipe(
            Effect.map((state) => (state.phase === "connected" ? state.generation : undefined)),
            Effect.orElseSucceed(() => undefined),
          )
        : Effect.undefined;
    const hasPeerCoverage = (
      environmentId: EnvironmentId,
      scopesKey: string,
      observedAtMs: number,
    ): boolean => {
      let covered = false;
      for (const [remotePeerId, leases] of peerLeases) {
        for (const [leaseEnvId, lease] of leases) {
          if (observedAtMs - lease.sentAtMs >= REPORT_INTERVAL_MS) {
            leases.delete(leaseEnvId);
            continue;
          }
          if (
            leaseEnvId === environmentId &&
            lease.scopesKey === scopesKey &&
            observedAtMs >= lease.sentAtMs
          ) {
            covered = true;
          }
        }
        if (leases.size === 0) {
          peerLeases.delete(remotePeerId);
        }
      }
      return covered;
    };
    const handleChannelMessage = (event: MessageEvent) => {
      const message = parseChannelMessage(event.data);
      if (message === null || message.peerId === peerId) return;
      if (message.type === "released") {
        if (message.environmentId === undefined) {
          if (peerLeases.delete(message.peerId)) {
            requestReport();
          }
          return;
        }
        const leases = peerLeases.get(message.peerId);
        if (leases?.delete(message.environmentId)) {
          if (leases.size === 0) peerLeases.delete(message.peerId);
          requestReport();
        }
        return;
      }
      let leases = peerLeases.get(message.peerId);
      if (leases === undefined) {
        leases = new Map();
        peerLeases.set(message.peerId, leases);
      }
      const previous = leases.get(message.environmentId);
      leases.set(message.environmentId, {
        scopesKey: message.scopesKey,
        sentAtMs: message.sentAtMs,
      });
      if (previous !== undefined && previous.scopesKey !== message.scopesKey) {
        requestReport();
      }
    };
    const handleOnline = () => {
      lastSentByEnvironment.clear();
      peerLeases.clear();
      requestReport();
    };
    const handlePageHide = () => {
      advertisedForegroundEnvs.clear();
      postChannelMessage({ type: "released", peerId });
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
      entries: ReadonlyMap<EnvironmentId, unknown>,
    ) {
      for (const environmentId of advertisedForegroundEnvs) {
        if (!entries.has(environmentId)) {
          releaseAdvertisedEnvironment(environmentId);
        }
      }
      for (const [environmentId, fiber] of stateWatchers) {
        if (!entries.has(environmentId)) {
          stateWatchers.delete(environmentId);
          lastSentByEnvironment.delete(environmentId);
          yield* Fiber.interrupt(fiber);
        }
      }
      if (typeof registry.stateChanges !== "function") return;
      for (const environmentId of entries.keys()) {
        if (stateWatchers.has(environmentId)) continue;
        const fiber = yield* registry.stateChanges(environmentId).pipe(
          Stream.runForEach((state) =>
            Effect.sync(() => {
              if (state.phase === "connected") {
                if (lastSentByEnvironment.get(environmentId)?.generation !== state.generation) {
                  lastSentByEnvironment.delete(environmentId);
                  clearPeerLeasesForEnvironment(environmentId);
                  requestReport();
                }
              } else {
                lastSentByEnvironment.delete(environmentId);
                releaseAdvertisedEnvironment(environmentId);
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
      const entries = yield* SubscriptionRef.get(registry.entries);
      for (const environmentId of lastSentByEnvironment.keys()) {
        if (!entries.has(environmentId)) {
          lastSentByEnvironment.delete(environmentId);
        }
      }
      for (const environmentId of advertisedForegroundEnvs) {
        if (!entries.has(environmentId)) {
          releaseAdvertisedEnvironment(environmentId);
        }
      }
      yield* Effect.forEach(
        entries.entries(),
        ([environmentId, entry]) =>
          Effect.gen(function* () {
            const generation = yield* readGeneration(environmentId);
            const payload = createActivityReport(environmentId, lastInteractionAtMs, observedAtMs);
            const fingerprint = reportFingerprint(payload);
            const scopesKey = scopesFingerprint(payload.scopes);
            const previous = lastSentByEnvironment.get(environmentId);
            const unchanged =
              previous !== undefined &&
              previous.entry === entry &&
              previous.generation === generation &&
              previous.fingerprint === fingerprint;
            if (
              unchanged &&
              (!payload.visible || observedAtMs - previous.sentAtMs < UNCHANGED_SKIP_WINDOW_MS)
            ) {
              return;
            }
            if (
              !payload.focused &&
              payload.visible &&
              hasPeerCoverage(environmentId, scopesKey, observedAtMs)
            ) {
              return;
            }
            yield* (
              registry
                .run(environmentId, request(WS_METHODS.serverReportClientActivity, payload))
                // Not `ignore`: tearing down an environment mid-request interrupts its report,
                // and an interrupt leaking out here would end the reporting loop for good.
                // The timeout covers a live connection that never answers, which would stall it.
                .pipe(
                  Effect.timeout(`${REPORT_TIMEOUT_MS} millis`),
                  Effect.tap(() =>
                    Effect.sync(() => {
                      lastSentByEnvironment.set(environmentId, {
                        entry,
                        generation,
                        fingerprint,
                        sentAtMs: observedAtMs,
                      });
                      if (isForegroundReport(payload)) {
                        advertisedForegroundEnvs.add(environmentId);
                        postChannelMessage({
                          type: "reported",
                          peerId,
                          environmentId,
                          scopesKey,
                          sentAtMs: observedAtMs,
                        });
                      } else {
                        releaseAdvertisedEnvironment(environmentId);
                      }
                    }),
                  ),
                  Effect.ignoreCause,
                )
            );
          }),
        { concurrency: "unbounded", discard: true },
      );
    }).pipe(Effect.withSpan("web.backgroundActivity.report"));

    yield* Effect.acquireRelease(
      Effect.sync(() => {
        if (typeof BroadcastChannel === "function") {
          try {
            channel = new BroadcastChannel(ACTIVITY_CHANNEL_NAME);
            channel.addEventListener("message", handleChannelMessage);
          } catch {
            channel = null;
          }
        }
        retainedScopeListeners.add(requestReport);
        document.addEventListener("visibilitychange", requestReport);
        window.addEventListener("focus", requestReport);
        window.addEventListener("blur", requestReport);
        window.addEventListener("online", handleOnline);
        window.addEventListener("pagehide", handlePageHide);
        window.addEventListener("pointermove", recordInteraction);
        window.addEventListener("keydown", recordInteraction);
        window.addEventListener("wheel", recordInteraction, passiveListenerOptions);
        window.addEventListener("touchstart", recordInteraction, passiveListenerOptions);
      }),
      () =>
        Effect.sync(() => {
          advertisedForegroundEnvs.clear();
          postChannelMessage({ type: "released", peerId });
          if (channel !== null) {
            channel.removeEventListener("message", handleChannelMessage);
            channel.close();
            channel = null;
          }
          retainedScopeListeners.delete(requestReport);
          document.removeEventListener("visibilitychange", requestReport);
          window.removeEventListener("focus", requestReport);
          window.removeEventListener("blur", requestReport);
          window.removeEventListener("online", handleOnline);
          window.removeEventListener("pagehide", handlePageHide);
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
    let started = false;
    yield* Effect.sync(() => {
      if (!started || document.visibilityState === "visible") {
        started = true;
        requestReport();
      }
    }).pipe(Effect.repeat(Schedule.spaced(`${REPORT_INTERVAL_MS} millis`)), Effect.forkScoped);
  }),
);
