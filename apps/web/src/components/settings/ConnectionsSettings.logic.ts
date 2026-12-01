import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import * as DateTime from "effect/DateTime";
import { msg } from "gt-react";

import {
  type PairingLanPeer,
  resolveDesktopPairingUrl,
  resolveHostedPairingUrl,
} from "./pairingUrls";
import {
  getPairingTokenFromUrl,
  readPairingAppLink,
  setPairingTokenOnUrl,
} from "@t3tools/shared/remote";
import { readHostedPairingRequest } from "../../hostedPairing";
import {
  isPrivateNetworkHost,
  isSharedAddressSpaceHost,
  isTailnetHost,
} from "@t3tools/shared/hostClassification";
import { m, type MessageResolver } from "../../i18n/messages";
import {
  isLoopbackHostname,
  type ServerClientSessionRecord,
  type ServerPairingLinkRecord,
} from "~/environments/primary";
import {
  type AdvertisedEndpoint,
  type AuthClientMetadata,
  type AuthClientSession,
  type AuthGrantScope,
  type AuthPairingLink,
  AuthTerminalOperateScope,
  AuthTerminalReadScope,
  type DesktopBridge,
  type DesktopServerExposureState,
  type DesktopSshEnvironmentTarget,
  type DesktopUpdateState,
  type DesktopWslState,
  type EnvironmentId,
  type ServerAuthPolicy,
  type ServerDirectEndpoint,
} from "@t3tools/contracts";
import {
  getDesktopUpdateDownloadedVersion,
  resolveDesktopUpdateButtonAction,
} from "../desktopUpdate.logic";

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

export function canRevokeOtherClients(
  clientSessions: ReadonlyArray<{ readonly current: boolean }> | null,
): boolean {
  return clientSessions === null || clientSessions.some((session) => !session.current);
}

type WslEnableBridge = Pick<DesktopBridge, "setWslBackendEnabled" | "setWslDistro" | "setWslOnly">;

/** Never offer loopback URLs as QR targets; scanning devices would connect to themselves. */
export function isQrShareableEndpoint(endpoint: AdvertisedEndpoint): boolean {
  return endpoint.status !== "unavailable" && endpoint.reachability !== "loopback";
}

/** Desktop skips Tailscale probing until network/Serve is enabled to avoid macOS prompts; absence then
 * means unchecked. */
export function missingTailscaleEndpointDescription(
  state: Pick<DesktopServerExposureState, "mode" | "tailscaleServeEnabled"> | null,
  resolve: MessageResolver = m,
): string {
  return state && state.mode !== "network-accessible" && !state.tailscaleServeEnabled
    ? resolve(msg("Turn on Network access to detect Tailscale."))
    : resolve(msg("Start Tailscale to set up HTTPS access through MagicDNS."));
}

export function resolveTailscaleServeBaseUrl(
  endpoint: Pick<AdvertisedEndpoint, "httpBaseUrl"> | null,
  port: number,
  isPortValid: boolean,
): string | null {
  if (!endpoint) return null;
  if (!isPortValid) return endpoint.httpBaseUrl;
  try {
    const url = new URL(endpoint.httpBaseUrl);
    url.port = String(port);
    return url.toString().replace(/\/$/u, "");
  } catch {
    return endpoint.httpBaseUrl;
  }
}

export function isWslSettingsRowVisible(input: {
  readonly state: DesktopWslState | null;
  readonly error: string | null;
}): boolean {
  const { state, error } = input;
  return state ? state.available || state.enabled || state.wslOnly : error !== null;
}

/**
 * Once client/server versions match, this passive Version label follows the sidebar update action,
 * including retryable failures. Rechecks retain downloaded-update labels; `state` is null outside desktop.
 */
export function resolveLocalVersionStatusLabel(
  state: DesktopUpdateState | null,
  resolve: MessageResolver = m,
): string {
  if (!state) return resolve(msg("Up to date"));
  if (state.status === "downloading") {
    return state.availableVersion
      ? resolve(msg("Downloading update {version}", { version: state.availableVersion }))
      : resolve(msg("Downloading update"));
  }
  const action = resolveDesktopUpdateButtonAction(state);
  if (
    action === "install" ||
    state.status === "downloaded" ||
    (state.status === "checking" && state.downloadedVersion !== null)
  ) {
    const version = getDesktopUpdateDownloadedVersion(state);
    return version
      ? resolve(msg("Update {version} downloaded", { version }))
      : resolve(msg("Update downloaded"));
  }
  if (action === "download") {
    return state.availableVersion
      ? resolve(msg("Update {version} available", { version: state.availableVersion }))
      : resolve(msg("Update available"));
  }
  return resolve(msg("Up to date"));
}

export type QrEndpointOption = {
  readonly id: string;
  /** Stable per endpoint type, not unique; used only to match the saved default. */
  readonly preferenceKey: string;
  readonly qrShareable: boolean;
};

export function selectQrEndpointOption<T extends QrEndpointOption>(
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

export async function applyWslEnableSelection(input: {
  readonly bridge: WslEnableBridge;
  readonly mode: "both" | "wsl-only";
  readonly nextDistro: string | null;
  readonly persistedDistro: string | null;
}): Promise<DesktopWslState> {
  const { bridge, mode, nextDistro, persistedDistro } = input;

  // Stage preferences before enabling; only the final call should relaunch WSL with the complete selection.
  await bridge.setWslOnly(mode === "wsl-only");
  if (persistedDistro !== nextDistro) {
    await bridge.setWslDistro(nextDistro);
  }
  return await bridge.setWslBackendEnabled(true);
}

const accessTimestampFormatter = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "short",
});

export function formatAccessTimestamp(value: string): string {
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    return value;
  }
  return accessTimestampFormatter.format(parsed);
}

export function parseManualDesktopSshTarget(
  input: {
    readonly host: string;
    readonly username: string;
    readonly port: string;
  },
  resolve: MessageResolver = m,
): DesktopSshEnvironmentTarget {
  const rawHost = input.host.trim();
  if (rawHost.length === 0) {
    throw new Error(resolve(msg("SSH host or alias is required.")));
  }

  let hostname = rawHost;
  let username = input.username.trim() || null;
  let port: number | null = null;

  const atIndex = hostname.lastIndexOf("@");
  if (atIndex > 0) {
    const inlineUsername = hostname.slice(0, atIndex).trim();
    hostname = hostname.slice(atIndex + 1).trim();
    if (!username && inlineUsername.length > 0) {
      username = inlineUsername;
    }
  }

  const bracketedHostMatch = /^\[([^\]]+)\](?::(\d+))?$/u.exec(hostname);
  if (bracketedHostMatch) {
    hostname = bracketedHostMatch[1]!.trim();
    if (bracketedHostMatch[2]) {
      port = Number.parseInt(bracketedHostMatch[2], 10);
    }
  } else {
    const colonSegments = hostname.split(":");
    if (colonSegments.length === 2 && /^\d+$/u.test(colonSegments[1] ?? "")) {
      hostname = colonSegments[0]!.trim();
      port = Number.parseInt(colonSegments[1]!, 10);
    }
  }

  const rawPort = input.port.trim();
  if (rawPort.length > 0) {
    port = /^\d+$/u.test(rawPort) ? Number.parseInt(rawPort, 10) : Number.NaN;
  }

  if (hostname.length === 0) {
    throw new Error(resolve(msg("SSH host or alias is required.")));
  }

  if (port !== null && (!Number.isInteger(port) || port <= 0 || port > 65_535)) {
    throw new Error(resolve(msg("SSH port must be between 1 and 65535.")));
  }

  return {
    alias: hostname,
    hostname,
    username,
    port,
  };
}

function replaceTokenOnPairingUrl(pairingUrl: string, token: string): string {
  const url = new URL(pairingUrl);
  url.searchParams.delete("token");
  const existingHashParams = new URLSearchParams(
    url.hash.startsWith("#") ? url.hash.slice(1) : url.hash,
  );
  const nextHashParams = new URLSearchParams([["token", token]]);
  for (const [key, value] of existingHashParams) {
    if (key !== "token") {
      nextHashParams.append(key, value);
    }
  }
  url.hash = nextHashParams.toString();
  return url.toString();
}

export function parsePairingUrlFields(
  input: string,
): { readonly pairingUrl: string; readonly host: string; readonly pairingCode: string } | null {
  const trimmed = input.trim();
  if (!trimmed) return null;

  const candidate = readPairingAppLink(trimmed) ?? trimmed;
  try {
    const urlLikeInput =
      /^[a-zA-Z][a-zA-Z\d+.-]*:\/\//u.test(candidate) || candidate.startsWith("//")
        ? candidate
        : `https://${candidate}`;
    const baseOrigin = typeof window === "undefined" ? undefined : window.location?.origin;
    const url = baseOrigin ? new URL(urlLikeInput, baseOrigin) : new URL(urlLikeInput);
    const hostedPairingRequest = readHostedPairingRequest(url);
    if (hostedPairingRequest) {
      return {
        pairingUrl: url.toString(),
        host: hostedPairingRequest.host,
        pairingCode: hostedPairingRequest.token,
      };
    }

    const pairingCode = getPairingTokenFromUrl(url);
    if (!pairingCode) return null;
    return {
      pairingUrl: url.toString(),
      host: url.origin,
      pairingCode,
    };
  } catch {
    return null;
  }
}

export function parseRemotePairingFields(
  input: {
    readonly host: string;
    readonly pairingCode: string;
    readonly pairingUrl?: string | null;
  },
  resolve: MessageResolver = m,
): {
  readonly pairingUrl?: string;
  readonly host: string;
  readonly pairingCode: string;
} {
  const explicitCode = input.pairingCode.trim();
  const parsedFromHost = parsePairingUrlFields(input.host);
  if (parsedFromHost) {
    const pairingCode = explicitCode || parsedFromHost.pairingCode;
    return {
      pairingUrl:
        pairingCode === parsedFromHost.pairingCode
          ? parsedFromHost.pairingUrl
          : replaceTokenOnPairingUrl(parsedFromHost.pairingUrl, pairingCode),
      host: parsedFromHost.host,
      pairingCode,
    };
  }

  const parsedFromCode = parsePairingUrlFields(input.pairingCode);
  if (parsedFromCode && (!input.host.trim() || input.host.trim() === parsedFromCode.host)) {
    return parsedFromCode;
  }

  const host = input.host.trim();
  const pairingCode = explicitCode;
  if (!host) {
    throw new Error(resolve(msg("Enter a backend host.")));
  }
  if (!pairingCode) {
    throw new Error(resolve(msg("Enter a pairing code.")));
  }
  const parsedSource = input.pairingUrl ? parsePairingUrlFields(input.pairingUrl) : null;
  if (parsedSource && parsedSource.host === host) {
    return {
      pairingUrl:
        pairingCode === parsedSource.pairingCode
          ? parsedSource.pairingUrl
          : replaceTokenOnPairingUrl(parsedSource.pairingUrl, pairingCode),
      host,
      pairingCode,
    };
  }
  return { host, pairingCode };
}

export function formatDesktopSshConnectionError(
  error: unknown,
  resolve: MessageResolver = m,
): string {
  const fallback = resolve(msg("Failed to connect SSH host."));
  const rawMessage =
    error instanceof Error ? (thrownErrorMessage(error, m) ?? error.message) : fallback;
  const withoutIpcPrefix = rawMessage.replace(
    /^Error invoking remote method 'desktop:ensure-ssh-environment':\s*/u,
    "",
  );
  const withoutTaggedErrorPrefix = withoutIpcPrefix.replace(/^Ssh[A-Za-z]+Error:\s*/u, "");
  return withoutTaggedErrorPrefix.trim() || fallback;
}

export function sortDesktopPairingLinks(links: ReadonlyArray<ServerPairingLinkRecord>) {
  return [...links].toSorted(
    (left, right) => new Date(right.createdAt).getTime() - new Date(left.createdAt).getTime(),
  );
}

export function summarizeAuthorizedClients(
  sessions: ReadonlyArray<ServerClientSessionRecord>,
  links: ReadonlyArray<ServerPairingLinkRecord>,
  resolve: MessageResolver = m,
): string {
  const parts = [
    resolve(
      msg("{count, plural, one {{count} client} other {{count} clients}}", {
        count: sessions.length,
      }),
    ),
    links.length > 0
      ? resolve(
          msg("{count, plural, one {{count} pairing link} other {{count} pairing links}}", {
            count: links.length,
          }),
        )
      : null,
  ];
  return parts.filter((part): part is string => part !== null).join(" · ");
}

export function sortDesktopClientSessions(sessions: ReadonlyArray<ServerClientSessionRecord>) {
  return [...sessions].toSorted((left, right) => {
    if (left.current !== right.current) {
      return left.current ? -1 : 1;
    }
    if (left.connected !== right.connected) {
      return left.connected ? -1 : 1;
    }
    return new Date(right.issuedAt).getTime() - new Date(left.issuedAt).getTime();
  });
}

export function toDesktopPairingLinkRecord(pairingLink: AuthPairingLink): ServerPairingLinkRecord {
  return {
    ...pairingLink,
    scopes: pairingLink.permissions ?? pairingLink.scopes,
    createdAt: DateTime.formatIso(pairingLink.createdAt),
    expiresAt: DateTime.formatIso(pairingLink.expiresAt),
  };
}

export function toDesktopClientSessionRecord(
  clientSession: AuthClientSession,
): ServerClientSessionRecord {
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

/** A loopback server advertises a direct endpoint only once its Tailscale Serve URL answers. */
export function isServerNetworkAccessible(input: {
  readonly authPolicy: ServerAuthPolicy | null;
  readonly directEndpoints: ReadonlyArray<ServerDirectEndpoint> | undefined;
}): boolean {
  if (input.authPolicy === "remote-reachable") return true;
  return input.authPolicy === "loopback-browser" && (input.directEndpoints?.length ?? 0) > 0;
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
  if (isTailscaleHttpsEndpoint(endpoint)) {
    return "tailscale:magicdns:https";
  }

  let scheme = "unknown";
  try {
    scheme = new URL(endpoint.httpBaseUrl).protocol.replace(/:$/u, "");
  } catch {}

  return `${endpoint.provider.id}:${endpoint.reachability}:${scheme}:${endpoint.label}`;
}

export function resolveAdvertisedEndpointPairingUrl(
  endpoint: AdvertisedEndpoint,
  credential: string,
  lanPeer?: PairingLanPeer | null,
): string {
  if (endpoint.reachability === "lan" && lanPeer) {
    return resolveDesktopPairingUrl(endpoint.httpBaseUrl, credential, lanPeer);
  }
  if (endpoint.compatibility.hostedHttpsApp === "compatible") {
    return (
      resolveHostedPairingUrl(endpoint.httpBaseUrl, credential) ??
      resolveDesktopPairingUrl(endpoint.httpBaseUrl, credential)
    );
  }
  return resolveDesktopPairingUrl(endpoint.httpBaseUrl, credential);
}

export function resolveCurrentOriginPairingUrl(
  credential: string,
  currentHref: string = window.location.href,
  lanPeer?: PairingLanPeer | null,
): string | null {
  const url = new URL("/pair", currentHref);
  // The packaged desktop window loads from covecode://app, which no other device can open.
  if ((url.protocol !== "http:" && url.protocol !== "https:") || isLoopbackHostname(url.hostname)) {
    return null;
  }
  const lan =
    isPrivateNetworkHost(url.hostname) &&
    !isTailnetHost(url.hostname) &&
    !isSharedAddressSpaceHost(url.hostname);
  return setPairingTokenOnUrl(url, credential, lan ? lanPeer : undefined).toString();
}

export function isHostedAppPairingUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.pathname === "/pair" && url.searchParams.has("host");
  } catch {
    return false;
  }
}

export function endpointShareHint(
  endpoint: AdvertisedEndpoint,
  url: string,
  resolve: MessageResolver = m,
): string {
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

/** A short name for a Cove Connect device: its label, or what it runs on. */
export function connectDeviceName(
  {
    client,
  }: {
    readonly client?: AuthClientMetadata | undefined;
  },
  resolve: MessageResolver = m,
): string {
  return client?.label ?? client?.os ?? client?.browser ?? resolve(msg("this device"));
}

/** How a Cove Connect device describes itself. It can say anything, so the code is what to trust. */
export function describeConnectDeviceClient(
  {
    client,
  }: {
    readonly client?: AuthClientMetadata | undefined;
  },
  resolve: MessageResolver = m,
): string {
  const bits = [client?.label, client?.os, client?.browser, client?.ipAddress].filter(
    (value): value is string => typeof value === "string" && value.length > 0,
  );
  return bits.length > 0 ? [...new Set(bits)].join(" · ") : resolve(msg("Unknown device"));
}
