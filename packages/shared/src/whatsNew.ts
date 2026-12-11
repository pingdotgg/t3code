import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { parseSemver } from "./semver.ts";

/** Budgets the marketing build enforces, so a dialog never waits on a heavy download. */
export const WHATS_NEW_BUDGETS = {
  manifestBytes: 20 * 1024,
  bannerBytes: 150 * 1024,
  imageBytes: 150 * 1024,
  videoBytes: 1.5 * 1024 * 1024,
  videoSeconds: 12,
} as const;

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

const decodeManifest = Schema.decodeUnknownOption(Schema.fromJsonString(WhatsNewManifest));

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
  return Option.flatMap(decodeManifest(text), (manifest) => {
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
