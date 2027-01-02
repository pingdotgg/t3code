import { EnvironmentRegistry } from "@t3tools/client-runtime/connection";
import {
  EnvironmentRpcSubscriptionObserver,
  request,
  type EnvironmentRpcSubscriptionObservation,
} from "@t3tools/client-runtime/rpc";
import {
  type BackgroundScope,
  type ClientActivityReportInput,
} from "@t3tools/contracts/background";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { isElectron } from "../../lib/desktop.ts";
import { onPopoutWindowsChange, openPopoutWindows } from "../../lib/ownerWindow.ts";
import { browserDeviceType } from "./clientMetadata.ts";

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

// apps/web's randomUUID: `crypto.randomUUID` exists only in secure contexts, not on a LAN address.
function randomUUID(): string {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = Hex.encode(bytes);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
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
  if (isElectron) return "desktop-renderer";
  const device = browserDeviceType(navigator);
  // As apps/web: the web app on a phone or tablet is not someone at a computer.
  return device === "mobile" || device === "tablet" ? "mobile" : "web";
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
  const input = observation.input;
  if (typeof input !== "object" || input === null) return null;
  if ("includeRemote" in input && input.includeRemote === false) return null;
  return "cwd" in input && typeof input.cwd === "string"
    ? { type: "vcs-status", cwd: input.cwd }
    : null;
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
    const release = retainBackgroundScope(EnvironmentId.make(observation.environmentId), scope);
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

type Registry = EnvironmentRegistry.EnvironmentRegistry["Service"];

/** The environment did not take the report; the next one, or a retry, sends it again. */
export class ActivityReportError extends Schema.TaggedError<ActivityReportError>()(
  "ActivityReportError",
  { cause: Schema.Unknown },
) {}
type Entries = ReadonlyMap<EnvironmentId, { readonly enabled: boolean }>;

/** What the reporter reads from the registry; `state` and `stateChanges` sharpen its dedupe. */
export interface ReporterRegistry extends Partial<Pick<Registry, "state" | "stateChanges">> {
  readonly entries: Effect.Effect<Entries>;
  readonly entryChanges: Stream.Stream<Entries>;
  readonly report: (
    environmentId: EnvironmentId,
    payload: ClientActivityReportInput,
  ) => Effect.Effect<void, ActivityReportError>;
}

/**
 * apps/web's background-activity reporter: tells each enabled environment, every 75 seconds and
 * whenever it changes, whether this client is visible, focused and recently used, and which
 * background work (provider status, plus the VCS status and diagnostics it subscribes to) it
 * watches, so the server keeps that work running only while a client wants it.
 */
export const startReporting = Effect.fn("BackgroundActivityReporter.start")(function* (
  registry: ReporterRegistry,
) {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return;
  }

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
    if (document.visibilityState !== "visible") {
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
  // A thread pop-out is its own window, and its listeners end with it.
  const listenForInput = (view: Window) => {
    view.addEventListener("pointermove", recordInteraction);
    view.addEventListener("keydown", recordInteraction);
    view.addEventListener("wheel", recordInteraction, { passive: true });
    view.addEventListener("touchstart", recordInteraction, { passive: true });
  };
  const watchedPopouts = new WeakSet<Window>();
  const listenToPopouts = () => {
    for (const popout of openPopoutWindows()) {
      if (watchedPopouts.has(popout)) continue;
      watchedPopouts.add(popout);
      listenForInput(popout);
    }
  };
  let stopWatchingPopouts = () => {};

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
            document.visibilityState !== "visible"
          ) {
            return;
          }
          pendingRetryByEnvironment.delete(environmentId);
          const currentEntries = yield* registry.entries;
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
        const currentEntries = yield* registry.entries;
        const currentEntry = currentEntries.get(environmentId);
        if (currentEntry !== entry || !currentEntry?.enabled) {
          return;
        }
        const attemptIsRetry = lookupRecord.isRetry;
        const attemptReassertEpoch = reassertEpochByEnvironment.get(environmentId) ?? 0;
        const observedAtMs = yield* Clock.currentTimeMillis;
        const observedAtNanos = yield* Clock.monotonicTimeNanos;
        const payload = createActivityReport(environmentId, lastInteractionAtMs, observedAtMs);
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
        yield* Effect.suspend(() => registry.report(environmentId, payload)).pipe(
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
                if (
                  !attemptIsRetry &&
                  payload.visible &&
                  !disposed &&
                  document.visibilityState === "visible"
                ) {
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
    const entries = yield* registry.entries;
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
      document.addEventListener("visibilitychange", handleVisibilityChange);
      window.addEventListener("focus", requestReport);
      window.addEventListener("blur", requestReport);
      window.addEventListener("online", handleOnline);
      listenForInput(window);
      listenToPopouts();
      stopWatchingPopouts = onPopoutWindowsChange(listenToPopouts);
    }),
    () =>
      Effect.sync(() => {
        disposed = true;
        cancelAllPendingRetries();
        for (const environmentId of lookupInFlightByEnvironment.keys()) {
          cancelPendingLookup(environmentId);
        }
        retainedScopeListeners.delete(requestReport);
        document.removeEventListener("visibilitychange", handleVisibilityChange);
        window.removeEventListener("focus", requestReport);
        window.removeEventListener("blur", requestReport);
        window.removeEventListener("online", handleOnline);
        stopWatchingPopouts();
        window.removeEventListener("pointermove", recordInteraction);
        window.removeEventListener("keydown", recordInteraction);
        window.removeEventListener("wheel", recordInteraction);
        window.removeEventListener("touchstart", recordInteraction);
      }),
  );

  yield* syncStateWatchers(yield* registry.entries);
  yield* registry.entryChanges.pipe(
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
});

export const layer = Layer.effectDiscard(
  Effect.flatMap(EnvironmentRegistry.EnvironmentRegistry, (registry) =>
    startReporting({
      entries: SubscriptionRef.get(registry.entries),
      entryChanges: SubscriptionRef.changes(registry.entries),
      state: registry.state,
      stateChanges: registry.stateChanges,
      report: (environmentId, payload) =>
        registry.run(environmentId, request(WS_METHODS.serverReportClientActivity, payload)).pipe(
          Effect.asVoid,
          Effect.mapError((cause) => new ActivityReportError({ cause })),
        ),
    }),
  ),
);
