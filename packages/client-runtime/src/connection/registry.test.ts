import {
  type DesktopSshEnvironmentTarget,
  EnvironmentId,
  type OrchestrationV2ShellSnapshot,
  type ServerConfig,
  type ServerConfigStreamEvent,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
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
  type ConnectionCredential,
  type ConnectionProfile,
} from "./catalog.ts";
import * as Connectivity from "./connectivity.ts";
import * as ConnectionCredentialStore from "./credentialStore.ts";
import * as ConnectionDriver from "./driver.ts";
import type { RouteCheck } from "./driver.ts";
import { connectionRouteId, connectionRouteKind, connectionRoutes } from "./routes.ts";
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
import * as RpcSession from "../rpc/session.ts";
import * as ConnectionWakeups from "./wakeups.ts";
import { v2ShellSnapshot } from "../state/orchestrationV2TestFixtures.ts";

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("environment-1"),
  label: "Test environment",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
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

const SSH_CONNECTION = new SshConnectionTarget({
  environmentId: EnvironmentId.make("environment-ssh"),
  label: "SSH environment",
  connectionId: "ssh-connection",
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
    readonly mintLanCredential?: ConnectionDriver.ConnectionDriver["Service"]["mintLanCredential"];
    readonly configEvents?: Stream.Stream<ServerConfigStreamEvent>;
    readonly beforeProfilePut?: Effect.Effect<void, ConnectionTransientError>;
    readonly beforeSetRoutes?: Effect.Effect<void>;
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
  const targetStore = Persistence.ConnectionTargetStore.of({
    listLastConnectedRoutes: Effect.succeed(new Map()),
    list: Ref.get(storedTargets),
    listDisabled: Ref.get(storedDisabled).pipe(Effect.map((ids) => [...ids])),
    listRemoved: Ref.get(storedRemoved).pipe(Effect.map((ids) => [...ids])),
    listPinned: Ref.get(storedPinned).pipe(Effect.map((ids) => [...ids])),
  });
  const registrationStore = Persistence.ConnectionRegistrationStore.of({
    setLastConnectedRoute: () => Effect.void,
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
    mintLanCredential:
      options?.mintLanCredential ?? (() => Effect.die("Unexpected LAN credential mint.")),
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
    credentialStore,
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
    disconnectedSshTargets,
    networkStatus,
    connectedRoutes,
  };
});

function routesOf(targets: ReadonlyArray<ConnectionTarget>, environmentId: EnvironmentId) {
  return targets.filter((target) => target.environmentId === environmentId);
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
    httpBaseUrl: "http://192.168.1.10:3773/",
    wsBaseUrl: "ws://192.168.1.10:3773/",
  });

  it.effect("keeps discovered routes transient when the connected host reports them", () =>
    Effect.gen(function* () {
      const discovered = "http://192.168.1.22:3773/";
      const tailnet = "http://100.101.102.103:3773/";
      const harness = yield* makeHarness(
        [LAN_TARGET, RELAY_TARGET],
        [LAN_PROFILE],
        [[LAN_TARGET.connectionId, BEARER_CREDENTIAL]],
        {
          checkRoute: (route) =>
            route.discovery
              ? "answered"
              : route.target._tag === "RelayConnectionTarget"
                ? "unchecked"
                : "silent",
          directEndpoints: [
            { kind: "lan", httpBaseUrl: discovered },
            { kind: "tailnet", httpBaseUrl: tailnet },
          ],
        },
      );
      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        yield* registry.setDiscoveredCandidates(
          new Map([[LAN_TARGET.environmentId, [discovered]]]),
        );
        yield* registry.start;
        yield* SubscriptionRef.changes(registry.entries).pipe(
          Stream.filter((entries) =>
            (entries.get(LAN_TARGET.environmentId)?.alternateRoutes ?? []).some(
              (route) => connectionRouteKind(route) === "tailnet",
            ),
          ),
          Stream.runHead,
        );
        const saved = routesOf(yield* Ref.get(harness.storedTargets), LAN_TARGET.environmentId);
        expect(saved.map(connectionRouteId)).toEqual([
          LAN_TARGET.connectionId,
          `learned:${LAN_TARGET.environmentId}:http://100.101.102.103:3773@${LAN_TARGET.connectionId}`,
          "relay",
        ]);
        expect(yield* Ref.get(harness.connectedRoutes)).toContain(
          `learned:${LAN_TARGET.environmentId}:http://192.168.1.22:3773@${LAN_TARGET.connectionId}`,
        );
        yield* registry.setEnabled(LAN_TARGET.environmentId, false);
        yield* awaitConnectionState(registry, LAN_TARGET.environmentId, (state) => !state.desired);
        const connectedBefore = yield* Ref.get(harness.connectedRoutes);
        yield* registry.setDiscoveredCandidates(
          new Map([[LAN_TARGET.environmentId, [discovered]]]),
        );
        expect(yield* Ref.get(harness.connectedRoutes)).toEqual(connectedBefore);
        yield* registry.remove(LAN_TARGET.environmentId);
        yield* registry.setDiscoveredCandidates(
          new Map([[LAN_TARGET.environmentId, [discovered]]]),
        );
        expect((yield* SubscriptionRef.get(registry.entries)).has(LAN_TARGET.environmentId)).toBe(
          false,
        );
        expect(routesOf(yield* Ref.get(harness.storedTargets), LAN_TARGET.environmentId)).toEqual(
          [],
        );
        expect(yield* Ref.get(harness.connectedRoutes)).toEqual(connectedBefore);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("mints one LAN credential for a tailnet pairing and saves the route below it", () =>
    Effect.gen(function* () {
      const tailnet = new BearerConnectionProfile({
        ...BEARER_PROFILE,
        httpBaseUrl: "https://desk.tail1234.ts.net/",
        wsBaseUrl: "wss://desk.tail1234.ts.net/",
      });
      const mints = yield* Ref.make<ReadonlyArray<string>>([]);
      const harness = yield* makeHarness(
        [BEARER_TARGET],
        [tailnet],
        [[BEARER_TARGET.connectionId, BEARER_CREDENTIAL]],
        {
          directEndpoints: [{ kind: "lan", httpBaseUrl: "http://192.168.1.22:3773/" }],
          mintLanCredential: (input) =>
            Ref.update(mints, (values) => [...values, input.httpBaseUrl]).pipe(
              Effect.as("lan-token"),
            ),
        },
      );
      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        const credentials = harness.credentialStore;
        yield* registry.start;
        const learnedId = `learned:${BEARER_TARGET.environmentId}:http://192.168.1.22:3773@${BEARER_TARGET.connectionId}`;
        yield* SubscriptionRef.changes(registry.entries).pipe(
          Stream.filter((entries) =>
            (entries.get(BEARER_TARGET.environmentId)?.alternateRoutes ?? []).some(
              (route) => connectionRouteId(route.target) === learnedId,
            ),
          ),
          Stream.runHead,
        );
        expect(yield* Ref.get(mints)).toEqual(["https://desk.tail1234.ts.net/"]);
        expect(
          routesOf(yield* Ref.get(harness.storedTargets), BEARER_TARGET.environmentId).map(
            connectionRouteId,
          ),
        ).toEqual([BEARER_TARGET.connectionId, learnedId]);
        const stored = yield* credentials.get(`lan-credential:${BEARER_TARGET.connectionId}`);
        expect(stored).toMatchObject({
          value: { _tag: "BearerConnectionCredential", token: "lan-token" },
        });

        yield* registry.remove(BEARER_TARGET.environmentId);
        expect(
          Option.isNone(yield* credentials.get(`lan-credential:${BEARER_TARGET.connectionId}`)),
        ).toBe(true);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("saves the LAN route a discovery connection authenticated", () =>
    Effect.gen(function* () {
      const environmentId = BEARER_TARGET.environmentId;
      const oldUrl = "http://192.168.1.10:3773/";
      const newUrl = "http://192.168.1.22:3773/";
      const oldId = `learned:${environmentId}:http://192.168.1.10:3773@${BEARER_TARGET.connectionId}`;
      const newId = `learned:${environmentId}:http://192.168.1.22:3773@${BEARER_TARGET.connectionId}`;
      const tailnet = new BearerConnectionProfile({
        ...BEARER_PROFILE,
        httpBaseUrl: "https://desk.tail1234.ts.net/",
        wsBaseUrl: "wss://desk.tail1234.ts.net/",
      });
      const oldTarget = new BearerConnectionTarget({ ...BEARER_TARGET, connectionId: oldId });
      const oldProfile = new BearerConnectionProfile({
        connectionId: oldId,
        environmentId,
        label: BEARER_TARGET.label,
        httpBaseUrl: oldUrl,
        wsBaseUrl: "ws://192.168.1.10:3773/",
        learned: true,
        lanDpop: true,
      });
      const harness = yield* makeHarness(
        [BEARER_TARGET, oldTarget],
        [tailnet, oldProfile],
        [
          [BEARER_TARGET.connectionId, BEARER_CREDENTIAL],
          [
            `lan-credential:${BEARER_TARGET.connectionId}`,
            new BearerConnectionCredential({ token: "lan-token" }),
          ],
        ],
        {
          directEndpoints: [{ kind: "lan", httpBaseUrl: newUrl }],
          checkRoute: (route) => {
            const profile = Option.getOrNull(route.profile);
            const http = profile?._tag === "BearerConnectionProfile" ? profile.httpBaseUrl : "";
            return http.startsWith("http://192.168.1.22") ? "answered" : "silent";
          },
        },
      );
      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        yield* registry.setDiscoveredCandidates(new Map([[environmentId, [newUrl]]]));
        yield* registry.start;
        yield* SubscriptionRef.changes(registry.entries).pipe(
          Stream.filter((entries) => {
            const entry = entries.get(environmentId);
            if (entry === undefined) return false;
            const ids = connectionRoutes(entry).map((route) => connectionRouteId(route.target));
            return ids.includes(newId) && !ids.includes(oldId);
          }),
          Stream.runHead,
        );
        yield* registry.reorderRoutes(environmentId, [BEARER_TARGET.connectionId, newId]);
        expect(yield* Ref.get(harness.connectedRoutes)).toContain(newId);
        expect(
          routesOf(yield* Ref.get(harness.storedTargets), environmentId).map(connectionRouteId),
        ).toEqual([BEARER_TARGET.connectionId, newId]);
        const controls = yield* Ref.get(harness.sessions);
        const active = controls.at(-1);
        expect(active).toBeDefined();
        yield* Deferred.fail(
          active!.closed,
          new ConnectionTransientError({ reason: "transport", detail: "Disconnected." }),
        );
        yield* TestClock.adjust("10 seconds");
        const connected = (yield* Ref.get(harness.connectedRoutes)).filter((id) => id === newId);
        expect(connected.length).toBeGreaterThan(1);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("replaces the LAN credential when the paired token changes", () =>
    Effect.gen(function* () {
      const environmentId = BEARER_TARGET.environmentId;
      const learnedId = `learned:${environmentId}:http://192.168.1.10:3773@${BEARER_TARGET.connectionId}`;
      const tailnet = new BearerConnectionProfile({
        ...BEARER_PROFILE,
        httpBaseUrl: "https://desk.tail1234.ts.net/",
        wsBaseUrl: "wss://desk.tail1234.ts.net/",
      });
      const learnedTarget = new BearerConnectionTarget({
        ...BEARER_TARGET,
        connectionId: learnedId,
      });
      const learnedProfile = new BearerConnectionProfile({
        connectionId: learnedId,
        environmentId,
        label: BEARER_TARGET.label,
        httpBaseUrl: "http://192.168.1.10:3773/",
        wsBaseUrl: "ws://192.168.1.10:3773/",
        learned: true,
        lanDpop: true,
      });
      const arrived = yield* Ref.make(0);
      const release = yield* Deferred.make<void>();
      const harness = yield* makeHarness(
        [BEARER_TARGET, learnedTarget],
        [tailnet, learnedProfile],
        [
          [BEARER_TARGET.connectionId, new BearerConnectionCredential({ token: "old-token" })],
          [
            `lan-credential:${BEARER_TARGET.connectionId}`,
            new BearerConnectionCredential({ token: "lan:old-token" }),
          ],
        ],
        {
          prepareRoute: () =>
            new ConnectionBlockedError({ reason: "configuration", detail: "offline" }),
          mintLanCredential: (input) =>
            Effect.gen(function* () {
              const count = yield* Ref.updateAndGet(arrived, (value) => value + 1);
              if (count >= 2) yield* Deferred.succeed(release, undefined);
              yield* Deferred.await(release);
              return `lan:${input.bearerToken}`;
            }),
        },
      );
      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        const registration = (token: string) =>
          new BearerConnectionRegistration({
            target: BEARER_TARGET,
            profile: tailnet,
            credential: new BearerConnectionCredential({ token }),
          });
        yield* Effect.all(
          [registry.register(registration("token-a")), registry.register(registration("token-b"))],
          { concurrency: "unbounded" },
        );
        const parent = Option.getOrThrow(
          yield* harness.credentialStore.get(BEARER_TARGET.connectionId),
        );
        const lan = Option.getOrThrow(
          yield* harness.credentialStore.get(`lan-credential:${BEARER_TARGET.connectionId}`),
        );
        if (
          parent._tag !== "BearerConnectionCredential" ||
          lan._tag !== "BearerConnectionCredential"
        ) {
          return yield* Effect.die("Expected bearer credentials for LAN minting.");
        }
        expect(parent.token === "token-a" || parent.token === "token-b").toBe(true);
        expect(lan.token).toBe(`lan:${parent.token}`);
        expect(lan.token).not.toBe("lan:old-token");
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("drops a LAN credential that no saved route still uses", () =>
    Effect.gen(function* () {
      const environmentId = BEARER_TARGET.environmentId;
      const learnedId = `learned:${environmentId}:http://192.168.1.10:3773@${BEARER_TARGET.connectionId}`;
      const tailnet = new BearerConnectionProfile({
        ...BEARER_PROFILE,
        httpBaseUrl: "https://desk.tail1234.ts.net/",
        wsBaseUrl: "wss://desk.tail1234.ts.net/",
      });
      const learnedTarget = new BearerConnectionTarget({
        ...BEARER_TARGET,
        connectionId: learnedId,
      });
      const learnedProfile = new BearerConnectionProfile({
        connectionId: learnedId,
        environmentId,
        label: BEARER_TARGET.label,
        httpBaseUrl: "http://192.168.1.10:3773/",
        wsBaseUrl: "ws://192.168.1.10:3773/",
        learned: true,
        lanDpop: true,
      });
      const harness = yield* makeHarness(
        [BEARER_TARGET, learnedTarget],
        [tailnet, learnedProfile],
        [
          [BEARER_TARGET.connectionId, BEARER_CREDENTIAL],
          [
            `lan-credential:${BEARER_TARGET.connectionId}`,
            new BearerConnectionCredential({ token: "lan-token" }),
          ],
        ],
        {
          directEndpoints: [],
          checkRoute: (route) => {
            const profile = Option.getOrNull(route.profile);
            return profile?._tag === "BearerConnectionProfile" &&
              profile.httpBaseUrl.startsWith("https:")
              ? "answered"
              : "silent";
          },
        },
      );
      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        yield* registry.start;
        yield* SubscriptionRef.changes(registry.entries).pipe(
          Stream.filter((entries) => {
            const entry = entries.get(environmentId);
            const routeIds = [
              entry?.target,
              ...(entry?.alternateRoutes ?? []).map((route) => route.target),
            ]
              .filter((target) => target !== undefined)
              .map(connectionRouteId);
            return routeIds.length > 0 && !routeIds.includes(learnedId);
          }),
          Stream.runHead,
        );
        expect(
          Option.isNone(
            yield* harness.credentialStore.get(`lan-credential:${BEARER_TARGET.connectionId}`),
          ),
        ).toBe(true);

        yield* harness.credentialStore.put(
          `lan-credential:${BEARER_TARGET.connectionId}`,
          new BearerConnectionCredential({ token: "orphan" }),
        );
        yield* registry.remove(environmentId);
        expect(
          Option.isNone(
            yield* harness.credentialStore.get(`lan-credential:${BEARER_TARGET.connectionId}`),
          ),
        ).toBe(true);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );
});
