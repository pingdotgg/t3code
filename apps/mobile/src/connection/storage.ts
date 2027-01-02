import {
  lastConnectedRoutesFromCatalog,
  markDpopTunnelFailedInCatalog,
  putRemoteDpopTokenInCatalog,
  hostPinFromCatalog,
  registerConnectionInCatalog,
  setHostPinInCatalog,
  forgetRemovedConnectionsInCatalog,
  removeConnectionFromCatalog,
  setConnectionEnabledInCatalog,
  setConnectionPinnedInCatalog,
  setHeaderAddressInCatalog,
  setLastConnectedRouteInCatalog,
  setRoutesInCatalog,
  removeCatalogValue,
  replaceCatalogValue,
  Persistence,
  ThreadTriageOutboxStore,
} from "@t3tools/client-runtime/platform";
import { TokenStore } from "@t3tools/client-runtime/authorization";
import {
  ConnectionTransientError,
  CredentialStore,
  HeaderAddressStore,
  ProfileStore,
  PullRequestRoutingPermissions,
  makePullRequestRoutingPermissions,
} from "@t3tools/client-runtime/connection";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { mobileThreadTriageOutboxStore } from "../state/thread-triage-outbox-storage";
import { appState } from "./background-activity";
import * as CatalogStore from "./catalog-store";

function targetPersistenceError(
  operation:
    | "list-targets"
    | "list-disabled-targets"
    | "list-pinned-targets"
    | "register-connection"
    | "set-connection-routes"
    | "remove-connection"
    | "set-connection-enabled"
    | "set-connection-pinned",
  error: ConnectionTransientError,
) {
  return new Persistence.ConnectionPersistenceError({
    operation,
    message: error.message,
  });
}

export const layer = Layer.effectContext(
  Effect.gen(function* () {
    const catalog = yield* CatalogStore.make(appState);
    const githubRoutingPermissions = yield* makePullRequestRoutingPermissions({
      read: catalog.read.pipe(Effect.map((document) => document.githubRoutingPermissions ?? [])),
      write: (githubRoutingPermissions) =>
        catalog.update((document) => ({ ...document, githubRoutingPermissions })),
    });

    const targetStore = Persistence.ConnectionTargetStore.of({
      list: catalog.read.pipe(
        Effect.map((document) => document.targets),
        Effect.mapError((error) => targetPersistenceError("list-targets", error)),
      ),
      listDisabled: catalog.read.pipe(
        Effect.map((document) => document.disabledEnvironmentIds),
        Effect.mapError((error) => targetPersistenceError("list-disabled-targets", error)),
      ),
      listRemoved: catalog.read.pipe(
        Effect.map((document) => document.removedEnvironmentIds ?? []),
        Effect.mapError((error) => targetPersistenceError("list-targets", error)),
      ),
      listUnlisted: catalog.read.pipe(
        Effect.map((document) => document.unlistedEnvironmentIds ?? []),
        Effect.mapError((error) => targetPersistenceError("list-targets", error)),
      ),
      listPinned: catalog.read.pipe(
        Effect.map((document) => document.pinnedEnvironmentIds),
        Effect.mapError((error) => targetPersistenceError("list-pinned-targets", error)),
      ),
      listLastConnectedRoutes: catalog.read.pipe(
        Effect.map(lastConnectedRoutesFromCatalog),
        Effect.mapError((error) => targetPersistenceError("list-targets", error)),
      ),
    });
    const registrationStore = Persistence.ConnectionRegistrationStore.of({
      register: Effect.fn("Persistence.ConnectionRegistrationStore.register")(
        (registration, routes) =>
          catalog
            .update((document) => registerConnectionInCatalog(document, registration, routes))
            .pipe(Effect.mapError((error) => targetPersistenceError("register-connection", error))),
      ),
      setRoutes: Effect.fn("Persistence.ConnectionRegistrationStore.setRoutes")(
        (environmentId, routes) =>
          catalog
            .update((document) => setRoutesInCatalog(document, environmentId, routes))
            .pipe(
              Effect.mapError((error) => targetPersistenceError("set-connection-routes", error)),
            ),
      ),
      remove: Effect.fn("Persistence.ConnectionRegistrationStore.remove")(
        (environmentId, options) =>
          catalog
            .update((document) => removeConnectionFromCatalog(document, environmentId, options))
            .pipe(Effect.mapError((error) => targetPersistenceError("remove-connection", error))),
      ),
      setEnabled: Effect.fn("Persistence.ConnectionRegistrationStore.setEnabled")(
        (environmentId, enabled) =>
          catalog
            .update((document) => setConnectionEnabledInCatalog(document, environmentId, enabled))
            .pipe(
              Effect.mapError((error) => targetPersistenceError("set-connection-enabled", error)),
            ),
      ),
      forgetRemoved: catalog
        .update(forgetRemovedConnectionsInCatalog)
        .pipe(Effect.mapError((error) => targetPersistenceError("remove-connection", error))),
      setPinned: Effect.fn("Persistence.ConnectionRegistrationStore.setPinned")(
        (environmentId, pinned) =>
          catalog
            .update((document) => setConnectionPinnedInCatalog(document, environmentId, pinned))
            .pipe(
              Effect.mapError((error) => targetPersistenceError("set-connection-pinned", error)),
            ),
      ),
      setLastConnectedRoute: Effect.fn(
        "Persistence.ConnectionRegistrationStore.setLastConnectedRoute",
      )((environmentId, routeId) =>
        catalog
          .updateSoon((document) =>
            setLastConnectedRouteInCatalog(document, environmentId, routeId),
          )
          .pipe(Effect.mapError((error) => targetPersistenceError("set-connection-routes", error))),
      ),
    });
    const profileStore = ProfileStore.make({
      get: (connectionId) =>
        catalog.read.pipe(
          Effect.map((document) =>
            Option.fromUndefinedOr(
              document.profiles.find((candidate) => candidate.connectionId === connectionId),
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
    const credentialStore = CredentialStore.make({
      get: (connectionId) =>
        catalog.read.pipe(
          Effect.map((document) =>
            Option.fromUndefinedOr(
              document.credentials.find((entry) => entry.connectionId === connectionId)?.credential,
            ),
          ),
        ),
      // Only renewals: a host still renews the token this one replaces.
      put: (connectionId, credential) =>
        catalog.updateSoon((document) => ({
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
      getHostPin: (environmentId) =>
        catalog.read.pipe(Effect.map((document) => hostPinFromCatalog(document, environmentId))),
      putHostPin: (environmentId, pin, options) =>
        catalog.update((document) => setHostPinInCatalog(document, environmentId, pin, options)),
    });
    const remoteTokenStore = TokenStore.make({
      get: (environmentId) =>
        catalog.read.pipe(
          Effect.map((document) =>
            Option.fromUndefinedOr(
              document.remoteDpopTokens.find((token) => token.environmentId === environmentId),
            ),
          ),
        ),
      // Removals are saved before they end. T3 Connect replaces any other lost change.
      put: (token) =>
        catalog.updateSoon((document) => putRemoteDpopTokenInCatalog(document, token)),
      markTunnelFailed: (environmentId, tunnelUrl) =>
        catalog.updateSoon((document) =>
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
    return Context.make(Persistence.ConnectionTargetStore, targetStore).pipe(
      Context.add(HeaderAddressStore, {
        load: catalog.read.pipe(
          Effect.map((document) => document.headerAddresses ?? []),
          Effect.map((addresses) => addresses.map((entry) => entry.httpBaseUrl)),
          Effect.orElseSucceed(() => []),
        ),
        set: (environmentId, httpBaseUrl, opens) =>
          catalog
            .updateSoon((document) =>
              setHeaderAddressInCatalog(document, environmentId, httpBaseUrl, opens),
            )
            .pipe(Effect.ignore),
      }),
      Context.add(PullRequestRoutingPermissions, githubRoutingPermissions),
      Context.add(Persistence.ConnectionRegistrationStore, registrationStore),
      Context.add(ProfileStore.ConnectionProfileStore, profileStore),
      Context.add(CredentialStore.ConnectionCredentialStore, credentialStore),
      Context.add(TokenStore.RemoteDpopAccessTokenStore, remoteTokenStore),
      Context.add(ThreadTriageOutboxStore, mobileThreadTriageOutboxStore),
    );
  }),
);
