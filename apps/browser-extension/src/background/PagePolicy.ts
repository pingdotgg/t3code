import {
  isMachineLocalUrlHost,
  isPrivateNetworkHost,
  normalizeHostname,
} from "@t3tools/shared/hostClassification";
import { normalizePreviewUrl } from "@t3tools/shared/preview";

import { LOCAL_NETWORK_SETTING } from "../shared/PopupRpc.ts";
import type { NetRequestRule, WebExtensionApi } from "./WebExtension.ts";

// What an agent may load in the user's browser, decided here and never by the environment.

export const BLANK_PAGE = "about:blank";

/** T3 Code's hosted app. An agent that could drive it could answer its own approval requests. */
export const HOSTED_APP_ORIGIN = "https://app.t3.codes";

export type PageVerdict =
  | { readonly allowed: true; readonly url: string; readonly origin: string | null }
  | { readonly allowed: false; readonly reason: string };

const refuse = (reason: string): PageVerdict => ({ allowed: false, reason });

const isControlPage = (page: URL, controlBaseUrls: ReadonlyArray<string>) =>
  page.origin === HOSTED_APP_ORIGIN ||
  controlBaseUrls.some((baseUrl) => {
    const control = new URL(baseUrl);
    if (control.port !== page.port) return false;
    if (normalizeHostname(control.hostname) === normalizeHostname(page.hostname)) return true;
    // One server has many names: `localhost`, `app.localhost`, `[::1]`, `0.0.0.0`.
    if (isMachineLocalUrlHost(control.hostname) && isMachineLocalUrlHost(page.hostname)) {
      return true;
    }
    // Its addresses on the local network cannot be told from another machine's, so any with its
    // port counts as T3 Code. The default ports say nothing: half the network answers on them.
    return (
      control.port !== "" &&
      isPrivateNetworkHost(control.hostname) &&
      isPrivateNetworkHost(page.hostname)
    );
  });

export const judgePage = (
  rawUrl: string,
  options: {
    /** Every paired environment's own address. */
    readonly controlBaseUrls: ReadonlyArray<string>;
    readonly localNetwork: boolean;
  },
): PageVerdict => {
  if (rawUrl === BLANK_PAGE) return { allowed: true, url: BLANK_PAGE, origin: null };
  let page: URL;
  try {
    // Refuses everything that is not http(s): browser pages, files, other extensions.
    page = new URL(normalizePreviewUrl(rawUrl));
  } catch {
    return refuse("Agent tabs open only http and https pages.");
  }
  if (isControlPage(page, options.controlBaseUrls)) {
    return refuse("An agent may not open T3 Code itself.");
  }
  // A tailnet is a private network like any other: the same names and ranges are refused
  // here, blocked by `privateNetworkRules` and caught by `isPrivateAddress`.
  if (!options.localNetwork && isPrivateNetworkHost(page.hostname)) {
    return refuse(LOCAL_NETWORK_REFUSED);
  }
  return { allowed: true, url: page.href, origin: page.origin };
};

const LOCAL_NETWORK_REFUSED = `This environment may not reach this browser's local network. The user can allow it in the T3 Code extension: "${LOCAL_NETWORK_SETTING}".`;

// A request's host, as `declarativeNetRequest` regular expressions over its URL. The browser
// matches the URL's text and never the address it resolves to, which `isPrivateAddress` reads
// once a response says where it came from.
const BEFORE_HOST = "^[a-z][a-z0-9+.-]*://(?:[^/?#@]*@)?";
const AFTER_HOST = "(?::[0-9]*)?(?:[/?#]|$)";
const PRIVATE_NETWORK_FILTERS = [
  // Names that never leave this machine or its network, and a tailnet's.
  `${BEFORE_HOST}(?:[^/?#:@\\[\\]]*\\.)?(?:localhost|local|home\\.arpa|ts\\.net)\\.?${AFTER_HOST}`,
  // A name of one label is the local network's own.
  `${BEFORE_HOST}[^/?#:@.\\[\\]]+\\.?${AFTER_HOST}`,
  // 0/8, 10/8, 127/8, 169.254/16, 192.168/16, 172.16/12, 100.64/10 and 198.18/15.
  `${BEFORE_HOST}(?:0|10|127|169\\.254|192\\.168|172\\.(?:1[6-9]|2[0-9]|3[01])|100\\.(?:6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])|198\\.1[89])\\.[0-9.]+${AFTER_HOST}`,
  // `::`, `::1`, IPv4 written as IPv6, fc00::/7 and fe80::/10.
  `${BEFORE_HOST}\\[(?:::1?|::ffff:[^\\]]*|f[cd][0-9a-f]*:[^\\]]*|fe[89ab][0-9a-f]:[^\\]]*)\\]${AFTER_HOST}`,
];
const FIRST_RULE_ID = 10_000;

/** The address a response came from, when it is this machine's or its network's. */
export const isPrivateAddress = (ip: string) => isPrivateNetworkHost(ip);

// A rule that names no kinds of request skips `main_frame`, the tab's own navigation, so a
// page could send its tab to the router. These are the kinds every browser knows.
const RESOURCE_TYPES = [
  "main_frame",
  "sub_frame",
  "stylesheet",
  "script",
  "image",
  "font",
  "object",
  "xmlhttprequest",
  "ping",
  "csp_report",
  "media",
  "websocket",
  "other",
];

/** The browser's own list where it gives one, which names kinds only it has. */
export const networkResourceTypes = (
  netRequest: NonNullable<WebExtensionApi["declarativeNetRequest"]>,
): ReadonlyArray<string> => {
  const known = Object.values(netRequest.ResourceType ?? {});
  return known.includes("main_frame") && known.includes("sub_frame") ? known : RESOURCE_TYPES;
};

/**
 * Whether this browser can serve the environment. Keeping a page off this machine's network
 * takes `declarativeNetRequest` rules and `webRequest`'s word on where a response came from.
 * Safari has neither, so there an environment is served only once the user lets its agents
 * reach that network anyway.
 */
export const canServe = (
  environment: { readonly localNetwork: boolean },
  api: Pick<WebExtensionApi, "declarativeNetRequest" | "webRequest">,
) =>
  environment.localNetwork ||
  (api.declarativeNetRequest !== undefined && api.webRequest !== undefined);

export const CANNOT_SERVE = `This browser cannot keep an agent's tab off your local network, so it serves an environment only with "${LOCAL_NETWORK_SETTING}" turned on in the T3 Code extension.`;

export const PRIVATE_NETWORK_RULE_IDS = PRIVATE_NETWORK_FILTERS.map(
  (_, index) => FIRST_RULE_ID + index,
);

/** The tabs the rules now in place cover. */
export const protectedTabIds = (rules: ReadonlyArray<NetRequestRule>): ReadonlyArray<number> => [
  ...new Set(
    rules
      .filter((rule) => PRIVATE_NETWORK_RULE_IDS.includes(rule.id))
      .flatMap((rule) => rule.condition.tabIds ?? []),
  ),
];

/**
 * Blocks these tabs' requests to this machine and its network, whatever the pages there ask
 * for. `judgePage` only sees the address the agent names, not what the page then loads. One
 * set of rules names every tab, so no two tabs ever contend for a rule id.
 */
export const privateNetworkRules = (
  browserTabIds: ReadonlyArray<number>,
  resourceTypes: ReadonlyArray<string> = RESOURCE_TYPES,
): ReadonlyArray<NetRequestRule> =>
  PRIVATE_NETWORK_FILTERS.map((regexFilter, index) => ({
    id: FIRST_RULE_ID + index,
    priority: 1,
    action: { type: "block" },
    condition: { tabIds: browserTabIds, regexFilter, resourceTypes },
  }));
