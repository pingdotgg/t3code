import * as NetAddress from "effect/net/NetAddress";
import * as Result from "effect/Result";
import type * as Electron from "electron";

import {
  type GatewayPreflight,
  gatewayPreflightOf,
  rewriteGatewayResponse,
} from "../environmentSignIn/gatewayRequests.ts";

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

function isSubframe(details: Pick<MainWindowRequestHeaderDetails, "frame">): boolean {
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

/**
 * Strips Electron's synthetic `Origin` (`t3code://app`) and `Sec-Fetch-*` headers on outbound
 * main-window requests so origin-checking reverse proxies treat Desktop like native T3 clients.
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

  const nextHeaders: Record<string, string> = {};
  for (const [name, value] of Object.entries(details.requestHeaders)) {
    const lowerName = name.toLowerCase();
    if (lowerName === "origin" || lowerName.startsWith("sec-fetch-")) continue;
    nextHeaders[name] = value;
  }
  return nextHeaders;
}

/** What the main window's requests to a gateway route's host need from its sign-in profile. */
export interface MainWindowGatewayRequests {
  readonly owns: (url: string) => boolean;
  readonly cookieHeaderFor: (url: string) => Promise<string | undefined>;
  readonly storeCookies: (url: string, setCookies: ReadonlyArray<string>) => Promise<void>;
}

const isAppRequest = (
  policy: MainWindowRequestHeaderPolicy,
  details: Pick<MainWindowRequestHeaderDetails, "webContentsId" | "frame">,
) => details.webContentsId === policy.mainWebContentsId && !isSubframe(details);

const withCookie = (requestHeaders: Record<string, string>, cookie: string | undefined) => {
  const next: Record<string, string> = {};
  for (const [name, value] of Object.entries(requestHeaders)) {
    if (name.toLowerCase() !== "cookie") next[name] = value;
  }
  return cookie === undefined ? next : { ...next, Cookie: cookie };
};

export function installMainWindowRemoteRequestHeaderPolicy(
  session: Pick<Electron.Session, "webRequest">,
  policy: MainWindowRequestHeaderPolicy,
  gateway?: MainWindowGatewayRequests,
): () => void {
  // A preflight's response does not repeat what it asked for, so it is kept by request id.
  const preflights = new Map<number, GatewayPreflight>();
  session.webRequest.onBeforeSendHeaders(
    { urls: REMOTE_REQUEST_URL_PATTERNS },
    (details, callback) => {
      const stripped = stripDesktopOriginHeaders(policy, details);
      const unchanged = () => callback(stripped === undefined ? {} : { requestHeaders: stripped });
      // Only the app's own frame: a preview tab or a subframe never rides a sign-in profile.
      if (gateway === undefined || !isAppRequest(policy, details) || !gateway.owns(details.url)) {
        return unchanged();
      }
      const preflight = gatewayPreflightOf(details.method, details.requestHeaders);
      if (preflight !== undefined) preflights.set(details.id, preflight);
      gateway
        .cookieHeaderFor(details.url)
        .then(
          (cookie) =>
            callback({ requestHeaders: withCookie(stripped ?? details.requestHeaders, cookie) }),
          unchanged,
        );
    },
  );
  if (gateway === undefined) {
    return () => {
      session.webRequest.onBeforeSendHeaders(null);
    };
  }
  session.webRequest.onHeadersReceived(
    { urls: REMOTE_REQUEST_URL_PATTERNS },
    (details, callback) => {
      const preflight = preflights.get(details.id);
      preflights.delete(details.id);
      if (!isAppRequest(policy, details) || !gateway.owns(details.url)) return callback({});
      const rewritten = rewriteGatewayResponse({
        statusCode: details.statusCode,
        responseHeaders: details.responseHeaders ?? {},
        preflight,
      });
      const respond = () =>
        callback({
          responseHeaders: rewritten.responseHeaders,
          ...(rewritten.statusLine === undefined ? {} : { statusLine: rewritten.statusLine }),
        });
      // Stored before the response is released, so the next request already carries them.
      gateway.storeCookies(details.url, rewritten.setCookies).then(respond, respond);
    },
  );
  session.webRequest.onErrorOccurred({ urls: REMOTE_REQUEST_URL_PATTERNS }, (details) => {
    preflights.delete(details.id);
  });
  return () => {
    session.webRequest.onBeforeSendHeaders(null);
    session.webRequest.onHeadersReceived(null);
    session.webRequest.onErrorOccurred(null);
  };
}
