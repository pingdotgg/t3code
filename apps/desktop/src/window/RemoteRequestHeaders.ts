import * as NetAddress from "effect/net/NetAddress";
import * as Result from "effect/Result";
import type * as Electron from "electron";

// `*://` matches only http and https, so WebSocket schemes are listed separately.
const REMOTE_REQUEST_URL_PATTERNS = ["http://*/*", "https://*/*", "ws://*/*", "wss://*/*"];

export interface MainWindowRequestHeaderPolicy {
  readonly desktopOrigin: string;
  readonly mainWebContentsId: number;
  readonly clerkFrontendApiHostname?: string | undefined;
  readonly clerkAllowedOrigin: string;
  readonly devServerOrigin?: string | undefined;
  readonly isDevelopment: boolean;
}

export interface MainWindowResponseHeaderDetails {
  readonly url: string;
  readonly webContentsId?: number | undefined;
  readonly responseHeaders?: Record<string, string[]> | undefined;
}

export interface MainWindowRequestHeaderDetails {
  readonly url: string;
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

function isClerkFrontendApi(policy: MainWindowRequestHeaderPolicy, url: URL): boolean {
  return (
    policy.clerkFrontendApiHostname !== undefined &&
    normalizeHostname(url.hostname) === normalizeHostname(policy.clerkFrontendApiHostname)
  );
}

function shouldPreserveOriginHeader(policy: MainWindowRequestHeaderPolicy, url: URL): boolean {
  const hostname = normalizeHostname(url.hostname);
  if (!policy.isDevelopment) return false;
  if (policy.devServerOrigin !== undefined && toHttpOrigin(url) === policy.devServerOrigin) {
    return true;
  }
  return isLoopbackHostname(hostname);
}

/**
 * Strips Electron's synthetic `Origin` (`gt3code://app`) and `Sec-Fetch-*` headers on outbound
 * main-window requests so origin-checking reverse proxies treat Desktop like native T3 clients.
 * Clerk requests instead carry the origin its instance allows.
 */
export function stripDesktopOriginHeaders(
  policy: MainWindowRequestHeaderPolicy,
  details: MainWindowRequestHeaderDetails,
): Record<string, string> | undefined {
  if (details.webContentsId !== policy.mainWebContentsId) return undefined;
  if (isSubframe(details)) return undefined;
  if (!hasExactDesktopOriginHeader(details.requestHeaders, policy.desktopOrigin)) {
    return undefined;
  }

  const parsedUrl = URL.parse(details.url);
  if (parsedUrl === null || shouldPreserveOriginHeader(policy, parsedUrl)) {
    return undefined;
  }
  if (isClerkFrontendApi(policy, parsedUrl)) {
    return Object.fromEntries(
      Object.entries(details.requestHeaders).map(([name, value]) => [
        name,
        name.toLowerCase() === "origin" ? policy.clerkAllowedOrigin : value,
      ]),
    );
  }

  const nextHeaders: Record<string, string> = {};
  for (const [name, value] of Object.entries(details.requestHeaders)) {
    const lowerName = name.toLowerCase();
    if (lowerName === "origin" || lowerName.startsWith("sec-fetch-")) continue;
    nextHeaders[name] = value;
  }
  return nextHeaders;
}

/** Answers Clerk's CORS grant for the allowed origin back to the real desktop origin. */
export function restoreClerkAllowOriginHeader(
  policy: MainWindowRequestHeaderPolicy,
  details: MainWindowResponseHeaderDetails,
): Record<string, string[]> | undefined {
  if (details.webContentsId !== policy.mainWebContentsId) return undefined;
  const parsedUrl = URL.parse(details.url);
  if (parsedUrl === null || !isClerkFrontendApi(policy, parsedUrl)) return undefined;
  const headers = details.responseHeaders ?? {};
  const name = Object.keys(headers).find(
    (key) => key.toLowerCase() === "access-control-allow-origin",
  );
  if (name === undefined || headers[name]?.[0] !== policy.clerkAllowedOrigin) return undefined;
  return { ...headers, [name]: [policy.desktopOrigin] };
}

export function installMainWindowRemoteRequestHeaderPolicy(
  session: Pick<Electron.Session, "webRequest">,
  policy: MainWindowRequestHeaderPolicy,
): () => void {
  session.webRequest.onBeforeSendHeaders(
    { urls: REMOTE_REQUEST_URL_PATTERNS },
    (details, callback) => {
      const requestHeaders = stripDesktopOriginHeaders(policy, details);
      callback(requestHeaders === undefined ? {} : { requestHeaders });
    },
  );
  if (policy.clerkFrontendApiHostname !== undefined) {
    session.webRequest.onHeadersReceived(
      { urls: [`https://${policy.clerkFrontendApiHostname}/*`] },
      (details, callback) => {
        const responseHeaders = restoreClerkAllowOriginHeader(policy, details);
        callback(responseHeaders === undefined ? {} : { responseHeaders });
      },
    );
  }
  return () => {
    session.webRequest.onBeforeSendHeaders(null);
    session.webRequest.onHeadersReceived(null);
  };
}
