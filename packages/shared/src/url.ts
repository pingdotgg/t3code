// `URL.parse` and `URL.canParse` are missing before Safari 17/18, and client code ships unpolyfilled.
export function parseUrl(value: string, base?: string): URL | null {
  try {
    return new URL(value, base);
  } catch {
    return null;
  }
}

/**
 * A URL in the form two spellings of one address share: `URL` normalization, no trailing slash on
 * the path. A saved secret goes only to the address it was saved for, by this comparison.
 */
export function urlDestination(url: string): string {
  const parsed = parseUrl(url);
  if (parsed === null) return url;
  parsed.pathname = parsed.pathname.replace(/\/+$/, "");
  return parsed.href;
}

export function isWebUrl(value: string): boolean {
  const protocol = parseUrl(value)?.protocol;
  return protocol === "http:" || protocol === "https:";
}

const OCTET = String.raw`(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)`;
// A last label that starts with a digit can be an IPv4 address in another notation, and `xn--`
// labels have rules of their own.
const PLAIN_AUTHORITY =
  String.raw`(?![^/?#]*xn--)((?:[a-z\d-]+\.)*[a-z][a-z\d-]*|(?:${OCTET}\.){3}${OCTET})` +
  String.raw`(?::([1-9]\d{0,4}))?`;
const PLAIN_HTTP_URL = new RegExp(String.raw`^(https?)://${PLAIN_AUTHORITY}(?:[/?#]|$)`);
// Only characters that `new URL` keeps as they are, and no `.` or `..` path segments.
const PLAIN_SOCKET_URL = new RegExp(
  String.raw`^(wss?)://${PLAIN_AUTHORITY}((?:/(?!\.)[\w.~!$&()*+,;=:@-]*)*)` +
    String.raw`(?:\?([!$-&(-;=?-~]*))?(#[\w.~!$&()*+,;=:@/?%-]*)?$`,
);

const DEFAULT_PORTS: Readonly<Record<string, string>> = {
  http: "80",
  https: "443",
  ws: "80",
  wss: "443",
};

function plainOrigin(scheme: string, hostname: string, port: string | undefined): string | null {
  if (port === undefined || port === DEFAULT_PORTS[scheme]) return `${scheme}://${hostname}`;
  return Number(port) > 65_535 ? null : `${scheme}://${hostname}:${port}`;
}

/**
 * The host and origin of an ordinary http(s) address, equal to what `new URL` gives. Null for every
 * other value, valid or not, which then needs `new URL`. That is a JavaScript polyfill on a phone
 * and takes about 50 times longer, which shows when many environments connect at once.
 */
export function readPlainHttpUrl(
  value: string,
): { readonly hostname: string; readonly origin: string } | null {
  const match = PLAIN_HTTP_URL.exec(value);
  if (match === null) return null;
  const [, scheme, hostname, port] = match as unknown as [string, string, string, string?];
  const origin = plainOrigin(scheme, hostname, port);
  return origin === null ? null : { hostname, origin };
}

/** What a form-encoded query leaves as it is. */
const PLAIN_QUERY_TEXT = /^[\w*.-]*$/;

const encodeQueryText = (text: string) =>
  PLAIN_QUERY_TEXT.test(text)
    ? text
    : encodeURIComponent(text)
        .replaceAll("%20", "+")
        .replace(/[!'()~]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);

const decodeQueryText = (text: string) =>
  PLAIN_QUERY_TEXT.test(text) ? text : decodeURIComponent(text.replaceAll("+", " "));

function setQueryParams(
  query: string | undefined,
  params: Readonly<Record<string, string | undefined>>,
): string {
  // Without a change `new URL` does not encode the query again.
  if (Object.keys(params).length === 0) return query === undefined ? "" : `?${query}`;
  const entries = (query ?? "")
    .split("&")
    .filter((entry) => entry !== "")
    .map((entry): readonly [string, string] => {
      const separator = entry.indexOf("=");
      return separator === -1
        ? [decodeQueryText(entry), ""]
        : [decodeQueryText(entry.slice(0, separator)), decodeQueryText(entry.slice(separator + 1))];
    });
  const left = new Map(Object.entries(params));
  const next: Array<string> = [];
  const add = (name: string, value: string) =>
    next.push(`${encodeQueryText(name)}=${encodeQueryText(value)}`);
  for (const [name, value] of entries) {
    if (!Object.hasOwn(params, name)) {
      add(name, value);
      continue;
    }
    // The first one keeps its place, and later ones with its name go.
    const replacement = left.get(name);
    left.delete(name);
    if (replacement !== undefined) add(name, replacement);
  }
  for (const [name, value] of left) if (value !== undefined) add(name, value);
  return next.length === 0 ? "" : `?${next.join("&")}`;
}

/**
 * The address after `searchParams.set` for each of `params`, or `delete` for an undefined one,
 * exactly as `new URL` writes it. An ordinary ws(s) address does not go through `new URL`, for the
 * reason `readPlainHttpUrl` gives.
 */
export function withSearchParams(
  url: string,
  params: Readonly<Record<string, string | undefined>>,
): string {
  const match = PLAIN_SOCKET_URL.exec(url);
  if (match !== null) {
    const [, scheme, hostname, port, path, query, hash] = match as unknown as [
      string,
      string,
      string,
      string | undefined,
      string,
      string | undefined,
      string | undefined,
    ];
    const origin = plainOrigin(scheme, hostname, port);
    if (origin !== null) {
      try {
        return `${origin}${path || "/"}${setQueryParams(query, params)}${hash ?? ""}`;
      } catch {
        // A malformed escape or half a surrogate pair, which `new URL` replaces.
      }
    }
  }
  const parsed = new URL(url);
  for (const [name, value] of Object.entries(params)) {
    if (value === undefined) parsed.searchParams.delete(name);
    else parsed.searchParams.set(name, value);
  }
  return parsed.toString();
}
