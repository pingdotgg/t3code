import type {
  BrowserNavigationTarget,
  EnvironmentId,
  PreviewUrlResolution,
} from "@t3tools/contracts";
import { isLoopbackHost, normalizePreviewUrl } from "@t3tools/shared/preview";
import {
  isLocalLoopbackHost,
  isPrivateNetworkHost,
  isWildcardHost,
  normalizeHostname,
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

type LoopbackRoute = "tunnel" | "in-app" | "system-browser";

const resolveLoopbackUrlOrThrow = (
  environmentId: EnvironmentId,
  rawUrl: string,
  route: LoopbackRoute,
): string => {
  const normalizedUrl = normalizePreviewUrl(rawUrl);
  const parsed = new URL(normalizedUrl);
  const host = parsed.hostname;
  // RFC 6761 keeps every *.localhost name on loopback, so the system browser resolves it here.
  const named = route === "system-browser" && normalizeHostname(host).endsWith(".localhost");
  if (route === "tunnel" || (!isLoopbackHost(host) && !isWildcardHost(host) && !named)) {
    return normalizedUrl;
  }
  const target = readPreparedConnection(environmentId)?.target;
  if (target && reachesEnvironmentLoopback(target)) return normalizedUrl;
  // A hostname router on this machine's loopback tells its apps apart by that name.
  if (named && isLocalLoopbackHost(readEnvironmentUrl(environmentId).hostname))
    return normalizedUrl;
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
  route: LoopbackRoute,
): string => {
  try {
    return resolveLoopbackUrlOrThrow(environmentId, rawUrl, route);
  } catch {
    return rawUrl;
  }
};

/** The URL an in-app tab loads. A desktop webview keeps localhost; its partition reaches the environment. */
export const resolveDiscoveredServerUrl = (environmentId: EnvironmentId, rawUrl: string): string =>
  resolveLoopbackUrl(environmentId, rawUrl, isElectron ? "tunnel" : "in-app");

/** The URL for the system browser, which has no tunnel and needs an address it can reach itself. */
export const resolveExternalServerUrl = (environmentId: EnvironmentId, rawUrl: string): string =>
  resolveLoopbackUrl(environmentId, rawUrl, "system-browser");

/**
 * Where the system browser finds a tab's page. A saved route can lead back to this computer,
 * whose loopback-only servers and hostname routers answer only under the tab's own URL, so the
 * move to the environment's address waits for `sharesLoopback` to settle.
 */
export const resolveSystemBrowserUrl = async (
  environmentId: EnvironmentId,
  tabUrl: string,
  sharesLoopback: (environmentId: EnvironmentId) => Promise<boolean>,
): Promise<string> => {
  const resolved = resolveExternalServerUrl(environmentId, tabUrl);
  return resolved !== tabUrl && (await sharesLoopback(environmentId)) ? tabUrl : resolved;
};

/** Like `resolveExternalServerUrl`, but throws when this machine has no route to the environment's loopback. */
export const resolveReachableExternalServerUrl = (
  environmentId: EnvironmentId,
  rawUrl: string,
): string => resolveLoopbackUrlOrThrow(environmentId, rawUrl, "system-browser");
