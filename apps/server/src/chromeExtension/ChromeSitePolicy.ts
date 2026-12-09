import { ChromeExtensionError, type ChromeExtensionOperation } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";

import { AgentControl } from "../agentControl/AgentControl.ts";
import type { Approval } from "../mcp/McpClientInput.ts";
import { ServerSettingsService } from "../serverSettings.ts";

/** The site of an http(s) URL, as browsers scope permissions; nothing for other pages. */
export const siteOrigin = (url: string): string | undefined => {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.origin : undefined;
  } catch {
    return undefined;
  }
};

/** How a site reads in a question: its host, with a port only when it has one. */
const siteName = (origin: string) => {
  try {
    return new URL(origin).host;
  } catch {
    return origin;
  }
};

/**
 * Whether a list entry covers an origin. An entry with a scheme is that origin; a bare host is
 * that host on any scheme or port; `*.example.com` is example.com and every subdomain.
 */
export const siteMatches = (entry: string, origin: string): boolean => {
  const pattern = entry.trim().toLowerCase().replace(/\/+$/, "");
  if (pattern === "") return false;
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  if (pattern.includes("://")) return siteOrigin(pattern) === url.origin;
  const host = url.hostname.toLowerCase();
  if (pattern.startsWith("*.")) {
    const domain = pattern.slice(2);
    return host === domain || host.endsWith(`.${domain}`);
  }
  return host === pattern.replace(/:\d+$/, "");
};

export type ChromeSiteVerdict = "denied" | "allowed" | "ask";

export interface ChromeSiteSettings {
  readonly chromeAllowedSites: ReadonlyArray<string>;
  readonly chromeBlockedSites: ReadonlyArray<string>;
}

/** The block list wins over everything, the allow list skips the question, the rest ask. */
export const chromeSiteVerdict = (
  origin: string,
  settings: ChromeSiteSettings,
): ChromeSiteVerdict =>
  settings.chromeBlockedSites.some((entry) => siteMatches(entry, origin))
    ? "denied"
    : settings.chromeAllowedSites.some((entry) => siteMatches(entry, origin))
      ? "allowed"
      : "ask";

/** Allow-list entries that are whole origins, which the extension can check mid-request. */
export const exactAllowedOrigins = (settings: ChromeSiteSettings): ReadonlyArray<string> =>
  settings.chromeAllowedSites.flatMap((entry) => {
    if (!entry.includes("://")) return [];
    const origin = siteOrigin(entry);
    return origin === undefined ||
      settings.chromeBlockedSites.some((blocked) => siteMatches(blocked, origin))
      ? []
      : [origin];
  });

/** Session approvals live in AgentControl, so the menu-bar indicator and Stop cover them. */
const chromeSiteKey = (origin: string) => `chrome-site:${origin}`;

export interface ChromeSiteQuestion {
  readonly message: string;
  readonly state: string;
  readonly always: string;
}

export interface AuthorizeChromeSiteInput {
  readonly operation: ChromeExtensionOperation;
  readonly origin: string;
  /** Approvals last for the agent session this names. */
  readonly session: string;
  readonly agent: string;
  /** The user shared the tab while it was on this site, which counts as allowing it. */
  readonly shared?: boolean;
  readonly ask: (question: ChromeSiteQuestion) => Effect.Effect<Approval>;
}

// One writer at a time, so two "Always allow" answers cannot drop each other's site.
const allowListWrites = Semaphore.makeUnsafe(1);

const settingsError = (operation: ChromeExtensionOperation) =>
  new ChromeExtensionError({
    operation,
    reason: "failed",
    detail: "Could not read the Chrome site settings.",
  });

/** Holds a request until the site is allowed: by the lists, this session, or the user's answer. */
export const authorizeChromeSite = Effect.fn("ChromeSitePolicy.authorize")(function* (
  input: AuthorizeChromeSiteInput,
) {
  const settings = yield* ServerSettingsService;
  const agentControl = yield* AgentControl;
  const { operation, origin, session } = input;
  const name = siteName(origin);
  const fail = (reason: ChromeExtensionError["reason"]) =>
    new ChromeExtensionError({ operation, reason, detail: name });
  const current = yield* settings.getSettings.pipe(Effect.mapError(() => settingsError(operation)));
  const verdict = chromeSiteVerdict(origin, current);
  if (verdict === "denied") return yield* fail("site_blocked");
  if (verdict === "allowed") return "granted" as const;
  const key = chromeSiteKey(origin);
  if (yield* agentControl.isGranted(session, key)) return "granted" as const;
  if (input.shared === true) {
    yield* agentControl.grant(session, key, name);
    return "granted" as const;
  }
  const answer = yield* input.ask({
    message: `Allow ${input.agent} to use ${name} in your Chrome?`,
    state: key,
    always: `Always allow ${name}`,
  });
  switch (answer) {
    case "acceptedAlways":
      yield* allowListWrites
        .withPermits(1)(
          Effect.gen(function* () {
            const latest = yield* settings.getSettings;
            if (latest.chromeAllowedSites.some((entry) => siteMatches(entry, origin))) return;
            yield* settings.updateSettings({
              chromeAllowedSites: [...latest.chromeAllowedSites, origin],
            });
          }),
        )
        .pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Could not save an always-allowed Chrome site", { cause }),
          ),
        );
      yield* agentControl.grant(session, key, name);
      return "granted" as const;
    case "accepted":
      yield* agentControl.grant(session, key, name);
      return "granted" as const;
    case "asked":
      return "asked" as const;
    case "declined":
      return yield* fail("site_declined");
    case "unconfirmed":
      return yield* fail("approval_unconfirmed");
    case "unavailable":
      return yield* fail("approval_unavailable");
  }
});
