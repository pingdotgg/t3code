import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { connectionRoutes } from "@t3tools/client-runtime/connection";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import * as Option from "effect/Option";
import { msg } from "gt-react";

import { getPairingTokenFromUrl } from "@t3tools/shared/remote";
import { readHostedPairingRequest } from "../../hostedPairing";
import { m, type MessageResolver } from "../../i18n/messages";
import { formatDateTimeTimestamp } from "../../timestampFormat";
import type { EnvironmentPresentation } from "~/state/environments";
import type {
  AdvertisedEndpoint,
  AuthClientMetadata,
  DesktopBridge,
  DesktopDiscoveredSshHost,
  DesktopServerExposureState,
  DesktopSshEnvironmentTarget,
  DesktopUpdateState,
  DesktopWslState,
  ServerAuthPolicy,
  ServerDirectEndpoint,
} from "@t3tools/contracts";
import {
  getDesktopUpdateDownloadedVersion,
  resolveDesktopUpdateButtonAction,
} from "../desktopUpdate.logic";

type WslEnableBridge = Pick<DesktopBridge, "setWslBackendEnabled" | "setWslDistro" | "setWslOnly">;

/** Desktop skips Tailscale probing until network/Serve is enabled to avoid macOS prompts; a missing
 * endpoint then means unchecked, not unavailable. */
export function isTailscaleDetectionSkipped(
  state: Pick<DesktopServerExposureState, "mode" | "tailscaleServeEnabled"> | null,
): boolean {
  return state !== null && state.mode !== "network-accessible" && !state.tailscaleServeEnabled;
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
  if (state.status === "error") {
    return state.errorContext === "check"
      ? resolve(msg("Could not check for updates"))
      : resolve(msg("Update failed"));
  }
  return resolve(msg("Up to date"));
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

export function formatAccessTimestamp(value: string, timestampFormat: TimestampFormat): string {
  return formatDateTimeTimestamp(value, timestampFormat) || value;
}

function decodeSshUriUsername(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

const INVALID_SSH_PATH_CONTROL_CHAR = /[\0\r\n]/u;

export function parseManualDesktopSshTarget(
  input: {
    readonly host: string;
    readonly username: string;
    readonly port: string;
    readonly identityFile?: string;
    readonly certificateFile?: string;
  },
  resolve: MessageResolver = m,
): DesktopSshEnvironmentTarget {
  const rawHost = input.host.trim();
  if (rawHost.length === 0) {
    throw new Error(resolve(msg("SSH host or alias is required.")));
  }

  // `ssh` also accepts its URI form, ssh://[user@]host[:port][/], with a percent-encoded user.
  const sshUri = /^ssh:\/\/(.*?)\/?$/iu.exec(rawHost);
  let hostname = sshUri ? sshUri[1]! : rawHost;
  let username = input.username.trim() || null;
  let port: number | null = null;

  const atIndex = hostname.lastIndexOf("@");
  if (atIndex > 0) {
    const inlineUsername = hostname.slice(0, atIndex).trim();
    hostname = hostname.slice(atIndex + 1).trim();
    if (!username && inlineUsername.length > 0) {
      username = sshUri ? decodeSshUriUsername(inlineUsername) : inlineUsername;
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

  const identityFile = input.identityFile?.trim() ?? "";
  const certificateFile = input.certificateFile?.trim() ?? "";
  if (INVALID_SSH_PATH_CONTROL_CHAR.test(identityFile)) {
    throw new Error(resolve(msg("SSH private key path is invalid.")));
  }
  if (INVALID_SSH_PATH_CONTROL_CHAR.test(certificateFile)) {
    throw new Error(resolve(msg("SSH certificate path is invalid.")));
  }

  return {
    alias: hostname,
    hostname,
    username,
    port,
    ...(identityFile.length > 0 ? { identityFile } : {}),
    ...(certificateFile.length > 0 ? { certificateFile } : {}),
  };
}

function sshDiscoveryDestinationKey(host: string, port: number | null): string {
  return `${host.toLowerCase()}\u0000${port ?? ""}`;
}

export function filterUnsavedDiscoveredSshHosts(
  discovered: ReadonlyArray<DesktopDiscoveredSshHost>,
  savedEnvironments: ReadonlyArray<Pick<EnvironmentPresentation, "entry">>,
): ReadonlyArray<DesktopDiscoveredSshHost> {
  const savedAliasPorts = new Set<string>();
  const savedHostPorts = new Set<string>();
  for (const environment of savedEnvironments) {
    for (const route of connectionRoutes(environment.entry)) {
      const profile = Option.getOrNull(route.profile);
      if (profile?._tag !== "SshConnectionProfile") continue;
      const target = profile.target;
      savedAliasPorts.add(sshDiscoveryDestinationKey(target.alias, target.port));
      savedHostPorts.add(sshDiscoveryDestinationKey(target.hostname, target.port));
    }
  }
  return discovered.filter((target) => {
    const aliasKey = sshDiscoveryDestinationKey(target.alias, target.port);
    if (savedAliasPorts.has(aliasKey)) return false;
    if (target.source === "ssh-config") return true;
    return !savedHostPorts.has(sshDiscoveryDestinationKey(target.hostname, target.port));
  });
}

export function buildSuggestedSshConnectTarget(
  suggestion: DesktopDiscoveredSshHost,
  resolved: DesktopSshEnvironmentTarget,
  options?: { readonly identityFile?: string; readonly certificateFile?: string },
): DesktopSshEnvironmentTarget {
  const identityFile = options?.identityFile?.trim() ?? "";
  const certificateFile = options?.certificateFile?.trim() ?? "";
  return {
    alias: suggestion.alias,
    hostname: resolved.hostname,
    // Leave ssh-config aliases unpinned so later Port or User changes in ~/.ssh/config apply.
    username: suggestion.source === "ssh-config" ? null : suggestion.username,
    port: suggestion.source === "ssh-config" ? null : suggestion.port,
    ...(identityFile.length > 0 ? { identityFile } : {}),
    ...(certificateFile.length > 0 ? { certificateFile } : {}),
  };
}

export function parsePairingUrlFields(
  input: string,
): { readonly host: string; readonly pairingCode: string } | null {
  const trimmed = input.trim();
  if (!trimmed) return null;

  try {
    const urlLikeInput =
      /^[a-zA-Z][a-zA-Z\d+.-]*:\/\//u.test(trimmed) || trimmed.startsWith("//")
        ? trimmed
        : `https://${trimmed}`;
    const url = new URL(urlLikeInput, window.location.origin);
    const hostedPairingRequest = readHostedPairingRequest(url);
    if (hostedPairingRequest) {
      return {
        host: hostedPairingRequest.host,
        pairingCode: hostedPairingRequest.token,
      };
    }

    const pairingCode = getPairingTokenFromUrl(url);
    if (!pairingCode) return null;
    return {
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
  },
  resolve: MessageResolver = m,
): {
  readonly host: string;
  readonly pairingCode: string;
} {
  const parsedPairingUrl = parsePairingUrlFields(input.host);
  if (parsedPairingUrl) return parsedPairingUrl;

  const host = input.host.trim();
  const pairingCode = input.pairingCode.trim();
  if (!host) {
    throw new Error(resolve(msg("Enter a backend host.")));
  }
  if (!pairingCode) {
    throw new Error(resolve(msg("Enter a pairing code.")));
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

/** A loopback server advertises a direct endpoint only once its Tailscale Serve URL answers. */
export function isServerNetworkAccessible(input: {
  readonly authPolicy: ServerAuthPolicy | null;
  readonly directEndpoints: ReadonlyArray<ServerDirectEndpoint> | undefined;
}): boolean {
  if (input.authPolicy === "remote-reachable") return true;
  return input.authPolicy === "loopback-browser" && (input.directEndpoints?.length ?? 0) > 0;
}

/** How a T3 Connect device describes itself. It can say anything, so the code is what to trust. */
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
