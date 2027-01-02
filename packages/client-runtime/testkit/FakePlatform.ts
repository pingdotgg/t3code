import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { VcsListRefsResult } from "@t3tools/contracts/git";
import type { DesktopSshEnvironmentTarget } from "@t3tools/contracts/ipc";
import type {
  OrchestrationV2ShellSnapshot,
  OrchestrationV2ThreadDetailSnapshot,
} from "@t3tools/contracts/orchestrationV2";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Random from "effect/Random";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as TokenStore from "../src/authorization/tokenStore.ts";
import type {
  ConnectionCredential,
  ConnectionProfile,
  ConnectionRegistration,
  PlatformConnectionRegistration,
} from "../src/connection/catalog.ts";
import * as ConnectionCredentialStore from "../src/connection/credentialStore.ts";
import {
  ConnectionTransientError,
  type ConnectionAttemptError,
  type ConnectionTarget,
  type NetworkStatus,
  type PersistedConnectionTarget,
} from "../src/connection/model.ts";
import * as ConnectionProfileStore from "../src/connection/profileStore.ts";
import { connectionRouteId } from "../src/connection/routes.ts";
import {
  EMPTY_CONNECTION_CATALOG_DOCUMENT,
  markDpopTunnelFailedInCatalog,
  routesWithoutConnect,
} from "../src/platform/storageDocument.ts";
import {
  makePullRequestRoutingPermissions,
  PullRequestRoutingPermissions,
  type StoredPullRequestRoutingPermission,
} from "../src/connection/pullRequestRoutingPermissions.ts";
import * as Connectivity from "../src/connection/connectivity.ts";
import * as ConnectionWakeups from "../src/connection/wakeups.ts";
import * as ClientCapabilities from "../src/platform/capabilities.ts";
import * as Persistence from "../src/platform/persistence.ts";
import * as PlatformConnectionSource from "../src/platform/source.ts";
import type { AppStateSource } from "../src/rpc/backgroundActivity.ts";
import { EnvironmentQueryStore } from "../src/state/queryPersistence.ts";

export type InMemoryStorageLayer = Layer.Layer<
  | Persistence.ConnectionTargetStore
  | Persistence.ConnectionRegistrationStore
  | Persistence.EnvironmentCacheStore
  | ConnectionProfileStore.ConnectionProfileStore
  | ConnectionCredentialStore.ConnectionCredentialStore
  | TokenStore.RemoteDpopAccessTokenStore,
  ConnectionAttemptError
>;

export interface InMemoryStorage {
  readonly targetsByEnv: Map<EnvironmentId, Array<PersistedConnectionTarget>>;
  readonly disabledEnvs: Set<EnvironmentId>;
  readonly removedEnvs: Set<EnvironmentId>;
  readonly pinnedEnvs: Set<EnvironmentId>;
  readonly lastConnectedRoutes: Map<EnvironmentId, string>;
  readonly awaitLastConnectedRoute: (
    environmentId: EnvironmentId,
    expectedRouteId: string | undefined,
  ) => Effect.Effect<void>;
  readonly profiles: Map<string, ConnectionProfile>;
  readonly credentials: Map<string, ConnectionCredential>;
  readonly dpopTokens: Map<EnvironmentId, TokenStore.RemoteDpopAccessToken>;
  readonly shellCache: Map<EnvironmentId, Persistence.CachedShellSnapshot>;
  readonly threadCache: Map<string, OrchestrationV2ThreadDetailSnapshot>;
  readonly serverConfigCache: Map<EnvironmentId, ServerConfig>;
  readonly vcsRefsCache: Map<string, VcsListRefsResult>;
  readonly queryCache: Map<string, string>;
  readonly ownedDataCleared: Array<EnvironmentId>;
  readonly counters: {
    shellSaves: number;
    serverConfigSaves: number;
    threadLoads: number;
    threadSaves: number;
    threadRemoves: number;
    vcsRefsClears: number;
  };
  prRoutingPermissions: ReadonlyArray<StoredPullRequestRoutingPermission>;
  /** For a store that can name a config without reading it. */
  serverConfigs?:
    | Pick<Persistence.EnvironmentCacheStore["Service"], "knownServerConfig" | "keepServerConfigs">
    | undefined;
  beforeProfileGet?:
    | ((connectionId: string) => Effect.Effect<void, ConnectionAttemptError>)
    | undefined;
  beforeLoadThread?:
    | ((environmentId: EnvironmentId, threadId: ThreadId) => Effect.Effect<void>)
    | undefined;
  beforeLoadQuery?:
    | ((environmentId: EnvironmentId, key: string) => Effect.Effect<void>)
    | undefined;
  beforeSaveShell?:
    | ((
        environmentId: EnvironmentId,
        snapshot: OrchestrationV2ShellSnapshot,
        origin?: Persistence.CachedShellSnapshot["origin"],
      ) => Effect.Effect<void>)
    | undefined;
  /** Fault injection hooks (one-shot when cleared by caller or self-clearing). */
  beforeRegister?:
    | ((
        registration: ConnectionRegistration,
        routes: ReadonlyArray<PersistedConnectionTarget>,
      ) => Effect.Effect<void, Persistence.ConnectionPersistenceError>)
    | undefined;
  beforeSetRoutes?:
    | ((
        environmentId: EnvironmentId,
        routes: ReadonlyArray<PersistedConnectionTarget>,
      ) => Effect.Effect<void, Persistence.ConnectionPersistenceError>)
    | undefined;
  beforeRegistrationRemove?:
    | ((
        environmentId: EnvironmentId,
      ) => Effect.Effect<void, Persistence.ConnectionPersistenceError>)
    | undefined;
  /** Fails saves of T3 Connect tokens, as a locked Keychain does. */
  failsTokenSaves: boolean;
  /** What this client reads, where another tab has changed `dpopTokens` since. */
  cachedDpopTokens: ReadonlyMap<EnvironmentId, TokenStore.RemoteDpopAccessToken> | null;
  beforeCredentialPut?:
    | ((
        connectionId: string,
        credential: ConnectionCredential,
      ) => Effect.Effect<void, ConnectionAttemptError>)
    | undefined;
  beforePrPermissionWrite?:
    | ((
        next: ReadonlyArray<StoredPullRequestRoutingPermission>,
      ) => Effect.Effect<void, ConnectionAttemptError>)
    | undefined;
  /** Build Effect layers backed by this storage (can be called again to simulate app restart!). */
  readonly makeLayer: () => InMemoryStorageLayer;
}

const threadKey = (environmentId: EnvironmentId, threadId: ThreadId) =>
  `${environmentId}::${threadId}`;
const vcsKey = (environmentId: EnvironmentId, cwd: string) => `${environmentId}::${cwd}`;
const queryKey = (environmentId: EnvironmentId, key: string) => `${environmentId}::${key}`;

export const makeInMemoryStorage = (): InMemoryStorage => {
  const targetsByEnv = new Map<EnvironmentId, Array<PersistedConnectionTarget>>();
  const disabledEnvs = new Set<EnvironmentId>();
  const removedEnvs = new Set<EnvironmentId>();
  const unlistedEnvs = new Set<EnvironmentId>();
  const pinnedEnvs = new Set<EnvironmentId>();
  const lastConnectedRoutes = new Map<EnvironmentId, string>();
  const lastConnectedRouteWaiters = new Set<() => void>();
  const notifyLastConnectedRouteWaiters = () => {
    for (const notify of lastConnectedRouteWaiters) notify();
  };
  const awaitLastConnectedRoute = (
    environmentId: EnvironmentId,
    expectedRouteId: string | undefined,
  ) =>
    Effect.suspend(() => {
      if (lastConnectedRoutes.get(environmentId) === expectedRouteId) {
        return Effect.void;
      }
      return Effect.callback<void>((resume) => {
        const check = () => {
          if (lastConnectedRoutes.get(environmentId) === expectedRouteId) {
            lastConnectedRouteWaiters.delete(check);
            resume(Effect.void);
          }
        };
        lastConnectedRouteWaiters.add(check);
        return Effect.sync(() => {
          lastConnectedRouteWaiters.delete(check);
        });
      });
    });
  const profiles = new Map<string, ConnectionProfile>();
  const credentials = new Map<string, ConnectionCredential>();
  const dpopTokens = new Map<EnvironmentId, TokenStore.RemoteDpopAccessToken>();
  const shellCache = new Map<EnvironmentId, Persistence.CachedShellSnapshot>();
  const threadCache = new Map<string, OrchestrationV2ThreadDetailSnapshot>();
  const serverConfigCache = new Map<EnvironmentId, ServerConfig>();
  const vcsRefsCache = new Map<string, VcsListRefsResult>();
  const queryCache = new Map<string, string>();
  const ownedDataCleared: Array<EnvironmentId> = [];
  const counters = {
    shellSaves: 0,
    serverConfigSaves: 0,
    threadLoads: 0,
    threadSaves: 0,
    threadRemoves: 0,
    vcsRefsClears: 0,
  };

  const storage: InMemoryStorage = {
    targetsByEnv,
    disabledEnvs,
    removedEnvs,
    pinnedEnvs,
    lastConnectedRoutes,
    awaitLastConnectedRoute,
    profiles,
    credentials,
    dpopTokens,
    shellCache,
    threadCache,
    serverConfigCache,
    vcsRefsCache,
    queryCache,
    ownedDataCleared,
    counters,
    prRoutingPermissions: [],
    failsTokenSaves: false,
    cachedDpopTokens: null,
    makeLayer: () => {
      const targetStore = Layer.succeed(
        Persistence.ConnectionTargetStore,
        Persistence.ConnectionTargetStore.of({
          list: Effect.sync(() => {
            const all: Array<ConnectionTarget> = [];
            for (const routes of targetsByEnv.values()) {
              for (const route of routes) all.push(route);
            }
            return all;
          }),
          listDisabled: Effect.sync(() => Array.from(disabledEnvs)),
          listRemoved: Effect.sync(() => Array.from(removedEnvs)),
          listUnlisted: Effect.sync(() => Array.from(unlistedEnvs)),
          listPinned: Effect.sync(() => Array.from(pinnedEnvs)),
          listLastConnectedRoutes: Effect.sync(
            () => new Map<EnvironmentId, string>(lastConnectedRoutes),
          ),
        }),
      );

      const registrationStore = Layer.succeed(
        Persistence.ConnectionRegistrationStore,
        Persistence.ConnectionRegistrationStore.of({
          register: Effect.fn("InMemoryRegistrationStore.register")(
            function* (registration, routes) {
              if (storage.beforeRegister !== undefined) {
                yield* storage.beforeRegister(registration, routes);
              }
              const environmentId = registration.target.environmentId;
              const prevRoutes = targetsByEnv.get(environmentId) ?? [];
              const keptIds = new Set(
                routes.flatMap((route) =>
                  route._tag === "BearerConnectionTarget" || route._tag === "SshConnectionTarget"
                    ? [route.connectionId]
                    : [],
                ),
              );
              for (const prev of prevRoutes) {
                if (
                  (prev._tag === "BearerConnectionTarget" || prev._tag === "SshConnectionTarget") &&
                  !keptIds.has(prev.connectionId)
                ) {
                  profiles.delete(prev.connectionId);
                  credentials.delete(prev.connectionId);
                }
              }
              targetsByEnv.set(environmentId, [...routes]);
              removedEnvs.delete(environmentId);
              unlistedEnvs.delete(environmentId);
              if ("profile" in registration && registration.profile !== undefined) {
                profiles.set(registration.profile.connectionId, registration.profile);
              }
              if ("credential" in registration && registration.credential !== undefined) {
                const target = registration.target;
                if (
                  target._tag === "BearerConnectionTarget" ||
                  target._tag === "SshConnectionTarget"
                ) {
                  credentials.set(target.connectionId, registration.credential);
                }
              }
            },
          ),
          setRoutes: Effect.fn("InMemoryRegistrationStore.setRoutes")(
            function* (environmentId, routes) {
              if (storage.beforeSetRoutes !== undefined) {
                yield* storage.beforeSetRoutes(environmentId, routes);
              }
              const prevRoutes = targetsByEnv.get(environmentId) ?? [];
              const keptIds = new Set(
                routes.flatMap((route) =>
                  route._tag === "BearerConnectionTarget" || route._tag === "SshConnectionTarget"
                    ? [route.connectionId]
                    : [],
                ),
              );
              for (const prev of prevRoutes) {
                if (
                  (prev._tag === "BearerConnectionTarget" || prev._tag === "SshConnectionTarget") &&
                  !keptIds.has(prev.connectionId)
                ) {
                  profiles.delete(prev.connectionId);
                  credentials.delete(prev.connectionId);
                }
              }
              targetsByEnv.set(environmentId, [...routes]);
              const remembered = lastConnectedRoutes.get(environmentId);
              if (
                remembered !== undefined &&
                !routes.some((route) => connectionRouteId(route) === remembered)
              ) {
                lastConnectedRoutes.delete(environmentId);
              }
            },
          ),
          remove: Effect.fn("InMemoryRegistrationStore.remove")(function* (environmentId, options) {
            if (storage.beforeRegistrationRemove !== undefined) {
              yield* storage.beforeRegistrationRemove(environmentId);
            }
            const prevRoutes = targetsByEnv.get(environmentId) ?? [];
            const kept =
              options?.connectOnly === true
                ? routesWithoutConnect(prevRoutes, (connectionId) => profiles.get(connectionId))
                : [];
            for (const prev of prevRoutes) {
              if (kept.includes(prev)) continue;
              if (prev._tag === "BearerConnectionTarget" || prev._tag === "SshConnectionTarget") {
                profiles.delete(prev.connectionId);
                credentials.delete(prev.connectionId);
              }
            }
            if (kept.length > 0) {
              targetsByEnv.set(environmentId, [...kept]);
              dpopTokens.delete(environmentId);
              return;
            }
            targetsByEnv.delete(environmentId);
            disabledEnvs.delete(environmentId);
            dpopTokens.delete(environmentId);
            lastConnectedRoutes.delete(environmentId);
            if (options?.preservePin !== true) {
              pinnedEnvs.delete(environmentId);
            }
            (options?.connectOnly === true ? unlistedEnvs : removedEnvs).add(environmentId);
          }),
          setEnabled: (environmentId, enabled) =>
            Effect.sync(() => {
              if (enabled) disabledEnvs.delete(environmentId);
              else disabledEnvs.add(environmentId);
            }),
          forgetRemoved: Effect.sync(() => {
            removedEnvs.clear();
            unlistedEnvs.clear();
          }),
          setPinned: (environmentId, pinned) =>
            Effect.sync(() => {
              if (pinned) pinnedEnvs.add(environmentId);
              else pinnedEnvs.delete(environmentId);
            }),
          setLastConnectedRoute: (environmentId, routeId) =>
            Effect.sync(() => {
              if (routeId === null) {
                lastConnectedRoutes.delete(environmentId);
                notifyLastConnectedRouteWaiters();
                return;
              }
              const routes = targetsByEnv.get(environmentId) ?? [];
              if (routes.some((route) => connectionRouteId(route) === routeId)) {
                lastConnectedRoutes.set(environmentId, routeId);
                notifyLastConnectedRouteWaiters();
              }
            }),
        }),
      );

      const profileStore = Layer.succeed(
        ConnectionProfileStore.ConnectionProfileStore,
        ConnectionProfileStore.make({
          get: Effect.fn("InMemoryProfileStore.get")(function* (connectionId) {
            if (storage.beforeProfileGet !== undefined) {
              yield* storage.beforeProfileGet(connectionId);
            }
            return Option.fromNullishOr(profiles.get(connectionId));
          }),
          put: (profile) =>
            Effect.sync(() => {
              profiles.set(profile.connectionId, profile);
            }),
          remove: (connectionId) =>
            Effect.sync(() => {
              profiles.delete(connectionId);
            }),
        }),
      );

      const credentialStore = Layer.succeed(
        ConnectionCredentialStore.ConnectionCredentialStore,
        ConnectionCredentialStore.make({
          get: (connectionId) =>
            Effect.sync(() => Option.fromNullishOr(credentials.get(connectionId))),
          put: Effect.fn("InMemoryCredentialStore.put")(function* (connectionId, credential) {
            if (storage.beforeCredentialPut !== undefined) {
              yield* storage.beforeCredentialPut(connectionId, credential);
            }
            credentials.set(connectionId, credential);
          }),
          remove: (connectionId) =>
            Effect.sync(() => {
              credentials.delete(connectionId);
            }),
        }),
      );

      const saveToken = Effect.fnUntraced(function* (token: TokenStore.RemoteDpopAccessToken) {
        if (storage.failsTokenSaves) {
          return yield* new ConnectionTransientError({
            reason: "remote-unavailable",
            detail: "The Keychain is locked.",
          });
        }
        dpopTokens.set(token.environmentId, token);
      });
      const tokenStore = Layer.succeed(
        TokenStore.RemoteDpopAccessTokenStore,
        TokenStore.make({
          get: (environmentId) =>
            Effect.sync(() =>
              Option.fromNullishOr((storage.cachedDpopTokens ?? dpopTokens).get(environmentId)),
            ),
          put: saveToken,
          putIfUnchanged: Effect.fnUntraced(function* (token, expected) {
            const unchanged = dpopTokens.get(token.environmentId)?.accessToken === expected;
            if (unchanged) yield* saveToken(token);
            storage.cachedDpopTokens = null;
            return unchanged;
          }),
          markTunnelFailed: (environmentId, tunnelUrl) =>
            Effect.sync(() => {
              const document = {
                ...EMPTY_CONNECTION_CATALOG_DOCUMENT,
                remoteDpopTokens: [...dpopTokens.values()],
              };
              for (const token of markDpopTunnelFailedInCatalog(document, environmentId, tunnelUrl)
                .remoteDpopTokens) {
                dpopTokens.set(token.environmentId, token);
              }
            }),
          remove: (environmentId) =>
            Effect.sync(() => {
              dpopTokens.delete(environmentId);
            }),
        }),
      );

      const cacheStore = Layer.succeed(
        Persistence.EnvironmentCacheStore,
        Persistence.EnvironmentCacheStore.of({
          loadShell: (environmentId) =>
            Effect.sync(() => Option.fromNullishOr(shellCache.get(environmentId))),
          saveShell: Effect.fn("InMemoryCacheStore.saveShell")(
            function* (environmentId, snapshot, origin) {
              if (storage.beforeSaveShell !== undefined) {
                yield* storage.beforeSaveShell(environmentId, snapshot, origin);
              }
              counters.shellSaves += 1;
              shellCache.set(environmentId, {
                ...snapshot,
                ...(origin === undefined ? {} : { origin }),
              });
            },
          ),
          loadThread: Effect.fn("InMemoryCacheStore.loadThread")(
            function* (environmentId, threadId) {
              if (storage.beforeLoadThread !== undefined) {
                yield* storage.beforeLoadThread(environmentId, threadId);
              }
              counters.threadLoads += 1;
              return Option.fromNullishOr(threadCache.get(threadKey(environmentId, threadId)));
            },
          ),
          saveThread: (environmentId, snapshot) =>
            Effect.sync(() => {
              counters.threadSaves += 1;
              threadCache.set(threadKey(environmentId, snapshot.projection.thread.id), snapshot);
            }),
          saveThreadIfNewer: (environmentId, snapshot, wanted) =>
            Effect.sync(() => {
              const key = threadKey(environmentId, snapshot.projection.thread.id);
              const stored = threadCache.get(key);
              const sameLog =
                stored?.eventLogId === undefined ||
                snapshot.eventLogId === undefined ||
                stored.eventLogId === snapshot.eventLogId;
              if (
                !wanted() ||
                (sameLog && (stored?.snapshotSequence ?? -1) >= snapshot.snapshotSequence)
              )
                return false;
              counters.threadSaves += 1;
              threadCache.set(key, snapshot);
              return true;
            }),
          removeThread: (environmentId, threadId) =>
            Effect.sync(() => {
              counters.threadRemoves += 1;
              threadCache.delete(threadKey(environmentId, threadId));
            }),
          loadServerConfig: (environmentId) =>
            Effect.sync(() => Option.fromNullishOr(serverConfigCache.get(environmentId))),
          knownServerConfig: (environmentId) =>
            storage.serverConfigs?.knownServerConfig?.(environmentId) ?? Effect.undefined,
          keepServerConfigs: (environmentId) =>
            storage.serverConfigs?.keepServerConfigs?.(environmentId) ?? (() => {}),
          saveServerConfig: (environmentId, config) =>
            Effect.sync(() => {
              counters.serverConfigSaves += 1;
              serverConfigCache.set(environmentId, config);
            }),
          loadVcsRefs: (environmentId, cwd) =>
            Effect.sync(() => Option.fromNullishOr(vcsRefsCache.get(vcsKey(environmentId, cwd)))),
          saveVcsRefs: (environmentId, cwd, refs) =>
            Effect.sync(() => {
              vcsRefsCache.set(vcsKey(environmentId, cwd), refs);
            }),
          removeVcsRefs: (environmentId, cwd) =>
            Effect.sync(() => {
              vcsRefsCache.delete(vcsKey(environmentId, cwd));
            }),
          clearVcsRefs: (environmentId) =>
            Effect.sync(() => {
              counters.vcsRefsClears += 1;
              const prefix = `${environmentId}::`;
              for (const key of Array.from(vcsRefsCache.keys())) {
                if (key.startsWith(prefix)) vcsRefsCache.delete(key);
              }
            }),
          clear: (environmentId) =>
            Effect.sync(() => {
              shellCache.delete(environmentId);
              serverConfigCache.delete(environmentId);
              const prefix = `${environmentId}::`;
              for (const key of Array.from(threadCache.keys())) {
                if (key.startsWith(prefix)) threadCache.delete(key);
              }
              for (const key of Array.from(vcsRefsCache.keys())) {
                if (key.startsWith(prefix)) vcsRefsCache.delete(key);
              }
              for (const key of Array.from(queryCache.keys())) {
                if (key.startsWith(prefix)) queryCache.delete(key);
              }
            }),
        }),
      );

      const queryStore = Layer.succeed(EnvironmentQueryStore, {
        load: (environmentId, key) =>
          (storage.beforeLoadQuery?.(environmentId, key) ?? Effect.void).pipe(
            Effect.andThen(
              Effect.sync(() => Option.fromNullishOr(queryCache.get(queryKey(environmentId, key)))),
            ),
          ),
        save: (environmentId, key, payload) =>
          Effect.sync(() => {
            queryCache.set(queryKey(environmentId, key), payload);
          }),
      });

      const ownedDataCleanup = Layer.succeed(Persistence.EnvironmentOwnedDataCleanup, {
        clear: (environmentId) =>
          Effect.sync(() => {
            ownedDataCleared.push(environmentId);
          }),
      });

      const prPermissions = Layer.effect(
        PullRequestRoutingPermissions,
        makePullRequestRoutingPermissions({
          read: Effect.sync(() => storage.prRoutingPermissions),
          write: Effect.fn("InMemoryPrPermissions.write")(function* (next) {
            if (storage.beforePrPermissionWrite !== undefined) {
              yield* storage.beforePrPermissionWrite(next);
            }
            storage.prRoutingPermissions = next;
          }),
        }),
      );

      return Layer.mergeAll(
        targetStore,
        registrationStore,
        profileStore,
        credentialStore,
        tokenStore,
        cacheStore,
        queryStore,
        ownedDataCleanup,
        prPermissions,
      );
    },
  };

  return storage;
};

export interface FakePlatform {
  readonly storage: InMemoryStorage;
  readonly setNetworkStatus: (status: NetworkStatus) => Effect.Effect<void>;
  /** Crash the active connectivity change stream with a defect to verify self-healing resubscription. */
  readonly crashConnectivityStream: () => Effect.Effect<void>;
  readonly emitWakeup: (wakeup: ConnectionWakeups.ConnectionWakeup) => Effect.Effect<void>;
  readonly setPlatformRegistrations: (
    registrations: ReadonlyArray<PlatformConnectionRegistration>,
  ) => Effect.Effect<void>;
  readonly signInCloud: (accountId: string, clerkToken?: string) => void;
  /** Clerk stops proving the sign-in. This device has not noticed, and still shows the account. */
  readonly signOutElsewhere: () => void;
  readonly signOutCloud: () => void;
  /** Whether Clerk has loaded. Until then a launch knows the account, and no token arrives. */
  readonly setClerkLoaded: (loaded: boolean) => void;
  readonly setCloudPending: () => void;
  readonly setDeviceId: (deviceId: string | null) => void;
  readonly setPrimaryBearerToken: (token: string | null) => void;
  readonly appState: AppStateSource & { readonly set: (state: string) => void };
  readonly ssh: {
    readonly disconnectCalls: Array<DesktopSshEnvironmentTarget>;
    readonly tunnelClaims: Array<boolean>;
    readonly prepareCalls: Array<{
      readonly connectionId: string;
      readonly expectedEnvironmentId: EnvironmentId;
      readonly target: DesktopSshEnvironmentTarget;
      readonly bearerToken: string | undefined;
    }>;
    setProvisionHandler: (
      handler: ClientCapabilities.SshEnvironmentGateway["Service"]["provision"],
    ) => void;
    setPrepareHandler: (
      handler: ClientCapabilities.SshEnvironmentGateway["Service"]["prepare"],
    ) => void;
  };
  readonly makeLayer: () => Layer.Layer<
    | Connectivity.Connectivity
    | ConnectionWakeups.ConnectionWakeups
    | PlatformConnectionSource.PlatformConnectionSource
    | ClientCapabilities.CloudSession
    | ClientCapabilities.RelayDeviceIdentity
    | ClientCapabilities.PrimaryEnvironmentAuth
    | ClientCapabilities.ClientPresentation
    | ClientCapabilities.SshEnvironmentGateway
    | Persistence.ConnectionTargetStore
    | Persistence.ConnectionRegistrationStore
    | Persistence.EnvironmentCacheStore
    | ConnectionProfileStore.ConnectionProfileStore
    | ConnectionCredentialStore.ConnectionCredentialStore
    | TokenStore.RemoteDpopAccessTokenStore,
    ConnectionAttemptError
  >;
}

/** An unsigned token in the shape Clerk issues, naming its account. */
export const fakeClerkToken = (accountId: string) =>
  [{ alg: "RS256" }, { sub: accountId }]
    .map((part) => btoa(JSON.stringify(part)).replace(/=+$/u, ""))
    .concat("c2ln")
    .join(".");

/** Deterministic Random (returns 1.0 for max jitter) so backoff math is exact under TestClock. */
export const layerDeterministicRandom = Layer.succeed(Random.Random, {
  nextDoubleUnsafe: () => 1,
  nextIntUnsafe: () => 1,
});

export const makeFakePlatform = Effect.fn("ClientTestkit.makeFakePlatform")(function* (
  options: {
    readonly initialNetworkStatus?: NetworkStatus;
    readonly initialCloudAccount?: { readonly accountId: string; readonly clerkToken?: string };
    readonly initialPlatformRegistrations?: ReadonlyArray<PlatformConnectionRegistration>;
    readonly clientMetadata?: ClientCapabilities.ClientPresentation["Service"]["metadata"];
    readonly storage?: InMemoryStorage;
  } = {},
) {
  const storage = options.storage ?? makeInMemoryStorage();
  const networkRef = yield* SubscriptionRef.make<NetworkStatus>(
    options.initialNetworkStatus ?? "online",
  );
  const connectivityEvents = yield* PubSub.unbounded<
    { readonly _tag: "status"; readonly status: NetworkStatus } | { readonly _tag: "crash" }
  >();
  const wakeupsPubSub = yield* PubSub.unbounded<ConnectionWakeups.ConnectionWakeup>();
  const platformRegistrationsRef = yield* SubscriptionRef.make<
    ReadonlyArray<PlatformConnectionRegistration>
  >(options.initialPlatformRegistrations ?? []);

  let cloudState:
    | {
        readonly kind: "signed-in";
        readonly identity: ClientCapabilities.CloudSessionIdentity;
        readonly clerkToken: string;
      }
    | { readonly kind: "signed-out" }
    | { readonly kind: "pending" } =
    options.initialCloudAccount !== undefined
      ? {
          kind: "signed-in",
          identity: { accountId: options.initialCloudAccount.accountId },
          clerkToken:
            options.initialCloudAccount.clerkToken ??
            fakeClerkToken(options.initialCloudAccount.accountId),
        }
      : { kind: "signed-out" };
  let signedOutElsewhere = false;
  let clerkLoaded = true;
  const clerkWaiters = new Set<() => void>();
  let deviceId: string | null = "device-1";
  let primaryBearerToken: string | null = null;

  let currentAppState = "active";
  const appStateListeners = new Set<(state: string) => void>();
  const appState: FakePlatform["appState"] = {
    current: () => currentAppState,
    onChange: (listener) => {
      appStateListeners.add(listener);
      return () => {
        appStateListeners.delete(listener);
      };
    },
    set: (next) => {
      currentAppState = next;
      for (const listener of Array.from(appStateListeners)) {
        listener(next);
      }
    },
  };

  const disconnectCalls: Array<DesktopSshEnvironmentTarget> = [];
  const tunnelClaims: Array<boolean> = [];
  const prepareCalls: FakePlatform["ssh"]["prepareCalls"] = [];
  let provisionHandler: ClientCapabilities.SshEnvironmentGateway["Service"]["provision"] = () =>
    Effect.die(new Error("SSH provision handler not configured for this test"));
  let prepareHandler: ClientCapabilities.SshEnvironmentGateway["Service"]["prepare"] = () =>
    Effect.die(new Error("SSH prepare handler not configured for this test"));

  const clientMetadata = options.clientMetadata ?? {
    surface: "web",
    deviceType: "desktop",
    label: "Test Client",
    os: "macos",
  };

  const makeLayer: FakePlatform["makeLayer"] = () =>
    Layer.mergeAll(
      storage.makeLayer(),
      Connectivity.layer({
        status: SubscriptionRef.get(networkRef),
        changes: Stream.fromPubSub(connectivityEvents).pipe(
          Stream.mapEffect((event) =>
            event._tag === "crash"
              ? Effect.die(new Error("Connectivity stream crashed"))
              : Effect.succeed(event.status),
          ),
        ),
      }),
      ConnectionWakeups.layer({
        changes: Stream.fromPubSub(wakeupsPubSub),
        appState,
      }),
      Layer.succeed(
        PlatformConnectionSource.PlatformConnectionSource,
        PlatformConnectionSource.PlatformConnectionSource.of({
          registrations: SubscriptionRef.changes(platformRegistrationsRef),
        }),
      ),
      Layer.succeed(
        ClientCapabilities.CloudSession,
        ClientCapabilities.CloudSession.of({
          identity: Effect.sync(() =>
            cloudState.kind === "signed-in" ? Option.some(cloudState.identity) : Option.none(),
          ),
          signIn: Effect.sync(() =>
            cloudState.kind === "signed-in" && clerkLoaded
              ? Option.some({
                  id: "sign-in-1",
                  proveLive: Effect.sync(() =>
                    signedOutElsewhere ? Option.none() : Option.some("live-sign-in-1"),
                  ),
                })
              : Option.none(),
          ),
          clerkToken: Effect.suspend(() =>
            cloudState.kind === "signed-in"
              ? (clerkLoaded
                  ? Effect.void
                  : Effect.callback<void>((resume) => {
                      clerkWaiters.add(() => resume(Effect.void));
                    })
                ).pipe(Effect.as(cloudState.clerkToken))
              : Effect.die(new Error(`CloudSession clerkToken requested while ${cloudState.kind}`)),
          ),
        }),
      ),
      Layer.succeed(
        ClientCapabilities.RelayDeviceIdentity,
        ClientCapabilities.RelayDeviceIdentity.of({
          deviceId: Effect.sync(() => Option.fromNullishOr(deviceId)),
        }),
      ),
      Layer.succeed(
        ClientCapabilities.PrimaryEnvironmentAuth,
        ClientCapabilities.PrimaryEnvironmentAuth.of({
          bearerToken: Effect.sync(() => Option.fromNullishOr(primaryBearerToken)),
        }),
      ),
      Layer.succeed(
        ClientCapabilities.ClientPresentation,
        ClientCapabilities.ClientPresentation.of({ metadata: clientMetadata }),
      ),
      Layer.succeed(
        ClientCapabilities.SshEnvironmentGateway,
        ClientCapabilities.SshEnvironmentGateway.of({
          provision: (target, expectedEnvironmentId) =>
            provisionHandler(target, expectedEnvironmentId),
          prepare: (input) => {
            prepareCalls.push({
              connectionId: input.connectionId,
              expectedEnvironmentId: input.expectedEnvironmentId,
              target: input.target,
              bearerToken: input.bearerToken,
            });
            return prepareHandler(input);
          },
          disconnect: (target) =>
            Effect.sync(() => {
              disconnectCalls.push(target);
            }),
        }),
      ),
    );

  return {
    storage,
    setNetworkStatus: Effect.fn("FakePlatform.setNetworkStatus")(function* (status) {
      yield* SubscriptionRef.set(networkRef, status);
      yield* PubSub.publish(connectivityEvents, { _tag: "status", status });
    }),
    crashConnectivityStream: () => PubSub.publish(connectivityEvents, { _tag: "crash" }),
    emitWakeup: (wakeup) => PubSub.publish(wakeupsPubSub, wakeup),
    setPlatformRegistrations: (registrations) =>
      SubscriptionRef.set(platformRegistrationsRef, registrations),
    signInCloud: (accountId, clerkToken = fakeClerkToken(accountId)) => {
      cloudState = { kind: "signed-in", identity: { accountId }, clerkToken };
    },
    signOutElsewhere: () => {
      signedOutElsewhere = true;
    },
    setClerkLoaded: (loaded) => {
      clerkLoaded = loaded;
      if (!loaded) return;
      for (const wake of clerkWaiters) wake();
      clerkWaiters.clear();
    },
    signOutCloud: () => {
      cloudState = { kind: "signed-out" };
    },
    setCloudPending: () => {
      cloudState = { kind: "pending" };
    },
    setDeviceId: (next) => {
      deviceId = next;
    },
    setPrimaryBearerToken: (token) => {
      primaryBearerToken = token;
    },
    appState,
    ssh: {
      disconnectCalls,
      tunnelClaims,
      prepareCalls,
      setProvisionHandler: (handler) => {
        provisionHandler = handler;
      },
      setPrepareHandler: (handler) => {
        prepareHandler = handler;
      },
    },
    makeLayer,
  } satisfies FakePlatform;
});
