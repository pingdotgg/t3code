import { TokenStore } from "@t3tools/client-runtime/authorization";
import {
  ConnectionTransientError,
  CredentialStore,
  makePullRequestRoutingPermissions,
  ProfileStore,
  PullRequestRoutingPermissions,
} from "@t3tools/client-runtime/connection";
import {
  ConnectionCatalogDocument,
  EMPTY_CONNECTION_CATALOG_DOCUMENT,
  lastConnectedRoutesFromCatalog,
  makeConnectionCatalogDecoder,
  Persistence,
  markDpopTunnelFailedInCatalog,
  putRemoteDpopTokenInCatalog,
  registerConnectionInCatalog,
  removeCatalogValue,
  forgetRemovedConnectionsInCatalog,
  removeConnectionFromCatalog,
  replaceCatalogValue,
  setConnectionEnabledInCatalog,
  setConnectionPinnedInCatalog,
  setLastConnectedRouteInCatalog,
  setRoutesInCatalog,
  ThreadTriageOutboxStore,
} from "@t3tools/client-runtime/platform";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { msg } from "gt-i18n";

import { m as mNow } from "../i18n/messages.ts";
import { randomUUID, t3Platform } from "../platform/native.ts";
import { markStartupPhase } from "../platform/startupTrace.ts";
import { nitroThreadTriageOutboxStore } from "../state/threadTriageOutboxStore.ts";

const CONNECTION_CATALOG_KEY = "t3code.connection-catalog.v1";
const UNREADABLE_CATALOG_ENTRIES_KEY = "t3code.connection-catalog.v1.unreadable";

// Re-pairing and relay sign-out both erase removal records. Bind queued chats to one
// registration instead, keeping its id through route changes but not removal.
const NitroCatalog = Schema.Struct({
  ...ConnectionCatalogDocument.fields,
  outboxPairings: Schema.optionalKey(
    Schema.Array(Schema.Struct({ environmentId: EnvironmentId, id: Schema.String })),
  ),
});
type NitroCatalog = typeof NitroCatalog.Type;
const CatalogJson = Schema.fromJsonString(NitroCatalog);
const decodeCatalog = makeConnectionCatalogDecoder(NitroCatalog);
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
  const cached = yield* Ref.make(Option.none<NitroCatalog>());
  // Entries only the stored catalog still holds, until a save sets them aside.
  const unreadableEntries = yield* Ref.make<string | null>(null);
  const lock = yield* Semaphore.make(1);

  const setAsideUnreadableEntries = Effect.gen(function* () {
    const entries = yield* Ref.get(unreadableEntries);
    if (entries === null) return;
    yield* Effect.try({
      try: () => {
        const earlier = t3Platform().getSecureItem(UNREADABLE_CATALOG_ENTRIES_KEY);
        t3Platform().setSecureItem(
          UNREADABLE_CATALOG_ENTRIES_KEY,
          earlier === undefined ? entries : `${earlier}\n${entries}`,
        );
      },
      catch: catalogError("save"),
    });
    yield* Ref.set(unreadableEntries, null);
  });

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
    const document: NitroCatalog =
      raw === undefined || raw.trim() === ""
        ? EMPTY_CONNECTION_CATALOG_DOCUMENT
        : yield* decodeCatalog(raw).pipe(
            Effect.mapError(catalogError("decode")),
            Effect.tap(({ unreadable }) =>
              unreadable === null
                ? Effect.void
                : Effect.logWarning(
                    "Leaving out unreadable connection catalog entries",
                    unreadable.error,
                  ).pipe(Effect.andThen(Ref.set(unreadableEntries, unreadable.entries))),
            ),
            Effect.map(({ document }) => document),
          );
    yield* Ref.set(cached, Option.some(document));
    markStartupPhase("Connection catalog decoded");
    return document;
  });

  const update = (transform: (document: NitroCatalog) => NitroCatalog) =>
    Semaphore.withPermit(
      lock,
      Effect.gen(function* () {
        const next = transform(yield* load);
        const raw = yield* encodeCatalog(next).pipe(Effect.mapError(catalogError("encode")));
        yield* setAsideUnreadableEntries;
        yield* Effect.try({
          try: () => t3Platform().setSecureItem(CONNECTION_CATALOG_KEY, raw),
          catch: catalogError("save"),
        });
        yield* Ref.set(cached, Option.some(next));
      }),
    );

  return { read: Semaphore.withPermit(lock, load), update };
});

type TargetOperation =
  | "list-targets"
  | "list-disabled-targets"
  | "list-pinned-targets"
  | "register-connection"
  | "set-connection-routes"
  | "remove-connection"
  | "set-connection-enabled"
  | "set-connection-pinned";

const targetError = (operation: TargetOperation) => (error: ConnectionTransientError) =>
  new Persistence.ConnectionPersistenceError({ operation, message: error.message });

export class OutboxPairings extends Context.Service<
  OutboxPairings,
  Effect.Effect<ReadonlyMap<EnvironmentId, string | null>, ConnectionTransientError>
>()("@t3tools/mobile-nitro/connection/storage/OutboxPairings") {}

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
      listRemoved: catalog.read.pipe(
        Effect.map((document) => document.removedEnvironmentIds ?? []),
        Effect.mapError(targetError("list-targets")),
      ),
      listUnlisted: catalog.read.pipe(
        Effect.map((document) => document.unlistedEnvironmentIds ?? []),
        Effect.mapError(targetError("list-targets")),
      ),
      listPinned: catalog.read.pipe(
        Effect.map((document) => document.pinnedEnvironmentIds),
        Effect.mapError(targetError("list-pinned-targets")),
      ),
      listLastConnectedRoutes: catalog.read.pipe(
        Effect.map(lastConnectedRoutesFromCatalog),
        Effect.mapError(targetError("list-targets")),
      ),
    });
    const registrationStore = Persistence.ConnectionRegistrationStore.of({
      register: Effect.fn("Persistence.ConnectionRegistrationStore.register")(
        (registration, routes) =>
          catalog
            .update((document) => {
              const { environmentId } = registration.target;
              const next = registerConnectionInCatalog(document, registration, routes);
              // One dropped with T3 Connect keeps its pairing, and the chats queued under it.
              if (
                document.targets.some((target) => target.environmentId === environmentId) ||
                document.unlistedEnvironmentIds?.includes(environmentId)
              ) {
                return next;
              }
              return {
                ...next,
                outboxPairings: [
                  ...(document.outboxPairings ?? []),
                  { environmentId, id: randomUUID() },
                ],
              };
            })
            .pipe(Effect.mapError(targetError("register-connection"))),
      ),
      setRoutes: Effect.fn("Persistence.ConnectionRegistrationStore.setRoutes")(
        (environmentId, routes) =>
          catalog
            .update((document) => setRoutesInCatalog(document, environmentId, routes))
            .pipe(Effect.mapError(targetError("set-connection-routes"))),
      ),
      remove: Effect.fn("Persistence.ConnectionRegistrationStore.remove")(
        (environmentId, options) =>
          catalog
            .update((document) => ({
              ...removeConnectionFromCatalog(document, environmentId, options),
              outboxPairings: (document.outboxPairings ?? []).filter(
                (pair) => options?.connectOnly === true || pair.environmentId !== environmentId,
              ),
            }))
            .pipe(Effect.mapError(targetError("remove-connection"))),
      ),
      setEnabled: Effect.fn("Persistence.ConnectionRegistrationStore.setEnabled")(
        (environmentId, enabled) =>
          catalog
            .update((document) => setConnectionEnabledInCatalog(document, environmentId, enabled))
            .pipe(Effect.mapError(targetError("set-connection-enabled"))),
      ),
      forgetRemoved: catalog
        .update((document) => ({
          ...forgetRemovedConnectionsInCatalog(document),
          outboxPairings: (document.outboxPairings ?? []).filter(
            (pair) => !document.unlistedEnvironmentIds?.includes(pair.environmentId),
          ),
        }))
        .pipe(Effect.mapError(targetError("remove-connection"))),
      setPinned: Effect.fn("Persistence.ConnectionRegistrationStore.setPinned")(
        (environmentId, pinned) =>
          catalog
            .update((document) => setConnectionPinnedInCatalog(document, environmentId, pinned))
            .pipe(Effect.mapError(targetError("set-connection-pinned"))),
      ),
      setLastConnectedRoute: Effect.fn(
        "Persistence.ConnectionRegistrationStore.setLastConnectedRoute",
      )((environmentId, routeId) =>
        catalog
          .update((document) => setLastConnectedRouteInCatalog(document, environmentId, routeId))
          .pipe(Effect.mapError(targetError("set-connection-routes"))),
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

    const pairings = catalog.read.pipe(
      Effect.map(({ targets, unlistedEnvironmentIds, outboxPairings }) => {
        // A pre-upgrade pairing and its chats both have no id.
        const ids = new Map<EnvironmentId, string | null>();
        for (const target of targets) ids.set(target.environmentId, null);
        for (const environmentId of unlistedEnvironmentIds ?? []) ids.set(environmentId, null);
        for (const pair of outboxPairings ?? []) ids.set(pair.environmentId, pair.id);
        return ids;
      }),
    );
    return Context.make(Persistence.ConnectionTargetStore, targetStore).pipe(
      Context.add(OutboxPairings, pairings),
      Context.add(Persistence.ConnectionRegistrationStore, registrationStore),
      Context.add(PullRequestRoutingPermissions, routingPermissions),
      Context.add(ProfileStore.ConnectionProfileStore, profileStore),
      Context.add(CredentialStore.ConnectionCredentialStore, credentialStore),
      Context.add(TokenStore.RemoteDpopAccessTokenStore, tokenStore),
      Context.add(ThreadTriageOutboxStore, nitroThreadTriageOutboxStore),
    );
  }),
);
