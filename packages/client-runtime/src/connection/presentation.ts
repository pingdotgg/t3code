import type { DesktopDiscoveredSshHost, DesktopSshEnvironmentTarget } from "@t3tools/contracts/ipc";
import type { ServerConfig } from "@t3tools/contracts/server";
import { isLocalLoopbackHost } from "@t3tools/shared/hostClassification";
import * as Option from "effect/Option";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

import { type MarkedText, resolveMarkedText } from "../errors/translatable.ts";
import type { ConnectionCatalogEntry } from "./catalog.ts";
import type { ConnectionTarget, SupervisorConnectionState } from "./model.ts";
import { connectionRouteId, connectionRoutes, routeHttpBaseUrl } from "./routes.ts";

export type EnvironmentConnectionPhase =
  | "available"
  | "offline"
  | "connecting"
  | "reconnecting"
  | "connected"
  | "error"
  | "unsupported";

export interface EnvironmentConnectionPresentation {
  readonly phase: EnvironmentConnectionPhase;
  readonly error: string | null;
  /** `error` as marked text, when the failure carries it. Read both through `connectionErrorText`. */
  readonly i18nError?: MarkedText;
  readonly traceId: string | null;
  /**
   * Set while reconnecting because the host has not approved this device yet. `error` then
   * says where to approve it and shows the code, and is not a failure.
   */
  readonly awaitingApproval?: true;
  readonly signInMissing?: true;
}

/**
 * Provider statuses are pushed every few minutes with fresh `checkedAt` stamps, and every root
 * coordinator reads environment presentations. Leaving them out keeps a presentation stable
 * across those pushes; provider readers subscribe to the server's providers atom instead.
 */
export type EnvironmentServerConfig = Omit<ServerConfig, "providers">;

export interface EnvironmentPresentation {
  readonly entry: ConnectionCatalogEntry;
  readonly connection: EnvironmentConnectionPresentation;
  readonly serverConfig: EnvironmentServerConfig | null;
  /** See `SupervisorConnectionState.refusedRouteIds`. */
  readonly refusedRouteIds: ReadonlyArray<string>;
}

function failureError(
  failure: SupervisorConnectionState["lastFailure"],
): Pick<EnvironmentConnectionPresentation, "error" | "i18nError" | "traceId" | "signInMissing"> {
  return {
    error: failure?.message ?? null,
    ...(failure?.i18nMessage !== undefined ? { i18nError: failure.i18nMessage } : {}),
    traceId: failure?.traceId ?? null,
    ...(failure?.failureCause === "sign_in_missing" ? { signInMissing: true } : {}),
  };
}

export function presentConnectionState(
  state: SupervisorConnectionState,
): EnvironmentConnectionPresentation {
  if (
    (state.phase === "connecting" || state.phase === "backoff") &&
    state.lastFailure?.reason === "approval-pending"
  ) {
    return {
      phase: "reconnecting",
      ...failureError(state.lastFailure),
      awaitingApproval: true,
    };
  }
  switch (state.phase) {
    case "available":
      return { phase: "available", error: null, traceId: null };
    case "offline":
      return { phase: "offline", error: null, traceId: null };
    case "connecting":
      return {
        phase: state.attempt <= 1 && state.lastFailure === null ? "connecting" : "reconnecting",
        ...failureError(state.lastFailure),
      };
    case "connected":
      return { phase: "connected", error: null, traceId: null };
    case "backoff":
      return {
        phase: "reconnecting",
        ...failureError(state.lastFailure),
      };
    case "blocked":
      return {
        phase: state.lastFailure?.reason === "unsupported" ? "unsupported" : "error",
        ...failureError(state.lastFailure),
      };
  }
}

/** The connection's error in the active language, or null when it has none. */
export function connectionErrorText(
  connection: Pick<EnvironmentConnectionPresentation, "error" | "i18nError">,
  resolve: M = mSource,
): string | null {
  if (connection.error === null) return null;
  return connection.i18nError !== undefined
    ? resolveMarkedText(connection.i18nError, resolve)
    : connection.error;
}

export function connectionStatusText(
  connection: EnvironmentConnectionPresentation,
  resolve: M = mSource,
): string {
  const error = connectionErrorText(connection, resolve);
  switch (connection.phase) {
    case "available":
      return resolve(msg({ context: "connection status" })`Available`);
    case "offline":
      return resolve(msg({ context: "connection status" })`Offline`);
    case "connecting":
      return resolve(msg("Connecting..."));
    case "reconnecting":
      if (connection.awaitingApproval) {
        return error ?? resolve(msg("Waiting for approval on the host"));
      }
      return error
        ? resolve(msg`Failed to connect. Reconnecting... Reason: ${{ error }}`)
        : resolve(msg("Reconnecting..."));
    case "connected":
      return resolve(msg({ context: "connection status" })`Connected`);
    case "unsupported":
      return resolve(msg("Client not supported"));
    case "error":
      return error
        ? resolve(msg`Connection failed. Reason: ${{ error }}`)
        : resolve(msg("Connection failed"));
  }
}

export function connectionStatusTitle(
  connection: EnvironmentConnectionPresentation,
  resolve: M = mSource,
): string {
  if (connection.awaitingApproval) {
    return resolve(msg("Waiting for approval"));
  }
  if (connection.phase === "reconnecting" && connection.error) {
    return resolve(msg("Failed to connect. Reconnecting..."));
  }
  return connectionStatusText({ ...connection, error: null }, resolve);
}

/** An environment's status in a list: one short line. Its own page says what went wrong. */
export function connectionListStatus(
  connection: Pick<EnvironmentConnectionPresentation, "phase"> & {
    readonly error: string | null;
    readonly awaitingApproval?: boolean | undefined;
  },
  enabled: boolean,
  resolve: M = mSource,
): string {
  if (!enabled && connection.phase !== "unsupported") {
    return resolve(msg({ context: "environment is switched off" })`Off`);
  }
  if (connection.error !== null && connection.awaitingApproval !== true) {
    if (connection.phase === "connecting" || connection.phase === "reconnecting") {
      return resolve(msg("Can't connect · trying again"));
    }
    if (connection.phase === "error") return resolve(msg("Can't connect"));
  }
  return connectionStatusTitle(
    {
      phase: connection.phase,
      error: null,
      traceId: null,
      ...(connection.awaitingApproval === true ? { awaitingApproval: true } : {}),
    },
    resolve,
  );
}

/**
 * The T3 Connect address wins whenever it is known: it works for agents anywhere, while the
 * connected route is often a LAN or loopback address. SSH routes ride a local forward that
 * disappears with the client, so they have no stable address.
 */
export function environmentMcpUrl(input: {
  readonly entry: ConnectionCatalogEntry;
  readonly relayHttpBaseUrl?: string | undefined;
  readonly connectedTarget?: ConnectionTarget | null | undefined;
}): string | null {
  const relayMcpUrl = input.relayHttpBaseUrl ? mcpUrlFromBase(input.relayHttpBaseUrl) : null;
  if (relayMcpUrl !== null) return relayMcpUrl;
  const connectedRouteId = input.connectedTarget ? connectionRouteId(input.connectedTarget) : null;
  const routes = connectionRoutes(input.entry);
  const connectedRoute = routes.find(
    (route) => connectionRouteId(route.target) === connectedRouteId,
  );
  for (const route of connectedRoute ? [connectedRoute, ...routes] : routes) {
    const httpBaseUrl = routeHttpBaseUrl(route);
    const mcpUrl = httpBaseUrl === null ? null : mcpUrlFromBase(httpBaseUrl);
    if (mcpUrl !== null) return mcpUrl;
  }
  return null;
}

/**
 * The MCP address for the environment this app runs. Agents only sign in over https or
 * loopback, so a plain-http LAN address is not offered.
 */
export function localEnvironmentMcpUrl(input: {
  readonly entry: ConnectionCatalogEntry;
}): string | null {
  const mcpUrl = environmentMcpUrl({ entry: input.entry });
  return mcpUrl !== null && isAgentSignInMcpUrl(mcpUrl) ? mcpUrl : null;
}

function isAgentSignInMcpUrl(mcpUrl: string): boolean {
  const url = new URL(mcpUrl);
  return url.protocol === "https:" || isLocalLoopbackHost(url.hostname);
}

function mcpUrlFromBase(httpBaseUrl: string): string | null {
  let url: URL;
  try {
    url = new URL(httpBaseUrl);
  } catch {
    return null;
  }
  url.pathname = "/mcp";
  url.search = "";
  url.hash = "";
  return url.toString();
}

export function connectionCatalogDisplayUrl(entry: ConnectionCatalogEntry): string | null {
  switch (entry.target._tag) {
    case "PrimaryConnectionTarget":
      return entry.target.httpBaseUrl;
    case "RelayConnectionTarget":
      return null;
    case "BearerConnectionTarget":
      return Option.isSome(entry.profile) && entry.profile.value._tag === "BearerConnectionProfile"
        ? entry.profile.value.httpBaseUrl
        : null;
    case "SshConnectionTarget":
      return Option.isSome(entry.profile) && entry.profile.value._tag === "SshConnectionProfile"
        ? `${entry.profile.value.target.username}@${entry.profile.value.target.hostname}`
        : null;
  }
}

export function unsavedSshHosts(
  hosts: ReadonlyArray<DesktopDiscoveredSshHost>,
  saved: ReadonlyArray<DesktopSshEnvironmentTarget>,
) {
  if (saved.length === 0 || hosts.length === 0) return hosts;
  const configuredPorts = new Map<string, number | null>();
  // Older discovery results only expose HostName on the matching config row.
  const configuredNames = new Map<string, string>();
  for (const host of hosts) {
    if (host.source === "ssh-config") configuredNames.set(host.alias, host.hostname);
    if (host.configuredPort !== undefined) configuredPorts.set(host.alias, host.configuredPort);
  }
  const effectivePort = ({ alias, port }: DesktopSshEnvironmentTarget) => {
    const configured = configuredPorts.get(alias);
    return port ?? (configured === undefined ? 22 : configured);
  };
  const aliases = new Set<string>();
  const addresses = new Set<string>();
  const key = (name: string, port: number | null, username: string | null) =>
    JSON.stringify([name, port, username]);
  for (const target of saved) {
    const port = effectivePort(target);
    // Discovery usually omits the user. Keep explicit users distinct when present.
    for (const user of [target.username, null]) {
      aliases.add(key(target.alias, port, user));
      addresses.add(key(target.hostname.toLowerCase(), port, user));
    }
  }
  return hosts.filter((host) => {
    const port = effectivePort(host);
    if (aliases.has(key(host.alias, port, host.username))) return false;
    // Different config aliases may share an address but have different SSH options.
    if (host.source === "ssh-config") return true;
    const hostname =
      host.configuredHostname === undefined
        ? (configuredNames.get(host.alias) ?? host.hostname)
        : host.configuredHostname;
    return hostname === null || !addresses.has(key(hostname.toLowerCase(), port, host.username));
  });
}
