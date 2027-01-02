import { INCOGNITO_BROWSER_PROFILE_ID } from "@t3tools/contracts/browserProfile";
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
import * as Atom from "effect/reactivity/Atom";
import * as Command from "effect/ui/Command";
import * as UiAtom from "effect/ui/UiAtom";

import { readStoredText, writeStoredText } from "../../lib/storage.ts";

// apps/web's browserHistoryStore: the pages a project's browser tabs visited, newest first, which
// a blank tab offers as "Recently used". Both apps read and write apps/web's one record: in
// IndexedDB, or in localStorage under the same key where IndexedDB is denied.

export const BrowserHistoryEntry = Schema.Struct({
  url: Schema.String,
  lastVisitedAt: Schema.Number,
  title: Schema.optional(Schema.String),
});
export type BrowserHistoryEntry = typeof BrowserHistoryEntry.Type;

const BrowserHistoryEntries = Schema.Array(BrowserHistoryEntry);

const MAX_ENTRIES = 50;
const MAX_PROJECTS = 20;
const MAX_THREAD_MAPPINGS = 100;
const MAX_URL_LENGTH = 2048;
/** How many recents a blank tab lists. */
export const RECENT_URL_LIMIT = 8;

const STORAGE_KEY = "t3code:browser-history:v1";
const OBJECT_STORE = "history";

interface SavedHistory {
  readonly byProjectKey: Readonly<Record<string, ReadonlyArray<BrowserHistoryEntry>>>;
  readonly projectKeyByThreadKey: Readonly<Record<string, string>>;
}
const EMPTY: SavedHistory = { byProjectKey: {}, projectKeyByThreadKey: {} };

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const decodeEntry = Schema.decodeUnknownOption(BrowserHistoryEntry);

/** apps/web's migratePersistedBrowserHistoryState: valid visits, newest first, one per page. */
const historyOf = (raw: unknown): SavedHistory => {
  if (!isRecord(raw)) return EMPTY;
  const byProjectKey: Record<string, ReadonlyArray<BrowserHistoryEntry>> = {};
  for (const [projectKey, value] of Object.entries(
    isRecord(raw.byProjectKey) ? raw.byProjectKey : {},
  )) {
    if (!Array.isArray(value)) continue;
    const seen = new Set<string>();
    const entries = value
      .flatMap((candidate) => {
        const entry = Option.getOrNull(decodeEntry(candidate));
        const url = entry === null ? null : normalizeHistoryUrl(entry.url);
        return entry === null || url === null || !Number.isFinite(entry.lastVisitedAt)
          ? []
          : [{ ...entry, url }];
      })
      .toSorted((a, b) => b.lastVisitedAt - a.lastVisitedAt)
      .filter((entry) => {
        const key = visitLookupKey(entry.url);
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .slice(0, MAX_ENTRIES);
    if (entries.length > 0) byProjectKey[projectKey] = entries;
  }
  const mappings = isRecord(raw.projectKeyByThreadKey) ? raw.projectKeyByThreadKey : {};
  return {
    byProjectKey: evictExcessProjects(byProjectKey),
    projectKeyByThreadKey: Object.fromEntries(
      Object.entries(mappings).filter(
        (entry): entry is [string, string] => typeof entry[1] === "string",
      ),
    ),
  };
};

/** apps/web's evictExcessProjects: the projects visited most recently. */
const evictExcessProjects = (
  byProjectKey: Readonly<Record<string, ReadonlyArray<BrowserHistoryEntry>>>,
) => {
  const keys = Object.keys(byProjectKey);
  if (keys.length <= MAX_PROJECTS) return byProjectKey;
  const newest = (key: string) => byProjectKey[key]?.[0]?.lastVisitedAt ?? 0;
  return Object.fromEntries(
    keys
      .toSorted((a, b) => newest(b) - newest(a))
      .slice(0, MAX_PROJECTS)
      .map((key) => [key, byProjectKey[key] ?? []]),
  );
};

/** apps/web's boundThreadMappings: mappings to projects that lost their history go. */
const bounded = (previous: SavedHistory, next: SavedHistory): SavedHistory => ({
  ...next,
  projectKeyByThreadKey: Object.fromEntries(
    Object.entries(next.projectKeyByThreadKey)
      .filter(
        ([, projectKey]) =>
          !Object.hasOwn(previous.byProjectKey, projectKey) ||
          Object.hasOwn(next.byProjectKey, projectKey),
      )
      .slice(-MAX_THREAD_MAPPINGS),
  ),
});

const decodeLegacyFile = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ state: Schema.Unknown })),
);

/** The localStorage copy: apps/web's file before IndexedDB, and where IndexedDB is denied. */
const readLocal = (): SavedHistory | null => {
  const raw = readStoredText(STORAGE_KEY);
  return raw === null
    ? null
    : Option.match(decodeLegacyFile(raw), {
        onNone: () => EMPTY,
        onSome: (file) => historyOf(file.state),
      });
};

/** apps/web's mergeLegacyHistory: visits a localStorage copy gained join the saved record. */
const mergeLocal = (saved: SavedHistory, local: SavedHistory): SavedHistory => {
  const byProjectKey: Record<string, ReadonlyArray<BrowserHistoryEntry>> = {
    ...saved.byProjectKey,
  };
  for (const [projectKey, entries] of Object.entries(local.byProjectKey)) {
    byProjectKey[projectKey] = [...(byProjectKey[projectKey] ?? []), ...entries];
  }
  return {
    ...historyOf({ byProjectKey }),
    projectKeyByThreadKey: { ...local.projectKeyByThreadKey, ...saved.projectKeyByThreadKey },
  };
};

type Update = (history: SavedHistory) => SavedHistory;

let database: Promise<IDBDatabase> | undefined;

const openDatabase = () => {
  if (database !== undefined) return database;
  const opening = new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(STORAGE_KEY, 1);
    request.addEventListener("upgradeneeded", () => request.result.createObjectStore(OBJECT_STORE));
    request.addEventListener("success", () => {
      const db = request.result;
      const forget = () => {
        if (database === opening) database = undefined;
      };
      db.addEventListener("close", forget);
      db.addEventListener("versionchange", () => {
        forget();
        db.close();
      });
      resolve(db);
    });
    request.addEventListener("error", () => reject(request.error));
  });
  database = opening;
  opening.catch(() => {
    if (database === opening) database = undefined;
  });
  return opening;
};

/** apps/web's transactIndexedHistory: `update` applied to the record as it is, in one transaction. */
const transactIndexed = async (update?: Update): Promise<SavedHistory> => {
  const db = await openDatabase();
  const transaction = db.transaction(OBJECT_STORE, update ? "readwrite" : "readonly");
  return new Promise((resolve, reject) => {
    const store = transaction.objectStore(OBJECT_STORE);
    const request = store.get(STORAGE_KEY);
    let history = EMPTY;
    request.addEventListener("success", () => {
      const saved = request.result === undefined ? null : historyOf(request.result);
      const local = update ? readLocal() : null;
      const previous =
        saved !== null && local !== null ? mergeLocal(saved, local) : (saved ?? local ?? EMPTY);
      const next = update?.(previous) ?? previous;
      history = next === previous ? previous : bounded(previous, next);
      if (update && history !== saved) store.put(history, STORAGE_KEY);
    });
    transaction.addEventListener("complete", () => {
      // The localStorage copy goes once the record holding it has committed.
      if (update) writeStoredText(STORAGE_KEY, null);
      resolve(history);
    });
    transaction.addEventListener("abort", () => reject(transaction.error));
  });
};

/** apps/web's transactLegacyHistory: without IndexedDB, the localStorage file is the record. */
const transactLocal = (update: Update, current: SavedHistory): SavedHistory => {
  const previous = readLocal() ?? current;
  const next = update(previous);
  if (next === previous) return previous;
  const history = bounded(previous, next);
  writeStoredText(STORAGE_KEY, JSON.stringify({ state: history, version: 1 }));
  return history;
};

const hasIndexedDb = () => typeof indexedDB !== "undefined";

let channel: BroadcastChannel | null = null;
const historyChannel = () => {
  if (channel === null && typeof BroadcastChannel !== "undefined") {
    try {
      channel = new BroadcastChannel(STORAGE_KEY);
    } catch {
      // History still persists when the browser cannot send change notifications.
    }
  }
  return channel;
};

/**
 * The record, with each thread's visits that have no project to keep them by, which live as
 * long as the page, as apps/web's pending visits.
 */
interface History extends SavedHistory {
  readonly byThread: Readonly<Record<string, ReadonlyArray<BrowserHistoryEntry>>>;
}

/** What a browser tab changes in its history. */
export type BrowserHistoryChange =
  | { readonly _tag: "Visited"; readonly url: string; readonly at: number }
  | { readonly _tag: "Removed"; readonly url: string };

const changedEntries = (
  entries: ReadonlyArray<BrowserHistoryEntry>,
  change: BrowserHistoryChange,
) =>
  change._tag === "Visited"
    ? recordVisit(entries, change.url, change.at)
    : removeVisit(entries, change.url);

const historyStoreAtom = Atom.writable(
  (get): History => {
    const loaded = (saved: SavedHistory) =>
      get.setSelf<History>({
        ...saved,
        byThread: Option.match(get.self<History>(), {
          onNone: () => ({}),
          onSome: (current) => current.byThread,
        }),
      });
    if (hasIndexedDb()) {
      const reload = () => void transactIndexed().then(loaded, () => undefined);
      reload();
      const listening = historyChannel();
      listening?.addEventListener("message", reload);
      get.addFinalizer(() => listening?.removeEventListener("message", reload));
    }
    return { ...(readLocal() ?? EMPTY), byThread: {} };
  },
  (ctx, { key, change }: { readonly key: string; readonly change: BrowserHistoryChange }) => {
    const current = ctx.get(historyStoreAtom);
    const { thread, project } = parseHistoryKey(key);
    // apps/web's resolveThreadProjectKey: until the thread's project loads, the last registration
    // stands; with neither, visits wait in memory for the project.
    const projectKey =
      project ?? (thread === null ? undefined : current.projectKeyByThreadKey[thread]);
    if (projectKey === undefined) {
      if (thread === null) return;
      ctx.setSelf({
        ...current,
        byThread: {
          ...current.byThread,
          [thread]: changedEntries(current.byThread[thread] ?? [], change),
        },
      });
      return;
    }
    // apps/web's registerThreadProject: the thread is filed under its project, and the visits it
    // made before the project loaded join that project's history in time order.
    const pending =
      project === null || thread === null ? [] : (current.byThread[thread] ?? []).toReversed();
    const update: Update = (history) => {
      const registers =
        project !== null && thread !== null && history.projectKeyByThreadKey[thread] !== project;
      const before = history.byProjectKey[projectKey] ?? [];
      const after = changedEntries(
        pending.reduce(
          (entries, visit) => recordVisit(entries, visit.url, visit.lastVisitedAt, true),
          before,
        ),
        change,
      );
      if (after === before && !registers) return history;
      const { [projectKey]: _previous, ...others } = history.byProjectKey;
      return {
        ...history,
        byProjectKey:
          after === before
            ? history.byProjectKey
            : evictExcessProjects(after.length === 0 ? others : { ...others, [projectKey]: after }),
        projectKeyByThreadKey:
          registers && thread !== null
            ? { ...history.projectKeyByThreadKey, [thread]: projectKey }
            : history.projectKeyByThreadKey,
      };
    };
    const byThread =
      pending.length === 0 || thread === null
        ? current.byThread
        : Object.fromEntries(Object.entries(current.byThread).filter(([key]) => key !== thread));
    // Shown at once; the saved record follows, with what other tabs saved meanwhile.
    ctx.setSelf({ ...current, ...update(current), byThread });
    const set = (saved: SavedHistory) =>
      ctx.setSelf({ ...saved, byThread: ctx.get(historyStoreAtom).byThread });
    // Only the record is saved; the visits waiting for a project stay in memory.
    const record: SavedHistory = {
      byProjectKey: current.byProjectKey,
      projectKeyByThreadKey: current.projectKeyByThreadKey,
    };
    if (!hasIndexedDb()) {
      set(transactLocal(update, record));
      return;
    }
    void transactIndexed(update).then(
      (saved) => {
        set(saved);
        historyChannel()?.postMessage(null);
      },
      () => set(transactLocal(update, record)),
    );
  },
).pipe(Atom.keepAlive);

const HistoryKey = Schema.fromJsonString(
  Schema.Tuple([Schema.NullOr(Schema.String), Schema.NullOr(Schema.String)]),
);
const encodeHistoryKey = Schema.encodeSync(HistoryKey);
const decodeHistoryKey = Schema.decodeUnknownOption(HistoryKey);

const parseHistoryKey = (key: string) =>
  Option.match(decodeHistoryKey(key), {
    onNone: () => ({ thread: null, project: null }),
    onSome: ([thread, project]) => ({ thread, project }),
  });

export const historyAtom = Atom.family((key: string) =>
  Atom.writable(
    (get): ReadonlyArray<BrowserHistoryEntry> => {
      const history = get(historyStoreAtom);
      const { thread, project } = parseHistoryKey(key);
      // apps/web's useThreadHistoryProjectKey: the project's history, else the registered one's.
      const projectKey =
        project ?? (thread === null ? undefined : history.projectKeyByThreadKey[thread]);
      return projectKey !== undefined
        ? (history.byProjectKey[projectKey] ?? [])
        : thread === null
          ? []
          : (history.byThread[thread] ?? []);
    },
    (ctx, change: BrowserHistoryChange) => ctx.set(historyStoreAtom, { key, change }),
  ),
);

/** A history's visits, newest first; `set` applies a visit or a removal. */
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

/**
 * Whose history a tab records into: its project group's, as apps/web's, by the thread's scoped key
 * (`environmentId:threadId`), which apps/web files under that project.
 */
export const browserHistoryKey = (threadKey: string | null, projectKey: string | undefined) =>
  encodeHistoryKey([threadKey, projectKey ?? null]);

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

/**
 * The history with `url` visited at `at`, moved to the front; `ordered` (or a visit older than the
 * newest) files it by its time instead, keeping a newer visit's, as apps/web's `insertOrdered`.
 */
export function recordVisit(
  entries: ReadonlyArray<BrowserHistoryEntry>,
  url: string,
  at: number,
  ordered = false,
): ReadonlyArray<BrowserHistoryEntry> {
  const normalized = normalizeHistoryUrl(url);
  if (normalized === null) return entries;
  const key = visitLookupKey(normalized);
  const previous = entries.find((entry) => visitLookupKey(entry.url) === key);
  const stored =
    previous && (isStableLocalUrl(previous.url) || !isStableLocalUrl(normalized))
      ? previous.url
      : normalized;
  // apps/web files a visit older than the newest by its time, as a late pending visit.
  const inOrder = ordered || (entries[0]?.lastVisitedAt ?? at) > at;
  const visitedAt =
    inOrder && previous !== undefined && previous.lastVisitedAt > at ? previous.lastVisitedAt : at;
  const visit: BrowserHistoryEntry =
    previous?.title === undefined
      ? { url: stored, lastVisitedAt: visitedAt }
      : { url: stored, lastVisitedAt: visitedAt, title: previous.title };
  const rest = entries.filter((entry) => visitLookupKey(entry.url) !== key);
  if (!inOrder) {
    return [visit, ...rest].slice(0, MAX_ENTRIES);
  }
  const index = rest.findIndex((entry) => entry.lastVisitedAt < visit.lastVisitedAt);
  return (index === -1 ? [...rest, visit] : rest.toSpliced(index, 0, visit)).slice(0, MAX_ENTRIES);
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
