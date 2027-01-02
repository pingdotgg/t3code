import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import {
  PlatformConnectionSource,
  Persistence,
  ClientCapabilities,
  markDpopTunnelFailedInCatalog,
  putRemoteDpopTokenInCatalog,
  lastConnectedRoutesFromCatalog,
  registerConnectionInCatalog,
  removeCatalogValue,
  removeConnectionFromCatalog,
  replaceCatalogValue,
  forgetRemovedConnectionsInCatalog,
  setConnectionEnabledInCatalog,
  setConnectionPinnedInCatalog,
  setLastConnectedRouteInCatalog,
  setRoutesInCatalog,
  ThreadTriageOutboxStore,
} from "@t3tools/client-runtime/platform";
import { TokenStore } from "@t3tools/client-runtime/authorization";
import {
  ConnectionBlockedError,
  ConnectionTransientError,
  Connectivity,
  CredentialStore,
  mapRemoteEnvironmentError,
  PullRequestRoutingPermissions,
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
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as Socket from "effect/socket/Socket";

import { msg } from "gt-i18n";

import { loadOrCreateProofKey } from "../../cloud/dpop.ts";
import { isHostedStaticApp } from "../../cloud/hostedApp.ts";
import { hasCloudPublicConfig, resolveCloudPublicConfig } from "../../cloud/publicConfig.ts";
import { clearComposerDraftsEnvironment } from "../../components/composer/environmentDrafts.ts";
import { clearPendingKeysWhere } from "../../components/composer/pendingKeys.ts";
import { clearIssueCommentDraftsEnvironment } from "../../components/issue/issueCommentDrafts.ts";
import { desktopBridge } from "../../lib/desktop.ts";
import * as CloudAuth from "../CloudAuth.ts";
import * as DocumentViewing from "../DocumentViewing.ts";
import * as EnvironmentCacheStore from "./cacheStore.ts";
import { makeCatalog, platformCatalogBackend } from "./catalog.ts";
import { currentClientMetadata } from "./clientMetadata.ts";
import * as DesktopConnection from "./desktop.ts";
import { makeBrowserPullRequestRoutingPermissions } from "./pullRequestRouting.ts";
import { browserThreadTriageOutboxStore } from "./threadTriageOutbox.ts";

const persistenceError =
  (operation: Persistence.ConnectionPersistenceError["operation"]) => (cause: unknown) =>
    new Persistence.ConnectionPersistenceError({ operation, message: String(cause) });

export const layerStorage = Layer.effectContext(
  Effect.gen(function* () {
    const catalog = yield* makeCatalog(platformCatalogBackend());
    const targets = Persistence.ConnectionTargetStore.of({
      list: catalog.readStored.pipe(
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
      listUnlisted: catalog.readStored.pipe(
        Effect.map((document) => document.unlistedEnvironmentIds ?? []),
        Effect.mapError(persistenceError("list-targets")),
      ),
      listPinned: catalog.read.pipe(
        Effect.map((document) => document.pinnedEnvironmentIds),
        Effect.mapError(persistenceError("list-pinned-targets")),
      ),
      listLastConnectedRoutes: catalog.read.pipe(
        Effect.map(lastConnectedRoutesFromCatalog),
        Effect.mapError(persistenceError("list-targets")),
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
      setLastConnectedRoute: Effect.fn("ConnectionRegistrationStore.setLastConnectedRoute")(
        function (environmentId, routeId) {
          return catalog
            .update((document) => setLastConnectedRouteInCatalog(document, environmentId, routeId))
            .pipe(Effect.mapError(persistenceError("set-connection-routes")));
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
      markTunnelFailed: (environmentId, tunnelUrl) =>
        catalog.update((document) =>
          markDpopTunnelFailedInCatalog(document, environmentId, tunnelUrl),
        ),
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
    const registry = yield* AtomRegistry.AtomRegistry;
    const pullRequestRouting = makeBrowserPullRequestRoutingPermissions();
    return Context.make(Persistence.ConnectionTargetStore, targets).pipe(
      Context.add(PullRequestRoutingPermissions, pullRequestRouting),
      Context.add(Persistence.ConnectionRegistrationStore, registrations),
      Context.add(ProfileStore.ConnectionProfileStore, profiles),
      Context.add(CredentialStore.ConnectionCredentialStore, credentials),
      Context.add(TokenStore.RemoteDpopAccessTokenStore, tokens),
      Context.add(Persistence.EnvironmentCacheStore, cache),
      Context.add(ThreadTriageOutboxStore, browserThreadTriageOutboxStore),
      // Removing an environment drops the changes still queued for it, as apps/web.
      Context.add(Persistence.EnvironmentOwnedDataCleanup, {
        clear: (environmentId) =>
          Effect.sync(() => {
            clearPendingKeysWhere(registry, clearComposerDraftsEnvironment(environmentId));
            clearIssueCommentDraftsEnvironment(environmentId);
          }).pipe(
            Effect.andThen(
              Effect.ignore(browserThreadTriageOutboxStore.clearEnvironment(environmentId)),
            ),
          ),
      }),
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
export const analyticsDevice = {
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
        signIn: cloudAuth.signIn,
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
      // oxlint-disable-next-line t3code/no-unbounded-retry -- the page cannot reach any environment until its own server answers once; the page's lifetime ends it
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

/** Where this page was served from: its server's origin, which takes paths relative to the page. */
export class PageLocation extends Context.Service<
  PageLocation,
  { readonly origin: string; readonly href: Effect.Effect<string> }
>()("@t3tools/web-effect/services/connection/platform/PageLocation") {}

export const layer = Layer.mergeAll(
  DocumentViewing.layer,
  Layer.sync(PageLocation, () => ({
    origin: window.location.origin,
    href: Effect.sync(() => window.location.href),
  })),
  layerRelay,
  layerStorage,
  layerConnectivity,
  layerWakeups,
  layerCapabilities,
  layerPrimarySource,
  layerHttpClient,
  Socket.layerWebSocketConstructorGlobal,
);
