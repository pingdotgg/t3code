import { msg } from "gt-i18n";
import { translatableDetail } from "../errors/translatable.ts";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { normalizeSecureRelayUrl } from "@t3tools/shared/relayUrl";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import type { ConnectionCatalogEntry, ConnectionRoute } from "./catalog.ts";
import { ConnectionBlockedError, type ConnectionAttemptError } from "./model.ts";

export const PullRequestRoutingPermission = Schema.Literals(["off", "read", "read-write"]);
export type PullRequestRoutingPermission = typeof PullRequestRoutingPermission.Type;
export const StoredPullRequestRoutingPermission = Schema.Struct({
  environmentId: EnvironmentId,
  connectionKey: Schema.String,
  permission: PullRequestRoutingPermission,
});
export type StoredPullRequestRoutingPermission = typeof StoredPullRequestRoutingPermission.Type;

/**
 * Trust belongs to the saved endpoints, never to an environment id advertised
 * by a server alone. With several routes the key covers all of them, sorted so
 * reordering keeps trust but adding or changing an address revokes it.
 */
export function pullRequestRoutingConnectionKey(entry: ConnectionCatalogEntry): string | null {
  const routes = [
    { target: entry.target, profile: entry.profile },
    ...(entry.alternateRoutes ?? []),
  ].filter((route) => {
    const profile = Option.getOrNull(route.profile);
    return !(profile?._tag === "BearerConnectionProfile" && profile.learned === true);
  });
  const keyFor = (route: ConnectionRoute) => routeConnectionKey(route, entry.relayOrigin);
  if (routes.length === 1) return keyFor(routes[0]!);
  const keys = routes.map(keyFor);
  return keys.every((key) => key !== null) ? JSON.stringify([...keys].sort()) : null;
}

function routeConnectionKey(
  { target, profile: routeProfile }: ConnectionRoute,
  relayOrigin: string | undefined,
): string | null {
  if (target._tag === "RelayConnectionTarget") {
    // Another window can replace the catalog while revocation is blocked.
    // A legacy grant for just the id cannot establish which relay it trusted.
    const origin =
      target.relayUrl === undefined ? relayOrigin : normalizeSecureRelayUrl(target.relayUrl);
    if (!origin || (relayOrigin !== undefined && origin !== relayOrigin)) return null;
    return JSON.stringify([target._tag, target.environmentId, origin]);
  }
  const profile = Option.getOrNull(routeProfile);
  if (target._tag === "SshConnectionTarget") {
    if (profile?._tag !== "SshConnectionProfile") return null;
    const { alias, hostname, username, port } = profile.target;
    return JSON.stringify([target._tag, target.environmentId, alias, hostname, username, port]);
  }
  const baseUrls =
    target._tag === "PrimaryConnectionTarget"
      ? [target.httpBaseUrl, target.wsBaseUrl]
      : profile?._tag === "BearerConnectionProfile"
        ? [profile.httpBaseUrl, profile.wsBaseUrl]
        : null;
  if (baseUrls === null) return null;
  try {
    const urls = baseUrls.map((baseUrl) => new URL(baseUrl));
    if (
      !["http:", "https:"].includes(urls[0]!.protocol) ||
      !["ws:", "wss:"].includes(urls[1]!.protocol) ||
      urls.some((url) => url.username || url.password)
    )
      return null;
    return JSON.stringify([
      target._tag,
      target.environmentId,
      ...urls.map((url) => url.href.replace(/\/+$/, "")),
    ]);
  } catch {
    return null;
  }
}

export function pullRequestRoutingPermissionFor(
  entry: ConnectionCatalogEntry,
  permissions: ReadonlyArray<StoredPullRequestRoutingPermission>,
): PullRequestRoutingPermission {
  const key = pullRequestRoutingConnectionKey(entry);
  return key === null
    ? "off"
    : (permissions.find((permission) => permission.connectionKey === key)?.permission ?? "off");
}

export class PullRequestRoutingPermissions extends Context.Reference<{
  readonly get: (entry: ConnectionCatalogEntry) => Effect.Effect<PullRequestRoutingPermission>;
  readonly changes: Stream.Stream<ReadonlyArray<StoredPullRequestRoutingPermission>>;
  readonly set: (
    entry: ConnectionCatalogEntry,
    permission: PullRequestRoutingPermission,
  ) => Effect.Effect<void, ConnectionAttemptError>;
  readonly forget: (environmentId: EnvironmentId) => Effect.Effect<void, ConnectionAttemptError>;
}>("@t3tools/client-runtime/connection/PullRequestRoutingPermissions", {
  defaultValue: () => ({
    get: () => Effect.succeed("off"),
    changes: Stream.succeed([]),
    set: () =>
      Effect.fail(
        new ConnectionBlockedError({
          reason: "unsupported",
          ...translatableDetail(
            msg("Pull request routing preferences are unavailable on this client."),
          ),
        }),
      ),
    forget: () => Effect.void,
  }),
}) {}

export const makePullRequestRoutingPermissions = Effect.fn("makePullRequestRoutingPermissions")(
  function* (storage: {
    readonly read: Effect.Effect<
      ReadonlyArray<StoredPullRequestRoutingPermission>,
      ConnectionAttemptError
    >;
    readonly write: (
      permissions: ReadonlyArray<StoredPullRequestRoutingPermission>,
    ) => Effect.Effect<void, ConnectionAttemptError>;
  }) {
    const state = yield* SubscriptionRef.make(yield* storage.read);
    const lock = yield* Semaphore.make(1);
    const update = (
      transform: (
        current: ReadonlyArray<StoredPullRequestRoutingPermission>,
      ) => ReadonlyArray<StoredPullRequestRoutingPermission>,
    ) =>
      lock.withPermits(1)(
        Effect.gen(function* () {
          const current = yield* SubscriptionRef.get(state);
          const next = transform(current);
          if (next === current) return;
          yield* storage.write(next);
          yield* SubscriptionRef.set(state, next);
        }),
      );
    return PullRequestRoutingPermissions.of({
      get: Effect.fn("PullRequestRoutingPermissions.get")(function (entry) {
        return SubscriptionRef.get(state).pipe(
          Effect.map((permissions) => pullRequestRoutingPermissionFor(entry, permissions)),
        );
      }),
      changes: SubscriptionRef.changes(state),
      set: Effect.fn("PullRequestRoutingPermissions.set")(function (entry, permission) {
        const connectionKey = pullRequestRoutingConnectionKey(entry);
        if (connectionKey === null)
          return Effect.fail(
            new ConnectionBlockedError({
              reason: "configuration",
              ...translatableDetail(
                msg("This environment does not have a saved connection endpoint."),
              ),
            }),
          );
        return update((current) => [
          ...current.filter((value) => value.environmentId !== entry.target.environmentId),
          ...(permission === "off"
            ? []
            : [{ environmentId: entry.target.environmentId, connectionKey, permission }]),
        ]);
      }),
      forget: Effect.fn("PullRequestRoutingPermissions.forget")(function (environmentId) {
        return update((current) =>
          current.some((permission) => permission.environmentId === environmentId)
            ? current.filter((permission) => permission.environmentId !== environmentId)
            : current,
        );
      }),
    });
  },
);
