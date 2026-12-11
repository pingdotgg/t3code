// Security guardrails enforced inside the extension (never trusting remote servers).

const HARD_BLOCKED_HOSTS = new Set([
  "app.t3.codes",
  "accounts.t3.codes",
  "chromewebstore.google.com",
  "chrome.google.com",
]);

export const isLoopbackHost = (hostname: string): boolean => {
  const lower = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/g, "");
  return (
    lower === "localhost" ||
    /^127(?:\.\d{1,3}){3}$/.test(lower) ||
    /^::ffff:(?:127(?:\.\d{1,3}){3}|7f[0-9a-f]{2}:[0-9a-f]{1,4})$/.test(lower) ||
    lower === "::1" ||
    lower === "::" ||
    lower === "0.0.0.0" ||
    lower === "::ffff:0:0" ||
    lower.endsWith(".localhost")
  );
};

export const isPrivateOrLinkLocalIp = (hostname: string): boolean => {
  const lower = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  if (isLoopbackHost(lower)) return true;
  if (/^0\.\d+\.\d+\.\d+$/.test(lower)) return true;
  if (/^10\.\d+\.\d+\.\d+$/.test(lower)) return true;
  const m100 = /^100\.(\d+)\.\d+\.\d+$/.exec(lower);
  if (m100 && Number(m100[1]) >= 64 && Number(m100[1]) <= 127) return true;
  if (/^192\.168\.\d+\.\d+$/.test(lower)) return true;
  if (/^169\.254\.\d+\.\d+$/.test(lower)) return true;
  const m172 = /^172\.(\d+)\.\d+\.\d+$/.exec(lower);
  if (m172 && Number(m172[1]) >= 16 && Number(m172[1]) <= 31) return true;
  // IPv4-mapped IPv6 normalized to hex by WHATWG URL (e.g. ::ffff:10.0.0.1 -> ::ffff:a00:1).
  if (
    /^::ffff:(?:a[0-9a-f]{2}|ac1[0-9a-f]|c0a8|a9fe):[0-9a-f]{1,4}$/.test(lower) ||
    /^::ffff:(?:10\.|192\.168\.|169\.254\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(lower)
  ) {
    return true;
  }
  // IPv6 link-local (fe80::/10) and ULA (fc00::/7) literals only (must contain ':' so domains like fdic.gov are never blocked).
  if (lower.includes(":") && /^(fe[89ab][0-9a-f]|f[cd][0-9a-f]{2}):/i.test(lower)) return true;
  return false;
};

/**
 * Only allow 1-click pairing discovery from app.t3.codes or a tab whose own origin
 * matches one of the pairing bundle's advertised server routes.
 */
export const isTrustedPairingSource = (
  tabUrl: string | undefined,
  routes: ReadonlyArray<string>,
): boolean => {
  if (!tabUrl) return false;
  try {
    const tabOrigin = new URL(tabUrl).origin;
    if (tabOrigin === "https://app.t3.codes") return true;
    for (const route of routes) {
      try {
        if (new URL(route).origin === tabOrigin) return true;
      } catch {
        // ignore invalid route
      }
    }
    return false;
  } catch {
    return false;
  }
};

export const parseNavigableOrigin = (rawUrl: string): { origin: string; url: URL } | null => {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return { origin: parsed.origin, url: parsed };
  } catch {
    return null;
  }
};

export const normalizeInputUrl = (raw: string): string => {
  const trimmed = raw.trim();
  if (trimmed === "about:blank") return trimmed;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) return trimmed;
  let host = trimmed.split("/")[0]?.split(":")[0] ?? "";
  try {
    host = new URL(`http://${trimmed}`).hostname;
  } catch {
    // Keep best-effort host fallback for invalid inputs.
  }
  return `${isLoopbackHost(host) ? "http" : "https"}://${trimmed}`;
};

export const checkHardBlockedUrl = (
  rawUrl: string,
  options: {
    readonly blockedOrigins: ReadonlySet<string>;
    readonly loopbackShared: boolean;
  },
): string | null => {
  if (rawUrl === "about:blank") return null;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return "Invalid URL.";
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return `Only http(s) URLs are allowed in T3 agent tabs.`;
  }
  const host = parsed.hostname.toLowerCase().replace(/\.+$/g, "");
  const normalizedOrigin = `${parsed.protocol}//${host}${parsed.port ? `:${parsed.port}` : ""}`;
  if (
    HARD_BLOCKED_HOSTS.has(host) ||
    options.blockedOrigins.has(parsed.origin) ||
    options.blockedOrigins.has(normalizedOrigin)
  ) {
    return "T3 Code control origins cannot be opened inside a T3 agent tab.";
  }
  if (!options.loopbackShared && isPrivateOrLinkLocalIp(host)) {
    return "This environment does not share loopback/LAN with your browser. Use T3's built-in preview for local dev servers.";
  }
  return null;
};

/**
 * Tab-scoped DNR session rule blocking loopback, RFC1918, Tailscale CGNAT, and link-local
 * destinations for remote environments (`loopbackShared: false`) before any request leaves.
 */
const PRIVATE_HOST_REGEX_FILTER =
  "^https?://(?:(?:[^@/]+@)?(?:localhost|[^/?#]+\\.localhost|0\\.\\d+\\.\\d+\\.\\d+|127\\.\\d+\\.\\d+\\.\\d+|10\\.\\d+\\.\\d+\\.\\d+|100\\.(?:6[4-9]|[7-9]\\d|1[01]\\d|12[0-7])\\.\\d+\\.\\d+|169\\.254\\.\\d+\\.\\d+|192\\.168\\.\\d+\\.\\d+|172\\.(?:1[6-9]|2\\d|3[01])\\.\\d+\\.\\d+|\\[(?:::1?|::ffff:(?:0:0|7f[0-9a-f]{2}:[0-9a-f]{1,4}|a[0-9a-f]{2}:[0-9a-f]{1,4}|ac1[0-9a-f]:[0-9a-f]{1,4}|c0a8:[0-9a-f]{1,4}|a9fe:[0-9a-f]{1,4})|fe[89ab][0-9a-f]:[^\\]]*|f[cd][0-9a-f]{2}:[^\\]]*)\\])(?::\\d+)?)(?:[/?#]|$)";

export const syncTabLoopbackBlockRule = async (
  tabId: number,
  blockLoopback: boolean,
): Promise<void> => {
  if (!chrome.declarativeNetRequest?.updateSessionRules) return;
  const ruleId = 10_000 + tabId;
  try {
    if (!blockLoopback) {
      await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [ruleId] });
      return;
    }
    const blockActionType = chrome.declarativeNetRequest.RuleActionType?.BLOCK ?? "block";
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [ruleId],
      addRules: [
        {
          id: ruleId,
          priority: 1,
          action: { type: blockActionType },
          condition: {
            tabIds: [tabId],
            regexFilter: PRIVATE_HOST_REGEX_FILTER,
            isUrlFilterCaseSensitive: false,
          },
        },
      ],
    });
  } catch {
    // Some browsers (e.g. Firefox without regexFilter or enum support) reject session DNR rules.
  }
};
