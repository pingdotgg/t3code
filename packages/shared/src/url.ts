// `URL.parse` and `URL.canParse` are missing before Safari 17/18, and client code ships unpolyfilled.
export function parseUrl(value: string, base?: string): URL | null {
  try {
    return new URL(value, base);
  } catch {
    return null;
  }
}

export function isWebUrl(value: string): boolean {
  const protocol = parseUrl(value)?.protocol;
  return protocol === "http:" || protocol === "https:";
}

const OCTET = String.raw`(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)`;
// A last label that starts with a digit can be an IPv4 address in another notation, and `xn--`
// labels have rules of their own.
const PLAIN_HTTP_URL = new RegExp(
  String.raw`^(https?)://(?![^/?#]*xn--)((?:[a-z\d-]+\.)*[a-z][a-z\d-]*|(?:${OCTET}\.){3}${OCTET})` +
    String.raw`(?::([1-9]\d{0,4}))?(?:[/?#]|$)`,
);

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
  if (port === undefined || port === (scheme === "https" ? "443" : "80")) {
    return { hostname, origin: `${scheme}://${hostname}` };
  }
  return Number(port) > 65_535 ? null : { hostname, origin: `${scheme}://${hostname}:${port}` };
}
