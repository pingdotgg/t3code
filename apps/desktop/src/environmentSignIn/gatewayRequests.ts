// A gateway route's sign-in lives in its own browser profile. The app window's requests to that
// host stay on the window's network stack and take the profile's cookies on the way out; what
// the gateway sets on the way back goes into the profile, never the window's own cookie store.

/** The cookie a profile holds, as much of it as a request needs. */
export interface GatewayCookie {
  readonly name: string;
  readonly value: string;
}

/** A `Set-Cookie` line as its profile stores it. `expirationDate` is in seconds. */
export interface GatewaySetCookie {
  readonly url: string;
  readonly name: string;
  readonly value: string;
  readonly domain?: string;
  readonly path: string;
  readonly secure: boolean;
  readonly httpOnly: boolean;
  readonly sameSite?: "strict" | "lax" | "no_restriction";
  readonly expirationDate?: number;
  /** The gateway is deleting it: an expiry in the past, or a lifetime of zero. */
  readonly expired: boolean;
}

/** Sockets carry the cookies of the HTTPS address they upgrade from. */
export function gatewayHttpUrl(url: string): URL | null {
  const parsed = URL.parse(url);
  if (parsed === null) return null;
  if (parsed.protocol === "wss:") parsed.protocol = "https:";
  return parsed.protocol === "https:" ? parsed : null;
}

export function gatewayCookieHeader(cookies: ReadonlyArray<GatewayCookie>): string | undefined {
  return cookies.length === 0
    ? undefined
    : cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join("; ");
}

const domainMatches = (host: string, domain: string) =>
  host === domain || host.endsWith(`.${domain}`);

const defaultCookiePath = (pathname: string) => {
  const end = pathname.lastIndexOf("/");
  return end <= 0 ? "/" : pathname.slice(0, end);
};

/**
 * Reads one `Set-Cookie` line from a response to `requestUrl`. Null for a line with no name, or
 * one that names a domain the response's host is not under: a gateway sets cookies for itself.
 */
export function parseGatewaySetCookie(
  line: string,
  requestUrl: URL,
  nowMs: number,
): GatewaySetCookie | null {
  const [pair = "", ...attributes] = line.split(";");
  const separator = pair.indexOf("=");
  const name = (separator === -1 ? "" : pair.slice(0, separator)).trim();
  if (name === "") return null;
  const value = pair.slice(separator + 1).trim();

  const host = requestUrl.hostname.toLowerCase();
  let domain: string | undefined;
  let path = defaultCookiePath(requestUrl.pathname);
  let secure = false;
  let httpOnly = false;
  let sameSite: GatewaySetCookie["sameSite"];
  let expiresMs: number | undefined;
  let maxAgeSeconds: number | undefined;
  for (const attribute of attributes) {
    const at = attribute.indexOf("=");
    const key = (at === -1 ? attribute : attribute.slice(0, at)).trim().toLowerCase();
    const text = at === -1 ? "" : attribute.slice(at + 1).trim();
    if (key === "domain" && text !== "") {
      domain = text.replace(/^\./, "").toLowerCase();
    } else if (key === "path" && text.startsWith("/")) {
      path = text;
    } else if (key === "secure") {
      secure = true;
    } else if (key === "httponly") {
      httpOnly = true;
    } else if (key === "samesite") {
      const policy = text.toLowerCase();
      sameSite =
        policy === "strict"
          ? "strict"
          : policy === "lax"
            ? "lax"
            : policy === "none"
              ? "no_restriction"
              : undefined;
    } else if (key === "expires") {
      const parsed = Date.parse(text);
      if (!Number.isNaN(parsed)) expiresMs = parsed;
    } else if (key === "max-age" && /^-?\d+$/.test(text)) {
      maxAgeSeconds = Number(text);
    }
  }
  if (domain !== undefined && !domainMatches(host, domain)) return null;

  // Max-Age wins over Expires when a line carries both.
  const expiresAtMs = maxAgeSeconds === undefined ? expiresMs : nowMs + maxAgeSeconds * 1_000;
  return {
    url: `https://${domain ?? host}${path}`,
    name,
    value,
    ...(domain === undefined ? {} : { domain }),
    path,
    secure,
    httpOnly,
    ...(sameSite === undefined ? {} : { sameSite }),
    ...(expiresAtMs === undefined ? {} : { expirationDate: expiresAtMs / 1_000 }),
    expired: expiresAtMs !== undefined && expiresAtMs <= nowMs,
  };
}

/** What a CORS preflight asked for, kept from the request until its response arrives. */
export interface GatewayPreflight {
  readonly method: string;
  readonly headers: string | undefined;
}

export function gatewayPreflightOf(
  method: string,
  requestHeaders: Readonly<Record<string, string>>,
): GatewayPreflight | undefined {
  if (method !== "OPTIONS") return undefined;
  let asked: string | undefined;
  let headers: string | undefined;
  for (const [name, value] of Object.entries(requestHeaders)) {
    const lower = name.toLowerCase();
    if (lower === "access-control-request-method") asked = value;
    if (lower === "access-control-request-headers") headers = value;
  }
  return asked === undefined ? undefined : { method: asked, headers };
}

export interface GatewayResponseRewrite {
  readonly setCookies: ReadonlyArray<string>;
  readonly responseHeaders: Record<string, Array<string>>;
  readonly statusLine?: string;
}

/**
 * Rewrites a response from a gateway route's host before the app window sees it: its cookies
 * come out for the profile, and a gateway's own answer stays readable. See the cases below.
 */
export function rewriteGatewayResponse(input: {
  readonly statusCode: number;
  readonly responseHeaders: Readonly<Record<string, ReadonlyArray<string>>>;
  readonly preflight: GatewayPreflight | undefined;
}): GatewayResponseRewrite {
  const setCookies: Array<string> = [];
  const responseHeaders: Record<string, Array<string>> = {};
  let allowsOrigin = false;
  for (const [name, values] of Object.entries(input.responseHeaders)) {
    const lower = name.toLowerCase();
    if (lower === "set-cookie") {
      setCookies.push(...values);
      continue;
    }
    if (lower === "access-control-allow-origin") allowsOrigin = true;
    responseHeaders[name] = [...values];
  }
  const answered = input.statusCode >= 200 && input.statusCode < 300;
  // A gateway that wants its sign-in answers a preflight with a redirect, which a browser
  // reports as a network failure. Letting the preflight through sends the request itself,
  // which comes back as that redirect: the app reads it as "sign in again".
  if (input.preflight !== undefined && !answered) {
    return {
      setCookies,
      statusLine: "HTTP/1.1 204 No Content",
      responseHeaders: {
        "access-control-allow-origin": ["*"],
        "access-control-allow-methods": [input.preflight.method],
        ...(input.preflight.headers === undefined
          ? {}
          : { "access-control-allow-headers": [input.preflight.headers] }),
        // Never cached: the next preflight may reach the host, which answers for itself.
        "access-control-max-age": ["0"],
      },
    };
  }
  // A gateway's own refusal carries no CORS header, which would hide its status the same way.
  if (!allowsOrigin) responseHeaders["access-control-allow-origin"] = ["*"];
  return { setCookies, responseHeaders };
}
