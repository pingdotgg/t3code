import {
  AuthAccessReadScope,
  AuthAccessWriteScope,
  type AuthAccessSnapshot,
  type AuthClientMetadata,
  type AuthClientSession,
  type AuthConnectDevice,
  type AuthConnectDeviceRequest,
  AuthDiagnosticsReadScope,
  type AuthEnvironmentScope,
  AuthFilesystemReadScope,
  type AuthGrantScope,
  AuthOrchestrationReadScope,
  type AuthPairingLink,
  AuthRelayConfigureScope,
  type AuthSessionState,
  AuthStandardClientScopes,
  AuthTerminalOperateScope,
  AuthTerminalReadScope,
  peerLinkSessionLabel,
  type ServerAuthSessionMethod,
  sessionGrantsScope,
} from "@t3tools/contracts/auth";
import type { AuthSessionId, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { AdvertisedEndpoint } from "@t3tools/contracts/remoteAccess";
import type { ServerDirectEndpoint } from "@t3tools/contracts/server";
import { createAdvertisedEndpoint } from "@t3tools/shared/advertisedEndpoint";
import { isLocalLoopbackHost, isWildcardHost } from "@t3tools/shared/hostClassification";
import { setPairingTokenOnUrl } from "@t3tools/shared/remote";
import { parseUrl } from "@t3tools/shared/url";
import { sessionPermissionsUnavailableMessage } from "@t3tools/shared/authScopeOptions";
import * as DateTime from "effect/DateTime";
import { mSource, msg, part as gtPart, plural, type M, type Msg } from "gt-i18n";

import type { ConnectionCatalogEntry } from "./connection/catalog.ts";
import type { EnvironmentPresentation } from "./connection/presentation.ts";
import type { PreparedConnection } from "./connection/model.ts";
import {
  addressLabelText,
  connectionRoutes,
  directAddressKind,
  isLearned,
  routeHttpBaseUrl,
  T3_CONNECT_NAME,
} from "./connection/routes.ts";
import { formatExpiresInLabel } from "./relativeTime.ts";

// Sessions T3 Connect minted for a device signed in to the linked account.
const CLOUD_CONNECT_SESSION_SUBJECT = "cloud-connect";

export interface AccessPairingLink {
  readonly id: string;
  readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
  readonly subject: string;
  readonly label?: string;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly connectDeviceRequest?: AuthConnectDeviceRequest;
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
  /** T3 Connect devices waiting for approval, which are listed apart from pairing links. */
  readonly connectDeviceRequests: ReadonlyArray<AccessPairingLink>;
  readonly clientSessions: ReadonlyArray<AccessClientSession>;
  /** Null on older servers, which cannot hold devices for approval. */
  readonly connectDevices: ReadonlyArray<AuthConnectDevice> | null;
}

/** An environment's access snapshot in the order clients list it. */
export function environmentAccessLists(snapshot: AuthAccessSnapshot): EnvironmentAccessLists {
  const links = sortPairingLinks(snapshot.pairingLinks.map(toAccessPairingLink));
  return {
    pairingLinks: links.filter((link) => link.connectDeviceRequest === undefined),
    connectDeviceRequests: links.filter((link) => link.connectDeviceRequest !== undefined),
    clientSessions: sortClientSessions(snapshot.clientSessions.map(toAccessClientSession)),
    connectDevices: snapshot.connectDevices ?? null,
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

export interface ListedPairingLink {
  readonly link: AccessPairingLink;
  /** "gone": the server dropped it before it expired, so it was used or revoked. */
  readonly ended: "expired" | "gone" | null;
}

/**
 * The links to list: those that still work, and those in `expanded` even once they ended, so
 * nothing below an open row moves under the user's finger.
 */
export function listedPairingLinks(
  links: ReadonlyArray<AccessPairingLink>,
  expanded: ReadonlyMap<string, AccessPairingLink>,
  nowMs: number,
): ReadonlyArray<ListedPairingLink> {
  const current = new Set(links.map((link) => link.id));
  const gone = [...expanded.values()].filter((link) => !current.has(link.id));
  return sortPairingLinks([...links, ...gone]).flatMap((link): ReadonlyArray<ListedPairingLink> => {
    if (Date.parse(link.expiresAt) <= nowMs) {
      return expanded.has(link.id) ? [{ link, ended: "expired" }] : [];
    }
    return [{ link, ended: current.has(link.id) ? null : "gone" }];
  });
}

export function pairingLinkStateLabel(
  { link, ended }: ListedPairingLink,
  nowMs: number,
  resolve: M = mSource,
): string {
  return ended === "gone"
    ? resolve(msg("Used or revoked"))
    : formatExpiresInLabel(link.expiresAt, nowMs, resolve);
}

/** `expanded` after the user opened or closed `link`'s row. */
export function togglePairingLinkExpanded(
  expanded: ReadonlyMap<string, AccessPairingLink>,
  link: AccessPairingLink,
  open: boolean,
): ReadonlyMap<string, AccessPairingLink> {
  const next = new Map(expanded);
  if (open) next.set(link.id, link);
  else next.delete(link.id);
  return next;
}

export function summarizeAuthorizedClients(
  access: {
    readonly sessions: ReadonlyArray<AccessClientSession>;
    readonly links: ReadonlyArray<AccessPairingLink>;
  } | null,
  isLoading: boolean,
  resolve: M = mSource,
): string | null {
  if (access === null) return isLoading ? resolve(msg("Loading…")) : null;
  const { sessions, links } = access;
  const parts = [
    resolve(
      msg`${plural(
        { count: sessions.length },
        {
          one: gtPart`${{ count: sessions.length }} client`,
          other: gtPart`${{ count: sessions.length }} clients`,
        },
      )}`,
    ),
    links.length > 0
      ? resolve(
          msg`${plural(
            { count: links.length },
            {
              one: gtPart`${{ count: links.length }} pairing link`,
              other: gtPart`${{ count: links.length }} pairing links`,
            },
          )}`,
        )
      : null,
  ];
  return parts.filter((part): part is string => part !== null).join(" · ");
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

const DEVICE_TYPE_LABELS: Record<
  Exclude<AuthClientMetadata["deviceType"], "unknown">,
  string | Msg
> = {
  desktop: msg({ context: "kind of device a signed-in client runs on" })`Desktop`,
  mobile: msg({ context: "kind of device a signed-in client runs on" })`Mobile`,
  tablet: msg({ context: "kind of device a signed-in client runs on" })`Tablet`,
  bot: msg({ context: "kind of device a signed-in client runs on" })`Bot`,
};

export function clientSessionName({
  client,
  subject,
}: Pick<AccessClientSession, "client" | "subject">): string {
  return client.label ?? ([client.os, client.browser].filter(Boolean).join(" · ") || subject);
}

export const clientSessionDeviceType = ({ client }: Pick<AccessClientSession, "client">) =>
  client.deviceType;

/** What the client says it runs on and where it connects from. */
export function clientSessionDetails(
  { client }: Pick<AccessClientSession, "client">,
  resolve: M = mSource,
): ReadonlyArray<string> {
  return [
    client.deviceType === "unknown" ? null : resolve(DEVICE_TYPE_LABELS[client.deviceType]),
    client.os,
    client.browser,
    client.ipAddress,
  ].filter((value): value is string => typeof value === "string");
}

export const isClientSessionLive = (
  session: Pick<AccessClientSession, "current" | "connected">,
): boolean => session.current || session.connected;

/** Whether the session is another environment's link to this one, held for its agents. */
export const isLinkedEnvironmentSession = (
  session: Pick<AccessClientSession, "subject" | "client">,
): boolean => peerLinkSessionLabel(session) !== null;

export function clientSessionStatus(
  session: Pick<
    AccessClientSession,
    "current" | "connected" | "lastConnectedAt" | "subject" | "client"
  >,
  formatTimestamp: (iso: string) => string,
  resolve: M = mSource,
): string {
  if (isClientSessionLive(session)) return resolve(msg("Connected"));
  if (session.lastConnectedAt) {
    return resolve(msg`Last connected at ${{ time: formatTimestamp(session.lastConnectedAt) }}`);
  }
  // A link's agents call in over HTTP and never hold the socket this status follows.
  return isLinkedEnvironmentSession(session)
    ? resolve(msg("Linked environments work here without staying connected."))
    : resolve(msg("Not connected yet."));
}

/** Whether "revoke all others" ends a listed link of another environment. */
export const revokesLinkedEnvironments = (
  lists: Pick<EnvironmentAccessLists, "clientSessions"> | null,
): boolean =>
  lists?.clientSessions.some(
    (session) => !session.current && isLinkedEnvironmentSession(session),
  ) ?? false;

/**
 * Whether "revoke all others" has anything to revoke: another session, or an approved T3 Connect
 * device, which can sign in again without one. The server spares only the device whose key signed
 * the asking session. Null lists, or a null key, are unknown, and then a revoke is offered.
 */
export function canRevokeOtherClients(
  lists: Pick<EnvironmentAccessLists, "clientSessions" | "connectDevices"> | null,
  deviceKey: string | null,
): boolean {
  if (lists === null || lists.clientSessions.some((session) => !session.current)) return true;
  const signed = lists.clientSessions.some(({ method }) => method === "dpop-access-token");
  const keptKey = signed ? deviceKey : null;
  return lists.connectDevices?.some((device) => device.proofKeyThumbprint !== keptKey) ?? false;
}

export const isConnectClientSession = (session: Pick<AccessClientSession, "subject">): boolean =>
  session.subject === CLOUD_CONNECT_SESSION_SUBJECT;

/**
 * Whether "revoke all others" cuts off T3 Connect devices, which may sign straight back in. While
 * the lists are unknown, it may.
 */
export function revokesConnectDevices(
  lists: Pick<EnvironmentAccessLists, "clientSessions" | "connectDevices"> | null,
): boolean {
  return (
    lists === null ||
    (lists.connectDevices?.length ?? 0) > 0 ||
    lists.clientSessions.some((session) => !session.current && isConnectClientSession(session))
  );
}

/** Shown before a revoke. `approvalRequired` is the host's setting, undefined on older servers. */
export function revokeClientConsequence(
  session: Pick<AccessClientSession, "subject" | "client">,
  approvalRequired: boolean | undefined,
  resolve: M = mSource,
): string {
  const linkedFrom = peerLinkSessionLabel(session);
  if (linkedFrom !== null) {
    return resolve(
      msg`This ends ${{ name: linkedFrom }}'s link to this environment. Its agents can no longer work here until it is linked again.`,
    );
  }
  if (!isConnectClientSession(session)) {
    return resolve(msg("It disconnects now and needs a new pairing link to connect again."));
  }
  // The host keeps this device's own approval when it revokes another of its sessions, and the
  // list does not say which sessions share a device.
  return approvalRequired === true
    ? resolve(
        msg(
          "It disconnects now. If it is another device, it has to be approved here before it can connect again.",
        ),
      )
    : connectDeviceReturnsWarning(resolve);
}

export function revokeOtherClientsConsequence(
  lists: Pick<EnvironmentAccessLists, "clientSessions" | "connectDevices"> | null,
  approvalRequired: boolean | undefined,
  resolve: M = mSource,
): string {
  const paragraphs = [
    resolve(msg("Other paired clients will need a new pairing link before reconnecting.")),
    ...(revokesLinkedEnvironments(lists) ? [linkedEnvironmentsRevokeWarning(resolve)] : []),
    ...(revokesConnectDevices(lists) && approvalRequired !== true
      ? [connectDeviceReturnsWarning(resolve)]
      : []),
  ];
  return paragraphs.join("\n\n");
}

export const linkedEnvironmentsRevokeWarning = (resolve: M = mSource) =>
  resolve(
    msg(
      "This also ends other environments' links to this one. Their agents can no longer work here until they are linked again.",
    ),
  );

const connectDeviceReturnsWarning = (resolve: M) =>
  resolve(
    msg(
      "Approval for new devices is off, so a revoked device signed in to your T3 Connect account can connect again on its own.",
    ),
  );

/** Why an environment's access cannot be shown or changed from here, or null when it can. */
export function accessUnavailableMessage(
  input: {
    readonly connected: boolean;
    readonly session: AuthSessionState | null;
    readonly sessionFailed: boolean;
  },
  resolve: M = mSource,
): string | null {
  const { connected, session, sessionFailed } = input;
  if (!connected) return resolve(msg("Connect this environment to manage who can access it."));
  if (sessionFailed || session === null || !session.authenticated) {
    return sessionPermissionsUnavailableMessage(
      {
        connected,
        failed: sessionFailed,
        rejected: !sessionFailed && session?.authenticated === false,
      },
      resolve,
    );
  }
  return sessionGrantsScope(session, AuthAccessReadScope) ||
    sessionGrantsScope(session, AuthAccessWriteScope)
    ? null
    : resolve(msg("This connection does not have permission to manage access."));
}

/** Why a pairing link cannot be created from here, or null when it can. */
export function pairingLinkUnavailableMessage(
  access: {
    /** From `accessUnavailableMessage`. */
    readonly unavailable: string | null;
    /** Why the organization's policy turns pairing off. */
    readonly pairingDenial: string | undefined;
    readonly canWrite: boolean;
  },
  resolve: M = mSource,
): string | null {
  return (
    access.unavailable ??
    access.pairingDenial ??
    (access.canWrite
      ? null
      : resolve(msg("This connection does not have permission to manage access.")))
  );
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

/** What handing out `scope` means beyond its description, for the scopes where that matters. */
export function pairingScopeWarning(scope: AuthGrantScope, resolve: M = mSource): string | null {
  switch (scope) {
    case AuthTerminalOperateScope:
      return resolve(
        msg("Terminal commands can read or change files within the server account’s permissions."),
      );
    case AuthRelayConfigureScope:
      return resolve(msg("This client can change who can issue pairing credentials."));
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

/** The hosted app's pairing URL, or null for an address it cannot reach: it is served over HTTPS. */
export function resolveHostedPairingUrl(
  endpointUrl: string,
  credential: string,
  hostedAppUrl: string,
): string | null {
  if (new URL(endpointUrl).protocol !== "https:") {
    return null;
  }
  const url = new URL("/pair", hostedAppUrl);
  url.searchParams.set("host", endpointUrl);
  return setPairingTokenOnUrl(url, credential).toString();
}

export function resolveAdvertisedEndpointPairingUrl(
  endpoint: AdvertisedEndpoint,
  credential: string,
  hostedAppUrl: string,
): string {
  if (endpoint.compatibility.hostedHttpsApp === "compatible") {
    return (
      resolveHostedPairingUrl(endpoint.httpBaseUrl, credential, hostedAppUrl) ??
      resolveDirectPairingUrl(endpoint.httpBaseUrl, credential)
    );
  }
  return resolveDirectPairingUrl(endpoint.httpBaseUrl, credential);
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

export function isHostedAppPairingUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.pathname === "/pair" && url.searchParams.has("host");
  } catch {
    return false;
  }
}

function endpointShareHint(endpoint: AdvertisedEndpoint, url: string, resolve: M): string {
  if (isHostedAppPairingUrl(url)) {
    return resolve(msg("Opens the hosted app, no install needed"));
  }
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
    readonly hostedAppUrl: string;
  },
  resolve: M = mSource,
): ReadonlyArray<PairingShareOption> {
  return input.endpoints.flatMap((endpoint) => {
    if (endpoint.status === "unavailable") return [];
    const url = resolveAdvertisedEndpointPairingUrl(endpoint, input.credential, input.hostedAppUrl);
    return [
      {
        id: endpoint.id,
        preferenceKey: endpointDefaultPreferenceKey(endpoint),
        label: endpoint.label,
        url,
        detail: endpointShareHint(endpoint, url, resolve),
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
 * the server reports, what the user paired, and its T3 Connect address. Addresses that would name
 * the other device itself are left out, so the list can be empty.
 */
export function connectedPairingEndpoints(
  input: {
    readonly entry: ConnectionCatalogEntry;
    readonly directEndpoints: ReadonlyArray<ServerDirectEndpoint> | undefined;
    readonly prepared: Pick<PreparedConnection, "target" | "httpBaseUrl"> | null;
    readonly connectHttpBaseUrl: string | undefined;
  },
  resolve: M = mSource,
): ReadonlyArray<AdvertisedEndpoint> {
  const { prepared } = input;
  const reported = input.directEndpoints ?? [];
  const candidates = [
    ...(prepared === null
      ? []
      : [
          {
            httpBaseUrl: prepared.httpBaseUrl,
            relay: prepared.target._tag === "RelayConnectionTarget",
          },
        ]),
    ...reported.map(({ httpBaseUrl }) => ({ httpBaseUrl, relay: false })),
    // Learned routes repeat what the server reported, possibly on a network it has since left.
    ...connectionRoutes(input.entry).flatMap((route) => {
      const httpBaseUrl = isLearned(route) ? null : routeHttpBaseUrl(route);
      return httpBaseUrl === null ? [] : [{ httpBaseUrl, relay: false }];
    }),
    ...(input.connectHttpBaseUrl === undefined
      ? []
      : [{ httpBaseUrl: input.connectHttpBaseUrl, relay: true }]),
  ];
  const tailnetOrigins = new Set(
    reported.flatMap(({ kind, httpBaseUrl }) =>
      kind === "tailnet" ? (parseUrl(httpBaseUrl)?.origin ?? []) : [],
    ),
  );
  const endpoints = new Map<string, AdvertisedEndpoint>();
  for (const { httpBaseUrl, relay } of candidates) {
    const url = parseUrl(httpBaseUrl);
    if (url === null || endpoints.has(url.origin) || !namesThisMachineElsewhere(url)) continue;
    const kind = relay ? "public" : directAddressKind(url.hostname, tailnetOrigins.has(url.origin));
    endpoints.set(
      url.origin,
      createAdvertisedEndpoint({
        id: `connected:${url.origin}`,
        label: relay ? T3_CONNECT_NAME : addressLabelText(kind, httpBaseUrl, resolve),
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

export interface AccessEnvironmentChoice {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly connected: boolean;
}

/** The environments whose access a client can show, connected ones first and otherwise as listed. */
export function accessEnvironmentChoices(
  presentations: ReadonlyMap<EnvironmentId, Pick<EnvironmentPresentation, "entry" | "connection">>,
): ReadonlyArray<AccessEnvironmentChoice> {
  return [...presentations]
    .flatMap(([environmentId, { entry, connection }]) =>
      entry.enabled
        ? [
            {
              environmentId,
              label: entry.target.label,
              connected: connection.phase === "connected",
            },
          ]
        : [],
    )
    .sort((left, right) => Number(right.connected) - Number(left.connected));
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

/** A short name for a T3 Connect device: its label, or what it runs on. */
export function connectDeviceName(
  { client }: { readonly client?: AuthClientMetadata | undefined },
  resolve: M = mSource,
): string {
  return client?.label ?? client?.os ?? client?.browser ?? resolve(msg("this device"));
}
