import {
  ConnectionCatalogDocument,
  EMPTY_CONNECTION_CATALOG_DOCUMENT,
  PlatformConnectionSource,
  Persistence,
  ClientCapabilities,
  putRemoteDpopTokenInCatalog,
  registerConnectionInCatalog,
  removeCatalogValue,
  removeConnectionFromCatalog,
  replaceCatalogValue,
  forgetRemovedConnectionsInCatalog,
  setConnectionEnabledInCatalog,
  setConnectionPinnedInCatalog,
  setRoutesInCatalog,
} from "@t3tools/client-runtime/platform";
import { TokenStore } from "@t3tools/client-runtime/authorization";
import {
  ConnectionBlockedError,
  ConnectionTransientError,
  Connectivity,
  CredentialStore,
  makePullRequestRoutingPermissions,
  mapRemoteEnvironmentError,
  PullRequestRoutingPermissions,
  StoredPullRequestRoutingPermission,
  PrimaryConnectionRegistration,
  PrimaryConnectionTarget,
  ProfileStore,
  Wakeups,
} from "@t3tools/client-runtime/connection";
import { fetchRemoteEnvironmentDescriptor } from "@t3tools/client-runtime/environment";
import { DpopProof, ManagedRelay } from "@t3tools/client-runtime/relay";
import { layerRemoteHttpClient } from "@t3tools/client-runtime/rpc";
import { RelayWebClientId } from "@t3tools/contracts/relay";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Signature from "effect/crypto/Signature";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as Socket from "effect/socket/Socket";

import { msg } from "gt-i18n";

import { loadOrCreateProofKey } from "../../cloud/dpop.ts";
import { isHostedStaticApp } from "../../cloud/hostedApp.ts";
import { hasCloudPublicConfig, resolveCloudPublicConfig } from "../../cloud/publicConfig.ts";
import { desktopBridge } from "../../lib/desktop.ts";
import * as CloudAuth from "../CloudAuth.ts";
import * as EnvironmentCacheStore from "./cacheStore.ts";
import { currentClientMetadata } from "./clientMetadata.ts";
import * as DesktopConnection from "./desktop.ts";

// Its own key: apps/web keeps its catalog in IndexedDB, and the two apps must not share one. In
// Electron both keep it in the desktop's secure store, as only one of them runs in a profile.
const CATALOG_KEY = "t3code:web-effect:connection-catalog";
const CatalogJson = Schema.fromJsonString(ConnectionCatalogDocument);
const decodeCatalog = Schema.decodeUnknownEffect(CatalogJson);
const encodeCatalog = Schema.encodeEffect(CatalogJson);

// Its own key, as the catalog's: which machines may read each other's pull requests.
const PULL_REQUEST_ROUTING_KEY = "t3code:web-effect:pull-request-routing";
const PullRequestRoutingJson = Schema.fromJsonString(
  Schema.Array(StoredPullRequestRoutingPermission),
);
const decodePullRequestRouting = Schema.decodeUnknownEffect(PullRequestRoutingJson);
const encodePullRequestRouting = Schema.encodeEffect(PullRequestRoutingJson);

const storageError = (cause: unknown) =>
  new ConnectionTransientError({
    reason: "remote-unavailable",
    detail: `Could not use saved connections: ${String(cause)}`,
  });

interface CatalogBackend {
  readonly read: Effect.Effect<string | null, ConnectionTransientError>;
  readonly write: (
    raw: string,
    sshTunnelClaim?: string,
  ) => Effect.Effect<void, ConnectionTransientError>;
}

const browserCatalogBackend: CatalogBackend = {
  read: Effect.try({
    try: () => window.localStorage.getItem(CATALOG_KEY),
    catch: storageError,
  }),
  write: (raw) =>
    Effect.try({
      try: () => window.localStorage.setItem(CATALOG_KEY, raw),
      catch: storageError,
    }),
};

// The desktop keeps saved connections (and their credentials) encrypted, and settles an SSH add's
// tunnel claim with the save that records it.
const desktopCatalogBackend = (bridge: NonNullable<typeof desktopBridge>): CatalogBackend => ({
  read: Effect.tryPromise({ try: () => bridge.getConnectionCatalog(), catch: storageError }),
  write: (raw, sshTunnelClaim) =>
    Effect.tryPromise({
      try: () => bridge.setConnectionCatalog(raw, sshTunnelClaim),
      catch: storageError,
    }).pipe(
      Effect.flatMap((stored) =>
        stored
          ? Effect.void
          : Effect.fail(
              storageError(msg("Desktop secure storage is unavailable in this system context.")),
            ),
      ),
    ),
});

/** The connection catalog, cached in memory and written behind a lock. */
const makeCatalog = Effect.gen(function* () {
  const backend =
    desktopBridge === undefined ? browserCatalogBackend : desktopCatalogBackend(desktopBridge);
  const state = yield* Ref.make(Option.none<ConnectionCatalogDocument>());
  const lock = yield* Semaphore.make(1);
  // Other tabs and windows write this document too. `stored` skips the cached copy, so a write
  // here starts from their changes and does not undo them, such as a removal record.
  const load = Effect.fnUntraced(function* (stored: boolean) {
    const cached = yield* Ref.get(state);
    if (!stored && Option.isSome(cached)) return cached.value;
    const raw = yield* backend.read.pipe(Effect.orElseSucceed(() => null));
    const catalog =
      raw === null || raw.trim() === ""
        ? EMPTY_CONNECTION_CATALOG_DOCUMENT
        : yield* decodeCatalog(raw).pipe(
            Effect.tapError((error) =>
              Effect.logWarning("Discarding a corrupt connection catalog.", { error }),
            ),
            Effect.orElseSucceed(() => EMPTY_CONNECTION_CATALOG_DOCUMENT),
          );
    yield* Ref.set(state, Option.some(catalog));
    return catalog;
  });
  const read = lock.withPermits(1)(load(false));
  const readStored = lock.withPermits(1)(load(true));
  const update = (
    transform: (catalog: ConnectionCatalogDocument) => ConnectionCatalogDocument,
    sshTunnelClaim?: string,
  ) =>
    lock.withPermits(1)(
      Effect.gen(function* () {
        const next = transform(yield* load(true));
        const raw = yield* encodeCatalog(next).pipe(Effect.mapError(storageError));
        yield* backend.write(raw, sshTunnelClaim);
        yield* Ref.set(state, Option.some(next));
      }),
    );
  return { read, readStored, update };
});

const persistenceError =
  (operation: Persistence.ConnectionPersistenceError["operation"]) => (cause: unknown) =>
    new Persistence.ConnectionPersistenceError({ operation, message: String(cause) });

const layerStorage = Layer.effectContext(
  Effect.gen(function* () {
    const catalog = yield* makeCatalog;
    const targets = Persistence.ConnectionTargetStore.of({
      list: catalog.read.pipe(
        Effect.map((document) => document.targets),
        Effect.mapError(persistenceError("list-targets")),
      ),
      listDisabled: catalog.read.pipe(
        Effect.map((document) => document.disabledEnvironmentIds),
        Effect.mapError(persistenceError("list-disabled-targets")),
      ),
      listRemoved: catalog.readStored.pipe(
        Effect.map((document) => document.removedEnvironmentIds ?? []),
        Effect.mapError(persistenceError("list-targets")),
      ),
      listPinned: catalog.read.pipe(
        Effect.map((document) => document.pinnedEnvironmentIds),
        Effect.mapError(persistenceError("list-pinned-targets")),
      ),
    });
    const registrations = Persistence.ConnectionRegistrationStore.of({
      register: Effect.fn("ConnectionRegistrationStore.register")(
        function (registration, routes, sshTunnelClaim) {
          return catalog
            .update(
              (document) => registerConnectionInCatalog(document, registration, routes),
              sshTunnelClaim,
            )
            .pipe(Effect.mapError(persistenceError("register-connection")));
        },
      ),
      setRoutes: Effect.fn("ConnectionRegistrationStore.setRoutes")(
        function (environmentId, routes) {
          return catalog
            .update((document) => setRoutesInCatalog(document, environmentId, routes))
            .pipe(Effect.mapError(persistenceError("set-connection-routes")));
        },
      ),
      remove: Effect.fn("ConnectionRegistrationStore.remove")(function (environmentId, options) {
        return catalog
          .update((document) => removeConnectionFromCatalog(document, environmentId, options))
          .pipe(Effect.mapError(persistenceError("remove-connection")));
      }),
      setEnabled: Effect.fn("ConnectionRegistrationStore.setEnabled")(
        function (environmentId, enabled) {
          return catalog
            .update((document) => setConnectionEnabledInCatalog(document, environmentId, enabled))
            .pipe(Effect.mapError(persistenceError("set-connection-enabled")));
        },
      ),
      forgetRemoved: catalog
        .update(forgetRemovedConnectionsInCatalog)
        .pipe(Effect.mapError(persistenceError("remove-connection"))),
      setPinned: Effect.fn("ConnectionRegistrationStore.setPinned")(
        function (environmentId, pinned) {
          return catalog
            .update((document) => setConnectionPinnedInCatalog(document, environmentId, pinned))
            .pipe(Effect.mapError(persistenceError("set-connection-pinned")));
        },
      ),
    });
    const profiles = ProfileStore.make({
      get: (connectionId) =>
        catalog.read.pipe(
          Effect.map((document) =>
            Option.fromUndefinedOr(
              document.profiles.find((profile) => profile.connectionId === connectionId),
            ),
          ),
        ),
      put: (profile) =>
        catalog.update((document) => ({
          ...document,
          profiles: replaceCatalogValue(document.profiles, (value) => value.connectionId, profile),
        })),
      remove: (connectionId) =>
        catalog.update((document) => ({
          ...document,
          profiles: removeCatalogValue(
            document.profiles,
            (value) => value.connectionId,
            connectionId,
          ),
        })),
    });
    const credentials = CredentialStore.make({
      get: (connectionId) =>
        catalog.read.pipe(
          Effect.map((document) =>
            Option.fromUndefinedOr(
              document.credentials.find((entry) => entry.connectionId === connectionId)?.credential,
            ),
          ),
        ),
      put: (connectionId, credential) =>
        catalog.update((document) => ({
          ...document,
          credentials: replaceCatalogValue(document.credentials, (value) => value.connectionId, {
            connectionId,
            credential,
          }),
        })),
      remove: (connectionId) =>
        catalog.update((document) => ({
          ...document,
          credentials: removeCatalogValue(
            document.credentials,
            (value) => value.connectionId,
            connectionId,
          ),
        })),
    });
    const tokens = TokenStore.make({
      get: (environmentId) =>
        catalog.read.pipe(
          Effect.map((document) =>
            Option.fromUndefinedOr(
              document.remoteDpopTokens.find((token) => token.environmentId === environmentId),
            ),
          ),
        ),
      put: (token) => catalog.update((document) => putRemoteDpopTokenInCatalog(document, token)),
      remove: (environmentId) =>
        catalog.update((document) => ({
          ...document,
          remoteDpopTokens: removeCatalogValue(
            document.remoteDpopTokens,
            (value) => value.environmentId,
            environmentId,
          ),
        })),
    });
    const cache = yield* EnvironmentCacheStore.make;
    const pullRequestRouting = yield* makePullRequestRoutingPermissions({
      read: Effect.try({
        try: () => window.localStorage.getItem(PULL_REQUEST_ROUTING_KEY),
        catch: storageError,
      }).pipe(
        Effect.flatMap((raw) =>
          raw === null ? Effect.succeed([]) : decodePullRequestRouting(raw),
        ),
        Effect.orElseSucceed((): ReadonlyArray<StoredPullRequestRoutingPermission> => []),
      ),
      write: (permissions) =>
        encodePullRequestRouting(permissions).pipe(
          Effect.mapError(storageError),
          Effect.flatMap((raw) =>
            Effect.try({
              try: () => window.localStorage.setItem(PULL_REQUEST_ROUTING_KEY, raw),
              catch: storageError,
            }),
          ),
        ),
    });
    return Context.make(Persistence.ConnectionTargetStore, targets).pipe(
      Context.add(PullRequestRoutingPermissions, pullRequestRouting),
      Context.add(Persistence.ConnectionRegistrationStore, registrations),
      Context.add(ProfileStore.ConnectionProfileStore, profiles),
      Context.add(CredentialStore.ConnectionCredentialStore, credentials),
      Context.add(TokenStore.RemoteDpopAccessTokenStore, tokens),
      Context.add(Persistence.EnvironmentCacheStore, cache),
    );
  }),
);

const windowEvents = <A>(
  eventTarget: () => EventTarget,
  type: string,
  value: A,
  when: () => boolean = () => true,
): Stream.Stream<A> =>
  Stream.callback<A>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const listener = () => {
          if (when()) Queue.offerUnsafe(queue, value);
        };
        const target = eventTarget();
        target.addEventListener(type, listener);
        return { target, listener };
      }),
      ({ target, listener }) => Effect.sync(() => target.removeEventListener(type, listener)),
    ).pipe(Effect.asVoid),
  );

const layerConnectivity = Connectivity.layer({
  status: Effect.sync(() => (navigator.onLine ? "online" : "offline")),
  changes: Stream.merge(
    windowEvents(() => window, "online", "online" as const),
    windowEvents(() => window, "offline", "offline" as const),
  ),
});

const isVisible = () => document.visibilityState === "visible";

const layerWakeups = Wakeups.layer({
  changes: Stream.merge(
    windowEvents(() => document, "visibilitychange", "application-active" as const, isVisible),
    // A window left visible beside another app never fires visibilitychange when refocused.
    windowEvents(() => window, "focus", "application-focused" as const, isVisible),
  ),
});

const unsupported = (detail: string) =>
  new ConnectionBlockedError({ reason: "unsupported", detail });

const sshNeedsDesktop = msg("SSH environments are only available in the desktop app.");

const ANALYTICS_DEVICE_ID_KEY = "t3code:analytics-device-id";

// apps/web's id, kept as long as this profile's site data; blocked storage only drops it.
const analyticsDevice = {
  id: Effect.sync(
    Option.liftThrowable(() => {
      const existing = window.localStorage.getItem(ANALYTICS_DEVICE_ID_KEY);
      if (existing) return existing;
      const created = SecureRandom.uuidV4Unsafe();
      window.localStorage.setItem(ANALYTICS_DEVICE_ID_KEY, created);
      return created;
    }),
  ),
};

const layerCapabilities = Layer.effectContext(
  Effect.gen(function* () {
    const cloudAuth = yield* CloudAuth.CloudAuth;
    // The page's own server authenticates by cookie; the desktop's issues the shell a bearer.
    const primaryAuth =
      desktopBridge === undefined
        ? { bearerToken: Effect.succeedNone }
        : yield* DesktopConnection.makePrimaryEnvironmentAuth(desktopBridge);
    const sshGateway =
      desktopBridge === undefined
        ? {
            provision: () => Effect.fail(unsupported(sshNeedsDesktop)),
            prepare: () => Effect.fail(unsupported(sshNeedsDesktop)),
            disconnect: () => Effect.void,
          }
        : yield* DesktopConnection.makeSshEnvironmentGateway(desktopBridge);
    let identity: { readonly accountId: string } | undefined;
    return Context.make(ClientCapabilities.ClientPresentation, {
      metadata: currentClientMetadata(),
    }).pipe(
      Context.add(ClientCapabilities.AnalyticsDevice, analyticsDevice),
      Context.add(ClientCapabilities.PrimaryEnvironmentAuth, primaryAuth),
      Context.add(ClientCapabilities.CloudSession, {
        // client-runtime compares identities by reference to notice an account switch, so one
        // account keeps one object.
        identity: cloudAuth.accountId.pipe(
          Effect.map(
            Option.map((accountId) => {
              if (identity?.accountId !== accountId) identity = { accountId };
              return identity;
            }),
          ),
        ),
        clerkToken: cloudAuth.relayToken.pipe(
          Effect.mapError((error) =>
            error.reason === "timeout" || error.reason === "unavailable"
              ? new ConnectionTransientError({ reason: "network", detail: error.message })
              : new ConnectionBlockedError({
                  reason: error.reason === "disabled" ? "unsupported" : "authentication",
                  detail:
                    error.reason === "disabled"
                      ? "T3 Connect is not available in this app."
                      : "Sign in to T3 Connect to connect this environment.",
                }),
          ),
        ),
      }),
      Context.add(ClientCapabilities.RelayDeviceIdentity, { deviceId: Effect.succeedNone }),
      Context.add(ClientCapabilities.SshEnvironmentGateway, sshGateway),
    );
  }),
);

const layerHttpClient = layerRemoteHttpClient((input, init) => globalThis.fetch(input, init));

/**
 * In a browser the page's own origin is the primary environment and there are no others; in
 * Electron the page is served from the app protocol, so the desktop names its backends.
 */
const layerPrimarySource = Layer.effect(
  PlatformConnectionSource.PlatformConnectionSource,
  Effect.gen(function* () {
    // The hosted app is no server's page: it reaches only the environments this browser saved.
    if (isHostedStaticApp()) {
      return PlatformConnectionSource.PlatformConnectionSource.of({ registrations: Stream.empty });
    }
    if (desktopBridge !== undefined) {
      return yield* DesktopConnection.makeConnectionSource(desktopBridge).pipe(
        Effect.provide(layerHttpClient),
      );
    }
    // A guest link opens on the owner's tunnel host with no T3 session: nothing to connect to.
    if (window.location.pathname === "/guest") {
      return PlatformConnectionSource.PlatformConnectionSource.of({ registrations: Stream.empty });
    }
    const httpBaseUrl = window.location.origin;
    const wsBaseUrl = httpBaseUrl.replace(/^http/, "ws");
    const discover = fetchRemoteEnvironmentDescriptor({ httpBaseUrl }).pipe(
      Effect.mapError(mapRemoteEnvironmentError),
      Effect.map(
        (descriptor) =>
          new PrimaryConnectionRegistration({
            target: new PrimaryConnectionTarget({
              environmentId: descriptor.environmentId,
              label: descriptor.label,
              httpBaseUrl,
              wsBaseUrl,
            }),
          }),
      ),
      Effect.tapError((error) =>
        Effect.logWarning("Could not discover the primary environment.", { error }),
      ),
      Effect.provide(layerHttpClient),
    );
    // Discovery retries until the page's server answers once; then the registration is fixed.
    const registration = yield* Effect.cached(
      discover.pipe(Effect.retry({ schedule: Schedule.spaced("3 seconds") }), Effect.orDie),
    );
    return PlatformConnectionSource.PlatformConnectionSource.of({
      registrations: Stream.fromEffect(Effect.map(registration, (entry) => [entry])),
    });
  }),
);

const cloudConfig = hasCloudPublicConfig() ? resolveCloudPublicConfig() : null;

// Without T3 Connect the runtime still needs a relay client and a signer to exist.
const layerRelaySigner =
  cloudConfig === null
    ? Layer.succeed(ManagedRelay.ManagedRelayDpopSigner, {
        thumbprint: Effect.fail(
          new ManagedRelay.ManagedRelayDpopKeyLoadError({ keyStore: "indexed-db", cause: null }),
        ),
        createProof: Effect.fn("ManagedRelayDpopSigner.createProof")(function* (input) {
          return yield* new ManagedRelay.ManagedRelayDpopProofCreationError({
            method: input.method,
            url: input.url,
            cause: null,
          });
        }),
      })
    : DpopProof.layerSigner({
        keyStore: "indexed-db",
        loadOrCreateKey: loadOrCreateProofKey(),
      }).pipe(
        Layer.provide(
          Layer.mergeAll(Digest.layerWebCrypto, Signature.layerWebCrypto).pipe(
            Layer.provideMerge(SecureRandom.layerWebCrypto),
          ),
        ),
      );

const layerRelay = ManagedRelay.layer({
  relayUrl: cloudConfig?.relayUrl ?? "http://relay.invalid",
  clientId: RelayWebClientId,
}).pipe(Layer.provideMerge(layerRelaySigner), Layer.provide(layerHttpClient));

export const layer = Layer.mergeAll(
  layerRelay,
  layerStorage,
  layerConnectivity,
  layerWakeups,
  layerCapabilities,
  layerPrimarySource,
  layerHttpClient,
  Socket.layerWebSocketConstructorGlobal,
);
