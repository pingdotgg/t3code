// Accident prevention, not a boundary: hosts here are where an agent's click, script or
// screenshot is most likely to touch mail, money or credentials in a signed-in profile.
const BUILT_IN_SENSITIVE_HOSTS = [
  "gmail.com",
  "mail.google.com",
  "accounts.google.com",
  "pay.google.com",
  "myaccount.google.com",
  "outlook.com",
  "hotmail.com",
  "live.com",
  "office.com",
  "outlook.live.com",
  "outlook.office.com",
  "outlook.office365.com",
  "login.live.com",
  "login.microsoftonline.com",
  "account.microsoft.com",
  "account.live.com",
  "mail.yahoo.com",
  "login.yahoo.com",
  "proton.me",
  "protonmail.com",
  "fastmail.com",
  "icloud.com",
  "appleid.apple.com",
  "account.apple.com",
  "paypal.com",
  "venmo.com",
  "wise.com",
  "revolut.com",
  "payoneer.com",
  "dashboard.stripe.com",
  "checkout.stripe.com",
  "binance.com",
  "coinbase.com",
] as const;

const SENSITIVE_FIRST_LABELS = new Set<string>([
  "mail",
  "webmail",
  "login",
  "signin",
  "auth",
  "accounts",
  "account",
  "sso",
  "checkout",
  "pay",
  "payment",
  "payments",
  "billing",
  "bank",
  "banking",
  "wallet",
]);

const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;

// Reserved and loopback dev names: `auth.myapp.localhost` is someone's dev server, not a bank.
const DEV_HOST_SUFFIXES = [
  "localhost",
  "test",
  "local",
  "internal",
  "invalid",
  "example",
  "lan",
  "home.arpa",
  "localtest.me",
] as const;

function normalizeHost(host: string): string {
  return host.toLowerCase().replace(/\.+$/, "");
}

function hostMatches(host: string, entry: string): boolean {
  return host === entry || host.endsWith(`.${entry}`);
}

/** Host of an http(s) or blob:http(s) URL, or undefined for anything else (about:, file:, data:). */
function webHostOf(url: string | null | undefined): string | undefined {
  if (url === null || url === undefined) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(url);
    // A blob URL belongs to the page that created it; its address embeds that origin.
    if (parsed.protocol === "blob:") parsed = new URL(parsed.pathname);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
  const host = normalizeHost(parsed.hostname);
  return host.length > 0 ? host : undefined;
}

/**
 * Normalizes one user list entry to a bare host. Accepts a host, `*.host`, or a pasted URL.
 * Returns undefined when nothing usable remains.
 */
export function normalizeSensitiveOriginEntry(raw: string): string | undefined {
  const trimmed = raw.trim().replace(/^\*\./, "");
  if (trimmed.length === 0) return undefined;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  return webHostOf(withScheme);
}

export interface SensitiveOriginMatch {
  readonly host: string;
  readonly matched: string;
  readonly source: "built-in" | "user";
}

export function matchSensitiveOrigin(
  url: string | null | undefined,
  userEntries: ReadonlyArray<string>,
): SensitiveOriginMatch | undefined {
  const host = webHostOf(url);
  if (host === undefined) return undefined;

  for (const raw of userEntries) {
    const entry = normalizeSensitiveOriginEntry(raw);
    if (entry !== undefined && hostMatches(host, entry)) {
      return { host, matched: entry, source: "user" };
    }
  }

  for (const entry of BUILT_IN_SENSITIVE_HOSTS) {
    if (hostMatches(host, entry)) return { host, matched: entry, source: "built-in" };
  }

  const labels = host.split(".");
  const isIpLiteral = IPV4_RE.test(host) || host.startsWith("[");
  const isDevHost = DEV_HOST_SUFFIXES.some((suffix) => hostMatches(host, suffix));
  if (!isIpLiteral && !isDevHost && labels.length >= 3 && SENSITIVE_FIRST_LABELS.has(labels[0]!)) {
    return { host, matched: `${labels[0]}.*`, source: "built-in" };
  }
  return undefined;
}
