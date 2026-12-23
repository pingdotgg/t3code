import type { BrowserSearchEngine } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { isLocalLoopbackHost, isWildcardHost, normalizeHostname } from "./hostClassification.ts";

const TAB_ID_PREFIX = "tab_";
let nextPreviewTabSequence = 0;

export function previewPdfAssetUrl(rawUrl: string, httpBaseUrl: string | null): string | null {
  if (httpBaseUrl === null) return null;
  try {
    const url = new URL(rawUrl);
    const baseUrl = new URL(httpBaseUrl);
    if (
      (url.protocol !== "http:" && url.protocol !== "https:") ||
      !url.pathname.startsWith("/api/assets/") ||
      !/\.pdf$/i.test(url.pathname)
    ) {
      return null;
    }
    // Any site can serve a page at this path; one the client embedded would run in the user's
    // own browser instead of the preview's. Only this environment's assets are loaded here.
    if (
      url.origin !== baseUrl.origin &&
      !isLocalLoopbackHost(url.hostname) &&
      url.hostname !== "0.0.0.0"
    ) {
      return null;
    }
    // The browser may run on the host's loopback address. Fetch signed bytes
    // through this client's environment connection, including remote routes.
    return new URL(`${url.pathname}${url.search}${url.hash}`, baseUrl).href;
  } catch {
    return null;
  }
}

export function newPreviewTabId(): string {
  nextPreviewTabSequence += 1;
  return `${TAB_ID_PREFIX}${nextPreviewTabSequence.toString(36)}`;
}

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["localhost", "127.0.0.1", "0.0.0.0", "::1"]);

export const LSOF_LOCAL_HOST_TOKENS: ReadonlySet<string> = new Set([
  ...LOOPBACK_HOSTS,
  "*",
  "[::]",
  "[::1]",
]);

const LOOPBACK_PREFIX_PATTERN = /^(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\])(?::|\/|$)/i;

export function isLoopbackHost(host: string): boolean {
  if (LOOPBACK_HOSTS.has(host)) return true;
  if (host === "[::1]") return true;
  return false;
}

export class PreviewUrlNormalizationError extends Schema.TaggedError<PreviewUrlNormalizationError>()(
  "PreviewUrlNormalizationError",
  {
    inputLength: Schema.Number,
    reason: Schema.Literals(["empty", "parse", "unsupported-protocol"]),
    protocol: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    const protocol = this.protocol === undefined ? "" : `: ${this.protocol}`;
    return `Invalid preview URL (${this.reason}${protocol}; input length ${this.inputLength}). Use an http(s) URL or a schemeless host such as localhost:5173. With preview_open, omit url when creating a new tab to open a blank tab.`;
  }
}

export const isPreviewUrlNormalizationError = Schema.is(PreviewUrlNormalizationError);

function previewUrlProtocol(rawUrl: string): string | undefined {
  return /^([A-Za-z][A-Za-z\d+.-]*):/.exec(rawUrl)?.[1]?.toLowerCase().concat(":");
}

const LOCALHOST_NAME = String.raw`(?:[a-z\d](?:[a-z\d-]*[a-z\d])?\.)*localhost\.?`;
const LOCALHOST_NAME_PATTERN = new RegExp(`^${LOCALHOST_NAME}$`, "i");
const ADDRESS_HOST_PATTERN = new RegExp(
  String.raw`^(?:${LOCALHOST_NAME}|\d{1,3}(?:\.\d{1,3}){3}|\[[\da-f:.]+\])$`,
  "i",
);
// user@domain and nothing else: no password, port, path or backslash, and a last label that starts
// with a letter, so an IPv4 form such as alice@127.1 stays an address.
const BARE_EMAIL_PATTERN = /^[^\s@:/?#\\]+@(?:[^\s@:/?#\\.]+\.)+\p{L}[^\s@:/?#\\.]*\.?$/u;
const BARE_HOST_PORT_PATTERN = /^[^/?#:@]+:\d+(?:[/?#]|$)/;
const URL_SCHEME_WITH_AUTHORITY_PATTERN = /^(?:[a-z][a-z\d+.-]*:\/\/|https?:\/)/i;
const PROTOCOL_RELATIVE_AUTHORITY_PATTERN = /^\/\/[^/?#\\\s]/;
const KNOWN_NON_WEB_SCHEMES: ReadonlySet<string> = new Set([
  "about:",
  "blob:",
  "chrome:",
  "data:",
  "file:",
  "ftp:",
  "javascript:",
  "mailto:",
  "sms:",
  "ssh:",
  "tel:",
  "view-source:",
  "ws:",
  "wss:",
]);

/** Address bar search URL templates; `%s` is replaced with the encoded query. */
const BROWSER_SEARCH_URL_TEMPLATES = {
  duckduckgo: "https://duckduckgo.com/?q=%s",
  google: "https://www.google.com/search?q=%s",
  bing: "https://www.bing.com/search?q=%s",
  brave: "https://search.brave.com/search?q=%s",
  kagi: "https://kagi.com/search?q=%s",
  ecosia: "https://www.ecosia.org/search?q=%s",
} satisfies Record<Exclude<BrowserSearchEngine, "custom">, string>;

function fillSearchUrlTemplate(template: string, query: string): string {
  return template.replaceAll("%s", encodeURIComponent(query));
}

/**
 * Whether a custom search URL is an http(s) URL with `%s` where the query goes.
 * `%s` in the host or credentials is rejected: the query would never reach a
 * search page, and a query with spaces would make the host unreachable.
 */
export function isValidSearchUrlTemplate(template: string): boolean {
  if (!template.includes("%s")) return false;
  try {
    // Two queries land on different authorities only when `%s` sits before the path.
    const authority = (url: URL) => `${url.username}:${url.password}@${url.host}`;
    const url = new URL(fillSearchUrlTemplate(template, "a"));
    const other = new URL(fillSearchUrlTemplate(template, "b"));
    return (
      (url.protocol === "http:" || url.protocol === "https:") && authority(url) === authority(other)
    );
  } catch {
    return false;
  }
}

/**
 * The search URL template for the chosen engine. An unusable custom template
 * falls back to DuckDuckGo so a query typed in the address bar always searches.
 */
export function resolveSearchUrlTemplate(settings: {
  readonly browserSearchEngine: BrowserSearchEngine;
  readonly browserCustomSearchUrl: string;
}): string {
  if (settings.browserSearchEngine !== "custom") {
    return BROWSER_SEARCH_URL_TEMPLATES[settings.browserSearchEngine];
  }
  const custom = settings.browserCustomSearchUrl.trim();
  return isValidSearchUrlTemplate(custom) ? custom : BROWSER_SEARCH_URL_TEMPLATES.duckduckgo;
}

export function resolveAddressBarInput(
  rawInput: string,
  searchUrlTemplate: string = BROWSER_SEARCH_URL_TEMPLATES.duckduckgo,
): string {
  const trimmed = rawInput.trim();
  if (URL_SCHEME_WITH_AUTHORITY_PATTERN.test(trimmed) || trimmed.length === 0)
    return normalizePreviewUrl(trimmed);
  const protocolRelative = PROTOCOL_RELATIVE_AUTHORITY_PATTERN.test(trimmed);
  const address = protocolRelative ? trimmed.slice(2) : trimmed;
  if (/\s/.test(address)) {
    // Text with spaces is a search unless it starts with localhost (or a .localhost subdomain) or
    // an IP address and a port, then a path, query or fragment. The port is optional for localhost
    // names, but a bare IP is not enough ("10.0.0.0/8 vs 172.16.0.0/12"), nor a port ("16:9/4:3 ratio").
    const [, host, port] = /^([^/?#:@]+|\[[^/?#@]+\])(:\d+)?[/?#]/.exec(address) ?? [];
    const hostPattern = port === undefined ? LOCALHOST_NAME_PATTERN : ADDRESS_HOST_PATTERN;
    if (host !== undefined && hostPattern.test(host)) {
      try {
        return normalizePreviewUrl(trimmed);
      } catch {}
    }
  } else {
    // Reject explicit schemes before URL normalization can misread mailto as bare-host credentials.
    const protocol = previewUrlProtocol(trimmed);
    if (
      protocol !== undefined &&
      (KNOWN_NON_WEB_SCHEMES.has(protocol) || !BARE_HOST_PORT_PATTERN.test(trimmed))
    ) {
      if (protocol === "http:" || protocol === "https:") return normalizePreviewUrl(trimmed);
      if (KNOWN_NON_WEB_SCHEMES.has(protocol)) {
        throw new PreviewUrlNormalizationError({
          inputLength: rawInput.length,
          reason: "unsupported-protocol",
          protocol,
        });
      }
      // An unknown prefix such as "std::vector" or "re:invent" is text, not a scheme.
      return fillSearchUrlTemplate(searchUrlTemplate, trimmed);
    }
    if (!protocolRelative && BARE_EMAIL_PATTERN.test(address)) {
      let loopback = false;
      try {
        loopback = isLoopbackHostname(new URL(`https://${address}`).hostname);
      } catch {}
      if (!loopback) return fillSearchUrlTemplate(searchUrlTemplate, trimmed);
    }
    const authority = address.split(/[/?#]/, 1)[0] ?? "";
    const host = authority.replace(/^[^@]*@/, "").replace(/:\d+$/, "");
    const hasPort = host.length < authority.replace(/^[^@]*@/, "").length;
    if (hasPort || ADDRESS_HOST_PATTERN.test(host) || /^[^.]+(?:\.[^.]+)+\.?$/.test(host)) {
      try {
        return normalizePreviewUrl(trimmed);
      } catch {}
    }
  }
  return fillSearchUrlTemplate(searchUrlTemplate, trimmed);
}

// RFC 6761 keeps every *.localhost name on loopback, and Chromium resolves them there.
function isLoopbackHostname(hostname: string): boolean {
  return (
    isLocalLoopbackHost(hostname) ||
    isWildcardHost(hostname) ||
    normalizeHostname(hostname).endsWith(".localhost")
  );
}

export function normalizePreviewUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) {
    throw new PreviewUrlNormalizationError({ inputLength: rawUrl.length, reason: "empty" });
  }
  const explicitProtocol = previewUrlProtocol(trimmed);
  if (explicitProtocol !== undefined && KNOWN_NON_WEB_SCHEMES.has(explicitProtocol)) {
    throw new PreviewUrlNormalizationError({
      inputLength: rawUrl.length,
      reason: "unsupported-protocol",
      protocol: explicitProtocol,
    });
  }
  const useHttp = LOOPBACK_PREFIX_PATTERN.test(trimmed);
  const hasExplicitScheme =
    URL_SCHEME_WITH_AUTHORITY_PATTERN.test(trimmed) ||
    ((explicitProtocol === "http:" || explicitProtocol === "https:") &&
      !BARE_HOST_PORT_PATTERN.test(trimmed));
  const candidate = hasExplicitScheme ? trimmed : `${useHttp ? "http" : "https"}://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch (cause) {
    throw new PreviewUrlNormalizationError({
      inputLength: rawUrl.length,
      reason: "parse",
      protocol: previewUrlProtocol(candidate),
      cause,
    });
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new PreviewUrlNormalizationError({
      inputLength: rawUrl.length,
      reason: "unsupported-protocol",
      protocol: parsed.protocol,
    });
  }
  const loopback = isLoopbackHostname(parsed.hostname);
  // Re-parse rather than swap the protocol so an explicit :443 survives as a non-default HTTP port.
  if (!hasExplicitScheme && !useHttp && loopback) {
    return new URL(`http://${trimmed}`).href;
  }
  return parsed.href;
}

// Linux/headless Chromium needs commands for Cmd editing shortcuts and Ctrl copy/cut.
export const previewEditingCommand = (key: string, modifiers: number) => {
  const ctrl = 2;
  const meta = 4;
  const shift = 8;
  const lower = key.toLowerCase();
  if (modifiers === (meta | shift) && lower === "z") return { commands: ["redo"] };
  if (modifiers !== ctrl && modifiers !== meta) return null;
  if (lower === "c") return { commands: ["copy"] };
  if (lower === "x") return { commands: ["cut"] };
  if (modifiers === meta && lower === "a") return { commands: ["selectAll"] };
  if (modifiers === meta && lower === "z") return { commands: ["undo"] };
  return null;
};

const EDITABLE_AT_POINT_SCRIPT = `(x, y) => {
  let element = document.elementFromPoint(x, y);
  while (element && element.shadowRoot) {
    const inner = element.shadowRoot.elementFromPoint(x, y);
    if (!inner || inner === element) break;
    element = inner;
  }
  if (element && element.tagName === "LABEL" && element.control) element = element.control;
  if (!element) return false;
  if (element.tagName === "IFRAME" || element.tagName === "FRAME") return true;
  if (element.isContentEditable) return true;
  if (element.tagName === "TEXTAREA") return !element.disabled && !element.readOnly;
  if (element.tagName !== "INPUT") return false;
  const nonText = ["button", "checkbox", "color", "file", "hidden", "image", "radio", "range", "reset", "submit"];
  return !nonText.includes(element.type) && !element.disabled && !element.readOnly;
}`;

export const previewEditableAtPoint = (x: number, y: number) =>
  `(${EDITABLE_AT_POINT_SCRIPT})(${x}, ${y})`;
