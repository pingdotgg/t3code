import { INCOGNITO_BROWSER_PROFILE_ID } from "@t3tools/contracts";
import {
  isLocalLoopbackHost,
  isWildcardHost,
  normalizeHostname,
} from "@t3tools/shared/hostClassification";
import { normalizePreviewUrl } from "@t3tools/shared/preview";
import { parseUrl } from "@t3tools/shared/url";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Atom } from "effect/reactivity";
import { Command, UiAtom } from "effect/ui";

import { storedAtom } from "../../lib/storage.ts";

// apps/web's browserHistoryStore: the pages a project's browser tabs visited, newest first, which
// a blank tab offers as "Recently used". Kept in this browser's localStorage, one key per project;
// apps/web keeps its own in an IndexedDB record this app does not read yet.

export const BrowserHistoryEntry = Schema.Struct({
  url: Schema.String,
  lastVisitedAt: Schema.Number,
  title: Schema.optional(Schema.String),
});
export type BrowserHistoryEntry = typeof BrowserHistoryEntry.Type;

const BrowserHistoryEntries = Schema.Array(BrowserHistoryEntry);

const MAX_ENTRIES = 50;
const MAX_URL_LENGTH = 2048;
/** How many recents a blank tab lists. */
export const RECENT_URL_LIMIT = 8;

const storageKey = (key: string) => `t3code.effect.browserHistory:${key}`;
const historyAtom = Atom.family((key: string) =>
  storedAtom(storageKey(key), BrowserHistoryEntries, () => []),
);

export const StoredBrowserHistory = UiAtom.family(historyAtom, {
  name: "StoredBrowserHistory",
  schema: BrowserHistoryEntries,
});

/** The visit to `url`, now; map it to the caller's message, which records it. */
export const StampVisit = Command.make(
  "t3/preview/StampVisit",
  { args: { url: Schema.String } },
  ({ url }) => Effect.map(Clock.currentTimeMillis, (at) => ({ url, at })),
);

/** Whose history a tab records into: its project group's, as apps/web's, else its own thread's. */
export const browserHistoryKey = (threadId: string, projectKey: string | undefined) =>
  projectKey === undefined ? `thread:${threadId}` : `project:${projectKey}`;

/** Incognito visits stay out of the persisted history, as in apps/web. */
export const recordsHistory = (profileId: string | undefined) =>
  profileId !== INCOGNITO_BROWSER_PROFILE_ID;

/** apps/web's normalizeHistoryUrl: an http(s) URL without credentials, or null. */
export function normalizeHistoryUrl(raw: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(normalizePreviewUrl(raw));
  } catch {
    return null;
  }
  parsed.username = "";
  parsed.password = "";
  return parsed.href.length > MAX_URL_LENGTH ? null : parsed.href;
}

/** The history with `url` visited at `at`, moved to the front. */
export function recordVisit(
  entries: ReadonlyArray<BrowserHistoryEntry>,
  url: string,
  at: number,
): ReadonlyArray<BrowserHistoryEntry> {
  const normalized = normalizeHistoryUrl(url);
  if (normalized === null) return entries;
  const key = visitLookupKey(normalized);
  const previous = entries.find((entry) => visitLookupKey(entry.url) === key);
  const stored =
    previous && (isStableLocalUrl(previous.url) || !isStableLocalUrl(normalized))
      ? previous.url
      : normalized;
  const visit: BrowserHistoryEntry =
    previous?.title === undefined
      ? { url: stored, lastVisitedAt: at }
      : { url: stored, lastVisitedAt: at, title: previous.title };
  return [visit, ...entries.filter((entry) => visitLookupKey(entry.url) !== key)].slice(
    0,
    MAX_ENTRIES,
  );
}

const isStableLocalHost = (url: URL) => {
  const host = normalizeHostname(url.hostname);
  return isLocalLoopbackHost(host) || isWildcardHost(host);
};

/** apps/web's visitLookupKey: loopback and wildcard hosts are one page, at `localhost`. */
function visitLookupKey(url: string): string {
  const parsed = parseUrl(url);
  if (parsed === null) return url;
  if (isStableLocalHost(parsed)) parsed.hostname = "localhost";
  return parsed.href;
}

const isStableLocalUrl = (url: string) => {
  const parsed = parseUrl(url);
  return parsed !== null && isStableLocalHost(parsed);
};

export const removeVisit = (
  entries: ReadonlyArray<BrowserHistoryEntry>,
  url: string,
): ReadonlyArray<BrowserHistoryEntry> => entries.filter((entry) => entry.url !== url);

/** The entries a blank tab lists. */
export const recentEntries = (entries: ReadonlyArray<BrowserHistoryEntry>) =>
  entries.filter((entry) => parseUrl(entry.url) !== null).slice(0, RECENT_URL_LIMIT);
