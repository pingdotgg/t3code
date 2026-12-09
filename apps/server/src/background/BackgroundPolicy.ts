import {
  type AuthSessionId,
  type BackgroundPolicySnapshot,
  type BackgroundScope,
  type ClientActivityLease,
  type ClientActivityReportInput,
  type HostPowerSnapshot,
  type RpcClientId,
} from "@t3tools/contracts";
import {
  getBackgroundActivityPresetSettings,
  resolveServerBackgroundActivitySettings,
  type ResolvedBackgroundActivitySettings,
} from "@t3tools/shared/backgroundActivitySettings";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import * as ServerSettings from "../serverSettings.ts";
import * as HostResources from "../resourceTelemetry/HostResources.ts";
import * as HostPowerMonitor from "./HostPowerMonitor.ts";

export class BackgroundPolicy extends Context.Service<
  BackgroundPolicy,
  {
    readonly reportClientActivity: (
      sessionId: AuthSessionId,
      rpcClientId: RpcClientId,
      input: ClientActivityReportInput,
    ) => Effect.Effect<void>;
    readonly removeRpcClient: (
      sessionId: AuthSessionId,
      rpcClientId: RpcClientId,
    ) => Effect.Effect<void>;
    readonly snapshot: Effect.Effect<BackgroundPolicySnapshot>;
    readonly shouldRunScopeWork: (scope: BackgroundScope) => Effect.Effect<boolean>;
    readonly shouldRunOpportunisticWork: Effect.Effect<boolean>;
    /** Suspends without polling until opportunistic work is allowed again. */
    readonly waitForOpportunisticWork: Effect.Effect<void>;
    /** Host power and lock state only, for server-owned work that no client lease asks for. */
    readonly shouldRunHostWork: Effect.Effect<boolean>;
  }
>()("t3/background/BackgroundPolicy") {}

const DEFAULT_LEASE_TTL_MS = 45_000;
const MAX_LEASE_TTL_MS = 120_000;
const MAX_CLIENT_ACTIVITY_LEASES_PER_RPC_CLIENT = 16;

function scopeKey(scope: BackgroundScope): string {
  switch (scope.type) {
    case "server-config":
    case "diagnostics":
      return scope.type;
    case "provider-status":
      return scope.instanceId ? `${scope.type}:${scope.instanceId}` : scope.type;
    case "vcs-status":
    case "git-refs":
      return `${scope.type}:${scope.cwd}`;
    case "thread":
      return `${scope.type}:${scope.threadId}`;
  }
}

function isLeaseActive(lease: ClientActivityLease, now: DateTime.Utc): boolean {
  return DateTime.isGreaterThan(lease.expiresAt, now);
}

function leaseKey(lease: Pick<ClientActivityLease, "sessionId" | "rpcClientId" | "clientId">) {
  return JSON.stringify([lease.sessionId, lease.rpcClientId, lease.clientId]);
}

function upsertClientActivityLease(
  leases: ReadonlyMap<string, ClientActivityLease>,
  lease: ClientActivityLease,
  now: DateTime.Utc,
): Map<string, ClientActivityLease> {
  const next = new Map(leases);
  for (const [key, current] of next) {
    if (!isLeaseActive(current, now)) {
      next.delete(key);
    }
  }

  const key = leaseKey(lease);
  if (!next.has(key)) {
    let connectionLeaseCount = 0;
    let oldestConnectionLease:
      | {
          readonly key: string;
          readonly updatedAtMs: number;
        }
      | undefined;
    for (const [currentKey, current] of next) {
      if (current.sessionId !== lease.sessionId || current.rpcClientId !== lease.rpcClientId) {
        continue;
      }
      connectionLeaseCount += 1;
      const updatedAtMs = DateTime.toEpochMillis(current.updatedAt);
      if (oldestConnectionLease === undefined || updatedAtMs < oldestConnectionLease.updatedAtMs) {
        oldestConnectionLease = { key: currentKey, updatedAtMs };
      }
    }
    if (
      connectionLeaseCount >= MAX_CLIENT_ACTIVITY_LEASES_PER_RPC_CLIENT &&
      oldestConnectionLease !== undefined
    ) {
      next.delete(oldestConnectionLease.key);
    }
  }

  next.set(key, lease);
  return next;
}

function pruneExpiredLeases(
  leases: ReadonlyMap<string, ClientActivityLease>,
  now: DateTime.Utc,
): Map<string, ClientActivityLease> {
  let pruned: Map<string, ClientActivityLease> | undefined;
  for (const [key, current] of leases) {
    if (!isLeaseActive(current, now)) {
      pruned ??= new Map(leases);
      pruned.delete(key);
    }
  }
  return pruned ?? (leases as Map<string, ClientActivityLease>);
}

function isForegroundLease(lease: ClientActivityLease, now: DateTime.Utc): boolean {
  return isLeaseActive(lease, now) && lease.visible && lease.recentlyInteracted;
}

function leaseHasScope(lease: ClientActivityLease, scope: BackgroundScope): boolean {
  const key = scopeKey(scope);
  return lease.scopes.some((leaseScope) => scopeKey(leaseScope) === key);
}

function hasThermalPressure(hostPower: HostPowerSnapshot): boolean {
  return hostPower.thermalState === "serious" || hostPower.thermalState === "critical";
}

function isHostConstrained(
  hostPower: HostPowerSnapshot,
  settings: ResolvedBackgroundActivitySettings,
): boolean {
  if (hostPower.stale) return false;
  if (
    hostPower.suspended ||
    (settings.pauseWhenHostLocked && hostPower.locked === "true") ||
    hasThermalPressure(hostPower)
  ) {
    return true;
  }
  if (settings.pauseWhenHostLowPower && hostPower.lowPowerMode === "true") return true;
  return settings.pauseWhenOnBattery && hostPower.onBattery === "true";
}

function isClientConstrained(
  lease: ClientActivityLease,
  settings: ResolvedBackgroundActivitySettings,
): boolean {
  return settings.pauseWhenClientLowPower && lease.lowPowerMode === "true";
}

function leaseMayRunScopedWork(
  lease: ClientActivityLease,
  scope: BackgroundScope,
  now: DateTime.Utc,
  settings: ResolvedBackgroundActivitySettings,
): boolean {
  const activeWithScope = isLeaseActive(lease, now) && leaseHasScope(lease, scope);
  if (!activeWithScope || isClientConstrained(lease, settings)) {
    return false;
  }
  if (settings.profile === "performance") {
    return true;
  }
  return isForegroundLease(lease, now);
}

function computeSnapshot(input: {
  readonly hostPower: HostPowerSnapshot;
  readonly leases: ReadonlyMap<string, ClientActivityLease>;
  readonly now: DateTime.Utc;
  readonly settings: ResolvedBackgroundActivitySettings;
  readonly updatedAt: DateTime.Utc;
}): BackgroundPolicySnapshot {
  const activeLeases = [...input.leases.values()].filter((lease) =>
    isLeaseActive(lease, input.now),
  );
  const foregroundLeases = activeLeases.filter((lease) => isForegroundLease(lease, input.now));
  const activeScopeKeys = new Set<string>();
  for (const lease of activeLeases) {
    for (const scope of lease.scopes) {
      activeScopeKeys.add(scopeKey(scope));
    }
  }

  return {
    hostPower: input.hostPower,
    leases: activeLeases,
    activeForegroundLeaseCount: foregroundLeases.length,
    activeScopeKeys: [...activeScopeKeys].toSorted(),
    shouldRunOpportunisticWork:
      foregroundLeases.some((lease) => !isClientConstrained(lease, input.settings)) &&
      !isHostConstrained(input.hostPower, input.settings),
    updatedAt: input.updatedAt,
  };
}

/** @public */
export const make = Effect.fn("background.policy.make")(function* () {
  const hostPowerMonitor = yield* HostPowerMonitor.HostPowerMonitor;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const scope = yield* Effect.scope;
  const leasesRef = yield* Ref.make(new Map<string, ClientActivityLease>());
  let leaseExpiryFiber: Fiber.Fiber<void, never> | null = null;
  let leaseExpiryGeneration = 0;
  let scheduledExpiryAtMs: number | null = null;
  let opportunisticWorkGate: Deferred.Deferred<void> | null = null;

  const wakeOpportunisticWorkWaiters = Effect.suspend(() => {
    const gate = opportunisticWorkGate;
    if (gate === null) return Effect.void;
    opportunisticWorkGate = null;
    return Deferred.succeed(gate, undefined).pipe(Effect.asVoid);
  });

  yield* hostPowerMonitor.streamChanges.pipe(
    Stream.runForEach(() => wakeOpportunisticWorkWaiters),
    Effect.forkIn(scope),
  );
  const settingsChanges = yield* serverSettings.subscribeChanges;
  yield* settingsChanges.pipe(
    Stream.runForEach(() => wakeOpportunisticWorkWaiters),
    Effect.forkIn(scope),
  );

  const cancelLeaseExpiryFiber = Effect.suspend(() => {
    leaseExpiryGeneration += 1;
    scheduledExpiryAtMs = null;
    const previous = leaseExpiryFiber;
    leaseExpiryFiber = null;
    return previous === null ? Effect.void : Fiber.interrupt(previous).pipe(Effect.ignore);
  });

  yield* Effect.addFinalizer(() =>
    cancelLeaseExpiryFiber.pipe(
      Effect.andThen(
        Effect.sync(() => {
          HostResources.setClientActivity(false);
        }),
      ),
    ),
  );

  const syncClientActivity = (
    leases: ReadonlyMap<string, ClientActivityLease>,
    now: DateTime.Utc,
  ): number | null => {
    let earliestForegroundExpiryMs: number | null = null;
    for (const lease of leases.values()) {
      if (isForegroundLease(lease, now)) {
        const expiresAtMs = DateTime.toEpochMillis(lease.expiresAt);
        if (earliestForegroundExpiryMs === null || expiresAtMs < earliestForegroundExpiryMs) {
          earliestForegroundExpiryMs = expiresAtMs;
        }
      }
    }
    HostResources.setClientActivity(earliestForegroundExpiryMs !== null);
    return earliestForegroundExpiryMs;
  };

  // Single one-shot expiry timer so HostResources parks cleanly once the last foreground lease expires.
  const syncAndScheduleClientActivityExpiry: (
    leases: ReadonlyMap<string, ClientActivityLease>,
    now: DateTime.Utc,
  ) => Effect.Effect<void> = Effect.fnUntraced(function* (
    leases: ReadonlyMap<string, ClientActivityLease>,
    now: DateTime.Utc,
  ) {
    const earliestExpiryMs = syncClientActivity(leases, now);
    if (earliestExpiryMs === scheduledExpiryAtMs) return;
    yield* cancelLeaseExpiryFiber;
    if (earliestExpiryMs === null) return;
    const delayMs = Math.max(1, earliestExpiryMs - DateTime.toEpochMillis(now) + 1);
    const generation = leaseExpiryGeneration;
    scheduledExpiryAtMs = earliestExpiryMs;
    const fiber = yield* Effect.sleep(Duration.millis(delayMs)).pipe(
      Effect.andThen(
        Effect.gen(function* () {
          if (leaseExpiryGeneration !== generation) return;
          leaseExpiryFiber = null;
          scheduledExpiryAtMs = null;
          const currentNow = yield* DateTime.now;
          const remaining = yield* Ref.updateAndGet(leasesRef, (current) =>
            pruneExpiredLeases(current, currentNow),
          );
          yield* syncAndScheduleClientActivityExpiry(remaining, currentNow);
        }),
      ),
      Effect.forkIn(scope),
    );
    if (leaseExpiryGeneration === generation) {
      leaseExpiryFiber = fiber;
    } else {
      yield* Fiber.interrupt(fiber).pipe(Effect.ignore);
    }
  });

  const backgroundActivitySettings = serverSettings.getSettings.pipe(
    Effect.map(resolveServerBackgroundActivitySettings),
    Effect.orElseSucceed(() => getBackgroundActivityPresetSettings("balanced")),
  );

  const snapshot = Effect.gen(function* () {
    const [hostPower, now, settings] = yield* Effect.all([
      hostPowerMonitor.snapshot,
      DateTime.now,
      backgroundActivitySettings,
    ]);
    // Lazily prune expired leases on read instead of running a 15s polling loop.
    const leases = yield* Ref.updateAndGet(leasesRef, (current) =>
      pruneExpiredLeases(current, now),
    );
    syncClientActivity(leases, now);
    return computeSnapshot({ hostPower, leases, now, settings, updatedAt: now });
  });

  const reportClientActivity: BackgroundPolicy["Service"]["reportClientActivity"] = Effect.fn(
    "BackgroundPolicy.reportClientActivity",
  )(function* (sessionId, rpcClientId, input) {
    const ttlMs = Math.min(Math.max(input.ttlMs ?? DEFAULT_LEASE_TTL_MS, 1_000), MAX_LEASE_TTL_MS);
    const now = yield* DateTime.now;
    const expiresAt = DateTime.add(now, { milliseconds: ttlMs });
    const lease: ClientActivityLease = {
      sessionId,
      rpcClientId,
      clientId: input.clientId,
      clientKind: input.clientKind,
      visible: input.visible,
      focused: input.focused,
      recentlyInteracted: input.recentlyInteracted,
      ...(input.appState !== undefined ? { appState: input.appState } : {}),
      ...(input.lowPowerMode !== undefined ? { lowPowerMode: input.lowPowerMode } : {}),
      scopes: input.scopes,
      updatedAt: now,
      expiresAt,
    };
    const leases = yield* Ref.updateAndGet(leasesRef, (current) =>
      upsertClientActivityLease(current, lease, now),
    );
    yield* syncAndScheduleClientActivityExpiry(leases, now);
    yield* wakeOpportunisticWorkWaiters;
  });

  const removeRpcClient: BackgroundPolicy["Service"]["removeRpcClient"] = Effect.fn(
    "BackgroundPolicy.removeRpcClient",
  )(function* (sessionId, rpcClientId) {
    const now = yield* DateTime.now;
    const leases = yield* Ref.updateAndGet(leasesRef, (current) => {
      const next = new Map(current);
      for (const [key, lease] of next) {
        if (
          (lease.sessionId === sessionId && lease.rpcClientId === rpcClientId) ||
          !isLeaseActive(lease, now)
        ) {
          next.delete(key);
        }
      }
      return next;
    });
    yield* syncAndScheduleClientActivityExpiry(leases, now);
  });

  const shouldRunScopeWork: BackgroundPolicy["Service"]["shouldRunScopeWork"] = Effect.fn(
    "BackgroundPolicy.shouldRunScopeWork",
  )(function* (scope) {
    const [current, settings] = yield* Effect.all([snapshot, backgroundActivitySettings]);
    if (isHostConstrained(current.hostPower, settings)) {
      return false;
    }
    return current.leases.some((lease) =>
      leaseMayRunScopedWork(lease, scope, current.updatedAt, settings),
    );
  });

  const shouldRunHostWork = Effect.all([
    hostPowerMonitor.snapshot,
    backgroundActivitySettings,
  ]).pipe(Effect.map(([hostPower, settings]) => !isHostConstrained(hostPower, settings)));

  const shouldRunOpportunisticWork = Effect.map(
    snapshot,
    (current) => current.shouldRunOpportunisticWork,
  );

  const waitForOpportunisticWork: Effect.Effect<void> = Effect.gen(function* () {
    if (yield* shouldRunOpportunisticWork) return;
    while (true) {
      const gate = (opportunisticWorkGate ??= Deferred.makeUnsafe<void>());
      if (yield* shouldRunOpportunisticWork) return;
      yield* Deferred.await(gate);
    }
  });

  return BackgroundPolicy.of({
    reportClientActivity,
    removeRpcClient,
    snapshot,
    shouldRunScopeWork,
    shouldRunOpportunisticWork,
    waitForOpportunisticWork,
    shouldRunHostWork,
  });
});

export const layer = Layer.effect(BackgroundPolicy, make());
