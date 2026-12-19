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
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Atom } from "effect/reactivity";
import { Command, UiAtom } from "effect/ui";

import { readAppsWebIndexedDbValue } from "../../lib/appsWebIndexedDb.ts";
import { readStoredText, storedAtom } from "../../lib/storage.ts";

// apps/web's browserHistoryStore: the pages a project's browser tabs visited, newest first, which
// a blank tab offers as "Recently used". Kept in this browser's localStorage, one key per project.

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

// apps/web's browserHistoryStore: one IndexedDB record (localStorage before, or where IndexedDB
// is denied) holding each project's visits and which project each thread's tabs recorded into.
const APPS_WEB_HISTORY_KEY = "t3code:browser-history:v1";
const AppsWebHistory = Schema.Struct({
  byProjectKey: Schema.Record(Schema.String, Schema.Array(Schema.Unknown)),
  projectKeyByThreadKey: Schema.optional(Schema.Record(Schema.String, Schema.String)),
});
type AppsWebHistory = typeof AppsWebHistory.Type;
const decodeAppsWebHistory = Schema.decodeUnknownOption(AppsWebHistory);
const decodeLegacyFile = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ state: AppsWebHistory })),
);
const decodeEntry = Schema.decodeUnknownOption(BrowserHistoryEntry);

/**
 * The visits apps/web recorded under the project group `projectKey` (its deriveHistoryProjectKey),
 * or, for a thread without one, under the project apps/web registered the thread to; newest
 * first, as this app keeps them (apps/web's migratePersistedBrowserHistoryState).
 */
export const appsWebHistoryFor = (
  history: ReadonlyArray<AppsWebHistory>,
  threadId: string,
  projectKey: string | null = null,
): ReadonlyArray<BrowserHistoryEntry> => {
  const suffix = `:${threadId}`;
  const entries = history.flatMap((file) => {
    const key =
      projectKey ??
      Object.entries(file.projectKeyByThreadKey ?? {}).find(([threadKey]) =>
        threadKey.endsWith(suffix),
      )?.[1];
    return key === undefined ? [] : (file.byProjectKey[key] ?? []);
  });
  const visits = entries.flatMap((raw) => {
    const entry = Option.getOrNull(decodeEntry(raw));
    const url = entry === null ? null : normalizeHistoryUrl(entry.url);
    if (entry === null || url === null || !Number.isFinite(entry.lastVisitedAt)) return [];
    return [{ ...entry, url }];
  });
  return withAppsWebHistory([], visits);
};

/**
 * On a history's first use here, the visits apps/web recorded for the thread's project; nothing
 * once this app has kept a history of its own under `key`.
 */
export const ImportAppsWebHistory = Command.make(
  "t3/preview/ImportAppsWebHistory",
  {
    args: { key: Schema.String, threadId: Schema.String, projectKey: Schema.NullOr(Schema.String) },
  },
  ({ key, threadId, projectKey }) =>
    readStoredText(storageKey(key)) !== null
      ? Effect.succeed<ReadonlyArray<BrowserHistoryEntry>>([])
      : Effect.map(
          readAppsWebIndexedDbValue(APPS_WEB_HISTORY_KEY, "history", APPS_WEB_HISTORY_KEY),
          (saved) =>
            appsWebHistoryFor(
              [
                ...Option.toArray(decodeAppsWebHistory(saved)),
                ...Option.toArray(decodeLegacyFile(readStoredText(APPS_WEB_HISTORY_KEY))).map(
                  (file) => file.state,
                ),
              ],
              threadId,
              projectKey,
            ),
        ),
);

/** `current` with apps/web's visits joined in: one entry per page, newest first. */
export function withAppsWebHistory(
  current: ReadonlyArray<BrowserHistoryEntry>,
  imported: ReadonlyArray<BrowserHistoryEntry>,
): ReadonlyArray<BrowserHistoryEntry> {
  const byUrl = new Map<string, BrowserHistoryEntry>();
  for (const entry of [...current, ...imported].toSorted(
    (a, b) => b.lastVisitedAt - a.lastVisitedAt,
  )) {
    if (!byUrl.has(entry.url)) byUrl.set(entry.url, entry);
  }
  return [...byUrl.values()].slice(0, MAX_ENTRIES);
}
