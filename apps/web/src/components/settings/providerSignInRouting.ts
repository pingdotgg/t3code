import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  ExecutionEnvironmentDescriptor,
  ExecutionEnvironmentPlatformOs,
} from "@t3tools/contracts/environment";
import { isLoopbackHost } from "@t3tools/shared/preview";

import { browserClientOs } from "../../connection/clientMetadata";
import { isDesktopLocalConnectionTarget } from "../../connection/desktopLocal";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { environmentPresentations } from "../../state/presentation";
import { primaryEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { isSandboxEnvironmentId } from "../../state/sandbox";
import { serverEnvironment } from "../../state/server";
import { readPreparedConnection } from "../../state/session";

function detectClientEnvironmentOs(): ExecutionEnvironmentPlatformOs | null {
  if (typeof window !== "undefined" && window.desktopBridge?.getClientPlatform) {
    switch (window.desktopBridge.getClientPlatform()) {
      case "darwin":
        return "darwin";
      case "win32":
        return "windows";
      case "linux":
        return "linux";
      default:
        return null;
    }
  }
  if (typeof navigator !== "undefined") {
    const clientOs = browserClientOs({
      userAgent: navigator.userAgent,
      platform: navigator.platform,
      maxTouchPoints: navigator.maxTouchPoints ?? 0,
    });
    switch (clientOs) {
      case "macOS":
        return "darwin";
      case "Windows":
        return "windows";
      case "Linux":
        return "linux";
      case "unknown":
        return null;
      default:
        return "unknown";
    }
  }
  return null;
}

/**
 * Whether the server runs on this client's machine. An SSH tunnel, relay, or port-forwarded
 * sandbox can still present a loopback URL while the provider's OAuth callback port on the remote
 * stays unreachable from the user's browser.
 */
export function isLocalConnection(
  connection: PreparedConnection | null,
  options?: {
    readonly descriptor?: Pick<ExecutionEnvironmentDescriptor, "platform"> | null;
    readonly clientOs?: ExecutionEnvironmentPlatformOs | null;
    readonly isSandbox?: boolean;
    readonly isDesktopPrimary?: boolean;
  },
): boolean {
  if (connection === null) return false;
  if (
    connection.target._tag === "SshConnectionTarget" ||
    connection.target._tag === "RelayConnectionTarget"
  ) {
    return false;
  }
  if (options?.isSandbox === true) return false;
  let hostname: string;
  try {
    hostname = new URL(connection.httpBaseUrl).hostname;
  } catch {
    return false;
  }
  if (!isLoopbackHost(hostname)) return false;
  if (isDesktopLocalConnectionTarget(connection.target)) return true;
  if (
    connection.target._tag === "PrimaryConnectionTarget" &&
    (options?.isDesktopPrimary ??
      (typeof window !== "undefined" && window.desktopBridge !== undefined))
  ) {
    return true;
  }
  const descriptor = options?.descriptor ?? connection.descriptor ?? null;
  if (descriptor?.platform.machine === "cloud") return false;
  const clientOs = options?.clientOs !== undefined ? options.clientOs : detectClientEnvironmentOs();
  if (
    descriptor !== null &&
    descriptor.platform.os !== "unknown" &&
    clientOs !== null &&
    descriptor.platform.os !== clientOs
  ) {
    return false;
  }
  return true;
}

const isLocalEnvironment = (environmentId: EnvironmentId) => {
  const connection = readPreparedConnection(environmentId);
  const descriptor =
    connection?.descriptor ??
    (typeof serverEnvironment.configValueAtom === "function"
      ? (appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId))?.environment ?? null)
      : null);
  return isLocalConnection(connection, {
    descriptor,
    isSandbox: isSandboxEnvironmentId(environmentId),
  });
};

/**
 * Where a provider's sign-in should send its callback: `server` when this client runs on the
 * server's own machine, so the vendor's page can reach the server's localhost, and `client`
 * otherwise. Read when the sign-in starts, not at render, because a Set up can start a sign-in
 * minutes after the click once an install finishes.
 */
export function readProviderAuthCallbackMode(environmentId: EnvironmentId): "server" | "client" {
  return isLocalEnvironment(environmentId) ? "server" : "client";
}

// A loopback server can receive the provider's callback itself, unless the
// desktop shell offers to catch it on the client.
export const prefersClientCallback = (local: boolean) =>
  !local || window.desktopBridge !== undefined;

/**
 * How a ChatGPT account sign-in started now reaches the provider. The desktop shell catches that
 * callback itself, and a remote server can hand the sign-in to the primary environment.
 */
export function readChatGptSignInRouting(environmentId: EnvironmentId) {
  const local = isLocalEnvironment(environmentId);
  const clientCallback = prefersClientCallback(local);
  const primaryEnvironmentId = appAtomRegistry.get(primaryEnvironmentIdAtom);
  const primaryAuthEnvironmentId =
    !local &&
    primaryEnvironmentId !== null &&
    appAtomRegistry.get(environmentPresentations.presentationAtom(primaryEnvironmentId))?.connection
      .phase === "connected" &&
    isLocalEnvironment(primaryEnvironmentId) &&
    (window.desktopBridge !== undefined || isLoopbackHost(window.location.hostname))
      ? primaryEnvironmentId
      : null;
  return {
    clientCallback,
    remoteWeb: clientCallback && !window.desktopBridge,
    primaryAuthEnvironmentId,
  };
}
