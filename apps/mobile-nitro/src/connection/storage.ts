import { TokenStore } from "@t3tools/client-runtime/authorization";
import {
  ConnectionTransientError,
  CredentialStore,
  EnvironmentRegistry,
  makePullRequestRoutingPermissions,
  ProfileStore,
  PullRequestRoutingPermissions,
} from "@t3tools/client-runtime/connection";
import {
  ConnectionCatalogDocument,
  EMPTY_CONNECTION_CATALOG_DOCUMENT,
  Persistence,
  putRemoteDpopTokenInCatalog,
  registerConnectionInCatalog,
  removeCatalogValue,
  removeConnectionFromCatalog,
  replaceCatalogValue,
  setConnectionEnabledInCatalog,
  setLastConnectedRouteInCatalog,
  setRoutesInCatalog,
} from "@t3tools/client-runtime/platform";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { msg } from "gt-i18n";

import { m as mNow } from "../i18n/messages.ts";
import { t3Platform } from "../platform/native.ts";
import { markStartupPhase } from "../platform/startupTrace.ts";
import { launchState } from "./launchState.ts";

const CONNECTION_CATALOG_KEY = "t3code.connection-catalog.v1";

const CatalogJson = Schema.fromJsonString(ConnectionCatalogDocument);
const decodeCatalog = Schema.decodeEffect(CatalogJson);
const encodeCatalog = Schema.encodeEffect(CatalogJson);

const CATALOG_ERROR_MESSAGES = {
  decode: (cause: string) => msg`Could not decode the local connection catalog: ${{ cause }}`,
  encode: (cause: string) => msg`Could not encode the local connection catalog: ${{ cause }}`,
  load: (cause: string) => msg`Could not load the local connection catalog: ${{ cause }}`,
  save: (cause: string) => msg`Could not save the local connection catalog: ${{ cause }}`,
};

const catalogError = (action: keyof typeof CATALOG_ERROR_MESSAGES) => (cause: unknown) =>
  new ConnectionTransientError({
    reason: "remote-unavailable",
    detail: mNow(CATALOG_ERROR_MESSAGES[action](String(cause))),
  });

/** The whole catalog is one Keychain item, cached in memory and written under a lock. */
const makeCatalog = Effect.gen(function* () {
  const cached = yield* Ref.make(Option.none<ConnectionCatalogDocument>());
  const lock = yield* Semaphore.make(1);

  // Launch state is kept only for environments the catalog holds.
  const publish = (document: ConnectionCatalogDocument) =>
    Ref.set(cached, Option.some(document)).pipe(
      Effect.andThen(
        Effect.sync(() =>
          launchState.setRegistered(
            new Set(document.targets.map((target) => target.environmentId)),
          ),
        ),
      ),
    );

  const load = Effect.gen(function* () {
    const current = yield* Ref.get(cached);
    if (Option.isSome(current)) return current.value;
    const raw = yield* Effect.try({
      try: () => {
        markStartupPhase("Connection catalog read started");
        const item = t3Platform().getSecureItem(CONNECTION_CATALOG_KEY);
        markStartupPhase("Connection catalog read finished");
        return item;
      },
      catch: catalogError("load"),
    });
    const document =
      raw === undefined || raw.trim() === ""
        ? EMPTY_CONNECTION_CATALOG_DOCUMENT
        : yield* decodeCatalog(raw).pipe(Effect.mapError(catalogError("decode")));
    yield* publish(document);
    markStartupPhase("Connection catalog decoded");
    return document;
  });

  const update = (transform: (document: ConnectionCatalogDocument) => ConnectionCatalogDocument) =>
    Semaphore.withPermit(
      lock,
      Effect.gen(function* () {
        const current = yield* load;
        const next = transform(current);
        if (next === current) return;
        const raw = yield* encodeCatalog(next).pipe(Effect.mapError(catalogError("encode")));
        yield* Effect.try({
          try: () => t3Platform().setSecureItem(CONNECTION_CATALOG_KEY, raw),
          catch: catalogError("save"),
        });
        yield* publish(next);
      }),
    );

  return { read: Semaphore.withPermit(lock, load), update };
});

type TargetOperation =
  | "list-targets"
  | "list-disabled-targets"
  | "register-connection"
  | "set-connection-routes"
  | "remove-connection"
  | "set-connection-enabled";

const targetError = (operation: TargetOperation) => (error: ConnectionTransientError) =>
  new Persistence.ConnectionPersistenceError({ operation, message: error.message });

export const layer = Layer.effectContext(
  Effect.gen(function* () {
    const catalog = yield* makeCatalog;
    const routingPermissions = yield* makePullRequestRoutingPermissions({
      read: catalog.read.pipe(Effect.map((document) => document.githubRoutingPermissions ?? [])),
      write: (githubRoutingPermissions) =>
        catalog.update((document) => ({ ...document, githubRoutingPermissions })),
    });

    const targetStore = Persistence.ConnectionTargetStore.of({
      list: catalog.read.pipe(
        Effect.map((document) => document.targets),
        Effect.mapError(targetError("list-targets")),
      ),
      listDisabled: catalog.read.pipe(
        Effect.map((document) => document.disabledEnvironmentIds),
        Effect.mapError(targetError("list-disabled-targets")),
      ),
    });
    const registrationStore = Persistence.ConnectionRegistrationStore.of({
      register: Effect.fn("Persistence.ConnectionRegistrationStore.register")(
        (registration, routes) =>
          catalog
            .update((document) => registerConnectionInCatalog(document, registration, routes))
            .pipe(Effect.mapError(targetError("register-connection"))),
      ),
      setRoutes: Effect.fn("Persistence.ConnectionRegistrationStore.setRoutes")(
        (environmentId, routes) =>
          catalog
            .update((document) => setRoutesInCatalog(document, environmentId, routes))
            .pipe(Effect.mapError(targetError("set-connection-routes"))),
      ),
      remove: Effect.fn("Persistence.ConnectionRegistrationStore.remove")((environmentId) =>
        catalog
          .update((document) => removeConnectionFromCatalog(document, environmentId))
          .pipe(Effect.mapError(targetError("remove-connection"))),
      ),
      setEnabled: Effect.fn("Persistence.ConnectionRegistrationStore.setEnabled")(
        (environmentId, enabled) =>
          catalog
            .update((document) => setConnectionEnabledInCatalog(document, environmentId, enabled))
            .pipe(Effect.mapError(targetError("set-connection-enabled"))),
      ),
    });
    const profileStore = ProfileStore.make({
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
    const credentialStore = CredentialStore.make({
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
    const tokenStore = TokenStore.make({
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

    // Beside the routes it names, so removing an environment drops it with them.
    const lastConnectedRoutes = EnvironmentRegistry.LastConnectedRoutes.of({
      get: Effect.fn("EnvironmentRegistry.LastConnectedRoutes.get")((environmentId) =>
        catalog.read.pipe(
          Effect.map((document) => document.lastConnectedRouteIds?.[environmentId]),
          Effect.orElseSucceed(() => undefined),
        ),
      ),
      remember: Effect.fn("EnvironmentRegistry.LastConnectedRoutes.remember")(
        (environmentId, routeId) =>
          catalog
            .update((document) => setLastConnectedRouteInCatalog(document, environmentId, routeId))
            .pipe(Effect.ignore),
      ),
    });

    return Context.make(Persistence.ConnectionTargetStore, targetStore).pipe(
      Context.add(EnvironmentRegistry.LastConnectedRoutes, lastConnectedRoutes),
      Context.add(Persistence.ConnectionRegistrationStore, registrationStore),
      Context.add(PullRequestRoutingPermissions, routingPermissions),
      Context.add(ProfileStore.ConnectionProfileStore, profileStore),
      Context.add(CredentialStore.ConnectionCredentialStore, credentialStore),
      Context.add(TokenStore.RemoteDpopAccessTokenStore, tokenStore),
    );
  }),
);
