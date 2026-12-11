import {
  isLocalLoopbackHost,
  isPrivateNetworkHost,
  isTailnetHost,
} from "@t3tools/shared/hostClassification";
import { normalizePreviewUrl } from "@t3tools/shared/preview";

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
    // `localhost` and `127.0.0.1` name the same server under two origins.
    return (
      control.origin === page.origin ||
      (control.port === page.port &&
        isLocalLoopbackHost(control.hostname) &&
        isLocalLoopbackHost(page.hostname))
    );
  });

export const judgePage = (
  rawUrl: string,
  options: {
    /** Every paired environment's own address. */
    readonly controlBaseUrls: ReadonlyArray<string>;
    readonly loopbackShared: boolean;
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
  // A tailnet name is a machine the user put on their own network on purpose, often the
  // environment's own, so a dev server there stays reachable.
  if (
    !options.loopbackShared &&
    isPrivateNetworkHost(page.hostname) &&
    !isTailnetHost(page.hostname)
  ) {
    return refuse(
      "This environment runs on another machine, so it may not reach this browser's local network.",
    );
  }
  return { allowed: true, url: page.href, origin: page.origin };
};

// Loopback, link-local and private ranges, as `declarativeNetRequest` URL filters.
const PRIVATE_NETWORK_FILTERS = [
  "||localhost^",
  "||127.*",
  "||0.0.0.0^",
  "||10.*",
  "||192.168.*",
  "||169.254.*",
  ...Array.from({ length: 16 }, (_, index) => `||172.${16 + index}.*`),
  "||[::1]^",
  "||[::ffff:*",
  "||[fe80:*",
  "||[fc*",
  "||[fd*",
];
const RULES_PER_TAB = 64;
const firstRuleId = (browserTabId: number) => 10_000 + (browserTabId % 30_000) * RULES_PER_TAB;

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
 * Whether this browser can serve the environment. Without `declarativeNetRequest`, as in
 * Safari, nothing keeps a page off this machine's network, and only an environment that is
 * already on this machine loses nothing by that.
 */
export const canServe = (
  environment: { readonly loopbackShared: boolean },
  api: Pick<WebExtensionApi, "declarativeNetRequest">,
) => environment.loopbackShared || api.declarativeNetRequest !== undefined;

export const CANNOT_SERVE =
  "This browser cannot keep an agent's tab off your local network, so it only works with T3 Code running on this computer.";

export const privateNetworkRuleIds = (browserTabId: number) =>
  PRIVATE_NETWORK_FILTERS.map((_, index) => firstRuleId(browserTabId) + index);

/**
 * Blocks one tab's requests to this machine and its network, whatever the page there asks
 * for. `judgePage` only sees the address the agent names, not what the page then loads.
 */
export const privateNetworkRules = (
  browserTabId: number,
  resourceTypes: ReadonlyArray<string> = RESOURCE_TYPES,
): ReadonlyArray<NetRequestRule> =>
  PRIVATE_NETWORK_FILTERS.map((urlFilter, index) => ({
    id: firstRuleId(browserTabId) + index,
    priority: 1,
    action: { type: "block" },
    condition: { tabIds: [browserTabId], urlFilter, resourceTypes },
  }));
