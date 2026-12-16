/**
 * Validation for the public base URL a host is reached at. Shared by the server, the CLI and
 * the settings UI so each rejects the same inputs.
 */
export type PublicUrlResult =
  | { readonly ok: true; readonly url: string; readonly insecure: boolean }
  | { readonly ok: false; readonly reason: string };

/**
 * An absolute http(s) origin: no path prefix, query, fragment or credentials. Trailing slashes
 * are dropped. `insecure` is true for `http://`, whose credentials travel unencrypted.
 */
export function normalizePublicUrl(value: string): PublicUrlResult {
  const trimmed = value.trim();
  if (trimmed === "")
    return { ok: false, reason: "Enter a URL such as https://hooks.example.com." };
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return { ok: false, reason: "Enter an absolute URL such as https://hooks.example.com." };
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    return { ok: false, reason: "The URL must start with https:// or http://." };
  }
  if (url.username !== "" || url.password !== "") {
    return { ok: false, reason: "The URL must not contain a user name or password." };
  }
  if (url.search !== "" || url.hash !== "") {
    return { ok: false, reason: "The URL must not contain a query or fragment." };
  }
  if (!/^\/*$/u.test(url.pathname)) {
    return { ok: false, reason: "Path prefixes are not supported; use the bare origin." };
  }
  return { ok: true, url: url.origin, insecure: url.protocol === "http:" };
}
