import {
  isLocalLoopbackHost,
  isPrivateNetworkHost,
  isSharedAddressSpaceHost,
  isTailnetHost,
  normalizeHostname,
} from "@t3tools/shared/hostClassification";
import { formatIrohUrl, irohOrigin, isIrohLocalHost, parseIrohUrl } from "@t3tools/shared/irohUrl";
import { parseUrl, readPlainHttpUrl } from "@t3tools/shared/url";
import type { DesktopSshEnvironmentTarget } from "@t3tools/contracts/ipc";
import * as Option from "effect/Option";

import {
  BearerConnectionProfile,
  type ConnectionCatalogEntry,
  type ConnectionRoute,
} from "./catalog.ts";
import {
  BearerConnectionTarget,
  type ConnectionRouteKind,
  type ConnectionTarget,
  type PreparedConnection,
  PrimaryConnectionTarget,
  RelayConnectionTarget,
  SshConnectionTarget,
} from "./model.ts";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

export type { ConnectionRouteKind } from "./model.ts";

export const RELAY_ROUTE_ID = "relay";

export function connectionRouteId(target: ConnectionTarget): string {
  switch (target._tag) {
    case "PrimaryConnectionTarget":
      return "primary";
    case "RelayConnectionTarget":
      return RELAY_ROUTE_ID;
    case "BearerConnectionTarget":
    case "SshConnectionTarget":
      return target.connectionId;
  }
}

export function connectionRoutes(entry: ConnectionCatalogEntry): ReadonlyArray<ConnectionRoute> {
  return [{ target: entry.target, profile: entry.profile }, ...(entry.alternateRoutes ?? [])];
}

export function entryWithRoutes(
  entry: ConnectionCatalogEntry,
  routes: ReadonlyArray<ConnectionRoute>,
): ConnectionCatalogEntry {
  const [first, ...rest] = routes;
  if (first === undefined) {
    throw new Error("A saved environment needs at least one route.");
  }
  const { alternateRoutes: _previous, ...base } = entry;
  return {
    ...base,
    target: first.target,
    profile: first.profile,
    ...(rest.length === 0 ? {} : { alternateRoutes: rest }),
  };
}

export function routeEntry(
  entry: ConnectionCatalogEntry,
  route: ConnectionRoute,
): ConnectionCatalogEntry {
  return entryWithRoutes(entry, [route]);
}

function targetWithLabel(target: ConnectionTarget, label: string): ConnectionTarget {
  switch (target._tag) {
    case "PrimaryConnectionTarget":
      return new PrimaryConnectionTarget({ ...target, label });
    case "BearerConnectionTarget":
      return new BearerConnectionTarget({ ...target, label });
    case "RelayConnectionTarget":
      return new RelayConnectionTarget({ ...target, label });
    case "SshConnectionTarget":
      return new SshConnectionTarget({ ...target, label });
  }
}

/** Every route of an environment shows the name its server reports; null when all already do. */
export function routesWithLabel(
  routes: ReadonlyArray<ConnectionRoute>,
  label: string,
): ReadonlyArray<ConnectionRoute> | null {
  if (routes.every(({ target }) => target.label === label)) return null;
  return routes.map((route) => ({ ...route, target: targetWithLabel(route.target, label) }));
}

export function entryWithLabel(
  entry: ConnectionCatalogEntry,
  label: string,
): ConnectionCatalogEntry {
  const routes = routesWithLabel(connectionRoutes(entry), label);
  return routes === null ? entry : entryWithRoutes(entry, routes);
}

export function routeHttpBaseUrl(route: ConnectionRoute): string | null {
  if (route.target._tag === "PrimaryConnectionTarget") return route.target.httpBaseUrl;
  const profile = Option.getOrNull(route.profile);
  return profile?._tag === "BearerConnectionProfile" ? profile.httpBaseUrl : null;
}

const hostnameOf = (httpBaseUrl: string): string =>
  readPlainHttpUrl(httpBaseUrl)?.hostname ?? new URL(httpBaseUrl).hostname;

function routeHostname(route: ConnectionRoute): string | null {
  const httpBaseUrl = routeHttpBaseUrl(route);
  if (httpBaseUrl === null) return null;
  try {
    return hostnameOf(httpBaseUrl);
  } catch {
    return null;
  }
}

export function directAddressKind(hostname: string, tailscale = false) {
  // `t3 iroh connect` serves a browser from this machine, but the server is on another one.
  if (isIrohLocalHost(hostname)) return "iroh";
  if (isLocalLoopbackHost(hostname)) return "loopback";
  if (tailscale || isTailnetHost(hostname)) return "tailnet";
  if (isSharedAddressSpaceHost(hostname)) return "vpn";
  // OpenWrt and many home routers name LAN hosts under `.lan`.
  return isPrivateNetworkHost(hostname) || normalizeHostname(hostname).endsWith(".lan")
    ? "lan"
    : "public";
}

export function connectionRouteKind(route: ConnectionRoute): ConnectionRouteKind {
  switch (route.target._tag) {
    case "RelayConnectionTarget":
      return "relay";
    case "SshConnectionTarget":
      return "ssh";
    case "PrimaryConnectionTarget":
    case "BearerConnectionTarget": {
      const httpBaseUrl = routeHttpBaseUrl(route);
      if (httpBaseUrl !== null && parseIrohUrl(httpBaseUrl) !== null) return "iroh";
      const hostname = routeHostname(route);
      if (hostname === null) return "public";
      const profile = Option.getOrNull(route.profile);
      return directAddressKind(
        hostname,
        profile?._tag === "BearerConnectionProfile" && profile.network === "tailscale",
      );
    }
  }
}

/**
 * Whether the route's address reaches the same machine on every network: TLS
 * and iroh keys prove who answers, and loopback cannot move. Any other plain
 * http address, a tailnet one too once Tailscale is down, can belong to another
 * machine after a network change, so an answer from it is not kept.
 */
export function routeKeepsItsHost(route: ConnectionRoute): boolean {
  if (routeHttpBaseUrl(route)?.startsWith("https:") === true) return true;
  const kind = connectionRouteKind(route);
  return kind === "loopback" || kind === "iroh";
}

/**
 * Whether uploads reach the server with no relay, tunnel, or forward between. Only then may a
 * file pass the usual size cap, and the server checks the same from its side.
 *
 * The server can confirm a Tailscale peer even when the client dials a custom domain.
 */
export function isDirectUploadConnection(
  connection: Pick<PreparedConnection, "target" | "httpBaseUrl" | "routeKind"> | null,
  tailscalePeer = false,
): boolean {
  const tag = connection?.target._tag;
  if (tag !== "PrimaryConnectionTarget" && tag !== "BearerConnectionTarget") return false;
  // Its address is this device's own end of the forward.
  if (connection!.routeKind === "iroh") return false;
  try {
    const kind = directAddressKind(hostnameOf(connection!.httpBaseUrl), tailscalePeer);
    return kind === "loopback" || kind === "lan" || kind === "tailnet" || kind === "vpn";
  } catch {
    return false;
  }
}

/** The kind of route that holds uploads to the usual size cap; null when direct or not connected. */
export type IndirectUploadRoute = "t3-connect" | "other";

export function indirectUploadRoute(
  connection: Pick<PreparedConnection, "target" | "httpBaseUrl" | "routeKind"> | null,
  tailscalePeer = false,
): IndirectUploadRoute | null {
  if (connection === null || isDirectUploadConnection(connection, tailscalePeer)) return null;
  return connection.target._tag === "RelayConnectionTarget" ? "t3-connect" : "other";
}

/** A loopback or LAN host answers within a few seconds or is not there. */
export function isNearbyAddress(httpBaseUrl: string): boolean {
  if (parseIrohUrl(httpBaseUrl) !== null) return false;
  try {
    const kind = directAddressKind(hostnameOf(httpBaseUrl));
    return kind === "loopback" || kind === "lan";
  } catch {
    return false;
  }
}

const ROUTE_KIND_RANK: Record<ConnectionRouteKind, number> = {
  loopback: 0,
  lan: 1,
  tailnet: 2,
  vpn: 2,
  iroh: 3,
  public: 4,
  ssh: 5,
  relay: 6,
};

export function insertRoute(
  routes: ReadonlyArray<ConnectionRoute>,
  route: ConnectionRoute,
  { aheadOfSameKind = false }: { readonly aheadOfSameKind?: boolean } = {},
): ReadonlyArray<ConnectionRoute> {
  const kind = connectionRouteKind(route);
  const rank = ROUTE_KIND_RANK[kind];
  const index = routes.findIndex((existing) => {
    const existingKind = connectionRouteKind(existing);
    return ROUTE_KIND_RANK[existingKind] > rank || (aheadOfSameKind && existingKind === kind);
  });
  return index === -1
    ? [...routes, route]
    : [...routes.slice(0, index), route, ...routes.slice(index)];
}

export function upsertRoute(
  routes: ReadonlyArray<ConnectionRoute>,
  route: ConnectionRoute,
): ReadonlyArray<ConnectionRoute> {
  const id = connectionRouteId(route.target);
  return routes.some((existing) => connectionRouteId(existing.target) === id)
    ? routes.map((existing) => (connectionRouteId(existing.target) === id ? route : existing))
    : // A route paired at a new address, such as localhost beside a saved
      // 127.0.0.1, goes first among its kind so its fresh credential connects.
      insertRoute(routes, route, { aheadOfSameKind: true });
}

export function findRouteToSameAddress(
  routes: ReadonlyArray<ConnectionRoute>,
  route: ConnectionRoute,
): ConnectionRoute | undefined {
  const key = routeAddressKey(route);
  return key === null ? undefined : routes.find((existing) => routeAddressKey(existing) === key);
}

function routeOriginKey(url: string): string {
  const iroh = parseIrohUrl(url);
  return iroh !== null ? irohOrigin(iroh) : url.replace(/\/+$/, "");
}

function routeAddressKey(route: ConnectionRoute): string | null {
  const profile = Option.getOrNull(route.profile);
  switch (profile?._tag) {
    case "BearerConnectionProfile":
      return `bearer:${routeOriginKey(profile.httpBaseUrl)}`;
    case "SshConnectionProfile":
      return `ssh:${sshTargetKey(profile.target)}`;
    default:
      return null;
  }
}

export const T3_CONNECT_NAME = "T3 Connect";

/** What a direct address is called; a public one by its hostname. */
export function addressLabelText(
  kind: ReturnType<typeof directAddressKind>,
  httpBaseUrl: string | null,
  resolve: M = mSource,
): string {
  switch (kind) {
    case "loopback":
      return resolve(msg("This device"));
    case "lan":
      return "LAN";
    case "tailnet":
      // Tailscale Serve answers over HTTPS on the machine's name; the same machine's
      // plain address is another route, so the two are told apart.
      return httpBaseUrl?.startsWith("https:") === true
        ? resolve(msg("Tailscale HTTPS"))
        : "Tailscale";
    case "vpn":
      return "VPN";
    case "iroh":
      return "Iroh";
    case "public":
      return (
        (httpBaseUrl === null ? null : (parseUrl(httpBaseUrl)?.hostname ?? null)) ??
        resolve(msg("Remote link"))
      );
  }
}

/** @public */
export function connectionRouteLabelText(route: ConnectionRoute, resolve: M = mSource): string {
  const kind = connectionRouteKind(route);
  switch (kind) {
    case "relay":
      return T3_CONNECT_NAME;
    case "ssh": {
      const profile = Option.getOrNull(route.profile);
      return profile?._tag === "SshConnectionProfile"
        ? `SSH ${profile.target.username ? `${profile.target.username}@` : ""}${profile.target.hostname}`
        : "SSH";
    }
    default:
      return addressLabelText(kind, routeHttpBaseUrl(route), resolve);
  }
}

export function connectionRouteAddress(route: ConnectionRoute): string | null {
  if (route.target._tag === "SshConnectionTarget") {
    const profile = Option.getOrNull(route.profile);
    return profile?._tag === "SshConnectionProfile" ? profile.target.alias : null;
  }
  return routeHttpBaseUrl(route);
}

/** Learned routes alone must not make relay environments manually retryable. */
export const hasSavedBearerRoute = (entry: ConnectionCatalogEntry) =>
  connectionRoutes(entry).some((r) => !isLearned(r) && r.target._tag === "BearerConnectionTarget");

export function hasRelayRoute(
  entry: Pick<ConnectionCatalogEntry, "target" | "alternateRoutes">,
): boolean {
  return [entry.target, ...(entry.alternateRoutes ?? []).map((route) => route.target)].some(
    (target) => target._tag === "RelayConnectionTarget",
  );
}

export function mergeLearnedRoutes(input: {
  readonly entry: ConnectionCatalogEntry;
  readonly activeRoute: ConnectionRoute;
  readonly reported: ReadonlyArray<ReportedEndpoint>;
  /** Plain HTTP routes are unusable from an HTTPS page (mixed content). */
  readonly allowInsecure: boolean;
  /** `iroh://` routes are only usable in clients that provide an `IrohGateway`. */
  readonly allowIroh?: boolean;
}): ReadonlyArray<ConnectionRoute> | null {
  const { entry } = input;
  const active = input.activeRoute.target;
  const saved = connectionRoutes(entry);
  if (active._tag !== "RelayConnectionTarget" && active._tag !== "BearerConnectionTarget") {
    return null;
  }
  const activeProfile = Option.getOrNull(input.activeRoute.profile);
  const authorization =
    active._tag === "RelayConnectionTarget" ||
    (activeProfile?._tag === "BearerConnectionProfile" &&
      activeProfile.authorization === "t3-connect")
      ? ("t3-connect" as const)
      : undefined;
  const sharedCredential =
    authorization === undefined && active._tag === "BearerConnectionTarget"
      ? credentialConnectionId(active.connectionId)
      : undefined;
  type ParsedReportedEndpoint =
    | {
        readonly kind: "http";
        readonly origin: string;
        readonly httpBaseUrl: string;
        readonly wsBaseUrl: string;
        readonly plainHttp: boolean;
        readonly tailscale: boolean;
      }
    | {
        readonly kind: "iroh";
        readonly origin: string;
        readonly httpBaseUrl: string;
        readonly wsBaseUrl: string;
      };
  const reported = new Map<string, ParsedReportedEndpoint>();
  for (const endpoint of input.reported) {
    const iroh = parseIrohUrl(endpoint.httpBaseUrl);
    if (iroh !== null) {
      if (input.allowIroh !== true) continue;
      if (endpoint.kind !== undefined && endpoint.kind !== "iroh") continue;
      const origin = irohOrigin(iroh);
      const formatted = formatIrohUrl(iroh);
      reported.set(origin, {
        kind: "iroh",
        origin,
        httpBaseUrl: formatted,
        wsBaseUrl: formatted,
      });
      continue;
    }
    let url: URL;
    try {
      url = new URL(endpoint.httpBaseUrl);
    } catch {
      continue;
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") continue;
    if (url.protocol === "http:" && !input.allowInsecure) continue;
    // A loopback address names whichever device opens it, never the server.
    if (isLocalLoopbackHost(url.hostname)) continue;
    reported.set(url.origin, {
      kind: "http",
      origin: url.origin,
      httpBaseUrl: `${url.origin}/`,
      wsBaseUrl: `${url.protocol === "https:" ? "wss:" : "ws:"}//${url.host}/`,
      plainHttp: url.protocol === "http:",
      tailscale: endpoint.kind === "tailnet",
    });
  }
  const known = new Set(
    saved.flatMap((route) => {
      const url = routeHttpBaseUrl(route);
      return url === null || isLearned(route) ? [] : [routeOriginKey(url)];
    }),
  );
  const kept = saved.flatMap((route): ReadonlyArray<ConnectionRoute> => {
    const url = routeHttpBaseUrl(route);
    const key = url === null ? null : routeOriginKey(url);
    const matched = key === null ? undefined : reported.get(key);
    if (!isLearned(route)) {
      if (matched === undefined) return [route];
      return [
        matched.kind === "iroh"
          ? withIrohUrl(route, matched.httpBaseUrl)
          : withNetwork(route, matched.tailscale),
      ];
    }
    if (key === null || matched === undefined || known.has(key)) return [];
    if (matched.kind === "http" && sendsTokenInClear(saved, route, matched.tailscale)) return [];
    known.add(key);
    return [
      matched.kind === "iroh"
        ? withIrohUrl(route, matched.httpBaseUrl)
        : withNetwork(route, matched.tailscale),
    ];
  });
  let next: ReadonlyArray<ConnectionRoute> = kept;
  for (const endpoint of reported.values()) {
    if (known.has(endpoint.origin)) continue;
    if (
      endpoint.kind === "http" &&
      endpoint.plainHttp &&
      sharedCredential !== undefined &&
      !endpoint.tailscale &&
      !tokenAllowsPlainHttp(saved, sharedCredential)
    ) {
      continue;
    }
    const connectionId = learnedConnectionId(
      entry.target.environmentId,
      endpoint.origin,
      sharedCredential,
    );
    next = insertRoute(next, {
      target: new BearerConnectionTarget({
        environmentId: entry.target.environmentId,
        label: entry.target.label,
        connectionId,
      }),
      profile: Option.some(
        new BearerConnectionProfile({
          connectionId,
          environmentId: entry.target.environmentId,
          label: entry.target.label,
          httpBaseUrl: endpoint.httpBaseUrl,
          wsBaseUrl: endpoint.wsBaseUrl,
          learned: true,
          ...(authorization === undefined ? {} : { authorization }),
          ...(endpoint.kind === "http" && endpoint.tailscale
            ? { network: "tailscale" as const }
            : {}),
        }),
      ),
    });
  }
  const signature = (routes: ReadonlyArray<ConnectionRoute>) =>
    routes
      .map(
        (route) =>
          `${connectionRouteId(route.target)} ${routeHttpBaseUrl(route) ?? ""} ${connectionRouteKind(route)}`,
      )
      .join("\n");
  return signature(saved) === signature(next) ? null : next;
}

// A paired token goes to a plain HTTP address outside the tailnet only when
// it was paired that way, so a token paired over HTTPS, loopback, or the
// tailnet keeps to the transports it was issued for.
function tokenAllowsPlainHttp(
  routes: ReadonlyArray<ConnectionRoute>,
  credentialId: string,
): boolean {
  const credentialRoute = routes.find((route) => connectionRouteId(route.target) === credentialId);
  return (
    credentialRoute !== undefined &&
    routeHttpBaseUrl(credentialRoute)?.startsWith("http:") === true &&
    (connectionRouteKind(credentialRoute) === "lan" ||
      connectionRouteKind(credentialRoute) === "public")
  );
}

/**
 * Whether connecting over `route` would send a paired token over plain HTTP
 * that it wasn't paired over. Checked against the token the route borrows,
 * so a route learned before this rule existed is refused too.
 */
export function sendsTokenInClear(
  routes: ReadonlyArray<ConnectionRoute>,
  route: ConnectionRoute,
  tailscale?: boolean,
): boolean {
  const profile = Option.getOrNull(route.profile);
  if (profile?._tag !== "BearerConnectionProfile" || profile.authorization === "t3-connect") {
    return false;
  }
  if ((tailscale ?? profile.network === "tailscale") || !profile.httpBaseUrl.startsWith("http:")) {
    return false;
  }
  const credentialId = credentialConnectionId(connectionRouteId(route.target));
  return (
    credentialId !== connectionRouteId(route.target) && !tokenAllowsPlainHttp(routes, credentialId)
  );
}

/** Routes a connect may use: none sends a paired token over plain HTTP it wasn't paired over. */
export function usableRoutes(entry: ConnectionCatalogEntry): ReadonlyArray<ConnectionRoute> {
  const routes = connectionRoutes(entry);
  return routes.filter((route) => !sendsTokenInClear(routes, route));
}

export interface ReportedEndpoint {
  readonly httpBaseUrl: string;
  readonly kind?: string;
}

function withIrohUrl(route: ConnectionRoute, httpBaseUrl: string): ConnectionRoute {
  const profile = Option.getOrNull(route.profile);
  if (
    profile?._tag !== "BearerConnectionProfile" ||
    (profile.httpBaseUrl === httpBaseUrl && profile.wsBaseUrl === httpBaseUrl)
  ) {
    return route;
  }
  return {
    target: route.target,
    profile: Option.some(
      new BearerConnectionProfile({
        connectionId: profile.connectionId,
        environmentId: profile.environmentId,
        label: profile.label,
        httpBaseUrl,
        wsBaseUrl: httpBaseUrl,
        ...(profile.learned === undefined ? {} : { learned: profile.learned }),
        ...(profile.authorization === undefined ? {} : { authorization: profile.authorization }),
        ...(profile.network === undefined ? {} : { network: profile.network }),
        ...(profile.pairedOver === undefined ? {} : { pairedOver: profile.pairedOver }),
      }),
    ),
  };
}

function withNetwork(route: ConnectionRoute, tailscale: boolean): ConnectionRoute {
  const profile = Option.getOrNull(route.profile);
  if (profile?._tag !== "BearerConnectionProfile") return route;
  if ((profile.network === "tailscale") === tailscale) return route;
  return {
    target: route.target,
    profile: Option.some(
      new BearerConnectionProfile({
        connectionId: profile.connectionId,
        environmentId: profile.environmentId,
        label: profile.label,
        httpBaseUrl: profile.httpBaseUrl,
        wsBaseUrl: profile.wsBaseUrl,
        ...(profile.learned === undefined ? {} : { learned: profile.learned }),
        ...(profile.authorization === undefined ? {} : { authorization: profile.authorization }),
        ...(tailscale ? { network: "tailscale" as const } : {}),
        ...(profile.pairedOver === undefined ? {} : { pairedOver: profile.pairedOver }),
      }),
    ),
  };
}

function learnedConnectionId(
  environmentId: string,
  origin: string,
  sharedCredential: string | undefined,
): string {
  return sharedCredential === undefined
    ? `learned:${environmentId}:${origin}`
    : `learned:${environmentId}:${origin}@${sharedCredential}`;
}

export function credentialConnectionId(connectionId: string): string {
  const at = connectionId.indexOf("@");
  return connectionId.startsWith("learned:") && at !== -1
    ? connectionId.slice(at + 1)
    : connectionId;
}

export function isLearned(route: ConnectionRoute): boolean {
  const profile = Option.getOrNull(route.profile);
  return profile?._tag === "BearerConnectionProfile" && profile.learned === true;
}

/**
 * The route whose address the user typed, and can change. One found through another route borrows
 * that route's sign-in, and T3 Connect keeps its own routes current.
 */
export const typedAddressRoute = (entry: ConnectionCatalogEntry): ConnectionRoute | undefined =>
  connectionRoutes(entry).find(
    (route) => route.target._tag === "BearerConnectionTarget" && !isLearned(route),
  );

/** Whether a route's address can be changed here. T3 Connect keeps the ones it knows current. */
export function canEditRouteAddress(entry: ConnectionCatalogEntry, routeId: string): boolean {
  const typed = typedAddressRoute(entry);
  return (
    typed !== undefined && !hasRelayRoute(entry) && connectionRouteId(typed.target) === routeId
  );
}

export function isRelayLearnedRoute(route: ConnectionRoute): boolean {
  const profile = Option.getOrNull(route.profile);
  return (
    profile?._tag === "BearerConnectionProfile" &&
    profile.learned === true &&
    profile.authorization === "t3-connect"
  );
}

/** A route that signs in through T3 Connect, so a code minted over it belongs to that account. */
export function signsInThroughConnect(route: ConnectionRoute | undefined): boolean {
  return (
    route !== undefined &&
    (route.target._tag === "RelayConnectionTarget" || isRelayLearnedRoute(route))
  );
}

export function isPairedOverConnect(route: ConnectionRoute): boolean {
  const profile = Option.getOrNull(route.profile);
  return profile?._tag === "BearerConnectionProfile" && profile.pairedOver === "t3-connect";
}

/**
 * What a T3 Connect sign-out leaves: no Connect route, nothing learned through it, and no
 * address paired with a code minted over it, so the next account inherits none of them.
 */
export function routesAfterSignOut(
  routes: ReadonlyArray<ConnectionRoute>,
): ReadonlyArray<ConnectionRoute> {
  return routes
    .filter((route) => route.target._tag === "RelayConnectionTarget" || isPairedOverConnect(route))
    .reduce(
      (remaining, route) => routesAfterRemoving(remaining, connectionRouteId(route.target)),
      routes,
    );
}

/**
 * A learned route borrows the credential of the route it was learned over, so
 * it cannot outlive that route: removing T3 Connect also removes routes learned
 * through it, and removing a paired address removes routes that borrow its
 * token.
 */
export function routesAfterRemoving(
  routes: ReadonlyArray<ConnectionRoute>,
  removedId: string,
): ReadonlyArray<ConnectionRoute> {
  const removed = routes.find((route) => connectionRouteId(route.target) === removedId);
  if (removed === undefined) return routes;
  return routes.filter((route) => {
    if (route === removed) return false;
    if (!isLearned(route)) return true;
    if (isRelayLearnedRoute(route)) {
      return removed.target._tag !== "RelayConnectionTarget";
    }
    return credentialConnectionId(connectionRouteId(route.target)) !== removedId;
  });
}

/**
 * A route is offered for removal only when removing it leaves a route behind.
 * A learned route would be learned again, and the last route a learned route
 * borrows from would take the whole environment with it.
 */
export function canRemoveRoute(
  routes: ReadonlyArray<ConnectionRoute>,
  route: ConnectionRoute,
): boolean {
  return (
    !isLearned(route) && routesAfterRemoving(routes, connectionRouteId(route.target)).length > 0
  );
}

/**
 * A dragged route order shows until the saved routes catch up with it. It is
 * stale, and returns null, once the saved order matches it or the saved routes
 * are no longer the same set: kept any longer, it would hide a route added
 * later whenever the count happened to match again.
 */
export function pendingRouteOrder(
  pending: ReadonlyArray<string> | null,
  savedIds: ReadonlyArray<string>,
): ReadonlyArray<string> | null {
  if (pending === null || pending.length !== savedIds.length) return null;
  const saved = new Set(savedIds);
  if (!pending.every((id) => saved.has(id))) return null;
  return pending.some((id, index) => id !== savedIds[index]) ? pending : null;
}

/** Whether a T3 Connect sign-out removes the whole environment. */
export function removedWithRelay(entry: ConnectionCatalogEntry): boolean {
  return routesAfterSignOut(connectionRoutes(entry)).length === 0;
}

export function sshTargetKey(target: DesktopSshEnvironmentTarget): string {
  return JSON.stringify([target.alias, target.hostname, target.username, target.port]);
}
