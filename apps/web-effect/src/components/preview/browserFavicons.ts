import {
  type DesktopPreviewFavicon,
  FAVICON_CAPTURED_AT_MAX,
  FAVICON_DATA_URL_MAX_LENGTH,
} from "@t3tools/contracts/ipc";
import {
  isLocalLoopbackHost,
  isWildcardHost,
  normalizeHostname,
} from "@t3tools/shared/hostClassification";
import * as Command from "effect/ui/Command";
import * as UiAtom from "effect/ui/UiAtom";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";

import { readStoredText, storedJson } from "../../lib/storage.ts";

// apps/web's browserFaviconStore: the icons desktop previews captured, by project and origin,
// shown on a blank tab's recent pages and local servers. Kept under apps/web's key and shape.
const BROWSER_FAVICON_STORAGE_KEY = "t3code:browser-favicons:v1";
const BROWSER_FAVICON_MAX_ENTRIES = 40;
const BROWSER_FAVICON_MAX_KEY_LENGTH = 4_096;
const BROWSER_FAVICON_MAX_FUTURE_SKEW_MS = 5 * 60 * 1_000;
const BROWSER_FAVICON_MAX_ALIASES_PER_ENTRY = 4;
const BROWSER_FAVICON_MAX_ALIAS_LENGTH = 255;
const MAX_PENDING_ORIGINS_PER_THREAD = 10;
const MAX_PENDING_THREADS = 20;

const FaviconEntry = Schema.Struct({
  dataUrl: Schema.String,
  capturedAt: Schema.Number,
  aliases: Schema.optional(Schema.Array(Schema.String)),
});
type FaviconEntry = typeof FaviconEntry.Type;
/** apps/web's DesktopPreviewFavicon. */
export const CapturedFavicon = Schema.Struct({
  dataUrl: Schema.String,
  pageUrl: Schema.String,
  capturedAt: Schema.Number,
});

export const BrowserFaviconState = Schema.Struct({
  byKey: Schema.Record(Schema.String, FaviconEntry),
  /** Captures whose thread's project is not known yet, by thread, then origin. */
  pendingByThread: Schema.Record(Schema.String, Schema.Record(Schema.String, CapturedFavicon)),
});
export type BrowserFaviconState = typeof BrowserFaviconState.Type;

const formatFaviconHost = (host: string) => (host.includes(":") ? `[${host}]` : host);

/** apps/web's isValidFaviconCapturedAt. */
const isValidCapturedAt = (value: unknown, now: number): value is number =>
  typeof value === "number" &&
  Number.isFinite(value) &&
  value >= 0 &&
  value <= FAVICON_CAPTURED_AT_MAX &&
  value <= now + BROWSER_FAVICON_MAX_FUTURE_SKEW_MS;

/** apps/web's isStorableFaviconDataUrl: a small base64 PNG. */
const isStorableDataUrl = (value: unknown): value is string => {
  if (
    typeof value !== "string" ||
    !value.startsWith("data:image/png;base64,") ||
    value.length > FAVICON_DATA_URL_MAX_LENGTH
  ) {
    return false;
  }
  const payload = value.slice("data:image/png;base64,".length);
  return payload.length > 0 && payload.length % 4 !== 1 && /^[a-z0-9+/]*={0,2}$/i.test(payload);
};

/**
 * apps/web's faviconKey: the project and the page's origin, loopback hosts (and the environment's
 * own host) as `localhost`.
 */
const faviconKey = (
  projectKey: string,
  url: string,
  environmentHostname: string | null = null,
): string | null => {
  if (projectKey.length === 0) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    const host = normalizeHostname(parsed.hostname);
    const canonicalHost =
      isLocalLoopbackHost(host) ||
      isWildcardHost(host) ||
      (environmentHostname !== null && host === normalizeHostname(environmentHostname))
        ? "localhost"
        : host;
    const port = parsed.port || (parsed.protocol === "https:" ? "443" : "80");
    return `${projectKey} ${parsed.protocol}//${formatFaviconHost(canonicalHost)}:${port}`;
  } catch {
    return null;
  }
};

/**
 * apps/web's faviconStorageLocation: a page the environment serves on its own host is kept as
 * `localhost`, with that host as an alias so the LAN address finds it too.
 */
const storageLocation = (
  projectKey: string,
  url: string,
  environmentHostname: string | null,
): { readonly key: string; readonly aliases: ReadonlyArray<string> } | null => {
  const key = faviconKey(projectKey, url, environmentHostname);
  if (key === null) return null;
  if (environmentHostname === null) return { key, aliases: [] };
  try {
    const host = normalizeHostname(new URL(url).hostname);
    const environmentHost = normalizeHostname(environmentHostname);
    if (
      environmentHost.length === 0 ||
      (!isLocalLoopbackHost(host) && !isWildcardHost(host) && host !== environmentHost)
    ) {
      return { key, aliases: [] };
    }
    return {
      key,
      aliases:
        isLocalLoopbackHost(environmentHost) || environmentHost === "0.0.0.0"
          ? []
          : [environmentHost],
    };
  } catch {
    return { key, aliases: [] };
  }
};

/** apps/web's canCanonicalizeFaviconWithoutEnvironment: a loopback page needs no host. */
const keyableWithoutEnvironment = (url: string) => {
  try {
    const parsed = new URL(url);
    const host = normalizeHostname(parsed.hostname);
    return (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      (isLocalLoopbackHost(host) || isWildcardHost(host))
    );
  } catch {
    return false;
  }
};

/** A capture's origin key while its project is unknown (apps/web's pendingOriginKey). */
const pendingOriginKey = (url: string) => faviconKey("pending", url)?.slice("pending ".length);

/** apps/web's evictExcessFavicons: the forty newest. */
const evictExcess = (byKey: Readonly<Record<string, FaviconEntry>>) => {
  const keys = Object.keys(byKey);
  if (keys.length <= BROWSER_FAVICON_MAX_ENTRIES) return byKey;
  return Object.fromEntries(
    keys
      .toSorted((left, right) => (byKey[right]?.capturedAt ?? 0) - (byKey[left]?.capturedAt ?? 0))
      .slice(0, BROWSER_FAVICON_MAX_ENTRIES)
      .flatMap((key) => {
        const entry = byKey[key];
        return entry === undefined ? [] : [[key, entry] as const];
      }),
  );
};

/** apps/web's persisted key check, renaming its legacy `local` host. */
const persistedKey = (key: string): string | null => {
  if (key.length === 0 || key.length > BROWSER_FAVICON_MAX_KEY_LENGTH) return null;
  const separator = key.indexOf(" ");
  if (separator <= 0) return null;
  const scope = key.slice(0, separator);
  try {
    const parsed = new URL(key.slice(separator + 1));
    if (
      (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
      parsed.pathname !== "/" ||
      parsed.search !== "" ||
      parsed.hash !== "" ||
      parsed.username !== "" ||
      parsed.password !== ""
    )
      return null;
    if (normalizeHostname(parsed.hostname) !== "local") return key;
    const port = parsed.port || (parsed.protocol === "https:" ? "443" : "80");
    return `${scope} ${parsed.protocol}//localhost:${port}`;
  } catch {
    return null;
  }
};

const persistedAlias = (value: unknown): string | null => {
  if (typeof value !== "string" || value.length > BROWSER_FAVICON_MAX_ALIAS_LENGTH) return null;
  const normalized = normalizeHostname(value);
  return normalized.length > 0 && normalized === value ? normalized : null;
};

const decodeFile = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      state: Schema.Struct({ byKey: Schema.Record(Schema.String, Schema.Unknown) }),
    }),
  ),
);
const decodeStoredEntry = Schema.decodeUnknownOption(
  Schema.Struct({
    dataUrl: Schema.Unknown,
    capturedAt: Schema.Unknown,
    aliases: Schema.optional(Schema.Array(Schema.Unknown)),
  }),
);

/** apps/web's readPersistedBrowserFaviconState over its saved file: junk entries are dropped. */
export const faviconsFromFile = (raw: string | null, now: number): BrowserFaviconState["byKey"] =>
  Option.match(decodeFile(raw), {
    onNone: () => ({}),
    onSome: (file) => {
      const byKey: Record<string, FaviconEntry> = {};
      for (const [rawKey, value] of Object.entries(file.state.byKey)) {
        const key = persistedKey(rawKey);
        const entry = Option.getOrNull(decodeStoredEntry(value));
        if (key === null || entry === null) continue;
        const { dataUrl, capturedAt } = entry;
        if (!isStorableDataUrl(dataUrl) || !isValidCapturedAt(capturedAt, now)) continue;
        const aliases = [
          ...new Set((entry.aliases ?? []).flatMap((alias) => persistedAlias(alias) ?? [])),
        ].slice(0, BROWSER_FAVICON_MAX_ALIASES_PER_ENTRY);
        const existing = byKey[key];
        const newest = existing === undefined || capturedAt > existing.capturedAt;
        const merged = [
          ...new Set(
            newest
              ? [...aliases, ...(existing?.aliases ?? [])]
              : [...(existing?.aliases ?? []), ...aliases],
          ),
        ].slice(0, BROWSER_FAVICON_MAX_ALIASES_PER_ENTRY);
        byKey[key] = {
          dataUrl: newest ? dataUrl : existing.dataUrl,
          capturedAt: newest ? capturedAt : existing.capturedAt,
          ...(merged.length > 0 ? { aliases: merged } : {}),
        };
      }
      return evictExcess(byKey);
    },
  });

/**
 * apps/web's recordFavicon: the newer capture wins and its aliases lead; storage holds the forty
 * newest.
 */
const withFavicon = (
  byKey: BrowserFaviconState["byKey"],
  key: string,
  favicon: DesktopPreviewFavicon,
  aliases: ReadonlyArray<string>,
): BrowserFaviconState["byKey"] => {
  const existing = byKey[key];
  const newer = favicon.capturedAt > (existing?.capturedAt ?? -1);
  const nextAliases = [
    ...new Set(
      newer
        ? [...aliases, ...(existing?.aliases ?? [])]
        : [...(existing?.aliases ?? []), ...aliases],
    ),
  ].slice(0, BROWSER_FAVICON_MAX_ALIASES_PER_ENTRY);
  const aliasesUnchanged =
    nextAliases.length === (existing?.aliases?.length ?? 0) &&
    nextAliases.every((alias, index) => alias === existing?.aliases?.[index]);
  if (existing !== undefined && !newer && aliasesUnchanged) return byKey;
  return evictExcess({
    ...byKey,
    [key]: {
      dataUrl: newer || existing === undefined ? favicon.dataUrl : existing.dataUrl,
      capturedAt: Math.max(favicon.capturedAt, existing?.capturedAt ?? -1),
      ...(nextAliases.length > 0 ? { aliases: nextAliases } : {}),
    },
  });
};

/** apps/web's addPendingFavicon: ten origins per thread, twenty threads. */
const withPending = (
  pendingByThread: BrowserFaviconState["pendingByThread"],
  thread: string,
  favicon: DesktopPreviewFavicon,
): BrowserFaviconState["pendingByThread"] => {
  const origin = pendingOriginKey(favicon.pageUrl);
  if (origin === undefined) return pendingByThread;
  const current = pendingByThread[thread] ?? {};
  const existing = current[origin];
  if (existing !== undefined && existing.capturedAt >= favicon.capturedAt) return pendingByThread;
  const forThread = Object.fromEntries(
    Object.entries({ ...current, [origin]: favicon })
      .toSorted(([, left], [, right]) => right.capturedAt - left.capturedAt)
      .slice(0, MAX_PENDING_ORIGINS_PER_THREAD),
  );
  const { [thread]: _previous, ...others } = pendingByThread;
  return Object.fromEntries(
    [...Object.entries(others), [thread, forThread] as const].slice(-MAX_PENDING_THREADS),
  );
};

/**
 * apps/web's recordFaviconForThread: a capture lands under the thread's project, keyed with the
 * host this device reaches the environment at (`null` while unknown), or waits on the thread until
 * a capture arrives with both known; the waiting ones that can land then do. A loopback page needs
 * no host.
 */
export function recordFavicon(
  state: BrowserFaviconState,
  thread: string,
  projectKey: string | null,
  favicon: DesktopPreviewFavicon,
  now: number,
  environmentHostname: string | null,
): BrowserFaviconState {
  if (
    !isStorableDataUrl(favicon.dataUrl) ||
    !isValidCapturedAt(favicon.capturedAt, now) ||
    pendingOriginKey(favicon.pageUrl) === undefined
  ) {
    return state;
  }
  // null: no host needed; undefined: the host is not known yet.
  const hostFor = (capture: DesktopPreviewFavicon) =>
    environmentHostname !== null
      ? environmentHostname
      : keyableWithoutEnvironment(capture.pageUrl)
        ? null
        : undefined;
  let byKey = state.byKey;
  const land = (capture: DesktopPreviewFavicon): boolean => {
    const hostname = hostFor(capture);
    if (projectKey === null || hostname === undefined) return false;
    if (!isStorableDataUrl(capture.dataUrl) || !isValidCapturedAt(capture.capturedAt, now)) {
      return false;
    }
    const location = storageLocation(projectKey, capture.pageUrl, hostname);
    if (location === null) return false;
    byKey = withFavicon(byKey, location.key, capture, location.aliases);
    return true;
  };
  let pendingByThread = state.pendingByThread;
  const waiting = state.pendingByThread[thread];
  if (projectKey !== null && waiting !== undefined) {
    const remaining = Object.fromEntries(
      Object.entries(waiting).filter(([, capture]) => !land(capture)),
    );
    const { [thread]: _landed, ...others } = pendingByThread;
    pendingByThread =
      Object.keys(remaining).length === 0 ? others : { ...others, [thread]: remaining };
  }
  if (!land(favicon)) pendingByThread = withPending(pendingByThread, thread, favicon);
  return byKey === state.byKey && pendingByThread === state.pendingByThread
    ? state
    : { byKey, pendingByThread };
}

/**
 * apps/web's lookupFaviconForThread: the project's capture for the page's origin, or a newer one
 * still waiting on the thread.
 */
export function faviconFor(
  state: BrowserFaviconState,
  thread: string,
  projectKey: string | null,
  url: string,
  environmentHostname: string | null,
): string | null {
  const key = projectKey === null ? null : faviconKey(projectKey, url, environmentHostname);
  let stored = key === null ? undefined : state.byKey[key];
  if (stored === undefined && key !== null && projectKey !== null) {
    try {
      const host = normalizeHostname(new URL(url).hostname);
      const local = faviconKey(projectKey, url, host);
      const entry = local === null ? undefined : state.byKey[local];
      if (entry?.aliases?.includes(host)) stored = entry;
    } catch {}
  }
  const origin = pendingOriginKey(url);
  const pending = origin === undefined ? undefined : state.pendingByThread[thread]?.[origin];
  if (pending !== undefined && (stored === undefined || pending.capturedAt > stored.capturedAt)) {
    return pending.dataUrl;
  }
  return stored?.dataUrl ?? null;
}

/** The captured favicons and the captures still waiting on their thread. */
export const faviconStateAtom = Atom.make<BrowserFaviconState>({
  byKey: faviconsFromFile(readStoredText(BROWSER_FAVICON_STORAGE_KEY), Date.now()),
  pendingByThread: {},
}).pipe(Atom.keepAlive);

/** The captured favicons, for a blank tab's rows. */
export const BrowserFavicons = UiAtom.share(faviconStateAtom, {
  name: "BrowserFavicons",
  schema: BrowserFaviconState,
});

const faviconFile = storedJson(
  BROWSER_FAVICON_STORAGE_KEY,
  Schema.Struct({
    state: Schema.Struct({ byKey: Schema.Record(Schema.String, FaviconEntry) }),
    version: Schema.Number,
  }),
);

/** apps/web's persisted file for these favicons, written when they change. */
export const saveFavicons = (state: BrowserFaviconState) =>
  faviconFile.save({ state: { byKey: state.byKey }, version: 1 });

/** A captured favicon with the time it reached this app, which judges its capture time. */
export const StampFavicon = Command.make(
  "t3/preview/StampFavicon",
  { args: { favicon: CapturedFavicon } },
  ({ favicon }) => Effect.map(Clock.currentTimeMillis, (now) => ({ favicon, now })),
);
