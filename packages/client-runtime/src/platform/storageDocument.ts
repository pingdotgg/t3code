import { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";

import {
  BearerConnectionProfile,
  type ConnectionRegistration,
  ConnectionCredential,
  ConnectionProfile,
} from "../connection/catalog.ts";
import {
  BearerConnectionTarget,
  type ConnectionTarget,
  PersistedConnectionTarget,
} from "../connection/model.ts";
import * as TokenStore from "../authorization/tokenStore.ts";
import { StoredPullRequestRoutingPermission } from "../connection/pullRequestRoutingPermissions.ts";

export const StoredConnectionCredential = Schema.Struct({
  connectionId: Schema.String,
  credential: ConnectionCredential,
});
export type StoredConnectionCredential = typeof StoredConnectionCredential.Type;

/**
 * A route through a company gateway, stored apart from the others. A build from before gateway
 * routes ignores the key it does not know, where a gateway profile or a proxy credential among
 * the others would connect around the gateway or fail the whole document.
 */
const StoredGatewayRoute = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  /** Where the route sits among `targets`, so the catalog keeps its order across a reload. */
  index: Schema.Number,
  target: BearerConnectionTarget,
  profile: BearerConnectionProfile,
  credential: Schema.optionalKey(ConnectionCredential),
});

const catalogFields = {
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
  pinnedEnvironmentIds: Schema.Array(EnvironmentId).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed([])),
  ),
};

const LoadedConnectionCatalogDocument = Schema.Struct(catalogFields);

const isGatewayProfile = (
  profile: typeof ConnectionProfile.Encoded,
): profile is typeof BearerConnectionProfile.Encoded =>
  profile._tag === "BearerConnectionProfile" && profile.gateway !== undefined;

/**
 * The catalog as clients hold it. Gateway routes sit among the others here, not on disk. The
 * two shapes are joined as plain data, so each route is decoded once, by the catalog it joins.
 */
const StoredConnectionCatalogDocument = Schema.toEncoded(
  Schema.Struct({
    ...catalogFields,
    gatewayRoutes: Schema.optionalKey(Schema.Array(StoredGatewayRoute)),
  }),
);
type StoredCatalog = typeof StoredConnectionCatalogDocument.Type;
type LoadedCatalog = typeof LoadedConnectionCatalogDocument.Encoded;

export const ConnectionCatalogDocument = StoredConnectionCatalogDocument.pipe(
  Schema.decodeTo(
    LoadedConnectionCatalogDocument,
    SchemaTransformation.transform({
      decode: ({ gatewayRoutes = [], ...stored }): LoadedCatalog => {
        const targets = [...stored.targets];
        for (const route of [...gatewayRoutes].sort((a, b) => a.index - b.index)) {
          targets.splice(Math.min(route.index, targets.length), 0, route.target);
        }
        return {
          ...stored,
          targets,
          profiles: [...stored.profiles, ...gatewayRoutes.map((route) => route.profile)],
          credentials: [
            ...stored.credentials,
            ...gatewayRoutes.flatMap((route) =>
              route.credential === undefined
                ? []
                : [{ connectionId: route.profile.connectionId, credential: route.credential }],
            ),
          ],
        };
      },
      encode: (loaded): StoredCatalog => {
        const gatewayProfiles = new Map(
          loaded.profiles
            .filter(isGatewayProfile)
            .map((profile) => [profile.connectionId, profile]),
        );
        if (gatewayProfiles.size === 0) return loaded;
        const apart = (connectionId: string) => gatewayProfiles.has(connectionId);
        return {
          ...loaded,
          targets: loaded.targets.filter(
            (target) => target._tag !== "BearerConnectionTarget" || !apart(target.connectionId),
          ),
          profiles: loaded.profiles.filter((profile) => !apart(profile.connectionId)),
          credentials: loaded.credentials.filter((stored) => !apart(stored.connectionId)),
          gatewayRoutes: loaded.targets.flatMap((target, index) => {
            const profile =
              target._tag === "BearerConnectionTarget"
                ? gatewayProfiles.get(target.connectionId)
                : undefined;
            if (profile === undefined || target._tag !== "BearerConnectionTarget") return [];
            const credential = loaded.credentials.find(
              (stored) => stored.connectionId === target.connectionId,
            )?.credential;
            return [
              {
                schemaVersion: 1 as const,
                index,
                target,
                profile,
                ...(credential === undefined ? {} : { credential }),
              },
            ];
          }),
        };
      },
    }),
  ),
);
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
  return {
    ...removeRouteMetadata(document, dropped),
    targets: [...others.slice(0, insertAt), ...routes, ...others.slice(insertAt)],
  };
}

export function registerConnectionInCatalog(
  document: ConnectionCatalogDocument,
  registration: ConnectionRegistration,
  routes: ReadonlyArray<PersistedConnectionTarget> = [registration.target],
): ConnectionCatalogDocument {
  const environmentId = registration.target.environmentId;
  const routed = setRoutesInCatalog(document, environmentId, routes);
  const next =
    routed.removedEnvironmentIds?.includes(environmentId) === true
      ? {
          ...routed,
          removedEnvironmentIds: routed.removedEnvironmentIds.filter((id) => id !== environmentId),
        }
      : routed;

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

/** Records the removal, so T3 Connect discovery does not add the environment back. */
export function removeConnectionFromCatalog(
  document: ConnectionCatalogDocument,
  environmentId: EnvironmentId,
  options?: { readonly preservePin?: boolean },
): ConnectionCatalogDocument {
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
  if ((document.removedEnvironmentIds ?? []).length === 0) return document;
  return { ...document, removedEnvironmentIds: [] };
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
