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
import { routineSpan } from "@t3tools/shared/observability";
import * as DateTime from "effect/DateTime";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

import * as EventLoopMonitor from "../observability/EventLoopMonitor.ts";
import * as ServerSettings from "../serverSettings.ts";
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
    /** Host power and lock state only, for server-owned work that no client lease asks for. */
    readonly shouldRunHostWork: Effect.Effect<boolean>;
  }
>()("t3/background/BackgroundPolicy") {}

const DEFAULT_LEASE_TTL_MS = 45_000;
const MAX_LEASE_TTL_MS = 120_000;
const MAX_CLIENT_ACTIVITY_LEASES_PER_RPC_CLIENT = 16;
export const HOST_IDLE_PAUSE_SECONDS = 300;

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

function isForegroundLease(lease: ClientActivityLease, now: DateTime.Utc): boolean {
  return isLeaseActive(lease, now) && lease.visible && (lease.focused || lease.recentlyInteracted);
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
  options?: { readonly hasRemoteForegroundClient?: boolean },
): boolean {
  // Only headless/unconfigured hosts with no telemetry source fail open when stale.
  // Once a real power telemetry source has reported locked/suspended/thermal/low-power state,
  // staleness must fail closed so background polling does not resume during lock/sleep stalls.
  if (hostPower.stale && hostPower.source === "unknown") return false;
  const hasRemoteForegroundClient = options?.hasRemoteForegroundClient === true;
  // A live mobile client actively exchanging RPCs proves the host is awake even if desktop
  // telemetry went stale while locked or suspended (e.g. DarkWake / closed Electron window).
  const suspendedConstrained =
    hostPower.suspended && !(hasRemoteForegroundClient && hostPower.stale);
  if (
    suspendedConstrained ||
    (!hasRemoteForegroundClient && settings.pauseWhenHostLocked && hostPower.locked === "true") ||
    hasThermalPressure(hostPower)
  ) {
    return true;
  }
  if (settings.pauseWhenHostLowPower && hostPower.lowPowerMode === "true") return true;
  return settings.pauseWhenOnBattery && hostPower.onBattery === "true";
}

function hasActiveRemoteForegroundLease(
  leases: ReadonlyArray<ClientActivityLease>,
  now: DateTime.Utc,
  settings: ResolvedBackgroundActivitySettings,
): boolean {
  return leases.some(
    (lease) =>
      lease.clientKind === "mobile" &&
      isForegroundLease(lease, now) &&
      !isClientConstrained(lease, settings),
  );
}

function isHostIdleConstrained(
  hostPower: HostPowerSnapshot,
  settings: ResolvedBackgroundActivitySettings,
): boolean {
  if (!settings.pauseWhenHostLocked || hostPower.source === "unknown") {
    return false;
  }
  return (
    hostPower.idle === "true" &&
    hostPower.idleSeconds !== null &&
    hostPower.idleSeconds >= HOST_IDLE_PAUSE_SECONDS
  );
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

  const hasRemoteForegroundClient = hasActiveRemoteForegroundLease(
    activeLeases,
    input.now,
    input.settings,
  );

  return {
    hostPower: input.hostPower,
    leases: activeLeases,
    activeForegroundLeaseCount: foregroundLeases.length,
    activeScopeKeys: [...activeScopeKeys].toSorted(),
    shouldRunOpportunisticWork:
      foregroundLeases.some((lease) => !isClientConstrained(lease, input.settings)) &&
      !isHostConstrained(input.hostPower, input.settings, { hasRemoteForegroundClient }),
    updatedAt: input.updatedAt,
  };
}

/** @public */
export const make = Effect.fn("background.policy.make")(function* () {
  const hostPowerMonitor = yield* HostPowerMonitor.HostPowerMonitor;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const eventLoopMonitor = yield* EventLoopMonitor.EventLoopMonitor;
  const leasesRef = yield* Ref.make(new Map<string, ClientActivityLease>());

  const backgroundActivitySettings = serverSettings.getSettings.pipe(
    Effect.map(resolveServerBackgroundActivitySettings),
    Effect.orElseSucceed(() => getBackgroundActivityPresetSettings("balanced")),
  );

  const snapshot = Effect.gen(function* () {
    const [hostPower, leases, now, settings] = yield* Effect.all([
      hostPowerMonitor.snapshot,
      Ref.get(leasesRef),
      DateTime.now,
      backgroundActivitySettings,
    ]);
    return computeSnapshot({ hostPower, leases, now, settings, updatedAt: now });
  });

  const reportClientActivity: BackgroundPolicy["Service"]["reportClientActivity"] = Effect.fn(
    "BackgroundPolicy.reportClientActivity",
    { attributes: routineSpan },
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
    yield* Ref.update(leasesRef, (leases) => upsertClientActivityLease(leases, lease, now));
  });

  const removeRpcClient: BackgroundPolicy["Service"]["removeRpcClient"] = (
    sessionId,
    rpcClientId,
  ) =>
    Ref.update(leasesRef, (leases) => {
      const next = new Map(leases);
      for (const [key, lease] of next) {
        if (lease.sessionId === sessionId && lease.rpcClientId === rpcClientId) {
          next.delete(key);
        }
      }
      return next;
    });

  const shouldRunScopeWork: BackgroundPolicy["Service"]["shouldRunScopeWork"] = Effect.fn(
    "BackgroundPolicy.shouldRunScopeWork",
    { attributes: routineSpan },
  )(function* (scope) {
    const [current, settings] = yield* Effect.all([snapshot, backgroundActivitySettings]);
    const hasRemoteForegroundClient = hasActiveRemoteForegroundLease(
      current.leases,
      current.updatedAt,
      settings,
    );
    if (isHostConstrained(current.hostPower, settings, { hasRemoteForegroundClient })) {
      return false;
    }
    // When the local screen is locked, only honor scopes requested by remote mobile clients so
    // an active mobile session does not resume background polling for locked desktop-only scopes.
    const hostLocked =
      !(current.hostPower.stale && current.hostPower.source === "unknown") &&
      settings.pauseWhenHostLocked &&
      current.hostPower.locked === "true";
    return current.leases.some(
      (lease) =>
        (!hostLocked || lease.clientKind === "mobile") &&
        leaseMayRunScopedWork(lease, scope, current.updatedAt, settings),
    );
  });

  const shouldRunHostWork = Effect.all([
    snapshot,
    backgroundActivitySettings,
    eventLoopMonitor.isUnderResourcePressure,
  ]).pipe(
    Effect.map(([current, settings, underResourcePressure]) => {
      if (underResourcePressure) return false;
      const hasRemoteForegroundClient = hasActiveRemoteForegroundLease(
        current.leases,
        current.updatedAt,
        settings,
      );
      return (
        !isHostConstrained(current.hostPower, settings, { hasRemoteForegroundClient }) &&
        !(
          current.activeForegroundLeaseCount === 0 &&
          isHostIdleConstrained(current.hostPower, settings)
        )
      );
    }),
  );

  const shouldRunOpportunisticWork = Effect.map(
    snapshot,
    (current) => current.shouldRunOpportunisticWork,
  );

  yield* Effect.forever(
    Effect.sleep("15 seconds").pipe(
      Effect.andThen(
        Effect.gen(function* () {
          const now = yield* DateTime.now;
          yield* Ref.update(leasesRef, (leases) => {
            const next = new Map(leases);
            for (const [key, lease] of next) {
              if (!isLeaseActive(lease, now)) {
                next.delete(key);
              }
            }
            return next;
          });
        }),
      ),
    ),
  ).pipe(Effect.forkScoped);

  return BackgroundPolicy.of({
    reportClientActivity,
    removeRpcClient,
    snapshot,
    shouldRunScopeWork,
    shouldRunOpportunisticWork,
    shouldRunHostWork,
  });
});

export const layer = Layer.effect(BackgroundPolicy, make());
