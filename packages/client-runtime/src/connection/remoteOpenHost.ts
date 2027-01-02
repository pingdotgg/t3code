import type { RemoteOpenTarget } from "@t3tools/contracts/editor";
import { normalizeHostname } from "@t3tools/shared/hostClassification";
import * as Option from "effect/Option";

import type { ConnectionRoute } from "./catalog.ts";
import type { PreparedConnection } from "./model.ts";
import { connectionRouteId } from "./routes.ts";

export interface RemoteOpenHost {
  readonly kind: "ssh-alias" | RemoteOpenTarget["kind"];
  readonly host: string;
  readonly username?: string;
}

export interface RemoteOpenSelection {
  readonly host: RemoteOpenHost;
  /** The route in use can't carry SSH, so the link dials a host the client may not reach. */
  readonly isFallback: boolean;
}

export type ActiveConnection = Pick<PreparedConnection, "target" | "httpBaseUrl">;

function sshRouteHost(route: ConnectionRoute): RemoteOpenHost | null {
  const profile = Option.getOrNull(route.profile);
  if (profile?._tag !== "SshConnectionProfile" || profile.target.alias.length === 0) return null;
  const { alias } = profile.target;
  const userSeparator = alias.lastIndexOf("@");
  const username =
    profile.target.username?.trim() ||
    (userSeparator === -1 ? null : alias.slice(0, userSeparator));
  return {
    kind: "ssh-alias",
    host: userSeparator === -1 ? alias : alias.slice(userSeparator + 1),
    ...(username === null ? {} : { username }),
  };
}

function urlHostname(url: string): string | null {
  try {
    return normalizeHostname(new URL(url).hostname);
  } catch {
    return null;
  }
}

/** The SSH host for editor links, following the route in use where that route can carry SSH. */
export function selectRemoteOpenHost(input: {
  /** The environment's saved routes, preferred route first. */
  readonly routes: ReadonlyArray<ConnectionRoute>;
  readonly activeConnection: ActiveConnection | null;
  readonly remoteOpenTargets: ReadonlyArray<RemoteOpenTarget> | undefined;
}): RemoteOpenSelection | null {
  const { activeConnection: active, remoteOpenTargets: targets = [] } = input;
  const activeRoute =
    active === null
      ? undefined
      : input.routes.find(
          (route) => connectionRouteId(route.target) === connectionRouteId(active.target),
        );
  for (const route of activeRoute === undefined ? input.routes : [activeRoute, ...input.routes]) {
    const host = sshRouteHost(route);
    if (host !== null) return { host, isFallback: route !== activeRoute };
  }

  // Read from the connection: a learned route can leave the catalog while still in use.
  const activeHost = active === null ? null : urlHostname(active.httpBaseUrl);
  const inUse = targets.find((target) => normalizeHostname(target.host) === activeHost);
  if (inUse !== undefined) return { host: inUse, isFallback: false };
  // Only a client already connected through a LAN address is known to reach it.
  const fallback = targets.find((target) => target.kind !== "lan");
  return fallback === undefined ? null : { host: fallback, isFallback: true };
}
