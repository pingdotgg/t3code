import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ThreadHandoffOption } from "@t3tools/contracts/rpc";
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
  readonly pendingRoute?: true;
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
): Pick<
  EnvironmentConnectionPresentation,
  "error" | "i18nError" | "traceId" | "signInMissing" | "pendingRoute"
> {
  return {
    ...(failure?.reason === "session-pending" || failure?.failureCause === "tunnel_pending"
      ? { pendingRoute: true }
      : {}),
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

export interface ConnectionSummary {
  readonly signal: "connected" | "attention" | "disconnected";
  readonly text: string;
}

/**
 * What a machine picker says about a machine. A failed attempt counts as disconnected even while
 * retries go on. Losing a live session records no failure, so a brief drop stays "attention".
 */
export function connectionSummary(
  connection: EnvironmentConnectionPresentation | null | undefined,
  /** The diagnosis headline, which names what did not answer. */
  headline: string | null | undefined,
  resolve: M = mSource,
): ConnectionSummary {
  if (connection == null || connection.phase === "available") {
    return { signal: "disconnected", text: headline ?? resolve(msg("Not connected")) };
  }
  const { phase } = connection;
  return {
    signal:
      phase === "connected"
        ? "connected"
        : phase === "connecting" ||
            phase === "unsupported" ||
            (phase === "reconnecting" &&
              (connection.error === null || connection.awaitingApproval || connection.pendingRoute))
          ? "attention"
          : "disconnected",
    text:
      headline ??
      (phase === "unsupported" ? connectionErrorText(connection, resolve) : null) ??
      connectionStatusText({ ...connection, error: null }, resolve),
  };
}

/** Recheck when project setup finishes: a stale list must not strand a read-only draft. */
export function waitingMoveBlocker(
  target: EnvironmentId,
  connected: readonly EnvironmentId[],
  writable: readonly EnvironmentId[],
  resolve: M = mSource,
): string | null {
  if (!connected.includes(target)) return resolve(msg("Not connected"));
  return writable.includes(target) ? null : resolve(msg("Read-only"));
}

/** A manual switch needs an editable destination. The original move action can use the host's link alone. */
export function handoffDestinations(
  options: readonly ThreadHandoffOption[],
  connected: readonly EnvironmentId[],
  host: string | null | undefined,
  waitForPrompt: boolean | undefined,
  writable: readonly EnvironmentId[],
  resolve: M = mSource,
) {
  return options.map((option) => {
    const direct = connected.includes(option.environmentId);
    const blocker = waitForPrompt
      ? waitingMoveBlocker(option.environmentId, connected, writable, resolve)
      : null;
    const reason = blocker ?? option.reason;
    const projectSelectionRequired = blocker === null && option.projectSelectionRequired === true;
    const movable = reason === null || projectSelectionRequired;
    const status: ConnectionSummary =
      reason !== null
        ? { signal: direct || movable ? "attention" : "disconnected", text: reason }
        : !direct
          ? {
              signal: "attention",
              text: host
                ? resolve(msg`Reachable from ${{ machine: host }}`)
                : resolve(msg("Not connected")),
            }
          : {
              signal: "connected",
              text: resolve(msg({ context: "connection status" })`Connected`),
            };
    return { ...option, reason, projectSelectionRequired, movable, status };
  });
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
