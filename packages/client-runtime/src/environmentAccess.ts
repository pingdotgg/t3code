import {
  AuthAccessWriteScope,
  type AuthAccessSnapshot,
  type AuthClientMetadata,
  type AuthClientSession,
  AuthDiagnosticsReadScope,
  type AuthEnvironmentScope,
  AuthFilesystemReadScope,
  type AuthGrantScope,
  AuthOrchestrationReadScope,
  type AuthPairingLink,
  type AuthSessionState,
  AuthStandardClientScopes,
  AuthTerminalOperateScope,
  AuthTerminalReadScope,
  type ServerAuthSessionMethod,
} from "@t3tools/contracts/auth";
import type { AuthSessionId, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { AdvertisedEndpoint } from "@t3tools/contracts/remoteAccess";
import type { ServerDirectEndpoint } from "@t3tools/contracts/server";
import { createAdvertisedEndpoint } from "@t3tools/shared/advertisedEndpoint";
import { isLocalLoopbackHost, isWildcardHost } from "@t3tools/shared/hostClassification";
import { setPairingTokenOnUrl } from "@t3tools/shared/remote";
import { parseUrl } from "@t3tools/shared/url";
import * as DateTime from "effect/DateTime";
import { mSource, msg, part as gtPart, plural, type M } from "gt-i18n";

import type { ConnectionCatalogEntry } from "./connection/catalog.ts";
import type { PreparedConnection } from "./connection/model.ts";
import {
  addressLabelText,
  connectionRoutes,
  directAddressKind,
  isLearned,
  routeHttpBaseUrl,
} from "./connection/routes.ts";

export interface AccessPairingLink {
  readonly id: string;
  readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
  readonly subject: string;
  readonly label?: string;
  readonly createdAt: string;
  readonly expiresAt: string;
}

export interface AccessClientSession {
  readonly sessionId: AuthSessionId;
  readonly subject: string;
  readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
  readonly method: ServerAuthSessionMethod;
  readonly client: AuthClientMetadata;
  readonly issuedAt: string;
  readonly expiresAt: string;
  readonly lastConnectedAt: string | null;
  readonly connected: boolean;
  readonly current: boolean;
  /** See `AuthClientSession`. */
  readonly proofKeyThumbprint?: string;
}

/** Newest first. */
function sortPairingLinks(links: ReadonlyArray<AccessPairingLink>) {
  if (links.length < 2) return [...links];
  return links
    .map((link) => ({ link, time: Date.parse(link.createdAt) }))
    .sort((left, right) => right.time - left.time)
    .map(({ link }) => link);
}

function sortClientSessions(sessions: ReadonlyArray<AccessClientSession>) {
  if (sessions.length < 2) return [...sessions];
  return sessions
    .map((session) => ({ session, time: Date.parse(session.issuedAt) }))
    .sort(
      (left, right) =>
        Number(right.session.current) - Number(left.session.current) ||
        Number(right.session.connected) - Number(left.session.connected) ||
        right.time - left.time,
    )
    .map(({ session }) => session);
}

function toAccessPairingLink(pairingLink: AuthPairingLink): AccessPairingLink {
  return {
    ...pairingLink,
    scopes: pairingLink.permissions ?? pairingLink.scopes,
    createdAt: DateTime.formatIso(pairingLink.createdAt),
    expiresAt: DateTime.formatIso(pairingLink.expiresAt),
  };
}

function toAccessClientSession(clientSession: AuthClientSession): AccessClientSession {
  return {
    ...clientSession,
    scopes: clientSession.permissions ?? clientSession.scopes,
    issuedAt: DateTime.formatIso(clientSession.issuedAt),
    expiresAt: DateTime.formatIso(clientSession.expiresAt),
    lastConnectedAt:
      clientSession.lastConnectedAt === null
        ? null
        : DateTime.formatIso(clientSession.lastConnectedAt),
  };
}

export interface EnvironmentAccessLists {
  readonly pairingLinks: ReadonlyArray<AccessPairingLink>;
  readonly clientSessions: ReadonlyArray<AccessClientSession>;
}

/** An environment's access snapshot in the order clients list it. */
export function environmentAccessLists(snapshot: AuthAccessSnapshot): EnvironmentAccessLists {
  return {
    pairingLinks: sortPairingLinks(snapshot.pairingLinks.map(toAccessPairingLink)),
    clientSessions: sortClientSessions(snapshot.clientSessions.map(toAccessClientSession)),
  };
}

/**
 * Whether a link this client created was used, revoked or expired. `staleSnapshot` is the one from
 * `rereadAuthAccess` right after creating it: it can predate the link, any other cannot.
 */
export function createdPairingLinkEnded(
  created: {
    readonly id: string;
    readonly expiresAt: string;
    readonly staleSnapshot: AuthAccessSnapshot | null;
  },
  snapshot: AuthAccessSnapshot | null,
  nowMs: number,
): boolean {
  if (Date.parse(created.expiresAt) <= nowMs) return true;
  return (
    snapshot !== null &&
    snapshot !== created.staleSnapshot &&
    !snapshot.pairingLinks.some((link) => link.id === created.id)
  );
}

export function accessScopeCountLabel(
  scopes: ReadonlyArray<AuthEnvironmentScope>,
  resolve: M = mSource,
): string {
  return resolve(
    msg`${plural(
      { count: scopes.length },
      {
        one: gtPart`${{ count: scopes.length }} scope`,
        other: gtPart`${{ count: scopes.length }} scopes`,
      },
    )}`,
  );
}

export function clientSessionName({
  client,
  subject,
}: Pick<AccessClientSession, "client" | "subject">): string {
  return client.label ?? ([client.os, client.browser].filter(Boolean).join(" · ") || subject);
}

export const isClientSessionLive = (
  session: Pick<AccessClientSession, "current" | "connected">,
): boolean => session.current || session.connected;

/**
 * Whether "revoke all others" has anything to revoke. Null lists are unknown, and then a revoke
 * is offered.
 */
export function canRevokeOtherClients(
  lists: Pick<EnvironmentAccessLists, "clientSessions"> | null,
): boolean {
  return lists === null || lists.clientSessions.some((session) => !session.current);
}

/**
 * Shown before a revoke, which ends every session of the client's device key when it has one.
 * `deviceKey` is this device's own, null while unknown.
 */
export function revokeClientConsequence(
  session: Pick<AccessClientSession, "subject" | "method" | "proofKeyThumbprint">,
  deviceKey: string | null,
  resolve: M = mSource,
): string {
  const { proofKeyThumbprint } = session;
  // The host never ends the asking session. It keeps this device's others too, but only when the
  // asking one is signed with the same key.
  if (proofKeyThumbprint !== undefined && proofKeyThumbprint === deviceKey) {
    return resolve(msg("The session you're using now stays."));
  }
  const scope =
    proofKeyThumbprint !== undefined && deviceKey !== null
      ? [resolve(msg("Its other sessions here end too."))]
      : session.method === "dpop-access-token"
        ? // An older host doesn't say which sessions share a device.
          [resolve(msg("Its other sessions here can end too."))]
        : [];
  return [...scope, resolve(msg("It needs a new pairing link to connect again."))].join(" ");
}

export function revokedOtherClientsMessage(count: number, resolve: M = mSource): string {
  // Only sessions are counted, and an approved device can be revoked without having one.
  if (count === 0) return resolve(msg("Revoked access for all other devices"));
  return count === 1
    ? resolve(msg("Revoked 1 other client"))
    : resolve(msg`${plural({ count }, { other: gtPart`Revoked ${{ count }} clients` })}`);
}

/** The scopes a session may hand to another client. The server checks each again. */
export function delegatableScopes(
  session: AuthSessionState | null,
): ReadonlyArray<AuthEnvironmentScope> {
  return session?.authenticated ? (session.permissions ?? session.scopes ?? []) : [];
}

/** The scopes a new pairing link starts from, or the read-only ones, that the session may grant. */
export function pairingScopePreset(
  preset: "standard" | "read-only",
  delegatable: ReadonlyArray<AuthEnvironmentScope>,
): ReadonlyArray<AuthGrantScope> {
  const scopes: ReadonlyArray<AuthGrantScope> =
    preset === "standard"
      ? AuthStandardClientScopes
      : [
          AuthOrchestrationReadScope,
          AuthFilesystemReadScope,
          AuthDiagnosticsReadScope,
          AuthTerminalReadScope,
        ];
  return scopes.filter((scope) => delegatable.includes(scope));
}

/**
 * What a new pairing link grants: the standard preset until the user picks, and never a scope the
 * session cannot grant, even one picked before the session lost it.
 */
export function selectedPairingScopes(
  picked: ReadonlyArray<AuthGrantScope> | null,
  delegatable: ReadonlyArray<AuthEnvironmentScope>,
): ReadonlyArray<AuthGrantScope> {
  return picked === null
    ? pairingScopePreset("standard", delegatable)
    : picked.filter((scope) => delegatable.includes(scope));
}

/** The preset `selected` amounts to, or null for a selection of the user's own. */
export function matchingPairingScopePreset(
  selected: ReadonlyArray<AuthGrantScope>,
  delegatable: ReadonlyArray<AuthEnvironmentScope>,
): "standard" | "read-only" | null {
  const matches = (preset: "standard" | "read-only") => {
    const scopes = pairingScopePreset(preset, delegatable);
    return (
      scopes.length > 0 &&
      scopes.length === selected.length &&
      scopes.every((scope) => selected.includes(scope))
    );
  };
  return matches("standard") ? "standard" : matches("read-only") ? "read-only" : null;
}

/** Keep terminal:read with terminal:operate to avoid creating unseen shells on every script run. */
export function togglePairingScopeSelection(
  current: ReadonlyArray<AuthGrantScope>,
  scope: AuthGrantScope,
  checked: boolean,
): ReadonlyArray<AuthGrantScope> {
  const without = (scopes: ReadonlyArray<AuthGrantScope>) =>
    scopes.filter((currentScope) => currentScope !== scope);
  if (!checked) {
    return scope === AuthTerminalReadScope
      ? without(current).filter((currentScope) => currentScope !== AuthTerminalOperateScope)
      : without(current);
  }
  const next = [...without(current), scope];
  return scope === AuthTerminalOperateScope && !next.includes(AuthTerminalReadScope)
    ? [...next, AuthTerminalReadScope]
    : next;
}

export function pairingScopeWarning(scope: AuthGrantScope, resolve: M = mSource): string | null {
  switch (scope) {
    case AuthTerminalOperateScope:
      return resolve(
        msg("Terminal commands can read or change files within the server account’s permissions."),
      );
    case AuthAccessWriteScope:
      return resolve(msg("This client can create or revoke access for other devices."));
    default:
      return null;
  }
}

/** Never offer loopback URLs as QR targets; scanning devices would connect to themselves. */
function isQrShareableEndpoint(endpoint: AdvertisedEndpoint): boolean {
  return endpoint.status !== "unavailable" && endpoint.reachability !== "loopback";
}

export function isTailscaleHttpsEndpoint(endpoint: AdvertisedEndpoint): boolean {
  return endpoint.id.startsWith("tailscale-magicdns:");
}

export function endpointDefaultPreferenceKey(endpoint: AdvertisedEndpoint): string {
  if (endpoint.id.startsWith("desktop-loopback:")) {
    return "desktop-core:loopback:http";
  }
  if (endpoint.id.startsWith("desktop-lan:")) {
    return "desktop-core:lan:http";
  }
  if (endpoint.id.startsWith("tailscale-ip:")) {
    return "tailscale:ip:http";
  }
  if (endpoint.id.startsWith("vpn-ip:")) {
    return endpoint.id;
  }
  if (isTailscaleHttpsEndpoint(endpoint)) {
    return "tailscale:magicdns:https";
  }

  let scheme = "unknown";
  try {
    scheme = new URL(endpoint.httpBaseUrl).protocol.replace(/:$/u, "");
  } catch {}

  return `${endpoint.provider.id}:${endpoint.reachability}:${scheme}:${endpoint.label}`;
}

export function selectPairingEndpoint(
  endpoints: ReadonlyArray<AdvertisedEndpoint>,
  defaultEndpointKey?: string | null,
): AdvertisedEndpoint | null {
  const availableEndpoints = endpoints.filter((endpoint) => endpoint.status !== "unavailable");
  if (defaultEndpointKey) {
    const selectedEndpoint = availableEndpoints.find(
      (endpoint) => endpointDefaultPreferenceKey(endpoint) === defaultEndpointKey,
    );
    if (selectedEndpoint) {
      return selectedEndpoint;
    }
  }
  return (
    availableEndpoints.find((endpoint) => endpoint.isDefault) ??
    availableEndpoints.find((endpoint) => endpoint.reachability !== "loopback") ??
    availableEndpoints.find((endpoint) => endpoint.compatibility.hostedHttpsApp === "compatible") ??
    null
  );
}

export function resolveDirectPairingUrl(endpointUrl: string, credential: string): string {
  const url = new URL(endpointUrl);
  url.pathname = "/pair";
  return setPairingTokenOnUrl(url, credential).toString();
}

/** Whether `url` names the same machine on another device, rather than that device itself. */
function namesThisMachineElsewhere(url: URL): boolean {
  // The packaged desktop window loads from t3code://app, which no other device can open.
  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    isLocalLoopbackHost(url.hostname) ||
    isWildcardHost(url.hostname)
  ) {
    return false;
  }
  // Every `.localhost` name resolves to loopback (RFC 6761), so it names the scanning device.
  if (/(?:^|\.)localhost\.?$/u.test(url.hostname)) return false;
  // WHATWG URL serializes IPv4-mapped IPv6 loopback (127.0.0.0/8) and wildcard (0.0.0.0) in hex.
  return !/^\[::ffff:(?:7f[\da-f]{2}:|0:0\]$)/u.test(url.hostname);
}

export function resolveCurrentOriginPairingUrl(
  credential: string,
  currentHref: string,
): string | null {
  const url = new URL("/pair", currentHref);
  return namesThisMachineElsewhere(url) ? setPairingTokenOnUrl(url, credential).toString() : null;
}

function endpointShareHint(endpoint: AdvertisedEndpoint, resolve: M): string {
  switch (endpoint.reachability) {
    case "lan":
      return resolve(msg("Devices on the same network"));
    case "private-network":
      return resolve(msg("Devices on your private network"));
    case "public":
      return resolve(msg("Reachable from anywhere"));
    case "loopback":
      return resolve(msg("Clients on this machine"));
  }
}

export interface PairingShareOption {
  readonly id: string;
  /** Unique for VPN addresses, shared by type otherwise; used only to match the saved default. */
  readonly preferenceKey: string;
  readonly label: string;
  /** Carries the credential. */
  readonly url: string;
  readonly detail: string;
  readonly qrShareable: boolean;
}

/** One pairing URL per address the environment can be reached at. */
export function pairingShareOptions(
  input: {
    readonly endpoints: ReadonlyArray<AdvertisedEndpoint>;
    readonly credential: string;
  },
  resolve: M = mSource,
): ReadonlyArray<PairingShareOption> {
  return input.endpoints.flatMap((endpoint) => {
    if (endpoint.status === "unavailable") return [];
    const url = resolveDirectPairingUrl(endpoint.httpBaseUrl, input.credential);
    return [
      {
        id: endpoint.id,
        preferenceKey: endpointDefaultPreferenceKey(endpoint),
        label: endpoint.label,
        url,
        detail: endpointShareHint(endpoint, resolve),
        qrShareable: isQrShareableEndpoint(endpoint),
      },
    ];
  });
}

export function selectPairingShareOption<
  T extends Pick<PairingShareOption, "id" | "preferenceKey" | "qrShareable">,
>(
  options: ReadonlyArray<T>,
  selectedId: string | null,
  defaultPreferenceKey: string | null,
): T | null {
  return (
    (selectedId !== null ? options.find((option) => option.id === selectedId) : undefined) ??
    (defaultPreferenceKey !== null
      ? options.find((option) => option.preferenceKey === defaultPreferenceKey)
      : undefined) ??
    options.find((option) => option.qrShareable) ??
    options[0] ??
    null
  );
}

/**
 * Where another device can reach an environment this client is only connected to, for clients that
 * do not run on its machine. The address in use comes first, since it answers right now; then what
 * the server reports and what the user paired. Addresses that would name the other device itself
 * are left out, so the list can be empty.
 */
export function connectedPairingEndpoints(
  input: {
    readonly entry: ConnectionCatalogEntry;
    readonly directEndpoints: ReadonlyArray<ServerDirectEndpoint> | undefined;
    readonly prepared: Pick<PreparedConnection, "target" | "httpBaseUrl"> | null;
  },
  resolve: M = mSource,
): ReadonlyArray<AdvertisedEndpoint> {
  const { prepared } = input;
  const reported = input.directEndpoints ?? [];
  const candidates = [
    ...(prepared === null ? [] : [prepared.httpBaseUrl]),
    ...reported.map(({ httpBaseUrl }) => httpBaseUrl),
    // Learned routes repeat what the server reported, possibly on a network it has since left.
    ...connectionRoutes(input.entry).flatMap((route) => {
      const httpBaseUrl = isLearned(route) ? null : routeHttpBaseUrl(route);
      return httpBaseUrl === null ? [] : [httpBaseUrl];
    }),
  ];
  const tailnetOrigins = new Set(
    reported.flatMap(({ kind, httpBaseUrl }) =>
      kind === "tailnet" ? (parseUrl(httpBaseUrl)?.origin ?? []) : [],
    ),
  );
  const endpoints = new Map<string, AdvertisedEndpoint>();
  for (const httpBaseUrl of candidates) {
    const url = parseUrl(httpBaseUrl);
    if (url === null || endpoints.has(url.origin) || !namesThisMachineElsewhere(url)) continue;
    const kind = directAddressKind(url.hostname, tailnetOrigins.has(url.origin));
    endpoints.set(
      url.origin,
      createAdvertisedEndpoint({
        id: `connected:${url.origin}`,
        label: addressLabelText(kind, httpBaseUrl, resolve),
        provider: { id: "connected", label: "connected", kind: "core", isAddon: false },
        httpBaseUrl,
        reachability: kind === "tailnet" || kind === "vpn" ? "private-network" : kind,
        ...(url.protocol === "https:" ? { hostedHttpsCompatibility: "compatible" as const } : {}),
        source: "server",
      }),
    );
  }
  return [...endpoints.values()];
}

/** An explicit choice while it is listed, else the primary, else a connected environment. */
export function resolveAccessEnvironmentId(input: {
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly environments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly connected: boolean;
  }>;
  readonly selected: EnvironmentId | null;
}): EnvironmentId | null {
  const isListed = (environmentId: EnvironmentId | null) =>
    input.environments.some((environment) => environment.environmentId === environmentId);
  if (isListed(input.selected)) return input.selected;
  if (isListed(input.primaryEnvironmentId)) return input.primaryEnvironmentId;
  return (
    (input.environments.find((environment) => environment.connected) ?? input.environments[0])
      ?.environmentId ?? null
  );
}
