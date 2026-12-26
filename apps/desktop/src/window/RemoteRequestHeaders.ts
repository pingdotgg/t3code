import * as NetAddress from "effect/net/NetAddress";
import * as Result from "effect/Result";
import type * as Electron from "electron";

// `*://` matches only http and https, so WebSocket schemes are listed separately.
const REMOTE_REQUEST_URL_PATTERNS = ["http://*/*", "https://*/*", "ws://*/*", "wss://*/*"];

export interface MainWindowRequestHeaderPolicy {
  readonly desktopOrigin: string;
  readonly mainWebContentsId: number;
  readonly clerkFrontendApiHostname?: string | undefined;
  readonly devServerOrigin?: string | undefined;
  readonly isDevelopment: boolean;
}

export interface MainWindowRequestHeaderDetails {
  readonly url: string;
  readonly method?: string | undefined;
  readonly webContentsId?: number | undefined;
  readonly frame?: { readonly parent: unknown } | null | undefined;
  readonly requestHeaders: Record<string, string>;
}

function normalizeHostname(hostname: string): string {
  return hostname
    .toLowerCase()
    .replace(/^\[(.*)\]$/, "$1")
    .replace(/\.$/, "");
}

function isLoopbackHostname(hostname: string): boolean {
  return (
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    Result.match(NetAddress.ipFromString(hostname), {
      onSuccess: NetAddress.isLoopback,
      onFailure: () => false,
    })
  );
}

function toHttpOrigin(url: URL): string {
  if (url.protocol === "ws:") {
    return `http://${url.host}`;
  }
  if (url.protocol === "wss:") {
    return `https://${url.host}`;
  }
  return url.origin;
}

function isSubframe(details: MainWindowRequestHeaderDetails): boolean {
  try {
    return details.frame != null && details.frame.parent !== null;
  } catch {
    return true;
  }
}

function hasExactDesktopOriginHeader(
  requestHeaders: Record<string, string>,
  desktopOrigin: string,
): boolean {
  let matched = false;
  for (const [name, value] of Object.entries(requestHeaders)) {
    if (name.toLowerCase() !== "origin") continue;
    if (value !== desktopOrigin) return false;
    matched = true;
  }
  return matched;
}

function isCorsPreflight(details: MainWindowRequestHeaderDetails): boolean {
  return (
    details.method === "OPTIONS" &&
    Object.keys(details.requestHeaders).some(
      (name) => name.toLowerCase() === "access-control-request-method",
    )
  );
}

function shouldPreserveOriginHeader(policy: MainWindowRequestHeaderPolicy, url: URL): boolean {
  const hostname = normalizeHostname(url.hostname);
  if (
    policy.clerkFrontendApiHostname !== undefined &&
    hostname === normalizeHostname(policy.clerkFrontendApiHostname)
  ) {
    return true;
  }
  if (!policy.isDevelopment) return false;
  if (policy.devServerOrigin !== undefined && toHttpOrigin(url) === policy.devServerOrigin) {
    return true;
  }
  return isLoopbackHostname(hostname);
}

function governedRemoteUrl(
  policy: MainWindowRequestHeaderPolicy,
  details: MainWindowRequestHeaderDetails,
): URL | undefined {
  if (details.webContentsId !== policy.mainWebContentsId) return undefined;
  if (isSubframe(details)) return undefined;
  if (!hasExactDesktopOriginHeader(details.requestHeaders, policy.desktopOrigin)) {
    return undefined;
  }
  const parsedUrl = URL.parse(details.url);
  if (parsedUrl === null || shouldPreserveOriginHeader(policy, parsedUrl)) {
    return undefined;
  }
  return parsedUrl;
}

/**
 * Strips Electron's synthetic `Origin` (`t3code://app`) and `Sec-Fetch-*` headers on outbound
 * main-window requests so origin-checking reverse proxies treat Desktop like native T3 clients.
 * CORS preflights to `preflightOriginHosts` keep their headers.
 */
export function stripDesktopOriginHeaders(
  policy: MainWindowRequestHeaderPolicy,
  details: MainWindowRequestHeaderDetails,
  preflightOriginHosts: ReadonlySet<string> = new Set(),
): Record<string, string> | undefined {
  const parsedUrl = governedRemoteUrl(policy, details);
  if (parsedUrl === undefined) return undefined;
  if (isCorsPreflight(details) && preflightOriginHosts.has(parsedUrl.host)) return undefined;

  const nextHeaders: Record<string, string> = {};
  for (const [name, value] of Object.entries(details.requestHeaders)) {
    const lowerName = name.toLowerCase();
    if (lowerName === "origin" || lowerName.startsWith("sec-fetch-")) continue;
    nextHeaders[name] = value;
  }
  return nextHeaders;
}

export function installMainWindowRemoteRequestHeaderPolicy(
  session: Pick<Electron.Session, "webRequest">,
  policy: MainWindowRequestHeaderPolicy,
): () => void {
  // Proxies disagree on preflights: Cloudflare Access and Traefik CORS rules reject one without
  // `Origin`, while some origin-checking proxies reject `Origin: t3code://app`. When a host refuses
  // a preflight, its next preflight goes out the other way.
  const preflightOriginHosts = new Set<string>();
  const pendingPreflightHosts = new Map<number, string>();
  const filter = { urls: REMOTE_REQUEST_URL_PATTERNS };
  session.webRequest.onBeforeSendHeaders(filter, (details, callback) => {
    if (isCorsPreflight(details)) {
      const host = governedRemoteUrl(policy, details)?.host;
      if (host !== undefined) pendingPreflightHosts.set(details.id, host);
    }
    const requestHeaders = stripDesktopOriginHeaders(policy, details, preflightOriginHosts);
    callback(requestHeaders === undefined ? {} : { requestHeaders });
  });
  session.webRequest.onCompleted(filter, (details) => {
    const host = pendingPreflightHosts.get(details.id);
    if (host === undefined) return;
    pendingPreflightHosts.delete(details.id);
    if (details.statusCode < 400) return;
    if (!preflightOriginHosts.delete(host)) preflightOriginHosts.add(host);
  });
  session.webRequest.onErrorOccurred(filter, (details) => {
    pendingPreflightHosts.delete(details.id);
  });
  return () => {
    session.webRequest.onBeforeSendHeaders(null);
    session.webRequest.onCompleted(null);
    session.webRequest.onErrorOccurred(null);
  };
}
