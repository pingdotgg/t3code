import {
  type DesktopSshEnvironmentTarget,
  EnvironmentId,
  type OrchestrationV2ShellSnapshot,
  ORCHESTRATION_PROTOCOL_VERSION,
  type ExecutionEnvironmentDescriptor,
  type ServerConfig,
  type ServerConfigStreamEvent,
} from "@t2code/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Scheduler from "effect/Scheduler";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Tracer from "effect/Tracer";
import * as TestClock from "effect/testing/TestClock";
import * as ClientCapabilities from "../platform/capabilities.ts";
import * as TokenStore from "../authorization/tokenStore.ts";
import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  BearerConnectionRegistration,
  type ConnectionCatalogEntry,
  type ConnectionRegistration,
  type ConnectionRoute,
  PrimaryConnectionRegistration,
  RelayConnectionRegistration,
  SshConnectionProfile,
  SshConnectionRegistration,
  type ConnectionCredential,
  type ConnectionProfile,
} from "./catalog.ts";
import * as Connectivity from "./connectivity.ts";
import * as ConnectionCredentialStore from "./credentialStore.ts";
import * as ConnectionDriver from "./driver.ts";
import type { RouteCheck } from "./driver.ts";
import {
  connectionRouteId,
  connectionRouteKind,
  connectionRoutes,
  isRelayLearnedRoute,
} from "./routes.ts";
import {
  ConnectionTransientError,
  ConnectionBlockedError,
  BearerConnectionTarget,
  PrimaryConnectionTarget,
  RelayConnectionTarget,
  SshConnectionTarget,
  type ConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "./model.ts";
import * as Persistence from "../platform/persistence.ts";
import * as ConnectionProfileStore from "./profileStore.ts";
import * as EnvironmentRegistry from "./registry.ts";
import {
  PullRequestRoutingPermissions,
  type StoredPullRequestRoutingPermission,
  makePullRequestRoutingPermissions,
} from "./pullRequestRoutingPermissions.ts";
import * as RpcSession from "../rpc/session.ts";
import * as EnvironmentSupervisor from "./supervisor.ts";
import * as ConnectionWakeups from "./wakeups.ts";
import { watchDiscoveredCompatibility, wakeBackedOffDiscoveredEnvironments } from "./layer.ts";
import * as RelayEnvironmentDiscovery from "../relay/discovery.ts";
import type { RelayEnvironmentStatusResponse } from "@t2code/contracts/relay";
import { runDesktopCommitWithReconnectObserver } from "../state/server.ts";
import { v2ShellSnapshot } from "../state/orchestrationV2TestFixtures.ts";
import { adoptDiscoveredEnvironments } from "./layer.ts";

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("environment-1"),
  label: "Test environment",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});
const SECOND_TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("environment-2"),
  label: "Second environment",
  httpBaseUrl: "https://environment-2.example.test",
  wsBaseUrl: "wss://environment-2.example.test",
});

const PREPARED: PreparedConnection = {
  environmentId: TARGET.environmentId,
  label: TARGET.label,
  httpBaseUrl: TARGET.httpBaseUrl,
  socketUrl: "wss://environment.example.test/ws",
  httpAuthorization: null,
  target: TARGET,
};

const RELAY_TARGET = new RelayConnectionTarget({
  environmentId: EnvironmentId.make("environment-relay"),
  label: "Relay environment",
});
const SECOND_RELAY_TARGET = new RelayConnectionTarget({
  environmentId: EnvironmentId.make("environment-relay-2"),
  label: "Second relay environment",
});

const BEARER_TARGET = new BearerConnectionTarget({
  environmentId: EnvironmentId.make("environment-bearer"),
  label: "Bearer environment",
  connectionId: "bearer-connection",
});
const BEARER_PROFILE = new BearerConnectionProfile({
  connectionId: BEARER_TARGET.connectionId,
  environmentId: BEARER_TARGET.environmentId,
  label: BEARER_TARGET.label,
  httpBaseUrl: "https://bearer.example.test",
  wsBaseUrl: "wss://bearer.example.test",
});
const BEARER_CREDENTIAL = new BearerConnectionCredential({
  token: "bearer-token",
});

const SSH_TARGET: DesktopSshEnvironmentTarget = {
  alias: "test",
  hostname: "test.example.test",
  username: "developer",
  port: 22,
};
const SSH_CONNECTION = new SshConnectionTarget({
  environmentId: EnvironmentId.make("environment-ssh"),
  label: "SSH environment",
  connectionId: "ssh-connection",
});
const SSH_PROFILE = new SshConnectionProfile({
  connectionId: SSH_CONNECTION.connectionId,
  environmentId: SSH_CONNECTION.environmentId,
  label: SSH_CONNECTION.label,
  target: SSH_TARGET,
});

const CACHED_SNAPSHOT: OrchestrationV2ShellSnapshot = {
  ...v2ShellSnapshot,
  snapshotSequence: 1,
};

interface SessionControl {
  readonly closed: Deferred.Deferred<never, ConnectionTransientError>;
}

const makeHarness = Effect.fn("TestEnvironmentRegistry.makeHarness")(function* (
  initialTargets: ReadonlyArray<ConnectionTarget>,
  initialProfiles: ReadonlyArray<ConnectionProfile> = [],
  initialCredentials: ReadonlyArray<readonly [string, ConnectionCredential]> = [],
  options?: {
    readonly prepareError?: ConnectionBlockedError;
    readonly beforeSessionConnect?: (environmentId: EnvironmentId) => Effect.Effect<void>;
    readonly beforeRegistrationRegister?: (
      registration: ConnectionRegistration,
    ) => Effect.Effect<void, Persistence.ConnectionPersistenceError>;
    readonly beforeRegistrationRemove?: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<void, Persistence.ConnectionPersistenceError>;
    readonly beforeCredentialPut?: (
      connectionId: string,
    ) => Effect.Effect<void, ConnectionTransientError>;
    readonly checkRoute?: (route: ConnectionRoute) => RouteCheck;
    readonly prepareRoute?: (target: ConnectionTarget) => ConnectionBlockedError | undefined;
    readonly beforePrepareRoute?: (
      target: ConnectionTarget,
    ) => Effect.Effect<ConnectionBlockedError | undefined>;
    readonly initialDisabled?: ReadonlyArray<EnvironmentId>;
    readonly initialPinned?: ReadonlyArray<EnvironmentId>;
    readonly directEndpoints?: ServerConfig["directEndpoints"];
    readonly configEvents?: Stream.Stream<ServerConfigStreamEvent>;
    readonly beforeProfilePut?: Effect.Effect<void, ConnectionTransientError>;
    readonly beforeSetRoutes?: Effect.Effect<void>;
    readonly afterSetRoutes?: Effect.Effect<void>;
  },
) {
  const storedTargets = yield* Ref.make<ReadonlyArray<ConnectionTarget>>(initialTargets);
  const shellCache = yield* Ref.make(new Map([[TARGET.environmentId, CACHED_SNAPSHOT]]));
  const cacheClears = yield* Ref.make<ReadonlyArray<EnvironmentId>>([]);
  const ownedDataClears = yield* Ref.make<ReadonlyArray<EnvironmentId>>([]);
  const sessions = yield* Ref.make<ReadonlyArray<SessionControl>>([]);
  const releasedSessions = yield* Ref.make(0);
  const storedProfiles = yield* Ref.make(
    new Map(initialProfiles.map((profile) => [profile.connectionId, profile])),
  );
  const profileReadCount = yield* Ref.make(0);
  const storedCredentials = yield* Ref.make(new Map(initialCredentials));
  const storedRemoteTokens = yield* Ref.make(
    new Map([
      [
        SSH_CONNECTION.environmentId,
        new TokenStore.RemoteDpopAccessToken({
          environmentId: SSH_CONNECTION.environmentId,
          label: SSH_CONNECTION.label,
          endpoint: {
            httpBaseUrl: "https://ssh.example.test",
            wsBaseUrl: "wss://ssh.example.test",
            providerKind: "cloudflare_tunnel",
          },
          accessToken: "cached-token",
          expiresAtEpochMs: Number.MAX_SAFE_INTEGER,
          dpopThumbprint: "thumbprint",
        }),
      ],
    ]),
  );
  const disconnectedSshTargets = yield* Ref.make<ReadonlyArray<DesktopSshEnvironmentTarget>>([]);

  const storedDisabled = yield* Ref.make<ReadonlySet<EnvironmentId>>(
    new Set(options?.initialDisabled ?? []),
  );
  const storedRemoved = yield* Ref.make<ReadonlySet<EnvironmentId>>(new Set());
  const storedPinned = yield* Ref.make<ReadonlySet<EnvironmentId>>(
    new Set(options?.initialPinned ?? []),
  );
  const storedLastConnectedRoutes = yield* Ref.make<ReadonlyMap<EnvironmentId, string>>(new Map());
  const targetStore = Persistence.ConnectionTargetStore.of({
    list: Ref.get(storedTargets),
    listDisabled: Ref.get(storedDisabled).pipe(Effect.map((ids) => [...ids])),
    listRemoved: Ref.get(storedRemoved).pipe(Effect.map((ids) => [...ids])),
    listPinned: Ref.get(storedPinned).pipe(Effect.map((ids) => [...ids])),
    listLastConnectedRoutes: Ref.get(storedLastConnectedRoutes),
  });
  const registrationStore = Persistence.ConnectionRegistrationStore.of({
    register: (registration, routes) =>
      Effect.gen(function* () {
        yield* options?.beforeRegistrationRegister?.(registration) ?? Effect.void;
        yield* Ref.update(storedRemoved, (current) => {
          const next = new Set(current);
          next.delete(registration.target.environmentId);
          return next;
        });
        yield* Ref.update(storedTargets, (current) =>
          replaceRoutes(current, registration.target.environmentId, routes),
        );
        switch (registration._tag) {
          case "RelayConnectionRegistration":
            return;
          case "BearerConnectionRegistration":
          case "SshConnectionRegistration":
            yield* Ref.update(storedProfiles, (current) => {
              const next = new Map(current);
              next.set(registration.profile.connectionId, registration.profile);
              return next;
            });
            yield* Ref.update(storedCredentials, (current) => {
              const next = new Map(current);
              next.set(registration.target.connectionId, registration.credential);
              return next;
            });
            return;
        }
      }),
    setRoutes: (environmentId, routes) =>
      (options?.beforeSetRoutes ?? Effect.void).pipe(
        Effect.andThen(
          Ref.update(storedTargets, (current) => replaceRoutes(current, environmentId, routes)),
        ),
        Effect.andThen(options?.afterSetRoutes ?? Effect.void),
      ),
    remove: (environmentId, removeOptions) =>
      Effect.gen(function* () {
        yield* options?.beforeRegistrationRemove?.(environmentId) ?? Effect.void;
        yield* Ref.update(storedRemoved, (current) => new Set(current).add(environmentId));
        const removed = (yield* Ref.get(storedTargets)).filter(
          (target) => target.environmentId === environmentId,
        );
        yield* Ref.update(storedTargets, (current) =>
          current.filter((target) => target.environmentId !== environmentId),
        );
        for (const target of removed) {
          if (target._tag === "BearerConnectionTarget" || target._tag === "SshConnectionTarget") {
            yield* Ref.update(storedProfiles, (current) => {
              const next = new Map(current);
              next.delete(target.connectionId);
              return next;
            });
            yield* Ref.update(storedCredentials, (current) => {
              const next = new Map(current);
              next.delete(target.connectionId);
              return next;
            });
          }
        }
        yield* Ref.update(storedRemoteTokens, (current) => {
          const next = new Map(current);
          next.delete(environmentId);
          return next;
        });
        if (!removeOptions?.preservePin) {
          yield* Ref.update(storedPinned, (current) => {
            const next = new Set(current);
            next.delete(environmentId);
            return next;
          });
        }
      }),
    setEnabled: (environmentId, enabled) =>
      Ref.update(storedDisabled, (current) => {
        const next = new Set(current);
        if (enabled) {
          next.delete(environmentId);
        } else {
          next.add(environmentId);
        }
        return next;
      }),
    forgetRemoved: Ref.set(storedRemoved, new Set()),
    setPinned: (environmentId, pinned) =>
      Ref.update(storedPinned, (current) => {
        const next = new Set(current);
        if (pinned) {
          next.add(environmentId);
        } else {
          next.delete(environmentId);
        }
        return next;
      }),
    setLastConnectedRoute: (environmentId, routeId) =>
      Ref.update(storedLastConnectedRoutes, (current) => {
        const next = new Map(current);
        if (routeId === null) {
          next.delete(environmentId);
        } else {
          next.set(environmentId, routeId);
        }
        return next;
      }),
  });
  const cacheStore = Persistence.EnvironmentCacheStore.of({
    loadShell: (environmentId) =>
      Ref.get(shellCache).pipe(
        Effect.map((cache) => Option.fromUndefinedOr(cache.get(environmentId))),
      ),
    saveShell: (environmentId, snapshot) =>
      Ref.update(shellCache, (current) => {
        const next = new Map(current);
        next.set(environmentId, snapshot);
        return next;
      }),
    loadThread: (_environmentId, _threadId) => Effect.succeedNone,
    saveThread: (_environmentId, _thread) => Effect.void,
    removeThread: (_environmentId, _threadId) => Effect.void,
    loadServerConfig: () => Effect.succeedNone,
    saveServerConfig: () => Effect.void,
    loadVcsRefs: () => Effect.succeedNone,
    saveVcsRefs: () => Effect.void,
    removeVcsRefs: () => Effect.void,
    clearVcsRefs: () => Effect.void,
    clear: (environmentId) =>
      Ref.update(shellCache, (current) => {
        const next = new Map(current);
        next.delete(environmentId);
        return next;
      }).pipe(
        Effect.andThen(
          Ref.update(cacheClears, (environmentIds) => [...environmentIds, environmentId]),
        ),
      ),
  });
  const ownedDataCleanup = Persistence.EnvironmentOwnedDataCleanup.of({
    clear: (environmentId) =>
      Ref.update(ownedDataClears, (environmentIds) => [...environmentIds, environmentId]),
  });
  const networkStatus = yield* SubscriptionRef.make<"unknown" | "offline" | "online">("online");
  const connectivity = Connectivity.Connectivity.of({
    status: SubscriptionRef.get(networkStatus),
    changes: SubscriptionRef.changes(networkStatus),
  });
  const profileStore = ConnectionProfileStore.ConnectionProfileStore.of({
    get: (connectionId) =>
      Ref.update(profileReadCount, (count) => count + 1).pipe(
        Effect.andThen(Ref.get(storedProfiles)),
        Effect.map((current) => Option.fromUndefinedOr(current.get(connectionId))),
      ),
    put: (profile) =>
      (options?.beforeProfilePut ?? Effect.void).pipe(
        Effect.andThen(
          Ref.update(storedProfiles, (current) => {
            const next = new Map(current);
            next.set(profile.connectionId, profile);
            return next;
          }),
        ),
      ),
    remove: (connectionId) =>
      Ref.update(storedProfiles, (current) => {
        const next = new Map(current);
        next.delete(connectionId);
        return next;
      }),
  });
  const credentialStore = ConnectionCredentialStore.ConnectionCredentialStore.of({
    get: (connectionId) =>
      Ref.get(storedCredentials).pipe(
        Effect.map((current) => Option.fromUndefinedOr(current.get(connectionId))),
      ),
    put: (connectionId, credential) =>
      (options?.beforeCredentialPut?.(connectionId) ?? Effect.void).pipe(
        Effect.andThen(
          Ref.update(storedCredentials, (current) => {
            const next = new Map(current);
            next.set(connectionId, credential);
            return next;
          }),
        ),
      ),
    remove: (connectionId) =>
      Ref.update(storedCredentials, (current) => {
        const next = new Map(current);
        next.delete(connectionId);
        return next;
      }),
  });
  const tokenStore = TokenStore.RemoteDpopAccessTokenStore.of({
    get: (environmentId) =>
      Ref.get(storedRemoteTokens).pipe(
        Effect.map((current) => Option.fromUndefinedOr(current.get(environmentId))),
      ),
    put: (token) =>
      Ref.update(storedRemoteTokens, (current) => {
        const next = new Map(current);
        next.set(token.environmentId, token);
        return next;
      }),
    remove: (environmentId) =>
      Ref.update(storedRemoteTokens, (current) => {
        const next = new Map(current);
        next.delete(environmentId);
        return next;
      }),
  });
  const sshGateway = ClientCapabilities.SshEnvironmentGateway.of({
    provision: () => Effect.die(new Error("SSH provisioning is not used.")),
    prepare: () => Effect.die(new Error("SSH preparation is not used.")),
    disconnect: (target) => Ref.update(disconnectedSshTargets, (current) => [...current, target]),
  });
  const connectedRoutes = yield* Ref.make<ReadonlyArray<string>>([]);
  const checkRoute = (route: ConnectionRoute) =>
    Effect.succeed(options?.checkRoute?.(route) ?? "unchecked");
  const connectRoute = (entry: ConnectionCatalogEntry, route: ConnectionRoute) =>
    Effect.gen(function* () {
      const target = route.target;
      const credential =
        target._tag === "BearerConnectionTarget"
          ? yield* credentialStore.get(target.connectionId)
          : Option.none();
      const prepared: PreparedConnection = {
        ...PREPARED,
        environmentId: target.environmentId,
        label: target.label,
        httpAuthorization:
          Option.isSome(credential) && credential.value._tag === "BearerConnectionCredential"
            ? { _tag: "Bearer", token: credential.value.token }
            : null,
        target,
      };
      if (options?.prepareError) return yield* options.prepareError;
      const heldError = options?.beforePrepareRoute
        ? yield* options.beforePrepareRoute(target)
        : undefined;
      if (heldError !== undefined) return yield* heldError;
      const routeError = options?.prepareRoute?.(target);
      if (routeError !== undefined) return yield* routeError;
      yield* Ref.update(connectedRoutes, (current) => [...current, connectionRouteId(target)]);
      yield* options?.beforeSessionConnect?.(target.environmentId) ?? Effect.void;
      const closed = yield* Deferred.make<never, ConnectionTransientError>();
      yield* Ref.update(sessions, (current) => [...current, { closed }]);
      const session = yield* Effect.acquireRelease(
        Effect.succeed({
          client: {} as RpcSession.RpcSession["client"],
          initialConfig:
            options?.directEndpoints === undefined
              ? Effect.die(new Error("Config is not used by registry tests."))
              : Effect.succeed({ directEndpoints: options.directEndpoints } as ServerConfig),
          subscribeServerConfig: () =>
            options?.configEvents ??
            (options?.directEndpoints === undefined
              ? Stream.never
              : Stream.make({
                  version: 1 as const,
                  type: "snapshot" as const,
                  config: { directEndpoints: options.directEndpoints } as ServerConfig,
                })),
          ready: Effect.void,
          probe: Effect.void,
          inboundFrames: Effect.succeed(0),
          awaitingReply: Effect.succeed(false),
          closed: Deferred.await(closed),
        } satisfies RpcSession.RpcSession),
        () => Ref.update(releasedSessions, (count) => count + 1),
      );
      yield* session.ready;
      return { prepared, session };
    });
  const driver = ConnectionDriver.ConnectionDriver.of({
    connect: (entry, reportProgress) =>
      reportProgress({ stage: "preparing" }).pipe(
        Effect.andThen(
          ConnectionDriver.connectOverRoutes(entry, checkRoute, (route) =>
            connectRoute(entry, route),
          ),
        ),
      ),
    preflight: (_entry, route) =>
      checkRoute(route).pipe(
        Effect.map((check): ConnectionDriver.RoutePreflight =>
          check === "answered" ? "ready" : check,
        ),
      ),
    checkHost: () => Effect.succeed<ConnectionDriver.RouteCheck>("unchecked"),
  });

  const layerCache = Layer.succeed(Persistence.EnvironmentCacheStore, cacheStore);
  const layer = EnvironmentRegistry.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(Persistence.ConnectionTargetStore, targetStore),
        Layer.succeed(Persistence.ConnectionRegistrationStore, registrationStore),
        Layer.succeed(ConnectionProfileStore.ConnectionProfileStore, profileStore),
        Layer.succeed(ConnectionCredentialStore.ConnectionCredentialStore, credentialStore),
        Layer.succeed(TokenStore.RemoteDpopAccessTokenStore, tokenStore),
        Layer.succeed(ClientCapabilities.SshEnvironmentGateway, sshGateway),
        Layer.succeed(Connectivity.Connectivity, connectivity),
        Layer.succeed(
          ConnectionWakeups.ConnectionWakeups,
          ConnectionWakeups.ConnectionWakeups.of({ changes: Stream.never }),
        ),
        Layer.succeed(ConnectionDriver.ConnectionDriver, driver),
        layerCache,
        Layer.succeed(Persistence.EnvironmentOwnedDataCleanup, ownedDataCleanup),
      ),
    ),
  );

  return {
    layer,
    storedTargets,
    shellCache,
    cacheClears,
    ownedDataClears,
    sessions,
    releasedSessions,
    storedProfiles,
    profileReadCount,
    storedCredentials,
    storedRemoteTokens,
    storedDisabled,
    storedPinned,
    storedLastConnectedRoutes,
    disconnectedSshTargets,
    networkStatus,
    connectedRoutes,
  };
});

function routesOf(targets: ReadonlyArray<ConnectionTarget>, environmentId: EnvironmentId) {
  return targets.filter((target) => target.environmentId === environmentId);
}

function hasRoutes(targets: ReadonlyArray<ConnectionTarget>, environmentId: EnvironmentId) {
  return routesOf(targets, environmentId).length > 0;
}

function replaceRoutes(
  current: ReadonlyArray<ConnectionTarget>,
  environmentId: EnvironmentId,
  routes: ReadonlyArray<ConnectionTarget>,
): ReadonlyArray<ConnectionTarget> {
  const firstIndex = current.findIndex((target) => target.environmentId === environmentId);
  const others = current.filter((target) => target.environmentId !== environmentId);
  const insertAt =
    firstIndex === -1
      ? others.length
      : current.slice(0, firstIndex).filter((target) => target.environmentId !== environmentId)
          .length;
  return [...others.slice(0, insertAt), ...routes, ...others.slice(insertAt)];
}

function registrySpanNames<A, E, R>(effect: Effect.Effect<A, E, R>) {
  const names: Array<string> = [];
  const tracer = Tracer.make({
    span: (options) => {
      if (options.name.startsWith("EnvironmentRegistry.")) names.push(options.name);
      return new Tracer.NativeSpan(options);
    },
  });
  return effect.pipe(Effect.withTracer(tracer), Effect.as(names));
}

function awaitConnectionState(
  registry: EnvironmentRegistry.EnvironmentRegistry["Service"],
  environmentId: EnvironmentId,
  predicate: (state: SupervisorConnectionState) => boolean,
) {
  return Effect.gen(function* () {
    const current = yield* registry.state(environmentId);
    if (predicate(current)) {
      return current;
    }
    return yield* registry
      .stateChanges(environmentId)
      .pipe(Stream.filter(predicate), Stream.runHead, Effect.map(Option.getOrThrow));
  });
}

describe("EnvironmentRegistry", () => {
  it.effect("replays connected state when arming a desktop commit observer", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness([TARGET]);

      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        yield* registry.start;
        yield* awaitConnectionState(
          registry,
          TARGET.environmentId,
          (state) => state.phase === "connected",
        );

        const commits = yield* Ref.make(0);
        const result = yield* runDesktopCommitWithReconnectObserver(
          registry.stateChanges(TARGET.environmentId),
          Ref.update(commits, (count) => count + 1).pipe(
            Effect.andThen(Effect.fail("commit refused")),
          ),
        ).pipe(Effect.flip, Effect.timeout("1 second"));

        expect(result).toBe("commit refused");
        expect(yield* Ref.get(commits)).toBe(1);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("does not acquire a session after the registry scope has already closed", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness([TARGET]);
      const registryScope = yield* Scope.make();
      const context = yield* Layer.build(harness.layer).pipe(Scope.provide(registryScope));
      const registry = Context.get(context, EnvironmentRegistry.EnvironmentRegistry);
      const dispatcher = new Scheduler.MixedScheduler("sync", () => () => {}).makeDispatcher();
      const scheduler: Scheduler.Scheduler = {
        executionMode: "sync",
        shouldYield: () => false,
        makeDispatcher: () => dispatcher,
      };

      yield* Scope.close(registryScope, Exit.void);
      yield* registry.start.pipe(Effect.provideService(Scheduler.Scheduler, scheduler));
      dispatcher.flush();

      expect(yield* Ref.get(harness.sessions)).toHaveLength(0);
      expect(yield* Ref.get(harness.releasedSessions)).toBe(0);
    }),
  );

  it.effect("starts persisted environments independently", () =>
    Effect.gen(function* () {
      const bothLoadsStarted = yield* Deferred.make<void>();
      const releaseLoads = yield* Deferred.make<void>();
      const loadCount = yield* Ref.make(0);
      const harness = yield* makeHarness([TARGET, SECOND_TARGET], [], [], {
        beforeSessionConnect: () =>
          Ref.updateAndGet(loadCount, (count) => count + 1).pipe(
            Effect.tap((count) =>
              count === 2 ? Deferred.succeed(bothLoadsStarted, undefined) : Effect.void,
            ),
            Effect.andThen(Deferred.await(releaseLoads)),
          ),
      });

      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        const start = yield* Effect.forkChild(registry.start);

        yield* Deferred.await(bothLoadsStarted).pipe(Effect.timeout("1 second"));
        yield* Deferred.succeed(releaseLoads, undefined);
        yield* Fiber.join(start);

        expect(yield* Ref.get(loadCount)).toBe(2);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("publishes the network status only when it changes", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness([]);

      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        yield* SubscriptionRef.set(harness.networkStatus, "offline");
        yield* SubscriptionRef.changes(registry.networkStatus).pipe(
          Stream.filter((status) => status === "offline"),
          Stream.runHead,
        );

        const statuses = yield* SubscriptionRef.changes(registry.networkStatus).pipe(
          Stream.takeUntil((status) => status === "online"),
          Stream.runCollect,
          Effect.forkChild({ startImmediately: true }),
        );
        yield* SubscriptionRef.set(harness.networkStatus, "offline");
        yield* SubscriptionRef.set(harness.networkStatus, "offline");
        yield* SubscriptionRef.set(harness.networkStatus, "online");

        expect(yield* Fiber.join(statuses)).toEqual(["offline", "online"]);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("does not expose a persisted environment as disconnected while it starts", () =>
    Effect.gen(function* () {
      const connectionStarted = yield* Deferred.make<void>();
      const finishConnection = yield* Deferred.make<void>();
      const harness = yield* makeHarness([TARGET], [], [], {
        beforeSessionConnect: () =>
          Deferred.succeed(connectionStarted, undefined).pipe(
            Effect.andThen(Deferred.await(finishConnection)),
          ),
      });

      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        expect((yield* registry.state(TARGET.environmentId)).phase).toBe("connecting");

        yield* Deferred.await(connectionStarted);
        expect((yield* registry.state(TARGET.environmentId)).phase).toBe("connecting");
        yield* Deferred.succeed(finishConnection, undefined);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("preserves cached data on connection failure and clears it on explicit removal", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness([TARGET]);
      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        yield* registry.start;
        yield* awaitConnectionState(
          registry,
          TARGET.environmentId,
          (state) => state.phase === "connected",
        );
        const controls = yield* Ref.get(harness.sessions);
        expect(controls).toHaveLength(1);
        const active = controls[0];
        expect(active).toBeDefined();
        expect((yield* Ref.get(harness.shellCache)).get(TARGET.environmentId)).toEqual(
          CACHED_SNAPSHOT,
        );

        const retryFiber = yield* Effect.forkChild(
          awaitConnectionState(
            registry,
            TARGET.environmentId,
            (state) => state.phase === "backoff",
          ),
        );
        yield* Effect.yieldNow;
        yield* Deferred.fail(
          active!.closed,
          new ConnectionTransientError({
            reason: "transport",
            detail: "Disconnected.",
          }),
        );
        yield* Fiber.join(retryFiber);
        expect((yield* Ref.get(harness.shellCache)).get(TARGET.environmentId)).toEqual(
          CACHED_SNAPSHOT,
        );

        yield* registry.remove(TARGET.environmentId);
        expect(hasRoutes(yield* Ref.get(harness.storedTargets), TARGET.environmentId)).toBe(false);
        expect((yield* Ref.get(harness.shellCache)).has(TARGET.environmentId)).toBe(false);
        expect(yield* Ref.get(harness.cacheClears)).toEqual([TARGET.environmentId]);
        expect((yield* SubscriptionRef.get(registry.entries)).has(TARGET.environmentId)).toBe(
          false,
        );
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("only a fresh health check for the rejected environment unlocks it", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness([RELAY_TARGET, SECOND_RELAY_TARGET], [], [], {
        initialDisabled: [RELAY_TARGET.environmentId],
      });
      const descriptor = (environmentId: EnvironmentId): ExecutionEnvironmentDescriptor => ({
        environmentId,
        label: "Server",
        platform: { os: "linux", arch: "x64" },
        serverVersion: "1.0.0",
        orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
        capabilities: { repositoryIdentity: true },
      });
      const discovered = (
        value: ExecutionEnvironmentDescriptor,
        checkedAt = "2026-09-15T00:00:00Z",
      ) => {
        const environment = {
          environmentId: value.environmentId,
          label: value.label,
          endpoint: {
            httpBaseUrl: "https://relay.example.test",
            wsBaseUrl: "wss://relay.example.test",
            providerKind: "manual" as const,
          },
          linkedAt: "2026-09-15T00:00:00Z",
        };
        const status: RelayEnvironmentStatusResponse = {
          environmentId: value.environmentId,
          endpoint: environment.endpoint,
          status: "online",
          checkedAt,
          descriptor: value,
        };
        return {
          environment,
          availability: "online" as const,
          status: Option.some(status),
          error: Option.none(),
        };
      };
      const original = discovered(descriptor(RELAY_TARGET.environmentId));
      const discoveryState =
        yield* SubscriptionRef.make<RelayEnvironmentDiscovery.RelayEnvironmentDiscoveryState>({
          ...RelayEnvironmentDiscovery.EMPTY_RELAY_ENVIRONMENT_DISCOVERY_STATE,
          environments: new Map([[RELAY_TARGET.environmentId, original]]),
        });
      const initial = yield* Deferred.make<void>();
      const unrelated = yield* Deferred.make<void>();
      const replayed = yield* Deferred.make<void>();
      const refreshed = yield* Deferred.make<void>();
      let firstEnvironmentCalls = 0;
      let secondEnvironmentCalls = 0;
      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        yield* watchDiscoveredCompatibility().pipe(
          Effect.provideService(EnvironmentRegistry.EnvironmentRegistry, {
            ...registry,
            setCompatibility: (environmentId, error) =>
              registry.setCompatibility(environmentId, error).pipe(
                Effect.andThen(
                  Effect.gen(function* () {
                    if (environmentId === RELAY_TARGET.environmentId) {
                      firstEnvironmentCalls += 1;
                      yield* Deferred.succeed(
                        firstEnvironmentCalls === 1 ? initial : refreshed,
                        undefined,
                      );
                    } else {
                      secondEnvironmentCalls += 1;
                      yield* Deferred.succeed(
                        secondEnvironmentCalls === 1 ? unrelated : replayed,
                        undefined,
                      );
                    }
                  }),
                ),
              ),
          }),
          Effect.provideService(
            RelayEnvironmentDiscovery.RelayEnvironmentDiscovery,
            RelayEnvironmentDiscovery.RelayEnvironmentDiscovery.of({
              state: discoveryState,
              refresh: Effect.void,
            }),
          ),
          Effect.forkScoped,
        );
        yield* Deferred.await(initial);
        const error = new ConnectionBlockedError({
          reason: "unsupported",
          detail: "Socket discovered a newer protocol.",
        });
        yield* registry.setCompatibility(RELAY_TARGET.environmentId, error);
        yield* SubscriptionRef.update(discoveryState, (state) => ({
          ...state,
          environments: new Map(state.environments).set(
            SECOND_RELAY_TARGET.environmentId,
            discovered(descriptor(SECOND_RELAY_TARGET.environmentId)),
          ),
        }));
        yield* Deferred.await(unrelated);
        expect(
          (yield* SubscriptionRef.get(registry.entries)).get(RELAY_TARGET.environmentId)
            ?.unsupportedReason,
        ).toBe(error.message);
        yield* SubscriptionRef.update(discoveryState, (state) => ({
          ...state,
          refreshing: true,
          environments: new Map(),
        }));
        yield* SubscriptionRef.update(discoveryState, (state) => ({
          ...state,
          refreshing: false,
          environments: new Map([
            [RELAY_TARGET.environmentId, discovered(descriptor(RELAY_TARGET.environmentId))],
            [
              SECOND_RELAY_TARGET.environmentId,
              discovered(descriptor(SECOND_RELAY_TARGET.environmentId), "2026-09-15T00:01:00Z"),
            ],
          ]),
        }));
        yield* Deferred.await(replayed);
        expect(
          (yield* SubscriptionRef.get(registry.entries)).get(RELAY_TARGET.environmentId)
            ?.unsupportedReason,
        ).toBe(error.message);
        yield* SubscriptionRef.update(discoveryState, (state) => ({
          ...state,
          environments: new Map(state.environments).set(
            RELAY_TARGET.environmentId,
            discovered(descriptor(RELAY_TARGET.environmentId), "2026-09-15T00:02:00Z"),
          ),
        }));
        yield* Deferred.await(refreshed);
        expect(
          (yield* SubscriptionRef.get(registry.entries)).get(RELAY_TARGET.environmentId),
        ).toMatchObject({ enabled: false });
        expect(
          (yield* SubscriptionRef.get(registry.entries)).get(RELAY_TARGET.environmentId)
            ?.unsupportedReason,
        ).toBeUndefined();
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("discovery leaves direct connections that share an environment id alone", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness([TARGET, RELAY_TARGET]);
      const discovered = (environmentId: EnvironmentId) => {
        const endpoint = {
          httpBaseUrl: "https://relay.example.test",
          wsBaseUrl: "wss://relay.example.test",
          providerKind: "manual" as const,
        };
        return {
          environment: {
            environmentId,
            label: "Preview server",
            endpoint,
            linkedAt: "2026-09-25T00:00:00Z",
          },
          availability: "online" as const,
          status: Option.some<RelayEnvironmentStatusResponse>({
            environmentId,
            endpoint,
            status: "online",
            checkedAt: "2026-09-25T00:00:00Z",
            descriptor: {
              environmentId,
              label: "Preview server",
              platform: { os: "darwin", arch: "arm64" },
              serverVersion: "2.0.0",
              orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION + 1,
              capabilities: { repositoryIdentity: true },
            },
          }),
          error: Option.none(),
        };
      };
      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        yield* registry.start;
        yield* awaitConnectionState(
          registry,
          TARGET.environmentId,
          (state) => state.phase === "connected",
        );
        const relayChecked = yield* Deferred.make<void>();
        yield* watchDiscoveredCompatibility().pipe(
          Effect.provideService(EnvironmentRegistry.EnvironmentRegistry, {
            ...registry,
            setCompatibility: (environmentId, error) =>
              registry
                .setCompatibility(environmentId, error)
                .pipe(
                  Effect.andThen(
                    environmentId === RELAY_TARGET.environmentId
                      ? Deferred.succeed(relayChecked, undefined)
                      : Effect.void,
                  ),
                ),
          }),
          Effect.provideService(
            RelayEnvironmentDiscovery.RelayEnvironmentDiscovery,
            RelayEnvironmentDiscovery.RelayEnvironmentDiscovery.of({
              state:
                yield* SubscriptionRef.make<RelayEnvironmentDiscovery.RelayEnvironmentDiscoveryState>(
                  {
                    ...RelayEnvironmentDiscovery.EMPTY_RELAY_ENVIRONMENT_DISCOVERY_STATE,
                    environments: new Map([
                      [TARGET.environmentId, discovered(TARGET.environmentId)],
                      [RELAY_TARGET.environmentId, discovered(RELAY_TARGET.environmentId)],
                    ]),
                  },
                ),
              refresh: Effect.void,
            }),
          ),
          Effect.forkScoped,
        );
        yield* Deferred.await(relayChecked);

        const entries = yield* SubscriptionRef.get(registry.entries);
        expect(entries.get(RELAY_TARGET.environmentId)?.unsupportedReason).toBeDefined();
        expect(entries.get(TARGET.environmentId)).toMatchObject({ enabled: true });
        expect(entries.get(TARGET.environmentId)?.unsupportedReason).toBeUndefined();
        expect((yield* registry.state(TARGET.environmentId)).phase).toBe("connected");
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("a fresh health check reconnects a relay environment with a learned route", () =>
    Effect.gen(function* () {
      const { environmentId, label } = RELAY_TARGET;
      const connectionId = `learned:${environmentId}:https://fixture.tail1234.ts.net`;
      const learned = new BearerConnectionTarget({ environmentId, label, connectionId });
      const profile = new BearerConnectionProfile({
        environmentId,
        label,
        connectionId,
        httpBaseUrl: "https://fixture.tail1234.ts.net/",
        wsBaseUrl: "wss://fixture.tail1234.ts.net/",
        learned: true,
        authorization: "t2-connect",
      });
      const rejection = yield* Ref.make<ConnectionBlockedError | undefined>(
        new ConnectionBlockedError({
          reason: "unsupported",
          detail: "This client requires a newer server.",
        }),
      );
      const harness = yield* makeHarness([learned, RELAY_TARGET], [profile], [], {
        beforePrepareRoute: () => Ref.get(rejection),
      });
      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        yield* registry.start;
        yield* awaitConnectionState(
          registry,
          environmentId,
          (state) => !state.desired && state.phase === "available",
        );

        yield* Ref.set(rejection, undefined);
        const endpoint = {
          httpBaseUrl: "https://relay.example.test",
          wsBaseUrl: "wss://relay.example.test",
          providerKind: "manual" as const,
        };
        const checkedAt = "2026-09-15T00:00:00Z";
        const status: RelayEnvironmentStatusResponse = {
          environmentId,
          endpoint,
          status: "online",
          checkedAt,
          descriptor: {
            environmentId,
            label,
            platform: { os: "linux", arch: "x64" },
            serverVersion: "1.0.0",
            orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
            capabilities: { repositoryIdentity: true },
          },
        };
        yield* watchDiscoveredCompatibility().pipe(
          Effect.provideService(
            RelayEnvironmentDiscovery.RelayEnvironmentDiscovery,
            RelayEnvironmentDiscovery.RelayEnvironmentDiscovery.of({
              state:
                yield* SubscriptionRef.make<RelayEnvironmentDiscovery.RelayEnvironmentDiscoveryState>(
                  {
                    ...RelayEnvironmentDiscovery.EMPTY_RELAY_ENVIRONMENT_DISCOVERY_STATE,
                    environments: new Map([
                      [
                        environmentId,
                        {
                          environment: { environmentId, label, endpoint, linkedAt: checkedAt },
                          availability: "online",
                          status: Option.some(status),
                          error: Option.none(),
                        },
                      ],
                    ]),
                  },
                ),
              refresh: Effect.void,
            }),
          ),
          Effect.forkScoped,
        );
        yield* awaitConnectionState(
          registry,
          environmentId,
          (state) => state.phase === "connected",
        );
        expect(
          (yield* SubscriptionRef.get(registry.entries)).get(environmentId)?.unsupportedReason,
        ).toBeUndefined();
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect(
    "saves the account's environments, and a removed one stays removed until sign-out",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness(
          [BEARER_TARGET],
          [BEARER_PROFILE],
          [[BEARER_TARGET.connectionId, BEARER_CREDENTIAL]],
        );
        yield* Effect.gen(function* () {
          const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
          const first = RELAY_TARGET.environmentId;
          const second = SECOND_RELAY_TARGET.environmentId;
          const discovered = (
            environmentId: EnvironmentId,
            availability: RelayEnvironmentDiscovery.RelayEnvironmentAvailability = "online",
          ) =>
            [
              environmentId,
              {
                environment: {
                  environmentId,
                  label: environmentId,
                  endpoint: {
                    httpBaseUrl: "https://relay.example.test",
                    wsBaseUrl: "wss://relay.example.test",
                    providerKind: "manual" as const,
                  },
                  linkedAt: "2026-09-15T00:00:00Z",
                },
                availability,
                status: Option.none(),
                error: Option.none(),
              },
            ] as const;
          const state =
            yield* SubscriptionRef.make<RelayEnvironmentDiscovery.RelayEnvironmentDiscoveryState>(
              RelayEnvironmentDiscovery.EMPTY_RELAY_ENVIRONMENT_DISCOVERY_STATE,
            );
          const list = (...environments: ReadonlyArray<ReturnType<typeof discovered>>) =>
            SubscriptionRef.set(state, {
              ...RelayEnvironmentDiscovery.EMPTY_RELAY_ENVIRONMENT_DISCOVERY_STATE,
              refreshing: true,
            }).pipe(
              Effect.andThen(
                SubscriptionRef.set(state, {
                  ...RelayEnvironmentDiscovery.EMPTY_RELAY_ENVIRONMENT_DISCOVERY_STATE,
                  listed: true,
                  environments: new Map(environments),
                }),
              ),
            );
          const saved = (environmentId: EnvironmentId) =>
            SubscriptionRef.changes(registry.entries).pipe(
              Stream.filter((entries) => entries.has(environmentId)),
              Stream.runHead,
            );
          const entry = (environmentId: EnvironmentId) =>
            SubscriptionRef.get(registry.entries).pipe(
              Effect.map((entries) => entries.get(environmentId)),
            );
          const subscribed = yield* Deferred.make<void>();
          yield* adoptDiscoveredEnvironments().pipe(
            Effect.provideService(
              RelayEnvironmentDiscovery.RelayEnvironmentDiscovery,
              RelayEnvironmentDiscovery.RelayEnvironmentDiscovery.of({
                state,
                refresh: Deferred.succeed(subscribed, undefined),
              }),
            ),
            Effect.forkScoped,
          );
          yield* Deferred.await(subscribed);

          yield* list(
            discovered(BEARER_TARGET.environmentId),
            discovered(second, "checking"),
            discovered(first),
          );
          yield* saved(first);
          expect((yield* entry(first))?.target).toEqual(
            new RelayConnectionTarget({ environmentId: first, label: first }),
          );
          // A machine saved over another route gets no T2 Connect route, and an unchecked one waits.
          expect(connectionRoutes((yield* entry(BEARER_TARGET.environmentId))!)).toHaveLength(1);
          expect(yield* entry(second)).toBeUndefined();

          yield* registry.remove(first);
          yield* list(discovered(first), discovered(second));
          yield* saved(second);
          expect(yield* entry(first)).toBeUndefined();

          yield* registry.removeRelayEnvironments();
          // The listing from before the sign-out is still in memory and must not save again.
          yield* SubscriptionRef.update(state, (current) => ({ ...current }));
          yield* list(discovered(first));
          yield* saved(first);
          expect(yield* entry(second)).toBeUndefined();
        }).pipe(Effect.provide(harness.layer), Effect.scoped);
      }),
  );

  it.effect.each([false, true])(
    "a switched-off environment stays off after compatibility clears (learned route: %s)",
    (learned) =>
      Effect.gen(function* () {
        const environmentId = BEARER_TARGET.environmentId;
        const relay = new RelayConnectionTarget({ ...RELAY_TARGET, environmentId });
        const profile = new BearerConnectionProfile({
          ...BEARER_PROFILE,
          learned: true,
          authorization: "t2-connect",
        });
        const harness = yield* makeHarness(
          learned ? [relay, BEARER_TARGET] : [relay],
          learned ? [profile] : [],
          [],
          { initialDisabled: [environmentId] },
        );
        yield* Effect.gen(function* () {
          const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
          yield* registry.start;
          const error = new ConnectionBlockedError({
            reason: "unsupported",
            detail: "Use a compatible client.",
          });
          yield* registry.setCompatibility(environmentId, error);
          const entry = (yield* SubscriptionRef.get(registry.entries)).get(environmentId);
          expect(entry).toMatchObject({ enabled: false, unsupportedReason: error.message });
          expect(yield* Effect.flip(registry.setEnabled(environmentId, true))).toMatchObject({
            reason: "unsupported",
          });
          expect(yield* Ref.get(harness.sessions)).toHaveLength(0);
          yield* registry.setCompatibility(environmentId, null);
          expect((yield* SubscriptionRef.get(registry.entries)).get(environmentId)?.enabled).toBe(
            false,
          );
          expect(yield* registry.state(environmentId)).toMatchObject({ desired: false });
          expect(yield* Ref.get(harness.storedDisabled)).toEqual(new Set([environmentId]));
          expect(yield* Ref.get(harness.sessions)).toHaveLength(0);
          yield* registry.setEnabled(environmentId, true);
          yield* awaitConnectionState(
            registry,
            environmentId,
            (state) => state.phase === "connected",
          );
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect("protocol rejection preserves enablement through recovery and relaunch", () =>
    Effect.gen(function* () {
      const error = new ConnectionBlockedError({
        reason: "unsupported",
        detail: "Use a compatible client.",
      });
      const rejection = yield* Ref.make<ConnectionBlockedError | undefined>(error);
      const harness = yield* makeHarness([RELAY_TARGET], [], [], {
        beforePrepareRoute: () => Ref.get(rejection),
      });
      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        yield* registry.start;
        yield* SubscriptionRef.changes(registry.entries).pipe(
          Stream.filter(
            (entries) => entries.get(RELAY_TARGET.environmentId)?.unsupportedReason !== undefined,
          ),
          Stream.take(1),
          Stream.runDrain,
        );
        expect(yield* Ref.get(harness.storedDisabled)).toEqual(new Set());
        expect(
          (yield* SubscriptionRef.get(registry.entries)).get(RELAY_TARGET.environmentId),
        ).toMatchObject({ enabled: true, unsupportedReason: error.message });
        yield* awaitConnectionState(
          registry,
          RELAY_TARGET.environmentId,
          (state) => !state.desired && state.phase === "available",
        );
        expect(yield* Ref.get(harness.sessions)).toHaveLength(0);

        yield* Ref.set(rejection, undefined);
        yield* registry.setCompatibility(RELAY_TARGET.environmentId, null);
        yield* awaitConnectionState(
          registry,
          RELAY_TARGET.environmentId,
          (state) => state.phase === "connected",
        );
        expect(yield* Ref.get(harness.sessions)).toHaveLength(1);
        yield* registry.setCompatibility(RELAY_TARGET.environmentId, error);
        yield* awaitConnectionState(
          registry,
          RELAY_TARGET.environmentId,
          (state) => !state.desired && state.phase === "available",
        );
        expect(yield* Ref.get(harness.releasedSessions)).toBe(1);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);

      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        const entry = (yield* SubscriptionRef.get(registry.entries)).get(
          RELAY_TARGET.environmentId,
        );
        expect(entry?.enabled).toBe(true);
        expect(entry?.unsupportedReason).toBeUndefined();
        yield* registry.start;
        yield* awaitConnectionState(
          registry,
          RELAY_TARGET.environmentId,
          (state) => state.phase === "connected",
        );
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect.each([
    { outcome: "connects after a server update", compatible: true, relayFirst: false },
    { outcome: "connects with a preferred relay route", compatible: true, relayFirst: true },
    { outcome: "blocks again if still incompatible", compatible: false, relayFirst: false },
  ])("retrying an unsupported saved URL $outcome", ({ compatible, relayFirst }) =>
    Effect.gen(function* () {
      const environmentId = BEARER_TARGET.environmentId;
      const error = new ConnectionBlockedError({
        reason: "unsupported",
        detail: "Update the server to use this client.",
        serverUpdateRequired: true,
      });
      const relay = new RelayConnectionTarget({
        environmentId,
        label: "Relay route",
      });
      const attempts = yield* Ref.make(0);
      const retryStarted = yield* Deferred.make<void>();
      const retryResult = yield* Deferred.make<ConnectionBlockedError | undefined>();
      const harness = yield* makeHarness(
        relayFirst ? [relay, BEARER_TARGET] : [BEARER_TARGET],
        [BEARER_PROFILE],
        [[BEARER_TARGET.connectionId, BEARER_CREDENTIAL]],
        {
          beforePrepareRoute: () =>
            Effect.gen(function* () {
              if ((yield* Ref.updateAndGet(attempts, (count) => count + 1)) === 1) return error;
              yield* Deferred.succeed(retryStarted, undefined);
              return yield* Deferred.await(retryResult);
            }),
        },
      );
      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        yield* registry.start;
        const awaitUnsupported = SubscriptionRef.changes(registry.entries).pipe(
          Stream.filter((entries) => entries.get(environmentId)?.unsupportedReason !== undefined),
          Stream.take(1),
          Stream.runDrain,
        );
        yield* awaitUnsupported;
        expect((yield* Ref.get(harness.storedDisabled)).has(environmentId)).toBe(false);
        expect((yield* SubscriptionRef.get(registry.entries)).get(environmentId)).toMatchObject({
          target: relayFirst ? relay : BEARER_TARGET,
          enabled: true,
          unsupportedReason: error.message,
          serverUpdateRequired: true,
        });
        expect(yield* Ref.get(attempts)).toBe(1);

        yield* registry.setEnabled(environmentId, true);
        yield* Deferred.await(retryStarted);
        const retrying = (yield* SubscriptionRef.get(registry.entries)).get(environmentId);
        expect(retrying?.enabled).toBe(true);
        expect(retrying?.unsupportedReason).toBeUndefined();
        expect(retrying?.serverUpdateRequired).toBeUndefined();
        expect((yield* Ref.get(harness.storedDisabled)).has(environmentId)).toBe(false);

        yield* Deferred.succeed(retryResult, compatible ? undefined : error);
        if (compatible) {
          yield* awaitConnectionState(
            registry,
            environmentId,
            (state) => state.phase === "connected",
          );
          expect(yield* Ref.get(harness.sessions)).toHaveLength(1);
        } else {
          yield* awaitUnsupported;
          expect((yield* SubscriptionRef.get(registry.entries)).get(environmentId)).toMatchObject({
            enabled: true,
            unsupportedReason: error.message,
            serverUpdateRequired: true,
          });
          expect((yield* Ref.get(harness.storedDisabled)).has(environmentId)).toBe(false);
          expect(yield* Ref.get(harness.sessions)).toHaveLength(0);
        }
        expect(yield* Ref.get(attempts)).toBe(2);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("switching an environment off disconnects it and persists the flag", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness([RELAY_TARGET]);

      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        yield* registry.start;
        yield* awaitConnectionState(
          registry,
          RELAY_TARGET.environmentId,
          (state) => state.phase === "connected",
        );

        yield* registry.setEnabled(RELAY_TARGET.environmentId, false);
        yield* awaitConnectionState(
          registry,
          RELAY_TARGET.environmentId,
          (state) => state.phase === "available",
        );

        const entry = (yield* SubscriptionRef.get(registry.entries)).get(
          RELAY_TARGET.environmentId,
        );
        expect(entry?.enabled).toBe(false);
        expect((yield* Ref.get(harness.storedDisabled)).has(RELAY_TARGET.environmentId)).toBe(true);
        expect(hasRoutes(yield* Ref.get(harness.storedTargets), RELAY_TARGET.environmentId)).toBe(
          true,
        );
        expect(yield* Ref.get(harness.releasedSessions)).toBe(1);

        yield* registry.setEnabled(RELAY_TARGET.environmentId, true);
        yield* awaitConnectionState(
          registry,
          RELAY_TARGET.environmentId,
          (state) => state.phase === "connected",
        );
        expect((yield* Ref.get(harness.storedDisabled)).has(RELAY_TARGET.environmentId)).toBe(
          false,
        );
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("re-registering a switched-off environment keeps it off", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness([RELAY_TARGET], [], [], {
        initialDisabled: [RELAY_TARGET.environmentId],
      });

      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        yield* registry.start;
        yield* registry.register(
          new RelayConnectionRegistration({
            target: new RelayConnectionTarget({ ...RELAY_TARGET, label: "Renamed" }),
          }),
        );
        yield* Effect.yieldNow;

        const entry = (yield* SubscriptionRef.get(registry.entries)).get(
          RELAY_TARGET.environmentId,
        );
        expect(entry?.target.label).toBe("Renamed");
        expect(entry?.enabled).toBe(false);
        expect(yield* Ref.get(harness.sessions)).toHaveLength(0);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("switching an SSH environment off tears down its managed backend", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness([SSH_CONNECTION], [SSH_PROFILE]);

      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        yield* registry.start;
        yield* awaitConnectionState(
          registry,
          SSH_CONNECTION.environmentId,
          (state) => state.phase === "connected",
        );

        yield* registry.setEnabled(SSH_CONNECTION.environmentId, false);
        yield* awaitConnectionState(
          registry,
          SSH_CONNECTION.environmentId,
          (state) => state.phase === "available",
        );

        expect(yield* Ref.get(harness.disconnectedSshTargets)).toEqual([SSH_TARGET]);
        expect(hasRoutes(yield* Ref.get(harness.storedTargets), SSH_CONNECTION.environmentId)).toBe(
          true,
        );
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("moves durable streams to a replacement supervisor", () =>
    Effect.gen(function* () {
      const replacement = new RelayConnectionTarget({
        environmentId: RELAY_TARGET.environmentId,
        label: "Replacement relay environment",
      });
      const harness = yield* makeHarness([RELAY_TARGET]);

      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        const firstObserved = yield* Deferred.make<void>();
        const secondObserved = yield* Deferred.make<void>();
        const labels = yield* Ref.make<ReadonlyArray<string>>([]);
        yield* registry.start;
        yield* awaitConnectionState(
          registry,
          RELAY_TARGET.environmentId,
          (state) => state.phase === "connected",
        );

        const subscription = yield* Effect.forkChild(
          registry
            .followStream(
              RELAY_TARGET.environmentId,
              Stream.unwrap(
                EnvironmentSupervisor.EnvironmentSupervisor.pipe(
                  Effect.map((supervisor) =>
                    Stream.concat(Stream.succeed(supervisor.target.label), Stream.never),
                  ),
                ),
              ),
            )
            .pipe(
              Stream.tap((label) =>
                Ref.updateAndGet(labels, (current) => [...current, label]).pipe(
                  Effect.flatMap((current) =>
                    current.length === 1
                      ? Deferred.succeed(firstObserved, undefined)
                      : Deferred.succeed(secondObserved, undefined),
                  ),
                ),
              ),
              Stream.runDrain,
            ),
        );

        yield* Deferred.await(firstObserved).pipe(Effect.timeout("1 second"));
        yield* registry.register(new RelayConnectionRegistration({ target: replacement }));
        yield* Deferred.await(secondObserved).pipe(Effect.timeout("1 second"));
        yield* Fiber.interrupt(subscription);

        expect(yield* Ref.get(labels)).toEqual([RELAY_TARGET.label, replacement.label]);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("keeps durable streams on the same supervisor across in-place catalog updates", () =>
    Effect.gen(function* () {
      const environmentId = RELAY_TARGET.environmentId;
      const harness = yield* makeHarness([RELAY_TARGET], [], [], {
        configEvents: Stream.fromEffect(
          Effect.sleep("1 second").pipe(
            Effect.as({
              version: 1,
              type: "snapshot",
              config: {
                directEndpoints: [{ kind: "lan", httpBaseUrl: "http://192.168.1.10:3772/" }],
              } as unknown as ServerConfig,
            } satisfies ServerConfigStreamEvent),
          ),
        ),
      });
      // `TestClock.adjust` returns once all work woken by the sleep is idle,
      // including the follower reacting to the catalog change.
      const afterClockTick = <A, E>(effect: Effect.Effect<A, E>) =>
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(Effect.andThen(Effect.sleep("1 second"), effect));
          yield* TestClock.adjust("1 second");
          return yield* Fiber.join(fiber);
        });

      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        const firstStarted = yield* Deferred.make<void>();
        const replaced = yield* Deferred.make<void>();
        const started = yield* Ref.make<
          ReadonlyArray<EnvironmentSupervisor.EnvironmentSupervisor["Service"]>
        >([]);
        yield* registry.start;
        yield* awaitConnectionState(
          registry,
          environmentId,
          (state) => state.phase === "connected",
        );

        yield* registry
          .followStream(
            environmentId,
            Stream.unwrap(
              EnvironmentSupervisor.EnvironmentSupervisor.pipe(
                Effect.tap((supervisor) =>
                  Ref.updateAndGet(started, (current) => [...current, supervisor]).pipe(
                    Effect.flatMap((current) =>
                      Deferred.succeed(
                        current[0] === supervisor ? firstStarted : replaced,
                        undefined,
                      ),
                    ),
                  ),
                ),
                Effect.as(Stream.never),
              ),
            ),
          )
          .pipe(Stream.runDrain, Effect.forkScoped);
        yield* Deferred.await(firstStarted);

        yield* TestClock.adjust("1 second");
        expect(
          (yield* SubscriptionRef.get(registry.entries)).get(environmentId)?.alternateRoutes,
        ).toHaveLength(1);
        yield* afterClockTick(registry.setEnabled(environmentId, false));
        yield* afterClockTick(
          registry.setCompatibility(
            environmentId,
            new ConnectionBlockedError({ reason: "unsupported", detail: "Server is too new." }),
          ),
        );
        expect(yield* Ref.get(started)).toHaveLength(1);

        yield* registry.register(
          new RelayConnectionRegistration({
            target: new RelayConnectionTarget({ ...RELAY_TARGET, label: "Replacement" }),
          }),
        );
        yield* Deferred.await(replaced);
        const supervisors = yield* Ref.get(started);
        expect(supervisors).toHaveLength(2);
        expect(supervisors[1]).not.toBe(supervisors[0]);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("moves prepared credential observers when re-pairing an unchanged environment", () =>
    Effect.gen(function* () {
      const replacementCredential = new BearerConnectionCredential({ token: "replacement-token" });
      const harness = yield* makeHarness(
        [BEARER_TARGET],
        [BEARER_PROFILE],
        [[BEARER_TARGET.connectionId, BEARER_CREDENTIAL]],
      );

      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        const initialObserved = yield* Deferred.make<void>();
        const replacementObserved = yield* Deferred.make<void>();
        const tokens = yield* Ref.make<ReadonlyArray<string>>([]);
        const followedSupervisors = yield* Ref.make(0);
        yield* registry.start;

        const subscription = yield* Effect.forkChild(
          registry
            .followStream(
              BEARER_TARGET.environmentId,
              Stream.unwrap(
                Effect.gen(function* () {
                  const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
                  yield* Ref.update(followedSupervisors, (count) => count + 1);
                  return SubscriptionRef.changes(supervisor.prepared);
                }),
              ),
            )
            .pipe(
              Stream.filterMap((prepared) =>
                Option.isSome(prepared) && prepared.value.httpAuthorization?._tag === "Bearer"
                  ? Result.succeed(prepared.value.httpAuthorization.token)
                  : Result.failVoid,
              ),
              Stream.changes,
              Stream.runForEach((token) =>
                Effect.gen(function* () {
                  yield* Ref.update(tokens, (current) => [...current, token]);
                  yield* Deferred.succeed(
                    token === replacementCredential.token ? replacementObserved : initialObserved,
                    undefined,
                  );
                }),
              ),
            ),
        );

        yield* Deferred.await(initialObserved);
        yield* registry.register(new RelayConnectionRegistration({ target: RELAY_TARGET }));
        yield* awaitConnectionState(
          registry,
          RELAY_TARGET.environmentId,
          (state) => state.phase === "connected",
        );
        yield* registry.register(
          new BearerConnectionRegistration({
            target: new BearerConnectionTarget({ ...BEARER_TARGET }),
            profile: new BearerConnectionProfile({ ...BEARER_PROFILE }),
            credential: replacementCredential,
          }),
        );
        yield* Deferred.await(replacementObserved);
        yield* Fiber.interrupt(subscription);

        expect(yield* Ref.get(tokens)).toEqual([
          BEARER_CREDENTIAL.token,
          replacementCredential.token,
        ]);
        expect(yield* Ref.get(followedSupervisors)).toBe(2);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("removes all relay-owned data without touching non-cloud connections", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness(
        [RELAY_TARGET, SECOND_RELAY_TARGET, BEARER_TARGET],
        [BEARER_PROFILE],
        [[BEARER_TARGET.connectionId, BEARER_CREDENTIAL]],
      );

      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        yield* registry.removeRelayEnvironments();

        const targets = yield* Ref.get(harness.storedTargets);
        expect(hasRoutes(targets, RELAY_TARGET.environmentId)).toBe(false);
        expect(hasRoutes(targets, SECOND_RELAY_TARGET.environmentId)).toBe(false);
        expect(routesOf(targets, BEARER_TARGET.environmentId)).toEqual([BEARER_TARGET]);
        expect(yield* Ref.get(harness.cacheClears)).toEqual(
          expect.arrayContaining([RELAY_TARGET.environmentId, SECOND_RELAY_TARGET.environmentId]),
        );
        expect(yield* Ref.get(harness.ownedDataClears)).toEqual(
          expect.arrayContaining([RELAY_TARGET.environmentId, SECOND_RELAY_TARGET.environmentId]),
        );
        expect(
          (yield* SubscriptionRef.get(registry.entries)).has(BEARER_TARGET.environmentId),
        ).toBe(true);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("keeps the runtime registered when durable removal fails", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness([RELAY_TARGET], [], [], {
        beforeRegistrationRemove: () =>
          Effect.fail(
            new Persistence.ConnectionPersistenceError({
              operation: "remove-connection",
              message: "Storage is unavailable.",
            }),
          ),
      });

      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        yield* registry.start;
        yield* awaitConnectionState(
          registry,
          RELAY_TARGET.environmentId,
          (state) => state.phase === "connected",
        );

        const error = yield* Effect.flip(registry.removeRelayEnvironments());

        expect(error._tag).toBe("ConnectionPersistenceError");
        expect(yield* Ref.get(harness.releasedSessions)).toBe(0);
        expect((yield* SubscriptionRef.get(registry.entries)).has(RELAY_TARGET.environmentId)).toBe(
          true,
        );
        expect(hasRoutes(yield* Ref.get(harness.storedTargets), RELAY_TARGET.environmentId)).toBe(
          true,
        );
        expect(yield* Ref.get(harness.cacheClears)).toEqual([]);
        expect(yield* Ref.get(harness.ownedDataClears)).toEqual([]);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("a replaced platform bearer wakes a supervisor blocked on the old one", () =>
    Effect.gen(function* () {
      let storedCredentials: Ref.Ref<Map<string, ConnectionCredential>> | undefined;
      const harness = yield* makeHarness([], [], [], {
        beforePrepareRoute: (target) =>
          target._tag !== "BearerConnectionTarget" || storedCredentials === undefined
            ? Effect.undefined
            : Ref.get(storedCredentials).pipe(
                Effect.map((current) => {
                  const stored = current.get(target.connectionId);
                  return stored?._tag === "BearerConnectionCredential" &&
                    stored.token === "old-bearer"
                    ? new ConnectionBlockedError({ reason: "authentication", detail: "revoked" })
                    : undefined;
                }),
              ),
      });
      storedCredentials = harness.storedCredentials;

      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        const registration = (token: string) =>
          new BearerConnectionRegistration({
            target: BEARER_TARGET,
            profile: BEARER_PROFILE,
            credential: new BearerConnectionCredential({ token }),
          });
        yield* registry.reconcilePlatform([registration("old-bearer")]);
        yield* awaitConnectionState(
          registry,
          BEARER_TARGET.environmentId,
          (state) => state.phase === "blocked",
        );

        yield* registry.reconcilePlatform([registration("new-bearer")]);

        yield* awaitConnectionState(
          registry,
          BEARER_TARGET.environmentId,
          (state) => state.phase === "connected",
        );
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("a replaced platform bearer reaches a connected session's HTTP requests", () =>
    Effect.gen(function* () {
      let failCredentialWrites = false;
      const harness = yield* makeHarness([], [], [], {
        beforeCredentialPut: () =>
          failCredentialWrites
            ? Effect.fail(
                new ConnectionTransientError({
                  reason: "remote-unavailable",
                  detail: "Storage unavailable",
                }),
              )
            : Effect.void,
      });

      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        const registration = (token: string) =>
          new BearerConnectionRegistration({
            target: BEARER_TARGET,
            profile: BEARER_PROFILE,
            credential: new BearerConnectionCredential({ token }),
          });
        const preparedToken = registry.run(
          BEARER_TARGET.environmentId,
          EnvironmentSupervisor.EnvironmentSupervisor.pipe(
            Effect.flatMap((supervisor) => SubscriptionRef.get(supervisor.prepared)),
            Effect.map((prepared) =>
              Option.isSome(prepared) && prepared.value.httpAuthorization?._tag === "Bearer"
                ? prepared.value.httpAuthorization.token
                : null,
            ),
          ),
        );
        yield* registry.reconcilePlatform([registration("old-bearer")]);
        yield* awaitConnectionState(
          registry,
          BEARER_TARGET.environmentId,
          (state) => state.phase === "connected",
        );
        expect(yield* preparedToken).toBe("old-bearer");

        failCredentialWrites = true;
        yield* registry.reconcilePlatform([registration("new-bearer")]);
        expect(yield* preparedToken).toBe("old-bearer");

        failCredentialWrites = false;
        yield* registry.reconcilePlatform([registration("new-bearer")]);

        expect(yield* preparedToken).toBe("new-bearer");
        expect(yield* Ref.get(harness.sessions)).toHaveLength(1);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("a bearer replaced while an attempt is in flight retries with the new one", () =>
    Effect.gen(function* () {
      const attemptStarted = yield* Deferred.make<void>();
      const releaseFirstAttempt = yield* Deferred.make<void>();
      const attempts = yield* Ref.make(0);
      const harness = yield* makeHarness([], [], [], {
        beforePrepareRoute: (target) =>
          target._tag !== "BearerConnectionTarget"
            ? Effect.undefined
            : Ref.updateAndGet(attempts, (count) => count + 1).pipe(
                Effect.flatMap((count) =>
                  count === 1
                    ? Deferred.succeed(attemptStarted, undefined).pipe(
                        Effect.andThen(Deferred.await(releaseFirstAttempt)),
                        Effect.as(
                          new ConnectionBlockedError({
                            reason: "authentication",
                            detail: "revoked",
                          }),
                        ),
                      )
                    : Effect.undefined,
                ),
              ),
      });

      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        const registration = (token: string) =>
          new BearerConnectionRegistration({
            target: BEARER_TARGET,
            profile: BEARER_PROFILE,
            credential: new BearerConnectionCredential({ token }),
          });
        yield* registry.reconcilePlatform([registration("old-bearer")]);
        yield* Deferred.await(attemptStarted).pipe(Effect.timeout("1 second"));

        yield* registry
          .stateChanges(BEARER_TARGET.environmentId)
          .pipe(Stream.runDrain, Effect.forkScoped({ startImmediately: true }));
        yield* Effect.yieldNow;
        yield* registry.reconcilePlatform([registration("new-bearer")]);
        yield* Deferred.succeed(releaseFirstAttempt, undefined);

        yield* awaitConnectionState(
          registry,
          BEARER_TARGET.environmentId,
          (state) => state.phase === "connected",
        );
        expect(yield* Ref.get(attempts)).toBeGreaterThanOrEqual(2);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("starts platform environments without persisting or removing them", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness([]);

      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        yield* registry.reconcilePlatform([new PrimaryConnectionRegistration({ target: TARGET })]);
        yield* awaitConnectionState(
          registry,
          TARGET.environmentId,
          (state) => state.phase === "connected",
        );

        expect(hasRoutes(yield* Ref.get(harness.storedTargets), TARGET.environmentId)).toBe(false);
        expect(
          (yield* SubscriptionRef.get(registry.entries)).get(TARGET.environmentId)?.target,
        ).toEqual(TARGET);

        const error = yield* Effect.flip(registry.remove(TARGET.environmentId));
        expect(error._tag).toBe("PlatformEnvironmentRemovalError");
        expect(
          (yield* SubscriptionRef.get(registry.entries)).get(TARGET.environmentId)?.target,
        ).toEqual(TARGET);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("applies overlapping platform snapshots in order", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const harness = yield* makeHarness([TARGET]);
      const permissions = yield* makePullRequestRoutingPermissions({
        read: Effect.succeed([
          { environmentId: TARGET.environmentId, connectionKey: "saved", permission: "read-write" },
        ]),
        write: () =>
          Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(resume))),
      });

      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        const installing = yield* registry
          .reconcilePlatform([new PrimaryConnectionRegistration({ target: TARGET })])
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(started);
        const removing = yield* registry
          .reconcilePlatform([])
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.succeed(resume, undefined);
        yield* Fiber.join(installing);
        yield* Fiber.join(removing);

        expect((yield* SubscriptionRef.get(registry.entries)).has(TARGET.environmentId)).toBe(
          false,
        );
        expect(yield* registrySpanNames(registry.reconcilePlatform([]))).toEqual([]);
      }).pipe(
        Effect.provide(harness.layer),
        Effect.provideService(PullRequestRoutingPermissions, permissions),
        Effect.scoped,
      );
    }),
  );

  it.effect("gives platform registrations precedence over persisted registrations", () =>
    Effect.gen(function* () {
      for (const registration of [
        new PrimaryConnectionRegistration({ target: TARGET }),
        new BearerConnectionRegistration({
          target: BEARER_TARGET,
          profile: BEARER_PROFILE,
          credential: new BearerConnectionCredential({ token: "platform-bearer" }),
        }),
      ]) {
        const target = registration.target;
        const shadowedTarget =
          registration._tag === "BearerConnectionRegistration"
            ? registration.target
            : new RelayConnectionTarget({
                environmentId: target.environmentId,
                label: "Shadowed relay environment",
              });
        let failRemoval = true;
        const harness = yield* makeHarness(
          [shadowedTarget],
          registration._tag === "BearerConnectionRegistration" ? [registration.profile] : [],
          registration._tag === "BearerConnectionRegistration"
            ? [
                [
                  registration.target.connectionId,
                  new BearerConnectionCredential({ token: "saved-bearer" }),
                ],
              ]
            : [],
          {
            beforeRegistrationRemove: () =>
              failRemoval
                ? Effect.fail(
                    new Persistence.ConnectionPersistenceError({
                      operation: "remove-connection",
                      message: "Storage unavailable",
                    }),
                  )
                : Effect.void,
          },
        );
        const permissions = yield* makePullRequestRoutingPermissions({
          read: Effect.succeed([]),
          write: () => Effect.void,
        });
        const shadowedEntry = {
          target: shadowedTarget,
          profile:
            registration._tag === "BearerConnectionRegistration"
              ? Option.some(registration.profile)
              : Option.none(),
          enabled: true,
        };
        yield* permissions.set(shadowedEntry, "read-write");

        yield* Effect.gen(function* () {
          const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
          yield* registry.reconcilePlatform([registration]);
          expect(yield* permissions.get(shadowedEntry)).toBe("off");
          expect(hasRoutes(yield* Ref.get(harness.storedTargets), target.environmentId)).toBe(true);

          failRemoval = false;
          yield* registry.reconcilePlatform([registration]);

          expect(
            (yield* SubscriptionRef.get(registry.entries)).get(target.environmentId)?.target,
          ).toEqual(target);
          expect(hasRoutes(yield* Ref.get(harness.storedTargets), target.environmentId)).toBe(
            false,
          );
          if (registration._tag === "BearerConnectionRegistration") {
            expect(
              (yield* Ref.get(harness.storedCredentials)).get(registration.target.connectionId),
            ).toEqual(registration.credential);
            expect(yield* registrySpanNames(registry.reconcilePlatform([registration]))).toEqual(
              [],
            );
          }

          yield* registry.register(
            new RelayConnectionRegistration({
              target: new RelayConnectionTarget({
                environmentId: target.environmentId,
                label: "Shadowed relay environment",
              }),
            }),
          );

          expect(
            (yield* SubscriptionRef.get(registry.entries)).get(target.environmentId)?.target,
          ).toEqual(target);
          expect(hasRoutes(yield* Ref.get(harness.storedTargets), target.environmentId)).toBe(
            false,
          );
        }).pipe(
          Effect.provide(harness.layer),
          Effect.provideService(PullRequestRoutingPermissions, permissions),
          Effect.scoped,
        );
      }
    }),
  );

  it.effect("rechecks platform ownership after waiting for the environment lease", () =>
    Effect.gen(function* () {
      const registrationStarted = yield* Deferred.make<void>();
      const continueRegistration = yield* Deferred.make<void>();
      const shadowedTarget = new RelayConnectionTarget({
        environmentId: TARGET.environmentId,
        label: "Shadowed relay environment",
      });
      const harness = yield* makeHarness([], [], [], {
        beforeRegistrationRegister: () =>
          Deferred.succeed(registrationStarted, undefined).pipe(
            Effect.andThen(Deferred.await(continueRegistration)),
          ),
      });

      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        const persistedRegistration = yield* registry
          .register(new RelayConnectionRegistration({ target: shadowedTarget }))
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(registrationStarted);

        const platformRegistration = yield* registry
          .reconcilePlatform([new PrimaryConnectionRegistration({ target: TARGET })])
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Effect.yieldNow;
        const removal = yield* Effect.flip(registry.remove(TARGET.environmentId)).pipe(
          Effect.forkChild({ startImmediately: true }),
        );

        yield* Deferred.succeed(continueRegistration, undefined);
        yield* Fiber.join(persistedRegistration);
        yield* Fiber.join(platformRegistration);
        const error = yield* Fiber.join(removal);

        expect(error._tag).toBe("PlatformEnvironmentRemovalError");
        expect(
          (yield* SubscriptionRef.get(registry.entries)).get(TARGET.environmentId)?.target,
        ).toEqual(TARGET);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("does not reacquire a runtime while its registration is being removed", () =>
    Effect.gen(function* () {
      const removalStarted = yield* Deferred.make<void>();
      const continueRemoval = yield* Deferred.make<void>();
      const harness = yield* makeHarness([TARGET], [], [], {
        beforeRegistrationRemove: () =>
          Deferred.succeed(removalStarted, undefined).pipe(
            Effect.andThen(Deferred.await(continueRemoval)),
          ),
      });

      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        yield* registry.start;
        yield* awaitConnectionState(
          registry,
          TARGET.environmentId,
          (state) => state.phase === "connected",
        );

        const removal = yield* Effect.forkChild(registry.remove(TARGET.environmentId));
        yield* Deferred.await(removalStarted);

        const stateLookup = yield* Effect.forkChild(
          Effect.flip(registry.state(TARGET.environmentId)),
        );
        yield* Effect.yieldNow;
        expect(yield* Ref.get(harness.sessions)).toHaveLength(1);

        yield* Deferred.succeed(continueRemoval, undefined);
        yield* Fiber.join(removal);
        const error = yield* Fiber.join(stateLookup);
        expect(error._tag).toBe("EnvironmentNotRegisteredError");
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("platform refreshes preserve unsupported state for the same endpoint", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness([]);
      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        const registration = new PrimaryConnectionRegistration({ target: TARGET });
        yield* registry.reconcilePlatform([registration]);
        yield* awaitConnectionState(
          registry,
          TARGET.environmentId,
          (state) => state.phase === "connected",
        );
        const error = new ConnectionBlockedError({
          reason: "unsupported",
          detail: "Use a compatible client.",
        });
        yield* registry.setCompatibility(TARGET.environmentId, error);
        yield* awaitConnectionState(
          registry,
          TARGET.environmentId,
          (state) => state.phase === "available",
        );
        yield* registry.reconcilePlatform([registration]);
        yield* registry.reconcilePlatform([registration]);
        expect(
          (yield* SubscriptionRef.get(registry.entries)).get(TARGET.environmentId),
        ).toMatchObject({ enabled: true, unsupportedReason: error.message });
        yield* registry.reconcilePlatform([
          new PrimaryConnectionRegistration({
            target: new PrimaryConnectionTarget({ ...TARGET, label: "Renamed" }),
          }),
        ]);
        expect(yield* registry.state(TARGET.environmentId)).toMatchObject({
          desired: false,
          phase: "available",
        });
        expect(yield* Ref.get(harness.sessions)).toHaveLength(1);
        yield* registry.reconcilePlatform([
          new PrimaryConnectionRegistration({
            target: new PrimaryConnectionTarget({
              ...TARGET,
              httpBaseUrl: "https://changed.example.test",
            }),
          }),
        ]);
        yield* awaitConnectionState(
          registry,
          TARGET.environmentId,
          (state) => state.phase === "connected",
        );
        expect(
          (yield* SubscriptionRef.get(registry.entries)).get(TARGET.environmentId)
            ?.unsupportedReason,
        ).toBeUndefined();
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("keeps one session per environment across concurrent registrations and retries", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness([]);

      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        const registration = new PrimaryConnectionRegistration({ target: TARGET });
        yield* Effect.all(
          Array.from({ length: 5 }, () => registry.reconcilePlatform([registration])),
          { concurrency: "unbounded", discard: true },
        );
        yield* awaitConnectionState(
          registry,
          TARGET.environmentId,
          (state) => state.phase === "connected",
        );

        yield* Effect.all(
          [
            ...Array.from({ length: 5 }, () => registry.reconcilePlatform([registration])),
            ...Array.from({ length: 5 }, () => registry.retryNow(TARGET.environmentId)),
            registry.reconcilePlatform([registration]),
          ],
          { concurrency: "unbounded", discard: true },
        );
        for (let attempt = 0; attempt < 100; attempt += 1) {
          yield* Effect.yieldNow;
        }

        expect(yield* Ref.get(harness.sessions)).toHaveLength(1);
        expect(yield* Ref.get(harness.releasedSessions)).toBe(0);
        expect(yield* registry.state(TARGET.environmentId)).toMatchObject({
          phase: "connected",
          generation: 1,
        });
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("retains a healthy runtime when the platform repeats an identical registration", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness([]);
      let failWrites = false;
      const permissions = yield* makePullRequestRoutingPermissions({
        read: Effect.succeed([]),
        write: () =>
          failWrites
            ? Effect.fail(
                new ConnectionTransientError({
                  reason: "remote-unavailable",
                  detail: "Storage unavailable",
                }),
              )
            : Effect.void,
      });
      const entry = { target: TARGET, profile: Option.none(), enabled: true };

      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        const registration = new PrimaryConnectionRegistration({ target: TARGET });
        yield* registry.reconcilePlatform([registration]);
        yield* awaitConnectionState(
          registry,
          TARGET.environmentId,
          (state) => state.phase === "connected",
        );
        yield* permissions.set(entry, "read-write");

        const repeated = yield* registrySpanNames(
          registry.reconcilePlatform([
            new PrimaryConnectionRegistration({ target: new PrimaryConnectionTarget(TARGET) }),
          ]),
        );

        expect(repeated).toEqual([]);
        expect(yield* Ref.get(harness.sessions)).toHaveLength(1);
        expect(yield* permissions.get(entry)).toBe("read-write");

        const changedTarget = new PrimaryConnectionTarget({
          ...TARGET,
          httpBaseUrl: "https://changed.example.test",
        });
        failWrites = true;
        yield* registry.reconcilePlatform([
          new PrimaryConnectionRegistration({ target: changedTarget }),
        ]);
        expect(
          (yield* SubscriptionRef.get(registry.entries)).get(TARGET.environmentId)?.target,
        ).toEqual(TARGET);

        failWrites = false;
        yield* registry.reconcilePlatform([
          new PrimaryConnectionRegistration({ target: changedTarget }),
        ]);
        expect(
          (yield* SubscriptionRef.get(registry.entries)).get(TARGET.environmentId)?.target,
        ).toEqual(changedTarget);
        expect(yield* permissions.get(entry)).toBe("off");
        yield* registry.reconcilePlatform([registration]);
        expect(yield* permissions.get(entry)).toBe("off");

        yield* permissions.set(entry, "read-write");
        failWrites = true;
        yield* registry.reconcilePlatform([]);
        expect((yield* SubscriptionRef.get(registry.entries)).has(TARGET.environmentId)).toBe(true);
        failWrites = false;
        yield* registry.reconcilePlatform([]);
        expect((yield* SubscriptionRef.get(registry.entries)).has(TARGET.environmentId)).toBe(
          false,
        );
        expect(yield* permissions.get(entry)).toBe("off");
        expect(yield* registrySpanNames(registry.reconcilePlatform([]))).toEqual([]);

        yield* registry.reconcilePlatform([registration]);
        expect(yield* permissions.get(entry)).toBe("off");
      }).pipe(
        Effect.provide(harness.layer),
        Effect.provideService(PullRequestRoutingPermissions, permissions),
        Effect.scoped,
      );
    }),
  );

  it.effect("removes all owned SSH state only on explicit removal", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness(
        [SSH_CONNECTION],
        [SSH_PROFILE],
        [
          [
            SSH_CONNECTION.connectionId,
            new BearerConnectionCredential({ token: "temporary-token" }),
          ],
        ],
      );

      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        yield* registry.start;
        yield* registry.remove(SSH_CONNECTION.environmentId);

        expect((yield* Ref.get(harness.storedProfiles)).has(SSH_CONNECTION.connectionId)).toBe(
          false,
        );
        expect((yield* Ref.get(harness.storedCredentials)).has(SSH_CONNECTION.connectionId)).toBe(
          false,
        );
        expect((yield* Ref.get(harness.storedRemoteTokens)).has(SSH_CONNECTION.environmentId)).toBe(
          false,
        );
        expect(yield* Ref.get(harness.disconnectedSshTargets)).toEqual([SSH_TARGET]);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect(
    "wakes a backed-off T2 Connect environment when discovery reports a fresh online check, and ignores offline or stale checks",
    () =>
      Effect.gen(function* () {
        const environmentId = RELAY_TARGET.environmentId;
        const label = RELAY_TARGET.label;
        const endpoint = {
          httpBaseUrl: "https://relay.example.test",
          wsBaseUrl: "wss://relay.example.test",
          providerKind: "cloudflare_tunnel" as const,
        };
        const harness = yield* makeHarness([RELAY_TARGET]);
        yield* Effect.gen(function* () {
          const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
          const discoveryState =
            yield* SubscriptionRef.make<RelayEnvironmentDiscovery.RelayEnvironmentDiscoveryState>(
              RelayEnvironmentDiscovery.EMPTY_RELAY_ENVIRONMENT_DISCOVERY_STATE,
            );
          const publish = (
            availability: RelayEnvironmentDiscovery.RelayEnvironmentAvailability,
            checkedAt: string,
          ) => {
            const status: RelayEnvironmentStatusResponse = {
              environmentId,
              endpoint,
              status: availability === "online" ? "online" : "offline",
              checkedAt,
              descriptor: {
                environmentId,
                label,
                platform: { os: "linux", arch: "x64" },
                serverVersion: "1.0.0",
                orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
                capabilities: { repositoryIdentity: true },
              },
            };
            const environments = new Map<
              string,
              RelayEnvironmentDiscovery.RelayDiscoveredEnvironment
            >([
              [
                environmentId,
                {
                  environment: { environmentId, label, endpoint, linkedAt: checkedAt },
                  availability,
                  status: Option.some(status),
                  error: Option.none(),
                },
              ],
            ]);
            return SubscriptionRef.set(discoveryState, {
              ...RelayEnvironmentDiscovery.EMPTY_RELAY_ENVIRONMENT_DISCOVERY_STATE,
              listed: true,
              environments,
            });
          };

          yield* registry.start;
          yield* wakeBackedOffDiscoveredEnvironments().pipe(
            Effect.provideService(
              RelayEnvironmentDiscovery.RelayEnvironmentDiscovery,
              RelayEnvironmentDiscovery.RelayEnvironmentDiscovery.of({
                state: discoveryState,
                refresh: Effect.void,
              }),
            ),
            Effect.forkScoped,
          );
          yield* awaitConnectionState(
            registry,
            environmentId,
            (state) => state.phase === "connected",
          );
          // Record an initial online check while already connected.
          yield* publish("online", "2026-09-15T00:00:00Z");
          yield* Effect.yieldNow;

          // Drop the live session so the supervisor sits in backoff waiting on TestClock.
          const first = (yield* Ref.get(harness.sessions)).at(-1)!;
          yield* Deferred.fail(
            first.closed,
            new ConnectionTransientError({ reason: "transport", detail: "host stopped" }),
          );
          yield* awaitConnectionState(
            registry,
            environmentId,
            (state) => state.phase === "backoff",
          );
          expect(yield* Ref.get(harness.sessions)).toHaveLength(1);

          // Replaying the same online check must not wake backoff.
          yield* publish("online", "2026-09-15T00:00:00Z");
          yield* Effect.yieldNow;
          expect((yield* registry.state(environmentId)).phase).toBe("backoff");
          expect(yield* Ref.get(harness.sessions)).toHaveLength(1);

          // An offline health check also leaves the supervisor in backoff.
          yield* publish("offline", "2026-09-15T00:02:00Z");
          yield* Effect.yieldNow;
          expect((yield* registry.state(environmentId)).phase).toBe("backoff");
          expect(yield* Ref.get(harness.sessions)).toHaveLength(1);

          // A fresh online health check cuts backoff short without advancing TestClock.
          yield* publish("online", "2026-09-15T00:03:00Z");
          yield* awaitConnectionState(
            registry,
            environmentId,
            (state) => state.phase === "connected",
          );
          expect(yield* Ref.get(harness.sessions)).toHaveLength(2);
        }).pipe(Effect.provide(harness.layer), Effect.scoped);
      }),
  );
});

describe("EnvironmentRegistry routes", () => {
  const LAN_TARGET = new BearerConnectionTarget({
    environmentId: RELAY_TARGET.environmentId,
    label: RELAY_TARGET.label,
    connectionId: "bearer:lan",
  });
  const LAN_PROFILE = new BearerConnectionProfile({
    connectionId: LAN_TARGET.connectionId,
    environmentId: LAN_TARGET.environmentId,
    label: LAN_TARGET.label,
    httpBaseUrl: "http://192.168.1.10:3772/",
    wsBaseUrl: "ws://192.168.1.10:3772/",
  });
  const lanRegistration = (target = LAN_TARGET, profile = LAN_PROFILE) =>
    new BearerConnectionRegistration({ target, profile, credential: BEARER_CREDENTIAL });

  it.effect("adds a paired LAN route ahead of T2 Connect instead of replacing it", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness([RELAY_TARGET]);
      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        yield* registry.register(lanRegistration());

        expect(routesOf(yield* Ref.get(harness.storedTargets), LAN_TARGET.environmentId)).toEqual([
          LAN_TARGET,
          RELAY_TARGET,
        ]);
        const entry = (yield* SubscriptionRef.get(registry.entries)).get(LAN_TARGET.environmentId);
        expect(entry?.target).toEqual(LAN_TARGET);
        expect(entry?.alternateRoutes?.map((route) => route.target)).toEqual([RELAY_TARGET]);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("re-pairing the same address replaces that route rather than adding another", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness(
        [LAN_TARGET, RELAY_TARGET],
        [LAN_PROFILE],
        [[LAN_TARGET.connectionId, BEARER_CREDENTIAL]],
      );
      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        const repaired = new BearerConnectionTarget({
          ...LAN_TARGET,
          connectionId: "bearer:lan-again",
        });
        yield* registry.register(
          lanRegistration(
            repaired,
            new BearerConnectionProfile({ ...LAN_PROFILE, connectionId: repaired.connectionId }),
          ),
        );

        expect(routesOf(yield* Ref.get(harness.storedTargets), LAN_TARGET.environmentId)).toEqual([
          repaired,
          RELAY_TARGET,
        ]);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("re-pairing at another loopback address prefers the new route", () =>
    Effect.gen(function* () {
      const loopback = (connectionId: string, host: string) =>
        [
          new BearerConnectionTarget({ ...LAN_TARGET, connectionId }),
          new BearerConnectionProfile({
            ...LAN_PROFILE,
            connectionId,
            httpBaseUrl: `http://${host}:3772/`,
            wsBaseUrl: `ws://${host}:3772/`,
          }),
        ] as const;
      const [savedTarget, savedProfile] = loopback("bearer:ip", "127.0.0.1");
      const [pastedTarget, pastedProfile] = loopback("bearer:localhost", "localhost");
      const harness = yield* makeHarness(
        [savedTarget, RELAY_TARGET],
        [savedProfile],
        [[savedTarget.connectionId, BEARER_CREDENTIAL]],
      );
      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        yield* registry.register(lanRegistration(pastedTarget, pastedProfile));

        expect(routesOf(yield* Ref.get(harness.storedTargets), LAN_TARGET.environmentId)).toEqual([
          pastedTarget,
          savedTarget,
          RELAY_TARGET,
        ]);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect(
    "adding a saved SSH host again replaces its route, whatever id it was saved under",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness([SSH_CONNECTION], [SSH_PROFILE]);
        yield* Effect.gen(function* () {
          const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
          const again = new SshConnectionTarget({
            ...SSH_CONNECTION,
            connectionId: "ssh-connection-new-id",
          });
          yield* registry.register(
            new SshConnectionRegistration({
              target: again,
              profile: new SshConnectionProfile({
                ...SSH_PROFILE,
                connectionId: again.connectionId,
              }),
              credential: BEARER_CREDENTIAL,
            }),
          );

          expect(
            routesOf(yield* Ref.get(harness.storedTargets), SSH_CONNECTION.environmentId),
          ).toEqual([again]);
        }).pipe(Effect.provide(harness.layer), Effect.scoped);
      }),
  );

  it.effect("signing out of T2 Connect keeps an environment that still has a LAN route", () =>
    Effect.gen(function* () {
      // Paired with a code minted over Connect, so it belongs to the signed-in account.
      const pairedOverConnect = new BearerConnectionTarget({
        environmentId: SECOND_RELAY_TARGET.environmentId,
        label: SECOND_RELAY_TARGET.label,
        connectionId: "bearer:paired-over-connect",
      });
      const harness = yield* makeHarness(
        [LAN_TARGET, RELAY_TARGET, pairedOverConnect, SECOND_RELAY_TARGET],
        [
          LAN_PROFILE,
          new BearerConnectionProfile({
            connectionId: pairedOverConnect.connectionId,
            environmentId: pairedOverConnect.environmentId,
            label: pairedOverConnect.label,
            httpBaseUrl: "http://192.168.1.11:3772/",
            wsBaseUrl: "ws://192.168.1.11:3772/",
            pairedOver: "t2-connect",
          }),
        ],
        [
          [LAN_TARGET.connectionId, BEARER_CREDENTIAL],
          [pairedOverConnect.connectionId, BEARER_CREDENTIAL],
        ],
      );
      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        yield* registry.removeRelayEnvironments();

        const targets = yield* Ref.get(harness.storedTargets);
        expect(routesOf(targets, LAN_TARGET.environmentId)).toEqual([LAN_TARGET]);
        expect(hasRoutes(targets, SECOND_RELAY_TARGET.environmentId)).toBe(false);
        expect(yield* Ref.get(harness.cacheClears)).toEqual([SECOND_RELAY_TARGET.environmentId]);
        expect(
          (yield* SubscriptionRef.get(registry.entries)).get(LAN_TARGET.environmentId)?.target,
        ).toEqual(LAN_TARGET);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  const makeRelayWithLan = () =>
    makeHarness([RELAY_TARGET], [], [], {
      directEndpoints: [{ kind: "lan", httpBaseUrl: LAN_PROFILE.httpBaseUrl }],
    });
  const discoverLan = Effect.gen(function* () {
    const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
    yield* registry.start;
    const route = yield* SubscriptionRef.changes(registry.entries).pipe(
      Stream.map((entries) => {
        const entry = entries.get(LAN_TARGET.environmentId);
        return entry && connectionRoutes(entry).find(isRelayLearnedRoute);
      }),
      Stream.filter((route) => route !== undefined),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    );
    return connectionRouteId(route.target);
  });

  it.effect.each(["removed", "paired manually"])(
    "discards a direct pairing if the route was %s while it was in flight",
    (change) =>
      Effect.gen(function* () {
        const harness = yield* makeRelayWithLan();
        yield* Effect.gen(function* () {
          const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
          const directPairing = {
            generation: yield* registry.relayGeneration,
            routeId: yield* discoverLan,
          };
          if (change === "removed") yield* registry.remove(LAN_TARGET.environmentId);
          else yield* registry.register(lanRegistration());

          const late = lanRegistration(
            LAN_TARGET,
            new BearerConnectionProfile({ ...LAN_PROFILE, pairedOver: "t2-connect" }),
          );
          expect(yield* Effect.flip(registry.register(late, { directPairing }))).toBeInstanceOf(
            ConnectionBlockedError,
          );
          expect((yield* Ref.get(harness.storedCredentials)).size).toBe(
            change === "removed" ? 0 : 1,
          );
          yield* registry.removeRelayEnvironments();
          expect(routesOf(yield* Ref.get(harness.storedTargets), LAN_TARGET.environmentId)).toEqual(
            change === "removed" ? [] : [LAN_TARGET],
          );
        }).pipe(Effect.provide(harness.layer), Effect.scoped);
      }),
  );

  it.effect("signing back in and rediscovering the same route only allows a fresh pairing", () =>
    Effect.gen(function* () {
      const harness = yield* makeRelayWithLan();
      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        const generation = yield* registry.relayGeneration;
        yield* registry.removeRelayEnvironments();
        yield* registry.register(new RelayConnectionRegistration({ target: RELAY_TARGET }));
        const routeId = yield* discoverLan;
        expect(
          yield* registry.register(lanRegistration(), { directPairing: { generation, routeId } }),
        ).toBe(false);
        expect((yield* Ref.get(harness.storedCredentials)).size).toBe(0);
        expect(
          yield* registry.register(lanRegistration(), {
            directPairing: { generation: yield* registry.relayGeneration, routeId },
          }),
        ).toBe(true);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("a server rename updates every route's label without reconnecting", () =>
    Effect.gen(function* () {
      const environmentId = LAN_TARGET.environmentId;
      const named = (label: string) =>
        ({
          version: 1,
          type: "snapshot",
          config: { environment: { label } } as unknown as ServerConfig,
        }) satisfies ServerConfigStreamEvent;
      const config = yield* SubscriptionRef.make<ServerConfigStreamEvent>(named(LAN_TARGET.label));
      const harness = yield* makeHarness(
        [LAN_TARGET, RELAY_TARGET],
        [LAN_PROFILE],
        [[LAN_TARGET.connectionId, BEARER_CREDENTIAL]],
        { configEvents: SubscriptionRef.changes(config) },
      );
      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        yield* awaitConnectionState(
          registry,
          environmentId,
          (state) => state.phase === "connected",
        );

        yield* SubscriptionRef.set(config, named("Big Box"));
        yield* SubscriptionRef.changes(registry.entries).pipe(
          Stream.filter((entries) => entries.get(environmentId)?.target.label === "Big Box"),
          Stream.runHead,
          Effect.timeout("1 second"),
        );
        expect(
          routesOf(yield* Ref.get(harness.storedTargets), environmentId).map(
            (target) => target.label,
          ),
        ).toEqual(["Big Box", "Big Box"]);
        expect(yield* Ref.get(harness.sessions)).toHaveLength(1);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect(
    "pins and unpins environments without tearing down active sessions and preserves pins across platform reconciliation",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness([TARGET, SECOND_TARGET], [], [], {
          initialPinned: [SECOND_TARGET.environmentId],
        });
        yield* Effect.gen(function* () {
          const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
          yield* registry.start;
          yield* awaitConnectionState(
            registry,
            TARGET.environmentId,
            (state) => state.phase === "connected",
          );
          yield* awaitConnectionState(
            registry,
            SECOND_TARGET.environmentId,
            (state) => state.phase === "connected",
          );
          const initialEntries = yield* SubscriptionRef.get(registry.entries);
          expect(initialEntries.get(TARGET.environmentId)?.pinned).toBeUndefined();
          expect(initialEntries.get(SECOND_TARGET.environmentId)?.pinned).toBe(true);

          yield* registry.setPinned(TARGET.environmentId, true);
          expect(yield* Ref.get(harness.storedPinned)).toEqual(
            new Set([SECOND_TARGET.environmentId, TARGET.environmentId]),
          );
          expect(
            (yield* SubscriptionRef.get(registry.entries)).get(TARGET.environmentId)?.pinned,
          ).toBe(true);
          expect(yield* Ref.get(harness.sessions)).toHaveLength(2);
          expect(yield* Ref.get(harness.releasedSessions)).toBe(0);

          // Platform reconciliation taking over a pinned target preserves its pinned flag in state and store.
          const platformTakeover = new PrimaryConnectionTarget({
            environmentId: TARGET.environmentId,
            label: "Primary takeover",
            httpBaseUrl: "http://127.0.0.1:4567",
            wsBaseUrl: "ws://127.0.0.1:4567",
          });
          yield* registry.reconcilePlatform([
            new PrimaryConnectionRegistration({ target: platformTakeover }),
          ]);
          expect(
            (yield* SubscriptionRef.get(registry.entries)).get(TARGET.environmentId)?.pinned,
          ).toBe(true);
          expect(yield* Ref.get(harness.storedPinned)).toEqual(
            new Set([SECOND_TARGET.environmentId, TARGET.environmentId]),
          );

          yield* registry.setPinned(TARGET.environmentId, false);
          expect(
            (yield* SubscriptionRef.get(registry.entries)).get(TARGET.environmentId)?.pinned,
          ).toBeUndefined();
          expect(yield* Ref.get(harness.storedPinned)).toEqual(
            new Set([SECOND_TARGET.environmentId]),
          );

          yield* registry.remove(SECOND_TARGET.environmentId);
          expect(yield* Ref.get(harness.storedPinned)).toEqual(new Set());
        }).pipe(Effect.provide(harness.layer), Effect.scoped);
      }),
  );

  it.effect("reorders routes and rejects an order that drops one", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness(
        [LAN_TARGET, RELAY_TARGET],
        [LAN_PROFILE],
        [[LAN_TARGET.connectionId, BEARER_CREDENTIAL]],
      );
      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        yield* registry.reorderRoutes(LAN_TARGET.environmentId, ["relay", LAN_TARGET.connectionId]);
        expect(routesOf(yield* Ref.get(harness.storedTargets), LAN_TARGET.environmentId)).toEqual([
          RELAY_TARGET,
          LAN_TARGET,
        ]);

        const error = yield* registry
          .reorderRoutes(LAN_TARGET.environmentId, ["relay"])
          .pipe(Effect.flip);
        expect(error._tag).toBe("ConnectionBlockedError");
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("renames every route and keeps profiles and credentials", () =>
    Effect.gen(function* () {
      const environmentId = LAN_TARGET.environmentId;
      const learnedId = `learned:${environmentId}:http://100.64.0.9:3772@${LAN_TARGET.connectionId}`;
      const sshProfile = new SshConnectionProfile({ ...SSH_PROFILE, environmentId });
      const harness = yield* makeHarness(
        [
          new BearerConnectionTarget({ ...LAN_TARGET, connectionId: learnedId }),
          LAN_TARGET,
          new SshConnectionTarget({ ...SSH_CONNECTION, environmentId }),
          SECOND_RELAY_TARGET,
        ],
        [
          new BearerConnectionProfile({ ...LAN_PROFILE, connectionId: learnedId, learned: true }),
          LAN_PROFILE,
          sshProfile,
        ],
        [[LAN_TARGET.connectionId, BEARER_CREDENTIAL]],
      );
      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        yield* awaitConnectionState(
          registry,
          environmentId,
          (state) => state.phase === "connected",
        );
        const profiles = yield* Ref.get(harness.storedProfiles);

        yield* registry.setLabel(environmentId, "  Studio  ");

        expect(
          routesOf(yield* Ref.get(harness.storedTargets), environmentId).map(
            (target) => target.label,
          ),
        ).toEqual(["Studio", "Studio", "Studio"]);
        expect(
          (yield* SubscriptionRef.get(registry.entries)).get(environmentId)?.target.label,
        ).toBe("Studio");
        expect(
          yield* registry.run(
            environmentId,
            EnvironmentSupervisor.EnvironmentSupervisor.pipe(
              Effect.map((supervisor) => supervisor.target.label),
            ),
          ),
        ).toBe("Studio");
        yield* awaitConnectionState(
          registry,
          environmentId,
          (state) => state.phase === "connected",
        );
        expect(yield* Ref.get(harness.storedProfiles)).toEqual(profiles);
        expect((yield* Ref.get(harness.storedCredentials)).get(LAN_TARGET.connectionId)).toEqual(
          BEARER_CREDENTIAL,
        );

        const error = yield* registry.setLabel(environmentId, "   ").pipe(Effect.flip);
        expect(error._tag).toBe("ConnectionBlockedError");
        const relayError = yield* registry
          .setLabel(SECOND_RELAY_TARGET.environmentId, "Studio")
          .pipe(Effect.flip);
        expect(relayError._tag).toBe("ConnectionBlockedError");
        expect(
          routesOf(yield* Ref.get(harness.storedTargets), SECOND_RELAY_TARGET.environmentId).map(
            (target) => target.label,
          ),
        ).toEqual([SECOND_RELAY_TARGET.label]);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("removing the last route forgets the environment", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness(
        [LAN_TARGET, RELAY_TARGET],
        [LAN_PROFILE],
        [[LAN_TARGET.connectionId, BEARER_CREDENTIAL]],
      );
      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        yield* registry.removeRoute(LAN_TARGET.environmentId, LAN_TARGET.connectionId);
        expect(routesOf(yield* Ref.get(harness.storedTargets), LAN_TARGET.environmentId)).toEqual([
          RELAY_TARGET,
        ]);
        expect(yield* Ref.get(harness.cacheClears)).toEqual([]);

        yield* registry.removeRoute(LAN_TARGET.environmentId, "relay");
        expect(hasRoutes(yield* Ref.get(harness.storedTargets), LAN_TARGET.environmentId)).toBe(
          false,
        );
        expect(yield* Ref.get(harness.cacheClears)).toEqual([LAN_TARGET.environmentId]);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect(
    "revokes pull request routing trust when a route is added but keeps it on reorder",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness([RELAY_TARGET]);
        let stored: ReadonlyArray<StoredPullRequestRoutingPermission> = [];
        const permissions = yield* makePullRequestRoutingPermissions({
          read: Effect.sync(() => stored),
          write: (next) => Effect.sync(() => void (stored = next)),
        });
        yield* Effect.gen(function* () {
          const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
          const current = () =>
            SubscriptionRef.get(registry.entries).pipe(
              Effect.map((entries) => entries.get(RELAY_TARGET.environmentId)!),
            );
          yield* permissions.set(yield* current(), "read");
          yield* registry.register(lanRegistration());
          expect(yield* permissions.get(yield* current())).toBe("off");

          yield* permissions.set(yield* current(), "read");
          yield* registry.reorderRoutes(LAN_TARGET.environmentId, [
            "relay",
            LAN_TARGET.connectionId,
          ]);
          expect(yield* permissions.get(yield* current())).toBe("read");
        }).pipe(
          Effect.provide(harness.layer),
          Effect.provideService(PullRequestRoutingPermissions, permissions),
          Effect.scoped,
        );
      }),
  );

  it.effect("loads saved routes grouped by environment, in saved order", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness(
        [LAN_TARGET, BEARER_TARGET, RELAY_TARGET],
        [LAN_PROFILE, BEARER_PROFILE],
        [
          [LAN_TARGET.connectionId, BEARER_CREDENTIAL],
          [BEARER_TARGET.connectionId, BEARER_CREDENTIAL],
        ],
      );
      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        const entries = yield* SubscriptionRef.get(registry.entries);
        expect([...entries.keys()]).toEqual([
          LAN_TARGET.environmentId,
          BEARER_TARGET.environmentId,
        ]);
        expect(entries.get(LAN_TARGET.environmentId)?.alternateRoutes?.[0]?.target).toEqual(
          RELAY_TARGET,
        );
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect(
    "saves a direct route when a later snapshot repeats an endpoint after a write failure",
    () =>
      Effect.gen(function* () {
        const storageAvailable = yield* Deferred.make<void>();
        const firstSnapshotProcessed = yield* Deferred.make<void>();
        const routesSaved = yield* Deferred.make<void>();
        const httpBaseUrl = "https://devbox.tail1234.ts.net/";
        const snapshot = {
          version: 1,
          type: "snapshot",
          config: {
            availableEditors: [],
            directEndpoints: [{ kind: "tailnet", httpBaseUrl }],
          } as unknown as ServerConfig,
        } satisfies ServerConfigStreamEvent;
        const harness = yield* makeHarness([RELAY_TARGET], [], [], {
          beforeProfilePut: Deferred.isDone(storageAvailable).pipe(
            Effect.flatMap((available) =>
              available
                ? Effect.void
                : Effect.fail(
                    new ConnectionTransientError({
                      reason: "remote-unavailable",
                      detail: "Temporary storage failure",
                    }),
                  ),
            ),
          ),
          configEvents: Stream.concat(
            Stream.make(snapshot),
            Stream.fromEffect(
              Deferred.succeed(firstSnapshotProcessed, undefined).pipe(
                Effect.andThen(Deferred.await(storageAvailable)),
                Effect.as({
                  ...snapshot,
                  config: { ...snapshot.config, availableEditors: ["file-manager"] },
                } satisfies ServerConfigStreamEvent),
              ),
            ),
          ),
          afterSetRoutes: Deferred.succeed(routesSaved, undefined),
        });
        yield* Effect.gen(function* () {
          const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
          yield* registry.start;
          yield* Deferred.await(firstSnapshotProcessed);
          expect(yield* Ref.get(harness.storedTargets)).toEqual([RELAY_TARGET]);
          yield* Deferred.succeed(storageAvailable, undefined);
          yield* Deferred.await(routesSaved);
          const routes = routesOf(
            yield* Ref.get(harness.storedTargets),
            RELAY_TARGET.environmentId,
          );
          expect(routes.length).toBe(2);
          const learned = routes.find((route) => route._tag === "BearerConnectionTarget");
          expect(learned).toMatchObject({ environmentId: RELAY_TARGET.environmentId });
          expect((yield* Ref.get(harness.storedProfiles)).get(learned!.connectionId)).toMatchObject(
            {
              httpBaseUrl,
              learned: true,
              network: "tailscale",
            },
          );
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect.each(["disconnect", "remove"] as const)(
    "%s during a learned route save retry",
    (action) =>
      Effect.gen(function* () {
        const publish = yield* Deferred.make<void>();
        const firstSaveFinished = yield* Deferred.make<void>();
        const storageStarted = yield* Deferred.make<void>();
        const finishStorage = yield* Deferred.make<void>();
        const removalStarted = yield* Deferred.make<void>();
        const finishRemoval = yield* Deferred.make<void>();
        const attempts = yield* Ref.make(0);
        const harness = yield* makeHarness([RELAY_TARGET], [], [], {
          configEvents: Stream.fromEffect(
            Deferred.await(publish).pipe(
              Effect.as({
                version: 1,
                type: "snapshot",
                config: {
                  directEndpoints: [
                    { kind: "tailnet", httpBaseUrl: "https://devbox.tail1234.ts.net/" },
                  ],
                } as unknown as ServerConfig,
              } satisfies ServerConfigStreamEvent),
            ),
          ).pipe(
            Stream.concat(
              Stream.fromEffect(Deferred.succeed(firstSaveFinished, undefined)).pipe(Stream.drain),
            ),
            Stream.concat(Stream.never),
          ),
          beforeProfilePut: Ref.updateAndGet(attempts, (count) => count + 1).pipe(
            Effect.flatMap((count) =>
              count === 1
                ? Effect.fail(
                    new ConnectionTransientError({
                      reason: "remote-unavailable",
                      detail: "Temporary storage failure",
                    }),
                  )
                : Effect.void,
            ),
          ),
          beforeSetRoutes: Deferred.succeed(storageStarted, undefined).pipe(
            Effect.andThen(Deferred.await(finishStorage)),
          ),
          beforeRegistrationRemove: () =>
            Deferred.succeed(removalStarted, undefined).pipe(
              Effect.andThen(Deferred.await(finishRemoval)),
            ),
        });
        yield* Effect.gen(function* () {
          const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
          yield* registry.start;
          if (action === "remove") {
            yield* Deferred.succeed(publish, undefined);
            yield* Deferred.await(firstSaveFinished);
            const removal = yield* registry
              .remove(RELAY_TARGET.environmentId)
              .pipe(Effect.forkChild);
            yield* Deferred.await(removalStarted);
            yield* TestClock.adjust("2 seconds");
            yield* Deferred.succeed(finishRemoval, undefined);
            yield* Fiber.join(removal);
            expect(
              (yield* SubscriptionRef.get(registry.entries)).has(RELAY_TARGET.environmentId),
            ).toBe(false);
            expect(yield* Ref.get(harness.storedTargets)).toEqual([]);
            return;
          }

          yield* registry.run(
            RELAY_TARGET.environmentId,
            Effect.gen(function* () {
              const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
              yield* Deferred.succeed(publish, undefined);
              yield* Deferred.await(firstSaveFinished);
              yield* TestClock.adjust("2 seconds");
              yield* Deferred.await(storageStarted);
              yield* supervisor.disconnect;
              yield* TestClock.adjust(0);
              yield* Deferred.succeed(finishStorage, undefined);
              yield* TestClock.adjust(0);
            }),
          );
          const entry = (yield* SubscriptionRef.get(registry.entries)).get(
            RELAY_TARGET.environmentId,
          );
          expect(entry && connectionRoutes(entry).map((route) => route.target)).toEqual(
            yield* Ref.get(harness.storedTargets),
          );
          expect(yield* Ref.get(harness.storedTargets)).toHaveLength(2);
          expect(yield* Ref.get(harness.releasedSessions)).toBe(1);
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect("saves the Tailscale mark when the server reports a learned address as tailnet", () =>
    Effect.gen(function* () {
      const httpBaseUrl = "http://100.101.102.103:3772/";
      const learnedId = `learned:${LAN_TARGET.environmentId}:http://100.101.102.103:3772@${LAN_TARGET.connectionId}`;
      const learned = new BearerConnectionTarget({ ...LAN_TARGET, connectionId: learnedId });
      const learnedProfile = new BearerConnectionProfile({
        connectionId: learnedId,
        environmentId: LAN_TARGET.environmentId,
        label: LAN_TARGET.label,
        httpBaseUrl,
        wsBaseUrl: "ws://100.101.102.103:3772/",
        learned: true,
      });
      const harness = yield* makeHarness(
        [LAN_TARGET, learned],
        [LAN_PROFILE, learnedProfile],
        [[LAN_TARGET.connectionId, BEARER_CREDENTIAL]],
        {
          directEndpoints: [
            { kind: "lan", httpBaseUrl: LAN_PROFILE.httpBaseUrl },
            { kind: "tailnet", httpBaseUrl },
          ],
        },
      );
      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        yield* registry.start;
        yield* SubscriptionRef.changes(registry.entries).pipe(
          Stream.map((entries) => entries.get(LAN_TARGET.environmentId)?.alternateRoutes?.[0]),
          Stream.filter((route) => route !== undefined && connectionRouteKind(route) === "tailnet"),
          Stream.runHead,
        );
        expect((yield* Ref.get(harness.storedProfiles)).get(learnedId)).toMatchObject({
          network: "tailscale",
          learned: true,
          httpBaseUrl,
        });
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("drops a learned route whose profile was not saved instead of duplicating it", () =>
    Effect.gen(function* () {
      const learnedId = `learned:${LAN_TARGET.environmentId}:100.64.0.9:3772@${LAN_TARGET.connectionId}`;
      const learned = new BearerConnectionTarget({ ...LAN_TARGET, connectionId: learnedId });
      const harness = yield* makeHarness(
        [LAN_TARGET, learned, learned],
        [LAN_PROFILE],
        [[LAN_TARGET.connectionId, BEARER_CREDENTIAL]],
      );
      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        const entry = (yield* SubscriptionRef.get(registry.entries)).get(LAN_TARGET.environmentId);
        expect(entry?.target).toEqual(LAN_TARGET);
        expect(entry?.alternateRoutes ?? []).toEqual([]);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );
});
