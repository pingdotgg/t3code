import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { compareSemverVersions, parseSemver } from "./semver.ts";

/** Budgets the marketing build enforces, so a dialog never waits on a heavy download. */
export const WHATS_NEW_BUDGETS = {
  manifestBytes: 20 * 1024,
  bannerBytes: 150 * 1024,
  imageBytes: 150 * 1024,
  videoBytes: 1.5 * 1024 * 1024,
  videoSeconds: 12,
} as const;

/** Releases shown at once; older ones are behind the "all releases" link. */
const WHATS_NEW_MAX_ENTRIES = 3;

export const WhatsNewSurface = Schema.Literals(["web", "desktop", "mobile"]);
export type WhatsNewSurface = typeof WhatsNewSurface.Type;

const Dimension = Schema.Int.check(Schema.isGreaterThan(0));
const Text = Schema.NonEmptyString;

export const WhatsNewImage = Schema.Struct({
  src: Text,
  alt: Schema.String,
  width: Dimension,
  height: Dimension,
});
export type WhatsNewImage = typeof WhatsNewImage.Type;

export const WhatsNewMedia = Schema.Struct({
  kind: Schema.Literals(["image", "video"]),
  src: Text,
  poster: Schema.optionalKey(Text),
  alt: Schema.String,
  width: Dimension,
  height: Dimension,
});
export type WhatsNewMedia = typeof WhatsNewMedia.Type;

export const WhatsNewHighlight = Schema.Struct({
  title: Text,
  body: Text,
  media: Schema.optionalKey(WhatsNewMedia),
  link: Schema.optionalKey(Text),
  /** Absent means every surface. */
  surfaces: Schema.optionalKey(Schema.Array(WhatsNewSurface)),
});
export type WhatsNewHighlight = typeof WhatsNewHighlight.Type;

const WhatsNewLocalizedText = Schema.Struct({
  headline: Schema.optionalKey(Text),
  note: Schema.optionalKey(Text),
});

export const WhatsNewEntry = Schema.Struct({
  version: Text.check(Schema.makeFilter((value: string) => parseSemver(value) !== null)),
  date: Text,
  headline: Text,
  note: Text,
  banner: Schema.optionalKey(WhatsNewImage),
  highlights: Schema.Array(WhatsNewHighlight),
  /** Reserved for translated copy; v1 clients show the English fields. */
  locales: Schema.optionalKey(Schema.Record(Schema.String, WhatsNewLocalizedText)),
});
export type WhatsNewEntry = typeof WhatsNewEntry.Type;

export const WhatsNewManifest = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  releasesUrl: Text,
  entries: Schema.Array(WhatsNewEntry),
});
export type WhatsNewManifest = typeof WhatsNewManifest.Type;

const decodeManifest = Schema.decodeUnknownOption(WhatsNewManifest);

/** Throws on an invalid entry; for build steps that must fail loudly. */
export const decodeWhatsNewEntry = Schema.decodeUnknownSync(WhatsNewEntry);

function httpUrl(value: string, base: string): string | null {
  try {
    const url = new URL(value, base);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
  } catch {
    return null;
  }
}

function resolveMedia<T extends { readonly src: string; readonly poster?: string }>(
  media: T,
  base: string,
): T | null {
  const src = httpUrl(media.src, base);
  if (src === null) return null;
  if (media.poster === undefined) return { ...media, src };
  const poster = httpUrl(media.poster, base);
  return poster === null ? null : { ...media, src, poster };
}

/**
 * Parses a fetched manifest. Anything malformed or over budget yields none, so a bad deploy
 * shows nothing. Relative media and links resolve against `manifestUrl`; other schemes are dropped.
 */
export function parseWhatsNewManifest(
  text: string,
  manifestUrl: string,
): Option.Option<WhatsNewManifest> {
  if (new TextEncoder().encode(text).byteLength > WHATS_NEW_BUDGETS.manifestBytes) {
    return Option.none();
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return Option.none();
  }
  return Option.flatMap(decodeManifest(json), (manifest) => {
    const releasesUrl = httpUrl(manifest.releasesUrl, manifestUrl);
    if (releasesUrl === null) return Option.none();
    const entries = manifest.entries.map((entry) => {
      const banner = entry.banner && resolveMedia(entry.banner, manifestUrl);
      const highlights = entry.highlights.map((highlight) => {
        const media = highlight.media && resolveMedia(highlight.media, manifestUrl);
        const link = highlight.link && httpUrl(highlight.link, manifestUrl);
        const { media: _media, link: _link, ...rest } = highlight;
        return { ...rest, ...(media ? { media } : {}), ...(link ? { link } : {}) };
      });
      const { banner: _banner, ...rest } = entry;
      return { ...rest, ...(banner ? { banner } : {}), highlights };
    });
    return Option.some({ ...manifest, releasesUrl, entries });
  });
}

function forSurface(entry: WhatsNewEntry, surface: WhatsNewSurface): WhatsNewEntry {
  return {
    ...entry,
    highlights: entry.highlights.filter(
      (highlight) => highlight.surfaces === undefined || highlight.surfaces.includes(surface),
    ),
  };
}

function newestFirst(entries: ReadonlyArray<WhatsNewEntry>): ReadonlyArray<WhatsNewEntry> {
  return [...entries].sort((left, right) => compareSemverVersions(right.version, left.version));
}

export interface WhatsNewSelection {
  /** Newest first, at most `WHATS_NEW_MAX_ENTRIES`. */
  readonly entries: ReadonlyArray<WhatsNewEntry>;
  /** More releases were in range than shown. */
  readonly truncated: boolean;
}

/** Entries released after `lastSeen` up to and including `current`. */
function selectWhatsNewEntries(
  manifest: WhatsNewManifest,
  options: {
    readonly lastSeen: string;
    readonly current: string;
    readonly surface: WhatsNewSurface;
  },
): WhatsNewSelection {
  const inRange = newestFirst(manifest.entries)
    .filter(
      (entry) =>
        compareSemverVersions(entry.version, options.lastSeen) > 0 &&
        compareSemverVersions(entry.version, options.current) <= 0,
    )
    .map((entry) => forSurface(entry, options.surface))
    .filter((entry) => entry.highlights.length > 0);
  return {
    entries: inRange.slice(0, WHATS_NEW_MAX_ENTRIES),
    truncated: inRange.length > WHATS_NEW_MAX_ENTRIES,
  };
}

/** The newest entry this version has shipped, for reopening from Settings. No `current` means the newest. */
export function latestWhatsNewEntry(
  manifest: WhatsNewManifest,
  options: { readonly current?: string; readonly surface: WhatsNewSurface },
): WhatsNewEntry | undefined {
  const { current } = options;
  const entry = newestFirst(manifest.entries).find(
    (candidate) => current === undefined || compareSemverVersions(candidate.version, current) <= 0,
  );
  return entry && forSurface(entry, options.surface);
}

export type WhatsNewLaunchDecision =
  /** Nothing stored: a fresh install records its version and shows nothing. */
  | { readonly kind: "record-silently" }
  | { readonly kind: "show"; readonly selection: WhatsNewSelection }
  | { readonly kind: "nothing" };

/**
 * What a launch does. Nothing in range leaves last-seen alone: curated entries land after a
 * release ships, so a user who updated early still sees them on a later launch.
 * `existingInstall` marks an install that kept other client state from before this feature
 * shipped: with no last-seen it gets the current version's entry instead of a silent record.
 */
export function decideWhatsNewLaunch(input: {
  readonly lastSeen: string | null;
  readonly existingInstall: boolean;
  readonly current: string;
  readonly manifest: WhatsNewManifest | undefined;
  readonly surface: WhatsNewSurface;
}): WhatsNewLaunchDecision {
  if (input.lastSeen === null || parseSemver(input.lastSeen) === null) {
    if (!input.existingInstall) return { kind: "record-silently" };
    const entry = input.manifest?.entries.find(
      (candidate) => compareSemverVersions(candidate.version, input.current) === 0,
    );
    const shown = entry && forSurface(entry, input.surface);
    return shown && shown.highlights.length > 0
      ? { kind: "show", selection: { entries: [shown], truncated: false } }
      : { kind: "nothing" };
  }
  if (input.manifest === undefined) return { kind: "nothing" };
  if (compareSemverVersions(input.current, input.lastSeen) <= 0) return { kind: "nothing" };
  const selection = selectWhatsNewEntries(input.manifest, {
    lastSeen: input.lastSeen,
    current: input.current,
    surface: input.surface,
  });
  return selection.entries.length === 0 ? { kind: "nothing" } : { kind: "show", selection };
}

function newestEntryVersion(manifest: WhatsNewManifest): string | null {
  return newestFirst(manifest.entries)[0]?.version ?? null;
}

export type MobileWhatsNewLaunchDecision =
  /** Fresh install: remember this app version and the newest entry, show nothing. */
  | { readonly kind: "record-silently"; readonly lastSeenEntry: string | null }
  | {
      readonly kind: "show";
      readonly selection: WhatsNewSelection;
      readonly lastSeenEntry: string;
    }
  | { readonly kind: "nothing" };

/**
 * Mobile ships on its own version line, so manifest versions cannot be compared with the app's.
 * An app update instead shows the entries newer than the last one shown that have something for
 * mobile. Until one exists, the update stays unacknowledged, so an entry curated later still shows.
 */
export function decideMobileWhatsNewLaunch(input: {
  readonly lastSeenAppVersion: string | undefined;
  readonly lastSeenEntry: string | undefined;
  /** Other preferences predate this feature, so an unset last-seen is an upgrade, not a fresh install. */
  readonly existingInstall: boolean;
  readonly currentAppVersion: string;
  readonly manifest: WhatsNewManifest | undefined;
}): MobileWhatsNewLaunchDecision {
  const newest = input.manifest ? newestEntryVersion(input.manifest) : null;
  if (input.lastSeenAppVersion === undefined && !input.existingInstall) {
    return { kind: "record-silently", lastSeenEntry: newest };
  }
  if (input.lastSeenAppVersion === input.currentAppVersion) return { kind: "nothing" };
  if (input.manifest === undefined || newest === null) return { kind: "nothing" };
  const lastSeenEntry = input.lastSeenEntry;
  const inRange = newestFirst(input.manifest.entries)
    .map((entry) => forSurface(entry, "mobile"))
    .filter(
      (entry) =>
        entry.highlights.length > 0 &&
        (lastSeenEntry === undefined || compareSemverVersions(entry.version, lastSeenEntry) > 0),
    );
  // Without a remembered entry only the newest shows: older ones predate this install's tracking.
  const shown = lastSeenEntry === undefined ? inRange.slice(0, 1) : inRange;
  if (shown.length === 0) return { kind: "nothing" };
  return {
    kind: "show",
    selection: {
      entries: shown.slice(0, WHATS_NEW_MAX_ENTRIES),
      truncated: shown.length > WHATS_NEW_MAX_ENTRIES,
    },
    lastSeenEntry: newest,
  };
}

/** The thread on screen: none, loaded and idle, mid-turn, or not loaded yet (state unknown). */
export type WhatsNewThreadState = "none" | "idle" | "busy" | "loading";

/**
 * Whether a queued automatic announcement opens now, keeps waiting, or is dropped. Clients call it
 * when the request is queued and again whenever one of these inputs changes, so a request opens at
 * the first free moment and never after the user turned it off or saw it elsewhere.
 */
export function decideWhatsNewOpen(input: {
  /** "Show after updates" is on and no policy turns the feature off. */
  readonly enabled: boolean;
  /** The last-seen version as stored now, which another tab may have advanced. */
  readonly lastSeen: string | null | undefined;
  readonly current: string;
  /** Visible and focused (web) or in the foreground (mobile). */
  readonly appFocused: boolean;
  readonly popupOpen: boolean;
  readonly thread: WhatsNewThreadState;
}): "open" | "wait" | "drop" {
  if (!input.enabled || input.lastSeen === input.current) return "drop";
  if (!input.appFocused || input.popupOpen) return "wait";
  return input.thread === "busy" || input.thread === "loading" ? "wait" : "open";
}

/** A queued selection minus entries the user already opened by hand; null when none remain. */
export function withoutShownWhatsNewEntries(
  selection: WhatsNewSelection,
  shown: ReadonlyArray<WhatsNewEntry>,
): WhatsNewSelection | null {
  const entries = selection.entries.filter(
    (entry) => !shown.some((candidate) => candidate.version === entry.version),
  );
  return entries.length === 0 ? null : { ...selection, entries };
}
