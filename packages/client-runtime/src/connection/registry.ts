import { normalizeSecureRelayUrl } from "@t3tools/shared/relayUrl";
import { routineSpan } from "@t3tools/shared/routineSpan";
import { msg } from "gt-i18n";
import {
  messageFromError,
  translatableDetail,
  translatableMessage,
} from "../errors/translatable.ts";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { ManagedRelayClient } from "../relay/managedRelay.ts";
import * as ClientCapabilities from "../platform/capabilities.ts";
import {
  type ConnectionCatalogEntry,
  type ConnectionCredential,
  type ConnectionProfile,
  type ConnectionRegistration,
  type ConnectionRoute,
  type PlatformConnectionRegistration,
  SshConnectionProfile,
  connectionRegistrationCatalogEntry,
} from "./catalog.ts";
import * as ConnectionCredentialStore from "./credentialStore.ts";
import * as ConnectionProfileStore from "./profileStore.ts";
import * as Connectivity from "./connectivity.ts";
import type {
  ConnectionAttemptError,
  ConnectionTarget,
  NetworkStatus,
  PersistedConnectionTarget,
  SupervisorConnectionState,
} from "./model.ts";
import { ConnectionBlockedError } from "./model.ts";
import * as Persistence from "../platform/persistence.ts";
import * as EnvironmentSupervisor from "./supervisor.ts";
import * as ConnectionDriver from "./driver.ts";
import * as ConnectionWakeups from "./wakeups.ts";
import {
  type PullRequestRoutingPermission,
  PullRequestRoutingPermissions,
  pullRequestRoutingConnectionKey,
} from "./pullRequestRoutingPermissions.ts";
import {
  connectionRouteId,
  connectionRoutes,
  credentialConnectionId,
  entryWithLabel,
  entryWithRoutes,
  findRouteToSameAddress,
  hasRelayRoute,
  hasSavedBearerRoute,
  isRelayLearnedRoute,
  mergeLearnedRoutes,
  routesAfterRemoving,
  routesAfterSignOut,
  routesWithLabel,
  upsertRoute,
  type ReportedEndpoint,
} from "./routes.ts";

const isSshConnectionProfile = Schema.is(SshConnectionProfile);

function unsupportedState(
  entry: ConnectionCatalogEntry,
): Pick<ConnectionCatalogEntry, "unsupportedReason" | "serverUpdateRequired"> {
  return {
    ...(entry.unsupportedReason === undefined
      ? {}
      : { unsupportedReason: entry.unsupportedReason }),
    ...(entry.serverUpdateRequired === true ? { serverUpdateRequired: true } : {}),
  };
}

export class EnvironmentNotRegisteredError extends Schema.TaggedError<EnvironmentNotRegisteredError>()(
  "EnvironmentNotRegisteredError",
  {
    environmentId: EnvironmentId,
  },
) {
  override get message(): string {
    return `Environment ${this.environmentId} is not registered.`;
  }
}

export class PlatformEnvironmentRemovalError extends Schema.TaggedError<PlatformEnvironmentRemovalError>()(
  "PlatformEnvironmentRemovalError",
  {
    environmentId: EnvironmentId,
  },
) {
  override get message(): string {
    return `Platform-managed environment ${this.environmentId} cannot be removed.`;
  }
}

interface RegistrationOptions {
  readonly knownAddressOnly?: boolean;
  readonly sshTunnelClaim?: string;
  readonly adopt?: number;
  readonly directPairing?: { readonly generation: number; readonly routeId: string };
}

export class EnvironmentRegistry extends Context.Service<
  EnvironmentRegistry,
  {
    readonly entries: SubscriptionRef.SubscriptionRef<
      ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>
    >;
    readonly networkStatus: SubscriptionRef.SubscriptionRef<NetworkStatus>;
    readonly start: Effect.Effect<void>;
    /**
     * Returns `false` for platform environments and routes from another relay.
     * `adopt` skips saved or removed environments and listings from before sign-out.
     * `knownAddressOnly` fails like `assertKnownAddress`. All routes take the reported label.
     */
    readonly register: (
      registration: ConnectionRegistration,
      options?: RegistrationOptions,
    ) => Effect.Effect<boolean, Persistence.ConnectionPersistenceError | ConnectionBlockedError>;
    /**
     * Drops the T3 Connect routes of machines the account no longer lists. Their other routes and
     * their cached data stay, and one linked again is saved again. `adopt` works as in `register`.
     */
    readonly dropUnlisted: (
      listed: Pick<ReadonlySet<string>, "has">,
      options: { readonly adopt: number },
    ) => Effect.Effect<void>;
    /** Dropped machines whose data is still here, which a T3 Connect sign-out clears too. */
    readonly unlisted: Effect.Effect<
      ReadonlyArray<EnvironmentId>,
      Persistence.ConnectionPersistenceError
    >;
    /** Counts sign-out cleanups, each of which ends the T3 Connect listings before it. */
    readonly relayGeneration: Effect.Effect<number>;
    /**
     * Fails when the route would add a new address to a saved user environment. Pairing that does
     * not target an environment checks this, because the server reports its own environment id.
     * A pending migration retries storage cleanup and restores surviving routes before the check.
     */
    readonly assertKnownAddress: (
      route: ConnectionRoute,
    ) => Effect.Effect<void, ConnectionBlockedError | Persistence.ConnectionPersistenceError>;
    readonly reconcilePlatform: (
      registrations: ReadonlyArray<PlatformConnectionRegistration>,
    ) => Effect.Effect<void>;
    readonly remove: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<
      void,
      | Persistence.ConnectionPersistenceError
      | ConnectionAttemptError
      | EnvironmentNotRegisteredError
      | PlatformEnvironmentRemovalError
    >;
    /**
     * Removing an environment's last route removes the environment, the same as
     * `remove`.
     */
    readonly removeRoute: (
      environmentId: EnvironmentId,
      routeId: string,
    ) => Effect.Effect<
      void,
      | Persistence.ConnectionPersistenceError
      | ConnectionAttemptError
      | EnvironmentNotRegisteredError
      | PlatformEnvironmentRemovalError
    >;
    readonly reorderRoutes: (
      environmentId: EnvironmentId,
      routeIds: ReadonlyArray<string>,
    ) => Effect.Effect<
      void,
      | Persistence.ConnectionPersistenceError
      | EnvironmentNotRegisteredError
      | PlatformEnvironmentRemovalError
      | ConnectionBlockedError
    >;
    /** Applies the name a connected server reports for itself, without reconnecting. */
    readonly followServerLabel: (
      environmentId: EnvironmentId,
      label: string,
    ) => Effect.Effect<
      Option.Option<ConnectionCatalogEntry>,
      Persistence.ConnectionPersistenceError
    >;
    readonly removeRelayEnvironments: () => Effect.Effect<
      void,
      | Persistence.ConnectionPersistenceError
      | ConnectionAttemptError
      | PlatformEnvironmentRemovalError
    >;
    readonly retryNow: (environmentId: EnvironmentId) => Effect.Effect<void>;
    readonly setEnabled: (
      environmentId: EnvironmentId,
      enabled: boolean,
    ) => Effect.Effect<
      void,
      | EnvironmentNotRegisteredError
      | Persistence.ConnectionPersistenceError
      | ConnectionBlockedError
    >;
    /** Retry pending relay cleanup before granting access or pinning a local machine. */
    readonly setPullRequestRoutingPermission: (
      environmentId: EnvironmentId,
      permission: PullRequestRoutingPermission,
    ) => Effect.Effect<
      void,
      | EnvironmentNotRegisteredError
      | Persistence.ConnectionPersistenceError
      | ConnectionAttemptError
    >;
    readonly setPinned: (
      environmentId: EnvironmentId,
      pinned: boolean,
    ) => Effect.Effect<
      void,
      EnvironmentNotRegisteredError | Persistence.ConnectionPersistenceError
    >;
    readonly setCompatibility: (
      environmentId: EnvironmentId,
      error: ConnectionBlockedError | null,
      /** Also replaces the running connection, which drops what its earlier attempts still report. */
      options?: { readonly restart?: boolean },
    ) => Effect.Effect<void, Persistence.ConnectionPersistenceError>;
    readonly state: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<SupervisorConnectionState, EnvironmentNotRegisteredError>;
    readonly stateChanges: (
      environmentId: EnvironmentId,
    ) => Stream.Stream<SupervisorConnectionState, EnvironmentNotRegisteredError>;
    readonly run: <A, E, R>(
      environmentId: EnvironmentId,
      effect: Effect.Effect<A, E, R>,
    ) => Effect.Effect<
      A,
      E | EnvironmentNotRegisteredError,
      Exclude<R, EnvironmentSupervisor.EnvironmentSupervisor>
    >;
    readonly runStream: <A, E, R>(
      environmentId: EnvironmentId,
      stream: Stream.Stream<A, E, R>,
    ) => Stream.Stream<
      A,
      E | EnvironmentNotRegisteredError,
      Exclude<R, EnvironmentSupervisor.EnvironmentSupervisor>
    >;
    readonly followStream: <A, E, R>(
      environmentId: EnvironmentId,
      stream: Stream.Stream<A, E, R>,
      options?: {
        readonly onRemoved?: Stream.Stream<
          A,
          E,
          Exclude<R, EnvironmentSupervisor.EnvironmentSupervisor>
        >;
      },
    ) => Stream.Stream<A, E, Exclude<R, EnvironmentSupervisor.EnvironmentSupervisor>>;
  }
>()("@t3tools/client-runtime/connection/registry/EnvironmentRegistry") {}

interface EnvironmentServiceScope {
  readonly entry: ConnectionCatalogEntry;
  readonly supervisor: EnvironmentSupervisor.EnvironmentSupervisor["Service"];
  readonly scope: Scope.Closeable;
}

/** @public */
export const make = Effect.gen(function* () {
  const registryScope = yield* Scope.Scope;
  const storage = yield* Persistence.ConnectionTargetStore;
  const registrations = yield* Persistence.ConnectionRegistrationStore;
  const cache = yield* Persistence.EnvironmentCacheStore;
  const ownedDataCleanup = yield* Persistence.EnvironmentOwnedDataCleanup;
  const profiles = yield* ConnectionProfileStore.ConnectionProfileStore;
  const credentials = yield* ConnectionCredentialStore.ConnectionCredentialStore;
  const pullRequestRoutingPermissions = yield* PullRequestRoutingPermissions;
  const connectivity = yield* Connectivity.Connectivity;
  const driver = yield* ConnectionDriver.ConnectionDriver;
  const wakeups = yield* ConnectionWakeups.ConnectionWakeups;
  const ssh = yield* ClientCapabilities.SshEnvironmentGateway;
  const forgetRoutingTrust = (
    environmentId: EnvironmentId,
    operation: "register-connection" | "set-connection-routes" | "remove-connection",
  ) =>
    pullRequestRoutingPermissions.forget(environmentId).pipe(
      Effect.mapError(
        (error) =>
          new Persistence.ConnectionPersistenceError({
            operation,
            ...messageFromError(error),
          }),
      ),
    );

  const relayUrl = normalizeSecureRelayUrl((yield* ManagedRelayClient).relayUrl);
  // A grant must name the relay the client will dial. Keep the configured
  // origin in memory. It cannot establish who issued an old saved route.
  const withRelayOrigin = (entry: ConnectionCatalogEntry): ConnectionCatalogEntry =>
    relayUrl !== null && hasRelayRoute(entry) ? { ...entry, relayOrigin: relayUrl } : entry;
  let persistedTargets = yield* storage.list;
  // An older desktop saved the relay that knew this id. Changing relays
  // ends that account's access, including pairings issued through it.
  const fromOtherRelay = (target: ConnectionTarget) =>
    relayUrl !== null &&
    target._tag === "RelayConnectionTarget" &&
    target.relayUrl !== undefined &&
    normalizeSecureRelayUrl(target.relayUrl) !== relayUrl;
  const hasOtherRelay = (targets: ReadonlyArray<ConnectionTarget>) => targets.some(fromOtherRelay);
  // The catalog and routing grants have separate stores. A replacement catalog
  // cannot tell us whether we successfully revoked the old account's permission.
  const deferredDrops = new Map<EnvironmentId, "permission" | "routes">();
  const revokeAccountPermission = Effect.fn("EnvironmentRegistry.revokeAccountPermission")(
    function* (environmentId: EnvironmentId, platform?: ConnectionCatalogEntry) {
      // A local backend that claimed this id can have its own new grant.
      if (!platform || (yield* pullRequestRoutingPermissions.get(platform)) === "off") {
        deferredDrops.set(environmentId, "permission");
        yield* forgetRoutingTrust(environmentId, "remove-connection");
      }
      deferredDrops.set(environmentId, "routes");
    },
  );
  const dropAccountRoutes = Effect.fn("EnvironmentRegistry.dropAccountRoutes")(function* (
    environmentId: EnvironmentId,
    reason: "relay-change" | "sign-out",
    platform?: ConnectionCatalogEntry,
  ) {
    yield* revokeAccountPermission(environmentId, platform);
    yield* registrations.remove(environmentId, {
      connectOnly: true,
      includeConnectPairings: true,
      preservePin: platform !== undefined,
      ...(reason === "relay-change" ? { onlyIfRoutesMatch: hasOtherRelay } : {}),
    });
  });
  const otherRelay = persistedTargets.filter(fromOtherRelay);
  if (otherRelay.length > 0) {
    for (const { environmentId } of otherRelay) {
      yield* dropAccountRoutes(environmentId, "relay-change").pipe(
        Effect.tap(() => Effect.sync(() => deferredDrops.delete(environmentId))),
        Effect.catch((error) =>
          Effect.logWarning("Could not drop a machine saved on another relay.", {
            environmentId,
            error,
          }),
        ),
      );
    }
    // Another window can replace the routes even after a successful write. Never
    // start a supervisor for a machine that still belongs to a different relay.
    const saved = yield* storage.list;
    for (const target of saved) {
      if (fromOtherRelay(target) && !deferredDrops.has(target.environmentId)) {
        deferredDrops.set(target.environmentId, "permission");
      }
    }
    persistedTargets = saved.filter((target) => !deferredDrops.has(target.environmentId));
  }
  const disabledEnvironmentIds = new Set(yield* storage.listDisabled);
  const initialPinnedEnvironmentIds = new Set(yield* storage.listPinned);
  const initialLastConnectedRoutes = yield* storage.listLastConnectedRoutes;
  const loadRoute = Effect.fn("EnvironmentRegistry.loadRoute")(function* (
    target: ConnectionTarget,
  ) {
    const profile: Option.Option<ConnectionProfile> =
      target._tag === "BearerConnectionTarget" || target._tag === "SshConnectionTarget"
        ? yield* profiles.get(target.connectionId)
        : Option.none();
    return { target, profile } satisfies ConnectionRoute;
  });
  const loadEntry = Effect.fn("EnvironmentRegistry.loadCatalogEntry")(function* (
    targets: ReadonlyArray<ConnectionTarget>,
    saved: { readonly enabled: boolean; readonly pinned: boolean },
  ) {
    const loaded = yield* Effect.forEach(targets, loadRoute, { concurrency: "unbounded" });
    const seen = new Set<string>();
    const usable = loaded.filter((route) => {
      const id = connectionRouteId(route.target);
      if (seen.has(id)) return false;
      seen.add(id);
      return !(id.startsWith("learned:") && Option.isNone(route.profile));
    });
    const routes = usable.length > 0 ? usable : loaded.slice(0, 1);
    const first = routes[0]!;
    const entry = entryWithRoutes(
      {
        target: first.target,
        profile: first.profile,
        enabled: saved.enabled,
        ...(saved.pinned ? { pinned: true } : {}),
      },
      routes,
    );
    return withRelayOrigin(entry);
  });
  const persistedRoutesByEnvironment = new Map<EnvironmentId, Array<ConnectionTarget>>();
  for (const target of persistedTargets) {
    const routes = persistedRoutesByEnvironment.get(target.environmentId) ?? [];
    routes.push(target);
    persistedRoutesByEnvironment.set(target.environmentId, routes);
  }
  const initialEntries = new Map(
    yield* Effect.forEach(
      persistedRoutesByEnvironment,
      ([environmentId, targets]) =>
        loadEntry(targets, {
          enabled: !disabledEnvironmentIds.has(environmentId),
          pinned: initialPinnedEnvironmentIds.has(environmentId),
        }).pipe(Effect.map((entry) => [environmentId, entry] as const)),
      { concurrency: "unbounded" },
    ),
  );
  const entries =
    yield* SubscriptionRef.make<ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>>(initialEntries);
  const networkStatus = yield* SubscriptionRef.make(yield* connectivity.status);
  const serviceScopes = yield* SubscriptionRef.make<
    ReadonlyMap<EnvironmentId, EnvironmentServiceScope>
  >(new Map());
  const platformEnvironmentIds = yield* Ref.make<ReadonlySet<EnvironmentId>>(new Set());
  const persistedEnvironmentIds = yield* Ref.make<ReadonlySet<EnvironmentId>>(
    new Set(persistedRoutesByEnvironment.keys()),
  );
  const pinnedEnvironmentIds = yield* Ref.make<ReadonlySet<EnvironmentId>>(
    initialPinnedEnvironmentIds,
  );
  const lastConnectedRoutes = yield* Ref.make<ReadonlyMap<EnvironmentId, string>>(
    initialLastConnectedRoutes,
  );
  interface LeaseLock {
    readonly semaphore: Semaphore.Semaphore;
    readonly users: number;
  }

  const leaseLocks = yield* Ref.make<ReadonlyMap<EnvironmentId, LeaseLock>>(new Map());
  const leaseLocksGuard = yield* Semaphore.make(1);
  const started = yield* Ref.make(false);

  const withLeaseLock = <A, E, R>(
    environmentId: EnvironmentId,
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R> =>
    Effect.acquireUseRelease(
      leaseLocksGuard.withPermits(1)(
        Effect.gen(function* () {
          const current = yield* Ref.get(leaseLocks);
          const existing = current.get(environmentId);
          if (existing !== undefined) {
            yield* Ref.set(
              leaseLocks,
              new Map(current).set(environmentId, {
                semaphore: existing.semaphore,
                users: existing.users + 1,
              }),
            );
            return existing.semaphore;
          }
          const semaphore = yield* Semaphore.make(1);
          yield* Ref.set(leaseLocks, new Map(current).set(environmentId, { semaphore, users: 1 }));
          return semaphore;
        }),
      ),
      (semaphore) => semaphore.withPermits(1)(effect),
      (semaphore) =>
        leaseLocksGuard.withPermits(1)(
          Ref.update(leaseLocks, (current) => {
            const existing = current.get(environmentId);
            if (existing === undefined || existing.semaphore !== semaphore) {
              return current;
            }
            const next = new Map(current);
            if (existing.users === 1) {
              next.delete(environmentId);
            } else {
              next.set(environmentId, {
                semaphore,
                users: existing.users - 1,
              });
            }
            return next;
          }),
        ),
    ).pipe(Effect.withSpan("EnvironmentRegistry.withLeaseLock", { attributes: routineSpan }));

  const getEntry = Effect.fn("EnvironmentRegistry.getEntry", { attributes: routineSpan })(
    function* (environmentId: EnvironmentId) {
      const entry = (yield* SubscriptionRef.get(entries)).get(environmentId);
      if (entry === undefined) {
        return yield* new EnvironmentNotRegisteredError({
          environmentId,
        });
      }
      return entry;
    },
  );

  const closeServiceScope = Effect.fn("EnvironmentRegistry.closeServiceScope")(function* (
    environmentId: EnvironmentId,
  ) {
    const current = yield* SubscriptionRef.get(serviceScopes);
    const lease = current.get(environmentId);
    if (lease === undefined) {
      return;
    }
    const next = new Map(current);
    next.delete(environmentId);
    yield* SubscriptionRef.set(serviceScopes, next);
    yield* Scope.close(lease.scope, Exit.void);
  });

  const rememberConnectedRoute = Effect.fn("EnvironmentRegistry.rememberConnectedRoute")(function* (
    environmentId: EnvironmentId,
    routeId: string,
  ) {
    if ((yield* Ref.get(platformEnvironmentIds)).has(environmentId)) return;
    if ((yield* Ref.get(lastConnectedRoutes)).get(environmentId) === routeId) return;
    yield* Ref.update(lastConnectedRoutes, (current) =>
      new Map(current).set(environmentId, routeId),
    );
    yield* registrations.setLastConnectedRoute(environmentId, routeId).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Could not save the last connected route.", {
          environmentId,
          routeId,
          error,
        }),
      ),
    );
  });

  /** Unless it is one of the `kept` routes. */
  const forgetLastConnectedRoute = (
    environmentId: EnvironmentId,
    kept: ReadonlyArray<ConnectionRoute> = [],
  ) =>
    Ref.update(lastConnectedRoutes, (current) => {
      const remembered = current.get(environmentId);
      if (
        remembered === undefined ||
        kept.some((route) => connectionRouteId(route.target) === remembered)
      ) {
        return current;
      }
      const next = new Map(current);
      next.delete(environmentId);
      return next;
    });

  const createServiceScope = Effect.fn("EnvironmentRegistry.createServiceScope")(
    (entry: ConnectionCatalogEntry) =>
      Effect.uninterruptible(
        Effect.gen(function* () {
          const environmentId = entry.target.environmentId;
          const scope = yield* Scope.fork(registryScope);
          const initialPreferredRouteId = Option.fromUndefinedOr(
            (yield* Ref.get(lastConnectedRoutes)).get(environmentId),
          );
          const supervisor = yield* EnvironmentSupervisor.make(entry, {
            // Seed the intent to avoid publishing a false switched-off state
            // before an enabled, compatible environment starts connecting.
            initiallyDesired: entry.enabled && entry.unsupportedReason === undefined,
            initialPreferredRouteId,
            learnRoutes: (input) => learnRoutes({ environmentId, ...input }),
            followLabel: (label) => followServerLabel(environmentId, label),
            // A route change closes this scope under the same lock, which drops a save still waiting.
            rememberConnectedRoute: (routeId) =>
              withLeaseLock(environmentId, rememberConnectedRoute(environmentId, routeId)),
          }).pipe(
            Effect.provideService(Connectivity.Connectivity, connectivity),
            Effect.provideService(ConnectionDriver.ConnectionDriver, driver),
            Effect.provideService(ConnectionWakeups.ConnectionWakeups, wakeups),
            Scope.provide(scope),
            Effect.onError(() => Scope.close(scope, Exit.void)),
          );
          yield* SubscriptionRef.update(serviceScopes, (current) => {
            const next = new Map(current);
            next.set(environmentId, { entry, supervisor, scope });
            return next;
          });
          yield* SubscriptionRef.changes(supervisor.state).pipe(
            Stream.runForEach((state) =>
              state.phase === "blocked" && state.lastFailure?.reason === "unsupported"
                ? setCompatibility(environmentId, state.lastFailure)
                : Effect.void,
            ),
            Effect.forkIn(scope),
          );
          return supervisor;
        }),
      ),
  );

  const acquireSupervisor = Effect.fn("EnvironmentRegistry.acquireSupervisor", {
    attributes: routineSpan,
  })(function* (environmentId: EnvironmentId) {
    return yield* withLeaseLock(
      environmentId,
      Effect.gen(function* () {
        const entry = yield* getEntry(environmentId);
        const existing = (yield* SubscriptionRef.get(serviceScopes)).get(environmentId);
        if (existing !== undefined) {
          if (Equal.equals(existing.entry, entry)) {
            return existing.supervisor;
          }
          yield* closeServiceScope(environmentId);
        }
        return yield* createServiceScope(entry);
      }),
    );
  });

  const run: EnvironmentRegistry["Service"]["run"] = Effect.fn("EnvironmentRegistry.run")(
    function* <A, E, R>(environmentId: EnvironmentId, effect: Effect.Effect<A, E, R>) {
      const supervisor = yield* acquireSupervisor(environmentId);
      return yield* Effect.provideService(
        effect,
        EnvironmentSupervisor.EnvironmentSupervisor,
        supervisor,
      );
    },
  );

  const runStream: EnvironmentRegistry["Service"]["runStream"] = <A, E, R>(
    environmentId: EnvironmentId,
    stream: Stream.Stream<A, E, R>,
  ) =>
    Stream.unwrap(
      acquireSupervisor(environmentId).pipe(
        Effect.map((supervisor) =>
          Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        ),
      ),
    );

  const followStream: EnvironmentRegistry["Service"]["followStream"] = <A, E, R>(
    environmentId: EnvironmentId,
    stream: Stream.Stream<A, E, R>,
    options?: {
      readonly onRemoved?: Stream.Stream<
        A,
        E,
        Exclude<R, EnvironmentSupervisor.EnvironmentSupervisor>
      >;
    },
  ) =>
    Stream.suspend(() => {
      // Only removal resets; a replacement supervisor for the same environment keeps cached state.
      // Stays set until `onRemoved` finishes so a rapid re-add that interrupts a pending reset
      // still runs `onRemoved` before starting the replacement supervisor's stream.
      let hadSupervisor = false;
      let needsReset = false;
      return Stream.concat(
        Stream.fromEffect(SubscriptionRef.get(entries)),
        SubscriptionRef.changes(entries),
      ).pipe(
        Stream.map((current) => Option.fromUndefinedOr(current.get(environmentId))),
        Stream.changesWith(
          (previous, current) => Option.getOrNull(previous) === Option.getOrNull(current),
        ),
        Stream.mapEffect(
          Option.match({
            onNone: () => Effect.succeedNone,
            onSome: () => Effect.option(acquireSupervisor(environmentId)),
          }),
        ),
        Stream.changesWith(
          (previous, current) => Option.getOrNull(previous) === Option.getOrNull(current),
        ),
        Stream.switchMap((current) => {
          if (hadSupervisor && Option.isNone(current)) needsReset = true;
          hadSupervisor = Option.isSome(current);
          const reset =
            needsReset && options?.onRemoved !== undefined
              ? Stream.concat(
                  options.onRemoved,
                  Stream.drain(
                    Stream.fromEffect(
                      Effect.sync(() => {
                        needsReset = false;
                      }),
                    ),
                  ),
                )
              : Stream.empty;
          return Option.match(current, {
            onNone: () => reset,
            onSome: (supervisor) =>
              Stream.concat(
                reset,
                Stream.provideService(
                  stream,
                  EnvironmentSupervisor.EnvironmentSupervisor,
                  supervisor,
                ),
              ),
          });
        }),
      );
    });

  const start = Effect.gen(function* () {
    if (yield* Ref.getAndSet(started, true)) {
      return;
    }
    yield* Effect.forEach(
      persistedRoutesByEnvironment.keys(),
      (environmentId) =>
        acquireSupervisor(environmentId).pipe(
          Effect.catchTags({ EnvironmentNotRegisteredError: () => Effect.void }),
        ),
      {
        concurrency: "unbounded",
        discard: true,
      },
    );
  }).pipe(Effect.withSpan("EnvironmentRegistry.start"));

  const installEntryLocked = Effect.fn("EnvironmentRegistry.installEntryLocked")(function* (
    entry: ConnectionCatalogEntry,
    options?: { readonly retainEquivalentRuntime?: boolean },
  ) {
    const target = entry.target;
    const previous = (yield* SubscriptionRef.get(entries)).get(target.environmentId);
    const existingScope = (yield* SubscriptionRef.get(serviceScopes)).get(target.environmentId);
    if (
      options?.retainEquivalentRuntime === true &&
      previous !== undefined &&
      Equal.equals(previous, entry) &&
      existingScope !== undefined &&
      Equal.equals(existingScope.entry, entry)
    ) {
      return;
    }

    yield* closeServiceScope(target.environmentId);
    yield* SubscriptionRef.update(entries, (current) => {
      const next = new Map(current);
      next.set(target.environmentId, entry);
      return next;
    });
    yield* createServiceScope(entry);
  });

  const persistedRoutes = (entry: ConnectionCatalogEntry) =>
    connectionRoutes(entry).map((route) => route.target as PersistedConnectionTarget);

  /**
   * Pull request routing trust and an unsupported verdict both belong to the saved addresses: a changed set may
   * reach a different server, so both are dropped and the next connection decides.
   */
  const withRoutes = (previous: ConnectionCatalogEntry, routes: ReadonlyArray<ConnectionRoute>) => {
    const next = withRelayOrigin(entryWithRoutes(previous, routes));
    if (pullRequestRoutingConnectionKey(previous) === pullRequestRoutingConnectionKey(next)) {
      return { entry: next, addressesChanged: false };
    }
    const { unsupportedReason: _reason, serverUpdateRequired: _update, ...rest } = next;
    return { entry: rest, addressesChanged: true };
  };

  const assertKnownAddress = Effect.fn("EnvironmentRegistry.assertKnownAddress")(function* (
    route: ConnectionRoute,
  ) {
    const environmentId = route.target.environmentId;
    if ((yield* Ref.get(platformEnvironmentIds)).has(environmentId)) return;
    const saved = (yield* SubscriptionRef.get(entries)).get(environmentId);
    if (
      saved !== undefined &&
      findRouteToSameAddress(connectionRoutes(saved), route) === undefined
    ) {
      return yield* new ConnectionBlockedError({
        reason: "configuration",
        ...translatableDetail(
          msg`That address claims to be ${{ host: saved.target.label }}, which is already saved. Add it as a route from that environment's settings instead.`,
        ),
      });
    }
  });

  // A sign-out cleanup waits for an adoption save in flight, then ends that listing's generation.
  const relayGeneration = yield* Ref.make(0);
  const relayAdoptionLock = yield* Semaphore.make(1);

  const readStoredEntry = Effect.fn("EnvironmentRegistry.readStoredEntry")(function* (
    environmentId: EnvironmentId,
  ) {
    const targets = (yield* storage.list).filter(
      (target) => target.environmentId === environmentId,
    );
    if (targets.length === 0) return;
    return yield* loadEntry(targets, {
      enabled: !(yield* storage.listDisabled).includes(environmentId),
      pinned: (yield* storage.listPinned).includes(environmentId),
    }).pipe(
      Effect.mapError(
        (error) =>
          new Persistence.ConnectionPersistenceError({
            operation: "register-connection",
            ...messageFromError(error),
          }),
      ),
    );
  });

  const changedDuringCleanup = () =>
    new Persistence.ConnectionPersistenceError({
      operation: "remove-connection",
      ...translatableMessage(msg("The saved connection changed during relay cleanup.")),
    });

  // Another window may have replaced a deferred machine's routes. On sign-out,
  // the new account routes must go too, before any supervisor can use them.
  const restoreStoredLocked = Effect.fn("EnvironmentRegistry.restoreStoredLocked")(function* (
    environmentId: EnvironmentId,
    reason: "registration" | "pairing" | "sign-out" | "unlisted",
  ) {
    const deferred = deferredDrops.has(environmentId);
    if (reason !== "registration" && !deferred) return;
    const platform = (yield* Ref.get(platformEnvironmentIds)).has(environmentId)
      ? (yield* SubscriptionRef.get(entries)).get(environmentId)
      : undefined;
    if (platform && reason !== "sign-out") return;

    const needsDrop = (entry: ConnectionCatalogEntry) => {
      const routes = connectionRoutes(entry);
      return reason === "sign-out"
        ? routesAfterSignOut(routes).length !== routes.length
        : routes.some(({ target }) => fromOtherRelay(target));
    };
    // Unlisting already read a replacement from a different relay under this lock.
    let entry = reason === "unlisted" ? undefined : yield* readStoredEntry(environmentId);
    if (reason === "unlisted" || (entry && needsDrop(entry))) {
      yield* dropAccountRoutes(
        environmentId,
        reason === "sign-out" ? "sign-out" : "relay-change",
        platform,
      );
      entry = yield* readStoredEntry(environmentId);
      if (entry && needsDrop(entry)) {
        return yield* changedDuringCleanup();
      }
    } else if (deferredDrops.get(environmentId) === "permission") {
      yield* revokeAccountPermission(environmentId, platform);
    }
    if (platform) {
      deferredDrops.delete(environmentId);
      return;
    }
    if (entry) {
      yield* Ref.update(persistedEnvironmentIds, (current) => new Set(current).add(environmentId));
      const pinned = entry.pinned;
      yield* Ref.update(pinnedEnvironmentIds, (current) => {
        const next = new Set(current);
        if (pinned) next.add(environmentId);
        else next.delete(environmentId);
        return next;
      });
      yield* installEntryLocked(entry);
    } else if (deferred) {
      yield* uninstallLocked(environmentId);
    }
    deferredDrops.delete(environmentId);
    return entry;
  });

  const checkPairingAddress = Effect.fn("EnvironmentRegistry.checkPairingAddress")(function* (
    route: ConnectionRoute,
  ) {
    // Resolve a hidden pairing before onboarding redeems a one-time code.
    const { environmentId } = route.target;
    if (deferredDrops.has(environmentId)) {
      yield* relayAdoptionLock.withPermits(1)(
        withLeaseLock(environmentId, restoreStoredLocked(environmentId, "pairing")),
      );
    }
    yield* assertKnownAddress(route);
  });

  const withRegistrationLock = Effect.fn("EnvironmentRegistry.withRegistrationLock", {
    attributes: routineSpan,
  })(function* <E>(
    environmentId: EnvironmentId,
    options: RegistrationOptions | undefined,
    save: Effect.Effect<boolean, E>,
  ) {
    if (options?.adopt === undefined && options?.directPairing === undefined) {
      // Unlisting can defer cleanup while this registration waits for the lease.
      // To restore a relay route, release the lease and take the sign-out lock first.
      const saved = yield* withLeaseLock(
        environmentId,
        Effect.suspend(() => (deferredDrops.has(environmentId) ? Effect.undefined : save)),
      );
      if (saved !== undefined) return saved;
    }
    return yield* relayAdoptionLock.withPermits(1)(withLeaseLock(environmentId, save));
  });

  const register = Effect.fn("EnvironmentRegistry.register")(function* (
    registration: ConnectionRegistration,
    options?: RegistrationOptions,
  ) {
    if (fromOtherRelay(registration.target)) return false;
    const registered = withRelayOrigin(connectionRegistrationCatalogEntry(registration));
    const environmentId = registered.target.environmentId;
    const incoming: ConnectionRoute = { target: registered.target, profile: registered.profile };
    // A registration's label is the name the server reported.
    const reported = registered.target.label;
    return yield* withRegistrationLock(
      environmentId,
      options,
      Effect.gen(function* () {
        if ((yield* Ref.get(platformEnvironmentIds)).has(environmentId)) {
          return false;
        }
        let previous = (yield* SubscriptionRef.get(entries)).get(environmentId);
        if (
          options?.adopt !== undefined &&
          (options.adopt !== (yield* Ref.get(relayGeneration)) ||
            previous !== undefined ||
            (yield* storage.listRemoved).includes(environmentId))
        ) {
          return false;
        }
        if (!previous && (options?.adopt !== undefined || deferredDrops.has(environmentId))) {
          previous = yield* restoreStoredLocked(environmentId, "registration");
        }
        if (options?.adopt !== undefined && previous) return true;
        if (options?.knownAddressOnly === true) {
          yield* assertKnownAddress(incoming);
        }
        const existing = previous === undefined ? [] : connectionRoutes(previous);
        const sameAddress = findRouteToSameAddress(existing, incoming);
        const pairing = options?.directPairing;
        if (pairing !== undefined) {
          if (pairing.generation !== (yield* Ref.get(relayGeneration))) return false;
          if (
            sameAddress === undefined ||
            connectionRouteId(sameAddress.target) !== pairing.routeId ||
            !isRelayLearnedRoute(sameAddress)
          ) {
            return yield* new ConnectionBlockedError({
              reason: "configuration",
              ...translatableDetail(msg("This route changed or was removed while pairing.")),
            });
          }
        }
        const pinned = (yield* Ref.get(pinnedEnvironmentIds)).has(environmentId);
        let entry: ConnectionCatalogEntry = pinned ? { ...registered, pinned: true } : registered;
        if (previous !== undefined) {
          const routes = existing.filter(
            (existing) =>
              existing !== sameAddress ||
              connectionRouteId(existing.target) === connectionRouteId(incoming.target),
          );
          const next = withRoutes(previous, upsertRoute(routes, incoming));
          if (next.addressesChanged) {
            yield* forgetRoutingTrust(environmentId, "register-connection");
          }
          entry = entryWithLabel(next.entry, reported);
        }
        yield* registrations.register(
          registration,
          persistedRoutes(entry),
          options?.sshTunnelClaim,
        );
        yield* Ref.update(persistedEnvironmentIds, (current) =>
          new Set(current).add(environmentId),
        );
        yield* forgetLastConnectedRoute(environmentId);
        yield* installEntryLocked(entry);
        return true;
      }),
    );
  });

  const replaceRoutesLocked = Effect.fn("EnvironmentRegistry.replaceRoutesLocked")(function* (
    previous: ConnectionCatalogEntry,
    routes: ReadonlyArray<ConnectionRoute>,
  ) {
    const environmentId = previous.target.environmentId;
    const next = withRoutes(previous, routes);
    if (next.addressesChanged) {
      yield* forgetRoutingTrust(environmentId, "set-connection-routes");
    }
    yield* registrations.setRoutes(environmentId, persistedRoutes(next.entry));
    yield* installEntryLocked(next.entry);
  });

  const userEntry = Effect.fn("EnvironmentRegistry.userEntry")(function* (
    environmentId: EnvironmentId,
  ) {
    if ((yield* Ref.get(platformEnvironmentIds)).has(environmentId)) {
      return yield* new PlatformEnvironmentRemovalError({ environmentId });
    }
    return yield* getEntry(environmentId);
  });

  // On restart cleanup runs before we know the local backend owns the pin.
  // Keep the id pending for sign-out in case another window saves an account route.
  const dropShadowedRelay = Effect.fn("EnvironmentRegistry.dropShadowedRelay")(function* (
    platform: ConnectionCatalogEntry,
    options?: { readonly replacingPermission: true },
  ) {
    const { environmentId } = platform.target;
    const stored = yield* storage.list;
    if (stored.some((target) => target.environmentId === environmentId && fromOtherRelay(target))) {
      yield* dropAccountRoutes(environmentId, "relay-change", platform);
    } else if (!options?.replacingPermission && deferredDrops.get(environmentId) === "permission") {
      yield* revokeAccountPermission(environmentId, platform);
    }
  });

  const installPlatformRegistration = Effect.fn("EnvironmentRegistry.installPlatformRegistration")(
    function* (registration: PlatformConnectionRegistration) {
      const registered = connectionRegistrationCatalogEntry(registration);
      const target = registered.target;
      return yield* withLeaseLock(
        target.environmentId,
        Effect.gen(function* () {
          let applied = true;
          const previous = (yield* SubscriptionRef.get(entries)).get(target.environmentId);
          // The live server name, once followed, outranks the label a refreshed registration
          // carries, so a credential renewal does not restart the connection over a label.
          const labelled =
            previous === undefined ||
            !(yield* Ref.get(platformEnvironmentIds)).has(target.environmentId)
              ? registered
              : entryWithLabel(registered, previous.target.label);
          const pinned = (yield* Ref.get(pinnedEnvironmentIds)).has(target.environmentId);
          const baseEntry: ConnectionCatalogEntry =
            previous?.unsupportedReason !== undefined &&
            pullRequestRoutingConnectionKey(previous) ===
              pullRequestRoutingConnectionKey(registered)
              ? { ...labelled, ...unsupportedState(previous) }
              : labelled;
          const entry: ConnectionCatalogEntry = pinned ? { ...baseEntry, pinned: true } : baseEntry;
          const persisted = (yield* Ref.get(persistedEnvironmentIds)).has(target.environmentId);
          if (
            persisted ||
            (previous !== undefined &&
              pullRequestRoutingConnectionKey(previous) !== pullRequestRoutingConnectionKey(entry))
          ) {
            const revoked = yield* pullRequestRoutingPermissions.forget(target.environmentId).pipe(
              Effect.tapError((error) =>
                Effect.logWarning(
                  "Could not clear pull request routing permission for a platform environment.",
                  {
                    environmentId: target.environmentId,
                    error,
                  },
                ),
              ),
              Effect.exit,
            );
            if (Exit.isFailure(revoked)) return false;
          }
          yield* Ref.update(platformEnvironmentIds, (current) => {
            const next = new Set(current);
            next.add(target.environmentId);
            return next;
          });

          // Secondary desktop-local backends (e.g. a parallel WSL backend) live
          // on their own loopback origin, so they authenticate with a bearer
          // token instead of the primary's same-origin cookie. Stash it where
          // the resolver's bearer broker looks it up.
          let bearerChanged = false;
          if (registration._tag === "BearerConnectionRegistration") {
            const stored = yield* credentials
              .get(registration.target.connectionId)
              .pipe(Effect.orElseSucceed(() => Option.none<ConnectionCredential>()));
            bearerChanged =
              Option.isSome(stored) && !Equal.equals(stored.value, registration.credential);
          }

          if (persisted || deferredDrops.has(target.environmentId)) {
            const removal = persisted
              ? registrations.remove(target.environmentId, { preservePin: true })
              : dropShadowedRelay(entry);
            const removed = yield* removal.pipe(
              Effect.as(true),
              Effect.catch((error) =>
                Effect.logWarning(
                  "Could not remove a persisted registration shadowed by a platform environment.",
                  {
                    environmentId: target.environmentId,
                    error,
                  },
                ).pipe(Effect.as(false)),
              ),
            );
            if (removed && persisted) {
              yield* Ref.update(persistedEnvironmentIds, (current) => {
                const next = new Set(current);
                next.delete(target.environmentId);
                return next;
              });
            }
            applied &&= removed;
          }

          let bearerReplaced = false;
          if (registration._tag === "BearerConnectionRegistration") {
            const written = yield* credentials
              .put(registration.target.connectionId, registration.credential)
              .pipe(
                Effect.as(true),
                Effect.catch((error) =>
                  Effect.logWarning("Could not store the platform bearer credential.", {
                    environmentId: target.environmentId,
                    error,
                  }).pipe(Effect.as(false)),
                ),
              );
            // Only a bearer that was actually stored can be retried with; a
            // failed write leaves the rejected one in place.
            bearerReplaced = written && bearerChanged;
            applied &&= written;
          }

          yield* installEntryLocked(entry, { retainEquivalentRuntime: true });

          if (
            bearerReplaced &&
            registration._tag === "BearerConnectionRegistration" &&
            registration.credential._tag === "BearerConnectionCredential"
          ) {
            const scope = (yield* SubscriptionRef.get(serviceScopes)).get(target.environmentId);
            if (scope !== undefined) {
              const state = yield* SubscriptionRef.get(scope.supervisor.state);
              if (
                state.phase === "connecting" ||
                state.phase === "backoff" ||
                (state.phase === "blocked" &&
                  state.lastFailure?._tag === "ConnectionBlockedError" &&
                  state.lastFailure.reason === "authentication")
              ) {
                yield* scope.supervisor.retryNow;
              } else if (state.phase === "connected") {
                const token = registration.credential.token;
                yield* SubscriptionRef.updateSome(scope.supervisor.prepared, (current) =>
                  Option.isSome(current) &&
                  current.value.target._tag === "BearerConnectionTarget" &&
                  credentialConnectionId(current.value.target.connectionId) ===
                    registration.target.connectionId &&
                  current.value.httpAuthorization?._tag === "Bearer" &&
                  current.value.httpAuthorization.token !== token
                    ? Option.some(
                        Option.some({
                          ...current.value,
                          httpAuthorization: { _tag: "Bearer", token },
                        }),
                      )
                    : Option.none(),
                );
              }
            }
          }
          return applied;
        }),
      );
    },
  );

  const clearData = (environmentId: EnvironmentId) =>
    Effect.all(
      [
        cache.clear(environmentId).pipe(
          Effect.catch((error) =>
            Effect.logWarning("Could not clear cached environment data after removal.", {
              environmentId,
              error,
            }),
          ),
        ),
        ownedDataCleanup.clear(environmentId),
      ],
      { concurrency: "unbounded", discard: true },
    );

  const removePlatformEnvironment = Effect.fn("EnvironmentRegistry.removePlatformEnvironment")(
    function* (environmentId: EnvironmentId) {
      return yield* withLeaseLock(
        environmentId,
        Effect.gen(function* () {
          const entry = (yield* SubscriptionRef.get(entries)).get(environmentId);
          const revoked = yield* pullRequestRoutingPermissions.forget(environmentId).pipe(
            Effect.tapError((error) =>
              Effect.logWarning(
                "Could not clear pull request routing permission after platform removal.",
                {
                  environmentId,
                  error,
                },
              ),
            ),
            Effect.exit,
          );
          if (Exit.isFailure(revoked)) return false;
          yield* Ref.update(platformEnvironmentIds, (current) => {
            const next = new Set(current);
            next.delete(environmentId);
            return next;
          });
          yield* closeServiceScope(environmentId);
          yield* SubscriptionRef.update(entries, (current) => {
            const next = new Map(current);
            next.delete(environmentId);
            return next;
          });
          if (entry !== undefined && entry.target._tag === "BearerConnectionTarget") {
            yield* credentials.remove(entry.target.connectionId).pipe(
              Effect.catch((error) =>
                Effect.logWarning("Could not clear the platform bearer credential.", {
                  environmentId,
                  error,
                }),
              ),
            );
          }
          yield* clearData(environmentId);
          return true;
        }),
      );
    },
  );

  /** Succeeds with `false` when a best-effort write failed, so an identical repeat retries it. */
  const applyPlatformRegistrations = Effect.fn("EnvironmentRegistry.reconcilePlatform")(function* (
    platformRegistrations: ReadonlyArray<PlatformConnectionRegistration>,
  ) {
    const desiredIds = new Set(
      platformRegistrations.map((registration) => registration.target.environmentId),
    );
    const currentPlatformIds = yield* Ref.get(platformEnvironmentIds);
    const removed = yield* Effect.forEach(currentPlatformIds, (environmentId) =>
      desiredIds.has(environmentId)
        ? Effect.succeed(true)
        : removePlatformEnvironment(environmentId),
    );
    const installed = yield* Effect.forEach(platformRegistrations, installPlatformRegistration);
    return [...removed, ...installed].every(Boolean);
  });

  const reconcileLock = yield* Semaphore.make(1);
  let appliedPlatformRegistrations: ReadonlyArray<PlatformConnectionRegistration> | undefined;
  // Untraced: platforms repeat unchanged registrations every few seconds, and a
  // span per poll would make idle clients export traces continuously.
  const reconcilePlatform = Effect.fnUntraced(function* (
    platformRegistrations: ReadonlyArray<PlatformConnectionRegistration>,
  ) {
    if (Equal.equals(appliedPlatformRegistrations, platformRegistrations)) return;
    appliedPlatformRegistrations = undefined;
    if (yield* applyPlatformRegistrations(platformRegistrations)) {
      appliedPlatformRegistrations = platformRegistrations;
    }
  }, reconcileLock.withPermits(1));

  /** Stops holding an environment that has no saved route left. Callers hold its lease lock. */
  const uninstallLocked = Effect.fn("EnvironmentRegistry.uninstallLocked")(function* (
    environmentId: EnvironmentId,
  ) {
    yield* Ref.update(persistedEnvironmentIds, (current) => {
      const next = new Set(current);
      next.delete(environmentId);
      return next;
    });
    yield* Ref.update(pinnedEnvironmentIds, (current) => {
      if (!current.has(environmentId)) return current;
      const next = new Set(current);
      next.delete(environmentId);
      return next;
    });
    yield* forgetLastConnectedRoute(environmentId);
    yield* SubscriptionRef.update(entries, (current) => {
      const next = new Map(current);
      next.delete(environmentId);
      return next;
    });
    yield* closeServiceScope(environmentId);
  });

  /** Callers hold its lease lock. */
  const removeLocked = Effect.fn("EnvironmentRegistry.removeLocked")(function* (
    environmentId: EnvironmentId,
  ) {
    if ((yield* Ref.get(platformEnvironmentIds)).has(environmentId)) {
      return yield* new PlatformEnvironmentRemovalError({
        environmentId,
      });
    }
    const entry = yield* getEntry(environmentId);

    yield* pullRequestRoutingPermissions.forget(environmentId);
    yield* registrations.remove(environmentId);
    yield* uninstallLocked(environmentId);
    yield* clearData(environmentId);

    for (const route of connectionRoutes(entry)) {
      const profile = Option.getOrNull(route.profile);
      if (profile !== null && isSshConnectionProfile(profile)) {
        yield* disconnectSsh(environmentId, profile);
      }
    }
  });

  const remove = Effect.fn("EnvironmentRegistry.remove")(function* (environmentId: EnvironmentId) {
    return yield* withLeaseLock(environmentId, removeLocked(environmentId));
  });

  const disconnectSsh = (environmentId: EnvironmentId, profile: SshConnectionProfile) =>
    ssh.disconnect(profile.target).pipe(
      Effect.tapError((error) =>
        Effect.logWarning("Could not disconnect the managed SSH environment.", {
          environmentId,
          error,
        }),
      ),
      Effect.ignore,
    );

  // Plain HTTP routes are unusable from an HTTPS page, which blocks mixed content.
  const allowInsecureRoutes =
    typeof globalThis.location === "undefined" || globalThis.location.protocol !== "https:";

  /**
   * Learned routes reuse the active route's credential, so they do not revoke pull request routing
   * trust the way a newly paired address does.
   */
  const learnRoutes = Effect.fn("EnvironmentRegistry.learnRoutes")(function* (input: {
    readonly environmentId: EnvironmentId;
    readonly activeRoute: ConnectionRoute;
    readonly reported: ReadonlyArray<ReportedEndpoint>;
  }) {
    // Keep lock acquisition interruptible. Once locked, publish the result of a
    // catalog write even if the session closes while desktop IPC is pending.
    return yield* withLeaseLock(
      input.environmentId,
      Effect.gen(function* () {
        if ((yield* Ref.get(platformEnvironmentIds)).has(input.environmentId)) {
          return Option.none<ConnectionCatalogEntry>();
        }
        const entry = (yield* SubscriptionRef.get(entries)).get(input.environmentId);
        if (entry === undefined) return Option.none<ConnectionCatalogEntry>();
        // A report can arrive after T3 Connect was dropped, and nothing learned over it may return.
        const { activeRoute } = input;
        if (
          (activeRoute.target._tag === "RelayConnectionTarget" ||
            isRelayLearnedRoute(activeRoute)) &&
          !hasRelayRoute(entry)
        ) {
          return Option.none<ConnectionCatalogEntry>();
        }
        const routes = mergeLearnedRoutes({
          entry,
          activeRoute,
          reported: input.reported,
          allowInsecure: allowInsecureRoutes,
        });
        if (routes === null) return Option.none<ConnectionCatalogEntry>();
        const next = entryWithRoutes(entry, routes);
        const previousProfiles = new Map(
          connectionRoutes(entry).map((route) => [
            connectionRouteId(route.target),
            Option.getOrNull(route.profile),
          ]),
        );
        for (const route of routes) {
          const profile = Option.getOrNull(route.profile);
          if (
            profile === null ||
            previousProfiles.get(connectionRouteId(route.target)) === profile
          ) {
            continue;
          }
          yield* profiles.put(profile);
        }
        yield* registrations.setRoutes(input.environmentId, persistedRoutes(next));
        const lease = (yield* SubscriptionRef.get(serviceScopes)).get(input.environmentId);
        if (lease !== undefined) {
          yield* lease.supervisor.updateEntry?.(next) ?? Effect.void;
          yield* SubscriptionRef.update(serviceScopes, (current) =>
            new Map(current).set(input.environmentId, { ...lease, entry: next }),
          );
        }
        yield* SubscriptionRef.update(entries, (current) =>
          new Map(current).set(input.environmentId, next),
        );
        return Option.some(next);
      }).pipe(Effect.uninterruptible),
    ).pipe(
      Effect.tapError((error) =>
        Effect.logWarning("Could not save routes learned from the environment.", {
          environmentId: input.environmentId,
          error,
        }),
      ),
    );
  });

  const removeRoute = Effect.fn("EnvironmentRegistry.removeRoute")(function* (
    environmentId: EnvironmentId,
    routeId: string,
  ) {
    // One lock for the whole decision: a route registered between "this was
    // the last route" and the removal must not be deleted with it.
    yield* withLeaseLock(
      environmentId,
      Effect.gen(function* () {
        const entry = yield* userEntry(environmentId);
        const routes = connectionRoutes(entry);
        const route = routes.find((candidate) => connectionRouteId(candidate.target) === routeId);
        if (route === undefined) return;
        const remaining = routesAfterRemoving(routes, routeId);
        if (remaining.length === 0) return yield* removeLocked(environmentId);
        yield* forgetLastConnectedRoute(environmentId, remaining);
        yield* replaceRoutesLocked(entry, remaining);
        const profile = Option.getOrNull(route.profile);
        if (profile !== null && isSshConnectionProfile(profile)) {
          yield* disconnectSsh(environmentId, profile);
        }
      }),
    );
  });

  const dropConnectRoutes = Effect.fn("EnvironmentRegistry.dropConnectRoutes")(function* (
    environmentId: EnvironmentId,
  ) {
    const entry = yield* userEntry(environmentId);
    // Ordinary unlisting keeps code pairings. Don't strip another relay's marker
    // before migration can remove the pairings issued by that account.
    yield* registrations.remove(environmentId, {
      connectOnly: true,
      onlyIfRoutesMatch: (routes) => !hasOtherRelay(routes),
    });
    const saved = (yield* storage.list).filter((target) => target.environmentId === environmentId);
    if (hasOtherRelay(saved)) {
      deferredDrops.set(environmentId, "permission");
      yield* uninstallLocked(environmentId);
      yield* restoreStoredLocked(environmentId, "unlisted");
      return;
    }
    const kept = yield* Effect.forEach(saved, loadRoute);
    const next = kept.length === 0 ? null : withRoutes(entry, kept);
    if (next?.addressesChanged !== false) {
      yield* forgetRoutingTrust(environmentId, "set-connection-routes");
    }
    if (next === null) return yield* uninstallLocked(environmentId);
    yield* forgetLastConnectedRoute(environmentId, kept);
    yield* installEntryLocked(next.entry);
  });

  const dropUnlisted: EnvironmentRegistry["Service"]["dropUnlisted"] = Effect.fn(
    "EnvironmentRegistry.dropUnlisted",
  )(
    function* (listed, options) {
      if (options.adopt !== (yield* Ref.get(relayGeneration))) return;
      for (const [environmentId, entry] of yield* SubscriptionRef.get(entries)) {
        if (listed.has(environmentId) || !hasRelayRoute(entry)) continue;
        yield* withLeaseLock(environmentId, dropConnectRoutes(environmentId)).pipe(
          Effect.catch((error) =>
            Effect.logWarning("Could not drop a machine T3 Connect no longer lists.", {
              environmentId,
              error,
            }),
          ),
        );
      }
    },
    (drop) => relayAdoptionLock.withPermits(1)(drop),
  );

  const reorderRoutes = Effect.fn("EnvironmentRegistry.reorderRoutes")(function* (
    environmentId: EnvironmentId,
    routeIds: ReadonlyArray<string>,
  ) {
    yield* withLeaseLock(
      environmentId,
      Effect.gen(function* () {
        const entry = yield* userEntry(environmentId);
        const routes = connectionRoutes(entry);
        const byId = new Map(routes.map((route) => [connectionRouteId(route.target), route]));
        const reordered = routeIds.flatMap((id) => byId.get(id) ?? []);
        if (reordered.length !== routes.length || new Set(routeIds).size !== routes.length) {
          return yield* new ConnectionBlockedError({
            reason: "configuration",
            ...translatableDetail(msg("The route order must list every saved route once.")),
          });
        }
        if (reordered.every((route, index) => route === routes[index])) return;
        yield* forgetLastConnectedRoute(environmentId);
        yield* registrations.setLastConnectedRoute(environmentId, null);
        yield* replaceRoutesLocked(entry, reordered);
      }),
    );
  });

  const followServerLabel = Effect.fn("EnvironmentRegistry.followServerLabel")(function* (
    environmentId: EnvironmentId,
    reported: string,
  ) {
    return yield* withLeaseLock(
      environmentId,
      Effect.gen(function* () {
        const entry = (yield* SubscriptionRef.get(entries)).get(environmentId);
        if (entry === undefined) return Option.none<ConnectionCatalogEntry>();
        const routes = routesWithLabel(connectionRoutes(entry), reported);
        if (routes === null) return Option.none<ConnectionCatalogEntry>();
        const next = entryWithRoutes(entry, routes);
        if (!(yield* Ref.get(platformEnvironmentIds)).has(environmentId)) {
          yield* registrations.setRoutes(environmentId, persistedRoutes(next));
        }
        // The live service keeps running: only the labels changed.
        const lease = (yield* SubscriptionRef.get(serviceScopes)).get(environmentId);
        if (lease !== undefined) {
          yield* SubscriptionRef.update(serviceScopes, (current) =>
            new Map(current).set(environmentId, { ...lease, entry: next }),
          );
        }
        yield* SubscriptionRef.update(entries, (current) =>
          new Map(current).set(environmentId, next),
        );
        return Option.some(next);
      }).pipe(Effect.uninterruptible),
    );
  });

  const unlisted = Effect.gen(function* () {
    // The machine this app runs on can be one of them, and keeps its data.
    const current = yield* SubscriptionRef.get(entries);
    return (yield* storage.listUnlisted).filter((environmentId) => !current.has(environmentId));
  });

  const removeRelayEnvironments = Effect.fn("EnvironmentRegistry.removeRelayEnvironments")(
    function* () {
      yield* Ref.update(relayGeneration, (current) => current + 1);
      const relayEnvironmentIds = [...(yield* SubscriptionRef.get(entries)).values()]
        .filter((entry) => {
          const routes = connectionRoutes(entry);
          return routesAfterSignOut(routes).length !== routes.length;
        })
        .map((entry) => entry.target.environmentId);

      yield* Effect.forEach(
        relayEnvironmentIds,
        (environmentId) =>
          withLeaseLock(
            environmentId,
            Effect.gen(function* () {
              const entry = yield* userEntry(environmentId);
              const remaining = routesAfterSignOut(connectionRoutes(entry));
              if (remaining.length === 0) return yield* removeLocked(environmentId);
              yield* replaceRoutesLocked(entry, remaining);
            }),
          ).pipe(Effect.catchTags({ EnvironmentNotRegisteredError: () => Effect.void })),
        {
          concurrency: "unbounded",
          discard: true,
        },
      );
      for (const environmentId of deferredDrops.keys()) {
        yield* withLeaseLock(environmentId, restoreStoredLocked(environmentId, "sign-out"));
      }
      yield* Effect.forEach(
        yield* unlisted,
        (environmentId) =>
          withLeaseLock(
            environmentId,
            // One added again while this waited for its lock is in use.
            Effect.flatMap(SubscriptionRef.get(entries), (current) =>
              current.has(environmentId) ? Effect.void : clearData(environmentId),
            ),
          ),
        { concurrency: "unbounded", discard: true },
      );
      // The next sign-in adds every account environment again, removed ones included.
      if ((yield* storage.listRemoved).length + (yield* storage.listUnlisted).length > 0) {
        yield* registrations.forgetRemoved;
      }
    },
    (cleanup) => relayAdoptionLock.withPermits(1)(cleanup),
  );

  const retryNow = (environmentId: EnvironmentId) =>
    acquireSupervisor(environmentId).pipe(
      Effect.flatMap((supervisor) => supervisor.retryNow),
      Effect.catchTags({ EnvironmentNotRegisteredError: () => Effect.void }),
      Effect.withSpan("EnvironmentRegistry.retryNow"),
    );
  const setEnabled = Effect.fn("EnvironmentRegistry.setEnabled")(function* (
    environmentId: EnvironmentId,
    enabled: boolean,
  ) {
    yield* withLeaseLock(
      environmentId,
      Effect.gen(function* () {
        const entry = yield* getEntry(environmentId);
        const retryUnsupported = enabled && entry.unsupportedReason !== undefined;
        if (retryUnsupported && !hasSavedBearerRoute(entry)) {
          return yield* new ConnectionBlockedError({
            reason: "unsupported",
            detail: entry.unsupportedReason,
          });
        }
        if (entry.enabled === enabled && !retryUnsupported) {
          return;
        }
        if (!(yield* Ref.get(platformEnvironmentIds)).has(environmentId)) {
          yield* registrations.setEnabled(environmentId, enabled);
        }
        // A cached rejection can outlive a server update.
        const { unsupportedReason: _reason, serverUpdateRequired: _update, ...rest } = entry;
        const next: ConnectionCatalogEntry = { ...(retryUnsupported ? rest : entry), enabled };
        // Update the lease in place so the supervisor keeps its generation and
        // durable streams; `installEntryLocked` would tear it down instead.
        const lease = (yield* SubscriptionRef.get(serviceScopes)).get(environmentId);
        if (lease !== undefined) {
          yield* SubscriptionRef.update(serviceScopes, (current) => {
            const nextScopes = new Map(current);
            nextScopes.set(environmentId, { ...lease, entry: next });
            return nextScopes;
          });
        }
        yield* SubscriptionRef.update(entries, (current) => {
          const nextEntries = new Map(current);
          nextEntries.set(environmentId, next);
          return nextEntries;
        });
        if (lease !== undefined) {
          yield* enabled ? lease.supervisor.connect : lease.supervisor.disconnect;
        } else if (enabled) {
          yield* createServiceScope(next);
        }
        // The supervisor only owns the RPC session. A managed SSH backend and
        // its tunnel outlive it, so switching off tears those down as well.
        if (!enabled) {
          for (const route of connectionRoutes(entry)) {
            const profile = Option.getOrNull(route.profile);
            if (profile !== null && isSshConnectionProfile(profile)) {
              yield* disconnectSsh(environmentId, profile);
            }
          }
        }
      }),
    );
  });

  const setPullRequestRoutingPermission = Effect.fn(
    "EnvironmentRegistry.setPullRequestRoutingPermission",
  )(function* (environmentId: EnvironmentId, permission: PullRequestRoutingPermission) {
    const entry = yield* getEntry(environmentId);
    // A failed catalog write must never prevent revocation.
    if (permission === "off" || !deferredDrops.has(environmentId)) {
      yield* pullRequestRoutingPermissions.set(entry, permission);
      if (permission === "off" && deferredDrops.get(environmentId) === "permission") {
        deferredDrops.set(environmentId, "routes");
      }
      return;
    }
    yield* withLeaseLock(
      environmentId,
      Effect.gen(function* () {
        const current = yield* getEntry(environmentId);
        if (pullRequestRoutingConnectionKey(current) !== pullRequestRoutingConnectionKey(entry)) {
          return yield* changedDuringCleanup();
        }
        if (deferredDrops.has(environmentId)) {
          yield* dropShadowedRelay(current, { replacingPermission: true });
        }
        // Setting the new grant replaces any old one in a single write.
        yield* pullRequestRoutingPermissions.set(current, permission);
        if (deferredDrops.get(environmentId) === "permission") {
          deferredDrops.set(environmentId, "routes");
        }
      }),
    );
  });

  const setPinned = Effect.fn("EnvironmentRegistry.setPinned")(function* (
    environmentId: EnvironmentId,
    pinned: boolean,
  ) {
    yield* withLeaseLock(
      environmentId,
      Effect.gen(function* () {
        const entry = yield* getEntry(environmentId);
        if ((entry.pinned === true) === pinned) {
          return;
        }
        // Storage may still have been unavailable when the local backend appeared.
        if (pinned && deferredDrops.has(environmentId)) yield* dropShadowedRelay(entry);
        yield* registrations.setPinned(environmentId, pinned);
        yield* Ref.update(pinnedEnvironmentIds, (current) => {
          const next = new Set(current);
          if (pinned) next.add(environmentId);
          else next.delete(environmentId);
          return next;
        });
        const { pinned: _previousPinned, ...rest } = entry;
        const next: ConnectionCatalogEntry = pinned ? { ...rest, pinned: true } : rest;
        const lease = (yield* SubscriptionRef.get(serviceScopes)).get(environmentId);
        if (lease !== undefined) {
          yield* SubscriptionRef.update(serviceScopes, (current) => {
            const nextScopes = new Map(current);
            nextScopes.set(environmentId, { ...lease, entry: next });
            return nextScopes;
          });
        }
        yield* SubscriptionRef.update(entries, (current) => {
          const nextEntries = new Map(current);
          nextEntries.set(environmentId, next);
          return nextEntries;
        });
      }).pipe(Effect.uninterruptible),
    );
  });

  const state = Effect.fn("EnvironmentRegistry.state")(function* (environmentId: EnvironmentId) {
    const supervisor = yield* acquireSupervisor(environmentId);
    return yield* SubscriptionRef.get(supervisor.state);
  });
  const stateChanges = (environmentId: EnvironmentId) =>
    followStream(
      environmentId,
      Stream.unwrap(
        EnvironmentSupervisor.EnvironmentSupervisor.pipe(
          Effect.map((supervisor) => SubscriptionRef.changes(supervisor.state)),
        ),
      ),
    );

  yield* Effect.addFinalizer(() =>
    SubscriptionRef.get(serviceScopes).pipe(
      Effect.flatMap((current) =>
        Effect.forEach(current.values(), (lease) => Scope.close(lease.scope, Exit.void), {
          concurrency: "unbounded",
          discard: true,
        }),
      ),
    ),
  );
  // Mobile reports the status again on every foreground, mostly unchanged.
  yield* connectivity.changes.pipe(
    Stream.runForEach((status) =>
      SubscriptionRef.updateSome(networkStatus, (current) =>
        current === status ? Option.none() : Option.some(status),
      ),
    ),
    Effect.forkScoped,
  );

  const setCompatibility: EnvironmentRegistry["Service"]["setCompatibility"] = Effect.fn(
    "EnvironmentRegistry.setCompatibility",
  )(function* (environmentId, error, options) {
    yield* withLeaseLock(
      environmentId,
      Effect.gen(function* () {
        const entry = (yield* SubscriptionRef.get(entries)).get(environmentId);
        if (
          entry === undefined ||
          (options?.restart !== true &&
            entry.unsupportedReason === (error?.message ?? undefined) &&
            entry.serverUpdateRequired === (error?.serverUpdateRequired ?? undefined))
        )
          return;
        const {
          unsupportedReason: _previousReason,
          serverUpdateRequired: _previousUpdateRequired,
          ...rest
        } = entry;
        // Compatibility pauses connections without changing the user's saved on/off choice.
        const next: ConnectionCatalogEntry =
          error === null
            ? rest
            : {
                ...rest,
                unsupportedReason: error.message,
                ...(error.serverUpdateRequired === true ? { serverUpdateRequired: true } : {}),
              };
        if (options?.restart === true) return yield* installEntryLocked(next);
        const lease = (yield* SubscriptionRef.get(serviceScopes)).get(environmentId);
        if (lease !== undefined) {
          yield* SubscriptionRef.update(serviceScopes, (current) =>
            new Map(current).set(environmentId, { ...lease, entry: next }),
          );
          if (error !== null) yield* lease.supervisor.disconnect;
          else if (next.enabled) yield* lease.supervisor.connect;
        }
        yield* SubscriptionRef.update(entries, (current) =>
          new Map(current).set(environmentId, next),
        );
      }),
    );
  });

  return EnvironmentRegistry.of({
    entries,
    networkStatus,
    start,
    register,
    relayGeneration: Ref.get(relayGeneration),
    assertKnownAddress: checkPairingAddress,
    reconcilePlatform,
    remove,
    removeRoute,
    reorderRoutes,
    followServerLabel,
    dropUnlisted,
    unlisted,
    removeRelayEnvironments,
    retryNow,
    setEnabled,
    setPullRequestRoutingPermission,
    setPinned,
    setCompatibility,
    state,
    stateChanges,
    run,
    runStream,
    followStream,
  });
});

export const layer = Layer.effect(EnvironmentRegistry, make);
