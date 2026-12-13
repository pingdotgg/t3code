import type {
  BrowserNavigationTarget,
  EnvironmentId,
  PreviewUrlResolution,
} from "@t3tools/contracts";
import { parseUrl } from "@t3tools/shared/url";
import { isLoopbackHost, normalizePreviewUrl } from "@t3tools/shared/preview";
import {
  isLocalLoopbackHost,
  isPrivateNetworkHost,
  isWildcardHost,
} from "@t3tools/shared/hostClassification";

import type { ConnectionTarget } from "@t3tools/client-runtime/connection";

import { isDesktopLocalConnectionTarget } from "~/connection/desktopLocal";
import { isElectron } from "~/env";
import { readPreparedConnection } from "~/state/session";

export { normalizeHostname, isLocalLoopbackHost } from "@t3tools/shared/hostClassification";

const readEnvironmentUrl = (environmentId: EnvironmentId): URL => {
  const connection = readPreparedConnection(environmentId);
  if (!connection) throw new Error(`Environment ${environmentId} is not connected.`);
  return new URL(connection.httpBaseUrl);
};

const resolveEnvironmentPortTarget = (
  environmentId: EnvironmentId,
  target: Extract<BrowserNavigationTarget, { readonly kind: "environment-port" }>,
  environmentUrl: URL,
  requestedUrl?: string,
  sourceUrl?: URL,
): PreviewUrlResolution => {
  if (!isPrivateNetworkHost(environmentUrl.hostname)) {
    throw new Error(
      "This environment port needs the planned authenticated preview gateway; its server address is not directly private-network reachable.",
    );
  }
  const protocol = target.protocol ?? "http";
  const path = target.path?.startsWith("/") ? target.path : `/${target.path ?? ""}`;
  const normalizedEnvironmentHost = environmentUrl.hostname.replace(/^\[|\]$/g, "");
  // Keep explicit loopback hosts on web; fall back to localhost so Chromium reaches IPv4 or IPv6.
  const resolvedHost = isLocalLoopbackHost(normalizedEnvironmentHost)
    ? !isElectron && sourceUrl && isLocalLoopbackHost(sourceUrl.hostname)
      ? sourceUrl.hostname
      : "localhost"
    : normalizedEnvironmentHost.includes(":")
      ? `[${normalizedEnvironmentHost}]`
      : normalizedEnvironmentHost;
  const resolved = sourceUrl
    ? new URL(sourceUrl)
    : new URL(path, `${protocol}://${resolvedHost}:${target.port}`);
  if (sourceUrl) {
    resolved.hostname = resolvedHost;
    resolved.port = String(target.port);
  }
  return {
    requestedUrl: requestedUrl ?? `${protocol}://localhost:${target.port}${path}`,
    resolvedUrl: resolved.toString(),
    resolutionKind: isLocalLoopbackHost(normalizedEnvironmentHost)
      ? "direct"
      : "direct-private-network",
    environmentId,
  };
};

// Loopback servers on the desktop's own primary and WSL backends answer on this machine's localhost.
const reachesEnvironmentLoopback = (target: ConnectionTarget): boolean =>
  isElectron &&
  (target._tag === "PrimaryConnectionTarget" || isDesktopLocalConnectionTarget(target));

/** Desktop carries every other environment's loopback traffic through the preview tunnel. */
export const tunnelsEnvironmentLoopback = (target: ConnectionTarget | undefined): boolean =>
  isElectron && !(target !== undefined && reachesEnvironmentLoopback(target));

const resolveLoopbackUrlOrThrow = (
  environmentId: EnvironmentId,
  rawUrl: string,
  tunnelled: boolean,
): string => {
  const normalizedUrl = normalizePreviewUrl(rawUrl);
  const parsed = new URL(normalizedUrl);
  const host = parsed.hostname;
  if (tunnelled || (!isLoopbackHost(host) && !isWildcardHost(host))) return normalizedUrl;
  const target = readPreparedConnection(environmentId)?.target;
  if (target && reachesEnvironmentLoopback(target)) return normalizedUrl;
  return resolveEnvironmentPortTarget(
    environmentId,
    {
      kind: "environment-port",
      port: Number(parsed.port || (parsed.protocol === "https:" ? 443 : 80)),
      protocol: parsed.protocol === "https:" ? "https" : "http",
      path: `${parsed.pathname}${parsed.search}${parsed.hash}`,
    },
    readEnvironmentUrl(environmentId),
    rawUrl,
    parsed,
  ).resolvedUrl;
};

const resolveLoopbackUrl = (
  environmentId: EnvironmentId,
  rawUrl: string,
  tunnelled: boolean,
): string => {
  try {
    return resolveLoopbackUrlOrThrow(environmentId, rawUrl, tunnelled);
  } catch {
    return rawUrl;
  }
};

/** The URL an in-app tab loads. A desktop webview keeps localhost; its partition reaches the environment. */
export const resolveDiscoveredServerUrl = (environmentId: EnvironmentId, rawUrl: string): string =>
  resolveLoopbackUrl(environmentId, rawUrl, isElectron);

/** The URL for the system browser, which has no tunnel and needs an address it can reach itself. */
export const resolveExternalServerUrl = (environmentId: EnvironmentId, rawUrl: string): string =>
  resolveLoopbackUrl(environmentId, rawUrl, false);

/** Like `resolveExternalServerUrl`, but throws when this machine has no route to the environment's loopback. */
export const resolveReachableExternalServerUrl = (
  environmentId: EnvironmentId,
  rawUrl: string,
): string => resolveLoopbackUrlOrThrow(environmentId, rawUrl, false);

/** A Google rejection URL replays the failed embedded session in the system browser. */
export function systemBrowserPreviewUrl(rawUrl: string): string {
  const url = parseUrl(rawUrl);
  if (url?.origin !== "https://accounts.google.com" || url.pathname !== "/v3/signin/rejected") {
    return rawUrl;
  }

  // Start a fresh session only on explicit handoff. Never forward flow tokens or an arbitrary redirect.
  const chooser = new URL("/AccountChooser", url.origin);
  const destination = parseUrl(url.searchParams.get("continue") ?? "");
  if (
    destination?.protocol === "https:" &&
    !destination.port &&
    (destination.hostname === "www.youtube.com" ||
      (destination.hostname.endsWith(".google.com") && destination.origin !== url.origin))
  ) {
    chooser.searchParams.set("continue", destination.origin);
  }
  return chooser.href;
}
