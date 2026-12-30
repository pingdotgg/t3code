import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isLoopbackHost } from "@t3tools/shared/preview";

import { appAtomRegistry } from "../../rpc/atomRegistry";
import { environmentPresentations } from "../../state/presentation";
import { primaryEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { readPreparedConnection } from "../../state/session";

/**
 * Whether the server runs on this client's machine. An SSH tunnel also gives a loopback URL, but
 * only for the forwarded API port, so the provider's callback port on the remote stays unreachable.
 */
export const isLocalConnection = (connection: PreparedConnection | null) =>
  connection !== null &&
  connection.target._tag !== "SshConnectionTarget" &&
  isLoopbackHost(new URL(connection.httpBaseUrl).hostname);

const isLocalEnvironment = (environmentId: EnvironmentId) =>
  isLocalConnection(readPreparedConnection(environmentId));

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
 * callback itself, and a remote server can hand the sign-in to the primary environment. That
 * handoff lives only as long as the page that started it, so a desktop shell that can return
 * the callback to a reloaded or reopened window does not use it.
 */
export function readChatGptSignInRouting(environmentId: EnvironmentId) {
  const local = isLocalEnvironment(environmentId);
  const clientCallback = prefersClientCallback(local);
  const primaryEnvironmentId = appAtomRegistry.get(primaryEnvironmentIdAtom);
  const primaryAuthEnvironmentId =
    !local &&
    window.desktopBridge?.onProviderAuthCallback === undefined &&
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
