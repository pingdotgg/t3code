import type { EnvironmentId } from "@t3tools/contracts";
import { msg } from "gt-react-native";

import { m } from "../../i18n/messages";
import type { SavedRemoteConnection } from "../../lib/connection";
import { pairEnvironment } from "../../state/use-remote-environment-registry";
import { buildPairingUrl } from "../connection/pairing";
import {
  getTermuxBridgeStatus,
  runTermuxCommand,
  type TermuxRunCommandResult,
} from "./nativeTermuxBridge";
import {
  buildTermuxT3PairingCommand,
  buildTermuxT3ServerLaunchCommand,
  DEFAULT_TERMUX_T3_SERVER_PORT,
  TERMUX_HOME,
} from "./termuxPtyBridgeScript";

const WELL_KNOWN_ENVIRONMENT_PATH = "/.well-known/t3/environment";
const SERVER_START_POLL_ATTEMPTS = 30;
const SERVER_START_POLL_INTERVAL_MS = 400;

export interface LocalT3ServerDescriptor {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly serverVersion: string;
}

export interface ParsedPairingCreateOutput {
  readonly pairUrl: string;
  readonly credential: string;
  readonly id: string | null;
}

export type EnsureLocalTermuxServerResult =
  | {
      readonly status: "paired";
      readonly environmentId: EnvironmentId;
      readonly origin: string;
      readonly startedServer: boolean;
    }
  | {
      readonly status: "already_connected";
      readonly environmentId: EnvironmentId | null;
      readonly origin: string;
      readonly startedServer: boolean;
    }
  | {
      readonly status: "unavailable";
      readonly reason: "unsupported" | "not_installed" | "permission_denied";
    }
  | {
      readonly status: "not_running";
      readonly origin: string;
    }
  | {
      readonly status: "failed";
      readonly origin: string;
      readonly error: string;
    };

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export function buildLocalT3ServerOrigin(port = DEFAULT_TERMUX_T3_SERVER_PORT): string {
  return `http://127.0.0.1:${port}`;
}

export function isLoopbackOriginUrl(url: string, port = DEFAULT_TERMUX_T3_SERVER_PORT): boolean {
  try {
    const parsed = new URL(url.includes("://") ? url : `http://${url}`);
    const host = parsed.hostname.toLowerCase();
    if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1" && host !== "[::1]") {
      return false;
    }
    const parsedPort = parsed.port ? Number(parsed.port) : parsed.protocol === "https:" ? 443 : 80;
    return parsedPort === port;
  } catch {
    return false;
  }
}

export function hasSavedLocalhostConnection(
  savedConnectionsById: Readonly<Record<string, SavedRemoteConnection>>,
  options?: {
    readonly environmentId?: EnvironmentId | null;
    readonly port?: number;
  },
): boolean {
  const port = options?.port ?? DEFAULT_TERMUX_T3_SERVER_PORT;
  if (options?.environmentId && options.environmentId in savedConnectionsById) {
    return true;
  }
  return Object.values(savedConnectionsById).some(
    (connection) =>
      isLoopbackOriginUrl(connection.httpBaseUrl, port) ||
      isLoopbackOriginUrl(connection.displayUrl, port),
  );
}

export async function probeLocalT3ServerDescriptor(
  port = DEFAULT_TERMUX_T3_SERVER_PORT,
  timeoutMs = 800,
): Promise<LocalT3ServerDescriptor | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`${buildLocalT3ServerOrigin(port)}${WELL_KNOWN_ENVIRONMENT_PATH}`, {
      method: "GET",
      signal: controller.signal,
    });
    if (!response.ok) return null;
    const parsed: unknown = await response.json();
    if (typeof parsed !== "object" || parsed === null) return null;
    const record = parsed as Record<string, unknown>;
    if (typeof record.environmentId !== "string" || record.environmentId.length === 0) {
      return null;
    }
    return {
      environmentId: record.environmentId as EnvironmentId,
      label: typeof record.label === "string" && record.label.length > 0 ? record.label : "localhost",
      serverVersion: typeof record.serverVersion === "string" ? record.serverVersion : "",
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export function parsePairingCreateOutput(
  stdout: string,
  fallbackBaseUrl: string,
): ParsedPairingCreateOutput | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;

  const candidates = [trimmed];
  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    candidates.push(trimmed.slice(firstBrace, lastBrace + 1));
  }

  for (const candidate of candidates) {
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (typeof parsed !== "object" || parsed === null) continue;
      const record = parsed as Record<string, unknown>;
      const credential =
        typeof record.credential === "string" && record.credential.trim().length > 0
          ? record.credential.trim()
          : "";
      const rawPairUrl =
        typeof record.pairUrl === "string" && record.pairUrl.trim().length > 0
          ? record.pairUrl.trim()
          : credential
            ? buildPairingUrl(fallbackBaseUrl, credential)
            : "";
      if (!rawPairUrl) continue;
      return {
        pairUrl: rawPairUrl,
        credential,
        id: typeof record.id === "string" ? record.id : null,
      };
    } catch {
      // Try next slice candidate.
    }
  }
  return null;
}

let inFlightEnsure: Promise<EnsureLocalTermuxServerResult> | null = null;

async function runEnsureAndPairLocalTermuxServer(options: {
  readonly port?: number;
  readonly workdir?: string;
  readonly startIfNotRunning: boolean;
  readonly savedConnectionsById: Readonly<Record<string, SavedRemoteConnection>>;
}): Promise<EnsureLocalTermuxServerResult> {
  const port = options.port ?? DEFAULT_TERMUX_T3_SERVER_PORT;
  const workdir = options.workdir ?? TERMUX_HOME;
  const origin = buildLocalT3ServerOrigin(port);

  const status = getTermuxBridgeStatus();
  if (!status.supported) {
    return { status: "unavailable", reason: "unsupported" };
  }
  if (!status.installed) {
    return { status: "unavailable", reason: "not_installed" };
  }
  if (!status.hasRunCommandPermission) {
    return { status: "unavailable", reason: "permission_denied" };
  }

  let startedServer = false;
  let descriptor = await probeLocalT3ServerDescriptor(port);

  if (descriptor !== null && hasSavedLocalhostConnection(options.savedConnectionsById, {
    environmentId: descriptor.environmentId,
    port,
  })) {
    return {
      status: "already_connected",
      environmentId: descriptor.environmentId,
      origin,
      startedServer: false,
    };
  }

  if (descriptor === null) {
    if (!options.startIfNotRunning) {
      return { status: "not_running", origin };
    }
    try {
      await runTermuxCommand(buildTermuxT3ServerLaunchCommand({ port, workdir }));
      startedServer = true;
    } catch (error) {
      return {
        status: "failed",
        origin,
        error:
          error instanceof Error
            ? error.message
            : m(msg("Could not start local T3 Code server in Termux.")),
      };
    }

    for (let attempt = 0; attempt < SERVER_START_POLL_ATTEMPTS; attempt += 1) {
      descriptor = await probeLocalT3ServerDescriptor(port);
      if (descriptor !== null) break;
      await delay(SERVER_START_POLL_INTERVAL_MS);
    }

    if (descriptor === null) {
      return {
        status: "failed",
        origin,
        error: m(
          msg(
            "Local T3 Code server did not respond on {origin}. Verify t3 is installed in Termux and allow-external-apps = true is enabled.",
            { origin },
          ),
        ),
      };
    }
  }

  if (
    hasSavedLocalhostConnection(options.savedConnectionsById, {
      environmentId: descriptor.environmentId,
      port,
    })
  ) {
    return {
      status: "already_connected",
      environmentId: descriptor.environmentId,
      origin,
      startedServer,
    };
  }

  let pairingResult: TermuxRunCommandResult;
  try {
    pairingResult = await runTermuxCommand(buildTermuxT3PairingCommand({ origin, workdir }));
  } catch (error) {
    return {
      status: "failed",
      origin,
      error:
        error instanceof Error
          ? error.message
          : m(msg("Could not create a pairing token in Termux.")),
    };
  }

  if (pairingResult.timedOut) {
    return {
      status: "failed",
      origin,
      error: m(msg("Timed out waiting for Termux to create a localhost pairing token.")),
    };
  }

  const parsedPairing = parsePairingCreateOutput(pairingResult.stdout, origin);
  if (parsedPairing === null) {
    const detail = pairingResult.stderr.trim() || pairingResult.errMsg?.trim();
    return {
      status: "failed",
      origin,
      error:
        detail ||
        m(msg("Termux did not return a pairing link for {origin}.", { origin })),
    };
  }

  const outcome = await pairEnvironment(parsedPairing.pairUrl, descriptor.environmentId);
  if (!outcome.ok) {
    return {
      status: "failed",
      origin,
      error: outcome.error ?? m(msg("Failed to add localhost ({origin}) to T3 Code.", { origin })),
    };
  }

  return {
    status: "paired",
    environmentId: descriptor.environmentId,
    origin,
    startedServer,
  };
}

export function ensureAndPairLocalTermuxServer(options: {
  readonly port?: number;
  readonly workdir?: string;
  readonly startIfNotRunning: boolean;
  readonly savedConnectionsById: Readonly<Record<string, SavedRemoteConnection>>;
}): Promise<EnsureLocalTermuxServerResult> {
  if (inFlightEnsure !== null) {
    return inFlightEnsure;
  }
  const run = runEnsureAndPairLocalTermuxServer(options).finally(() => {
    if (inFlightEnsure === run) {
      inFlightEnsure = null;
    }
  });
  inFlightEnsure = run;
  return run;
}
