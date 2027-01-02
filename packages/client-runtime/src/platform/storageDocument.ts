import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  type ConnectionRegistration,
  ConnectionCredential,
  ConnectionProfile,
} from "../connection/catalog.ts";
import { type ConnectionTarget, PersistedConnectionTarget } from "../connection/model.ts";
import { connectionRouteId, RELAY_ROUTE_ID, routesAfterRemoving } from "../connection/routes.ts";
import * as TokenStore from "../authorization/tokenStore.ts";
import { StoredPullRequestRoutingPermission } from "../connection/pullRequestRoutingPermissions.ts";

export const StoredConnectionCredential = Schema.Struct({
  connectionId: Schema.String,
  credential: ConnectionCredential,
});
export type StoredConnectionCredential = typeof StoredConnectionCredential.Type;

export const StoredLastConnectedRoute = Schema.Struct({
  environmentId: EnvironmentId,
  routeId: Schema.String,
});
export type StoredLastConnectedRoute = typeof StoredLastConnectedRoute.Type;

const StoredHeaderAddress = Schema.Struct({
  environmentId: EnvironmentId,
  httpBaseUrl: Schema.String,
});
const StoredHostPin = Schema.Struct({ environmentId: EnvironmentId, pin: Schema.String });
// Leases and hotspots give a machine new addresses. The older ones only cost a ticket request.
const MAX_HEADER_ADDRESSES_PER_ENVIRONMENT = 8;

export const ConnectionCatalogDocument = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  targets: Schema.Array(PersistedConnectionTarget),
  profiles: Schema.Array(ConnectionProfile),
  credentials: Schema.Array(StoredConnectionCredential),
  remoteDpopTokens: Schema.Array(TokenStore.RemoteDpopAccessToken),
  // Pull request routing grants. The field name predates the rename and stays, so older and
  // newer clients sharing this document keep reading and revoking the same grants.
  githubRoutingPermissions: Schema.optionalKey(Schema.Array(StoredPullRequestRoutingPermission)),
  disabledEnvironmentIds: Schema.Array(EnvironmentId).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed([])),
  ),
  // Environments removed on this device. T3 Connect does not add these back by itself.
  removedEnvironmentIds: Schema.optionalKey(Schema.Array(EnvironmentId)),
  // Environments the T3 Connect account stopped listing. Their data stays for when it lists them
  // again, and goes with a sign-out.
  unlistedEnvironmentIds: Schema.optionalKey(Schema.Array(EnvironmentId)),
  pinnedEnvironmentIds: Schema.Array(EnvironmentId).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed([])),
  ),
  lastConnectedRoutes: Schema.optionalKey(Schema.Array(StoredLastConnectedRoute)),
  /** What `HeaderAddressStore` keeps. */
  headerAddresses: Schema.optionalKey(Schema.Array(StoredHeaderAddress)),
  // Trusted tunnel keys. Not credentials: a build that doesn't know a credential's type can't read
  // any of the catalog, while it ignores a field it doesn't know. They outlive the environment.
  hostPins: Schema.optionalKey(Schema.Array(StoredHostPin)),
});
export type ConnectionCatalogDocument = typeof ConnectionCatalogDocument.Type;

export const EMPTY_CONNECTION_CATALOG_DOCUMENT: ConnectionCatalogDocument = Object.freeze({
  schemaVersion: 1,
  targets: [],
  profiles: [],
  credentials: [],
  remoteDpopTokens: [],
  disabledEnvironmentIds: [],
  pinnedEnvironmentIds: [],
});

export function replaceCatalogValue<A>(
  values: ReadonlyArray<A>,
  key: (value: A) => string,
  next: A,
): ReadonlyArray<A> {
  const nextKey = key(next);
  return [...values.filter((value) => key(value) !== nextKey), next];
}

export function removeCatalogValue<A>(
  values: ReadonlyArray<A>,
  key: (value: A) => string,
  removedKey: string,
): ReadonlyArray<A> {
  return values.filter((value) => key(value) !== removedKey);
}

function connectionIdOf(target: ConnectionTarget): string | null {
  switch (target._tag) {
    case "PrimaryConnectionTarget":
    case "RelayConnectionTarget":
      return null;
    case "BearerConnectionTarget":
    case "SshConnectionTarget":
      return target.connectionId;
  }
}

function routeKey(target: ConnectionTarget): string {
  return connectionIdOf(target) ?? target._tag;
}

function removeRouteMetadata(
  document: ConnectionCatalogDocument,
  removed: ReadonlyArray<ConnectionTarget>,
): ConnectionCatalogDocument {
  const connectionIds = new Set(removed.flatMap((target) => connectionIdOf(target) ?? []));
  const relayRemoved = removed.some((target) => target._tag === "RelayConnectionTarget");
  const environmentIds = new Set(removed.map((target) => target.environmentId));
  return {
    ...document,
    profiles: document.profiles.filter((value) => !connectionIds.has(value.connectionId)),
    credentials: document.credentials.filter((value) => !connectionIds.has(value.connectionId)),
    remoteDpopTokens: relayRemoved
      ? document.remoteDpopTokens.filter((value) => !environmentIds.has(value.environmentId))
      : document.remoteDpopTokens,
  };
}

export function catalogRoutes(
  document: ConnectionCatalogDocument,
  environmentId: EnvironmentId,
): ReadonlyArray<PersistedConnectionTarget> {
  return document.targets.filter((target) => target.environmentId === environmentId);
}

/**
 * Records owned by a dropped route go with it; the environment keeps its
 * position in the catalog. An empty list leaves the environment's other records
 * in place; use `removeConnectionFromCatalog` to forget the environment.
 */
export function setRoutesInCatalog(
  document: ConnectionCatalogDocument,
  environmentId: EnvironmentId,
  routes: ReadonlyArray<PersistedConnectionTarget>,
): ConnectionCatalogDocument {
  const kept = new Set(routes.map(routeKey));
  const dropped = catalogRoutes(document, environmentId).filter(
    (target) => !kept.has(routeKey(target)),
  );
  const firstIndex = document.targets.findIndex((target) => target.environmentId === environmentId);
  const others = document.targets.filter((target) => target.environmentId !== environmentId);
  const insertAt =
    firstIndex === -1
      ? others.length
      : document.targets.slice(0, firstIndex).filter((t) => t.environmentId !== environmentId)
          .length;
  const keptRouteIds = new Set(routes.map(connectionRouteId));
  const lastConnectedRoutes =
    document.lastConnectedRoutes === undefined
      ? undefined
      : document.lastConnectedRoutes.filter(
          (entry) => entry.environmentId !== environmentId || keptRouteIds.has(entry.routeId),
        );
  return {
    ...removeRouteMetadata(document, dropped),
    targets: [...others.slice(0, insertAt), ...routes, ...others.slice(insertAt)],
    ...(lastConnectedRoutes === undefined ? {} : { lastConnectedRoutes }),
    ...(document.headerAddresses === undefined || routes.length > 0
      ? {}
      : {
          headerAddresses: document.headerAddresses.filter(
            (entry) => entry.environmentId !== environmentId,
          ),
        }),
  };
}

export function registerConnectionInCatalog(
  document: ConnectionCatalogDocument,
  registration: ConnectionRegistration,
  routes: ReadonlyArray<PersistedConnectionTarget> = [registration.target],
): ConnectionCatalogDocument {
  const environmentId = registration.target.environmentId;
  const routed = setRoutesInCatalog(document, environmentId, routes);
  const next = { ...routed };
  for (const key of ["removedEnvironmentIds", "unlistedEnvironmentIds"] as const) {
    const ids = routed[key];
    if (ids?.includes(environmentId)) next[key] = ids.filter((id) => id !== environmentId);
  }

  switch (registration._tag) {
    case "RelayConnectionRegistration":
      return next;
    case "BearerConnectionRegistration":
    case "SshConnectionRegistration":
      return {
        ...next,
        profiles: replaceCatalogValue(
          next.profiles,
          (value) => value.connectionId,
          registration.profile,
        ),
        credentials: replaceCatalogValue(next.credentials, (value) => value.connectionId, {
          connectionId: registration.target.connectionId,
          credential: registration.credential,
        }),
      };
  }
}

/** What is left of an environment's routes without T3 Connect. */
export function routesWithoutConnect(
  targets: ReadonlyArray<PersistedConnectionTarget>,
  profileOf: (connectionId: string) => ConnectionProfile | undefined,
): ReadonlyArray<PersistedConnectionTarget> {
  const kept = routesAfterRemoving(
    targets.map((target) => ({
      target,
      profile: Option.fromUndefinedOr(profileOf(routeKey(target))),
    })),
    RELAY_ROUTE_ID,
  );
  return targets.filter((target) => kept.some((route) => route.target === target));
}

/** Records the removal, so T3 Connect discovery does not add the environment back. */
export function removeConnectionFromCatalog(
  document: ConnectionCatalogDocument,
  environmentId: EnvironmentId,
  options?: { readonly preservePin?: boolean; readonly connectOnly?: boolean },
): ConnectionCatalogDocument {
  if (options?.connectOnly === true) {
    const kept = routesWithoutConnect(catalogRoutes(document, environmentId), (connectionId) =>
      document.profiles.find((profile) => profile.connectionId === connectionId),
    );
    const next = setRoutesInCatalog(document, environmentId, kept);
    if (kept.length > 0) return next;
    const switchedOn = setConnectionEnabledInCatalog(next, environmentId, true);
    return {
      // Added again it is a new machine, neither switched off nor pinned.
      ...setConnectionPinnedInCatalog(switchedOn, environmentId, false),
      unlistedEnvironmentIds: [
        ...(next.unlistedEnvironmentIds ?? []).filter((id) => id !== environmentId),
        environmentId,
      ],
    };
  }
  const next = setRoutesInCatalog(document, environmentId, []);
  return {
    ...next,
    removedEnvironmentIds: [
      ...(next.removedEnvironmentIds ?? []).filter((id) => id !== environmentId),
      environmentId,
    ],
    remoteDpopTokens: removeCatalogValue(
      next.remoteDpopTokens,
      (value) => value.environmentId,
      environmentId,
    ),
    disabledEnvironmentIds: removeCatalogValue(
      next.disabledEnvironmentIds,
      (value) => value,
      environmentId,
    ),
    pinnedEnvironmentIds: options?.preservePin
      ? next.pinnedEnvironmentIds
      : removeCatalogValue(next.pinnedEnvironmentIds, (value) => value, environmentId),
    ...(next.githubRoutingPermissions === undefined
      ? {}
      : {
          githubRoutingPermissions: next.githubRoutingPermissions.filter(
            (permission) => permission.environmentId !== environmentId,
          ),
        }),
  };
}

export function setConnectionEnabledInCatalog(
  document: ConnectionCatalogDocument,
  environmentId: EnvironmentId,
  enabled: boolean,
): ConnectionCatalogDocument {
  const registered = document.targets.some((target) => target.environmentId === environmentId);
  const without = removeCatalogValue(
    document.disabledEnvironmentIds,
    (value) => value,
    environmentId,
  );
  return {
    ...document,
    disabledEnvironmentIds: registered && !enabled ? [...without, environmentId] : without,
  };
}

export function forgetRemovedConnectionsInCatalog(
  document: ConnectionCatalogDocument,
): ConnectionCatalogDocument {
  const { removedEnvironmentIds: _removed, unlistedEnvironmentIds: _unlisted, ...rest } = document;
  return rest;
}

export function setConnectionPinnedInCatalog(
  document: ConnectionCatalogDocument,
  environmentId: EnvironmentId,
  pinned: boolean,
): ConnectionCatalogDocument {
  const alreadyPinned = document.pinnedEnvironmentIds.includes(environmentId);
  if (alreadyPinned === pinned) {
    return document;
  }
  const without = removeCatalogValue(
    document.pinnedEnvironmentIds,
    (value) => value,
    environmentId,
  );
  return {
    ...document,
    pinnedEnvironmentIds: pinned ? [...without, environmentId] : without,
  };
}

export function lastConnectedRoutesFromCatalog(
  document: ConnectionCatalogDocument,
): ReadonlyMap<EnvironmentId, string> {
  return new Map(
    (document.lastConnectedRoutes ?? []).map((entry) => [entry.environmentId, entry.routeId]),
  );
}

export function setLastConnectedRouteInCatalog(
  document: ConnectionCatalogDocument,
  environmentId: EnvironmentId,
  routeId: string | null,
): ConnectionCatalogDocument {
  const existing = document.lastConnectedRoutes ?? [];
  const current = existing.find((entry) => entry.environmentId === environmentId)?.routeId ?? null;
  if (current === routeId) return document;
  if (routeId === null) {
    return {
      ...document,
      lastConnectedRoutes: removeCatalogValue(
        existing,
        (value) => value.environmentId,
        environmentId,
      ),
    };
  }
  const hasRoute = document.targets.some(
    (target) => target.environmentId === environmentId && connectionRouteId(target) === routeId,
  );
  if (!hasRoute) return document;
  return {
    ...document,
    lastConnectedRoutes: replaceCatalogValue(existing, (value) => value.environmentId, {
      environmentId,
      routeId,
    }),
  };
}

export const hostPinFromCatalog = (
  document: ConnectionCatalogDocument,
  environmentId: EnvironmentId,
): Option.Option<string> =>
  Option.fromUndefinedOr(
    document.hostPins?.find((entry) => entry.environmentId === environmentId)?.pin,
  );

export const setHostPinInCatalog = (
  document: ConnectionCatalogDocument,
  environmentId: EnvironmentId,
  pin: string,
  options?: { readonly onlyIfUnset?: boolean },
): ConnectionCatalogDocument =>
  options?.onlyIfUnset === true && Option.isSome(hostPinFromCatalog(document, environmentId))
    ? document
    : {
        ...document,
        hostPins: replaceCatalogValue(document.hostPins ?? [], (value) => value.environmentId, {
          environmentId,
          pin,
        }),
      };

export function setHeaderAddressInCatalog(
  document: ConnectionCatalogDocument,
  environmentId: EnvironmentId,
  httpBaseUrl: string,
  opens: boolean,
): ConnectionCatalogDocument {
  // Removed while it connected.
  if (!document.targets.some((target) => target.environmentId === environmentId)) return document;
  const others = (document.headerAddresses ?? []).filter(
    (entry) => entry.environmentId !== environmentId,
  );
  const own = (document.headerAddresses ?? []).filter(
    (entry) => entry.environmentId === environmentId && entry.httpBaseUrl !== httpBaseUrl,
  );
  if (opens) own.push({ environmentId, httpBaseUrl });
  return {
    ...document,
    headerAddresses: [...others, ...own.slice(-MAX_HEADER_ADDRESSES_PER_ENVIRONMENT)],
  };
}

export function markDpopTunnelFailedInCatalog(
  document: ConnectionCatalogDocument,
  environmentId: EnvironmentId,
  tunnelUrl: string,
): ConnectionCatalogDocument {
  return {
    ...document,
    remoteDpopTokens: document.remoteDpopTokens.map((token) =>
      token.environmentId === environmentId && token.endpoint.httpBaseUrl === tunnelUrl
        ? new TokenStore.RemoteDpopAccessToken({ ...token, tunnelFailed: true })
        : token,
    ),
  };
}

export function putRemoteDpopTokenInCatalog(
  document: ConnectionCatalogDocument,
  token: TokenStore.RemoteDpopAccessToken,
): ConnectionCatalogDocument {
  const registered = document.targets.some(
    (target) =>
      target._tag === "RelayConnectionTarget" && target.environmentId === token.environmentId,
  );
  if (!registered) {
    return document;
  }
  return {
    ...document,
    remoteDpopTokens: replaceCatalogValue(
      document.remoteDpopTokens,
      (value) => value.environmentId,
      token,
    ),
  };
}
