/**
 * Allow rules for opening custom-scheme links (`myapp://open/thing`) from untrusted chat text.
 * Syntax: `scheme://[host][/path-glob][?*][#*]`; `*` matches any text, a missing host or path
 * matches any, and a query or fragment needs `?*` or `#*`. Credentials are always refused.
 */
/** Schemes the browser engine loads itself, or that run code or read files. Rules cannot name them. */
export const NEVER_OPEN_PROTOCOLS: ReadonlySet<string> = new Set([
  "about:",
  "blob:",
  "chrome:",
  "data:",
  "devtools:",
  "file:",
  "filesystem:",
  "http:",
  "https:",
  "javascript:",
  "vbscript:",
  "view-source:",
]);

/**
 * Handlers that reach other machines, shares or system help. A rule may name them only exactly
 * (host and path, no wildcards), so a typo or a broad rule cannot open arbitrary targets.
 */
const SENSITIVE_PROTOCOLS: ReadonlySet<string> = new Set([
  "afp:",
  "help:",
  "ms-msdt:",
  "nfs:",
  "search-ms:",
  "sftp:",
  "smb:",
  "ssh:",
  "telnet:",
  "vnc:",
  "x-man-page:",
]);

const RULE_PATTERN = /^([a-z][a-z0-9+.-]*):\/\/([^/?#@\s]*)([^?#\s]*)(\?\*)?(#\*)?$/i;

export interface CustomUrlSchemeRule {
  readonly protocol: string;
  /** Lowercase host glob; empty matches any host. */
  readonly host: string;
  /** Path glob; empty matches any path. */
  readonly path: string;
  readonly allowQuery: boolean;
  readonly allowHash: boolean;
}

export type CustomUrlSchemeRuleError = "invalid" | "blocked-scheme" | "needs-exact-rule";

export type ParsedCustomUrlSchemeRule =
  | { readonly ok: true; readonly rule: CustomUrlSchemeRule }
  | { readonly ok: false; readonly error: CustomUrlSchemeRuleError };

export function parseCustomUrlSchemeRule(text: string): ParsedCustomUrlSchemeRule {
  const match = RULE_PATTERN.exec(text.trim().toWellFormed());
  if (match === null) return { ok: false, error: "invalid" };
  const protocol = `${match[1]!.toLowerCase()}:`;
  if (NEVER_OPEN_PROTOCOLS.has(protocol)) return { ok: false, error: "blocked-scheme" };
  // Serialize literal components like URL.host and URL.pathname without resolving dot segments.
  const host = match[2]!.replace(/[^\p{ASCII}]+/gu, encodeURIComponent).toLowerCase();
  const path = match[3]!.replace(/[^\p{ASCII}]|["<>`{}^]/gu, encodeURIComponent);
  if (path !== "" && !path.startsWith("/")) return { ok: false, error: "invalid" };
  const allowQuery = match[4] !== undefined;
  const allowHash = match[5] !== undefined;
  if (
    SENSITIVE_PROTOCOLS.has(protocol) &&
    (host === "" || path === "" || allowQuery || allowHash || `${host}${path}`.includes("*"))
  ) {
    return { ok: false, error: "needs-exact-rule" };
  }
  return { ok: true, rule: { protocol, host, path, allowQuery, allowHash } };
}

// Match literal runs in order without backtracking over untrusted URLs.
function globMatches(glob: string, value: string) {
  if (!glob) return true;
  if (!glob.includes("*")) return glob === value;
  const parts = glob.split("*");
  const prefix = parts[0]!;
  const suffix = parts.at(-1)!;
  if (!value.startsWith(prefix) || !value.endsWith(suffix)) return false;
  let offset = prefix.length;
  for (const part of parts.slice(1, -1)) {
    const index = value.indexOf(part, offset);
    if (index < 0) return false;
    offset = index + part.length;
  }
  return offset <= value.length - suffix.length;
}

const ruleMatches = (rule: CustomUrlSchemeRule, url: URL) =>
  url.protocol === rule.protocol &&
  // `scheme:thing` has no authority part and could not be told apart from a host-less rule.
  url.href.startsWith(`${url.protocol}//`) &&
  url.username === "" &&
  url.password === "" &&
  // URL.search and URL.hash hide empty delimiters. A question mark inside a fragment is data.
  (rule.allowHash || !url.href.includes("#")) &&
  (rule.allowQuery || !/^[^#]*\?/.test(url.href)) &&
  globMatches(rule.host, url.host.toLowerCase()) &&
  globMatches(rule.path, url.pathname);

/** The first valid rule that allows the URL. Invalid rules never match. */
export function findCustomUrlSchemeRule(
  url: URL,
  rules: ReadonlyArray<string>,
): string | undefined {
  if (NEVER_OPEN_PROTOCOLS.has(url.protocol)) return undefined;
  return rules.find((text) => {
    const parsed = parseCustomUrlSchemeRule(text);
    return parsed.ok && ruleMatches(parsed.rule, url);
  });
}

/** Whether a link string is allowed by a rule; for renderers deciding whether to make it clickable. */
export function isCustomUrlSchemeAllowed(rawUrl: string, rules: ReadonlyArray<string>): boolean {
  if (rules.length === 0) return false;
  const url = URL.parse(rawUrl);
  return url !== null && findCustomUrlSchemeRule(url, rules) !== undefined;
}
